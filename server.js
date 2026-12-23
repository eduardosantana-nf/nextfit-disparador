const express = require('express');
const path = require('path');
const multer = require('multer');
const { parse } = require('csv-parse/sync');
const XLSX = require('xlsx');

const cgWeb = require('./services/chatguru-web');
const aiCoach = require('./services/ai-coach');

const db = require('./services/database');
const nextfit = require('./services/nextfit');
const queue = require('./services/queue');

const powerbi = require('./services/powerbi');

const PORT = process.env.PORT || 3000;

const chatguru = require('./services/chatguru');

const security = require('./services/security');

const app = express();
app.set('trust proxy', 1);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 } // Limite de 10 MB por planilha
});

const loginLimiter = security.createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 6,
  message: 'Muitas tentativas de login. Aguarde 15 minutos.'
});

const apiLimiter = security.createRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 150,
  message: 'Limite de requisições por minuto atingido.'
});

app.use(security.securityHeadersMiddleware);

app.get('/healthz', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.status(200).json({ ok: true });
});

app.use('/api/', apiLimiter);
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const AGENTES = [
  { id: '69cc0f0d439b8ef0ecf9125c', nome: 'Cecilia Rufino', email: 'cecilia.rufino@nextfit.com.br' }
];

async function requireAuth(req, res, next) {
  try {
    const cookies = security.parseCookies(req);
    const rawToken = cookies[security.SESSION_COOKIE_NAME];
    const userSession = await db.validateUserSession(rawToken);

    if (!userSession || !nextfit.getAuthStatus().connected) {
      return res.status(401).json({ error: 'Sessão expirada ou não autenticada. Faça login novamente.' });
    }

    req.operator = {
      email: userSession.user_email,
      ip: security.getClientIp(req),
      rawToken
    };
    next();
  } catch {
    return res.status(401).json({ error: 'Falha na validação da sessão.' });
  }
}

app.get('/api/config', async (req, res) => {
  await nextfit.ensureFreshSession();
  const cookies = security.parseCookies(req);
  const rawToken = cookies[security.SESSION_COOKIE_NAME];
  const userSession = await db.validateUserSession(rawToken);
  const connected = Boolean(userSession && nextfit.getAuthStatus().connected);

  if (!connected) {
    return res.json({
      agentes: [],
      dialogos: [],
      auth: { connected: false }
    });
  }

  res.json({
    agentes: AGENTES,
    dialogos: chatguru.getDialogCatalog(),
    auth: {
      connected: true,
      userEmail: userSession.user_email
    }
  });
});

app.post('/api/auth/login', loginLimiter, async (req, res) => {
  const ip = security.getClientIp(req);
  try {
    const status = await nextfit.loginNextFit(req.body);
    const rawToken = security.generateSessionToken();

    await db.createUserSession({
      rawToken,
      userEmail: status.userEmail,
      ipAddress: ip,
      userAgent: req.headers['user-agent'],
      ttlMs: security.SESSION_TTL_MS
    });

    security.setSessionCookie(res, rawToken);
    await db.recordAuditLog({
      operador: status.userEmail,
      ip,
      acao: 'LOGIN_SUCESSO',
      detalhes: 'Login autenticado com 2FA no painel.'
    });

    res.json({ ok: true, auth: { connected: true, userEmail: status.userEmail } });
  } catch (err) {
    await db.recordAuditLog({
      operador: String(req.body?.username || 'desconhecido'),
      ip,
      acao: 'LOGIN_FALHA',
      detalhes: err.message
    });
    res.status(401).json({ ok: false, error: err.message });
  }
});

app.post('/api/auth/logout', async (req, res) => {
  const cookies = security.parseCookies(req);
  const rawToken = cookies[security.SESSION_COOKIE_NAME];
  const userSession = await db.validateUserSession(rawToken);
  await db.deleteUserSession(rawToken);
  security.clearSessionCookie(res);

  if (userSession) {
    await db.recordAuditLog({
      operador: userSession.user_email,
      ip: security.getClientIp(req),
      acao: 'LOGOUT',
      detalhes: 'Sessão encerrada pelo operador.'
    });
  }
  res.json({ ok: true });
});

app.get('/api/powerbi/status', requireAuth,(req, res) => {
  res.json(powerbi.getAuthStatus());
});

