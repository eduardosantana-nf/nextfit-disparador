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
      CREATE INDEX IF NOT EXISTS idx_dispatch_telefone ON dispatch_logs (telefone);
    `);
    console.log('[DB] Conectado ao PostgreSQL.');
  } else {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(LOCAL_FILE)) fs.writeFileSync(LOCAL_FILE, '[]', 'utf8');
    console.log('[DB] Usando armazenamento local (data/logs.json). Configure DATABASE_URL para PostgreSQL.');
  }
}

function readLocal() {
  try {
    return JSON.parse(fs.readFileSync(LOCAL_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function writeLocal(data) {
  fs.writeFileSync(LOCAL_FILE, JSON.stringify(data, null, 2), 'utf8');
}

async function findLastByPhone(telefone) {
  if (pool) {
    const res = await pool.query(
      'SELECT * FROM dispatch_logs WHERE telefone = \$1 ORDER BY enviado_em DESC LIMIT 1',
      [telefone]
    );
    return res.rows[0] || null;
  }
  const logs = readLocal().filter(l => l.telefone === telefone);
  return logs.sort((a, b) => new Date(b.enviado_em) - new Date(a.enviado_em))[0] || null;
}

async function saveSuccessLog(entry) {
  if (pool) {
    await pool.query(
      `INSERT INTO dispatch_logs
        (telefone, nome, id_cadastro, valor, link_pagamento, dialog_id, chat_id, agente_id, tag)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        entry.telefone,
        entry.nome,
        entry.id_cadastro,
        entry.valor,
        entry.link_pagamento,
        entry.dialog_id,
        entry.chat_id || null,
        entry.agente_id || null,
        entry.tag || null
      ]
    );
    return;
  }
  const logs = readLocal();
  logs.push({ ...entry, enviado_em: new Date().toISOString() });
  writeLocal(logs);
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

module.exports = { initDB, findLastByPhone, saveSuccessLog, searchLogs };