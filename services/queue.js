const crypto = require('crypto');
const db = require('./database');
const nextfit = require('./nextfit');
const chatguru = require('./chatguru');

const SLEEP_MS = 3000;
const sseClients = new Set();

const state = {
  status: 'idle', // idle | running | paused
  activeSheet: null,
  sheetQueue: [],
  items: [], // Todos os itens da sessão atual
  countdown: 0
};

let cancelRequested = false;

function broadcast(event = 'state', payload = null) {
  const data = JSON.stringify(payload || getSnapshot());
  for (const res of sseClients) {
    res.write(`event: ${event}\ndata: ${data}\n\n`);
  }
}

function addSSEClient(res) {
  sseClients.add(res);
  res.write(`event: state\ndata: ${JSON.stringify(getSnapshot())}\n\n`);
  res.on('close', () => sseClients.delete(res));
}

function getSnapshot() {
  const counts = { na_fila: 0, processando: 0, enviado: 0, duplicado: 0, erro: 0 };
  for (const item of state.items) {
    if (counts[item.status] !== undefined) counts[item.status]++;
  }
  return {
    status: state.status,
    activeSheet: state.activeSheet,
    sheetQueue: state.sheetQueue.map(s => ({
      id: s.id,
      fileName: s.fileName,
      total: s.rows.length,
      agenteId: s.options.agenteId,
      tag: s.options.tag,
      modoDialogo: s.options.modoDialogo
    })),
    counts,
    countdown: state.countdown,
    items: state.items
  };
}

function formatarValor(valorBruto) {
  if (valorBruto === null || valorBruto === undefined || valorBruto === '') return '0,00';
  const num = parseFloat(String(valorBruto).replace(/[R$\s]/g, '').replace(',', '.'));
  if (isNaN(num)) return String(valorBruto);
  return num.toFixed(2).replace('.', ',');
}

function extrairIdCadastro(row) {
  if (row.Idcadastro) return String(row.Idcadastro).trim();
  const link = row.Link || row.link || '';
  const match = String(link).match(/cliente\/(\d+)/i);
  return match ? match[1] : '';
}

function enqueueSheet(fileName, rows, options) {
  const sheetId = crypto.randomUUID().slice(0, 8);
  const sheet = { id: sheetId, fileName, rows, options };

  const newItems = rows.map((row, idx) => {
    const telefoneRaw = row.celular_dono || row.telefone || row.Telefone || '';
    const telefone = chatguru.tratarNumeroGuru(telefoneRaw);
    return {
      id: `${sheetId}-${idx + 1}`,
      sheetId,
      sheetName: fileName,
      linha: idx + 1,
      idCadastro: extrairIdCadastro(row),
      nome: String(row.nome_dono || row.Nome || 'Cliente').trim(),
      nomeFantasia: String(row['Nome Fantasia'] || '').trim(),
      telefoneRaw: String(telefoneRaw),
      telefone,
      valor: formatarValor(row.valortotalfatura || row.valor),
      linkPagamento: null,
      status: 'na_fila', // na_fila | processando | enviado | duplicado | erro
      erro: null,
      chatId: null,
      chatUrl: null,
      ultimoEnvio: null,
      dialogLabel: null,
      options
    };
  });

  state.items.push(...newItems);
  state.sheetQueue.push(sheet);
  broadcast();

  if (state.status === 'idle') {
    runWorker();
  }
  return { sheetId, total: newItems.length };
}

