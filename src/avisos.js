'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  StringSelectMenuBuilder,
  UserSelectMenuBuilder,
  AttachmentBuilder,
  ChannelType,
  ThreadAutoArchiveDuration,
  PermissionFlagsBits,
} = require('discord.js');
const { extrairAnexosMensagem } = require('./recepcaoTermo');

const DIR_UPLOADS_AVISOS = path.join(__dirname, '..', 'uploads-avisos');
const MAX_IMAGENS_AVISO = 4;
const MAX_BYTES_IMAGEM = 8 * 1024 * 1024; // 8 MB
const EXT_POR_MIME = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};
const cron = require('node-cron');
const nodemailer = require('nodemailer');
const config = require('./config');
const db = require('./db');
const { normalizarSetor, listarContatosMembrosNotion } = require('./notionMembros');
const {
  TIMEZONE_BR,
  obterPartesDataBrasilia,
  formatarDataHoraEventoBrasilia,
  parseDataHoraEvento,
  parseDataHoraAgendamento,
  gerarIcsEvento,
  criarEventoGoogleCalendar,
} = require('./calendarService');
const {
  descreverDestinoWhatsAppPreview,
  enviarAvisoOuEventoWhatsApp,
} = require('./wahaService');

const LISTA_SETORES = [
  'Hacking Ético',
  'Hardware Hacking',
  'Design',
  'Social Media & Copy',
  'Recursos Humanos',
  'Educacional',
  'Desenvolvimento',
];

const EMOJI_SETOR = {
  'Hacking Ético': '🕵️',
  'Hardware Hacking': '🔌',
  Design: '🎨',
  'Social Media & Copy': '📱',
  'Recursos Humanos': '🤝',
  Educacional: '📚',
  Desenvolvimento: '💻',
  Líderes: '👑',
};

const transporter = nodemailer.createTransport({
  host: config.smtp.host,
  port: config.smtp.port,
  secure: config.smtp.port === 465,
  auth: {
    user: config.smtp.user,
    pass: config.smtp.pass,
  },
});

// Armazena rascunhos temporários entre a seleção de destinatários e o envio do Modal
const rascunhosPendentes = new Map();
// Armazena envios preenchidos aguardando escolha: Enviar Agora ou Agendar Envio
const enviosPendentesConfirmacao = new Map();
// Rastreia usuários atualmente enviando imagem na DM para anexar a um aviso
const coletoresImagemAtivos = new Map();

let cronAvisosAgendadosIniciado = false;
let processandoAvisosAgendados = false;

function estaAnexandoImagem(userId) {
  return coletoresImagemAtivos.has(String(userId));
}

function encerrarColetorImagemUsuario(userId) {
  const uid = String(userId);
  const ativo = coletoresImagemAtivos.get(uid);
  if (ativo) {
    coletoresImagemAtivos.delete(uid);
    try {
      ativo.coletor.stop('encerrado');
    } catch {}
  }
}

function removerArquivosImagens(imagens = []) {
  if (!Array.isArray(imagens)) return;
  const raizResolvida = path.resolve(DIR_UPLOADS_AVISOS);
  for (const img of imagens) {
    const caminho = typeof img === 'string' ? img : img?.caminho;
    if (!caminho) continue;
    try {
      const resolvido = path.resolve(caminho);
      if (resolvido.startsWith(raizResolvida + path.sep) && fs.existsSync(resolvido)) {
        fs.unlinkSync(resolvido);
      }
    } catch (err) {
      console.warn('[avisos] Falha ao remover imagem temporária:', err.message);
    }
  }
}

function inferirMimetypeImagem(contentType = '', nomeOuUrl = '') {
  const ctLimpo = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (EXT_POR_MIME[ctLimpo]) return ctLimpo === 'image/jpg' ? 'image/jpeg' : ctLimpo;
  const limpo = String(nomeOuUrl || '').split('?')[0].toLowerCase();
  if (limpo.endsWith('.png')) return 'image/png';
  if (limpo.endsWith('.jpg') || limpo.endsWith('.jpeg')) return 'image/jpeg';
  if (limpo.endsWith('.webp')) return 'image/webp';
  if (limpo.endsWith('.gif')) return 'image/gif';
  return null;
}

function urlPublicaSegura(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const h = u.hostname.toLowerCase();
    if (
      h === 'localhost' ||
      h === '127.0.0.1' ||
      h === '::1' ||
      h.startsWith('10.') ||
      h.startsWith('192.168.') ||
      /^172.(1[6-9]|2d|3[01])./.test(h) ||
      h.endsWith('.local')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function baixarESalvarImagemLocal(url, { nomeOriginal = 'imagem', contentType = '' } = {}, prefixo = 'aviso') {
  if (!urlPublicaSegura(url)) {
    return { ok: false, erro: 'URL de imagem inválida ou bloqueada por segurança.' };
  }

  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) {
      return { ok: false, erro: `Não foi possível baixar a imagem (HTTP ${res.status}).` };
    }

    const headerCt = res.headers.get('content-type') || contentType;
    const mimetype = inferirMimetypeImagem(headerCt, nomeOriginal || url);
    if (!mimetype) {
      return {
        ok: false,
        erro: 'Arquivo não é uma imagem suportada. Envie **PNG, JPG, WEBP ou GIF**.',
      };
    }

    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) {
      return { ok: false, erro: 'A imagem recebida está vazia.' };
    }
    if (buf.length > MAX_BYTES_IMAGEM) {
      return { ok: false, erro: 'A imagem excede o limite de **8 MB**.' };
    }

    fs.mkdirSync(DIR_UPLOADS_AVISOS, { recursive: true });
    const ext = EXT_POR_MIME[mimetype] || 'jpg';
    const nomeUnico = `${prefixo}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.${ext}`;
    const caminho = path.join(DIR_UPLOADS_AVISOS, nomeUnico);
    fs.writeFileSync(caminho, buf);

    return {
      ok: true,
      imagem: {
        filename: nomeUnico,
        caminho,
        mimetype,
        tamanho: buf.length,
      },
    };
  } catch (err) {
    return { ok: false, erro: `Erro ao processar a imagem: ${err.message}` };
  }
}

function carregarImagensComBuffer(imagens = []) {
  const resultado = [];
  if (!Array.isArray(imagens)) return resultado;
  for (let i = 0; i < imagens.length; i++) {
    const item = imagens[i];
    if (!item || !item.caminho || !fs.existsSync(item.caminho)) continue;
    try {
      const buffer = fs.readFileSync(item.caminho);
      const mimetype = item.mimetype || inferirMimetypeImagem('', item.filename || item.caminho) || 'image/jpeg';
      const ext = EXT_POR_MIME[mimetype] || 'jpg';
      const filename = item.filename || `imagem_${i + 1}.${ext}`;
      resultado.push({
        filename,
        caminho: item.caminho,
        mimetype,
        buffer,
      });
    } catch (err) {
      console.warn('[avisos] Não foi possível ler imagem salva:', err.message);
    }
  }
  return resultado;
}

function serializarConfirmacaoParaDb(confirmacao) {
  return {
    ownerId: confirmacao.ownerId,
    guildId: confirmacao.guildId,
    origemFluxo: confirmacao.origemFluxo,
    enviarAviso: confirmacao.enviarAviso,
    marcarEvento: confirmacao.marcarEvento,
    escopo: confirmacao.escopo,
    setorAlvo: confirmacao.setorAlvo,
    destinatariosIds: confirmacao.destinatariosIds || [],
    escopoLabel: confirmacao.escopoLabel,
    totalDestinatarios: confirmacao.totalDestinatarios,
    autorNome: confirmacao.autorNome,
    aviso: confirmacao.aviso || null,
    evento: confirmacao.evento
      ? {
          ...confirmacao.evento,
          inicio: confirmacao.evento.inicio ? new Date(confirmacao.evento.inicio).toISOString() : null,
          fim: confirmacao.evento.fim ? new Date(confirmacao.evento.fim).toISOString() : null,
        }
      : null,
    imagens: Array.isArray(confirmacao.imagens) ? confirmacao.imagens : [],
    criadoEm: confirmacao.criadoEm || Date.now(),
  };
}

function hidratarConfirmacaoDoDb(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const ev = payload.evento
    ? {
        ...payload.evento,
        inicio: payload.evento.inicio ? new Date(payload.evento.inicio) : null,
        fim: payload.evento.fim ? new Date(payload.evento.fim) : null,
      }
    : null;
  return {
    ...payload,
    evento: ev,
    imagens: Array.isArray(payload.imagens) ? payload.imagens : [],
    previewInteraction: null,
    criadoEm: payload.criadoEm || Date.now(),
  };
}

async function salvarConfirmacaoPersistente(confirmToken, confirmacao) {
  confirmacao.criadoEm = Date.now();
  enviosPendentesConfirmacao.set(confirmToken, confirmacao);
  try {
    await db.salvarRascunhoAviso(
      confirmToken,
      confirmacao.ownerId,
      serializarConfirmacaoParaDb(confirmacao)
    );
  } catch (err) {
    console.warn('[avisos] Falha ao persistir rascunho de prévia no banco:', err.message);
  }
}

async function obterConfirmacaoPersistente(confirmToken) {
  const emMemoria = enviosPendentesConfirmacao.get(confirmToken);
  if (emMemoria) return emMemoria;
  try {
    const reg = await db.obterRascunhoAviso(confirmToken, 120);
    if (!reg || !reg.payload) return null;
    const hidratada = hidratarConfirmacaoDoDb(reg.payload);
    if (hidratada) {
      enviosPendentesConfirmacao.set(confirmToken, hidratada);
    }
    return hidratada;
  } catch (err) {
    console.warn('[avisos] Falha ao recuperar rascunho de prévia do banco:', err.message);
    return null;
  }
}

async function removerConfirmacaoPersistente(confirmToken) {
  enviosPendentesConfirmacao.delete(confirmToken);
  try {
    await db.removerRascunhoAviso(confirmToken);
  } catch (err) {
    console.warn('[avisos] Falha ao remover rascunho de prévia do banco:', err.message);
  }
}

function limparRascunhosAntigos() {
  const agora = Date.now();
  for (const [token, dados] of rascunhosPendentes.entries()) {
    if (agora - dados.criadoEm > 30 * 60 * 1000) {
      rascunhosPendentes.delete(token);
    }
  }
  for (const [token, dados] of enviosPendentesConfirmacao.entries()) {
    if (agora - dados.criadoEm > 120 * 60 * 1000) {
      removerArquivosImagens(dados.imagens);
      encerrarColetorImagemUsuario(dados.ownerId);
      enviosPendentesConfirmacao.delete(token);
    }
  }
  db.limparRascunhosAvisoExpirados(120)
    .then((expirados) => {
      for (const p of expirados || []) {
        if (p?.imagens) removerArquivosImagens(p.imagens);
      }
    })
    .catch(() => {});
}

function normalizarTextoComparacao(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

/**
 * Verifica se o membro possui permissão geral (Recursos Humanos, Presidente ou Vice-Presidente),
 * podendo enviar avisos/eventos individualmente, para um setor específico ou para todos os setores.
 */
function temPermissaoGeralAvisos(member) {
  if (!member) return false;
  const userId = member.id || member.user?.id;

  if (config.presidenteId && userId === config.presidenteId) return true;
  if (config.vicePresidenteId && userId === config.vicePresidenteId) return true;
  if (config.purpleTeamId && userId === config.purpleTeamId) return true;

  const roles = member.roles?.cache;
  if (!roles) return false;

  const rhRoleId = process.env.PONTO_ROLE_RH_ID || '';
  return roles.some((r) => {
    if (rhRoleId && r.id === rhRoleId) return true;
    const nomeNorm = normalizarTextoComparacao(r.name);
    const cfgRhNorm = normalizarTextoComparacao(config.roleRhNome || 'Recursos Humanos');
    return (
      nomeNorm === cfgRhNorm ||
      nomeNorm === 'recursos humanos' ||
      nomeNorm === 'rh cyberguard' ||
      nomeNorm === 'dona da casa'
    );
  });
}

/**
 * Verifica se o membro é Líder (ou Vice-Líder / RH / Presidente / Vice-Presidente)
 * autorizado a utilizar os botões de Enviar Aviso e Marcar Evento.
 */
function ehLiderAutorizado(member) {
  if (!member) return false;
  if (temPermissaoGeralAvisos(member)) return true;

  const userId = member.id || member.user?.id;
  if (Object.values(config.lideresTime || {}).includes(userId)) return true;

  const roles = member.roles?.cache;
  if (!roles) return false;

  const liderRoleId = process.env.PONTO_ROLE_LIDERES_ID || '';
  const viceLiderRoleId = config.roleViceLiderId || '';

  return roles.some((r) => {
    if (liderRoleId && r.id === liderRoleId) return true;
    if (viceLiderRoleId && r.id === viceLiderRoleId) return true;
    const nomeNorm = normalizarTextoComparacao(r.name);
    const cfgLiderNorm = normalizarTextoComparacao(config.roleLiderNome || 'Líderes');
    const cfgViceNorm = normalizarTextoComparacao(config.roleViceLiderNome || 'Vice-Líder');
    return (
      nomeNorm === cfgLiderNorm ||
      nomeNorm === cfgViceNorm ||
      nomeNorm === 'lideres' ||
      nomeNorm === 'lider' ||
      nomeNorm === 'vice-lider' ||
      nomeNorm === 'vice lider'
    );
  });
}

/**
 * Identifica a quais setores um membro do servidor pertence com base nos seus cargos do Discord,
 * mapeamento de líderes (LIDERES_TIME_JSON) e cadastro no banco/Notion.
 */
function identificarSetoresDoMembro(member, regDb = null, regNotion = null) {
  const setores = new Set();
  const roles = member?.roles?.cache;

  if (roles) {
    for (const r of roles.values()) {
      const n = normalizarTextoComparacao(r.name);
      if (
        (config.roleHackingEticoId && r.id === config.roleHackingEticoId) ||
        n === 'hacking etico' ||
        n === 'hackink etico' ||
        n === 'red team' ||
        n === 'blue team'
      ) {
        setores.add('Hacking Ético');
      } else if (n === 'hardware hacking') {
        setores.add('Hardware Hacking');
      } else if (n === 'design') {
        setores.add('Design');
      } else if (n === 'social media & copy' || n === 'social media') {
        setores.add('Social Media & Copy');
      } else if (
        n === 'recursos humanos' ||
        n === 'rh cyberguard' ||
        (process.env.PONTO_ROLE_RH_ID && r.id === process.env.PONTO_ROLE_RH_ID)
      ) {
        setores.add('Recursos Humanos');
      } else if ((config.roleEducacionalId && r.id === config.roleEducacionalId) || n === 'educacional') {
        setores.add('Educacional');
      } else if (
        (config.roleDesenvolvimentoId && r.id === config.roleDesenvolvimentoId) ||
        n === 'desenvolvimento'
      ) {
        setores.add('Desenvolvimento');
      }
    }
  }

  const userId = member?.id || member?.user?.id;
  if (userId && config.lideresTime) {
    for (const [setorNome, idLider] of Object.entries(config.lideresTime)) {
      if (idLider === userId) {
        const sNorm = normalizarSetor(setorNome);
        if (sNorm && LISTA_SETORES.includes(sNorm)) setores.add(sNorm);
      }
    }
  }

  if (setores.size === 0 && regDb?.area_interesse) {
    const sDb = normalizarSetor(regDb.area_interesse);
    if (sDb && LISTA_SETORES.includes(sDb)) setores.add(sDb);
  }

  if (setores.size === 0 && regNotion?.setor) {
    const sNot = normalizarSetor(regNotion.setor);
    if (sNot && LISTA_SETORES.includes(sNot)) setores.add(sNot);
  }

  return Array.from(setores);
}

/**
 * Monta um catálogo consolidado de todos os membros do servidor com seus respectivos
 * nomes reais, e-mails (Banco PostgreSQL + fallback Notion) e setores.
 */
async function obterCatalogoMembrosServidor(guild) {
  const [membrosGuild, registrosDb, mapaNomesReais, contatosNotion] = await Promise.all([
    guild.members.fetch().catch(() => guild.members.cache),
    db.listarMembrosCadastrados().catch(() => []),
    db.obterMapaNomesReais().catch(() => new Map()),
    listarContatosMembrosNotion().catch(() => []),
  ]);

  const dbPorId = new Map();
  for (const r of registrosDb) {
    if (r && r.discord_id) dbPorId.set(String(r.discord_id), r);
  }

  const notionPorRa = new Map();
  const notionPorNome = new Map();
  for (const c of contatosNotion) {
    if (c.ra) notionPorRa.set(c.ra, c);
    if (c.nome) notionPorNome.set(normalizarTextoComparacao(c.nome), c);
  }

  const catalogo = new Map();

  for (const [, m] of membrosGuild) {
    if (m.user?.bot) continue;

    const regDb = dbPorId.get(m.id) || null;
    const nomeReal =
      (regDb?.nome_social && regDb.nome_social.trim()) ||
      (regDb?.nome && regDb.nome.trim()) ||
      mapaNomesReais.get(m.id) ||
      m.displayName ||
      m.user.globalName ||
      m.user.username;

    const raLimpo = String(regDb?.ra || '').replace(/\D/g, '');
    const nomeNorm = normalizarTextoComparacao(nomeReal);

    let contatoNotion = (raLimpo && notionPorRa.get(raLimpo)) || notionPorNome.get(nomeNorm) || null;
    if (!contatoNotion && nomeNorm) {
      // Busca parcial segura pelo primeiro e último nome caso haja abreviação
      contatoNotion =
        contatosNotion.find((c) => {
          const cn = normalizarTextoComparacao(c.nome);
          return cn && (cn.includes(nomeNorm) || nomeNorm.includes(cn));
        }) || null;
    }

    const email = (regDb?.email || contatoNotion?.email || '').trim();
    const setores = identificarSetoresDoMembro(m, regDb, contatoNotion);

    const temCargoMembro = m.roles.cache.some((r) => {
      const rn = normalizarTextoComparacao(r.name);
      return (
        rn === 'membro cyberguard' ||
        rn === normalizarTextoComparacao(config.roleAprovadoNome || 'Membro') ||
        rn === 'lideres' ||
        rn === 'vice-lider'
      );
    });

    const ehEntusiastaApenas =
      !temCargoMembro &&
      setores.length === 0 &&
      m.roles.cache.some((r) => normalizarTextoComparacao(r.name) === 'entusiasta');

    const ehMembroProjeto =
      !ehEntusiastaApenas &&
      (temCargoMembro ||
        setores.length > 0 ||
        Boolean(regDb && ['concluido', 'aguardando_assinatura', 'aprovado'].includes(regDb.status)));

    catalogo.set(m.id, {
      id: m.id,
      member: m,
      nome: nomeReal,
      username: m.user.username,
      email,
      setores,
      ehLider: ehLiderAutorizado(m),
      ehMembroProjeto,
    });
  }

  return catalogo;
}

/**
 * Monta o Embed e os Botões do Painel Oficial de Avisos e Eventos no canal #📢avisos.
 */
function montarPainelAvisos() {
  const embed = new EmbedBuilder()
    .setColor(0x2563eb)
    .setTitle('📢 Central de Avisos & Agenda de Eventos • CyberGuard UTFPR')
    .setDescription(
      'Bem-vindo(a) à **Central Oficial de Comunicados e Agendamentos** do CyberGuard!\n\n' +
        'Este painel permite o envio de **Avisos Oficiais** e a marcação automática de **Eventos no Google Calendar** ' +
        'direcionados exclusivamente às equipes ou integrantes selecionados.\n\n' +
        '### 🧭 Como funciona?\n' +
        '📢 **Enviar Aviso**\n' +
        'Cria um comunicado (tópico privado, DM, E-mail e WhatsApp) com suporte a **🖼️ imagens anexadas**, opção de **marcar evento no Google Calendar junto** e escolha entre **🚀 Enviar Agora** ou **⏰ Agendar Envio**.\n\n' +
        '📅 **Marcar Evento (Google Calendar)**\n' +
        'Agenda reuniões, treinamentos ou entregas diretamente no **Google Calendar** (API + convite `.ics` por e-mail), com opção de **também enviar um aviso** (Discord, DM e WhatsApp) e escolher **🚀 Enviar Agora** ou **⏰ Agendar Envio**.\n\n' +
        '⏰ **Envios Agendados**\n' +
        'Permite que Líderes, RH e Presidência consultem, reagendem, disparem imediatamente ou cancelem avisos e eventos programados.\n\n' +
        '📬 **Meus Avisos & Eventos**\n' +
        'Consulte a qualquer momento todos os avisos e eventos enviados para você ou para o seu setor.'
    )
    .addFields({
      name: '🔐 Permissões de Envio',
      value:
        '• **Líderes de Setor:** Podem enviar ou agendar avisos e eventos **individualmente** (para membros do seu setor) ou para **todo o seu setor**.\n' +
        '• **Recursos Humanos, Presidente e Vice-Presidente:** Podem enviar ou agendar **individualmente**, para **um setor específico** ou para **todos os setores**.',
    })
    .setFooter({ text: 'CyberGuard UTFPR • Comunicação Interna, Agendamento & Google Calendar' })
    .setTimestamp();

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('painel_avisos_novo_aviso')
      .setLabel('Enviar Aviso')
      .setStyle(ButtonStyle.Primary)
      .setEmoji('📢'),
    new ButtonBuilder()
      .setCustomId('painel_avisos_novo_evento')
      .setLabel('Marcar Evento')
      .setStyle(ButtonStyle.Success)
      .setEmoji('📅'),
    new ButtonBuilder()
      .setCustomId('painel_avisos_agendados')
      .setLabel('Envios Agendados')
      .setStyle(ButtonStyle.Secondary)
      .setEmoji('⏰'),
    new ButtonBuilder()
      .setCustomId('painel_avisos_meus_avisos')
      .setLabel('Meus Avisos & Eventos')
      .setStyle(ButtonStyle.Secondary)
      .setEmoji('📬')
  );

  return { embeds: [embed], components: [row] };
}

