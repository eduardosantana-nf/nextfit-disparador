const crypto = require('crypto');
const db = require('./database');

const CG_BASE = 'https://s22.chatguru.app';
const SESSION_KEY = 'chatguru_web_session';
const BROWSER_SESSION_KEY = 'chatguru_browser_session';
const AGENTS_REGISTRY_KEY = 'chatguru_agents_registry';

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const NAV_HEADERS = {
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
  'Cache-Control': 'no-cache',
  'Pragma': 'no-cache',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'same-origin',
  'Sec-Fetch-User': '?1',
  'Upgrade-Insecure-Requests': '1',
  'User-Agent': BROWSER_UA
};

const REFERENCE_AGENT = {
  id: '681b4a26870fd28d728e577b',
  nome: 'Gabriel Rocha'
};

const DEFAULT_AGENTS = [
  { id: '681b4a26870fd28d728e577b', nome: 'Gabriel Rocha' },
  { id: '69cc0f0d439b8ef0ecf9125c', nome: 'Cecilia Rufino' },
  { id: '6a27055807379c6e2b0f0ca9', nome: 'Agente (0ca9)' },
  { id: '696647d3fa8350bbb75ce0e9', nome: 'Agente (ce0e9)' },
  { id: '69f88eb8abe3d12fdfe878a4', nome: 'Agente (78a4)' },
  { id: '6af71d6e09a5de94d9e93625', nome: 'Agente (3625)' },
  { id: '6a2725fce2e2f21834696892', nome: 'Agente (6892)' }
];

let cgState = {
  cookieHeader: null,
  userEmail: null,
  expiresAt: 0
};

let pending2fa = null;

async function getPersistentBrowserSession() {
  const saved = await db.getNamedAuthSession(BROWSER_SESSION_KEY);
  if (saved && saved.accessToken) return saved.accessToken;

  const generated = crypto.randomUUID();
  await db.saveNamedAuthSession(BROWSER_SESSION_KEY, {
    accessToken: generated,
    userEmail: 'browser_session_uuid',
    expiresAt: 0
  });
  return generated;
}

