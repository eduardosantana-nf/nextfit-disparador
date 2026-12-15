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
  visualIdCancelados: process.env.POWERBI_VISUAL_ID_CANCELADOS || 'cd8db8dc22a9b008723c',
  modelId: Number(process.env.POWERBI_MODEL_ID || 5485333),
  desempenhoWorkspaceId: process.env.POWERBI_DESEMPENHO_WORKSPACE_ID || 'f25ad1fd-3693-4e52-b466-fba5d97cfb48',
  desempenhoDatasetId: process.env.POWERBI_DESEMPENHO_DATASET_ID || '52395001-1184-49bd-971d-aa1f96c03b96',
  desempenhoModelId: Number(process.env.POWERBI_DESEMPENHO_MODEL_ID || 5260636),
  desempenhoReportId: process.env.POWERBI_DESEMPENHO_REPORT_ID || '',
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

let cachedDesempenhoReportId = PBI_CONFIG.desempenhoReportId || null;

async function obterMwcTokenDesempenho(token) {
  // 1. Tenta gerar o MWCToken diretamente pelo datasetId + workspaceId no WABI
  try {
    const genRes = await fetch(`${PBI_CONFIG.wabiBaseUrl}/metadata/v201606/generatemwctoken`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify({
        datasetObjectId: PBI_CONFIG.desempenhoDatasetId,
        workspaceObjectId: PBI_CONFIG.desempenhoWorkspaceId
      })
    });
    if (genRes.ok) {
      const genJson = await genRes.json().catch(() => ({}));
      const directToken = encontrarMwcToken(genJson);
      if (directToken) return { mwcToken: directToken, reportId: cachedDesempenhoReportId };
    }
  } catch {}

  // 2. Fallback: localiza o reportId associado ao dataset ES - DESEMPENHO
  if (!cachedDesempenhoReportId) {
    const endpoints = [
      `https://api.powerbi.com/v1.0/myorg/groups/${PBI_CONFIG.desempenhoWorkspaceId}/reports`,
      'https://api.powerbi.com/v1.0/myorg/reports'
    ];
    for (const url of endpoints) {
      const res = await fetch(url, {
        method: 'GET',
        headers: { 'Authorization': `Bearer ${token}`, 'Accept': 'application/json' }
      }).catch(() => null);
      if (res && res.ok) {
        const data = await res.json().catch(() => ({}));
        const rep = (data.value || []).find(r => r.datasetId === PBI_CONFIG.desempenhoDatasetId);
        if (rep && rep.id) {
          cachedDesempenhoReportId = rep.id;
          break;
        }
      }
    }
  }

  if (cachedDesempenhoReportId) {
    const exploreRes = await fetch(
      `${PBI_CONFIG.wabiBaseUrl}/explore/reports/${cachedDesempenhoReportId}/modelsAndExploration?preferReadOnlySession=true`,
      {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Accept': 'application/json',
          'X-PowerBI-HostEnv': 'Power BI Web App'
        }
      }
    ).catch(() => null);

    if (exploreRes && exploreRes.ok) {
      const exploreJson = await exploreRes.json().catch(() => ({}));
      const mwcToken = encontrarMwcToken(exploreJson);
      if (mwcToken) return { mwcToken, reportId: cachedDesempenhoReportId };
    }
  }

  return { mwcToken: null, reportId: cachedDesempenhoReportId };
}

