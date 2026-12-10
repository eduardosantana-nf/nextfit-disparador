const CHATGURU = {
  key: process.env.CHATGURU_KEY || 'CWNO35TQOMCS57GRY34RK5TR4KU4H1730V2C5MZQ6NZ4HBBX213H6I0723Q0O8HR',
  account_id: process.env.CHATGURU_ACCOUNT_ID || '67098a4f932e5cf93c7b4f2e',
  phone_id: process.env.CHATGURU_PHONE_ID || '6a591d4935b249fd6993d9c0',
  url: process.env.CHATGURU_URL || 'https://s22.chatguru.app/api/v1',
};

const TAG_DIALOGS = {
  inadimplente: process.env.DIALOG_TAG_INADIMPLENTE || '6b1af248d408ff8e6893cce1',
  pago: process.env.DIALOG_TAG_PAGO || '6b1aefe55b9f1bf01eda5c55'
};

const DIALOG_CATALOG = [
  {
    id: '6ac799a66dfeec20f21f0d55',
    code: 'm05_somenteleitura_13dias',
    label: 'm05_somenteleitura_13dias (Somente Leitura)',
    filtroSugerido: 'somente_leitura',
    previewTemplate:
      'Olá, *{nome}*! Identificamos uma fatura em aberto na sua conta Next Fit no valor de *R$ {valor}*.\n\n' +
      'Para evitar o bloqueio do seu sistema (previsão em *{data_cancelamento}*), regularize pelo link abaixo:\n' +
      '{link}'
  },
  {
    id: '6ac7a37b7906ec5665591853',
    code: 'm15_bloqueado_27dias',
    label: 'm15_bloqueado_27dias (Bloqueado)',
    filtroSugerido: 'bloqueado',
    previewTemplate:
      'Olá, *{nome}*! Seu acesso ao Next Fit encontra-se bloqueado devido à fatura em aberto de *R$ {valor}*.\n\n' +
      'Caso não haja regularização até *{data_cancelamento}*, ocorrerá o cancelamento automático com multa contratual prevista de *R$ {multa}*.\n\n' +
      'Regularize agora pelo link:\n{link}'
  },
  {
    id: '6ac7994c03a2034e081d4322',
    code: 'dialogo_manha_legado',
    label: 'Legado Manhã (6ac7994c03a2034e081d4322)',
    filtroSugerido: '',
    previewTemplate:
      'Olá, *{nome}*! Segue o link para pagamento da sua fatura Next Fit (*R$ {valor}*):\n{link}'
  },
  {
    id: '6ac79daeda0cfcef9a305496',
    code: 'bloqueado_legado',
    label: 'Legado Bloqueado (6ac79daeda0cfcef9a305496)',
    filtroSugerido: '',
    previewTemplate:
      'Olá, *{nome}*! Pendência identificada no valor de *R$ {valor}* (multa prevista: *R$ {multa}*, data: *{data_cancelamento}*).\n{link}'
  }
];

function selecionarDialogo(dialogIdOuCodigo) {
  const encontrado = DIALOG_CATALOG.find(
    d => d.id === dialogIdOuCodigo || d.code === dialogIdOuCodigo
  );
  if (encontrado) {
    return { id: encontrado.id, label: encontrado.code };
  }
  if (dialogIdOuCodigo && /^[a-f0-9]{24}$/i.test(String(dialogIdOuCodigo).trim())) {
    return { id: String(dialogIdOuCodigo).trim(), label: String(dialogIdOuCodigo).trim() };
  }
  return { id: DIALOG_CATALOG[0].id, label: DIALOG_CATALOG[0].code };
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

  console.log('[CHATGURU]', action, { phone_id: CHATGURU.phone_id, dialog_id: extras.dialog_id, chat_number: extras.chat_number });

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

  return { status: res.status, text, json };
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

  if (res.status === 201) {
    await sleep(4000); // Aguarda indexação de contato novo
    return { ok: true, chatId, created: true };
  }
  if (res.status === 200 || res.status === 500) {
    return { ok: true, chatId, created: false };
  }

  throw new Error(`chat_add falhou (HTTP ${res.status}): ${res.text.slice(0, 200)}`);
}

async function enviarComRetentativa(action, extras) {
  for (let i = 1; i <= 4; i++) {
    const res = await postChatGuru(action, extras);
    if (res.status === 200 || res.status === 201) {
      return res;
    }
    const desc = (res.json && res.json.description) ? res.json.description : res.text;
    if (res.status === 400 && desc.includes('Chat não encontrado') && i < 4) {
      await sleep(3000 * i);
      continue;
    }
    throw new Error(`${action} falhou (HTTP ${res.status}): ${res.text.slice(0, 220)}`);
  }
}

async function executarFluxoNoNumero({ numero, nome, valorFormatado, valorMulta, linkPagamento, dataMulta, dialogId, modoDialogo, userId }) {
  const contato = await garantirContatoNoGuru(numero, nome, userId);
  let chatId = contato.chatId;

  const customFields = {
    chat_number: numero,
    field__link_pagamento_retencao: linkPagamento,
    field__Valor_da_fatura_em_aberto: valorFormatado
  };
  if (valorMulta !== undefined && valorMulta !== null && valorMulta !== '') {
    customFields.field__valor_multa_retencao = valorMulta;
  }
  if (dataMulta) {
    customFields.field__data_cancelamento_automatico = dataMulta;
  }

  const resFields = await enviarComRetentativa('chat_update_custom_fields', customFields);
  chatId = chatId || extrairChatId(resFields.json);

  if (userId) {
    await postChatGuru('chat_update_user', {
      chat_number: numero,
      user_id: userId
    }).catch(() => {});
  }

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
  tratarNumeroGuru,
  selecionarDialogo,
  dispararContato,
  aplicarTagInadimplente,
  aplicarTagPago
};