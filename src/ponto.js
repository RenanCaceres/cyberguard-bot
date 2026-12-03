'use strict';
// Sistema de ponto do CyberGuard (v2): painel com botões, tarefas do Notion, logs, resumo (Líderes),
// ranking semanal, ponto automático pela call de voz, ajuste de ponto e importação de saldo (RH).
// Entrada para o index.js: handlePontoInteraction(interaction) -> boolean (tratado) e init(client).

const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, EmbedBuilder, MessageFlags,
  ModalBuilder, StringSelectMenuBuilder, UserSelectMenuBuilder, TextInputBuilder, TextInputStyle,
} = require('discord.js');
const notion = require('./notion');
const pdb = require('./pontoDb');
const db = require('./db');
const { gerarRanking } = require('./rankingRender');
const pontoMetas = require('./pontoMetas');

// Planilha (Google Sheets): opcional. Se src/pontoSheets.js não existir, o ponto funciona sem ela.
let sheets = null;
try {
  sheets = require('./pontoSheets');
} catch (e) {
  console.warn('[ponto] planilha desativada:', e.code === 'MODULE_NOT_FOUND' ? 'src/pontoSheets.js não instalado' : e.message);
}

// Google Drive (upload de comprovantes permanente): opcional
let driveService = null;
try {
  driveService = require('./driveService');
} catch (e) {
  console.warn('[ponto] driveService desativado:', e.message);
}

const EPH = MessageFlags.Ephemeral;
const TZ = 'America/Sao_Paulo';
const POR_PAGINA_SELECT = 25; // limite do Discord para opções de um select
const POR_PAGINA_HIST = 6;
const GRACE_SAIDA_MS = 60_000; // tolerância para queda de conexão na call
const LEMBRETE_REPORTE_HORAS = 3;

const cfg = () => ({
  lideres: process.env.PONTO_ROLE_LIDERES_ID,
  rh: process.env.PONTO_ROLE_RH_ID,
  logs: process.env.PONTO_LOG_CHANNEL_ID,
  ranking: process.env.PONTO_RANKING_CHANNEL_ID,
  canalVoz: process.env.PONTO_VOICE_CHANNEL_ID,
  maxHoras: Number(process.env.PONTO_MAX_HORAS ?? 8), // 0 desativa o fechamento automático
});

