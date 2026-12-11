const $ = id => document.getElementById(id);

let currentTab = 'na_fila';
let snapshot = { status: 'idle', items: [], counts: {}, sheets: [], activeSheet: null, countdown: 0 };
let dbHistory = [];
let dailyChartInstance = null;
let statusChartInstance = null;

let dialogCatalog = [];
let selectedPreviewItemId = null;

let cohortChartInstance = null;
let selectedCohortId = null;
let cohortListCache = [];

let currentPeriod = 'all';
let currentBatchFilter = '';

function cohortCellHtml(count, total) {
  if (!total || !count) return `<span class="sub">0</span>`;
  const pct = ((count / total) * 100).toFixed(0);
  const alpha = Math.min(0.45, 0.10 + (count / total) * 0.75).toFixed(2);
  return `<span style="display:inline-block; background:rgba(16,185,129,${alpha}); color:#ECFDF5; padding:3px 7px; border-radius:5px; font-weight:600; font-size:12px;">${count} <span style="opacity:0.75; font-size:11px;">(${pct}%)</span></span>`;
}

let cohortTableExpanded = false;

function renderCohortTable() {
  const termo = ($('cohortSearchInput')?.value || '').trim().toLowerCase();
  const tplFiltro = $('cohortTemplateFilter')?.value || '';

  const filtrados = cohortListCache.filter(c => {
    if (tplFiltro && c.template_label !== tplFiltro) return false;
    if (!termo) return true;
    const dataFmt = c.iniciado_em
      ? new Date(c.iniciado_em).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })
      : '';
    const texto = `${c.cohort_nome || ''} ${c.template_label || ''} ${c.filtro || ''} ${dataFmt}`.toLowerCase();
    return texto.includes(termo);
  });

  if ($('cohortCountLabel')) {
    $('cohortCountLabel').textContent = filtrados.length === cohortListCache.length
      ? `${cohortListCache.length} lotes`
      : `Exibindo ${filtrados.length} de ${cohortListCache.length} lotes`;
  }

  if (!filtrados.length) {
    $('cohortTableBody').innerHTML = `<tr><td colspan="10" class="empty">Nenhum lote encontrado para esse filtro.</td></tr>`;
    return;
  }

  $('cohortTableBody').innerHTML = filtrados.map(c => {
    const disp = c.disparados || 0;
    const pagos = c.total_pagos || 0;
    const pctTotal = disp > 0 ? ((pagos / disp) * 100).toFixed(1) : '0.0';
    const dataFmt = c.iniciado_em ? new Date(c.iniciado_em).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : '—';
    const isSelected = c.cohort_id === selectedCohortId;

    return `
      <tr class="cohort-row ${isSelected ? 'active' : ''}" onclick="openCohortDetail('${c.cohort_id}')">
        <td>
          <strong>${escapeHtml(c.cohort_nome)}</strong>
          <div class="sub">${dataFmt}${c.filtro && c.filtro !== '—' ? ` • ${escapeHtml(c.filtro)}` : ''}</div>
        </td>
        <td style="font-size:12px; color:#DDD6FE;">${escapeHtml(c.template_label)}</td>
        <td class="mono"><strong>${disp}</strong></td>
        <td class="mono">${cohortCellHtml(c.d0, disp)}</td>
        <td class="mono">${cohortCellHtml(c.d1_3, disp)}</td>
        <td class="mono">${cohortCellHtml(c.d4_7, disp)}</td>
        <td class="mono">${cohortCellHtml(c.d8_14, disp)}</td>
        <td class="mono">${cohortCellHtml(c.d15_30, disp)}</td>
        <td class="mono" style="color:#10B981;"><strong>${pagos}/${disp} (${pctTotal}%)</strong></td>
        <td class="mono" style="color:#10B981;">${(c.valor_recuperado || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</td>
      </tr>`;
  }).join('');
}