/**
 * Garante que todos os cargos de setores e membros possam visualizar o canal #📢avisos
 * (para enxergarem o painel e os seus respectivos tópicos privados de avisos/eventos).
 */
async function sincronizarPermissoesVisualizacaoCanalAvisos(canal) {
  try {
    const guild = canal.guild;
    if (!guild) return;

    const nomesCargosPermitidos = new Set(
      [
        ...LISTA_SETORES,
        'Hackink Ético',
        'RH CyberGuard',
        'Membro CyberGuard',
        config.roleAprovadoNome,
        config.roleLiderNome,
        config.roleViceLiderNome,
        'Vice-Lider',
      ]
        .filter(Boolean)
        .map((n) => normalizarTextoComparacao(n))
    );

    const idsPermitidos = new Set(
      [
        config.roleHackingEticoId,
        config.roleEducacionalId,
        config.roleDesenvolvimentoId,
        config.roleViceLiderId,
        process.env.PONTO_ROLE_LIDERES_ID,
        process.env.PONTO_ROLE_RH_ID,
      ].filter(Boolean)
    );

    for (const [, role] of guild.roles.cache) {
      if (idsPermitidos.has(role.id) || nomesCargosPermitidos.has(normalizarTextoComparacao(role.name))) {
        const overwriteAtual = canal.permissionOverwrites?.cache?.get(role.id);
        if (!overwriteAtual || !overwriteAtual.allow.has(PermissionFlagsBits.ViewChannel)) {
          await canal.permissionOverwrites
            .edit(role.id, {
              ViewChannel: true,
              ReadMessageHistory: true,
            })
            .catch(() => {});
        }
      }
    }
  } catch (err) {
    console.warn('[avisos] Não foi possível sincronizar permissões do canal de avisos:', err.message);
  }
}

/**
 * Publica ou atualiza automaticamente o painel fixo no canal de avisos (CANAL_AVISOS_ID).
 */
async function garantirPainelAvisos(client, canalIdCustom = null) {
  const canalId = canalIdCustom || config.canalAvisosId;
  if (!canalId) {
    console.log('[avisos] Nenhum canal de avisos configurado (CANAL_AVISOS_ID vazio).');
    return null;
  }

  try {
    const canal = await client.channels.fetch(canalId);
    if (!canal || !canal.isTextBased()) {
      console.warn(`[avisos] Canal de avisos (${canalId}) não encontrado ou não é de texto.`);
      return null;
    }

    await sincronizarPermissoesVisualizacaoCanalAvisos(canal);

    const mensagens = await canal.messages.fetch({ limit: 25 });
    const painelExistente = mensagens.find(
      (m) =>
        m.author.id === client.user.id &&
        m.embeds.length > 0 &&
        m.embeds[0].title?.includes('Central de Avisos & Agenda de Eventos')
    );

    const painelData = montarPainelAvisos();

    if (painelExistente) {
      await painelExistente.edit(painelData);
      console.log(`[avisos] Painel de avisos e eventos atualizado no canal #${canal.name}.`);
      return painelExistente;
    }

    const novaMensagem = await canal.send(painelData);
    console.log(`[avisos] Novo painel de avisos e eventos publicado no canal #${canal.name}.`);
    return novaMensagem;
  } catch (err) {
    console.error('[avisos] Erro ao garantir painel de avisos:', err.message);
    return null;
  }
}

/**
 * Monta e exibe o Modal de preenchimento (Aviso ou Evento) para o rascunho selecionado.
 */
async function exibirModalParaRascunho(interaction, dadosRascunho) {
  limparRascunhosAntigos();
  const token = crypto.randomBytes(6).toString('hex');
  rascunhosPendentes.set(token, {
    ...dadosRascunho,
    criadoEm: Date.now(),
  });

  if (dadosRascunho.tipo === 'aviso') {
    const modal = new ModalBuilder()
      .setCustomId(`modal_avisos_enviar_aviso_${token}`)
      .setTitle(`📢 Passo 1/2 • ${dadosRascunho.resumoAlvo.slice(0, 27)}`);

    const inputTitulo = new TextInputBuilder()
      .setCustomId('input_aviso_titulo')
      .setLabel('Título do Aviso')
      .setPlaceholder('Ex.: Alinhamento de demandas da semana')
      .setStyle(TextInputStyle.Short)
      .setMinLength(3)
      .setMaxLength(150)
      .setRequired(true);

    const inputCorpo = new TextInputBuilder()
      .setCustomId('input_aviso_corpo')
      .setLabel('Corpo do Texto (Mensagem do Aviso)')
      .setPlaceholder('Digite o conteúdo completo do comunicado que será enviado aos membros e por e-mail...')
      .setStyle(TextInputStyle.Paragraph)
      .setMinLength(5)
      .setMaxLength(3500)
      .setRequired(true);

    modal.addComponents(
      new ActionRowBuilder().addComponents(inputTitulo),
      new ActionRowBuilder().addComponents(inputCorpo)
    );

    return interaction.showModal(modal);
  }

  // Modal de Evento (Google Calendar)
  const modal = new ModalBuilder()
    .setCustomId(`modal_avisos_enviar_evento_${token}`)
    .setTitle(`📅 Passo 1/2 • ${dadosRascunho.resumoAlvo.slice(0, 27)}`);

  const inputTitulo = new TextInputBuilder()
    .setCustomId('input_evento_titulo')
    .setLabel('Título do Evento')
    .setPlaceholder('Ex.: Reunião de Alinhamento / Workshop do Setor')
    .setStyle(TextInputStyle.Short)
    .setMinLength(3)
    .setMaxLength(150)
    .setRequired(true);

  const inputData = new TextInputBuilder()
    .setCustomId('input_evento_data')
    .setLabel('Data do Evento (DD/MM/AAAA)')
    .setPlaceholder('Ex.: 15/11/2026')
    .setStyle(TextInputStyle.Short)
    .setMinLength(4)
    .setMaxLength(20)
    .setRequired(true);

  const inputHorario = new TextInputBuilder()
    .setCustomId('input_evento_horario')
    .setLabel('Horário de Início e Fim (HH:MM - HH:MM)')
    .setPlaceholder('Ex.: 19:00 - 20:30 (ou apenas 19:00 para 1h de duração)')
    .setStyle(TextInputStyle.Short)
    .setMinLength(2)
    .setMaxLength(30)
    .setRequired(true);

  const inputLocal = new TextInputBuilder()
    .setCustomId('input_evento_local')
    .setLabel('Local ou Link da Reunião (Opcional)')
    .setPlaceholder('Ex.: Call do Discord / Link do Google Meet / Sala UTFPR')
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(200);

  const inputDescricao = new TextInputBuilder()
    .setCustomId('input_evento_descricao')
    .setLabel('Descrição / Pauta do Evento')
    .setPlaceholder('Descreva os tópicos do evento que constarão no Google Calendar e no e-mail...')
    .setStyle(TextInputStyle.Paragraph)
    .setMinLength(5)
    .setMaxLength(2500)
    .setRequired(true);

  modal.addComponents(
    new ActionRowBuilder().addComponents(inputTitulo),
    new ActionRowBuilder().addComponents(inputData),
    new ActionRowBuilder().addComponents(inputHorario),
    new ActionRowBuilder().addComponents(inputLocal),
    new ActionRowBuilder().addComponents(inputDescricao)
  );

  return interaction.showModal(modal);
}

/**
 * Monta o HTML institucional para envio de Aviso ou Evento por e-mail.
 */
