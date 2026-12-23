const db = require('./database');

const BASE_URL = 'https://apiadm.nextfit.com.br/api';
const NEXTFIT_HEADERS = {
  'Origin': 'https://adm.nextfit.com.br',
  'Referer': 'https://adm.nextfit.com.br/'
};

let authState = {
  accessToken: null,
  refreshToken: null,
  expiresAt: 0,
  userEmail: null
};

async function initAuth() {
  const saved = await db.loadAuthSession();
  if (saved && saved.accessToken) {
    authState = saved;
    if (Date.now() >= authState.expiresAt) {
      await refreshAccessToken().catch(() => {});
    }
    console.log(`[AUTH] Sessão Next Fit restaurada (${authState.userEmail || 'usuário'}).`);
  }
}

async function loginNextFit({ username, password, code }) {
  const body = new URLSearchParams({
    username,
    password,
    grant_type: 'password',
    code: String(code || '').trim()
  });

  const res = await fetch(`${BASE_URL}/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...NEXTFIT_HEADERS
    },
    body: body.toString()
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || data.Message || `Falha no login Next Fit (HTTP ${res.status})`);
  }

  authState = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || null,
    expiresAt: Date.now() + ((data.expires_in || 1800) - 120) * 1000,
    userEmail: username
  };

  await db.saveAuthSession(authState);
  return getAuthStatus();
}

async function refreshAccessToken() {
  if (!authState.refreshToken) {
    await logoutNextFit();
    throw new Error('Sessão Next Fit expirada. Faça login novamente.');
  }

  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: authState.refreshToken
  });

  const res = await fetch(`${BASE_URL}/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...NEXTFIT_HEADERS
    },
    body: body.toString()
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    if (res.status === 400 || res.status === 401) {
      await logoutNextFit();
    }
    throw new Error('Refresh token expirado. Reconecte sua conta Next Fit.');
  }

  authState.accessToken = data.access_token;
  if (data.refresh_token) authState.refreshToken = data.refresh_token;
  authState.expiresAt = Date.now() + ((data.expires_in || 1800) - 120) * 1000;
  await db.saveAuthSession(authState);
}

async function ensureFreshSession() {
  if (!authState.accessToken) return;
  if (Date.now() >= authState.expiresAt) {
    await refreshAccessToken().catch(() => {});
  }
}

async function getValidToken() {
  if (!authState.accessToken) {
    throw new Error('Next Fit não conectado. Faça login no topo do painel.');
  }
  if (Date.now() >= authState.expiresAt) {
    await refreshAccessToken();
  }
  return authState.accessToken;
}

function getAuthStatus() {
  return {
    connected: Boolean(authState.accessToken),
    userEmail: authState.userEmail,
    expiresAt: authState.expiresAt
  };
}

async function logoutNextFit() {
  authState = { accessToken: null, refreshToken: null, expiresAt: 0, userEmail: null };
  await db.clearAuthSession();
}

// Renova automaticamente a cada 10 minutos se estiver perto de expirar
setInterval(() => {
  if (authState.accessToken && authState.refreshToken && Date.now() >= authState.expiresAt - 120000) {
    refreshAccessToken().catch(() => {});
  }
}, 10 * 60 * 1000);