async function loadCohortData() {
  try {
    const res = await fetch('/api/cohort');
    if (!res.ok) return;
    const data = await res.json();
    cohortListCache = data.cohorts || [];
    const summary = data.summary || {};

    const totalLotes = cohortListCache.length;
    const totalDisp = summary.total_disparos ?? cohortListCache.reduce((s, c) => s + Number(c.disparados || 0), 0);
    const baseCobradas = summary.faturas_cobradas || totalDisp;
    const totalPagos = summary.pagos_unicos ?? cohortListCache.reduce((s, c) => s + Number(c.total_pagos || 0), 0);
    const totalVal = summary.valor_recuperado_unico ?? cohortListCache.reduce((s, c) => s + Number(c.valor_recuperado || 0), 0);
    const pctGeral = baseCobradas > 0 ? ((totalPagos / baseCobradas) * 100).toFixed(1) : '0.0';

    $('cohortKpiLotes').textContent = totalLotes;
    $('cohortKpiDisparados').textContent = `${baseCobradas} (${totalDisp} envios)`;
    $('cohortKpiPagos').textContent = `${totalPagos} (${pctGeral}%)`;
    $('cohortKpiValor').textContent = totalVal.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

    const tplSelect = $('cohortTemplateFilter');
    if (tplSelect) {
      const atual = tplSelect.value;
      const templatesUnicos = [...new Set(cohortListCache.map(c => c.template_label).filter(Boolean))];
      tplSelect.innerHTML = [
        `<option value="">Todos os templates</option>`,
        ...templatesUnicos.map(t => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`)
      ].join('');
      tplSelect.value = templatesUnicos.includes(atual) ? atual : '';
    }

    if (!cohortListCache.length) {
      $('cohortTableBody').innerHTML = `<tr><td colspan="10" class="empty">Nenhum lote disparado registrado ainda.</td></tr>`;
      $('cohortDetailCard').classList.add('hidden');
      if ($('cohortCountLabel')) $('cohortCountLabel').textContent = '0 lotes';
      return;
    }

    const targetId = selectedCohortId && cohortListCache.some(c => c.cohort_id === selectedCohortId)
      ? selectedCohortId
      : cohortListCache[0].cohort_id;

    selectedCohortId = targetId;
    renderCohortTable();
    await openCohortDetail(targetId);
  } catch (err) {
    console.error('Erro ao carregar cohort:', err);
  }
}

$('cohortSearchInput').addEventListener('input', () => renderCohortTable());
$('cohortTemplateFilter').addEventListener('change', () => renderCohortTable());
$('btnToggleCohortExpand').addEventListener('click', () => {
  cohortTableExpanded = !cohortTableExpanded;
  $('cohortTableWrap').style.maxHeight = cohortTableExpanded ? '620px' : '285px';
  $('btnToggleCohortExpand').textContent = cohortTableExpanded ? 'Compactar tabela' : 'Expandir tabela';
});

window.openCohortDetail = async cohortId => {
  selectedCohortId = cohortId;
  renderCohortTable();
  const meta = cohortListCache.find(c => c.cohort_id === cohortId);
  const res = await fetch(`/api/cohort/${encodeURIComponent(cohortId)}`);
  if (!res.ok) return;
  const detail = await res.json();

  $('cohortDetailCard').classList.remove('hidden');
  $('cohortDetailTitle').textContent = meta
    ? `${meta.cohort_nome} — ${meta.template_label}`
    : `Lote ${cohortId}`;

  const diasDecorridosTxt = detail.maxElapsedDay === 0
    ? 'Disparado hoje (acompanhando D0)'
    : `Acompanhamento real de D0 até D+${detail.maxElapsedDay}`;

  $('cohortDetailSub').textContent = meta
    ? `${diasDecorridosTxt} • ${meta.total_pagos} pagos de ${meta.disparados} disparados • Cobrado: ${(meta.valor_cobrado || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })} • Recuperado: ${(meta.valor_recuperado || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}`
    : diasDecorridosTxt;

  const curve = detail.dailyCurve || [];
  const maxPct = Math.max(10, ...curve.map(d => d.taxaAcumulada));
  const maxQtd = Math.max(5, ...curve.map(d => d.pagosNoDia));

  if (cohortChartInstance) cohortChartInstance.destroy();
  cohortChartInstance = new Chart($('cohortCurveChart'), {
    data: {
      labels: curve.map(d => d.dia),
      datasets: [
        {
          type: 'bar',
          label: 'Pagos no dia (clientes)',
          data: curve.map(d => d.pagosNoDia),
          backgroundColor: 'rgba(16, 185, 129, 0.55)',
          borderColor: '#10B981',
          borderWidth: 1,
          borderRadius: 5,
          yAxisID: 'yQtd'
        },
        {
          type: 'line',
          label: '% Recuperação Acumulada',
          data: curve.map(d => d.taxaAcumulada),
          borderColor: '#A78BFA',
          backgroundColor: 'rgba(167, 139, 250, 0.14)',
          borderWidth: 2.5,
          pointRadius: 4,
          fill: true,
          tension: 0.2,
          yAxisID: 'yPct'
        }
      ]
    },
    options: {
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { labels: { color: '#D1D5DB' } },
        tooltip: {
          callbacks: {
            afterBody: ctx => {
              const idx = ctx[0]?.dataIndex ?? 0;
              const row = curve[idx];
              if (!row) return '';
              return `Acumulado: ${row.pagosAcumulado} clientes (${row.taxaAcumulada}%)`;
            }
          }
        }
      },
      scales: {
        x: { ticks: { color: '#9CA3AF' }, grid: { color: '#1F1F2E' } },
        yQtd: {
          type: 'linear',
          position: 'left',
          beginAtZero: true,
          suggestedMax: Math.ceil(maxQtd * 1.2),
          ticks: { color: '#10B981', precision: 0 },
          grid: { color: '#1F1F2E' },
          title: { display: true, text: 'Clientes pagos/dia', color: '#10B981', font: { size: 11 } }
        },
        yPct: {
          type: 'linear',
          position: 'right',
          beginAtZero: true,
          suggestedMax: Math.min(100, Math.ceil(maxPct * 1.25)),
          ticks: { color: '#A78BFA', callback: v => `${v}%` },
          grid: { drawOnChartArea: false },
          title: { display: true, text: '% Acumulado', color: '#A78BFA', font: { size: 11 } }
        }
      }
    }
  });

  $('cohortClientsBody').innerHTML = (detail.items || []).map(it => {
    const statusBadge = it.recuperado
      ? `<span style="background:rgba(16,185,129,0.18); color:#10B981; padding:2px 7px; border-radius:4px; font-weight:600; font-size:11px;">Pago ✓</span>`
      : `<span class="sub">Em aberto</span>`;
    const tempoTxt = it.recuperado
      ? (it.dia_pagamento === 0 ? 'No mesmo dia (D0)' : `D+${it.dia_pagamento} (${it.dia_pagamento}d)`)
      : '—';

    return `
      <tr>
        <td>
          <strong>${escapeHtml(it.nome)}</strong>
          <div class="sub">ID ${escapeHtml(it.id_cadastro || '-')}${it.nome_fantasia ? ` • ${escapeHtml(it.nome_fantasia)}` : ''}</div>
        </td>
        <td class="mono">${escapeHtml(it.telefone)}</td>
        <td class="mono">R$ ${escapeHtml(it.valor || '0,00')}</td>
        <td>${statusBadge}</td>
        <td class="mono" style="font-size:12px;">${tempoTxt}</td>
      </tr>`;
  }).join('');
};

$('btnSyncTagsRetroactive').addEventListener('click', async () => {
  if (!confirm('Deseja aplicar as tags invisíveis no ChatGuru para todos os contatos já disparados anteriormente (Pagos e Inadimplentes)?')) {
    return;
  }
  const btn = $('btnSyncTagsRetroactive');
  btn.disabled = true;
  btn.textContent = 'Sincronizando tags...';
  try {
    const res = await fetch('/api/chatguru/sync-tags-retroactive', { method: 'POST' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro ao sincronizar tags.');
    alert(
      `Sincronização de tags concluída!\n` +
      `Total processado: ${data.total}\n` +
      `Tag Pago aplicada: ${data.pagosAtualizados}\n` +
      `Tag Inadimplente aplicada: ${data.inadimplentesAtualizados}` +
      (data.erros ? `\nErros: ${data.erros} (${data.primeiroErro})` : '')
    );
  } catch (err) {
    alert(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Atualizar Tags (Histórico)';
  }
});

$('btnRefreshCohort').addEventListener('click', () => loadCohortData());

$('btnSyncCohortBatch').addEventListener('click', async () => {
  if (!selectedCohortId) return;
  const btn = $('btnSyncCohortBatch');
  btn.disabled = true;
  btn.textContent = 'Verificando lote...';
  try {
    const res = await fetch('/api/dashboard/sync-payments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batchId: selectedCohortId })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro ao verificar lote.');
    alert(`Lote verificado!\nVerificados: ${data.verificados}\nNovos pagos: ${data.novosPagos}`);
    await loadCohortData();
    await loadHistoryAndDashboard();
  } catch (err) {
    alert(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Verificar Pagamentos deste Lote';
  }
});

function getCustomPreviewTemplates() {
  try { return JSON.parse(localStorage.getItem('nf_preview_templates') || '{}'); } catch { return {}; }
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function init() {
  const res = await fetch('/api/config');
  const cfg = await res.json();

  $('agenteSelect').innerHTML = cfg.agentes
    .map(a => `<option value="${a.id}">${a.nome}</option>`)
    .join('');

  dialogCatalog = cfg.dialogos || [];
  $('dialogoSelect').innerHTML = dialogCatalog
    .map(d => `<option value="${d.id}">${d.label}</option>`)
    .join('');

  updateAuthUI(cfg.auth);
  connectSSE();
}

function connectSSE() {
  const evt = new EventSource('/api/events');
  evt.addEventListener('state', e => {
    snapshot = JSON.parse(e.data);
    render();
  });
  evt.addEventListener('sync_progress', e => {
    const p = JSON.parse(e.data);
    const box = $('syncProgressBox');
    if (p.running) {
      box.classList.remove('hidden');
      $('syncProgressFill').style.width = `${p.percent}%`;
      $('syncProgressPct').textContent = `${p.percent}%`;
      if (p.mode === 'tags') {
        $('syncProgressLabel').textContent =
          `Aplicando tags no ChatGuru: ${p.current} de ${p.total} contatos... (${p.pagosAtualizados || 0} Pago • ${p.inadimplentesAtualizados || 0} Inadimplente)`;
      } else {
        $('syncProgressLabel').textContent =
          `Verificando ${p.current} de ${p.total} faturas em aberto... (${p.novosRecuperados} pagas)`;
      }
    } else {
      $('syncProgressFill').style.width = '100%';
      $('syncProgressPct').textContent = '100%';
      setTimeout(() => box.classList.add('hidden'), 1200);
    }
  });
}

async function loadHistoryAndDashboard() {
  try {
    const dashUrl = `/api/dashboard?period=${currentPeriod}${currentBatchFilter ? `&batchId=${encodeURIComponent(currentBatchFilter)}` : ''}`;
    const [histRes, dashRes] = await Promise.all([
      fetch('/api/history'),
      fetch(dashUrl)
    ]);
    if (histRes.ok) {
      const h = await histRes.json();
      dbHistory = (h.rows || []).map(r => ({
        id: `db-${r.id}`,
        fromDb: true,
        idCadastro: r.id_cadastro || '-',
        faturaId: r.fatura_id || null,
        nome: r.nome || 'Cliente',
        nomeFantasia: r.nome_fantasia || '',
        telefone: r.telefone,
        telefoneRaw: r.telefone,
        valor: r.valor || '0,00',
        status: r.status || 'enviado',
        pago: Boolean(r.pago),
        recuperado: Boolean(r.recuperado),
        dataPagamento: r.data_pagamento || null,
        erro: r.erro,
        chatUrl: r.chat_id ? `https://s22.chatguru.app/chats#${r.chat_id}` : null,
        ultimoEnvio: r.enviado_em,
        dialogLabel: r.enviado_em ? new Date(r.enviado_em).toLocaleString('pt-BR') : 'Histórico'
      }));
      render();
    }
    if (dashRes.ok) {
      renderDashboard(await dashRes.json());
    }
  } catch (e) {
    console.error('Erro ao carregar histórico/dashboard:', e);
  }
}