function montarEmailHtml({
  tipo,
  titulo,
  descricao,
  escopoLabel,
  autorNome,
  nomeDestinatario,
  dadosEvento = null,
  enviarAviso = true,
  qtdImagensCid = 0,
}) {
  const temEvento = Boolean(dadosEvento);
  const combinado = Boolean(enviarAviso && temEvento);
  const corPrimaria = temEvento && !enviarAviso ? '#16a34a' : '#2563eb';
  const badgeTipo = combinado
    ? '📢📅 AVISO OFICIAL + EVENTO • GOOGLE CALENDAR'
    : temEvento
      ? '📅 EVENTO AGENDADO • GOOGLE CALENDAR'
      : '📢 COMUNICADO OFICIAL';
  const placeholdersLinks = [];
  const criarTagLink = (urlRaw, labelEscapado = null) => {
    const urlLimpa = String(urlRaw || '').replace(/[.,;:!?\)]+$/, '');
    const sufixo = String(urlRaw || '').slice(urlLimpa.length);
    const urlSegura = urlLimpa.replace(/"/g, '&quot;');
    const texto = labelEscapado || urlLimpa;
    const idx = placeholdersLinks.length;
    placeholdersLinks.push(
      `<a href="${urlSegura}" target="_blank" rel="noopener noreferrer" style="color:#2563eb;text-decoration:underline;word-break:break-all;">${texto}</a>`
    );
    return `__CYBERGUARD_LINK_${idx}__${sufixo}`;
  };

  let descricaoHtml = String(descricao || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    // Links markdown [rótulo](https://...)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s<>"]+)\)/gi, (_, rotulo, url) =>
      criarTagLink(url, rotulo)
    )
    // URLs diretas https://... ou http://...
    .replace(/(https?:\/\/[^\s<>"']+)/gi, (url) => criarTagLink(url))
    // Negrito **texto** -> <strong>texto</strong>
    .replace(/\*\*(.+?)\*\*/gs, '<strong>$1</strong>')
    .replace(/\r?\n/g, '<br/>');

  for (let i = 0; i < placeholdersLinks.length; i++) {
    descricaoHtml = descricaoHtml.replace(`__CYBERGUARD_LINK_${i}__`, placeholdersLinks[i]);
  }

  const tituloEventoLinha =
    dadosEvento?.tituloEvento &&
    dadosEvento.tituloEvento.trim().toLowerCase() !== String(titulo || '').trim().toLowerCase()
      ? `<strong>Evento:</strong> ${dadosEvento.tituloEvento}<br/>`
      : '';

  const blocoEventoHtml = dadosEvento
    ? `
      <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;padding:16px;margin:18px 0;">
        <div style="font-weight:700;color:#166534;font-size:15px;margin-bottom:8px;">🗓️ Detalhes do Agendamento</div>
        <div style="font-size:14px;color:#1e293b;line-height:1.6;">
          ${tituloEventoLinha}
          <strong>Data:</strong> ${dadosEvento.dataFormatada}<br/>
          <strong>Horário:</strong> ${dadosEvento.horarioFormatado} (Horário de Brasília)<br/>
          <strong>Local / Canal:</strong> ${dadosEvento.local || 'Discord • CyberGuard UTFPR'}
        </div>
        <div style="margin-top:14px;">
          <a href="${dadosEvento.linkTemplate}" target="_blank" style="display:inline-block;background:#16a34a;color:#ffffff;text-decoration:none;font-weight:600;padding:10px 18px;border-radius:8px;font-size:14px;">
            📅 Visualizar no Google Calendar
          </a>
        </div>
      </div>
    `
    : '';

  const textoIntro = combinado
    ? 'Você recebeu um novo aviso oficial com agendamento no Google Calendar no projeto <strong>CyberGuard UTFPR</strong>:'
    : temEvento
      ? 'Você recebeu uma convocação de evento no Google Calendar do projeto <strong>CyberGuard UTFPR</strong>:'
      : 'Você recebeu um novo aviso oficial no projeto <strong>CyberGuard UTFPR</strong>:';

  const textoRodape = enviarAviso
    ? 'Este comunicado também está disponível exclusivamente para você no canal <strong>#📢avisos</strong> do servidor do Discord do CyberGuard UTFPR.'
    : 'Este convite foi adicionado ao seu Google Calendar e também pode ser consultado no botão <strong>Meus Avisos & Eventos</strong> do Discord.';

  return `
<!DOCTYPE html>
<html lang="pt-BR">
<head><meta charset="UTF-8"/></head>
<body style="margin:0;padding:20px;background-color:#f1f5f9;font-family:Segoe UI,Roboto,Helvetica,Arial,sans-serif;">
  <div style="max-width:620px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 4px 14px rgba(15,23,42,0.08);">
    <div style="background:${corPrimaria};padding:22px 26px;color:#ffffff;">
      <div style="font-size:12px;font-weight:700;letter-spacing:0.8px;opacity:0.9;">${badgeTipo}</div>
      <h1 style="margin:6px 0 0 0;font-size:21px;font-weight:700;">${titulo}</h1>
    </div>
    <div style="padding:24px 26px;color:#1e293b;">
      <p style="margin-top:0;font-size:15px;">Olá, <strong>${nomeDestinatario || 'Integrante'}</strong>!</p>
      <p style="font-size:14px;color:#475569;margin-bottom:16px;">
        ${textoIntro}
      </p>
      <div style="background:#f8fafc;border-left:4px solid ${corPrimaria};padding:12px 16px;border-radius:6px;margin-bottom:18px;font-size:13px;color:#334155;">
        <strong>Destinatários / Setor:</strong> ${escopoLabel}<br/>
        <strong>Enviado por:</strong> ${autorNome}
      </div>
      ${blocoEventoHtml}
      ${qtdImagensCid > 0 ? Array.from({ length: qtdImagensCid }, (_, idx) => `<div style="margin:16px 0;text-align:center;"><img src="cid:aviso-img-${idx}" alt="Imagem do comunicado" style="max-width:100%;height:auto;border-radius:10px;border:1px solid #e2e8f0;"/></div>`).join('') : ''}
      <div style="font-size:15px;line-height:1.65;color:#0f172a;background:#ffffff;border:1px solid #e2e8f0;border-radius:8px;padding:16px;">
        ${descricaoHtml}
      </div>
      <p style="font-size:12px;color:#64748b;margin-top:22px;margin-bottom:0;">
        ${textoRodape}
      </p>
    </div>
  </div>
</body>
</html>
  `.trim();
}

/**
 * Envia os e-mails de aviso ou evento (com convite iCalendar METHOD:REQUEST para o Google Calendar)
 * aos membros destinatários que possuem endereço de e-mail cadastrado.
 */
async function dispararEmailsDestinatarios({
  tipo,
  titulo,
  descricao,
  escopoLabel,
  autorNome,
  destinatarios,
  dadosEvento = null,
  enviarAviso = true,
  imagensComBuffer = [],
}) {
  if (!config.smtp.host || !config.smtp.user) {
    console.warn('[avisos] SMTP não configurado. Envio de e-mails ignorado.');
    return { enviados: 0, semEmail: destinatarios.length, falhas: 0 };
  }

  const comEmail = destinatarios.filter((d) => d.email && d.email.includes('@'));
  const semEmail = destinatarios.length - comEmail.length;
  let enviados = 0;
  let falhas = 0;
  const temEvento = Boolean(dadosEvento);
  const combinado = Boolean(enviarAviso && temEvento);

  const loteTamanho = 5;
  for (let i = 0; i < comEmail.length; i += loteTamanho) {
    const lote = comEmail.slice(i, i + loteTamanho);
    const resultados = await Promise.allSettled(
      lote.map(async (dest) => {
        const html = montarEmailHtml({
          tipo,
          titulo,
          descricao,
          escopoLabel,
          autorNome,
          nomeDestinatario: dest.nome,
          dadosEvento,
          enviarAviso,
          qtdImagensCid: imagensComBuffer.length,
        });

        const cabecalhoTxt = combinado
          ? 'NOVO AVISO + EVENTO AGENDADO'
          : temEvento
            ? 'NOVO EVENTO AGENDADO'
            : 'NOVO AVISO OFICIAL';

        const textoSimples =
          `Olá, ${dest.nome}!\n\n` +
          `${cabecalhoTxt} — CyberGuard UTFPR\n` +
          `------------------------------------------------------------\n` +
          `Título: ${titulo}\n` +
          `Setor / Destino: ${escopoLabel}\n` +
          `Enviado por: ${autorNome}\n` +
          (dadosEvento
            ? (dadosEvento.tituloEvento ? `Evento: ${dadosEvento.tituloEvento}\n` : '') +
              `Data: ${dadosEvento.dataFormatada}\nHorário: ${dadosEvento.horarioFormatado}\nLocal: ${dadosEvento.local}\nGoogle Calendar: ${dadosEvento.linkTemplate}\n`
            : '') +
          `------------------------------------------------------------\n\n` +
          `${descricao}\n\n` +
          `-- CyberGuard UTFPR`;

        const subject = combinado
          ? `📢📅 [CyberGuard • ${escopoLabel}] ${titulo} (${dadosEvento.dataFormatada})`
          : temEvento
            ? `📅 [CyberGuard • ${escopoLabel}] Evento: ${titulo} (${dadosEvento.dataFormatada})`
            : `📢 [CyberGuard • ${escopoLabel}] Aviso: ${titulo}`;

        const mailOptions = {
          from: config.smtp.from || config.smtp.user,
          to: dest.email,
          subject,
          text: textoSimples,
          html,
          attachments:
            imagensComBuffer.length > 0
              ? imagensComBuffer.map((img, idx) => ({
                  filename: img.filename,
                  content: img.buffer,
                  contentType: img.mimetype,
                  cid: `aviso-img-${idx}`,
                }))
              : undefined,
        };

        if (temEvento && dadosEvento) {
          // Gera o iCalendar (.ics) com METHOD:REQUEST incluindo o destinatário como ATTENDEE
          const icsIndividual = gerarIcsEvento({
            uid: dadosEvento.uid,
            titulo: dadosEvento.tituloEvento || titulo,
            descricao: dadosEvento.descricaoEvento || descricao,
            local: dadosEvento.local,
            inicio: dadosEvento.inicio,
            fim: dadosEvento.fim,
            organizadorEmail: config.smtp.user,
            organizadorNome: `${autorNome} (CyberGuard UTFPR)`,
            emailsConvidados: comEmail.map((c) => c.email),
          });

          mailOptions.icalEvent = {
            filename: 'evento-cyberguard.ics',
            method: 'REQUEST',
            content: icsIndividual,
          };
        }

        await transporter.sendMail(mailOptions);
      })
    );

    for (const r of resultados) {
      if (r.status === 'fulfilled') enviados++;
      else {
        falhas++;
        console.error('[avisos] Falha ao enviar e-mail individual:', r.reason?.message || r.reason);
      }
    }
  }

  return { enviados, semEmail, falhas };
}

/**
 * Publica o aviso/evento no canal #📢avisos dentro de um Tópico Privado (PrivateThread com invitable: false)
 * onde APENAS os membros destinatários (do setor ou selecionados individualmente) são adicionados e conseguem ver.
 */
async function publicarNoCanalAvisosRestrito({
  client,
  guild,
  autorId,
  embed,
  destinatarios,
  nomeTopico,
  imagensComBuffer = [],
}) {
  const canalId = config.canalAvisosId;
  if (!canalId) return null;

  try {
    const canal = await client.channels.fetch(canalId);
    if (!canal || !canal.isTextBased() || !canal.threads) return null;

    const thread = await canal.threads.create({
      name: nomeTopico.slice(0, 95),
      autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
      type: ChannelType.PrivateThread,
      invitable: false,
      reason: `Comunicação restrita CyberGuard: ${nomeTopico.slice(0, 60)}`,
    });

    // Adiciona o autor e exclusivamente os membros destinatários ao tópico privado
    const idsParaAdicionar = Array.from(
      new Set([autorId, ...destinatarios.map((d) => d.id)].filter(Boolean))
    );

    for (const uid of idsParaAdicionar) {
      await thread.members.add(uid).catch(() => {});
    }

    // Menciona os destinatários em blocos para notificá-los dentro do tópico privado
    const mencoes = destinatarios.map((d) => `<@${d.id}>`);
    const textoMencoes =
      mencoes.length <= 25
        ? mencoes.join(' ')
        : `${mencoes.slice(0, 25).join(' ')} (+${mencoes.length - 25} membros)`;

    const files = imagensComBuffer.map((img) => new AttachmentBuilder(img.buffer, { name: img.filename }));
    await thread.send({
      content: `🔔 **Destinatários autorizados:** ${textoMencoes}`,
      embeds: [embed],
      files,
    });

    return thread;
  } catch (err) {
    console.error('[avisos] Erro ao criar tópico privado no canal de avisos:', err.message);
    return null;
  }
}

/**
 * Envia o Passo 1 (seleção de destinatários) de acordo com o cargo do usuário:
 * - Líder de setor comum: apenas Individualmente (membros do seu setor) ou Meu Setor.
 * - RH / Presidente / Vice-Presidente: Individualmente, Setor específico ou Todos os setores.
 */
async function iniciarSelecaoDestinatarios(interaction, tipo) {
  await interaction.deferReply({ ephemeral: true });

  const member = interaction.member;
  if (!ehLiderAutorizado(member)) {
    return interaction.editReply({
      content:
        '❌ **Acesso restrito:** Apenas **Líderes de Setor**, **Recursos Humanos**, **Presidente** ou **Vice-Presidente** podem enviar avisos ou marcar eventos.',
    });
  }

  const acessoGeral = temPermissaoGeralAvisos(member);
  const catalogo = await obterCatalogoMembrosServidor(interaction.guild);
  const infoAutor = catalogo.get(interaction.user.id);
  const setoresDoLider = infoAutor?.setores || identificarSetoresDoMembro(member);

  const tituloPasso =
    tipo === 'evento'
      ? '📅 Marcar Evento no Google Calendar — Seleção de Destinatários'
      : '📢 Enviar Aviso Oficial — Seleção de Destinatários';

  if (acessoGeral) {
    const embed = new EmbedBuilder()
      .setColor(tipo === 'evento' ? 0x16a34a : 0x2563eb)
      .setTitle(tituloPasso)
      .setDescription(
        'Você possui permissão de **Acesso Geral (RH / Presidência)**.\n\n' +
          'Escolha abaixo para quem deseja enviar:\n' +
          '• **Menu 1 (Por Escopo / Setor):** Selecione **Todos os Setores** ou um **Setor Específico**.\n' +
          '• **Menu 2 (Individualmente):** Selecione **1 ou mais integrantes** diretamente.\n\n' +
          '💡 *Ao preencher o formulário a seguir e clicar em **Enviar**, nada é disparado ainda: você verá a **prévia** para **anexar imagem**, **vincular evento/aviso** e escolher **🚀 Enviar Agora** ou **⏰ Agendar Envio**.*'
      );

    const selectEscopo = new StringSelectMenuBuilder()
      .setCustomId(`avisos_sel_escopo_${tipo}`)
      .setPlaceholder('🏢 Selecionar um Setor Específico ou Todos os Setores...')
      .addOptions([
        {
          label: 'Todos os Setores (Todos os Membros)',
          value: 'todos',
          description: 'Envia para todos os integrantes ativos do CyberGuard',
          emoji: '🌐',
        },
        ...LISTA_SETORES.map((setor) => ({
          label: `Setor: ${setor}`,
          value: `setor:${setor}`,
          description: `Envia exclusivamente para os integrantes de ${setor}`,
          emoji: EMOJI_SETOR[setor] || '🏢',
        })),
        {
          label: 'Somente Líderes & Vice-Líderes',
          value: 'setor:Líderes',
          description: 'Envia apenas para os líderes e vice-líderes de setores',
          emoji: '👑',
        },
      ]);

    const selectUsuarios = new UserSelectMenuBuilder()
      .setCustomId(`avisos_sel_usuarios_${tipo}`)
      .setPlaceholder('👤 Ou selecione 1 ou mais membros individualmente...')
      .setMinValues(1)
      .setMaxValues(15);

    return interaction.editReply({
      embeds: [embed],
      components: [
        new ActionRowBuilder().addComponents(selectEscopo),
        new ActionRowBuilder().addComponents(selectUsuarios),
      ],
    });
  }

  // Líder de Setor: restrito ao(s) seu(s) próprio(s) setor(es)
  if (setoresDoLider.length === 0) {
    return interaction.editReply({
      content:
        '⚠️ Você possui o cargo de Líder, mas nenhum cargo de setor específico foi identificado no seu perfil do Discord. Peça ao RH ou Presidência para vincular o cargo do seu setor.',
    });
  }

  const membrosDosMeusSetores = Array.from(catalogo.values())
    .filter((m) => m.setores.some((s) => setoresDoLider.includes(s)))
    .sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));

  const embed = new EmbedBuilder()
    .setColor(tipo === 'evento' ? 0x16a34a : 0x2563eb)
    .setTitle(tituloPasso)
    .setDescription(
      `Setor(es) sob sua liderança: **${setoresDoLider.join(', ')}**\n\n` +
        'Escolha como deseja direcionar:\n' +
        '• **Para todo o seu setor:** Clique no botão do setor abaixo.\n' +
        '• **Individualmente:** Selecione 1 ou mais membros do seu setor na lista abaixo.\n\n' +
        '💡 *Ao enviar o formulário, nada é disparado ainda: você verá a **prévia** para **anexar imagem**, **vincular evento/aviso** e escolher **🚀 Enviar Agora** ou **⏰ Agendar Envio**.*'
    );

  const componentes = [];

  const rowBotoesSetor = new ActionRowBuilder();
  for (const setor of setoresDoLider.slice(0, 5)) {
    rowBotoesSetor.addComponents(
      new ButtonBuilder()
        .setCustomId(`avisos_btn_setor_${tipo}_${setor}`)
        .setLabel(`Todo o Setor: ${setor}`)
        .setStyle(ButtonStyle.Primary)
        .setEmoji(EMOJI_SETOR[setor] || '🏢')
    );
  }
  componentes.push(rowBotoesSetor);

  if (membrosDosMeusSetores.length > 0) {
    const opcoesMembros = membrosDosMeusSetores.slice(0, 25).map((m) => ({
      label: m.nome.slice(0, 95),
      value: m.id,
      description: `@${m.username} • ${m.setores.join(', ')}`.slice(0, 95),
      emoji: '👤',
    }));

    const selectMembrosSetor = new StringSelectMenuBuilder()
      .setCustomId(`avisos_sel_membro_setor_${tipo}`)
      .setPlaceholder(`👤 Enviar individualmente para membro(s) de ${setoresDoLider[0]}...`)
      .setMinValues(1)
      .setMaxValues(Math.min(15, opcoesMembros.length))
      .addOptions(opcoesMembros);

    componentes.push(new ActionRowBuilder().addComponents(selectMembrosSetor));
  }

  return interaction.editReply({
    embeds: [embed],
    components: componentes,
  });
}

/**
 * Exibe de forma efêmera (visível apenas para quem clicou) os avisos e eventos
 * destinados ao membro ou ao setor dele no próprio canal #📢avisos.
 */
async function exibirMeusAvisosEventos(interaction) {
  await interaction.deferReply({ ephemeral: true });

  const catalogo = await obterCatalogoMembrosServidor(interaction.guild);
  const infoMembro = catalogo.get(interaction.user.id);
  const meusSetores = infoMembro?.setores || identificarSetoresDoMembro(interaction.member);
  if (ehLiderAutorizado(interaction.member)) {
    meusSetores.push('Líderes');
  }

  const registros = await db.listarAvisosEventosParaMembro(interaction.user.id, meusSetores, 10);

  if (!registros || registros.length === 0) {
    const embedVazio = new EmbedBuilder()
      .setColor(0x64748b)
      .setTitle('📬 Meus Avisos & Eventos • CyberGuard')
      .setDescription(
        `Olá, **${infoMembro?.nome || interaction.user.username}**!\n` +
          `Setor(es) vinculados: **${meusSetores.length ? meusSetores.join(', ') : 'Membro Geral'}**\n\n` +
          'Você ainda não possui avisos ou eventos recentes registrados para o seu perfil ou setor.'
      );
    return interaction.editReply({ embeds: [embedVazio] });
  }

  const embed = new EmbedBuilder()
    .setColor(0x2563eb)
    .setTitle('📬 Meus Avisos & Eventos Recentes')
    .setDescription(
      `Exibindo os últimos comunicados e agendamentos direcionados a **${
        infoMembro?.nome || interaction.user.username
      }** (${meusSetores.length ? meusSetores.join(', ') : 'Geral'}):`
    )
    .setFooter({ text: 'Visível apenas para você • CyberGuard UTFPR' })
    .setTimestamp();

  for (const item of registros.slice(0, 8)) {
    const icone = item.tipo === 'evento' ? '📅' : '📢';
    const escopoTxt =
      item.escopo === 'todos'
        ? 'Todos os Setores'
        : item.escopo === 'setor'
          ? `Setor: ${item.setor_alvo}`
          : 'Individual';

    let detalhes = `${item.descricao.slice(0, 280)}${item.descricao.length > 280 ? '...' : ''}`;
    if (item.tipo === 'evento' && item.data_inicio) {
      const tsIni = Math.floor(new Date(item.data_inicio).getTime() / 1000);
      detalhes = `🗓️ **Quando:** <t:${tsIni}:F> (<t:${tsIni}:R>)\n` + detalhes;
      if (item.calendar_link) {
        detalhes += `\n🔗 [Abrir no Google Calendar](${item.calendar_link})`;
      }
    }
    if (item.thread_id) {
      detalhes += `\n💬 Tópico exclusivo: <#${item.thread_id}>`;
    }
    detalhes += `\n*Por ${item.autor_nome} • ${escopoTxt}*`;

    embed.addFields({
      name: `${icone} ${item.titulo.slice(0, 200)}`,
      value: detalhes.slice(0, 1024),
    });
  }

  return interaction.editReply({ embeds: [embed] });
}

/**
 * Resolve a lista final de objetos de destinatários com base no rascunho selecionado.
 */
function resolverDestinatariosDoRascunho(catalogo, rascunho) {
  const todosMembros = Array.from(catalogo.values());

  if (rascunho.escopo === 'individual') {
    const idsAlvo = new Set(rascunho.destinatariosIds || []);
    return todosMembros.filter((m) => idsAlvo.has(m.id));
  }

  if (rascunho.escopo === 'setor') {
    if (rascunho.setorAlvo === 'Líderes') {
      return todosMembros.filter((m) => m.ehLider);
    }
    return todosMembros.filter((m) => m.setores.includes(rascunho.setorAlvo));
  }

  // escopo === 'todos'
  return todosMembros.filter((m) => m.ehMembroProjeto);
}

/**
 * Formata o rótulo legível do escopo/destinatários para embeds, e-mails e listas.
 */
function formatarEscopoLabel(escopo, setorAlvo, destinatarios = []) {
  if (escopo === 'todos') return 'Todos os Setores (Geral)';
  if (escopo === 'setor') return `Setor: ${setorAlvo}`;
  if (destinatarios.length === 1 && destinatarios[0]?.nome) {
    return `Individual (${destinatarios[0].nome})`;
  }
  const qtd = destinatarios.length;
  return qtd > 0 ? `Individual (${qtd} membro(s))` : 'Individual';
}

/**
 * Verifica se um membro tem permissão para gerenciar (enviar agora, reagendar ou cancelar)
 * um registro agendado específico.
 */
function podeGerenciarItemAgendado(member, item) {
  if (!member || !item) return false;
  if (!ehLiderAutorizado(member)) return false;
  if (temPermissaoGeralAvisos(member)) return true;

  const userId = member.id || member.user?.id;
  if (item.autor_id && String(item.autor_id) === String(userId)) return true;

  if (item.escopo === 'setor' && item.setor_alvo) {
    const setoresLider = identificarSetoresDoMembro(member);
    if (setoresLider.includes(item.setor_alvo)) return true;
  }

  return false;
}

/**
 * Monta o Modal para informar a data e o horário de envio agendado (ou reagendamento).
 */
async function exibirModalAgendamento(
  interaction,
  { customId, tituloModal, dataPadrao = '', horarioPadrao = '' }
) {
  const modal = new ModalBuilder()
    .setCustomId(customId)
    .setTitle(tituloModal.slice(0, 45));

  const inputData = new TextInputBuilder()
    .setCustomId('input_agendar_data')
    .setLabel('Data do Envio (DD/MM/AAAA, hoje ou amanhã)')
    .setPlaceholder('Ex.: 15/12/2026, hoje ou amanhã')
    .setStyle(TextInputStyle.Short)
    .setMinLength(4)
    .setMaxLength(20)
    .setRequired(true);

  if (dataPadrao) {
    inputData.setValue(dataPadrao);
  }

  const inputHorario = new TextInputBuilder()
    .setCustomId('input_agendar_horario')
    .setLabel('Horário do Envio (HH:MM — Brasília)')
    .setPlaceholder('Ex.: 09:00 ou 18:30')
    .setStyle(TextInputStyle.Short)
    .setMinLength(2)
    .setMaxLength(10)
    .setRequired(true);

  if (horarioPadrao) {
    inputHorario.setValue(horarioPadrao);
  }

  modal.addComponents(
    new ActionRowBuilder().addComponents(inputData),
    new ActionRowBuilder().addComponents(inputHorario)
  );

  return interaction.showModal(modal);
}

/**
 * Abre o Modal para vincular (ou editar) um Evento do Google Calendar dentro de um Aviso.
 */
async function exibirModalVincularEvento(interaction, confirmToken, confirmacao) {
  const modal = new ModalBuilder()
    .setCustomId(`modal_avisos_vincular_evento_${confirmToken}`)
    .setTitle('📅 Marcar Evento (Google Calendar)');

  const evAtual = confirmacao.evento || null;
  const tituloPadrao = (evAtual?.titulo || confirmacao.aviso?.titulo || '').slice(0, 150);

  const inputTitulo = new TextInputBuilder()
    .setCustomId('input_evento_titulo')
    .setLabel('Título do Evento')
    .setPlaceholder('Ex.: Confraternização CyberGuard / Reunião Geral')
    .setStyle(TextInputStyle.Short)
    .setMinLength(3)
    .setMaxLength(150)
    .setRequired(true);
  if (tituloPadrao) inputTitulo.setValue(tituloPadrao);

  const inputData = new TextInputBuilder()
    .setCustomId('input_evento_data')
    .setLabel('Data do Evento (DD/MM/AAAA)')
    .setPlaceholder('Ex.: 16/12/2026')
    .setStyle(TextInputStyle.Short)
    .setMinLength(4)
    .setMaxLength(20)
    .setRequired(true);
  if (evAtual?.dataInputOriginal || evAtual?.dataFormatada) {
    inputData.setValue(evAtual.dataInputOriginal || evAtual.dataFormatada);
  }

  const inputHorario = new TextInputBuilder()
    .setCustomId('input_evento_horario')
    .setLabel('Horário (HH:MM - HH:MM ou HH:MM)')
    .setPlaceholder('Ex.: 19:00, 19h, 19hrs ou 19:00 - 22:00')
    .setStyle(TextInputStyle.Short)
    .setMinLength(2)
    .setMaxLength(30)
    .setRequired(true);
  if (evAtual?.horarioInputOriginal) {
    inputHorario.setValue(evAtual.horarioInputOriginal);
  }

  const inputLocal = new TextInputBuilder()
    .setCustomId('input_evento_local')
    .setLabel('Local ou Link da Reunião (Opcional)')
    .setPlaceholder('Ex.: Call do Discord / Google Meet / Casa do Prof. André')
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(200);
  if (evAtual?.local && evAtual.local !== 'Discord • CyberGuard UTFPR') {
    inputLocal.setValue(evAtual.local.slice(0, 200));
  }

  const inputDescricao = new TextInputBuilder()
    .setCustomId('input_evento_descricao')
    .setLabel('Pauta no Calendar (Opcional)')
    .setPlaceholder('Se deixar em branco, usará automaticamente o texto do aviso.')
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(false)
    .setMaxLength(2500);
  if (evAtual?.descricaoCustomizada) {
    inputDescricao.setValue(evAtual.descricaoCustomizada.slice(0, 2500));
  }

  modal.addComponents(
    new ActionRowBuilder().addComponents(inputTitulo),
    new ActionRowBuilder().addComponents(inputData),
    new ActionRowBuilder().addComponents(inputHorario),
    new ActionRowBuilder().addComponents(inputLocal),
    new ActionRowBuilder().addComponents(inputDescricao)
  );

  return interaction.showModal(modal);
}

/**
 * Abre o Modal para vincular (ou editar) um Aviso Oficial dentro de um Evento do Google Calendar.
 */
async function exibirModalVincularAviso(interaction, confirmToken, confirmacao) {
  const modal = new ModalBuilder()
    .setCustomId(`modal_avisos_vincular_aviso_${confirmToken}`)
    .setTitle('📢 Vincular Aviso Oficial');

  const avAtual = confirmacao.aviso || null;
  const tituloPadrao = (avAtual?.titulo || confirmacao.evento?.titulo || '').slice(0, 150);

  const inputTitulo = new TextInputBuilder()
    .setCustomId('input_aviso_titulo')
    .setLabel('Título do Aviso')
    .setPlaceholder('Ex.: Alinhamento da Semana / Confraternização')
    .setStyle(TextInputStyle.Short)
    .setMinLength(3)
    .setMaxLength(150)
    .setRequired(true);
  if (tituloPadrao) inputTitulo.setValue(tituloPadrao);

  const inputCorpo = new TextInputBuilder()
    .setCustomId('input_aviso_corpo')
    .setLabel('Corpo do Texto (Mensagem do Aviso)')
    .setPlaceholder('Digite o comunicado que será enviado no Discord, DM, E-mail e WhatsApp...')
    .setStyle(TextInputStyle.Paragraph)
    .setMinLength(5)
    .setMaxLength(3500)
    .setRequired(true);
  if (avAtual?.descricao) {
    inputCorpo.setValue(avAtual.descricao.slice(0, 3500));
  }

  modal.addComponents(
    new ActionRowBuilder().addComponents(inputTitulo),
    new ActionRowBuilder().addComponents(inputCorpo)
  );

  return interaction.showModal(modal);
}

/**
 * Monta a prévia do aviso/evento preenchido com checkboxes cruzados (Aviso <-> Evento)
 * e botões para Enviar Agora ou Agendar Envio.
 */
function montarPreviaConfirmacaoEnvio(confirmToken, confirmacao) {
  const { enviarAviso, marcarEvento, origemFluxo } = confirmacao;
  const combinado = enviarAviso && marcarEvento;

  const cor = combinado ? 0x0ea5e9 : marcarEvento ? 0x16a34a : 0x2563eb;
  const tituloCard = combinado
    ? '📢📅 Confirmar Aviso + Evento no Google Calendar'
    : marcarEvento
      ? '📅 Confirmar Evento no Google Calendar'
      : '📢 Confirmar Envio do Aviso';

  const statusLinhas = [
    `${enviarAviso ? '✅' : '⬜'} **Enviar Aviso** *(Discord #avisos, DM, E-mail e WhatsApp)*`,
    `${marcarEvento ? '✅' : '⬜'} **Marcar Evento no Google Calendar** *(API + convite \`.ics\` por e-mail)*`,
  ];

  const embed = new EmbedBuilder()
    .setColor(cor)
    .setTitle(tituloCard)
    .setDescription(
      statusLinhas.join('\n') +
        '\n\nRevise os dados abaixo. Você pode marcar/desmarcar a opção adicional ou escolher **Enviar Agora** / **Agendar Envio** (Horário de Brasília).'
    )
    .addFields({
      name: '🎯 Destinatários',
      value: `${confirmacao.escopoLabel} (**${confirmacao.totalDestinatarios}** membro(s))`,
      inline: false,
    });

  const imagensPreview = enviarAviso ? carregarImagensComBuffer(confirmacao.imagens || []) : [];
  const filesPreview = [];

  if (enviarAviso && confirmacao.aviso) {
    const previewWa = descreverDestinoWhatsAppPreview({
      escopo: confirmacao.escopo,
      setorAlvo: confirmacao.setorAlvo,
    });
    if (previewWa) {
      embed.addFields({
        name: '📲 Replicação no WhatsApp',
        value: previewWa,
        inline: false,
      });
    }

    const previaCorpo =
      confirmacao.aviso.descricao.length > 500
        ? `${confirmacao.aviso.descricao.slice(0, 500)}...`
        : confirmacao.aviso.descricao;

    embed.addFields(
      { name: '📢 Título do Aviso', value: confirmacao.aviso.titulo.slice(0, 256), inline: false },
      { name: '📄 Corpo do Aviso', value: previaCorpo || '—', inline: false }
    );

    if (imagensPreview.length > 0) {
      embed.addFields({
        name: '🖼️ Imagens Anexadas',
        value: `${imagensPreview.length}/${MAX_IMAGENS_AVISO} imagem(ns) pronta(s) para envio no Discord, DM, E-mail e WhatsApp.`,
        inline: false,
      });
      embed.setImage(`attachment://${imagensPreview[0].filename}`);
      filesPreview.push(new AttachmentBuilder(imagensPreview[0].buffer, { name: imagensPreview[0].filename }));
    }
  } else {
    embed.addFields({
      name: 'ℹ️ Modo Somente Google Calendar',
      value:
        'Apenas o evento no **Google Calendar** (e o convite `.ics` por e-mail) será enviado. Nenhum aviso será postado no Discord, DM ou WhatsApp.',
      inline: false,
    });
  }

  if (marcarEvento && confirmacao.evento) {
    const tsIni = Math.floor(new Date(confirmacao.evento.inicio).getTime() / 1000);
    const tsFim = Math.floor(new Date(confirmacao.evento.fim).getTime() / 1000);
    const pautaEv = confirmacao.evento.descricao || '';
    const pautaCurta = pautaEv.length > 350 ? `${pautaEv.slice(0, 350)}...` : pautaEv;

    embed.addFields(
      {
        name: '📅 Evento no Google Calendar',
        value:
          `**${confirmacao.evento.titulo}**\n` +
          `🗓️ <t:${tsIni}:F> até <t:${tsFim}:t> (<t:${tsIni}:R>)\n` +
          `📍 ${confirmacao.evento.local || 'Discord • CyberGuard UTFPR'}`,
        inline: false,
      },
      {
        name: '📋 Pauta do Calendar',
        value: pautaCurta || '—',
        inline: false,
      }
    );
  }

  embed
    .setFooter({ text: 'CyberGuard UTFPR • Escolha o momento do disparo (prévia salva por 2h)' })
    .setTimestamp();

  // Linha 1: Checkbox cruzado (se veio de Aviso -> checkbox de Evento; se veio de Evento -> checkbox de Aviso)
  const rowCheckbox = new ActionRowBuilder();
  if (origemFluxo === 'aviso') {
    if (!marcarEvento) {
      rowCheckbox.addComponents(
        new ButtonBuilder()
          .setCustomId(`avisos_toggle_evento_${confirmToken}`)
          .setLabel('Marcar evento no Google Calendar')
          .setStyle(ButtonStyle.Secondary)
          .setEmoji('⬜')
      );
    } else {
      rowCheckbox.addComponents(
        new ButtonBuilder()
          .setCustomId(`avisos_toggle_evento_${confirmToken}`)
          .setLabel('Evento no Calendar marcado (Editar)')
          .setStyle(ButtonStyle.Primary)
          .setEmoji('✅'),
        new ButtonBuilder()
          .setCustomId(`avisos_remover_evento_${confirmToken}`)
          .setLabel('Desmarcar Evento')
          .setStyle(ButtonStyle.Secondary)
          .setEmoji('⬜')
      );
    }
  } else {
    if (!enviarAviso) {
      rowCheckbox.addComponents(
        new ButtonBuilder()
          .setCustomId(`avisos_toggle_aviso_${confirmToken}`)
          .setLabel('Também enviar aviso (Discord / DM / WhatsApp)')
          .setStyle(ButtonStyle.Secondary)
          .setEmoji('⬜')
      );
    } else {
      rowCheckbox.addComponents(
        new ButtonBuilder()
          .setCustomId(`avisos_toggle_aviso_${confirmToken}`)
          .setLabel('Aviso ativado (Editar)')
          .setStyle(ButtonStyle.Primary)
          .setEmoji('✅'),
        new ButtonBuilder()
          .setCustomId(`avisos_remover_aviso_${confirmToken}`)
          .setLabel('Desmarcar Aviso')
          .setStyle(ButtonStyle.Secondary)
          .setEmoji('⬜')
      );
    }
  }

  // Botões de imagem (na mesma Linha 1 quando enviarAviso = true; máx 4 botões no total)
  if (enviarAviso) {
    const qtdImgs = Array.isArray(confirmacao.imagens) ? confirmacao.imagens.length : 0;
    if (qtdImgs === 0) {
      rowCheckbox.addComponents(
        new ButtonBuilder()
          .setCustomId(`avisos_anexar_imagem_${confirmToken}`)
          .setLabel('Anexar Imagem')
          .setStyle(ButtonStyle.Secondary)
          .setEmoji('🖼️')
      );
    } else {
      if (qtdImgs < MAX_IMAGENS_AVISO) {
        rowCheckbox.addComponents(
          new ButtonBuilder()
            .setCustomId(`avisos_anexar_imagem_${confirmToken}`)
            .setLabel(`Imagens (${qtdImgs}/${MAX_IMAGENS_AVISO}) +`)
            .setStyle(ButtonStyle.Primary)
            .setEmoji('🖼️')
        );
      }
      rowCheckbox.addComponents(
        new ButtonBuilder()
          .setCustomId(`avisos_remover_imagens_${confirmToken}`)
          .setLabel('Remover Imagens')
          .setStyle(ButtonStyle.Secondary)
          .setEmoji('🗑️')
      );
    }
  }

  // Linha 2: Ações finais (Enviar Agora / Agendar Envio / Cancelar)
  const rowAcoes = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`avisos_confirmar_agora_${confirmToken}`)
      .setLabel('Enviar Agora')
      .setStyle(ButtonStyle.Success)
      .setEmoji('🚀'),
    new ButtonBuilder()
      .setCustomId(`avisos_confirmar_agendar_${confirmToken}`)
      .setLabel('Agendar Envio')
      .setStyle(ButtonStyle.Primary)
      .setEmoji('⏰'),
    new ButtonBuilder()
      .setCustomId(`avisos_confirmar_cancelar_${confirmToken}`)
      .setLabel('Cancelar')
      .setStyle(ButtonStyle.Danger)
      .setEmoji('❌')
  );

  return { embeds: [embed], components: [rowCheckbox, rowAcoes], files: filesPreview, attachments: [] };
}