function normalizarDataISO(valor) {
  if (!valor) return '';
  const str = String(valor).trim();
  const iso = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) {
    return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`;
  }
  const br = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (br) {
    return `${br[3]}-${br[2].padStart(2, '0')}-${br[1].padStart(2, '0')}`;
  }
  return '';
}

function formatarDataBR(valor) {
  const iso = normalizarDataISO(valor);
  if (!iso) return '';
  const [ano, mes, dia] = iso.split('-');
  return `${dia}/${mes}/${ano}`;
}

function normalizarMesAno(valor) {
  if (!valor) return '';
  const str = String(valor).trim();
  const iso = str.match(/^(\d{4})-(\d{1,2})/);
  if (iso) return `${iso[1]}-${iso[2].padStart(2, '0')}`;
  const dmy = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (dmy) return `${dmy[3]}-${dmy[2].padStart(2, '0')}`;
  const my = str.match(/^(\d{1,2})\/(\d{4})/);
  if (my) return `${my[2]}-${my[1].padStart(2, '0')}`;
  return str.slice(0, 7);
}

async function obterDadosCliente(codigoCadastro) {
  const token = await getValidToken();

  const filterDono = JSON.stringify([
    { property: 'CodigoCadastro', operator: 'equal', value: String(codigoCadastro), and: false }
  ]);
  const urlDono = `${BASE_URL}/CadastroDono/Listar?filter=${encodeURIComponent(filterDono)}&includes=${encodeURIComponent('[]')}`;

  const filterCad = JSON.stringify([
    { property: 'Id', operator: 'equal', value: String(codigoCadastro), and: false }
  ]);
  const urlCad = `${BASE_URL}/Cadastro/Listar?filter=${encodeURIComponent(filterCad)}&includes=${encodeURIComponent(JSON.stringify(['Cidade']))}`;

  const [resDono, resCad] = await Promise.all([
    fetch(urlDono, {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${token}`, ...NEXTFIT_HEADERS }
    }),
    fetch(urlCad, {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${token}`, ...NEXTFIT_HEADERS }
    })
  ]);

  if (resDono.status === 401 || resCad.status === 401) {
    await refreshAccessToken();
    return obterDadosCliente(codigoCadastro);
  }

  const dataDono = await resDono.json().catch(() => ({}));
  const dataCad = await resCad.json().catch(() => ({}));

  if (!resDono.ok && !resCad.ok) {
    throw new Error(dataDono.Message || dataCad.Message || `Erro ao buscar dados do cadastro ${codigoCadastro}`);
  }

  const dono = (dataDono.Content || [])[0];
  const cliente = (dataCad.Content || [])[0];

  if (!dono && !cliente) {
    throw new Error(`Cadastro ${codigoCadastro} não encontrado no Next Fit ADM`);
  }

  const nomeDono = String(dono?.Nome || '').trim();
  const nomeFantasia = String(cliente?.Nome || cliente?.RazaoSocial || '').trim();

  const dddDono = String(dono?.DddCelular || '').replace(/\D/g, '');
  const celDono = String(dono?.Celular || '').replace(/\D/g, '');
  const telDono = `${dddDono}${celDono}`;

  const dddCad = String(cliente?.DddFone || '').replace(/\D/g, '');
  const foneCad = String(cliente?.Fone || '').replace(/\D/g, '');
  const telCad = `${dddCad}${foneCad}`;

  return {
    nome: nomeDono || nomeFantasia || `Cliente ${codigoCadastro}`,
    nomeFantasia,
    telefoneRaw: telDono || telCad
  };
}

function calcularDiasAposVencimento(dataVencimento) {
  if (!dataVencimento) return '';
  const str = String(dataVencimento).trim();
  let ano, mes, dia;

  const iso = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  const br = str.match(/^(\d{2})\/(\d{2})\/(\d{4})/);

  if (iso) {
    [, ano, mes, dia] = iso;
  } else if (br) {
    [, dia, mes, ano] = br;
  } else {
    return '';
  }

  const vencMs = Date.UTC(Number(ano), Number(mes) - 1, Number(dia));
  const hojeStr = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  const [hAno, hMes, hDia] = hojeStr.split('-').map(Number);
  const hojeMs = Date.UTC(hAno, hMes - 1, hDia);

  const diffDias = Math.max(0, Math.floor((hojeMs - vencMs) / 86400000));
  return diffDias === 1 ? '1 dia' : `${diffDias} dias`;
}

async function listarFaturasCadastro(codigoCadastro, maxPages = 5, retried = false) {
  const token = await getValidToken();
  const filter = JSON.stringify([
    { property: 'CodigoCadastro', operator: 'equal', value: String(codigoCadastro), and: false }
  ]);
  const sort = JSON.stringify([
    { property: 'MesAno', direction: 'desc', format: 'DD/MM/YYYY' }
  ]);

  const todas = [];
  const idsVistos = new Set();

  for (let page = 1; page <= maxPages; page++) {
    const urlListar = `${BASE_URL}/CadastroFatura/Listar?filter=${encodeURIComponent(filter)}&limit=100&page=${page}&sort=${encodeURIComponent(sort)}`;

    const resListar = await fetch(urlListar, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${token}`,
        ...NEXTFIT_HEADERS
      }
    });

    if (resListar.status === 401 && !retried) {
      await refreshAccessToken();
      return listarFaturasCadastro(codigoCadastro, maxPages, true);
    }

    const dataListar = await resListar.json().catch(() => ({}));
    if (!resListar.ok || !dataListar.Success) {
      throw new Error(dataListar.Message || `Erro ao listar faturas (HTTP ${resListar.status})`);
    }

    const lote = Array.isArray(dataListar.Content) ? dataListar.Content : [];
    for (const f of lote) {
      const key = f?.Id !== undefined && f?.Id !== null ? String(f.Id) : null;
      if (key && idsVistos.has(key)) continue;
      if (key) idsVistos.add(key);
      todas.push(f);
    }

    if (dataListar.Last === true || lote.length < 100) {
      break;
    }
  }

  return todas;
}

