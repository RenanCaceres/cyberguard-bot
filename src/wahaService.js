'use strict';

/**
 * src/wahaService.js
 * Integração com o servidor WAHA (WhatsApp HTTP API) para replicação automática
 * de comunicados e eventos da Central de Avisos no WhatsApp:
 *  - Escopo "todos" (Todos os Setores): envia no canal de Avisos da Comunidade CyberGuard (WAHA_AVISOS_TODOS_CHAT_ID).
 *  - Escopo "setor" (Setor/Time específico): resolve automaticamente o link do grupo em WHATSAPP_LINKS_AREA
 *    (com cache em memória e fallback em WAHA_GRUPOS_SETORES_JSON) e envia no grupo daquele time.
 *  - Escopo "individual": não envia em grupos públicos/setoriais, mantendo a privacidade no Discord/DM/E-mail.
 */

const fs = require('fs');
const config = require('./config');

const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 horas
const cacheConvites = new Map(); // code -> { chatId, subject, ts }

function normalizarChave(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

function estaConfiguradoWaha() {
  return Boolean(config.waha?.baseUrl && config.waha?.apiKey && config.waha?.session);
}

function headersWaha() {
  return {
    'X-Api-Key': config.waha.apiKey,
    'Content-Type': 'application/json',
  };
}

function extrairCodigoConviteWhatsApp(url) {
  const m = String(url || '').match(/chat\.whatsapp\.com\/([A-Za-z0-9_-]+)/i);
  return m ? m[1] : null;
}

function buscarMapaPorSetor(mapa, setorAlvo) {
  if (!mapa || typeof mapa !== 'object' || !setorAlvo) return null;
  if (mapa[setorAlvo]) return mapa[setorAlvo];
  const alvoNorm = normalizarChave(setorAlvo);
  for (const [k, v] of Object.entries(mapa)) {
    if (normalizarChave(k) === alvoNorm && v) {
      return v;
    }
  }
  return null;
}

/**
 * Garante que a sessão WAHA configurada (ex.: "cyberguard") esteja no estado WORKING.
 * Se estiver STOPPED ou FAILED (ex.: após reinício do servidor), tenta iniciá-la automaticamente.
 */
async function garantirSessaoWahaAtiva() {
  if (!estaConfiguradoWaha()) {
    return { ok: false, status: 'UNCONFIGURED', erro: 'WAHA não configurado no .env.' };
  }

  const { baseUrl, session } = config.waha;
  const headers = headersWaha();

  try {
    const res = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(session)}`, {
      headers,
      signal: AbortSignal.timeout(10000),
    });

    if (!res.ok) {
      return {
        ok: false,
        status: `HTTP_${res.status}`,
        erro: `Sessão WAHA "${session}" não encontrada ou indisponível (HTTP ${res.status}).`,
      };
    }

    const dados = await res.json();
    if (dados.status === 'WORKING') {
      return { ok: true, status: 'WORKING' };
    }

    if (dados.status === 'SCAN_QR_CODE') {
      return {
        ok: false,
        status: 'SCAN_QR_CODE',
        erro: `A sessão WAHA "${session}" precisa ser reconectada via QR Code.`,
      };
    }

    // Tenta iniciar se estiver STOPPED / FAILED
    if (dados.status === 'STOPPED' || dados.status === 'FAILED') {
      await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(session)}/start`, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(10000),
      }).catch(() => {});
    }

    // Aguarda até 15 segundos para transição para WORKING
    for (let i = 0; i < 15; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const checkRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(session)}`, {
        headers,
        signal: AbortSignal.timeout(8000),
      });
      if (checkRes.ok) {
        const st = await checkRes.json();
        if (st.status === 'WORKING') {
          return { ok: true, status: 'WORKING' };
        }
        if (st.status === 'SCAN_QR_CODE') {
          return {
            ok: false,
            status: 'SCAN_QR_CODE',
            erro: `A sessão WAHA "${session}" aguarda leitura de QR Code.`,
          };
        }
      }
    }

    return {
      ok: false,
      status: dados.status || 'UNKNOWN',
      erro: `Sessão WAHA "${session}" não ficou pronta a tempo (status: ${dados.status || 'desconhecido'}).`,
    };
  } catch (err) {
    return {
      ok: false,
      status: 'NETWORK_ERROR',
      erro: `Falha ao conectar ao WAHA: ${err.message}`,
    };
  }
}

/**
 * Resolve um link de convite do WhatsApp (chat.whatsapp.com/<CODE>) para o JID (@g.us) do grupo.
 */
async function resolverGrupoPorLinkConvite(linkUrl) {
  const codigo = extrairCodigoConviteWhatsApp(linkUrl);
  if (!codigo) return null;

  const cached = cacheConvites.get(codigo);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return { chatId: cached.chatId, subject: cached.subject };
  }

  const { baseUrl, session } = config.waha;
  try {
    const res = await fetch(
      `${baseUrl}/api/${encodeURIComponent(session)}/groups/join-info?code=${encodeURIComponent(codigo)}`,
      {
        headers: headersWaha(),
        signal: AbortSignal.timeout(10000),
      }
    );
    if (!res.ok) return null;
    const info = await res.json();
    const chatId = info.id || info.JID || null;
    if (!chatId) return null;

    const resultado = { chatId, subject: info.subject || '' };
    cacheConvites.set(codigo, { ...resultado, ts: Date.now() });
    return resultado;
  } catch (err) {
    console.warn('[wahaService] Falha ao resolver convite WhatsApp:', err.message);
    return null;
  }
}

/**
 * Resolve o destino no WhatsApp conforme o escopo do aviso/evento:
 *  - todos -> Canal de Avisos da Comunidade (WAHA_AVISOS_TODOS_CHAT_ID)
 *  - setor -> Link em WHATSAPP_LINKS_AREA (resolvido via join-info) com fallback em WAHA_GRUPOS_SETORES_JSON
 *  - individual -> null (não replica em grupos)
 */
async function resolverDestinoWhatsApp({ escopo, setorAlvo = null }) {
  if (escopo === 'todos') {
    const chatId = config.waha?.avisosTodosChatId || '';
    if (!chatId) return null;
    return {
      chatId,
      nomeDestino: 'Canal de Avisos (Comunidade CyberGuard)',
      origem: 'avisos_comunidade',
    };
  }

  if (escopo === 'setor' && setorAlvo) {
    // 1. Prioriza o link configurado em WHATSAPP_LINKS_AREA (fonte dinâmica do .env)
    const linkSetor = buscarMapaPorSetor(config.whatsappLinksArea, setorAlvo);
    if (linkSetor) {
      const resolvido = await resolverGrupoPorLinkConvite(linkSetor);
      if (resolvido?.chatId) {
        return {
          chatId: resolvido.chatId,
          nomeDestino: resolvido.subject
            ? `Grupo "${resolvido.subject}" (${setorAlvo})`
            : `Grupo do setor ${setorAlvo}`,
          origem: 'link_area_env',
        };
      }
    }

    // 2. Fallback: mapeamento direto por JID em WAHA_GRUPOS_SETORES_JSON (ex.: Líderes ou indisponibilidade do join-info)
    const jidFallback = buscarMapaPorSetor(config.waha?.gruposSetores, setorAlvo);
    if (jidFallback) {
      return {
        chatId: jidFallback,
        nomeDestino: `Grupo do setor ${setorAlvo}`,
        origem: 'grupos_setores_json',
      };
    }

    return null;
  }

  return null;
}

/**
 * Retorna um rótulo síncrono amigável para exibição na prévia do Discord antes do disparo.
 */
function descreverDestinoWhatsAppPreview({ escopo, setorAlvo = null }) {
  if (!estaConfiguradoWaha()) {
    return null;
  }
  if (escopo === 'todos') {
    return config.waha?.avisosTodosChatId
      ? 'Canal **Avisos** (Comunidade CyberGuard no WhatsApp)'
      : 'Não configurado (`WAHA_AVISOS_TODOS_CHAT_ID` vazio)';
  }
  if (escopo === 'setor' && setorAlvo) {
    const temLink = Boolean(buscarMapaPorSetor(config.whatsappLinksArea, setorAlvo));
    const temJid = Boolean(buscarMapaPorSetor(config.waha?.gruposSetores, setorAlvo));
    if (temLink || temJid) {
      return `Grupo do WhatsApp do time **${setorAlvo}**`;
    }
    return `Nenhum grupo WhatsApp vinculado ao setor **${setorAlvo}** *(apenas Discord + DM + E-mail)*`;
  }
  return 'Não replicado *(envio individual permanece privado no Discord, DM e E-mail)*';
}

/**
 * Adapta formatação básica do Discord (**negrito**, [label](url)) para a sintaxe do WhatsApp.
 */
function converterMarkdownDiscordParaWhatsApp(texto) {
  return String(texto || '')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1 ($2)')
    .replace(/\*\*(.+?)\*\*/gs, '*$1*')
    .trim();
}

/**
 * Formata o texto final enviado no WhatsApp para Aviso ou Evento.
 */
function formatarMensagemWhatsApp({
  tipo,
  titulo,
  descricao,
  escopoLabel,
  autorNome,
  dadosEvento = null,
}) {
  const corpoFmt = converterMarkdownDiscordParaWhatsApp(descricao);
  const tituloFmt = String(titulo || '').trim();

  if (dadosEvento) {
    const tituloEventoFmt = String(dadosEvento.tituloEvento || '').trim();
    const linhas = [
      tipo === 'combinado'
        ? '📢 *AVISO + EVENTO — CYBERGUARD*'
        : '📅 *EVENTO AGENDADO — CYBERGUARD*',
      `*${tituloFmt}*`,
      '',
      corpoFmt,
      '',
    ];
    if (tituloEventoFmt && tituloEventoFmt.toLowerCase() !== tituloFmt.toLowerCase()) {
      linhas.push(`📌 *Evento no Calendar:* ${tituloEventoFmt}`);
    }
    linhas.push(
      `🗓️ *Data:* ${dadosEvento.dataFormatada}`,
      `⏰ *Horário:* ${dadosEvento.horarioFormatado} (Horário de Brasília)`,
      `📍 *Local:* ${dadosEvento.local || 'Discord • CyberGuard UTFPR'}`
    );
    if (dadosEvento.linkTemplate) {
      linhas.push('', '📆 *Adicionar ao Google Calendar:*', dadosEvento.linkTemplate);
    }
    linhas.push('', `_Destino: ${escopoLabel} • Enviado por ${autorNome}_`);
    return linhas.join('\n');
  }

  return [
    '📢 *AVISO — CYBERGUARD*',
    `*${tituloFmt}*`,
    '',
    corpoFmt,
    '',
    `_Destino: ${escopoLabel} • Enviado por ${autorNome}_`,
  ].join('\n');
}

/**
 * Envia uma mensagem de texto via WAHA POST /api/sendText.
 */
async function enviarTextoWhatsApp(chatId, text) {
  const { baseUrl, session } = config.waha;
  const res = await fetch(`${baseUrl}/api/sendText`, {
    method: 'POST',
    headers: headersWaha(),
    body: JSON.stringify({
      session,
      chatId,
      text,
      linkPreview: true,
    }),
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) {
    const errTxt = await res.text().catch(() => '');
    throw new Error(`WAHA sendText retornou HTTP ${res.status}: ${errTxt.slice(0, 200)}`);
  }

  return res.json().catch(() => ({ ok: true }));
}

/**
 * Envia uma imagem com legenda opcional via WAHA POST /api/sendImage (base64).
 */
async function enviarImagemWhatsApp(chatId, { caminho, mimetype = 'image/jpeg', filename = 'imagem.jpg', caption = '' }) {
  const { baseUrl, session } = config.waha;
  const buf = fs.readFileSync(caminho);
  const dataBase64 = buf.toString('base64');

  const res = await fetch(`${baseUrl}/api/sendImage`, {
    method: 'POST',
    headers: headersWaha(),
    body: JSON.stringify({
      session,
      chatId,
      file: {
        mimetype,
        filename,
        data: dataBase64,
      },
      caption,
    }),
    signal: AbortSignal.timeout(30000),
  });

  if (!res.ok) {
    const errTxt = await res.text().catch(() => '');
    throw new Error(`WAHA sendImage retornou HTTP ${res.status}: ${errTxt.slice(0, 200)}`);
  }

  return res.json().catch(() => ({ ok: true }));
}

/**
 * Pipeline completo e tolerante a falhas para replicar um Aviso ou Evento no WhatsApp
 * (com suporte a envio nativo de imagem + legenda via sendImage quando houver anexos).
 * Jamais lança exceção não tratada para não interromper a entrega no Discord/DM/E-mail.
 */
async function enviarAvisoOuEventoWhatsApp({
  tipo,
  escopo,
  setorAlvo = null,
  titulo,
  descricao,
  escopoLabel,
  autorNome,
  dadosEvento = null,
  imagens = [],
}) {
  if (!estaConfiguradoWaha()) {
    return { enviado: false, ignorado: true, motivo: 'WAHA não configurado.' };
  }

  if (escopo === 'individual') {
    return {
      enviado: false,
      ignorado: true,
      motivo: 'Envio individual (não replicado em grupos).',
    };
  }

  try {
    const sessao = await garantirSessaoWahaAtiva();
    if (!sessao.ok) {
      console.warn('[wahaService] Sessão WAHA indisponível:', sessao.erro);
      return { enviado: false, ignorado: false, erro: sessao.erro };
    }

    const destino = await resolverDestinoWhatsApp({ escopo, setorAlvo });
    if (!destino || !destino.chatId) {
      return {
        enviado: false,
        ignorado: true,
        motivo:
          escopo === 'todos'
            ? 'Canal de Avisos do WhatsApp não configurado (WAHA_AVISOS_TODOS_CHAT_ID).'
            : `Nenhum grupo de WhatsApp configurado para o setor "${setorAlvo}".`,
      };
    }

    const texto = formatarMensagemWhatsApp({
      tipo,
      titulo,
      descricao,
      escopoLabel,
      autorNome,
      dadosEvento,
    });

    const imagensValidas = (Array.isArray(imagens) ? imagens : []).filter(
      (img) => img && img.caminho && fs.existsSync(img.caminho)
    );

    if (imagensValidas.length > 0) {
      // Primeira imagem vai com o texto completo do aviso como legenda
      await enviarImagemWhatsApp(destino.chatId, {
        caminho: imagensValidas[0].caminho,
        mimetype: imagensValidas[0].mimetype || 'image/jpeg',
        filename: imagensValidas[0].filename || 'imagem.jpg',
        caption: texto,
      });
      // Eventuais imagens extras (2ª em diante) vão logo em seguida
      for (let i = 1; i < imagensValidas.length; i++) {
        await enviarImagemWhatsApp(destino.chatId, {
          caminho: imagensValidas[i].caminho,
          mimetype: imagensValidas[i].mimetype || 'image/jpeg',
          filename: imagensValidas[i].filename || `imagem_${i + 1}.jpg`,
          caption: '',
        });
      }
    } else {
      await enviarTextoWhatsApp(destino.chatId, texto);
    }

    console.log(
      `[wahaService] ${tipo === 'evento' ? 'Evento' : 'Aviso'} "${titulo}" enviado no WhatsApp (${destino.nomeDestino} | imagens: ${imagensValidas.length}).`
    );

    return {
      enviado: true,
      ignorado: false,
      chatId: destino.chatId,
      nomeDestino: destino.nomeDestino,
      origem: destino.origem,
      imagensEnviadas: imagensValidas.length,
    };
  } catch (err) {
    console.error('[wahaService] Erro ao enviar comunicado no WhatsApp:', err.message);
    return {
      enviado: false,
      ignorado: false,
      erro: err.message,
    };
  }
}

module.exports = {
  estaConfiguradoWaha,
  garantirSessaoWahaAtiva,
  extrairCodigoConviteWhatsApp,
  resolverGrupoPorLinkConvite,
  resolverDestinoWhatsApp,
  descreverDestinoWhatsAppPreview,
  formatarMensagemWhatsApp,
  enviarTextoWhatsApp,
  enviarImagemWhatsApp,
  enviarAvisoOuEventoWhatsApp,
};