/**
 * Monta as fileiras de botões de gerenciamento de um item agendado:
 *  - Linha 1: Enviar Agora / Reagendar / Cancelar Agendamento
 *  - Linha 2: Editar Aviso (ou Vincular Aviso) / Vincular ou Editar Evento (Calendar) / Remover Evento
 */
function montarBotoesItemAgendado(registroOrId) {
  const isObj = registroOrId && typeof registroOrId === 'object';
  const itemId = isObj ? registroOrId.id : registroOrId;
  const { enviarAviso, marcarEvento } = isObj
    ? resolverFlagsRegistroDb(registroOrId)
    : { enviarAviso: true, marcarEvento: false };

  const rowAcoes = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`avisos_agendado_enviar_${itemId}`)
      .setLabel('Enviar Agora')
      .setStyle(ButtonStyle.Success)
      .setEmoji('🚀'),
    new ButtonBuilder()
      .setCustomId(`avisos_agendado_reagendar_${itemId}`)
      .setLabel('Reagendar')
      .setStyle(ButtonStyle.Primary)
      .setEmoji('🕒'),
    new ButtonBuilder()
      .setCustomId(`avisos_agendado_cancelar_${itemId}`)
      .setLabel('Cancelar Agendamento')
      .setStyle(ButtonStyle.Danger)
      .setEmoji('🗑️')
  );

  const rowEdicao = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`avisos_agendado_editar_aviso_${itemId}`)
      .setLabel(enviarAviso ? 'Editar Aviso' : 'Vincular Aviso')
      .setStyle(ButtonStyle.Secondary)
      .setEmoji(enviarAviso ? '✏️' : '⬜'),
    new ButtonBuilder()
      .setCustomId(`avisos_agendado_editar_evento_${itemId}`)
      .setLabel(marcarEvento ? 'Editar Evento (Calendar)' : 'Vincular Evento (Calendar)')
      .setStyle(marcarEvento ? ButtonStyle.Primary : ButtonStyle.Secondary)
      .setEmoji(marcarEvento ? '📅' : '⬜')
  );

  if (marcarEvento && enviarAviso) {
    rowEdicao.addComponents(
      new ButtonBuilder()
        .setCustomId(`avisos_agendado_remover_evento_${itemId}`)
        .setLabel('Remover Evento')
        .setStyle(ButtonStyle.Secondary)
        .setEmoji('✖️')
    );
  }

  return [rowAcoes, rowEdicao];
}

/**
 * Resolve as flags de modo (enviarAviso / marcarEvento) de uma linha vinda do PostgreSQL,
 * preservando total compatibilidade com registros antigos.
 */
function resolverFlagsRegistroDb(registro) {
  const marcarEvento = Boolean(
    registro.marcar_evento || registro.tipo === 'evento' || registro.data_inicio
  );
  const enviarAviso =
    registro.enviar_aviso !== undefined && registro.enviar_aviso !== null
      ? Boolean(registro.enviar_aviso)
      : true;
  return { enviarAviso, marcarEvento };
}

/**
 * Monta o embed detalhado de um item agendado (usado na confirmação de agendamento e na gestão).
 */
function montarEmbedDetalheAgendado(registro, { tituloHeader = null, alertaExtra = null } = {}) {
  const { enviarAviso, marcarEvento } = resolverFlagsRegistroDb(registro);
  const modoLabel =
    enviarAviso && marcarEvento
      ? '📢📅 Aviso + Evento (Google Calendar)'
      : marcarEvento
        ? '📅 Evento (Somente Google Calendar)'
        : '📢 Aviso Oficial';

  const tsAg = Math.floor(new Date(registro.agendado_para).getTime() / 1000);
  const escopoTxt =
    registro.escopo === 'todos'
      ? 'Todos os Setores (Geral)'
      : registro.escopo === 'setor'
        ? `Setor: ${registro.setor_alvo}`
        : `Individual (${Array.isArray(registro.destinatarios_ids) ? registro.destinatarios_ids.length : 0} membro(s))`;

  const embed = new EmbedBuilder()
    .setColor(0xf59e0b)
    .setTitle(tituloHeader || `⏰ Agendamento #${registro.id} • ${modoLabel}`)
    .setDescription(
      `**${registro.titulo}**\n\n` +
        `${registro.descricao.slice(0, 650)}${registro.descricao.length > 650 ? '...' : ''}` +
        (alertaExtra ? `\n\n${alertaExtra}` : '')
    )
    .addFields(
      { name: '⚙️ Modo de Disparo', value: modoLabel, inline: false },
      {
        name: '⏰ Envio Programado Para',
        value: `<t:${tsAg}:F> (<t:${tsAg}:R>)`,
        inline: false,
      },
      { name: '🎯 Destino', value: escopoTxt, inline: true },
      { name: '👤 Autor(a)', value: `${registro.autor_nome} (<@${registro.autor_id}>)`, inline: true }
    )
    .setFooter({
      text: enviarAviso
        ? 'No horário programado, o bot disparará no Discord, DM, E-mail, WhatsApp e Google Calendar (se marcado).'
        : 'No horário programado, o bot criará o evento no Google Calendar e enviará o convite .ics por e-mail.',
    })
    .setTimestamp();

  const qtdImgsAg = Array.isArray(registro.imagens_paths) ? registro.imagens_paths.length : 0;
  if (qtdImgsAg > 0) {
    embed.addFields({
      name: '🖼️ Imagens Anexadas',
      value: `${qtdImgsAg} imagem(ns) salva(s) para envio no Discord, DM, E-mail e WhatsApp.`,
      inline: false,
    });
  }

  if (marcarEvento && registro.data_inicio) {
    const tsIni = Math.floor(new Date(registro.data_inicio).getTime() / 1000);
    const tsFim = registro.data_fim
      ? Math.floor(new Date(registro.data_fim).getTime() / 1000)
      : tsIni + 3600;
    const tituloEvTxt =
      registro.titulo_evento && registro.titulo_evento !== registro.titulo
        ? `**${registro.titulo_evento}**\n`
        : '';
    embed.addFields(
      {
        name: '🗓️ Data e Horário do Evento',
        value: `${tituloEvTxt}<t:${tsIni}:F> até <t:${tsFim}:t>`,
        inline: false,
      },
      {
        name: '📍 Local / Canal',
        value: (registro.local_evento || 'Discord • CyberGuard UTFPR').slice(0, 256),
        inline: true,
      }
    );
  }

  return embed;
}

function formatarLinhaResumoWhatsApp(resWhatsapp, escopo) {
  if (!resWhatsapp) return '';
  if (resWhatsapp.enviado) {
    return `\n• **WhatsApp:** ✅ Publicado em ${resWhatsapp.nomeDestino}`;
  }
  if (!resWhatsapp.ignorado && resWhatsapp.erro) {
    return `\n• **WhatsApp:** ⚠️ Falha no envio (${resWhatsapp.erro})`;
  }
  if (resWhatsapp.ignorado && escopo !== 'individual' && resWhatsapp.motivo) {
    return `\n• **WhatsApp:** ℹ️ ${resWhatsapp.motivo}`;
  }
  return '';
}

/**
 * Monta o embed de resumo após o disparo efetivo de um Aviso, Evento ou Combinado.
 */
