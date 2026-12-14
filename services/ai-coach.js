const db = require('./database');
const cgWeb = require('./chatguru-web');
const queue = require('./queue');
const security = require('./security');

const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const GEMINI_KEY_STORE = 'gemini_api_config';

async function getGeminiApiKey() {
  if (process.env.GEMINI_API_KEY) return process.env.GEMINI_API_KEY.trim();
  const saved = await db.getNamedAuthSession(GEMINI_KEY_STORE);
  return saved?.accessToken ? String(saved.accessToken).trim() : '';
}

async function saveGeminiApiKey(apiKey) {
  const clean = String(apiKey || '').trim();
  if (!clean) throw new Error('Informe uma chave válida do Google AI Studio / Vertex AI (Gemini).');
  await db.saveNamedAuthSession(GEMINI_KEY_STORE, {
    accessToken: clean,
    userEmail: 'Google Gemini',
    expiresAt: 0
  });
  return { configured: true };
}

async function getConfigStatus() {
  const key = await getGeminiApiKey();
  return {
    geminiConfigured: Boolean(key),
    geminiSource: process.env.GEMINI_API_KEY ? 'env' : (key ? 'panel' : 'none'),
    model: GEMINI_MODEL,
    referenceAgent: cgWeb.REFERENCE_AGENT
  };
}

function formatarDataHoraBR(iso) {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString('pt-BR', {
      timeZone: 'America/Sao_Paulo',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return String(iso).slice(0, 16);
  }
}

function formatarHoraCurtaBR(iso) {
  if (!iso) return '--:--';
  try {
    return new Date(iso).toLocaleString('pt-BR', {
      timeZone: 'America/Sao_Paulo',
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return String(iso).slice(0, 16);
  }
}

async function coletarConversasComAudios(agentId, maxChats = 15, maxAudiosTotais = 24, skipChatIds = new Set()) {
  queue.broadcast('ai_progress', {
    running: true,
    step: 'Buscando conversas ativas e arquivadas no ChatGuru...',
    current: 0,
    total: maxChats,
    percent: 5
  });

  const chats = await cgWeb.buscarChatsMistosAgente(agentId, maxChats, skipChatIds);
  if (!chats.length) {
    throw new Error('Nenhuma conversa encontrada para este atendente no ChatGuru.');
  }

  const conversas = [];
  let audiosBaixados = 0;

  for (let i = 0; i < chats.length; i++) {
    const c = chats[i];
    const pct = Math.min(70, Math.round(((i + 1) / chats.length) * 65) + 5);
    queue.broadcast('ai_progress', {
      running: true,
      step: `Lendo chat ${i + 1}/${chats.length}: ${c.name || c.wa_chat_id}...`,
      current: i + 1,
      total: chats.length,
      percent: pct
    });

    const { chatStatus, messages } = await cgWeb.buscarMensagensChat(c.id, 2);
    if (!messages.length) continue;

    const recentes = messages.slice(-35);
    const linhas = [];
    const audioParts = [];

    const candidatosAudio = recentes
      .filter(m => m.type === 'audio' && m.fileUrl && m.fileSize > 0 && m.fileSize < 1_500_000)
      .slice(-3);

    for (const m of recentes) {
      const autor = !m.isOut
        ? 'CLIENTE'
        : m.hasHumanAuthor
          ? 'AGENTE'
          : 'BOT/TEMPLATE';
      const hora = formatarHoraCurtaBR(m.date);
      const quoteTxt = m.quotes ? ` (em resposta a: "${m.quotes.slice(0, 80)}")` : '';

      if (m.type === 'chat' && m.text) {
        linhas.push(`[${hora}] ${autor}${quoteTxt}: ${m.text}`);
      } else if (m.type === 'audio') {
        const idxAudio = candidatosAudio.indexOf(m);
        if (idxAudio !== -1 && audiosBaixados < maxAudiosTotais) {
          const b64 = await cgWeb.baixarAudioBase64(m.fileUrl).catch(() => null);
          if (b64) {
            audiosBaixados++;
            const tagAudio = `AUDIO_${audiosBaixados}`;
            linhas.push(`[${hora}] ${autor}${quoteTxt}: [MENSAGEM DE VOZ -> ouvir anexo ${tagAudio}]`);
            audioParts.push({
              tag: tagAudio,
              chatName: c.name || c.wa_chat_id,
              autor,
              hora,
              base64: b64
            });
            continue;
          }
        }
        linhas.push(`[${hora}] ${autor}: [Áudio não anexado]`);
      } else if (m.type === 'image') {
        linhas.push(`[${hora}] ${autor}: [Imagem enviada${m.fileCaption ? `: "${m.fileCaption}"` : ''}]`);
      } else if (m.type === 'document') {
        linhas.push(`[${hora}] ${autor}: [Documento PDF/Arquivo enviado]`);
      }
    }

    const tags = Array.isArray(c.tags) ? c.tags.map(t => t.text).filter(Boolean) : [];
    const transcricaoAnonimizada = security.pseudonymizeForAI(
      linhas.join('\n'),
      c.name || '',
      c.wa_chat_id || ''
    );

    conversas.push({
      chatId: c.id,
      clienteNome: `Cliente #${i + 1}`,
      telefone: '',
      status: chatStatus || c.status || 'ABERTO',
      arquivado: Boolean(c.archived),
      tags,
      transcricao: transcricaoAnonimizada,
      audioParts: audioParts.map(a => ({ ...a, chatName: `Cliente #${i + 1}` }))
    });
  }

  return { conversas, audiosBaixados };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function chamarGeminiJSON(parts) {
  const apiKey = await getGeminiApiKey();
  if (!apiKey) {
    throw new Error('Chave da API do Gemini não configurada. Adicione GEMINI_API_KEY no Render.');
  }

  const candidateModels = [...new Set([
    GEMINI_MODEL,
    'gemini-3.5-flash-lite',
    'gemini-2.5-flash-lite',
    'gemini-2.5-flash'
  ])];

  let lastError = null;

  for (const model of candidateModels) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts }],
          generationConfig: {
            temperature: 0.3,
            responseMimeType: 'application/json'
          }
        })
      });

      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!rawText) throw new Error('O Gemini não retornou conteúdo analisável.');
        return JSON.parse(rawText);
      }

      const msg = data?.error?.message || `Erro HTTP ${res.status} na API do Gemini`;
      lastError = new Error(msg);

      const isTemporaryOverload =
        res.status === 503 ||
        res.status === 429 ||
        /high demand|overloaded|try again later|quota/i.test(msg);

      if (isTemporaryOverload && attempt < 2) {
        await sleep(2500);
        continue;
      }
      break;
    }
  }

  throw lastError || new Error('Não foi possível obter resposta do Gemini no momento.');
}

