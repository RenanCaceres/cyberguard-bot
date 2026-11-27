#!/usr/bin/env node
'use strict';

/**
 * CyberGuard Bot — Verificador & Auto-Atualizador de Versão do Google Gemini
 *
 * Verifica se o modelo configurado em GEMINI_MODEL no .env está respondendo
 * corretamente (texto e áudio). Caso o modelo retorne erro de versão indisponível
 * (404 / descontinuado / não suportado) ou esteja fora do ar (503 / timeout / cota),
 * descobre automaticamente a melhor versão disponível na API do Google Gemini,
 * atualiza GEMINI_MODEL e GEMINI_FALLBACK_MODELS no .env e reinicia o bot no PM2
 * (--update-env) para colocar a nova versão rodando imediatamente.
 *
 * Uso:
 *   node scripts/atualizar-gemini.js                # Verifica e atualiza apenas se o modelo atual falhar
 *   node scripts/atualizar-gemini.js --check        # Apenas verifica saúde sem alterar .env nem reiniciar
 *   node scripts/atualizar-gemini.js --force        # Força busca pela melhor versão saudável e atualiza
 *   node scripts/atualizar-gemini.js --no-restart   # Atualiza .env sem reiniciar PM2
 *   node scripts/atualizar-gemini.js --json         # Saída estruturada em JSON
 *   node scripts/atualizar-gemini.js --restart-only [--delay-ms 12000]  # Reinício seguro PM2 (uso interno)
 */

const dotenv = require('dotenv');
dotenv.config();

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  getModeloAtivo,
  testarModelo,
  descobrirModelosSaudaveis,
  atualizarEnvGemini,
  esperar,
} = require('../src/geminiService');

const ROOT_DIR = path.resolve(__dirname, '..');
const ENV_PATH = path.join(ROOT_DIR, '.env');
const PM2_APP = process.env.DEPLOY_PM2_APP || 'cyberguard-bot';

function parseArgs(argv) {
  const args = {
    check: false,
    force: false,
    noRestart: false,
    restartOnly: false,
    json: false,
    delayMs: 0,
    somenteTexto: false,
  };

  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') args.check = true;
    else if (a === '--force') args.force = true;
    else if (a === '--no-restart') args.noRestart = true;
    else if (a === '--restart-only') args.restartOnly = true;
    else if (a === '--json') args.json = true;
    else if (a === '--somente-texto') args.somenteTexto = true;
    else if (a === '--delay-ms' && argv[i + 1]) {
      args.delayMs = Math.max(0, parseInt(argv[++i], 10) || 0);
    }
  }

  return args;
}

