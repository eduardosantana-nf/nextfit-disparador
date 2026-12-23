const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const security = require('./security');

const DATA_DIR = path.join(__dirname, '..', 'data');
const LOCAL_FILE = path.join(DATA_DIR, 'logs.json');

const ELAPSED_DAYS_SQL = `
  GREATEST(
    0,
    (
      DATE(COALESCE(l.data_pagamento, l.detectado_em) AT TIME ZONE 'America/Sao_Paulo')
      - DATE(l.enviado_em AT TIME ZONE 'America/Sao_Paulo')
    )
  )::int
`;

const TEMPLATE_NAME_SQL = `
  CASE COALESCE(b.dialog_label, l.dialog_id, '')
    WHEN '6ac782d084fc42244c17e392' THEN 'm01_somenteleitura_7dias'
    WHEN '6ac7986f8312e20c1cf24bb0' THEN 'm02_somenteleitura_10dias_cartaosemlimite'
    WHEN '6ac7990951e22c9ae2d1b78b' THEN 'm03_somenteleitura_10dias_cartaocomrestricao'
    WHEN '6ac7994c03a2034e081d4322' THEN 'm04_somenteleitura_10dias_boleto'
    WHEN '6ac799a66dfeec20f21f0d55' THEN 'm05_somenteleitura_13dias'
    WHEN '6ac799d6695a3b5706956bad' THEN 'm06_bloqueado_14dias'
    WHEN '6ac79a1ee0f32348a737c799' THEN 'm07_bloqueado_16dias_extra'
    WHEN '6ac79c0962f73c6afc30bada' THEN 'm08_bloqueado_17dias'
    WHEN '6ac79c2ecb265fccf268f558' THEN 'm09_bloqueado_18dias_extra'
    WHEN '6ac79c51eb7b1bf8088b1e9f' THEN 'm10_bloqueado_20dias_aviso30dias'
    WHEN '6ac79c90dd60e885b76ffa00' THEN 'm11_bloqueado_21dias_aviso30dias_extra'
    WHEN '6ac79daeda0cfcef9a305496' THEN 'm12_bloqueado_23dias_aviso30dias'
    WHEN '6ac7a0ccf66bb97a53793adb' THEN 'm13_bloqueado_25dias'
    WHEN '6ac7a14363a379f152785e0e' THEN 'm14_bloqueado_26dias'
    WHEN '6ac7a37b7906ec5665591853' THEN 'm15_bloqueado_27dias'
    WHEN '6ac7a3f166c0640f48f3bc25' THEN 'm16_bloqueado_29dias'
    WHEN '6b2138158f31b6589c884327' THEN 'm27_bloqueado_hoje'
    WHEN '6b2177acff8bcf1c01982b95' THEN 'm28_evite_cancelamento'
    WHEN '6b228bcdfef6171a3ffea872' THEN 'm29_bloqueado_ultima_chance'
    WHEN '6ac7a4394db4a0bd69100382' THEN 'm17_cancelado_30dias'
    WHEN '6ac7a468f96bb337c581c17f' THEN 'm18_cancelado_32dias'
    WHEN '6ac7a9f6f82681ddc2797c4b' THEN 'm19_cancelado_33dias'
    WHEN '6ac7aa1ee7e13defda18d991' THEN 'm20_cancelado_36dias'
    WHEN '6ac7aac676b244e72033e159' THEN 'm21_cancelado_39dias'
    WHEN '6ac7aafd78b8e45dbebe1781' THEN 'm22_cancelado_40dias'
    WHEN '6af31f6dd861ae6b8b743bb6' THEN 'm26_cancelado_debito_multa'
    WHEN '6b229f9c96fe113f093bf194' THEN 'm30_reativacao_cancelados'
    WHEN '' THEN '—'
    ELSE COALESCE(b.dialog_label, l.dialog_id)
  END
`;

const MARKETING_DIALOG_IDS = [
  '6b229f9c96fe113f093bf194', // m30_reativacao_cancelados
  'm30_reativacao_cancelados'
];

const DEFAULT_COST_CONFIG = {
  utilityMetaUsd: 0.0068,
  marketingMetaUsd: 0.0625,
  gupshupFeeUsd: 0.0010,
  taxPct: 0,
  usdBrl: 5.50,
  autoUsdBrl: true
};

const COST_CONFIG_KEY = 'dispatch_cost_config';
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

function parseCostNum(raw, fallback, allowZero = true) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return fallback;
  const n = parseFloat(String(raw).trim().replace(',', '.'));
  if (!Number.isFinite(n)) return fallback;
  return allowZero ? (n >= 0 ? n : fallback) : (n > 0 ? n : fallback);
}

function normalizeCostConfig(raw = {}) {
  const autoFlag = raw.autoUsdBrl === false || raw.autoUsdBrl === 'false' ? false : true;
  return {
    utilityMetaUsd: parseCostNum(raw.utilityMetaUsd, DEFAULT_COST_CONFIG.utilityMetaUsd),
    marketingMetaUsd: parseCostNum(raw.marketingMetaUsd, DEFAULT_COST_CONFIG.marketingMetaUsd),
    gupshupFeeUsd: parseCostNum(raw.gupshupFeeUsd, DEFAULT_COST_CONFIG.gupshupFeeUsd),
    taxPct: parseCostNum(raw.taxPct, DEFAULT_COST_CONFIG.taxPct),
    usdBrl: parseCostNum(raw.usdBrl, DEFAULT_COST_CONFIG.usdBrl, false),
    autoUsdBrl: autoFlag
  };
}

async function getCohortStats(month = null) {
  if (!pool) return { cohorts: [], summary: {} };

  const validMonth = month && /^\d{4}-\d{2}$/.test(month) ? month : null;
  const monthFilterSql = validMonth
    ? `AND TO_CHAR(l.enviado_em AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM') = $1`
    : '';
  const params = validMonth ? [validMonth] : [];

  const cohortsRes = await pool.query(`
    WITH base AS (
      SELECT
        COALESCE(
          l.batch_id,
          'legacy_' || TO_CHAR(l.enviado_em AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD') || '_' || COALESCE(l.dialog_id, 'geral')
        ) AS cohort_id,
        COALESCE(
          b.nome,
          l.batch_nome,
          'Lote ' || TO_CHAR(l.enviado_em AT TIME ZONE 'America/Sao_Paulo', 'DD/MM/YYYY')
        ) AS cohort_nome,
        ${TEMPLATE_NAME_SQL} AS template_label,
        COALESCE(b.filtro, '—') AS filtro,
        b.data_prev_inicio,
        b.data_prev_fim,
        b.total_elegiveis,
        b.total_carregado,
        NULLIF(TRIM(l.data_previsao_cancelamento), '') AS data_prev_canc,
        l.enviado_em,
        l.recuperado,
        l.valor_num,
        l.valor_recuperado,
        ${ELAPSED_DAYS_SQL} AS dias_para_pagar
      FROM dispatch_logs l
      LEFT JOIN dispatch_batches b ON b.id = l.batch_id
      WHERE (l.status = 'enviado' OR l.status IS NULL)
      ${monthFilterSql}
    )
    SELECT
      cohort_id,
      MAX(cohort_nome) AS cohort_nome,
      MAX(template_label) AS template_label,
      MAX(filtro) AS filtro,
      MAX(data_prev_inicio) AS data_prev_inicio,
      MAX(data_prev_fim) AS data_prev_fim,
      MAX(total_elegiveis)::int AS total_elegiveis,
      MAX(total_carregado)::int AS total_carregado,
      MIN(data_prev_canc) AS prev_canc_min,
      MAX(data_prev_canc) AS prev_canc_max,
      COUNT(DISTINCT data_prev_canc)::int AS prev_canc_datas_qtd,
      MIN(enviado_em) AS iniciado_em,
      COUNT(*)::int AS disparados,
      COALESCE(SUM(valor_num), 0)::float AS valor_cobrado,
      COUNT(*) FILTER (WHERE recuperado = TRUE)::int AS total_pagos,
      COALESCE(SUM(valor_recuperado) FILTER (WHERE recuperado = TRUE), 0)::float AS valor_recuperado,
      COUNT(*) FILTER (WHERE recuperado = TRUE AND dias_para_pagar = 0)::int AS d0,
      COUNT(*) FILTER (WHERE recuperado = TRUE AND dias_para_pagar BETWEEN 1 AND 3)::int AS d1_3,
      COUNT(*) FILTER (WHERE recuperado = TRUE AND dias_para_pagar BETWEEN 4 AND 7)::int AS d4_7,
      COUNT(*) FILTER (WHERE recuperado = TRUE AND dias_para_pagar BETWEEN 8 AND 14)::int AS d8_14,
      COUNT(*) FILTER (WHERE recuperado = TRUE AND dias_para_pagar BETWEEN 15 AND 30)::int AS d15_30,
      COUNT(*) FILTER (WHERE recuperado = TRUE AND dias_para_pagar >= 31)::int AS d30_plus
    FROM base
    GROUP BY cohort_id
    ORDER BY MIN(enviado_em) DESC
    LIMIT 250
  `, params);

  const summaryMonthSql = validMonth
    ? `AND TO_CHAR(enviado_em AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM') = $1`
    : '';

  const summaryRes = await pool.query(`
    WITH faturas_unicas AS (
      SELECT
        COALESCE(
          NULLIF(NULLIF(TRIM(id_cadastro), ''), '-'),
          telefone
        ) || '_' || TO_CHAR(enviado_em AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM') AS chave_fatura,
        BOOL_OR(COALESCE(recuperado, FALSE)) AS fatura_recuperada,
        MAX(valor_recuperado) FILTER (WHERE recuperado = TRUE) AS valor_recuperado_fatura
      FROM dispatch_logs
      WHERE (status = 'enviado' OR status IS NULL)
      ${summaryMonthSql}
      GROUP BY chave_fatura
    )
    SELECT
      (SELECT COUNT(*)::int FROM dispatch_logs WHERE (status = 'enviado' OR status IS NULL) ${summaryMonthSql}) AS total_disparos,
      COUNT(*)::int AS faturas_cobradas,
      COUNT(*) FILTER (WHERE fatura_recuperada = TRUE)::int AS pagos_unicos,
      COALESCE(SUM(valor_recuperado_fatura) FILTER (WHERE fatura_recuperada = TRUE), 0)::float AS valor_recuperado_unico
    FROM faturas_unicas
  `, params);

  return {
    cohorts: cohortsRes.rows,
    summary: summaryRes.rows[0] || {}
  };
}

