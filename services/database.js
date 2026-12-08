const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const DATA_DIR = path.join(__dirname, '..', 'data');
const LOCAL_FILE = path.join(DATA_DIR, 'logs.json');

let pool = null;

async function initDB() {
  if (process.env.DATABASE_URL) {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false }
    });
    await pool.query(`
      CREATE TABLE IF NOT EXISTS dispatch_logs (
        id SERIAL PRIMARY KEY,
        telefone VARCHAR(30) NOT NULL,
        nome TEXT,
        id_cadastro VARCHAR(40),
        valor VARCHAR(40),
        link_pagamento TEXT,
        dialog_id VARCHAR(60),
        chat_id VARCHAR(80),
        agente_id VARCHAR(80),
        tag VARCHAR(100),
        enviado_em TIMESTAMPTZ DEFAULT NOW()
      );
      ALTER TABLE dispatch_logs ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'enviado';
      ALTER TABLE dispatch_logs ADD COLUMN IF NOT EXISTS erro TEXT;
      ALTER TABLE dispatch_logs ADD COLUMN IF NOT EXISTS nome_fantasia TEXT;
      ALTER TABLE dispatch_logs ADD COLUMN IF NOT EXISTS valor_num NUMERIC(12,2) DEFAULT 0;
      ALTER TABLE dispatch_logs ADD COLUMN IF NOT EXISTS operador VARCHAR(120);
      UPDATE dispatch_logs
      SET valor_num = COALESCE(
        NULLIF(REPLACE(REPLACE(REGEXP_REPLACE(valor, '[^0-9,.]', '', 'g'), '.', ''), ',', '.'), '')::NUMERIC(12,2),
        0
      )
      WHERE (valor_num IS NULL OR valor_num = 0) AND valor IS NOT NULL AND valor <> '';
      CREATE INDEX IF NOT EXISTS idx_dispatch_telefone ON dispatch_logs (telefone);
      CREATE INDEX IF NOT EXISTS idx_dispatch_status ON dispatch_logs (status);
    `);
    console.log('[DB] Conectado ao PostgreSQL (schema atualizado).');
  } else {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(LOCAL_FILE)) fs.writeFileSync(LOCAL_FILE, '[]', 'utf8');
    console.log('[DB] Usando armazenamento local (data/logs.json).');
  }
}

function readLocal() {
  try { return JSON.parse(fs.readFileSync(LOCAL_FILE, 'utf8')); } catch { return []; }
}

function writeLocal(data) {
  fs.writeFileSync(LOCAL_FILE, JSON.stringify(data, null, 2), 'utf8');
}

function parseValorNum(valorStr) {
  if (!valorStr) return 0;
  const n = parseFloat(String(valorStr).replace(/[R$\s.]/g, '').replace(',', '.'));
  return isNaN(n) ? 0 : n;
}

// Busca APENAS disparos com status = 'enviado' (erros antigos podem ser retentados)
async function findLastSentByPhone(telefone) {
  if (pool) {
    const res = await pool.query(
      `SELECT * FROM dispatch_logs
       WHERE telefone = $1 AND (status = 'enviado' OR status IS NULL)
       ORDER BY enviado_em DESC LIMIT 1`,
      [telefone]
    );
    return res.rows[0] || null;
  }
  const logs = readLocal().filter(l => l.telefone === telefone && (!l.status || l.status === 'enviado'));
  return logs.sort((a, b) => new Date(b.enviado_em) - new Date(a.enviado_em))[0] || null;
}

// Retorna um Set com todos os telefones já enviados (para pular rapidamente na montagem de lotes)
async function getSentPhonesSet(telefones) {
  if (!telefones || !telefones.length) return new Set();
  if (pool) {
    const res = await pool.query(
      `SELECT DISTINCT telefone FROM dispatch_logs
       WHERE telefone = ANY($1::varchar[]) AND (status = 'enviado' OR status IS NULL)`,
      [telefones]
    );
    return new Set(res.rows.map(r => r.telefone));
  }
  const set = new Set();
  const alvo = new Set(telefones);
  for (const l of readLocal()) {
    if (alvo.has(l.telefone) && (!l.status || l.status === 'enviado')) set.add(l.telefone);
  }
  return set;
}

