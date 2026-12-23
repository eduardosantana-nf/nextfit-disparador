const $ = id => document.getElementById(id);

let currentSection = 'operacao';
let currentTab = 'na_fila';
let snapshot = { status: 'idle', items: [], counts: {}, sheets: [], activeSheet: null, countdown: 0 };
let dbHistory = [];
let dailyChartInstance = null;
let statusChartInstance = null;

let dialogCatalog = [];
let dialogCategoryFilter = 'todos';
let selectedPreviewItemId = null;

let cohortChartInstance = null;
let selectedCohortId = null;
let cohortListCache = [];

let currentPeriod = 'all';
let currentBatchFilter = '';

let hourlyChartInstance = null;
let dailyPaymentsChartInstance = null;
let heatmapMetricMode = 'qtd'; // 'qtd' | 'valor'
let lastDashboardDataCache = null;

const DEFAULT_COST_CONFIG = {
  utilityMetaUsd: 0.0068,
  marketingMetaUsd: 0.0625,
  gupshupFeeUsd: 0.0010,
  taxPct: 0,
  usdBrl: 5.50,
  autoUsdBrl: true
};

let currentCostConfig = { ...DEFAULT_COST_CONFIG, updatedBy: null, updatedAt: null };
let currentUsdRateInfo = null;

function parseDecimalInput(raw, fallback, allowZero = true) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return fallback;
  const n = parseFloat(String(raw).trim().replace(',', '.'));
  if (!Number.isFinite(n)) return fallback;
  return allowZero ? (n >= 0 ? n : fallback) : (n > 0 ? n : fallback);
}

function getCostConfig() {
  return currentCostConfig;
}

function fillCostConfigInputs() {
  const cfg = getCostConfig();
  const isAuto = cfg.autoUsdBrl !== false;

  if ($('costUtilityMetaUsd')) $('costUtilityMetaUsd').value = Number(cfg.utilityMetaUsd).toFixed(4);
  if ($('costMarketingMetaUsd')) $('costMarketingMetaUsd').value = Number(cfg.marketingMetaUsd).toFixed(4);
  if ($('costGupshupFeeUsd')) $('costGupshupFeeUsd').value = Number(cfg.gupshupFeeUsd).toFixed(4);
  if ($('costTaxPct')) $('costTaxPct').value = String(cfg.taxPct);
  if ($('costAutoUsdBrl')) $('costAutoUsdBrl').checked = isAuto;
  if ($('costUsdBrl')) {
    $('costUsdBrl').disabled = isAuto;
    const rateToShow = isAuto && Number(currentUsdRateInfo?.rate) > 0
      ? Number(currentUsdRateInfo.rate)
      : Number(cfg.usdBrl);
    $('costUsdBrl').value = rateToShow.toFixed(4);
  }

  if ($('costConfigMeta')) {
    const fxTxt = currentUsdRateInfo?.rate
      ? `Câmbio atual: R$ ${Number(currentUsdRateInfo.rate).toFixed(4).replace('.', ',')} (${currentUsdRateInfo.source}${currentUsdRateInfo.updatedAt ? ` • ${formatarDataHoraBR(currentUsdRateInfo.updatedAt)}` : ''}). `
      : '';
    const updTxt = cfg.updatedAt
      ? `Tarifas salvas por ${cfg.updatedBy || 'operador'} em ${formatarDataHoraBR(cfg.updatedAt)}.`
      : 'Usando tarifas padrão de referência.';
    $('costConfigMeta').textContent = `${fxTxt}${updTxt}`;
  }
}

$('costAutoUsdBrl')?.addEventListener('change', e => {
  if ($('costUsdBrl')) {
    $('costUsdBrl').disabled = e.target.checked;
  }
});

function calcularCustosDisparos(data) {
  const cfg = getCostConfig();
  const cb = data?.costBreakdown || {
    total_disparos: Number(data?.kpis?.total_enviados || 0),
    disparos_utility: Number(data?.kpis?.total_enviados || 0),
    disparos_marketing: 0
  };

  const utilityCount = Number(cb.disparos_utility || 0);
  const marketingCount = Number(cb.disparos_marketing || 0);
  const totalCount = utilityCount + marketingCount;

  const utilityUnitUsd = cfg.utilityMetaUsd + cfg.gupshupFeeUsd;
  const marketingUnitUsd = cfg.marketingMetaUsd + cfg.gupshupFeeUsd;

  const costUtilityUsd = utilityCount * utilityUnitUsd;
  const costMarketingUsd = marketingCount * marketingUnitUsd;
  const taxMult = 1 + (cfg.taxPct / 100);

  const fx = data?.usdRate || currentUsdRateInfo;
  const isAuto = cfg.autoUsdBrl !== false;
  const effectiveUsdBrl = (isAuto && Number(fx?.rate) > 0)
    ? Number(fx.rate)
    : Number(cfg.usdBrl || DEFAULT_COST_CONFIG.usdBrl);

  const totalUsd = (costUtilityUsd + costMarketingUsd) * taxMult;
  const costUtilityBrl = costUtilityUsd * taxMult * effectiveUsdBrl;
  const costMarketingBrl = costMarketingUsd * taxMult * effectiveUsdBrl;
  const totalBrl = totalUsd * effectiveUsdBrl;

  const recoveredBrl = Number(data?.kpis?.valor_total_recuperado || 0);
  const recuperadosCount = Number(data?.kpis?.total_recuperados || 0);
  const roiMultiple = totalBrl > 0 ? recoveredBrl / totalBrl : 0;
  const costPctOfRecovered = recoveredBrl > 0 ? (totalBrl / recoveredBrl) * 100 : 0;
  const cpaBrl = recuperadosCount > 0 ? totalBrl / recuperadosCount : 0;

  return {
    cfg,
    utilityCount,
    marketingCount,
    totalCount,
    utilityUnitUsd,
    marketingUnitUsd,
    costUtilityUsd,
    costMarketingUsd,
    totalUsd,
    costUtilityBrl,
    costMarketingBrl,
    totalBrl,
    recoveredBrl,
    recuperadosCount,
    roiMultiple,
    costPctOfRecovered,
    cpaBrl,
    effectiveUsdBrl,
    rateSource: fx?.source || (isAuto ? 'Fallback banco' : 'Manual'),
    isLiveRate: Boolean(isAuto && fx?.isLive)
  };
}