function updateAuthUI(auth) {
  if (auth && auth.connected) {
    $('loginGate').classList.add('hidden');
    $('appShell').classList.remove('hidden');
    $('authLabel').textContent = auth.userEmail;
    refreshPbiStatus();
    loadHistoryAndDashboard();
  } else {
    $('loginGate').classList.remove('hidden');
    $('appShell').classList.add('hidden');
  }
}

function getMergedItems() {
  // Combina sessão atual + histórico do banco (evitando duplicar visualmente o mesmo telefone+status)
  const sessionKeys = new Set(snapshot.items.map(i => `${i.telefone}_${i.status}`));
  const historyOnly = dbHistory.filter(h => !sessionKeys.has(`${h.telefone}_${h.status}`));
  return [...snapshot.items, ...historyOnly];
}

function agruparClientesCobrados(items) {
  const map = new Map();

  for (const item of items) {
    if (item.status !== 'enviado') continue;

    const mesRef = item.ultimoEnvio
      ? new Date(item.ultimoEnvio).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).slice(0, 7)
      : 'atual';
    const idNorm = item.idCadastro && item.idCadastro !== '-' ? String(item.idCadastro).trim() : '';
    const chaveClienteMes = idNorm
      ? `cli_${idNorm}_${mesRef}`
      : item.faturaId
        ? `fat_${item.faturaId}`
        : `tel_${item.telefone}_${mesRef}`;

    const existente = map.get(chaveClienteMes);
    if (!existente) {
      map.set(chaveClienteMes, { ...item, disparosCount: 1 });
    } else {
      // Se ambos possuem faturaId e são faturas DIFERENTES no mesmo mês, mantém separado
      if (existente.faturaId && item.faturaId && String(existente.faturaId) !== String(item.faturaId)) {
        const chaveSeparada = `${chaveClienteMes}_fat_${item.faturaId}`;
        if (!map.has(chaveSeparada)) {
          map.set(chaveSeparada, { ...item, disparosCount: 1 });
        }
        continue;
      }

      const dataAtual = new Date(item.ultimoEnvio || 0).getTime();
      const dataExistente = new Date(existente.ultimoEnvio || 0).getTime();
      const maisRecente = dataAtual >= dataExistente ? item : existente;
      map.set(chaveClienteMes, {
        ...maisRecente,
        faturaId: maisRecente.faturaId || existente.faturaId || item.faturaId || null,
        pago: Boolean(existente.pago || item.pago),
        recuperado: Boolean(existente.recuperado || item.recuperado),
        dataPagamento: maisRecente.dataPagamento || existente.dataPagamento || item.dataPagamento,
        disparosCount: existente.disparosCount + 1
      });
    }
  }

  return Array.from(map.values());
}

