'use strict';

const dotenv = require('dotenv');
dotenv.config();

const fs = require('fs');
const path = require('path');
const os = require('os');
const axios = require('axios');
const cron = require('node-cron');
const { spawn } = require('child_process');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const ROOT_DIR = path.resolve(__dirname, '..');
const ENV_PATH_PADRAO = path.join(ROOT_DIR, '.env');

function lerVariaveisGeminiDoEnvFile(envPath = ENV_PATH_PADRAO) {
  try {
    if (!fs.existsSync(envPath)) return {};
    const parsed = dotenv.parse(fs.readFileSync(envPath, 'utf8'));
    const resultado = {};
    if (parsed.GEMINI_MODEL && parsed.GEMINI_MODEL.trim()) {
      resultado.GEMINI_MODEL = parsed.GEMINI_MODEL.trim();
      process.env.GEMINI_MODEL = resultado.GEMINI_MODEL;
    }
    if (parsed.GEMINI_FALLBACK_MODELS && parsed.GEMINI_FALLBACK_MODELS.trim()) {
      resultado.GEMINI_FALLBACK_MODELS = parsed.GEMINI_FALLBACK_MODELS.trim();
      process.env.GEMINI_FALLBACK_MODELS = resultado.GEMINI_FALLBACK_MODELS;
    }
    return resultado;
  } catch {
    return {};
  }
}

lerVariaveisGeminiDoEnvFile();
const SCRIPT_ATUALIZAR_GEMINI = path.join(ROOT_DIR, 'scripts', 'atualizar-gemini.js');
const LOCK_REINICIO_PM2 = path.join(os.tmpdir(), 'cyberguard-gemini-pm2-restart.lock');

const MODELO_PADRAO = 'gemini-3.6-flash';
const FALLBACKS_PADRAO = [
  'gemini-3.6-flash',
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-flash-lite-latest',
];

const COOLDOWN_AUTO_ATUALIZACAO_MS = 5 * 60 * 1000; // 5 minutos entre auto-descobertas
const COOLDOWN_REINICIO_PM2_MS = 10 * 60 * 1000; // 10 minutos entre reinícios automáticos no PM2

const REGEX_MODELO_ESPECIALIZADO =
  /(?:tts|image|nano-banana|lyria|robotics|computer-use|deep-research|antigravity|embedding|aqa|transcribe|customtools|live|veo|imagen|gemma)/i;

let genAIInstance = null;
let cachedApiKey = null;
let modeloAtivo = (process.env.GEMINI_MODEL || MODELO_PADRAO).trim();
let modelosFallback = parseListaModelos(process.env.GEMINI_FALLBACK_MODELS, FALLBACKS_PADRAO);
let ultimaAutoAtualizacaoEm = 0;
let promessaAtualizacao = null;
let verificadorOcupadoFn = null;
let cronMonitoramento = null;