function montarEmbedResumoEnvio(res, { origemAgendada = false, registroId = null } = {}) {
  const prefixoAgendado =
    origemAgendada && registroId
      ? `*(Disparo automático do agendamento **#${registroId}**)*\n\n`
      : '';
  const linhaWhatsapp = res.enviarAviso
    ? formatarLinhaResumoWhatsApp(res.resWhatsapp, res.escopo)
    : '';
  const linhaImagens =
    res.imagensEnviadas > 0 ? `\n• **Imagens Anexadas:** ${res.imagensEnviadas} imagem(ns)` : '';

  // Caso 1: Somente Aviso
  if (res.enviarAviso && !res.marcarEvento) {
    return new EmbedBuilder()
      .setColor(0x22c55e)
      .setTitle(origemAgendada ? '✅ Aviso Agendado Enviado com Sucesso!' : '✅ Aviso Enviado com Sucesso!')
      .setDescription(
        prefixoAgendado +
          `O comunicado **${res.titulo}** foi entregue exclusivamente aos membros selecionados.\n\n` +
          `• **Escopo:** ${res.escopoLabel}\n` +
          `• **Destinatários no Discord:** ${res.destinatarios.length} membro(s)\n` +
          `• **Tópico Restrito no Canal de Avisos:** ${res.thread ? `<#${res.thread.id}> *(visível apenas para os selecionados)*` : 'Salvo no painel individual'}\n` +
          `• **Notificações via DM:** ${res.dmsEnviadas}/${res.destinatarios.length} entregue(s)\n` +
          `• **E-mails Enviados:** ${res.statsEmail.enviados} enviado(s)` +
          (res.statsEmail.semEmail > 0 ? ` *(${res.statsEmail.semEmail} sem e-mail cadastrado)*` : '') +
          linhaImagens +
          linhaWhatsapp
      )
      .setTimestamp();
  }

  const statusApiTxt = res.resCalendar?.sincronizadoApi
    ? '✅ Registrado na API do Google Calendar + Convite automático `.ics` enviado'
    : `📨 Convite automático Google Calendar (\`METHOD:REQUEST\`) enviado por e-mail (${res.resCalendar?.motivoApi || 'API pendente'})`;

  // Caso 2: Somente Evento (Google Calendar)
  if (!res.enviarAviso && res.marcarEvento) {
    return new EmbedBuilder()
      .setColor(0x16a34a)
      .setTitle(
        origemAgendada
          ? '📅 Evento Agendado Marcado no Google Calendar!'
          : '📅 Evento Marcado no Google Calendar!'
      )
      .setDescription(
        prefixoAgendado +
          `O evento **${res.tituloEvento || res.titulo}** foi adicionado ao Google Calendar dos membros selecionados.\n\n` +
          `• **Data e Horário:** ${res.dataFormatada} • ${res.horarioFormatado}\n` +
          `• **Escopo:** ${res.escopoLabel} (${res.destinatarios.length} membro(s))\n` +
          `• **Google Calendar:** ${statusApiTxt}\n` +
          `• **Agendas / E-mails Enviados:** ${res.statsEmail.enviados} convite(s) entregue(s)` +
          (res.statsEmail.semEmail > 0 ? ` *(${res.statsEmail.semEmail} sem e-mail cadastrado)*` : '') +
          `\n• **Aviso (Discord / DM / WhatsApp):** Não enviado *(opção de aviso desmarcada)*`
      )
      .setTimestamp();
  }

  // Caso 3: Combinado (Aviso + Evento no Google Calendar)
  return new EmbedBuilder()
    .setColor(0x0ea5e9)
    .setTitle(
      origemAgendada
        ? '📢📅 Aviso + Evento Agendado Enviados com Sucesso!'
        : '📢📅 Aviso + Evento Enviados com Sucesso!'
    )
    .setDescription(
      prefixoAgendado +
        `O aviso **${res.titulo}** e o evento **${res.tituloEvento || res.titulo}** foram enviados e agendados no Google Calendar.\n\n` +
        `• **Data e Horário do Evento:** ${res.dataFormatada} • ${res.horarioFormatado}\n` +
        `• **Escopo:** ${res.escopoLabel} (${res.destinatarios.length} membro(s))\n` +
        `• **Tópico Restrito no Canal de Avisos:** ${res.thread ? `<#${res.thread.id}> *(visível apenas para os selecionados)*` : 'Salvo no painel individual'}\n` +
        `• **Google Calendar:** ${statusApiTxt}\n` +
        `• **E-mails + Convite .ics:** ${res.statsEmail.enviados} entregue(s)` +
        (res.statsEmail.semEmail > 0 ? ` *(${res.statsEmail.semEmail} sem e-mail cadastrado)*` : '') +
        `\n• **Notificações via DM:** ${res.dmsEnviadas}/${res.destinatarios.length} entregue(s)` +
        linhaImagens +
        linhaWhatsapp
    )
    .setTimestamp();
}

/**
 * Executa o pipeline completo de entrega respeitando os checkboxes escolhidos:
 *  - enviarAviso=true,  marcarEvento=false -> Discord PrivateThread + DM + E-mail + WhatsApp
 *  - enviarAviso=false, marcarEvento=true  -> Google Calendar API + E-mail (.ics METHOD:REQUEST)
 *  - enviarAviso=true,  marcarEvento=true  -> Tudo integrado (Google Calendar + Discord + DM + E-mail com .ics + WhatsApp)
 */
async function executarEnvioAvisoOuEvento({
  client,
  guild,
  tipo,
  escopo,
  setorAlvo = null,
  destinatariosIds = [],
  titulo,
  descricao,
  autorId,
  autorNome,
  dadosEvento = null,
  enviarAviso = true,
  marcarEvento = undefined,
  imagens = [],
}) {
  const deveMarcarEvento =
    marcarEvento !== undefined ? Boolean(marcarEvento) : tipo === 'evento' || Boolean(dadosEvento);
  const deveEnviarAviso = Boolean(enviarAviso);

  const catalogo = await obterCatalogoMembrosServidor(guild);
  const infoAutor = catalogo.get(autorId);
  const autorNomeFinal = autorNome || infoAutor?.nome || 'Liderança CyberGuard';
  const destinatarios = resolverDestinatariosDoRascunho(catalogo, {
    escopo,
    setorAlvo,
    destinatariosIds,
  });

  if (destinatarios.length === 0) {
    return {
      ok: false,
      erro: 'Nenhum integrante ativo foi encontrado para o destino selecionado. Verifique se os membros possuem o cargo do setor correspondente.',
    };
  }

  const escopoLabel = formatarEscopoLabel(escopo, setorAlvo, destinatarios);
  const etiquetaTopico =
    escopo === 'todos' ? 'Geral' : escopo === 'setor' ? setorAlvo : 'Individual';

  // 1. Se marcarEvento = true -> cria evento na Google Calendar API / gera link & UID
  let resCalendar = null;
  let dadosEventoResolvidos = null;

  if (deveMarcarEvento && dadosEvento) {
    const inicioDate =
      dadosEvento.inicio instanceof Date ? dadosEvento.inicio : new Date(dadosEvento.inicio);
    const fimDate =
      dadosEvento.fim instanceof Date
        ? dadosEvento.fim
        : new Date(dadosEvento.fim || inicioDate.getTime() + 60 * 60 * 1000);
    const localInput = (dadosEvento.local || '').trim() || 'Discord • CyberGuard UTFPR';
    const fmt = formatarDataHoraEventoBrasilia(inicioDate, fimDate);
    const dataFormatada = dadosEvento.dataFormatada || fmt.dataFormatada;
    const horarioFormatado = dadosEvento.horarioFormatado || fmt.horarioFormatado;
    const tituloEventoFinal = (dadosEvento.titulo || titulo || '').trim();
    const descricaoEventoFinal = (dadosEvento.descricao || descricao || '').trim();

    const emailsConvidados = destinatarios
      .map((d) => d.email)
      .filter((e) => e && e.includes('@'));

    resCalendar = await criarEventoGoogleCalendar({
      titulo: tituloEventoFinal,
      descricao: descricaoEventoFinal,
      local: localInput,
      inicio: inicioDate,
      fim: fimDate,
      emailsConvidados,
      organizadorNome: autorNomeFinal,
      organizadorEmail: infoAutor?.email || config.smtp.user,
    });

    dadosEventoResolvidos = {
      tituloEvento: tituloEventoFinal,
      descricaoEvento: descricaoEventoFinal,
      inicio: inicioDate,
      fim: fimDate,
      dataFormatada,
      horarioFormatado,
      local: localInput,
      linkTemplate: resCalendar.linkTemplate,
      uid: resCalendar.uid,
    };
  }

  const imagensComBuffer = deveEnviarAviso ? carregarImagensComBuffer(imagens) : [];

  // 2. Se enviarAviso = true -> cria Tópico Privado no #avisos, envia DMs e publica no WhatsApp
  let thread = null;
  let dmsEnviadas = 0;
  let resWhatsapp = null;

  if (deveEnviarAviso) {
    const combinado = Boolean(deveMarcarEvento && dadosEventoResolvidos);
    const embedDiscord = new EmbedBuilder()
      .setColor(combinado ? 0x0ea5e9 : 0x2563eb)
      .setTitle(combinado ? `📢 ${titulo}` : `📢 ${titulo}`)
      .setDescription(descricao);
    if (imagensComBuffer.length > 0) {
      embedDiscord.setImage(`attachment://${imagensComBuffer[0].filename}`);
    }

    if (combinado) {
      const tsIni = Math.floor(dadosEventoResolvidos.inicio.getTime() / 1000);
      const tsFim = Math.floor(dadosEventoResolvidos.fim.getTime() / 1000);
      const tituloEvLinha =
        dadosEventoResolvidos.tituloEvento.toLowerCase() !== titulo.toLowerCase()
          ? `**${dadosEventoResolvidos.tituloEvento}**\n`
          : '';
      embedDiscord.addFields(
        {
          name: '🗓️ Evento no Google Calendar',
          value: `${tituloEvLinha}<t:${tsIni}:F> até <t:${tsFim}:t> (<t:${tsIni}:R>)`,
          inline: false,
        },
        { name: '📍 Local / Canal', value: dadosEventoResolvidos.local, inline: true },
        { name: '🎯 Destino / Setor', value: escopoLabel, inline: true },
        { name: '👤 Enviado por', value: `${autorNomeFinal} (<@${autorId}>)`, inline: true },
        {
          name: '📆 Google Calendar',
          value: `O convite automático foi enviado para o seu e-mail cadastrado.\n🔗 **[Clique aqui para visualizar no Google Calendar](${dadosEventoResolvidos.linkTemplate})**`,
          inline: false,
        }
      );
    } else {
      embedDiscord.addFields(
        { name: '🎯 Destino / Setor', value: escopoLabel, inline: true },
        { name: '👤 Enviado por', value: `${autorNomeFinal} (<@${autorId}>)`, inline: true }
      );
    }

    embedDiscord
      .setFooter({
        text: combinado
          ? 'CyberGuard UTFPR • Comunicado Oficial & Sincronização Google Calendar'
          : 'CyberGuard UTFPR • Comunicado Oficial Restrito ao Setor/Destinatários',
      })
      .setTimestamp();

    const nomeTopico = combinado
      ? `📢 [${etiquetaTopico}] ${dadosEventoResolvidos.dataFormatada} • ${titulo}`
      : `📢 [${etiquetaTopico}] ${titulo}`;

    thread = await publicarNoCanalAvisosRestrito({
      client,
      guild,
      autorId,
      embed: embedDiscord,
      destinatarios,
      nomeTopico,
      imagensComBuffer,
    });

    await Promise.allSettled(
      destinatarios.map(async (d) => {
        const filesDm = imagensComBuffer.map((img) => new AttachmentBuilder(img.buffer, { name: img.filename }));
        await d.member.send({
          content: thread
            ? combinado
              ? `📢📅 Você recebeu um novo aviso com evento no Google Calendar em <#${config.canalAvisosId}> (tópico exclusivo: <#${thread.id}>):`
              : `📢 Você recebeu um novo aviso no canal <#${config.canalAvisosId}> (tópico exclusivo: <#${thread.id}>):`
            : combinado
              ? `📢📅 Você recebeu um novo aviso com evento no Google Calendar do **CyberGuard UTFPR**:`
              : `📢 Você recebeu um novo aviso oficial do **CyberGuard UTFPR**:`,
          embeds: [embedDiscord],
          files: filesDm,
        });
        dmsEnviadas++;
      })
    );

    resWhatsapp = await enviarAvisoOuEventoWhatsApp({
      tipo: combinado ? 'combinado' : 'aviso',
      escopo,
      setorAlvo,
      titulo,
      descricao,
      escopoLabel,
      autorNome: autorNomeFinal,
      dadosEvento: combinado ? dadosEventoResolvidos : null,
      imagens: imagensComBuffer,
    });
  } else {
    resWhatsapp = {
      enviado: false,
      ignorado: true,
      motivo: 'Apenas Google Calendar (opção de aviso desmarcada).',
    };
  }

  // 3. E-mail (aviso simples, convite .ics de evento, ou aviso + convite .ics combinados)
  const statsEmail = await dispararEmailsDestinatarios({
    tipo: deveMarcarEvento ? 'evento' : 'aviso',
    titulo,
    descricao,
    escopoLabel,
    autorNome: autorNomeFinal,
    destinatarios,
    dadosEvento: dadosEventoResolvidos,
    enviarAviso: deveEnviarAviso,
    imagensComBuffer,
  });

  return {
    ok: true,
    tipo: deveMarcarEvento ? 'evento' : 'aviso',
    enviarAviso: deveEnviarAviso,
    marcarEvento: deveMarcarEvento,
    escopo,
    titulo,
    tituloEvento: dadosEventoResolvidos?.tituloEvento || null,
    escopoLabel,
    autorNome: autorNomeFinal,
    destinatarios,
    thread,
    dmsEnviadas,
    statsEmail,
    resCalendar,
    resWhatsapp,
    imagensEnviadas: imagensComBuffer.length,
    dataFormatada: dadosEventoResolvidos?.dataFormatada || null,
    horarioFormatado: dadosEventoResolvidos?.horarioFormatado || null,
    localInput: dadosEventoResolvidos?.local || null,
  };
}

/**
 * Dispara um registro previamente reivindicado (status = 'enviando') do banco de dados,
 * finalizando seu status e opcionalmente notificando o autor por DM.
 */
async function executarEnvioRegistroAgendado(client, registro, { notificarAutorDm = false } = {}) {
  try {
    const guildIdAlvo = registro.guild_id || config.guildId;
    const guild = await client.guilds.fetch(guildIdAlvo);
    if (!guild) {
      throw new Error('Servidor do Discord não encontrado para efetuar o envio agendado.');
    }

    const { enviarAviso, marcarEvento } = resolverFlagsRegistroDb(registro);
    const dadosEvento =
      marcarEvento && registro.data_inicio
        ? {
            titulo: registro.titulo_evento || registro.titulo,
            descricao: registro.descricao_evento || registro.descricao,
            inicio: new Date(registro.data_inicio),
            fim: registro.data_fim
              ? new Date(registro.data_fim)
              : new Date(new Date(registro.data_inicio).getTime() + 60 * 60 * 1000),
            local: registro.local_evento || 'Discord • CyberGuard UTFPR',
          }
        : null;

    const res = await executarEnvioAvisoOuEvento({
      client,
      guild,
      tipo: registro.tipo,
      escopo: registro.escopo,
      setorAlvo: registro.setor_alvo,
      destinatariosIds: Array.isArray(registro.destinatarios_ids) ? registro.destinatarios_ids : [],
      titulo: registro.titulo,
      descricao: registro.descricao,
      autorId: registro.autor_id,
      autorNome: registro.autor_nome,
      dadosEvento,
      enviarAviso,
      marcarEvento,
      imagens: Array.isArray(registro.imagens_paths) ? registro.imagens_paths : [],
    });

    if (!res.ok) {
      await db.marcarFalhaEnvioAvisoEvento(registro.id, res.erro);
      if (notificarAutorDm && registro.autor_id) {
        const autorUser = await client.users.fetch(registro.autor_id).catch(() => null);
        if (autorUser) {
          await autorUser
            .send({
              content: `⚠️ O envio agendado **#${registro.id}** ("${registro.titulo}") não pôde ser disparado: ${res.erro}`,
            })
            .catch(() => {});
        }
      }
      return res;
    }

    await db.finalizarEnvioAvisoEvento(registro.id, {
      destinatariosIds: res.destinatarios.map((d) => d.id),
      calendarEventId: res.resCalendar?.eventId || null,
      calendarLink: res.resCalendar?.linkTemplate || null,
      threadId: res.thread?.id || null,
      emailsEnviados: res.statsEmail.enviados,
    });
    removerArquivosImagens(registro.imagens_paths);

    console.log(
      `[avisos-cron] Envio agendado #${registro.id} (aviso=${enviarAviso}, evento=${marcarEvento}: "${registro.titulo}") disparado para ${res.destinatarios.length} membro(s).`
    );

    if (notificarAutorDm && registro.autor_id) {
      const autorUser = await client.users.fetch(registro.autor_id).catch(() => null);
      if (autorUser) {
        const embedResumo = montarEmbedResumoEnvio(res, {
          origemAgendada: true,
          registroId: registro.id,
        });
        await autorUser.send({ embeds: [embedResumo] }).catch(() => {});
      }
    }

    return res;
  } catch (err) {
    console.error(`[avisos-cron] Erro ao disparar envio agendado #${registro.id}:`, err);
    await db.marcarFalhaEnvioAvisoEvento(registro.id, err.message || String(err)).catch(() => {});
    if (notificarAutorDm && registro.autor_id) {
      const autorUser = await client.users.fetch(registro.autor_id).catch(() => null);
      if (autorUser) {
        await autorUser
          .send({
            content: `❌ Ocorreu um erro ao disparar automaticamente o agendamento **#${registro.id}** ("${registro.titulo}"): ${err.message}`,
          })
          .catch(() => {});
      }
    }
    return { ok: false, erro: err.message || 'Erro inesperado ao disparar envio agendado.' };
  }
}

/**
 * Varre o banco de dados em busca de avisos/eventos agendados cujo horário já chegou
 * e dispara cada um de forma segura e atômica.
 */
async function processarAvisosAgendados(client) {
  if (processandoAvisosAgendados) return 0;
  processandoAvisosAgendados = true;
  let processados = 0;

  try {
    const vencidos = await db.reivindicarAvisosAgendadosVencidos(10);
    for (const registro of vencidos) {
      await executarEnvioRegistroAgendado(client, registro, { notificarAutorDm: true });
      processados++;
    }
  } catch (err) {
    console.error('[avisos-cron] Erro ao verificar avisos/eventos agendados:', err.message);
  } finally {
    processandoAvisosAgendados = false;
  }

  return processados;
}

/**
 * Inicia o agendador recorrente (a cada 1 minuto, fuso America/Sao_Paulo) responsável
 * por disparar avisos e eventos programados.
 */
function iniciarCronAvisosAgendados(client) {
  if (cronAvisosAgendadosIniciado) return;
  cronAvisosAgendadosIniciado = true;

  setTimeout(() => {
    processarAvisosAgendados(client).catch((err) =>
      console.error('[avisos-cron] Erro na verificação pós-boot:', err.message)
    );
  }, 10_000).unref();

  cron.schedule(
    '* * * * *',
    () => {
      processarAvisosAgendados(client).catch((err) =>
        console.error('[avisos-cron] Erro no ciclo periódico:', err.message)
      );
    },
    { timezone: TIMEZONE_BR }
  );

  console.log('[avisos-cron] Agendador de envios programados de avisos e eventos iniciado (1 em 1 min).');
}

/**
 * Exibe a lista de envios agendados (pendentes) para líderes, RH e Presidência,
 * com seletor interativo para enviar agora, reagendar ou cancelar.
 */