// ---------- utilitários ----------
const trunc = (s, n) => {
  s = String(s ?? '');
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};
const unix = (d) => Math.floor(new Date(d).getTime() / 1000);
const ts = (d, f = 'f') => `<t:${unix(d)}:${f}>`; // o Discord mostra no fuso de quem lê
const fmtDur = (seg) => {
  const min = Math.floor(seg / 60); // trunca (igual ao KOv): 46h22min30s -> 46h22
  return `${Math.floor(min / 60)}h${String(min % 60).padStart(2, '0')}`;
};
const segDe = (row) => (new Date(row.fechado_em) - new Date(row.aberto_em)) / 1000;
const fmtDataHora = (d) =>
  new Date(d)
    .toLocaleString('pt-BR', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .replace(',', '');
const fmtHora = (d) =>
  new Date(d).toLocaleTimeString('pt-BR', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const nomeDe = (i) => i.member?.displayName ?? i.user.globalName ?? i.user.username;

async function resolverNomeCompleto(discordId, fallbackUser) {
  try {
    const membro = await db.getMembro(discordId).catch(() => null);
    if (membro && (membro.nome_social || membro.nome)) {
      return (membro.nome_social || membro.nome).trim();
    }

    const legado = await db.getNomeLegado(discordId).catch(() => null);
    if (legado) return legado.trim();
  } catch (err) {
    console.error('[ponto] erro ao resolver nome completo de', discordId, err.message);
  }

  return fallbackUser?.displayName ?? fallbackUser?.globalName ?? fallbackUser?.username ?? fallbackUser?.user?.username ?? 'Membro';
}

const umaLinha = (s) => String(s ?? '').replace(/\s*\n+\s*/g, ' ').trim();
const ICONE_ORIGEM = { voz: '🎙️', importado: '📥', kov: '⏰', manual: '' };

// Em servidor a resposta é efêmera; em DM não existe efêmero.
const efemero = (i, obj) => (i.inGuild() ? { ...obj, flags: EPH } : obj);

// Mensagens efêmeras se apagam sozinhas (evita acumular lixo no canal do ponto).
const expirar = (interaction, ms) => {
  if (!interaction.inGuild()) return;
  const t = setTimeout(() => interaction.deleteReply().catch(() => {}), ms);
  t.unref?.();
};

function temCargo(interaction, roleId) {
  const roles = interaction.member?.roles;
  if (!roleId || !roles) return false;
  return Array.isArray(roles) ? roles.includes(roleId) : roles.cache.has(roleId);
}
const isLider = (i) => temCargo(i, cfg().lideres);
const isRH = (i) => temCargo(i, cfg().rh);
const isGestaoFerias = (i) =>
  isLider(i) || isRH(i) || Boolean(i.memberPermissions?.has?.('Administrator'));

const btn = (id, label, style, emoji) => {
  const b = new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);
  if (emoji) b.setEmoji(emoji);
  return b;
};

async function logar(client, embed) {
  const id = cfg().logs;
  if (!id) return;
  try {
    const canal = await client.channels.fetch(id);
    await canal.send({ embeds: [embed] });
  } catch (e) {
    console.error('[ponto] falha ao enviar log:', e.message);
  }
}

async function enviarDM(client, userId, payload) {
  try {
    const user = await client.users.fetch(userId);
    return await user.send(payload);
  } catch (e) {
    console.error(`[ponto] DM falhou para ${userId}:`, e.message);
    await logar(
      client,
      new EmbedBuilder()
        .setColor(0xe67e22)
        .setTitle('⚠️ Não consegui enviar DM')
        .setDescription(`<@${userId}> está com as DMs fechadas. Peça para usar os botões do painel (**Abrir/Fechar ponto**).`),
    );
    return null;
  }
}

// Espelha o ponto na planilha do Google (best effort; nunca bloqueia o fluxo).
async function sincronizarPlanilha(row) {
  if (!sheets) return;
  try {
    await sheets.upsertPonto(row);
    await pdb.marcarPlanilha(row.id, true);
  } catch (e) {
    console.error('[ponto] planilha:', e.message);
    await pdb.marcarPlanilha(row.id, false).catch(() => {});
  }
}

// ---------- painel ----------
async function enviarPainel(canal) {
  const embed = new EmbedBuilder()
    .setColor(0x1f6feb)
    .setTitle('⏱️ Controle de Ponto — CyberGuard')
    .setDescription(
      'Para abrir ou fechar o seu ponto, clique nos botões abaixo.\n' +
      'Ao **abrir**, você escolhe a tarefa do Notion em que vai trabalhar. ' +
      'Ao **fechar**, informa o progresso e descreve o que fez e o que falta.\n' +
      'Entrar na call de ponto abre o ponto automaticamente; sair da call fecha.\n' +
      'Você também pode ver quem está em serviço e o ranking da semana.',
    );
  const linha1 = new ActionRowBuilder().addComponents(
    btn('ponto:abrir', 'Abrir ponto', ButtonStyle.Success, '🟢'),
    btn('ponto:fechar', 'Fechar ponto', ButtonStyle.Danger, '🔴'),
    btn('ponto:lista', 'Lista', ButtonStyle.Secondary, '📋'),
    btn('ponto:ranking', 'Ranking', ButtonStyle.Secondary, '🏆'),
  );
  const linha2 = new ActionRowBuilder().addComponents(
    btn('ponto:minhas_semanas', 'Minhas Semanas / Metas', ButtonStyle.Primary, '📅'),
    btn('ponto:resumo', 'Resumo (Líderes)', ButtonStyle.Secondary, '📊'),
    btn('ponto:adj_inicio', 'Ajustar ponto (RH)', ButtonStyle.Secondary, '✏️'),
    btn('ponto:ferias_config', 'Férias / Opcional', ButtonStyle.Secondary, '🏖️'),
  );
  await canal.send({ embeds: [embed], components: [linha1, linha2] });
}

// ---------- férias / ponto opcional ----------
async function montarPayloadFerias() {
  const st = await pdb.statusFerias();
  const c = st.config;

  let cor = 0x2ecc71;
  let statusTitulo = '🟢 Modo Normal — Ponto Obrigatório';
  let statusDesc =
    'As metas semanais, o fechamento semanal com cobranças e os lembretes automáticos estão **ativos**.';

  if (st.emFerias) {
    cor = 0x3498db;
    statusTitulo = '🏖️ Período de Férias ATIVO — Ponto Opcional';
    statusDesc =
      'O ponto está **opcional** para todos os integrantes.\n' +
      '• **Lembretes automáticos:** pausados\n' +
      '• **Cobrança de meta semanal / DMs:** pausadas\n' +
      '• **Registro de ponto:** liberado normalmente para quem quiser registrar horas opcionalmente';
  } else if (st.agendado) {
    cor = 0xf1c40f;
    statusTitulo = '📅 Período de Férias Agendado';
    statusDesc =
      'As férias estão programadas para iniciar na data abaixo. Até lá, o ponto segue obrigatório.';
  }

  const periodoTexto = c?.inicio
    ? `${fmtDataBr(c.inicio)} até ${c.fim ? fmtDataBr(c.fim) : 'Indeterminado (até desativar)'}`
    : 'Nenhum período configurado';

  const embed = new EmbedBuilder()
    .setColor(cor)
    .setTitle('🏖️ Configuração de Férias / Ponto Opcional')
    .setDescription(`**Status Atual:** ${statusTitulo}\n\n${statusDesc}`)
    .addFields(
      { name: 'Período Configurado', value: periodoTexto, inline: true },
      { name: 'Motivo / Observação', value: trunc(c?.motivo || '—', 256), inline: true },
    )
    .setFooter({ text: 'Apenas Líderes, RH e Administradores podem alterar esta configuração.' });

  if (c?.atualizadoEm) {
    embed.setTimestamp(new Date(c.atualizadoEm));
  }

  const row = new ActionRowBuilder().addComponents(
    btn('ponto:ferias_modal_btn', 'Definir Período', ButtonStyle.Primary, '📅'),
  );
  if (!st.emFerias) {
    row.addComponents(
      btn('ponto:ferias_ativar_agora', 'Ativar Agora (Indeterminado)', ButtonStyle.Success, '🏖️'),
    );
  }
  if (st.emFerias || st.agendado) {
    row.addComponents(
      btn('ponto:ferias_encerrar', 'Encerrar Férias (Voltar ao Normal)', ButtonStyle.Danger, '✅'),
    );
  }

  return { embeds: [embed], components: [row] };
}

async function renderizarPainelFerias(interaction, atualizar = false) {
  const payload = await montarPayloadFerias();
  if (atualizar) {
    return interaction.update(payload);
  }
  return interaction.reply(efemero(interaction, payload));
}

async function abrirModalFerias(interaction) {
  const atual = await pdb.getFeriasConfig();
  const hojeBr = fmtDataBr(pdb.dataIsoTZ());
  const inicioVal = atual?.ativo && atual?.inicio ? fmtDataBr(atual.inicio) : hojeBr;
  const fimVal = atual?.ativo && atual?.fim ? fmtDataBr(atual.fim) : '';
  const motivoVal = atual?.ativo && atual?.motivo ? atual.motivo : '';

  const modal = new ModalBuilder()
    .setCustomId('ponto:ferias_modal')
    .setTitle('Configurar Período de Férias');

  const inputInicio = new TextInputBuilder()
    .setCustomId('inicio')
    .setLabel('Data de início (DD/MM/AAAA)')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('Ex: 03/12/2026')
    .setValue(inicioVal)
    .setRequired(true);

  const inputFim = new TextInputBuilder()
    .setCustomId('fim')
    .setLabel('Data de término (DD/MM/AAAA — opcional)')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('Deixe vazio para ficar ativo até encerrar')
    .setRequired(false);
  if (fimVal) inputFim.setValue(fimVal);

  const inputMotivo = new TextInputBuilder()
    .setCustomId('motivo')
    .setLabel('Motivo / Observação (opcional)')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('Ex: Recesso de fim de ano')
    .setRequired(false);
  if (motivoVal) inputMotivo.setValue(trunc(motivoVal, 100));

  modal.addComponents(
    new ActionRowBuilder().addComponents(inputInicio),
    new ActionRowBuilder().addComponents(inputFim),
    new ActionRowBuilder().addComponents(inputMotivo),
  );
  return interaction.showModal(modal);
}

async function tratarModalFerias(interaction) {
  const iniRaw = interaction.fields.getTextInputValue('inicio');
  const fimRaw = interaction.fields.getTextInputValue('fim');
  const motivo = interaction.fields.getTextInputValue('motivo')?.trim() || '';

  const iniParsed = parsearDataFinal(iniRaw);
  if (!iniParsed || iniParsed.error) {
    return interaction.reply(
      efemero(interaction, { content: '⚠️ Data de início inválida. Use o formato `DD/MM/AAAA` (ex: `03/12/2026`).' }),
    );
  }

  let fimIso = null;
  if (fimRaw && fimRaw.trim()) {
    const fimParsed = parsearDataFinal(fimRaw);
    if (!fimParsed || fimParsed.error) {
      return interaction.reply(
        efemero(interaction, { content: '⚠️ Data de término inválida. Use `DD/MM/AAAA` ou deixe em branco.' }),
      );
    }
    if (fimParsed.dataIso < iniParsed.dataIso) {
      return interaction.reply(
        efemero(interaction, { content: '⚠️ A data de término não pode ser anterior à data de início.' }),
      );
    }
    fimIso = fimParsed.dataIso;
  }

  await pdb.setFeriasConfig({
    ativo: true,
    inicio: iniParsed.dataIso,
    fim: fimIso,
    motivo,
    atualizadoPor: interaction.user.id,
    atualizadoEm: new Date().toISOString(),
  });

  await logar(
    interaction.client,
    new EmbedBuilder()
      .setColor(0x3498db)
      .setTitle('🏖️ Período de Férias Configurado')
      .addFields(
        { name: 'Configurado por', value: `<@${interaction.user.id}>`, inline: true },
        { name: 'Início', value: fmtDataBr(iniParsed.dataIso), inline: true },
        { name: 'Término', value: fimIso ? fmtDataBr(fimIso) : 'Indeterminado', inline: true },
        { name: 'Motivo', value: trunc(motivo || '—', 256) },
      )
      .setTimestamp(),
  );

  return renderizarPainelFerias(interaction, true);
}

async function ativarFeriasAgora(interaction) {
  const hojeIso = pdb.dataIsoTZ();
  await pdb.setFeriasConfig({
    ativo: true,
    inicio: hojeIso,
    fim: null,
    motivo: 'Período de férias do projeto (ponto opcional)',
    atualizadoPor: interaction.user.id,
    atualizadoEm: new Date().toISOString(),
  });

  await logar(
    interaction.client,
    new EmbedBuilder()
      .setColor(0x3498db)
      .setTitle('🏖️ Modo Férias Ativado (Ponto Opcional)')
      .setDescription(
        `<@${interaction.user.id}> ativou o período de férias a partir de **${fmtDataBr(hojeIso)}** (prazo indeterminado).\n` +
        'Lembretes e cobranças semanais de ponto estão pausados.',
      )
      .setTimestamp(),
  );

  return renderizarPainelFerias(interaction, true);
}

async function encerrarFeriasAgora(interaction) {
  await pdb.encerrarFeriasConfig(interaction.user.id);

  await logar(
    interaction.client,
    new EmbedBuilder()
      .setColor(0x2ecc71)
      .setTitle('✅ Período de Férias Encerrado')
      .setDescription(
        `<@${interaction.user.id}> encerrou o período de férias. O ponto voltou a ser **obrigatório** com lembretes e metas ativos.`,
      )
      .setTimestamp(),
  );

  return renderizarPainelFerias(interaction, true);
}

// ---------- seleção de tarefa ----------
// O value da opção carrega "<id da página>|<progresso atual no Notion>" (cabe nos 100 caracteres).
const valorTarefa = (t) => `${t.id}|${t.progresso ?? ''}`;
const lerValor = (v) => {
  const [id, p] = String(v).split('|');
  return { id, progresso: p === undefined || p === '' ? null : Number(p) };
};

// modo 'm' = fluxo manual (cria o ponto); modo 'v' = ponto vindo da call (só define a tarefa); modo 'adj:<id>' = ajuste pelo RH.
function montarSelecaoTarefas(tarefas, pagina, modo = 'm', conteudo) {
  const totalPag = Math.max(1, Math.ceil(tarefas.length / POR_PAGINA_SELECT));
  pagina = Math.min(Math.max(pagina, 0), totalPag - 1);
  const fatia = tarefas.slice(pagina * POR_PAGINA_SELECT, (pagina + 1) * POR_PAGINA_SELECT);

  const selectCustomId = modo === 'v'
    ? 'ponto:tarefa_voz'
    : (modo.startsWith('adj:') ? `ponto:adj_tarefa:${modo.split(':')[1]}` : 'ponto:tarefa');

  const select = new StringSelectMenuBuilder()
    .setCustomId(selectCustomId)
    .setPlaceholder('Escolha a tarefa')
    .addOptions(
      fatia.map((t) => ({
        label: trunc(t.titulo, 100),
        value: valorTarefa(t),
        description: trunc(
          [t.status ?? 'sem status', t.progresso != null ? `${t.progresso}%` : null, t.responsavel, t.prioridade].filter(Boolean).join(' · '),
          100,
        ),
      })),
    );

  const linhas = [new ActionRowBuilder().addComponents(select)];
  const linhaBotoes = new ActionRowBuilder();
  if (totalPag > 1) {
    linhaBotoes.addComponents(
      btn(`ponto:pag:${modo}:${pagina - 1}`, '◀', ButtonStyle.Secondary).setDisabled(pagina === 0),
      btn('ponto:pag_info', `${pagina + 1}/${totalPag}`, ButtonStyle.Secondary).setDisabled(true),
      btn(`ponto:pag:${modo}:${pagina + 1}`, '▶', ButtonStyle.Secondary).setDisabled(pagina >= totalPag - 1),
    );
  }
  linhaBotoes.addComponents(
    btn(`ponto:nova_tarefa:${modo}`, 'Criar tarefa no Notion', ButtonStyle.Success, '➕'),
  );
  linhas.push(linhaBotoes);

  if (modo.startsWith('adj:')) {
    const pontoId = modo.split(':')[1];
    linhas.push(
      new ActionRowBuilder().addComponents(
        btn(`ponto:adj_manter:${pontoId}`, 'Manter tarefa atual e ajustar horários', ButtonStyle.Primary, '⏱️'),
      ),
    );
  }

  return { content: conteudo ?? `Selecione a tarefa (${tarefas.length} em aberto) ou crie uma nova:`, components: linhas };
}

const tituloEscolhido = (interaction) =>
  interaction.component?.options?.find((o) => o.value === interaction.values[0])?.label ?? 'Tarefa';

// ---------- abrir ponto (manual) ----------
async function ofertarTarefaPendente(interaction, aberto) {
  await interaction.deferReply({ flags: EPH });
  let tarefas;
  try {
    tarefas = await notion.listarTarefasAbertas();
  } catch (e) {
    console.error('[ponto] notion (listar):', e.message);
    await interaction.editReply('❌ Não consegui consultar as tarefas no Notion agora. Tente de novo em instantes.');
    return expirar(interaction, 10_000);
  }
  if (!tarefas.length) {
    const row = new ActionRowBuilder().addComponents(
      btn('ponto:nova_tarefa:v', 'Criar nova tarefa no Notion', ButtonStyle.Success, '➕'),
    );
    await interaction.editReply({
      content: `🎙️ Seu ponto da call (aberto às ${ts(aberto.aberto_em, 't')}) ainda não tem tarefa e não há tarefas em aberto no Notion. Crie uma agora:`,
      components: [row],
    });
    return expirar(interaction, 60_000);
  }
  await interaction.editReply(
    montarSelecaoTarefas(tarefas, 0, 'v', `🎙️ Seu ponto da call (aberto às ${ts(aberto.aberto_em, 't')}) ainda não tem tarefa. Escolha:`),
  );
  return expirar(interaction, 120_000);
}

async function abrirFluxo(interaction) {
  const aberto = await pdb.getAberto(interaction.user.id);
  if (aberto) {
    if (aberto.tarefa_id === pdb.PENDENTE) return ofertarTarefaPendente(interaction, aberto);
    await interaction.reply({
      content: `⚠️ Você já tem um ponto aberto desde ${ts(aberto.aberto_em)} em **${aberto.tarefa_titulo}**. Feche-o antes de abrir outro.`,
      flags: EPH,
    });
    return expirar(interaction, 10_000);
  }
  await interaction.deferReply({ flags: EPH });
  let tarefas;
  try {
    tarefas = await notion.listarTarefasAbertas();
  } catch (e) {
    console.error('[ponto] notion (listar):', e.message);
    await interaction.editReply('❌ Não consegui consultar as tarefas no Notion agora. Tente de novo em instantes.');
    return expirar(interaction, 10_000);
  }
  if (!tarefas.length) {
    const row = new ActionRowBuilder().addComponents(
      btn('ponto:nova_tarefa:m', 'Criar nova tarefa no Notion', ButtonStyle.Success, '➕'),
    );
    await interaction.editReply({
      content: 'Nenhuma tarefa em aberto no Notion. Você pode criar uma agora:',
      components: [row],
    });
    return expirar(interaction, 60_000);
  }
  await interaction.editReply(montarSelecaoTarefas(tarefas, 0, 'm'));
  return expirar(interaction, 120_000); // some sozinho se a pessoa desistir de escolher
}

async function paginaTarefas(interaction, modo, pagina) {
  await interaction.deferUpdate();
  let tarefas;
  try {
    tarefas = await notion.listarTarefasAbertas();
  } catch (e) {
    console.error('[ponto] notion (listar):', e.message);
    return interaction.editReply({ content: '❌ Falha ao consultar o Notion. Tente de novo.', components: [] });
  }

  let conteudo;
  if (modo.startsWith('adj:')) {
    const pontoId = Number(modo.split(':')[1]);
    const p = await pdb.getPorId(pontoId);
    if (p) {
      conteudo =
        `✏️ **Ajustando ponto de <@${p.discord_id}>** (${fmtDataHora(p.aberto_em)} → ${fmtHora(p.fechado_em)} · ${fmtDur(segDe(p))})\n` +
        `📌 **Tarefa atual:** *${trunc(p.tarefa_titulo, 100)}*\n\n` +
        `Escolha a nova tarefa no Notion abaixo ou clique em **Manter tarefa atual** para ajustar apenas os horários:`;
    }
  }

  return interaction.editReply(montarSelecaoTarefas(tarefas, pagina, modo, conteudo));
}

async function escolherTarefa(interaction) {
  const { id: tarefaId, progresso } = lerValor(interaction.values[0]);
  const titulo = tituloEscolhido(interaction);
  const nomeCompleto = await resolverNomeCompleto(interaction.user.id, interaction.member || interaction.user);
  const row = await pdb.abrir({
    discordId: interaction.user.id,
    nome: nomeCompleto,
    usuario: interaction.user.username,
    tarefaId,
    tarefaTitulo: titulo,
    progressoInicial: progresso,
    origem: 'manual',
  });
  if (!row) {
    await interaction.update({ content: '⚠️ Você já tem um ponto aberto.', components: [] });
    return expirar(interaction, 10_000);
  }
  await interaction.update({
    content:
      `🟢 Ponto aberto às ${ts(row.aberto_em, 't')} para **${titulo}**` +
      (progresso != null ? ` (progresso atual: ${progresso}%)` : '') +
      '.\nQuando terminar, clique em **Fechar ponto** abaixo ou no painel.',
    components: [
      new ActionRowBuilder().addComponents(
        btn('ponto:fechar', 'Fechar ponto', ButtonStyle.Danger, '🔴'),
      ),
    ],
  });
  expirar(interaction, 60_000);
  await logar(
    interaction.client,
    new EmbedBuilder()
      .setColor(0x2ecc71)
      .setTitle('🟢 Ponto aberto')
      .addFields(
        { name: 'Membro', value: `<@${row.discord_id}> (${row.nome})`, inline: true },
        { name: 'Tarefa', value: trunc(row.tarefa_titulo, 256), inline: true },
        { name: 'Horário', value: ts(row.aberto_em), inline: true },
      ),
  );
}

// ---------- criar nova tarefa no Notion e vincular ao ponto ----------
function normalizarPrioridade(input) {
  if (!input || !input.trim()) return null;
  const s = input.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
  if (s.includes('alt') || s === '1' || s.includes('urg')) return 'Prioridade alta';
  if (s.includes('min') || s === '4') return 'Prioridade mínima';
  if (s.includes('baix') || s === '3') return 'Baixa prioridade';
  if (s.includes('med') || s === '2' || s.includes('norm')) return 'Prioridade média';
  return null;
}

function parsearDataFinal(str) {
  if (!str || !str.trim()) return null;
  const limpo = str.trim();

  // Formato DD/MM/AAAA ou DD-MM-AAAA
  const matchCompleto = /^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/.exec(limpo);
  if (matchCompleto) {
    const dia = Number(matchCompleto[1]);
    const mes = Number(matchCompleto[2]);
    const ano = Number(matchCompleto[3]);
    if (mes < 1 || mes > 12 || dia < 1 || dia > 31 || ano < 2024 || ano > 2099) return { error: true };
    const d = new Date(ano, mes - 1, dia);
    if (d.getFullYear() !== ano || d.getMonth() !== mes - 1 || d.getDate() !== dia) return { error: true };
    return { dataIso: `${ano}-${String(mes).padStart(2, '0')}-${String(dia).padStart(2, '0')}` };
  }

  // Formato DD/MM ou DD-MM (assume ano atual)
  const matchCurto = /^(\d{1,2})[\/\-](\d{1,2})$/.exec(limpo);
  if (matchCurto) {
    const dia = Number(matchCurto[1]);
    const mes = Number(matchCurto[2]);
    const ano = new Date().getFullYear();
    if (mes < 1 || mes > 12 || dia < 1 || dia > 31) return { error: true };
    const d = new Date(ano, mes - 1, dia);
    if (d.getMonth() !== mes - 1 || d.getDate() !== dia) return { error: true };
    return { dataIso: `${ano}-${String(mes).padStart(2, '0')}-${String(dia).padStart(2, '0')}` };
  }

  // Formato AAAA-MM-DD
  const matchIso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(limpo);
  if (matchIso) {
    const ano = Number(matchIso[1]);
    const mes = Number(matchIso[2]);
    const dia = Number(matchIso[3]);
    if (mes < 1 || mes > 12 || dia < 1 || dia > 31) return { error: true };
    return { dataIso: `${ano}-${String(mes).padStart(2, '0')}-${String(dia).padStart(2, '0')}` };
  }

  return { error: true };
}

const fmtDataBr = (dataIso) => {
  if (!dataIso) return '';
  const partes = String(dataIso).split('-');
  if (partes.length === 3) return `${partes[2]}/${partes[1]}/${partes[0]}`;
  return dataIso;
};

async function resolverMembroNotion(discordId, fallbackUser) {
  let nome = null;
  let email = null;
  let ra = null;

  try {
    const membro = await db.getMembro(discordId).catch(() => null);
    if (membro) {
      nome = (membro.nome_social || membro.nome)?.trim() || null;
      email = membro.email_notion?.trim() || membro.email?.trim() || null;
      ra = membro.ra?.trim() || null;
    }

    if (!nome || !email) {
      const { rows: legado } = await db.pool.query('SELECT nome, ra FROM cadastro_legado WHERE discord_id = $1', [discordId]).catch(() => ({ rows: [] }));
      if (legado && legado[0]) {
        if (!nome && legado[0].nome) nome = legado[0].nome.trim();
        if (!ra && legado[0].ra) ra = legado[0].ra.trim();
      }
    }

    if (!email) {
      try {
        const { buscarPaginaMembro } = require('./notionMembros');
        const pag = await buscarPaginaMembro(discordId, ra, nome);
        if (pag) {
          const em = pag.properties?.['E-mail']?.email;
          if (em) email = em.trim();
          if (!nome) {
            const nm = pag.properties?.Nome?.title?.[0]?.plain_text;
            if (nm) nome = nm.trim();
          }
        }
      } catch {}
    }
  } catch (err) {
    console.error('[ponto] erro ao resolver info do membro:', err.message);
  }

  const fallbackNome = fallbackUser?.displayName ?? fallbackUser?.globalName ?? fallbackUser?.username ?? fallbackUser?.user?.username ?? 'Membro';
  const nomeFinal = nome || fallbackNome;

  let notionUser = null;
  try {
    notionUser = await notion.buscarUsuarioNotion({
      email,
      nome: nomeFinal,
      username: fallbackUser?.username ?? fallbackUser?.user?.username,
    });
  } catch (err) {
    console.warn('[ponto] erro ao buscar usuário no Notion:', err.message);
  }

  return {
    nome: nomeFinal,
    email,
    notionUserId: notionUser?.id || null,
    notionUserName: notionUser?.name || null,
  };
}

function modalCriarTarefa(modo = 'm') {
  return new ModalBuilder()
    .setCustomId(`ponto:modal_nova_tarefa:${modo}`)
    .setTitle('Criar Tarefa no Notion')
    .addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('titulo')
          .setLabel('Título da task')
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setPlaceholder('Ex.: Implementar tela de login / Documentar API')
          .setMaxLength(150),
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('prioridade')
          .setLabel('Prioridade (Alta, Média, Baixa, Mínima)')
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setPlaceholder('Alta, Média, Baixa ou Mínima')
          .setMaxLength(30),
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('data_final')
          .setLabel('Data final (opcional)')
          .setStyle(TextInputStyle.Short)
          .setRequired(false)
          .setPlaceholder('dd/mm/aaaa (ex.: 30/10/2026)')
          .setMaxLength(10),
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('progresso')
          .setLabel('Progresso inicial (%) (opcional, padrão 0)')
          .setStyle(TextInputStyle.Short)
          .setRequired(false)
          .setPlaceholder('0')
          .setMaxLength(3),
      ),
    );
}