function parseListaModelos(valorEnv, padrao = []) {
  const itens = String(valorEnv || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return Array.from(new Set([...itens, ...padrao]));
}

function getApiKey() {
  return (process.env.GEMINI_API_KEY || '').trim();
}

function getGenAI() {
  const key = getApiKey();
  if (!key) return null;
  if (!genAIInstance || cachedApiKey !== key) {
    genAIInstance = new GoogleGenerativeAI(key);
    cachedApiKey = key;
  }
  return genAIInstance;
}

function getModeloAtivo() {
  return modeloAtivo || (process.env.GEMINI_MODEL || MODELO_PADRAO).trim();
}

function getModelosCandidatos() {
  return Array.from(new Set([getModeloAtivo(), ...modelosFallback, ...FALLBACKS_PADRAO].filter(Boolean)));
}

function registrarVerificadorOcupado(fn) {
  if (typeof fn === 'function') {
    verificadorOcupadoFn = fn;
  }
}

function esperar(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extrairMensagemErro(err) {
  if (!err) return '';
  const partes = [
    err.message,
    err.statusText,
    err.code,
    err.status ? String(err.status) : '',
    err.response?.status ? String(err.response.status) : '',
    err.response?.data?.error?.message,
    err.response?.data?.error?.status,
  ].filter(Boolean);
  return partes.join(' | ');
}

function ehCotaDiariaEsgotada(err) {
  const msg = extrairMensagemErro(err);
  return (
    msg.includes('PerDay') ||
    msg.includes('GenerateRequestsPerDayPerProjectPerModel') ||
    /requests per day/i.test(msg)
  );
}

/**
 * Identifica erros de modelo inexistente, removido, descontinuado ou não suportado.
 */
function ehErroModeloIndisponivel(err) {
  const status = err?.status || err?.response?.status;
  const msg = extrairMensagemErro(err).toLowerCase();

  if (status === 404) return true;
  if (msg.includes('404') && (msg.includes('model') || msg.includes('not found'))) return true;
  if (msg.includes('no longer available')) return true;
  if (msg.includes('is not found for api version')) return true;
  if (msg.includes('not supported for generatecontent')) return true;
  if (msg.includes('not supported for this api version')) return true;
  if (msg.includes('deprecated') || msg.includes('retired') || msg.includes('decommissioned')) return true;
  if (msg.includes('unknown model') || msg.includes('invalid model')) return true;
  return false;
}

/**
 * Identifica sobrecarga (503), limite de taxa/cota (429) ou timeout que permitem tentar outro modelo.
 */
function ehErroFallbackModelo(err) {
  const status = err?.status || err?.response?.status;
  const msg = extrairMensagemErro(err).toLowerCase();

  if (ehErroModeloIndisponivel(err)) return true;
  if ([429, 500, 502, 503, 504].includes(status)) return true;
  if (
    msg.includes('503') ||
    msg.includes('unavailable') ||
    msg.includes('high demand') ||
    msg.includes('overloaded') ||
    msg.includes('429') ||
    msg.includes('resource_exhausted') ||
    msg.includes('quota') ||
    msg.includes('timeout') ||
    msg.includes('econnaborted') ||
    msg.includes('etimedout')
  ) {
    return true;
  }
  return false;
}

/**
 * Gera um buffer WAV silencioso mínimo (0.3s, 16kHz Mono 16-bit PCM) para validar suporte a áudio.
 */
function criarWavSilenciosoBase64() {
  const sampleRate = 16000;
  const numChannels = 1;
  const bitsPerSample = 16;
  const numSamples = Math.floor(sampleRate * 0.3);
  const dataSize = numSamples * numChannels * (bitsPerSample / 8);
  const buf = Buffer.alloc(44 + dataSize);

  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * numChannels * (bitsPerSample / 8), 28);
  buf.writeUInt16LE(numChannels * (bitsPerSample / 8), 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);

  return buf.toString('base64');
}

const WAV_SILENCIOSO_B64 = criarWavSilenciosoBase64();

/**
 * Calcula pontuação de prioridade para modelos retornados pela API do Gemini.
 * Prefere versões Flash estáveis mais recentes (ideais para texto + áudio e baixa latência).
 */
function calcularPontuacaoModelo(nome) {
  const n = nome.toLowerCase();

  let m = n.match(/^gemini-(\d+(?:\.\d+)?)-flash$/);
  if (m) return 1000 + parseFloat(m[1]) * 100;

  m = n.match(/^gemini-(\d+(?:\.\d+)?)-flash-lite$/);
  if (m) return 800 + parseFloat(m[1]) * 100;

  if (n === 'gemini-flash-latest') return 760;
  if (n === 'gemini-flash-lite-latest') return 720;

  m = n.match(/^gemini-(\d+(?:\.\d+)?)-flash-preview$/);
  if (m) return 600 + parseFloat(m[1]) * 100;

  m = n.match(/^gemini-(\d+(?:\.\d+)?)-flash-lite-preview$/);
  if (m) return 550 + parseFloat(m[1]) * 100;

  m = n.match(/^gemini-omni-(\d+(?:\.\d+)?)-flash$/);
  if (m) return 450 + parseFloat(m[1]) * 100;

  m = n.match(/^gemini-(\d+(?:\.\d+)?)-pro$/);
  if (m) return 300 + parseFloat(m[1]) * 100;

  if (n === 'gemini-pro-latest') return 260;

  if (/^gemini-/.test(n)) return 100;
  return 0;
}

/**
 * Lista modelos disponíveis na API do Google Gemini que suportam generateContent
 * e os ordena do mais recomendado ao menos recomendado.
 */
async function listarModelosDisponiveis(apiKey = getApiKey()) {
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY não configurada.');
  }

  const resp = await axios.get('https://generativelanguage.googleapis.com/v1beta/models', {
    params: { key: apiKey, pageSize: 100 },
    timeout: 15000,
  });

  const brutos = (resp.data?.models || [])
    .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
    .map((m) => String(m.name || '').replace(/^models\//, '').trim())
    .filter(Boolean);

  const filtrados = brutos.filter((nome) => /^gemini-/i.test(nome) && !REGEX_MODELO_ESPECIALIZADO.test(nome));

  return filtrados.sort((a, b) => calcularPontuacaoModelo(b) - calcularPontuacaoModelo(a));
}

/**
 * Testa a saúde real de um modelo Gemini (texto e opcionalmente áudio WAV).
 */
async function testarModelo(modelo, { apiKey = getApiKey(), exigirAudio = true, timeoutMs = 8000 } = {}) {
  if (!apiKey) {
    return { ok: false, modelo, status: 0, erro: 'GEMINI_API_KEY não configurada', indisponivel: false };
  }

  const inicio = Date.now();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelo)}:generateContent`;

  try {
    // Testa texto primeiro para economizar cota (só testa áudio se o modelo responder ao texto)
    const respTexto = await axios.post(
      url,
      { contents: [{ parts: [{ text: 'Responda apenas: OK' }] }] },
      { params: { key: apiKey }, timeout: timeoutMs }
    );

    const texto = respTexto.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    if (!texto) {
      return {
        ok: false,
        modelo,
        status: respTexto.status,
        erro: 'Resposta vazia no teste de texto',
        indisponivel: false,
      };
    }

    if (exigirAudio) {
      const respAudio = await axios.post(
        url,
        {
          contents: [
            {
              parts: [
                { inlineData: { mimeType: 'audio/wav', data: WAV_SILENCIOSO_B64 } },
                { text: 'Se o áudio for silêncio responda apenas [inaudível].' },
              ],
            },
          ],
        },
        { params: { key: apiKey }, timeout: timeoutMs }
      );

      const textoAudio = respAudio?.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      if (!textoAudio) {
        return {
          ok: false,
          modelo,
          status: respAudio?.status || 0,
          erro: 'Resposta vazia no teste de áudio',
          indisponivel: false,
        };
      }
    }

    return {
      ok: true,
      modelo,
      modelVersion: respTexto.data?.modelVersion || modelo,
      latenciaMs: Date.now() - inicio,
    };
  } catch (err) {
    const status = err.response?.status || err.code || 0;
    const msg = err.response?.data?.error?.message || err.message || 'Erro desconhecido';
    return {
      ok: false,
      modelo,
      status,
      erro: msg,
      indisponivel: ehErroModeloIndisponivel(err),
      cotaDiaria: ehCotaDiariaEsgotada(err),
      latenciaMs: Date.now() - inicio,
    };
  }
}

/**
 * Descobre os melhores modelos saudáveis disponíveis na API (em lotes paralelos de 6).
 */
async function descobrirModelosSaudaveis({
  apiKey = getApiKey(),
  exigirAudio = true,
  maxFuncionais = 3,
  timeoutMs = 8000,
  modelosIgnorados = [],
} = {}) {
  const ignorarSet = new Set(modelosIgnorados.filter(Boolean));
  const candidatos = (await listarModelosDisponiveis(apiKey)).filter((m) => !ignorarSet.has(m));
  const funcionais = [];
  const resultadosTeste = [];

  for (let i = 0; i < candidatos.length && funcionais.length < maxFuncionais; i += 6) {
    const lote = candidatos.slice(i, i + 6);
    const respostas = await Promise.all(
      lote.map((modelo) => testarModelo(modelo, { apiKey, exigirAudio, timeoutMs }))
    );

    for (const res of respostas) {
      resultadosTeste.push(res);
      if (res.ok) {
        funcionais.push(res);
      }
    }

    // Se já analisamos os 12 principais candidatos e temos ao menos 1 modelo funcional, não precisamos varrer modelos legados/pro
    if (i + 6 >= 12 && funcionais.length >= 1) {
      break;
    }
  }

  funcionais.sort((a, b) => calcularPontuacaoModelo(b.modelo) - calcularPontuacaoModelo(a.modelo));

  return {
    candidatosAnalisados: resultadosTeste.length,
    funcionais: funcionais.slice(0, maxFuncionais),
    resultadosTeste,
  };
}

/**
 * Atualiza GEMINI_MODEL e GEMINI_FALLBACK_MODELS no arquivo .env preservando todas as demais chaves.
 */
function atualizarEnvGemini(novoModelo, novosFallbacks = [], envPath = ENV_PATH_PADRAO) {
  const modeloLimpo = String(novoModelo || '').trim();
  if (!modeloLimpo) return false;

  const listaFallbacks = Array.from(
    new Set([modeloLimpo, ...(novosFallbacks || [])].map((s) => String(s).trim()).filter(Boolean))
  );
  const valorFallbacks = listaFallbacks.join(',');

  let conteudo = '';
  if (fs.existsSync(envPath)) {
    conteudo = fs.readFileSync(envPath, 'utf8');
  }

  const linhas = conteudo ? conteudo.split(/\r?\n/) : [];
  let encontrouModel = false;
  let encontrouFallbacks = false;
  let indiceModel = -1;

  for (let i = 0; i < linhas.length; i++) {
    if (/^\s*GEMINI_MODEL\s*=/.test(linhas[i])) {
      linhas[i] = `GEMINI_MODEL=${modeloLimpo}`;
      encontrouModel = true;
      indiceModel = i;
    } else if (/^\s*GEMINI_FALLBACK_MODELS\s*=/.test(linhas[i])) {
      linhas[i] = `GEMINI_FALLBACK_MODELS=${valorFallbacks}`;
      encontrouFallbacks = true;
    }
  }

  if (!encontrouModel) {
    linhas.push(`GEMINI_MODEL=${modeloLimpo}`);
    indiceModel = linhas.length - 1;
  }

  if (!encontrouFallbacks) {
    linhas.splice(indiceModel + 1, 0, `GEMINI_FALLBACK_MODELS=${valorFallbacks}`);
  }

  const conteudoFinal = linhas.join('\n').replace(/\n*$/, '\n');
  const tmpPath = `${envPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, conteudoFinal, 'utf8');
  fs.renameSync(tmpPath, envPath);

  process.env.GEMINI_MODEL = modeloLimpo;
  process.env.GEMINI_FALLBACK_MODELS = valorFallbacks;
  modeloAtivo = modeloLimpo;
  modelosFallback = listaFallbacks;

  return true;
}