async function buscarFaturaAberta(codigoCadastro) {
  const faturas = await listarFaturasCadastro(codigoCadastro);
  const hojeISO = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  const mesAtual = hojeISO.slice(0, 7);

  const faturasElegiveis = faturas
    .filter(f => Number(f.Status) === 1)
    .map(f => {
      const vencISO = normalizarDataISO(f.DataVencimento);
      const mesFatura = normalizarMesAno(f.MesAno) || (vencISO ? vencISO.slice(0, 7) : '');
      const vencida = Boolean(vencISO && vencISO <= hojeISO);
      return { f, vencISO, mesFatura, vencida };
    })
    .filter(({ vencida, mesFatura }) => vencida || !mesFatura || mesFatura <= mesAtual)
    .sort((a, b) => {
      // 1. Vencidas (<= hoje) sempre têm prioridade sobre faturas a vencer
      if (a.vencida !== b.vencida) return a.vencida ? -1 : 1;
      // 2. Data de vencimento mais antiga (ISO YYYY-MM-DD)
      const va = a.vencISO || '9999-99-99';
      const vb = b.vencISO || '9999-99-99';
      if (va !== vb) return va.localeCompare(vb);
      // 3. Competência (MesAno) mais antiga
      const ma = a.mesFatura || '9999-99';
      const mb = b.mesFatura || '9999-99';
      if (ma !== mb) return ma.localeCompare(mb);
      // 4. Menor ID como desempate final
      return (Number(a.f.Id) || 0) - (Number(b.f.Id) || 0);
    });

  const escolhida = faturasElegiveis[0]?.f || null;
  if (escolhida && faturasElegiveis.length > 1) {
    console.log('[NEXTFIT:FATURA]', {
      codigoCadastro: String(codigoCadastro),
      abertasElegiveis: faturasElegiveis.length,
      escolhidaId: escolhida.Id,
      vencimento: formatarDataBR(escolhida.DataVencimento),
      valor: escolhida.ValorTotal ?? escolhida.Valor ?? null,
      outrasVenc: faturasElegiveis.slice(1, 4).map(x => formatarDataBR(x.f.DataVencimento) || x.mesFatura)
    });
  }

  return escolhida;
}

