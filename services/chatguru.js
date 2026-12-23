const security = require('./security');

const CHATGURU = {
  key: process.env.CHATGURU_KEY || '',
  account_id: process.env.CHATGURU_ACCOUNT_ID || '67098a4f932e5cf93c7b4f2e',
  phone_id: process.env.CHATGURU_PHONE_ID || '6a591d4935b249fd6993d9c0',
  url: process.env.CHATGURU_URL || 'https://s22.chatguru.app/api/v1',
};

if (!CHATGURU.key) {
  console.warn('[CHATGURU] AVISO: CHATGURU_KEY não configurada nas variáveis de ambiente.');
}

const TAG_DIALOGS = {
  inadimplente: process.env.DIALOG_TAG_INADIMPLENTE || '6b1af248d408ff8e6893cce1',
  pago: process.env.DIALOG_TAG_PAGO || '6b1aefe55b9f1bf01eda5c55'
};

const PREVIEW_SOMENTE_LEITURA =
  'Olá, *{nome}*! Identificamos uma fatura em aberto na sua conta Next Fit no valor de *R$ {valor}*.\n\n' +
  'Para evitar o bloqueio do seu sistema (previsão em *{data_cancelamento}*), regularize pelo link abaixo:\n' +
  '{link}';

const PREVIEW_BLOQUEADO =
  'Olá, *{nome}*! Seu acesso ao Next Fit encontra-se bloqueado devido à fatura em aberto de *R$ {valor}*.\n\n' +
  'Caso não haja regularização até *{data_cancelamento}*, ocorrerá o cancelamento automático com multa contratual prevista de *R$ {multa}*.\n\n' +
  'Regularize agora pelo link:\n{link}';

const PREVIEW_CANCELADO =
  'Olá, *{nome}*! Consta em nosso sistema o cancelamento por inadimplência referente à fatura de *R$ {valor}* (previsão *{data_cancelamento}*, multa contratual de *R$ {multa}*).\n\n' +
  'Caso deseje regularizar e reativar sua operação, acesse o link:\n{link}';