async function executarMedidaDesempenho(token, mwcToken, reportId, entity, property, nativeName) {
  const sources = reportId
    ? [{
        ReportId: reportId,
        HostProperties: {
          ConsumptionMethod: 'Power BI Web App',
          UserSession: crypto.randomUUID()
        }
      }]
    : [];

  const payload = {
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
                    { Name: 'g1', Entity: entity, Type: 0 },
                    { Name: 'c', Entity: 'CALENDARIO', Type: 0 }
                  ],
                  Select: [
                    {
                      Measure: {
                        Expression: { SourceRef: { Source: 'g1' } },
                        Property: property
                      },
                      Name: `${entity}.${property}`,
                      NativeReferenceName: nativeName
                    }
                  ],
                  Where: [
                    {
                      Condition: {
                        In: {
                          Expressions: [{ Column: { Expression: { SourceRef: { Source: 'c' } }, Property: 'Mês Atual' } }],
                          Values: [[{ Literal: { Value: "'Mês Atual'" } }]]
                        }
                      }
                    }
                  ]
                },
                Binding: {
                  Primary: { Groupings: [{ Projections: [0] }] },
                  DataReduction: { DataVolume: 3, Primary: { Top: {} } },
                  Version: 1
                }
              }
            }
          ]
        },
        QueryId: crypto.randomUUID(),
        ApplicationContext: {
          DatasetId: PBI_CONFIG.desempenhoDatasetId,
          Sources: sources
        }
      }
    ],
    cancelQueries: [],
    modelId: PBI_CONFIG.desempenhoModelId,
    userPreferredLocale: 'pt-BR',
    allowLongRunningQueries: true
  };

  const queryUrl = mwcToken
    ? PBI_CONFIG.qesQueryUrl
    : `${PBI_CONFIG.wabiBaseUrl}/public/reports/querydata?synchronous=true`;

  const res = await fetch(queryUrl, {
    method: 'POST',
    headers: {
      'Authorization': mwcToken ? `MWCToken ${mwcToken}` : `Bearer ${token}`,
      'Content-Type': 'application/json;charset=UTF-8',
      'Accept': 'application/json, text/plain, */*',
      'RequestId': crypto.randomUUID(),
      'ActivityId': crypto.randomUUID(),
      'X-Ms-Workload-Resource-Moniker': PBI_CONFIG.desempenhoDatasetId
    },
    body: JSON.stringify(payload)
  });

  const json = await res.json().catch(() => null);
  if (!res.ok) {
    console.warn(`[POWERBI] Falha na medida ${entity}.${property} (HTTP ${res.status}):`, json?.error?.message || '');
    return null;
  }
  return extrairValorEscalarDsr(json);
}

async function buscarMetricasDesempenhoBI(retry = true) {
  const token = await getValidToken();
  const { mwcToken, reportId } = await obterMwcTokenDesempenho(token);

  const [recuperacoesNecessarias, churnInadimplencia, churnGeralPrimario, ultimaAtualizacaoBi] = await Promise.all([
    executarMedidaDesempenho(token, mwcToken, reportId, 'GERAL_MEDIDAS', 'RECUPERACAO NECESSARIA GERAL', 'Geral'),
    executarMedidaDesempenho(token, mwcToken, reportId, 'MEDIDAS_CHURN', 'CHURN_TRANSACIONAL_INADIMPLENCIA', 'CHURN_TRANSACIONAL_INADIMPLENCIA'),
    executarMedidaDesempenho(token, mwcToken, reportId, 'MEDIDAS_CHURN', 'CHURN_GERAL', 'CHURN_GERAL'),
    executarMedidaDesempenho(token, mwcToken, reportId, 'AGORA', 'ATUALIZAÇÃO', 'ATUALIZAÇÃO1')
  ]);

  if (
    retry &&
    pbiState.refreshToken &&
    recuperacoesNecessarias === null &&
    churnInadimplencia === null &&
    churnGeralPrimario === null
  ) {
    await refreshAccessToken();
    return buscarMetricasDesempenhoBI(false);
  }

  let churnGeral = churnGeralPrimario;
  if (churnGeral === null) {
    churnGeral = await executarMedidaDesempenho(token, mwcToken, reportId, 'MEDIDAS_CHURN', 'CHURN GERAL', 'CHURN GERAL');
  }

  return {
    churnGeral,
    churnInadimplencia,
    recuperacoesNecessarias,
    ultimaAtualizacaoBi: typeof ultimaAtualizacaoBi === 'string' ? ultimaAtualizacaoBi : null,
    atualizadoEm: new Date().toISOString()
  };
}

function extrairValorEscalarDsr(queryResponse) {
  const dm0 = queryResponse?.results?.[0]?.result?.data?.dsr?.DS?.[0]?.PH?.[0]?.DM0;
  if (!Array.isArray(dm0) || !dm0.length) return null;
  const row = dm0[0];
  const raw =
    row.M0 !== undefined && row.M0 !== null
      ? row.M0
      : Array.isArray(row.C) && row.C.length > 0
        ? row.C[0]
        : null;

  if (raw === null || raw === undefined) return null;
  const num = Number(raw);
  return !isNaN(num) && String(raw).trim() !== '' ? num : String(raw);
}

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

