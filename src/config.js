require('dotenv').config();

module.exports = {
  discordToken: process.env.DISCORD_TOKEN,
  clientId: process.env.DISCORD_CLIENT_ID,
  hierarquiaChannelId: process.env.HIERARQUIA_CHANNEL_ID || '',
  presidenteId: process.env.PRESIDENTE_ID || '',
  vicePresidenteId: process.env.VICE_PRESIDENTE_ID || process.env.PURPLE_TEAM_ID || '',
  purpleTeamId: process.env.PURPLE_TEAM_ID || '',
  roleHackingEticoId: process.env.ROLE_HACKING_ETICO_ID || '',
  categoriaHackingEticoId: process.env.CATEGORIA_HACKING_ETICO_ID || '',
  roleEducacionalId: process.env.ROLE_EDUCACIONAL_ID || '',
  categoriaEducacionalId: process.env.CATEGORIA_EDUCACIONAL_ID || '',
  roleDesenvolvimentoId: process.env.ROLE_DESENVOLVIMENTO_ID || '',
  categoriaDesenvolvimentoId: process.env.CATEGORIA_DESENVOLVIMENTO_ID || '',
  rolesArea: {
    'Hacking Ético': process.env.ROLE_HACKING_ETICO_ID || '',
    'Hacking Etico': process.env.ROLE_HACKING_ETICO_ID || '',
    'Educacional': process.env.ROLE_EDUCACIONAL_ID || '',
    'Desenvolvimento': process.env.ROLE_DESENVOLVIMENTO_ID || '',
  },
  categoriasArea: {
    'Hacking Ético': process.env.CATEGORIA_HACKING_ETICO_ID || '',
    'Hacking Etico': process.env.CATEGORIA_HACKING_ETICO_ID || '',
    'Educacional': process.env.CATEGORIA_EDUCACIONAL_ID || '',
    'Desenvolvimento': process.env.CATEGORIA_DESENVOLVIMENTO_ID || '',
  },
  lideresTime: (() => {
    try {
      return JSON.parse(process.env.LIDERES_TIME_JSON || '{}');
    } catch {
      return {};
    }
  })(),
  roleLiderNome: process.env.ROLE_LIDER_NOME || 'Líderes',
  roleViceLiderId: process.env.ROLE_VICE_LIDER_ID || '',
  roleViceLiderNome: process.env.ROLE_VICE_LIDER_NOME || 'Vice-Líder',
  guildId: process.env.GUILD_ID,
  channelRhId: process.env.CHANNEL_RH_ID,
  channelBoasVindasId: process.env.CHANNEL_BOASVINDAS_ID || '',
  roleRhNome: process.env.ROLE_RH_NOME || 'Recursos Humanos',
  roleAprovadoNome: process.env.ROLE_APROVADO_NOME || '',
  roleEntusiastaNome: process.env.ROLE_ENTUSIASTA_NOME || 'Entusiasta',
  inviteEntusiastaCodes: (process.env.INVITE_ENTUSIASTA_CODES || process.env.INVITE_ENTUSIASTA_CODE || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  channelEntusiastaId: process.env.CHANNEL_ENTUSIASTA_ID || '',
  categoriaEntusiastaId: process.env.CATEGORIA_ENTUSIASTA_ID || '',
  areasInteresse: (() => {
    const brutas = (
      process.env.AREAS_INTERESSE ||
      'Social Media & Copy,Recursos Humanos,Design,Hardware Hacking,Hacking Ético,Educacional,Desenvolvimento'
    )
      .split(',')
      .map((a) => a.trim())
      .filter(Boolean);

    const normalizadas = brutas.map((area) => {
      const a = area.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      if (a === 'red team' || a === 'blue team' || a === 'observatorio' || a === 'hacking etico') {
        return 'Hacking Ético';
      }
      if (a === 'social media' || a === 'social media & copy') {
        return 'Social Media & Copy';
      }
      if (a === 'educacional') {
        return 'Educacional';
      }
      if (a === 'desenvolvimento') {
        return 'Desenvolvimento';
      }
      return area;
    });

    return Array.from(new Set(normalizadas));
  })(),
  expulsarAoRejeitar: process.env.EXPULSAR_AO_REJEITAR !== 'false',
  notionVoluntariadoUrl: process.env.NOTION_VOLUNTARIADO_URL || '',
  notionHomeUrl: process.env.NOTION_HOME_URL || '',
  whatsappLink: process.env.WHATSAPP_LINK,
  whatsappLinksArea: (() => {
    try {
      return JSON.parse(process.env.WHATSAPP_LINKS_AREA || '{}');
    } catch (err) {
      console.error('WHATSAPP_LINKS_AREA no .env não é um JSON válido:', err.message);
      return {};
    }
  })(),
  googleSheets: {
    sheetId: process.env.GOOGLE_SHEET_ID || '',
    abaNome: process.env.GOOGLE_SHEET_ABA || 'Respostas ao formulário 1',
    serviceAccountEmail: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || '',
    privateKey: (process.env.GOOGLE_PRIVATE_KEY || '').replace(/\\n/g, '\n'),
  },
  googleDrive: {
    termosFolderId: process.env.GOOGLE_DRIVE_TERMOS_FOLDER_ID || '',
    declaracoesFolderId: process.env.GOOGLE_DRIVE_DECLARACOES_FOLDER_ID || '',
    comprovantesFolderId: process.env.GOOGLE_DRIVE_COMPROVANTES_FOLDER_ID || '',
  },
  kov: {
    logChannelId: process.env.KOV_LOG_CHANNEL_ID || '',
    botId: process.env.KOV_BOT_ID || '', // opcional: restringe a um bot específico
  },
  databaseUrl: process.env.DATABASE_URL,
  prazoDias: parseInt(process.env.PRAZO_DIAS || '7', 10),
  cronLembrete: process.env.CRON_LEMBRETE || '0 9 * * *',
  templateTermoPath: process.env.TEMPLATE_TERMO_PATH || './templates/termo_voluntariado.docx',
  tutorialGovbrPath: process.env.TUTORIAL_GOVBR_PATH || './docs/tutorial_assinatura_govbr.pdf',
  smtp: {
    host: process.env.SMTP_HOST,
    port: parseInt(process.env.SMTP_PORT || '587', 10),
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
    from: process.env.EMAIL_FROM,
    destinatarios: (process.env.EMAIL_DESTINATARIOS || '')
      .split(',')
      .map((e) => e.trim())
      .filter(Boolean),
    emailTermosDestinatario: process.env.EMAIL_TERMOS_DESTINATARIO || '',
    emailTermosCc: (process.env.EMAIL_TERMOS_CC || '')
      .split(',')
      .map((e) => e.trim())
      .filter(Boolean),
  },
  imap: {
    host: process.env.IMAP_HOST || 'imap.gmail.com',
    port: parseInt(process.env.IMAP_PORT || '993', 10),
    user: process.env.IMAP_USER || process.env.SMTP_USER,
    pass: process.env.IMAP_PASS || process.env.SMTP_PASS,
    tls: process.env.IMAP_TLS !== 'false',
  },
  emailProfessorCoordenador: process.env.EMAIL_PROFESSOR_COORDENADOR || '',
  canalDuvidasId: process.env.CANAL_DUVIDAS_ID || '',
  emailSuporteAdmin: process.env.EMAIL_SUPORTE_ADMIN || process.env.EMAIL_DESTINATARIOS || '',
  canalAvisosId: process.env.CANAL_AVISOS_ID || '',
  googleCalendarId: process.env.GOOGLE_CALENDAR_ID || 'primary',
  waha: {
    baseUrl: (process.env.WAHA_BASE_URL || '').replace(/\/+$/, ''),
    apiKey: process.env.WAHA_API_KEY || '',
    session: process.env.WAHA_SESSION || 'cyberguard',
    avisosTodosChatId: process.env.WAHA_AVISOS_TODOS_CHAT_ID || '',
    gruposSetores: (() => {
      try {
        return JSON.parse(process.env.WAHA_GRUPOS_SETORES_JSON || '{}');
      } catch (err) {
        console.error('WAHA_GRUPOS_SETORES_JSON no .env não é um JSON válido:', err.message);
        return {};
      }
    })(),
  },
  encurtador: {
    autoAtivo: process.env.ENCURTADOR_AUTO !== 'false',
    minTamanho: Math.max(15, parseInt(process.env.ENCURTADOR_MIN_TAMANHO || '28', 10) || 28),
    canaisIgnorados: (process.env.ENCURTADOR_CANAIS_IGNORADOS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    dominiosIgnorados: (process.env.ENCURTADOR_DOMINIOS_IGNORADOS || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  },
};