const DIALOG_CATALOG = [
  { id: '6ac782d084fc42244c17e392', code: 'm01_somenteleitura_7dias', label: 'm01_somenteleitura_7dias (Somente Leitura)', categoria: 'somente_leitura', filtroSugerido: '', previewTemplate: PREVIEW_SOMENTE_LEITURA },
  { id: '6ac7986f8312e20c1cf24bb0', code: 'm02_somenteleitura_10dias_cartaosemlimite', label: 'm02_somenteleitura_10dias_cartaosemlimite (Somente Leitura)', categoria: 'somente_leitura', filtroSugerido: '', previewTemplate: PREVIEW_SOMENTE_LEITURA },
  { id: '6ac7990951e22c9ae2d1b78b', code: 'm03_somenteleitura_10dias_cartaocomrestricao', label: 'm03_somenteleitura_10dias_cartaocomrestricao (Somente Leitura)', categoria: 'somente_leitura', filtroSugerido: '', previewTemplate: PREVIEW_SOMENTE_LEITURA },
  { id: '6ac7994c03a2034e081d4322', code: 'm04_somenteleitura_10dias_boleto', label: 'm04_somenteleitura_10dias_boleto (Somente Leitura)', categoria: 'somente_leitura', filtroSugerido: '', previewTemplate: PREVIEW_SOMENTE_LEITURA },
  { id: '6ac799a66dfeec20f21f0d55', code: 'm05_somenteleitura_13dias', label: 'm05_somenteleitura_13dias (Somente Leitura)', categoria: 'somente_leitura', filtroSugerido: 'somente_leitura', previewTemplate: PREVIEW_SOMENTE_LEITURA },

  { id: '6ac799d6695a3b5706956bad', code: 'm06_bloqueado_14dias', label: 'm06_bloqueado_14dias (Bloqueado)', categoria: 'bloqueado', filtroSugerido: '', previewTemplate: PREVIEW_BLOQUEADO },
  { id: '6ac79a1ee0f32348a737c799', code: 'm07_bloqueado_16dias_extra', label: 'm07_bloqueado_16dias_extra (Bloqueado)', categoria: 'bloqueado', filtroSugerido: '', previewTemplate: PREVIEW_BLOQUEADO },
  { id: '6ac79c0962f73c6afc30bada', code: 'm08_bloqueado_17dias', label: 'm08_bloqueado_17dias (Bloqueado)', categoria: 'bloqueado', filtroSugerido: '', previewTemplate: PREVIEW_BLOQUEADO },
  { id: '6ac79c2ecb265fccf268f558', code: 'm09_bloqueado_18dias_extra', label: 'm09_bloqueado_18dias_extra (Bloqueado)', categoria: 'bloqueado', filtroSugerido: '', previewTemplate: PREVIEW_BLOQUEADO },
  { id: '6ac79c51eb7b1bf8088b1e9f', code: 'm10_bloqueado_20dias_aviso30dias', label: 'm10_bloqueado_20dias_aviso30dias (Bloqueado)', categoria: 'bloqueado', filtroSugerido: '', previewTemplate: PREVIEW_BLOQUEADO },
  { id: '6ac79c90dd60e885b76ffa00', code: 'm11_bloqueado_21dias_aviso30dias_extra', label: 'm11_bloqueado_21dias_aviso30dias_extra (Bloqueado)', categoria: 'bloqueado', filtroSugerido: '', previewTemplate: PREVIEW_BLOQUEADO },
  { id: '6ac79daeda0cfcef9a305496', code: 'm12_bloqueado_23dias_aviso30dias', label: 'm12_bloqueado_23dias_aviso30dias (Bloqueado)', categoria: 'bloqueado', filtroSugerido: '', previewTemplate: PREVIEW_BLOQUEADO },
  { id: '6ac7a0ccf66bb97a53793adb', code: 'm13_bloqueado_25dias', label: 'm13_bloqueado_25dias (Bloqueado)', categoria: 'bloqueado', filtroSugerido: '', previewTemplate: PREVIEW_BLOQUEADO },
  { id: '6ac7a14363a379f152785e0e', code: 'm14_bloqueado_26dias', label: 'm14_bloqueado_26dias (Bloqueado)', categoria: 'bloqueado', filtroSugerido: '', previewTemplate: PREVIEW_BLOQUEADO },
  { id: '6ac7a37b7906ec5665591853', code: 'm15_bloqueado_27dias', label: 'm15_bloqueado_27dias (Bloqueado)', categoria: 'bloqueado', filtroSugerido: 'bloqueado', previewTemplate: PREVIEW_BLOQUEADO },
  { id: '6ac7a3f166c0640f48f3bc25', code: 'm16_bloqueado_29dias', label: 'm16_bloqueado_29dias (Bloqueado)', categoria: 'bloqueado', filtroSugerido: '', previewTemplate: PREVIEW_BLOQUEADO },
  { id: '6b2138158f31b6589c884327', code: 'm27_bloqueado_hoje', label: 'm27_bloqueado_hoje (Bloqueado)', categoria: 'bloqueado', filtroSugerido: '', previewTemplate: PREVIEW_BLOQUEADO },
  { id: '6b2177acff8bcf1c01982b95', code: 'm28_evite_cancelamento', label: 'm28_evite_cancelamento (Bloqueado)', categoria: 'bloqueado', filtroSugerido: '', previewTemplate: PREVIEW_BLOQUEADO },
  { id: '6b228bcdfef6171a3ffea872', code: 'm29_bloqueado_ultima_chance', label: 'm29_bloqueado_ultima_chance (Bloqueado)', categoria: 'bloqueado', filtroSugerido: '', previewTemplate: PREVIEW_BLOQUEADO },

  { id: '6ac7a4394db4a0bd69100382', code: 'm17_cancelado_30dias', label: 'm17_cancelado_30dias (Cancelado)', categoria: 'cancelado', filtroSugerido: 'cancelado', previewTemplate: PREVIEW_CANCELADO },
  { id: '6ac7a468f96bb337c581c17f', code: 'm18_cancelado_32dias', label: 'm18_cancelado_32dias (Cancelado)', categoria: 'cancelado', filtroSugerido: '', previewTemplate: PREVIEW_CANCELADO },
  { id: '6ac7a9f6f82681ddc2797c4b', code: 'm19_cancelado_33dias', label: 'm19_cancelado_33dias (Cancelado)', categoria: 'cancelado', filtroSugerido: '', previewTemplate: PREVIEW_CANCELADO },
  { id: '6ac7aa1ee7e13defda18d991', code: 'm20_cancelado_36dias', label: 'm20_cancelado_36dias (Cancelado)', categoria: 'cancelado', filtroSugerido: '', previewTemplate: PREVIEW_CANCELADO },
  { id: '6ac7aac676b244e72033e159', code: 'm21_cancelado_39dias', label: 'm21_cancelado_39dias (Cancelado)', categoria: 'cancelado', filtroSugerido: '', previewTemplate: PREVIEW_CANCELADO },
  { id: '6ac7aafd78b8e45dbebe1781', code: 'm22_cancelado_40dias', label: 'm22_cancelado_40dias (Cancelado)', categoria: 'cancelado', filtroSugerido: '', previewTemplate: PREVIEW_CANCELADO },
  
  { id: '6af31f6dd861ae6b8b743bb6', code: 'm26_cancelado_debito_multa', label: 'm26_cancelado_debito_multa (Cancelado)', categoria: 'cancelado', filtroSugerido: '', previewTemplate: PREVIEW_CANCELADO },
  { id: '6b229f9c96fe113f093bf194', code: 'm30_reativacao_cancelados', label: 'm30_reativacao_cancelados (Cancelado)', categoria: 'cancelado', filtroSugerido: '', previewTemplate: PREVIEW_CANCELADO }
];

