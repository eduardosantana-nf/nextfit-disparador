const CHATGURU = {
  key: process.env.CHATGURU_KEY || 'CWNO35TQOMCS57GRY34RK5TR4KU4H1730V2C5MZQ6NZ4HBBX213H6I0723Q0O8HR',
  account_id: process.env.CHATGURU_ACCOUNT_ID || '67098a4f932e5cf93c7b4f2e',
  phone_id: process.env.CHATGURU_PHONE_ID || '6a591d4935b249fd6993d9c0',
  url: process.env.CHATGURU_URL || 'https://s22.chatguru.app/api/v1',
  dialogs: {
    manha: process.env.DIALOG_MANHA || '6ac7994c03a2034e081d4322',
    tarde: process.env.DIALOG_TARDE || '6ac799a66dfeec20f21f0d55',
    bloqueado: process.env.DIALOG_BLOQUEADO || '6ac79daeda0cfcef9a305496'
  }
};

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

function selecionarDialogo(modo) {
  if (modo === 'bloqueado') return { id: CHATGURU.dialogs.bloqueado, label: 'Bloqueado' };
  if (modo === 'manha') return { id: CHATGURU.dialogs.manha, label: 'Manhã' };
  if (modo === 'tarde') return { id: CHATGURU.dialogs.tarde, label: 'Tarde' };

  const horaBrasilia = parseInt(
    new Intl.DateTimeFormat('pt-BR', {
      timeZone: 'America/Sao_Paulo',
      hour: '2-digit',
      hour12: false
    }).format(new Date()),
    10
  );

  return horaBrasilia < 12
    ? { id: CHATGURU.dialogs.manha, label: 'Manhã (Auto)' }
    : { id: CHATGURU.dialogs.tarde, label: 'Tarde (Auto)' };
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

async function executarFluxoNoNumero({ numero, nome, valorFormatado, valorMulta, linkPagamento, dataMulta, modoDialogo, userId, tag }) {
  const contato = await garantirContatoNoGuru(numero, nome, userId);
  let chatId = contato.chatId;

  const customFields = {
    chat_number: numero,
    field__link_pagamento_retencao: linkPagamento,
    field__Valor_da_fatura_em_aberto: valorFormatado
  };
  if (valorMulta) {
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

  if (tag && tag.trim()) {
    await postChatGuru('chat_add_tag', {
      chat_number: numero,
      tag_name: tag.trim()
    }).catch(() => {});
  }

  const dialogo = selecionarDialogo(modoDialogo);
  const resDialog = await enviarComRetentativa('dialog_execute', {
    chat_number: numero,
    dialog_id: dialogo.id
  });
  chatId = chatId || extrairChatId(resDialog.json);

  return {
    chatId,
    chatUrl: chatId ? `https://s22.chatguru.app/chats#${chatId}` : null,
    dialogId: dialogo.id,
    dialogLabel: dialogo.label
  };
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
  tratarNumeroGuru,
  selecionarDialogo,
  dispararContato
};