async function tratarNovaTarefaModal(interaction, modo = 'm') {
  const titulo = interaction.fields.getTextInputValue('titulo')?.trim();
  const prioridadeBruta = interaction.fields.getTextInputValue('prioridade')?.trim();
  const dataFinalBruta = interaction.fields.getTextInputValue('data_final')?.trim();
  const progBruto = interaction.fields.getTextInputValue('progresso')?.trim();

  if (!titulo) {
    await interaction.reply({ content: '⚠️ O título da task não pode ser vazio.', flags: EPH });
    return expirar(interaction, 10_000);
  }

  const prioridade = normalizarPrioridade(prioridadeBruta);
  if (!prioridade) {
    await interaction.reply({
      content: `⚠️ Prioridade inválida ("${trunc(prioridadeBruta, 20)}"). Escolha entre: **Alta**, **Média**, **Baixa** ou **Mínima**.`,
      flags: EPH,
    });
    return expirar(interaction, 15_000);
  }

  const parseData = parsearDataFinal(dataFinalBruta);
  if (parseData?.error) {
    await interaction.reply({
      content: `⚠️ Data final inválida ("${trunc(dataFinalBruta, 20)}"). Use o formato **dd/mm/aaaa** (ex.: 30/10/2026) ou deixe em branco.`,
      flags: EPH,
    });
    return expirar(interaction, 15_000);
  }
  const dataFinalIso = parseData?.dataIso || null;

  let progresso = 0;
  if (progBruto) {
    const num = Number(progBruto.replace('%', ''));
    if (!isNaN(num) && num >= 0 && num <= 100) progresso = Math.round(num);
  }

  await interaction.deferReply({ flags: EPH });

  // 1. Responsável: preenchimento automático pelo Discord/Notion
  const membroInfo = await resolverMembroNotion(interaction.user.id, interaction.member || interaction.user);

  // 2. Data de início: preenchimento automático (hoje no fuso de Brasília)
  const dataInicioIso = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());

  let tarefa;
  try {
    tarefa = await notion.criarTarefa({
      titulo,
      responsavelNome: membroInfo.nome,
      responsavelUserId: membroInfo.notionUserId,
      prioridade,
      dataInicio: dataInicioIso,
      dataFinal: dataFinalIso,
      progresso,
    });
  } catch (err) {
    console.error('[ponto] erro ao criar tarefa no Notion:', err);
    await interaction.editReply('❌ Falha ao criar a tarefa no Notion. Tente novamente em instantes.');
    return expirar(interaction, 12_000);
  }

  const infoAdicional = [
    `📌 **Prioridade:** ${tarefa.prioridade}`,
    `📅 **Início:** ${fmtDataBr(tarefa.dataInicio)}`,
    tarefa.dataFinal ? `🏁 **Data final:** ${fmtDataBr(tarefa.dataFinal)}` : null,
    membroInfo.notionUserName ? `👤 **Responsável:** ${membroInfo.notionUserName}` : null,
  ].filter(Boolean).join(' · ');

  if (modo === 'v') {
    const userId = interaction.user.id;
    const dados = { tarefaId: tarefa.id, tarefaTitulo: tarefa.titulo, progressoInicial: tarefa.progresso };

    const aberto = await pdb.getAberto(userId);
    if (aberto && aberto.tarefa_id === pdb.PENDENTE) {
      await pdb.definirTarefa(aberto.id, dados);
      await interaction.editReply({
        content:
          `✅ Nova tarefa **${tarefa.titulo}** criada no Notion e vinculada ao seu ponto de voz!\n` +
          `${infoAdicional}\n` +
          `Seu tempo está contando desde ${ts(aberto.aberto_em, 't')}.\n` +
          `Quando terminar, clique em **Fechar ponto** abaixo ou no painel.`,
        components: [
          new ActionRowBuilder().addComponents(
            btn('ponto:fechar', 'Fechar ponto', ButtonStyle.Danger, '🔴'),
          ),
        ],
      });
      return expirar(interaction, 60_000);
    }
    const pend = await pdb.getPendenteReporte(userId);
    if (pend && pend.tarefa_id === pdb.PENDENTE) {
      await pdb.definirTarefa(pend.id, dados);
      return interaction.editReply({
        content: `✅ Nova tarefa **${tarefa.titulo}** criada no Notion!\n${infoAdicional}\nAgora reporte o progresso desta sessão:`,
        components: [new ActionRowBuilder().addComponents(btn(`ponto:reportar:${pend.id}`, 'Reportar progresso', ButtonStyle.Primary, '📝'))],
      });
    }
    await interaction.editReply(`✅ Tarefa **${tarefa.titulo}** criada no Notion.\n${infoAdicional}`);
    return expirar(interaction, 10_000);
  }

  if (modo.startsWith('adj:')) {
    const pontoId = Number(modo.split(':')[1]);
    const p = await pdb.getPorId(pontoId);
    if (!p) {
      await interaction.editReply('❌ Ponto original não encontrado.');
      return expirar(interaction, 10_000);
    }
    ajustesEmAndamento.set(`${interaction.user.id}:${pontoId}`, {
      tarefaId: tarefa.id,
      tarefaTitulo: tarefa.titulo,
      expira: Date.now() + 10 * 60 * 1000,
    });
    return interaction.editReply({
      content:
        `✅ Nova tarefa **${tarefa.titulo}** criada no Notion e vinculada ao ajuste!\n` +
        `${infoAdicional}\n\n` +
        `Clique no botão abaixo para definir os horários de abertura e fechamento:`,
      components: [
        new ActionRowBuilder().addComponents(
          btn(`ponto:adj_manter:${pontoId}`, 'Definir horários do ponto', ButtonStyle.Success, '⏱️'),
        ),
      ],
    });
  }

  // modo manual 'm'
  const row = await pdb.abrir({
    discordId: interaction.user.id,
    nome: membroInfo.nome,
    usuario: interaction.user.username,
    tarefaId: tarefa.id,
    tarefaTitulo: tarefa.titulo,
    progressoInicial: tarefa.progresso,
    origem: 'manual',
  });

  if (!row) {
    await interaction.editReply(`✅ Tarefa **${tarefa.titulo}** criada no Notion, mas você já possui um ponto aberto.`);
    return expirar(interaction, 12_000);
  }

  await interaction.editReply({
    content:
      `🟢 Tarefa criada no Notion e ponto aberto às ${ts(row.aberto_em, 't')} para **${tarefa.titulo}**\n` +
      `${infoAdicional}` +
      (tarefa.progresso > 0 ? ` · 📊 **Progresso:** ${tarefa.progresso}%` : '') +
      '.\nQuando terminar, clique em **Fechar ponto** abaixo ou no painel.',
    components: [
      new ActionRowBuilder().addComponents(
        btn('ponto:fechar', 'Fechar ponto', ButtonStyle.Danger, '🔴'),
      ),
    ],
  });
  expirar(interaction, 60_000);

  await logar(
    interaction.client,
    new EmbedBuilder()
      .setColor(0x2ecc71)
      .setTitle('🟢 Ponto aberto (Nova tarefa no Notion)')
      .addFields(
        { name: 'Membro', value: `<@${row.discord_id}> (${row.nome})`, inline: true },
        { name: 'Tarefa', value: trunc(row.tarefa_titulo, 256), inline: true },
        { name: 'Prioridade', value: tarefa.prioridade, inline: true },
        { name: 'Data de início', value: fmtDataBr(tarefa.dataInicio), inline: true },
        { name: 'Data final', value: tarefa.dataFinal ? fmtDataBr(tarefa.dataFinal) : 'Não definida', inline: true },
        { name: 'Responsável Notion', value: membroInfo.notionUserName || (membroInfo.notionUserId ? 'Vinculado' : 'Não vinculado'), inline: true },
        { name: 'Horário', value: ts(row.aberto_em), inline: true },
      ),
  );
}

// ---------- reporte de progresso (fechar manual e reporte pós-call) ----------
function modalReporte(customId, titulo, progressoPrefill) {
  const campo = (id, label, estilo, obrigatorio, placeholder, max, valor) => {
    const t = new TextInputBuilder()
      .setCustomId(id).setLabel(label).setStyle(estilo)
      .setRequired(obrigatorio).setPlaceholder(placeholder).setMaxLength(max);
    if (valor != null) t.setValue(String(valor));
    return new ActionRowBuilder().addComponents(t);
  };
  return new ModalBuilder()
    .setCustomId(customId)
    .setTitle(titulo)
    .addComponents(
      campo('progresso', 'Progresso da tarefa (0 a 100)', TextInputStyle.Short, true, 'Ex.: 60', 4, progressoPrefill),
      campo('feito', 'O que você fez', TextInputStyle.Paragraph, true, 'Resumo breve do que foi feito', 800),
      campo('falta', 'O que falta (obrigatório se < 100%)', TextInputStyle.Paragraph, false, 'O que ainda precisa ser feito', 800),
    );
}

// Lê e valida os 3 campos. Em caso de erro responde ao usuário e retorna null.
async function lerCamposReporte(interaction) {
  const bruto = interaction.fields.getTextInputValue('progresso').replace('%', '').trim();
  const feito = interaction.fields.getTextInputValue('feito').trim();
  const falta = interaction.fields.getTextInputValue('falta').trim();
  const progresso = /^\d{1,3}$/.test(bruto) ? Number(bruto) : NaN;

  const devolver = async (motivo) => {
    await interaction.reply(
      efemero(interaction, {
        content: `⚠️ ${motivo}\nNada foi registrado ainda. Seu texto, pra copiar:\n\`\`\`\n${trunc(feito, 700)}\n---\n${trunc(falta, 700)}\n\`\`\``,
      }),
    );
    expirar(interaction, 60_000);
    return null;
  };
  if (!(progresso >= 0 && progresso <= 100)) return devolver(`Progresso inválido ("${trunc(bruto, 10)}"). Use um número de 0 a 100.`);
  if (progresso < 100 && !falta) return devolver('Com progresso abaixo de 100%, descreva o que falta.');
  return { progresso, feito, falta };
}