let customDialogsState = [];
let dialogOverridesState = {};

function setCustomDialogsConfig({ dialogs = [], overrides = {} } = {}) {
  customDialogsState = Array.isArray(dialogs) ? dialogs : [];
  dialogOverridesState = (overrides && typeof overrides === 'object') ? overrides : {};
}

function getDialogCatalog() {
  const builtins = DIALOG_CATALOG.map(d => {
    const ov = dialogOverridesState[d.id] || {};
    const hasSavedPreview = typeof ov.previewTemplate === 'string' && ov.previewTemplate.trim().length > 0;
    return {
      ...d,
      isCustom: false,
      tipoCusto: ov.tipoCusto || (d.id === '6b229f9c96fe113f093bf194' ? 'marketing' : 'utility'),
      previewTemplate: hasSavedPreview ? ov.previewTemplate : (d.previewTemplate || ''),
      hasDbOverride: Object.keys(ov).length > 0,
      hasSavedPreview,
      defaultPreviewTemplate: d.previewTemplate || ''
    };
  });

  const custom = customDialogsState
    .filter(d => d && d.id && !DIALOG_CATALOG.some(b => b.id === d.id))
    .map(d => ({
      id: d.id,
      code: d.code || d.id,
      label: d.label || d.code || d.id,
      categoria: d.categoria || 'outro',
      tipoCusto: d.tipoCusto === 'marketing' ? 'marketing' : 'utility',
      filtroSugerido: d.filtroSugerido || '',
      previewTemplate: d.previewTemplate || '',
      isCustom: true,
      hasDbOverride: false,
      hasSavedPreview: Boolean(String(d.previewTemplate || '').trim()),
      defaultPreviewTemplate: ''
    }));

  return [...builtins, ...custom];
}

function selecionarDialogo(dialogIdOuCodigo) {
  const catalog = getDialogCatalog();
  const encontrado = catalog.find(
    d => d.id === dialogIdOuCodigo || d.code === dialogIdOuCodigo
  );
  if (encontrado) {
    return { id: encontrado.id, label: encontrado.code };
  }
  if (dialogIdOuCodigo && /^[a-f0-9]{24}$/i.test(String(dialogIdOuCodigo).trim())) {
    return { id: String(dialogIdOuCodigo).trim(), label: String(dialogIdOuCodigo).trim() };
  }
  return { id: catalog[0].id, label: catalog[0].code };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Mesma regra de tratamento do 9º dígito do seu Apps Script
function tratarNumeroGuru(numeroBruto) {
  if (!numeroBruto) return '';
  let number = String(numeroBruto).replace(/\D/g, '').replace(/^0*/, '');
  
  // Só remove o 55 inicial se o número tiver 12 ou 13 dígitos (DDI + DDD + número)
  if (number.startsWith('55') && number.length >= 12) {
    number = number.slice(2);
  }
  if (number.length < 10) return '';

  const ddd = parseInt(number.slice(0, 2), 10);
  if (ddd >= 11 && ddd <= 27) {
    if (number.length === 10) {
      number = number.slice(0, 2) + '9' + number.slice(2);
    }
  } else if (ddd >= 28) {
    if (number.length === 11) {
      number = number.slice(0, 2) + number.slice(3);
    }
  }
  return '55' + number;
}

async function postChatGuru(action, extras = {}) {
  if (!CHATGURU.key) {
    throw new Error('CHATGURU_KEY não configurada no servidor.');
  }

  console.log('[CHATGURU]', action, {
    phone_id: CHATGURU.phone_id,
    dialog_id: extras.dialog_id,
    chat_number: security.maskPhone(extras.chat_number)
  });

  const params = new URLSearchParams({
    action,
    key: CHATGURU.key,
    account_id: CHATGURU.account_id,
    phone_id: CHATGURU.phone_id,
    ...extras
  });

  const res = await fetch(CHATGURU.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString()
  });

  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}

  const rawBody = String(text || '')
    .split(CHATGURU.key).join('[REDACTED]')
    .replace(/\b55\d{8,11}\b/g, m => security.maskPhone(m))
    .replace(/\s+/g, ' ')
    .slice(0, 400);

  console.log('[CHATGURU:RES]', action, {
    httpStatus: res.status,
    chat_number: security.maskPhone(extras.chat_number),
    dialog_id: extras.dialog_id || null,
    result: json?.result ?? null,
    code: json?.code ?? null,
    description: json?.description ? String(json.description).slice(0, 180) : null,
    hasChatId: Boolean(extrairChatId(json)),
    rawBody
  });

  return { status: res.status, text, json };
}