async function obterLinkPagamento(codigoCadastro) {
  const token = await getValidToken();
  const faturaAberta = await buscarFaturaAberta(codigoCadastro);

  if (!faturaAberta) {
    const err = new Error(`Nenhuma fatura em aberto (Status 1) encontrada para o cadastro ${codigoCadastro}`);
    err.code = 'NO_OPEN_INVOICE';
    throw err;
  }

  const resGuid = await fetch(`${BASE_URL}/CadastroFatura/GerarGuidFatura`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json;charset=UTF-8',
      ...NEXTFIT_HEADERS
    },
    body: JSON.stringify({ Codigo: faturaAberta.Id })
  });

  const dataGuid = await resGuid.json().catch(() => ({}));
  const guid = (dataGuid && dataGuid.Content) || faturaAberta.TokenPublico;

  if (!guid) {
    throw new Error(`Não foi possível gerar GUID da fatura ${faturaAberta.Id}`);
  }

  return {
    link: `https://publico.nextfit.com.br/fatura/pix/${guid}/false`,
    faturaId: faturaAberta.Id,
    valorApi: faturaAberta.ValorTotal ?? faturaAberta.Valor ?? null,
    dataVencimento: formatarDataBR(faturaAberta.DataVencimento),
    dataVencimentoISO: normalizarDataISO(faturaAberta.DataVencimento),
    diasAposVencimento: calcularDiasAposVencimento(faturaAberta.DataVencimento)
  };
}

async function obterValorFaturaAberta(codigoCadastro) {
  const faturaAberta = await buscarFaturaAberta(codigoCadastro);
  if (!faturaAberta) return null;
  return faturaAberta.ValorTotal ?? faturaAberta.Valor ?? null;
}


async function obterValorMulta(codigoCadastro) {
  const token = await getValidToken();

  const res = await fetch(`${BASE_URL}/Cadastro/CalcularCancelamento`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json;charset=UTF-8',
      ...NEXTFIT_HEADERS
    },
    body: JSON.stringify({
      CodigoCadastro: String(codigoCadastro),
      DataCancelamento: new Date().toISOString()
    })
  });

  if (res.status === 401) {
    await refreshAccessToken();
    return obterValorMulta(codigoCadastro);
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.Success || !data.Content) {
    console.warn(`[NEXTFIT] Aviso ao calcular multa do cadastro ${codigoCadastro}:`, data.Message || `HTTP ${res.status}`);
    return '0,00';
  }

  const valorMulta = Number(data.Content.ValorMulta || 0);
  return valorMulta.toFixed(2).replace('.', ',');
}

function resolverTimestampPagamento(fatura) {
  const rawPag = fatura?.DataPagamento || null;
  const rawAlt = fatura?.DataAlteracao || null;

  if (!rawPag) return rawAlt || null;

  const dtPag = new Date(rawPag);
  if (isNaN(dtPag.getTime())) return rawAlt || rawPag;

  // Next Fit salva DataPagamento como meia-noite BRT (03:00:00Z) ou UTC (00:00:00Z)
  const isUtcMidnight = dtPag.getUTCHours() === 0 && dtPag.getUTCMinutes() === 0 && dtPag.getUTCSeconds() === 0;
  const isBrMidnight = dtPag.getUTCHours() === 3 && dtPag.getUTCMinutes() === 0 && dtPag.getUTCSeconds() === 0;

  if ((isUtcMidnight || isBrMidnight) && rawAlt) {
    const dtAlt = new Date(rawAlt);
    if (!isNaN(dtAlt.getTime())) {
      // Usa DataAlteracao se estiver na mesma janela de liquidação (até 36h de diferença)
      const diffHoras = Math.abs(dtAlt.getTime() - dtPag.getTime()) / (1000 * 60 * 60);
      if (diffHoras <= 36) {
        return dtAlt.toISOString();
      }
    }
  }

  return dtPag.toISOString();
}