// Notion + planilha + log do fechamento/reporte. Retorna { notionOk, seg }.
async function finalizarSessao(client, row, { progresso, feito, falta }, titulo) {
  const seg = segDe(row);
  let notionOk = true;
  if (row.tarefa_id !== pdb.PENDENTE) {
    try {
      await notion.atualizarTarefa(row.tarefa_id, progresso);
    } catch (e) {
      notionOk = false;
      console.error('[ponto] notion (atualizar):', e.message);
    }
    try {
      await notion.comentar(
        row.tarefa_id,
        `⏱ Ponto de ${row.nome} (@${row.usuario})${row.origem === 'voz' ? ' [call de voz]' : ''} — ${fmtDur(seg)} — progresso: ${progresso}%\n` +
        `O que foi feito: ${feito}\nO que falta: ${falta || '—'}`,
      );
    } catch (e) {
      notionOk = false;
      console.error('[ponto] notion (comentar):', e.message);
    }
  }
  await pdb.marcarNotion(row.id, notionOk);
  await sincronizarPlanilha({ ...row, progresso, feito, falta });
  await logar(
    client,
    new EmbedBuilder()
      .setColor(0xe74c3c)
      .setTitle(titulo)
      .addFields(
        { name: 'Membro', value: `<@${row.discord_id}> (${row.nome})`, inline: true },
        { name: 'Tarefa', value: trunc(row.tarefa_titulo, 256), inline: true },
        { name: 'Duração', value: fmtDur(seg), inline: true },
        { name: 'Progresso', value: `${progresso}%`, inline: true },
        { name: 'Origem', value: `${ICONE_ORIGEM[row.origem] ?? ''} ${row.origem}`.trim(), inline: true },
        { name: 'Notion', value: notionOk ? 'sincronizado' : '⚠️ falhou', inline: true },
        { name: 'O que fez', value: trunc(feito, 1024) },
        { name: 'O que falta', value: trunc(falta || '—', 1024) },
      ),
  );
  return { notionOk, seg };
}

// ---------- fechar ponto (manual) ----------
async function fecharFluxo(interaction) {
  const aberto = await pdb.getAberto(interaction.user.id);
  if (!aberto) {
    await interaction.reply({ content: '⚠️ Você não tem ponto aberto.', flags: EPH });
    return expirar(interaction, 10_000);
  }
  if (aberto.tarefa_id === pdb.PENDENTE) return ofertarTarefaPendente(interaction, aberto); // escolhe a tarefa antes de fechar
  return interaction.showModal(modalReporte('ponto:fechar_modal', 'Fechar ponto', aberto.progresso_inicial));
}

// ---------- coleta de comprovantes (fotos / documentos) pós-fechamento ----------
async function iniciarColetaComprovantes(interaction, row, dados) {
  // Se a tarefa for PENDENTE ou importada, não anexa no Notion
  if (!row.tarefa_id || row.tarefa_id === pdb.PENDENTE || row.tarefa_id === 'importado') {
    return null;
  }

  const userId = interaction.user.id;
  let canalEnvio = null;
  let threadCriada = null;

  // 1. Tenta criar thread privada no canal da interação (se estiver em servidor)
  // Por conformidade com a LGPD (Privacy by Design), nunca recorre a thread pública;
  // caso o servidor não suporte PrivateThread, usa diretamente a DM privada abaixo.
  if (interaction.inGuild() && interaction.channel?.threads) {
    try {
      threadCriada = await interaction.channel.threads.create({
        name: `📎-comprovante-${interaction.user.username}`.slice(0, 50),
        autoArchiveDuration: 60,
        type: ChannelType.PrivateThread,
        reason: 'Upload de comprovantes de entrega do ponto',
      });
      if (threadCriada) {
        await threadCriada.members.add(userId).catch(() => {});
        canalEnvio = threadCriada;
      }
    } catch (err) {
      console.warn('[ponto] falha ao criar thread privada, usando DM privada:', err.message);
    }
  }

  // 2. Fallback para DM se não foi possível criar thread no servidor
  if (!canalEnvio) {
    try {
      canalEnvio = await interaction.user.createDM();
    } catch (errDM) {
      console.warn('[ponto] falha ao abrir DM para anexos:', errDM.message);
      return null;
    }
  }

  const btnSemAnexos = new ActionRowBuilder().addComponents(
    btn(`ponto:sem_anexos:${row.id}`, 'Concluir sem anexos', ButtonStyle.Secondary, '✅'),
  );

  let msgPrompt;
  try {
    msgPrompt = await canalEnvio.send({
      content:
        `📎 <@${userId}> **Deseja anexar comprovantes?**\n` +
        `Arraste suas imagens (prints) ou documentos (PDF/DOCX) aqui para registrar na tarefa **${row.tarefa_titulo}**, ou clique no botão abaixo para concluir sem anexos.\n` +
        `*(Envie em até 2 minutos)*`,
      components: [btnSemAnexos],
    });
  } catch (errSend) {
    console.error('[ponto] erro ao enviar prompt de anexos:', errSend.message);
    if (threadCriada) threadCriada.delete().catch(() => {});
    return null;
  }

  let finalizado = false;

  const encerrar = async () => {
    if (threadCriada) {
      setTimeout(() => {
        threadCriada.delete().catch(() => {});
      }, 5000);
    }
  };

  // Coletor de mensagens com anexos
  const msgCollector = canalEnvio.createMessageCollector({
    filter: (m) => m.author.id === userId && m.attachments.size > 0,
    time: 120_000,
    max: 1,
  });

  // Coletor de clique no botão "Concluir sem anexos"
  const btnCollector = msgPrompt.createMessageComponentCollector({
    filter: (i) => i.user.id === userId && i.customId === `ponto:sem_anexos:${row.id}`,
    time: 120_000,
    max: 1,
  });

  btnCollector.on('collect', async (i) => {
    if (finalizado) return;
    finalizado = true;
    msgCollector.stop('botao');
    try {
      await i.update({
        content: '✅ **Ponto finalizado sem anexos adicionais.**',
        components: [],
      });
    } catch {}
    await encerrar();
  });

  msgCollector.on('collect', async (msg) => {
    if (finalizado) return;
    finalizado = true;
    btnCollector.stop('anexo');

    const rawAttachments = Array.from(msg.attachments.values());

    try {
      await msgPrompt.edit({
        content: `⏳ Baixando e salvando **${rawAttachments.length}** comprovante(s) no Notion e Google Drive...`,
        components: [],
      }).catch(() => {});

      const anexosProcessados = [];
      for (const att of rawAttachments) {
        let buffer = null;
        try {
          const resp = await fetch(att.url, { signal: AbortSignal.timeout(30000) });
          if (resp.ok) {
            buffer = Buffer.from(await resp.arrayBuffer());
          }
        } catch (errDl) {
          console.warn(`[ponto] falha ao baixar anexo ${att.name} do Discord:`, errDl.message);
        }

        let driveRes = null;
        if (buffer && driveService?.fazerUploadComprovante) {
          try {
            driveRes = await driveService.fazerUploadComprovante({
              buffer,
              nomeArquivo: att.name,
              mimeType: att.contentType || 'application/octet-stream',
            });
          } catch (errDrive) {
            console.warn(`[ponto] falha no upload para Drive (${att.name}):`, errDrive.message);
          }
        }

        let notionUpload = null;
        if (buffer && notion?.fazerUploadArquivoNotion) {
          try {
            notionUpload = await notion.fazerUploadArquivoNotion({
              buffer,
              nomeArquivo: att.name,
              mimeType: att.contentType || 'application/octet-stream',
            });
          } catch (errNotion) {
            console.warn(`[ponto] falha no upload nativo para Notion (${att.name}):`, errNotion.message);
          }
        }

        const driveUrl = driveRes?.webViewLink || null;
        // Prioriza a URL permanente do Google Drive para armazenamento seguro
        const urlFinal = driveUrl || att.url;

        anexosProcessados.push({
          name: att.name,
          contentType: att.contentType,
          size: att.size,
          notionFileId: notionUpload?.id || null,
          driveUrl,
          driveId: driveRes?.id || null,
          discordUrl: att.url,
          url: urlFinal,
        });
      }

      // 1. Notion: propriedade "Arquivos e mídia", corpo da página e comentário
      await notion.anexarArquivosNaTarefa(row.tarefa_id, anexosProcessados, { usuarioNome: row.nome });

      // 2. Salva no banco de dados (pontos) com links permanentes
      await pdb.salvarAnexos(row.id, anexosProcessados);

      // 3. Atualiza na planilha (Google Sheets) com links permanentes
      const linksStr = anexosProcessados.map((a) => a.url).join(' | ');
      await sincronizarPlanilha({
        ...row,
        link_entrega: linksStr,
        anexos: anexosProcessados,
        progresso: dados.progresso,
        feito: dados.feito,
        falta: dados.falta,
      });

      // 4. Log no canal de logs do Discord
      const embedLog = new EmbedBuilder()
        .setColor(0x3498db)
        .setTitle('📎 Comprovante(s) de entrega anexado(s)')
        .addFields(
          { name: 'Membro', value: `<@${row.discord_id}> (${row.nome})`, inline: true },
          { name: 'Tarefa', value: trunc(row.tarefa_titulo, 256), inline: true },
          { name: 'Total de anexos', value: `${anexosProcessados.length}`, inline: true },
          {
            name: 'Arquivos',
            value: trunc(
              anexosProcessados.map((a, idx) => `${idx + 1}. [${trunc(a.name, 45)}](${a.url})`).join('\n'),
              1024,
            ),
          },
        )
        .setFooter({ text: 'CyberGuard • Hospedado no Notion e no Google Drive' });

      const primeiraImg = rawAttachments.find(
        (a) => a.contentType?.startsWith('image/') || /\.(png|jpe?g|gif|webp)$/i.test(a.name)
      );
      if (primeiraImg) {
        embedLog.setImage(primeiraImg.url);
      }

      await logar(interaction.client, embedLog);

      await msgPrompt.edit({
        content:
          `✅ **${anexosProcessados.length} comprovante(s) anexado(s) com sucesso no Notion e Google Drive!**\n` +
          anexosProcessados.map((a) => `• 📄 **${a.name}**${a.driveUrl ? ` ([Abrir no Drive](${a.driveUrl}))` : ''}`).join('\n') +
          `\n\n*Esta janela será encerrada em instantes.*`,
        components: [],
      }).catch(() => {});
    } catch (err) {
      console.error('[ponto] erro ao processar anexos:', err);
      await msgPrompt.edit({
        content: `⚠️ Ocorreu um erro ao salvar os anexos no Notion, mas suas horas permanecem salvas.`,
        components: [],
      }).catch(() => {});
    }

    await encerrar();
  });

  msgCollector.on('end', async (_, reason) => {
    if (!finalizado && reason === 'time') {
      try {
        await msgPrompt.edit({
          content: '⏱️ Tempo para anexar comprovantes expirado. Ponto finalizado.',
          components: [],
        });
      } catch {}
      await encerrar();
    }
  });

  return threadCriada;
}

async function fecharModal(interaction) {
  const dados = await lerCamposReporte(interaction);
  if (!dados) return;
  await interaction.deferReply(efemero(interaction, {}));
  const row = await pdb.fechar(interaction.user.id, dados);
  if (!row) {
    await interaction.editReply('⚠️ Nenhum ponto aberto (ele pode ter sido encerrado automaticamente).');
    return expirar(interaction, 10_000);
  }
  if (!interaction.inGuild() && interaction.message?.editable) {
    await interaction.message.edit({ components: [] }).catch(() => {});
  }
  const { notionOk, seg } = await finalizarSessao(interaction.client, row, dados, '🔴 Ponto fechado');
  const destino = dados.progresso >= 100 ? '**Concluída** ✅' : `**Em andamento** (${dados.progresso}%)`;

  const threadCriada = await iniciarColetaComprovantes(interaction, row, dados);
  const avisoThread = threadCriada
    ? `\n📎 **Comprovantes:** Acesse a thread <#${threadCriada.id}> para anexar prints/documentos ou concluir.`
    : (interaction.inGuild() ? '\n📎 **Comprovantes:** Verifique sua DM para anexar prints/documentos ou concluir.' : '');

  await interaction.editReply(
    `🔴 Ponto fechado. Duração: **${fmtDur(seg)}** em **${row.tarefa_titulo}** → ${destino}` +
    (notionOk ? '' : '\n⚠️ Suas horas foram salvas, mas não consegui atualizar o Notion. Avise um Líder.') +
    avisoThread,
  );
  expirar(interaction, notionOk ? 30_000 : 60_000);
}

// ---------- ponto automático pela call de voz ----------
const saidasPendentes = new Map(); // discordId -> timer da tolerância de saída