// 1. Atualiza a Central de Conhecimento usando os chats e áudios do Gabriel Rocha
async function atualizarBaseConhecimento(maxChats = 15) {
  const refAgent = cgWeb.REFERENCE_AGENT;
  const kbAnterior = await db.getLatestAiKnowledgeBase();
  const prevIds = new Set(Array.isArray(kbAnterior?.analyzed_chat_ids) ? kbAnterior.analyzed_chat_ids : []);

  try {
    const { conversas, audiosBaixados } = await coletarConversasComAudios(refAgent.id, maxChats, 24, prevIds);

    queue.broadcast('ai_progress', {
      running: true,
      step: `Gemini consolidando ${conversas.length} chats e ${audiosBaixados} áudios na Central de Conhecimento...`,
      current: maxChats,
      total: maxChats,
      percent: 82
    });

    const blocoIncremental = kbAnterior?.playbook_json
      ? `\nBASE DE CONHECIMENTO ANTERIOR (JÁ VALIDADA — MANTENHA E ENRIQUEÇA COM OS NOVOS PADRÕES ENCONTRADOS):\n${JSON.stringify(kbAnterior.playbook_json, null, 2)}\n`
      : '';

    const parts = [
      {
        text: `Você é um Especialista Sênior em Retenção de Clientes B2B SaaS (sistema de gestão para academias e studios Next Fit).
Analise as conversas reais (incluindo os áudios anexados) do especialista referência em reversão de cancelamento: **${refAgent.nome}**.
${blocoIncremental}
Seu objetivo é manter atualizada a CENTRAL DE CONHECIMENTO DE REVERSÃO DA NEXT FIT, identificando exatamente por que ele converte tão bem:
- Como ele diagnostica a dor real antes de oferecer desconto;
- Como ele contorna objeções de preço e propostas de concorrentes (ex.: negociando taxas do Next Fit Pay / recorrência / Pix em vez de simplesmente cortar mensalidade);
- Como ele usa áudios humanizados, postura consultiva, firmeza e gatilhos de urgência/compromisso;
- Quais perguntas ele faz para o cliente se comprometer com o próximo passo.

Retorne EXCLUSIVAMENTE um JSON válido neste formato exato:
{
  "resumo_executivo": "Visão geral de 3-4 linhas explicando o estilo e diferencial do agente benchmark",
  "pilares_reversao": [
    {
      "titulo": "Nome do pilar (ex: Ancoragem de Valor & Negociação via Next Fit Pay)",
      "descricao": "Como ele aplica na prática",
      "exemplo_real": "Trecho ou situação real observada nos chats/áudios"
    }
  ],
  "contorno_objecoes": [
    {
      "objecao": "Ex: Concorrente mais barato / Mensalidade cara",
      "como_ele_responde": "Estratégia exata utilizada",
      "script_modelo": "Mensagem pronta inspirada na abordagem dele"
    }
  ],
  "regras_de_ouro": ["Lista de 5 a 8 boas práticas obrigatórias para o time"],
  "erros_que_ele_evita": ["Lista de 4 a 6 erros comuns que ele nunca comete"]
}`
      }
    ];

    for (const conv of conversas) {
      parts.push({
        text: `\n=== CHAT: ${conv.clienteNome} | Status: ${conv.status} | Arquivado: ${conv.arquivado} | Tags: ${conv.tags.join(', ') || 'nenhuma'} ===\n${conv.transcricao}`
      });
      for (const aud of conv.audioParts) {
        parts.push({ text: `Anexo ${aud.tag} (${aud.autor} - ${aud.chatName} às ${aud.hora}):` });
        parts.push({ inlineData: { mimeType: 'audio/ogg', data: aud.base64 } });
      }
    }

    const playbook = await chamarGeminiJSON(parts);
    const mergedChatIds = [...new Set([...prevIds, ...conversas.map(c => c.chatId)])];
    const totalAudiosAcumulado = Number(kbAnterior?.audios_analyzed || 0) + audiosBaixados;

    const saved = await db.saveAiKnowledgeBase({
      referenceAgentId: refAgent.id,
      referenceAgentName: refAgent.nome,
      chatsAnalyzed: mergedChatIds.length,
      audiosAnalyzed: totalAudiosAcumulado,
      analyzedChatIds: mergedChatIds,
      playbookJson: playbook
    });

    queue.broadcast('ai_progress', { running: false, step: 'Conhecimento atualizado!', current: 1, total: 1, percent: 100 });
    return saved;
  } finally {
    queue.broadcast('ai_progress', { running: false, step: '', current: 0, total: 0, percent: 0 });
  }
}

