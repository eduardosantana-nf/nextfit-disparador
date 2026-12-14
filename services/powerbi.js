const crypto = require('crypto');
const db = require('./database');

const PBI_CLIENT_CANDIDATES = [
  process.env.POWERBI_CLIENT_ID,
  '04b07795-8ddb-461a-bbee-02f9e1bf7b46', // Microsoft Azure CLI (pré-autorizado para Power BI)
  '1950a258-227b-4e31-a9cf-717495945fc2'  // Microsoft Azure PowerShell (fallback)
].filter(Boolean);

const PBI_CONFIG = {
  tenantId: process.env.POWERBI_TENANT_ID || '1a2fa684-1c81-423d-befd-74a51bfeeb3f',
  clientId: PBI_CLIENT_CANDIDATES[0],
  scope: 'https://analysis.windows.net/powerbi/api/.default offline_access',
  reportId: process.env.POWERBI_REPORT_ID || '1b0d9151-c6a9-4187-aa43-af63fc9955f5',
  datasetId: process.env.POWERBI_DATASET_ID || 'b24c679f-9f80-4e0c-83c3-740b143a1491',
  visualId: process.env.POWERBI_VISUAL_ID || '4a9ecbeb8ea038ee3356',
  modelId: Number(process.env.POWERBI_MODEL_ID || 5485333),
  wabiBaseUrl: process.env.POWERBI_WABI_URL || 'https://wabi-brazil-south-b-primary-redirect.analysis.windows.net',
  qesQueryUrl: process.env.POWERBI_QES_URL || 'https://pbipbras1-brazilsouth.pbidedicated.windows.net/webapi/capacities/35002011-1757-4452-BD1D-4720F6123619/workloads/QES/QueryExecutionService/automatic/public/query'
};

let pbiState = {
  accessToken: null,
  refreshToken: null,
  expiresAt: 0,
  userEmail: null,
  clientId: PBI_CONFIG.clientId,
  pendingDeviceCode: null
};

let activePollTimer = null;

function decodeJwtPayload(token) {
  try {
    const part = String(token || '').split('.')[1];
    if (!part) return {};
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  } catch {
    return {};
  }
}

async function persistSession() {
  await db.saveNamedAuthSession('powerbi_session', {
    accessToken: pbiState.accessToken,
    refreshToken: pbiState.refreshToken,
    expiresAt: pbiState.expiresAt,
    userEmail: pbiState.userEmail
  });
}

async function initAuth() {
  const saved = await db.getNamedAuthSession('powerbi_session');
  if (!saved) return;

  pbiState.accessToken = saved.accessToken || null;
  pbiState.refreshToken = saved.refreshToken || null;
  pbiState.expiresAt = Number(saved.expiresAt || 0);
  pbiState.userEmail = saved.userEmail || null;

  if (pbiState.refreshToken && (!pbiState.accessToken || Date.now() >= pbiState.expiresAt - 60000)) {
    try {
      await refreshAccessToken();
    } catch (err) {
      console.warn('[POWERBI] Falha ao renovar sessão salva na inicialização:', err.message);
    }
  }
}