function montarPayloadConsulta(filtroStatus = 'cancelados_mes') {
  if (filtroStatus === 'cancelado') {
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
                      { Name: 'v', Entity: 'CSM', Type: 0 },
                      { Name: 'v1', Entity: 'CLIENTES', Type: 0 },
                      { Name: 'h', Entity: 'HISTORICO', Type: 0 },
                      { Name: 'o', Entity: 'OPERACAO_ETAPAS', Type: 0 },
                      { Name: 'o1', Entity: 'OPERACAO_APOIO', Type: 0 },
                      { Name: 'e', Entity: 'ETAPAS', Type: 0 }
                    ],
                    Select: [
                      { Column: { Expression: { SourceRef: { Source: 'v1' } }, Property: 'Dias Sem Acesso' }, Name: 'Sum(v_clientes.Dias Sem Acesso)', NativeReferenceName: 'Dias Sem Acesso' },
                      { Column: { Expression: { SourceRef: { Source: 'v1' } }, Property: 'qtde_alunos_ativos' }, Name: 'Sum(v_clientes.qtde_alunos_ativos)', NativeReferenceName: 'Qtde. de Alunos Ativos' },
                      { Column: { Expression: { SourceRef: { Source: 'v1' } }, Property: 'Previsão de Cancelamento' }, Name: 'v_clientes.Previsão de Cancelamento', NativeReferenceName: 'Previsão de Cancelamento' },
                      { Column: { Expression: { SourceRef: { Source: 'v1' } }, Property: 'forma_pagamento' }, Name: 'v_clientes.forma_pagamento', NativeReferenceName: 'Pagamento' },
                      { Column: { Expression: { SourceRef: { Source: 'v' } }, Property: 'auxilio' }, Name: 'v_csm.auxilio', NativeReferenceName: 'Auxílio Comercial' },
                      { Column: { Expression: { SourceRef: { Source: 'v' } }, Property: 'STATUSRET' }, Name: 'v_csm.STATUSRET', NativeReferenceName: 'Status' },
                      { Measure: { Expression: { SourceRef: { Source: 'h' } }, Property: 'HS30DIAS' }, Name: 'HISTORICO.HSRECENTE', NativeReferenceName: 'Health Score' },
                      { Column: { Expression: { SourceRef: { Source: 'v' } }, Property: 'idcadastro' }, Name: 'CSM.idcadastro', NativeReferenceName: 'ID Cadastro' },
                      { Column: { Expression: { SourceRef: { Source: 'v' } }, Property: 'datasolicitacao' }, Name: 'CSM.datasolicitacao', NativeReferenceName: 'Solicitação Cancelamento' },
                      { Column: { Expression: { SourceRef: { Source: 'v' } }, Property: 'link' }, Name: 'CSM.link', NativeReferenceName: 'ADM' },
                      { Column: { Expression: { SourceRef: { Source: 'v' } }, Property: 'fidelidade' }, Name: 'CSM.fidelidade', NativeReferenceName: 'Data de Fidelidade' },
                      { Column: { Expression: { SourceRef: { Source: 'v' } }, Property: 'datacancelamento' }, Name: 'CSM.datacancelamento', NativeReferenceName: 'Data de Cancelamento' },
                      { Column: { Expression: { SourceRef: { Source: 'v' } }, Property: 'descricaomotivocancelamento' }, Name: 'CSM.descricaomotivocancelamento', NativeReferenceName: 'Motivo de Cancelamento' },
                      { Aggregation: { Expression: { Column: { Expression: { SourceRef: { Source: 'v' } }, Property: 'qtd_contatos_retencao' } }, Function: 0 }, Name: 'Sum(CSM.qtd_contatos_retencao)', NativeReferenceName: 'Qtd. Contato' },
                      { Aggregation: { Expression: { Column: { Expression: { SourceRef: { Source: 'v' } }, Property: 'qtd_ligacoes_retencao' } }, Function: 0 }, Name: 'Sum(CSM.qtd_ligacoes_retencao)', NativeReferenceName: 'Obs. Ligações' },
                      { Aggregation: { Expression: { Column: { Expression: { SourceRef: { Source: 'o' } }, Property: 'dias_sem_contato' } }, Function: 0 }, Name: 'Sum(OPERACAO_ETAPAS.dias_sem_contato)', NativeReferenceName: 'Dias Sem Contato' },
                      { Column: { Expression: { SourceRef: { Source: 'v' } }, Property: 'renovacaoautomatica' }, Name: 'CSM.renovacaoautomatica', NativeReferenceName: 'Renovação Automática' },
                      { Column: { Expression: { SourceRef: { Source: 'v' } }, Property: 'ultimo_agendamento' }, Name: 'CSM.ultimo_agendamento', NativeReferenceName: 'Ultimo Agendamento' },
                      { Column: { Expression: { SourceRef: { Source: 'o' } }, Property: 'flag_renovacao' }, Name: 'Sum(OPERACAO_ETAPAS.flag_renovacao)', NativeReferenceName: 'Fase de Renovação' },
                      { Measure: { Expression: { SourceRef: { Source: 'h' } }, Property: 'COR_DIAS_DTFIDELIDADE' }, Name: 'HISTORICO.COR_DIAS_DTFIDELIDADE' },
                      { Measure: { Expression: { SourceRef: { Source: 'h' } }, Property: 'COR_DIAS_DTFATURA' }, Name: 'HISTORICO.COR_DIAS_DTFATURA' },
                      { Measure: { Expression: { SourceRef: { Source: 'o1' } }, Property: 'DICT RETENCAO PZ' }, Name: 'OPERACAO_APOIO.DICT RETENCAO PZ' }
                    ],
                    Where: [
                      {
                        Condition: {
                          In: {
                            Expressions: [{ Column: { Expression: { SourceRef: { Source: 'e' } }, Property: 'etapas' } }],
                            Values: [[{ Literal: { Value: "'CANCELADOS MES'" } }]]
                          }
                        }
                      },
                      {
                        Condition: {
                          In: {
                            Expressions: [{ Column: { Expression: { SourceRef: { Source: 'e' } }, Property: 'squads' } }],
                            Values: [[{ Literal: { Value: "'Retenção'" } }]]
                          }
                        }
                      }
                    ],
                    OrderBy: [
                      { Direction: 1, Expression: { Column: { Expression: { SourceRef: { Source: 'v' } }, Property: 'idcadastro' } } }
                    ]
                  },
                  Binding: {
                    Primary: {
                      Groupings: [{ Projections: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21] }]
                    },
                    DataReduction: {
                      DataVolume: 4,
                      Primary: { Window: { Count: 30000 } }
                    },
                    SuppressedJoinPredicates: [19, 20, 21],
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
                VisualId: PBI_CONFIG.visualIdCancelados,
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