function render() {
  const all = getMergedItems();
  const cobradosUnicos = agruparClientesCobrados(all);
  const cntFila = snapshot.items.filter(i => ['na_fila', 'processando', 'preparando'].includes(i.status)).length;
  const cntEnv = cobradosUnicos.length;
  const cntPago = cobradosUnicos.filter(i => i.pago).length;
  const cntDup = snapshot.items.filter(i => i.status === 'duplicado').length;
  const cntErr = all.filter(i => i.status === 'erro').length;
  const cntSemFatura = snapshot.items.filter(i => i.status === 'sem_fatura').length;

  $('cnt-na_fila').textContent = cntFila;
  $('cnt-enviado').textContent = cntEnv;
  $('cnt-pago').textContent = cntPago;
  $('cnt-duplicado').textContent = cntDup;
  $('cnt-sem_fatura').textContent = cntSemFatura;
  $('cnt-erro').textContent = cntErr;

  const badge = $('queueStateBadge');
  badge.className = `badge ${snapshot.status}`;
  badge.textContent = snapshot.status === 'running' ? 'Disparando' : snapshot.status === 'paused' ? 'Pausado' : 'Aguardando';

  const isRunning = snapshot.status === 'running';
  const isPaused = snapshot.status === 'paused';
  $('btnPause').disabled = !isRunning && !isPaused;
  $('btnPause').textContent = isPaused ? 'Retomar' : 'Pausar';
  $('btnCancel').disabled = !isRunning && !isPaused;

  if (snapshot.activeSheet) {
    $('activeSheetBox').classList.remove('hidden');
    $('activeSheetName').textContent = snapshot.activeSheet.fileName;
    $('countdownText').textContent = snapshot.countdown > 0
      ? `Próximo disparo em ${snapshot.countdown}s...`
      : 'Disparando contato atual...';
  } else {
    $('activeSheetBox').classList.add('hidden');
  }

  const sheets = snapshot.sheets || [];
  $('queuedCount').textContent = sheets.length;
  $('queuedSheetsList').innerHTML = sheets.map(s => {
    let statusText = '';
    let actions = '';
    const pulados = s.puladosJaEnviados > 0 ? ` • ${s.puladosJaEnviados} já enviados pulados` : '';

    if (s.status === 'preparando') {
      statusText = `Gerando links (${s.preparedCount}/${s.total})${pulados}`;
      actions = `<button class="btn-sm btn-danger" onclick="discardSheet('${s.id}')">Cancelar</button>`;
    } else if (s.status === 'aguardando_aprovacao') {
      statusText = `Lote pronto (${s.total})${pulados}`;
      actions = `
        <div class="sheet-card-actions">
          <button class="btn-approve" onclick="approveSheet('${s.id}')">Aprovar e Disparar</button>
          <button class="btn-sm btn-danger" onclick="discardSheet('${s.id}')">Descartar</button>
        </div>`;
    } else if (s.status === 'aprovada') statusText = 'Aprovada — Na fila';
    else if (s.status === 'disparando') statusText = 'Disparando agora...';
    else if (s.status === 'concluida') statusText = `Concluída${pulados}`;
    else statusText = 'Cancelada';

    return `
      <li class="sheet-card">
        <div class="sheet-card-top">
          <strong>${s.fileName}</strong>
          <span class="mono">${s.total}</span>
        </div>
        <div class="sheet-card-status">${statusText}</div>
        ${actions}
      </li>`;
  }).join('');

  renderReviewPanel();
  if (currentTab !== 'dashboard' && currentTab !== 'cohort') renderTable(all);

}

function formatarMensagemPreview(dialogId, item) {
  const customMap = getCustomPreviewTemplates();
  const dlg = dialogCatalog.find(d => d.id === dialogId) || dialogCatalog[0];
  const rawTpl = customMap[dialogId] || (dlg ? dlg.previewTemplate : 'Olá, *{nome}*! Fatura: *R$ {valor}* — {link}');

  const vars = {
    nome: item?.nome || 'Nome da Academia',
    valor: item?.valor || '0,00',
    multa: item?.valorMulta || '0,00',
    data_cancelamento: item?.dataMulta || '—',
    link: item?.linkPagamento || '(gerando link PIX...)'
  };

  const rendered = rawTpl.replace(/\{(nome|valor|multa|data_cancelamento|link)\}/g, (_, k) => vars[k]);
  return escapeHtml(rendered).replace(/\*([^*]+)\*/g, '<strong>$1</strong>');
}