app.post('/api/powerbi/device-login', requireAuth, async (req, res) => {
  try {
    const info = await powerbi.iniciarDeviceLogin();
    res.json({ ok: true, ...info });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/powerbi/logout', requireAuth, async (req, res) => {
  await powerbi.logoutPowerBi();
  res.json({ ok: true });
});

app.post('/api/powerbi/sync', requireAuth, async (req, res) => {
  try {
    await nextfit.ensureFreshSession();
    if (!nextfit.getAuthStatus().connected) {
      return res.status(401).json({ error: 'Conecte sua conta Next Fit ADM antes de puxar os clientes.' });
    }
    if (!powerbi.getAuthStatus().authenticated) {
      return res.status(401).json({ error: 'Conecte sua conta Microsoft Power BI antes de puxar os clientes.' });
    }

    const filtro = req.body.filtro || 'todos';
    const dialogId = String(req.body.dialogId || '').trim();
    if (!dialogId) {
      return res.status(400).json({ error: 'Selecione o template/diálogo que deseja enviar.' });
    }

    const mapaFiltro = {
      todos: 'Todos',
      somente_leitura: 'Somente leitura',
      bloqueado: 'Bloqueados',
      cancelado: 'Cancelados mês',
      cancelamento_estimado: 'Cancelamento estimado'
    };
    const dataInicio = String(req.body.dataCancelamentoInicio || '').trim();
    const dataFim = String(req.body.dataCancelamentoFim || '').trim();
    const fmtCurta = iso => {
      const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      return m ? `${m[3]}/${m[2]}` : iso;
    };
    let sufixoPrev = '';
    if (dataInicio && dataFim) {
      sufixoPrev = dataInicio === dataFim
        ? ` • Prev. ${fmtCurta(dataInicio)}`
        : ` • Prev. ${fmtCurta(dataInicio)}-${fmtCurta(dataFim)}`;
    } else if (dataInicio) {
      sufixoPrev = ` • Prev. >= ${fmtCurta(dataInicio)}`;
    } else if (dataFim) {
      sufixoPrev = ` • Prev. <= ${fmtCurta(dataFim)}`;
    }

    const dataHora = new Date().toLocaleString('pt-BR', {
      timeZone: 'America/Sao_Paulo',
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
    const nomeLote = `PowerBI • ${mapaFiltro[filtro] || filtro}${sufixoPrev} (${dataHora})`;

    const rawRows = await powerbi.buscarClientesBI({ filtroStatus: filtro });
    const rows = aplicarFiltrosPlanilha(rawRows, req.body);

    if (!rows.length) {
      if (!rawRows.length) {
        return res.status(400).json({
          error: 'O Power BI retornou 0 registros nessa consulta (verifique se a conexão com o BI está ativa).'
        });
      }
      const porStatus = rawRows.reduce((acc, r) => {
        const st = r.Status || 'Sem status';
        acc[st] = (acc[st] || 0) + 1;
        return acc;
      }, {});
      const resumoStatus = Object.entries(porStatus).map(([k, v]) => `${k}: ${v}`).join(', ');
      return res.status(400).json({
        error: `O BI retornou ${rawRows.length} registros (${resumoStatus}), mas 0 restaram para os filtros selecionados.`
      });
    }

    const result = await queue.enqueueSheet(nomeLote, rows, {
      mesReferencia: /^\d{4}-\d{2}$/.test(String(req.body.mesReferencia || '').trim())
        ? String(req.body.mesReferencia).trim()
        : null,
      origem: 'powerbi',
      agenteId: req.body.agenteId || AGENTES[0].id,
      tag: req.body.tag || '',
      filtro,
      dialogId,
      lote: req.body.lote || 0,
      dataCancelamentoInicio: String(req.body.dataCancelamentoInicio || '').trim() || null,
      dataCancelamentoFim: String(req.body.dataCancelamentoFim || '').trim() || null,
      totalFiltrado: rows.length,
      operador: nextfit.getAuthStatus().userEmail
    });

    res.json({ ok: true, totalLidoBI: rawRows.length, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function deveIgnorarPorDataAgendamento(valor) {
  const bruto = String(valor ?? '').trim();
  if (!bruto) return false;

  const dataISO = normalizarDataISO(valor);
  if (!dataISO) return false;

  const anoAtual = new Date()
    .toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' })
    .slice(0, 4); // Ex: "2026"

  return dataISO.slice(0, 4) >= anoAtual;
}

function aplicarFiltrosPlanilha(rows, body) {
  let filtradas = rows.filter(row => {
    const keyAgendamento = Object.keys(row).find(k => {
      const normKey = k
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .trim().toLowerCase().replace(/\s+/g, ' ');
      return normKey === 'ultimo agendamento' || normKey === 'ultimo_agendamento';
    });
    const valAgendamento = keyAgendamento ? row[keyAgendamento] : '';
    if (deveIgnorarPorDataAgendamento(valAgendamento)) return false;

    const keySolicitacao = Object.keys(row).find(k => {
      const normKey = k
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .trim().toLowerCase().replace(/\s+/g, ' ');
      return (
        normKey === 'solicitacao cancelamento' ||
        normKey === 'solicitacao_cancelamento' ||
        normKey === 'solicitacao de cancelamento' ||
        normKey === 'datasolicitacao'
      );
    });
    const valSolicitacao = keySolicitacao ? row[keySolicitacao] : '';
    if (deveIgnorarPorDataAgendamento(valSolicitacao)) return false;

    return true;
  });

  const filtro = body.filtro || 'todos';
  if (['somente_leitura', 'bloqueado', 'cancelado', 'cancelamento_estimado'].includes(filtro)) {
    filtradas = filtradas.filter(row => {
      // Quando vem do Power BI, a etapa já foi filtrada via ETAPAS.etapas na query QES
      if (row.__fromEtapasBI) return true;
      if (filtro === 'cancelamento_estimado') return true;

      const keyStatus = Object.keys(row).find(k => k.trim().toLowerCase() === 'status');
      const statusBruto = keyStatus ? row[keyStatus] : '';
      const norm = String(statusBruto)
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .trim().toLowerCase();

      if (filtro === 'somente_leitura') return norm.includes('somente leitura');
      if (filtro === 'bloqueado') return norm.includes('bloqueado');
      return norm.includes('cancelado');
    });
  }

  const dataInicio = String(body.dataCancelamentoInicio || '').trim();
  const dataFim = String(body.dataCancelamentoFim || '').trim();
  if (dataInicio || dataFim) {
    filtradas = filtradas.filter(row => {
      const keyPrev = Object.keys(row).find(k => {
        const normKey = k
          .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
          .trim().toLowerCase().replace(/\s+/g, ' ');
        return normKey === 'previsao de cancelamento' || normKey === 'previsao_de_cancelamento';
      });
      const prevBruta = keyPrev ? row[keyPrev] : '';
      const dataISO = normalizarDataISO(prevBruta);
      if (!dataISO) return false;
      if (dataInicio && dataISO < dataInicio) return false;
      if (dataFim && dataISO > dataFim) return false;
      return true;
    });
  }

  return filtradas;
}

function normalizarDataISO(valor) {
  if (valor === null || valor === undefined || valor === '') return '';

  // Data serial do Excel (ex: 46364)
  if (typeof valor === 'number' && valor > 20000) {
    const dt = new Date(Math.round((valor - 25569) * 86400 * 1000));
    return dt.toISOString().slice(0, 10);
  }

  const str = String(valor).trim();

  // Formato ISO: YYYY-MM-DD
  const iso = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) {
    return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`;
  }

  // Formato com barra: MM/DD/YYYY (padrão da planilha) ou DD/MM/YYYY
  const slash = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (slash) {
    const p1 = parseInt(slash[1], 10);
    const p2 = parseInt(slash[2], 10);
    const ano = slash[3];

    // Se p1 > 12, é garantido que está em DD/MM/YYYY; caso contrário, usa MM/DD/YYYY
    const mes = p1 > 12 ? p2 : p1;
    const dia = p1 > 12 ? p1 : p2;

    return `${ano}-${String(mes).padStart(2, '0')}-${String(dia).padStart(2, '0')}`;
  }

  return '';
}

app.post('/api/upload', requireAuth, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Nenhum arquivo enviado.' });

    const ext = path.extname(req.file.originalname).toLowerCase();
    let rows = [];

    if (ext === '.csv') {
      const text = req.file.buffer.toString('utf8');
      rows = parse(text, { columns: true, skip_empty_lines: true, relax_column_count: true, bom: true });
    } else if (ext === '.xlsx' || ext === '.xls') {
      const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
      const ws = wb.Sheets[wb.SheetNames[0]];
      rows = XLSX.utils.sheet_to_json(ws, { defval: '' });
    } else {
      return res.status(400).json({ error: 'Formato não suportado. Envie .csv ou .xlsx.' });
    }

    if (!rows.length) return res.status(400).json({ error: 'A planilha está vazia.' });

    const filtro = req.body.filtro || 'todos';
    const dialogId = String(req.body.dialogId || '').trim();
    if (!dialogId) {
      return res.status(400).json({ error: 'Selecione o template/diálogo que deseja enviar.' });
    }

    const mapaFiltro = {
      todos: 'Todos',
      somente_leitura: 'Somente leitura',
      bloqueado: 'Bloqueados',
      cancelado: 'Cancelados mês',
      cancelamento_estimado: 'Cancelamento estimado'
    };

    rows = aplicarFiltrosPlanilha(rows, req.body);

    if (!rows.length) {
      return res.status(400).json({ error: 'Nenhum cliente da planilha atende aos filtros selecionados.' });
    }

    const result = await queue.enqueueSheet(req.file.originalname, rows, {
      mesReferencia: /^\d{4}-\d{2}$/.test(String(req.body.mesReferencia || '').trim())
        ? String(req.body.mesReferencia).trim()
        : null,
      agenteId: req.body.agenteId || AGENTES[0].id,
      tag: req.body.tag || '',
      filtro,
      dialogId,
      lote: req.body.lote || 0,
      dataCancelamentoInicio: String(req.body.dataCancelamentoInicio || '').trim() || null,
      dataCancelamentoFim: String(req.body.dataCancelamentoFim || '').trim() || null,
      totalFiltrado: rows.length,
      operador: nextfit.getAuthStatus().userEmail
    });

    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/history', requireAuth, async (req, res) => {
  try {
    const month = String(req.query.month || '').trim() || null;
    const rows = await db.getRecentHistory(10000, month);
    res.json({ rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/dashboard', requireAuth, async (req, res) => {
  try {
    const period = ['day', 'week', 'month', 'all'].includes(req.query.period) ? req.query.period : 'all';
    const batchId = String(req.query.batchId || '').trim() || null;
    const month = String(req.query.month || '').trim() || null;
    const stats = await db.getDashboardStats(period, batchId, month);
    stats.usdRate = await resolverUsdRate(stats.costConfig);
    res.json(stats);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/dashboard/cost-config', requireAuth, async (req, res) => {
  try {
    const costConfig = await db.getDispatchCostConfig();
    const usdRate = await resolverUsdRate(costConfig);
    res.json({ ok: true, costConfig, usdRate });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/dashboard/cost-config', requireAuth, async (req, res) => {
  try {
    const operador = req.operator?.email || nextfit.getAuthStatus().userEmail || 'operador';
    const isReset = Boolean(req.body?.reset);
    const costConfig = isReset
      ? await db.resetDispatchCostConfig(operador)
      : await db.saveDispatchCostConfig(req.body || {}, operador);
    const usdRate = await resolverUsdRate(costConfig);

    await db.recordAuditLog({
      operador,
      ip: req.operator.ip,
      acao: isReset ? 'TARIFAS_CUSTO_RESET' : 'TARIFAS_CUSTO_ATUALIZADAS',
      detalhes: `Utility: US$ ${costConfig.utilityMetaUsd} | Mkt: US$ ${costConfig.marketingMetaUsd} | Gupshup: US$ ${costConfig.gupshupFeeUsd} | IOF: ${costConfig.taxPct}% | Câmbio: ${costConfig.autoUsdBrl ? `Auto (${usdRate.rate.toFixed(4)})` : `Manual R$ ${costConfig.usdBrl}`}`
    });

    res.json({ ok: true, costConfig, usdRate });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

const USD_CACHE_TTL_MS = 15 * 60 * 1000;
let usdRateCache = { rate: null, source: null, updatedAt: null, expiresAt: 0 };

async function obterCotacaoUsdBrl(forceRefresh = false) {
  if (!forceRefresh && usdRateCache.rate && Date.now() < usdRateCache.expiresAt) {
    return {
      rate: usdRateCache.rate,
      source: usdRateCache.source,
      updatedAt: usdRateCache.updatedAt,
      isLive: true
    };
  }

  // 1. AwesomeAPI (cotação comercial USD/BRL)
  try {
    const res = await fetch('https://economia.awesomeapi.com.br/json/last/USD-BRL', {
      signal: AbortSignal.timeout(4000)
    });
    if (res.ok) {
      const json = await res.json();
      const pair = json?.USDBRL;
      const rate = parseFloat(pair?.ask || pair?.bid);
      if (Number.isFinite(rate) && rate > 0) {
        const ts = Number(pair?.timestamp) * 1000;
        const updatedAt = Number.isFinite(ts) && ts > 0 ? new Date(ts).toISOString() : new Date().toISOString();
        usdRateCache = { rate, source: 'AwesomeAPI', updatedAt, expiresAt: Date.now() + USD_CACHE_TTL_MS };
        return { rate, source: 'AwesomeAPI', updatedAt, isLive: true };
      }
    }
  } catch (err) {
    console.warn('[FX] Falha na AwesomeAPI:', err.message);
  }

  // 2. Fallback: Open ER API
  try {
    const res = await fetch('https://open.er-api.com/v6/latest/USD', {
      signal: AbortSignal.timeout(4000)
    });
    if (res.ok) {
      const json = await res.json();
      const rate = Number(json?.rates?.BRL);
      if (Number.isFinite(rate) && rate > 0) {
        const ts = Number(json?.time_last_update_unix) * 1000;
        const updatedAt = Number.isFinite(ts) && ts > 0 ? new Date(ts).toISOString() : new Date().toISOString();
        usdRateCache = { rate, source: 'Open ER API', updatedAt, expiresAt: Date.now() + USD_CACHE_TTL_MS };
        return { rate, source: 'Open ER API', updatedAt, isLive: true };
      }
    }
  } catch (err) {
    console.warn('[FX] Falha na Open ER API:', err.message);
  }

  // 3. Se as duas APIs falharem, reaproveita o último câmbio válido em memória
  if (usdRateCache.rate) {
    return {
      rate: usdRateCache.rate,
      source: `${usdRateCache.source} (cache)`,
      updatedAt: usdRateCache.updatedAt,
      isLive: false
    };
  }

  return null;
}

async function resolverUsdRate(costConfig) {
  if (costConfig?.autoUsdBrl !== false) {
    const live = await obterCotacaoUsdBrl();
    if (live) return live;
    return {
      rate: Number(costConfig?.usdBrl || 5.5),
      source: 'Fallback banco',
      updatedAt: costConfig?.updatedAt || null,
      isLive: false
    };
  }
  return {
    rate: Number(costConfig?.usdBrl || 5.5),
    source: 'Manual',
    updatedAt: costConfig?.updatedAt || null,
    isLive: false
  };
}

app.get('/api/dashboard/bi-metrics', requireAuth, async (req, res) => {
  try {
    if (!powerbi.getAuthStatus().authenticated) {
      return res.json({ connected: false });
    }
    const metrics = await powerbi.buscarMetricasDesempenhoBI();
    res.json({ connected: true, ...metrics });
  } catch (err) {
    res.status(500).json({ connected: true, error: err.message });
  }
});

let syncJob = {
  running: false,
  mode: 'payments', // 'payments' | 'tags'
  current: 0,
  total: 0,
  percent: 0,
  novosPagos: 0,
  novosRecuperados: 0,
  pagosAtualizados: 0,
  inadimplentesAtualizados: 0,
  erros: 0,
  primeiroErro: null,
  finishedAt: 0
};

function emitSyncState() {
  queue.broadcast('sync_progress', { ...syncJob });
}

app.get('/api/dashboard/sync-status', requireAuth, (req, res) => {
  res.json(syncJob);
});

app.post('/api/dashboard/sync-payments', requireAuth, async (req, res) => {
  if (syncJob.running) {
    return res.status(409).json({ error: 'Já existe uma sincronização em andamento.' });
  }

  try {
    const batchId = req.body?.batchId || null;
    const month = req.body?.month || null;
    const pendentes = await db.getPendingPaymentChecks(batchId, month);
    const total = pendentes.length;

    if (total === 0) {
      syncJob = {
        running: false,
        mode: 'payments',
        current: 0,
        total: 0,
        percent: 100,
        novosPagos: 0,
        novosRecuperados: 0,
        pagosAtualizados: 0,
        inadimplentesAtualizados: 0,
        erros: 0,
        primeiroErro: null,
        finishedAt: Date.now()
      };
      return res.json({ ok: true, started: false, total: 0 });
    }

    syncJob = {
      running: true,
      mode: 'payments',
      current: 0,
      total,
      percent: 0,
      novosPagos: 0,
      novosRecuperados: 0,
      pagosAtualizados: 0,
      inadimplentesAtualizados: 0,
      erros: 0,
      primeiroErro: null,
      finishedAt: 0
    };
    emitSyncState();

    // Responde imediatamente para não travar a requisição HTTP no Render
    res.json({ ok: true, started: true, total });

    // Processa em segundo plano atualizando SSE e /sync-status a cada fatura
    (async () => {
      try {
        for (let i = 0; i < total; i++) {
          const item = pendentes[i];
          try {
            const result = await nextfit.verificarPagamento(item.id_cadastro, item.enviado_em, item.fatura_id);
            if (result.pago) {
              let tagPagoAplicada = false;
              try {
                await chatguru.aplicarTagPago(item.telefone);
                tagPagoAplicada = true;
              } catch (tagErr) {
                console.warn(`[SYNC] Aviso ao aplicar tag pago em ${security.maskPhone(item.telefone)}:`, tagErr.message);
              }
              await db.markPaymentStatus(item.id, { ...result, tagPagoAplicada });
              syncJob.novosPagos++;
              if (result.recuperado) syncJob.novosRecuperados++;
            }
          } catch (err) {
            syncJob.erros++;
            if (!syncJob.primeiroErro) syncJob.primeiroErro = err.message;
            console.error(`[SYNC] Erro cadastro ${item.id_cadastro}:`, err.message);
          }

          syncJob.current = i + 1;
          syncJob.percent = Math.round((syncJob.current / total) * 100);
          emitSyncState();
        }
      } finally {
        syncJob.running = false;
        syncJob.percent = 100;
        syncJob.finishedAt = Date.now();
        emitSyncState();
      }
    })();
  } catch (err) {
    syncJob.running = false;
    emitSyncState();
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/dashboard/recalibrate-times', requireAuth, async (req, res) => {
  if (syncJob.running) {
    return res.status(409).json({ error: 'Já existe uma sincronização em andamento.' });
  }

  try {
    const month = req.body?.month || null;
    const registros = await db.getPaidRecordsToRecalibrate(month);
    const total = registros.length;

    if (total === 0) {
      return res.json({ ok: true, started: false, total: 0 });
    }

    syncJob = {
      running: true,
      mode: 'recalibrate',
      current: 0,
      total,
      percent: 0,
      novosPagos: 0,
      novosRecuperados: 0,
      pagosAtualizados: 0,
      inadimplentesAtualizados: 0,
      erros: 0,
      primeiroErro: null,
      finishedAt: 0
    };
    emitSyncState();

    res.json({ ok: true, started: true, total });

    (async () => {
      try {
        for (let i = 0; i < total; i++) {
          const item = registros[i];
          try {
            const result = await nextfit.verificarPagamento(item.id_cadastro, item.enviado_em, item.fatura_id);
            if (result.pago && result.dataPagamento) {
              await db.markPaymentStatus(item.id, result);
              syncJob.novosPagos++;
            }
          } catch (err) {
            syncJob.erros++;
            if (!syncJob.primeiroErro) syncJob.primeiroErro = err.message;
          }

          syncJob.current = i + 1;
          syncJob.percent = Math.round((syncJob.current / total) * 100);
          emitSyncState();
        }
      } finally {
        syncJob.running = false;
        syncJob.percent = 100;
        syncJob.finishedAt = Date.now();
        emitSyncState();
      }
    })();
  } catch (err) {
    syncJob.running = false;
    emitSyncState();
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/chatguru/sync-tags-retroactive', requireAuth, async (req, res) => {
  if (syncJob.running) {
    return res.status(409).json({ error: 'Já existe uma sincronização em andamento.' });
  }

  try {
    const pendentes = await db.getPendingRetroactiveTagSync();
    const total = pendentes.length;

    if (total === 0) {
      return res.json({ ok: true, started: false, total: 0 });
    }

    syncJob = {
      running: true,
      mode: 'tags',
      current: 0,
      total,
      percent: 0,
      novosPagos: 0,
      novosRecuperados: 0,
      pagosAtualizados: 0,
      inadimplentesAtualizados: 0,
      erros: 0,
      primeiroErro: null,
      finishedAt: 0
    };
    emitSyncState();

    res.json({ ok: true, started: true, total });

    (async () => {
      try {
        for (let i = 0; i < total; i++) {
          const item = pendentes[i];
          try {
            if (item.ja_pagou) {
              await chatguru.aplicarTagPago(item.telefone);
              await db.markRetroactiveTagApplied(item.telefone, 'pago');
              syncJob.pagosAtualizados++;
            } else {
              await chatguru.aplicarTagInadimplente(item.telefone);
              await db.markRetroactiveTagApplied(item.telefone, 'inadimplente');
              syncJob.inadimplentesAtualizados++;
            }
          } catch (err) {
            syncJob.erros++;
            if (!syncJob.primeiroErro) syncJob.primeiroErro = err.message;
            console.error(`[TAGS] Erro telefone ${security.maskPhone(item.telefone)}:`, err.message);
          }

          syncJob.current = i + 1;
          syncJob.percent = Math.round((syncJob.current / total) * 100);
          syncJob.novosRecuperados = syncJob.pagosAtualizados + syncJob.inadimplentesAtualizados;
          emitSyncState();
        }
      } finally {
        syncJob.running = false;
        syncJob.percent = 100;
        syncJob.finishedAt = Date.now();
        emitSyncState();
      }
    })();
  } catch (err) {
    syncJob.running = false;
    emitSyncState();
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/cohort', requireAuth, async (req, res) => {
  try {
    const month = String(req.query.month || '').trim() || null;
    const data = await db.getCohortStats(month);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/cohort/:batchId', requireAuth, async (req, res) => {
  try {
    const detail = await db.getCohortBatchDetails(req.params.batchId);
    res.json(detail);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/queue/approve/:sheetId', requireAuth, async (req, res) => {
  try {
    await queue.approveSheet(req.params.sheetId);
    await db.recordAuditLog({
      operador: req.operator.email,
      ip: req.operator.ip,
      acao: 'LOTE_APROVADO',
      detalhes: `Lote ${req.params.sheetId} aprovado para disparo.`
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/queue/discard/:sheetId', requireAuth, (req, res) => {
  queue.discardSheet(req.params.sheetId);
  res.json({ ok: true });
});

app.post('/api/queue/pause', requireAuth, (req, res) => { queue.pauseQueue(); res.json({ ok: true }); });
app.post('/api/queue/resume', requireAuth, (req, res) => { queue.resumeQueue(); res.json({ ok: true }); });
app.post('/api/queue/cancel', requireAuth, (req, res) => { queue.cancelQueue(); res.json({ ok: true }); });
app.post('/api/queue/clear', requireAuth, (req, res) => { queue.clearFinished(); res.json({ ok: true }); });

app.post('/api/queue/retry/:id', requireAuth, async (req, res) => {
  try {
    const item = await queue.retryItem(req.params.id, true);
    res.json({ ok: true, item });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/api/queue/retry-duplicates', requireAuth, async (req, res) => {
  try {
    const snap = queue.getSnapshot();
    const duplicados = (snap.items || []).filter(i => i.status === 'duplicado');
    if (!duplicados.length) {
      return res.status(400).json({ ok: false, error: 'Nenhum contato duplicado na sessão atual.' });
    }

    let reenviados = 0;
    let bloqueadosAdm = 0;
    let semFatura = 0;
    const erros = [];

    for (const item of duplicados) {
      try {
        const updated = await queue.retryItem(item.id, true);
        if (updated?.status === 'enviado') reenviados++;
        else if (updated?.status === 'nao_cobrar') bloqueadosAdm++;
        else if (updated?.status === 'sem_fatura') semFatura++;
        else if (updated?.status === 'erro') erros.push(updated.erro || 'Erro no envio');
      } catch (err) {
        erros.push(err.message);
      }
    }

    await db.recordAuditLog({
      operador: req.operator.email,
      ip: req.operator.ip,
      acao: 'REENVIO_DUPLICADOS_LOTE',
      detalhes: `${reenviados}/${duplicados.length} enviados (${bloqueadosAdm} bloqueados ADM, ${semFatura} sem fatura, ${erros.length} erros).`
    });

    res.json({ ok: true, total: duplicados.length, reenviados, bloqueadosAdm, semFatura, erros });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/search', requireAuth, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (!q) return res.json({ session: [], history: [] });

    const digits = q.replace(/\D/g, '');
    const qLower = q.toLowerCase();
    const snap = queue.getSnapshot();

    const session = snap.items.filter(i =>
      (digits && i.telefone && i.telefone.includes(digits)) ||
      (digits && i.telefoneRaw && i.telefoneRaw.replace(/\D/g, '').includes(digits)) ||
      i.nome.toLowerCase().includes(qLower) ||
      String(i.idCadastro) === q
    );

    const history = await db.searchLogs(q);
    res.json({ session, history });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/chatguru-web/status', requireAuth, (req, res) => {
  res.json(cgWeb.getAuthStatus());
});

app.post('/api/chatguru-web/login', requireAuth, async (req, res) => {
  try {
    const result = await cgWeb.loginChatGuru(req.body);
    res.json(result);
  } catch (err) {
    res.status(401).json({ error: err.message });
  }
});

app.post('/api/chatguru-web/logout', requireAuth, async (req, res) => {
  await cgWeb.logoutChatGuru();
  res.json({ ok: true });
});

app.get('/api/chatguru-web/agents', requireAuth, async (req, res) => {
  try {
    const agents = await cgWeb.listarAgentes();
    res.json({ agents });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/chatguru-web/agents', requireAuth, async (req, res) => {
  try {
    const agents = await cgWeb.adicionarAgente(req.body.id, req.body.nome);
    res.json({ ok: true, agents });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/ai-coach/state', requireAuth, async (req, res) => {
  try {
    const agentId = String(req.query.agentId || '').trim() || null;
    const [config, knowledgeBase, audits, agents] = await Promise.all([
      aiCoach.getConfigStatus(),
      db.getLatestAiKnowledgeBase(),
      db.getAiAuditsByAgent(agentId, 40),
      cgWeb.listarAgentes()
    ]);
    res.json({
      cgAuth: cgWeb.getAuthStatus(),
      config,
      knowledgeBase,
      audits,
      agents
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/ai-coach/audits', requireAuth, async (req, res) => {
  try {
    const agentId = String(req.query.agentId || '').trim() || null;
    const audits = await db.getAiAuditsByAgent(agentId, 40);
    res.json({ audits });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/ai-coach/gemini-key', requireAuth, async (req, res) => {
  try {
    const status = await aiCoach.saveGeminiApiKey(req.body.apiKey);
    res.json({ ok: true, ...status });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/ai-coach/update-knowledge', requireAuth, async (req, res) => {
  try {
    const maxChats = Math.min(25, Math.max(5, Number(req.body?.maxChats || 15)));
    const kb = await aiCoach.atualizarBaseConhecimento(maxChats);
    res.json({ ok: true, knowledgeBase: kb });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/ai-coach/audit', requireAuth, async (req, res) => {
  try {
    const { agentId, agentName, maxChats } = req.body;
    if (!agentId) return res.status(400).json({ error: 'Selecione o agente que deseja auditar.' });
    const audit = await aiCoach.auditarAgente(
      String(agentId),
      String(agentName || 'Agente'),
      Math.min(25, Math.max(5, Number(maxChats || 15)))
    );
    res.json({ ok: true, audit });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/lgpd/overview', requireAuth, async (req, res) => {
  try {
    const [optouts, auditLogs] = await Promise.all([
      db.listLgpdOptouts(),
      db.getRecentAuditLogs(40)
    ]);
    res.json({
      retentionDays: 180,
      optouts,
      auditLogs
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/lgpd/dsar', requireAuth, async (req, res) => {
  try {
    const raw = String(req.query.q || '').trim();
    if (!raw) return res.status(400).json({ error: 'Informe o telefone ou ID do cadastro.' });
    const digits = raw.replace(/\D/g, '');
    const telefone = digits.length >= 10 ? chatguru.tratarNumeroGuru(digits) : null;
    const idCadastro = digits.length > 0 && digits.length <= 8 ? digits : null;

    const report = await db.exportDataSubjectReport({ telefone, idCadastro });
    await db.recordAuditLog({
      operador: req.operator.email,
      ip: req.operator.ip,
      acao: 'LGPD_DSAR_CONSULTA',
      detalhes: `Consulta de dados do titular (${raw})`
    });
    res.json(report);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/lgpd/anonymize', requireAuth, async (req, res) => {
  try {
    const raw = String(req.body.identificador || '').trim();
    if (!raw) return res.status(400).json({ error: 'Informe o telefone ou ID do cadastro.' });
    const digits = raw.replace(/\D/g, '');
    const telefone = digits.length >= 10 ? chatguru.tratarNumeroGuru(digits) : null;
    const idCadastro = digits.length > 0 && digits.length <= 8 ? digits : null;

    const result = await db.anonymizeDataSubject({
      telefone,
      idCadastro,
      operador: req.operator.email
    });

    await db.recordAuditLog({
      operador: req.operator.email,
      ip: req.operator.ip,
      acao: 'LGPD_ANONIMIZACAO',
      detalhes: `Anonimizados ${result.updatedRows} registros para identificador "${raw}".`
    });

    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/lgpd/optouts', requireAuth, async (req, res) => {
  try {
    const tel = chatguru.tratarNumeroGuru(req.body.telefone);
    if (!tel) return res.status(400).json({ error: 'Telefone inválido.' });

    await db.addLgpdOptOut({
      telefone: tel,
      idCadastro: req.body.idCadastro || null,
      motivo: req.body.motivo || 'Solicitação de bloqueio (Opt-out LGPD)',
      operador: req.operator.email
    });

    await db.recordAuditLog({
      operador: req.operator.email,
      ip: req.operator.ip,
      acao: 'LGPD_OPTOUT_ADD',
      detalhes: `Bloqueado telefone ${security.maskPhone(tel)}`
    });

    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/lgpd/optouts/:telefone', requireAuth, async (req, res) => {
  try {
    const tel = String(req.params.telefone || '').trim();
    await db.removeLgpdOptOut(tel);
    await db.recordAuditLog({
      operador: req.operator.email,
      ip: req.operator.ip,
      acao: 'LGPD_OPTOUT_REMOVE',
      detalhes: `Removido telefone ${security.maskPhone(tel)} da lista de bloqueio`
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

let auditDisparosJob = {
  running: false,
  current: 0,
  total: 0,
  totalChatsUnicos: 0,
  confirmados: 0,
  apenasHumana: 0,
  ausentes: 0,
  foraJanela: 0,
  semChatId: 0,
  erros: 0,
  stopReason: null,
  startedAt: null,
  finishedAt: null,
  results: []
};

const sleepMs = ms => new Promise(r => setTimeout(r, ms));
const fmtDataHoraAudit = ms => Number.isFinite(ms)
  ? new Date(ms).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })
  : '';
const csvAuditCell = val => {
  const s = String(val ?? '').replace(/\r?\n/g, ' ').trim();
  return s.includes(';') || s.includes('"') ? `"${s.replace(/"/g, '""')}"` : s;
};

app.get('/api/audit/disparos-retroativo', requireAuth, (req, res) => {
  const { results, ...summary } = auditDisparosJob;
  res.json({
    ...summary,
    suspeitosAmostra: results
      .filter(r => ['ausente_no_chat', 'chat_vazio_ou_nao_encontrado', 'erro_leitura'].includes(r.auditoria))
      .slice(0, 50)
  });
});

app.get('/api/audit/disparos-retroativo/csv', requireAuth, (req, res) => {
  if (!auditDisparosJob.results.length) {
    return res.status(404).send('Nenhuma auditoria executada nesta sessão do servidor.');
  }

  const header = [
    'ID Log', 'ID Cadastro', 'Cliente', 'Telefone', 'Chat ID',
    'Lote', 'Template', 'Enviado Em (Painel)', 'Auditoria',
    'Msg Encontrada Em', 'Trecho Msg Encontrada', 'Ultima Msg Saida no Chat',
    'Link Chat', 'Obs / Erro'
  ];
  const lines = [header.map(csvAuditCell).join(';')];
  for (const r of auditDisparosJob.results) {
    lines.push([
      r.id, r.id_cadastro, r.nome, r.telefone, r.chat_id,
      r.batch_nome, r.template_label, r.enviado_em_br, r.auditoria,
      r.msg_encontrada_em, r.trecho_msg, r.ultima_msg_out_chat,
      r.chat_url, r.obs
    ].map(csvAuditCell).join(';'));
  }

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="auditoria-disparos-retroativa.csv"');
  res.send('\uFEFF' + lines.join('\r\n'));
});

app.post('/api/audit/disparos-retroativo', requireAuth, async (req, res) => {
  if (auditDisparosJob.running) {
    return res.status(409).json({ error: 'Já existe uma auditoria em andamento.' });
  }
  if (!cgWeb.getAuthStatus().connected) {
    return res.status(401).json({ error: 'Conecte o ChatGuru Web no topo do painel antes de auditar.' });
  }

  try {
    const batchId = String(req.body?.batchId || '').trim() || null;
    const month = String(req.body?.month || '').trim() || null;
    const rawDate = String(req.body?.date || '').trim() || null;
    const checkAll = Boolean(req.body?.all);

    // Se nenhum filtro for enviado, audita apenas o dia de hoje (SP) por segurança
    const date = (!batchId && !month && !rawDate && !checkAll)
      ? new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' })
      : rawDate;

    const maxPages = Math.min(8, Math.max(1, Number(req.body?.maxPages || 3)));
    const windowMinutes = Math.min(120, Math.max(5, Number(req.body?.windowMinutes || 20)));

    const rows = await db.getSentLogsForChatAudit({ batchId, month, date });
    const uniqueChats = new Set(rows.map(r => r.chat_id).filter(Boolean));

    auditDisparosJob = {
      running: true,
      current: 0,
      total: rows.length,
      totalChatsUnicos: uniqueChats.size,
      confirmados: 0,
      apenasHumana: 0,
      ausentes: 0,
      foraJanela: 0,
      semChatId: 0,
      erros: 0,
      stopReason: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      results: []
    };

    res.json({
      ok: true,
      filtro: { batchId, month, date, maxPages, windowMinutes },
      total: rows.length,
      totalChatsUnicos: uniqueChats.size
    });

    (async () => {
      const chatCache = new Map();
      try {
        for (const row of rows) {
          const enviadoMs = new Date(row.enviado_em).getTime();
          const winStart = enviadoMs - 2 * 60 * 1000;
          const winEnd = enviadoMs + windowMinutes * 60 * 1000;
          const base = {
            id: row.id,
            id_cadastro: row.id_cadastro || '',
            nome: row.nome || '',
            telefone: row.telefone || '',
            chat_id: row.chat_id || '',
            batch_nome: row.batch_nome || '',
            template_label: row.template_label || '',
            enviado_em_br: fmtDataHoraAudit(enviadoMs),
            chat_url: row.chat_id ? `https://s22.chatguru.app/chats#${row.chat_id}` : '',
            auditoria: '',
            msg_encontrada_em: '',
            trecho_msg: '',
            ultima_msg_out_chat: '',
            obs: ''
          };

          if (!row.chat_id) {
            auditDisparosJob.semChatId++;
            auditDisparosJob.results.push({ ...base, auditoria: 'sem_chat_id', obs: 'Log sem chat_id salvo' });
            auditDisparosJob.current++;
            continue;
          }

          let cached = chatCache.get(row.chat_id);
          if (!cached) {
            try {
              const { messages } = await cgWeb.buscarMensagensChat(row.chat_id, maxPages);
              const parsed = (messages || [])
                .map(m => ({ ...m, ts: m.date ? new Date(m.date).getTime() : NaN }))
                .filter(m => Number.isFinite(m.ts));
              cached = { ok: true, parsed };
            } catch (err) {
              cached = { ok: false, error: err.message };
              if (/ChatGuru não conectado|Sessão do ChatGuru expirou/i.test(err.message)) {
                auditDisparosJob.stopReason = err.message;
                auditDisparosJob.erros++;
                auditDisparosJob.results.push({ ...base, auditoria: 'erro_leitura', obs: err.message });
                auditDisparosJob.current++;
                break;
              }
            }
            chatCache.set(row.chat_id, cached);
            await sleepMs(300);
          }

          if (!cached.ok) {
            auditDisparosJob.erros++;
            auditDisparosJob.results.push({ ...base, auditoria: 'erro_leitura', obs: cached.error });
            auditDisparosJob.current++;
            continue;
          }

          const { parsed } = cached;
          const lastOut = [...parsed].reverse().find(m => m.isOut) || null;
          base.ultima_msg_out_chat = lastOut ? fmtDataHoraAudit(lastOut.ts) : '';

          const botMatch = parsed.find(m => m.isOut && !m.hasHumanAuthor && m.ts >= winStart && m.ts <= winEnd);
          const humanMatch = !botMatch
            ? parsed.find(m => m.isOut && m.hasHumanAuthor && m.ts >= winStart && m.ts <= winEnd)
            : null;
          const oldestTs = parsed.length ? parsed[0].ts : NaN;

          if (botMatch) {
            auditDisparosJob.confirmados++;
            base.auditoria = 'confirmado_bot';
            base.msg_encontrada_em = fmtDataHoraAudit(botMatch.ts);
            base.trecho_msg = (botMatch.text || `[${botMatch.type}]`).slice(0, 120);
          } else if (humanMatch) {
            auditDisparosJob.apenasHumana++;
            base.auditoria = 'msg_humana_na_janela';
            base.msg_encontrada_em = fmtDataHoraAudit(humanMatch.ts);
            base.trecho_msg = (humanMatch.text || `[${humanMatch.type}]`).slice(0, 120);
            base.obs = 'Apenas msg com autor humano na janela (conferir)';
          } else if (Number.isFinite(oldestTs) && oldestTs > winEnd) {
            auditDisparosJob.foraJanela++;
            base.auditoria = 'fora_da_janela_carregada';
            base.obs = `Chat carregado só até ${fmtDataHoraAudit(oldestTs)}; aumente maxPages`;
          } else if (!parsed.length) {
            auditDisparosJob.ausentes++;
            base.auditoria = 'chat_vazio_ou_nao_encontrado';
            base.obs = 'Nenhuma mensagem retornada pelo ChatGuru';
          } else {
            auditDisparosJob.ausentes++;
            base.auditoria = 'ausente_no_chat';
            base.obs = 'Nenhuma msg de saída encontrada na janela do disparo';
          }

          auditDisparosJob.results.push(base);
          auditDisparosJob.current++;
        }
      } finally {
        auditDisparosJob.running = false;
        auditDisparosJob.finishedAt = new Date().toISOString();
      }
    })();
  } catch (err) {
    auditDisparosJob.running = false;
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/dialogs', requireAuth, async (req, res) => {
  try {
    const cfg = await db.getDialogCatalogConfig();
    chatguru.setCustomDialogsConfig(cfg);
    res.json({
      ok: true,
      dialogos: chatguru.getDialogCatalog(),
      updatedBy: cfg.updatedBy,
      updatedAt: cfg.updatedAt
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/dialogs', requireAuth, async (req, res) => {
  try {
    const operador = req.operator?.email || nextfit.getAuthStatus().userEmail || 'operador';
    const rawId = String(req.body?.id || '').trim().toLowerCase();
    if (!/^[a-f0-9]{24}$/.test(rawId)) {
      return res.status(400).json({ error: 'ID do diálogo inválido (precisa ter 24 caracteres hexadecimais).' });
    }

    const cfg = await db.getDialogCatalogConfig();
    const isBuiltin = chatguru.DIALOG_CATALOG.some(d => d.id === rawId);

    if (isBuiltin) {
      const nextOv = { ...(cfg.overrides[rawId] || {}) };
      if (typeof req.body?.previewTemplate === 'string') {
        const trimmed = req.body.previewTemplate.trim();
        if (trimmed) nextOv.previewTemplate = trimmed.slice(0, 4000);
        else delete nextOv.previewTemplate;
      }
      if (['utility', 'marketing'].includes(req.body?.tipoCusto)) {
        nextOv.tipoCusto = req.body.tipoCusto;
      }
      const overrides = { ...cfg.overrides };
      if (Object.keys(nextOv).length) overrides[rawId] = nextOv;
      else delete overrides[rawId];

      const saved = await db.saveDialogCatalogConfig({ dialogs: cfg.dialogs, overrides }, operador);
      chatguru.setCustomDialogsConfig(saved);

      await db.recordAuditLog({
        operador,
        ip: req.operator.ip,
        acao: 'DIALOGO_OVERRIDE_ATUALIZADO',
        detalhes: `Diálogo nativo ${rawId} atualizado (custo: ${nextOv.tipoCusto || 'padrão'}, texto: ${nextOv.previewTemplate ? 'salvo' : 'padrão'}).`
      });

      return res.json({ ok: true, dialogos: chatguru.getDialogCatalog() });
    }

    const entry = db.normalizeDialogEntry({ ...req.body, id: rawId });
    const nextDialogs = cfg.dialogs.filter(d => d.id !== entry.id);
    nextDialogs.push(entry);

    const saved = await db.saveDialogCatalogConfig({ dialogs: nextDialogs, overrides: cfg.overrides }, operador);
    chatguru.setCustomDialogsConfig(saved);

    await db.recordAuditLog({
      operador,
      ip: req.operator.ip,
      acao: 'DIALOGO_SALVO',
      detalhes: `${entry.code} (${entry.id}) • ${entry.categoria} • ${entry.tipoCusto}`
    });

    res.json({ ok: true, dialog: entry, dialogos: chatguru.getDialogCatalog() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/dialogs/:id/preview', requireAuth, async (req, res) => {
  try {
    const operador = req.operator?.email || nextfit.getAuthStatus().userEmail || 'operador';
    const rawId = String(req.params.id || '').trim().toLowerCase();
    const isReset = Boolean(req.body?.reset);
    const previewTemplate = String(req.body?.previewTemplate || '').trim().slice(0, 4000);

    const cfg = await db.getDialogCatalogConfig();
    const isBuiltin = chatguru.DIALOG_CATALOG.some(d => d.id === rawId);

    if (isBuiltin) {
      const overrides = { ...cfg.overrides };
      const cur = { ...(overrides[rawId] || {}) };
      if (isReset || !previewTemplate) delete cur.previewTemplate;
      else cur.previewTemplate = previewTemplate;

      if (Object.keys(cur).length) overrides[rawId] = cur;
      else delete overrides[rawId];

      const saved = await db.saveDialogCatalogConfig({ dialogs: cfg.dialogs, overrides }, operador);
      chatguru.setCustomDialogsConfig(saved);
    } else {
      const idx = cfg.dialogs.findIndex(d => d.id === rawId);
      if (idx === -1) return res.status(404).json({ error: 'Diálogo não encontrado.' });
      const nextDialogs = [...cfg.dialogs];
      nextDialogs[idx] = { ...nextDialogs[idx], previewTemplate: isReset ? '' : previewTemplate };

      const saved = await db.saveDialogCatalogConfig({ dialogs: nextDialogs, overrides: cfg.overrides }, operador);
      chatguru.setCustomDialogsConfig(saved);
    }

    await db.recordAuditLog({
      operador,
      ip: req.operator.ip,
      acao: isReset ? 'DIALOGO_PREVIA_RESET' : 'DIALOGO_PREVIA_ATUALIZADA',
      detalhes: `Prévia do diálogo ${rawId} ${isReset ? 'restaurada' : 'atualizada'} no banco.`
    });

    res.json({ ok: true, dialogos: chatguru.getDialogCatalog() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/dialogs/:id', requireAuth, async (req, res) => {
  try {
    const operador = req.operator?.email || nextfit.getAuthStatus().userEmail || 'operador';
    const rawId = String(req.params.id || '').trim().toLowerCase();
    const cfg = await db.getDialogCatalogConfig();
    const isBuiltin = chatguru.DIALOG_CATALOG.some(d => d.id === rawId);

    let saved;
    if (isBuiltin) {
      const overrides = { ...cfg.overrides };
      delete overrides[rawId];
      saved = await db.saveDialogCatalogConfig({ dialogs: cfg.dialogs, overrides }, operador);
    } else {
      const nextDialogs = cfg.dialogs.filter(d => d.id !== rawId);
      if (nextDialogs.length === cfg.dialogs.length) {
        return res.status(404).json({ error: 'Diálogo não encontrado.' });
      }
      saved = await db.saveDialogCatalogConfig({ dialogs: nextDialogs, overrides: cfg.overrides }, operador);
    }

    chatguru.setCustomDialogsConfig(saved);

    await db.recordAuditLog({
      operador,
      ip: req.operator.ip,
      acao: isBuiltin ? 'DIALOGO_OVERRIDE_REMOVIDO' : 'DIALOGO_REMOVIDO',
      detalhes: `ID ${rawId}`
    });

    res.json({ ok: true, dialogos: chatguru.getDialogCatalog() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/dialogs/:id/fetch-preview', requireAuth, async (req, res) => {
  try {
    if (!cgWeb.getAuthStatus().connected) {
      return res.status(401).json({ error: 'Conecte o ChatGuru Web no topo do painel para puxar o texto real.' });
    }

    const dialogId = String(req.params.id || '').trim().toLowerCase();
    const recentRows = await db.getRecentSentChatsForDialog(dialogId, 3);
    if (!recentRows.length) {
      return res.status(404).json({
        error: 'Ainda não há nenhum envio confirmado no banco para este diálogo. Cole o texto exato manualmente ou faça 1 disparo de teste primeiro.'
      });
    }

    let sawTemplateWithoutText = false;
    for (const row of recentRows) {
      const enviadoMs = new Date(row.enviado_em).getTime();
      const winStart = enviadoMs - 2 * 60 * 1000;
      const winEnd = enviadoMs + 20 * 60 * 1000;

      const { messages } = await cgWeb.buscarMensagensChat(row.chat_id, 2);
      const parsed = (messages || [])
        .map(m => ({ ...m, ts: m.date ? new Date(m.date).getTime() : NaN }))
        .filter(m => Number.isFinite(m.ts));

      const botMatch = parsed.find(m => m.isOut && !m.hasHumanAuthor && m.ts >= winStart && m.ts <= winEnd);
      if (!botMatch) continue;

      const exactText = String(botMatch.text || '').trim();
      if (exactText && exactText.toLowerCase() !== '[template]') {
        return res.json({
          ok: true,
          found: true,
          text: exactText,
          messageDate: botMatch.date,
          sampleClient: row.nome || '',
          sampleIdCadastro: row.id_cadastro || '',
          sampleValor: row.valor || '',
          chatId: row.chat_id
        });
      }
      sawTemplateWithoutText = true;
    }

    if (sawTemplateWithoutText) {
      return res.json({
        ok: true,
        found: false,
        reason: 'template_sem_texto',
        message: 'O ChatGuru retornou esta mensagem apenas como [template] (sem texto no histórico). Cole o texto exato direto do editor do ChatGuru.'
      });
    }

    res.json({
      ok: true,
      found: false,
      reason: 'nao_encontrado',
      message: 'Nenhuma mensagem automática encontrada nos últimos envios desse diálogo. Cole o texto exato manualmente.'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const MAPA_FILTRO_LOTE = {
  todos: 'Todos',
  somente_leitura: 'Somente leitura',
  bloqueado: 'Bloqueados',
  cancelado: 'Cancelados mês',
  cancelamento_estimado: 'Cancelamento estimado'
};

function parseScheduleRunAt(raw) {
  const s = String(raw || '').trim();
  if (!s) throw new Error('Informe a data e a hora do agendamento.');

  let dt;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s)) {
    dt = new Date(`${s}:00-03:00`);
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(s)) {
    dt = new Date(`${s}-03:00`);
  } else {
    dt = new Date(s);
  }

  if (Number.isNaN(dt.getTime())) {
    throw new Error('Data ou horário de agendamento inválido.');
  }
  if (dt.getTime() < Date.now() - 60 * 1000) {
    throw new Error('Escolha uma data e hora no futuro (horário de Brasília).');
  }
  return dt;
}

function formatarSufixoPrev(dataInicio, dataFim) {
  const fmtCurta = iso => {
    const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    return m ? `${m[3]}/${m[2]}` : iso;
  };
  if (dataInicio && dataFim) {
    return dataInicio === dataFim
      ? ` • Prev. ${fmtCurta(dataInicio)}`
      : ` • Prev. ${fmtCurta(dataInicio)}-${fmtCurta(dataFim)}`;
  }
  if (dataInicio) return ` • Prev. >= ${fmtCurta(dataInicio)}`;
  if (dataFim) return ` • Prev. <= ${fmtCurta(dataFim)}`;
  return '';
}

function convertBrDateToIso(raw) {
  const s = String(raw || '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : '';
}

function parseUploadedSpreadsheet(file) {
  const ext = path.extname(file.originalname).toLowerCase();
  if (ext === '.csv') {
    const text = file.buffer.toString('utf8');
    return parse(text, { columns: true, skip_empty_lines: true, relax_column_count: true, bom: true });
  }
  if (ext === '.xlsx' || ext === '.xls') {
    const wb = XLSX.read(file.buffer, { type: 'buffer' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    return XLSX.utils.sheet_to_json(ws, { defval: '' });
  }
  throw new Error('Formato não suportado. Envie .csv ou .xlsx.');
}

function sanitizeScheduleRows(rows) {
  const keepExact = new Set([
    'Idcadastro', 'Link', 'link',
    'celular_dono', 'telefone', 'Telefone',
    'nome_dono', 'Nome', 'Nome Fantasia',
    'Status', 'status', 'valortotalfatura', 'valor'
  ]);

  return (rows || []).map(row => {
    const out = {};
    for (const [k, v] of Object.entries(row || {})) {
      const normKey = k
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .trim().toLowerCase().replace(/\s+/g, ' ');
      if (keepExact.has(k) || normKey === 'previsao de cancelamento' || normKey === 'previsao_de_cancelamento') {
        out[k] = v;
      }
    }
    return out;
  });
}

function waitForSheetReady(sheetId, timeoutMs = 30 * 60 * 1000) {
  return new Promise(resolve => {
    const started = Date.now();
    const timer = setInterval(() => {
      const snap = queue.getSnapshot();
      const sheet = (snap.sheets || []).find(s => s.id === sheetId);
      if (!sheet) {
        clearInterval(timer);
        return resolve({ ok: false, reason: 'Planilha removida da fila durante a preparação.' });
      }
      if (sheet.status === 'cancelada') {
        clearInterval(timer);
        return resolve({ ok: false, reason: 'Preparação cancelada pelo operador.' });
      }
      if (sheet.status === 'aguardando_aprovacao') {
        clearInterval(timer);
        return resolve({ ok: true, sheet });
      }
      if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        return resolve({ ok: false, reason: 'Tempo limite excedido aguardando preparação do lote.' });
      }
    }, 1000);
  });
}

function emitScheduleUpdate(id = null) {
  queue.broadcast('schedule_updated', { id, ts: Date.now() });
}

async function executeScheduledDispatch(job) {
  emitScheduleUpdate(job.id);
  try {
    await nextfit.ensureFreshSession();
    if (!nextfit.getAuthStatus().connected) {
      throw new Error('Sessão Next Fit ADM desconectada no horário agendado. Reconecte e reagende.');
    }

    let rows = [];
    if (job.origem === 'powerbi') {
      if (!powerbi.getAuthStatus().authenticated) {
        throw new Error('Power BI desconectado no horário agendado. Reconecte e reagende.');
      }
      const rawRows = await powerbi.buscarClientesBI({ filtroStatus: job.filtro || 'todos' });
      rows = aplicarFiltrosPlanilha(rawRows, {
        filtro: job.filtro || 'todos',
        dataCancelamentoInicio: job.data_prev_inicio || '',
        dataCancelamentoFim: job.data_prev_fim || ''
      });
      if (!rows.length) {
        await db.finishScheduledDispatch(job.id, {
          status: 'concluido',
          totalProntos: 0,
          erro: '0 clientes elegíveis no Power BI no horário agendado.',
          clearRows: true
        });
        await db.recordAuditLog({
          operador: job.criado_por || 'agendador',
          ip: 'scheduler',
          acao: 'AGENDAMENTO_SEM_CONTATOS',
          detalhes: `Agendamento #${job.id} (${job.nome}) retornou 0 clientes do Power BI.`
        });
        emitScheduleUpdate(job.id);
        return;
      }
    } else {
      rows = Array.isArray(job.rows_json) ? job.rows_json : [];
      if (!rows.length) {
        throw new Error('Lista agendada está vazia.');
      }
    }

    const mesRef = job.mes_referencia && /^\d{4}-\d{2}$/.test(job.mes_referencia)
      ? job.mes_referencia
      : new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).slice(0, 7);

    const enq = await queue.enqueueSheet(job.nome, rows, {
      mesReferencia: mesRef,
      origem: job.origem === 'powerbi' ? 'powerbi' : 'planilha',
      agenteId: job.agente_id || AGENTES[0].id,
      tag: job.tag || '',
      filtro: job.filtro || 'todos',
      dialogId: job.dialog_id,
      lote: Number(job.lote || 0),
      dataCancelamentoInicio: job.data_prev_inicio || null,
      dataCancelamentoFim: job.data_prev_fim || null,
      totalFiltrado: rows.length,
      operador: job.criado_por || nextfit.getAuthStatus().userEmail || 'agendador'
    });

    const waitRes = await waitForSheetReady(enq.sheetId);
    if (!waitRes.ok) {
      throw new Error(waitRes.reason);
    }

    const readyCount = Number(waitRes.sheet.readyCount || 0);
    if (readyCount === 0) {
      queue.discardSheet(enq.sheetId);
      await db.finishScheduledDispatch(job.id, {
        status: 'concluido',
        sheetId: enq.sheetId,
        totalProntos: 0,
        erro: 'Nenhum contato pronto após checar fatura aberta, duplicidade e opt-out.',
        clearRows: true
      });
    } else {
      await queue.approveSheet(enq.sheetId);
      await db.finishScheduledDispatch(job.id, {
        status: 'concluido',
        sheetId: enq.sheetId,
        totalProntos: readyCount,
        erro: null,
        clearRows: true
      });
    }

    await db.recordAuditLog({
      operador: job.criado_por || 'agendador',
      ip: 'scheduler',
      acao: 'AGENDAMENTO_EXECUTADO',
      detalhes: `Agendamento #${job.id} (${job.nome}) aprovado com ${readyCount} pronto(s).`
    });
  } catch (err) {
    console.error(`[SCHEDULER] Erro no agendamento #${job.id}:`, err.message);
    await db.finishScheduledDispatch(job.id, {
      status: 'erro',
      erro: err.message,
      clearRows: false
    });
    await db.recordAuditLog({
      operador: job.criado_por || 'agendador',
      ip: 'scheduler',
      acao: 'AGENDAMENTO_ERRO',
      detalhes: `Agendamento #${job.id}: ${err.message}`
    });
  } finally {
    emitScheduleUpdate(job.id);
  }
}

let schedulerTickRunning = false;
async function runSchedulerTick() {
  if (schedulerTickRunning) return;
  schedulerTickRunning = true;
  try {
    const dueJobs = await db.claimDueScheduledDispatches(5);
    for (const job of dueJobs) {
      await executeScheduledDispatch(job);
    }
  } catch (err) {
    console.warn('[SCHEDULER] Falha no ciclo de verificação:', err.message);
  } finally {
    schedulerTickRunning = false;
  }
}

app.get('/api/schedules', requireAuth, async (req, res) => {
  try {
    const schedules = await db.listScheduledDispatches(40);
    res.json({ ok: true, schedules });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/schedules', requireAuth, async (req, res) => {
  try {
    const runAt = parseScheduleRunAt(req.body?.runAt);
    const filtro = String(req.body?.filtro || 'todos').trim() || 'todos';
    const rawDialogId = String(req.body?.dialogId || '').trim();
    if (!rawDialogId) {
      return res.status(400).json({ error: 'Selecione o template/diálogo que deseja agendar.' });
    }
    const dlg = chatguru.selecionarDialogo(rawDialogId);

    const dataInicio = String(req.body?.dataCancelamentoInicio || '').trim() || null;
    const dataFim = String(req.body?.dataCancelamentoFim || '').trim() || null;
    const mesRef = /^\d{4}-\d{2}$/.test(String(req.body?.mesReferencia || '').trim())
      ? String(req.body.mesReferencia).trim()
      : null;

    const dataLabel = runAt.toLocaleString('pt-BR', {
      timeZone: 'America/Sao_Paulo',
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
    const customName = String(req.body?.nomeLote || '').trim();
    const nome = customName || `Agend. BI • ${MAPA_FILTRO_LOTE[filtro] || filtro}${formatarSufixoPrev(dataInicio, dataFim)} (${dataLabel})`;

    const schedule = await db.createScheduledDispatch({
      nome,
      origem: 'powerbi',
      filtro,
      dialogId: dlg.id,
      dialogLabel: dlg.label,
      agenteId: req.body?.agenteId || AGENTES[0].id,
      tag: req.body?.tag || '',
      lote: req.body?.lote || 0,
      dataPrevInicio: dataInicio,
      dataPrevFim: dataFim,
      mesReferencia: mesRef,
      rows: [],
      totalPrevisto: 0,
      runAt,
      criadoPor: req.operator.email
    });

    await db.recordAuditLog({
      operador: req.operator.email,
      ip: req.operator.ip,
      acao: 'AGENDAMENTO_CRIADO',
      detalhes: `#${schedule.id} ${schedule.nome} • ${dlg.label} • ${dataLabel}`
    });

    emitScheduleUpdate(schedule.id);
    res.json({ ok: true, schedule });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/schedules/upload', requireAuth, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Selecione uma planilha CSV ou XLSX.' });
    const runAt = parseScheduleRunAt(req.body?.runAt);
    const rawDialogId = String(req.body?.dialogId || '').trim();
    if (!rawDialogId) {
      return res.status(400).json({ error: 'Selecione o template/diálogo que deseja agendar.' });
    }
    const dlg = chatguru.selecionarDialogo(rawDialogId);

    const rawRows = parseUploadedSpreadsheet(req.file);
    if (!rawRows.length) return res.status(400).json({ error: 'A planilha está vazia.' });

    const filteredRows = aplicarFiltrosPlanilha(rawRows, req.body);
    if (!filteredRows.length) {
      return res.status(400).json({ error: 'Nenhum cliente da planilha atende aos filtros selecionados.' });
    }

    const cleanRows = sanitizeScheduleRows(filteredRows);
    const filtro = String(req.body?.filtro || 'todos').trim() || 'todos';
    const dataInicio = String(req.body?.dataCancelamentoInicio || '').trim() || null;
    const dataFim = String(req.body?.dataCancelamentoFim || '').trim() || null;
    const mesRef = /^\d{4}-\d{2}$/.test(String(req.body?.mesReferencia || '').trim())
      ? String(req.body.mesReferencia).trim()
      : null;
    const customName = String(req.body?.nomeLote || '').trim();
    const nome = customName || req.file.originalname;

    const schedule = await db.createScheduledDispatch({
      nome,
      origem: 'planilha',
      filtro,
      dialogId: dlg.id,
      dialogLabel: dlg.label,
      agenteId: req.body?.agenteId || AGENTES[0].id,
      tag: req.body?.tag || '',
      lote: req.body?.lote || 0,
      dataPrevInicio: dataInicio,
      dataPrevFim: dataFim,
      mesReferencia: mesRef,
      rows: cleanRows,
      totalPrevisto: cleanRows.length,
      runAt,
      criadoPor: req.operator.email
    });

    await db.recordAuditLog({
      operador: req.operator.email,
      ip: req.operator.ip,
      acao: 'AGENDAMENTO_PLANILHA_CRIADO',
      detalhes: `#${schedule.id} ${nome} • ${cleanRows.length} linha(s) • ${dlg.label}`
    });

    emitScheduleUpdate(schedule.id);
    res.json({ ok: true, schedule });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/schedules/from-sheet/:sheetId', requireAuth, async (req, res) => {
  try {
    const runAt = parseScheduleRunAt(req.body?.runAt);
    const snap = queue.getSnapshot();
    const sheet = (snap.sheets || []).find(s => s.id === req.params.sheetId);
    if (!sheet) return res.status(404).json({ error: 'Lote não encontrado na fila atual.' });
    if (sheet.status !== 'aguardando_aprovacao') {
      return res.status(400).json({ error: 'Aguarde o término da preparação antes de agendar este lote.' });
    }

    const readyItems = (snap.items || []).filter(i => i.sheetId === sheet.id && i.status === 'na_fila');
    if (!readyItems.length) {
      return res.status(400).json({ error: 'Nenhum contato pronto para agendar neste lote.' });
    }

    const firstOpt = readyItems[0].options || {};
    const rows = readyItems.map(it => ({
      Idcadastro: it.idCadastro,
      nome_dono: it.nome,
      celular_dono: it.telefone || it.telefoneRaw,
      Status: it.statusPlanilha || '',
      'Nome Fantasia': it.nomeFantasia || '',
      valortotalfatura: it.valor || '0,00',
      'Previsao de Cancelamento': convertBrDateToIso(it.dataMulta)
    }));

    const customName = String(req.body?.nomeLote || '').trim();
    const schedule = await db.createScheduledDispatch({
      nome: customName || sheet.fileName,
      origem: 'planilha_revisada',
      filtro: firstOpt.filtro || sheet.filtro || 'todos',
      dialogId: sheet.dialogId,
      dialogLabel: sheet.dialogLabel,
      agenteId: firstOpt.agenteId || AGENTES[0].id,
      tag: firstOpt.tag || '',
      lote: 0,
      dataPrevInicio: firstOpt.dataCancelamentoInicio || null,
      dataPrevFim: firstOpt.dataCancelamentoFim || null,
      mesReferencia: firstOpt.mesReferencia || null,
      rows,
      totalPrevisto: rows.length,
      runAt,
      criadoPor: req.operator.email
    });

    queue.discardSheet(sheet.id);

    await db.recordAuditLog({
      operador: req.operator.email,
      ip: req.operator.ip,
      acao: 'AGENDAMENTO_DE_REVISAO',
      detalhes: `#${schedule.id} ${schedule.nome} • ${rows.length} contato(s) • ${sheet.dialogLabel}`
    });

    emitScheduleUpdate(schedule.id);
    res.json({ ok: true, schedule });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.patch('/api/schedules/:id', requireAuth, async (req, res) => {
  try {
    const runAt = parseScheduleRunAt(req.body?.runAt);
    const updated = await db.updateScheduledDispatchRunAt(req.params.id, runAt, req.body?.nomeLote || null);
    if (!updated) {
      return res.status(404).json({ error: 'Agendamento não encontrado ou não está mais pendente.' });
    }
    await db.recordAuditLog({
      operador: req.operator.email,
      ip: req.operator.ip,
      acao: 'AGENDAMENTO_REAGENDADO',
      detalhes: `#${updated.id} ${updated.nome} -> ${runAt.toISOString()}`
    });
    emitScheduleUpdate(updated.id);
    res.json({ ok: true, schedule: updated });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/schedules/:id/run-now', requireAuth, async (req, res) => {
  try {
    const job = await db.claimScheduledDispatchById(req.params.id);
    if (!job) {
      return res.status(404).json({ error: 'Agendamento não encontrado ou já em execução/concluído.' });
    }
    res.json({ ok: true, started: true, id: job.id });
    executeScheduledDispatch(job);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/schedules/:id/cancel', requireAuth, async (req, res) => {
  try {
    const cancelled = await db.cancelScheduledDispatch(req.params.id);
    if (!cancelled) {
      return res.status(404).json({ error: 'Agendamento não encontrado ou não pode mais ser cancelado.' });
    }
    await db.recordAuditLog({
      operador: req.operator.email,
      ip: req.operator.ip,
      acao: 'AGENDAMENTO_CANCELADO',
      detalhes: `#${cancelled.id} ${cancelled.nome}`
    });
    emitScheduleUpdate(cancelled.id);
    res.json({ ok: true, schedule: cancelled });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/schedules/:id', requireAuth, async (req, res) => {
  try {
    const deleted = await db.deleteScheduledDispatch(req.params.id);
    if (!deleted) {
      return res.status(404).json({ error: 'Agendamento não encontrado ou em execução.' });
    }
    emitScheduleUpdate(deleted.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/events', requireAuth, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  queue.addSSEClient(res);

  const keepAlive = setInterval(() => {
    res.write(': ping\n\n');
  }, 20000);
  req.on('close', () => clearInterval(keepAlive));
});

db.initDB().then(async () => {
  await nextfit.initAuth();
  await powerbi.initAuth();
  await cgWeb.initAuth();
  await db.runDataRetentionCleanup(180);
  setInterval(() => db.runDataRetentionCleanup(180), 24 * 60 * 60 * 1000).unref();
  const savedDialogCfg = await db.getDialogCatalogConfig();
  chatguru.setCustomDialogsConfig(savedDialogCfg);
  await db.recoverStuckScheduledDispatches();
  setInterval(runSchedulerTick, 30 * 1000).unref();
  setTimeout(runSchedulerTick, 10 * 1000).unref();
  app.listen(PORT, () => console.log(`Servidor Next Fit Disparador rodando na porta ${PORT}`));
});