/**
 * Agenda reinício seguro no PM2 (em processo destacado) após atualização automática do .env,
 * respeitando cooldown e aguardando interações ativas finalizarem.
 */
function agendarReinicioPm2SeAplicavel({ delayMs = 12000, motivo = 'atualização automática de modelo Gemini' } = {}) {
  if (process.env.GEMINI_AUTO_RESTART_PM2 === 'false') {
    console.log('[gemini] Auto-restart PM2 desativado por GEMINI_AUTO_RESTART_PM2=false.');
    return false;
  }

  // Só agenda reinício automático se estivermos rodando sob PM2 (ou se forçado via env)
  const rodandoSobPm2 = Boolean(process.env.pm_id !== undefined || process.env.PM2_HOME);
  if (!rodandoSobPm2 && process.env.GEMINI_FORCE_PM2_RESTART !== 'true') {
    console.log('[gemini] Processo fora do PM2 — modelo atualizado em memória e no .env sem restart externo.');
    return false;
  }

  // Não interrompe gravação de voz de reunião em andamento
  if (verificadorOcupadoFn) {
    try {
      if (verificadorOcupadoFn()) {
        console.warn('[gemini] Gravação/tarefa crítica ativa — novo modelo já está ativo em memória e no .env; restart do PM2 adiado.');
        return false;
      }
    } catch (_) {}
  }

  // Cooldown anti-loop de restart
  try {
    if (fs.existsSync(LOCK_REINICIO_PM2)) {
      const ultimaTs = parseInt(fs.readFileSync(LOCK_REINICIO_PM2, 'utf8').trim(), 10) || 0;
      if (Date.now() - ultimaTs < COOLDOWN_REINICIO_PM2_MS) {
        console.warn('[gemini] Cooldown de restart PM2 ativo — ignorando reinício redundante.');
        return false;
      }
    }
    fs.writeFileSync(LOCK_REINICIO_PM2, String(Date.now()), 'utf8');
  } catch (_) {}

  if (!fs.existsSync(SCRIPT_ATUALIZAR_GEMINI)) {
    console.warn('[gemini] Script scripts/atualizar-gemini.js não encontrado para auto-restart.');
    return false;
  }

  console.log(`[gemini] Agendando reinício seguro do PM2 em ${Math.round(delayMs / 1000)}s (${motivo})...`);
  const child = spawn(
    process.execPath,
    [SCRIPT_ATUALIZAR_GEMINI, '--restart-only', '--delay-ms', String(delayMs)],
    {
      cwd: ROOT_DIR,
      detached: true,
      stdio: 'ignore',
      env: process.env,
    }
  );
  child.unref();
  return true;
}