function renderCostCards(data) {
  if (!$('kpiCustoTotalBrl')) return;
  const c = calcularCustosDisparos(data);
  const fmtBRL = v => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  const fmtUSD = v => `US$ ${v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  $('kpiCustoTotalBrl').textContent = fmtBRL(c.totalBrl);
  const rateLabel = c.isLiveRate
    ? `tempo real • ${c.rateSource}`
    : c.rateSource.toLowerCase();
  $('kpiCustoTotalSub').textContent =
    `${fmtUSD(c.totalUsd)} • ${c.totalCount} disparos • USD R$ ${c.effectiveUsdBrl.toFixed(2).replace('.', ',')} (${rateLabel})`;

  $('kpiCustoBreakdown').textContent = `${c.utilityCount} Utility • ${c.marketingCount} Mkt`;
  $('kpiCustoBreakdownSub').textContent = `Utility: ${fmtBRL(c.costUtilityBrl)} • Marketing: ${fmtBRL(c.costMarketingBrl)}`;

  if (c.totalBrl > 0 && c.recoveredBrl > 0) {
    $('kpiCustoRoi').textContent = `${c.roiMultiple.toFixed(1).replace('.', ',')}x`;
    $('kpiCustoRoiSub').textContent = `Custo: ${c.costPctOfRecovered.toFixed(2).replace('.', ',')}% do recuperado • ${fmtBRL(c.cpaBrl)}/pago`;
  } else if (c.totalBrl > 0) {
    $('kpiCustoRoi').textContent = '0x';
    $('kpiCustoRoiSub').textContent = 'Nenhum pagamento confirmado no período';
  } else {
    $('kpiCustoRoi').textContent = '—';
    $('kpiCustoRoiSub').textContent = 'Sem disparos no período filtrado';
  }
}

$('btnToggleCostConfig')?.addEventListener('click', () => {
  const banner = $('costConfigBanner');
  if (!banner) return;
  const opening = banner.classList.contains('hidden');
  banner.classList.toggle('hidden');
  if (opening) fillCostConfigInputs();
});

$('btnSaveCostConfig')?.addEventListener('click', async () => {
  const btn = $('btnSaveCostConfig');
  btn.disabled = true;
  btn.textContent = 'Salvando...';

  try {
    const isAuto = Boolean($('costAutoUsdBrl')?.checked);
    const payload = {
      utilityMetaUsd: parseDecimalInput($('costUtilityMetaUsd').value, currentCostConfig.utilityMetaUsd),
      marketingMetaUsd: parseDecimalInput($('costMarketingMetaUsd').value, currentCostConfig.marketingMetaUsd),
      gupshupFeeUsd: parseDecimalInput($('costGupshupFeeUsd').value, currentCostConfig.gupshupFeeUsd),
      taxPct: parseDecimalInput($('costTaxPct').value, currentCostConfig.taxPct),
      autoUsdBrl: isAuto,
      usdBrl: isAuto
        ? currentCostConfig.usdBrl
        : parseDecimalInput($('costUsdBrl').value, currentCostConfig.usdBrl, false)
    };

    const res = await fetch('/api/dashboard/cost-config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro ao salvar tarifas no banco.');

    currentCostConfig = { ...DEFAULT_COST_CONFIG, ...data.costConfig };
    currentUsdRateInfo = data.usdRate || null;
    localStorage.removeItem('nf_dispatch_cost_config');
    fillCostConfigInputs();
    if (lastDashboardDataCache) {
      lastDashboardDataCache.costConfig = currentCostConfig;
      lastDashboardDataCache.usdRate = currentUsdRateInfo;
      renderCostCards(lastDashboardDataCache);
    }
    $('costConfigBanner')?.classList.add('hidden');
    showToast('Tarifas salvas no banco para toda a equipe!', 'success', 3500);
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Salvar tarifas';
  }
});

$('btnResetCostConfig')?.addEventListener('click', async () => {
  const btn = $('btnResetCostConfig');
  btn.disabled = true;

  try {
    const res = await fetch('/api/dashboard/cost-config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reset: true })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro ao restaurar tarifas.');

    currentCostConfig = { ...DEFAULT_COST_CONFIG, ...data.costConfig };
    currentUsdRateInfo = data.usdRate || null;
    localStorage.removeItem('nf_dispatch_cost_config');
    fillCostConfigInputs();
    if (lastDashboardDataCache) {
      lastDashboardDataCache.costConfig = currentCostConfig;
      lastDashboardDataCache.usdRate = currentUsdRateInfo;
      renderCostCards(lastDashboardDataCache);
    }
    showToast('Tarifas restauradas para o padrão no banco.', 'info', 3000);
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
});

function getCurrentMonthSP() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).slice(0, 7);
}

let currentMonthFilter = getCurrentMonthSP(); // Ex: "2026-12" ou "" para Todos

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/* ============================================================================
   NOTIFICAÇÕES TOAST E MODAIS CUSTOMIZADOS (SEM POP-UPS DO NAVEGADOR)
   ============================================================================ */

function showToast(message, type = 'info', duration = 4500) {
  const container = $('toastContainer');
  if (!container) return;

  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.innerHTML = `
    <div style="white-space:pre-line;">${escapeHtml(message)}</div>
    <button type="button" class="toast-close" aria-label="Fechar">&times;</button>
  `;

  const dismiss = () => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateX(16px)';
    setTimeout(() => toast.remove(), 200);
  };

  toast.querySelector('.toast-close').addEventListener('click', dismiss);
  container.appendChild(toast);
  if (duration > 0) setTimeout(dismiss, duration);
}

function showConfirmModal({ title = 'Confirmar Ação', message = '', confirmText = 'Confirmar', danger = false } = {}) {
  return new Promise(resolve => {
    const modal = $('confirmModal');
    const btnOk = $('btnConfirmOk');
    const btnCancel = $('btnConfirmCancel');
    const btnClose = $('btnCloseConfirmModal');

    $('confirmModalTitle').textContent = title;
    $('confirmModalMessage').textContent = message;
    btnOk.textContent = confirmText;
    btnOk.className = danger ? 'btn-danger' : 'btn-primary';
    btnOk.style.width = 'auto';
    btnOk.style.padding = '8px 18px';

    const cleanup = result => {
      modal.classList.add('hidden');
      btnOk.onclick = null;
      btnCancel.onclick = null;
      btnClose.onclick = null;
      resolve(result);
    };

    btnOk.onclick = () => cleanup(true);
    btnCancel.onclick = () => cleanup(false);
    btnClose.onclick = () => cleanup(false);
    modal.classList.remove('hidden');
  });
}

function showTemplateModal(currentText, defaultText) {
  return new Promise(resolve => {
    const modal = $('editTemplateModal');
    const textarea = $('editTplTextarea');
    const btnSave = $('btnSaveEditTpl');
    const btnCancel = $('btnCancelEditTpl');
    const btnClose = $('btnCloseEditTplModal');
    const btnReset = $('btnResetEditTpl');

    textarea.value = currentText;

    const varBtns = modal.querySelectorAll('.tpl-var-btn');
    varBtns.forEach(b => {
      b.onclick = () => {
        const token = b.dataset.var || '';
        const start = textarea.selectionStart || textarea.value.length;
        const end = textarea.selectionEnd || textarea.value.length;
        textarea.value = textarea.value.slice(0, start) + token + textarea.value.slice(end);
        textarea.focus();
        textarea.setSelectionRange(start + token.length, start + token.length);
      };
    });

    btnReset.onclick = () => {
      textarea.value = defaultText;
    };

    const cleanup = result => {
      modal.classList.add('hidden');
      btnSave.onclick = null;
      btnCancel.onclick = null;
      btnClose.onclick = null;
      btnReset.onclick = null;
      resolve(result);
    };

    btnSave.onclick = () => cleanup(textarea.value);
    btnCancel.onclick = () => cleanup(null);
    btnClose.onclick = () => cleanup(null);
    modal.classList.remove('hidden');
    textarea.focus();
  });
}

/* ============================================================================
   NAVEGAÇÃO ENTRE WORKSPACES & FILTRO GLOBAL DE MÊS
   ============================================================================ */

function formatMonthLabel(ym) {
  if (!ym) return 'Todos os meses';
  const [y, m] = ym.split('-');
  const meses = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
  return `${meses[Number(m) - 1] || m}/${y}`;
}

function syncMonthUi() {
  const inp = $('globalMonthFilter');
  const btnAll = $('btnAllMonths');
  if (inp) inp.value = currentMonthFilter || '';
  if (btnAll) btnAll.classList.toggle('active', !currentMonthFilter);

  const label = formatMonthLabel(currentMonthFilter);
  if ($('dashScopeLabel')) $('dashScopeLabel').textContent = label.toUpperCase();
  if ($('dashboardPeriodSubtitle')) {
    $('dashboardPeriodSubtitle').textContent = currentMonthFilter
      ? `Exibindo métricas e disparos referentes a ${label}.`
      : 'Exibindo histórico consolidado de todos os meses.';
  }
}

async function applyGlobalMonthChange(newMonth) {
  currentMonthFilter = newMonth;
  currentBatchFilter = '';
  syncMonthUi();

  await loadHistoryAndDashboard();
  if (currentSection === 'cohort') await loadCohortData();
}

document.querySelectorAll('.nav-item').forEach(btn => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.section;
    if (!target || target === currentSection) return;

    document.querySelectorAll('.nav-item').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    currentSection = target;

    document.querySelectorAll('.workspace').forEach(w => w.classList.add('hidden'));
    const sectionEl = $(`section-${target}`);
    if (sectionEl) sectionEl.classList.remove('hidden');

    if (target === 'dashboard') {
      loadHistoryAndDashboard();
    } else if (target === 'cohort') {
      loadCohortData();
    } else if (target === 'coaching') {
      loadCoachingState();
    } else {
      render();
    }
  });
});

$('globalMonthFilter').addEventListener('change', e => {
  applyGlobalMonthChange(e.target.value || '');
});

$('btnAllMonths').addEventListener('click', () => {
  if (!currentMonthFilter) {
    applyGlobalMonthChange(getCurrentMonthSP());
  } else {
    applyGlobalMonthChange('');
  }
});

/* ============================================================================
   COHORT (ANÁLISE POR LOTE)
   ============================================================================ */

function cohortCellHtml(count, total) {
  if (!total || !count) return `<span class="sub">0</span>`;
  const pct = Math.min(100, Math.round((count / total) * 100));
  return `
    <div class="cohort-bar-cell">
      <div><strong>${count}</strong> <span class="sub">(${pct}%)</span></div>
      <div class="cohort-bar-track"><div class="cohort-bar-fill" style="width:${pct}%;"></div></div>
    </div>`;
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
    const fatiaTxt = formatarFatiaPrevisao(c);
    const totalEleg = Number(c.total_elegiveis || 0);
    const texto = `${c.cohort_nome || ''} ${c.template_label || ''} ${c.filtro || ''} ${fatiaTxt} ${dataFmt}`.toLowerCase();
    return texto.includes(termo);
  });

  if ($('cohortCountLabel')) {
    $('cohortCountLabel').textContent = filtrados.length === cohortListCache.length
      ? `${cohortListCache.length} lotes`
      : `${filtrados.length} de ${cohortListCache.length} lotes`;
  }

  if (!filtrados.length) {
    $('cohortTableBody').innerHTML = `<tr><td colspan="10" class="empty">Nenhum lote encontrado em ${escapeHtml(formatMonthLabel(currentMonthFilter))}.</td></tr>`;
    return;
  }

  $('cohortTableBody').innerHTML = filtrados.map(c => {
    const disp = c.disparados || 0;
    const pagos = c.total_pagos || 0;
    const pctTotal = disp > 0 ? ((pagos / disp) * 100).toFixed(1) : '0.0';
    const dataFmt = c.iniciado_em ? new Date(c.iniciado_em).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : '—';
    const isSelected = c.cohort_id === selectedCohortId;
    const fatiaTxt = formatarFatiaPrevisao(c);
    const totalEleg = Number(c.total_elegiveis || 0);
    const coberturaTxt = totalEleg > 0
      ? `${disp}/${totalEleg} atingidos (${Math.round((disp / totalEleg) * 100)}%)`
      : '';
    const fatiaHtml = (fatiaTxt || coberturaTxt)
      ? `<div class="sub" style="color:#C4B5FD; margin-top:2px;">${escapeHtml([fatiaTxt, coberturaTxt].filter(Boolean).join(' • '))}</div>`
      : '';

    return `
      <tr class="cohort-row ${isSelected ? 'active' : ''}" onclick="openCohortDetail('${c.cohort_id}')">
        <td>
          <strong>${escapeHtml(c.cohort_nome)}</strong>
          <div class="sub">${dataFmt}${c.filtro && c.filtro !== '—' ? ` • ${escapeHtml(c.filtro)}` : ''}</div>
          ${fatiaHtml}
        </td>
        <td style="font-size:12px; color:#DDD6FE;">${escapeHtml(c.template_label)}</td>
        <td class="mono"><strong>${disp}</strong></td>
        <td class="mono">${cohortCellHtml(c.d0, disp)}</td>
        <td class="mono">${cohortCellHtml(c.d1_3, disp)}</td>
        <td class="mono">${cohortCellHtml(c.d4_7, disp)}</td>
        <td class="mono">${cohortCellHtml(c.d8_14, disp)}</td>
        <td class="mono">${cohortCellHtml(c.d15_30, disp)}</td>
        <td class="mono" style="color:#34D399;"><strong>${pagos}/${disp} (${pctTotal}%)</strong></td>
        <td class="mono" style="color:#34D399;">${(c.valor_recuperado || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</td>
      </tr>`;
  }).join('');
}

async function loadCohortData() {
  try {
    const qs = currentMonthFilter ? `?month=${encodeURIComponent(currentMonthFilter)}` : '';
    const res = await fetch(`/api/cohort${qs}`);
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
      $('cohortTableBody').innerHTML = `<tr><td colspan="10" class="empty">Nenhum lote disparado em ${escapeHtml(formatMonthLabel(currentMonthFilter))}.</td></tr>`;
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
  $('cohortTableWrap').style.maxHeight = cohortTableExpanded ? '640px' : '310px';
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

  const fatiaMeta = meta ? formatarFatiaPrevisao(meta) : '';
  const totalElegMeta = Number(meta?.total_elegiveis || 0);
  const coberturaMeta = totalElegMeta > 0
    ? ` • Fatia atingida: ${meta.disparados}/${totalElegMeta} (${Math.round((meta.disparados / totalElegMeta) * 100)}%)`
    : '';
  const fatiaSubTxt = fatiaMeta ? ` • ${fatiaMeta}${coberturaMeta}` : coberturaMeta;

  $('cohortDetailSub').textContent = meta
    ? `${diasDecorridosTxt}${fatiaSubTxt} • ${meta.total_pagos} pagos de ${meta.disparados} disparados • Cobrado: ${(meta.valor_cobrado || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })} • Recuperado: ${(meta.valor_recuperado || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}`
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
          tension: 0.25,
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
      ? `<span style="background:rgba(16,185,129,0.18); color:#34D399; padding:2px 7px; border-radius:4px; font-weight:600; font-size:11px;">Pago ✓</span>`
      : `<span class="sub">Em aberto</span>`;
    const tempoTxt = it.recuperado
      ? (it.dia_pagamento === 0 ? 'No mesmo dia (D0)' : `D+${it.dia_pagamento} (${it.dia_pagamento}d)`)
      : '—';
      
    const prevFmt = it.data_previsao_cancelamento
      ? formatarDataISOParaBR(it.data_previsao_cancelamento, true)
      : '—';

    return `
      <tr>
        <td>
          <strong>${escapeHtml(it.nome)}</strong>
          <div class="sub">ID ${escapeHtml(it.id_cadastro || '-')}${it.nome_fantasia ? ` • ${escapeHtml(it.nome_fantasia)}` : ''}</div>
        </td>
        <td class="mono">${escapeHtml(it.telefone)}</td>
        <td class="mono" style="font-size:12px;">${escapeHtml(prevFmt)}</td>
        <td class="mono">R$ ${escapeHtml(it.valor || '0,00')}</td>
        <td>${statusBadge}</td>
        <td class="mono" style="font-size:12px;">${tempoTxt}</td>
      </tr>`;
  }).join('');
};

/* ============================================================================
   PROGRESSO DE SINCRONIZAÇÃO (PAGAMENTOS & TAGS)
   ============================================================================ */

let syncHideTimer = null;

function updateSyncProgressBars(p) {
  const boxes = [
    { box: $('syncProgressBox'), label: $('syncProgressLabel'), pct: $('syncProgressPct'), fill: $('syncProgressFill') },
    { box: $('cohortSyncProgressBox'), label: $('cohortSyncProgressLabel'), pct: $('cohortSyncProgressPct'), fill: $('cohortSyncProgressFill') }
  ];

  if (p.running && syncHideTimer) {
    clearTimeout(syncHideTimer);
    syncHideTimer = null;
  }

  for (const item of boxes) {
    if (!item.box) continue;
    if (p.running) {
      item.box.classList.remove('hidden');
      item.fill.style.width = `${p.percent || 0}%`;
      item.pct.textContent = `${p.percent || 0}%`;

      if (p.mode === 'tags') {
        item.label.textContent = p.total > 0
          ? `Aplicando tags no ChatGuru: ${p.current} de ${p.total} contatos... (${p.pagosAtualizados || 0} Pago • ${p.inadimplentesAtualizados || 0} Inadimplente)`
          : 'Preparando contatos para sincronizar tags...';
      } else if (p.mode === 'recalibrate') {
        item.label.textContent = p.total > 0
          ? `Recalibrando horários reais: ${p.current} de ${p.total} pagamentos... (${p.novosPagos || 0} atualizados)`
          : 'Consultando horário real das transações na Next Fit...';
      } else {
        item.label.textContent = p.total > 0
          ? `Verificando ${p.current} de ${p.total} faturas em aberto... (${p.novosRecuperados || 0} pagas)`
          : 'Consultando faturas em aberto na Next Fit...';
      }
    } else {
      item.fill.style.width = '100%';
      item.pct.textContent = '100%';
      item.label.textContent = p.mode === 'recalibrate'
        ? 'Recalibração concluída!'
        : p.mode === 'tags'
          ? 'Tags sincronizadas!'
          : 'Verificação concluída!';
    }
  }

  if (!p.running) {
    syncHideTimer = setTimeout(() => {
      for (const item of boxes) {
        if (item.box) item.box.classList.add('hidden');
      }
      syncHideTimer = null;
    }, 1400);
  }
}

let syncPollTimer = null;
let lastSyncFinishedAt = 0;

function setSyncButtonsDisabled(disabled) {
  const b1 = $('btnSyncPayments');
  const b2 = $('btnSyncCohortBatch');
  const b3 = $('btnSyncTagsRetroactive');
  const b4 = $('btnRecalibrateTimes');

  if (b1) {
    b1.disabled = disabled;
    b1.textContent = disabled ? 'Verificando...' : 'Verificar Pagamentos';
  }
  if (b2) {
    b2.disabled = disabled;
    b2.textContent = disabled ? 'Verificando lote...' : 'Verificar Pagamentos deste Lote';
  }
  if (b3) {
    b3.disabled = disabled;
    b3.textContent = disabled ? 'Sincronizando...' : 'Sincronizar Tags';
  }
  if (b4) {
    b4.disabled = disabled;
    b4.textContent = disabled ? 'Recalibrando...' : 'Recalibrar Horários';
  }
}

async function handleSyncFinished(p) {
  if (p.finishedAt && p.finishedAt === lastSyncFinishedAt) return;
  if (p.finishedAt) lastSyncFinishedAt = p.finishedAt;

  setSyncButtonsDisabled(false);
  updateSyncProgressBars({ running: false, mode: p.mode });

  if (p.mode === 'tags') {
    showToast(
      `Tags atualizadas! Processados: ${p.total} • Pago: ${p.pagosAtualizados} • Inadimplente: ${p.inadimplentesAtualizados}`,
      'success',
      6000
    );
  } else if (p.mode === 'recalibrate') {
    showToast(
      `Horários recalibrados! ${p.novosPagos} pagamentos atualizados com a hora exata da transação.`,
      'success',
      6000
    );
    await loadHistoryAndDashboard();
    if (currentSection === 'cohort') await loadCohortData();
  } else {
    showToast(
      `Verificação concluída: ${p.current} faturas checadas • ${p.novosPagos} novos pagos • ${p.novosRecuperados} recuperados.`,
      'success',
      6000
    );
    await loadHistoryAndDashboard();
    if (currentSection === 'cohort') await loadCohortData();
  }
}

function formatarDataISOParaBR(iso, withYear = false) {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return '';
  const [y, m, d] = iso.split('-');
  return withYear ? `${d}/${m}/${y}` : `${d}/${m}`;
}

function formatarFatiaPrevisao(obj) {
  if (!obj) return '';
  const ini = obj.data_prev_inicio || obj.dataPrevInicio || '';
  const fim = obj.data_prev_fim || obj.dataPrevFim || '';

  if (ini && fim) {
    return ini === fim
      ? `Prev. canc.: ${formatarDataISOParaBR(ini, true)}`
      : `Prev. canc.: ${formatarDataISOParaBR(ini)} a ${formatarDataISOParaBR(fim, true)}`;
  }
  if (ini) return `Prev. canc.: ≥ ${formatarDataISOParaBR(ini, true)}`;
  if (fim) return `Prev. canc.: ≤ ${formatarDataISOParaBR(fim, true)}`;

  const pMin = obj.prev_canc_min || '';
  const pMax = obj.prev_canc_max || '';
  if (pMin && pMax) {
    return pMin === pMax
      ? `Prev. canc.: ${formatarDataISOParaBR(pMin, true)}`
      : `Prev. canc.: ${formatarDataISOParaBR(pMin)} a ${formatarDataISOParaBR(pMax, true)}`;
  }
  return '';
}

function formatarDataHoraSegBR(iso) {
  if (!iso) return '—';
  const br = getTimeParts(iso, 'America/Sao_Paulo');
  return `${br.day}/${br.month}/${br.year} às ${br.hour}:${br.minute}:${br.second}`;
}

function startSyncPolling() {
  if (syncPollTimer) return;
  setSyncButtonsDisabled(true);

  const poll = async () => {
    try {
      const res = await fetch('/api/dashboard/sync-status');
      if (!res.ok) return;
      const st = await res.json();

      if (st.running) {
        updateSyncProgressBars(st);
        syncPollTimer = setTimeout(poll, 800);
      } else {
        syncPollTimer = null;
        await handleSyncFinished(st);
      }
    } catch {
      syncPollTimer = setTimeout(poll, 1500);
    }
  };

  syncPollTimer = setTimeout(poll, 600);
}

$('btnSyncTagsRetroactive').addEventListener('click', async () => {
  const ok = await showConfirmModal({
    title: 'Sincronizar Tags no ChatGuru',
    message: 'Deseja aplicar as tags invisíveis no ChatGuru para todos os contatos já disparados (Pagos e Inadimplentes)?',
    confirmText: 'Sincronizar Agora'
  });
  if (!ok) return;

  setSyncButtonsDisabled(true);
  updateSyncProgressBars({ running: true, mode: 'tags', current: 0, total: 0, percent: 2 });
  try {
    const res = await fetch('/api/chatguru/sync-tags-retroactive', { method: 'POST' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro ao sincronizar tags.');
    if (!data.started) {
      setSyncButtonsDisabled(false);
      updateSyncProgressBars({ running: false });
      return showToast('Nenhum contato pendente para sincronizar tags.', 'info');
    }
    startSyncPolling();
  } catch (err) {
    setSyncButtonsDisabled(false);
    updateSyncProgressBars({ running: false });
    showToast(err.message, 'error');
  }
});

$('btnRecalibrateTimes')?.addEventListener('click', async () => {
  setSyncButtonsDisabled(true);
  updateSyncProgressBars({ running: true, mode: 'recalibrate', current: 0, total: 0, percent: 2 });
  try {
    const res = await fetch('/api/dashboard/recalibrate-times', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ month: currentMonthFilter || null })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro ao recalibrar horários.');
    if (!data.started) {
      setSyncButtonsDisabled(false);
      updateSyncProgressBars({ running: false });
      return showToast('Todos os pagamentos já estão com o horário real calibrado.', 'info');
    }
    startSyncPolling();
  } catch (err) {
    setSyncButtonsDisabled(false);
    updateSyncProgressBars({ running: false });
    showToast(err.message, 'error');
  }
});

$('btnRefreshCohort').addEventListener('click', () => loadCohortData());

$('btnSyncCohortBatch').addEventListener('click', async () => {
  if (!selectedCohortId) return;
  setSyncButtonsDisabled(true);
  updateSyncProgressBars({ running: true, current: 0, total: 0, percent: 2, novosRecuperados: 0 });
  try {
    const res = await fetch('/api/dashboard/sync-payments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batchId: selectedCohortId })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro ao verificar lote.');
    if (!data.started) {
      setSyncButtonsDisabled(false);
      updateSyncProgressBars({ running: false });
      return showToast('Nenhuma fatura em aberto pendente neste lote.', 'info');
    }
    startSyncPolling();
  } catch (err) {
    setSyncButtonsDisabled(false);
    updateSyncProgressBars({ running: false });
    showToast(err.message, 'error');
  }
});

/* ============================================================================
   CATÁLOGO DE DIÁLOGOS & INICIALIZAÇÃO
   ============================================================================ */

function formatarMensagemPreview(dialogId, item) {
  const dlg = dialogCatalog.find(d => d.id === dialogId);
  const metaEl = $('previewSourceMeta');

  if (!dlg) {
    if (metaEl) metaEl.textContent = 'Diálogo não encontrado no catálogo.';
    return '<span class="sub">Diálogo não encontrado. Abra <strong>+ Diálogos</strong> para cadastrá-lo.</span>';
  }

  const rawTpl = String(dlg.previewTemplate || '').trim();
  if (!rawTpl) {
    if (metaEl) metaEl.textContent = 'Nenhum texto exato salvo no banco para este diálogo.';
    return '<span class="sub">Sem texto salvo para este template ainda. Clique em <strong>Editar texto</strong> ou em <strong>+ Diálogos → Puxar do último envio</strong>.</span>';
  }

  if (metaEl) {
    metaEl.textContent = dlg.hasSavedPreview
      ? 'Origem: texto exato salvo no banco (compartilhado com a equipe).'
      : 'Origem: texto padrão do código — clique em Editar texto ou + Diálogos para salvar o texto exato.';
  }

  const vars = {
    nome: item?.nome || 'Nome do Proprietário',
    valor: item?.valor || '0,00',
    dias_atraso: item?.diasAposVencimento || '14 dias',
    multa: item?.valorMulta || '0,00',
    data_cancelamento: item?.dataMulta || '—',
    link: item?.linkPagamento || '(gerando link PIX...)',
    Valor_da_fatura_em_aberto: item?.valor || '0,00',
    dias_apos_vencimento: item?.diasAposVencimento || '14 dias',
    valor_multa_retencao: item?.valorMulta || '0,00',
    data_cancelamento_automatico: item?.dataMulta || '—',
    link_pagamento_retencao: item?.linkPagamento || '(gerando link PIX...)'
  };

  const rendered = rawTpl.replace(/\{\{?([a-zA-Z0-9_]+)\}?\}/g, (match, k) =>
    Object.prototype.hasOwnProperty.call(vars, k) ? vars[k] : match
  );
  return escapeHtml(rendered).replace(/\*([^*]+)\*/g, '<strong>$1</strong>');
}

function renderDialogOptions() {
  const filtrados = dialogCategoryFilter === 'todos'
    ? dialogCatalog
    : dialogCatalog.filter(d => d.categoria === dialogCategoryFilter);

  const atual = $('dialogoSelect').value;
  $('dialogoSelect').innerHTML = filtrados
    .map(d => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.label)}</option>`)
    .join('');

  if (filtrados.some(d => d.id === atual)) {
    $('dialogoSelect').value = atual;
  }
}

document.querySelectorAll('.cat-pill').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.cat-pill').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    dialogCategoryFilter = btn.dataset.cat || 'todos';
    renderDialogOptions();
  });
});

let sseSource = null;

function disconnectSSE() {
  if (sseSource) {
    sseSource.close();
    sseSource = null;
  }
}

function connectSSE() {
  disconnectSSE();
  const evt = new EventSource('/api/events');
  sseSource = evt;

  evt.addEventListener('state', e => {
    snapshot = JSON.parse(e.data);
    render();
  });
  evt.addEventListener('schedule_updated', () => {
    loadScheduledDispatches();
  });
  evt.addEventListener('sync_progress', e => {
    const p = JSON.parse(e.data);
    if (p.running) {
      setSyncButtonsDisabled(true);
      updateSyncProgressBars(p);
    } else if (p.finishedAt) {
      if (syncPollTimer) {
        clearTimeout(syncPollTimer);
        syncPollTimer = null;
      }
      handleSyncFinished(p);
    }
  });
  evt.addEventListener('ai_progress', e => {
    const p = JSON.parse(e.data);
    const box = $('aiProgressBox');
    if (!box) return;
    if (p.running) {
      box.classList.remove('hidden');
      $('aiProgressLabel').textContent = p.step || 'Analisando conversas...';
      $('aiProgressPct').textContent = `${p.percent || 0}%`;
      $('aiProgressFill').style.width = `${p.percent || 0}%`;
    } else {
      box.classList.add('hidden');
    }
  });
}

async function init() {
  syncMonthUi();
  const res = await fetch('/api/config');
  const cfg = await res.json();

  $('agenteSelect').innerHTML = (cfg.agentes || [])
    .map(a => `<option value="${a.id}">${a.nome}</option>`)
    .join('');

  dialogCatalog = cfg.dialogos || [];
  renderDialogOptions();

  updateAuthUI(cfg.auth);
}

function updateAuthUI(auth) {
  if (auth && auth.connected) {
    $('loginGate').classList.add('hidden');
    $('appShell').classList.remove('hidden');
    $('authLabel').textContent = auth.userEmail;
    connectSSE();
    refreshPbiStatus();
    refreshCgWebStatus();
    loadHistoryAndDashboard();
    loadScheduledDispatches();

    // Se já houver verificação rodando no servidor ao abrir/recarregar a página, retoma a barra
    fetch('/api/dashboard/sync-status')
      .then(r => (r.ok ? r.json() : null))
      .then(st => {
        if (st && st.running) {
          updateSyncProgressBars(st);
          startSyncPolling();
        }
      })
      .catch(() => {});
  } else {
    disconnectSSE();
    $('loginGate').classList.remove('hidden');
    $('appShell').classList.add('hidden');
  }
}

const LEGACY_TEMPLATE_NAMES = {
  '6ac782d084fc42244c17e392': 'm01_somenteleitura_7dias',
  '6ac7986f8312e20c1cf24bb0': 'm02_somenteleitura_10dias_cartaosemlimite',
  '6ac7990951e22c9ae2d1b78b': 'm03_somenteleitura_10dias_cartaocomrestricao',
  '6ac7994c03a2034e081d4322': 'm04_somenteleitura_10dias_boleto',
  '6ac799a66dfeec20f21f0d55': 'm05_somenteleitura_13dias',
  '6ac799d6695a3b5706956bad': 'm06_bloqueado_14dias',
  '6ac79a1ee0f32348a737c799': 'm07_bloqueado_16dias_extra',
  '6ac79c0962f73c6afc30bada': 'm08_bloqueado_17dias',
  '6ac79c2ecb265fccf268f558': 'm09_bloqueado_18dias_extra',
  '6ac79c51eb7b1bf8088b1e9f': 'm10_bloqueado_20dias_aviso30dias',
  '6ac79c90dd60e885b76ffa00': 'm11_bloqueado_21dias_aviso30dias_extra',
  '6ac79daeda0cfcef9a305496': 'm12_bloqueado_23dias_aviso30dias',
  '6ac7a0ccf66bb97a53793adb': 'm13_bloqueado_25dias',
  '6ac7a14363a379f152785e0e': 'm14_bloqueado_26dias',
  '6ac7a37b7906ec5665591853': 'm15_bloqueado_27dias',
  '6ac7a3f166c0640f48f3bc25': 'm16_bloqueado_29dias',
  '6b2138158f31b6589c884327': 'm27_bloqueado_hoje',
  '6b2177acff8bcf1c01982b95': 'm28_evite_cancelamento',
  '6b228bcdfef6171a3ffea872': 'm29_bloqueado_ultima_chance',
  '6ac7a4394db4a0bd69100382': 'm17_cancelado_30dias',
  '6ac7a468f96bb337c581c17f': 'm18_cancelado_32dias',
  '6ac7a9f6f82681ddc2797c4b': 'm19_cancelado_33dias',
  '6ac7aa1ee7e13defda18d991': 'm20_cancelado_36dias',
  '6ac7aac676b244e72033e159': 'm21_cancelado_39dias',
  '6ac7aafd78b8e45dbebe1781': 'm22_cancelado_40dias',
  '6af31f6dd861ae6b8b743bb6': 'm26_cancelado_debito_multa',
  '6b229f9c96fe113f093bf194': 'm30_reativacao_cancelados'
};

