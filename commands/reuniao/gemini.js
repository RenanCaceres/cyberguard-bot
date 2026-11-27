'use strict';

const { concatenarWavsComSilencio } = require('./audioBatch');
const {
  esperar,
  ehCotaDiariaEsgotada,
  executarComModeloGemini,
} = require('../../src/geminiService');

if (!process.env.GEMINI_API_KEY) {
  console.warn('[reuniao] atenção: variável GEMINI_API_KEY não configurada.');
}

async function transcreverAudio(wavPath) {
  const audioReduzido = concatenarWavsComSilencio([wavPath]);
  const { resultado } = await executarComModeloGemini(
    async (genAI, modeloNome) => {
      const model = genAI.getGenerativeModel({ model: modeloNome });
      const result = await model.generateContent([
        { inlineData: { mimeType: 'audio/wav', data: audioReduzido.toString('base64') } },
        {
          text:
            'Transcreva este áudio em português do Brasil. Responda apenas com o texto ' +
            'transcrito, sem comentários, sem marcações e sem timestamps. Se o áudio estiver ' +
            'vazio, for só ruído ou inaudível, responda apenas "[inaudível]".',
        },
      ]);
      return result.response.text().trim();
    },
    {
      contexto: 'reuniao-audio',
      exigirAudio: true,
      tentativasPorModelo: 3,
      esperaBaseMs: 4000,
      reiniciarPm2: true,
    }
  );
  return resultado;
}

async function transcreverLote(wavPaths) {
  const n = wavPaths.length;
  if (n === 0) return [];
  if (n === 1) return [await transcreverAudio(wavPaths[0])];

  const audioCombinado = concatenarWavsComSilencio(wavPaths, 500);

  const prompt =
    `Este áudio contém ${n} trechos de fala diferentes, gravados em sequência e separados ` +
    `por um pequeno silêncio entre cada um. Transcreva CADA trecho individualmente, em ` +
    `português do Brasil, na ordem em que aparecem.\n\n` +
    `Responda EXATAMENTE no formato abaixo, uma linha por trecho, sem nenhum texto ` +
    `adicional antes ou depois, sem markdown:\n` +
    `1: [transcrição do trecho 1]\n` +
    `2: [transcrição do trecho 2]\n` +
    `...\n` +
    `${n}: [transcrição do trecho ${n}]\n\n` +
    `Se algum trecho estiver vazio, for só ruído ou inaudível, responda "[inaudível]" ` +
    `naquele número. Não pule nenhum número, mesmo que esteja em branco.`;

  const { resultado: textoResposta } = await executarComModeloGemini(
    async (genAI, modeloNome) => {
      const model = genAI.getGenerativeModel({ model: modeloNome });
      const result = await model.generateContent([
        { inlineData: { mimeType: 'audio/wav', data: audioCombinado.toString('base64') } },
        { text: prompt },
      ]);
      return result.response.text().trim();
    },
    {
      contexto: 'reuniao-lote',
      exigirAudio: true,
      tentativasPorModelo: 3,
      esperaBaseMs: 4000,
      reiniciarPm2: true,
    }
  );

  const porNumero = new Map();
  for (const linha of textoResposta.split('\n')) {
    const m = linha.match(/^\s*(\d+)\s*[:.\-]\s*(.*)$/);
    if (m) {
      porNumero.set(parseInt(m[1], 10), m[2].trim());
    }
  }

  const textos = [];
  for (let i = 1; i <= n; i++) {
    textos.push(porNumero.get(i) || '[erro na transcrição]');
  }
  return textos;
}

async function gerarAta(transcricaoFormatada, tituloReuniao) {
  const prompt = `Você é um assistente que gera atas de reunião a partir de uma transcrição bruta.

Reunião: ${tituloReuniao}

Transcrição (com falante e horário):
"""
${transcricaoFormatada}
"""

Gere uma ata estruturada em português, em Markdown, com as seções:

## Resumo
(um parágrafo curto resumindo o que foi discutido)

## Decisões
(lista com bullet points; se não houver decisões claras, escreva "Nenhuma decisão registrada")

## Itens de ação
(lista no formato "- [ ] Responsável: tarefa"; se não for possível identificar o responsável, deixe genérico)

## Pontos discutidos
(lista dos principais tópicos abordados, na ordem em que surgiram)

Seja objetivo e não invente informações que não estejam na transcrição.`;

  const { resultado } = await executarComModeloGemini(
    async (genAI, modeloNome) => {
      const model = genAI.getGenerativeModel({ model: modeloNome });
      const result = await model.generateContent(prompt);
      return result.response.text().trim();
    },
    {
      contexto: 'reuniao-ata',
      exigirAudio: false,
      tentativasPorModelo: 3,
      esperaBaseMs: 4000,
      reiniciarPm2: true,
    }
  );
  return resultado;
}

module.exports = { transcreverAudio, transcreverLote, gerarAta, esperar, ehCotaDiariaEsgotada };