function renderReviewPanel() {
  const panel = $('reviewPanel');
  const pendingSheet = (snapshot.sheets || []).find(s => ['preparando', 'aguardando_aprovacao'].includes(s.status));

  if (!pendingSheet || currentTab === 'dashboard' || currentTab === 'cohort') {
    panel.classList.add('hidden');
    return;
  }

  panel.classList.remove('hidden');

  const sheetItems = snapshot.items.filter(i => i.sheetId === pendingSheet.id);
  const prontos = sheetItems.filter(i => i.status === 'na_fila');
  const duplicados = sheetItems.filter(i => i.status === 'duplicado').length;
  const semFatura = sheetItems.filter(i => i.status === 'sem_fatura').length;
  const erros = sheetItems.filter(i => i.status === 'erro').length;

  $('reviewSheetTitle').textContent = `${pendingSheet.fileName} • Template: ${pendingSheet.dialogLabel}`;
  $('reviewSummaryText').textContent =
    `Filtro: ${pendingSheet.filtro} • ${prontos.length} prontos para envio` +
    (duplicados ? ` • ${duplicados} duplicados ignorados` : '') +
    (semFatura ? ` • ${semFatura} sem fatura` : '') +
    (erros ? ` • ${erros} com erro` : '');

  const btnConfirm = $('btnReviewConfirm');
  if (pendingSheet.status === 'preparando') {
    btnConfirm.disabled = true;
    btnConfirm.textContent = `Preparando dados (${pendingSheet.preparedCount}/${pendingSheet.total})...`;
  } else {
    btnConfirm.disabled = prontos.length === 0;
    btnConfirm.textContent = `Confirmar e Disparar (${prontos.length})`;
  }

  btnConfirm.onclick = () => approveSheet(pendingSheet.id);
  $('btnReviewDiscard').onclick = () => discardSheet(pendingSheet.id);

  const candidateList = prontos.length ? prontos : sheetItems;
  if (!candidateList.length) return;

  if (!selectedPreviewItemId || !candidateList.some(i => i.id === selectedPreviewItemId)) {
    selectedPreviewItemId = candidateList[0].id;
  }

  $('previewClientSelect').innerHTML = candidateList
    .map(i => `<option value="${i.id}" ${i.id === selectedPreviewItemId ? 'selected' : ''}>${escapeHtml(i.nome)} (ID ${i.idCadastro})</option>`)
    .join('');

  const itemAtual = candidateList.find(i => i.id === selectedPreviewItemId) || candidateList[0];
  $('whatsappPreviewBubble').innerHTML = formatarMensagemPreview(pendingSheet.dialogId, itemAtual);

  $('previewFieldsBox').innerHTML = `
    <div><span class="sub">Template ID:</span> <span class="mono">${escapeHtml(pendingSheet.dialogLabel)}</span></div>
    <div><span class="sub">Valor_da_fatura_em_aberto:</span> <strong class="mono">R$ ${escapeHtml(itemAtual.valor || '0,00')}</strong></div>
    <div><span class="sub">valor_multa_retencao:</span> <strong class="mono" style="color:#FBBF24;">R$ ${escapeHtml(itemAtual.valorMulta || 'calculando...')}</strong></div>
    <div><span class="sub">data_cancelamento_automatico:</span> <strong class="mono">${escapeHtml(itemAtual.dataMulta || 'Não informada')}</strong></div>
    <div><span class="sub">link_pagamento_retencao:</span> <span class="mono" style="font-size:11px; color:#6EE7B7;">${escapeHtml(itemAtual.linkPagamento || 'Gerando...')}</span></div>
  `;
}

$('previewClientSelect').addEventListener('change', e => {
  selectedPreviewItemId = e.target.value;
  renderReviewPanel();
});

$('btnEditPreviewTpl').addEventListener('click', () => {
  const pendingSheet = (snapshot.sheets || []).find(s => ['preparando', 'aguardando_aprovacao'].includes(s.status));
  if (!pendingSheet) return;
  const customMap = getCustomPreviewTemplates();
  const dlg = dialogCatalog.find(d => d.id === pendingSheet.dialogId) || dialogCatalog[0];
  const atual = customMap[pendingSheet.dialogId] || (dlg ? dlg.previewTemplate : '');
  const novo = prompt(
    'Cole ou edite o texto da mensagem para visualização (use {nome}, {valor}, {multa}, {data_cancelamento}, {link}):',
    atual
  );
  if (novo !== null) {
    customMap[pendingSheet.dialogId] = novo;
    localStorage.setItem('nf_preview_templates', JSON.stringify(customMap));
    renderReviewPanel();
  }
});