function resolveTemplateCode(dialogId) {
  if (!dialogId) return null;
  const found = dialogCatalog.find(d => d.id === dialogId);
  if (found?.code) return found.code;
  return LEGACY_TEMPLATE_NAMES[dialogId] || String(dialogId);
}

async function loadHistoryAndDashboard() {
  try {
    const histQs = currentMonthFilter ? `?month=${encodeURIComponent(currentMonthFilter)}` : '';
    const dashParams = new URLSearchParams({ period: currentPeriod });
    if (currentBatchFilter) dashParams.set('batchId', currentBatchFilter);
    if (currentMonthFilter) dashParams.set('month', currentMonthFilter);
    
    const [histRes, dashRes] = await Promise.all([
      fetch(`/api/history${histQs}`),
      fetch(`/api/dashboard?${dashParams.toString()}`)
    ]);
    if (histRes.ok) {
      const h = await histRes.json();
      dbHistory = (h.rows || []).map(r => ({
        id: `db-${r.id}`,
        fromDb: true,
        idCadastro: r.id_cadastro || '-',
        faturaId: r.fatura_id || null,
        dialogId: r.dialog_id || null,
        templateCode: resolveTemplateCode(r.dialog_id),
        nome: r.nome || 'Cliente',
        nomeFantasia: r.nome_fantasia || '',
        telefone: r.telefone,
        telefoneRaw: r.telefone,
        dataPrevisaoISO: r.data_previsao_cancelamento || '',
        valor: r.valor || '0,00',
        status: r.status || 'enviado',
        pago: Boolean(r.pago),
        recuperado: Boolean(r.recuperado),
        dataPagamento: r.data_pagamento || null,
        detectadoEm: r.detectado_em || null,
        erro: r.erro,
        chatUrl: r.chat_id ? `https://s22.chatguru.app/chats#${r.chat_id}` : null,
        ultimoEnvio: r.enviado_em,
        dialogLabel: r.enviado_em ? new Date(r.enviado_em).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : 'Histórico'
      }));
      render();
    }
    if (dashRes.ok) {
      renderDashboard(await dashRes.json());
      loadBiDashboardMetrics();
    }
  } catch (e) {
    console.error('Erro ao carregar histórico/dashboard:', e);
  }
}

/* ============================================================================
   RENDERIZAÇÃO DA OPERAÇÃO (FILA, COBRADOS, PAGOS, ERROS)
   ============================================================================ */

function isCurrentMonthActive() {
  return !currentMonthFilter || currentMonthFilter === getCurrentMonthSP();
}

function getMergedItems() {
  const includeSession = isCurrentMonthActive();
  const activeSessionItems = includeSession ? snapshot.items : [];

  // Considera um item "enviado" da sessão já persistido se existir no dbHistory com mesmo telefone, ID e horário próximo
  const isAlreadyInDb = item => {
    const idNorm = String(item.idCadastro || '-').trim();
    const tsItem = item.ultimoEnvio ? new Date(item.ultimoEnvio).getTime() : 0;

    return dbHistory.some(h => {
      if (h.status !== 'enviado') return false;
      if (h.telefone !== item.telefone) return false;
      if (String(h.idCadastro || '-').trim() !== idNorm) return false;
      if (!tsItem || !h.ultimoEnvio) return true;
      return Math.abs(new Date(h.ultimoEnvio).getTime() - tsItem) < 120000;
    });
  };

  const pendingSessionItems = activeSessionItems.filter(item => {
    if (item.status !== 'enviado') return true;
    return !isAlreadyInDb(item);
  });

  return [...pendingSessionItems, ...dbHistory];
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
      : `tel_${item.telefone}_${mesRef}`;

    const tplCode = item.templateCode || resolveTemplateCode(item.dialogId) || null;
    const regEntry = tplCode ? [{ code: tplCode, enviadoEm: item.ultimoEnvio || null }] : [];

    const existente = map.get(chaveClienteMes);
    if (!existente) {
      map.set(chaveClienteMes, {
        ...item,
        disparosCount: 1,
        templatesHistory: regEntry
      });
    } else {
      const dataAtual = new Date(item.ultimoEnvio || 0).getTime();
      const dataExistente = new Date(existente.ultimoEnvio || 0).getTime();
      const maisRecente = dataAtual >= dataExistente ? item : existente;
      const mergedTemplates = [...(existente.templatesHistory || []), ...regEntry].sort(
        (a, b) => new Date(a.enviadoEm || 0).getTime() - new Date(b.enviadoEm || 0).getTime()
      );

      map.set(chaveClienteMes, {
        ...maisRecente,
        faturaId: maisRecente.faturaId || existente.faturaId || item.faturaId || null,
        dataPrevisaoISO: maisRecente.dataPrevisaoISO || existente.dataPrevisaoISO || item.dataPrevisaoISO || '',
        pago: Boolean(existente.pago || item.pago),
        recuperado: Boolean(existente.recuperado || item.recuperado),
        dataPagamento: maisRecente.dataPagamento || existente.dataPagamento || item.dataPagamento || null,
        detectadoEm: maisRecente.detectadoEm || existente.detectadoEm || item.detectadoEm || null,
        disparosCount: existente.disparosCount + 1,
        templatesHistory: mergedTemplates
      });
    }
  }

  return Array.from(map.values());
}

function getTimeParts(iso, timeZone = 'America/Sao_Paulo') {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(new Date(iso));

  const map = {};
  for (const p of parts) map[p.type] = p.value;
  return map;
}

function formatarHorarioPagamento(item) {
  if (item.dataPagamento) {
    const brPag = getTimeParts(item.dataPagamento, 'America/Sao_Paulo');
    const utcPag = getTimeParts(item.dataPagamento, 'UTC');

    const isBrMidnight = brPag.hour === '00' && brPag.minute === '00' && brPag.second === '00';
    const isUtcMidnight = utcPag.hour === '00' && utcPag.minute === '00' && utcPag.second === '00';

    if (!isBrMidnight && !isUtcMidnight) {
      return `${brPag.day}/${brPag.month} às ${brPag.hour}:${brPag.minute}`;
    }

    const diaPag = isUtcMidnight && !isBrMidnight
      ? `${utcPag.day}/${utcPag.month}`
      : `${brPag.day}/${brPag.month}`;

    if (item.detectadoEm) {
      const brDet = getTimeParts(item.detectadoEm, 'America/Sao_Paulo');
      const diaDet = `${brDet.day}/${brDet.month}`;
      const horaDet = `${brDet.hour}:${brDet.minute}`;
      return diaPag === diaDet
        ? `${diaPag} às ${horaDet}`
        : `${diaPag} (baixa às ${horaDet})`;
    }

    return diaPag;
  }

  if (item.detectadoEm) {
    const brDet = getTimeParts(item.detectadoEm, 'America/Sao_Paulo');
    return `${brDet.day}/${brDet.month} às ${brDet.hour}:${brDet.minute}`;
  }

  return 'Confirmado';
}

function render() {
  const all = getMergedItems();
  const cobradosUnicos = agruparClientesCobrados(all);
  const sessionItems = isCurrentMonthActive() ? snapshot.items : [];

  const cntFila = sessionItems.filter(i => ['na_fila', 'processando', 'preparando'].includes(i.status)).length;
  const cntEnv = cobradosUnicos.length;
  const cntPago = cobradosUnicos.filter(i => i.pago).length;
  const cntDup = sessionItems.filter(i => i.status === 'duplicado').length;
  const cntErr = all.filter(i => i.status === 'erro').length;

  const cntSemFatura = sessionItems.filter(i => i.status === 'sem_fatura').length;
  const cntNaoCobrar = sessionItems.filter(i => i.status === 'nao_cobrar').length;

  $('cnt-na_fila').textContent = cntFila;
  $('cnt-enviado').textContent = cntEnv;
  $('cnt-pago').textContent = cntPago;
  $('cnt-duplicado').textContent = cntDup;
  $('cnt-sem_fatura').textContent = cntSemFatura;
  $('cnt-erro').textContent = cntErr;
  if ($('navQueueBadge')) $('navQueueBadge').textContent = cntFila;

  if ($('cnt-nao_cobrar')) $('cnt-nao_cobrar').textContent = cntNaoCobrar;

  const btnRetryDup = $('btnRetryAllDuplicates');
  if (btnRetryDup) {
    const showDupBtn = currentSection === 'operacao' && currentTab === 'duplicado' && cntDup > 0;
    btnRetryDup.classList.toggle('hidden', !showDupBtn);
    btnRetryDup.textContent = `Reenviar todos (${cntDup})`;
  }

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
  $('queuedSheetsList').innerHTML = sheets.length
    ? sheets.map(s => {
        let statusText = '';
        let actions = '';
        const pulados = s.puladosJaEnviados > 0 ? ` • ${s.puladosJaEnviados} já enviados` : '';
        const prontos = typeof s.readyCount === 'number' ? s.readyCount : s.total;
        const badgeQtd = s.status === 'aguardando_aprovacao' ? prontos : s.total;

        if (s.status === 'preparando') {
          statusText = `Gerando links (${s.preparedCount}/${s.total})${pulados}`;
          actions = `<button type="button" class="btn-sm btn-danger" onclick="discardSheet('${s.id}')">Cancelar</button>`;
        } else if (s.status === 'aguardando_aprovacao') {
          statusText = `Pronto: ${prontos} para envio (de ${s.total} lidos)${pulados}`;
          actions = `
            <div class="sheet-card-actions">
              <button type="button" class="btn-approve" onclick="approveSheet('${s.id}')">Aprovar e Disparar</button>
              <button type="button" class="btn-sm btn-danger" onclick="discardSheet('${s.id}')">Descartar</button>
            </div>`;
        } else if (s.status === 'aprovada') statusText = `Aprovada (${prontos}) — Na fila`;
        else if (s.status === 'disparando') statusText = 'Disparando agora...';
        else if (s.status === 'concluida') statusText = `Concluída${pulados}`;
        else statusText = 'Cancelada';

        return `
          <li class="sheet-card">
            <div class="sheet-card-top">
              <strong>${escapeHtml(s.fileName)}</strong>
              <span class="mono">${badgeQtd}</span>
            </div>
            <div class="sheet-card-status">${statusText}</div>
            ${actions}
          </li>`;
      }).join('')
    : '<li class="sub" style="padding:4px 0;">Nenhum lote na fila atual.</li>';

  renderReviewPanel();
  if (currentSection === 'operacao') renderTable(all);
}

async function loadLgpdCenter() {
  const res = await fetch('/api/lgpd/overview');
  if (!res.ok) return;
  const data = await res.json();

  $('lgpdOptoutsList').innerHTML = (data.optouts || []).length
    ? data.optouts.map(o => `
        <div style="display:flex; justify-content:space-between; align-items:center; background:#09090B; padding:5px 8px; border-radius:6px; font-size:11.5px;">
          <span class="mono">${escapeHtml(o.telefone)}</span>
          <button type="button" class="btn-ghost" style="padding:2px 6px; color:#FDA4AF;" onclick="removeLgpdOptout('${escapeHtml(o.telefone)}')">Remover</button>
        </div>`).join('')
    : '<div class="sub">Nenhum telefone na lista de bloqueio.</div>';

  $('lgpdAuditList').innerHTML = (data.auditLogs || []).length
    ? data.auditLogs.map(a => `
        <div style="display:flex; justify-content:space-between; gap:8px; background:#09090B; padding:6px 8px; border-radius:6px; font-size:11.5px;">
          <div><strong>${escapeHtml(a.acao)}</strong> • <span class="sub">${escapeHtml(a.detalhes)}</span></div>
          <div class="mono sub" style="white-space:nowrap;">${escapeHtml(a.operador)} • ${formatarDataHoraBR(a.criado_em)}</div>
        </div>`).join('')
    : '<div class="sub">Nenhum evento auditado ainda.</div>';
}

window.removeLgpdOptout = async tel => {
  const res = await fetch(`/api/lgpd/optouts/${encodeURIComponent(tel)}`, { method: 'DELETE' });
  if (res.ok) {
    showToast('Telefone removido da lista de bloqueio.', 'info');
    loadLgpdCenter();
  }
};

$('btnLgpdCenter').addEventListener('click', () => {
  $('lgpdModal').classList.remove('hidden');
  loadLgpdCenter();
});
$('btnCloseLgpdModal').addEventListener('click', () => $('lgpdModal').classList.add('hidden'));

$('btnLgpdDsar').addEventListener('click', async () => {
  const q = $('lgpdSubjectInput').value.trim();
  if (!q) return showToast('Informe o telefone ou ID do cadastro.', 'warning');
  const res = await fetch(`/api/lgpd/dsar?q=${encodeURIComponent(q)}`);
  const data = await res.json();
  if (!res.ok) return showToast(data.error || 'Erro ao gerar relatório.', 'error');
  const box = $('lgpdDsarResult');
  box.textContent = JSON.stringify(data, null, 2);
  box.classList.remove('hidden');
});

$('btnLgpdAnonymize').addEventListener('click', async () => {
  const identificador = $('lgpdSubjectInput').value.trim();
  if (!identificador) return showToast('Informe o telefone ou ID do cadastro.', 'warning');
  const ok = await showConfirmModal({
    title: 'Anonimizar Titular (Direito ao Esquecimento)',
    message: `Esta ação apagará permanentemente o nome, telefone e link PIX de "${identificador}" e bloqueará futuros disparos. Confirmar?`,
    confirmText: 'Anonimizar Definitivamente',
    danger: true
  });
  if (!ok) return;

  const res = await fetch('/api/lgpd/anonymize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identificador })
  });
  const data = await res.json();
  if (!res.ok) return showToast(data.error || 'Erro ao anonimizar.', 'error');
  showToast(`Anonimização concluída: ${data.updatedRows} registros higienizados.`, 'success');
  loadLgpdCenter();
  loadHistoryAndDashboard();
});

$('btnLgpdAddOptout').addEventListener('click', async () => {
  const telefone = $('lgpdOptoutPhone').value.trim();
  if (!telefone) return showToast('Informe o telefone para bloquear.', 'warning');
  const res = await fetch('/api/lgpd/optouts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ telefone })
  });
  const data = await res.json();
  if (!res.ok) return showToast(data.error || 'Erro ao bloquear.', 'error');
  $('lgpdOptoutPhone').value = '';
  showToast('Telefone incluído na lista de bloqueio LGPD.', 'success');
  loadLgpdCenter();
});

