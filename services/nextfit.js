const BASE_URL = 'https://apiadm.nextfit.com.br/api';

let authState = {
  accessToken: null,
  refreshToken: null,
  expiresAt: 0,
  userEmail: null
};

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
      'Origin': 'https://adm.nextfit.com.br',
      'Referer': 'https://adm.nextfit.com.br/'
    },
    body: body.toString()
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || data.Message || `Falha no login Next Fit (HTTP ${res.status})`);
  }

  authState = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + ((data.expires_in || 1800) - 120) * 1000,
    userEmail: username
  };

  return getAuthStatus();
}

async function refreshAccessToken() {
  if (!authState.refreshToken) throw new Error('Sessão Next Fit expirada. Faça login novamente.');

  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: authState.refreshToken
  });

  const res = await fetch(`${BASE_URL}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    authState = { accessToken: null, refreshToken: null, expiresAt: 0, userEmail: null };
    throw new Error('Refresh token expirado. Reconecte sua conta Next Fit.');
  }

  authState.accessToken = data.access_token;
  if (data.refresh_token) authState.refreshToken = data.refresh_token;
  authState.expiresAt = Date.now() + ((data.expires_in || 1800) - 120) * 1000;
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

function logoutNextFit() {
  authState = { accessToken: null, refreshToken: null, expiresAt: 0, userEmail: null };
}

async function obterLinkPagamento(codigoCadastro) {
  const token = await getValidToken();

  const filter = JSON.stringify([
    { property: 'CodigoCadastro', operator: 'equal', value: String(codigoCadastro), and: false }
  ]);
  const sort = JSON.stringify([
    { property: 'MesAno', direction: 'desc', format: 'DD/MM/YYYY' }
  ]);

  const urlListar = `${BASE_URL}/CadastroFatura/Listar?filter=${encodeURIComponent(filter)}&limit=12&page=1&sort=${encodeURIComponent(sort)}`;

  const resListar = await fetch(urlListar, {
    method: 'GET',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Origin': 'https://adm.nextfit.com.br',
      'Referer': 'https://adm.nextfit.com.br/'
    }
  });

  if (resListar.status === 401) {
    await refreshAccessToken();
    return obterLinkPagamento(codigoCadastro);
  }

  const dataListar = await resListar.json().catch(() => ({}));
  if (!resListar.ok || !dataListar.Success) {
    throw new Error(dataListar.Message || `Erro ao listar faturas (HTTP ${resListar.status})`);
  }

  const faturas = dataListar.Content || [];
  const mesAtual = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).slice(0, 7); // Ex: "2026-12"
  const faturaAberta = faturas.find(f => f.Status === 1 && String(f.MesAno || '').startsWith(mesAtual));

  if (!faturaAberta) {
    throw new Error(`Nenhuma fatura em aberto (Status 1) no mês atual (${mesAtual}) encontrada para o cadastro ${codigoCadastro}`);
  }

  const resGuid = await fetch(`${BASE_URL}/CadastroFatura/GerarGuidFatura`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json;charset=UTF-8',
      'Origin': 'https://adm.nextfit.com.br',
      'Referer': 'https://adm.nextfit.com.br/'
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
    valorApi: faturaAberta.ValorTotal
  };
}

async function verificarPagamento(codigoCadastro, enviadoEm, faturaId = null) {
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
      'Origin': 'https://adm.nextfit.com.br',
      'Referer': 'https://adm.nextfit.com.br/'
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

  const faturas = data.Content || [];

  // 1. Verificação cirúrgica pelo ID exato da fatura cobrada
  if (faturaId) {
    const faturaAlvo = faturas.find(f => String(f.Id) === String(faturaId));
    if (faturaAlvo) {
      if (faturaAlvo.Status === 2) {
        return {
          pago: true,
          recuperado: true,
          dataPagamento: faturaAlvo.DataPagamento || null,
          valorRecuperado: Number(faturaAlvo.ValorTotal || faturaAlvo.Valor || 0)
        };
      }
      return { pago: false, recuperado: false };
    }
  }

  // 2. Fallback para disparos antigos (anteriores a esta atualização, sem fatura_id)
  const diaDisparo = new Date(enviadoEm).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });

  const faturaRecuperada = faturas.find(f => {
    if (f.Status !== 2 || !f.DataPagamento) return false;
    const diaPag = String(f.DataPagamento).slice(0, 10);
    return diaPag >= diaDisparo;
  });

  if (faturaRecuperada) {
    return {
      pago: true,
      recuperado: true,
      dataPagamento: faturaRecuperada.DataPagamento,
      valorRecuperado: Number(faturaRecuperada.ValorTotal || faturaRecuperada.Valor || 0)
    };
  }

  const temAberta = faturas.some(f => f.Status === 1);
  if (!temAberta && faturas.some(f => f.Status === 2)) {
    const ultimaPaga = faturas.find(f => f.Status === 2);
    return {
      pago: true,
      recuperado: true,
      dataPagamento: ultimaPaga?.DataPagamento || null,
      valorRecuperado: Number(ultimaPaga?.ValorTotal || ultimaPaga?.Valor || 0)
    };
  }

  return { pago: false, recuperado: false };
}

module.exports = { loginNextFit, logoutNextFit, getAuthStatus, obterLinkPagamento, verificarPagamento };