window.selectPreviewItem = itemId => {
  selectedPreviewItemId = itemId;
  renderReviewPanel();
  $('reviewPanel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
};

function renderTable(allItems) {
  const cobradosUnicos = agruparClientesCobrados(allItems);
  const items = currentTab === 'enviado'
    ? cobradosUnicos
    : currentTab === 'pago'
      ? cobradosUnicos.filter(i => i.pago)
      : allItems.filter(i => {
          if (currentTab === 'na_fila') return ['na_fila', 'processando', 'preparando'].includes(i.status);
          if (currentTab === 'duplicado' || currentTab === 'sem_fatura') return !i.fromDb && i.status === currentTab;
          return i.status === currentTab;
        });

  if (!items.length) {
    $('tableBody').innerHTML = `<tr><td colspan="5" class="empty">Nenhum contato nesta aba.</td></tr>`;
    return;
  }

  const phoneUnitsMap = new Map();
  for (const it of items) {
    if (!it.telefone || !it.idCadastro || it.idCadastro === '-') continue;
    if (!phoneUnitsMap.has(it.telefone)) phoneUnitsMap.set(it.telefone, new Set());
    phoneUnitsMap.get(it.telefone).add(String(it.idCadastro).trim());
  }

  $('tableBody').innerHTML = items.map(item => {
    const qtdUnidadesTelefone = item.telefone && phoneUnitsMap.has(item.telefone)
      ? phoneUnitsMap.get(item.telefone).size
      : 1;

    const multiIdBadge = (item.idTotalOcorrencias && item.idTotalOcorrencias > 1)
      ? `<span style="background:rgba(245,158,11,0.18); color:#FCD34D; border:1px solid rgba(245,158,11,0.4); font-size:10px; font-weight:700; padding:1px 6px; border-radius:4px; margin-left:6px;">Unidade ${item.idOcorrencia}/${item.idTotalOcorrencias} • Mesmo ID</span>`
      : qtdUnidadesTelefone > 1
        ? `<span style="background:rgba(139,92,246,0.2); color:#DDD6FE; border:1px solid rgba(139,92,246,0.45); font-size:10px; font-weight:600; padding:1px 6px; border-radius:4px; margin-left:6px;">Multi-unidade (${qtdUnidadesTelefone} unidades)</span>`
        : '';

    let detalhe = '<span class="sub">Pronto para disparo</span>';
    let acoes = '';
    const admUrl = (item.idCadastro && item.idCadastro !== '-')
      ? `https://adm.nextfit.com.br/cliente/${item.idCadastro}/cliente-dashboard`
      : null;

    if (item.status === 'preparando') {
      detalhe = `<span class="sub">Buscando cadastro, link e multa (${item.dialogLabel || ''})...</span>`;
    } else if (item.status === 'na_fila') {
      detalhe = `
        <div>
          <span style="font-size:11px; color:#C4B5FD; font-weight:600;">${item.dialogLabel || ''}</span>
          ${item.linkPagamento ? ` • <a class="ok-text" href="${item.linkPagamento}" target="_blank">Link PIX ✓</a>` : ''}
        </div>
        <div class="sub">Multa: <strong>R$ ${item.valorMulta || '0,00'}</strong> • Canc.: <strong>${item.dataMulta || '—'}</strong></div>`;
      acoes = `<button class="btn-sm btn-retry" onclick="selectPreviewItem('${item.id}')">Prévia</button>`;
    } else if (item.status === 'processando') {
      detalhe = '<span class="ok-text">Disparando no ChatGuru...</span>';
    } else if (item.status === 'enviado') {
      const tagPago = item.pago
        ? ` <span style="background:rgba(16,185,129,0.18);color:#10B981;padding:2px 6px;border-radius:4px;font-weight:600;margin-left:6px;">Pago ✓</span>`
        : '';
      const tagRegua = item.disparosCount > 1
        ? ` <span class="sub" style="margin-left:6px;">(${item.disparosCount} disparos na régua)</span>`
        : '';
      detalhe = `<span class="ok-text">Cobrado (${item.dialogLabel || 'OK'})</span>${tagPago}${tagRegua}`;
      acoes = `
        <div class="actions-group">
          ${admUrl ? `<a class="btn-sm btn-retry" href="${admUrl}" target="_blank">Abrir ADM</a>` : ''}
          ${item.chatUrl ? `<a class="btn-sm btn-link" href="${item.chatUrl}" target="_blank">Abrir Chat</a>` : ''}
        </div>`;
    } else if (item.status === 'duplicado') {
      detalhe = `<span class="dup-text">${item.erro || 'Já enviado anteriormente'}</span>`;
      acoes = `
        <div class="actions-group">
          ${admUrl ? `<a class="btn-sm btn-retry" href="${admUrl}" target="_blank">Abrir ADM</a>` : ''}
          ${item.chatUrl ? `<a class="btn-sm btn-link" href="${item.chatUrl}" target="_blank">Abrir Chat</a>` : ''}
          ${!item.fromDb ? `<button class="btn-sm btn-retry" onclick="retryItem('${item.id}')">Reenviar mesmo assim</button>` : ''}
        </div>`;
    } else if (item.status === 'sem_fatura') {
      detalhe = `<span class="sub">${item.erro || 'Sem fatura em aberto no mês'}</span>`;
      acoes = admUrl ? `<a class="btn-sm btn-retry" href="${admUrl}" target="_blank">Abrir ADM</a>` : '';
    } else if (item.status === 'erro') {
      detalhe = `<span class="error-text">${item.erro || 'Falha no envio'}</span>`;
      acoes = `
        <div class="actions-group">
          ${admUrl ? `<a class="btn-sm btn-retry" href="${admUrl}" target="_blank">Abrir ADM</a>` : ''}
          ${!item.fromDb ? `<button class="btn-sm btn-retry" onclick="retryItem('${item.id}')">Tentar novamente</button>` : ''}
        </div>`;
    }

    return `
      <tr>
        <td>
          <strong>${item.nome}</strong>${multiIdBadge}
          <div class="sub">ID ${item.idCadastro || '-'}${item.statusPlanilha ? ` • ${item.statusPlanilha}` : ''} • ${item.nomeFantasia || item.sheetName || 'Banco'}</div>
        </td>
        <td class="mono">${item.telefone || item.telefoneRaw}</td>
        <td class="mono">R$ ${item.valor}</td>
        <td>${detalhe}</td>
        <td class="col-actions">${acoes}</td>
      </tr>`;
  }).join('');
}

function formatarTempoMedio(segundos) {
  if (!segundos || segundos <= 0) return '—';
  const mins = Math.round(segundos / 60);
  if (mins < 60) return `${mins} min`;
  const horas = Math.floor(mins / 60);
  const restoMins = mins % 60;
  if (horas < 24) return restoMins > 0 ? `${horas}h ${restoMins}m` : `${horas}h`;
  const dias = Math.floor(horas / 24);
  const restoHoras = horas % 24;
  return restoHoras > 0 ? `${dias}d ${restoHoras}h` : `${dias}d`;
}

function renderDashboard(data) {
  const k = data.kpis || {};
  const cobrados = k.total_clientes_cobrados ?? k.total_enviados ?? 0;
  const totalDisparos = k.total_enviados ?? cobrados;
  const recuperados = k.total_recuperados || 0;
  const taxaPag = cobrados > 0 ? ((recuperados / cobrados) * 100).toFixed(1) : '0.0';
  
  const batchSelect = $('dashboardBatchFilter');
  if (batchSelect && Array.isArray(data.batches)) {
    batchSelect.innerHTML = [
      `<option value="">Todos os lotes (${data.batches.length})</option>`,
      ...data.batches.map(b => {
        const label = `${b.batch_nome} • ${b.template_label} (${b.total_enviados})`;
        return `<option value="${escapeHtml(b.batch_id)}">${escapeHtml(label)}</option>`;
      })
    ].join('');
    batchSelect.value = currentBatchFilter;
  }

  $('kpiEnviados').textContent = cobrados;
  if ($('kpiDisparosSub')) {
    $('kpiDisparosSub').textContent = `${totalDisparos} disparos na régua`;
  }
  $('kpiValor').textContent = (k.valor_total_cobrado || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  $('kpiRecuperado').textContent = (k.valor_total_recuperado || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  $('kpiTaxaPagamento').textContent = `${taxaPag}% (${recuperados})`;
  $('kpiTempoMedio').textContent = formatarTempoMedio(k.tempo_medio_segundos);
  $('syncStatusText').textContent = `${k.pendentes_verificacao || 0} faturas aguardando verificação de pagamento.`;

  if (dailyChartInstance) dailyChartInstance.destroy();
  dailyChartInstance = new Chart($('dailyChart'), {
    type: 'bar',
    data: {
      labels: (data.daily || []).map(d => d.dia),
      datasets: [
        { label: 'Enviados', data: (data.daily || []).map(d => d.enviados), backgroundColor: '#7C3AED', borderRadius: 4 },
        { label: 'Pagos (Recuperados)', data: (data.daily || []).map(d => d.recuperados), backgroundColor: '#10B981', borderRadius: 4 },
        { label: 'Erros', data: (data.daily || []).map(d => d.erros), backgroundColor: '#EF4444', borderRadius: 4 }
      ]
    },
    options: {
      plugins: { legend: { labels: { color: '#9CA3AF' } } },
      scales: {
        x: { ticks: { color: '#9CA3AF' }, grid: { color: '#1F1F2E' } },
        y: { ticks: { color: '#9CA3AF' }, grid: { color: '#1F1F2E' } }
      }
    }
  });

  if (statusChartInstance) statusChartInstance.destroy();
  statusChartInstance = new Chart($('statusChart'), {
    type: 'doughnut',
    data: {
      labels: ['Recuperados (Pagos)', 'Cobrados (Em aberto)', 'Erros'],
      datasets: [{
        data: [recuperados, Math.max(0, cobrados - recuperados), k.total_erros || 0],
        backgroundColor: ['#10B981', '#7C3AED', '#EF4444'],
        borderWidth: 0
      }]
    },
    options: { plugins: { legend: { position: 'bottom', labels: { color: '#9CA3AF' } } } }
  });

  $('topErrorsList').innerHTML = (data.topErrors && data.topErrors.length)
    ? data.topErrors.map(e => `<li><span class="error-text">${e.motivo}</span><strong class="mono">${e.qtd}</strong></li>`).join('')
    : '<li class="sub">Nenhum erro registrado no banco.</li>';
}

$('dashboardBatchFilter').addEventListener('change', e => {
  currentBatchFilter = e.target.value;
  if (currentBatchFilter && currentPeriod !== 'all') {
    currentPeriod = 'all';
    document.querySelectorAll('.period-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.period === 'all');
    });
  }
  loadHistoryAndDashboard();
});

$('btnSyncPayments').addEventListener('click', async () => {
  const btn = $('btnSyncPayments');
  btn.disabled = true;
  btn.textContent = 'Verificando...';
  try {
    const res = await fetch('/api/dashboard/sync-payments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batchId: currentBatchFilter || null })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro ao verificar pagamentos.');
    alert(`Verificação concluída!\nVerificados: ${data.verificados}\nNovos pagos: ${data.novosPagos}\nRecuperados pós-disparo: ${data.novosRecuperados}`);
    await loadHistoryAndDashboard();
  } catch (err) {
    alert(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Verificar Pagamentos';
  }
});

window.approveSheet = async id => {
  const res = await fetch(`/api/queue/approve/${id}`, { method: 'POST' });
  const data = await res.json();
  if (!res.ok) alert(data.error || 'Erro ao aprovar planilha.');
};
window.discardSheet = async id => {
  if (confirm('Descartar esta planilha?')) await fetch(`/api/queue/discard/${id}`, { method: 'POST' });
};
window.retryItem = async id => { await fetch(`/api/queue/retry/${id}`, { method: 'POST' }); };

document.querySelectorAll('.tab').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    currentTab = btn.dataset.tab;

    $('tableView').classList.add('hidden');
    $('dashboardView').classList.add('hidden');
    $('cohortView').classList.add('hidden');

    if (currentTab === 'dashboard') {
      $('dashboardView').classList.remove('hidden');
      loadHistoryAndDashboard();
    } else if (currentTab === 'cohort') {
      $('cohortView').classList.remove('hidden');
      loadCohortData();
    } else {
      $('tableView').classList.remove('hidden');
      render();
    }
  });
});