async function processItem(item, forceBypassDuplicate = false) {
  item.status = 'processando';
  item.erro = null;
  broadcast();

  try {
    if (!item.telefone) {
      throw new Error('Telefone inválido ou ausente na planilha');
    }
    if (!item.idCadastro) {
      throw new Error('Idcadastro não encontrado na linha');
    }

    // 1. Verifica duplicidade no banco (a menos que seja reenvio manual)
    if (!forceBypassDuplicate) {
      const existing = await db.findLastByPhone(item.telefone);
      if (existing) {
        item.status = 'duplicado';
        item.ultimoEnvio = existing.enviado_em;
        item.chatId = existing.chat_id;
        item.chatUrl = existing.chat_id
          ? `https://s22.chatguru.app/chats#${existing.chat_id}`
          : 'https://s22.chatguru.app/chats';
        item.erro = `Já disparado em ${new Date(existing.enviado_em).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}`;
        broadcast();
        return false; // Não precisa dormir 3s pois não disparou
      }
    }

    // 2. Busca link de pagamento na API Next Fit
    const fatura = await nextfit.obterLinkPagamento(item.idCadastro);
    item.linkPagamento = fatura.link;

    // 3. Dispara no ChatGuru
    const result = await chatguru.dispararContato({
      numero: item.telefone,
      nome: item.nome,
      valorFormatado: item.valor,
      linkPagamento: item.linkPagamento,
      modoDialogo: item.options.modoDialogo,
      userId: item.options.agenteId,
      tag: item.options.tag
    });

    item.status = 'enviado';
    item.chatId = result.chatId;
    item.chatUrl = result.chatUrl;
    item.dialogLabel = result.dialogLabel;
    item.ultimoEnvio = new Date().toISOString();

    // 4. Registra no log SOMENTE em caso de sucesso
    await db.saveSuccessLog({
      telefone: item.telefone,
      nome: item.nome,
      id_cadastro: item.idCadastro,
      valor: item.valor,
      link_pagamento: item.linkPagamento,
      dialog_id: result.dialogId,
      chat_id: result.chatId,
      agente_id: item.options.agenteId,
      tag: item.options.tag
    });

    broadcast();
    return true;
  } catch (err) {
    item.status = 'erro';
    item.erro = err.message || 'Erro desconhecido';
    broadcast();
    return false;
  }
}

async function sleepWithCountdown(ms) {
  const steps = Math.ceil(ms / 1000);
  for (let s = steps; s > 0; s--) {
    if (cancelRequested) break;
    while (state.status === 'paused' && !cancelRequested) {
      await new Promise(r => setTimeout(r, 400));
    }
    state.countdown = s;
    broadcast();
    await new Promise(r => setTimeout(r, 1000));
  }
  state.countdown = 0;
  broadcast();
}

async function runWorker() {
  state.status = 'running';
  cancelRequested = false;
  broadcast();

  while (state.sheetQueue.length > 0 && !cancelRequested) {
    const sheet = state.sheetQueue.shift();
    state.activeSheet = { id: sheet.id, fileName: sheet.fileName, total: sheet.rows.length };
    broadcast();

    const sheetItems = state.items.filter(i => i.sheetId === sheet.id && i.status === 'na_fila');

    for (const item of sheetItems) {
      if (cancelRequested) break;
      while (state.status === 'paused' && !cancelRequested) {
        await new Promise(r => setTimeout(r, 400));
      }
      if (cancelRequested) break;

      const dispatched = await processItem(item, false);
      if (dispatched && !cancelRequested) {
        await sleepWithCountdown(SLEEP_MS);
      }
    }
  }

  if (cancelRequested) {
    state.sheetQueue = [];
    for (const item of state.items) {
      if (item.status === 'na_fila') {
        item.status = 'erro';
        item.erro = 'Cancelado pelo operador';
      }
    }
  }

  state.activeSheet = null;
  state.status = 'idle';
  state.countdown = 0;
  cancelRequested = false;
  broadcast();
}

function pauseQueue() {
  if (state.status === 'running') {
    state.status = 'paused';
    broadcast();
  }
}

function resumeQueue() {
  if (state.status === 'paused') {
    state.status = 'running';
    broadcast();
  }
}

function cancelQueue() {
  cancelRequested = true;
  if (state.status === 'paused') state.status = 'running';
  broadcast();
}

async function retryItem(itemId, forceBypassDuplicate = true) {
  const item = state.items.find(i => i.id === itemId);
  if (!item) throw new Error('Contato não encontrado na sessão atual');
  await processItem(item, forceBypassDuplicate);
  return item;
}

function clearFinished() {
  if (state.status === 'idle') {
    state.items = [];
    broadcast();
  }
}

module.exports = {
  addSSEClient,
  getSnapshot,
  enqueueSheet,
  pauseQueue,
  resumeQueue,
  cancelQueue,
  retryItem,
  clearFinished
};