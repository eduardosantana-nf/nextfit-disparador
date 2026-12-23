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
  const counts = { na_fila: 0, processando: 0, enviado: 0, duplicado: 0, sem_fatura: 0, nao_cobrar: 0, erro: 0, preparando: 0 };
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
      readyCount: state.items.filter(i => i.sheetId === s.id && i.status === 'na_fila').length,
      puladosJaEnviados: s.puladosJaEnviados || 0,
      preparedCount: s.preparedCount,
      status: s.status,
      dialogId: s.dialogId,
      dialogLabel: s.dialogLabel,
      filtro: s.options?.filtro || 'todos',
      dataPrevInicio: s.options?.dataCancelamentoInicio || null,
      dataPrevFim: s.options?.dataCancelamentoFim || null,
      totalElegiveis: s.options?.totalFiltrado || s.total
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

function extrairDataPrevisaoISO(row) {
  const keyPrev = Object.keys(row).find(k => {
    const normKey = k
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .trim().toLowerCase().replace(/\s+/g, ' ');
    return normKey === 'previsao de cancelamento' || normKey === 'previsao_de_cancelamento';
  });
  const valor = keyPrev ? row[keyPrev] : '';
  if (valor === null || valor === undefined || valor === '') return '';

  if (typeof valor === 'number' && valor > 20000) {
    const dt = new Date(Math.round((valor - 25569) * 86400 * 1000));
    return dt.toISOString().slice(0, 10);
  }

  const str = String(valor).trim();
  const iso = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) {
    return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`;
  }

  const slash = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (slash) {
    const p1 = parseInt(slash[1], 10);
    const p2 = parseInt(slash[2], 10);
    const ano = slash[3];
    const mes = p1 > 12 ? p2 : p1;
    const dia = p1 > 12 ? p1 : p2;
    return `${ano}-${String(mes).padStart(2, '0')}-${String(dia).padStart(2, '0')}`;
  }

  return '';
}

function extrairDataMulta(row) {
  const iso = extrairDataPrevisaoISO(row);
  if (!iso) return '';
  const [ano, mes, dia] = iso.split('-');
  return `${dia}/${mes}/${ano}`;
}

async function enqueueSheet(fileName, rows, options) {
  const sheetId = crypto.randomUUID().slice(0, 8);
  const lote = parseInt(options.lote || 0, 10); // 0 = todos

  // Normaliza telefones primeiro para checar em lote no banco quem já foi enviado
  const parsedRows = rows.map((row, idx) => {
    const telefoneRaw = row.celular_dono || row.telefone || row.Telefone || '';
    const telefone = chatguru.tratarNumeroGuru(telefoneRaw);
    const idCadastro = extrairIdCadastro(row);
    return { row, idx, idCadastro, telefoneRaw: String(telefoneRaw), telefone };
  });

  const allPhones = parsedRows.map(r => r.telefone).filter(Boolean);
  const dlg = chatguru.selecionarDialogo(options.dialogId || options.modoDialogo);
  const sentKeys = await db.getSentKeysSet(parsedRows, dlg.id);
  const sentPhones = await db.getSentPhonesSet(allPhones, dlg.id);

  let selecionados = parsedRows;
  let puladosJaEnviados = 0;

  if (lote > 0) {
    const naoEnviados = [];
    for (const r of parsedRows) {
      const key = `${r.telefone}|${r.idCadastro || ''}`;
      if (r.telefone && sentKeys.has(key)) {
        puladosJaEnviados++;
      } else {
        naoEnviados.push(r);
      }
    }
    selecionados = naoEnviados.slice(0, lote);
    if (!selecionados.length) {
      throw new Error(`Todos os ${puladosJaEnviados} contatos elegíveis desta planilha já foram enviados neste template.`);
    }
  }

  // Conta ocorrências de mesmo ID ou mesmo telefone dentro do lote para destacar multi-unidade
  const idTotals = {};
  const idSeen = {};
  for (const r of selecionados) {
    if (r.idCadastro) idTotals[r.idCadastro] = (idTotals[r.idCadastro] || 0) + 1;
  }

  const sheet = {
    id: sheetId,
    fileName,
    total: selecionados.length,
    puladosJaEnviados,
    preparedCount: 0,
    status: 'preparando',
    dialogId: dlg.id,
    dialogLabel: dlg.label,
    options
  };

  const newItems = selecionados.map(({ row, idx, idCadastro, telefoneRaw, telefone }) => {
    const idCount = idCadastro ? (idTotals[idCadastro] || 1) : 1;
    const idPos = idCadastro ? (idSeen[idCadastro] = (idSeen[idCadastro] || 0) + 1) : 1;
    const nomeDonoPlanilha = String(row.nome_dono || '').trim();

    return {
      id: `${sheetId}-${idx + 1}`,
      sheetId,
      sheetName: fileName,
      linha: idx + 1,
      idCadastro,
      statusPlanilha: String(row.Status || row.status || '').trim(),
      hasNomeDono: Boolean(nomeDonoPlanilha),
      nome: nomeDonoPlanilha || String(row.Nome || 'Cliente').trim(),
      nomeFantasia: String(row['Nome Fantasia'] || '').trim(),
      telefoneRaw,
      telefone,
      valor: formatarValor(row.valortotalfatura || row.valor),
      valorMulta: null,
      dataMulta: extrairDataMulta(row),
      dataPrevisaoISO: extrairDataPrevisaoISO(row),
      dataVencimento: null,
      diasAposVencimento: null,
      linkPagamento: null,
      status: 'preparando',
      erro: null,
      chatId: null,
      chatUrl: null,
      ultimoEnvio: null,
      dialogId: dlg.id,
      dialogLabel: dlg.label,
      faturaId: null,
      options,
      idOcorrencia: idPos,
      idTotalOcorrencias: idCount
    };
  });

  state.items = state.items.filter(i => !['duplicado', 'sem_fatura', 'nao_cobrar'].includes(i.status));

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
      if (!item.idCadastro) throw new Error('Idcadastro não encontrado na linha');

      if (!item.hasNomeDono || !item.telefone || item.nome === 'Cliente' || item.nome.startsWith('Cliente ')) {
        const dadosCli = await nextfit.obterDadosCliente(item.idCadastro);
        item.nome = dadosCli.nome;
        if (dadosCli.nomeFantasia) item.nomeFantasia = dadosCli.nomeFantasia;
        if (!item.telefone && dadosCli.telefoneRaw) {
          item.telefoneRaw = dadosCli.telefoneRaw;
          item.telefone = chatguru.tratarNumeroGuru(dadosCli.telefoneRaw);
        }
      }

      if (!item.telefone || item.telefone.length < 12) {
        throw new Error(`Telefone inválido ou ausente no cadastro ${item.idCadastro}: "${item.telefoneRaw || ''}"`);
      }

      // 1. Barreira LGPD: bloqueia antes mesmo de consultar faturas ou duplicidade
      const optedOut = await db.isPhoneOptedOut(item.telefone);
      if (optedOut) {
        item.status = 'erro';
        item.ultimoEnvio = new Date().toISOString();
        item.erro = 'Bloqueado pela lista de Opt-out / Oposição LGPD (Art. 18)';
        await db.saveLog({
          telefone: item.telefone,
          nome: '[OPT-OUT LGPD]',
          nome_fantasia: '',
          id_cadastro: item.idCadastro,
          valor: item.valor,
          dialog_id: item.dialogId || null,
          batch_id: item.sheetId || null,
          batch_nome: item.sheetName || null,
          data_previsao_cancelamento: item.dataPrevisaoISO || null,
          status: 'erro',
          erro: item.erro,
          operador: item.options.operador
        });
        sheet.preparedCount++;
        broadcast();
        continue;
      }

      // 2. Barreira @naocobrarautomaticamente no Painel ADM (mês do filtro global)
      const tagCheck = await nextfit.verificarTagNaoCobrar(item.idCadastro, item.options?.mesReferencia || null);
      if (tagCheck.bloqueado) {
        if (!item.valor || item.valor === '0,00') {
          const valorAberta = await nextfit.obterValorFaturaAberta(item.idCadastro).catch(() => null);
          if (valorAberta !== null && valorAberta !== undefined) {
            item.valor = formatarValor(valorAberta);
          }
        }
        const mesRefFmt = tagCheck.mesRef ? `${tagCheck.mesRef.slice(5, 7)}/${tagCheck.mesRef.slice(0, 4)}` : '';
        item.status = 'nao_cobrar';
        item.ultimoEnvio = new Date().toISOString();
        item.erro = `Tag @naocobrarautomaticamente ativa no ADM${mesRefFmt ? ` (${mesRefFmt})` : ''}${tagCheck.trecho ? `: "${tagCheck.trecho}"` : ''}`;
        await db.saveLog({
          telefone: item.telefone,
          nome: item.nome,
          nome_fantasia: item.nomeFantasia,
          id_cadastro: item.idCadastro,
          valor: item.valor,
          dialog_id: item.dialogId || null,
          batch_id: item.sheetId || null,
          batch_nome: item.sheetName || null,
          data_previsao_cancelamento: item.dataPrevisaoISO || null,
          status: 'nao_cobrar',
          erro: item.erro,
          operador: item.options.operador
        });
        sheet.preparedCount++;
        broadcast();
        continue;
      }

      // 3. Checa duplicidade (apenas status = 'enviado' para este mesmo template no mês)
      const existing = await db.findLastSentByPhone(item.telefone, item.dialogId, item.idCadastro);
      if (existing) {
        const valorExistFmt = existing.valor ? formatarValor(existing.valor) : '0,00';
        if (valorExistFmt !== '0,00') {
          item.valor = valorExistFmt;
        } else {
          const valorAberta = await nextfit.obterValorFaturaAberta(item.idCadastro).catch(() => null);
          if (valorAberta !== null && valorAberta !== undefined) {
            item.valor = formatarValor(valorAberta);
          }
        }
        item.status = 'duplicado';
        item.ultimoEnvio = existing.enviado_em;
        item.chatId = existing.chat_id;
        item.chatUrl = existing.chat_id
          ? `https://s22.chatguru.app/chats#${existing.chat_id}`
          : 'https://s22.chatguru.app/chats';
        item.erro = `Template "${item.dialogLabel}" já disparado em ${new Date(existing.enviado_em).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}`;

        sheet.preparedCount++;
        broadcast();
        continue;
      }

      const [fatura, valorMulta] = await Promise.all([
        nextfit.obterLinkPagamento(item.idCadastro),
        nextfit.obterValorMulta(item.idCadastro)
      ]);
      item.linkPagamento = fatura.link;
      item.faturaId = fatura.faturaId ? String(fatura.faturaId) : null;
      item.dataVencimento = fatura.dataVencimento || '';
      item.diasAposVencimento = fatura.diasAposVencimento || '';
      item.valorMulta = valorMulta;
      if (fatura.valorApi !== undefined && fatura.valorApi !== null) {
        item.valor = formatarValor(fatura.valorApi);
      }
      item.status = 'na_fila';
    } catch (err) {
      const isNoInvoice = err.code === 'NO_OPEN_INVOICE' || String(err.message || '').startsWith('Nenhuma fatura em aberto');
      item.status = isNoInvoice ? 'sem_fatura' : 'erro';
      item.ultimoEnvio = new Date().toISOString();
      item.erro = err.message || 'Erro ao gerar link';
      await db.saveLog({
        telefone: item.telefone || item.telefoneRaw,
        nome: item.nome,
        nome_fantasia: item.nomeFantasia,
        id_cadastro: item.idCadastro,
        valor: item.valor,
        dialog_id: item.dialogId || null,
        batch_id: item.sheetId || null,
        batch_nome: item.sheetName || null,
        data_previsao_cancelamento: item.dataPrevisaoISO || null,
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

async function approveSheet(sheetId) {
  const sheet = state.sheets.find(s => s.id === sheetId);
  if (!sheet) throw new Error('Planilha não encontrada.');
  if (sheet.status !== 'aguardando_aprovacao') {
    throw new Error('A planilha ainda está preparando os links ou já foi aprovada.');
  }

  await db.saveDispatchBatch({
    id: sheet.id,
    nome: sheet.fileName,
    origem: sheet.options?.origem || 'planilha',
    filtro: sheet.options?.filtro || 'todos',
    dialogId: sheet.dialogId,
    dialogLabel: sheet.dialogLabel,
    operador: sheet.options?.operador || null,
    dataPrevInicio: sheet.options?.dataCancelamentoInicio || null,
    dataPrevFim: sheet.options?.dataCancelamentoFim || null,
    totalElegiveis: sheet.options?.totalFiltrado || sheet.total,
    totalCarregado: sheet.total
  }).catch(err => console.warn('[COHORT] Aviso ao salvar lote:', err.message));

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
      const existing = await db.findLastSentByPhone(item.telefone, item.dialogId, item.idCadastro);
      if (existing) {
        item.status = 'duplicado';
        item.ultimoEnvio = existing.enviado_em;
        item.chatId = existing.chat_id;
        item.chatUrl = existing.chat_id
          ? `https://s22.chatguru.app/chats#${existing.chat_id}`
          : 'https://s22.chatguru.app/chats';
        item.erro = `Template já disparado em ${new Date(existing.enviado_em).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}`;
        broadcast();
        return false;
      }
    }

    if (!item.linkPagamento) {
      const fatura = await nextfit.obterLinkPagamento(item.idCadastro);
      item.linkPagamento = fatura.link;
      item.faturaId = fatura.faturaId ? String(fatura.faturaId) : null;
      item.dataVencimento = fatura.dataVencimento || '';
      item.diasAposVencimento = fatura.diasAposVencimento || '';
      if (fatura.valorApi !== undefined && fatura.valorApi !== null) {
        item.valor = formatarValor(fatura.valorApi);
      }
    }

    if (!item.valorMulta) {
      item.valorMulta = await nextfit.obterValorMulta(item.idCadastro);
    }

    if (await db.isPhoneOptedOut(item.telefone)) {
      throw new Error('Disparo bloqueado: titular registrado na lista de Opt-out LGPD.');
    }

    const tagCheck = await nextfit.verificarTagNaoCobrar(item.idCadastro, item.options?.mesReferencia || null);
      if (tagCheck.bloqueado) {
        const mesRefFmt = tagCheck.mesRef ? `${tagCheck.mesRef.slice(5, 7)}/${tagCheck.mesRef.slice(0, 4)}` : '';
        item.status = 'nao_cobrar';
        item.ultimoEnvio = new Date().toISOString();
        item.erro = `Tag @naocobrarautomaticamente ativa no ADM${mesRefFmt ? ` (${mesRefFmt})` : ''}${tagCheck.trecho ? `: "${tagCheck.trecho}"` : ''}`;
      await db.saveLog({
        telefone: item.telefone,
        nome: item.nome,
        nome_fantasia: item.nomeFantasia,
        id_cadastro: item.idCadastro,
        valor: item.valor,
        link_pagamento: item.linkPagamento,
        dialog_id: item.dialogId || null,
        batch_id: item.sheetId || null,
        batch_nome: item.sheetName || null,
        data_previsao_cancelamento: item.dataPrevisaoISO || null,
        status: 'nao_cobrar',
        erro: item.erro,
        operador: item.options.operador
      });
      broadcast();
      return false;
    }

    const result = await chatguru.dispararContato({
      numero: item.telefone,
      nome: item.nome,
      valorFormatado: item.valor,
      valorMulta: item.valorMulta,
      linkPagamento: item.linkPagamento,
      dataMulta: item.dataMulta,
      dataVencimento: item.dataVencimento,
      diasAposVencimento: item.diasAposVencimento,
      dialogId: item.dialogId || item.options.dialogId || item.options.modoDialogo,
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
      operador: item.options.operador,
      batch_id: item.sheetId,
      batch_nome: item.sheetName,
      data_previsao_cancelamento: item.dataPrevisaoISO || null,
      tag_inadimplente_aplicada: Boolean(result.tagInadimplenteAplicada)
    });

    broadcast();
    return true;
  } catch (err) {
    const isNoInvoice = err.code === 'NO_OPEN_INVOICE' || String(err.message || '').startsWith('Nenhuma fatura em aberto');
    item.status = isNoInvoice ? 'sem_fatura' : 'erro';
    item.ultimoEnvio = new Date().toISOString();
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
      operador: item.options.operador,
      dialog_id: item.dialogId || null,
      batch_id: item.sheetId || null,
      batch_nome: item.sheetName || null,
      data_previsao_cancelamento: item.dataPrevisaoISO || null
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