async function abrirPorEntrada(client, member) {
  const nomeCompleto = await resolverNomeCompleto(member.id, member);
  const row = await pdb.abrir({
    discordId: member.id,
    nome: nomeCompleto,
    usuario: member.user.username,
    tarefaId: pdb.PENDENTE,
    tarefaTitulo: '(aguardando escolha da tarefa)',
    origem: 'voz',
  });
  if (!row) return;
  await logar(
    client,
    new EmbedBuilder()
      .setColor(0x2ecc71)
      .setTitle('🟢 Ponto aberto (entrou na call)')
      .addFields(
        { name: 'Membro', value: `<@${row.discord_id}> (${row.nome})`, inline: true },
        { name: 'Horário', value: ts(row.aberto_em), inline: true },
      ),
  );
  let tarefas = [];
  try {
    tarefas = await notion.listarTarefasAbertas();
  } catch (e) {
    console.error('[ponto] notion (listar):', e.message);
  }
  const intro = `🎙️ Você entrou na call e seu ponto foi **aberto às ${ts(row.aberto_em, 't')}**.\nEm qual tarefa você vai trabalhar?`;
  await enviarDM(
    client,
    member.id,
    tarefas.length
      ? montarSelecaoTarefas(tarefas, 0, 'v', intro)
      : { content: `🎙️ Seu ponto foi aberto às ${ts(row.aberto_em, 't')}, mas não consegui carregar as tarefas. Clique em **Abrir ponto** no painel para escolher a tarefa.` },
  );
}

// DM de reporte: pede a tarefa (se ainda pendente) ou o botão de reportar progresso.
async function dmReporte(client, row, intro) {
  if (row.tarefa_id === pdb.PENDENTE) {
    let tarefas = [];
    try {
      tarefas = await notion.listarTarefasAbertas();
    } catch (e) {
      console.error('[ponto] notion (listar):', e.message);
    }
    if (tarefas.length) {
      return enviarDM(client, row.discord_id, montarSelecaoTarefas(tarefas, 0, 'v', `${intro}\nEm qual tarefa você trabalhou?`));
    }
    return enviarDM(client, row.discord_id, { content: `${intro}\nNão consegui carregar as tarefas agora; fale com um Líder para registrar o progresso.` });
  }
  return enviarDM(client, row.discord_id, {
    content: `${intro}\nReporte o progresso de **${row.tarefa_titulo}**:`,
    components: [new ActionRowBuilder().addComponents(btn(`ponto:reportar:${row.id}`, 'Reportar progresso', ButtonStyle.Primary, '📝'))],
  });
}

async function fecharPorSaida(client, userId, saiuEm) {
  saidasPendentes.delete(userId);
  const row = await pdb.fecharPorSaida(userId, saiuEm);
  if (!row) return;
  const seg = segDe(row);
  await logar(
    client,
    new EmbedBuilder()
      .setColor(0xe74c3c)
      .setTitle('🔴 Ponto fechado (saiu da call)')
      .addFields(
        { name: 'Membro', value: `<@${row.discord_id}> (${row.nome})`, inline: true },
        { name: 'Tarefa', value: trunc(row.tarefa_titulo, 256), inline: true },
        { name: 'Duração', value: fmtDur(seg), inline: true },
        { name: 'Progresso', value: 'aguardando reporte', inline: true },
      ),
  );
  await sincronizarPlanilha(row);
  await dmReporte(client, row, `🔴 Você saiu da call. Sessão de **${fmtDur(seg)}**.`);
}

async function aoMudarVoz(client, antigo, novo) {
  const alvo = cfg().canalVoz;
  if (!alvo) return;
  const member = novo.member ?? antigo.member;
  if (!member || member.user?.bot) return;
  const id = member.id;
  const entrou = novo.channelId === alvo && antigo.channelId !== alvo;
  const saiu = antigo.channelId === alvo && novo.channelId !== alvo;

  if (entrou) {
    const timer = saidasPendentes.get(id);
    if (timer) { // voltou dentro da tolerância: segue o mesmo ponto
      clearTimeout(timer);
      saidasPendentes.delete(id);
      return;
    }
    if (await pdb.getAberto(id)) return; // já tem ponto (manual ou da call)
    return abrirPorEntrada(client, member);
  }
  if (saiu) {
    const aberto = await pdb.getAberto(id);
    if (!aberto || aberto.origem !== 'voz') return; // ponto manual não fecha por sair da call
    const saiuEm = new Date();
    const t = setTimeout(() => fecharPorSaida(client, id, saiuEm).catch((e) => console.error('[ponto] saída:', e)), GRACE_SAIDA_MS);
    t.unref?.();
    saidasPendentes.set(id, t);
  }
}

// Ao subir o bot: ajusta pontos da call que ficaram dessincronizados enquanto ele estava fora.
async function reconciliarVoz(client) {
  const alvo = cfg().canalVoz;
  if (!alvo) return;
  const inicio = new Date(); // só fecha pontos abertos antes do bot subir (não corre contra eventos novos)
  const canal = await client.channels.fetch(alvo).catch(() => null);
  if (!canal?.isVoiceBased?.()) return;
  const presentes = new Set([...canal.members.values()].filter((m) => !m.user.bot).map((m) => m.id));
  for (const p of await pdb.listarAbertos()) {
    if (p.origem === 'voz' && !presentes.has(p.discord_id) && new Date(p.aberto_em) < inicio) {
      await fecharPorSaida(client, p.discord_id, inicio);
    }
  }
  for (const m of canal.members.values()) {
    if (m.user.bot || (await pdb.getAberto(m.id))) continue;
    await abrirPorEntrada(client, m);
  }
}

// Escolha de tarefa pelo select "voz": define a tarefa do ponto aberto, ou da sessão já fechada sem reporte.
async function escolherTarefaVoz(interaction) {
  const { id: tarefaId, progresso } = lerValor(interaction.values[0]);
  const titulo = tituloEscolhido(interaction);
  const userId = interaction.user.id;
  const dados = { tarefaId, tarefaTitulo: titulo, progressoInicial: progresso };

  const aberto = await pdb.getAberto(userId);
  if (aberto && aberto.tarefa_id === pdb.PENDENTE) {
    await pdb.definirTarefa(aberto.id, dados);
    await interaction.update({
      content:
        `✅ Tarefa definida: **${titulo}**` +
        (progresso != null ? ` (progresso atual: ${progresso}%)` : '') +
        `.\nSeu tempo está contando desde ${ts(aberto.aberto_em, 't')}.\n` +
        `Quando terminar, clique em **Fechar ponto** abaixo ou no painel.`,
      components: [
        new ActionRowBuilder().addComponents(
          btn('ponto:fechar', 'Fechar ponto', ButtonStyle.Danger, '🔴'),
        ),
      ],
    });
    return expirar(interaction, 60_000);
  }
  const pend = await pdb.getPendenteReporte(userId);
  if (pend && pend.tarefa_id === pdb.PENDENTE) {
    await pdb.definirTarefa(pend.id, dados);
    return interaction.update({
      content: `✅ Tarefa: **${titulo}**. Agora reporte o progresso desta sessão:`,
      components: [new ActionRowBuilder().addComponents(btn(`ponto:reportar:${pend.id}`, 'Reportar progresso', ButtonStyle.Primary, '📝'))],
    });
  }
  await interaction.update({ content: 'Não há nenhum ponto aguardando tarefa.', components: [] });
  return expirar(interaction, 10_000);
}

async function abrirModalReporte(interaction, pontoId) {
  const p = await pdb.getPorId(pontoId);
  const jaReportado = p && p.reportado && p.progresso != null;
  if (!p || p.discord_id !== interaction.user.id || jaReportado) {
    await interaction.update({ content: 'Esse ponto já foi reportado (ou não é seu).', components: [] });
    return expirar(interaction, 10_000);
  }
  return interaction.showModal(modalReporte(`ponto:rep_modal:${p.id}`, 'Reportar progresso', p.progresso_inicial));
}

async function reporteModal(interaction, pontoId) {
  const dados = await lerCamposReporte(interaction);
  if (!dados) return;
  if (interaction.isFromMessage?.()) await interaction.deferUpdate();
  else await interaction.deferReply(efemero(interaction, {}));
  const row = await pdb.registrarReporte(pontoId, interaction.user.id, dados);
  if (!row) return interaction.editReply({ content: 'Esse ponto já foi reportado (ou não é seu).', components: [] });
  const { notionOk, seg } = await finalizarSessao(interaction.client, row, dados, '📝 Progresso reportado (call)');
  const destino = dados.progresso >= 100 ? '**Concluída** ✅' : `**Em andamento** (${dados.progresso}%)`;

  const threadCriada = await iniciarColetaComprovantes(interaction, row, dados);
  const avisoThread = threadCriada
    ? `\n📎 **Comprovantes:** Acesse a thread <#${threadCriada.id}> para anexar prints/documentos ou concluir.`
    : (interaction.inGuild() ? '\n📎 **Comprovantes:** Verifique sua DM para anexar prints/documentos ou concluir.' : '');

  return interaction.editReply({
    content:
      `📝 Registrado: **${fmtDur(seg)}** em **${row.tarefa_titulo}** → ${destino}` +
      (notionOk ? '' : '\n⚠️ Suas horas foram salvas, mas não consegui atualizar o Notion. Avise um Líder.') +
      avisoThread,
    components: [],
  });
}

// ---------- lista / ranking ----------
async function lista(interaction) {
  const abertos = await pdb.listarAbertos();
  const desc = abertos.length
    ? abertos
        .map((p) => `🟢 ${ICONE_ORIGEM[p.origem] ?? ''} **${p.nome}** — ${trunc(p.tarefa_titulo, 80)}\n⠀desde ${ts(p.aberto_em, 't')} (${ts(p.aberto_em, 'R')})`)
        .join('\n')
    : 'Ninguém em serviço agora.';
  const embed = new EmbedBuilder().setColor(0x2ecc71).setTitle('📋 Em serviço agora').setDescription(trunc(desc, 4000));
  await interaction.reply({ embeds: [embed], flags: EPH });
  return expirar(interaction, 60_000);
}

// Ranking ilustrado: imagem (pódio + barras) e, abaixo, duração e último registro de cada membro.
async function embedRanking(client, semanasAtras) {
  const rows = await pdb.ranking(semanasAtras);
  const per = await pdb.periodoSemana(semanasAtras);
  const titulo = semanasAtras === 0 ? 'Ranking da semana (parcial)' : 'Ranking da semana passada';
  const subtitulo = `${per.ini} a ${per.fim}`;

  const guild = await client.guilds.fetch(process.env.GUILD_ID).catch(() => null);
  const itens = await Promise.all(
    rows.map(async (r) => {
      const m = guild ? await guild.members.fetch(r.discord_id).catch(() => null) : null;
      return {
        nome: m?.displayName ?? r.nome,
        seg: r.seg,
        ultimo: r.ultimo,
        avatarUrl: m?.displayAvatarURL({ extension: 'png', size: 256 }) ?? null,
        discordId: r.discord_id,
      };
    }),
  );

  const medalhas = ['🥇', '🥈', '🥉'];
  const desc = itens.length
    ? itens
        .map(
          (r, i) =>
            `${medalhas[i] ?? `**${i + 1}º**`} <@${r.discordId}> — **${fmtDur(r.seg)}**\n` +
            `⠀⠀🕒 último registro: ${ts(r.ultimo, 'f')}`,
        )
        .join('\n')
    : 'Sem pontos registrados nessa semana.';

  const imagem = await gerarRanking({ titulo, subtitulo, itens });
  const embed = new EmbedBuilder()
    .setColor(0xf1c40f)
    .setTitle(`🏆 ${titulo}`)
    .setDescription(trunc(`📅 **Período:** ${per.ini} a ${per.fim}\n\n${desc}`, 4000))
    .setImage('attachment://ranking.png')
    .setFooter({ text: 'Semana de segunda a domingo (horário de Brasília) • inclui horas do KoV Ponto' });
  return { embeds: [embed], files: [{ attachment: imagem, name: 'ranking.png' }] };
}

async function rankingBotao(interaction) {
  await interaction.deferReply({ flags: EPH });
  await interaction.editReply(await embedRanking(interaction.client, 0));
  return expirar(interaction, 120_000);
}

// ---------- resumo (só Líderes) ----------
async function resumo(interaction, pagina, atualizar) {
  const alunos = await pdb.resumoPorAluno();
  if (!alunos.length) {
    const msg = { content: 'Ainda não há pontos registrados.', flags: EPH };
    return atualizar ? interaction.update({ content: msg.content, embeds: [], components: [] }) : interaction.reply(msg);
  }
  const totalPag = Math.ceil(alunos.length / POR_PAGINA_SELECT);
  pagina = Math.min(Math.max(pagina, 0), totalPag - 1);
  const fatia = alunos.slice(pagina * POR_PAGINA_SELECT, (pagina + 1) * POR_PAGINA_SELECT);
  const geral = alunos.reduce((s, a) => s + a.seg, 0);

  const linhas = fatia.map(
    (a, i) =>
      `${pagina * POR_PAGINA_SELECT + i + 1}. ${a.em_servico ? '🟢 ' : ''}**${a.nome}** (@${a.usuario}) — **${fmtDur(a.seg)}** · ${a.pontos} ponto(s)`,
  );
  const embed = new EmbedBuilder()
    .setColor(0x1f6feb)
    .setTitle('📊 Resumo de horas')
    .setDescription(trunc(linhas.join('\n'), 4000))
    .setFooter({ text: `Página ${pagina + 1}/${totalPag} · ${alunos.length} membro(s) · total geral: ${fmtDur(geral)}` });

  const select = new StringSelectMenuBuilder()
    .setCustomId('ponto:aluno')
    .setPlaceholder('Ver o histórico detalhado de um membro')
    .addOptions(
      fatia.map((a) => ({
        label: trunc(a.nome, 100),
        value: a.discord_id,
        description: trunc(`@${a.usuario} · ${fmtDur(a.seg)}`, 100),
      })),
    );
  const componentes = [new ActionRowBuilder().addComponents(select)];
  if (totalPag > 1) {
    componentes.push(
      new ActionRowBuilder().addComponents(
        btn(`ponto:resumo_pag:${pagina - 1}`, '◀', ButtonStyle.Secondary).setDisabled(pagina === 0),
        btn(`ponto:resumo_pag:${pagina + 1}`, '▶', ButtonStyle.Secondary).setDisabled(pagina >= totalPag - 1),
      ),
    );
  }
  const payload = { embeds: [embed], components: componentes };
  if (atualizar) return interaction.update(payload);
  await interaction.reply({ ...payload, flags: EPH });
  return expirar(interaction, 300_000);
}