async function exibirEnviosAgendados(interaction) {
  await interaction.deferReply({ ephemeral: true });

  const member = interaction.member;
  if (!ehLiderAutorizado(member)) {
    return interaction.editReply({
      content:
        '❌ **Acesso restrito:** Apenas **Líderes de Setor**, **Recursos Humanos**, **Presidente** ou **Vice-Presidente** podem consultar e gerenciar envios agendados.',
    });
  }

  const acessoGeral = temPermissaoGeralAvisos(member);
  const setoresDoLider = acessoGeral ? [] : identificarSetoresDoMembro(member);
  const agendados = await db.listarAvisosEventosAgendados({
    autorId: interaction.user.id,
    setores: setoresDoLider,
    todos: acessoGeral,
    limite: 25,
  });

  if (!agendados || agendados.length === 0) {
    const embedVazio = new EmbedBuilder()
      .setColor(0x64748b)
      .setTitle('⏰ Envios Agendados • CyberGuard')
      .setDescription(
        'Não há nenhum aviso ou evento agendado pendente no momento.\n\n' +
          'Para programar um envio, clique em **📢 Enviar Aviso** ou **📅 Marcar Evento**, preencha os dados e selecione **⏰ Agendar Envio**.'
      )
      .setFooter({ text: 'Visível apenas para você • CyberGuard UTFPR' })
      .setTimestamp();

    return interaction.editReply({ embeds: [embedVazio] });
  }

  const embed = new EmbedBuilder()
    .setColor(0xf59e0b)
    .setTitle(`⏰ Envios Agendados Pendentes (${agendados.length})`)
    .setDescription(
      acessoGeral
        ? 'Exibindo todos os avisos e eventos programados no servidor. Selecione um item abaixo para **Enviar Agora**, **Reagendar** ou **Cancelar**:'
        : 'Exibindo os avisos e eventos agendados por você ou para o seu setor. Selecione um item abaixo para **Enviar Agora**, **Reagendar** ou **Cancelar**:'
    )
    .setFooter({ text: 'Visível apenas para você • CyberGuard UTFPR' })
    .setTimestamp();

  for (const item of agendados.slice(0, 10)) {
    const { enviarAviso, marcarEvento } = resolverFlagsRegistroDb(item);
    const icone = enviarAviso && marcarEvento ? '📢📅' : marcarEvento ? '📅' : '📢';
    const tsAg = Math.floor(new Date(item.agendado_para).getTime() / 1000);
    const escopoTxt =
      item.escopo === 'todos'
        ? 'Todos os Setores'
        : item.escopo === 'setor'
          ? `Setor: ${item.setor_alvo}`
          : `Individual (${Array.isArray(item.destinatarios_ids) ? item.destinatarios_ids.length : 0})`;

    let valor = `⏰ **Envio em:** <t:${tsAg}:F> (<t:${tsAg}:R>)\n🎯 **Destino:** ${escopoTxt} • 👤 ${item.autor_nome}`;
    if (marcarEvento && item.data_inicio) {
      const tsEv = Math.floor(new Date(item.data_inicio).getTime() / 1000);
      valor += `\n🗓️ **Evento em:** <t:${tsEv}:F>`;
    }

    embed.addFields({
      name: `#${item.id} ${icone} ${item.titulo.slice(0, 180)}`,
      value: valor.slice(0, 1024),
    });
  }

  const opcoes = agendados.slice(0, 25).map((item) => {
    const { enviarAviso, marcarEvento } = resolverFlagsRegistroDb(item);
    const p = obterPartesDataBrasilia(new Date(item.agendado_para));
    const pad2 = (n) => String(n).padStart(2, '0');
    const dataCurta = `${pad2(p.dia)}/${pad2(p.mes)} ${pad2(p.hora)}:${pad2(p.minuto)}`;
    const escopoCurto =
      item.escopo === 'todos'
        ? 'Todos'
        : item.escopo === 'setor'
          ? item.setor_alvo
          : 'Individual';

    return {
      label: `#${item.id} • ${item.titulo}`.slice(0, 95),
      value: String(item.id),
      description: `Envio: ${dataCurta} • ${escopoCurto} • Por ${item.autor_nome}`.slice(0, 95),
      emoji: marcarEvento && !enviarAviso ? '📅' : '📢',
    };
  });

  const selectAgendado = new StringSelectMenuBuilder()
    .setCustomId('avisos_sel_gerenciar_agendado')
    .setPlaceholder('⚙️ Selecione um envio agendado para gerenciar...')
    .addOptions(opcoes);

  return interaction.editReply({
    embeds: [embed],
    components: [new ActionRowBuilder().addComponents(selectAgendado)],
  });
}

/**
 * Handler central de todas as interações do módulo de Avisos e Eventos.
 */