function renderReviewPanel() {
  const panel = $('reviewPanel');
  const pendingSheet = (snapshot.sheets || []).find(s => ['preparando', 'aguardando_aprovacao'].includes(s.status));

  if (!pendingSheet || currentSection !== 'operacao') {
    panel.classList.add('hidden');
    return;
  }

  panel.classList.remove('hidden');

  const sheetItems = snapshot.items.filter(i => i.sheetId === pendingSheet.id);
  const prontos = sheetItems.filter(i => i.status === 'na_fila');
  const duplicados = sheetItems.filter(i => i.status === 'duplicado').length;
  const semFatura = sheetItems.filter(i => i.status === 'sem_fatura').length;
  const naoCobrar = sheetItems.filter(i => i.status === 'nao_cobrar').length;
  const erros = sheetItems.filter(i => i.status === 'erro').length;
  const fatiaSheet = formatarFatiaPrevisao(pendingSheet);

  $('reviewSheetTitle').textContent = `${pendingSheet.fileName} • Template: ${pendingSheet.dialogLabel}`;
  $('reviewSummaryText').textContent =
    `Filtro: ${pendingSheet.filtro}` +
    (fatiaSheet ? ` • ${fatiaSheet}` : '') +
    ` • ${prontos.length} prontos para envio` +
    (duplicados ? ` • ${duplicados} duplicados ignorados` : '') +
    (semFatura ? ` • ${semFatura} sem fatura` : '') +
    (naoCobrar ? ` • ${naoCobrar} com @naocobrarautomaticamente` : '') +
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

  const btnReviewSched = $('btnReviewSchedule');
  if (btnReviewSched) {
    btnReviewSched.disabled = pendingSheet.status === 'preparando' || prontos.length === 0;
    btnReviewSched.onclick = () => {
      openScheduleModal({
        mode: 'sheet',
        sheetId: pendingSheet.id,
        defaultName: pendingSheet.fileName,
        description: `Agenda os ${prontos.length} contatos prontos de "${pendingSheet.fileName}" (${pendingSheet.dialogLabel}) e libera a fila atual. Na hora marcada, fatura e opt-out serão revalidados.`
      });
    };
  }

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
    <div><span class="sub">dias_apos_vencimento:</span> <strong class="mono" style="color:#93C5FD;">${escapeHtml(itemAtual.diasAposVencimento || '—')}</strong></div>
    <div><span class="sub">valor_multa_retencao:</span> <strong class="mono" style="color:#FBBF24;">R$ ${escapeHtml(itemAtual.valorMulta || 'calculando...')}</strong></div>
    <div><span class="sub">data_cancelamento_automatico:</span> <strong class="mono">${escapeHtml(itemAtual.dataMulta || 'Não informada')}</strong></div>
    <div><span class="sub">link_pagamento_retencao:</span> <span class="mono" style="font-size:11px; color:#6EE7B7;">${escapeHtml(itemAtual.linkPagamento || 'Gerando...')}</span></div>
  `;
}

$('previewClientSelect').addEventListener('change', e => {
  selectedPreviewItemId = e.target.value;
  renderReviewPanel();
});

$('btnEditPreviewTpl').addEventListener('click', async () => {
  const pendingSheet = (snapshot.sheets || []).find(s => ['preparando', 'aguardando_aprovacao'].includes(s.status));
  if (!pendingSheet) return;
  const dlg = dialogCatalog.find(d => d.id === pendingSheet.dialogId);
  const defaultTpl = dlg?.defaultPreviewTemplate || '';
  const atual = dlg?.previewTemplate || defaultTpl;

  const novo = await showTemplateModal(atual, defaultTpl);
  if (novo === null) return;

  try {
    const res = await fetch(`/api/dialogs/${encodeURIComponent(pendingSheet.dialogId)}/preview`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ previewTemplate: novo })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro ao salvar prévia no banco.');

    dialogCatalog = data.dialogos || dialogCatalog;
    localStorage.removeItem('nf_preview_templates');
    renderDialogOptions();
    renderReviewPanel();
    showToast('Texto exato salvo no banco para toda a equipe!', 'success', 3000);
  } catch (err) {
    showToast(err.message, 'error');
  }
});

let editingDialogIsBuiltin = false;

function resetDialogForm() {
  editingDialogIsBuiltin = false;
  $('dlgFormTitle').textContent = 'Novo Diálogo';
  $('dlgIdInput').value = '';
  $('dlgIdInput').disabled = false;
  $('dlgCodeInput').value = '';
  $('dlgCodeInput').disabled = false;
  $('dlgLabelInput').value = '';
  $('dlgLabelInput').disabled = false;
  $('dlgCategoriaInput').value = 'bloqueado';
  $('dlgCategoriaInput').disabled = false;
  $('dlgTipoCustoInput').value = 'utility';
  $('dlgFiltroInput').value = '';
  $('dlgFiltroInput').disabled = false;
  $('dlgPreviewInput').value = '';
  $('dlgPreviewHint').innerHTML =
    'Aceita variáveis acima e também os nomes exatos dos campos enviados ao ChatGuru (ex.: <span class="mono">{Valor_da_fatura_em_aberto}</span>, <span class="mono">{link_pagamento_retencao}</span>).';
  $('btnSaveDialogEntry').textContent = 'Salvar Diálogo';
}

function renderDialogsManagerList() {
  const termo = ($('dlgSearchInput')?.value || '').trim().toLowerCase();
  const filtrados = dialogCatalog.filter(d => {
    if (!termo) return true;
    return `${d.code || ''} ${d.label || ''} ${d.id || ''} ${d.categoria || ''}`.toLowerCase().includes(termo);
  });

  if ($('dlgCountLabel')) $('dlgCountLabel').textContent = filtrados.length;
  const listEl = $('dialogsManagerList');
  if (!listEl) return;

  if (!filtrados.length) {
    listEl.innerHTML = '<div class="sub">Nenhum diálogo encontrado.</div>';
    return;
  }

  listEl.innerHTML = filtrados.map(d => {
    const custoBadge = d.tipoCusto === 'marketing'
      ? '<span style="background:rgba(245,158,11,0.16); color:#FCD34D; padding:1px 6px; border-radius:4px; font-size:10px; font-weight:600;">Marketing</span>'
      : '<span style="background:rgba(124,58,237,0.18); color:#DDD6FE; padding:1px 6px; border-radius:4px; font-size:10px; font-weight:600;">Utility</span>';
    const origemBadge = d.isCustom
      ? '<span style="background:rgba(16,185,129,0.16); color:#6EE7B7; padding:1px 6px; border-radius:4px; font-size:10px;">Personalizado</span>'
      : '<span class="sub" style="font-size:10px;">Nativo</span>';
    const textoBadge = d.hasSavedPreview
      ? '<span style="color:#34D399; font-size:10px;">Texto salvo ✓</span>'
      : '<span class="sub" style="font-size:10px;">Texto padrão</span>';

    const showRemove = d.isCustom || d.hasDbOverride;
    const removeLabel = d.isCustom ? 'Remover' : 'Resetar';

    return `
      <div style="background:#09090B; border:1px solid var(--border); border-radius:8px; padding:8px 10px; display:flex; justify-content:space-between; align-items:flex-start; gap:8px;">
        <div style="min-width:0;">
          <div style="font-size:12px; font-weight:600; word-break:break-word;">${escapeHtml(d.code || d.label)}</div>
          <div class="mono sub" style="font-size:10.5px;">${escapeHtml(d.id)}</div>
          <div style="display:flex; flex-wrap:wrap; gap:5px; align-items:center; margin-top:4px;">
            ${custoBadge} ${origemBadge} ${textoBadge}
          </div>
        </div>
        <div style="display:flex; gap:4px; flex-shrink:0;">
          <button type="button" class="btn-sm btn-retry" onclick="editDialogEntry('${escapeHtml(d.id)}')">Editar</button>
          ${showRemove ? `<button type="button" class="btn-sm btn-danger" onclick="deleteDialogEntry('${escapeHtml(d.id)}', ${Boolean(d.isCustom)})">${removeLabel}</button>` : ''}
        </div>
      </div>`;
  }).join('');
}

window.editDialogEntry = id => {
  const d = dialogCatalog.find(x => x.id === id);
  if (!d) return;
  editingDialogIsBuiltin = !d.isCustom;

  $('dlgFormTitle').textContent = d.isCustom ? `Editar: ${d.code}` : `Editar texto/custo: ${d.code}`;
  $('dlgIdInput').value = d.id;
  $('dlgIdInput').disabled = true;
  $('dlgCodeInput').value = d.code || '';
  $('dlgCodeInput').disabled = editingDialogIsBuiltin;
  $('dlgLabelInput').value = d.label || '';
  $('dlgLabelInput').disabled = editingDialogIsBuiltin;
  $('dlgCategoriaInput').value = d.categoria || 'outro';
  $('dlgCategoriaInput').disabled = editingDialogIsBuiltin;
  $('dlgTipoCustoInput').value = d.tipoCusto || 'utility';
  $('dlgFiltroInput').value = d.filtroSugerido || '';
  $('dlgFiltroInput').disabled = editingDialogIsBuiltin;
  $('dlgPreviewInput').value = d.previewTemplate || '';
  $('btnSaveDialogEntry').textContent = 'Salvar Alterações';
};

window.deleteDialogEntry = async (id, isCustom) => {
  const ok = await showConfirmModal({
    title: isCustom ? 'Remover Diálogo' : 'Restaurar Diálogo Nativo',
    message: isCustom
      ? `Deseja remover o diálogo "${id}" da lista? (Os logs históricos já enviados no banco permanecem intactos.)`
      : `Deseja remover o texto/custo personalizado do diálogo "${id}" e voltar ao padrão do código?`,
    confirmText: isCustom ? 'Remover' : 'Restaurar',
    danger: isCustom
  });
  if (!ok) return;

  try {
    const res = await fetch(`/api/dialogs/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro ao remover diálogo.');

    dialogCatalog = data.dialogos || [];
    renderDialogOptions();
    renderDialogsManagerList();
    renderReviewPanel();
    loadHistoryAndDashboard();
    resetDialogForm();
    showToast(isCustom ? 'Diálogo removido.' : 'Diálogo restaurado para o padrão.', 'info', 3000);
  } catch (err) {
    showToast(err.message, 'error');
  }
};

async function openDialogsModal() {
  resetDialogForm();
  $('dialogsModal').classList.remove('hidden');
  renderDialogsManagerList();
  try {
    const res = await fetch('/api/dialogs');
    if (res.ok) {
      const data = await res.json();
      dialogCatalog = data.dialogos || dialogCatalog;
      renderDialogOptions();
      renderDialogsManagerList();
    }
  } catch {}
}

$('btnManageDialogs')?.addEventListener('click', openDialogsModal);
$('btnCloseDialogsModal')?.addEventListener('click', () => $('dialogsModal').classList.add('hidden'));
$('btnDlgNewReset')?.addEventListener('click', resetDialogForm);
$('dlgSearchInput')?.addEventListener('input', renderDialogsManagerList);

document.querySelectorAll('.dlg-var-btn').forEach(b => {
  b.addEventListener('click', () => {
    const ta = $('dlgPreviewInput');
    const token = b.dataset.var || '';
    const start = ta.selectionStart || ta.value.length;
    const end = ta.selectionEnd || ta.value.length;
    ta.value = ta.value.slice(0, start) + token + ta.value.slice(end);
    ta.focus();
    ta.setSelectionRange(start + token.length, start + token.length);
  });
});

$('btnFetchDlgPreview')?.addEventListener('click', async () => {
  const id = $('dlgIdInput').value.trim().toLowerCase();
  if (!/^[a-f0-9]{24}$/.test(id)) {
    return showToast('Informe um ID de diálogo válido (24 caracteres) antes de puxar.', 'warning');
  }

  const btn = $('btnFetchDlgPreview');
  btn.disabled = true;
  btn.textContent = 'Buscando...';
  try {
    const res = await fetch(`/api/dialogs/${encodeURIComponent(id)}/fetch-preview`, { method: 'POST' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro ao buscar texto no ChatGuru.');

    if (data.found && data.text) {
      $('dlgPreviewInput').value = data.text;
      $('dlgPreviewHint').innerHTML =
        `Puxado do último envio real (<strong>${escapeHtml(data.sampleClient || 'cliente')}</strong>, valor R$ ${escapeHtml(data.sampleValor || '—')}). ` +
        `Troque os dados específicos desse cliente pelas variáveis (ex.: <span class="mono">{nome}</span>, <span class="mono">{valor}</span>, <span class="mono">{link}</span>) antes de salvar.`;
      showToast('Texto real puxado do ChatGuru! Revise as variáveis e salve.', 'success', 4500);
    } else {
      showToast(data.message || 'Não foi possível obter o texto automaticamente.', 'warning', 5500);
    }
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Puxar do último envio';
  }
});

$('dialogManagerForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const btn = $('btnSaveDialogEntry');
  btn.disabled = true;
  btn.textContent = 'Salvando...';

  try {
    const payload = {
      id: $('dlgIdInput').value.trim().toLowerCase(),
      code: $('dlgCodeInput').value.trim(),
      label: $('dlgLabelInput').value.trim(),
      categoria: $('dlgCategoriaInput').value,
      tipoCusto: $('dlgTipoCustoInput').value,
      filtroSugerido: $('dlgFiltroInput').value,
      previewTemplate: $('dlgPreviewInput').value
    };

    const res = await fetch('/api/dialogs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro ao salvar diálogo.');

    dialogCatalog = data.dialogos || [];
    renderDialogOptions();
    if (data.dialog?.id) $('dialogoSelect').value = data.dialog.id;
    renderDialogsManagerList();
    renderReviewPanel();
    loadHistoryAndDashboard();
    showToast('Diálogo salvo no banco para toda a equipe!', 'success', 3500);
    if (!editingDialogIsBuiltin) resetDialogForm();
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = editingDialogIsBuiltin ? 'Salvar Alterações' : 'Salvar Diálogo';
  }
});

window.selectPreviewItem = itemId => {
  selectedPreviewItemId = itemId;
  renderReviewPanel();
  $('reviewPanel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
};

$('tableQuickFilter').addEventListener('input', () => render());

function renderTable(allItems) {
  const cobradosUnicos = agruparClientesCobrados(allItems);
  let items = currentTab === 'enviado'
    ? cobradosUnicos
    : currentTab === 'pago'
      ? cobradosUnicos.filter(i => i.pago)
      : allItems.filter(i => {
          if (currentTab === 'na_fila') return ['na_fila', 'processando', 'preparando'].includes(i.status);
          if (currentTab === 'duplicado' || currentTab === 'sem_fatura' || currentTab === 'nao_cobrar') return !i.fromDb && i.status === currentTab;
          return i.status === currentTab;
        });

  const q = ($('tableQuickFilter')?.value || '').trim().toLowerCase();
  if (q) {
    items = items.filter(it => {
      const tplsTxt = (it.templatesHistory || []).map(t => t.code).join(' ');
      const hay = `${it.nome || ''} ${it.nomeFantasia || ''} ${it.idCadastro || ''} ${it.telefone || ''} ${it.dialogLabel || ''} ${tplsTxt}`.toLowerCase();
      return hay.includes(q);
    });
  }

  if (!items.length) {
    $('tableBody').innerHTML = `<tr><td colspan="5" class="empty">Nenhum contato encontrado nesta aba para ${escapeHtml(formatMonthLabel(currentMonthFilter))}.</td></tr>`;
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
      detalhe = `<span class="sub">Buscando proprietário, link e multa (${escapeHtml(item.dialogLabel || '')})...</span>`;
    } else if (item.status === 'na_fila') {
      detalhe = `
        <div>
          <span style="font-size:11px; color:#C4B5FD; font-weight:600;">${escapeHtml(item.dialogLabel || '')}</span>
          ${item.linkPagamento ? ` • <a class="ok-text" href="${item.linkPagamento}" target="_blank">Link PIX ✓</a>` : ''}
        </div>
        <div class="sub">Multa: <strong>R$ ${escapeHtml(item.valorMulta || '0,00')}</strong> • Canc.: <strong>${escapeHtml(item.dataMulta || '—')}</strong>${item.diasAposVencimento ? ` • Atraso: <strong>${escapeHtml(item.diasAposVencimento)}</strong>` : ''}</div>`;
      acoes = `<button type="button" class="btn-sm btn-retry" onclick="selectPreviewItem('${item.id}')">Prévia</button>`;
    } else if (item.status === 'processando') {
      detalhe = '<span class="ok-text">Disparando no ChatGuru...</span>';
    } else if (item.status === 'enviado') {
      const tpls = item.templatesHistory || [];
      const chipsHtml = tpls.length
        ? `<div class="tpl-chips-row">
            ${tpls.map(t => {
              const dtTip = t.enviadoEm
                ? `Enviado em ${new Date(t.enviadoEm).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}`
                : '';
              return `<span class="tpl-chip" title="${escapeHtml(dtTip)}">${escapeHtml(t.code)}</span>`;
            }).join('')}
          </div>`
        : '';

      if (item.pago) {
        const horarioPagoTxt = formatarHorarioPagamento(item);
        const tagRegua = item.disparosCount > 1 ? ` • ${item.disparosCount} disparos` : '';
        detalhe = `
          <div class="pay-detail-stack">
            <div class="pay-detail-top">
              <span class="badge-paid-pill">Pago ✓</span>
              <span class="pay-time-badge" title="Data e horário do pagamento">🕒 ${escapeHtml(horarioPagoTxt)}</span>
              <span class="sub">Cobrado: ${escapeHtml(item.dialogLabel || 'OK')}${tagRegua}</span>
            </div>
            ${chipsHtml}
          </div>`;
      } else {
        const tagRegua = item.disparosCount > 1
          ? ` <span class="sub" style="margin-left:6px;">(${item.disparosCount} disparos na régua)</span>`
          : '';
        detalhe = `
          <div class="pay-detail-stack">
            <div><span class="ok-text">Cobrado (${escapeHtml(item.dialogLabel || 'OK')})</span>${tagRegua}</div>
            ${chipsHtml}
          </div>`;
      }

      acoes = `
        <div class="actions-group">
          ${admUrl ? `<a class="btn-sm btn-retry" href="${admUrl}" target="_blank">Abrir ADM</a>` : ''}
          ${item.chatUrl ? `<a class="btn-sm btn-link" href="${item.chatUrl}" target="_blank">Abrir Chat</a>` : ''}
        </div>`;
    } else if (item.status === 'duplicado') {
      detalhe = `<span class="dup-text">${escapeHtml(item.erro || 'Já enviado anteriormente')}</span>`;
      acoes = `
        <div class="actions-group">
          ${admUrl ? `<a class="btn-sm btn-retry" href="${admUrl}" target="_blank">Abrir ADM</a>` : ''}
          ${item.chatUrl ? `<a class="btn-sm btn-link" href="${item.chatUrl}" target="_blank">Abrir Chat</a>` : ''}
          ${!item.fromDb ? `<button type="button" class="btn-sm btn-retry" onclick="retryItem('${item.id}')">Reenviar mesmo assim</button>` : ''}
        </div>`;
    } else if (item.status === 'sem_fatura') {
      detalhe = `<span class="sub">${escapeHtml(item.erro || 'Sem fatura em aberto no mês')}</span>`;
      acoes = admUrl ? `<a class="btn-sm btn-retry" href="${admUrl}" target="_blank">Abrir ADM</a>` : '';
    } else if (item.status === 'nao_cobrar') {
      const horaTxt = item.ultimoEnvio ? formatarDataHoraSegBR(item.ultimoEnvio) : '';
      detalhe = `
        <div class="pay-detail-stack">
          <div class="pay-detail-top">
            <span style="background:rgba(245,158,11,0.16); color:#FCD34D; border:1px solid rgba(245,158,11,0.38); padding:2px 7px; border-radius:5px; font-size:11px; font-weight:600;">Não Cobrar (ADM)</span>
            ${horaTxt ? `<span class="pay-time-badge">🕒 ${escapeHtml(horaTxt)}</span>` : ''}
          </div>
          <span class="sub">${escapeHtml(item.erro || 'Tag @naocobrarautomaticamente ativa no ADM')}</span>
        </div>`;
      acoes = admUrl ? `<a class="btn-sm btn-retry" href="${admUrl}" target="_blank">Abrir ADM</a>` : '';
    } else if (item.status === 'erro') {
      const horaErroTxt = item.ultimoEnvio ? formatarDataHoraSegBR(item.ultimoEnvio) : '—';
      const tplCode = item.templateCode || resolveTemplateCode(item.dialogId);
      const tplBadge = tplCode ? `<span class="tpl-chip">${escapeHtml(tplCode)}</span>` : '';
      detalhe = `
        <div class="pay-detail-stack">
          <div class="pay-detail-top">
            <span class="pay-time-badge" title="Data e horário da tentativa com erro">🕒 ${escapeHtml(horaErroTxt)}</span>
            ${tplBadge}
          </div>
          <span class="error-text">${escapeHtml(item.erro || 'Falha no envio')}</span>
        </div>`;
      acoes = `
        <div class="actions-group">
          ${admUrl ? `<a class="btn-sm btn-retry" href="${admUrl}" target="_blank">Abrir ADM</a>` : ''}
          ${!item.fromDb ? `<button type="button" class="btn-sm btn-retry" onclick="retryItem('${item.id}')">Tentar novamente</button>` : ''}
        </div>`;
    }

    return `
      <tr>
        <td>
          <strong>${escapeHtml(item.nome)}</strong>${multiIdBadge}
          <div class="sub">ID ${escapeHtml(item.idCadastro || '-')}${item.statusPlanilha ? ` • ${escapeHtml(item.statusPlanilha)}` : ''} • ${escapeHtml(item.nomeFantasia || item.sheetName || 'Banco')}</div>
        </td>
        <td class="mono">${escapeHtml(item.telefone || item.telefoneRaw)}</td>
        <td class="mono">R$ ${escapeHtml(item.valor)}</td>
        <td>${detalhe}</td>
        <td class="col-actions">${acoes}</td>
      </tr>`;
  }).join('');
}

/* ============================================================================
   DASHBOARD EXECUTIVO & MÉTRICAS POWER BI
   ============================================================================ */

function formatarPercentualBi(valor) {
  if (valor === null || valor === undefined || isNaN(Number(valor))) return '—';
  const num = Number(valor);
  const pct = Math.abs(num) <= 1 ? num * 100 : num;
  return `${pct.toFixed(2).replace('.', ',')}%`;
}

async function loadBiDashboardMetrics() {
  try {
    const res = await fetch('/api/dashboard/bi-metrics');
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if ($('biKpiMetaSub') && data.error) $('biKpiMetaSub').textContent = data.error;
      return;
    }

    if (!data.connected) {
      if ($('biKpiMetaSub')) $('biKpiMetaSub').textContent = 'Conecte o Power BI no topo para visualizar';
      return;
    }

    if ($('biKpiChurnGeral')) {
      const el = $('biKpiChurnGeral');
      el.textContent = formatarPercentualBi(data.churnGeral);
      const pct = data.churnGeral !== null ? (Math.abs(data.churnGeral) <= 1 ? data.churnGeral * 100 : data.churnGeral) : null;
      el.style.color = pct === null ? '' : pct <= 2 ? '#34D399' : '#FDA4AF';
    }

    if ($('biKpiChurnInadimplencia')) {
      const el = $('biKpiChurnInadimplencia');
      el.textContent = formatarPercentualBi(data.churnInadimplencia);
      const pct = data.churnInadimplencia !== null ? (Math.abs(data.churnInadimplencia) <= 1 ? data.churnInadimplencia * 100 : data.churnInadimplencia) : null;
      el.style.color = pct === null ? '' : pct <= 1.35 ? '#34D399' : '#FDA4AF';
    }

    if ($('biKpiRecuperacoesNec')) {
      $('biKpiRecuperacoesNec').textContent =
        data.recuperacoesNecessarias !== null && data.recuperacoesNecessarias !== undefined
          ? Number(data.recuperacoesNecessarias).toLocaleString('pt-BR')
          : '—';
    }

    if ($('biKpiMetaSub') && data.ultimaAtualizacaoBi) {
      $('biKpiMetaSub').textContent = `Geral • ${data.ultimaAtualizacaoBi}`;
    }
  } catch (err) {
    console.warn('Erro ao carregar métricas do Power BI:', err);
  }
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