async function detalhe(interaction, discordId, pagina) {
  const tot = await pdb.totalAluno(discordId);
  if (!tot || !tot.linhas) {
    return interaction.update({ content: 'Esse membro não tem pontos registrados.', embeds: [], components: [] });
  }
  const totalPag = Math.ceil(tot.linhas / POR_PAGINA_HIST);
  pagina = Math.min(Math.max(pagina, 0), totalPag - 1);
  const hist = await pdb.historicoAluno(discordId, POR_PAGINA_HIST, pagina * POR_PAGINA_HIST);

  const blocos = hist.map((p, i) => {
    const n = pagina * POR_PAGINA_HIST + i + 1;
    if (p.origem === 'importado') {
      let t = `**${n}.** 📥 **Saldo importado do KOv Ponto:** ${fmtDur(segDe(p))} (registrado em ${ts(p.fechado_em, 'd')})`;
      if (p.feito) t += `\n> ${trunc(umaLinha(p.feito), 220)}`;
      return t;
    }
    const marca = `${ICONE_ORIGEM[p.origem] ?? ''}${p.ajustado_por ? ' ✏️' : ''}`.trim();
    const quando = p.fechado_em
      ? `${ts(p.aberto_em, 'd')} ${ts(p.aberto_em, 't')}–${ts(p.fechado_em, 't')} (${fmtDur(segDe(p))})`
      : `${ts(p.aberto_em)} — 🟢 em serviço`;
    const prog = p.progresso == null ? (p.auto_fechado ? '⚠️ fechado automaticamente' : p.reportado ? '—' : '⏳ aguardando reporte') : `${p.progresso}%`;
    let t = `**${n}.** ${marca ? marca + ' ' : ''}${quando}\n**${trunc(p.tarefa_titulo, 80)}** · ${prog}`;
    if (p.feito) t += `\n> **Fez:** ${trunc(umaLinha(p.feito), 220)}`;
    if (p.falta) t += `\n> **Falta:** ${trunc(umaLinha(p.falta), 220)}`;
    return t;
  });

  const embed = new EmbedBuilder()
    .setColor(0x1f6feb)
    .setTitle(`📊 ${tot.nome} (@${tot.usuario})`)
    .setDescription(trunc(`Total: **${fmtDur(tot.seg)}** em **${tot.pontos}** ponto(s)\n\n${blocos.join('\n\n')}`, 4000))
    .setFooter({ text: `Página ${pagina + 1}/${totalPag}` });

  const linha = new ActionRowBuilder().addComponents(
    btn(`ponto:det:${discordId}:${pagina - 1}`, '◀', ButtonStyle.Secondary).setDisabled(pagina === 0),
    btn(`ponto:det:${discordId}:${pagina + 1}`, '▶', ButtonStyle.Secondary).setDisabled(pagina >= totalPag - 1),
    btn(`ponto:semanas_membro:${discordId}:0`, 'Histórico de Semanas', ButtonStyle.Secondary, '📅'),
    btn('ponto:resumo_pag:0', 'Voltar ao resumo', ButtonStyle.Primary),
  );
  return interaction.update({ content: '', embeds: [embed], components: [linha] });
}

// ---------- RH: ajustar ponto ----------
async function iniciarAjustePainel(interaction) {
  if (!isRH(interaction)) {
    await interaction.reply({ content: '🔒 Apenas membros do RH podem ajustar pontos.', flags: EPH });
    return expirar(interaction, 10_000);
  }
  const select = new UserSelectMenuBuilder()
    .setCustomId('ponto:adj_user')
    .setPlaceholder('Selecione o integrante para ajustar o ponto');

  await interaction.reply({
    content: '✏️ **Ajuste de Ponto (RH)**\nSelecione abaixo o integrante cujo ponto você deseja ajustar:',
    components: [new ActionRowBuilder().addComponents(select)],
    flags: EPH,
  });
  return expirar(interaction, 300_000);
}

async function ajustarUsuarioSelecionado(interaction) {
  if (!isRH(interaction)) {
    await interaction.reply({ content: '🔒 Apenas o RH pode ajustar pontos.', flags: EPH });
    return expirar(interaction, 10_000);
  }
  const alvoId = interaction.values[0];
  const pontos = await pdb.ultimosPontos(alvoId, 25);
  if (!pontos.length) {
    return interaction.update({ content: `⚠️ Nenhum ponto fechado encontrado para <@${alvoId}>.`, components: [] });
  }
  const select = new StringSelectMenuBuilder()
    .setCustomId('ponto:adj_sel')
    .setPlaceholder('Escolha a data e ponto a ajustar')
    .addOptions(
      pontos.map((p) => ({
        label: trunc(
          `${fmtDataHora(p.aberto_em)} → ${fmtHora(p.fechado_em)} (${fmtDur(segDe(p))})${p.auto_fechado ? ' ⚠️auto' : ''}${p.ajustado_por ? ' ✏️' : ''}`,
          100,
        ),
        value: String(p.id),
        description: trunc(p.tarefa_titulo, 100),
      })),
    );
  await interaction.update({
    content: `Pontos de <@${alvoId}> (últimos ${pontos.length}). Selecione a data/ponto para ajustar:\n*⚠️auto = fechado automaticamente · ✏️ = já ajustado.*`,
    components: [new ActionRowBuilder().addComponents(select)],
  });
}

async function ajustarComando(interaction) {
  if (!isRH(interaction)) {
    await interaction.reply({ content: '🔒 Apenas o RH pode ajustar pontos.', flags: EPH });
    return expirar(interaction, 10_000);
  }
  const alvo = interaction.options.getUser('membro', true);
  const pontos = await pdb.ultimosPontos(alvo.id, 25);
  if (!pontos.length) {
    await interaction.reply({ content: `Nenhum ponto fechado encontrado para <@${alvo.id}>.`, flags: EPH });
    return expirar(interaction, 10_000);
  }
  const select = new StringSelectMenuBuilder()
    .setCustomId('ponto:adj_sel')
    .setPlaceholder('Escolha o ponto a ajustar')
    .addOptions(
      pontos.map((p) => ({
        label: trunc(
          `${fmtDataHora(p.aberto_em)} → ${fmtHora(p.fechado_em)} (${fmtDur(segDe(p))})${p.auto_fechado ? ' ⚠️auto' : ''}${p.ajustado_por ? ' ✏️' : ''}`,
          100,
        ),
        value: String(p.id),
        description: trunc(p.tarefa_titulo, 100),
      })),
    );
  await interaction.reply({
    content: `Pontos de <@${alvo.id}> (últimos ${pontos.length}). Selecione a data/ponto para ajustar:\n*⚠️auto = fechado automaticamente · ✏️ = já ajustado.*`,
    components: [new ActionRowBuilder().addComponents(select)],
    flags: EPH,
  });
  return expirar(interaction, 300_000);
}