async function handleAvisosInteraction(interaction) {
  // 1. Botões do Painel Principal (#📢avisos)
  if (interaction.isButton() && interaction.customId === 'painel_avisos_novo_aviso') {
    await iniciarSelecaoDestinatarios(interaction, 'aviso');
    return true;
  }

  if (interaction.isButton() && interaction.customId === 'painel_avisos_novo_evento') {
    await iniciarSelecaoDestinatarios(interaction, 'evento');
    return true;
  }

  if (interaction.isButton() && interaction.customId === 'painel_avisos_agendados') {
    await exibirEnviosAgendados(interaction);
    return true;
  }

  if (interaction.isButton() && interaction.customId === 'painel_avisos_meus_avisos') {
    await exibirMeusAvisosEventos(interaction);
    return true;
  }

  // 2. Seleção de Setor por Botão (Líder de Setor)
  if (interaction.isButton() && interaction.customId.startsWith('avisos_btn_setor_')) {
    const match = interaction.customId.match(/^avisos_btn_setor_(aviso|evento)_(.+)$/);
    if (!match) return false;
    const [, tipo, setor] = match;

    await exibirModalParaRascunho(interaction, {
      tipo,
      escopo: 'setor',
      setorAlvo: setor,
      destinatariosIds: [],
      resumoAlvo: `Setor ${setor}`,
    });
    return true;
  }

  // 3. Seleção de Escopo/Setor via Select Menu (RH / Presidente / Vice-Presidente)
  if (
    interaction.isStringSelectMenu() &&
    (interaction.customId === 'avisos_sel_escopo_aviso' ||
      interaction.customId === 'avisos_sel_escopo_evento')
  ) {
    const tipo = interaction.customId.endsWith('_evento') ? 'evento' : 'aviso';
    const escolha = interaction.values[0];

    if (escolha === 'todos') {
      await exibirModalParaRascunho(interaction, {
        tipo,
        escopo: 'todos',
        setorAlvo: 'Todos os Setores',
        destinatariosIds: [],
        resumoAlvo: 'Todos os Setores',
      });
      return true;
    }

    if (escolha.startsWith('setor:')) {
      const setor = escolha.slice('setor:'.length);
      await exibirModalParaRascunho(interaction, {
        tipo,
        escopo: 'setor',
        setorAlvo: setor,
        destinatariosIds: [],
        resumoAlvo: `Setor ${setor}`,
      });
      return true;
    }
  }

  // 4. Seleção Individual de Membros do Setor (Líder de Setor)
  if (
    interaction.isStringSelectMenu() &&
    (interaction.customId === 'avisos_sel_membro_setor_aviso' ||
      interaction.customId === 'avisos_sel_membro_setor_evento')
  ) {
    const tipo = interaction.customId.endsWith('_evento') ? 'evento' : 'aviso';
    const idsSelecionados = interaction.values;

    await exibirModalParaRascunho(interaction, {
      tipo,
      escopo: 'individual',
      setorAlvo: null,
      destinatariosIds: idsSelecionados,
      resumoAlvo:
        idsSelecionados.length === 1
          ? '1 Membro Individual'
          : `${idsSelecionados.length} Membros Selecionados`,
    });
    return true;
  }

  // 5. Seleção Individual de Usuários via UserSelectMenu (RH / Presidente / Vice-Presidente)
  if (
    interaction.isUserSelectMenu() &&
    (interaction.customId === 'avisos_sel_usuarios_aviso' ||
      interaction.customId === 'avisos_sel_usuarios_evento')
  ) {
    const tipo = interaction.customId.endsWith('_evento') ? 'evento' : 'aviso';
    const idsSelecionados = interaction.values;

    await exibirModalParaRascunho(interaction, {
      tipo,
      escopo: 'individual',
      setorAlvo: null,
      destinatariosIds: idsSelecionados,
      resumoAlvo:
        idsSelecionados.length === 1
          ? '1 Membro Individual'
          : `${idsSelecionados.length} Membros Selecionados`,
    });
    return true;
  }

  // 6. Submissão do Modal Inicial (Aviso ou Evento) -> Exibe prévia com checkbox cruzado + Enviar Agora / Agendar
  if (
    interaction.isModalSubmit() &&
    (interaction.customId.startsWith('modal_avisos_enviar_aviso_') ||
      interaction.customId.startsWith('modal_avisos_enviar_evento_'))
  ) {
    const ehEvento = interaction.customId.startsWith('modal_avisos_enviar_evento_');
    const token = interaction.customId.replace(/^modal_avisos_enviar_(aviso|evento)_/, '');
    const rascunho = rascunhosPendentes.get(token);

    await interaction.deferReply({ ephemeral: true });

    if (!rascunho) {
      return interaction.editReply({
        content: '⚠️ Sua sessão de preenchimento expirou. Por favor, clique novamente no botão do painel.',
      });
    }
    rascunhosPendentes.delete(token);

    if (!ehLiderAutorizado(interaction.member)) {
      return interaction.editReply({
        content: '❌ Você não possui permissão para executar esta ação.',
      });
    }

    const catalogo = await obterCatalogoMembrosServidor(interaction.guild);
    const infoAutor = catalogo.get(interaction.user.id);
    const autorNome = infoAutor?.nome || interaction.member?.displayName || interaction.user.username;
    const destinatarios = resolverDestinatariosDoRascunho(catalogo, rascunho);

    if (destinatarios.length === 0) {
      return interaction.editReply({
        content:
          '⚠️ Nenhum integrante ativo foi encontrado para o destino selecionado. Verifique se os membros possuem o cargo do setor correspondente.',
      });
    }

    const escopoLabel = formatarEscopoLabel(rascunho.escopo, rascunho.setorAlvo, destinatarios);

    let avisoObj = null;
    let eventoObj = null;

    if (!ehEvento) {
      const titulo = interaction.fields.getTextInputValue('input_aviso_titulo').trim();
      const descricao = interaction.fields.getTextInputValue('input_aviso_corpo').trim();
      avisoObj = { titulo, descricao };
    } else {
      const titulo = interaction.fields.getTextInputValue('input_evento_titulo').trim();
      const dataInput = interaction.fields.getTextInputValue('input_evento_data').trim();
      const horarioInput = interaction.fields.getTextInputValue('input_evento_horario').trim();
      const localInput =
        (interaction.fields.getTextInputValue('input_evento_local') || '').trim() ||
        'Discord • CyberGuard UTFPR';
      const descricao = interaction.fields.getTextInputValue('input_evento_descricao').trim();

      const parsedData = parseDataHoraEvento(dataInput, horarioInput);
      if (!parsedData.ok) {
        return interaction.editReply({
          content: `❌ **Erro na data ou horário do evento:** ${parsedData.erro}`,
        });
      }

      eventoObj = {
        titulo,
        descricao,
        descricaoCustomizada: descricao,
        inicio: parsedData.inicio,
        fim: parsedData.fim,
        dataFormatada: parsedData.dataFormatada,
        horarioFormatado: parsedData.horarioFormatado,
        dataInputOriginal: dataInput,
        horarioInputOriginal: horarioInput,
        local: localInput,
      };
    }

    limparRascunhosAntigos();
    const confirmToken = crypto.randomBytes(6).toString('hex');
    const confirmacao = {
      ownerId: interaction.user.id,
      guildId: interaction.guildId,
      origemFluxo: ehEvento ? 'evento' : 'aviso',
      enviarAviso: !ehEvento,
      marcarEvento: ehEvento,
      escopo: rascunho.escopo,
      setorAlvo: rascunho.setorAlvo,
      destinatariosIds:
        rascunho.escopo === 'individual'
          ? rascunho.destinatariosIds
          : destinatarios.map((d) => d.id),
      escopoLabel,
      totalDestinatarios: destinatarios.length,
      autorNome,
      aviso: avisoObj,
      evento: eventoObj,
      imagens: [],
      previewInteraction: interaction,
      criadoEm: Date.now(),
    };
    await salvarConfirmacaoPersistente(confirmToken, confirmacao);

    return interaction.editReply(montarPreviaConfirmacaoEnvio(confirmToken, confirmacao));
  }

  // 6B. Checkbox (a partir de Aviso): Marcar / Editar evento no Google Calendar
  if (interaction.isButton() && interaction.customId.startsWith('avisos_toggle_evento_')) {
    const confirmToken = interaction.customId.slice('avisos_toggle_evento_'.length);
    const confirmacao = await obterConfirmacaoPersistente(confirmToken);

    if (!confirmacao) {
      await interaction.reply({
        content: '⚠️ Esta prévia já foi processada ou expirou. Clique novamente no botão do painel.',
        ephemeral: true,
      });
      return true;
    }

    if (confirmacao.ownerId !== interaction.user.id || !ehLiderAutorizado(interaction.member)) {
      await interaction.reply({
        content: '❌ Você não possui permissão para editar esta prévia.',
        ephemeral: true,
      });
      return true;
    }

    await exibirModalVincularEvento(interaction, confirmToken, confirmacao);
    return true;
  }

  // 6C. Checkbox (a partir de Aviso): Desmarcar evento no Google Calendar
  if (interaction.isButton() && interaction.customId.startsWith('avisos_remover_evento_')) {
    const confirmToken = interaction.customId.slice('avisos_remover_evento_'.length);
    const confirmacao = await obterConfirmacaoPersistente(confirmToken);

    if (!confirmacao) {
      await interaction.reply({
        content: '⚠️ Esta prévia já foi processada ou expirou.',
        ephemeral: true,
      });
      return true;
    }

    if (confirmacao.ownerId !== interaction.user.id || !ehLiderAutorizado(interaction.member)) {
      await interaction.reply({
        content: '❌ Você não possui permissão para editar esta prévia.',
        ephemeral: true,
      });
      return true;
    }

    confirmacao.marcarEvento = false;
    confirmacao.evento = null;
    confirmacao.previewInteraction = interaction;
    await salvarConfirmacaoPersistente(confirmToken, confirmacao);
    await interaction.update(montarPreviaConfirmacaoEnvio(confirmToken, confirmacao));
    return true;
  }

  // 6D. Submissão do Modal de Vincular Evento (dentro de um Aviso)
  if (interaction.isModalSubmit() && interaction.customId.startsWith('modal_avisos_vincular_evento_')) {
    const confirmToken = interaction.customId.slice('modal_avisos_vincular_evento_'.length);
    const confirmacao = await obterConfirmacaoPersistente(confirmToken);

    if (!confirmacao) {
      await interaction.reply({
        content: '⚠️ Esta prévia expirou. Inicie novamente pelo painel.',
        ephemeral: true,
      });
      return true;
    }

    if (confirmacao.ownerId !== interaction.user.id || !ehLiderAutorizado(interaction.member)) {
      await interaction.reply({
        content: '❌ Você não possui permissão para editar esta prévia.',
        ephemeral: true,
      });
      return true;
    }

    const tituloEv = interaction.fields.getTextInputValue('input_evento_titulo').trim();
    const dataInput = interaction.fields.getTextInputValue('input_evento_data').trim();
    const horarioInput = interaction.fields.getTextInputValue('input_evento_horario').trim();
    const localInput =
      (interaction.fields.getTextInputValue('input_evento_local') || '').trim() ||
      'Discord • CyberGuard UTFPR';
    const descCustom = (interaction.fields.getTextInputValue('input_evento_descricao') || '').trim();

    const parsedData = parseDataHoraEvento(dataInput, horarioInput);
    if (!parsedData.ok) {
      await interaction.reply({
        content:
          `❌ **Erro na data ou horário do evento:** ${parsedData.erro}\n\n` +
          '💡 *Seu aviso continua salvo na prévia acima — clique novamente em **⬜ Marcar evento no Google Calendar** para corrigir.*',
        ephemeral: true,
      });
      return true;
    }

    confirmacao.marcarEvento = true;
    confirmacao.evento = {
      titulo: tituloEv,
      descricao: descCustom || confirmacao.aviso?.descricao || tituloEv,
      descricaoCustomizada: descCustom,
      inicio: parsedData.inicio,
      fim: parsedData.fim,
      dataFormatada: parsedData.dataFormatada,
      horarioFormatado: parsedData.horarioFormatado,
      dataInputOriginal: dataInput,
      horarioInputOriginal: horarioInput,
      local: localInput,
    };
    confirmacao.previewInteraction = interaction;
    await salvarConfirmacaoPersistente(confirmToken, confirmacao);

    if (interaction.isFromMessage()) {
      await interaction.update(montarPreviaConfirmacaoEnvio(confirmToken, confirmacao));
    } else {
      await interaction.reply({
        ...montarPreviaConfirmacaoEnvio(confirmToken, confirmacao),
        ephemeral: true,
      });
    }
    return true;
  }

  // 6E. Checkbox (a partir de Evento): Também enviar aviso / Editar aviso
  if (interaction.isButton() && interaction.customId.startsWith('avisos_toggle_aviso_')) {
    const confirmToken = interaction.customId.slice('avisos_toggle_aviso_'.length);
    const confirmacao = await obterConfirmacaoPersistente(confirmToken);

    if (!confirmacao) {
      await interaction.reply({
        content: '⚠️ Esta prévia já foi processada ou expirou. Clique novamente no botão do painel.',
        ephemeral: true,
      });
      return true;
    }

    if (confirmacao.ownerId !== interaction.user.id || !ehLiderAutorizado(interaction.member)) {
      await interaction.reply({
        content: '❌ Você não possui permissão para editar esta prévia.',
        ephemeral: true,
      });
      return true;
    }

    await exibirModalVincularAviso(interaction, confirmToken, confirmacao);
    return true;
  }

  // 6F. Checkbox (a partir de Evento): Desmarcar envio de aviso
  if (interaction.isButton() && interaction.customId.startsWith('avisos_remover_aviso_')) {
    const confirmToken = interaction.customId.slice('avisos_remover_aviso_'.length);
    const confirmacao = await obterConfirmacaoPersistente(confirmToken);

    if (!confirmacao) {
      await interaction.reply({
        content: '⚠️ Esta prévia já foi processada ou expirou.',
        ephemeral: true,
      });
      return true;
    }

    if (confirmacao.ownerId !== interaction.user.id || !ehLiderAutorizado(interaction.member)) {
      await interaction.reply({
        content: '❌ Você não possui permissão para editar esta prévia.',
        ephemeral: true,
      });
      return true;
    }

    encerrarColetorImagemUsuario(interaction.user.id);
    removerArquivosImagens(confirmacao.imagens);
    confirmacao.imagens = [];
    confirmacao.enviarAviso = false;
    confirmacao.aviso = null;
    confirmacao.previewInteraction = interaction;
    await salvarConfirmacaoPersistente(confirmToken, confirmacao);
    await interaction.update(montarPreviaConfirmacaoEnvio(confirmToken, confirmacao));
    return true;
  }

  // 6G. Submissão do Modal de Vincular Aviso (dentro de um Evento)
  if (interaction.isModalSubmit() && interaction.customId.startsWith('modal_avisos_vincular_aviso_')) {
    const confirmToken = interaction.customId.slice('modal_avisos_vincular_aviso_'.length);
    const confirmacao = await obterConfirmacaoPersistente(confirmToken);

    if (!confirmacao) {
      await interaction.reply({
        content: '⚠️ Esta prévia expirou. Inicie novamente pelo painel.',
        ephemeral: true,
      });
      return true;
    }

    if (confirmacao.ownerId !== interaction.user.id || !ehLiderAutorizado(interaction.member)) {
      await interaction.reply({
        content: '❌ Você não possui permissão para editar esta prévia.',
        ephemeral: true,
      });
      return true;
    }

    const tituloAv = interaction.fields.getTextInputValue('input_aviso_titulo').trim();
    const corpoAv = interaction.fields.getTextInputValue('input_aviso_corpo').trim();

    confirmacao.enviarAviso = true;
    confirmacao.aviso = { titulo: tituloAv, descricao: corpoAv };
    confirmacao.previewInteraction = interaction;
    await salvarConfirmacaoPersistente(confirmToken, confirmacao);

    if (interaction.isFromMessage()) {
      await interaction.update(montarPreviaConfirmacaoEnvio(confirmToken, confirmacao));
    } else {
      await interaction.reply({
        ...montarPreviaConfirmacaoEnvio(confirmToken, confirmacao),
        ephemeral: true,
      });
    }
    return true;
  }

  // 6H. Botão: Anexar Imagem (abre coleta na DM privada; fallback para Modal de URL se DM fechada)
  if (interaction.isButton() && interaction.customId.startsWith('avisos_anexar_imagem_')) {
    const confirmToken = interaction.customId.slice('avisos_anexar_imagem_'.length);
    const confirmacao = await obterConfirmacaoPersistente(confirmToken);

    if (!confirmacao) {
      await interaction.reply({
        content: '⚠️ Esta prévia já foi processada ou expirou. Clique novamente no botão do painel.',
        ephemeral: true,
      });
      return true;
    }

    if (confirmacao.ownerId !== interaction.user.id || !ehLiderAutorizado(interaction.member)) {
      await interaction.reply({
        content: '❌ Você não possui permissão para anexar imagens a esta prévia.',
        ephemeral: true,
      });
      return true;
    }

    if (!Array.isArray(confirmacao.imagens)) confirmacao.imagens = [];
    if (confirmacao.imagens.length >= MAX_IMAGENS_AVISO) {
      await interaction.reply({
        content: `⚠️ Limite máximo de ${MAX_IMAGENS_AVISO} imagens atingido. Remova as atuais se quiser substituir.`,
        ephemeral: true,
      });
      return true;
    }

    encerrarColetorImagemUsuario(interaction.user.id);
    confirmacao.criadoEm = Date.now();

    const restantes = MAX_IMAGENS_AVISO - confirmacao.imagens.length;
    const tituloRef = confirmacao.aviso?.titulo || confirmacao.evento?.titulo || 'Aviso';

    try {
      const dm = await interaction.user.createDM();
      await dm.send({
        content:
          `🖼️ **Anexar imagem ao aviso "${tituloRef}"**\n\n` +
          `Envie agora até **${restantes} imagem(ns)** (**PNG, JPG, WEBP ou GIF**, até 8 MB cada) diretamente aqui nesta DM — pode arrastar do PC ou enviar pela galeria do celular.\n\n` +
          `⏳ *Aguardando por até 3 minutos. Assim que você mandar, a prévia no canal <#${config.canalAvisosId}> será atualizada automaticamente!*`,
      });

      await interaction.reply({
        content:
          '📩 **Te chamei na DM!** Envie a(s) imagem(ns) lá na conversa privada com o bot — assim que você mandar, a prévia acima será atualizada automaticamente (sem expor a imagem no canal antes da hora).',
        ephemeral: true,
      });

      const coletor = dm.createMessageCollector({
        filter: (m) => m.author.id === interaction.user.id && !m.author.bot,
        time: 3 * 60 * 1000,
      });

      coletoresImagemAtivos.set(String(interaction.user.id), { coletor, confirmToken });

      coletor.on('collect', async (msg) => {
        const atual = await obterConfirmacaoPersistente(confirmToken);
        if (!atual) {
          coletor.stop('expirado');
          return;
        }

        const anexos = extrairAnexosMensagem(msg);
        const candidatos = [];
        for (const a of anexos) {
          if (a?.url) {
            candidatos.push({
              url: a.url,
              nomeOriginal: a.name || 'imagem.jpg',
              contentType: a.contentType || '',
            });
          }
        }

        if (candidatos.length === 0) {
          const matchUrl = String(msg.content || '').match(/https?:\/\/[^\s<>"]+/i);
          if (matchUrl) {
            candidatos.push({ url: matchUrl[0], nomeOriginal: matchUrl[0], contentType: '' });
          }
        }

        if (candidatos.length === 0) {
          await msg
            .reply('ℹ️ Envie uma **imagem anexada** (ou um link direto de imagem) aqui para adicioná-la ao aviso.')
            .catch(() => {});
          return;
        }

        let adicionadas = 0;
        const erros = [];

        for (const cand of candidatos) {
          if (atual.imagens.length >= MAX_IMAGENS_AVISO) break;
          const resDown = await baixarESalvarImagemLocal(cand.url, cand, `av_${confirmToken}`);
          if (resDown.ok) {
            atual.imagens.push(resDown.imagem);
            adicionadas++;
          } else {
            erros.push(resDown.erro);
          }
        }

        if (adicionadas > 0) {
          await salvarConfirmacaoPersistente(confirmToken, atual);
          if (atual.previewInteraction) {
            await atual.previewInteraction
              .editReply(montarPreviaConfirmacaoEnvio(confirmToken, atual))
              .catch((e) => console.warn('[avisos] Não foi possível atualizar prévia ao vivo:', e.message));
          }

          const totalAgora = atual.imagens.length;
          const restoAgora = MAX_IMAGENS_AVISO - totalAgora;
          await msg
            .reply(
              `✅ **${adicionadas} imagem(ns) anexada(s) com sucesso!** (Total: **${totalAgora}/${MAX_IMAGENS_AVISO}**)\n` +
                `Volte ao canal <#${config.canalAvisosId}> para conferir a prévia atualizada e clicar em **🚀 Enviar Agora** ou **⏰ Agendar Envio**.` +
                (restoAgora > 0
                  ? `\n*(Se quiser, você ainda pode mandar mais ${restoAgora} imagem(ns) aqui.)*`
                  : '')
            )
            .catch(() => {});

          if (totalAgora >= MAX_IMAGENS_AVISO) {
            coletor.stop('limite_atingido');
          }
        } else if (erros.length > 0) {
          await msg.reply(`❌ Não foi possível anexar a imagem: ${erros[0]}`).catch(() => {});
        }
      });

      coletor.on('end', () => {
        const regAtivo = coletoresImagemAtivos.get(String(interaction.user.id));
        if (regAtivo && regAtivo.coletor === coletor) {
          coletoresImagemAtivos.delete(String(interaction.user.id));
        }
      });

      return true;
    } catch (errDm) {
      // Fallback caso o usuário bloqueie DMs: abre Modal para colar link direto da imagem
      console.warn('[avisos] DM indisponível para anexar imagem, usando fallback URL:', errDm.message);
      const modal = new ModalBuilder()
        .setCustomId(`modal_avisos_imagem_url_${confirmToken}`)
        .setTitle('🖼️ Anexar Imagem por Link (DM fechada)');

      const inputUrl = new TextInputBuilder()
        .setCustomId('input_imagem_url')
        .setLabel('Link direto da imagem (HTTPS)')
        .setPlaceholder('Ex.: https://exemplo.com/convite.png')
        .setStyle(TextInputStyle.Short)
        .setRequired(true)
        .setMaxLength(500);

      modal.addComponents(new ActionRowBuilder().addComponents(inputUrl));
      await interaction.showModal(modal);
      return true;
    }
  }

  // 6I. Fallback Modal: Anexar Imagem via URL
  if (interaction.isModalSubmit() && interaction.customId.startsWith('modal_avisos_imagem_url_')) {
    const confirmToken = interaction.customId.slice('modal_avisos_imagem_url_'.length);
    const confirmacao = await obterConfirmacaoPersistente(confirmToken);

    if (!confirmacao || confirmacao.ownerId !== interaction.user.id) {
      await interaction.reply({ content: '⚠️ Esta prévia expirou.', ephemeral: true });
      return true;
    }

    const urlImg = interaction.fields.getTextInputValue('input_imagem_url').trim();
    const resDown = await baixarESalvarImagemLocal(urlImg, { nomeOriginal: urlImg }, `av_${confirmToken}`);
    if (!resDown.ok) {
      await interaction.reply({ content: `❌ ${resDown.erro}`, ephemeral: true });
      return true;
    }

    if (!Array.isArray(confirmacao.imagens)) confirmacao.imagens = [];
    confirmacao.imagens.push(resDown.imagem);
    confirmacao.previewInteraction = interaction;
    await salvarConfirmacaoPersistente(confirmToken, confirmacao);

    if (interaction.isFromMessage()) {
      await interaction.update(montarPreviaConfirmacaoEnvio(confirmToken, confirmacao));
    } else {
      await interaction.reply({ ...montarPreviaConfirmacaoEnvio(confirmToken, confirmacao), ephemeral: true });
    }
    return true;
  }

  // 6J. Botão: Remover Imagens da prévia
  if (interaction.isButton() && interaction.customId.startsWith('avisos_remover_imagens_')) {
    const confirmToken = interaction.customId.slice('avisos_remover_imagens_'.length);
    const confirmacao = await obterConfirmacaoPersistente(confirmToken);

    if (!confirmacao || confirmacao.ownerId !== interaction.user.id) {
      await interaction.reply({ content: '⚠️ Esta prévia já foi processada ou expirou.', ephemeral: true });
      return true;
    }

    encerrarColetorImagemUsuario(interaction.user.id);
    removerArquivosImagens(confirmacao.imagens);
    confirmacao.imagens = [];
    confirmacao.previewInteraction = interaction;
    await salvarConfirmacaoPersistente(confirmToken, confirmacao);

    await interaction.update(montarPreviaConfirmacaoEnvio(confirmToken, confirmacao));
    return true;
  }

  // 7. Botão: Enviar Agora (da prévia de confirmação)
  if (interaction.isButton() && interaction.customId.startsWith('avisos_confirmar_agora_')) {
    const confirmToken = interaction.customId.slice('avisos_confirmar_agora_'.length);
    const confirmacao = await obterConfirmacaoPersistente(confirmToken);

    if (!confirmacao) {
      await interaction.reply({
        content: '⚠️ Esta prévia já foi processada ou expirou. Caso queira enviar novamente, clique no botão do painel.',
        ephemeral: true,
      });
      return true;
    }

    if (confirmacao.ownerId !== interaction.user.id || !ehLiderAutorizado(interaction.member)) {
      await interaction.reply({
        content: '❌ Você não possui permissão para confirmar este envio.',
        ephemeral: true,
      });
      return true;
    }

    encerrarColetorImagemUsuario(interaction.user.id);
    await removerConfirmacaoPersistente(confirmToken);

    const { enviarAviso, marcarEvento } = confirmacao;
    const msgProgresso =
      enviarAviso && marcarEvento
        ? '⏳ Enviando aviso oficial (Discord, DM, E-mail e WhatsApp) e marcando evento no Google Calendar...'
        : marcarEvento
          ? '⏳ Marcando evento no Google Calendar e enviando convite `.ics` por e-mail...'
          : '⏳ Enviando aviso oficial (Discord, DM, E-mail e WhatsApp)...';

    await interaction.update({
      content: msgProgresso,
      embeds: [],
      components: [],
      files: [],
      attachments: [],
    });

    const tituloPrincipal = enviarAviso
      ? confirmacao.aviso.titulo
      : confirmacao.evento.titulo;
    const descricaoPrincipal = enviarAviso
      ? confirmacao.aviso.descricao
      : confirmacao.evento.descricao;

    try {
      const res = await executarEnvioAvisoOuEvento({
        client: interaction.client,
        guild: interaction.guild,
        tipo: marcarEvento ? 'evento' : 'aviso',
        escopo: confirmacao.escopo,
        setorAlvo: confirmacao.setorAlvo,
        destinatariosIds: confirmacao.destinatariosIds,
        titulo: tituloPrincipal,
        descricao: descricaoPrincipal,
        autorId: interaction.user.id,
        autorNome: confirmacao.autorNome,
        dadosEvento: marcarEvento ? confirmacao.evento : null,
        enviarAviso,
        marcarEvento,
        imagens: confirmacao.imagens || [],
      });

      if (!res.ok) {
        await interaction.editReply({
          content: `⚠️ ${res.erro}`,
          embeds: [],
          components: [],
        });
        return true;
      }

      await db.criarAvisoOuEvento({
        tipo: marcarEvento ? 'evento' : 'aviso',
        escopo: confirmacao.escopo,
        setorAlvo: confirmacao.setorAlvo,
        destinatariosIds: res.destinatarios.map((d) => d.id),
        titulo: tituloPrincipal,
        descricao: descricaoPrincipal,
        dataInicio: marcarEvento ? confirmacao.evento?.inicio || null : null,
        dataFim: marcarEvento ? confirmacao.evento?.fim || null : null,
        localEvento: marcarEvento ? confirmacao.evento?.local || null : null,
        calendarEventId: res.resCalendar?.eventId || null,
        calendarLink: res.resCalendar?.linkTemplate || null,
        threadId: res.thread?.id || null,
        autorId: interaction.user.id,
        autorNome: res.autorNome,
        emailsEnviados: res.statsEmail.enviados,
        status: 'enviado',
        enviadoEm: new Date(),
        guildId: interaction.guildId,
        enviarAviso,
        marcarEvento,
        tituloEvento: marcarEvento ? confirmacao.evento?.titulo || null : null,
        descricaoEvento: marcarEvento ? confirmacao.evento?.descricao || null : null,
        imagensPaths: [],
      });

      removerArquivosImagens(confirmacao.imagens);

      await interaction.editReply({
        content: '',
        embeds: [montarEmbedResumoEnvio(res)],
        components: [],
        files: [],
      });
    } catch (errEnvio) {
      console.error('[avisos] Erro ao realizar envio imediato:', errEnvio);
      await interaction.editReply({
        content: `❌ Ocorreu um erro ao realizar o envio: ${errEnvio.message}`,
        embeds: [],
        components: [],
      });
    }
    return true;
  }

  // 8. Botão: Agendar Envio (da prévia de confirmação) -> abre Modal de Data e Horário
  if (interaction.isButton() && interaction.customId.startsWith('avisos_confirmar_agendar_')) {
    const confirmToken = interaction.customId.slice('avisos_confirmar_agendar_'.length);
    const confirmacao = await obterConfirmacaoPersistente(confirmToken);

    if (!confirmacao) {
      await interaction.reply({
        content: '⚠️ Esta prévia já foi processada ou expirou. Clique novamente no botão do painel para iniciar um novo envio.',
        ephemeral: true,
      });
      return true;
    }

    if (confirmacao.ownerId !== interaction.user.id || !ehLiderAutorizado(interaction.member)) {
      await interaction.reply({
        content: '❌ Você não possui permissão para agendar este envio.',
        ephemeral: true,
      });
      return true;
    }

    await exibirModalAgendamento(interaction, {
      customId: `modal_avisos_agendar_${confirmToken}`,
      tituloModal: '⏰ Agendar Envio (Horário de Brasília)',
    });
    return true;
  }

  // 9. Botão: Cancelar (da prévia de confirmação)
  if (interaction.isButton() && interaction.customId.startsWith('avisos_confirmar_cancelar_')) {
    const confirmToken = interaction.customId.slice('avisos_confirmar_cancelar_'.length);
    const confirmacao = await obterConfirmacaoPersistente(confirmToken);

    if (confirmacao && confirmacao.ownerId !== interaction.user.id) {
      await interaction.reply({
        content: '❌ Apenas quem criou esta prévia pode cancelá-la.',
        ephemeral: true,
      });
      return true;
    }

    encerrarColetorImagemUsuario(interaction.user.id);
    if (confirmacao) removerArquivosImagens(confirmacao.imagens);
    await removerConfirmacaoPersistente(confirmToken);
    await interaction.update({
      content: '🗑️ Envio cancelado. Nenhum aviso, evento ou e-mail foi disparado.',
      embeds: [],
      components: [],
      files: [],
      attachments: [],
    });
    return true;
  }

  // 10. Submissão do Modal de Agendamento (salva no PostgreSQL com status = 'agendado')
  if (interaction.isModalSubmit() && interaction.customId.startsWith('modal_avisos_agendar_')) {
    const confirmToken = interaction.customId.slice('modal_avisos_agendar_'.length);
    const confirmacao = await obterConfirmacaoPersistente(confirmToken);

    if (!confirmacao) {
      await interaction.reply({
        content: '⚠️ Esta prévia já foi enviada/agendada ou expirou. Inicie novamente pelo painel se precisar criar outro agendamento.',
        ephemeral: true,
      });
      return true;
    }

    if (confirmacao.ownerId !== interaction.user.id || !ehLiderAutorizado(interaction.member)) {
      await interaction.reply({
        content: '❌ Você não possui permissão para concluir este agendamento.',
        ephemeral: true,
      });
      return true;
    }

    const dataAgInput = interaction.fields.getTextInputValue('input_agendar_data').trim();
    const horarioAgInput = interaction.fields.getTextInputValue('input_agendar_horario').trim();
    const parsedAg = parseDataHoraAgendamento(dataAgInput, horarioAgInput);

    if (!parsedAg.ok) {
      await interaction.reply({
        content:
          `❌ **Erro na data/horário de agendamento:** ${parsedAg.erro}\n\n` +
          '💡 *Seu conteúdo continua salvo na prévia acima — basta clicar novamente em **⏰ Agendar Envio** para tentar outra data/horário.*',
        ephemeral: true,
      });
      return true;
    }

    encerrarColetorImagemUsuario(interaction.user.id);
    await removerConfirmacaoPersistente(confirmToken);

    if (interaction.isFromMessage()) {
      await interaction.deferUpdate();
    } else {
      await interaction.deferReply({ ephemeral: true });
    }

    const { enviarAviso, marcarEvento } = confirmacao;
    const tituloPrincipal = enviarAviso
      ? confirmacao.aviso.titulo
      : confirmacao.evento.titulo;
    const descricaoPrincipal = enviarAviso
      ? confirmacao.aviso.descricao
      : confirmacao.evento.descricao;

    const registro = await db.criarAvisoOuEvento({
      tipo: marcarEvento ? 'evento' : 'aviso',
      escopo: confirmacao.escopo,
      setorAlvo: confirmacao.setorAlvo,
      destinatariosIds: confirmacao.destinatariosIds,
      titulo: tituloPrincipal,
      descricao: descricaoPrincipal,
      dataInicio: marcarEvento ? confirmacao.evento?.inicio || null : null,
      dataFim: marcarEvento ? confirmacao.evento?.fim || null : null,
      localEvento: marcarEvento ? confirmacao.evento?.local || null : null,
      autorId: interaction.user.id,
      autorNome: confirmacao.autorNome,
      emailsEnviados: 0,
      status: 'agendado',
      agendadoPara: parsedAg.dataHora,
      enviadoEm: null,
      guildId: confirmacao.guildId || interaction.guildId,
      enviarAviso,
      marcarEvento,
      tituloEvento: marcarEvento ? confirmacao.evento?.titulo || null : null,
      descricaoEvento: marcarEvento ? confirmacao.evento?.descricao || null : null,
      imagensPaths: confirmacao.imagens || [],
    });

    let alertaExtra = null;
    if (
      marcarEvento &&
      confirmacao.evento?.inicio &&
      parsedAg.dataHora.getTime() >= new Date(confirmacao.evento.inicio).getTime()
    ) {
      alertaExtra =
        '⚠️ **Atenção:** o horário de disparo programado é igual ou posterior ao início do evento. Se quiser ajustar, clique em **🕒 Reagendar** abaixo.';
    }

    const embedAgendado = montarEmbedDetalheAgendado(registro, {
      tituloHeader: `⏰ Envio Agendado com Sucesso! (#${registro.id})`,
      alertaExtra,
    });

    await interaction.editReply({
      content: '',
      embeds: [embedAgendado],
      components: montarBotoesItemAgendado(registro),
      files: [],
      attachments: [],
    });
    return true;
  }

  // 11. Seleção de um item agendado no menu "Envios Agendados"
  if (interaction.isStringSelectMenu() && interaction.customId === 'avisos_sel_gerenciar_agendado') {
    await interaction.deferReply({ ephemeral: true });

    const itemId = parseInt(interaction.values[0], 10);
    const registro = await db.obterAvisoEventoPorId(itemId);

    if (!registro) {
      return interaction.editReply({ content: '⚠️ Agendamento não encontrado.' });
    }

    if (!podeGerenciarItemAgendado(interaction.member, registro)) {
      return interaction.editReply({
        content: '❌ Você não possui permissão para gerenciar este agendamento.',
      });
    }

    if (registro.status !== 'agendado') {
      return interaction.editReply({
        content: `ℹ️ O item **#${registro.id}** já não está pendente (status atual: **${registro.status}**).`,
      });
    }

    return interaction.editReply({
      embeds: [montarEmbedDetalheAgendado(registro)],
      components: montarBotoesItemAgendado(registro),
    });
  }

  // 12. Botão: Enviar Agora em um item já agendado
  if (interaction.isButton() && interaction.customId.startsWith('avisos_agendado_enviar_')) {
    const itemId = parseInt(interaction.customId.slice('avisos_agendado_enviar_'.length), 10);
    const registro = await db.obterAvisoEventoPorId(itemId);

    if (!registro) {
      await interaction.reply({ content: '⚠️ Agendamento não encontrado.', ephemeral: true });
      return true;
    }

    if (!podeGerenciarItemAgendado(interaction.member, registro)) {
      await interaction.reply({
        content: '❌ Você não possui permissão para disparar este agendamento.',
        ephemeral: true,
      });
      return true;
    }

    const reivindicado = await db.reivindicarAvisoAgendadoPorId(itemId);
    if (!reivindicado) {
      await interaction.update({
        content: `ℹ️ O agendamento **#${itemId}** já foi disparado, cancelado ou está em processamento.`,
        embeds: [],
        components: [],
      });
      return true;
    }

    await interaction.update({
      content: `⏳ Disparando envio agendado **#${itemId}** agora... aguarde alguns segundos.`,
      embeds: [],
      components: [],
    });

    const res = await executarEnvioRegistroAgendado(interaction.client, reivindicado, {
      notificarAutorDm: false,
    });

    if (!res.ok) {
      await interaction.editReply({
        content: `❌ Não foi possível disparar o agendamento **#${itemId}**: ${res.erro}`,
        embeds: [],
        components: [],
      });
      return true;
    }

    await interaction.editReply({
      content: '',
      embeds: [montarEmbedResumoEnvio(res)],
      components: [],
    });
    return true;
  }

  // 13. Botão: Reagendar um item agendado -> abre Modal pré-preenchido
  if (interaction.isButton() && interaction.customId.startsWith('avisos_agendado_reagendar_')) {
    const itemId = parseInt(interaction.customId.slice('avisos_agendado_reagendar_'.length), 10);
    const registro = await db.obterAvisoEventoPorId(itemId);

    if (!registro || registro.status !== 'agendado') {
      await interaction.reply({
        content: '⚠️ Este agendamento não está mais pendente e não pode ser reagendado.',
        ephemeral: true,
      });
      return true;
    }

    if (!podeGerenciarItemAgendado(interaction.member, registro)) {
      await interaction.reply({
        content: '❌ Você não possui permissão para reagendar este item.',
        ephemeral: true,
      });
      return true;
    }

    let dataPadrao = '';
    let horarioPadrao = '';
    if (registro.agendado_para) {
      const p = obterPartesDataBrasilia(new Date(registro.agendado_para));
      const pad2 = (n) => String(n).padStart(2, '0');
      dataPadrao = `${pad2(p.dia)}/${pad2(p.mes)}/${p.ano}`;
      horarioPadrao = `${pad2(p.hora)}:${pad2(p.minuto)}`;
    }

    await exibirModalAgendamento(interaction, {
      customId: `modal_avisos_reagendar_${itemId}`,
      tituloModal: `🕒 Reagendar Envio #${itemId}`,
      dataPadrao,
      horarioPadrao,
    });
    return true;
  }

  // 14. Submissão do Modal de Reagendamento
  if (interaction.isModalSubmit() && interaction.customId.startsWith('modal_avisos_reagendar_')) {
    const itemId = parseInt(interaction.customId.slice('modal_avisos_reagendar_'.length), 10);
    const dataAgInput = interaction.fields.getTextInputValue('input_agendar_data').trim();
    const horarioAgInput = interaction.fields.getTextInputValue('input_agendar_horario').trim();
    const parsedAg = parseDataHoraAgendamento(dataAgInput, horarioAgInput);

    if (!parsedAg.ok) {
      await interaction.reply({
        content: `❌ **Erro na nova data/horário:** ${parsedAg.erro}`,
        ephemeral: true,
      });
      return true;
    }

    if (interaction.isFromMessage()) {
      await interaction.deferUpdate();
    } else {
      await interaction.deferReply({ ephemeral: true });
    }

    const registro = await db.obterAvisoEventoPorId(itemId);
    if (!registro || registro.status !== 'agendado') {
      await interaction.editReply({
        content: '⚠️ Este agendamento não está mais pendente e não pode ser reagendado.',
        embeds: [],
        components: [],
      });
      return true;
    }

    if (!podeGerenciarItemAgendado(interaction.member, registro)) {
      await interaction.editReply({
        content: '❌ Você não possui permissão para reagendar este item.',
        embeds: [],
        components: [],
      });
      return true;
    }

    const atualizado = await db.reagendarAvisoEvento(itemId, parsedAg.dataHora);
    if (!atualizado) {
      await interaction.editReply({
        content: `⚠️ O agendamento **#${itemId}** já foi disparado ou cancelado antes do reagendamento.`,
        embeds: [],
        components: [],
      });
      return true;
    }

    let alertaExtra = null;
    if (
      atualizado.tipo === 'evento' &&
      atualizado.data_inicio &&
      parsedAg.dataHora.getTime() >= new Date(atualizado.data_inicio).getTime()
    ) {
      alertaExtra =
        '⚠️ **Atenção:** o novo horário de envio é igual ou posterior ao início do evento.';
    }

    await interaction.editReply({
      content: '',
      embeds: [
        montarEmbedDetalheAgendado(atualizado, {
          tituloHeader: `🕒 Agendamento #${atualizado.id} Reagendado!`,
          alertaExtra,
        }),
      ],
      components: montarBotoesItemAgendado(atualizado),
    });
    return true;
  }

  // 14B. Botão: Editar ou Vincular Aviso em um agendamento pendente
  if (interaction.isButton() && interaction.customId.startsWith('avisos_agendado_editar_aviso_')) {
    const itemId = parseInt(interaction.customId.slice('avisos_agendado_editar_aviso_'.length), 10);
    const registro = await db.obterAvisoEventoPorId(itemId);

    if (!registro || registro.status !== 'agendado') {
      await interaction.reply({
        content: '⚠️ Este agendamento não está mais pendente e não pode ser editado.',
        ephemeral: true,
      });
      return true;
    }

    if (!podeGerenciarItemAgendado(interaction.member, registro)) {
      await interaction.reply({
        content: '❌ Você não possui permissão para editar este agendamento.',
        ephemeral: true,
      });
      return true;
    }

    const modal = new ModalBuilder()
      .setCustomId(`modal_avisos_agendado_aviso_${itemId}`)
      .setTitle(`✏️ Editar Aviso #${itemId}`.slice(0, 45));

    const inputTitulo = new TextInputBuilder()
      .setCustomId('input_aviso_titulo')
      .setLabel('Título do Aviso')
      .setStyle(TextInputStyle.Short)
      .setMinLength(3)
      .setMaxLength(150)
      .setRequired(true)
      .setValue(String(registro.titulo || '').slice(0, 150));

    const inputCorpo = new TextInputBuilder()
      .setCustomId('input_aviso_corpo')
      .setLabel('Corpo do Texto (Mensagem do Aviso)')
      .setStyle(TextInputStyle.Paragraph)
      .setMinLength(5)
      .setMaxLength(3500)
      .setRequired(true)
      .setValue(String(registro.descricao || '').slice(0, 3500));

    modal.addComponents(
      new ActionRowBuilder().addComponents(inputTitulo),
      new ActionRowBuilder().addComponents(inputCorpo)
    );

    await interaction.showModal(modal);
    return true;
  }

  // 14C. Submissão do Modal: Editar/Vincular Aviso em agendamento pendente
  if (interaction.isModalSubmit() && interaction.customId.startsWith('modal_avisos_agendado_aviso_')) {
    const itemId = parseInt(interaction.customId.slice('modal_avisos_agendado_aviso_'.length), 10);
    if (interaction.isFromMessage()) {
      await interaction.deferUpdate();
    } else {
      await interaction.deferReply({ ephemeral: true });
    }

    const registro = await db.obterAvisoEventoPorId(itemId);
    if (!registro || registro.status !== 'agendado') {
      await interaction.editReply({
        content: '⚠️ Este agendamento não está mais pendente.',
        embeds: [],
        components: [],
      });
      return true;
    }

    if (!podeGerenciarItemAgendado(interaction.member, registro)) {
      await interaction.editReply({
        content: '❌ Você não possui permissão para editar este agendamento.',
        embeds: [],
        components: [],
      });
      return true;
    }

    const titulo = interaction.fields.getTextInputValue('input_aviso_titulo').trim();
    const descricao = interaction.fields.getTextInputValue('input_aviso_corpo').trim();
    const atualizado = await db.atualizarAvisoAgendadoTexto(itemId, {
      titulo,
      descricao,
      enviarAviso: true,
    });

    if (!atualizado) {
      await interaction.editReply({
        content: `⚠️ O agendamento **#${itemId}** já foi disparado ou cancelado.`,
        embeds: [],
        components: [],
      });
      return true;
    }

    await interaction.editReply({
      content: '',
      embeds: [
        montarEmbedDetalheAgendado(atualizado, {
          tituloHeader: `✏️ Aviso do Agendamento #${atualizado.id} Atualizado!`,
        }),
      ],
      components: montarBotoesItemAgendado(atualizado),
    });
    return true;
  }

  // 14D. Botão: Vincular ou Editar Evento (Google Calendar) em um agendamento pendente
  if (interaction.isButton() && interaction.customId.startsWith('avisos_agendado_editar_evento_')) {
    const itemId = parseInt(interaction.customId.slice('avisos_agendado_editar_evento_'.length), 10);
    const registro = await db.obterAvisoEventoPorId(itemId);

    if (!registro || registro.status !== 'agendado') {
      await interaction.reply({
        content: '⚠️ Este agendamento não está mais pendente e não pode ser editado.',
        ephemeral: true,
      });
      return true;
    }

    if (!podeGerenciarItemAgendado(interaction.member, registro)) {
      await interaction.reply({
        content: '❌ Você não possui permissão para editar este agendamento.',
        ephemeral: true,
      });
      return true;
    }

    const { marcarEvento } = resolverFlagsRegistroDb(registro);
    const modal = new ModalBuilder()
      .setCustomId(`modal_avisos_agendado_evento_${itemId}`)
      .setTitle(`📅 Evento Calendar #${itemId}`.slice(0, 45));

    const inputTitulo = new TextInputBuilder()
      .setCustomId('input_evento_titulo')
      .setLabel('Título do Evento')
      .setPlaceholder('Ex.: Confraternização CyberGuard')
      .setStyle(TextInputStyle.Short)
      .setMinLength(3)
      .setMaxLength(150)
      .setRequired(true)
      .setValue(String(registro.titulo_evento || registro.titulo || '').slice(0, 150));

    const inputData = new TextInputBuilder()
      .setCustomId('input_evento_data')
      .setLabel('Data do Evento (DD/MM/AAAA)')
      .setPlaceholder('Ex.: 16/12/2026')
      .setStyle(TextInputStyle.Short)
      .setMinLength(4)
      .setMaxLength(20)
      .setRequired(true);

    const inputHorario = new TextInputBuilder()
      .setCustomId('input_evento_horario')
      .setLabel('Horário (ex.: 19:00, 19h, 19hrs, 19h - 22h)')
      .setPlaceholder('Ex.: 19:00 ou 19:00 - 22:00')
      .setStyle(TextInputStyle.Short)
      .setMinLength(1)
      .setMaxLength(35)
      .setRequired(true);

    if (marcarEvento && registro.data_inicio) {
      const fmt = formatarDataHoraEventoBrasilia(
        new Date(registro.data_inicio),
        registro.data_fim ? new Date(registro.data_fim) : null
      );
      inputData.setValue(fmt.dataFormatada);
      inputHorario.setValue(fmt.horarioFormatado.replace(' às ', ' - '));
    }

    const inputLocal = new TextInputBuilder()
      .setCustomId('input_evento_local')
      .setLabel('Local ou Link da Reunião (Opcional)')
      .setPlaceholder('Ex.: Casa do Prof. André / Discord / Google Meet')
      .setStyle(TextInputStyle.Short)
      .setRequired(false)
      .setMaxLength(200);
    if (registro.local_evento && registro.local_evento !== 'Discord • CyberGuard UTFPR') {
      inputLocal.setValue(String(registro.local_evento).slice(0, 200));
    }

    const inputDesc = new TextInputBuilder()
      .setCustomId('input_evento_descricao')
      .setLabel('Pauta no Calendar (Opcional)')
      .setPlaceholder('Se deixar em branco, usará automaticamente o texto do aviso.')
      .setStyle(TextInputStyle.Paragraph)
      .setRequired(false)
      .setMaxLength(2500);
    if (registro.descricao_evento && registro.descricao_evento !== registro.descricao) {
      inputDesc.setValue(String(registro.descricao_evento).slice(0, 2500));
    }

    modal.addComponents(
      new ActionRowBuilder().addComponents(inputTitulo),
      new ActionRowBuilder().addComponents(inputData),
      new ActionRowBuilder().addComponents(inputHorario),
      new ActionRowBuilder().addComponents(inputLocal),
      new ActionRowBuilder().addComponents(inputDesc)
    );

    await interaction.showModal(modal);
    return true;
  }

  // 14E. Submissão do Modal: Vincular/Editar Evento em agendamento pendente
  if (interaction.isModalSubmit() && interaction.customId.startsWith('modal_avisos_agendado_evento_')) {
    const itemId = parseInt(interaction.customId.slice('modal_avisos_agendado_evento_'.length), 10);
    const tituloEv = interaction.fields.getTextInputValue('input_evento_titulo').trim();
    const dataInput = interaction.fields.getTextInputValue('input_evento_data').trim();
    const horarioInput = interaction.fields.getTextInputValue('input_evento_horario').trim();
    const localInput =
      (interaction.fields.getTextInputValue('input_evento_local') || '').trim() ||
      'Discord • CyberGuard UTFPR';
    const descCustom = (interaction.fields.getTextInputValue('input_evento_descricao') || '').trim();

    const parsedData = parseDataHoraEvento(dataInput, horarioInput);
    if (!parsedData.ok) {
      await interaction.reply({
        content: `❌ **Erro na data ou horário do evento:** ${parsedData.erro}`,
        ephemeral: true,
      });
      return true;
    }

    if (interaction.isFromMessage()) {
      await interaction.deferUpdate();
    } else {
      await interaction.deferReply({ ephemeral: true });
    }

    const registro = await db.obterAvisoEventoPorId(itemId);
    if (!registro || registro.status !== 'agendado') {
      await interaction.editReply({
        content: '⚠️ Este agendamento não está mais pendente.',
        embeds: [],
        components: [],
      });
      return true;
    }

    if (!podeGerenciarItemAgendado(interaction.member, registro)) {
      await interaction.editReply({
        content: '❌ Você não possui permissão para editar este agendamento.',
        embeds: [],
        components: [],
      });
      return true;
    }

    const atualizado = await db.atualizarEventoAgendado(itemId, {
      marcarEvento: true,
      tipo: 'evento',
      tituloEvento: tituloEv,
      descricaoEvento: descCustom || registro.descricao || tituloEv,
      dataInicio: parsedData.inicio,
      dataFim: parsedData.fim,
      localEvento: localInput,
    });

    if (!atualizado) {
      await interaction.editReply({
        content: `⚠️ O agendamento **#${itemId}** já foi disparado ou cancelado.`,
        embeds: [],
        components: [],
      });
      return true;
    }

    let alertaExtra = null;
    if (
      atualizado.agendado_para &&
      new Date(atualizado.agendado_para).getTime() >= parsedData.inicio.getTime()
    ) {
      alertaExtra =
        '⚠️ **Atenção:** o horário de disparo programado é igual ou posterior ao início do evento.';
    }

    await interaction.editReply({
      content: '',
      embeds: [
        montarEmbedDetalheAgendado(atualizado, {
          tituloHeader: `📅 Evento Vinculado ao Agendamento #${atualizado.id}!`,
          alertaExtra,
        }),
      ],
      components: montarBotoesItemAgendado(atualizado),
    });
    return true;
  }

  // 14F. Botão: Remover Evento de um agendamento combinado (mantendo o aviso)
  if (interaction.isButton() && interaction.customId.startsWith('avisos_agendado_remover_evento_')) {
    const itemId = parseInt(interaction.customId.slice('avisos_agendado_remover_evento_'.length), 10);
    const registro = await db.obterAvisoEventoPorId(itemId);

    if (!registro || registro.status !== 'agendado') {
      await interaction.reply({ content: '⚠️ Este agendamento não está mais pendente.', ephemeral: true });
      return true;
    }

    if (!podeGerenciarItemAgendado(interaction.member, registro)) {
      await interaction.reply({
        content: '❌ Você não possui permissão para editar este agendamento.',
        ephemeral: true,
      });
      return true;
    }

    const { enviarAviso } = resolverFlagsRegistroDb(registro);
    if (!enviarAviso) {
      await interaction.reply({
        content: '⚠️ Este agendamento é somente de evento; use **🗑️ Cancelar Agendamento** se quiser removê-lo.',
        ephemeral: true,
      });
      return true;
    }

    const atualizado = await db.atualizarEventoAgendado(itemId, {
      marcarEvento: false,
      tipo: 'aviso',
      tituloEvento: null,
      descricaoEvento: null,
      dataInicio: null,
      dataFim: null,
      localEvento: null,
    });

    await interaction.update({
      content: '',
      embeds: [
        montarEmbedDetalheAgendado(atualizado, {
          tituloHeader: `✅ Evento Removido do Agendamento #${atualizado.id} (Aviso mantido)`,
        }),
      ],
      components: montarBotoesItemAgendado(atualizado),
    });
    return true;
  }

  // 15. Botão: Cancelar Agendamento
  if (interaction.isButton() && interaction.customId.startsWith('avisos_agendado_cancelar_')) {
    const itemId = parseInt(interaction.customId.slice('avisos_agendado_cancelar_'.length), 10);
    const registro = await db.obterAvisoEventoPorId(itemId);

    if (!registro) {
      await interaction.reply({ content: '⚠️ Agendamento não encontrado.', ephemeral: true });
      return true;
    }

    if (!podeGerenciarItemAgendado(interaction.member, registro)) {
      await interaction.reply({
        content: '❌ Você não possui permissão para cancelar este agendamento.',
        ephemeral: true,
      });
      return true;
    }

    const cancelado = await db.cancelarAvisoEventoAgendado(itemId);
    if (!cancelado) {
      await interaction.update({
        content: `ℹ️ O agendamento **#${itemId}** já havia sido disparado ou cancelado.`,
        embeds: [],
        components: [],
      });
      return true;
    }

    removerArquivosImagens(cancelado.imagens_paths);
    await interaction.update({
      content: `🗑️ Agendamento **#${cancelado.id}** ("${cancelado.titulo}") cancelado com sucesso! Nenhum comunicado ou convite será disparado.`,
      embeds: [],
      components: [],
    });
    return true;
  }

  return false;
}

module.exports = {
  LISTA_SETORES,
  temPermissaoGeralAvisos,
  ehLiderAutorizado,
  montarPainelAvisos,
  garantirPainelAvisos,
  handleAvisosInteraction,
  iniciarCronAvisosAgendados,
  processarAvisosAgendados,
  estaAnexandoImagem,
};