const RETRY_DELAYS_MS = [3000, 5000, 8000, 12000]; // 5 tentativas no total (~28s máx.)

async function enviarComRetentativa(action, extras) {
  const maxTentativas = RETRY_DELAYS_MS.length + 1;

  for (let i = 1; i <= maxTentativas; i++) {
    const res = await postChatGuru(action, extras);
    const bodyIndicatesError = Boolean(
      res.json && (
        String(res.json.result || '').toLowerCase() === 'error' ||
        res.json.success === false ||
        String(res.json.status || '').toLowerCase() === 'error'
      )
    );

    if ((res.status === 200 || res.status === 201) && !bodyIndicatesError) {
      return res;
    }

    const desc = (res.json && (
      res.json.dialog_execution_return ||
      res.json.description ||
      res.json.message ||
      res.json.error
    ))
      ? String(
          res.json.dialog_execution_return ||
          res.json.description ||
          res.json.message ||
          res.json.error
        )
      : res.text;

    const normDesc = String(desc || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();

    const isChatNotFound = normDesc.includes('chat nao encontrado');

    if ((res.status === 400 || bodyIndicatesError) && isChatNotFound && i < maxTentativas) {
      const waitMs = RETRY_DELAYS_MS[i - 1];
      console.warn(
        `[CHATGURU:RETRY] ${action} (${i}/${maxTentativas}) chat ainda indisponível para ${security.maskPhone(extras.chat_number)}; aguardando ${waitMs}ms...`
      );
      await sleep(waitMs);
      continue;
    }

    throw new Error(`${action} falhou (HTTP ${res.status}): ${String(desc || '').slice(0, 220)}`);
  }
}

function extrairChatId(json) {
  if (!json) return null;
  return json.chat_id || json.id || (json.chat && (json.chat.id || json.chat._id)) || null;
}

async function garantirContatoNoGuru(numero, nome, userId) {
  const extras = {
    chat_number: numero,
    name: nome || 'Cliente',
    text: ' '
  };
  if (userId) extras.user_id = userId;

  const res = await postChatGuru('chat_add', extras);
  const chatId = extrairChatId(res.json);
  const bodyResult = String(res.json?.result || '').toLowerCase();
  const bodyCode = Number(res.json?.code || 0);
  const isPending = res.json?.chat_add_status === 'pending' || bodyCode === 201 || res.status === 201;

  const desc = String(res.json?.description || res.json?.message || res.json?.error || res.text || '');
  const normDesc = desc.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

  if (bodyResult === 'error' && !normDesc.includes('ja existe') && !normDesc.includes('already')) {
    throw new Error(`chat_add falhou (HTTP ${res.status}): ${desc.slice(0, 200)}`);
  }

  if (res.status === 200 || res.status === 201 || res.status === 500) {
    return { ok: true, chatId, created: isPending };
  }

  throw new Error(`chat_add falhou (HTTP ${res.status}): ${desc.slice(0, 200)}`);
}

async function executarFluxoNoNumero({ numero, nome, valorFormatado, valorMulta, linkPagamento, dataMulta, dataVencimento, diasAposVencimento, dialogId, modoDialogo, userId }) {
  const contato = await garantirContatoNoGuru(numero, nome, userId);
  let chatId = contato.chatId;

  const customFields = {
    chat_number: numero,
    field__link_pagamento_retencao: linkPagamento || '',
    field__Valor_da_fatura_em_aberto: valorFormatado || '0,00',
    field__valor_multa_retencao:
      valorMulta !== undefined && valorMulta !== null && valorMulta !== '' ? valorMulta : '0,00',
    field__data_cancelamento_automatico: dataMulta || '',
    field__Data_da_Multa: dataVencimento || '',
    field__dias_apos_vencimento: diasAposVencimento || ''
  };

  const resFields = await enviarComRetentativa('chat_update_custom_fields', customFields);
  
  chatId = chatId || extrairChatId(resFields.json);

// Desativado: ChatGuru API v1 retornou HTTP 400 "ação inválida." para chat_update_user.
  // Reativar somente após confirmar o nome correto da ação na documentação oficial do ChatGuru.
  /*
  if (userId) {
    await postChatGuru('chat_update_user', {
      chat_number: numero,
      user_id: userId
    }).catch(() => {});
  }
  */

  const dialogo = selecionarDialogo(dialogId || modoDialogo);
  const resDialog = await enviarComRetentativa('dialog_execute', {
    chat_number: numero,
    dialog_id: dialogo.id
  });
  chatId = chatId || extrairChatId(resDialog.json);

  // Dispara diálogo invisível de tag inadimplente (Somente Leitura / Bloqueado)
  let tagInadimplenteAplicada = false;
  try {
    await enviarComRetentativa('dialog_execute', {
      chat_number: numero,
      dialog_id: TAG_DIALOGS.inadimplente
    });
    tagInadimplenteAplicada = true;
  } catch (tagErr) {
    console.warn(`[CHATGURU] Aviso ao aplicar tag inadimplente em ${numero}:`, tagErr.message);
  }

  return {
    chatId,
    chatUrl: chatId ? `https://s22.chatguru.app/chats#${chatId}` : null,
    dialogId: dialogo.id,
    dialogLabel: dialogo.label,
    tagInadimplenteAplicada
  };
}

async function executarDialogoTag(numeroBruto, dialogId) {
  const numero = tratarNumeroGuru(numeroBruto);
  if (!numero) throw new Error(`Número inválido para aplicar tag: "${numeroBruto}"`);

  try {
    await enviarComRetentativa('dialog_execute', {
      chat_number: numero,
      dialog_id: dialogId
    });
    return true;
  } catch (err) {
    const isNotFound = err.message && (err.message.includes('Chat não encontrado') || err.message.includes('n\\u00e3o encontrado'));
    const numeroAlt = alternarNonoDigito(numero);
    if (isNotFound && numeroAlt) {
      await enviarComRetentativa('dialog_execute', {
        chat_number: numeroAlt,
        dialog_id: dialogId
      });
      return true;
    }
    throw err;
  }
}

async function aplicarTagInadimplente(numeroBruto) {
  return executarDialogoTag(numeroBruto, TAG_DIALOGS.inadimplente);
}

async function aplicarTagPago(numeroBruto) {
  return executarDialogoTag(numeroBruto, TAG_DIALOGS.pago);
}

async function dispararContato(params) {
  try {
    return await executarFluxoNoNumero(params);
  } catch (err) {
    const isNotFound = err.message && (err.message.includes('Chat não encontrado') || err.message.includes('n\\u00e3o encontrado'));
    const numeroAlt = alternarNonoDigito(params.numero);

    if (isNotFound && numeroAlt) {
      console.log(`[CHATGURU] Tentando variação do 9º dígito: ${params.numero} -> ${numeroAlt}`);
      try {
        return await executarFluxoNoNumero({ ...params, numero: numeroAlt });
      } catch (err2) {
        throw new Error(`Chat não encontrado (provavelmente número sem WhatsApp): ${params.numero}`);
      }
    }
    throw err;
  }
}

function alternarNonoDigito(numero) {
  // numero chega no formato 55 + DDD (2) + 8 ou 9 dígitos
  if (!numero || !numero.startsWith('55')) return null;
  const ddd = numero.slice(2, 4);
  const resto = numero.slice(4);

  if (resto.length === 8) {
    return `55${ddd}9${resto}`; // adiciona o 9
  }
  if (resto.length === 9 && resto.startsWith('9')) {
    return `55${ddd}${resto.slice(1)}`; // remove o 9
  }
  return null;
}

module.exports = {
  DIALOG_CATALOG,
  TAG_DIALOGS,
  setCustomDialogsConfig,
  getDialogCatalog,
  tratarNumeroGuru,
  selecionarDialogo,
  dispararContato,
  aplicarTagInadimplente,
  aplicarTagPago
};