document.querySelectorAll('.hm-metric-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.hm-metric-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    heatmapMetricMode = btn.dataset.metric || 'qtd';
    if (lastDashboardDataCache) renderPaymentHeatmapAndHourlyChart(lastDashboardDataCache);
  });
});

function formatCompactBRL(val) {
  const n = Number(val || 0);
  if (n >= 1000) return `R$ ${(n / 1000).toFixed(1).replace('.', ',')}k`;
  return `R$ ${Math.round(n)}`;
}

function renderPaymentHeatmapAndHourlyChart(data) {
  const matrixRaw = Array.isArray(data.heatmapMatrix) ? data.heatmapMatrix : [];
  const hourly = Array.isArray(data.hourlyDistribution) && data.hourlyDistribution.length === 24
    ? data.hourlyDistribution
    : Array.from({ length: 24 }, (_, h) => ({
        hora: h,
        label: `${String(h).padStart(2, '0')}h`,
        qtd: 0,
        valor: 0,
        pctTotal: 0,
        pctAcumulado: 0
      }));

  // Ordem corporativa: Segunda (1) até Domingo (0)
  const diasOrdem = [
    { dow: 1, curto: 'Seg', completo: 'Segunda-feira' },
    { dow: 2, curto: 'Ter', completo: 'Terça-feira' },
    { dow: 3, curto: 'Qua', completo: 'Quarta-feira' },
    { dow: 4, curto: 'Qui', completo: 'Quinta-feira' },
    { dow: 5, curto: 'Sex', completo: 'Sexta-feira' },
    { dow: 6, curto: 'Sáb', completo: 'Sábado' },
    { dow: 0, curto: 'Dom', completo: 'Domingo' }
  ];

  // Indexa células [dow][hora]
  const grid = {};
  for (const d of diasOrdem) {
    grid[d.dow] = Array.from({ length: 24 }, () => ({ qtd: 0, valor: 0 }));
  }

  let totalGeralQtd = 0;
  let totalGeralValor = 0;

  for (const row of matrixRaw) {
    const dow = Number(row.dow);
    const h = Number(row.hora);
    const qtd = Number(row.qtd || 0);
    const valor = Number(row.valor || 0);
    if (grid[dow] && grid[dow][h]) {
      grid[dow][h].qtd += qtd;
      grid[dow][h].valor += valor;
      totalGeralQtd += qtd;
      totalGeralValor += valor;
    }
  }

  // 1. Atualiza os 3 Cards de Insights Executivos
  const sortedHours = [...hourly].sort((a, b) => b.qtd - a.qtd);
  const peakHour = sortedHours[0];
  const dayTotals = diasOrdem.map(d => {
    const qtd = grid[d.dow].reduce((s, c) => s + c.qtd, 0);
    const valor = grid[d.dow].reduce((s, c) => s + c.valor, 0);
    return { ...d, qtd, valor };
  });
  const peakDay = [...dayTotals].sort((a, b) => b.qtd - a.qtd)[0];

  if (totalGeralQtd > 0 && peakHour && peakHour.qtd > 0) {
    const nextH = String((peakHour.hora + 1) % 24).padStart(2, '0');
    $('hmInsightPeakHour').textContent = `${peakHour.label} às ${nextH}h`;
    $('hmInsightPeakHourSub').textContent =
      `${peakHour.qtd} pagamentos (${peakHour.pctTotal}%) • ${peakHour.valor.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}`;

    const pctDay = ((peakDay.qtd / totalGeralQtd) * 100).toFixed(1);
    $('hmInsightPeakDay').textContent = peakDay.completo;
    $('hmInsightPeakDaySub').textContent =
      `${peakDay.qtd} pagamentos (${pctDay}%) • ${peakDay.valor.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}`;

    // Janela recomendada: 1h antes do horário de ouro até o horário de ouro
    const startRec = String(Math.max(8, peakHour.hora - 1)).padStart(2, '0');
    const endRec = String(Math.max(9, peakHour.hora)).padStart(2, '0');
    $('hmInsightBestWindow').textContent = `${startRec}h00 – ${endRec}h30`;
    $('hmInsightBestWindowSub').textContent =
      `Disparar antes do pico (${peakHour.label}) aumenta conversão imediata`;
  } else {
    $('hmInsightPeakHour').textContent = '—';
    $('hmInsightPeakHourSub').textContent = 'Sem pagamentos confirmados no filtro';
    $('hmInsightPeakDay').textContent = '—';
    $('hmInsightPeakDaySub').textContent = 'Sem pagamentos confirmados no filtro';
    $('hmInsightBestWindow').textContent = '09h00 – 11h00';
    $('hmInsightBestWindowSub').textContent = 'Janela comercial padrão recomendada';
  }

  // 2. Renderiza o Mapa de Calor (7x24)
  let maxCellMetric = 0;
  for (const d of diasOrdem) {
    for (let h = 0; h < 24; h++) {
      const val = heatmapMetricMode === 'valor' ? grid[d.dow][h].valor : grid[d.dow][h].qtd;
      if (val > maxCellMetric) maxCellMetric = val;
    }
  }

  const getHeatStyle = metricVal => {
    if (!metricVal || maxCellMetric <= 0) {
      return 'background: rgba(255,255,255,0.025); color: #52525B;';
    }
    const ratio = metricVal / maxCellMetric;
    if (ratio >= 0.8) return 'background: #10B981; color: #022C22; font-weight: 700;';
    if (ratio >= 0.55) return 'background: rgba(16, 185, 129, 0.68); color: #ECFDF5;';
    if (ratio >= 0.30) return 'background: rgba(16, 185, 129, 0.42); color: #ECFDF5;';
    return 'background: rgba(16, 185, 129, 0.20); color: #D1FAE5;';
  };

  const headerHoursHtml = Array.from({ length: 24 }, (_, h) => {
    const isCom = h >= 8 && h <= 18;
    return `<th class="${isCom ? 'hm-commercial' : ''}" title="${isCom ? 'Horário comercial' : 'Fora do horário comercial'}">${String(h).padStart(2, '0')}h</th>`;
  }).join('');

  const rowsHtml = dayTotals.map(d => {
    const cellsHtml = Array.from({ length: 24 }, (_, h) => {
      const cell = grid[d.dow][h];
      const metricVal = heatmapMetricMode === 'valor' ? cell.valor : cell.qtd;
      const displayTxt = cell.qtd === 0
        ? '·'
        : heatmapMetricMode === 'valor'
          ? formatCompactBRL(cell.valor).replace('R$ ', '')
          : String(cell.qtd);
      const pctShare = totalGeralQtd > 0 ? ((cell.qtd / totalGeralQtd) * 100).toFixed(1) : '0.0';

      return `
        <td>
          <div
            class="hm-cell"
            style="${getHeatStyle(metricVal)}"
            data-day="${escapeHtml(d.completo)}"
            data-hour="${String(h).padStart(2, '0')}h às ${String((h + 1) % 24).padStart(2, '0')}h"
            data-qtd="${cell.qtd}"
            data-pct="${pctShare}"
            data-valor="${escapeHtml(cell.valor.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }))}"
          >${displayTxt}</div>
        </td>`;
    }).join('');

    const totalRowTxt = heatmapMetricMode === 'valor'
      ? formatCompactBRL(d.valor)
      : `${d.qtd}`;

    return `
      <tr>
        <td class="hm-day-label">${d.curto}</td>
        ${cellsHtml}
        <td><div class="hm-total-cell">${totalRowTxt}</div></td>
      </tr>`;
  }).join('');

  const footerTotalsHtml = hourly.map(b => {
    const txt = b.qtd === 0
      ? '0'
      : heatmapMetricMode === 'valor'
        ? formatCompactBRL(b.valor).replace('R$ ', '')
        : String(b.qtd);
    return `<td class="hm-col-total">${txt}</td>`;
  }).join('');

  const totalGeralTxt = heatmapMetricMode === 'valor'
    ? formatCompactBRL(totalGeralValor)
    : String(totalGeralQtd);

  $('paymentHeatmapWrap').innerHTML = `
    <table class="heatmap-table">
      <thead>
        <tr>
          <th></th>
          ${headerHoursHtml}
          <th>Total</th>
        </tr>
      </thead>
      <tbody>
        ${rowsHtml}
        <tr>
          <td class="hm-day-label" style="color:var(--text-muted); font-size:11px;">Total</td>
          ${footerTotalsHtml}
          <td class="hm-col-total" style="color:#34D399; font-weight:700;">${totalGeralTxt}</td>
        </tr>
      </tbody>
    </table>
  `;

  // Eventos do Tooltip Interativo
  const tooltip = $('hmFloatingTooltip');
  $('paymentHeatmapWrap').querySelectorAll('.hm-cell').forEach(el => {
    el.addEventListener('mouseenter', () => {
      tooltip.innerHTML = `
        <div style="font-weight:700; color:#fff; margin-bottom:3px;">${el.dataset.day} • ${el.dataset.hour}</div>
        <div>Pagamentos: <strong class="mono" style="color:#34D399;">${el.dataset.qtd}</strong> <span class="sub">(${el.dataset.pct}%)</span></div>
        <div>Recuperado: <strong class="mono">${el.dataset.valor}</strong></div>
      `;
      tooltip.classList.remove('hidden');
    });
    el.addEventListener('mousemove', e => {
      const offsetX = e.clientX + 230 > window.innerWidth ? -215 : 14;
      const offsetY = e.clientY + 95 > window.innerHeight ? -85 : 14;
      tooltip.style.left = `${e.clientX + offsetX}px`;
      tooltip.style.top = `${e.clientY + offsetY}px`;
    });
    el.addEventListener('mouseleave', () => {
      tooltip.classList.add('hidden');
    });
  });

  // 3. Renderiza o Gráfico Combinado de Barras (Volume) e Linha (% Acumulada)
  const top3Thresholds = [...hourly]
    .map(b => b.qtd)
    .filter(q => q > 0)
    .sort((a, b) => b - a);
  const cutoffTop3 = top3Thresholds[2] ?? top3Thresholds[top3Thresholds.length - 1] ?? 1;

  const barColors = hourly.map(b =>
    b.qtd > 0 && b.qtd >= cutoffTop3
      ? '#10B981'
      : 'rgba(124, 58, 237, 0.58)'
  );

  const maxBarQtd = Math.max(4, ...hourly.map(b => b.qtd));

  if (hourlyChartInstance) hourlyChartInstance.destroy();
  hourlyChartInstance = new Chart($('hourlyComboChart'), {
    data: {
      labels: hourly.map(b => b.label),
      datasets: [
        {
          type: 'bar',
          label: 'Pagamentos na hora (qtd)',
          data: hourly.map(b => b.qtd),
          backgroundColor: barColors,
          borderRadius: 5,
          yAxisID: 'yQtd',
          order: 2
        },
        {
          type: 'line',
          label: '% Acumulado no Dia',
          data: hourly.map(b => b.pctAcumulado),
          borderColor: '#C4B5FD',
          backgroundColor: 'rgba(196, 181, 253, 0.12)',
          borderWidth: 2.5,
          pointRadius: 3.5,
          pointHoverRadius: 6,
          pointBackgroundColor: '#8B5CF6',
          fill: true,
          tension: 0.28,
          yAxisID: 'yPct',
          order: 1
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
              const b = hourly[idx];
              if (!b) return '';
              const valFmt = Number(b.valor || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
              return [
                `Participação da hora: ${b.pctTotal}%`,
                `Receita na faixa: ${valFmt}`
              ];
            }
          }
        }
      },
      scales: {
        x: {
          ticks: { color: '#9CA3AF' },
          grid: { color: 'rgba(255,255,255,0.04)' }
        },
        yQtd: {
          type: 'linear',
          position: 'left',
          beginAtZero: true,
          suggestedMax: Math.ceil(maxBarQtd * 1.25),
          ticks: { color: '#34D399', precision: 0 },
          grid: { color: 'rgba(255,255,255,0.05)' },
          title: { display: true, text: 'Pagamentos / hora', color: '#34D399', font: { size: 11 } }
        },
        yPct: {
          type: 'linear',
          position: 'right',
          min: 0,
          max: 100,
          ticks: { color: '#C4B5FD', callback: v => `${v}%` },
          grid: { drawOnChartArea: false },
          title: { display: true, text: '% Acumulado', color: '#C4B5FD', font: { size: 11 } }
        }
      }
    }
  });
}

const DOW_NOMES = ['Domingo', 'Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado'];
const DOW_CURTOS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];

function buildDailyPaymentsFallback() {
  const validLogs = dbHistory.filter(item => {
    if (item.status !== 'enviado') return false;
    if (currentPeriod === 'day') {
      const hojeSP = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
      const diaItem = item.ultimoEnvio
        ? new Date(item.ultimoEnvio).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' })
        : '';
      if (diaItem !== hojeSP) return false;
    } else if (currentPeriod === 'week') {
      const ts = item.ultimoEnvio ? new Date(item.ultimoEnvio).getTime() : 0;
      if (Date.now() - ts > 7 * 24 * 60 * 60 * 1000) return false;
    }
    return true;
  });

  const pagos = agruparClientesCobrados(validLogs).filter(c => c.pago);
  const byDay = new Map();

  for (const p of pagos) {
    let isoDate = '';
    if (p.dataPagamento) {
      const utc = getTimeParts(p.dataPagamento, 'UTC');
      const br = getTimeParts(p.dataPagamento, 'America/Sao_Paulo');
      const isUtcMid = utc.hour === '00' && utc.minute === '00' && utc.second === '00';
      isoDate = isUtcMid ? `${utc.year}-${utc.month}-${utc.day}` : `${br.year}-${br.month}-${br.day}`;
    } else if (p.detectadoEm || p.ultimoEnvio) {
      const br = getTimeParts(p.detectadoEm || p.ultimoEnvio, 'America/Sao_Paulo');
      isoDate = `${br.year}-${br.month}-${br.day}`;
    }
    if (!isoDate) continue;

    const [y, m, d] = isoDate.split('-');
    const dow = new Date(`${isoDate}T12:00:00Z`).getUTCDay();
    const valorNum = parseFloat(String(p.valor || '0').replace(/\./g, '').replace(',', '.')) || 0;

    const cur = byDay.get(isoDate) || {
      dia: `${d}/${m}`,
      data_completa: `${d}/${m}/${y}`,
      data_ord: isoDate,
      dow,
      qtd: 0,
      valor: 0
    };
    cur.qtd += 1;
    cur.valor += valorNum;
    byDay.set(isoDate, cur);
  }

  return Array.from(byDay.values()).sort((a, b) => a.data_ord.localeCompare(b.data_ord));
}

function renderDailyPaymentsChart(data) {
  const canvas = $('dailyPaymentsChart');
  if (!canvas) return;

  const apiRows = Array.isArray(data?.dailyPayments) ? data.dailyPayments : [];
  const rows = apiRows.length > 0 ? apiRows : buildDailyPaymentsFallback();

  const totalQtd = rows.reduce((s, r) => s + Number(r.qtd || 0), 0);
  const totalVal = rows.reduce((s, r) => s + Number(r.valor || 0), 0);
  const mediaDia = rows.length > 0 ? (totalQtd / rows.length).toFixed(1).replace('.', ',') : '0';

  const badge = $('dailyPaymentsSummaryBadge');
  if (badge) {
    badge.textContent = rows.length
      ? `${totalQtd} pagos • Média ${mediaDia}/dia • ${totalVal.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}`
      : '0 pagos no período';
  }

  const maxQtd = Math.max(4, ...rows.map(r => Number(r.qtd || 0)));

  if (dailyPaymentsChartInstance) dailyPaymentsChartInstance.destroy();
  dailyPaymentsChartInstance = new Chart(canvas, {
    data: {
      labels: rows.map(r => `${r.dia} (${DOW_CURTOS[Number(r.dow)] || ''})`),
      datasets: [
        {
          type: 'bar',
          label: 'Pagamentos confirmados (qtd)',
          data: rows.map(r => Number(r.qtd || 0)),
          backgroundColor: 'rgba(16, 185, 129, 0.78)',
          hoverBackgroundColor: '#10B981',
          borderRadius: 6,
          yAxisID: 'yQtd',
          order: 2
        },
        {
          type: 'line',
          label: 'Receita Recuperada (R$)',
          data: rows.map(r => Number(r.valor || 0)),
          borderColor: '#A78BFA',
          backgroundColor: 'rgba(167, 139, 250, 0.12)',
          borderWidth: 2.2,
          pointRadius: 3.5,
          pointHoverRadius: 6,
          pointBackgroundColor: '#8B5CF6',
          tension: 0.25,
          yAxisID: 'yVal',
          order: 1
        }
      ]
    },
    options: {
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { labels: { color: '#D1D5DB' } },
        tooltip: {
          callbacks: {
            title: ctx => {
              const idx = ctx[0]?.dataIndex ?? 0;
              const r = rows[idx];
              if (!r) return '';
              return `${r.data_completa} (${DOW_NOMES[Number(r.dow)] || ''})`;
            },
            label: ctx => {
              if (ctx.dataset.yAxisID === 'yVal') {
                return ` Receita: ${Number(ctx.parsed.y || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}`;
              }
              return ` Pagamentos: ${ctx.parsed.y} baixa(s)`;
            },
            afterBody: ctx => {
              const idx = ctx[0]?.dataIndex ?? 0;
              const r = rows[idx];
              if (!r || totalQtd <= 0) return '';
              const pct = ((Number(r.qtd || 0) / totalQtd) * 100).toFixed(1);
              return `Participação no período: ${pct}%`;
            }
          }
        }
      },
      scales: {
        x: {
          ticks: { color: '#9CA3AF' },
          grid: { color: 'rgba(255,255,255,0.04)' }
        },
        yQtd: {
          type: 'linear',
          position: 'left',
          beginAtZero: true,
          suggestedMax: Math.ceil(maxQtd * 1.25),
          ticks: { color: '#34D399', precision: 0 },
          grid: { color: 'rgba(255,255,255,0.05)' },
          title: { display: true, text: 'Pagamentos / dia', color: '#34D399', font: { size: 11 } }
        },
        yVal: {
          type: 'linear',
          position: 'right',
          beginAtZero: true,
          ticks: {
            color: '#C4B5FD',
            callback: v => `R$ ${Number(v).toLocaleString('pt-BR')}`
          },
          grid: { drawOnChartArea: false },
          title: { display: true, text: 'Valor Recuperado (R$)', color: '#C4B5FD', font: { size: 11 } }
        }
      }
    }
  });
}