/**
 * Executa descoberta automática do melhor modelo funcional, atualiza o .env
 * e opcionalmente agenda o restart no PM2 para colocar a nova versão rodando.
 */
async function descobrirEAtualizarModelo({
  motivo = 'erro de indisponibilidade do modelo atual',
  exigirAudio = true,
  reiniciarPm2 = true,
  forcar = false,
  envPath = ENV_PATH_PADRAO,
  modelosIgnorados = [],
} = {}) {
  const agora = Date.now();
  if (!forcar && promessaAtualizacao) {
    return promessaAtualizacao;
  }

  if (!forcar && agora - ultimaAutoAtualizacaoEm < COOLDOWN_AUTO_ATUALIZACAO_MS) {
    return {
      atualizado: false,
      motivo: 'cooldown_ativo',
      modeloAnterior: getModeloAtivo(),
      novoModelo: getModeloAtivo(),
      fallbacks: getModelosCandidatos(),
    };
  }

  const executar = async () => {
    const modeloAnterior = getModeloAtivo();
    console.warn(`[gemini] Iniciando descoberta automática de nova versão Gemini (motivo: ${motivo})...`);

    const descoberta = await descobrirModelosSaudaveis({
      exigirAudio,
      maxFuncionais: 3,
      modelosIgnorados,
    });

    if (!descoberta.funcionais.length) {
      throw new Error(
        `Nenhum modelo Gemini saudável encontrado dentre ${descoberta.candidatosAnalisados} candidatos testados.`
      );
    }

    const melhor = descoberta.funcionais[0];
    const novosFallbacks = descoberta.funcionais.map((f) => f.modelo);
    const mudou = melhor.modelo !== modeloAnterior;

    atualizarEnvGemini(melhor.modelo, novosFallbacks, envPath);
    ultimaAutoAtualizacaoEm = Date.now();

    console.log(
      `[gemini] ✅ Modelo atualizado automaticamente: ${modeloAnterior} -> ${melhor.modelo} ` +
        `(versão real: ${melhor.modelVersion}, latência: ${melhor.latenciaMs}ms | fallbacks: ${novosFallbacks.join(', ')})`
    );

    let reinicioAgendado = false;
    if (reiniciarPm2 && (mudou || forcar)) {
      reinicioAgendado = agendarReinicioPm2SeAplicavel({
        motivo: `${modeloAnterior} -> ${melhor.modelo}`,
      });
    }

    return {
      atualizado: true,
      mudou,
      modeloAnterior,
      novoModelo: melhor.modelo,
      modelVersion: melhor.modelVersion,
      latenciaMs: melhor.latenciaMs,
      fallbacks: novosFallbacks,
      reinicioAgendado,
      candidatosAnalisados: descoberta.candidatosAnalisados,
    };
  };

  promessaAtualizacao = executar().finally(() => {
    promessaAtualizacao = null;
  });

  return promessaAtualizacao;
}