async function refreshAccessToken() {
  if (!pbiState.refreshToken) {
    throw new Error('Sessão do Power BI expirada. Conecte sua conta Microsoft novamente.');
  }

  const body = new URLSearchParams({
    client_id: pbiState.clientId || PBI_CONFIG.clientId,
    grant_type: 'refresh_token',
    refresh_token: pbiState.refreshToken,
    scope: PBI_CONFIG.scope
  });

  const res = await fetch(`https://login.microsoftonline.com/${PBI_CONFIG.tenantId}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    pbiState.accessToken = null;
    pbiState.refreshToken = null;
    pbiState.expiresAt = 0;
    await db.clearNamedAuthSession('powerbi_session');
    throw new Error(data.error_description || data.error || 'Falha ao renovar token do Power BI.');
  }

  const jwt = decodeJwtPayload(data.access_token);
  pbiState.accessToken = data.access_token;
  if (data.refresh_token) pbiState.refreshToken = data.refresh_token;
  pbiState.expiresAt = Date.now() + Number(data.expires_in || 3600) * 1000;
  pbiState.userEmail = jwt.upn || jwt.unique_name || pbiState.userEmail || 'Microsoft Power BI';
  pbiState.pendingDeviceCode = null;

  await persistSession();
  return pbiState.accessToken;
}

async function getValidToken() {
  if (pbiState.accessToken && Date.now() < pbiState.expiresAt - 120000) {
    return pbiState.accessToken;
  }
  if (pbiState.refreshToken) {
    return refreshAccessToken();
  }
  throw new Error('Power BI não conectado. Clique em "Conectar Power BI" no topo da tela.');
}

async function iniciarDeviceLogin() {
  if (activePollTimer) {
    clearTimeout(activePollTimer);
    activePollTimer = null;
  }

  let data = null;
  let chosenClientId = null;
  let lastError = 'Não foi possível iniciar o login da Microsoft.';

  for (const candidateId of PBI_CLIENT_CANDIDATES) {
    const body = new URLSearchParams({
      client_id: candidateId,
      scope: PBI_CONFIG.scope
    });

    const res = await fetch(`https://login.microsoftonline.com/${PBI_CONFIG.tenantId}/oauth2/v2.0/devicecode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    });

    const json = await res.json().catch(() => ({}));
    if (res.ok && json.device_code) {
      data = json;
      chosenClientId = candidateId;
      break;
    }
    lastError = json.error_description || json.error || lastError;
  }

  if (!data || !chosenClientId) {
    throw new Error(lastError);
  }

  pbiState.clientId = chosenClientId;

  const info = {
    userCode: data.user_code,
    verificationUri: data.verification_uri || 'https://microsoft.com/devicelogin',
    message: data.message,
    expiresAt: Date.now() + Number(data.expires_in || 900) * 1000
  };
  pbiState.pendingDeviceCode = info;

  const intervalMs = Math.max(Number(data.interval || 5), 5) * 1000;
  const deviceCode = data.device_code;

  const pollToken = async () => {
    if (!pbiState.pendingDeviceCode || Date.now() > info.expiresAt) {
      pbiState.pendingDeviceCode = null;
      return;
    }

    try {
      const tokenBody = new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        client_id: chosenClientId,
        device_code: deviceCode
      });

      const tokenRes = await fetch(`https://login.microsoftonline.com/${PBI_CONFIG.tenantId}/oauth2/v2.0/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: tokenBody.toString()
      });

      const tokenData = await tokenRes.json().catch(() => ({}));

      if (tokenRes.ok && tokenData.access_token) {
        const jwt = decodeJwtPayload(tokenData.access_token);
        pbiState.accessToken = tokenData.access_token;
        pbiState.refreshToken = tokenData.refresh_token || null;
        pbiState.expiresAt = Date.now() + Number(tokenData.expires_in || 3600) * 1000;
        pbiState.userEmail = jwt.upn || jwt.unique_name || 'Microsoft Power BI';
        pbiState.pendingDeviceCode = null;
        await persistSession();
        console.log(`[POWERBI] Conectado como ${pbiState.userEmail}`);
        return;
      }

      if (tokenData.error === 'authorization_pending' || tokenData.error === 'slow_down') {
        activePollTimer = setTimeout(pollToken, tokenData.error === 'slow_down' ? intervalMs + 3000 : intervalMs);
      } else {
        pbiState.pendingDeviceCode = null;
      }
    } catch {
      activePollTimer = setTimeout(pollToken, intervalMs);
    }
  };

  activePollTimer = setTimeout(pollToken, intervalMs);
  return info;
}

async function logoutPowerBi() {
  if (activePollTimer) {
    clearTimeout(activePollTimer);
    activePollTimer = null;
  }
  pbiState = {
    accessToken: null,
    refreshToken: null,
    expiresAt: 0,
    userEmail: null,
    clientId: PBI_CONFIG.clientId,
    pendingDeviceCode: null
  };
  await db.clearNamedAuthSession('powerbi_session');
}

function getAuthStatus() {
  const authenticated = Boolean(pbiState.accessToken || pbiState.refreshToken);
  return {
    authenticated,
    userEmail: pbiState.userEmail,
    expiresAt: pbiState.expiresAt,
    pendingDeviceCode: pbiState.pendingDeviceCode
  };
}

function encontrarMwcToken(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (typeof obj.mwcToken === 'string' && obj.mwcToken.length > 20) return obj.mwcToken;
  if (typeof obj.MwcToken === 'string' && obj.MwcToken.length > 20) return obj.MwcToken;
  for (const val of Object.values(obj)) {
    const found = encontrarMwcToken(val);
    if (found) return found;
  }
  return null;
}

function montarPayloadConsulta() {
  return {
    version: '1.0.0',
    queries: [
      {
        Query: {
          Commands: [
            {
              SemanticQueryDataShapeCommand: {
                Query: {
                  Version: 2,
                  From: [
                    { Name: 'c', Entity: 'CLIENTES', Type: 0 },
                    { Name: 'c1', Entity: 'CSM', Type: 0 },
                    { Name: 'h1', Entity: 'HISTORICO', Type: 0 },
                    { Name: 'c2', Entity: 'CLASSIFICAÇÃO', Type: 0 },
                    { Name: 'c3', Entity: 'CALENDARIO', Type: 0 }
                  ],
                  Select: [
                    { Column: { Expression: { SourceRef: { Source: 'c' } }, Property: 'data_entrada' }, Name: 'CLIENTES.data_entrada', NativeReferenceName: 'Entrada' },
                    { Column: { Expression: { SourceRef: { Source: 'c' } }, Property: 'data_fatura' }, Name: 'CLIENTES.data_fatura', NativeReferenceName: 'Fatura' },
                    { Column: { Expression: { SourceRef: { Source: 'c' } }, Property: 'data_fidelidade' }, Name: 'CLIENTES.data_fidelidade', NativeReferenceName: 'Fidelidade' },
                    { Column: { Expression: { SourceRef: { Source: 'c' } }, Property: 'Previsão de Cancelamento' }, Name: 'CLIENTES.Previsão de Cancelamento', NativeReferenceName: 'Previsão de Cancelamento' },
                    { Column: { Expression: { SourceRef: { Source: 'c1' } }, Property: 'ultimo_agendamento' }, Name: 'CSM.ultimo_agendamento', NativeReferenceName: 'Último Agendamento' },
                    { Column: { Expression: { SourceRef: { Source: 'c' } }, Property: 'status' }, Name: 'CLIENTES.status', NativeReferenceName: 'Status' },
                    { Column: { Expression: { SourceRef: { Source: 'c1' } }, Property: 'link' }, Name: 'CSM.link', NativeReferenceName: 'Link' },
                    { Column: { Expression: { SourceRef: { Source: 'c' } }, Property: 'forma_pagamento' }, Name: 'CLIENTES.forma_pagamento', NativeReferenceName: 'Pagamento' },
                    { Column: { Expression: { SourceRef: { Source: 'c' } }, Property: 'Dias Sem Acesso' }, Name: 'Sum(CLIENTES.Dias Sem Acesso)', NativeReferenceName: 'Dias Sem Acesso' },
                    { Column: { Expression: { SourceRef: { Source: 'c' } }, Property: 'qtde_alunos_ativos' }, Name: 'Sum(CLIENTES.qtde_alunos_ativos)', NativeReferenceName: 'Alunos Ativos' },
                    { Column: { Expression: { SourceRef: { Source: 'c' } }, Property: 'qtde_faturas_pagas' }, Name: 'Sum(CLIENTES.qtde_faturas_pagas)', NativeReferenceName: 'Faturas Pagas' },
                    { Column: { Expression: { SourceRef: { Source: 'c1' } }, Property: 'idcadastro' }, Name: 'CSM.idcadastro', NativeReferenceName: 'Idcadastro' },
                    { Column: { Expression: { SourceRef: { Source: 'c1' } }, Property: 'descricaomodelooperacao' }, Name: 'CSM.descricaomodelooperacao', NativeReferenceName: 'Modelo de Operação' },
                    { Column: { Expression: { SourceRef: { Source: 'c1' } }, Property: 'descricaomodalidade' }, Name: 'CSM.descricaomodalidade', NativeReferenceName: 'Modalidade' },
                    { Column: { Expression: { SourceRef: { Source: 'c' } }, Property: 'csmengajamento' }, Name: 'CLIENTES.csmengajamento', NativeReferenceName: 'Csm Engajamento' },
                    { Column: { Expression: { SourceRef: { Source: 'c' } }, Property: 'csmretencao' }, Name: 'CLIENTES.csmretencao', NativeReferenceName: 'Csm Retenção' },
                    { Measure: { Expression: { SourceRef: { Source: 'h1' } }, Property: 'HS30DIAS' }, Name: 'HISTORICO.HS7DIAS', NativeReferenceName: 'Health Score' },
                    { Measure: { Expression: { SourceRef: { Source: 'h1' } }, Property: 'HSNOVO30DIAS' }, Name: 'HISTORICO.HSNOVO7DIAS', NativeReferenceName: 'Health Score Novo' },
                    { Column: { Expression: { SourceRef: { Source: 'c2' } }, Property: 'label' }, Name: 'CLASSIFICAÇÃO.label', NativeReferenceName: 'Classificação HS novo1' },
                    { Column: { Expression: { SourceRef: { Source: 'c' } }, Property: 'nome_fantasia' }, Name: 'CLIENTES.nome_fantasia', NativeReferenceName: 'Nome Fantasia' }
                  ],
                  Where: [
                    {
                      Condition: {
                        Comparison: {
                          ComparisonKind: 0,
                          Left: { Column: { Expression: { SourceRef: { Source: 'c1' } }, Property: 'cancel_futuro' } },
                          Right: { Literal: { Value: '1L' } }
                        }
                      }
                    },
                    {
                      Condition: {
                        In: {
                          Expressions: [{ Column: { Expression: { SourceRef: { Source: 'c3' } }, Property: 'Mês Atual' } }],
                          Values: [[{ Literal: { Value: "'Mês Atual'" } }]]
                        }
                      }
                    }
                  ],
                  OrderBy: [
                    {
                      Direction: 1,
                      Expression: {
                        Column: {
                          Expression: { SourceRef: { Source: 'c' } },
                          Property: 'Previsão de Cancelamento'
                        }
                      }
                    }
                  ]
                },
                Binding: {
                  Primary: {
                    Groupings: [{ Projections: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19] }]
                  },
                  DataReduction: {
                    DataVolume: 4,
                    Primary: { Window: { Count: 30000 } }
                  },
                  Version: 1
                },
                ExecutionMetricsKind: 1
              }
            }
          ]
        },
        QueryId: crypto.randomUUID(),
        ApplicationContext: {
          DatasetId: PBI_CONFIG.datasetId,
          Sources: [
            {
              ReportId: PBI_CONFIG.reportId,
              VisualId: PBI_CONFIG.visualId,
              HostProperties: {
                ConsumptionMethod: 'Power BI Web App',
                UserSession: crypto.randomUUID()
              }
            }
          ]
        }
      }
    ],
    cancelQueries: [],
    modelId: PBI_CONFIG.modelId,
    userPreferredLocale: 'pt-BR',
    allowLongRunningQueries: true
  };
}

function temBit(mask, bitIndex) {
  if (!mask) return false;
  return Math.floor(mask / Math.pow(2, bitIndex)) % 2 === 1;
}

function decodificarDsrParaLinhas(queryResponse) {
  const resultData = queryResponse?.results?.[0]?.result?.data;
  if (!resultData) {
    const errMsg = queryResponse?.results?.[0]?.result?.error?.message;
    throw new Error(errMsg || 'Resposta inválida do Power BI.');
  }

  const selects = resultData.descriptor?.Select || [];
  const ds = resultData.dsr?.DS?.[0];
  if (!ds) return [];

  const valueDicts = ds.ValueDicts || {};
  const pageHolders = Array.isArray(ds.PH) ? ds.PH : [];

  const codeToName = {};
  for (const s of selects) {
    if (s.Value && s.Name) codeToName[s.Value] = s.Name;
  }

  let schema = [];
  let prevRowValues = [];
  const linhas = [];

  for (const ph of pageHolders) {
    const dm0 = Array.isArray(ph.DM0) ? ph.DM0 : [];

    for (const item of dm0) {
      if (Array.isArray(item.S)) {
        schema = item.S;
      }

      const nullMask = Number(item['Ø'] || 0);
      const repeatMask = Number(item.R || 0);
      const compacted = Array.isArray(item.C) ? item.C : [];
      let cIdx = 0;

      const currentValues = new Array(schema.length).fill(null);
      const rowObj = {};

      for (let i = 0; i < schema.length; i++) {
        const col = schema[i];
        let val = null;

        if (temBit(nullMask, i)) {
          val = null;
        } else if (temBit(repeatMask, i)) {
          val = prevRowValues[i] ?? null;
        } else {
          const raw = compacted[cIdx++];
          if (raw === null || raw === undefined) {
            val = null;
          } else if (col.DN && Array.isArray(valueDicts[col.DN])) {
            val = valueDicts[col.DN][raw] ?? raw;
          } else if (col.T === 7 && typeof raw === 'number') {
            val = new Date(raw).toISOString().slice(0, 10); // YYYY-MM-DD
          } else {
            val = raw;
          }
        }

        currentValues[i] = val;
        const fullName = codeToName[col.N] || col.N;
        rowObj[fullName] = val;
      }

      prevRowValues = currentValues;

      const idCadastro = String(rowObj['CSM.idcadastro'] ?? '').trim();
      if (!idCadastro) continue;

      linhas.push({
        Idcadastro: idCadastro,
        'Nome Fantasia': String(rowObj['CLIENTES.nome_fantasia'] ?? '').trim(),
        Status: String(rowObj['CLIENTES.status'] ?? '').trim(),
        'Previsão de Cancelamento': rowObj['CLIENTES.Previsão de Cancelamento'] || '',
        'Último Agendamento': rowObj['CSM.ultimo_agendamento'] || '',
        Link: String(rowObj['CSM.link'] ?? '').trim(),
        fromPowerBi: true
      });
    }
  }

  return linhas;
}

async function buscarClientesBI({ filtroStatus = 'todos' } = {}, retry = true) {
  const token = await getValidToken();
  const payload = montarPayloadConsulta(filtroStatus);
  const requestId = crypto.randomUUID();

  // 1. Obtém o MWCToken atualizado do relatório para consultar o QES dedicado
  let mwcToken = null;
  try {
    const exploreRes = await fetch(
      `${PBI_CONFIG.wabiBaseUrl}/explore/reports/${PBI_CONFIG.reportId}/modelsAndExploration?preferReadOnlySession=true`,
      {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Accept': 'application/json',
          'X-PowerBI-HostEnv': 'Power BI Web App'
        }
      }
    );

    if (exploreRes.status === 401 && retry && pbiState.refreshToken) {
      await refreshAccessToken();
      return buscarClientesBI({ filtroStatus }, false);
    }

    if (exploreRes.ok) {
      const exploreJson = await exploreRes.json().catch(() => ({}));
      mwcToken = encontrarMwcToken(exploreJson);
    }
  } catch (err) {
    console.warn('[POWERBI] Aviso ao obter MWCToken, tentando endpoint direto:', err.message);
  }

  // 2. Executa a query na tabela do relatório
  const queryUrl = mwcToken
    ? PBI_CONFIG.qesQueryUrl
    : `${PBI_CONFIG.wabiBaseUrl}/public/reports/querydata?synchronous=true`;

  const authHeader = mwcToken ? `MWCToken ${mwcToken}` : `Bearer ${token}`;

  const queryRes = await fetch(queryUrl, {
    method: 'POST',
    headers: {
      'Authorization': authHeader,
      'Content-Type': 'application/json;charset=UTF-8',
      'Accept': 'application/json, text/plain, */*',
      'RequestId': requestId,
      'ActivityId': requestId,
      'X-Ms-Workload-Resource-Moniker': PBI_CONFIG.datasetId
    },
    body: JSON.stringify(payload)
  });

  if (queryRes.status === 401 && retry && pbiState.refreshToken) {
    await refreshAccessToken();
    return buscarClientesBI({ filtroStatus }, false);
  }

  const queryJson = await queryRes.json().catch(() => ({}));
  if (!queryRes.ok) {
    throw new Error(queryJson?.error?.message || `Erro ao consultar Power BI (HTTP ${queryRes.status})`);
  }

  return decodificarDsrParaLinhas(queryJson);
}

module.exports = {
  initAuth,
  iniciarDeviceLogin,
  logoutPowerBi,
  getAuthStatus,
  buscarClientesBI
};