function csvCell(val) {
  const s = String(val ?? '').replace(/\r?\n/g, ' ').trim();
  if (s.includes(';') || s.includes('"')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function formatBRLCsv(val) {
  return Number(val || 0).toFixed(2).replace('.', ',');
}

$('btnExportDailyPayments').addEventListener('click', () => {
  const dash = lastDashboardDataCache;
  if (!dash) {
    return showToast('Aguarde o carregamento do Dashboard antes de exportar.', 'warning');
  }

  const k = dash.kpis || {};
  const cobrados = Number(k.total_clientes_cobrados ?? k.total_enviados ?? 0);
  const totalDisparos = Number(k.total_enviados ?? cobrados);
  const recuperados = Number(k.total_recuperados || 0);
  const taxaPag = cobrados > 0 ? ((recuperados / cobrados) * 100).toFixed(1).replace('.', ',') + '%' : '0,0%';
  const escopoTxt = formatMonthLabel(currentMonthFilter);
  const periodoTxt = currentPeriod === 'day' ? 'Hoje' : currentPeriod === 'week' ? '7 dias' : 'Mês / Período completo';
  const loteTxt = currentBatchFilter
    ? ($('dashboardBatchFilter')?.selectedOptions?.[0]?.textContent || currentBatchFilter)
    : 'Todos os lotes';

  const lines = [];
  const pushRow = arr => lines.push(arr.map(csvCell).join(';'));

  // 1. RESUMO EXECUTIVO & KPIs

  pushRow(['RELATORIO EXECUTIVO - DASHBOARD DE RETENCAO & RECUPERACAO (NEXT FIT)']);
  pushRow(['Escopo Mes', escopoTxt, 'Periodo', periodoTxt, 'Lote', loteTxt]);
  pushRow([]);
  pushRow(['1. INDICADORES CONSOLIDADOS (KPIs)']);
  pushRow(['Indicador', 'Valor']);
  pushRow(['Clientes Cobrados (unicos)', cobrados]);
  pushRow(['Total de Disparos na Regua', totalDisparos]);
  pushRow(['Valor Total Cobrado (R$)', formatBRLCsv(k.valor_total_cobrado)]);
  pushRow(['Clientes Pagos / Recuperados', recuperados]);
  pushRow(['Faturas em Aberto', Number(k.pendentes_verificacao || 0)]);
  pushRow(['Valor Total Recuperado (R$)', formatBRLCsv(k.valor_total_recuperado)]);
  pushRow(['Taxa de Conversao', taxaPag]);
  pushRow(['Tempo Medio para Pagar', formatarTempoMedio(k.tempo_medio_segundos)]);
  pushRow(['Churn Geral (BI)', $('biKpiChurnGeral')?.textContent || '—']);
  pushRow(['Churn Transacional Inadimplencia (BI)', $('biKpiChurnInadimplencia')?.textContent || '—']);
  pushRow(['Recuperacoes Necessarias (BI)', $('biKpiRecuperacoesNec')?.textContent || '—']);
  const custo = calcularCustosDisparos(dash);
  pushRow(['Disparos Utility (qtd)', custo.utilityCount]);
  pushRow(['Disparos Marketing (qtd)', custo.marketingCount]);
  pushRow(['Custo Utility (R$)', formatBRLCsv(custo.costUtilityBrl)]);
  pushRow(['Custo Marketing (R$)', formatBRLCsv(custo.costMarketingBrl)]);
  pushRow(['Custo Total Estimado (US$)', custo.totalUsd.toFixed(4).replace('.', ',')]);
  pushRow(['Custo Total Estimado (R$)', formatBRLCsv(custo.totalBrl)]);
  pushRow(['Cambio USD/BRL Aplicado', `${custo.effectiveUsdBrl.toFixed(4).replace('.', ',')} (${custo.rateSource})`]);
  pushRow(['ROI Estimado (Recuperado / Custo)', custo.totalBrl > 0 ? `${custo.roiMultiple.toFixed(1).replace('.', ',')}x` : '—']);
  pushRow([]);

  // 2. EVOLUÇÃO DIÁRIA: DISPAROS VS. RECUPERADOS (SEM ERROS)
  const dailyRows = Array.isArray(dash.daily) ? dash.daily : [];
  pushRow(['2. EVOLUCAO DIARIA: DISPAROS VS. RECUPERADOS']);
  pushRow(['Data', 'Disparos Enviados', 'Pagos (Recuperados)', 'Taxa Recuperacao Dia (%)']);
  for (const d of dailyRows) {
    const env = Number(d.enviados || 0);
    const rec = Number(d.recuperados || 0);
    const tx = env > 0 ? ((rec / env) * 100).toFixed(1).replace('.', ',') + '%' : '0,0%';
    pushRow([d.dia, env, rec, tx]);
  }
  pushRow([]);

  // 3. PAGAMENTOS CONFIRMADOS POR DIA
  const payRows = Array.isArray(dash.dailyPayments) ? dash.dailyPayments : [];
  const totalPayQtd = payRows.reduce((s, r) => s + Number(r.qtd || 0), 0);
  const totalPayVal = payRows.reduce((s, r) => s + Number(r.valor || 0), 0);
  let acumPay = 0;

  pushRow(['3. PAGAMENTOS CONFIRMADOS POR DIA']);
  pushRow(['Data', 'Dia da Semana', 'Pagamentos (Qtd)', 'Valor Recuperado (R$)', 'Ticket Medio (R$)', 'Participacao (%)', 'Acumulado (Qtd)']);
  for (const r of payRows) {
    const qtd = Number(r.qtd || 0);
    const val = Number(r.valor || 0);
    const ticket = qtd > 0 ? val / qtd : 0;
    const pct = totalPayQtd > 0 ? (qtd / totalPayQtd) * 100 : 0;
    acumPay += qtd;
    pushRow([
      r.data_completa,
      DOW_NOMES[Number(r.dow)] || '',
      qtd,
      formatBRLCsv(val),
      formatBRLCsv(ticket),
      pct.toFixed(1).replace('.', ',') + '%',
      acumPay
    ]);
  }
  if (payRows.length) {
    pushRow([
      'TOTAL',
      '',
      totalPayQtd,
      formatBRLCsv(totalPayVal),
      formatBRLCsv(totalPayQtd > 0 ? totalPayVal / totalPayQtd : 0),
      '100,0%',
      totalPayQtd
    ]);
  }
  pushRow([]);

  // 4. CURVA HORÁRIA (00h às 23h)
  const hourlyRows = Array.isArray(dash.hourlyDistribution) ? dash.hourlyDistribution : [];
  pushRow(['4. DISTRIBUICAO HORARIA DE PAGAMENTOS (00h - 23h)']);
  pushRow(['Faixa Horaria', 'Pagamentos (Qtd)', 'Valor Recuperado (R$)', 'Participacao Hora (%)', 'Acumulado no Dia (%)']);
  for (const h of hourlyRows) {
    pushRow([
      h.label,
      Number(h.qtd || 0),
      formatBRLCsv(h.valor),
      String(h.pctTotal ?? 0).replace('.', ',') + '%',
      String(h.pctAcumulado ?? 0).replace('.', ',') + '%'
    ]);
  }
  pushRow([]);

  // 5. MAPA DE CALOR SEMANAL (DIA DA SEMANA x HORA)
  const diasOrdem = [
    { dow: 1, nome: 'Segunda-feira' },
    { dow: 2, nome: 'Terca-feira' },
    { dow: 3, nome: 'Quarta-feira' },
    { dow: 4, nome: 'Quinta-feira' },
    { dow: 5, nome: 'Sexta-feira' },
    { dow: 6, nome: 'Sabado' },
    { dow: 0, nome: 'Domingo' }
  ];
  const hmGrid = {};
  for (const d of diasOrdem) hmGrid[d.dow] = Array(24).fill(0);
  for (const row of (dash.heatmapMatrix || [])) {
    const dow = Number(row.dow);
    const hr = Number(row.hora);
    if (hmGrid[dow] && hr >= 0 && hr < 24) hmGrid[dow][hr] += Number(row.qtd || 0);
  }

  pushRow(['5. MAPA DE CALOR SEMANAL (QUANTIDADE DE PAGAMENTOS POR DIA E HORA)']);
  pushRow(['Dia da Semana', ...Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, '0')}h`), 'Total Dia']);
  for (const d of diasOrdem) {
    const totalDia = hmGrid[d.dow].reduce((a, b) => a + b, 0);
    pushRow([d.nome, ...hmGrid[d.dow], totalDia]);
  }
  pushRow([]);

  // 6. BASE DETALHADA DE CLIENTES COBRADOS & PAGOS (EXCLUINDO ERROS)
  const validLogs = dbHistory.filter(item => {
    if (item.status !== 'enviado') return false;
    if (currentPeriod === 'day') {
      const hojeSP = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
      const diaItem = item.ultimoEnvio
        ? new Date(item.ultimoEnvio).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' })
        : '';
      if (diaItem !== hojeSP) return false;
    } else if (currentPeriod === 'week') {
      const ts = item.ultimoEnvio ? new Date(item.ultimoEnvio).getTime() : 0;
      if (Date.now() - ts > 7 * 24 * 60 * 60 * 1000) return false;
    }
    return true;
  });

  const clientesConsolidados = agruparClientesCobrados(validLogs);
  pushRow(['6. BASE DETALHADA DE CLIENTES COBRADOS E PAGOS (SEM ERROS)']);
  pushRow([
    'ID Cadastro',
    'Cliente / Proprietario',
    'Unidade (Nome Fantasia)',
    'Telefone',
    'Previsao Cancelamento',
    'Status Pagamento',
    'Data/Hora Cobranca',
    'Data/Hora Pagamento',
    'Valor (R$)',
    'Disparos na Regua',
    'Templates Disparados'
  ]);

  for (const c of clientesConsolidados) {
    const tpls = (c.templatesHistory || []).map(t => t.code).join(' | ');
    const dtCob = c.ultimoEnvio
      ? new Date(c.ultimoEnvio).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })
      : '';
    const dtPag = c.pago ? formatarHorarioPagamento(c) : '—';

    pushRow([
      c.idCadastro || '',
      c.nome || '',
      c.nomeFantasia || '',
      c.telefone || '',
      formatarDataISOParaBR(c.dataPrevisaoISO, true) || '—',
      c.pago ? 'Pago' : 'Em aberto',
      dtCob,
      dtPag,
      c.valor || '0,00',
      c.disparosCount || 1,
      tpls
    ]);
  }

  const csvContent = '\uFEFF' + lines.join('\r\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const scopeSlug = currentMonthFilter || 'todos-os-meses';
  a.href = url;
  a.download = `dashboard-retencao-${scopeSlug}.csv`;
  a.click();
  URL.revokeObjectURL(url);

  showToast(`Dashboard exportado (${clientesConsolidados.length} clientes, sem erros).`, 'success', 4000);
});

function renderDashboard(data) {
  lastDashboardDataCache = data;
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
        const fatia = formatarFatiaPrevisao(b);
        const label = `${b.batch_nome} • ${b.template_label}${fatia ? ` • ${fatia}` : ''} (${b.total_enviados})`;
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
  $('syncStatusText').textContent = `${k.pendentes_verificacao || 0} faturas em aberto`;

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
    ? data.topErrors.map(e => `<li><span class="error-text">${escapeHtml(e.motivo)}</span><strong class="mono">${e.qtd}</strong></li>`).join('')
    : '<li class="sub">Nenhum erro registrado neste período.</li>';

  renderPaymentHeatmapAndHourlyChart(data);
  renderDailyPaymentsChart(data);
  if (data?.costConfig) {
    currentCostConfig = { ...DEFAULT_COST_CONFIG, ...data.costConfig };
  }
  currentUsdRateInfo = data?.usdRate || null;
  renderCostCards(data);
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
  setSyncButtonsDisabled(true);
  updateSyncProgressBars({ running: true, current: 0, total: 0, percent: 2, novosRecuperados: 0 });
  try {
    const res = await fetch('/api/dashboard/sync-payments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        batchId: currentBatchFilter || null,
        month: currentMonthFilter || null
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro ao verificar pagamentos.');
    if (!data.started) {
      setSyncButtonsDisabled(false);
      updateSyncProgressBars({ running: false });
      return showToast('Nenhuma fatura pendente para verificar.', 'info');
    }
    startSyncPolling();
  } catch (err) {
    setSyncButtonsDisabled(false);
    updateSyncProgressBars({ running: false });
    showToast(err.message, 'error');
  }
});

/* ============================================================================
   AÇÕES DE FILA E UPLOAD
   ============================================================================ */

window.approveSheet = async id => {
  const res = await fetch(`/api/queue/approve/${id}`, { method: 'POST' });
  const data = await res.json();
  if (!res.ok) {
    showToast(data.error || 'Erro ao aprovar lote.', 'error');
  } else {
    showToast('Lote aprovado e iniciado na fila de disparos!', 'success', 3000);
  }
};

window.discardSheet = async id => {
  const ok = await showConfirmModal({
    title: 'Descartar Lote',
    message: 'Tem certeza que deseja descartar este lote da fila de preparação?',
    confirmText: 'Descartar',
    danger: true
  });
  if (ok) {
    await fetch(`/api/queue/discard/${id}`, { method: 'POST' });
    showToast('Lote descartado.', 'info', 2500);
  }
};

window.retryItem = async id => {
  await fetch(`/api/queue/retry/${id}`, { method: 'POST' });
};

$('btnRetryAllDuplicates')?.addEventListener('click', async () => {
  const sessionItems = isCurrentMonthActive() ? snapshot.items : [];
  const dupItems = sessionItems.filter(i => i.status === 'duplicado');
  if (!dupItems.length) {
    return showToast('Nenhum contato duplicado na sessão atual.', 'info');
  }

  const ok = await showConfirmModal({
    title: 'Reenviar Todos os Duplicados',
    message: `Deseja reenviar todos os ${dupItems.length} contatos duplicados desta sessão? (Clientes com @naocobrarautomaticamente ou sem fatura continuarão bloqueados automaticamente.)`,
    confirmText: `Reenviar Todos (${dupItems.length})`
  });
  if (!ok) return;

  const btn = $('btnRetryAllDuplicates');
  btn.disabled = true;
  btn.textContent = 'Reenviando...';

  try {
    const res = await fetch('/api/queue/retry-duplicates', { method: 'POST' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro ao reenviar duplicados.');

    const extras = [
      data.bloqueadosAdm ? `${data.bloqueadosAdm} bloqueados ADM` : '',
      data.semFatura ? `${data.semFatura} sem fatura` : '',
      data.erros?.length ? `${data.erros.length} erros` : ''
    ].filter(Boolean).join(' • ');

    showToast(
      `Reenvio concluído: ${data.reenviados} enviado(s) de ${data.total}${extras ? ` (${extras})` : ''}.`,
      data.reenviados > 0 ? 'success' : 'warning',
      5000
    );
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    render();
  }
});

document.querySelectorAll('.tab').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    currentTab = btn.dataset.tab;
    render();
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
    if (dialogCategoryFilter !== 'todos' && dialogCategoryFilter !== sugerido.categoria) {
      dialogCategoryFilter = 'todos';
      document.querySelectorAll('.cat-pill').forEach(b => b.classList.toggle('active', b.dataset.cat === 'todos'));
      renderDialogOptions();
    }
    $('dialogoSelect').value = sugerido.id;
  }
});

let loadSourceMode = 'powerbi';

document.querySelectorAll('.source-tab').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.source-tab').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');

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
          mesReferencia: currentMonthFilter || '',
          agenteId: $('agenteSelect').value,
          modoDialogo: $('dialogoSelect').value,
          dialogId: $('dialogoSelect').value,
          tag: $('tagInput').value,
          lote: $('loteInput').value || 0
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro ao puxar dados do Power BI');
      showToast(`Power BI sincronizado: ${data.total} clientes enviados para preparação (de ${data.totalLidoBI} lidos).`, 'success', 5000);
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
      fd.append('mesReferencia', currentMonthFilter || '');

      const res = await fetch('/api/upload', { method: 'POST', body: fd });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro ao enviar planilha.');

      $('fileInput').value = '';
      $('fileNameLabel').textContent = 'Selecionar CSV ou XLSX';
      showToast(`Planilha carregada: ${data.total} clientes em preparação.`, 'success', 4500);
    }
  } catch (err) {
    showToast(err.message, 'error', 6000);
  } finally {
    btn.disabled = false;
    btn.textContent = loadSourceMode === 'file' ? 'Carregar Planilha e Gerar Links' : 'Puxar do Power BI';
  }
});

$('btnPause').addEventListener('click', () => {
  fetch(snapshot.status === 'paused' ? '/api/queue/resume' : '/api/queue/pause', { method: 'POST' });
});

$('btnCancel').addEventListener('click', async () => {
  const ok = await showConfirmModal({
    title: 'Cancelar Disparos Pendentes',
    message: 'Deseja cancelar todos os disparos que ainda estão aguardando na fila?',
    confirmText: 'Cancelar Fila',
    danger: true
  });
  if (ok) {
    await fetch('/api/queue/cancel', { method: 'POST' });
    showToast('Fila de disparos cancelada.', 'warning');
  }
});

$('btnClear').addEventListener('click', () => {
  fetch('/api/queue/clear', { method: 'POST' });
  showToast('Sessão visual limpa.', 'info', 2500);
});

/* ============================================================================
   AGENDAMENTO DE LOTES DE DISPAROS
   ============================================================================ */

let scheduledBatches = [];
let scheduleModalContext = null;

function getSPDateTimeInput(dateObj) {
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(dateObj);
  const parts = getTimeParts(dateObj.toISOString(), 'America/Sao_Paulo');
  return { date, time: `${parts.hour}:${parts.minute}` };
}

function applySchedulePreset(preset) {
  const now = new Date();
  if (preset === 'plus1h') {
    const dt = new Date(now.getTime() + 60 * 60 * 1000);
    const { date, time } = getSPDateTimeInput(dt);
    $('scheduleDateInput').value = date;
    $('scheduleTimeInput').value = time;
    return;
  }

  const todaySP = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(now);
  const tomorrowRef = new Date(`${todaySP}T12:00:00-03:00`);
  tomorrowRef.setTime(tomorrowRef.getTime() + 24 * 60 * 60 * 1000);
  const tomorrowSP = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(tomorrowRef);

  $('scheduleDateInput').value = tomorrowSP;
  $('scheduleTimeInput').value = preset === 'tomorrow14' ? '14:00' : '09:00';
}

function openScheduleModal(ctx) {
  scheduleModalContext = ctx;
  $('scheduleError').classList.add('hidden');
  $('scheduleModalTitle').textContent = ctx.mode === 'reschedule' ? 'Reagendar Lote' : 'Agendar Lote de Disparos';
  $('scheduleModalDesc').textContent = ctx.description || '';
  $('scheduleNameInput').value = ctx.defaultName || '';
  $('btnSubmitSchedule').textContent = ctx.mode === 'reschedule' ? 'Salvar Novo Horário' : 'Confirmar Agendamento';

  if (ctx.initialRunAt) {
    const { date, time } = getSPDateTimeInput(new Date(ctx.initialRunAt));
    $('scheduleDateInput').value = date;
    $('scheduleTimeInput').value = time;
  } else {
    const brNowHour = Number(getTimeParts(new Date().toISOString(), 'America/Sao_Paulo').hour);
    applySchedulePreset(brNowHour >= 18 ? 'tomorrow09' : 'plus1h');
  }

  $('scheduleModal').classList.remove('hidden');
}

function renderScheduledDispatches() {
  const listEl = $('scheduledList');
  const countEl = $('scheduledCount');
  if (!listEl || !countEl) return;

  const pendentes = scheduledBatches.filter(s => s.status === 'agendado' || s.status === 'executando').length;
  countEl.textContent = pendentes;

  if (!scheduledBatches.length) {
    listEl.innerHTML = '<li class="sub" style="padding:4px 0;">Nenhum lote agendado.</li>';
    return;
  }

  const badgeStyle = {
    agendado: 'background:rgba(124,58,237,0.2); color:#DDD6FE;',
    executando: 'background:rgba(245,158,11,0.2); color:#FCD34D;',
    concluido: 'background:rgba(16,185,129,0.18); color:#34D399;',
    erro: 'background:rgba(244,63,94,0.18); color:#FDA4AF;',
    cancelado: 'background:rgba(255,255,255,0.08); color:#A1A1AA;'
  };
  const labelStatus = {
    agendado: 'Agendado',
    executando: 'Preparando...',
    concluido: 'Disparado',
    erro: 'Erro',
    cancelado: 'Cancelado'
  };

  listEl.innerHTML = scheduledBatches.map(s => {
    const origemTxt = s.origem === 'powerbi' ? 'Power BI (ao vivo)' : `${s.total_previsto || 0} contato(s)`;
    const runTxt = formatarDataHoraBR(s.run_at);
    const prontosTxt = s.status === 'concluido' && s.total_prontos !== null && s.total_prontos !== undefined
      ? ` • ${s.total_prontos} aprovado(s)`
      : '';

    let actions = '';
    if (s.status === 'agendado') {
      actions = `
        <div class="sheet-card-actions" style="flex-wrap:wrap;">
          <button type="button" class="btn-sm btn-retry" onclick="rescheduleBatch(${s.id})">Reagendar</button>
          <button type="button" class="btn-approve" style="padding:4px 8px; font-size:11px;" onclick="runScheduledNow(${s.id})">Executar agora</button>
          <button type="button" class="btn-sm btn-danger" onclick="cancelScheduledBatch(${s.id})">Cancelar</button>
        </div>`;
    } else if (s.status !== 'executando') {
      actions = `
        <div class="sheet-card-actions">
          <button type="button" class="btn-ghost" style="padding:2px 6px; font-size:11px;" onclick="deleteScheduledBatch(${s.id})">Remover</button>
        </div>`;
    }

    return `
      <li class="sheet-card">
        <div class="sheet-card-top" style="gap:6px;">
          <strong style="word-break:break-word;">${escapeHtml(s.nome)}</strong>
          <span class="badge" style="${badgeStyle[s.status] || ''} white-space:nowrap;">${labelStatus[s.status] || escapeHtml(s.status)}</span>
        </div>
        <div class="sheet-card-status">
          🕒 <strong>${escapeHtml(runTxt)}</strong> • ${escapeHtml(origemTxt)}${prontosTxt}
          <div class="sub mono" style="font-size:10.5px; margin-top:2px;">${escapeHtml(s.dialog_label || s.dialog_id)}</div>
          ${s.erro ? `<div class="${s.status === 'erro' ? 'error-text' : 'sub'}" style="font-size:11px; margin-top:3px;">${escapeHtml(s.erro)}</div>` : ''}
        </div>
        ${actions}
      </li>`;
  }).join('');
}

async function loadScheduledDispatches() {
  try {
    const res = await fetch('/api/schedules');
    if (!res.ok) return;
    const data = await res.json();
    scheduledBatches = data.schedules || [];
    renderScheduledDispatches();
  } catch (err) {
    console.warn('Erro ao carregar agendamentos:', err);
  }
}

window.rescheduleBatch = id => {
  const s = scheduledBatches.find(x => Number(x.id) === Number(id));
  if (!s) return;
  openScheduleModal({
    mode: 'reschedule',
    scheduleId: s.id,
    defaultName: s.nome,
    initialRunAt: s.run_at,
    description: `Escolha a nova data e hora (horário de Brasília) para "${s.nome}".`
  });
};

window.runScheduledNow = async id => {
  const s = scheduledBatches.find(x => Number(x.id) === Number(id));
  const ok = await showConfirmModal({
    title: 'Executar Lote Agora',
    message: `Deseja iniciar imediatamente a preparação e o disparo de "${s?.nome || `#${id}`}"?`,
    confirmText: 'Executar Agora'
  });
  if (!ok) return;

  try {
    const res = await fetch(`/api/schedules/${encodeURIComponent(id)}/run-now`, { method: 'POST' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro ao executar agendamento.');
    showToast('Execução iniciada! Acompanhe na fila acima.', 'success', 3500);
    loadScheduledDispatches();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.cancelScheduledBatch = async id => {
  const s = scheduledBatches.find(x => Number(x.id) === Number(id));
  const ok = await showConfirmModal({
    title: 'Cancelar Agendamento',
    message: `Cancelar o disparo agendado "${s?.nome || `#${id}`}"?`,
    confirmText: 'Cancelar Agendamento',
    danger: true
  });
  if (!ok) return;

  try {
    const res = await fetch(`/api/schedules/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro ao cancelar agendamento.');
    showToast('Agendamento cancelado.', 'info', 2500);
    loadScheduledDispatches();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.deleteScheduledBatch = async id => {
  try {
    const res = await fetch(`/api/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro ao remover registro.');
    loadScheduledDispatches();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

$('btnOpenScheduleFromForm')?.addEventListener('click', () => {
  const dialogId = $('dialogoSelect').value;
  if (!dialogId) return showToast('Selecione o template/diálogo antes de agendar.', 'warning');

  if (loadSourceMode === 'file') {
    const file = $('fileInput').files[0];
    if (!file) return showToast('Selecione uma planilha CSV ou XLSX antes de agendar.', 'warning');
    openScheduleModal({
      mode: 'form',
      source: 'file',
      defaultName: file.name,
      description: `A planilha "${file.name}" será filtrada e salva no banco até o horário escolhido (Brasília). Ao executar, faturas pagas e opt-out serão revalidados.`
    });
  } else {
    const dlgLabel = $('dialogoSelect').selectedOptions?.[0]?.textContent || dialogId;
    openScheduleModal({
      mode: 'form',
      source: 'powerbi',
      defaultName: '',
      description: `No horário escolhido (Brasília), o servidor vai consultar o Power BI em tempo real com os filtros selecionados e disparar "${dlgLabel}". Certifique-se de que Power BI e ADM estejam conectados.`
    });
  }
});

$('btnRefreshSchedules')?.addEventListener('click', loadScheduledDispatches);
$('btnCloseScheduleModal')?.addEventListener('click', () => $('scheduleModal').classList.add('hidden'));
$('btnCancelSchedule')?.addEventListener('click', () => $('scheduleModal').classList.add('hidden'));

document.querySelectorAll('.sched-preset-btn').forEach(btn => {
  btn.addEventListener('click', () => applySchedulePreset(btn.dataset.preset));
});

$('scheduleForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  if (!scheduleModalContext) return;

  const dateVal = $('scheduleDateInput').value;
  const timeVal = $('scheduleTimeInput').value;
  if (!dateVal || !timeVal) {
    $('scheduleError').textContent = 'Informe data e horário.';
    $('scheduleError').classList.remove('hidden');
    return;
  }

  const runAt = `${dateVal}T${timeVal}`;
  const nomeLote = $('scheduleNameInput').value.trim();
  const btn = $('btnSubmitSchedule');
  btn.disabled = true;
  $('scheduleError').classList.add('hidden');

  try {
    let res;
    if (scheduleModalContext.mode === 'reschedule') {
      res = await fetch(`/api/schedules/${encodeURIComponent(scheduleModalContext.scheduleId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runAt, nomeLote })
      });
    } else if (scheduleModalContext.mode === 'sheet') {
      res = await fetch(`/api/schedules/from-sheet/${encodeURIComponent(scheduleModalContext.sheetId)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runAt, nomeLote })
      });
    } else if (scheduleModalContext.source === 'file') {
      const file = $('fileInput').files[0];
      if (!file) throw new Error('Selecione novamente a planilha CSV ou XLSX.');
      const fd = new FormData();
      fd.append('file', file);
      fd.append('runAt', runAt);
      fd.append('nomeLote', nomeLote);
      fd.append('agenteId', $('agenteSelect').value);
      fd.append('tag', $('tagInput').value);
      fd.append('dialogId', $('dialogoSelect').value);
      fd.append('filtro', $('filtroSelect').value);
      fd.append('dataCancelamentoInicio', $('dataCancelamentoInicio').value || '');
      fd.append('dataCancelamentoFim', $('dataCancelamentoFim').value || '');
      fd.append('lote', $('loteInput').value || 0);
      fd.append('mesReferencia', currentMonthFilter || '');
      res = await fetch('/api/schedules/upload', { method: 'POST', body: fd });
    } else {
      res = await fetch('/api/schedules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          runAt,
          nomeLote,
          filtro: $('filtroSelect').value,
          dataCancelamentoInicio: $('dataCancelamentoInicio').value || '',
          dataCancelamentoFim: $('dataCancelamentoFim').value || '',
          mesReferencia: currentMonthFilter || '',
          agenteId: $('agenteSelect').value,
          dialogId: $('dialogoSelect').value,
          tag: $('tagInput').value,
          lote: $('loteInput').value || 0
        })
      });
    }

    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro ao salvar agendamento.');

    if (scheduleModalContext.mode === 'form' && scheduleModalContext.source === 'file') {
      $('fileInput').value = '';
      $('fileNameLabel').textContent = 'Selecionar CSV ou XLSX';
    }

    $('scheduleModal').classList.add('hidden');
    showToast(
      scheduleModalContext.mode === 'reschedule'
        ? 'Agendamento atualizado!'
        : `Lote agendado para ${formatarDataHoraBR(data.schedule.run_at)}!`,
      'success',
      4500
    );
    await loadScheduledDispatches();
  } catch (err) {
    $('scheduleError').textContent = err.message;
    $('scheduleError').classList.remove('hidden');
  } finally {
    btn.disabled = false;
  }
});

/* ============================================================================
   AUTENTICAÇÃO NEXT FIT, POWER BI E CHATGURU WEB
   ============================================================================ */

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
  const ok = await showConfirmModal({
    title: 'Encerrar Sessão',
    message: 'Deseja sair do painel administrativo Next Fit?',
    confirmText: 'Sair',
    danger: true
  });
  if (!ok) return;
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
              <strong>${escapeHtml(r.nome)}</strong> <span class="mono sub">${escapeHtml(r.tel)}</span>
              <div class="sub">${escapeHtml(r.status)} • ${escapeHtml(r.info)}</div>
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
    const ok = await showConfirmModal({
      title: 'Desconectar Power BI',
      message: `Deseja desconectar a conta Microsoft Power BI (${data.userEmail})?`,
      confirmText: 'Desconectar',
      danger: true
    });
    if (ok) {
      await fetch('/api/powerbi/logout', { method: 'POST' });
      await refreshPbiStatus();
      showToast('Conta Power BI desconectada.', 'info');
    }
    return;
  }

  const startRes = await fetch('/api/powerbi/device-login', { method: 'POST' });
  const startData = await startRes.json();
  if (!startRes.ok) return showToast(startData.error || 'Erro ao iniciar login Power BI', 'error');

  $('pbiVerifyLink').href = startData.verificationUri;
  $('pbiUserCode').textContent = startData.userCode;
  $('pbiDeviceBox').classList.remove('hidden');
  showToast('Código Microsoft gerado! Autorize no link exibido à esquerda.', 'info', 5000);

  const poll = setInterval(async () => {
    const st = await (await fetch('/api/powerbi/status')).json();
    if (st.authenticated || !st.pendingDeviceCode) {
      clearInterval(poll);
      await refreshPbiStatus();
      if (st.authenticated) showToast('Power BI conectado com sucesso!', 'success');
    }
  }, 3000);
});

document.addEventListener('click', e => {
  if (!e.target.closest('.search-box')) $('searchResults').classList.add('hidden');
});

/* ============================================================================
   COACHING & AUDITORIA IA
   ============================================================================ */

let cachedAuditsList = [];
let currentRenderedAudit = null;

function formatarDataHoraBR(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

let cg2faRequired = false;

function resetCgModalState() {
  cg2faRequired = false;
  $('cgLoginError').classList.add('hidden');
  $('cg2faBox').classList.add('hidden');
  $('cg2faInput').value = '';
  $('cgEmailInput').disabled = false;
  $('cgPasswordInput').disabled = false;
  $('btnSubmitCgLogin').textContent = 'Conectar ChatGuru';
}

$('cgWebPill').addEventListener('click', async () => {
  const res = await fetch('/api/chatguru-web/status');
  const data = await res.json();
  if (data.connected) {
    const ok = await showConfirmModal({
      title: 'Desconectar ChatGuru Web',
      message: `Deseja desconectar a sessão web compartilhada do ChatGuru (${data.userEmail})?`,
      confirmText: 'Desconectar',
      danger: true
    });
    if (ok) {
      await fetch('/api/chatguru-web/logout', { method: 'POST' });
      await refreshCgWebStatus();
      showToast('Sessão ChatGuru desconectada.', 'info');
    }
    return;
  }
  resetCgModalState();
  $('cgLoginModal').classList.remove('hidden');
});

$('btnCloseCgModal').addEventListener('click', () => {
  resetCgModalState();
  $('cgLoginModal').classList.add('hidden');
});

$('cgLoginForm').addEventListener('submit', async e => {
  e.preventDefault();
  $('cgLoginError').classList.add('hidden');
  const btn = $('btnSubmitCgLogin');
  btn.disabled = true;
  btn.textContent = cg2faRequired ? 'Validando 2FA...' : 'Conectando...';
  try {
    const res = await fetch('/api/chatguru-web/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: $('cgEmailInput').value,
        password: $('cgPasswordInput').value,
        twoFactorCode: cg2faRequired ? $('cg2faInput').value : '',
        sessionCookie: $('cgCookieInput').value
      })
    });
    const data = await res.json();

    if (data.requires2fa) {
      cg2faRequired = true;
      $('cgEmailInput').disabled = true;
      $('cgPasswordInput').disabled = true;
      $('cg2faHint').textContent = data.hint || 'Digite o código 2FA enviado pelo ChatGuru.';
      $('cg2faBox').classList.remove('hidden');
      $('cg2faInput').focus();
      btn.textContent = 'Confirmar Código 2FA';
      return;
    }

    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'Falha ao conectar no ChatGuru');
    }

    resetCgModalState();
    $('cgLoginModal').classList.add('hidden');
    $('cgPasswordInput').value = '';
    $('cgCookieInput').value = '';
    await refreshCgWebStatus();
    showToast('ChatGuru Web conectado e salvo para toda a equipe!', 'success');
    if (currentSection === 'coaching') await loadCoachingState();
  } catch (err) {
    $('cgLoginError').textContent = err.message;
    $('cgLoginError').classList.remove('hidden');
    btn.textContent = cg2faRequired ? 'Confirmar Código 2FA' : 'Conectar ChatGuru';
  } finally {
    btn.disabled = false;
  }
});

$('btnAddAgentModal').addEventListener('click', () => $('addAgentModal').classList.remove('hidden'));
$('btnCloseAddAgentModal').addEventListener('click', () => $('addAgentModal').classList.add('hidden'));

$('addAgentForm').addEventListener('submit', async e => {
  e.preventDefault();
  const id = $('newAgentIdInput').value.trim();
  const nome = $('newAgentNameInput').value.trim();
  const res = await fetch('/api/chatguru-web/agents', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, nome })
  });
  const data = await res.json();
  if (!res.ok) return showToast(data.error || 'Erro ao adicionar agente', 'error');
  $('newAgentIdInput').value = '';
  $('newAgentNameInput').value = '';
  $('addAgentModal').classList.add('hidden');
  showToast('Agente adicionado com sucesso!', 'success');
  await loadCoachingState();
  $('auditAgentSelect').value = id;
  await loadAuditsForSelectedAgent();
});

$('btnOpenGeminiKey').addEventListener('click', () => {
  $('geminiKeyBanner').classList.toggle('hidden');
});

$('btnSaveGeminiKey').addEventListener('click', async () => {
  const apiKey = $('geminiApiKeyInput').value.trim();
  if (!apiKey) return showToast('Cole a chave da API do Gemini.', 'warning');
  const res = await fetch('/api/ai-coach/gemini-key', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiKey })
  });
  const data = await res.json();
  if (!res.ok) return showToast(data.error || 'Erro ao salvar chave', 'error');
  $('geminiApiKeyInput').value = '';
  $('geminiKeyBanner').classList.add('hidden');
  showToast('Chave do Google Gemini salva com sucesso!', 'success');
});

function renderKnowledgeBase(kb) {
  if (!kb || !kb.playbook_json) {
    $('kbMetaSub').textContent = 'Nenhuma base treinada ainda.';
    return;
  }
  const p = kb.playbook_json;
  const dt = formatarDataHoraBR(kb.updated_at);
  $('kbMetaSub').textContent = `Atualizado em ${dt} • ${kb.chats_analyzed} chats e ${kb.audios_analyzed} áudios acumulados`;

  const pilaresHtml = (p.pilares_reversao || []).map(pl => `
    <div style="margin-bottom:8px;">
      <strong>• ${escapeHtml(pl.titulo)}:</strong> ${escapeHtml(pl.descricao)}
      ${pl.exemplo_real ? `<div class="sub" style="margin-top:2px;">Ex.: "${escapeHtml(pl.exemplo_real)}"</div>` : ''}
    </div>`).join('');

  const objecoesHtml = (p.contorno_objecoes || []).map(o => `
    <div style="margin-bottom:10px;">
      <strong>Objeção: ${escapeHtml(o.objecao)}</strong>
      <div class="sub">${escapeHtml(o.como_ele_responde)}</div>
      ${o.script_modelo ? `<div class="script-quote" style="margin-top:4px;">${escapeHtml(o.script_modelo)}</div>` : ''}
    </div>`).join('');

  const regrasHtml = (p.regras_de_ouro || []).map(r => `<div>✓ ${escapeHtml(r)}</div>`).join('');

  $('kbContentBox').innerHTML = `
    <div class="coach-block">
      <h4>Resumo do Estilo Benchmark</h4>
      <div>${escapeHtml(p.resumo_executivo || '')}</div>
    </div>
    <div class="coach-block">
      <h4>Pilares de Reversão</h4>
      ${pilaresHtml || '<div class="sub">—</div>'}
    </div>
    <div class="coach-block">
      <h4>Contorno de Objeções &amp; Scripts</h4>
      ${objecoesHtml || '<div class="sub">—</div>'}
    </div>
    <div class="coach-block">
      <h4>Regras de Ouro</h4>
      ${regrasHtml || '<div class="sub">—</div>'}
    </div>
  `;
}

function buildAuditMarkdown(audit) {
  const r = audit.report_json || {};
  const dataFmt = formatarDataHoraBR(audit.created_at);
  const ev = r.evolucao || {};

  const lines = [
    `# Auditoria de Retenção — ${audit.agent_name}`,
    `**Data/Hora:** ${dataFmt} | **Score IA:** ${audit.score_geral}/100 | **Amostra:** ${audit.chats_analyzed} chats e ${audit.audios_analyzed} áudios`,
    ``,
    `## Diagnóstico Geral`,
    `${r.diagnostico_geral || ''}`,
    ``
  ];

  if (ev.tem_historico) {
    const sinal = ev.delta_score > 0 ? `+${ev.delta_score}` : `${ev.delta_score}`;
    lines.push(
      `## Evolução vs. Análise Anterior (${ev.data_auditoria_anterior} • Score ${ev.score_anterior} -> ${audit.score_geral} [${sinal} pts])`,
      `${ev.resumo_evolucao || ''}`,
      ``,
      `### O que melhorou`,
      ...(ev.o_que_melhorou || []).map(i => `- ${i}`),
      ``,
      `### O que piorou ou persistiu`,
      ...(ev.o_que_piorou_ou_persistiu || []).map(i => `- ${i}`),
      ``
    );
  }

  lines.push(
    `## Pontos Fortes`,
    ...(r.pontos_fortes || []).map(p => `- ${p}`),
    ``,
    `## Gaps vs. Central de Conhecimento`,
    ...(r.gaps_principais || []).map(g => `- **${g.gap}**: ${g.impacto} -> *Como corrigir:* ${g.como_corrigir}`),
    ``,
    `## Plano de Ação Semanal`,
    ...(r.plano_acao_semanal || []).map((a, idx) => `${idx + 1}. ${a}`),
    ``,
    `## Análise Conversa por Conversa`,
    ...(r.analise_por_chat || []).flatMap(c => [
      `### ${c.cliente_nome} [${(c.avaliacao || '').toUpperCase()}]`,
      `- **O que aconteceu:** ${c.o_que_aconteceu}`,
      `- **Melhoria sugerida:** ${c.o_que_melhorar}`,
      c.mensagem_sugerida ? `- **Script sugerido:** "${c.mensagem_sugerida}"` : '',
      ``
    ])
  );

  return lines.join('\n');
}

window.downloadAuditMarkdown = () => {
  if (!currentRenderedAudit) return;
  const md = buildAuditMarkdown(currentRenderedAudit);
  const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const slug = String(currentRenderedAudit.agent_name || 'agente').toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const dt = formatarDataHoraBR(currentRenderedAudit.created_at).replace(/[/: ]+/g, '-');
  a.href = url;
  a.download = `auditoria-${slug}-${dt}.md`;
  a.click();
  URL.revokeObjectURL(url);
};

window.copyAudit1on1 = async btn => {
  if (!currentRenderedAudit) return;
  const r = currentRenderedAudit.report_json || {};
  const ev = r.evolucao || {};
  const dataFmt = formatarDataHoraBR(currentRenderedAudit.created_at);
  const deltaTxt = ev.tem_historico
    ? ` (${ev.delta_score >= 0 ? `+${ev.delta_score}` : ev.delta_score} pts vs. ${ev.data_auditoria_anterior})`
    : '';

  const texto = [
    `*Feedback de Retenção — ${currentRenderedAudit.agent_name}* (${dataFmt})`,
    `*Score IA:* ${currentRenderedAudit.score_geral}/100${deltaTxt}`,
    ``,
    `*Pontos Fortes:*`,
    ...(r.pontos_fortes || []).map(p => `• ${p}`),
    ``,
    `*Pontos de Melhoria:*`,
    ...(r.gaps_principais || []).map(g => `• *${g.gap}:* ${g.como_corrigir}`),
    ``,
    `*Foco da Semana:*`,
    ...(r.plano_acao_semanal || []).map(a => `• ${a}`)
  ].join('\n');

  await navigator.clipboard.writeText(texto);
  const orig = btn.textContent;
  btn.textContent = 'Copiado ✓';
  showToast('Resumo 1:1 copiado para a área de transferência.', 'success', 2500);
  setTimeout(() => { btn.textContent = orig; }, 1800);
};

window.exportAuditPdf = () => {
  if (!currentRenderedAudit) return;
  const r = currentRenderedAudit.report_json || {};
  const ev = r.evolucao || {};
  const dataFmt = formatarDataHoraBR(currentRenderedAudit.created_at);
  const win = window.open('', '_blank', 'width=920,height=780');
  if (!win) return showToast('Permita pop-ups no navegador para exportar o PDF.', 'warning');

  const evolucaoSection = ev.tem_historico ? `
    <div class="box">
      <h3>Evolução vs. Análise Anterior (${escapeHtml(ev.data_auditoria_anterior)} • Score ${ev.score_anterior} → ${currentRenderedAudit.score_geral})</h3>
      <p>${escapeHtml(ev.resumo_evolucao || '')}</p>
      <div class="grid2">
        <div><strong>O que melhorou:</strong><ul>${(ev.o_que_melhorou || []).map(i => `<li>${escapeHtml(i)}</li>`).join('')}</ul></div>
        <div><strong>O que piorou ou persistiu:</strong><ul>${(ev.o_que_piorou_ou_persistiu || []).map(i => `<li>${escapeHtml(i)}</li>`).join('')}</ul></div>
      </div>
    </div>` : '';

  win.document.write(`
    <!DOCTYPE html>
    <html lang="pt-BR">
    <head>
      <meta charset="UTF-8" />
      <title>Auditoria IA — ${escapeHtml(currentRenderedAudit.agent_name)}</title>
      <style>
        body { font-family: Arial, sans-serif; color: #111827; padding: 28px; line-height: 1.5; }
        .header { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #6D28D9; padding-bottom: 12px; margin-bottom: 18px; }
        .score { font-size: 28px; font-weight: bold; color: #6D28D9; }
        .box { border: 1px solid #E5E7EB; border-radius: 8px; padding: 14px; margin-bottom: 14px; background: #F9FAFB; }
        .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
        h1 { font-size: 20px; margin: 0; }
        h3 { font-size: 14px; margin: 0 0 8px; color: #4C1D95; }
        ul { margin: 6px 0 0 18px; padding: 0; }
        li { margin-bottom: 4px; font-size: 13px; }
        .chat { border: 1px solid #E5E7EB; border-radius: 8px; padding: 12px; margin-bottom: 10px; page-break-inside: avoid; }
        .script { background: #ECFDF5; border-left: 3px solid #10B981; padding: 8px; margin-top: 6px; font-size: 12.5px; white-space: pre-wrap; }
      </style>
    </head>
    <body>
      <div class="header">
        <div>
          <h1>Relatório de Coaching IA — ${escapeHtml(currentRenderedAudit.agent_name)}</h1>
          <div>Gerado em ${escapeHtml(dataFmt)} • ${currentRenderedAudit.chats_analyzed} chats e ${currentRenderedAudit.audios_analyzed} áudios</div>
        </div>
        <div class="score">${currentRenderedAudit.score_geral}/100</div>
      </div>
      <div class="box"><h3>Diagnóstico Geral</h3><p>${escapeHtml(r.diagnostico_geral || '')}</p></div>
      ${evolucaoSection}
      <div class="grid2">
        <div class="box"><h3>Pontos Fortes</h3><ul>${(r.pontos_fortes || []).map(i => `<li>${escapeHtml(i)}</li>`).join('')}</ul></div>
        <div class="box"><h3>Gaps vs. Central de Conhecimento</h3><ul>${(r.gaps_principais || []).map(g => `<li><strong>${escapeHtml(g.gap)}:</strong> ${escapeHtml(g.como_corrigir)}</li>`).join('')}</ul></div>
      </div>
      <div class="box"><h3>Plano de Ação Semanal</h3><ul>${(r.plano_acao_semanal || []).map(i => `<li>${escapeHtml(i)}</li>`).join('')}</ul></div>
      <h3>Análise Conversa por Conversa</h3>
      ${(r.analise_por_chat || []).map(c => `
        <div class="chat">
          <strong>${escapeHtml(c.cliente_nome)} (${escapeHtml(c.avaliacao || '')})</strong>
          <div>${escapeHtml(c.o_que_aconteceu)}</div>
          <div><strong>Melhoria:</strong> ${escapeHtml(c.o_que_melhorar)}</div>
          ${c.mensagem_sugerida ? `<div class="script"><strong>Sugestão:</strong> ${escapeHtml(c.mensagem_sugerida)}</div>` : ''}
        </div>`).join('')}
      <script>window.onload = () => { window.print(); };<\/script>
    </body>
    </html>
  `);
  win.document.close();
};

function renderAuditReport(audit) {
  currentRenderedAudit = audit;
  if (!audit || !audit.report_json) return;
  const r = audit.report_json;
  const ev = r.evolucao || {};
  const score = Number(r.score_geral || audit.score_geral || 0);
  const scoreColor = score >= 80 ? '#34D399' : score >= 60 ? '#FBBF24' : '#FDA4AF';
  const dataAuditFmt = formatarDataHoraBR(audit.created_at);

  let deltaBadge = '';
  if (ev.tem_historico) {
    const d = Number(ev.delta_score || 0);
    const dColor = d > 0
      ? 'background:rgba(16,185,129,0.16);color:#34D399;'
      : d < 0
        ? 'background:rgba(244,63,94,0.16);color:#FDA4AF;'
        : 'background:rgba(255,255,255,0.08);color:#A1A1AA;';
    const dLabel = d > 0 ? `+${d} pts` : `${d} pts`;
    deltaBadge = `<div class="badge" style="${dColor} margin-top:4px;">${dLabel} vs. anterior</div>`;
  }

  const evolucaoHtml = ev.tem_historico ? `
    <div class="coach-block" style="border-color:rgba(139,92,246,0.35); background:rgba(124,58,237,0.06);">
      <h4>Evolução vs. Auditoria Anterior (${escapeHtml(ev.data_auditoria_anterior)} • Score ${ev.score_anterior} → ${score})</h4>
      <div style="margin-bottom:8px;">${escapeHtml(ev.resumo_evolucao || '')}</div>
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
        <div>
          <strong style="color:#34D399; font-size:11.5px;">O que melhorou:</strong>
          ${(ev.o_que_melhorou || []).map(m => `<div class="sub" style="color:#D1FAE5;">✓ ${escapeHtml(m)}</div>`).join('') || '<div class="sub">—</div>'}
        </div>
        <div>
          <strong style="color:#FDA4AF; font-size:11.5px;">O que piorou ou persistiu:</strong>
          ${(ev.o_que_piorou_ou_persistiu || []).map(p => `<div class="sub" style="color:#FECDD3;">• ${escapeHtml(p)}</div>`).join('') || '<div class="sub">—</div>'}
        </div>
      </div>
    </div>` : '';

  const fortesHtml = (r.pontos_fortes || []).map(f => `<div>✓ ${escapeHtml(f)}</div>`).join('');
  const gapsHtml = (r.gaps_principais || []).map(g => `
    <div style="margin-bottom:8px;">
      <strong style="color:#FDA4AF;">• ${escapeHtml(g.gap)}</strong>
      <div class="sub">${escapeHtml(g.impacto)}</div>
      <div style="color:#DDD6FE; margin-top:2px;">Ação: ${escapeHtml(g.como_corrigir)}</div>
    </div>`).join('');

  const chatsHtml = (r.analise_por_chat || []).map(c => {
    const badgeColor = c.avaliacao === 'bom'
      ? 'background:rgba(16,185,129,0.16);color:#34D399;'
      : c.avaliacao === 'critico'
        ? 'background:rgba(244,63,94,0.16);color:#FDA4AF;'
        : 'background:rgba(245,158,11,0.16);color:#FBBF24;';
    const chatLink = c.chat_id ? `https://s22.chatguru.app/chats#${encodeURIComponent(c.chat_id)}` : null;

    return `
      <div class="chat-audit-card">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
          <div>
            <strong>${escapeHtml(c.cliente_nome)}</strong>
            <span class="badge" style="${badgeColor} margin-left:6px;">${escapeHtml(c.avaliacao || 'oportunidade')}</span>
          </div>
          ${chatLink ? `<a class="btn-sm btn-link" href="${chatLink}" target="_blank">Abrir Chat</a>` : ''}
        </div>
        <div class="sub">${escapeHtml(c.o_que_aconteceu)}</div>
        <div><strong>Melhoria vs. Central:</strong> ${escapeHtml(c.o_que_melhorar)}</div>
        ${c.mensagem_sugerida ? `<div class="script-quote"><strong>Sugestão para enviar agora:</strong>\n${escapeHtml(c.mensagem_sugerida)}</div>` : ''}
      </div>`;
  }).join('');

  $('auditResultBox').innerHTML = `
    <div style="display:flex; flex-direction:column; gap:12px;">
      <div class="coach-block" style="display:flex; justify-content:space-between; align-items:flex-start; flex-wrap:wrap; gap:14px;">
        <div style="flex:1; min-width:240px;">
          <h4 style="margin-bottom:4px;">Relatório: ${escapeHtml(audit.agent_name)} • ${escapeHtml(dataAuditFmt)}</h4>
          <div>${escapeHtml(r.diagnostico_geral || '')}</div>
          <div class="sub" style="margin-top:6px;">${audit.chats_analyzed} chats e ${audit.audios_analyzed} áudios analisados</div>
          <div class="toolbar-group" style="margin-top:10px;">
            <button type="button" class="btn-sm btn-retry" onclick="exportAuditPdf()">Exportar PDF</button>
            <button type="button" class="btn-sm btn-retry" onclick="downloadAuditMarkdown()">Baixar (.md)</button>
            <button type="button" class="btn-sm btn-link" onclick="copyAudit1on1(this)">Copiar Resumo 1:1</button>
          </div>
        </div>
        <div style="text-align:center; min-width:96px;">
          <div class="mono" style="font-size:30px; font-weight:700; color:${scoreColor};">${score}</div>
          <div class="sub">Score IA</div>
          ${deltaBadge}
        </div>
      </div>

      ${evolucaoHtml}

      <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px;">
        <div class="coach-block">
          <h4 style="color:#34D399;">Pontos Fortes</h4>
          ${fortesHtml || '<div class="sub">—</div>'}
        </div>
        <div class="coach-block">
          <h4 style="color:#FDA4AF;">Gaps vs. Central</h4>
          ${gapsHtml || '<div class="sub">—</div>'}
        </div>
      </div>

      <h4 style="font-size:12px; text-transform:uppercase; letter-spacing:0.04em; color:var(--text-muted); margin-top:4px;">Análise Conversa por Conversa</h4>
      ${chatsHtml || '<div class="sub">Nenhuma conversa detalhada.</div>'}
    </div>
  `;
}

async function refreshCgWebStatus() {
  try {
    const res = await fetch('/api/chatguru-web/status');
    const data = await res.json();
    const pill = $('cgWebPill');
    const label = $('cgWebLabel');
    if (!pill) return;

    if (data.connected) {
      pill.classList.add('connected');
      if (label) label.textContent = `Guru: ${data.userEmail || 'Conectado'}`;
    } else {
      pill.classList.remove('connected');
      if (label) label.textContent = 'ChatGuru';
    }
  } catch (err) {
    console.warn('Erro ao verificar status do ChatGuru:', err);
  }
}

async function loadAuditsForSelectedAgent() {
  const agentId = $('auditAgentSelect').value;
  const url = `/api/ai-coach/audits${agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''}`;
  const res = await fetch(url);
  if (!res.ok) return;
  const data = await res.json();
  cachedAuditsList = data.audits || [];

  if (!cachedAuditsList.length) {
    currentRenderedAudit = null;
    $('auditHistoryBar').innerHTML = '';
    $('auditResultBox').innerHTML = `<div class="empty" style="padding:28px 12px;">Nenhuma auditoria salva para este agente ainda. Clique em <strong>Analisar Agente</strong> para gerar a primeira.</div>`;
    return;
  }

  $('auditHistoryBar').innerHTML = `
    <span class="sub">Relatórios salvos (${cachedAuditsList.length}):</span>
    <select id="savedAuditSelect" class="toolbar-select" style="max-width:360px;">
      ${cachedAuditsList.map((a, idx) => {
        const dt = formatarDataHoraBR(a.created_at);
        return `<option value="${idx}">${dt} • ${escapeHtml(a.agent_name)} (Score ${a.score_geral})</option>`;
      }).join('')}
    </select>`;

  $('savedAuditSelect').addEventListener('change', e => {
    renderAuditReport(cachedAuditsList[Number(e.target.value)]);
  });

  renderAuditReport(cachedAuditsList[0]);
}

async function loadCoachingState() {
  try {
    const sel = $('auditAgentSelect');
    const selectedAgent = sel?.value || '';
    const url = `/api/ai-coach/state${selectedAgent ? `?agentId=${encodeURIComponent(selectedAgent)}` : ''}`;
    const res = await fetch(url);
    if (!res.ok) return;
    const data = await res.json();

    if (!data.config?.geminiConfigured) {
      $('geminiKeyBanner').classList.remove('hidden');
    }

    const agents = (data.agents || []).filter(a => !a.isReference);
    if (sel && agents.length) {
      sel.innerHTML = '<option value="">Selecione um agente...</option>' +
        agents.map(a => {
          const suffix = a.id.slice(-4);
          const displayName = a.nome.includes(suffix) ? a.nome : `${a.nome} (${suffix})`;
          return `<option value="${escapeHtml(a.id)}">${escapeHtml(displayName)}</option>`;
        }).join('');
      if (selectedAgent && agents.some(a => a.id === selectedAgent)) {
        sel.value = selectedAgent;
      }
    }

    if (data.knowledgeBase) renderKnowledgeBase(data.knowledgeBase);
    await loadAuditsForSelectedAgent();
  } catch (err) {
    console.error('Erro ao carregar Coaching IA:', err);
  }
}

$('auditAgentSelect').addEventListener('change', () => loadAuditsForSelectedAgent());

$('btnUpdateKnowledge').addEventListener('click', async () => {
  const btn = $('btnUpdateKnowledge');
  btn.disabled = true;
  btn.textContent = 'Atualizando Base...';
  try {
    const res = await fetch('/api/ai-coach/update-knowledge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxChats: 15 })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro ao atualizar conhecimento');
    renderKnowledgeBase(data.knowledgeBase);
    showToast('Central de Conhecimento atualizada com sucesso!', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Atualizar Conhecimento';
  }
});

$('btnRunAudit').addEventListener('click', async () => {
  const sel = $('auditAgentSelect');
  const agentId = sel.value;
  if (!agentId) return showToast('Selecione o agente que deseja auditar.', 'warning');
  const agentName = sel.options[sel.selectedIndex]?.text.replace(/\s*\([a-f0-9]{4}\)$/i, '') || 'Agente';
  const maxChats = Number($('auditSampleCount').value || 15);

  const btn = $('btnRunAudit');
  btn.disabled = true;
  btn.textContent = 'Analisando...';
  try {
    const res = await fetch('/api/ai-coach/audit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId, agentName, maxChats })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro ao auditar agente');
    await loadAuditsForSelectedAgent();
    renderAuditReport(data.audit);
    showToast(`Auditoria de ${agentName} concluída!`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Analisar Agente';
  }
});

// Fecha modais ao pressionar ESC ou clicar fora do cartão
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    ['confirmModal', 'editTemplateModal', 'cgLoginModal', 'addAgentModal', 'lgpdModal', 'dialogsModal', 'scheduleModal'].forEach(id => {
      const el = $(id);
      if (el && !el.classList.contains('hidden')) {
        el.querySelector('.close-modal')?.click();
      }
    });
  }
});

document.querySelectorAll('.modal').forEach(modalEl => {
  modalEl.addEventListener('click', e => {
    if (e.target === modalEl) {
      modalEl.querySelector('.close-modal')?.click();
    }
  });
});

init();