/**
 * Executa uma chamada ao Gemini com fallback automático entre modelos e
 * auto-atualização permanente (.env + restart PM2) quando o modelo configurado
 * não estiver mais disponível (404/descontinuado) ou todos os modelos falharem.
 */
async function executarComModeloGemini(
  fnPorModelo,
  {
    contexto = 'gemini',
    exigirAudio = false,
    tentativasPorModelo = 1,
    esperaBaseMs = 3000,
    reiniciarPm2 = true,
  } = {}
) {
  const genAI = getGenAI();
  if (!genAI) {
    throw new Error('GEMINI_API_KEY não configurada neste ambiente.');
  }

  const candidatos = getModelosCandidatos();
  const primarioInicial = candidatos[0];
  let ultimoErro = null;
  let primarioIndisponivel = false;
  let todosFalharam = true;
  const modelosComErro = [];

  for (const modeloNome of candidatos) {
    for (let tentativa = 0; tentativa < tentativasPorModelo; tentativa++) {
      try {
        const resultado = await fnPorModelo(genAI, modeloNome);
        todosFalharam = false;

        // Se o modelo primário estava indisponível (404/deprecated) mas um fallback atendeu,
        // ainda disparamos atualização permanente em background para trocar o modelo quebrado!
        if (primarioIndisponivel) {
          descobrirEAtualizarModelo({
            motivo: `modelo primário ${primarioInicial} indisponível (atendido por fallback ${modeloNome})`,
            exigirAudio: true,
            reiniciarPm2,
            modelosIgnorados: [primarioInicial],
          }).catch((e) => console.warn(`[${contexto}] Falha na auto-atualização em background:`, e.message));
        }

        return {
          resultado,
          modeloUsado: modeloNome,
          atualizadoAutomaticamente: false,
        };
      } catch (err) {
        ultimoErro = err;
        const msgErro = extrairMensagemErro(err);

        if (ehCotaDiariaEsgotada(err)) {
          console.warn(`[${contexto}] Cota diária esgotada no modelo ${modeloNome}: ${msgErro}`);
          modelosComErro.push(modeloNome);
          break; // tenta próximo modelo (modelos diferentes podem ter cota separada)
        }

        if (ehErroModeloIndisponivel(err)) {
          console.error(`[${contexto}] Modelo ${modeloNome} indisponível/descontinuado: ${msgErro}`);
          modelosComErro.push(modeloNome);
          if (modeloNome === primarioInicial) {
            primarioIndisponivel = true;
          }
          break; // não adianta dar retry no mesmo modelo indisponível
        }

        const ehTransitorio = ehErroFallbackModelo(err);
        if (!ehTransitorio) {
          throw err; // erro de payload/prompt/auth não relacionado ao modelo
        }

        const ultimaTentativa = tentativa >= tentativasPorModelo - 1;
        if (!ultimaTentativa) {
          const espera = esperaBaseMs * 2 ** tentativa + Math.random() * 1000;
          console.warn(
            `[${contexto}] Modelo ${modeloNome} sobrecarregado/rate-limit — tentativa ${tentativa + 1}/${tentativasPorModelo}, aguardando ${Math.round(espera / 1000)}s.`
          );
          await esperar(espera);
        } else {
          console.warn(`[${contexto}] Modelo ${modeloNome} falhou após ${tentativasPorModelo} tentativa(s): ${msgErro}`);
          modelosComErro.push(modeloNome);
        }
      }
    }
  }

  // Se chegou aqui, todos os candidatos conhecidos falharam (ou modelo primário deu 404).
  // Executa descoberta automática na API do Google, atualiza .env, agenda PM2 e tenta uma última vez!
  if (todosFalharam && ultimoErro && (primarioIndisponivel || ehErroFallbackModelo(ultimoErro))) {
    try {
      const infoAtualizacao = await descobrirEAtualizarModelo({
        motivo: extrairMensagemErro(ultimoErro).slice(0, 180),
        exigirAudio: true,
        reiniciarPm2,
        modelosIgnorados: modelosComErro,
      });

      if (infoAtualizacao?.novoModelo) {
        const resultado = await fnPorModelo(genAI, infoAtualizacao.novoModelo);
        return {
          resultado,
          modeloUsado: infoAtualizacao.novoModelo,
          atualizadoAutomaticamente: true,
          infoAtualizacao,
        };
      }
    } catch (errAuto) {
      console.error(`[${contexto}] Auto-atualização de modelo Gemini falhou:`, errAuto.message);
    }
  }

  throw ultimoErro || new Error('Falha ao obter resposta do Google Gemini.');
}

