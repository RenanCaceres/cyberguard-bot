'use strict';
const { SlashCommandBuilder } = require('discord.js');

// Tratamento real em src/ponto.js (handlePontoInteraction). Restrito a Líderes, RH e Administradores.
module.exports = {
  data: new SlashCommandBuilder()
    .setName('ferias-ponto')
    .setDescription('Configura o período de férias do projeto (ponto opcional e pausa de lembretes)'),
  async execute(interaction) {
    await require('../../src/ponto').handlePontoInteraction(interaction);
  },
};
