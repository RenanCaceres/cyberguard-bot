'use strict';

const {
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  StringSelectMenuBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  AttachmentBuilder,
} = require('discord.js');
const fs = require('fs');
const path = require('path');
const { responderDuvidaComGemini } = require('./geminiHelp');

// Catálogo completo de módulos e suas respectivas documentações
const MODULOS = {
  ponto: {
    id: 'ponto',
    titulo: '🕒 Ponto Eletrônico & Gestão de Horas',
    subtitulo: 'Registro manual e por voz, demandas no Notion, checagem horária e ranking.',
    cor: 0x10b981,
    pdfPrincipal: 'Manual_Membro_Ponto.pdf',
    pdfSecundario: 'Manual_Lider_RH_Ponto.pdf',
    simulacao: 'simulacao_ponto.png',
    comandos: ['/painel-ponto', '/ajustar-ponto', '/importar-horas', '/relatorio-semanal', '/ferias-ponto'],
    regras: [
      '• **Abertura:** Botão no painel ou conexão na sala de voz dedicada.',
      '• **Tarefas no Notion:** Selecione uma demanda existente ou crie uma nova diretamente pelo Discord.',
      '• **Tolerância de Conexão:** 60 segundos de grace period caso sua internet caia.',
      '• **Checagem Horária:** A cada 1 hora o bot questiona sua atividade na DM; 3 avisos sem resposta encerram por inatividade.',
      '• **Teto Máximo:** 8 horas contínuas de limite de segurança.',
      '• **Encerramento:** Preenchimento obrigatório de progresso (0-100%), entregas e thread opcional de comprovantes.',
      '• **Férias / Ponto Opcional:** Líderes e RH podem configurar períodos de férias via `/ferias-ponto` ou no painel, pausando obrigatoriedade de metas e lembretes.',
    ],
  },
  declaracao: {
    id: 'declaracao',
    titulo: '📜 Declaração de Voluntariado',
    subtitulo: 'Emissão oficial de horas para AC, assinatura Gov.br e entrega por DM.',
    cor: 0x2f6fed,
    pdfPrincipal: 'Manual_Membro_Declaracao_Voluntariado.pdf',
    simulacao: 'simulacao_declaracao.png',
    comandos: ['/declaracao solicitar', '/declaracao status'],
    regras: [
      '• **Carga Horária Semanal:** Membros = 4h | Vice-Líderes = 8h | Líderes / Presidência = 10h semanais.',
      '• **Protocolo Único:** Cada solicitação gera um protocolo rastreável `#DECL-<RA>-<4 dígitos>`.',
      '• **Trâmite por E-mail:** Envio automatizado ao Coordenador Prof. André Luiz Przybysz.',
      '• **Captura IMAP Autônoma:** Bot escuta a caixa postal a cada 1 minuto e localiza o retorno assinado.',
      '• **Entrega Direta:** O PDF assinado via Gov.br (ICP-Brasil) é entregue na sua DM e arquivado no Google Drive.',
    ],
  },
  advertencias: {
    id: 'advertencias',
    titulo: '⚖️ Processo Disciplinar & Advertências',
    subtitulo: 'Regras de conduta, ampla defesa, prazos de 7 e 90 dias e contraditório.',
    cor: 0xdc2626,
    pdfPrincipal: 'Manual_Membro_Advertencias.pdf',
    pdfSecundario: 'Manual_Lider_Advertencias_Atualizado.pdf',
    simulacao: 'simulacao_advertencias.png',
    comandos: ['/advertir', '/painel-advertencias', '/minhas-advertencias', '/advertencias'],
    regras: [
      '• **Severidades:** Leve, Média e Grave.',
      '• **Reincidência Automática:** Reincidir na mesma gravidade eleva o nível (Leve -> Média -> Grave -> Votação de Expulsão).',
      '• **Garantia de Defesa:** Prazo de 7 dias corridos para clicar em "Ciente" ou "Não concordo" (até 1.500 caracteres).',
      '• **Diálogo Continuado:** Se o líder contra-argumentar, reinicia-se o prazo de 7 dias para nova réplica.',
      '• **Expiração:** Registros vigentes expiram automaticamente após 90 dias.',
      '• **Fila Automática:** Novas ocorrências aguardam a resolução da advertência anterior em aberto.',
    ],
  },
  onboarding: {
    id: 'onboarding',
    titulo: '📝 Onboarding, Termos Setoriais & Assinatura Gov.br',
    subtitulo: 'Regularização jurídica, 7 modelos setoriais, vigência de 6 meses, renovação semestral e LGPD.',
    cor: 0x3b82f6,
    pdfPrincipal: 'Manual_Membro_Onboarding_GovBr.pdf',
    pdfSecundario: 'Fluxo_Otimizacao_Termos_Assinados_Onboarding.pdf',
    simulacao: 'simulacao_onboarding.png',
    comandos: ['Direct Message Guiada', 'Aprovação pelo RH (Membro ou Líder)', 'Renovação Semestral'],
    regras: [
      '• **Termo de Ciência LGPD:** Consentimento obrigatório antes da coleta de dados com criptografia AES-256-GCM.',
      '• **13 Etapas na DM:** Nome, CPF mascarado, RA, Curso, Endereço, Contatos e Seleção entre os 7 setores operacionais.',
      '• **Modelos Setoriais e Papéis:** Matrizes de atividades customizadas para cada setor, diferenciando Membro regular de Líder.',
      '• **Vigência Semestral (6 meses):** Início e fim calculados em 6 meses com cronograma dinâmico (x nos meses 1 a 6).',
      '• **Aprovação e Promoção a Líder:** Botões "Aprovar (Membro)" ou "Aprovar como Líder", além de emissão automática do Termo de Líder na DM ao atribuir o cargo "Líderes" no Discord.',
      '• **Renovação Semestral Automática:** Alerta no RH aos 6 meses de assinatura com botões de emissão direta e Modal de edição de atividades.',
      '• **Assinatura Gov.br & Sincronização Drive:** Obrigatória sobre a linha "Voluntário(a)" com validação ICP-Brasil; ao subir versão co-assinada pela coordenação no Google Drive, o bot identifica o aluno (RA/Nome) e substitui o arquivo anterior automaticamente.',
      '• **Trilha de Entusiastas:** Usuários que entram por convites de comunidade recebem cargo direto sem termo.',
      '• **Reentrada de Ex-Membros & Resiliência:** Preserva histórico de dados criptografados, elimina concorrência de botões e retoma o cadastro automaticamente.',
      '• **Governança de Saídas e Cartões:** O cartão de despedida e revogações no Notion são emitidos exclusivamente para membros que foram formalmente aprovados, suprimindo mensagens para usuários sem aprovação.',
    ],
  },
  reuniao: {
    id: 'reuniao',
    titulo: '🎙️ Atas de Reunião com IA Gemini',
    subtitulo: 'Gravação em voz por participante, direito de Opt-out e atas em PDF.',
    cor: 0xf97316,
    pdfPrincipal: 'Manual_Lider_Reunioes_IA.pdf',
    simulacao: 'simulacao_reuniao.png',
    comandos: ['/reuniao iniciar', '/reuniao finalizar', '/reuniao historico', '/reuniao reprocessar'],
    regras: [
      '• **Permissão:** Exclusivo para Liderança, RH, Presidência e Administradores.',
      '• **Opt-out LGPD:** Botão "Não gravar minha voz" disponível no chat de voz para qualquer participante.',
      '• **Áudio 16kHz Mono:** Streams Opus capturados por falante e concatenados em lotes.',
      '• **Síntese Gemini 3.6 Flash (Auto-Update):** Geração autônoma de Resumo Executivo, Decisões e Plano de Ação com atualização automática de versão.',
      '• **Retenção de Backups:** Áudios brutos mantidos por 7 dias para reprocessamento em caso de limite de cota.',
    ],
  },
  meusdados: {
    id: 'meusdados',
    titulo: '🔒 Portal LGPD & Meus Dados',
    subtitulo: 'Consulta efêmera de dados pessoais, retificação cadastral e direitos do titular.',
    cor: 0x8b5cf6,
    pdfPrincipal: 'Manual_Membro_LGPD_MeusDados.pdf',
    simulacao: 'simulacao_meusdados.png',
    comandos: ['/meus-dados visualizar', '/meus-dados atualizar', '/meus-dados privacidade'],
    regras: [
      '• **Art. 18 da LGPD:** Transparência total e acesso facilitado aos dados mantidos pelo projeto.',
      '• **Mensagem 100% Efêmera:** Somente o titular consegue visualizar seus dados cadastrais.',
      '• **Criptografia AES-256-GCM:** Dados sensíveis protegidos com chave de 256 bits e IV único.',
      '• **Retificação via Modal:** Atualização imediata de contatos, endereço residencial, curso e período.',
      '• **Canal do RH:** Disparo de logs auditáveis para qualquer alteração cadastral.',
    ],
  },
  suporte: {
    id: 'suporte',
    titulo: '🛡️ Central de Apoio & Dúvidas',
    subtitulo: 'Manuais em PDF, tira-dúvidas com IA Gemini, chamados (/ajuda) e suporte da Liderança via e-mail e DM.',
    cor: 0x2f6fed,
    pdfPrincipal: 'Manual_Membro_Central_Suporte_Duvidas.pdf',
    simulacao: 'simulacao_suporte_painel.png',
    comandos: ['/ajuda', '/help', '/painel-duvidas', '/documentacao', 'Canal #dúvidas', 'DM direta (ajuda/suporte)'],
    regras: [
      '• **Central Fixada:** Canal permanente #dúvidas para suporte e atendimento ao integrante.',
      '• **Módulo /ajuda e /help:** Comandos slash diretos e atalho por DM para relatar dificuldades e dúvidas à coordenação.',
      '• **Anexo de Imagens & Encaminhados:** Envio de até 5 prints comprobatórios com suporte a mensagens encaminhadas.',
      '• **Manuais em PDF:** Download imediato e ilustrado com diagramas e simulações do Discord.',
      '• **IA Gemini 3.6 Flash (Auto-Update):** Respostas instantâneas treinadas com o regimento do CyberGuard e LGPD, com troca automática de versão.',
      '• **Chamado para a Liderança:** Envio com protocolo oficial (#DUVIDA-XXXX) via SMTP.',
      '• **Resposta na DM:** Quando a coordenação responde ao e-mail, o bot entrega na sua DM do Discord.',
      '• **100% Efêmero:** Suas dúvidas e manuais chegam de forma privada para sua tranquilidade.',
    ],
  },
  avisos: {
    id: 'avisos',
    titulo: '📢 Central de Avisos & Agenda Google Calendar',
    subtitulo: 'Avisos restritos por setor, envio imediato ou agendado, Google Calendar e entrega multicanal.',
    cor: 0x2563eb,
    pdfPrincipal: 'Manual_Membro_Avisos_Google_Calendar.pdf',
    pdfSecundario: 'Manual_Lider_Avisos_Google_Calendar.pdf',
    simulacao: 'simulacao_avisos_evento.png',
    comandos: ['/painel-avisos', 'Canal #avisos'],
    regras: [
      '• **Painel Permanente:** Botões Enviar Aviso, Marcar Evento, Envios Agendados e Meus Avisos & Eventos.',
      '• **Checkboxes Cruzados (Aviso ↔ Evento):** Na prévia, um Aviso pode marcar "Marcar evento no Google Calendar" e um Evento pode marcar "Também enviar aviso" (sem marcar, o Evento envia apenas no Google Calendar + e-mail .ics).',
      '• **Enviar Agora ou Agendar:** Após revisar a prévia, o líder escolhe entre disparo imediato ou agendado (Horário de Brasília).',
      '• **Gestão de Agendados:** Botão Envios Agendados permite consultar, disparar antes da hora, reagendar ou cancelar envios pendentes.',
      '• **Privacidade por Setor:** Comunicados segmentados em tópicos privados restritos (PrivateThread).',
      '• **Google Calendar:** Agendamento automático com convite RFC 5545 (METHOD:REQUEST) no momento do disparo.',
      '• **Integração WhatsApp (WAHA):** Envios para Todos os Setores vão para o canal de Avisos da Comunidade; envios para um time vão para o grupo WhatsApp daquele setor (via WHATSAPP_LINKS_AREA).',
      '• **Anexo de Imagens:** Botão Anexar Imagem na prévia (até 4 imagens via DM privada), entregue no Discord, DM, e-mail (CID) e WhatsApp (sendImage com legenda).',
      '• **Distribuição Multicanal:** Tópico no Discord, DM privada, e-mail institucional e WhatsApp.',
      '• **Meus Avisos & Eventos:** Consulta rápida e confidencial apenas de itens já enviados.',
    ],
  },
  encurtador: {
    id: 'encurtador',
    titulo: '🔗 Encurtador de Links',
    subtitulo: 'Encurtamento automático de URLs no chat e comando dedicado /encurtar via is.gd e TinyURL.',
    cor: 0x0ea5e9,
    pdfPrincipal: 'Tutorial_encurtador.pdf',
    comandos: ['/encurtar link', '/encurtar historico', '/encurtar status', '/encurtar configurar'],
    regras: [
      '• **Encurtamento Automático:** Links longos enviados no chat são encurtados, repostados com nome/avatar do autor e a mensagem original é removida.',
      '• **Filtros Inteligentes:** Ignora DMs, bots, blocos de código, links do Discord, GIFs, encurtadores conhecidos e URLs curtas (< 28 chars).',
      '• **Provedores & Cache:** Usa `is.gd` (com suporte a apelido) e fallback automático para `TinyURL`, com cache em PostgreSQL.',
      '• **Segurança:** Bloqueia IPs internos/privados e impede disparo indevido de `@everyone`/`@here` ao repostar.',
    ],
  },
  completa: {
    id: 'completa',
    titulo: '📘 Documentação Técnica e Operacional Completa',
    subtitulo: 'Compêndio integral com arquitetura, tabelas SQL, regras de negócio e crons.',
    cor: 0xf59e0b,
    pdfPrincipal: 'Documentacao_Completa_CyberGuard_Bot.pdf',
    simulacao: 'simulacao_completa.png',
    comandos: ['Todos os comandos e serviços do sistema'],
    regras: [
      '• **Stack:** Node.js v18+, Discord.js v14, PostgreSQL (14 tabelas), Gemini 3.6 Flash (Auto-Update), LibreOffice.',
      '• **Integrações Cloud:** Notion API, Google Sheets (3 abas), Google Drive e Google Calendar API v3.',
      '• **Automação Contínua:** Crons às 06:00 (advertências), 09:00 (lembretes) e 1 min (declarações).',
      '• **Governança:** Organograma renderizado em 2400px, cartões gráficos e scanner LGPD-Guard.',
    ],
  },
};