function parseDataHoraBrasilia(str) {
  if (!str) return null;
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{1,2})$/.exec(str.trim());
  if (!m) return null;
  const d = parseInt(m[1], 10);
  const mo = parseInt(m[2], 10);
  const y = parseInt(m[3], 10);
  const h = parseInt(m[4], 10);
  const mi = parseInt(m[5], 10);

  if (mo < 1 || mo > 12) return null;
  if (d < 1 || d > 31) return null;
  if (h < 0 || h > 23) return null;
  if (mi < 0 || mi > 59) return null;

  const check = new Date(y, mo - 1, d);
  if (check.getFullYear() !== y || check.getMonth() !== mo - 1 || check.getDate() !== d) {
    return null;
  }

  const localIso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')} ${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
  const isoBrasilia = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}:00-03:00`;
  const dt = new Date(isoBrasilia);
  return { localIso, dt };
}

const ajustesEmAndamento = new Map(); // `${discordId}:${pontoId}` -> { tarefaId, tarefaTitulo, expira }
setInterval(() => {
  const agora = Date.now();
  for (const [k, v] of ajustesEmAndamento) {
    if (v.expira < agora) ajustesEmAndamento.delete(k);
  }
}, 60_000).unref();

function modalAjustarHorarios(pontoId, ponto) {
  const campo = (id, label, estilo, obrigatorio, placeholder, max, valor) => {
    const t = new TextInputBuilder()
      .setCustomId(id)
      .setLabel(label)
      .setStyle(estilo)
      .setRequired(obrigatorio)
      .setMaxLength(max);
    if (placeholder) t.setPlaceholder(placeholder);
    if (valor) t.setValue(valor);
    return new ActionRowBuilder().addComponents(t);
  };
  return new ModalBuilder()
    .setCustomId(`ponto:adj_modal:${pontoId}`)
    .setTitle('Ajustar horários do ponto')
    .addComponents(
      campo('abertura', 'Abertura (dd/mm/aaaa hh:mm)', TextInputStyle.Short, true, '04/11/2026 14:00', 19, fmtDataHora(ponto.aberto_em)),
      campo('fechamento', 'Fechamento (dd/mm/aaaa hh:mm)', TextInputStyle.Short, true, '04/11/2026 18:30', 19, fmtDataHora(ponto.fechado_em)),
      campo('motivo', 'Motivo do ajuste', TextInputStyle.Paragraph, false, 'Ex.: esqueceu de bater o ponto', 300),
    );
}

async function ajustarSelecionar(interaction) {
  if (!isRH(interaction)) {
    await interaction.reply({ content: '🔒 Apenas o RH pode ajustar pontos.', flags: EPH });
    return expirar(interaction, 10_000);
  }
  const pontoId = Number(interaction.values[0]);
  const p = await pdb.getPorId(pontoId);
  if (!p || !p.fechado_em) {
    return interaction.update({ content: 'Ponto não encontrado ou ainda está aberto.', components: [] });
  }

  await interaction.deferUpdate();

  let tarefas = [];
  try {
    tarefas = await notion.listarTarefasAbertas();
  } catch (e) {
    console.error('[ponto] notion (listar):', e.message);
  }

  const modo = `adj:${p.id}`;
  const intro =
    `✏️ **Ajustando ponto de <@${p.discord_id}>** (${fmtDataHora(p.aberto_em)} → ${fmtHora(p.fechado_em)} · ${fmtDur(segDe(p))})\n` +
    `📌 **Tarefa atual:** *${trunc(p.tarefa_titulo, 100)}*\n\n` +
    `Escolha a nova tarefa no Notion abaixo ou clique em **Manter tarefa atual** para ajustar apenas os horários:`;

  if (!tarefas || !tarefas.length) {
    const linha = new ActionRowBuilder().addComponents(
      btn(`ponto:adj_manter:${p.id}`, 'Manter tarefa atual e ajustar horários', ButtonStyle.Primary, '⏱️'),
      btn(`ponto:nova_tarefa:${modo}`, 'Criar tarefa no Notion', ButtonStyle.Success, '➕'),
    );
    return interaction.editReply({
      content: `${intro}\n⚠️ *(Não foi possível carregar as tarefas do Notion no momento)*`,
      components: [linha],
    });
  }

  return interaction.editReply(montarSelecaoTarefas(tarefas, 0, modo, intro));
}

async function ajustarTarefaSelecionada(interaction, pontoId) {
  if (!isRH(interaction)) {
    await interaction.reply({ content: '🔒 Apenas o RH pode ajustar pontos.', flags: EPH });
    return expirar(interaction, 10_000);
  }
  const p = await pdb.getPorId(pontoId);
  if (!p || !p.fechado_em) {
    return interaction.update({ content: 'Ponto não encontrado ou ainda está aberto.', components: [] });
  }
  const { id: tarefaId } = lerValor(interaction.values[0]);
  const tarefaTitulo = tituloEscolhido(interaction);

  ajustesEmAndamento.set(`${interaction.user.id}:${p.id}`, {
    tarefaId,
    tarefaTitulo,
    expira: Date.now() + 10 * 60 * 1000,
  });

  return interaction.showModal(modalAjustarHorarios(p.id, p));
}

async function ajustarManterTarefa(interaction, pontoId) {
  if (!isRH(interaction)) {
    await interaction.reply({ content: '🔒 Apenas o RH pode ajustar pontos.', flags: EPH });
    return expirar(interaction, 10_000);
  }
  const p = await pdb.getPorId(pontoId);
  if (!p || !p.fechado_em) {
    return interaction.update({ content: 'Ponto não encontrado ou ainda está aberto.', components: [] });
  }

  if (!ajustesEmAndamento.has(`${interaction.user.id}:${p.id}`)) {
    ajustesEmAndamento.set(`${interaction.user.id}:${p.id}`, {
      tarefaId: p.tarefa_id,
      tarefaTitulo: p.tarefa_titulo,
      expira: Date.now() + 10 * 60 * 1000,
    });
  }

  return interaction.showModal(modalAjustarHorarios(p.id, p));
}

async function ajustarModal(interaction, pontoId) {
  const recusar = async (msg) => {
    await interaction.reply({ content: `⚠️ ${msg}`, flags: EPH });
    return expirar(interaction, 15_000);
  };

  const pAtual = await pdb.getPorId(pontoId);
  if (!pAtual) return recusar('Ponto não encontrado.');

  const aberturaBruto = (
    interaction.fields.fields.has('abertura')
      ? interaction.fields.getTextInputValue('abertura')
      : fmtDataHora(pAtual.aberto_em)
  ).trim();
  const fechamentoBruto = (
    interaction.fields.fields.has('fechamento')
      ? interaction.fields.getTextInputValue('fechamento')
      : (interaction.fields.fields.has('novo') ? interaction.fields.getTextInputValue('novo') : fmtDataHora(pAtual.fechado_em))
  ).trim();
  const motivo = (interaction.fields.fields.has('motivo') ? interaction.fields.getTextInputValue('motivo') : '').trim();

  // Resgata a tarefa selecionada do Notion ou mantém a atual
  const escolha = ajustesEmAndamento.get(`${interaction.user.id}:${pontoId}`);
  ajustesEmAndamento.delete(`${interaction.user.id}:${pontoId}`);

  const tarefaId = escolha?.tarefaId || pAtual.tarefa_id;
  const tarefaTitulo = escolha?.tarefaTitulo || pAtual.tarefa_titulo;

  const parsedAbertura = parseDataHoraBrasilia(aberturaBruto);
  if (!parsedAbertura) {
    return recusar('Formato de abertura inválido ou data inexistente. Use dd/mm/aaaa hh:mm (horário de Brasília).');
  }

  const parsedFechamento = parseDataHoraBrasilia(fechamentoBruto);
  if (!parsedFechamento) {
    return recusar('Formato de fechamento inválido ou data inexistente. Use dd/mm/aaaa hh:mm (horário de Brasília).');
  }

  const agoraTimestamp = Date.now() + 60_000;
  if (parsedAbertura.dt.getTime() > agoraTimestamp) {
    return recusar('O horário de abertura não pode ser no futuro.');
  }
  if (parsedFechamento.dt.getTime() > agoraTimestamp) {
    return recusar('O horário de fechamento não pode ser no futuro.');
  }
  if (parsedFechamento.dt.getTime() <= parsedAbertura.dt.getTime()) {
    return recusar('O novo fechamento precisa ser estritamente posterior ao horário de abertura.');
  }
  const duracaoSeg = (parsedFechamento.dt.getTime() - parsedAbertura.dt.getTime()) / 1000;
  if (duracaoSeg > 24 * 3600) {
    return recusar('A duração do ponto não pode exceder 24 horas.');
  }

  let row;
  try {
    row = await pdb.ajustarPonto(
      pontoId,
      {
        localAbertura: parsedAbertura.localIso,
        localFechamento: parsedFechamento.localIso,
        tarefaTitulo,
        tarefaId,
      },
      interaction.user.id,
      motivo,
    );
  } catch (e) {
    if (['22007', '22008', '22P02'].includes(e.code)) return recusar('Data ou hora inexistente.');
    throw e;
  }
  if (!row) {
    return recusar('Não foi possível ajustar: verifique se o fechamento é posterior à abertura, se ambos estão no passado e se a duração é de até 24h.');
  }

  await interaction.deferUpdate();
  await sincronizarPlanilha(row);

  const mudouAbertura = row.aberto_em_antes && new Date(row.aberto_em_antes).getTime() !== new Date(row.aberto_em).getTime();
  const mudouFechamento = row.fechado_em_antes && new Date(row.fechado_em_antes).getTime() !== new Date(row.fechado_em).getTime();
  const mudouTarefa = row.tarefa_titulo_antes && row.tarefa_titulo_antes !== row.tarefa_titulo;

  const durAnterior = row.fechado_em_antes && row.aberto_em_antes
    ? (new Date(row.fechado_em_antes) - new Date(row.aberto_em_antes)) / 1000
    : segDe(row);

  await logar(
    interaction.client,
    new EmbedBuilder()
      .setColor(0x9b59b6)
      .setTitle('✏️ Ponto ajustado pelo RH')
      .addFields(
        { name: 'Membro', value: `<@${row.discord_id}> (${row.nome})`, inline: true },
        { name: 'Ajustado por', value: `<@${interaction.user.id}>`, inline: true },
        {
          name: 'Tarefa',
          value: mudouTarefa
            ? `${trunc(row.tarefa_titulo_antes, 120)} → **${trunc(row.tarefa_titulo, 120)}**`
            : trunc(row.tarefa_titulo, 256),
          inline: false,
        },
        {
          name: 'Abertura',
          value: mudouAbertura
            ? `${fmtDataHora(row.aberto_em_antes)} → **${fmtDataHora(row.aberto_em)}**`
            : fmtDataHora(row.aberto_em),
          inline: true,
        },
        {
          name: 'Fechamento',
          value: mudouFechamento
            ? `${fmtDataHora(row.fechado_em_antes)} → **${fmtDataHora(row.fechado_em)}**`
            : fmtDataHora(row.fechado_em),
          inline: true,
        },
        {
          name: 'Duração',
          value: `${fmtDur(durAnterior)} → **${fmtDur(segDe(row))}**`,
          inline: true,
        },
        { name: 'Motivo', value: trunc(motivo || '—', 1024) },
      ),
  );

  // Notifica o membro por DM sobre o ajuste efetuado pelo RH
  let msgDM =
    `✏️ **Seu ponto foi ajustado pelo RH.**\n` +
    (mudouAbertura
      ? `• **Abertura:** ${fmtDataHora(row.aberto_em_antes)} → **${fmtDataHora(row.aberto_em)}**\n`
      : `• **Data de abertura:** ${fmtDataHora(row.aberto_em)}\n`) +
    (mudouFechamento
      ? `• **Fechamento:** ${fmtDataHora(row.fechado_em_antes)} → **${fmtDataHora(row.fechado_em)}**\n`
      : `• **Fechamento:** ${fmtDataHora(row.fechado_em)}\n`) +
    (mudouTarefa
      ? `• **Tarefa:** ${row.tarefa_titulo_antes} → **${row.tarefa_titulo}**\n`
      : `• **Tarefa:** ${row.tarefa_titulo}\n`) +
    `• **Nova duração:** **${fmtDur(segDe(row))}**\n` +
    (motivo ? `• **Motivo do ajuste:** ${motivo}\n` : '') +
    `*Esse ajuste foi registrado no histórico do seu ponto e atualizado na planilha.*`;

  await enviarDM(interaction.client, row.discord_id, msgDM);

  return interaction.editReply({
    content:
      `✅ **Ponto ajustado com sucesso!**\n` +
      `• **Abertura:** ${fmtDataHora(row.aberto_em)}\n` +
      `• **Fechamento:** ${fmtDataHora(row.fechado_em)}\n` +
      `• **Tarefa:** ${row.tarefa_titulo}\n` +
      `• **Duração:** ${fmtDur(segDe(row))}\n` +
      `Notificação enviada por DM ao membro.`,
    components: [],
  });
}

// ---------- RH: importar saldo de horas (ex.: KOv Ponto) ----------
async function importarComando(interaction) {
  if (!isRH(interaction)) {
    await interaction.reply({ content: '🔒 Apenas o RH pode importar horas.', flags: EPH });
    return expirar(interaction, 10_000);
  }
  const alvo = interaction.options.getUser('membro', true);
  const n = (nome) => interaction.options.getInteger(nome) ?? 0;
  const segundos = n('dias') * 86400 + n('horas') * 3600 + n('minutos') * 60 + n('segundos');
  if (segundos <= 0) {
    await interaction.reply({ content: '⚠️ Informe pelo menos um valor (dias, horas, minutos ou segundos).', flags: EPH });
    return expirar(interaction, 10_000);
  }
  await interaction.deferReply({ flags: EPH });
  const membro = interaction.options.getMember('membro');
  const nomeCompleto = await resolverNomeCompleto(alvo.id, membro || alvo);
  const row = await pdb.importarSaldo({
    discordId: alvo.id,
    nome: nomeCompleto,
    usuario: alvo.username,
    segundos,
    obs: interaction.options.getString('observacao'),
    porDiscordId: interaction.user.id,
  });
  await sincronizarPlanilha(row);
  await logar(
    interaction.client,
    new EmbedBuilder()
      .setColor(0x3498db)
      .setTitle(row.substituiu ? '📥 Saldo importado (substituído)' : '📥 Saldo importado')
      .addFields(
        { name: 'Membro', value: `<@${alvo.id}> (${row.nome})`, inline: true },
        { name: 'Horas', value: fmtDur(segundos), inline: true },
        { name: 'Por', value: `<@${interaction.user.id}>`, inline: true },
      ),
  );
  await interaction.editReply(
    `📥 Saldo ${row.substituiu ? 'substituído' : 'importado'} para <@${alvo.id}>: **${fmtDur(segundos)}**. ` +
    'Ele aparece no resumo e na planilha, e não entra no ranking semanal.',
  );
  return expirar(interaction, 30_000);
}

// ---------- roteador ----------
async function handlePontoInteraction(interaction) {
  try {
    if (interaction.isChatInputCommand?.()) {
      const nome = interaction.commandName;
      if (nome === 'painel-ponto') {
        if (!interaction.inGuild() || !interaction.memberPermissions?.has('Administrator')) {
          await interaction.reply({ content: '🔒 Apenas administradores podem enviar o painel.', flags: EPH });
          return true;
        }
        const canal = interaction.channel ?? (await interaction.client.channels.fetch(interaction.channelId));
        await enviarPainel(canal);
        await interaction.reply({ content: '✅ Painel enviado neste canal.', flags: EPH });
        expirar(interaction, 10_000);
        return true;
      }
      if (nome === 'ajustar-ponto') { await ajustarComando(interaction); return true; }
      if (nome === 'importar-horas') { await importarComando(interaction); return true; }
      if (nome === 'ferias-ponto') {
        if (!isGestaoFerias(interaction)) {
          await interaction.reply({ content: '🔒 Apenas Líderes, RH ou Administradores podem configurar as férias do ponto.', flags: EPH });
          expirar(interaction, 10_000);
          return true;
        }
        await renderizarPainelFerias(interaction, false);
        return true;
      }
      return false;
    }

    const id = interaction.customId;
    if (typeof id !== 'string' || !id.startsWith('ponto:')) return false;

    if (id.startsWith('ponto:ferias_') && !isGestaoFerias(interaction)) {
      await interaction.reply({ content: '🔒 Apenas Líderes, RH ou Administradores podem configurar as férias do ponto.', flags: EPH });
      expirar(interaction, 10_000);
      return true;
    }

    // Resumo: só Líderes. Ajustes: só RH.
    const restritoLider =
      id === 'ponto:resumo' ||
      id.startsWith('ponto:resumo_pag:') ||
      id === 'ponto:aluno' ||
      id.startsWith('ponto:det:') ||
      id.startsWith('ponto:semanas_membro:');
    if (restritoLider && !isLider(interaction)) {
      await interaction.reply({ content: '🔒 Apenas Líderes podem ver esta seção.', flags: EPH });
      expirar(interaction, 10_000);
      return true;
    }
    if (id.startsWith('ponto:adj_') && !isRH(interaction)) {
      await interaction.reply({ content: '🔒 Apenas o RH pode ajustar pontos.', flags: EPH });
      expirar(interaction, 10_000);
      return true;
    }

    if (interaction.isUserSelectMenu()) {
      if (id === 'ponto:adj_user') {
        await ajustarUsuarioSelecionado(interaction);
        return true;
      }
    }

    if (interaction.isButton()) {
      if (id === 'ponto:ferias_config') {
        await renderizarPainelFerias(interaction, false);
        return true;
      } else if (id === 'ponto:ferias_modal_btn') {
        await abrirModalFerias(interaction);
        return true;
      } else if (id === 'ponto:ferias_ativar_agora') {
        await ativarFeriasAgora(interaction);
        return true;
      } else if (id === 'ponto:ferias_encerrar') {
        await encerrarFeriasAgora(interaction);
        return true;
      } else if (id === 'ponto:adj_inicio') {
        await iniciarAjustePainel(interaction);
        return true;
      } else if (id.startsWith('ponto:check_sim:')) {
        const pontoId = Number(id.split(':')[2]);
        const p = await pdb.getPorId(pontoId);
        if (!p || p.discord_id !== interaction.user.id) {
          await interaction.reply({ content: 'Esse aviso não pertence a você.', flags: EPH });
          return true;
        }
        if (p.fechado_em) {
          await interaction.update({ content: '⚠️ Este ponto já foi encerrado anteriormente.', components: [] });
          return true;
        }
        await pdb.confirmarAtividade(pontoId);
        await interaction.update({
          content: `🟢 **Obrigado pela confirmação!** Seu ponto em **${p.tarefa_titulo}** continua aberto e ativo. Bom trabalho!`,
          components: [],
        });
        return true;
      } else if (id.startsWith('ponto:check_nao:')) {
        const pontoId = Number(id.split(':')[2]);
        const p = await pdb.getPorId(pontoId);
        if (!p || p.discord_id !== interaction.user.id) {
          await interaction.reply({ content: 'Esse aviso não pertence a você.', flags: EPH });
          return true;
        }
        if (p.fechado_em) {
          await interaction.update({ content: '⚠️ Este ponto já foi encerrado anteriormente.', components: [] });
          return true;
        }
        if (p.tarefa_id === pdb.PENDENTE) {
          return ofertarTarefaPendente(interaction, p);
        }
        return interaction.showModal(modalReporte('ponto:fechar_modal', 'Fechar ponto', p.progresso_inicial));
      }
      if (id === 'ponto:abrir') await abrirFluxo(interaction);
      else if (id === 'ponto:minhas_semanas') {
        await pontoMetas.renderizarOuAtualizarRelatorioSemanas(interaction, interaction.user.id, 0, false);
      }
      else if (id.startsWith('ponto:semanas_pag:')) {
        const [, , alvo, pag] = id.split(':');
        if (alvo !== interaction.user.id && !isLider(interaction) && !isRH(interaction)) {
          await interaction.reply({ content: '🔒 Você só pode visualizar o seu próprio histórico.', flags: EPH });
          return expirar(interaction, 10_000);
        }
        await pontoMetas.renderizarOuAtualizarRelatorioSemanas(interaction, alvo, Number(pag), true);
      }
      else if (id.startsWith('ponto:semanas_membro:')) {
        const [, , alvo, pag] = id.split(':');
        await pontoMetas.renderizarOuAtualizarRelatorioSemanas(interaction, alvo, Number(pag), true, { origemResumo: true });
      }
      else if (id.startsWith('ponto:adj_manter:')) {
        await ajustarManterTarefa(interaction, Number(id.split(':')[2]));
      }
      else if (id.startsWith('ponto:pag:')) {
        const p = id.split(':'); // ponto:pag:<modo>:<n>  (ou o formato antigo ponto:pag:<n>)
        const modo = p.length === 3 ? 'm' : p.slice(2, -1).join(':');
        await paginaTarefas(interaction, modo, Number(p[p.length - 1]));
      } else if (id === 'ponto:fechar') await fecharFluxo(interaction);
      else if (id === 'ponto:lista') await lista(interaction);
      else if (id === 'ponto:ranking') await rankingBotao(interaction);
      else if (id === 'ponto:resumo') await resumo(interaction, 0, false);
      else if (id.startsWith('ponto:resumo_pag:')) await resumo(interaction, Number(id.split(':')[2]), true);
      else if (id.startsWith('ponto:det:')) {
        const [, , alvo, pag] = id.split(':');
        await detalhe(interaction, alvo, Number(pag));
      } else if (id.startsWith('ponto:reportar:') || id.startsWith('ponto:final:')) {
        await abrirModalReporte(interaction, Number(id.split(':')[2]));
      } else if (id.startsWith('ponto:sem_anexos:')) {
        await interaction.update({ content: '✅ **Ponto finalizado sem anexos adicionais.**', components: [] }).catch(() => {});
        if (interaction.channel?.isThread?.()) {
          setTimeout(() => interaction.channel.delete().catch(() => {}), 3000);
        }
        return true;
      }
      else if (id.startsWith('ponto:nova_tarefa:')) {
        const modo = id.slice('ponto:nova_tarefa:'.length) || 'm';
        if (modo === 'm') {
          const aberto = await pdb.getAberto(interaction.user.id);
          if (aberto) {
            if (aberto.tarefa_id === pdb.PENDENTE) return ofertarTarefaPendente(interaction, aberto);
            await interaction.reply({
              content: `⚠️ Você já tem um ponto aberto desde ${ts(aberto.aberto_em)} em **${aberto.tarefa_titulo}**. Feche-o antes de abrir outro.`,
              flags: EPH,
            });
            return expirar(interaction, 10_000);
          }
        }
        return interaction.showModal(modalCriarTarefa(modo));
      }
    } else if (interaction.isStringSelectMenu()) {
      if (id === 'ponto:tarefa') await escolherTarefa(interaction);
      else if (id === 'ponto:tarefa_voz') await escolherTarefaVoz(interaction);
      else if (id === 'ponto:aluno') await detalhe(interaction, interaction.values[0], 0);
      else if (id === 'ponto:adj_sel') await ajustarSelecionar(interaction);
      else if (id.startsWith('ponto:adj_tarefa:')) await ajustarTarefaSelecionada(interaction, Number(id.split(':')[2]));
    } else if (interaction.isModalSubmit()) {
      if (id === 'ponto:ferias_modal') await tratarModalFerias(interaction);
      else if (id === 'ponto:fechar_modal') await fecharModal(interaction);
      else if (id.startsWith('ponto:rep_modal:')) await reporteModal(interaction, Number(id.split(':')[2]));
      else if (id.startsWith('ponto:adj_modal:')) await ajustarModal(interaction, Number(id.split(':')[2]));
      else if (id.startsWith('ponto:modal_nova_tarefa:')) await tratarNovaTarefaModal(interaction, id.slice('ponto:modal_nova_tarefa:'.length) || 'm');
    }
    return true;
  } catch (e) {
    console.error('[ponto] erro:', e);
    const msg = efemero(interaction, { content: '❌ Erro ao processar o ponto. Tente de novo.' });
    try {
      if (interaction.deferred || interaction.replied) await interaction.followUp(msg);
      else await interaction.reply(msg);
    } catch { /* interação expirada */ }
    return true;
  }
}

// ---------- ranking ao vivo: uma mensagem fixa no canal, editada a cada ciclo do agendador ----------
async function atualizarRankingAoVivo(client, canalId) {
  const canal = await client.channels.fetch(canalId);
  const payload = await embedRanking(client, 0);
  const idAnterior = await pdb.getMeta('ranking_ao_vivo_msg');
  if (idAnterior) {
    const msg = await canal.messages.fetch(idAnterior).catch(() => null);
    if (msg) {
      await msg.edit({ ...payload, attachments: [] });
      return;
    }
  }
  const nova = await canal.send(payload);
  await pdb.setMeta('ranking_ao_vivo_msg', nova.id);
}

// ---------- verificação de atividade periódica (a cada 1 hora) ----------
async function verificarInatividadePontos(client) {
  try {
    const pendentes = await pdb.pontosParaVerificarInatividade();
    for (const p of pendentes) {
      if (p.avisos_inatividade >= 3) {
        // Já enviou 3 avisos e passou mais 1 hora após o 3º aviso sem resposta: encerra o ponto!
        const fechado = await pdb.encerrarPorInatividade(
          p.id,
          'Encerrado automaticamente por inatividade (3 avisos de 1h sem resposta)',
        );
        if (fechado) {
          const seg = (new Date(fechado.fechado_em) - new Date(fechado.aberto_em)) / 1000;
          await sincronizarPlanilha(fechado);
          await logar(
            client,
            new EmbedBuilder()
              .setColor(0xe67e22)
              .setTitle('⚠️ Ponto encerrado por inatividade')
              .setDescription(
                `<@${p.discord_id}> (${p.nome}) não respondeu aos 3 avisos de confirmação de atividade. Ponto em **${trunc(p.tarefa_titulo, 200)}** encerrado automaticamente após ${fmtDur(seg)}.`,
              ),
          );
          await enviarDM(
            client,
            p.discord_id,
            {
              content:
                `⚠️ Seu ponto em **${p.tarefa_titulo}** foi **encerrado automaticamente** porque você não respondeu aos 3 avisos de verificação de atividade.\n` +
                `Foram contabilizadas **${fmtDur(seg)}** até o momento do encerramento. Se quiser registrar o progresso e o que foi feito, clique no botão abaixo:`,
              components: [
                new ActionRowBuilder().addComponents(
                  btn(`ponto:reportar:${fechado.id}`, 'Reportar progresso', ButtonStyle.Primary, '📝'),
                ),
              ],
            },
          );
        }
      } else {
        const atualizado = await pdb.incrementarAvisoInatividade(p.id);
        if (atualizado) {
          const nAviso = atualizado.avisos_inatividade;
          const rowBotoes = new ActionRowBuilder().addComponents(
            btn(`ponto:check_sim:${p.id}`, 'Sim, continuo trabalhando', ButtonStyle.Success, '🟢'),
            btn(`ponto:check_nao:${p.id}`, 'Não, já encerrei', ButtonStyle.Danger, '🔴'),
          );
          const avisoTexto = nAviso === 3
            ? '⚠️ **Atenção: Este é o seu 3º e último aviso.** Se não responder em 1 hora, seu ponto será encerrado automaticamente.'
            : `(Aviso ${nAviso} de 3 — responda para manter o ponto ativo)`;

          await enviarDM(client, p.discord_id, {
            content:
              `⏱️ **Confirmação de Atividade — CyberGuard**\n` +
              `Você está com o ponto aberto em **${p.tarefa_titulo}** desde ${ts(p.aberto_em, 't')} (${ts(p.aberto_em, 'R')}).\n` +
              `**Você ainda continua trabalhando?**\n` +
              `${avisoTexto}`,
            components: [rowBotoes],
          });
        }
      }
    }
  } catch (e) {
    console.error('[ponto] erro na verificação de inatividade:', e);
  }
}

// ---------- agendador (fechamento automático, lembretes e ranking semanal) ----------
async function tick(client) {
  const { maxHoras, ranking } = cfg();
  const ferias = await pdb.statusFerias();

  if (!ferias.emFerias) {
    await verificarInatividadePontos(client).catch((e) => console.error('[ponto] verificação inatividade:', e.message));
  }

  if (maxHoras > 0) {
    const fechados = await pdb.autoFecharExpirados(maxHoras);
    for (const p of fechados) {
      await sincronizarPlanilha(p);
      await logar(
        client,
        new EmbedBuilder()
          .setColor(0xe67e22)
          .setTitle('⚠️ Ponto encerrado automaticamente')
          .setDescription(`<@${p.discord_id}> (${p.nome}) esqueceu o ponto aberto em **${trunc(p.tarefa_titulo, 200)}**. Contaram apenas ${maxHoras}h. O RH pode corrigir com **/ajustar-ponto**.`),
      );
      if (!ferias.emFerias) {
        client.users
          .fetch(p.discord_id)
          .then((u) =>
            u.send(
              `⏱️ Seu ponto em **${p.tarefa_titulo}** ficou aberto por mais de ${maxHoras}h e foi encerrado automaticamente (contaram ${maxHoras}h). ` +
              'O Notion não foi atualizado. Se trabalhou mais tempo, peça ao RH para ajustar.',
            ),
          )
          .catch(() => {});
      }
    }
  }

  // Lembrete único para quem saiu da call e não reportou o progresso (pausado durante férias).
  if (!ferias.emFerias) {
    for (const p of await pdb.reportesPendentesAntigos(LEMBRETE_REPORTE_HORAS)) {
      await pdb.marcarLembrete(p.id);
      await dmReporte(client, p, `⏰ Lembrete: você ainda não reportou o progresso da sessão de call de ${fmtDataHora(p.aberto_em)}.`);
    }
  }

  // Ranking ao vivo (semana atual) no canal de ranking.
  if (ranking) {
    await atualizarRankingAoVivo(client, ranking).catch((e) => console.error('[ponto] ranking ao vivo:', e.message));
  }

  // Ranking da semana anterior, postado uma vez quando a semana vira.
  const semana = await pdb.semanaAtual();
  const ultima = await pdb.getMeta('ultima_semana_ranking');
  if (!ultima) return pdb.setMeta('ultima_semana_ranking', semana); // primeira execução: só marca
  if (ultima !== semana) {
    if (ranking) {
      try {
        const canal = await client.channels.fetch(ranking);
        await canal.send(await embedRanking(client, 1));
      } catch (e) {
        console.error('[ponto] falha ao postar ranking semanal:', e.message);
      }
    }
    // Fechamento semanal das metas, disparos aos voluntários e relatórios aos líderes por setor
    try {
      await pontoMetas.executarFechamentoSemanal(client, 1);
    } catch (e) {
      console.error('[ponto] falha ao executar fechamento semanal de metas:', e);
    }
    await pdb.setMeta('ultima_semana_ranking', semana);
  }
}

let iniciado = false;
async function init(client) {
  if (iniciado) return;
  iniciado = true;
  await pdb.init();
  if (sheets?.setDiscordClient) sheets.setDiscordClient(client);
  if (sheets?.atualizarPainelTransparente && process.env.PONTO_SHEET_ID) {
    setTimeout(() => {
      sheets.atualizarPainelTransparente().catch((e) => console.error('[ponto] painel transparente:', e.message));
    }, 10_000).unref?.();
  }
  // Exige o intent GuildVoiceStates no Client (index.js).
  client.on('voiceStateUpdate', (o, n) => aoMudarVoz(client, o, n).catch((e) => console.error('[ponto] voz:', e)));
  reconciliarVoz(client).catch((e) => console.error('[ponto] reconciliar voz:', e));
  const rodar = () => tick(client).catch((e) => console.error('[ponto] agendador:', e));
  setTimeout(rodar, 20_000);
  setInterval(rodar, 3 * 60 * 1000).unref();
  console.log('[ponto] pronto.');
}

module.exports = { init, handlePontoInteraction, enviarPainel };