async function saveLog(entry) {
  const status = entry.status || 'enviado';
  const valorNum = parseValorNum(entry.valor);

  if (pool) {
    await pool.query(
      `INSERT INTO dispatch_logs
        (telefone, nome, nome_fantasia, id_cadastro, valor, valor_num, link_pagamento, dialog_id, chat_id, agente_id, tag, status, erro, operador)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [
        entry.telefone || '',
        entry.nome || 'Cliente',
        entry.nome_fantasia || '',
        entry.id_cadastro || '',
        entry.valor || '0,00',
        valorNum,
        entry.link_pagamento || null,
        entry.dialog_id || null,
        entry.chat_id || null,
        entry.agente_id || null,
        entry.tag || null,
        status,
        entry.erro || null,
        entry.operador || null
      ]
    );
    return;
  }
  const logs = readLocal();
  logs.push({ ...entry, status, valor_num: valorNum, enviado_em: new Date().toISOString() });
  writeLocal(logs);
}

async function getRecentHistory(limit = 300) {
  if (pool) {
    const res = await pool.query(
      `SELECT * FROM dispatch_logs ORDER BY enviado_em DESC LIMIT $1`,
      [limit]
    );
    return res.rows;
  }
  return readLocal().sort((a, b) => new Date(b.enviado_em) - new Date(a.enviado_em)).slice(0, limit);
}

async function searchLogs(query) {
  const digits = query.replace(/\D/g, '');
  if (pool) {
    const res = await pool.query(
      `SELECT * FROM dispatch_logs
       WHERE telefone ILIKE $1 OR nome ILIKE $2 OR id_cadastro = $3
       ORDER BY enviado_em DESC LIMIT 50`,
      [`%${digits || query}%`, `%${query}%`, query]
    );
    return res.rows;
  }
  const qLower = query.toLowerCase();
  return readLocal()
    .filter(l =>
      (digits && l.telefone && l.telefone.includes(digits)) ||
      (l.nome && l.nome.toLowerCase().includes(qLower)) ||
      (l.id_cadastro && String(l.id_cadastro) === query)
    )
    .sort((a, b) => new Date(b.enviado_em) - new Date(a.enviado_em))
    .slice(0, 50);
}

async function getDashboardStats() {
  if (pool) {
    const kpiRes = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE status = 'enviado' OR status IS NULL)::int AS total_enviados,
        COUNT(*) FILTER (WHERE status = 'erro')::int AS total_erros,
        COUNT(*) FILTER (WHERE status = 'duplicado')::int AS total_duplicados,
        COALESCE(SUM(valor_num) FILTER (WHERE status = 'enviado' OR status IS NULL), 0)::float AS valor_total_cobrado
      FROM dispatch_logs
    `);

    const dailyRes = await pool.query(`
      SELECT
        TO_CHAR(enviado_em AT TIME ZONE 'America/Sao_Paulo', 'DD/MM') AS dia,
        DATE(enviado_em AT TIME ZONE 'America/Sao_Paulo') AS data_ord,
        COUNT(*) FILTER (WHERE status = 'enviado' OR status IS NULL)::int AS enviados,
        COUNT(*) FILTER (WHERE status = 'erro')::int AS erros
      FROM dispatch_logs
      WHERE enviado_em >= NOW() - INTERVAL '14 days'
      GROUP BY dia, data_ord
      ORDER BY data_ord ASC
    `);

    const errorsRes = await pool.query(`
      SELECT
        COALESCE(LEFT(erro, 65), 'Erro desconhecido') AS motivo,
        COUNT(*)::int AS qtd
      FROM dispatch_logs
      WHERE status = 'erro'
      GROUP BY motivo
      ORDER BY qtd DESC
      LIMIT 6
    `);

    return {
      kpis: kpiRes.rows[0],
      daily: dailyRes.rows,
      topErrors: errorsRes.rows
    };
  }

  const logs = readLocal();
  let total_enviados = 0, total_erros = 0, total_duplicados = 0, valor_total_cobrado = 0;
  for (const l of logs) {
    const st = l.status || 'enviado';
    if (st === 'enviado') { total_enviados++; valor_total_cobrado += parseValorNum(l.valor); }
    else if (st === 'erro') total_erros++;
    else if (st === 'duplicado') total_duplicados++;
  }
  return {
    kpis: { total_enviados, total_erros, total_duplicados, valor_total_cobrado },
    daily: [],
    topErrors: []
  };
}

module.exports = {
  initDB,
  findLastSentByPhone,
  getSentPhonesSet,
  saveLog,
  getRecentHistory,
  searchLogs,
  getDashboardStats
};