document.querySelectorAll('.period-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.period-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    currentPeriod = btn.dataset.period;
    loadHistoryAndDashboard();
  });
});

$('fileInput').addEventListener('change', e => {
  const f = e.target.files[0];
  if (f) $('fileNameLabel').textContent = f.name;
});

$('filtroSelect').addEventListener('change', e => {
  const filtro = e.target.value;
  const sugerido = dialogCatalog.find(d => d.filtroSugerido === filtro);
  if (sugerido) {
    $('dialogoSelect').value = sugerido.id;
  }
});

let loadSourceMode = 'powerbi'; // 'powerbi' | 'file'

document.querySelectorAll('.source-tab').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.source-tab').forEach(b => {
      b.classList.remove('active');
      b.style.background = 'transparent';
      b.style.color = 'var(--text-muted)';
      b.style.borderColor = 'transparent';
    });
    btn.classList.add('active');
    btn.style.background = 'var(--purple-deep)';
    btn.style.color = 'var(--lilac-text)';
    btn.style.borderColor = 'var(--purple-main)';

    loadSourceMode = btn.dataset.source;
    const isFile = loadSourceMode === 'file';
    $('dropzone').classList.toggle('hidden', !isFile);
    $('btnSubmitLoad').textContent = isFile ? 'Carregar Planilha e Gerar Links' : 'Puxar do Power BI';
  });
});