async function obterDataEfetivacaoTransacao(codigoFatura) {
  if (!codigoFatura) return null;
  const token = await getValidToken();

  const filter = JSON.stringify([
    { property: 'CodigoCadastroFatura', operator: 'equal', value: Number(codigoFatura) || String(codigoFatura), and: false }
  ]);
  const sort = JSON.stringify([
    { property: 'DataCriacao', direction: 'desc', format: 'DD/MM/YYYY' }
  ]);

  const url = `${BASE_URL}/CadastroFaturaTransacao?filter=${encodeURIComponent(filter)}&limit=50&page=1&sort=${encodeURIComponent(sort)}`;

  const res = await fetch(url, {
    method: 'GET',
    headers: {
      'Authorization': `Bearer ${token}`,
      ...NEXTFIT_HEADERS
    }
  });

  if (res.status === 401) {
    await refreshAccessToken();
    return obterDataEfetivacaoTransacao(codigoFatura);
  }

  if (!res.ok) return null;

  const data = await res.json().catch(() => ({}));
  const transacoes = Array.isArray(data.Content) ? data.Content : [];

  // Prioriza transação efetivada (Status === 3) com DataEfetivacao preenchida
  const efetivada =
    transacoes.find(t => t.Status === 3 && t.DataEfetivacao) ||
    transacoes.find(t => t.DataEfetivacao);

  return efetivada?.DataEfetivacao || null;
}

async function verificarPagamento(codigoCadastro, enviadoEm, faturaId = null) {
  const faturas = await listarFaturasCadastro(codigoCadastro);
  const token = await getValidToken();

  const filter = JSON.stringify([
    { property: 'CodigoCadastro', operator: 'equal', value: String(codigoCadastro), and: false }
  ]);
  const sort = JSON.stringify([
    { property: 'MesAno', direction: 'desc', format: 'DD/MM/YYYY' }
  ]);

  const urlListar = `${BASE_URL}/CadastroFatura/Listar?filter=${encodeURIComponent(filter)}&limit=12&page=1&sort=${encodeURIComponent(sort)}`;

  const res = await fetch(urlListar, {
    method: 'GET',
    headers: {
      'Authorization': `Bearer ${token}`,
      ...NEXTFIT_HEADERS
    }
  });

  if (res.status === 401) {
    await refreshAccessToken();
    return verificarPagamento(codigoCadastro, enviadoEm, faturaId);
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.Success) {
    throw new Error(data.Message || `HTTP ${res.status} ao consultar faturas do cadastro ${codigoCadastro}`);
  }

  // 1. Verificação pelo ID da fatura cobrada (se já estiver paga)
  if (faturaId) {
    const faturaAlvo = faturas.find(f => String(f.Id) === String(faturaId));
    if (faturaAlvo && faturaAlvo.Status === 2) {
      const dataEfetivacao = await obterDataEfetivacaoTransacao(faturaAlvo.Id).catch(() => null);
      return {
        pago: true,
        recuperado: true,
        dataPagamento: dataEfetivacao || resolverTimestampPagamento(faturaAlvo),
        valorRecuperado: Number(faturaAlvo.ValorTotal || faturaAlvo.Valor || 0)
      };
    }
  }

  // 2. Busca qualquer fatura paga a partir do dia do primeiro disparo do mês (ex: 598255)
  const diaDisparo = new Date(enviadoEm).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });

  const faturaRecuperada = faturas.find(f => {
    if (f.Status !== 2 || !f.DataPagamento) return false;
    const diaPag = String(f.DataPagamento).slice(0, 10);
    return diaPag >= diaDisparo;
  });

  if (faturaRecuperada) {
    const dataEfetivacao = await obterDataEfetivacaoTransacao(faturaRecuperada.Id).catch(() => null);
    return {
      pago: true,
      recuperado: true,
      dataPagamento: dataEfetivacao || resolverTimestampPagamento(faturaRecuperada),
      valorRecuperado: Number(faturaRecuperada.ValorTotal || faturaRecuperada.Valor || 0)
    };
  }

  const temAberta = faturas.some(f => Number(f.Status) === 1);
  if (!temAberta && faturas.some(f => Number(f.Status) === 2)) {
    const ultimaPaga = faturas.find(Number(f.Status) === 2);
    const dataEfetivacao = ultimaPaga ? await obterDataEfetivacaoTransacao(ultimaPaga.Id).catch(() => null) : null;
    return {
      pago: true,
      recuperado: true,
      dataPagamento: dataEfetivacao || (ultimaPaga ? resolverTimestampPagamento(ultimaPaga) : null),
      valorRecuperado: Number(ultimaPaga?.ValorTotal || ultimaPaga?.Valor || 0)
    };
  }

  return { pago: false, recuperado: false };
}