/**
 * Inicia cron proativo diário (padrão: 04:00) para verificar se o modelo configurado
 * continua saudável e atualizar automaticamente caso a versão seja descontinuada.
 */
function iniciarMonitoramentoGemini() {
  if (!getApiKey()) {
    console.warn('[gemini-monitor] GEMINI_API_KEY ausente — monitoramento automático de versão não iniciado.');
    return null;
  }

  if (cronMonitoramento) return cronMonitoramento;

  const expressaoCron = process.env.CRON_GEMINI_CHECK || '0 4 * * *';
  const verificarSaude = async (origem) => {
    const atual = getModeloAtivo();
    // No healthcheck rotineiro usa 1 requisição (texto) para poupar a cota diária gratuita
    const res = await testarModelo(atual, { exigirAudio: false, timeoutMs: 10000 });
    if (res.ok) {
      console.log(`[gemini-monitor] (${origem}) ✅ Modelo ${atual} operacional (${res.latenciaMs}ms, versão real: ${res.modelVersion}).`);
      return;
    }

    // Se for apenas cota diária esgotada no plano gratuito, não precisa sobrescrever o modelo padrão no healthcheck
    if (res.cotaDiaria) {
      console.warn(`[gemini-monitor] (${origem}) ⚠️ Cota diária atingida em ${atual}; fallbacks em memória serão usados nas próximas chamadas.`);
      return;
    }

    console.warn(
      `[gemini-monitor] (${origem}) ⚠️ Modelo ${atual} falhou (${res.status}): ${res.erro}. Acionando auto-atualização...`
    );
    try {
      await descobrirEAtualizarModelo({
        motivo: `healthcheck ${origem} falhou (${res.status}): ${res.erro}`,
        exigirAudio: true,
        reiniciarPm2: true,
        modelosIgnorados: res.indisponivel ? [atual] : [],
      });
    } catch (err) {
      console.error(`[gemini-monitor] (${origem}) Falha ao auto-atualizar Gemini:`, err.message);
    }
  };

  // Validação leve 15 segundos após inicialização do bot
  setTimeout(() => {
    verificarSaude('startup').catch((e) => console.error('[gemini-monitor] Erro no check de startup:', e.message));
  }, 15_000).unref();

  if (cron.validate(expressaoCron)) {
    cronMonitoramento = cron.schedule(expressaoCron, () => {
      verificarSaude('cron').catch((e) => console.error('[gemini-monitor] Erro no check agendado:', e.message));
    });
    console.log(`[gemini-monitor] Monitoramento automático de versão Gemini ativo (cron: ${expressaoCron} | modelo: ${getModeloAtivo()}).`);
  }

  return cronMonitoramento;
}

module.exports = {
  MODELO_PADRAO,
  FALLBACKS_PADRAO,
  getGenAI,
  getModeloAtivo,
  getModelosCandidatos,
  registrarVerificadorOcupado,
  esperar,
  ehCotaDiariaEsgotada,
  ehErroModeloIndisponivel,
  ehErroFallbackModelo,
  listarModelosDisponiveis,
  testarModelo,
  descobrirModelosSaudaveis,
  atualizarEnvGemini,
  agendarReinicioPm2SeAplicavel,
  descobrirEAtualizarModelo,
  executarComModeloGemini,
  iniciarMonitoramentoGemini,
};
