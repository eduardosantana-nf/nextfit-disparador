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

      CREATE TABLE IF NOT EXISTS auth_session (
        id INT PRIMARY KEY DEFAULT 1,
        access_token TEXT,
        refresh_token TEXT,
        expires_at BIGINT DEFAULT 0,
        user_email TEXT,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS auth_sessions (
        id VARCHAR(60) PRIMARY KEY,
        access_token TEXT,
        refresh_token TEXT,
        expires_at BIGINT DEFAULT 0,
        user_email TEXT,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      ALTER TABLE dispatch_logs ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'enviado';
      ALTER TABLE dispatch_logs ADD COLUMN IF NOT EXISTS erro TEXT;
      ALTER TABLE dispatch_logs ADD COLUMN IF NOT EXISTS nome_fantasia TEXT;
      ALTER TABLE dispatch_logs ADD COLUMN IF NOT EXISTS valor_num NUMERIC(12,2) DEFAULT 0;
      ALTER TABLE dispatch_logs ADD COLUMN IF NOT EXISTS operador VARCHAR(120);
      ALTER TABLE dispatch_logs ADD COLUMN IF NOT EXISTS pago BOOLEAN DEFAULT FALSE;
      ALTER TABLE dispatch_logs ADD COLUMN IF NOT EXISTS recuperado BOOLEAN DEFAULT FALSE;
      ALTER TABLE dispatch_logs ADD COLUMN IF NOT EXISTS data_pagamento TIMESTAMPTZ;
      ALTER TABLE dispatch_logs ADD COLUMN IF NOT EXISTS valor_recuperado NUMERIC(12,2) DEFAULT 0;
      ALTER TABLE dispatch_logs ADD COLUMN IF NOT EXISTS fatura_id VARCHAR(40);

      ALTER TABLE dispatch_logs ADD COLUMN IF NOT EXISTS detectado_em TIMESTAMPTZ;
      UPDATE dispatch_logs SET detectado_em = NOW() WHERE pago = TRUE AND detectado_em IS NULL;

      UPDATE dispatch_logs
      SET status = 'sem_fatura'
      WHERE status = 'erro'
        AND erro ILIKE 'Nenhuma fatura em aberto%';

      UPDATE dispatch_logs
      SET valor_num = COALESCE(
        NULLIF(REPLACE(REPLACE(REGEXP_REPLACE(valor, '[^0-9,.]', '', 'g'), '.', ''), ',', '.'), '')::NUMERIC(12,2),
        0
      )
      WHERE (valor_num IS NULL OR valor_num = 0) AND valor IS NOT NULL AND valor <> '';

      UPDATE dispatch_logs
      SET recuperado = TRUE,
          valor_recuperado = COALESCE(NULLIF(valor_recuperado, 0), valor_num)
      WHERE pago = TRUE
        AND (recuperado IS NULL OR recuperado = FALSE)
        AND (status = 'enviado' OR status IS NULL);

      CREATE INDEX IF NOT EXISTS idx_dispatch_telefone ON dispatch_logs (telefone);
      CREATE INDEX IF NOT EXISTS idx_dispatch_status ON dispatch_logs (status);
      CREATE INDEX IF NOT EXISTS idx_dispatch_pago ON dispatch_logs (pago);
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

function isSameMonthBR(dateStr) {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit' });
  return fmt.format(new Date(dateStr)) === fmt.format(new Date());
}

// Deduplicação POR MÊS ATUAL + TEMPLATE (dialog_id): permite avançar na régua (ex: Somente Leitura -> Bloqueado)
async function findLastSentByPhone(telefone, dialogId = null) {
  if (pool) {
    const res = await pool.query(
      `SELECT * FROM dispatch_logs
       WHERE telefone = $1
         AND (status = 'enviado' OR status IS NULL)
         AND ($2::varchar IS NULL OR dialog_id = $2)
         AND DATE_TRUNC('month', enviado_em AT TIME ZONE 'America/Sao_Paulo') =
             DATE_TRUNC('month', NOW() AT TIME ZONE 'America/Sao_Paulo')
       ORDER BY enviado_em DESC LIMIT 1`,
      [telefone, dialogId || null]
    );
    return res.rows[0] || null;
  }
  const logs = readLocal().filter(
    l =>
      l.telefone === telefone &&
      (!l.status || l.status === 'enviado') &&
      (!dialogId || l.dialog_id === dialogId) &&
      isSameMonthBR(l.enviado_em)
  );
  return logs.sort((a, b) => new Date(b.enviado_em) - new Date(a.enviado_em))[0] || null;
}

async function getSentPhonesSet(telefones, dialogId = null) {
  if (!telefones || !telefones.length) return new Set();
  if (pool) {
    const res = await pool.query(
      `SELECT DISTINCT telefone FROM dispatch_logs
       WHERE telefone = ANY($1::varchar[])
         AND (status = 'enviado' OR status IS NULL)
         AND ($2::varchar IS NULL OR dialog_id = $2)
         AND DATE_TRUNC('month', enviado_em AT TIME ZONE 'America/Sao_Paulo') =
             DATE_TRUNC('month', NOW() AT TIME ZONE 'America/Sao_Paulo')`,
      [telefones, dialogId || null]
    );
    return new Set(res.rows.map(r => r.telefone));
  }
  const set = new Set();
  const alvo = new Set(telefones);
  for (const l of readLocal()) {
    if (
      alvo.has(l.telefone) &&
      (!l.status || l.status === 'enviado') &&
      (!dialogId || l.dialog_id === dialogId) &&
      isSameMonthBR(l.enviado_em)
    ) {
      set.add(l.telefone);
    }
  }
  return set;
}


async function saveLog(entry) {
  const status = entry.status || 'enviado';
  const valorNum = parseValorNum(entry.valor);

  if (pool) {
    await pool.query(
      `INSERT INTO dispatch_logs
        (telefone, nome, nome_fantasia, id_cadastro, fatura_id, valor, valor_num, link_pagamento, dialog_id, chat_id, agente_id, tag, status, erro, operador)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [
        entry.telefone || '',
        entry.nome || 'Cliente',
        entry.nome_fantasia || '',
        entry.id_cadastro || '',
        entry.fatura_id || null,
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
  logs.push({ ...entry, status, valor_num: valorNum, pago: false, recuperado: false, enviado_em: new Date().toISOString() });
  writeLocal(logs);
}

// Busca APENAS disparos com sucesso que ainda NÃO foram marcados como pagos
async function getPendingPaymentChecks() {
  if (pool) {
    const res = await pool.query(`
      SELECT id, id_cadastro, fatura_id, nome, telefone, valor_num, enviado_em
      FROM dispatch_logs
      WHERE (status = 'enviado' OR status IS NULL)
        AND (pago IS NULL OR pago = FALSE)
        AND id_cadastro IS NOT NULL
        AND id_cadastro <> ''
      ORDER BY enviado_em DESC
    `);
    return res.rows;
  }
  return readLocal().filter(l => (!l.status || l.status === 'enviado') && !l.pago && l.id_cadastro);
}

async function markPaymentStatus(id, { pago, recuperado, dataPagamento, valorRecuperado }) {
  if (pool) {
    await pool.query(
      `UPDATE dispatch_logs
       SET pago = $1, recuperado = $2, data_pagamento = $3, valor_recuperado = $4, detectado_em = NOW()
       WHERE id = $5`,
      [pago, recuperado, dataPagamento || null, valorRecuperado || 0, id]
    );
  }
}

async function getRecentHistory() {
  if (pool) {
    const res = await pool.query(`SELECT * FROM dispatch_logs ORDER BY enviado_em DESC`);
    return res.rows;
  }
  return readLocal().sort((a, b) => new Date(b.enviado_em) - new Date(a.enviado_em));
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

async function getDashboardStats(period = 'all') {
  if (pool) {
    let dateFilter = 'TRUE';
    if (period === 'day') {
      dateFilter = `DATE(enviado_em AT TIME ZONE 'America/Sao_Paulo') = DATE(NOW() AT TIME ZONE 'America/Sao_Paulo')`;
    } else if (period === 'week') {
      dateFilter = `enviado_em >= NOW() - INTERVAL '7 days'`;
    } else if (period === 'month') {
      dateFilter = `DATE_TRUNC('month', enviado_em AT TIME ZONE 'America/Sao_Paulo') = DATE_TRUNC('month', NOW() AT TIME ZONE 'America/Sao_Paulo')`;
    }

    const kpiRes = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE status = 'enviado' OR status IS NULL)::int AS total_enviados,
        COUNT(*) FILTER (WHERE status = 'erro')::int AS total_erros,
        COUNT(*) FILTER (WHERE status = 'duplicado')::int AS total_duplicados,
        COUNT(*) FILTER (WHERE status = 'sem_fatura')::int AS total_sem_fatura,
        COALESCE(SUM(valor_num) FILTER (WHERE status = 'enviado' OR status IS NULL), 0)::float AS valor_total_cobrado,
        COUNT(*) FILTER (WHERE recuperado = TRUE)::int AS total_recuperados,
        COALESCE(SUM(valor_recuperado) FILTER (WHERE recuperado = TRUE), 0)::float AS valor_total_recuperado,
        COUNT(*) FILTER (WHERE (status = 'enviado' OR status IS NULL) AND (pago IS NULL OR pago = FALSE))::int AS pendentes_verificacao,
        COALESCE(
          AVG(
            CASE
              WHEN data_pagamento >= enviado_em
                THEN EXTRACT(EPOCH FROM (data_pagamento - enviado_em))
              WHEN (data_pagamento + INTERVAL '3 hours') >= enviado_em
                THEN EXTRACT(EPOCH FROM ((data_pagamento + INTERVAL '3 hours') - enviado_em))
              WHEN detectado_em >= enviado_em
                THEN EXTRACT(EPOCH FROM (detectado_em - enviado_em))
              ELSE NULL
            END
          ) FILTER (WHERE recuperado = TRUE),
          0
        )::float AS tempo_medio_segundos
      FROM dispatch_logs
      WHERE ${dateFilter}
    `);

    const dailyFilter = period === 'all'
      ? `enviado_em >= NOW() - INTERVAL '14 days'`
      : dateFilter;

    const dailyRes = await pool.query(`
      SELECT
        TO_CHAR(enviado_em AT TIME ZONE 'America/Sao_Paulo', 'DD/MM') AS dia,
        DATE(enviado_em AT TIME ZONE 'America/Sao_Paulo') AS data_ord,
        COUNT(*) FILTER (WHERE status = 'enviado' OR status IS NULL)::int AS enviados,
        COUNT(*) FILTER (WHERE recuperado = TRUE)::int AS recuperados,
        COUNT(*) FILTER (WHERE status = 'erro')::int AS erros
      FROM dispatch_logs
      WHERE ${dailyFilter}
      GROUP BY dia, data_ord
      ORDER BY data_ord ASC
    `);

    const errorsRes = await pool.query(`
      SELECT
        COALESCE(LEFT(erro, 65), 'Erro desconhecido') AS motivo,
        COUNT(*)::int AS qtd
      FROM dispatch_logs
      WHERE status = 'erro' AND ${dateFilter}
      GROUP BY motivo
      ORDER BY qtd DESC
      LIMIT 6
    `);

    return { kpis: kpiRes.rows[0], daily: dailyRes.rows, topErrors: errorsRes.rows };
  }

  return {
    kpis: {
      total_enviados: 0, total_erros: 0, total_duplicados: 0,
      valor_total_cobrado: 0, total_recuperados: 0, valor_total_recuperado: 0,
      pendentes_verificacao: 0, tempo_medio_segundos: 0
    },
    daily: [],
    topErrors: []
  };
}

const AUTH_FILE = path.join(DATA_DIR, 'auth.json');

async function saveAuthSession(session) {
  if (pool) {
    await pool.query(
      `INSERT INTO auth_session (id, access_token, refresh_token, expires_at, user_email, updated_at)
       VALUES (1, $1, $2, $3, $4, NOW())
       ON CONFLICT (id) DO UPDATE SET
         access_token = EXCLUDED.access_token,
         refresh_token = EXCLUDED.refresh_token,
         expires_at = EXCLUDED.expires_at,
         user_email = EXCLUDED.user_email,
         updated_at = NOW()`,
      [session.accessToken, session.refreshToken, session.expiresAt || 0, session.userEmail || null]
    );
    return;
  }
  fs.writeFileSync(AUTH_FILE, JSON.stringify(session, null, 2), 'utf8');
}

async function loadAuthSession() {
  if (pool) {
    const res = await pool.query(`SELECT * FROM auth_session WHERE id = 1`);
    const row = res.rows[0];
    if (!row || !row.access_token) return null;
    return {
      accessToken: row.access_token,
      refreshToken: row.refresh_token,
      expiresAt: Number(row.expires_at || 0),
      userEmail: row.user_email
    };
  }
  try {
    return JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
  } catch {
    return null;
  }
}

async function clearAuthSession() {
  if (pool) {
    await pool.query(`DELETE FROM auth_session WHERE id = 1`);
    return;
  }
  if (fs.existsSync(AUTH_FILE)) fs.unlinkSync(AUTH_FILE);
}

async function saveNamedAuthSession(sessionId, session) {
  if (pool) {
    await pool.query(
      `INSERT INTO auth_sessions (id, access_token, refresh_token, expires_at, user_email, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (id) DO UPDATE SET
         access_token = EXCLUDED.access_token,
         refresh_token = EXCLUDED.refresh_token,
         expires_at = EXCLUDED.expires_at,
         user_email = EXCLUDED.user_email,
         updated_at = NOW()`,
      [sessionId, session.accessToken, session.refreshToken, session.expiresAt || 0, session.userEmail || null]
    );
    return;
  }
  fs.writeFileSync(path.join(DATA_DIR, `${sessionId}.json`), JSON.stringify(session, null, 2), 'utf8');
}

async function getNamedAuthSession(sessionId) {
  if (pool) {
    const res = await pool.query('SELECT * FROM auth_sessions WHERE id = $1', [sessionId]);
    if (!res.rows.length) return null;
    const r = res.rows[0];
    return {
      accessToken: r.access_token,
      refreshToken: r.refresh_token,
      expiresAt: Number(r.expires_at || 0),
      userEmail: r.user_email
    };
  }
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA_DIR, `${sessionId}.json`), 'utf8'));
  } catch {
    return null;
  }
}

async function clearNamedAuthSession(sessionId) {
  if (pool) {
    await pool.query('DELETE FROM auth_sessions WHERE id = $1', [sessionId]);
    return;
  }
  const f = path.join(DATA_DIR, `${sessionId}.json`);
  if (fs.existsSync(f)) fs.unlinkSync(f);
}

module.exports = {
  initDB,
  findLastSentByPhone,
  getSentPhonesSet,
  saveLog,
  getPendingPaymentChecks,
  markPaymentStatus,
  getRecentHistory,
  searchLogs,
  getDashboardStats,
  saveAuthSession,
  loadAuthSession,
  clearAuthSession,
  saveNamedAuthSession,
  getNamedAuthSession,
  clearNamedAuthSession
};