$('uploadForm').addEventListener('submit', async e => {
  e.preventDefault();
  const btn = $('btnSubmitLoad');
  btn.disabled = true;

  try {
    if (loadSourceMode === 'powerbi') {
      btn.textContent = 'Consultando Power BI...';
      const res = await fetch('/api/powerbi/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filtro: $('filtroSelect').value,
          dataCancelamentoInicio: $('dataCancelamentoInicio').value || '',
          dataCancelamentoFim: $('dataCancelamentoFim').value || '',
          agenteId: $('agenteSelect').value,
          modoDialogo: $('dialogoSelect').value,
          dialogId: $('dialogoSelect').value,
          tag: $('tagInput').value,
          lote: $('loteInput').value || 0
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro ao puxar dados do Power BI');
      alert(`Power BI sincronizado: ${data.total} clientes enviados para preparação (de ${data.totalLidoBI} lidos no BI).`);
    } else {
      const file = $('fileInput').files[0];
      if (!file) throw new Error('Selecione uma planilha CSV ou XLSX antes de carregar.');

      btn.textContent = 'Carregando planilha...';
      const fd = new FormData();
      fd.append('file', file);
      fd.append('agenteId', $('agenteSelect').value);
      fd.append('tag', $('tagInput').value);
      fd.append('modoDialogo', $('dialogoSelect').value);
      fd.append('dialogId', $('dialogoSelect').value);
      fd.append('filtro', $('filtroSelect').value);
      fd.append('dataCancelamentoInicio', $('dataCancelamentoInicio').value || '');
      fd.append('dataCancelamentoFim', $('dataCancelamentoFim').value || '');
      fd.append('lote', $('loteInput').value || 0);

      const res = await fetch('/api/upload', { method: 'POST', body: fd });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro ao enviar planilha.');

      $('fileInput').value = '';
      $('fileNameLabel').textContent = 'Selecionar CSV ou XLSX';
    }
  } catch (err) {
    alert(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = loadSourceMode === 'file' ? 'Carregar Planilha e Gerar Links' : 'Puxar do Power BI';
  }
});

$('btnPause').addEventListener('click', () => {
  fetch(snapshot.status === 'paused' ? '/api/queue/resume' : '/api/queue/pause', { method: 'POST' });
});
$('btnCancel').addEventListener('click', () => {
  if (confirm('Cancelar todos os disparos pendentes na fila?')) fetch('/api/queue/cancel', { method: 'POST' });
});
$('btnClear').addEventListener('click', () => fetch('/api/queue/clear', { method: 'POST' }));

$('loginForm').addEventListener('submit', async e => {
  e.preventDefault();
  $('loginError').classList.add('hidden');
  $('btnSubmitLogin').disabled = true;

  const res = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: $('loginEmail').value,
      password: $('loginPassword').value,
      code: $('loginCode').value
    })
  });
  const data = await res.json();
  $('btnSubmitLogin').disabled = false;

  if (!res.ok) {
    $('loginError').textContent = data.error;
    $('loginError').classList.remove('hidden');
    return;
  }

  updateAuthUI(data.auth);
  $('loginPassword').value = '';
  $('loginCode').value = '';
});

$('btnLogout').addEventListener('click', async () => {
  await fetch('/api/auth/logout', { method: 'POST' });
  updateAuthUI({ connected: false });
});

let searchTimer;
$('globalSearch').addEventListener('input', e => {
  clearTimeout(searchTimer);
  const q = e.target.value.trim();
  if (!q) return $('searchResults').classList.add('hidden');

  searchTimer = setTimeout(async () => {
    const res = await fetch(`/api/search?q=${encodeURIComponent(q)}`);
    const data = await res.json();
    const box = $('searchResults');
    const rows = [
      ...data.session.map(i => ({
        nome: i.nome, tel: i.telefone, status: i.status.toUpperCase(),
        info: i.erro || i.dialogLabel || 'Sessão atual', url: i.chatUrl
      })),
      ...data.history.map(h => ({
        nome: h.nome, tel: h.telefone, status: (h.status || 'ENVIADO').toUpperCase(),
        info: `${h.erro || 'Enviado'} • ${new Date(h.enviado_em).toLocaleString('pt-BR')}`,
        url: h.chat_id ? `https://s22.chatguru.app/chats#${h.chat_id}` : null
      }))
    ];

    box.innerHTML = rows.length
      ? rows.map(r => `
          <div class="search-item">
            <div>
              <strong>${r.nome}</strong> <span class="mono sub">${r.tel}</span>
              <div class="sub">${r.status} • ${r.info}</div>
            </div>
            ${r.url ? `<a class="btn-sm btn-link" href="${r.url}" target="_blank">Chat</a>` : ''}
          </div>`).join('')
      : '<div class="search-item">Nenhum registro encontrado.</div>';
    box.classList.remove('hidden');
  }, 300);
});

async function refreshPbiStatus() {
  const res = await fetch('/api/powerbi/status');
  const data = await res.json();
  const pill = $('pbiPill');
  const text = $('pbiText');
  const box = $('pbiDeviceBox');

  if (data.authenticated) {
    pill.classList.add('connected');
    text.textContent = `BI: ${data.userEmail || 'Conectado'}`;
    box.classList.add('hidden');
  } else {
    pill.classList.remove('connected');
    text.textContent = 'Conectar Power BI';
    if (data.pendingDeviceCode) {
      $('pbiVerifyLink').href = data.pendingDeviceCode.verificationUri;
      $('pbiUserCode').textContent = data.pendingDeviceCode.userCode;
      box.classList.remove('hidden');
    } else {
      box.classList.add('hidden');
    }
  }
}

$('pbiPill').addEventListener('click', async () => {
  const res = await fetch('/api/powerbi/status');
  const data = await res.json();
  if (data.authenticated) {
    if (confirm(`Deseja desconectar a conta Power BI (${data.userEmail})?`)) {
      await fetch('/api/powerbi/logout', { method: 'POST' });
      await refreshPbiStatus();
    }
    return;
  }

  const startRes = await fetch('/api/powerbi/device-login', { method: 'POST' });
  const startData = await startRes.json();
  if (!startRes.ok) return alert(startData.error || 'Erro ao iniciar login Power BI');

  $('pbiVerifyLink').href = startData.verificationUri;
  $('pbiUserCode').textContent = startData.userCode;
  $('pbiDeviceBox').classList.remove('hidden');

  const poll = setInterval(async () => {
    const st = await (await fetch('/api/powerbi/status')).json();
    if (st.authenticated || !st.pendingDeviceCode) {
      clearInterval(poll);
      await refreshPbiStatus();
    }
  }, 3000);
});

document.addEventListener('click', e => {
  if (!e.target.closest('.search-box')) $('searchResults').classList.add('hidden');
});

init();