function decodificarDsrParaLinhas(queryResponse, filtroStatus = 'cancelados_mes') {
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

      const isCanceladosTable = filtroStatus === 'cancelado';
      const statusRaw = String(
        rowObj['CLIENTES.status'] ??
        (isCanceladosTable ? 'Cancelado' : rowObj['v_csm.STATUSRET']) ??
        ''
      ).trim();

      const previsaoCanc =
        rowObj['CLIENTES.Previsão de Cancelamento'] ||
        rowObj['v_clientes.Previsão de Cancelamento'] ||
        rowObj['CSM.datacancelamento'] ||
        '';

      linhas.push({
        Idcadastro: idCadastro,
        'Nome Fantasia': String(rowObj['CLIENTES.nome_fantasia'] ?? '').trim(),
        Status: statusRaw,
        'Previsão de Cancelamento': previsaoCanc,
        'Último Agendamento': rowObj['CSM.ultimo_agendamento'] || '',
        Link: String(rowObj['CSM.link'] ?? '').trim(),
        fromPowerBi: true,
        biQueryType: isCanceladosTable ? 'cancelados_mes' : 'cancel_futuro'
      });
    }
  }

  return linhas;
}

async function buscarClientesBI({ filtroStatus = 'todos' } = {}) {
  const token = await ensureValidAccessToken();
  const reportId = process.env.POWERBI_REPORT_ID || '1b0d9151-c6a9-4187-aa43-af63fc9955f5';
  const datasetId = process.env.POWERBI_DATASET_ID || 'b24c679f-9f80-4e0c-83c3-740b143a1491';
  const visualId = process.env.POWERBI_VISUAL_ID_CANCELADOS || 'cd8db8dc22a9b008723c';
  const qesUrl =
    process.env.POWERBI_QES_URL ||
    'https://pbipbras1-brazilsouth.pbidedicated.windows.net/webapi/capacities/35002011-1757-4452-BD1D-4720F6123619/workloads/QES/QueryExecutionService/automatic/public/query';

  const mwcToken = await obterMwcToken(token, reportId, datasetId);

  const mapaEtapas = {
    todos: ["'SOMENTE LEITURA'", "'BLOQUEADO'", "'CANCELADOS MES'"],
    somente_leitura: ["'SOMENTE LEITURA'"],
    bloqueado: ["'BLOQUEADO'"],
    cancelado: ["'CANCELADOS MES'"]
  };

  const etapasSelecionadas = mapaEtapas[filtroStatus] || mapaEtapas.todos;

  const payload = {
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
                    { Name: 'v', Entity: 'CSM', Type: 0 },
                    { Name: 'v1', Entity: 'CLIENTES', Type: 0 },
                    { Name: 'h', Entity: 'HISTORICO', Type: 0 },
                    { Name: 'o', Entity: 'OPERACAO_ETAPAS', Type: 0 },
                    { Name: 'o1', Entity: 'OPERACAO_APOIO', Type: 0 },
                    { Name: 'e', Entity: 'ETAPAS', Type: 0 }
                  ],
                  Select: [
                    { Column: { Expression: { SourceRef: { Source: 'v1' } }, Property: 'Dias Sem Acesso' }, Name: 'Sum(v_clientes.Dias Sem Acesso)', NativeReferenceName: 'Dias Sem Acesso' },
                    { Column: { Expression: { SourceRef: { Source: 'v1' } }, Property: 'qtde_alunos_ativos' }, Name: 'Sum(v_clientes.qtde_alunos_ativos)', NativeReferenceName: 'Qtde. de Alunos Ativos' },
                    { Column: { Expression: { SourceRef: { Source: 'v1' } }, Property: 'Previsão de Cancelamento' }, Name: 'v_clientes.Previsão de Cancelamento', NativeReferenceName: 'Previsão de Cancelamento' },
                    { Column: { Expression: { SourceRef: { Source: 'v1' } }, Property: 'forma_pagamento' }, Name: 'v_clientes.forma_pagamento', NativeReferenceName: 'Pagamento' },
                    { Column: { Expression: { SourceRef: { Source: 'v' } }, Property: 'auxilio' }, Name: 'v_csm.auxilio', NativeReferenceName: 'Auxílio Comercial' },
                    { Column: { Expression: { SourceRef: { Source: 'v' } }, Property: 'STATUSRET' }, Name: 'v_csm.STATUSRET', NativeReferenceName: 'Status' },
                    { Measure: { Expression: { SourceRef: { Source: 'h' } }, Property: 'HS30DIAS' }, Name: 'HISTORICO.HSRECENTE', NativeReferenceName: 'Health Score' },
                    { Column: { Expression: { SourceRef: { Source: 'v' } }, Property: 'idcadastro' }, Name: 'CSM.idcadastro', NativeReferenceName: 'ID Cadastro' },
                    { Column: { Expression: { SourceRef: { Source: 'v' } }, Property: 'datasolicitacao' }, Name: 'CSM.datasolicitacao', NativeReferenceName: 'Solicitação Cancelamento' },
                    { Column: { Expression: { SourceRef: { Source: 'v' } }, Property: 'link' }, Name: 'CSM.link', NativeReferenceName: 'ADM' },
                    { Column: { Expression: { SourceRef: { Source: 'v' } }, Property: 'fidelidade' }, Name: 'CSM.fidelidade', NativeReferenceName: 'Data de Fidelidade' },
                    { Column: { Expression: { SourceRef: { Source: 'v' } }, Property: 'datacancelamento' }, Name: 'CSM.datacancelamento', NativeReferenceName: 'Data de Cancelamento' },
                    { Column: { Expression: { SourceRef: { Source: 'v' } }, Property: 'descricaomotivocancelamento' }, Name: 'CSM.descricaomotivocancelamento', NativeReferenceName: 'Motivo de Cancelamento' },
                    { Aggregation: { Expression: { Column: { Expression: { SourceRef: { Source: 'v' } }, Property: 'qtd_contatos_retencao' } }, Function: 0 }, Name: 'Sum(CSM.qtd_contatos_retencao)', NativeReferenceName: 'Qtd. Contato' },
                    { Aggregation: { Expression: { Column: { Expression: { SourceRef: { Source: 'v' } }, Property: 'qtd_ligacoes_retencao' } }, Function: 0 }, Name: 'Sum(CSM.qtd_ligacoes_retencao)', NativeReferenceName: 'Obs. Ligações' },
                    { Aggregation: { Expression: { Column: { Expression: { SourceRef: { Source: 'o' } }, Property: 'dias_sem_contato' } }, Function: 0 }, Name: 'Sum(OPERACAO_ETAPAS.dias_sem_contato)', NativeReferenceName: 'Dias Sem Contato' },
                    { Column: { Expression: { SourceRef: { Source: 'v' } }, Property: 'renovacaoautomatica' }, Name: 'CSM.renovacaoautomatica', NativeReferenceName: 'Renovação Automática' },
                    { Column: { Expression: { SourceRef: { Source: 'v' } }, Property: 'ultimo_agendamento' }, Name: 'CSM.ultimo_agendamento', NativeReferenceName: 'Ultimo Agendamento' },
                    { Column: { Expression: { SourceRef: { Source: 'o' } }, Property: 'flag_renovacao' }, Name: 'Sum(OPERACAO_ETAPAS.flag_renovacao)', NativeReferenceName: 'Fase de Renovação' },
                    { Measure: { Expression: { SourceRef: { Source: 'h' } }, Property: 'COR_DIAS_DTFIDELIDADE' }, Name: 'HISTORICO.COR_DIAS_DTFIDELIDADE' },
                    { Measure: { Expression: { SourceRef: { Source: 'h' } }, Property: 'COR_DIAS_DTFATURA' }, Name: 'HISTORICO.COR_DIAS_DTFATURA' },
                    { Measure: { Expression: { SourceRef: { Source: 'o1' } }, Property: 'DICT RETENCAO PZ' }, Name: 'OPERACAO_APOIO.DICT RETENCAO PZ' }
                  ],
                  Where: [
                    {
                      Condition: {
                        In: {
                          Expressions: [{ Column: { Expression: { SourceRef: { Source: 'e' } }, Property: 'etapas' } }],
                          Values: etapasSelecionadas.map(v => [{ Literal: { Value: v } }])
                        }
                      }
                    },
                    {
                      Condition: {
                        In: {
                          Expressions: [{ Column: { Expression: { SourceRef: { Source: 'e' } }, Property: 'squads' } }],
                          Values: [[{ Literal: { Value: "'Retenção'" } }]]
                        }
                      }
                    }
                  ],
                  OrderBy: [
                    { Direction: 1, Expression: { Column: { Expression: { SourceRef: { Source: 'v' } }, Property: 'idcadastro' } } }
                  ]
                },
                Binding: {
                  Primary: {
                    Groupings: [{ Projections: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21] }]
                  },
                  DataReduction: {
                    DataVolume: 3,
                    Primary: { Window: { Count: 1000 } }
                  },
                  SuppressedJoinPredicates: [19, 20, 21],
                  Version: 1
                },
                ExecutionMetricsKind: 1
              }
            }
          ]
        },
        ApplicationContext: {
          DatasetId: datasetId,
          Sources: [
            {
              ReportId: reportId,
              VisualId: visualId,
              HostProperties: { ConsumptionMethod: 'Power BI Web App' }
            }
          ]
        }
      }
    ],
    cancelQueries: [],
    modelId: 5485333,
    userPreferredLocale: 'pt-BR',
    allowLongRunningQueries: true
  };

  const res = await fetch(qesUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json;charset=UTF-8',
      Accept: 'application/json, text/plain, */*',
      Authorization: `MWCToken ${mwcToken}`,
      Origin: 'https://app.powerbi.com',
      Referer: 'https://app.powerbi.com/'
    },
    body: JSON.stringify(payload)
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error?.message || `Erro HTTP ${res.status} ao consultar tabela geral do Power BI.`);
  }

  const queryResult = data?.results?.[0]?.result?.data;
  if (!queryResult) return [];

  const rawRows = decodificarDsrParaLinhas(queryResult);

  return rawRows.map(raw => ({
    Idcadastro: String(raw['CSM.idcadastro'] || '').trim(),
    Nome: 'Cliente',
    Status: String(raw['v_csm.STATUSRET'] || '').trim(),
    'Previsão de Cancelamento': raw['v_clientes.Previsão de Cancelamento'] ?? '',
    'Solicitação Cancelamento': raw['CSM.datasolicitacao'] ?? '',
    'Ultimo Agendamento': raw['CSM.ultimo_agendamento'] ?? '',
    'Data de Cancelamento': raw['CSM.datacancelamento'] ?? '',
    Pagamento: String(raw['v_clientes.forma_pagamento'] || '').trim(),
    Link: String(raw['CSM.link'] || '').trim(),
    __fromEtapasBI: true
  }));
}

function temBit(mask, bitIndex) {
  if (!mask) return false;
  return Math.floor(mask / Math.pow(2, bitIndex)) % 2 === 1;
}

module.exports = {
  initAuth,
  iniciarDeviceLogin,
  logoutPowerBi,
  getAuthStatus,
  buscarClientesBI,
  buscarMetricasDesempenhoBI
};