function parseCookieStringToMap(raw) {
  const jar = new Map();
  let str = String(raw || '').trim().replace(/^["']|["']$/g, '');
  if (!str) return jar;

  // Remove prefixo "Cookie:" caso tenha sido copiado do cabeçalho Network
  str = str.replace(/^cookie:\s*/i, '').trim();

  // Caso 1: Contém "session=" explicitamente (ex: "session=.eJz..." ou "_BEAMER=...; session=.eJz...")
  const sessionMatch = str.match(/(?:^|[;\s])session=([^\s;]+)/);
  if (sessionMatch && sessionMatch[1]) {
    if (str.includes(';')) {
      for (const part of str.split(';')) {
        const idx = part.indexOf('=');
        if (idx <= 0) continue;
        const name = part.slice(0, idx).trim();
        const val = part.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
        if (name && val) jar.set(name, val);
      }
    }
    jar.set('session', sessionMatch[1].replace(/^["']|["']$/g, ''));
    return jar;
  }

  // Caso 2: Linha copiada da tabela DevTools -> Application -> Cookies ("session\t.eJz...")
  const tabMatch = str.match(/^session\s+([^\s;]+)/i);
  if (tabMatch && tabMatch[1]) {
    jar.set('session', tabMatch[1].replace(/^["']|["']$/g, ''));
    return jar;
  }

  // Caso 3: Valor puro do cookie (ex: ".eJzFWG..." mesmo que termine com "=" ou "==")
  const rawToken = str.split(/\s+/)[0].replace(/^["']|["']$/g, '');
  if (rawToken) {
    jar.set('session', rawToken);
  }
  return jar;
}

function serializeJar(jar) {
  return Array.from(jar.entries())
    .filter(([, val]) => Boolean(val))
    .map(([name, val]) => `${name}=${val}`)
    .join('; ');
}

function mergeResponseCookies(res, jar) {
  const setCookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie') || ''];

  for (const headerLine of setCookies) {
    if (!headerLine) continue;
    const firstPair = String(headerLine).split(';')[0];
    const idx = firstPair.indexOf('=');
    if (idx <= 0) continue;
    const name = firstPair.slice(0, idx).trim();
    const val = firstPair.slice(idx + 1).trim();
    if (!name) continue;
    if (!val || val === '""' || /expires=Thu, 01[- ]Jan[- ]1970/i.test(headerLine)) {
      jar.delete(name);
    } else {
      jar.set(name, val);
    }
  }
}

function extractFormInputs(html, persistentBrowserSession) {
  const fields = {};
  const inputRegex = /<input\b[^>]*>/gi;
  let match;
  while ((match = inputRegex.exec(html)) !== null) {
    const tag = match[0];
    const typeM = tag.match(/\btype=["']?([^"'\s>]+)["']?/i);
    const type = typeM ? typeM[1].toLowerCase() : 'text';
    if (['submit', 'button', 'image', 'reset', 'file'].includes(type)) continue;

    const nameM = tag.match(/\bname=["']?([^"'\s>]+)["']?/i);
    const valM = tag.match(/\bvalue=["']([^"']*)["']/i);
    if (nameM && nameM[1]) {
      fields[nameM[1]] = valM ? valM[1] : '';
    }
  }
  fields.browser_session = persistentBrowserSession;
  return fields;
}

function extract2faFormDetails(html, pageUrl, persistentBrowserSession) {
  const formMatch = html.match(/<form\b[^>]*>/i);
  const actionM = formMatch ? formMatch[0].match(/\baction=["']?([^"'\s>]+)["']?/i) : null;
  const postUrl = actionM && actionM[1]
    ? new URL(actionM[1], pageUrl).toString()
    : pageUrl;

  const hiddenFields = { browser_session: persistentBrowserSession };
  const visibleInputs = [];
  const inputRegex = /<input\b[^>]*>/gi;
  let match;

  while ((match = inputRegex.exec(html)) !== null) {
    const tag = match[0];
    const typeM = tag.match(/\btype=["']?([^"'\s>]+)["']?/i);
    const type = typeM ? typeM[1].toLowerCase() : 'text';
    const nameM = tag.match(/\bname=["']?([^"'\s>]+)["']?/i);
    const valM = tag.match(/\bvalue=["']([^"']*)["']/i);
    if (!nameM || !nameM[1]) continue;

    const name = nameM[1];
    const val = valM ? valM[1] : '';

    if (type === 'hidden') {
      hiddenFields[name] = val;
    } else if (type === 'checkbox') {
      hiddenFields[name] = val || 'on';
    } else if (!['submit', 'button', 'image', 'reset', 'file'].includes(type)) {
      visibleInputs.push(name);
    }
  }

  const codeFieldName =
    visibleInputs.find(n => /code|token|otp|2fa|pin|verif|auth/i.test(n)) ||
    visibleInputs[0] ||
    'code';

  const msgMatch = html.match(/<(?:p|label|small|div)[^>]*>([^<]{10,220}(?:código|token|verificação|e-mail|email|autenticador|2fa)[^<]{0,220})<\/(?:p|label|small|div)>/i);
  const hint = msgMatch
    ? msgMatch[1].replace(/\s+/g, ' ').trim()
    : 'Digite o código de verificação enviado pelo ChatGuru.';

  return { postUrl, hiddenFields, visibleInputs, codeFieldName, hint };
}

function extractAlertText(html) {
  const alertMatch = html.match(/<div[^>]*class=["'][^"']*alert[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
  return alertMatch
    ? alertMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    : '';
}

async function fetchFollowWithJar(startUrl, options = {}, jar = new Map()) {
  let currentUrl = startUrl;
  let currentMethod = options.method || 'GET';
  let currentBody = options.body;
  let currentHeaders = { ...NAV_HEADERS, ...(options.headers || {}) };
  let lastRes = null;

  for (let hop = 0; hop < 8; hop++) {
    const cookieStr = serializeJar(jar);
    const res = await fetch(currentUrl, {
      method: currentMethod,
      redirect: 'manual',
      headers: {
        ...currentHeaders,
        ...(cookieStr ? { 'Cookie': cookieStr } : {})
      },
      ...(currentBody !== undefined ? { body: currentBody } : {})
    });

    mergeResponseCookies(res, jar);
    lastRes = res;

    const isRedirect = [301, 302, 303, 307, 308].includes(res.status);
    const location = res.headers.get('location');

    if (!isRedirect || !location) break;

    currentHeaders = {
      ...NAV_HEADERS,
      'Referer': currentUrl
    };
    currentUrl = location.startsWith('http') ? location : `${CG_BASE}${location}`;
    currentMethod = 'GET';
    currentBody = undefined;
  }

  return { res: lastRes, finalUrl: currentUrl, jar };
}

async function initAuth() {
  const saved = await db.getNamedAuthSession(SESSION_KEY);
  if (saved && saved.accessToken) {
    cgState = {
      cookieHeader: saved.accessToken,
      userEmail: saved.userEmail || 'ChatGuru Conectado',
      expiresAt: Number(saved.expiresAt || 0)
    };
    console.log(`[CHATGURU-WEB] Sessão restaurada (${cgState.userEmail}).`);
  }
}

function getAuthStatus() {
  return {
    connected: Boolean(cgState.cookieHeader),
    userEmail: cgState.userEmail
  };
}

async function validateAndSaveJar(jar, label = 'ChatGuru Web') {
  const sessionVal = jar.get('session');
  if (!sessionVal || sessionVal.length < 20) {
    throw new Error('Cookie session inválido ou incompleto. Copie o valor do cookie "session" no navegador logado no ChatGuru.');
  }

  const testRes = await fetch(`${CG_BASE}/chatlist/store`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'pt-BR,pt;q=0.9',
      'User-Agent': BROWSER_UA,
      'Cookie': serializeJar(jar),
      'Origin': CG_BASE,
      'Referer': `${CG_BASE}/chats`
    },
    body: JSON.stringify({
      page_num: 0,
      filter_order_by: '',
      filter_tag: [],
      filter_tag_rule: 'or',
      filter_user_rule: 'or',
      filter_user: { users: [], groups: [], noDelegated: false },
      filter_phone: '',
      filter_funnel_step: [],
      filter_status: '',
      filter_search_number: '',
      filter_search_name: '',
      filter_new_messages: '',
      filter_archived: '',
      filter_broadcast: '',
      filter_favorited: '',
      filter_scheduled: ''
    })
  });

  const text = await testRes.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}

  if (!testRes.ok || !json || !Array.isArray(json.chats)) {
    throw new Error(`Cookie session expirado ou recusado (HTTP ${testRes.status}). Atualize a página do ChatGuru (F5) e copie o novo valor de "session".`);
  }

  mergeResponseCookies(testRes, jar);

  const finalCookieHeader = serializeJar(jar);
  cgState = {
    cookieHeader: finalCookieHeader,
    userEmail: label,
    expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000
  };

  await db.saveNamedAuthSession(SESSION_KEY, {
    accessToken: finalCookieHeader,
    refreshToken: null,
    expiresAt: cgState.expiresAt,
    userEmail: label
  });

  return { ok: true, status: getAuthStatus() };
}

async function loginChatGuru({ email, password, twoFactorCode, sessionCookie } = {}) {
  if (sessionCookie && String(sessionCookie).trim()) {
    pending2fa = null;
    const jar = parseCookieStringToMap(sessionCookie);
    return validateAndSaveJar(jar, String(email || '').trim() || 'Sessão ChatGuru');
  }

  if (twoFactorCode && String(twoFactorCode).trim()) {
    if (!pending2fa) {
      throw new Error('A sessão de verificação 2FA expirou. Clique em Conectar novamente.');
    }

    const codeClean = String(twoFactorCode).trim();
    const payloadObj = { ...pending2fa.hiddenFields };

    if (pending2fa.visibleInputs.length >= 4 && pending2fa.visibleInputs.length === codeClean.length) {
      pending2fa.visibleInputs.forEach((fieldName, idx) => {
        payloadObj[fieldName] = codeClean[idx];
      });
    } else {
      payloadObj[pending2fa.codeFieldName] = codeClean;
    }

    const encoded2fa = Object.entries(payloadObj)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`);

    const { res: res2fa, finalUrl: urlAfter2fa } = await fetchFollowWithJar(
      pending2fa.postUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Origin': CG_BASE,
          'Referer': pending2fa.pageUrl
        },
        body: encoded2fa.join('&')
      },
      pending2fa.jar
    );

    if (urlAfter2fa.includes('/login_2fa') || urlAfter2fa.includes('/login')) {
      const respHtml = await res2fa.text().catch(() => '');
      const alertText = extractAlertText(respHtml);
      if (urlAfter2fa.includes('/login')) pending2fa = null;
      throw new Error(alertText ? `ChatGuru: ${alertText}` : 'Código 2FA inválido ou expirado. Tente novamente.');
    }

    const finishedJar = pending2fa.jar;
    const finishedEmail = pending2fa.email;
    pending2fa = null;

    return validateAndSaveJar(finishedJar, finishedEmail);
  }

  pending2fa = null;
  const targetEmail = String(email || '').trim();
  const targetPassword = String(password || '');

  if (!targetEmail || !targetPassword) {
    throw new Error('Cole o cookie session do ChatGuru (ou informe e-mail e senha).');
  }

  const persistentBrowserSession = await getPersistentBrowserSession();
  const jar = new Map();

  const pageRes = await fetch(`${CG_BASE}/login`, {
    method: 'GET',
    headers: {
      ...NAV_HEADERS,
      'Sec-Fetch-Site': 'none'
    }
  });
  mergeResponseCookies(pageRes, jar);
  const html = await pageRes.text();
  const formFields = extractFormInputs(html, persistentBrowserSession);

  const encodedPairs = Object.entries({
    ...formFields,
    email: targetEmail,
    password: targetPassword
  }).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`);

  const { res: finalRes, finalUrl } = await fetchFollowWithJar(
    `${CG_BASE}/login`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Origin': CG_BASE,
        'Referer': `${CG_BASE}/login`
      },
      body: encodedPairs.join('&')
    },
    jar
  );

  if (finalUrl.includes('/login_2fa')) {
    const html2fa = await finalRes.text();
    const details = extract2faFormDetails(html2fa, finalUrl, persistentBrowserSession);
    pending2fa = {
      jar,
      pageUrl: finalUrl,
      postUrl: details.postUrl,
      hiddenFields: details.hiddenFields,
      visibleInputs: details.visibleInputs,
      codeFieldName: details.codeFieldName,
      email: targetEmail
    };
    return {
      ok: false,
      requires2fa: true,
      hint: details.hint
    };
  }

  if (finalUrl.includes('/login')) {
    const respHtml = await finalRes.text().catch(() => '');
    const alertText = extractAlertText(respHtml);
    const hasCaptcha = /recaptcha|g-recaptcha|hcaptcha/i.test(respHtml);

    if (alertText) throw new Error(`ChatGuru: ${alertText}`);
    if (hasCaptcha) {
      throw new Error('O ChatGuru solicitou reCAPTCHA neste acesso. Cole o cookie session no campo abaixo.');
    }
    throw new Error('E-mail ou senha inválidos no ChatGuru.');
  }

  return validateAndSaveJar(jar, targetEmail);
}

async function logoutChatGuru() {
  pending2fa = null;
  cgState = { cookieHeader: null, userEmail: null, expiresAt: 0 };
  await db.clearNamedAuthSession(SESSION_KEY);
}

async function cgFetch(endpoint, options = {}) {
  if (!cgState.cookieHeader) {
    throw new Error('ChatGuru não conectado. Clique em "Conectar ChatGuru" no topo da tela.');
  }

  const jar = parseCookieStringToMap(cgState.cookieHeader);
  const res = await fetch(`${CG_BASE}${endpoint}`, {
    ...options,
    headers: {
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'pt-BR,pt;q=0.9',
      'User-Agent': BROWSER_UA,
      'Cookie': serializeJar(jar),
      'Origin': CG_BASE,
      'Referer': `${CG_BASE}/chats`,
      ...(options.headers || {})
    }
  });

  if (res.status === 401 || res.status === 403 || (res.redirected && res.url.includes('/login'))) {
    await logoutChatGuru();
    throw new Error('Sessão do ChatGuru expirou. Clique em "Conectar ChatGuru" novamente.');
  }

  if (res.ok) {
    const before = serializeJar(jar);
    mergeResponseCookies(res, jar);
    const after = serializeJar(jar);
    if (after && after !== before) {
      cgState.cookieHeader = after;
      db.saveNamedAuthSession(SESSION_KEY, {
        accessToken: after,
        refreshToken: null,
        expiresAt: cgState.expiresAt || Date.now() + 7 * 24 * 60 * 60 * 1000,
        userEmail: cgState.userEmail || 'Sessão ChatGuru'
      }).catch(() => {});
    }
  }

  return res;
}

async function getSavedAgentsMap() {
  const map = new Map(DEFAULT_AGENTS.map(a => [a.id, a.nome]));
  const saved = await db.getNamedAuthSession(AGENTS_REGISTRY_KEY);
  if (saved && saved.accessToken) {
    try {
      const parsed = JSON.parse(saved.accessToken);
      if (Array.isArray(parsed)) {
        for (const a of parsed) {
          if (a.id && a.nome) map.set(a.id, a.nome);
        }
      }
    } catch {}
  }
  return map;
}

async function saveAgentsMap(map) {
  const arr = Array.from(map.entries()).map(([id, nome]) => ({ id, nome }));
  await db.saveNamedAuthSession(AGENTS_REGISTRY_KEY, {
    accessToken: JSON.stringify(arr),
    userEmail: 'agents_registry',
    expiresAt: 0
  });
}

async function adicionarAgente(id, nome = '') {
  const cleanId = String(id || '').trim();
  if (!/^[a-f0-9]{24}$/i.test(cleanId)) {
    throw new Error('ID inválido. O ID do agente no ChatGuru deve ter 24 caracteres hexadecimais.');
  }
  const map = await getSavedAgentsMap();
  const label = String(nome || '').trim() || map.get(cleanId) || `Agente (${cleanId.slice(-4)})`;
  map.set(cleanId, label);
  await saveAgentsMap(map);
  return listarAgentes();
}

async function fetchChatListPage(userId, pageNum = 0, archived = '') {
  const payload = {
    page_num: pageNum,
    filter_order_by: '',
    filter_tag: [],
    filter_tag_rule: 'or',
    filter_user_rule: 'or',
    filter_user: {
      users: userId ? [userId] : [],
      groups: [],
      noDelegated: false
    },
    filter_phone: '',
    filter_funnel_step: [],
    filter_status: '',
    filter_search_number: '',
    filter_search_name: '',
    filter_new_messages: '',
    filter_archived: archived,
    filter_broadcast: '',
    filter_favorited: '',
    filter_scheduled: ''
  };

  const res = await cgFetch('/chatlist/store', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });

  const data = await res.json().catch(() => ({}));
  return Array.isArray(data.chats) ? data.chats : [];
}

async function buscarChatsMistosAgente(userId, maxChats = 15, skipChatIds = new Set()) {
  const [ativosP0, ativosP1, arquivadosP0, arquivadosP1] = await Promise.all([
    fetchChatListPage(userId, 0, ''),
    fetchChatListPage(userId, 1, '').catch(() => []),
    fetchChatListPage(userId, 0, 'true').catch(() => []),
    fetchChatListPage(userId, 1, 'true').catch(() => [])
  ]);

  let arquivados = [...arquivadosP0, ...arquivadosP1];
  if (!arquivados.length) {
    arquivados = await fetchChatListPage(userId, 0, '1').catch(() => []);
  }
  const ativos = [...ativosP0, ...ativosP1];

  const interleave = (listA, listB) => {
    const out = [];
    const seen = new Set();
    const maxLen = Math.max(listA.length, listB.length);
    for (let i = 0; i < maxLen; i++) {
      for (const list of [listA, listB]) {
        const c = list[i];
        if (c && c.id && !seen.has(c.id)) {
          seen.add(c.id);
          out.push(c);
        }
      }
    }
    return out;
  };

  const poolMisto = interleave(ativos, arquivados);
  const novos = poolMisto.filter(c => !skipChatIds.has(c.id));
  const jaVistos = poolMisto.filter(c => skipChatIds.has(c.id));

  return [...novos, ...jaVistos].slice(0, maxChats);
}

async function buscarMensagensChat(chatId, maxPages = 2) {
  const allMessages = [];
  let chatStatus = '';

  for (let page = 1; page <= maxPages; page++) {
    const res = await cgFetch(`/messages2/${chatId}/page/${page}`, { method: 'GET' });
    const data = await res.json().catch(() => null);
    if (!data || !Array.isArray(data.messages_and_notes)) break;

    if (page === 1) chatStatus = data.cst || '';

    const msgs = data.messages_and_notes
      .filter(entry => entry.type === 'message' && entry.m && !entry.m.deleted)
      .map(entry => {
        const m = entry.m;
        const rawDate = m.timestamp?.$date || m.created?.$date || entry.date?.$date || null;
        const fileUrl = (m.file && m.file.path_relative && m.file.name)
          ? `${m.file.path_relative.replace(/\/$/, '')}/${m.file.name}`
          : null;

        return {
          id: m._id?.$oid || '',
          date: rawDate,
          isOut: Boolean(m.is_out),
          hasHumanAuthor: Boolean(m.author),
          type: m.type || 'chat',
          text: String(m.text || '').trim(),
          quotes: m.quotes ? String(m.quotes).trim() : '',
          fileUrl,
          fileMime: m.file?.mime || '',
          fileSize: Number(m.file?.size || 0),
          fileCaption: m.file?.caption || ''
        };
      });

    allMessages.push(...msgs);
    if (msgs.length < 20) break;
  }

  allMessages.sort((a, b) => new Date(a.date || 0) - new Date(b.date || 0));

  return { chatStatus, messages: allMessages };
}

function extractAuthorNameFromMessages(messagesAndNotes, targetUserId) {
  if (!Array.isArray(messagesAndNotes)) return null;
  for (const entry of messagesAndNotes) {
    const m = entry?.m;
    if (!m || !m.is_out) continue;

    if (typeof m.author === 'object' && m.author !== null) {
      const authorId = m.author._id?.$oid || m.author.id || m.author._id || '';
      const authorName = String(m.author.name || m.author.nome || '').trim();
      if (authorName && !authorName.includes('@') && (!targetUserId || !authorId || authorId === targetUserId)) {
        return authorName;
      }
    }

    const fallbackName = String(m.author_name || entry.author_name || entry.user_name || '').trim();
    if (fallbackName && !fallbackName.includes('@')) {
      return fallbackName;
    }
  }
  return null;
}

async function listarAgentes() {
  const map = await getSavedAgentsMap();
  let updated = false;

  if (cgState.cookieHeader) {
    for (const [id, currentName] of map.entries()) {
      if (!currentName.startsWith('Agente (')) continue;

      try {
        let chats = await fetchChatListPage(id, 0, '');
        if (!chats.length) {
          chats = await fetchChatListPage(id, 0, 'true').catch(() => []);
        }
        if (!chats.length) continue;

        const firstChat = chats[0];
        let resolvedName = String(
          firstChat.user_name ||
          firstChat.delegated_name ||
          firstChat.attendant_name ||
          firstChat.user?.name ||
          ''
        ).trim();

        if (!resolvedName || resolvedName.includes('@')) {
          const res = await cgFetch(`/messages2/${firstChat.id}/page/1`, { method: 'GET' });
          const data = await res.json().catch(() => null);
          resolvedName = extractAuthorNameFromMessages(data?.messages_and_notes, id) || '';
        }

        if (resolvedName && !resolvedName.includes('@')) {
          map.set(id, resolvedName);
          updated = true;
        }
      } catch (err) {
        console.warn(`[CHATGURU-WEB] Aviso ao resolver nome do agente ${id}:`, err.message);
      }
    }

    if (updated) {
      await saveAgentsMap(map);
    }
  }

  return Array.from(map.entries()).map(([id, nome]) => ({
    id,
    nome,
    isReference: id === REFERENCE_AGENT.id
  }));
}

async function baixarAudioBase64(url) {
  if (!url) return null;
  const fullUrl = url.startsWith('http') ? url : `${CG_BASE}${url.startsWith('/') ? '' : '/'}${url}`;
  const res = await fetch(fullUrl, {
    headers: {
      'User-Agent': BROWSER_UA,
      ...(cgState.cookieHeader ? { 'Cookie': cgState.cookieHeader } : {}),
      'Referer': `${CG_BASE}/chats`
    }
  });
  if (!res.ok) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  return buf.toString('base64');
}

module.exports = {
  REFERENCE_AGENT,
  initAuth,
  getAuthStatus,
  loginChatGuru,
  logoutChatGuru,
  listarAgentes,
  adicionarAgente,
  buscarChatsMistosAgente,
  buscarMensagensChat,
  baixarAudioBase64
};