async function getCohortBatchDetails(cohortId) {
  if (!pool) return { dailyCurve: [], items: [], maxElapsedDay: 0 };

  const itemsRes = await pool.query(
    `SELECT
       l.id, l.id_cadastro, l.nome, l.nome_fantasia, l.telefone, l.valor, l.valor_num,
       l.status, l.pago, l.recuperado, l.enviado_em, l.data_pagamento, l.valor_recuperado, l.chat_id,
       l.data_previsao_cancelamento,
       CASE
         WHEN l.recuperado = TRUE THEN ${ELAPSED_DAYS_SQL}
         ELSE NULL
       END AS dia_pagamento,
       GREATEST(
         0,
         (DATE(NOW() AT TIME ZONE 'America/Sao_Paulo') - DATE(l.enviado_em AT TIME ZONE 'America/Sao_Paulo'))
       )::int AS dias_desde_envio
     FROM dispatch_logs l
     WHERE (l.status = 'enviado' OR l.status IS NULL)
       AND COALESCE(
         l.batch_id,
         'legacy_' || TO_CHAR(l.enviado_em AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD') || '_' || COALESCE(l.dialog_id, 'geral')
       ) = $1
     ORDER BY l.recuperado DESC, dia_pagamento ASC NULLS LAST, l.enviado_em ASC`,
    [cohortId]
  );

  const items = itemsRes.rows;
  const maxElapsedDay = items.length
    ? Math.min(30, Math.max(...items.map(i => Number(i.dias_desde_envio || 0))))
    : 0;

  const dailyCurve = [];
  for (let d = 0; d <= maxElapsedDay; d++) {
    const pagosAteDia = items.filter(i => i.recuperado && i.dia_pagamento !== null && Number(i.dia_pagamento) <= d).length;
    const pagosNoDia = items.filter(i => i.recuperado && i.dia_pagamento !== null && Number(i.dia_pagamento) === d).length;
    const valorNoDia = items
      .filter(i => i.recuperado && i.dia_pagamento !== null && Number(i.dia_pagamento) === d)
      .reduce((acc, i) => acc + Number(i.valor_recuperado || 0), 0);

    dailyCurve.push({
      dia: d === 0 ? 'D0 (Hoje/Envio)' : `D+${d}`,
      diaNum: d,
      pagosNoDia,
      valorNoDia,
      pagosAcumulado: pagosAteDia,
      taxaAcumulada: items.length > 0 ? Number(((pagosAteDia / items.length) * 100).toFixed(1)) : 0
    });
  }

  return { dailyCurve, items, maxElapsedDay };
}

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

      CREATE TABLE IF NOT EXISTS dispatch_batches (
        id VARCHAR(40) PRIMARY KEY,
        nome TEXT NOT NULL,
        origem VARCHAR(30) DEFAULT 'powerbi',
        filtro VARCHAR(40),
        dialog_id VARCHAR(60),
        dialog_label TEXT,
        operador VARCHAR(120),
        criado_em TIMESTAMPTZ DEFAULT NOW()
      );

      ALTER TABLE dispatch_logs ADD COLUMN IF NOT EXISTS batch_id VARCHAR(40);
      ALTER TABLE dispatch_logs ADD COLUMN IF NOT EXISTS batch_nome TEXT;
      ALTER TABLE dispatch_batches ADD COLUMN IF NOT EXISTS data_prev_inicio VARCHAR(10);
      ALTER TABLE dispatch_batches ADD COLUMN IF NOT EXISTS data_prev_fim VARCHAR(10);
      ALTER TABLE dispatch_batches ADD COLUMN IF NOT EXISTS total_elegiveis INT DEFAULT 0;
      ALTER TABLE dispatch_batches ADD COLUMN IF NOT EXISTS total_carregado INT DEFAULT 0;
      ALTER TABLE dispatch_logs ADD COLUMN IF NOT EXISTS data_previsao_cancelamento VARCHAR(10);
      CREATE INDEX IF NOT EXISTS idx_dispatch_batch_id ON dispatch_logs (batch_id);

      ALTER TABLE dispatch_logs ADD COLUMN IF NOT EXISTS tag_inadimplente_aplicada BOOLEAN DEFAULT FALSE;
      ALTER TABLE dispatch_logs ADD COLUMN IF NOT EXISTS tag_pago_aplicada BOOLEAN DEFAULT FALSE;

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

      UPDATE dispatch_logs d
      SET fatura_id = sub.fatura_id
      FROM (
        SELECT id_cadastro,
               DATE_TRUNC('month', enviado_em AT TIME ZONE 'America/Sao_Paulo') AS mes,
               MAX(fatura_id) AS fatura_id
        FROM dispatch_logs
        WHERE fatura_id IS NOT NULL AND fatura_id <> ''
        GROUP BY id_cadastro, mes
        HAVING COUNT(DISTINCT fatura_id) = 1
      ) sub
      WHERE (d.fatura_id IS NULL OR d.fatura_id = '')
        AND d.id_cadastro = sub.id_cadastro
        AND DATE_TRUNC('month', d.enviado_em AT TIME ZONE 'America/Sao_Paulo') = sub.mes;

      CREATE TABLE IF NOT EXISTS ai_knowledge_base (
        id SERIAL PRIMARY KEY,
        reference_agent_id VARCHAR(60),
        reference_agent_name TEXT,
        chats_analyzed INT DEFAULT 0,
        audios_analyzed INT DEFAULT 0,
        analyzed_chat_ids JSONB DEFAULT '[]'::jsonb,
        playbook_json JSONB,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
      ALTER TABLE ai_knowledge_base ADD COLUMN IF NOT EXISTS analyzed_chat_ids JSONB DEFAULT '[]'::jsonb;

      CREATE TABLE IF NOT EXISTS ai_agent_audits (
        id SERIAL PRIMARY KEY,
        agent_id VARCHAR(60),
        agent_name TEXT,
        chats_analyzed INT DEFAULT 0,
        audios_analyzed INT DEFAULT 0,
        score_geral INT DEFAULT 0,
        report_json JSONB,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_ai_audits_agent_id ON ai_agent_audits (agent_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS user_sessions (
        token_hash VARCHAR(64) PRIMARY KEY,
        user_email TEXT NOT NULL,
        ip_address VARCHAR(80),
        user_agent TEXT,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_user_sessions_expires ON user_sessions (expires_at);

      CREATE TABLE IF NOT EXISTS lgpd_optouts (
        telefone VARCHAR(30) PRIMARY KEY,
        id_cadastro VARCHAR(40),
        motivo TEXT,
        registrado_por VARCHAR(120),
        criado_em TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS security_audit_logs (
        id SERIAL PRIMARY KEY,
        operador VARCHAR(120),
        ip VARCHAR(80),
        acao VARCHAR(60) NOT NULL,
        detalhes TEXT,
        criado_em TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_audit_logs_criado ON security_audit_logs (criado_em DESC);

      CREATE TABLE IF NOT EXISTS app_settings (
        key VARCHAR(80) PRIMARY KEY,
        value_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        updated_by VARCHAR(120),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS scheduled_dispatches (
        id SERIAL PRIMARY KEY,
        nome TEXT NOT NULL,
        origem VARCHAR(30) NOT NULL DEFAULT 'powerbi',
        filtro VARCHAR(40) DEFAULT 'todos',
        dialog_id VARCHAR(60) NOT NULL,
        dialog_label TEXT,
        agente_id VARCHAR(80),
        tag VARCHAR(100),
        lote INT DEFAULT 0,
        data_prev_inicio VARCHAR(10),
        data_prev_fim VARCHAR(10),
        mes_referencia VARCHAR(7),
        rows_json JSONB DEFAULT '[]'::jsonb,
        total_previsto INT DEFAULT 0,
        total_prontos INT,
        sheet_id VARCHAR(40),
        run_at TIMESTAMPTZ NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'agendado',
        erro TEXT,
        criado_por VARCHAR(120),
        criado_em TIMESTAMPTZ DEFAULT NOW(),
        started_at TIMESTAMPTZ,
        finished_at TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS idx_scheduled_status_run_at ON scheduled_dispatches (status, run_at);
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

async function findLastSentByPhone(telefone, dialogId = null, idCadastro = null) {
  if (!dialogId) return null;
  if (pool) {
    const res = await pool.query(
      `SELECT * FROM dispatch_logs
       WHERE telefone = $1
         AND (status = 'enviado' OR status IS NULL)
         AND dialog_id = $2
         AND ($3::varchar IS NULL OR id_cadastro = $3)
         AND DATE_TRUNC('month', enviado_em AT TIME ZONE 'America/Sao_Paulo') =
             DATE_TRUNC('month', NOW() AT TIME ZONE 'America/Sao_Paulo')
       ORDER BY enviado_em DESC LIMIT 1`,
      [telefone, String(dialogId), idCadastro ? String(idCadastro) : null]
    );
    return res.rows[0] || null;
  }
  const logs = readLocal().filter(
    l =>
      l.telefone === telefone &&
      (!l.status || l.status === 'enviado') &&
      l.dialog_id === String(dialogId) &&
      (!idCadastro || String(l.id_cadastro) === String(idCadastro)) &&
      isSameMonthBR(l.enviado_em)
  );
  return logs.sort((a, b) => new Date(b.enviado_em) - new Date(a.enviado_em))[0] || null;
}

async function getSentKeysSet(items, dialogId = null) {
  if (!items || !items.length || !dialogId) return new Set();
  const telefones = [...new Set(items.map(i => i.telefone).filter(Boolean))];
  if (!telefones.length) return new Set();

  if (pool) {
    const res = await pool.query(
      `SELECT DISTINCT telefone, COALESCE(id_cadastro, '') AS id_cadastro
       FROM dispatch_logs
       WHERE telefone = ANY($1::varchar[])
         AND (status = 'enviado' OR status IS NULL)
         AND dialog_id = $2
         AND DATE_TRUNC('month', enviado_em AT TIME ZONE 'America/Sao_Paulo') =
             DATE_TRUNC('month', NOW() AT TIME ZONE 'America/Sao_Paulo')`,
      [telefones, String(dialogId)]
    );
    return new Set(res.rows.map(r => `${r.telefone}|${r.id_cadastro}`));
  }

  const set = new Set();
  const alvo = new Set(telefones);
  for (const l of readLocal()) {
    if (
      alvo.has(l.telefone) &&
      (!l.status || l.status === 'enviado') &&
      l.dialog_id === String(dialogId) &&
      isSameMonthBR(l.enviado_em)
    ) {
      set.add(`${l.telefone}|${l.id_cadastro || ''}`);
    }
  }
  return set;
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

// Busca APENAS disparos com sucesso que ainda NÃO foram marcados como pagos
async function getPendingPaymentChecks(batchId = null, month = null) {
  if (pool) {
    const validMonth = month && /^\d{4}-\d{2}$/.test(month) ? month : null;
    const res = await pool.query(
      `WITH com_chave AS (
         SELECT
           id,
           id_cadastro,
           fatura_id,
           nome,
           telefone,
           valor_num,
           enviado_em,
           COALESCE(pago, FALSE) AS pago,
           COALESCE(
             batch_id,
             'legacy_' || TO_CHAR(enviado_em AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD') || '_' || COALESCE(dialog_id, 'geral')
           ) AS cohort_id,
           COALESCE(
             NULLIF(NULLIF(TRIM(id_cadastro), ''), '-'),
             telefone
           ) || '_' || TO_CHAR(enviado_em AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM') AS chave_fatura
         FROM dispatch_logs
         WHERE (status = 'enviado' OR status IS NULL)
           AND id_cadastro IS NOT NULL
           AND id_cadastro <> ''
           AND ($2::varchar IS NULL OR TO_CHAR(enviado_em AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM') = $2)
       ),
       faturas_ja_pagas AS (
         SELECT DISTINCT chave_fatura
         FROM com_chave
         WHERE pago = TRUE
       )
       SELECT
         MAX(c.id) AS id,
         MAX(c.id_cadastro) AS id_cadastro,
         MAX(c.fatura_id) AS fatura_id,
         MAX(c.nome) AS nome,
         MAX(c.telefone) AS telefone,
         MAX(c.valor_num) AS valor_num,
         MIN(c.enviado_em) AS enviado_em
       FROM com_chave c
       WHERE c.pago = FALSE
         AND c.chave_fatura NOT IN (SELECT chave_fatura FROM faturas_ja_pagas)
         AND ($1::varchar IS NULL OR c.cohort_id = $1)
       GROUP BY c.chave_fatura
       ORDER BY MAX(c.enviado_em) DESC`,
      [batchId || null, validMonth]
    );
    return res.rows;
  }
  return readLocal().filter(l => (!l.status || l.status === 'enviado') && !l.pago && l.id_cadastro);
}

async function getPaidRecordsToRecalibrate(month = null) {
  if (!pool) return [];
  const validMonth = month && /^\d{4}-\d{2}$/.test(month) ? month : null;
  const res = await pool.query(
    `WITH com_chave AS (
       SELECT
         id,
         id_cadastro,
         fatura_id,
         nome,
         telefone,
         enviado_em,
         COALESCE(
           NULLIF(NULLIF(TRIM(id_cadastro), ''), '-'),
           telefone
         ) || '_' || TO_CHAR(enviado_em AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM') AS chave_fatura
       FROM dispatch_logs
       WHERE (status = 'enviado' OR status IS NULL)
         AND pago = TRUE
         AND id_cadastro IS NOT NULL
         AND id_cadastro <> ''
         AND ($1::varchar IS NULL OR TO_CHAR(enviado_em AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM') = $1)
     )
     SELECT
       MAX(id) AS id,
       MAX(id_cadastro) AS id_cadastro,
       MAX(fatura_id) AS fatura_id,
       MAX(nome) AS nome,
       MAX(telefone) AS telefone,
       MIN(enviado_em) AS enviado_em
     FROM com_chave
     GROUP BY chave_fatura
     ORDER BY MAX(enviado_em) DESC`,
    [validMonth]
  );
  return res.rows;
}

async function saveDispatchBatch(batch) {
  if (!pool) return;
  await pool.query(
    `INSERT INTO dispatch_batches (
       id, nome, origem, filtro, dialog_id, dialog_label, operador,
       data_prev_inicio, data_prev_fim, total_elegiveis, total_carregado, criado_em
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
     ON CONFLICT (id) DO UPDATE SET
       nome = EXCLUDED.nome,
       dialog_id = EXCLUDED.dialog_id,
       dialog_label = EXCLUDED.dialog_label,
       data_prev_inicio = COALESCE(EXCLUDED.data_prev_inicio, dispatch_batches.data_prev_inicio),
       data_prev_fim = COALESCE(EXCLUDED.data_prev_fim, dispatch_batches.data_prev_fim),
       total_elegiveis = COALESCE(EXCLUDED.total_elegiveis, dispatch_batches.total_elegiveis),
       total_carregado = COALESCE(EXCLUDED.total_carregado, dispatch_batches.total_carregado)`,
    [
      batch.id,
      batch.nome,
      batch.origem || 'powerbi',
      batch.filtro || 'todos',
      batch.dialogId || null,
      batch.dialogLabel || null,
      batch.operador || null,
      batch.dataPrevInicio || null,
      batch.dataPrevFim || null,
      batch.totalElegiveis || 0,
      batch.totalCarregado || 0
    ]
  );
}

async function saveLog(entry) {
  const status = entry.status || 'enviado';
  const valorNum = parseValorNum(entry.valor);

  if (pool) {
    await pool.query(
      `INSERT INTO dispatch_logs
        (telefone, nome, nome_fantasia, id_cadastro, fatura_id, valor, valor_num, link_pagamento, dialog_id, chat_id, agente_id, tag, status, erro, operador, batch_id, batch_nome, tag_inadimplente_aplicada, data_previsao_cancelamento)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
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
        entry.operador || null,
        entry.batch_id || null,
        entry.batch_nome || null,
        Boolean(entry.tag_inadimplente_aplicada),
        entry.data_previsao_cancelamento || null
      ]
    );
    return;
  }
  const logs = readLocal();
  logs.push({ ...entry, status, valor_num: valorNum, pago: false, recuperado: false, enviado_em: new Date().toISOString() });
  writeLocal(logs);
}

async function markPaymentStatus(id, { pago, recuperado, dataPagamento, valorRecuperado, tagPagoAplicada }) {
  if (pool) {
    const res = await pool.query(
      `UPDATE dispatch_logs
       SET pago = $1,
           recuperado = $2,
           data_pagamento = $3,
           valor_recuperado = $4,
           detectado_em = NOW(),
           tag_pago_aplicada = COALESCE($5, tag_pago_aplicada)
       WHERE id = $6
       RETURNING fatura_id, id_cadastro, enviado_em`,
      [
        pago,
        recuperado,
        dataPagamento || null,
        valorRecuperado || 0,
        typeof tagPagoAplicada === 'boolean' ? tagPagoAplicada : null,
        id
      ]
    );

    const row = res.rows[0];
    if (pago && row) {
      if (row.fatura_id) {
        await pool.query(
          `UPDATE dispatch_logs
           SET pago = TRUE,
               recuperado = TRUE,
               data_pagamento = COALESCE($1, data_pagamento),
               valor_recuperado = GREATEST(COALESCE(valor_recuperado, 0), $2),
               detectado_em = COALESCE(detectado_em, NOW())
           WHERE fatura_id = $3
             AND (status = 'enviado' OR status IS NULL)`,
          [dataPagamento || null, valorRecuperado || 0, row.fatura_id]
        );
      }
      if (row.id_cadastro) {
        await pool.query(
          `UPDATE dispatch_logs
           SET pago = TRUE,
               recuperado = TRUE,
               data_pagamento = COALESCE($1, data_pagamento),
               valor_recuperado = GREATEST(COALESCE(valor_recuperado, 0), $2),
               detectado_em = COALESCE(detectado_em, NOW())
           WHERE id_cadastro = $3
             AND DATE_TRUNC('month', enviado_em AT TIME ZONE 'America/Sao_Paulo') =
                 DATE_TRUNC('month', $4::timestamptz AT TIME ZONE 'America/Sao_Paulo')
             AND (status = 'enviado' OR status IS NULL)`,
          [dataPagamento || null, valorRecuperado || 0, row.id_cadastro, row.enviado_em]
        );
      }
    }
  }
}

async function getPendingRetroactiveTagSync() {
  if (!pool) return [];
  const res = await pool.query(`
    SELECT
      telefone,
      MAX(nome) AS nome,
      BOOL_OR(COALESCE(pago, FALSE)) AS ja_pagou,
      BOOL_AND(COALESCE(tag_pago_aplicada, FALSE)) AS tag_pago_ok,
      BOOL_AND(COALESCE(tag_inadimplente_aplicada, FALSE)) AS tag_inad_ok
    FROM dispatch_logs
    WHERE (status = 'enviado' OR status IS NULL)
      AND telefone IS NOT NULL
      AND telefone <> ''
    GROUP BY telefone
    HAVING
      (BOOL_OR(COALESCE(pago, FALSE)) = TRUE AND BOOL_AND(COALESCE(tag_pago_aplicada, FALSE)) = FALSE)
      OR
      (BOOL_OR(COALESCE(pago, FALSE)) = FALSE AND BOOL_AND(COALESCE(tag_inadimplente_aplicada, FALSE)) = FALSE)
    ORDER BY MAX(enviado_em) DESC
  `);
  return res.rows;
}

async function markRetroactiveTagApplied(telefone, tipo) {
  if (!pool) return;
  if (tipo === 'pago') {
    await pool.query(
      `UPDATE dispatch_logs
       SET tag_pago_aplicada = TRUE
       WHERE telefone = $1 AND (status = 'enviado' OR status IS NULL)`,
      [telefone]
    );
  } else {
    await pool.query(
      `UPDATE dispatch_logs
       SET tag_inadimplente_aplicada = TRUE
       WHERE telefone = $1 AND (status = 'enviado' OR status IS NULL)`,
      [telefone]
    );
  }
}

async function getRecentHistory(limit = 10000, month = null) {
  const validMonth = month && /^\d{4}-\d{2}$/.test(month) ? month : null;
  if (pool) {
    if (validMonth) {
      const res = await pool.query(
        `SELECT * FROM dispatch_logs
         WHERE TO_CHAR(enviado_em AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM') = $1
           AND (status IN ('enviado', 'erro') OR status IS NULL)
         ORDER BY enviado_em DESC LIMIT $2`,
        [validMonth, limit]
      );
      return res.rows;
    }
    const res = await pool.query(
      `SELECT * FROM dispatch_logs
       WHERE (status IN ('enviado', 'erro') OR status IS NULL)
       ORDER BY enviado_em DESC LIMIT $1`,
      [limit]
    );
    return res.rows;
  }
  return readLocal()
    .filter(l => (!validMonth || String(l.enviado_em || '').startsWith(validMonth)) && (!l.status || ['enviado', 'erro'].includes(l.status)))
    .sort((a, b) => new Date(b.enviado_em) - new Date(a.enviado_em))
    .slice(0, limit);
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

async function getDispatchCostConfig() {
  if (pool) {
    const res = await pool.query(
      `SELECT value_json, updated_by, updated_at FROM app_settings WHERE key = $1`,
      [COST_CONFIG_KEY]
    );
    const row = res.rows[0];
    if (!row) {
      return { ...DEFAULT_COST_CONFIG, updatedBy: null, updatedAt: null };
    }
    return {
      ...normalizeCostConfig(row.value_json),
      updatedBy: row.updated_by || null,
      updatedAt: row.updated_at || null
    };
  }
  try {
    const all = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    const entry = all[COST_CONFIG_KEY];
    if (!entry) return { ...DEFAULT_COST_CONFIG, updatedBy: null, updatedAt: null };
    return {
      ...normalizeCostConfig(entry.value),
      updatedBy: entry.updatedBy || null,
      updatedAt: entry.updatedAt || null
    };
  } catch {
    return { ...DEFAULT_COST_CONFIG, updatedBy: null, updatedAt: null };
  }
}

async function saveDispatchCostConfig(rawConfig, operador = null) {
  const clean = normalizeCostConfig(rawConfig);
  const now = new Date().toISOString();
  if (pool) {
    const res = await pool.query(
      `INSERT INTO app_settings (key, value_json, updated_by, updated_at)
       VALUES ($1, $2::jsonb, $3, NOW())
       ON CONFLICT (key) DO UPDATE SET
         value_json = EXCLUDED.value_json,
         updated_by = EXCLUDED.updated_by,
         updated_at = NOW()
       RETURNING value_json, updated_by, updated_at`,
      [COST_CONFIG_KEY, JSON.stringify(clean), operador || null]
    );
    const row = res.rows[0];
    return {
      ...normalizeCostConfig(row.value_json),
      updatedBy: row.updated_by || null,
      updatedAt: row.updated_at || null
    };
  }
  let all = {};
  try { all = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch {}
  all[COST_CONFIG_KEY] = { value: clean, updatedBy: operador || null, updatedAt: now };
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(all, null, 2), 'utf8');
  return { ...clean, updatedBy: operador || null, updatedAt: now };
}

async function resetDispatchCostConfig(operador = null) {
  return saveDispatchCostConfig(DEFAULT_COST_CONFIG, operador);
}

const DIALOG_CATALOG_KEY = 'custom_dialog_catalog';
const DIALOG_CAT_LABELS = {
  somente_leitura: 'Somente Leitura',
  bloqueado: 'Bloqueado',
  cancelado: 'Cancelado',
  outro: 'Outro'
};

function normalizeDialogEntry(raw = {}) {
  const id = String(raw.id || '').trim().toLowerCase();
  if (!/^[a-f0-9]{24}$/.test(id)) {
    throw new Error('O ID do diálogo no ChatGuru precisa ter 24 caracteres hexadecimais.');
  }

  const code = String(raw.code || '')
    .trim()
    .replace(/\s+/g, '_')
    .slice(0, 80);
  if (!code) {
    throw new Error('Informe um código identificador para o diálogo (ex.: m31_bloqueado_30dias).');
  }

  const allowedCats = ['somente_leitura', 'bloqueado', 'cancelado', 'outro'];
  const categoria = allowedCats.includes(raw.categoria) ? raw.categoria : 'outro';
  const tipoCusto = String(raw.tipoCusto || '').toLowerCase() === 'marketing' ? 'marketing' : 'utility';

  const allowedFilters = ['', 'somente_leitura', 'bloqueado', 'cancelado', 'cancelamento_estimado'];
  const filtroSugerido = allowedFilters.includes(raw.filtroSugerido) ? raw.filtroSugerido : '';

  const label = String(raw.label || '').trim().slice(0, 120)
    || `${code} (${DIALOG_CAT_LABELS[categoria]})`;

  const previewTemplate = String(raw.previewTemplate ?? '').slice(0, 4000);

  return { id, code, label, categoria, tipoCusto, filtroSugerido, previewTemplate };
}

async function getDialogCatalogConfig() {
  const empty = { dialogs: [], overrides: {}, updatedBy: null, updatedAt: null };
  if (pool) {
    const res = await pool.query(
      `SELECT value_json, updated_by, updated_at FROM app_settings WHERE key = $1`,
      [DIALOG_CATALOG_KEY]
    );
    const row = res.rows[0];
    if (!row || !row.value_json) return empty;
    return {
      dialogs: Array.isArray(row.value_json.dialogs) ? row.value_json.dialogs : [],
      overrides: (row.value_json.overrides && typeof row.value_json.overrides === 'object')
        ? row.value_json.overrides
        : {},
      updatedBy: row.updated_by || null,
      updatedAt: row.updated_at || null
    };
  }
  try {
    const all = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    const entry = all[DIALOG_CATALOG_KEY];
    if (!entry || !entry.value) return empty;
    return {
      dialogs: Array.isArray(entry.value.dialogs) ? entry.value.dialogs : [],
      overrides: (entry.value.overrides && typeof entry.value.overrides === 'object')
        ? entry.value.overrides
        : {},
      updatedBy: entry.updatedBy || null,
      updatedAt: entry.updatedAt || null
    };
  } catch {
    return empty;
  }
}

async function saveDialogCatalogConfig({ dialogs = [], overrides = {} }, operador = null) {
  const clean = {
    dialogs: Array.isArray(dialogs) ? dialogs : [],
    overrides: (overrides && typeof overrides === 'object') ? overrides : {}
  };
  const now = new Date().toISOString();

  if (pool) {
    const res = await pool.query(
      `INSERT INTO app_settings (key, value_json, updated_by, updated_at)
       VALUES ($1, $2::jsonb, $3, NOW())
       ON CONFLICT (key) DO UPDATE SET
         value_json = EXCLUDED.value_json,
         updated_by = EXCLUDED.updated_by,
         updated_at = NOW()
       RETURNING value_json, updated_by, updated_at`,
      [DIALOG_CATALOG_KEY, JSON.stringify(clean), operador || null]
    );
    const row = res.rows[0];
    return {
      dialogs: row.value_json.dialogs || [],
      overrides: row.value_json.overrides || {},
      updatedBy: row.updated_by || null,
      updatedAt: row.updated_at || null
    };
  }

  let all = {};
  try { all = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch {}
  all[DIALOG_CATALOG_KEY] = { value: clean, updatedBy: operador || null, updatedAt: now };
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(all, null, 2), 'utf8');
  return { ...clean, updatedBy: operador || null, updatedAt: now };
}

function getEffectiveMarketingDialogIds(dialogConfig = null) {
  const set = new Set(MARKETING_DIALOG_IDS);
  const cfg = dialogConfig || { dialogs: [], overrides: {} };

  for (const d of (cfg.dialogs || [])) {
    if (!d?.id) continue;
    if (d.tipoCusto === 'marketing') {
      set.add(d.id);
      if (d.code) set.add(d.code);
    } else if (d.tipoCusto === 'utility') {
      set.delete(d.id);
      if (d.code) set.delete(d.code);
    }
  }

  for (const [id, ov] of Object.entries(cfg.overrides || {})) {
    if (!ov || !ov.tipoCusto) continue;
    if (ov.tipoCusto === 'marketing') {
      set.add(id);
    } else if (ov.tipoCusto === 'utility') {
      set.delete(id);
      if (id === '6b229f9c96fe113f093bf194') set.delete('m30_reativacao_cancelados');
    }
  }

  return Array.from(set);
}

async function getRecentSentChatsForDialog(dialogId, limit = 3) {
  if (!pool || !dialogId) return [];
  const res = await pool.query(
    `SELECT chat_id, enviado_em, nome, valor, id_cadastro
     FROM dispatch_logs
     WHERE dialog_id = $1
       AND (status = 'enviado' OR status IS NULL)
       AND chat_id IS NOT NULL
       AND chat_id <> ''
     ORDER BY enviado_em DESC
     LIMIT $2`,
    [String(dialogId), limit]
  );
  return res.rows;
}

async function getDashboardStats(period = 'all', batchId = null, month = null) {
  const costConfig = await getDispatchCostConfig();
  const dialogConfig = await getDialogCatalogConfig();
  const effectiveMarketingIds = getEffectiveMarketingDialogIds(dialogConfig);
  if (pool) {
    const validMonth = month && /^\d{4}-\d{2}$/.test(month) ? month : null;
    let dateFilter = 'TRUE';
    if (period === 'day') {
      dateFilter = `DATE(enviado_em AT TIME ZONE 'America/Sao_Paulo') = DATE(NOW() AT TIME ZONE 'America/Sao_Paulo')`;
    } else if (period === 'week') {
      dateFilter = `enviado_em >= NOW() - INTERVAL '7 days'`;
    } else if (period === 'month') {
      dateFilter = `DATE_TRUNC('month', enviado_em AT TIME ZONE 'America/Sao_Paulo') = DATE_TRUNC('month', NOW() AT TIME ZONE 'America/Sao_Paulo')`;
    }

    const params = [batchId || null, validMonth];
    const batchCondition = `AND ($1::varchar IS NULL OR COALESCE(batch_id, 'legacy_' || TO_CHAR(enviado_em AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD') || '_' || COALESCE(dialog_id, 'geral')) = $1)`;
    const monthCondition = `AND ($2::varchar IS NULL OR TO_CHAR(enviado_em AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM') = $2)`;

    const kpiRes = await pool.query(`
      WITH filtered AS (
        SELECT
          *,
          COALESCE(
            NULLIF(NULLIF(TRIM(id_cadastro), ''), '-'),
            telefone
          ) || '_' || TO_CHAR(enviado_em AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM') AS chave_fatura
        FROM dispatch_logs
        WHERE ${dateFilter} ${batchCondition} ${monthCondition}
      ),
      faturas_unicas AS (
        SELECT
          chave_fatura,
          MAX(valor_num) AS valor_cobrado_fatura,
          BOOL_OR(COALESCE(recuperado, FALSE)) AS fatura_recuperada,
          MAX(valor_recuperado) FILTER (WHERE recuperado = TRUE) AS valor_recuperado_fatura,
          MIN(
            CASE
              WHEN recuperado = TRUE THEN
                CASE
                  WHEN data_pagamento >= enviado_em
                    THEN EXTRACT(EPOCH FROM (data_pagamento - enviado_em))
                  WHEN (data_pagamento + INTERVAL '3 hours') >= enviado_em
                    THEN EXTRACT(EPOCH FROM ((data_pagamento + INTERVAL '3 hours') - enviado_em))
                  WHEN detectado_em >= enviado_em
                    THEN EXTRACT(EPOCH FROM (detectado_em - enviado_em))
                  ELSE NULL
                END
              ELSE NULL
            END
          ) AS tempo_seg
        FROM filtered
        WHERE status = 'enviado' OR status IS NULL
        GROUP BY chave_fatura
      )
      SELECT
        (SELECT COUNT(*)::int FROM filtered WHERE status = 'enviado' OR status IS NULL) AS total_enviados,
        (SELECT COUNT(*)::int FROM filtered WHERE status = 'erro') AS total_erros,
        (SELECT COUNT(*)::int FROM filtered WHERE status = 'duplicado') AS total_duplicados,
        (SELECT COUNT(*)::int FROM filtered WHERE status = 'sem_fatura') AS total_sem_fatura,
        COUNT(*)::int AS total_clientes_cobrados,
        COALESCE(SUM(valor_cobrado_fatura), 0)::float AS valor_total_cobrado,
        COUNT(*) FILTER (WHERE fatura_recuperada = TRUE)::int AS total_recuperados,
        COALESCE(SUM(valor_recuperado_fatura) FILTER (WHERE fatura_recuperada = TRUE), 0)::float AS valor_total_recuperado,
        COUNT(*) FILTER (WHERE fatura_recuperada = FALSE)::int AS pendentes_verificacao,
        COALESCE(AVG(tempo_seg) FILTER (WHERE fatura_recuperada = TRUE), 0)::float AS tempo_medio_segundos
      FROM faturas_unicas
    `, params);

    const dailyFilter = (period === 'all' && !batchId && !validMonth)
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
      WHERE ${dailyFilter} ${batchCondition} ${monthCondition}
      GROUP BY dia, data_ord
      ORDER BY data_ord ASC
    `, params);

    const errorsRes = await pool.query(`
      SELECT
        COALESCE(LEFT(erro, 65), 'Erro desconhecido') AS motivo,
        COUNT(*)::int AS qtd
      FROM dispatch_logs
      WHERE status = 'erro' AND ${dateFilter} ${batchCondition} ${monthCondition}
      GROUP BY motivo
      ORDER BY qtd DESC
      LIMIT 6
    `, params);

    const batchesRes = await pool.query(`
      SELECT
        COALESCE(
          l.batch_id,
          'legacy_' || TO_CHAR(l.enviado_em AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD') || '_' || COALESCE(l.dialog_id, 'geral')
        ) AS batch_id,
        MAX(COALESCE(
          b.nome,
          l.batch_nome,
          'Lote ' || TO_CHAR(l.enviado_em AT TIME ZONE 'America/Sao_Paulo', 'DD/MM/YYYY')
        )) AS batch_nome,
        MAX(${TEMPLATE_NAME_SQL}) AS template_label,
        MAX(b.data_prev_inicio) AS data_prev_inicio,
        MAX(b.data_prev_fim) AS data_prev_fim,
        MAX(b.total_elegiveis)::int AS total_elegiveis,
        MIN(NULLIF(TRIM(l.data_previsao_cancelamento), '')) AS prev_canc_min,
        MAX(NULLIF(TRIM(l.data_previsao_cancelamento), '')) AS prev_canc_max,
        COUNT(*)::int AS total_enviados,
        MIN(l.enviado_em) AS iniciado_em
      FROM dispatch_logs l
      LEFT JOIN dispatch_batches b ON b.id = l.batch_id
      WHERE (l.status = 'enviado' OR l.status IS NULL)
        AND ($1::varchar IS NULL OR TO_CHAR(l.enviado_em AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM') = $1)
      GROUP BY 1
      ORDER BY MIN(l.enviado_em) DESC
      LIMIT 250
    `, [validMonth]);

    const heatmapRes = await pool.query(`
      WITH filtered AS (
        SELECT
          *,
          COALESCE(
            NULLIF(NULLIF(TRIM(id_cadastro), ''), '-'),
            telefone
          ) || '_' || TO_CHAR(enviado_em AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM') AS chave_fatura
        FROM dispatch_logs
        WHERE ${dateFilter} ${batchCondition} ${monthCondition}
      ),
      faturas_pagas AS (
        SELECT
          chave_fatura,
          MAX(valor_recuperado) FILTER (WHERE recuperado = TRUE) AS valor_rec,
          MIN(
            CASE
              WHEN data_pagamento IS NOT NULL
                AND (
                  EXTRACT(HOUR FROM (data_pagamento AT TIME ZONE 'America/Sao_Paulo')) <> 0
                  OR EXTRACT(MINUTE FROM (data_pagamento AT TIME ZONE 'America/Sao_Paulo')) <> 0
                  OR EXTRACT(SECOND FROM (data_pagamento AT TIME ZONE 'America/Sao_Paulo')) <> 0
                )
                THEN data_pagamento AT TIME ZONE 'America/Sao_Paulo'
              WHEN detectado_em IS NOT NULL
                THEN detectado_em AT TIME ZONE 'America/Sao_Paulo'
              ELSE COALESCE(data_pagamento, enviado_em) AT TIME ZONE 'America/Sao_Paulo'
            END
          ) AS ts_local
        FROM filtered
        WHERE (status = 'enviado' OR status IS NULL)
          AND recuperado = TRUE
        GROUP BY chave_fatura
      )
      SELECT
        EXTRACT(DOW FROM ts_local)::int AS dow,
        EXTRACT(HOUR FROM ts_local)::int AS hora,
        COUNT(*)::int AS qtd,
        COALESCE(SUM(valor_rec), 0)::float AS valor
      FROM faturas_pagas
      WHERE ts_local IS NOT NULL
      GROUP BY 1, 2
      ORDER BY 1, 2
    `, params);

    const dailyPaymentsRes = await pool.query(`
      WITH filtered AS (
        SELECT
          *,
          COALESCE(
            NULLIF(NULLIF(TRIM(id_cadastro), ''), '-'),
            telefone
          ) || '_' || TO_CHAR(enviado_em AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM') AS chave_fatura
        FROM dispatch_logs
        WHERE ${dateFilter} ${batchCondition} ${monthCondition}
      ),
      faturas_pagas AS (
        SELECT
          chave_fatura,
          MAX(valor_recuperado) FILTER (WHERE recuperado = TRUE) AS valor_rec,
          MIN(
            CASE
              WHEN data_pagamento IS NOT NULL
                AND EXTRACT(HOUR FROM (data_pagamento AT TIME ZONE 'UTC')) = 0
                AND EXTRACT(MINUTE FROM (data_pagamento AT TIME ZONE 'UTC')) = 0
                AND EXTRACT(SECOND FROM (data_pagamento AT TIME ZONE 'UTC')) = 0
                THEN (data_pagamento AT TIME ZONE 'UTC')
              WHEN data_pagamento IS NOT NULL
                THEN (data_pagamento AT TIME ZONE 'America/Sao_Paulo')
              WHEN detectado_em IS NOT NULL
                THEN (detectado_em AT TIME ZONE 'America/Sao_Paulo')
              ELSE (enviado_em AT TIME ZONE 'America/Sao_Paulo')
            END
          ) AS ts_pag
        FROM filtered
        WHERE (status = 'enviado' OR status IS NULL)
          AND recuperado = TRUE
        GROUP BY chave_fatura
      )
      SELECT
        TO_CHAR(ts_pag, 'DD/MM') AS dia,
        TO_CHAR(ts_pag, 'DD/MM/YYYY') AS data_completa,
        TO_CHAR(ts_pag, 'YYYY-MM-DD') AS data_ord,
        EXTRACT(DOW FROM ts_pag)::int AS dow,
        COUNT(*)::int AS qtd,
        COALESCE(SUM(valor_rec), 0)::float AS valor
      FROM faturas_pagas
      WHERE ts_pag IS NOT NULL
      GROUP BY 1, 2, 3, 4
      ORDER BY 3 ASC
    `, params);

    const hourlyBuckets = Array.from({ length: 24 }, (_, h) => ({
      hora: h,
      label: `${String(h).padStart(2, '0')}h`,
      qtd: 0,
      valor: 0
    }));

    for (const row of heatmapRes.rows) {
      const h = Number(row.hora);
      if (hourlyBuckets[h]) {
        hourlyBuckets[h].qtd += Number(row.qtd || 0);
        hourlyBuckets[h].valor += Number(row.valor || 0);
      }
    }

    const totalPagosHorarios = hourlyBuckets.reduce((acc, b) => acc + b.qtd, 0);
    let acumulado = 0;
    const hourlyDistribution = hourlyBuckets.map(b => {
      acumulado += b.qtd;
      return {
        ...b,
        pctTotal: totalPagosHorarios > 0 ? Number(((b.qtd / totalPagosHorarios) * 100).toFixed(1)) : 0,
        pctAcumulado: totalPagosHorarios > 0 ? Number(((acumulado / totalPagosHorarios) * 100).toFixed(1)) : 0
      };
    });

    const costRes = await pool.query(`
      SELECT
        COUNT(*)::int AS total_disparos,
        COUNT(*) FILTER (
          WHERE COALESCE(NULLIF(TRIM(l.dialog_id), ''), b.dialog_id, '') = ANY($3::text[])
        )::int AS disparos_marketing,
        COUNT(*) FILTER (
          WHERE COALESCE(NULLIF(TRIM(l.dialog_id), ''), b.dialog_id, '') <> ALL($3::text[])
        )::int AS disparos_utility
      FROM (
        SELECT id, dialog_id, batch_id
        FROM dispatch_logs
        WHERE (status = 'enviado' OR status IS NULL)
          AND ${dateFilter} ${batchCondition} ${monthCondition}
      ) l
      LEFT JOIN dispatch_batches b ON b.id = l.batch_id
    `, [...params, effectiveMarketingIds]);

    return {
      kpis: kpiRes.rows[0],
      daily: dailyRes.rows,
      topErrors: errorsRes.rows,
      batches: batchesRes.rows,
      heatmapMatrix: heatmapRes.rows,
      hourlyDistribution,
      dailyPayments: dailyPaymentsRes.rows,
      costConfig,
      costBreakdown: {
        ...(costRes.rows[0] || { total_disparos: 0, disparos_utility: 0, disparos_marketing: 0 }),
        marketing_dialog_ids: effectiveMarketingIds
      }
    };
  }

  return {
    kpis: {
      total_enviados: 0, total_erros: 0, total_duplicados: 0,
      valor_total_cobrado: 0, total_recuperados: 0, valor_total_recuperado: 0,
      pendentes_verificacao: 0, tempo_medio_segundos: 0
    },
    daily: [],
    topErrors: [],
    batches: [],
    heatmapMatrix: [],
    hourlyDistribution: [],
    dailyPayments: [],
    totalPagosHorarios: 0,
    costConfig,
    costBreakdown: {
      total_disparos: 0,
      disparos_utility: 0,
      disparos_marketing: 0,
      marketing_dialog_ids: effectiveMarketingIds
    }
  };
}

const AUTH_FILE = path.join(DATA_DIR, 'auth.json');

async function saveAuthSession(session) {
  const encAccess = security.encryptSecret(session.accessToken);
  const encRefresh = security.encryptSecret(session.refreshToken);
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
      [encAccess, encRefresh, session.expiresAt || 0, session.userEmail || null]
    );
    return;
  }
  fs.writeFileSync(AUTH_FILE, JSON.stringify({ ...session, accessToken: encAccess, refreshToken: encRefresh }, null, 2), 'utf8');
}

async function loadAuthSession() {
  if (pool) {
    const res = await pool.query(`SELECT * FROM auth_session WHERE id = 1`);
    const row = res.rows[0];
    if (!row || !row.access_token) return null;
    return {
      accessToken: security.decryptSecret(row.access_token),
      refreshToken: security.decryptSecret(row.refresh_token),
      expiresAt: Number(row.expires_at || 0),
      userEmail: row.user_email
    };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
    if (!raw || !raw.accessToken) return null;
    return {
      ...raw,
      accessToken: security.decryptSecret(raw.accessToken),
      refreshToken: security.decryptSecret(raw.refreshToken)
    };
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
  const encAccess = security.encryptSecret(session.accessToken);
  const encRefresh = security.encryptSecret(session.refreshToken);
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
      [sessionId, encAccess, encRefresh, session.expiresAt || 0, session.userEmail || null]
    );
    return;
  }
  fs.writeFileSync(
    path.join(DATA_DIR, `${sessionId}.json`),
    JSON.stringify({ ...session, accessToken: encAccess, refreshToken: encRefresh }, null, 2),
    'utf8'
  );
}

async function getNamedAuthSession(sessionId) {
  if (pool) {
    const res = await pool.query('SELECT * FROM auth_sessions WHERE id = $1', [sessionId]);
    if (!res.rows.length) return null;
    const r = res.rows[0];
    return {
      accessToken: security.decryptSecret(r.access_token),
      refreshToken: security.decryptSecret(r.refresh_token),
      expiresAt: Number(r.expires_at || 0),
      userEmail: r.user_email
    };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(DATA_DIR, `${sessionId}.json`), 'utf8'));
    if (!raw) return null;
    return {
      ...raw,
      accessToken: security.decryptSecret(raw.accessToken),
      refreshToken: security.decryptSecret(raw.refreshToken)
    };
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

async function saveAiKnowledgeBase({ referenceAgentId, referenceAgentName, chatsAnalyzed, audiosAnalyzed, analyzedChatIds, playbookJson }) {
  if (pool) {
    const res = await pool.query(
      `INSERT INTO ai_knowledge_base (reference_agent_id, reference_agent_name, chats_analyzed, audios_analyzed, analyzed_chat_ids, playbook_json, updated_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, NOW())
       RETURNING *`,
      [
        referenceAgentId,
        referenceAgentName,
        chatsAnalyzed,
        audiosAnalyzed,
        JSON.stringify(analyzedChatIds || []),
        JSON.stringify(playbookJson)
      ]
    );
    return res.rows[0];
  }
  const item = {
    id: Date.now(),
    reference_agent_id: referenceAgentId,
    reference_agent_name: referenceAgentName,
    chats_analyzed: chatsAnalyzed,
    audios_analyzed: audiosAnalyzed,
    analyzed_chat_ids: analyzedChatIds || [],
    playbook_json: playbookJson,
    updated_at: new Date().toISOString()
  };
  fs.writeFileSync(path.join(DATA_DIR, 'ai_kb.json'), JSON.stringify(item, null, 2), 'utf8');
  return item;
}

async function getLatestAiKnowledgeBase() {
  if (pool) {
    const res = await pool.query(`SELECT * FROM ai_knowledge_base ORDER BY updated_at DESC LIMIT 1`);
    return res.rows[0] || null;
  }
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'ai_kb.json'), 'utf8'));
  } catch {
    return null;
  }
}

async function saveAiAgentAudit({ agentId, agentName, chatsAnalyzed, audiosAnalyzed, scoreGeral, reportJson }) {
  if (pool) {
    const res = await pool.query(
      `INSERT INTO ai_agent_audits (agent_id, agent_name, chats_analyzed, audios_analyzed, score_geral, report_json, created_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, NOW())
       RETURNING *`,
      [agentId, agentName, chatsAnalyzed, audiosAnalyzed, scoreGeral, JSON.stringify(reportJson)]
    );
    return res.rows[0];
  }
  const f = path.join(DATA_DIR, 'ai_audits.json');
  let list = [];
  try { list = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
  const item = {
    id: Date.now(),
    agent_id: agentId,
    agent_name: agentName,
    chats_analyzed: chatsAnalyzed,
    audios_analyzed: audiosAnalyzed,
    score_geral: scoreGeral,
    report_json: reportJson,
    created_at: new Date().toISOString()
  };
  list.unshift(item);
  fs.writeFileSync(f, JSON.stringify(list.slice(0, 100), null, 2), 'utf8');
  return item;
}

async function getLatestAiAgentAudit(agentId) {
  if (!agentId) return null;
  if (pool) {
    const res = await pool.query(
      `SELECT * FROM ai_agent_audits WHERE agent_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [String(agentId)]
    );
    return res.rows[0] || null;
  }
  try {
    const list = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'ai_audits.json'), 'utf8'));
    return list.find(a => String(a.agent_id) === String(agentId)) || null;
  } catch {
    return null;
  }
}

async function getAiAuditsByAgent(agentId = null, limit = 40) {
  if (pool) {
    const res = await pool.query(
      `SELECT * FROM ai_agent_audits
       WHERE ($1::varchar IS NULL OR agent_id = $1)
       ORDER BY created_at DESC
       LIMIT $2`,
      [agentId || null, limit]
    );
    return res.rows;
  }
  try {
    const list = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'ai_audits.json'), 'utf8'));
    return (agentId ? list.filter(a => String(a.agent_id) === String(agentId)) : list).slice(0, limit);
  } catch {
    return [];
  }
}

const localUserSessions = new Map();

async function createUserSession({ rawToken, userEmail, ipAddress, userAgent, ttlMs }) {
  const tokenHash = security.hashToken(rawToken);
  const expiresAt = new Date(Date.now() + ttlMs);
  if (pool) {
    await pool.query(
      `INSERT INTO user_sessions (token_hash, user_email, ip_address, user_agent, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [tokenHash, userEmail, ipAddress || '', String(userAgent || '').slice(0, 250), expiresAt]
    );
    return;
  }
  localUserSessions.set(tokenHash, { userEmail, ipAddress, expiresAt: expiresAt.getTime() });
}

async function validateUserSession(rawToken) {
  if (!rawToken) return null;
  const tokenHash = security.hashToken(rawToken);
  if (pool) {
    const res = await pool.query(
      `SELECT user_email, ip_address, expires_at
       FROM user_sessions
       WHERE token_hash = $1 AND expires_at > NOW()`,
      [tokenHash]
    );
    return res.rows[0] || null;
  }
  const item = localUserSessions.get(tokenHash);
  if (!item || Date.now() > item.expiresAt) {
    localUserSessions.delete(tokenHash);
    return null;
  }
  return { user_email: item.userEmail, ip_address: item.ipAddress };
}

async function deleteUserSession(rawToken) {
  if (!rawToken) return;
  const tokenHash = security.hashToken(rawToken);
  if (pool) {
    await pool.query(`DELETE FROM user_sessions WHERE token_hash = $1`, [tokenHash]);
    return;
  }
  localUserSessions.delete(tokenHash);
}

async function recordAuditLog({ operador, ip, acao, detalhes }) {
  if (!pool) return;
  await pool.query(
    `INSERT INTO security_audit_logs (operador, ip, acao, detalhes)
     VALUES ($1, $2, $3, $4)`,
    [operador || 'sistema', ip || '', acao, String(detalhes || '').slice(0, 600)]
  ).catch(() => {});
}

async function getRecentAuditLogs(limit = 50) {
  if (!pool) return [];
  const res = await pool.query(
    `SELECT id, operador, ip, acao, detalhes, criado_em
     FROM security_audit_logs
     ORDER BY criado_em DESC
     LIMIT $1`,
    [limit]
  );
  return res.rows;
}

async function isPhoneOptedOut(telefone) {
  if (!telefone || !pool) return false;
  const res = await pool.query(`SELECT 1 FROM lgpd_optouts WHERE telefone = $1 LIMIT 1`, [String(telefone)]);
  return res.rows.length > 0;
}

async function getOptedOutPhonesSet(telefones) {
  if (!telefones || !telefones.length || !pool) return new Set();
  const res = await pool.query(
    `SELECT telefone FROM lgpd_optouts WHERE telefone = ANY($1::varchar[])`,
    [telefones]
  );
  return new Set(res.rows.map(r => r.telefone));
}

async function addLgpdOptOut({ telefone, idCadastro, motivo, operador }) {
  if (!pool) return;
  await pool.query(
    `INSERT INTO lgpd_optouts (telefone, id_cadastro, motivo, registrado_por, criado_em)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (telefone) DO UPDATE SET
       motivo = EXCLUDED.motivo,
       registrado_por = EXCLUDED.registrado_por,
       criado_em = NOW()`,
    [telefone, idCadastro || null, motivo || 'Solicitação do titular (LGPD Art. 18)', operador || 'operador']
  );
}

async function removeLgpdOptOut(telefone) {
  if (!pool) return;
  await pool.query(`DELETE FROM lgpd_optouts WHERE telefone = $1`, [telefone]);
}

async function listLgpdOptouts() {
  if (!pool) return [];
  const res = await pool.query(
    `SELECT telefone, id_cadastro, motivo, registrado_por, criado_em
     FROM lgpd_optouts
     ORDER BY criado_em DESC
     LIMIT 200`
  );
  return res.rows;
}

// Direito ao Esquecimento / Anonimização (LGPD Art. 18, IV / GDPR Art. 17)
async function anonymizeDataSubject({ telefone, idCadastro, operador }) {
  if (!pool) return { updatedRows: 0 };
  const conditions = [];
  const params = [];

  if (telefone) {
    params.push(telefone);
    conditions.push(`telefone = $${params.length}`);
  }
  if (idCadastro) {
    params.push(String(idCadastro));
    conditions.push(`id_cadastro = $${params.length}`);
  }
  if (!conditions.length) throw new Error('Informe o telefone ou ID do cadastro para anonimizar.');

  const whereClause = conditions.join(' OR ');

  const phonesRes = await pool.query(
    `SELECT DISTINCT telefone, id_cadastro FROM dispatch_logs WHERE (${whereClause}) AND telefone NOT LIKE 'ANON_%'`,
    params
  );

  for (const row of phonesRes.rows) {
    if (row.telefone && /^\d+$/.test(row.telefone)) {
      await addLgpdOptOut({
        telefone: row.telefone,
        idCadastro: row.id_cadastro,
        motivo: 'Anonimização / Direito ao Esquecimento (LGPD Art. 18)',
        operador
      });
    }
  }

  const updateRes = await pool.query(
    `UPDATE dispatch_logs
     SET nome = '[ANONIMIZADO LGPD]',
         nome_fantasia = '[ANONIMIZADO LGPD]',
         telefone = 'ANON_' || LEFT(MD5(telefone), 10),
         link_pagamento = NULL,
         erro = CASE WHEN erro IS NOT NULL THEN '[REMOVIDO LGPD]' ELSE NULL END
     WHERE (${whereClause})`,
    params
  );

  return { updatedRows: updateRes.rowCount || 0 };
}

// Relatório de Acesso do Titular (DSAR — LGPD Art. 18, II / GDPR Art. 15)
async function exportDataSubjectReport({ telefone, idCadastro }) {
  if (!pool) return { registros: [], optOut: null };
  const conditions = [];
  const params = [];

  if (telefone) {
    params.push(telefone);
    conditions.push(`telefone = $${params.length}`);
  }
  if (idCadastro) {
    params.push(String(idCadastro));
    conditions.push(`id_cadastro = $${params.length}`);
  }
  if (!conditions.length) throw new Error('Informe telefone ou ID do cadastro.');

  const logsRes = await pool.query(
    `SELECT id, telefone, nome, nome_fantasia, id_cadastro, fatura_id, valor, dialog_id, status, pago, recuperado, data_pagamento, enviado_em
     FROM dispatch_logs
     WHERE ${conditions.join(' OR ')}
     ORDER BY enviado_em DESC`,
    params
  );

  const optRes = telefone
    ? await pool.query(`SELECT * FROM lgpd_optouts WHERE telefone = $1`, [telefone])
    : { rows: [] };

  return {
    geradoEm: new Date().toISOString(),
    controlador: 'Next Fit — Operação de Retenção e Cobrança',
    baseLegal: 'Execução de Contrato e Proteção ao Crédito (LGPD Art. 7º, V e X / GDPR Art. 6(1)(b))',
    prazoRetencao: '180 dias para dados pessoais identificáveis (anonimização automática após o prazo)',
    optOutAtivo: optRes.rows[0] || null,
    totalRegistros: logsRes.rows.length,
    registros: logsRes.rows
  };
}

// Política de Retenção e Expurgo Automático (LGPD Art. 15 e 16 / GDPR Art. 5(1)(e))
async function runDataRetentionCleanup(retentionDays = 180) {
  if (!pool) return { anonymizedLogs: 0 };

  await pool.query(`DELETE FROM user_sessions WHERE expires_at <= NOW()`).catch(() => {});
  await pool.query(`DELETE FROM security_audit_logs WHERE criado_em < NOW() - INTERVAL '365 days'`).catch(() => {});

  const res = await pool.query(
    `UPDATE dispatch_logs
     SET nome = '[EXPURGADO RETENCAO 180D]',
         nome_fantasia = '[EXPURGADO RETENCAO 180D]',
         telefone = 'RET_' || LEFT(MD5(telefone), 10),
         link_pagamento = NULL
     WHERE enviado_em < NOW() - ($1::int * INTERVAL '1 day')
       AND nome NOT LIKE '[%'`,
    [retentionDays]
  );

  const count = res.rowCount || 0;
  if (count > 0) {
    console.log(`[LGPD-RETENTION] ${count} registros antigos (> ${retentionDays} dias) anonimizados automaticamente.`);
  }
  return { anonymizedLogs: count };
}

async function getSentLogsForChatAudit({ batchId = null, month = null, date = null } = {}) {
  if (!pool) return [];
  const validMonth = month && /^\d{4}-\d{2}$/.test(String(month).trim()) ? String(month).trim() : null;
  const validDate = date && /^\d{4}-\d{2}-\d{2}$/.test(String(date).trim()) ? String(date).trim() : null;

  const res = await pool.query(
    `SELECT
       l.id,
       l.id_cadastro,
       l.nome,
       l.telefone,
       l.chat_id,
       l.batch_id,
       COALESCE(b.nome, l.batch_nome, '') AS batch_nome,
       ${TEMPLATE_NAME_SQL} AS template_label,
       l.dialog_id,
       l.enviado_em
     FROM dispatch_logs l
     LEFT JOIN dispatch_batches b ON b.id = l.batch_id
     WHERE (l.status = 'enviado' OR l.status IS NULL)
       AND (
         $1::varchar IS NULL OR
         COALESCE(
           l.batch_id,
           'legacy_' || TO_CHAR(l.enviado_em AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD') || '_' || COALESCE(l.dialog_id, 'geral')
         ) = $1
       )
       AND ($2::varchar IS NULL OR TO_CHAR(l.enviado_em AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM') = $2)
       AND ($3::varchar IS NULL OR TO_CHAR(l.enviado_em AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD') = $3)
     ORDER BY l.enviado_em DESC`,
    [batchId || null, validMonth, validDate]
  );
  return res.rows;
}

const SCHEDULES_FILE = path.join(DATA_DIR, 'schedules.json');

function readLocalSchedules() {
  try { return JSON.parse(fs.readFileSync(SCHEDULES_FILE, 'utf8')); } catch { return []; }
}

function writeLocalSchedules(list) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(SCHEDULES_FILE, JSON.stringify(list, null, 2), 'utf8');
}

async function createScheduledDispatch(entry) {
  const rows = Array.isArray(entry.rows) ? entry.rows : [];
  const totalPrevisto = Number.isFinite(Number(entry.totalPrevisto))
    ? Number(entry.totalPrevisto)
    : rows.length;

  if (pool) {
    const res = await pool.query(
      `INSERT INTO scheduled_dispatches (
         nome, origem, filtro, dialog_id, dialog_label, agente_id, tag, lote,
         data_prev_inicio, data_prev_fim, mes_referencia, rows_json, total_previsto,
         run_at, status, criado_por, criado_em
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, 'agendado', $15, NOW())
       RETURNING id, nome, origem, filtro, dialog_id, dialog_label, agente_id, tag, lote,
                 data_prev_inicio, data_prev_fim, mes_referencia, total_previsto,
                 total_prontos, sheet_id, run_at, status, erro, criado_por, criado_em`,
      [
        entry.nome,
        entry.origem || 'powerbi',
        entry.filtro || 'todos',
        entry.dialogId,
        entry.dialogLabel || entry.dialogId,
        entry.agenteId || null,
        entry.tag || '',
        parseInt(entry.lote || 0, 10) || 0,
        entry.dataPrevInicio || null,
        entry.dataPrevFim || null,
        entry.mesReferencia || null,
        JSON.stringify(rows),
        totalPrevisto,
        entry.runAt,
        entry.criadoPor || null
      ]
    );
    return res.rows[0];
  }

  const list = readLocalSchedules();
  const item = {
    id: Date.now(),
    nome: entry.nome,
    origem: entry.origem || 'powerbi',
    filtro: entry.filtro || 'todos',
    dialog_id: entry.dialogId,
    dialog_label: entry.dialogLabel || entry.dialogId,
    agente_id: entry.agenteId || null,
    tag: entry.tag || '',
    lote: parseInt(entry.lote || 0, 10) || 0,
    data_prev_inicio: entry.dataPrevInicio || null,
    data_prev_fim: entry.dataPrevFim || null,
    mes_referencia: entry.mesReferencia || null,
    rows_json: rows,
    total_previsto: totalPrevisto,
    total_prontos: null,
    sheet_id: null,
    run_at: new Date(entry.runAt).toISOString(),
    status: 'agendado',
    erro: null,
    criado_por: entry.criadoPor || null,
    criado_em: new Date().toISOString(),
    started_at: null,
    finished_at: null
  };
  list.push(item);
  writeLocalSchedules(list);
  const { rows_json, ...pub } = item;
  return pub;
}

async function listScheduledDispatches(limit = 40) {
  if (pool) {
    const res = await pool.query(
      `SELECT id, nome, origem, filtro, dialog_id, dialog_label, agente_id, tag, lote,
              data_prev_inicio, data_prev_fim, mes_referencia, total_previsto,
              total_prontos, sheet_id, run_at, status, erro, criado_por, criado_em,
              started_at, finished_at
       FROM scheduled_dispatches
       ORDER BY
         CASE status WHEN 'executando' THEN 0 WHEN 'agendado' THEN 1 ELSE 2 END,
         CASE WHEN status IN ('agendado', 'executando') THEN run_at END ASC,
         COALESCE(finished_at, run_at) DESC
       LIMIT $1`,
      [limit]
    );
    return res.rows;
  }

  const order = { executando: 0, agendado: 1 };
  return readLocalSchedules()
    .map(({ rows_json, ...pub }) => pub)
    .sort((a, b) => {
      const oa = order[a.status] ?? 2;
      const ob = order[b.status] ?? 2;
      if (oa !== ob) return oa - ob;
      if (oa < 2) return new Date(a.run_at) - new Date(b.run_at);
      return new Date(b.finished_at || b.run_at) - new Date(a.finished_at || a.run_at);
    })
    .slice(0, limit);
}

async function getScheduledDispatchById(id) {
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) return null;
  if (pool) {
    const res = await pool.query(`SELECT * FROM scheduled_dispatches WHERE id = $1`, [numId]);
    return res.rows[0] || null;
  }
  return readLocalSchedules().find(s => Number(s.id) === numId) || null;
}

async function claimDueScheduledDispatches(limit = 5) {
  if (pool) {
    const res = await pool.query(
      `WITH due AS (
         SELECT id
         FROM scheduled_dispatches
         WHERE status = 'agendado' AND run_at <= NOW()
         ORDER BY run_at ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE scheduled_dispatches s
       SET status = 'executando',
           started_at = NOW(),
           erro = NULL
       FROM due
       WHERE s.id = due.id
       RETURNING s.*`,
      [limit]
    );
    return res.rows;
  }

  const now = Date.now();
  const list = readLocalSchedules();
  const claimed = [];
  for (const s of list.sort((a, b) => new Date(a.run_at) - new Date(b.run_at))) {
    if (claimed.length >= limit) break;
    if (s.status === 'agendado' && new Date(s.run_at).getTime() <= now) {
      s.status = 'executando';
      s.started_at = new Date().toISOString();
      s.erro = null;
      claimed.push({ ...s });
    }
  }
  if (claimed.length) writeLocalSchedules(list);
  return claimed;
}

async function claimScheduledDispatchById(id) {
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) return null;
  if (pool) {
    const res = await pool.query(
      `UPDATE scheduled_dispatches
       SET status = 'executando', started_at = NOW(), erro = NULL
       WHERE id = $1 AND status = 'agendado'
       RETURNING *`,
      [numId]
    );
    return res.rows[0] || null;
  }

  const list = readLocalSchedules();
  const item = list.find(s => Number(s.id) === numId && s.status === 'agendado');
  if (!item) return null;
  item.status = 'executando';
  item.started_at = new Date().toISOString();
  item.erro = null;
  writeLocalSchedules(list);
  return { ...item };
}

async function updateScheduledDispatchRunAt(id, runAt, nome = null) {
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) return null;
  if (pool) {
    const res = await pool.query(
      `UPDATE scheduled_dispatches
       SET run_at = $1,
           nome = COALESCE(NULLIF($2, ''), nome)
       WHERE id = $3 AND status = 'agendado'
       RETURNING id, nome, origem, filtro, dialog_id, dialog_label, total_previsto, run_at, status`,
      [runAt, nome ? String(nome).trim() : null, numId]
    );
    return res.rows[0] || null;
  }

  const list = readLocalSchedules();
  const item = list.find(s => Number(s.id) === numId && s.status === 'agendado');
  if (!item) return null;
  item.run_at = new Date(runAt).toISOString();
  if (nome && String(nome).trim()) item.nome = String(nome).trim();
  writeLocalSchedules(list);
  const { rows_json, ...pub } = item;
  return pub;
}

async function finishScheduledDispatch(id, { status, sheetId = null, totalProntos = null, erro = null, clearRows = true }) {
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) return null;
  if (pool) {
    const res = await pool.query(
      `UPDATE scheduled_dispatches
       SET status = $1,
           sheet_id = COALESCE($2, sheet_id),
           total_prontos = COALESCE($3, total_prontos),
           erro = $4,
           finished_at = NOW(),
           rows_json = CASE WHEN $5::boolean THEN '[]'::jsonb ELSE rows_json END
       WHERE id = $6
       RETURNING id, nome, status, sheet_id, total_prontos, erro, finished_at`,
      [status, sheetId, totalProntos, erro ? String(erro).slice(0, 500) : null, Boolean(clearRows), numId]
    );
    return res.rows[0] || null;
  }

  const list = readLocalSchedules();
  const item = list.find(s => Number(s.id) === numId);
  if (!item) return null;
  item.status = status;
  if (sheetId !== null) item.sheet_id = sheetId;
  if (totalProntos !== null) item.total_prontos = totalProntos;
  item.erro = erro ? String(erro).slice(0, 500) : null;
  item.finished_at = new Date().toISOString();
  if (clearRows) item.rows_json = [];
  writeLocalSchedules(list);
  const { rows_json, ...pub } = item;
  return pub;
}

async function cancelScheduledDispatch(id) {
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) return null;
  if (pool) {
    const res = await pool.query(
      `UPDATE scheduled_dispatches
       SET status = 'cancelado',
           finished_at = NOW(),
           rows_json = '[]'::jsonb
       WHERE id = $1 AND status = 'agendado'
       RETURNING id, nome, status`,
      [numId]
    );
    return res.rows[0] || null;
  }

  const list = readLocalSchedules();
  const item = list.find(s => Number(s.id) === numId && s.status === 'agendado');
  if (!item) return null;
  item.status = 'cancelado';
  item.finished_at = new Date().toISOString();
  item.rows_json = [];
  writeLocalSchedules(list);
  const { rows_json, ...pub } = item;
  return pub;
}

async function deleteScheduledDispatch(id) {
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) return null;
  if (pool) {
    const res = await pool.query(
      `DELETE FROM scheduled_dispatches
       WHERE id = $1 AND status <> 'executando'
       RETURNING id, nome, status`,
      [numId]
    );
    return res.rows[0] || null;
  }

  const list = readLocalSchedules();
  const idx = list.findIndex(s => Number(s.id) === numId && s.status !== 'executando');
  if (idx === -1) return null;
  const [removed] = list.splice(idx, 1);
  writeLocalSchedules(list);
  return { id: removed.id, nome: removed.nome, status: removed.status };
}

async function recoverStuckScheduledDispatches() {
  if (pool) {
    const res = await pool.query(
      `UPDATE scheduled_dispatches
       SET status = 'erro',
           erro = 'Servidor reiniciado durante a preparação do lote — verifique e reagende se necessário.',
           finished_at = NOW()
       WHERE status = 'executando'`
    );
    if (res.rowCount > 0) {
      console.warn(`[SCHEDULER] ${res.rowCount} agendamento(s) interrompido(s) pelo reinício marcado(s) como erro.`);
    }
    return res.rowCount || 0;
  }

  const list = readLocalSchedules();
  let count = 0;
  for (const s of list) {
    if (s.status === 'executando') {
      s.status = 'erro';
      s.erro = 'Servidor reiniciado durante a preparação do lote — verifique e reagende se necessário.';
      s.finished_at = new Date().toISOString();
      count++;
    }
  }
  if (count) writeLocalSchedules(list);
  return count;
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
  clearNamedAuthSession,
  getCohortStats,
  getCohortBatchDetails,
  saveDispatchBatch,
  getSentKeysSet,
  getPendingRetroactiveTagSync,
  markRetroactiveTagApplied,
  saveAiKnowledgeBase,
  getLatestAiKnowledgeBase,
  saveAiAgentAudit,
  getLatestAiAgentAudit,
  getAiAuditsByAgent,
  createUserSession,
  validateUserSession,
  deleteUserSession,
  recordAuditLog,
  getRecentAuditLogs,
  isPhoneOptedOut,
  getOptedOutPhonesSet,
  addLgpdOptOut,
  removeLgpdOptOut,
  listLgpdOptouts,
  anonymizeDataSubject,
  exportDataSubjectReport,
  runDataRetentionCleanup,
  getPaidRecordsToRecalibrate,
  DEFAULT_COST_CONFIG,
  getDispatchCostConfig,
  saveDispatchCostConfig,
  resetDispatchCostConfig,
  getSentLogsForChatAudit,
  normalizeDialogEntry,
  getDialogCatalogConfig,
  saveDialogCatalogConfig,
  getEffectiveMarketingDialogIds,
  getRecentSentChatsForDialog,
  createScheduledDispatch,
  listScheduledDispatches,
  getScheduledDispatchById,
  claimDueScheduledDispatches,
  claimScheduledDispatchById,
  updateScheduledDispatchRunAt,
  finishScheduledDispatch,
  cancelScheduledDispatch,
  deleteScheduledDispatch,
  recoverStuckScheduledDispatches
};