function reiniciarPm2SeDisponivel() {
  try {
    const jlistRaw = execFileSync('pm2', ['jlist'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const processos = JSON.parse(jlistRaw || '[]');
    const app = processos.find((p) => p.name === PM2_APP);

    if (!app) {
      return { reiniciado: false, motivo: `app PM2 "${PM2_APP}" não encontrado neste host` };
    }

    const envAtualizado = { ...process.env };
    if (fs.existsSync(ENV_PATH)) {
      const parsedEnv = dotenv.parse(fs.readFileSync(ENV_PATH, 'utf8'));
      if (parsedEnv.GEMINI_MODEL) envAtualizado.GEMINI_MODEL = parsedEnv.GEMINI_MODEL;
      if (parsedEnv.GEMINI_FALLBACK_MODELS) envAtualizado.GEMINI_FALLBACK_MODELS = parsedEnv.GEMINI_FALLBACK_MODELS;
    }

    execFileSync('pm2', ['restart', PM2_APP, '--update-env'], {
      cwd: ROOT_DIR,
      encoding: 'utf8',
      env: envAtualizado,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const jlistDepois = JSON.parse(
      execFileSync('pm2', ['jlist'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) || '[]'
    );
    const appDepois = jlistDepois.find((p) => p.name === PM2_APP);
    const status = appDepois?.pm2_env?.status || 'desconhecido';
    const restarts = appDepois?.pm2_env?.restart_time ?? '?';

    return {
      reiniciado: status === 'online',
      app: PM2_APP,
      status,
      restarts,
    };
  } catch (err) {
    if (err.code === 'ENOENT') {
      return { reiniciado: false, motivo: 'PM2 não está instalado neste host' };
    }
    return { reiniciado: false, motivo: err.message };
  }
}

async function main() {
  const args = parseArgs(process.argv);

  if (args.restartOnly) {
    if (args.delayMs > 0) {
      await esperar(args.delayMs);
    }
    const pm2Res = reiniciarPm2SeDisponivel();
    if (!args.json) {
      if (pm2Res.reiniciado) {
        console.log(`✅ [atualizar-gemini] PM2 reiniciado com sucesso: ${pm2Res.app} (${pm2Res.status}, restarts: ${pm2Res.restarts}).`);
      } else {
        console.log(`ℹ️  [atualizar-gemini] PM2 não reiniciado: ${pm2Res.motivo}`);
      }
    } else {
      console.log(JSON.stringify({ modo: 'restart-only', pm2: pm2Res }, null, 2));
    }
    process.exit(0);
  }

  if (!process.env.GEMINI_API_KEY) {
    const msg = 'GEMINI_API_KEY não encontrada no ambiente (.env).';
    if (args.json) console.log(JSON.stringify({ ok: false, erro: msg }, null, 2));
    else console.error(`❌ [atualizar-gemini] ${msg}`);
    process.exit(1);
  }

  const exigirAudio = !args.somenteTexto;
  const modeloAtual = getModeloAtivo();

  if (!args.json) {
    console.log(`🔍 [atualizar-gemini] Testando modelo atual: ${modeloAtual} (${exigirAudio ? 'texto + áudio' : 'texto'})...`);
  }

  const testeAtual = await testarModelo(modeloAtual, { exigirAudio, timeoutMs: 10000 });

  if (testeAtual.ok && !args.force) {
    const resumo = {
      ok: true,
      atualizado: false,
      modeloAtual,
      modelVersion: testeAtual.modelVersion,
      latenciaMs: testeAtual.latenciaMs,
    };
    if (args.json) {
      console.log(JSON.stringify(resumo, null, 2));
    } else {
      console.log(
        `✅ [atualizar-gemini] Modelo atual "${modeloAtual}" está respondendo normalmente ` +
          `(${testeAtual.latenciaMs}ms | versão efetiva: ${testeAtual.modelVersion}).`
      );
    }
    process.exit(0);
  }

  if (!testeAtual.ok && !args.json) {
    console.warn(
      `⚠️  [atualizar-gemini] Modelo "${modeloAtual}" falhou (status=${testeAtual.status}): ${testeAtual.erro}`
    );
  }

  if (args.check) {
    const resumo = {
      ok: testeAtual.ok,
      atualizado: false,
      modeloAtual,
      testeAtual,
    };
    if (args.json) console.log(JSON.stringify(resumo, null, 2));
    process.exit(testeAtual.ok ? 0 : 2);
  }

  if (!args.json) {
    console.log('🔄 [atualizar-gemini] Buscando e testando versões disponíveis na API do Google Gemini...');
  }

  const descoberta = await descobrirModelosSaudaveis({
    exigirAudio,
    maxFuncionais: 3,
    timeoutMs: 8000,
    modelosIgnorados: testeAtual.indisponivel ? [modeloAtual] : [],
  });

  if (!descoberta.funcionais.length) {
    const erroMsg = `Nenhum modelo Gemini saudável foi encontrado entre ${descoberta.candidatosAnalisados} candidatos.`;
    if (args.json) {
      console.log(JSON.stringify({ ok: false, erro: erroMsg, testes: descoberta.resultadosTeste }, null, 2));
    } else {
      console.error(`❌ [atualizar-gemini] ${erroMsg}`);
    }
    process.exit(1);
  }

  const melhor = descoberta.funcionais[0];
  const fallbacks = descoberta.funcionais.map((f) => f.modelo);
  const mudou = melhor.modelo !== modeloAtual;

  atualizarEnvGemini(melhor.modelo, fallbacks, ENV_PATH);

  let pm2Res = { reiniciado: false, motivo: 'pulado por --no-restart' };
  if (!args.noRestart) {
    pm2Res = reiniciarPm2SeDisponivel();
  }

  const resumoFinal = {
    ok: true,
    atualizado: true,
    mudou,
    modeloAnterior: modeloAtual,
    novoModelo: melhor.modelo,
    modelVersion: melhor.modelVersion,
    latenciaMs: melhor.latenciaMs,
    fallbacks,
    pm2: pm2Res,
  };

  if (args.json) {
    console.log(JSON.stringify(resumoFinal, null, 2));
  } else {
    console.log(`✅ [atualizar-gemini] .env atualizado com sucesso!`);
    console.log(`   • Anterior : ${modeloAtual}`);
    console.log(`   • Novo     : ${melhor.modelo} (versão efetiva: ${melhor.modelVersion} | ${melhor.latenciaMs}ms)`);
    console.log(`   • Fallbacks: ${fallbacks.join(', ')}`);
    if (pm2Res.reiniciado) {
      console.log(`🚀 [atualizar-gemini] PM2 reiniciado (${pm2Res.app} -> ${pm2Res.status}, restarts: ${pm2Res.restarts}) com a nova versão ativa!`);
    } else {
      console.log(`ℹ️  [atualizar-gemini] PM2: ${pm2Res.motivo}`);
    }
  }

  process.exit(0);
}

main().catch((err) => {
  console.error('❌ [atualizar-gemini] Erro inesperado:', err.message);
  process.exit(1);
});