// 2. Audita o agente selecionado usando a Central de Conhecimento + histórico anterior do próprio agente
async function auditarAgente(agentId, agentName, maxChats = 15) {
  const kb = await db.getLatestAiKnowledgeBase();
  if (!kb || !kb.playbook_json) {
    throw new Error('Clique primeiro em "Atualizar Conhecimento" para gerar a base de referência do Gabriel Rocha.');
  }

  const auditoriaAnterior = await db.getLatestAiAgentAudit(agentId);

  try {
    const { conversas, audiosBaixados } = await coletarConversasComAudios(agentId, maxChats, 24);

    queue.broadcast('ai_progress', {
      running: true,
      step: `Comparando ${conversas.length} chats de ${agentName} com a Central de Conhecimento...`,
      current: maxChats,
      total: maxChats,
      percent: 82
    });

    let blocoHistoricoAgente = '\nHISTÓRICO ANTERIOR DESTE AGENTE: Esta é a primeira auditoria registrada para este agente.\n';
    if (auditoriaAnterior && auditoriaAnterior.report_json) {
      const ant = auditoriaAnterior.report_json;
      const dataAnt = formatarDataHoraBR(auditoriaAnterior.created_at);
      blocoHistoricoAgente = `
HISTÓRICO ANTERIOR DESTE MESMO AGENTE (Auditoria realizada em ${dataAnt} — Score anterior: ${auditoriaAnterior.score_geral}/100):
- Diagnóstico anterior: ${ant.diagnostico_geral || ''}
- Pontos fortes anteriores: ${JSON.stringify(ant.pontos_fortes || [])}
- Gaps identificados anteriormente: ${JSON.stringify(ant.gaps_principais || [])}
- Plano de ação anterior: ${JSON.stringify(ant.plano_acao_semanal || [])}

IMPORTANTE: Compare as conversas atuais com essa auditoria anterior de ${dataAnt}. Avalie explicitamente o que ele MELHOROU (corrigiu) e o que PIOROU ou PERSISTIU!
`;
    }

    const parts = [
      {
        text: `Você é um Auditor e Coach de Retenção B2B SaaS da Next Fit.
Compare o atendimento real (textos + áudios anexados) do agente **${agentName}** contra a CENTRAL DE CONHECIMENTO (Playbook de **${kb.reference_agent_name}**).

CENTRAL DE CONHECIMENTO (BENCHMARK):
${JSON.stringify(kb.playbook_json, null, 2)}
${blocoHistoricoAgente}
Analise cada conversa de **${agentName}** com rigor construtivo e prático:
- Onde ele mandou bem e seguiu os pilares?
- Onde ele foi passivo, demorou, cedeu desconto sem contrapartida, deixou o cliente esfriar ou deixou de explorar ferramentas como Next Fit Pay / redução de taxas / diagnóstico da dor?
- Para cada chat que tem oportunidade clara de melhoria (ou que está parado aguardando resposta), escreva a mensagem exata que ele deveria enviar agora para recuperar o cliente.

Retorne EXCLUSIVAMENTE um JSON válido neste formato exato:
{
  "score_geral": 74,
  "diagnostico_geral": "Resumo direto de 3-4 linhas sobre o nível atual do agente frente ao benchmark",
  "evolucao": {
    "tem_historico": ${Boolean(auditoriaAnterior)},
    "data_auditoria_anterior": "${auditoriaAnterior ? formatarDataHoraBR(auditoriaAnterior.created_at) : ''}",
    "score_anterior": ${auditoriaAnterior ? Number(auditoriaAnterior.score_geral || 0) : 0},
    "delta_score": 0,
    "resumo_evolucao": "Comparação direta com a auditoria anterior (ou observação de baseline se for a 1ª análise)",
    "o_que_melhorou": ["Lista de melhorias observadas em relação à análise anterior"],
    "o_que_piorou_ou_persistiu": ["Lista de pontos que pioraram ou continuam sem correção desde a última análise"]
  },
  "pontos_fortes": ["Lista de 3 a 5 acertos consistentes observados"],
  "gaps_principais": [
    {
      "gap": "Nome da falha recorrente",
      "impacto": "Por que isso faz perder reversões",
      "como_corrigir": "Ação prática imediata"
    }
  ],
  "plano_acao_semanal": ["3 a 4 metas práticas para este agente aplicar hoje"],
  "analise_por_chat": [
    {
      "chat_id": "ID exato do chat informado no cabeçalho",
      "cliente_nome": "Nome do cliente",
      "status": "Status atual do chat",
      "avaliacao": "oportunidade | bom | critico",
      "o_que_aconteceu": "Resumo curto da conversa e do comportamento do agente",
      "o_que_melhorar": "Oportunidade perdida ou ajuste fino comparado ao benchmark",
      "mensagem_sugerida": "Texto pronto (humano e persuasivo) que o agente pode copiar e mandar para esse cliente agora"
    }
  ]
}`
      }
    ];

    for (const conv of conversas) {
      parts.push({
        text: `\n=== CHAT_ID: ${conv.chatId} | CLIENTE: ${conv.clienteNome} | Status: ${conv.status} | Arquivado: ${conv.arquivado} | Tags: ${conv.tags.join(', ') || 'nenhuma'} ===\n${conv.transcricao}`
      });
      for (const aud of conv.audioParts) {
        parts.push({ text: `Anexo ${aud.tag} (${aud.autor} - ${aud.chatName} às ${aud.hora}):` });
        parts.push({ inlineData: { mimeType: 'audio/ogg', data: aud.base64 } });
      }
    }

    const report = await chamarGeminiJSON(parts);

    // Garante cálculo exato do delta de score caso exista auditoria anterior
    if (auditoriaAnterior && report.evolucao) {
      const prevScore = Number(auditoriaAnterior.score_geral || 0);
      const currScore = Number(report.score_geral || 0);
      report.evolucao.tem_historico = true;
      report.evolucao.score_anterior = prevScore;
      report.evolucao.delta_score = currScore - prevScore;
    }

    const saved = await db.saveAiAgentAudit({
      agentId,
      agentName,
      chatsAnalyzed: conversas.length,
      audiosAnalyzed: audiosBaixados,
      scoreGeral: Number(report.score_geral || 0),
      reportJson: report
    });

    queue.broadcast('ai_progress', { running: false, step: 'Auditoria concluída!', current: 1, total: 1, percent: 100 });
    return saved;
  } finally {
    queue.broadcast('ai_progress', { running: false, step: '', current: 0, total: 0, percent: 0 });
  }
}

module.exports = {
  getConfigStatus,
  saveGeminiApiKey,
  atualizarBaseConhecimento,
  auditarAgente
};