function contemTagNaoCobrar(texto) {
  if (!texto) return false;
  const norm = String(texto)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  return norm.includes('@naocobrarautomaticamente');
}

function extrairMesAnoSP(dataRaw) {
  if (!dataRaw) return '';
  const dt = new Date(dataRaw);
  if (isNaN(dt.getTime())) return '';
  return dt.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).slice(0, 7);
}

function getMesAtualSP() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).slice(0, 7);
}

async function verificarTagNaoCobrar(codigoCadastro, mesReferencia = null) {
  const token = await getValidToken();
  const mesAlvo = mesReferencia && /^\d{4}-\d{2}$/.test(String(mesReferencia).trim())
    ? String(mesReferencia).trim()
    : getMesAtualSP();

  const fields = JSON.stringify([
    'Id', 'Observacao', 'CodigoCadastro', 'DataCriacao', 'Usuario.Nome',
    'Status', 'DataAgendamento', 'Tipo', 'UsuarioCriacao.Nome',
    'CodigoUsuarioCriacao', 'UsuarioAgendamento.Nome', 'CodigoUsuarioAgendamento',
    'UsuarioFinalizacao.Nome', 'CodigoUsuarioFinalizacao', 'DataFinalizacao', 'Inativo'
  ]);
  const filter = JSON.stringify([
    { property: 'CodigoCadastro', operator: 'equal', value: String(codigoCadastro), and: true },
    { property: 'TiposStr', operator: 'equal', value: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20], and: true },
    { property: 'Inativo', operator: 'equal', value: false, and: true }
  ]);
  const includes = JSON.stringify(['UsuarioCriacao', 'UsuarioAgendamento', 'UsuarioFinalizacao']);
  const sort = JSON.stringify([{ property: 'DataCriacao', direction: 'desc' }]);

  const MAX_PAGES = 5; // Até 500 observações ativas
  for (let page = 1; page <= MAX_PAGES; page++) {
    const url = `${BASE_URL}/CadastroObservacao/Listar?fields=${encodeURIComponent(fields)}&filter=${encodeURIComponent(filter)}&includes=${encodeURIComponent(includes)}&limit=100&page=${page}&sort=${encodeURIComponent(sort)}`;

    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${token}`,
        ...NEXTFIT_HEADERS
      }
    });

    if (res.status === 401) {
      await refreshAccessToken();
      return verificarTagNaoCobrar(codigoCadastro, mesAlvo);
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.Success === false) {
      throw new Error(data.Message || `Erro ao verificar observações ADM do cadastro ${codigoCadastro} (HTTP ${res.status})`);
    }

    const observacoes = Array.isArray(data.Content) ? data.Content : [];
    const match = observacoes.find(
      obs =>
        obs.Inativo !== true &&
        extrairMesAnoSP(obs.DataCriacao) === mesAlvo &&
        contemTagNaoCobrar(obs.Observacao)
    );

    if (match) {
      const trecho = String(match.Observacao || '')
        .replace(/<[^>]*>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 140);
      return {
        bloqueado: true,
        observacaoId: match.Id || null,
        dataCriacao: match.DataCriacao || null,
        mesRef: mesAlvo,
        trecho
      };
    }

    // Ordenado da mais recente para a mais antiga: para ao ultrapassar o mês alvo
    const ultimaComData = [...observacoes].reverse().find(o => extrairMesAnoSP(o.DataCriacao));
    if (
      data.Last === true ||
      observacoes.length < 100 ||
      (ultimaComData && extrairMesAnoSP(ultimaComData.DataCriacao) < mesAlvo)
    ) {
      break;
    }
  }

  return { bloqueado: false, mesRef: mesAlvo };
}

module.exports = {
  initAuth,
  ensureFreshSession,
  loginNextFit,
  logoutNextFit,
  getAuthStatus,
  obterLinkPagamento,
  obterValorFaturaAberta,
  obterValorMulta,
  verificarPagamento,
  obterDadosCliente,
  verificarTagNaoCobrar
};