function construirMenuSelecao() {
  const select = new StringSelectMenuBuilder()
    .setCustomId('doc_select_modulo')
    .setPlaceholder('📂 Escolha o módulo para visualizar a documentação e PDF...');

  for (const [key, mod] of Object.entries(MODULOS)) {
    select.addOptions({
      label: mod.titulo.replace(/^[^\w\s]+\s*/, ''), // remove emojis do rótulo do select
      description: mod.subtitulo.slice(0, 100),
      value: key,
      emoji: mod.titulo.split(' ')[0],
    });
  }

  return new ActionRowBuilder().addComponents(select);
}

function construirBotoesMenuPrincipal() {
  const btnIA = new ButtonBuilder()
    .setCustomId('doc_btn_perguntar_geral')
    .setLabel('Tirar Dúvida com IA (Gemini)')
    .setStyle(ButtonStyle.Success)
    .setEmoji('💬');

  const btnCompleta = new ButtonBuilder()
    .setCustomId('doc_btn_ver_completa')
    .setLabel('Documentação Completa')
    .setStyle(ButtonStyle.Primary)
    .setEmoji('📘');

  return new ActionRowBuilder().addComponents(btnIA, btnCompleta);
}

function construirPainelModulo(moduloKey) {
  const mod = MODULOS[moduloKey] || MODULOS.completa;

  const embed = new EmbedBuilder()
    .setColor(mod.cor)
    .setTitle(mod.titulo)
    .setDescription(`${mod.subtitulo}\n\n**Comandos Relacionados:**\n${mod.comandos.map((c) => `\`${c}\``).join(' • ')}`)
    .addFields({
      name: '📋 Diretrizes e Regras Operacionais',
      value: mod.regras.join('\n'),
    })
    .setFooter({
      text: 'CyberGuard UTFPR • Selecione outro módulo ou tire dúvidas com a IA abaixo.',
    });

  const attachments = [];

  // Anexo de Imagem de Simulação de Uso
  if (mod.simulacao) {
    const caminhoSimulacao = path.resolve(__dirname, '../../docs/simulacoes', mod.simulacao);
    if (fs.existsSync(caminhoSimulacao)) {
      attachments.push(new AttachmentBuilder(caminhoSimulacao, { name: mod.simulacao }));
      embed.setImage(`attachment://${mod.simulacao}`);
    }
  }

  // Anexo do Manual em PDF Principal
  if (mod.pdfPrincipal) {
    const caminhoPdf = path.resolve(__dirname, '../../docs/manuais', mod.pdfPrincipal);
    if (fs.existsSync(caminhoPdf)) {
      attachments.push(new AttachmentBuilder(caminhoPdf, { name: mod.pdfPrincipal }));
      embed.addFields({
        name: '📄 Manual Oficial Anexado',
        value: `O arquivo **${mod.pdfPrincipal}** foi anexado diretamente a esta mensagem para download e consulta off-line.`,
      });
    }
  }

  // Anexo do Manual Secundário (ex.: Liderança)
  if (mod.pdfSecundario) {
    const caminhoPdfSec = path.resolve(__dirname, '../../docs/manuais', mod.pdfSecundario);
    if (fs.existsSync(caminhoPdfSec)) {
      attachments.push(new AttachmentBuilder(caminhoPdfSec, { name: mod.pdfSecundario }));
      embed.addFields({
        name: '📑 Manual da Liderança Anexado',
        value: `O arquivo **${mod.pdfSecundario}** também foi disponibilizado para consulta.`,
      });
    }
  }

  // Botões de Ação
  const rowAcoes = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`doc_btn_duvida_${mod.id}`)
      .setLabel('Tirar Dúvida com IA (Gemini)')
      .setStyle(ButtonStyle.Success)
      .setEmoji('💬'),
    new ButtonBuilder()
      .setCustomId('doc_btn_voltar_menu')
      .setLabel('Escolher Outro Módulo')
      .setStyle(ButtonStyle.Secondary)
      .setEmoji('🔄')
  );

  return { embed, attachments, rowAcoes, selectRow: construirMenuSelecao() };
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('documentacao')
    .setDescription('Central de Documentação, Manuais em PDF com Simulações e Assistente IA CyberGuard')
    .addStringOption((opt) =>
      opt
        .setName('modulo')
        .setDescription('Módulo específico que você deseja consultar')
        .setRequired(false)
        .addChoices(
          { name: '🕒 Ponto Eletrônico & Gestão de Horas', value: 'ponto' },
          { name: '📜 Declaração de Voluntariado', value: 'declaracao' },
          { name: '⚖️ Processo Disciplinar & Advertências', value: 'advertencias' },
          { name: '📝 Onboarding & Assinatura Gov.br', value: 'onboarding' },
          { name: '🎙️ Atas de Reunião com IA Gemini', value: 'reuniao' },
          { name: '🔒 Portal LGPD & Meus Dados', value: 'meusdados' },
          { name: '🛡️ Central de Apoio & Dúvidas', value: 'suporte' },
          { name: '📢 Central de Avisos & Agenda Google Calendar', value: 'avisos' },
          { name: '🔗 Encurtador de Links', value: 'encurtador' },
          { name: '📘 Documentação Completa do Sistema (v2.0)', value: 'completa' }
        )
    )
    .addStringOption((opt) =>
      opt
        .setName('duvida')
        .setDescription('Envie sua dúvida diretamente para a IA do Gemini responder com base nas regras do bot')
        .setRequired(false)
    ),

  async execute(interaction, { modulo = null, duvida = null, ephemeral = false } = {}) {
    const ehBotao = interaction.isButton?.();
    const isEphemeral = ephemeral || ehBotao;
    const moduloEscolhido = modulo || (interaction.options?.getString ? interaction.options.getString('modulo') : null);
    const duvidaInformada = duvida || (interaction.options?.getString ? interaction.options.getString('duvida') : null);

    // Se o usuário já enviou uma dúvida direta no comando slash
    if (duvidaInformada) {
      await interaction.deferReply({ ephemeral: isEphemeral });
      const respostaIA = await responderDuvidaComGemini(duvidaInformada, {
        modulo: moduloEscolhido,
        nomeUsuario: interaction.user.displayName || interaction.user.username,
      });

      const embedResposta = new EmbedBuilder()
        .setColor(0x2f6fed)
        .setTitle('🤖 CyberGuard Assist • Resposta da IA (Gemini)')
        .setDescription(`**Sua Dúvida:**\n> *${duvidaInformada}*\n\n**Orientações Oficiais:**\n${respostaIA}`)
        .setFooter({ text: 'Baseado na documentação oficial e regras regimentais do CyberGuard Bot.' });

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(moduloEscolhido ? `doc_btn_modulo_${moduloEscolhido}` : 'doc_btn_voltar_menu')
          .setLabel('Ver Manual em PDF e Simulação')
          .setStyle(ButtonStyle.Primary)
          .setEmoji('📄')
      );

      return interaction.editReply({ embeds: [embedResposta], components: [row] });
    }

    // Se um módulo específico foi selecionado no comando
    if (moduloEscolhido && MODULOS[moduloEscolhido]) {
      await interaction.deferReply({ ephemeral: isEphemeral });
      const painel = construirPainelModulo(moduloEscolhido);
      return interaction.editReply({
        embeds: [painel.embed],
        files: painel.attachments,
        components: [painel.selectRow, painel.rowAcoes],
      });
    }

    // Menu Geral Inicial
    const embedGeral = new EmbedBuilder()
      .setColor(0x2f6fed)
      .setTitle('🛡️ Central de Documentação e Manuais • CyberGuard Bot')
      .setDescription(
        'Bem-vindo(a) à **Central de Documentação Interativa do CyberGuard UTFPR**!\n\n' +
          'Selecione no menu abaixo o módulo que deseja aprender a utilizar. Você terá acesso ao **resumo operacional**, ' +
          '**simulações visuais da interface no Discord** e poderá baixar o **PDF oficial completo** compilado em alta resolução.\n\n' +
          'Caso continue com dúvidas, você pode perguntar diretamente ao **Gemini AI** clicando no botão verde!'
      )
      .addFields(
        {
          name: '🕒 Ponto Eletrônico & Gestão de Horas',
          value: 'Ponto manual e por voz (tolerância 60s), tarefas no Notion, checagem horária e ranking.',
          inline: true,
        },
        {
          name: '📜 Declaração de Voluntariado',
          value: 'Solicitação autônoma (4h/8h/10h), trâmite por e-mail com Prof. André e captura IMAP.',
          inline: true,
        },
        {
          name: '⚖️ Processo Disciplinar',
          value: 'Advertências (Leve/Média/Grave), prazo de 7 dias de defesa, fila automática e vigência 90d.',
          inline: true,
        },
        {
          name: '📝 Onboarding & Gov.br',
          value: '13 etapas na DM, AcroForm data, validação ICP-Brasil e integração com Google Drive/Notion.',
          inline: true,
        },
        {
          name: '🎙️ Atas com IA Gemini',
          value: 'Gravação em canais de voz, botão LGPD de Opt-out, transcrição e geração de atas em PDF.',
          inline: true,
        },
        {
          name: '🔒 Portal LGPD & Meus Dados',
          value: 'Acesso privativo (Art. 18 LGPD), criptografia AES-256-GCM e retificação de contatos.',
          inline: true,
        }
      )
      .setFooter({ text: 'Selecione um módulo abaixo para abrir a documentação detalhada com PDF.' });

    if (interaction.deferred || interaction.replied) {
      return interaction.followUp({
        embeds: [embedGeral],
        components: [construirMenuSelecao(), construirBotoesMenuPrincipal()],
        ephemeral: isEphemeral,
      });
    }

    return interaction.reply({
      embeds: [embedGeral],
      components: [construirMenuSelecao(), construirBotoesMenuPrincipal()],
      ephemeral: isEphemeral,
    });
  },

  async handleDocumentacaoInteraction(interaction) {
    // 1. Seleção no Menu Dropdown
    if (interaction.isStringSelectMenu() && interaction.customId === 'doc_select_modulo') {
      const moduloKey = interaction.values[0];
      await interaction.deferUpdate();
      const painel = construirPainelModulo(moduloKey);
      return interaction.editReply({
        embeds: [painel.embed],
        files: painel.attachments,
        components: [painel.selectRow, painel.rowAcoes],
      });
    }

    // 2. Botão Voltar ao Menu
    if (interaction.isButton() && interaction.customId === 'doc_btn_voltar_menu') {
      await interaction.deferUpdate();
      const embedGeral = new EmbedBuilder()
        .setColor(0x2f6fed)
        .setTitle('🛡️ Central de Documentação e Manuais • CyberGuard Bot')
        .setDescription(
          'Selecione no menu abaixo o módulo que deseja aprender a utilizar para acessar a prévia, ' +
            'a simulação da interface e o PDF oficial completo.'
        )
        .setFooter({ text: 'CyberGuard UTFPR • Documentação e Manuais Oficiais' });

      return interaction.editReply({
        embeds: [embedGeral],
        files: [],
        components: [construirMenuSelecao(), construirBotoesMenuPrincipal()],
      });
    }

    // 3. Botão Ver Documentação Completa
    if (interaction.isButton() && interaction.customId === 'doc_btn_ver_completa') {
      await interaction.deferUpdate();
      const painel = construirPainelModulo('completa');
      return interaction.editReply({
        embeds: [painel.embed],
        files: painel.attachments,
        components: [painel.selectRow, painel.rowAcoes],
      });
    }

    // 4. Botão Direto para Módulo Específico
    if (interaction.isButton() && interaction.customId.startsWith('doc_btn_modulo_')) {
      const modKey = interaction.customId.replace('doc_btn_modulo_', '');
      await interaction.deferUpdate();
      const painel = construirPainelModulo(modKey);
      return interaction.editReply({
        embeds: [painel.embed],
        files: painel.attachments,
        components: [painel.selectRow, painel.rowAcoes],
      });
    }

    // 5. Botão Abrir Modal de Dúvida com IA
    if (interaction.isButton() && (interaction.customId.startsWith('doc_btn_duvida_') || interaction.customId === 'doc_btn_perguntar_geral')) {
      const modKey = interaction.customId.startsWith('doc_btn_duvida_')
        ? interaction.customId.replace('doc_btn_duvida_', '')
        : 'geral';

      const modal = new ModalBuilder()
        .setCustomId(`modal_doc_duvida_${modKey}`)
        .setTitle('Tirar Dúvida com Gemini IA');

      const inputDuvida = new TextInputBuilder()
        .setCustomId('input_texto_duvida')
        .setLabel('Qual é a sua dúvida sobre o CyberGuard Bot?')
        .setPlaceholder('Ex.: Como funciona a checagem horária do ponto? Ou como assino no Gov.br?')
        .setStyle(TextInputStyle.Paragraph)
        .setMinLength(5)
        .setMaxLength(1000)
        .setRequired(true);

      modal.addComponents(new ActionRowBuilder().addComponents(inputDuvida));
      return interaction.showModal(modal);
    }

    // 6. Submissão do Modal de Dúvida
    if (interaction.isModalSubmit() && interaction.customId.startsWith('modal_doc_duvida_')) {
      const modKey = interaction.customId.replace('modal_doc_duvida_', '');
      const pergunta = interaction.fields.getTextInputValue('input_texto_duvida');

      await interaction.deferReply({ ephemeral: true });

      const respostaIA = await responderDuvidaComGemini(pergunta, {
        modulo: modKey !== 'geral' ? MODULOS[modKey]?.titulo : null,
        nomeUsuario: interaction.user.displayName || interaction.user.username,
      });

      const embedResposta = new EmbedBuilder()
        .setColor(0x2f6fed)
        .setTitle('🤖 CyberGuard Assist • Resposta da IA (Gemini)')
        .setDescription(`**Sua Pergunta:**\n> *${pergunta}*\n\n**Orientações Oficiais:**\n${respostaIA}`)
        .setFooter({ text: 'Precisa de mais detalhes? Consulte o PDF oficial do módulo correspondente.' });

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(modKey !== 'geral' && MODULOS[modKey] ? `doc_btn_modulo_${modKey}` : 'doc_btn_ver_completa')
          .setLabel('Visualizar PDF e Simulação Deste Módulo')
          .setStyle(ButtonStyle.Primary)
          .setEmoji('📄')
      );

      return interaction.editReply({ embeds: [embedResposta], components: [row] });
    }

    return false;
  },
};
