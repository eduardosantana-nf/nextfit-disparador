const crypto = require('crypto');
const db = require('./database');
const nextfit = require('./nextfit');
const chatguru = require('./chatguru');

const SLEEP_MS = 0;
const sseClients = new Set();

const state = {
  status: 'idle',
  activeSheet: null,
  sheets: [],
  items: [],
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
  const counts = { na_fila: 0, processando: 0, enviado: 0, duplicado: 0, sem_fatura: 0, erro: 0, preparando: 0 };
  for (const item of state.items) {
    if (counts[item.status] !== undefined) counts[item.status]++;
  }
  return {
    status: state.status,
    activeSheet: state.activeSheet,
    sheets: state.sheets.map(s => ({
      id: s.id,
      fileName: s.fileName,
      total: s.total,
      puladosJaEnviados: s.puladosJaEnviados || 0,
      preparedCount: s.preparedCount,
      status: s.status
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

async function enqueueSheet(fileName, rows, options) {
  const sheetId = crypto.randomUUID().slice(0, 8);
  const lote = parseInt(options.lote || 0, 10); // 0 = todos

  // Normaliza telefones primeiro para checar em lote no banco quem já foi enviado
  const parsedRows = rows.map((row, idx) => {
    const telefoneRaw = row.celular_dono || row.telefone || row.Telefone || '';
    const telefone = chatguru.tratarNumeroGuru(telefoneRaw);
    return { row, idx, telefoneRaw: String(telefoneRaw), telefone };
  });

  const allPhones = parsedRows.map(r => r.telefone).filter(Boolean);
  const sentPhones = await db.getSentPhonesSet(allPhones);

  let selecionados = parsedRows;
  let puladosJaEnviados = 0;

  if (lote > 0) {
    // Pula quem já foi enviado para pegar o próximo lote de contatos inéditos (ou que deram erro antes)
    const naoEnviados = [];
    for (const r of parsedRows) {
      if (r.telefone && sentPhones.has(r.telefone)) {
        puladosJaEnviados++;
      } else {
        naoEnviados.push(r);
      }
    }
    selecionados = naoEnviados.slice(0, lote);
    if (!selecionados.length) {
      throw new Error(`Todos os ${puladosJaEnviados} contatos elegíveis desta planilha já foram enviados anteriormente.`);
    }
  }

  const sheet = {
    id: sheetId,
    fileName,
    total: selecionados.length,
    puladosJaEnviados,
    preparedCount: 0,
    status: 'preparando',
    options
  };

  const newItems = selecionados.map(({ row, idx, telefoneRaw, telefone }) => ({
    id: `${sheetId}-${idx + 1}`,
    sheetId,
    sheetName: fileName,
    linha: idx + 1,
    idCadastro: extrairIdCadastro(row),
    nome: String(row.nome_dono || row.Nome || 'Cliente').trim(),
    nomeFantasia: String(row['Nome Fantasia'] || '').trim(),
    telefoneRaw,
    telefone,
    valor: formatarValor(row.valortotalfatura || row.valor),
    linkPagamento: null,
    status: 'preparando',
    erro: null,
    chatId: null,
    chatUrl: null,
    ultimoEnvio: null,
    dialogLabel: null,
    faturaId: null,
    options
  }));

  state.sheets.push(sheet);
  state.items.push(...newItems);
  broadcast();

  prepareSheet(sheet);

  return { sheetId, total: newItems.length, puladosJaEnviados };
}

async function prepareSheet(sheet) {
  const sheetItems = state.items.filter(i => i.sheetId === sheet.id);

  for (const item of sheetItems) {
    if (sheet.status === 'cancelada') break;

    try {
      if (!item.telefone) throw new Error('Telefone inválido ou ausente na planilha');
      if (!item.idCadastro) throw new Error('Idcadastro não encontrado na linha');

      // Checa duplicidade (apenas status = 'enviado')
      const existing = await db.findLastSentByPhone(item.telefone);
      if (existing) {
        item.status = 'duplicado';
        item.ultimoEnvio = existing.enviado_em;
        item.chatId = existing.chat_id;
        item.chatUrl = existing.chat_id
          ? `https://s22.chatguru.app/chats#${existing.chat_id}`
          : 'https://s22.chatguru.app/chats';
        item.erro = `Já disparado em ${new Date(existing.enviado_em).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}`;

        await db.saveLog({
          telefone: item.telefone,
          nome: item.nome,
          nome_fantasia: item.nomeFantasia,
          id_cadastro: item.idCadastro,
          valor: item.valor,
          chat_id: item.chatId,
          status: 'duplicado',
          erro: item.erro,
          operador: item.options.operador
        });

        sheet.preparedCount++;
        broadcast();
        continue;
      }

      const fatura = await nextfit.obterLinkPagamento(item.idCadastro);
      item.linkPagamento = fatura.link;
      item.faturaId = fatura.faturaId ? String(fatura.faturaId) : null;
      item.status = 'na_fila';
    } catch (err) {
      const isNoInvoice = err.code === 'NO_OPEN_INVOICE' || String(err.message || '').startsWith('Nenhuma fatura em aberto');
      item.status = isNoInvoice ? 'sem_fatura' : 'erro';
      item.erro = err.message || 'Erro ao gerar link';
      await db.saveLog({
        telefone: item.telefone || item.telefoneRaw,
        nome: item.nome,
        nome_fantasia: item.nomeFantasia,
        id_cadastro: item.idCadastro,
        valor: item.valor,
        status: item.status,
        erro: item.erro,
        operador: item.options.operador
      });
    }

    sheet.preparedCount++;
    broadcast();
  }

  if (sheet.status !== 'cancelada') {
    sheet.status = 'aguardando_aprovacao';
    broadcast();
  }
}

function approveSheet(sheetId) {
  const sheet = state.sheets.find(s => s.id === sheetId);
  if (!sheet) throw new Error('Planilha não encontrada.');
  if (sheet.status !== 'aguardando_aprovacao') {
    throw new Error('A planilha ainda está preparando os links ou já foi aprovada.');
  }

  sheet.status = 'aprovada';
  broadcast();

  if (state.status === 'idle') {
    runWorker();
  }
}

function discardSheet(sheetId) {
  const sheet = state.sheets.find(s => s.id === sheetId);
  if (!sheet) return;
  sheet.status = 'cancelada';
  state.items = state.items.filter(i => i.sheetId !== sheetId);
  state.sheets = state.sheets.filter(s => s.id !== sheetId);
  broadcast();
}

async function dispatchItem(item, forceBypassDuplicate = false) {
  item.status = 'processando';
  item.erro = null;
  broadcast();

  try {
    if (!item.telefone) throw new Error('Telefone inválido ou ausente');
    if (!item.idCadastro) throw new Error('Idcadastro ausente');

    if (!forceBypassDuplicate) {
      const existing = await db.findLastSentByPhone(item.telefone);
      if (existing) {
        item.status = 'duplicado';
        item.ultimoEnvio = existing.enviado_em;
        item.chatId = existing.chat_id;
        item.chatUrl = existing.chat_id
          ? `https://s22.chatguru.app/chats#${existing.chat_id}`
          : 'https://s22.chatguru.app/chats';
        item.erro = `Já disparado em ${new Date(existing.enviado_em).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}`;
        broadcast();
        return false;
      }
    }

    if (!item.linkPagamento) {
      const fatura = await nextfit.obterLinkPagamento(item.idCadastro);
      item.linkPagamento = fatura.link;
      item.faturaId = fatura.faturaId ? String(fatura.faturaId) : null;
    }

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

    await db.saveLog({
      telefone: item.telefone,
      nome: item.nome,
      nome_fantasia: item.nomeFantasia,
      id_cadastro: item.idCadastro,
      valor: item.valor,
      link_pagamento: item.linkPagamento,
      dialog_id: result.dialogId,
      chat_id: result.chatId,
      agente_id: item.options.agenteId,
      tag: item.options.tag,
      status: 'enviado',
      fatura_id: item.faturaId || null,
      operador: item.options.operador
    });

    broadcast();
    return true;
  } catch (err) {
    const isNoInvoice = err.code === 'NO_OPEN_INVOICE' || String(err.message || '').startsWith('Nenhuma fatura em aberto');
    item.status = isNoInvoice ? 'sem_fatura' : 'erro';
    item.erro = err.message || 'Erro desconhecido';
    await db.saveLog({
      telefone: item.telefone || item.telefoneRaw,
      nome: item.nome,
      nome_fantasia: item.nomeFantasia,
      id_cadastro: item.idCadastro,
      valor: item.valor,
      link_pagamento: item.linkPagamento,
      status: item.status,
      erro: item.erro,
      operador: item.options.operador
    });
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

  while (!cancelRequested) {
    const nextSheet = state.sheets.find(s => s.status === 'aprovada');
    if (!nextSheet) break;

    nextSheet.status = 'disparando';
    state.activeSheet = { id: nextSheet.id, fileName: nextSheet.fileName, total: nextSheet.total };
    broadcast();

    const sheetItems = state.items.filter(i => i.sheetId === nextSheet.id && i.status === 'na_fila');

    for (const item of sheetItems) {
      if (cancelRequested) break;
      while (state.status === 'paused' && !cancelRequested) {
        await new Promise(r => setTimeout(r, 400));
      }
      if (cancelRequested) break;

      const dispatched = await dispatchItem(item, false);
      if (dispatched && !cancelRequested && SLEEP_MS > 0) {
        await sleepWithCountdown(SLEEP_MS);
      }
    }

    nextSheet.status = cancelRequested ? 'cancelada' : 'concluida';
    broadcast();
  }

  if (cancelRequested) {
    for (const s of state.sheets) {
      if (s.status === 'aprovada') s.status = 'cancelada';
    }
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

function pauseQueue() { if (state.status === 'running') { state.status = 'paused'; broadcast(); } }
function resumeQueue() { if (state.status === 'paused') { state.status = 'running'; broadcast(); } }
function cancelQueue() { cancelRequested = true; if (state.status === 'paused') state.status = 'running'; broadcast(); }

async function retryItem(itemId, forceBypassDuplicate = true) {
  const item = state.items.find(i => i.id === itemId);
  if (!item) throw new Error('Contato não encontrado na sessão atual');
  await dispatchItem(item, forceBypassDuplicate);
  return item;
}

function clearFinished() {
  if (state.status === 'idle') {
    state.items = [];
    state.sheets = [];
    broadcast();
  }
}

module.exports = {
  broadcast,
  addSSEClient,
  getSnapshot,
  enqueueSheet,
  approveSheet,
  discardSheet,
  pauseQueue,
  resumeQueue,
  cancelQueue,
  retryItem,
  clearFinished
};