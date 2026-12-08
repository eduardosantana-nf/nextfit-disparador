let currentTab = 'na_fila';
let snapshot = { status: 'idle', items: [], counts: {}, sheetQueue: [], activeSheet: null, countdown: 0 };

const $ = id => document.getElementById(id);

async function init() {
  const res = await fetch('/api/config');
  const cfg = await res.json();

  $('agenteSelect').innerHTML = cfg.agentes
    .map(a => `<option value="${a.id}">${a.nome}</option>`)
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
}

function updateAuthUI(auth) {
  const btn = $('btnAuth');
  const label = $('authLabel');
  if (auth && auth.connected) {
    btn.classList.add('connected');
    btn.classList.remove('disconnected');
    label.textContent = auth.userEmail;
  } else {
    btn.classList.remove('connected');
    btn.classList.add('disconnected');
    label.textContent = 'Conectar Next Fit';
  }
}

function render() {
  const c = snapshot.counts || {};
  $('cnt-na_fila').textContent = (c.na_fila || 0) + (c.processando || 0);
  $('cnt-enviado').textContent = c.enviado || 0;
  $('cnt-duplicado').textContent = c.duplicado || 0;
  $('cnt-erro').textContent = c.erro || 0;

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
      : 'Processando contato atual...';
  } else {
    $('activeSheetBox').classList.add('hidden');
  }

  $('queuedCount').textContent = snapshot.sheetQueue.length;
  $('queuedSheetsList').innerHTML = snapshot.sheetQueue
    .map(s => `<li><span>${s.fileName}</span><span class="mono">${s.total}</span></li>`)
    .join('');

  renderTable();
}

function renderTable() {
  const items = snapshot.items.filter(i =>
    currentTab === 'na_fila' ? (i.status === 'na_fila' || i.status === 'processando') : i.status === currentTab
  );

  if (!items.length) {
    $('tableBody').innerHTML = `<tr><td colspan="5" class="empty">Nenhum contato nesta aba.</td></tr>`;
    return;
  }

  $('tableBody').innerHTML = items.map(item => {
    let detalhe = '<span class="sub">Aguardando na fila</span>';
    let acoes = '';

    if (item.status === 'processando') {
      detalhe = '<span class="ok-text">Processando agora...</span>';
    } else if (item.status === 'enviado') {
      detalhe = `<span class="ok-text">Enviado (${item.dialogLabel || 'OK'})</span>`;
      if (item.chatUrl) {
        acoes = `<a class="btn-sm btn-link" href="${item.chatUrl}" target="_blank">Abrir Chat</a>`;
      }
    } else if (item.status === 'duplicado') {
      detalhe = `<span class="dup-text">${item.erro || 'Já enviado anteriormente'}</span>`;
      acoes = `
        <div class="actions-group">
          ${item.chatUrl ? `<a class="btn-sm btn-link" href="${item.chatUrl}" target="_blank">Abrir Chat</a>` : ''}
          <button class="btn-sm btn-retry" onclick="retryItem('${item.id}')">Reenviar mesmo assim</button>
        </div>`;
    } else if (item.status === 'erro') {
      detalhe = `<span class="error-text">${item.erro || 'Falha no envio'}</span>`;
      acoes = `<button class="btn-sm btn-retry" onclick="retryItem('${item.id}')">Tentar novamente</button>`;
    }

    return `
      <tr>
        <td>
          <strong>${item.nome}</strong>
          <div class="sub">ID ${item.idCadastro || '-'} • ${item.nomeFantasia || item.sheetName}</div>
        </td>
        <td class="mono">${item.telefone || item.telefoneRaw}</td>
        <td class="mono">R$ ${item.valor}</td>
        <td>${detalhe}</td>
        <td class="col-actions">${acoes}</td>
      </tr>`;
  }).join('');
}

window.retryItem = async id => {
  await fetch(`/api/queue/retry/${id}`, { method: 'POST' });
};

// Tabs
document.querySelectorAll('.tab').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    currentTab = btn.dataset.tab;
    renderTable();
  });
});

// Upload
$('fileInput').addEventListener('change', e => {
  const f = e.target.files[0];
  if (f) $('fileNameLabel').textContent = f.name;
});

$('uploadForm').addEventListener('submit', async e => {
  e.preventDefault();
  const file = $('fileInput').files[0];
  if (!file) return alert('Selecione uma planilha CSV ou XLSX.');

  const fd = new FormData();
  fd.append('file', file);
  fd.append('agenteId', $('agenteSelect').value);
  fd.append('tag', $('tagInput').value);
  fd.append('modoDialogo', $('dialogoSelect').value);

  const res = await fetch('/api/upload', { method: 'POST', body: fd });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Erro ao enviar planilha.');

  $('fileInput').value = '';
  $('fileNameLabel').textContent = 'Selecionar CSV ou XLSX';
});

// Controles
$('btnPause').addEventListener('click', () => {
  fetch(snapshot.status === 'paused' ? '/api/queue/resume' : '/api/queue/pause', { method: 'POST' });
});
$('btnCancel').addEventListener('click', () => {
  if (confirm('Cancelar todos os disparos pendentes na fila?')) {
    fetch('/api/queue/cancel', { method: 'POST' });
  }
});
$('btnClear').addEventListener('click', () => fetch('/api/queue/clear', { method: 'POST' }));

// Modal Login Next Fit
$('btnAuth').addEventListener('click', () => $('authModal').classList.remove('hidden'));
$('closeModal').addEventListener('click', () => $('authModal').classList.add('hidden'));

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
  $('authModal').classList.add('hidden');
});

// Busca Global (Lupinha)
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
        nome: h.nome, tel: h.telefone, status: 'HISTÓRICO',
        info: `Enviado em ${new Date(h.enviado_em).toLocaleString('pt-BR')}`,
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

document.addEventListener('click', e => {
  if (!e.target.closest('.search-box')) $('searchResults').classList.add('hidden');
});

init();