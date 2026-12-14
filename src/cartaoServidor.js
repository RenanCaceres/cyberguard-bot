'use strict';

const fs = require('fs');
const path = require('path');
const { createCanvas, loadImage, GlobalFonts } = require('@napi-rs/canvas');
const axios = require('axios');

const LARGURA = 1140;
const ALTURA = 360;

const FONTS_DIR = path.join(__dirname, '..', 'templates', 'fonts');

function registrarFonteSegura(arquivo, familia) {
  try {
    const caminho = path.join(FONTS_DIR, arquivo);
    if (fs.existsSync(caminho)) {
      GlobalFonts.registerFromPath(caminho, familia);
      return true;
    }
  } catch {
    // fallback automático para fontes do sistema
  }
  return false;
}

const temJakartaMed = registrarFonteSegura('PlusJakartaSans-500.ttf', 'CGJakartaMedium');
const temJakartaExtra = registrarFonteSegura('PlusJakartaSans-800.ttf', 'CGJakartaExtraBold');
const temMonoMed = registrarFonteSegura('JetBrainsMono-500.ttf', 'CGJetBrainsMono');
const temMonoBold = registrarFonteSegura('JetBrainsMono-700.ttf', 'CGJetBrainsMonoBold');
const temPoppinsBold = registrarFonteSegura('Poppins-700.ttf', 'CGPoppinsBold');

// Fallback para DejaVu caso alguma fonte OFL não esteja disponível
try {
  if (!temJakartaExtra || !temJakartaMed || !temPoppinsBold) {
    GlobalFonts.registerFromPath('/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', 'CGFallbackBold');
    GlobalFonts.registerFromPath('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', 'CGFallbackRegular');
  }
  if (!temMonoMed || !temMonoBold) {
    GlobalFonts.registerFromPath('/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf', 'CGFallbackMonoBold');
    GlobalFonts.registerFromPath('/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf', 'CGFallbackMono');
  }
} catch {
  // segue com a fonte padrão do ambiente
}

const FONT = {
  display: temJakartaExtra ? 'CGJakartaExtraBold' : 'CGFallbackBold, sans-serif',
  body: temJakartaMed ? 'CGJakartaMedium' : 'CGFallbackRegular, sans-serif',
  mono: temMonoMed ? 'CGJetBrainsMono' : 'CGFallbackMono, monospace',
  monoBold: temMonoBold ? 'CGJetBrainsMonoBold' : 'CGFallbackMonoBold, monospace',
  brand: temPoppinsBold ? 'CGPoppinsBold' : 'CGFallbackBold, sans-serif',
};

const emblemaCache = new Map();

async function carregarAvatarSeguro(avatarUrl) {
  if (!avatarUrl) return null;
  try {
    const buffer = avatarUrl.startsWith('http')
      ? Buffer.from((await axios.get(avatarUrl, { responseType: 'arraybuffer', timeout: 8000 })).data)
      : fs.readFileSync(avatarUrl);
    return await loadImage(buffer);
  } catch (err) {
    console.warn('[cartaoServidor] Não foi possível carregar avatar, usando fallback:', err.message);
    return null;
  }
}

function extrairIniciais(nome) {
  const partes = String(nome || '?')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (partes.length === 0) return '?';
  if (partes.length === 1) return partes[0].slice(0, 2).toUpperCase();
  return (partes[0][0] + partes[partes.length - 1][0]).toUpperCase();
}

function normalizarTagDiscord(discordTag) {
  const limpa = String(discordTag || '')
    .trim()
    .replace(/^@+/, '')
    .replace(/#0$/, '');
  return limpa ? `@${limpa}` : '';
}

function medirTextoComTracking(ctx, texto, tracking) {
  if (!tracking) return ctx.measureText(texto).width;
  let total = 0;
  for (let i = 0; i < texto.length; i++) {
    total += ctx.measureText(texto[i]).width;
    if (i < texto.length - 1) total += tracking;
  }
  return total;
}

function desenharTextoComTracking(ctx, texto, x, y, tracking = 0, align = 'left') {
  if (!tracking) {
    ctx.textAlign = align;
    ctx.fillText(texto, x, y);
    return;
  }
  const totalW = medirTextoComTracking(ctx, texto, tracking);
  let curX = x;
  if (align === 'right') curX = x - totalW;
  else if (align === 'center') curX = x - totalW / 2;

  ctx.textAlign = 'left';
  for (let i = 0; i < texto.length; i++) {
    ctx.fillText(texto[i], curX, y);
    curX += ctx.measureText(texto[i]).width + tracking;
  }
}

function quebrarNome(ctx, nome, maxLargura) {
  const limpo = String(nome || 'Integrante').trim();
  if (ctx.measureText(limpo).width <= maxLargura) return [limpo];

  const palavras = limpo.split(/\s+/);
  let linha1 = '';
  let i = 0;
  for (; i < palavras.length; i++) {
    const tentativa = linha1 ? `${linha1} ${palavras[i]}` : palavras[i];
    if (ctx.measureText(tentativa).width > maxLargura && linha1) break;
    linha1 = tentativa;
  }

  if (ctx.measureText(linha1).width > maxLargura) {
    while (linha1.length > 1 && ctx.measureText(linha1 + '…').width > maxLargura) {
      linha1 = linha1.slice(0, -1);
    }
    return [linha1 + '…'];
  }

  let linha2 = palavras.slice(i).join(' ');
  if (linha2 && ctx.measureText(linha2).width > maxLargura) {
    while (linha2.length > 1 && ctx.measureText(linha2 + '…').width > maxLargura) {
      linha2 = linha2.slice(0, -1);
    }
    linha2 += '…';
  }

  return linha2 ? [linha1, linha2] : [linha1];
}

function desenharMalhaHexagonal(ctx, corRGB) {
  ctx.save();
  const r = 24;
  const dx = r * 1.5;
  const dy = r * Math.sqrt(3);

  ctx.lineWidth = 1;
  for (let col = -1; col <= Math.ceil(LARGURA / dx) + 1; col++) {
    for (let row = -1; row <= Math.ceil(ALTURA / dy) + 1; row++) {
      const cx = col * dx;
      const cy = row * dy + (col % 2 === 0 ? 0 : dy / 2);

      const distRight = Math.hypot(cx - 965, cy - 180);
      const distLeft = Math.hypot(cx - 140, cy - 180);
      const distText = Math.hypot((cx - 535) * 0.75, (cy - 170) * 1.3);

      let alpha = 0.024;
      if (distRight < 340) alpha += (1 - distRight / 340) * 0.105;
      if (distLeft < 240) alpha += (1 - distLeft / 240) * 0.055;
      if (distText < 245) alpha *= 0.22 + 0.78 * (distText / 245);

      if (alpha < 0.014) continue;

      ctx.strokeStyle = `rgba(${corRGB}, ${alpha.toFixed(3)})`;
      ctx.beginPath();
      for (let k = 0; k < 6; k++) {
        const ang = (Math.PI / 3) * k;
        const px = cx + r * Math.cos(ang);
        const py = cy + r * Math.sin(ang);
        if (k === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.stroke();
    }
  }
  ctx.restore();
}

function desenharCircuitosPCB(ctx, corAccentRGB, corGlowHex) {
  ctx.save();

  const trilhas = [
    {
      pts: [[755, 0], [755, 34], [785, 64], [850, 64]],
      alpha: 0.22,
      glow: true,
    },
    {
      pts: [[795, 0], [795, 22], [818, 45], [886, 45]],
      alpha: 0.13,
      glow: false,
    },
    {
      pts: [[1140, 294], [1076, 294], [1052, 318], [970, 318]],
      alpha: 0.22,
      glow: true,
    },
    {
      pts: [[840, 360], [840, 330], [866, 304], [910, 304]],
      alpha: 0.16,
      glow: false,
    },
    {
      pts: [[0, 58], [52, 58], [74, 80], [98, 80]],
      alpha: 0.18,
      glow: false,
    },
    {
      pts: [[0, 308], [66, 308], [92, 282], [116, 282]],
      alpha: 0.18,
      glow: true,
    },
    {
      pts: [[1078, 134], [1106, 106], [1140, 106]],
      alpha: 0.20,
      glow: false,
    },
  ];

  for (const t of trilhas) {
    ctx.save();
    ctx.strokeStyle = `rgba(${corAccentRGB}, ${t.alpha})`;
    ctx.lineWidth = 1.6;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    t.pts.forEach(([x, y], idx) => {
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();

    const [ex, ey] = t.pts[t.pts.length - 1];
    if (ex > 10 && ex < LARGURA - 10 && ey > 10 && ey < ALTURA - 10) {
      if (t.glow) {
        ctx.shadowColor = corGlowHex;
        ctx.shadowBlur = 10;
      }
      ctx.fillStyle = `rgba(${corAccentRGB}, ${Math.min(0.85, t.alpha * 2.8)})`;
      ctx.beginPath();
      ctx.arc(ex, ey, 3.2, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = `rgba(${corAccentRGB}, ${t.alpha * 1.4})`;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(ex, ey, 6.2, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  ctx.restore();
}

// Emblema oficial da CyberGuard em vetor puro (guardião + escudo bipartido vazado)
function obterEmblemaCyberGuard(cacheKey, tamanho, gradStops, options = {}) {
  if (cacheKey && emblemaCache.has(cacheKey)) {
    return emblemaCache.get(cacheKey);
  }

  const {
    glowColor = null,
    glowBlur = 0,
    opacity = 1,
    rimHighlight = true,
    edgeStroke = null,
  } = options;

  const pad = Math.ceil(glowBlur * 1.5) + 14;
  const w = Math.ceil(tamanho * 0.74) + pad * 2;
  const h = Math.ceil(tamanho) + pad * 2;
  const off = createCanvas(w, h);
  const octx = off.getContext('2d');

  const shapeCanvas = createCanvas(w, h);
  const sctx = shapeCanvas.getContext('2d');

  const scale = tamanho / 420;
  const cx = w / 2;
  const cy = h / 2;

  sctx.save();
  sctx.translate(cx, cy);
  sctx.scale(scale, scale);

  const grad = sctx.createLinearGradient(-135, -210, 140, 210);
  for (const [stop, color] of gradStops) {
    grad.addColorStop(stop, color);
  }
  sctx.fillStyle = grad;

  // Cabeça (anel circular oco)
  sctx.beginPath();
  sctx.arc(0, -153.5, 55.5, 0, Math.PI * 2, false);
  sctx.arc(0, -153.5, 33.0, 0, Math.PI * 2, true);
  sctx.closePath();
  sctx.fill();

  // Ombros do guardião
  sctx.beginPath();
  sctx.moveTo(-98, -50);
  sctx.bezierCurveTo(-72, -84, -36, -95, 0, -95);
  sctx.bezierCurveTo(36, -95, 72, -84, 98, -50);
  sctx.lineTo(98, -32);
  sctx.lineTo(-98, -32);
  sctx.closePath();
  sctx.fill();

  // Sutil vinco entre ombros e escudo
  sctx.save();
  sctx.globalCompositeOperation = 'source-atop';
  const neckShadow = sctx.createLinearGradient(0, -86, 0, -52);
  neckShadow.addColorStop(0, 'rgba(0,0,0,0)');
  neckShadow.addColorStop(1, 'rgba(0,0,0,0.22)');
  sctx.fillStyle = neckShadow;
  sctx.fillRect(-110, -96, 220, 44);
  sctx.restore();

  // Escudo oficial externo
  sctx.fillStyle = grad;
  sctx.beginPath();
  sctx.moveTo(0, -68);
  sctx.quadraticCurveTo(74, -64, 141, -43);
  sctx.bezierCurveTo(143, 52, 102, 152, 0, 210);
  sctx.bezierCurveTo(-102, 152, -143, 52, -141, -43);
  sctx.quadraticCurveTo(-74, -64, 0, -68);
  sctx.closePath();
  sctx.fill();

  // Recorte vazado na metade direita (assinatura visual oficial da CyberGuard)
  sctx.save();
  sctx.globalCompositeOperation = 'destination-out';
  sctx.beginPath();
  sctx.moveTo(0, -48);
  sctx.quadraticCurveTo(56, -37, 107, -14);
  sctx.bezierCurveTo(106, 56, 74, 128, 0, 171);
  sctx.closePath();
  sctx.fill();
  sctx.restore();

  if (rimHighlight) {
    sctx.save();
    sctx.globalCompositeOperation = 'source-atop';
    const spec = sctx.createLinearGradient(-145, -190, 95, 110);
    spec.addColorStop(0, 'rgba(255,255,255,0.44)');
    spec.addColorStop(0.45, 'rgba(255,255,255,0.08)');
    spec.addColorStop(0.55, 'rgba(255,255,255,0)');
    spec.addColorStop(1, 'rgba(0,0,0,0.12)');
    sctx.fillStyle = spec;
    sctx.fillRect(-160, -220, 320, 440);
    sctx.restore();
  }

  if (edgeStroke) {
    sctx.save();
    sctx.strokeStyle = edgeStroke;
    sctx.lineWidth = 3.2;
    sctx.lineJoin = 'round';
    sctx.beginPath();
    sctx.moveTo(0, -68);
    sctx.quadraticCurveTo(74, -64, 141, -43);
    sctx.bezierCurveTo(143, 52, 102, 152, 0, 210);
    sctx.bezierCurveTo(-102, 152, -143, 52, -141, -43);
    sctx.quadraticCurveTo(-74, -64, 0, -68);
    sctx.closePath();
    sctx.stroke();

    sctx.beginPath();
    sctx.arc(0, -153.5, 55.5, 0, Math.PI * 2);
    sctx.stroke();
    sctx.restore();
  }

  sctx.restore();

  octx.save();
  octx.globalAlpha = opacity;
  if (glowColor && glowBlur > 0) {
    octx.shadowColor = glowColor;
    octx.shadowBlur = glowBlur;
    octx.shadowOffsetX = 0;
    octx.shadowOffsetY = 5;
  }
  octx.drawImage(shapeCanvas, 0, 0);
  octx.restore();

  if (cacheKey) {
    emblemaCache.set(cacheKey, off);
  }
  return off;
}

function desenharIconePortal(ctx, cx, cy, ehEntrada, cor) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.strokeStyle = cor;
  ctx.lineWidth = 2.8;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (ehEntrada) {
    ctx.beginPath();
    ctx.moveTo(1, -10);
    ctx.lineTo(7, -10);
    ctx.quadraticCurveTo(11, -10, 11, -6);
    ctx.lineTo(11, 6);
    ctx.quadraticCurveTo(11, 10, 7, 10);
    ctx.lineTo(1, 10);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(-11, 0);
    ctx.lineTo(4, 0);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(-1.5, -5.5);
    ctx.lineTo(4.5, 0);
    ctx.lineTo(-1.5, 5.5);
    ctx.stroke();
  } else {
    ctx.beginPath();
    ctx.moveTo(-1, -10);
    ctx.lineTo(-7, -10);
    ctx.quadraticCurveTo(-11, -10, -11, -6);
    ctx.lineTo(-11, 6);
    ctx.quadraticCurveTo(-11, 10, -7, 10);
    ctx.lineTo(-1, 10);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(-3, 0);
    ctx.lineTo(11, 0);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(5.5, -5.5);
    ctx.lineTo(11.5, 0);
    ctx.lineTo(5.5, 5.5);
    ctx.stroke();
  }

  ctx.restore();
}

function desenharCantoneirasHUD(ctx, x, y, w, h, len, cor) {
  ctx.save();
  ctx.strokeStyle = cor;
  ctx.lineWidth = 2;
  ctx.lineCap = 'square';

  const cantos = [
    [[x, y + len], [x, y], [x + len, y]],
    [[x + w - len, y], [x + w, y], [x + w, y + len]],
    [[x, y + h - len], [x, y + h], [x + len, y + h]],
    [[x + w - len, y + h], [x + w, y + h], [x + w, y + h - len]],
  ];

  for (const [[x1, y1], [x2, y2], [x3, y3]] of cantos) {
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.lineTo(x3, y3);
    ctx.stroke();
  }
  ctx.restore();
}

function desenharImagemCover(ctx, img, x, y, w, h) {
  const imgRatio = img.width / img.height;
  const boxRatio = w / h;
  let sx = 0;
  let sy = 0;
  let sw = img.width;
  let sh = img.height;
  if (imgRatio > boxRatio) {
    sw = img.height * boxRatio;
    sx = (img.width - sw) / 2;
  } else {
    sh = img.width / boxRatio;
    sy = (img.height - sh) / 2;
  }
  ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h);
}

function desenharAvatarFallback(ctx, cx, cy, r, nome, ehEntrada) {
  const grad = ctx.createLinearGradient(cx - r, cy - r, cx + r, cy + r);
  if (ehEntrada) {
    grad.addColorStop(0, '#1e3a8a');
    grad.addColorStop(1, '#0284c7');
  } else {
    grad.addColorStop(0, '#78350f');
    grad.addColorStop(1, '#d97706');
  }
  ctx.fillStyle = grad;
  ctx.fillRect(cx - r, cy - r, r * 2, r * 2);

  ctx.fillStyle = '#ffffff';
  ctx.font = `54px ${FONT.display}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(extrairIniciais(nome), cx, cy + 2);
}

async function gerarCartao({ tipo, nome, discordTag, avatarUrl, area = null, ehLider = false }) {
  const canvas = createCanvas(LARGURA, ALTURA);
  const ctx = canvas.getContext('2d');

  const ehEntrada = tipo === 'entrada';
  const chaveTema = ehEntrada ? 'entrada' : 'saida';

  const tema = ehEntrada
    ? {
        bgStops: [
          [0, '#040814'],
          [0.48, '#08142E'],
          [1, '#0B2252'],
        ],
        orbRight: ['rgba(0, 114, 255, 0.44)', 'rgba(14, 165, 233, 0.16)', 'rgba(0, 0, 0, 0)'],
        orbLeft: ['rgba(56, 189, 248, 0.24)', 'rgba(37, 99, 235, 0.10)', 'rgba(0, 0, 0, 0)'],
        orbTop: ['rgba(99, 102, 241, 0.14)', 'rgba(0, 0, 0, 0)'],
        accentHex: '#38BDF8',
        accentRGB: '56, 189, 248',
        primaryRGB: '37, 99, 235',
        barStops: ['#67E8F9', '#38BDF8', '#2563EB'],
        ledColor: '#34D399',
        ledGlow: 'rgba(52, 211, 153, 0.85)',
        ledHalo: 'rgba(52, 211, 153, 0.25)',
        pillBg: 'rgba(14, 165, 233, 0.13)',
        pillBorder: 'rgba(56, 189, 248, 0.48)',
        pillText: '#7DD3FC',
        tagColor: '#93C5FD',
        ringStops: ['#67E8F9', '#3B82F6', '#1D4ED8'],
        gapBg: '#061024',
        badgeBg: '#061128',
        badgeRing: '#38BDF8',
        badgeIcon: '#E0F2FE',
        shieldStops: [
          [0, '#BAE6FD'],
          [0.30, '#38BDF8'],
          [0.68, '#2563EB'],
          [1, '#1E40AF'],
        ],
        shieldEdge: 'rgba(186, 230, 253, 0.34)',
        shieldGlow: 'rgba(56, 189, 248, 0.52)',
        miniShieldStops: [
          [0, '#7DD3FC'],
          [1, '#2563EB'],
        ],
        brandAccent: '#60A5FA',
        rotulo: 'EMBARCOU NO SERVIDOR',
        hudCode: 'ACCESS // GRANTED',
        subtitulo: 'Bem-vindo(a) à equipe de cibersegurança da UTFPR',
      }
    : {
        bgStops: [
          [0, '#0A0B10'],
          [0.52, '#151218'],
          [1, '#26170E'],
        ],
        orbRight: ['rgba(245, 158, 11, 0.32)', 'rgba(217, 119, 6, 0.12)', 'rgba(0, 0, 0, 0)'],
        orbLeft: ['rgba(251, 146, 60, 0.19)', 'rgba(180, 83, 9, 0.08)', 'rgba(0, 0, 0, 0)'],
        orbTop: ['rgba(180, 83, 9, 0.10)', 'rgba(0, 0, 0, 0)'],
        accentHex: '#FBBF24',
        accentRGB: '251, 191, 36',
        primaryRGB: '217, 119, 6',
        barStops: ['#FDE68A', '#F59E0B', '#C2410C'],
        ledColor: '#F59E0B',
        ledGlow: 'rgba(245, 158, 11, 0.85)',
        ledHalo: 'rgba(245, 158, 11, 0.25)',
        pillBg: 'rgba(245, 158, 11, 0.12)',
        pillBorder: 'rgba(251, 191, 36, 0.44)',
        pillText: '#FCD34D',
        tagColor: '#FDE68A',
        ringStops: ['#FDE68A', '#F59E0B', '#C2410C'],
        gapBg: '#120F14',
        badgeBg: '#18110C',
        badgeRing: '#F59E0B',
        badgeIcon: '#FEF3C7',
        shieldStops: [
          [0, '#FEF08A'],
          [0.32, '#FBBF24'],
          [0.72, '#D97706'],
          [1, '#92400E'],
        ],
        shieldEdge: 'rgba(254, 240, 138, 0.30)',
        shieldGlow: 'rgba(245, 158, 11, 0.46)',
        miniShieldStops: [
          [0, '#FDE68A'],
          [1, '#D97706'],
        ],
        brandAccent: '#FBBF24',
        rotulo: 'DESEMBARCOU DO SERVIDOR',
        hudCode: 'SESSION // CLOSED',
        subtitulo: 'Obrigado pelas contribuições no projeto CyberGuard',
      };

  const raioCard = 26;

  // === CLIP PRINCIPAL ===
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(0, 0, LARGURA, ALTURA, raioCard);
  ctx.clip();

  // 1) Fundo gradiente
  const bgGrad = ctx.createLinearGradient(0, 0, LARGURA, ALTURA);
  for (const [stop, color] of tema.bgStops) bgGrad.addColorStop(stop, color);
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, LARGURA, ALTURA);

  // 2) Orbes de luz volumétrica
  const orbR = ctx.createRadialGradient(965, 180, 15, 965, 180, 340);
  orbR.addColorStop(0, tema.orbRight[0]);
  orbR.addColorStop(0.55, tema.orbRight[1]);
  orbR.addColorStop(1, tema.orbRight[2]);
  ctx.fillStyle = orbR;
  ctx.fillRect(0, 0, LARGURA, ALTURA);

  const orbL = ctx.createRadialGradient(170, 180, 10, 170, 180, 240);
  orbL.addColorStop(0, tema.orbLeft[0]);
  orbL.addColorStop(0.55, tema.orbLeft[1]);
  orbL.addColorStop(1, tema.orbLeft[2]);
  ctx.fillStyle = orbL;
  ctx.fillRect(0, 0, LARGURA, ALTURA);

  const orbT = ctx.createRadialGradient(540, -50, 10, 540, -50, 320);
  orbT.addColorStop(0, tema.orbTop[0]);
  orbT.addColorStop(1, tema.orbTop[1]);
  ctx.fillStyle = orbT;
  ctx.fillRect(0, 0, LARGURA, ALTURA);

  // 3) Malha hexagonal tática
  desenharMalhaHexagonal(ctx, tema.accentRGB);

  // 4) Feixe diagonal sutil (glass / metal escovado)
  ctx.save();
  const sweep = ctx.createLinearGradient(250, 0, 780, ALTURA);
  sweep.addColorStop(0, 'rgba(255,255,255,0)');
  sweep.addColorStop(0.45, 'rgba(255,255,255,0.025)');
  sweep.addColorStop(0.52, 'rgba(255,255,255,0.045)');
  sweep.addColorStop(0.59, 'rgba(255,255,255,0.015)');
  sweep.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = sweep;
  ctx.fillRect(0, 0, LARGURA, ALTURA);
  ctx.restore();

  // 5) Marca-d'água do emblema oficial ao fundo
  const watermark = obterEmblemaCyberGuard(
    'watermark',
    420,
    [
      [0, '#ffffff'],
      [1, '#ffffff'],
    ],
    { opacity: 0.032, rimHighlight: false }
  );
  ctx.drawImage(watermark, 966 - watermark.width / 2, 210 - watermark.height / 2);

  // 6) Trilhas de circuito PCB
  desenharCircuitosPCB(ctx, tema.accentRGB, tema.accentHex);

  // 7) Partículas luminosas sutis
  const particulas = [
    [838, 96, 2.2, 0.55],
    [862, 268, 1.8, 0.45],
    [1082, 82, 2.5, 0.60],
    [1095, 246, 2.0, 0.50],
    [912, 54, 1.6, 0.40],
    [1028, 304, 1.8, 0.42],
    [794, 186, 1.5, 0.30],
    [1108, 166, 1.6, 0.38],
  ];
  for (const [px, py, pr, pa] of particulas) {
    ctx.save();
    ctx.fillStyle = `rgba(${tema.accentRGB}, ${pa})`;
    ctx.shadowColor = tema.accentHex;
    ctx.shadowBlur = 8;
    ctx.beginPath();
    ctx.arc(px, py, pr, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // 8) Chassis interno glassmorphism + cantoneiras HUD
  const padIn = 16;
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(padIn, padIn, LARGURA - padIn * 2, ALTURA - padIn * 2, 18);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.022)';
  ctx.fill();
  ctx.lineWidth = 1;
  const innerStroke = ctx.createLinearGradient(0, padIn, 0, ALTURA - padIn);
  innerStroke.addColorStop(0, 'rgba(255, 255, 255, 0.14)');
  innerStroke.addColorStop(0.5, `rgba(${tema.accentRGB}, 0.08)`);
  innerStroke.addColorStop(1, 'rgba(255, 255, 255, 0.05)');
  ctx.strokeStyle = innerStroke;
  ctx.stroke();
  ctx.restore();

  desenharCantoneirasHUD(
    ctx,
    padIn + 8,
    padIn + 8,
    LARGURA - (padIn + 8) * 2,
    ALTURA - (padIn + 8) * 2,
    12,
    `rgba(${tema.accentRGB}, 0.38)`
  );

  // 9) Barra vertical de energia à esquerda
  ctx.save();
  const barX = 13.5;
  const barY = 76;
  const barH = ALTURA - 152;
  const barGrad = ctx.createLinearGradient(0, barY, 0, barY + barH);
  barGrad.addColorStop(0, tema.barStops[0]);
  barGrad.addColorStop(0.5, tema.barStops[1]);
  barGrad.addColorStop(1, tema.barStops[2]);
  ctx.shadowColor = tema.accentHex;
  ctx.shadowBlur = 18;
  ctx.fillStyle = barGrad;
  ctx.beginPath();
  ctx.roundRect(barX, barY, 5, barH, 3);
  ctx.fill();
  ctx.restore();

  // 10) Highlight especular na borda superior
  ctx.save();
  const topHighlight = ctx.createLinearGradient(160, 0, LARGURA - 160, 0);
  topHighlight.addColorStop(0, 'rgba(255,255,255,0)');
  topHighlight.addColorStop(0.35, `rgba(${tema.accentRGB}, 0.45)`);
  topHighlight.addColorStop(0.5, 'rgba(255,255,255,0.68)');
  topHighlight.addColorStop(0.65, `rgba(${tema.accentRGB}, 0.45)`);
  topHighlight.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = topHighlight;
  ctx.fillRect(160, 0, LARGURA - 320, 2);
  ctx.restore();

  // === PAINEL DIREITO: EMBLEMA OFICIAL CYBERGUARD ===
  const shieldCX = 966;
  const shieldCY = 186;

  ctx.save();
  const sealBg = ctx.createRadialGradient(shieldCX, shieldCY, 10, shieldCX, shieldCY, 108);
  sealBg.addColorStop(0, `rgba(${tema.primaryRGB}, 0.24)`);
  sealBg.addColorStop(0.7, `rgba(${tema.accentRGB}, 0.05)`);
  sealBg.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = sealBg;
  ctx.beginPath();
  ctx.arc(shieldCX, shieldCY, 108, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = `rgba(${tema.accentRGB}, 0.22)`;
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.arc(shieldCX, shieldCY, 104, 0, Math.PI * 2);
  ctx.stroke();

  ctx.strokeStyle = `rgba(${tema.accentRGB}, 0.25)`;
  ctx.lineWidth = 1.4;
  ctx.setLineDash([8, 7]);
  ctx.beginPath();
  ctx.arc(shieldCX, shieldCY, 118, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.strokeStyle = `rgba(${tema.accentRGB}, 0.58)`;
  ctx.lineWidth = 2;
  for (let k = 0; k < 4; k++) {
    const a = (Math.PI / 2) * k + Math.PI / 4;
    ctx.beginPath();
    ctx.moveTo(shieldCX + Math.cos(a) * 112, shieldCY + Math.sin(a) * 112);
    ctx.lineTo(shieldCX + Math.cos(a) * 124, shieldCY + Math.sin(a) * 124);
    ctx.stroke();
  }
  ctx.restore();

  const emblemaPrincipal = obterEmblemaCyberGuard(`hero_${chaveTema}`, 176, tema.shieldStops, {
    glowColor: tema.shieldGlow,
    glowBlur: 24,
    opacity: 0.99,
    rimHighlight: true,
    edgeStroke: tema.shieldEdge,
  });
  ctx.drawImage(
    emblemaPrincipal,
    shieldCX - emblemaPrincipal.width / 2,
    shieldCY - emblemaPrincipal.height / 2 - 2
  );

  // Micro-telemetria HUD no topo direito
  ctx.save();
  ctx.font = `12px ${FONT.monoBold}`;
  ctx.fillStyle = `rgba(${tema.accentRGB}, 0.52)`;
  ctx.textBaseline = 'middle';
  desenharTextoComTracking(ctx, tema.hudCode, LARGURA - 42, 46, 1.6, 'right');
  ctx.restore();

  // === PAINEL ESQUERDO: AVATAR COM MOLDURA HUD ===
  const avatarCX = 166;
  const avatarCY = 180;
  const avatarR = 86;

  ctx.save();
  ctx.strokeStyle = `rgba(${tema.accentRGB}, 0.36)`;
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.arc(avatarCX, avatarCY, avatarR + 22, -Math.PI * 0.78, -Math.PI * 0.12);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(avatarCX, avatarCY, avatarR + 22, Math.PI * 0.28, Math.PI * 0.88);
  ctx.stroke();

  ctx.strokeStyle = `rgba(${tema.accentRGB}, 0.6)`;
  ctx.lineWidth = 2;
  for (const ang of [-Math.PI * 0.78, -Math.PI * 0.12, Math.PI * 0.88]) {
    ctx.beginPath();
    ctx.moveTo(avatarCX + Math.cos(ang) * (avatarR + 18), avatarCY + Math.sin(ang) * (avatarR + 18));
    ctx.lineTo(avatarCX + Math.cos(ang) * (avatarR + 26), avatarCY + Math.sin(ang) * (avatarR + 26));
    ctx.stroke();
  }
  ctx.restore();

  ctx.save();
  const ringGrad = ctx.createLinearGradient(
    avatarCX - avatarR,
    avatarCY - avatarR,
    avatarCX + avatarR,
    avatarCY + avatarR
  );
  ringGrad.addColorStop(0, tema.ringStops[0]);
  ringGrad.addColorStop(0.5, tema.ringStops[1]);
  ringGrad.addColorStop(1, tema.ringStops[2]);
  ctx.shadowColor = tema.accentHex;
  ctx.shadowBlur = 22;
  ctx.beginPath();
  ctx.arc(avatarCX, avatarCY, avatarR + 10, 0, Math.PI * 2);
  ctx.fillStyle = ringGrad;
  ctx.fill();
  ctx.restore();

  ctx.beginPath();
  ctx.arc(avatarCX, avatarCY, avatarR + 5, 0, Math.PI * 2);
  ctx.fillStyle = tema.gapBg;
  ctx.fill();

  const avatarImg = await carregarAvatarSeguro(avatarUrl);
  ctx.save();
  ctx.beginPath();
  ctx.arc(avatarCX, avatarCY, avatarR, 0, Math.PI * 2);
  ctx.closePath();
  ctx.clip();
  if (avatarImg) {
    desenharImagemCover(ctx, avatarImg, avatarCX - avatarR, avatarCY - avatarR, avatarR * 2, avatarR * 2);
  } else {
    desenharAvatarFallback(ctx, avatarCX, avatarCY, avatarR, nome, ehEntrada);
  }
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.restore();

  const badgeX = avatarCX + 66;
  const badgeY = avatarCY + 66;
  const badgeR = 25;

  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.65)';
  ctx.shadowBlur = 12;
  ctx.beginPath();
  ctx.arc(badgeX, badgeY, badgeR, 0, Math.PI * 2);
  ctx.fillStyle = tema.badgeBg;
  ctx.fill();
  ctx.restore();

  ctx.save();
  ctx.beginPath();
  ctx.arc(badgeX, badgeY, badgeR, 0, Math.PI * 2);
  ctx.lineWidth = 3;
  ctx.strokeStyle = tema.badgeRing;
  ctx.stroke();
  ctx.restore();

  desenharIconePortal(ctx, badgeX, badgeY, ehEntrada, tema.badgeIcon);

  // === PAINEL CENTRAL: TIPOGRAFIA E HIERARQUIA ===
  const textX = 314;
  const maxTextW = 475;

  // 1) Status Pill com LED brilhante
  ctx.save();
  ctx.font = `13.5px ${FONT.monoBold}`;
  const trackingRotulo = 1.8;
  const rotuloW = medirTextoComTracking(ctx, tema.rotulo, trackingRotulo);
  const pillH = 34;
  const pillY = 48;
  const pillW = 38 + rotuloW + 20;

  ctx.beginPath();
  ctx.roundRect(textX, pillY, pillW, pillH, pillH / 2);
  ctx.fillStyle = tema.pillBg;
  ctx.fill();
  ctx.lineWidth = 1.2;
  ctx.strokeStyle = tema.pillBorder;
  ctx.stroke();

  const ledX = textX + 19;
  const ledY = pillY + pillH / 2;
  ctx.beginPath();
  ctx.arc(ledX, ledY, 7.5, 0, Math.PI * 2);
  ctx.fillStyle = tema.ledHalo;
  ctx.fill();

  ctx.shadowColor = tema.ledGlow;
  ctx.shadowBlur = 8;
  ctx.beginPath();
  ctx.arc(ledX, ledY, 4.2, 0, Math.PI * 2);
  ctx.fillStyle = tema.ledColor;
  ctx.fill();
  ctx.shadowBlur = 0;

  ctx.fillStyle = tema.pillText;
  ctx.textBaseline = 'middle';
  desenharTextoComTracking(ctx, tema.rotulo, textX + 36, pillY + pillH / 2 + 0.5, trackingRotulo, 'left');
  ctx.restore();

  // 2) Nome do Membro (adaptativo 1 ou 2 linhas)
  ctx.save();
  let tamanhoFonteNome = 46;
  ctx.font = `${tamanhoFonteNome}px ${FONT.display}`;
  let linhasNome = quebrarNome(ctx, nome, maxTextW);
  if (linhasNome.length > 1) {
    tamanhoFonteNome = 36;
    ctx.font = `${tamanhoFonteNome}px ${FONT.display}`;
    linhasNome = quebrarNome(ctx, nome, maxTextW);
  }

  ctx.fillStyle = '#FFFFFF';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
  ctx.shadowBlur = 14;
  ctx.shadowOffsetY = 3;

  let yTag;
  let ySub;
  if (linhasNome.length === 1) {
    ctx.fillText(linhasNome[0], textX, 146);
    yTag = 180;
    ySub = 220;
  } else {
    ctx.fillText(linhasNome[0], textX, 128);
    ctx.fillText(linhasNome[1], textX, 170);
    yTag = 204;
    ySub = 238;
  }
  ctx.restore();

  // 3) Handle @discordTag + Chip opcional de Área/Liderança
  ctx.save();
  const tagTexto = normalizarTagDiscord(discordTag);
  ctx.font = `20px ${FONT.mono}`;
  ctx.fillStyle = tema.tagColor;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';

  let tagW = 0;
  if (tagTexto) {
    ctx.fillText(tagTexto, textX, yTag);
    tagW = ctx.measureText(tagTexto).width;
  }

  const areaLimpa = area ? String(area).trim() : '';
  const chipLabel =
    areaLimpa && ehLider
      ? `LÍDER · ${areaLimpa.toUpperCase()}`
      : areaLimpa
        ? areaLimpa.toUpperCase()
        : ehLider
          ? 'LIDERANÇA'
          : '';

  if (chipLabel) {
    ctx.font = `11.5px ${FONT.monoBold}`;
    const chipTextW = medirTextoComTracking(ctx, chipLabel, 1.1);
    const chipW = chipTextW + 24;
    const chipH = 26;
    const chipX = tagTexto ? textX + tagW + 16 : textX;

    if (chipX + chipW <= textX + maxTextW + 16) {
      ctx.beginPath();
      ctx.roundRect(chipX, yTag - chipH / 2, chipW, chipH, 7);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = `rgba(${tema.accentRGB}, 0.36)`;
      ctx.stroke();

      ctx.fillStyle = '#F1F5F9';
      desenharTextoComTracking(ctx, chipLabel, chipX + 12, yTag + 0.5, 1.1, 'left');
    }
  }
  ctx.restore();

  // 4) Subtítulo institucional
  ctx.save();
  ctx.font = `16.5px ${FONT.body}`;
  ctx.fillStyle = 'rgba(226, 232, 240, 0.74)';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(tema.subtitulo, textX, ySub);
  ctx.restore();

  // 5) Divisor gradiente + Rodapé institucional CyberGuard
  const yDiv = 272;
  ctx.save();
  const divGrad = ctx.createLinearGradient(textX, yDiv, textX + maxTextW, yDiv);
  divGrad.addColorStop(0, `rgba(${tema.accentRGB}, 0.48)`);
  divGrad.addColorStop(0.55, 'rgba(255, 255, 255, 0.12)');
  divGrad.addColorStop(1, 'rgba(255, 255, 255, 0)');
  ctx.fillStyle = divGrad;
  ctx.fillRect(textX, yDiv, maxTextW, 1.5);
  ctx.restore();

  const yFooter = 304;
  const miniEscudo = obterEmblemaCyberGuard(`mini_${chaveTema}`, 26, tema.miniShieldStops, {
    opacity: 0.98,
    rimHighlight: false,
  });
  ctx.drawImage(miniEscudo, textX - 4, yFooter - miniEscudo.height / 2);

  ctx.save();
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  const wmX = textX + 34;
  ctx.font = `18px ${FONT.brand}`;
  ctx.fillStyle = tema.brandAccent;
  ctx.fillText('Cyber', wmX, yFooter + 1);
  const cyberW = ctx.measureText('Cyber').width;
  ctx.fillStyle = '#FFFFFF';
  ctx.fillText('Guard', wmX + cyberW, yFooter + 1);
  const guardW = ctx.measureText('Guard').width;

  const sepX = wmX + cyberW + guardW + 14;
  ctx.fillStyle = 'rgba(255, 255, 255, 0.22)';
  ctx.fillRect(sepX, yFooter - 8, 1.5, 16);

  ctx.font = `12px ${FONT.mono}`;
  ctx.fillStyle = 'rgba(203, 213, 225, 0.62)';
  desenharTextoComTracking(ctx, 'CIBERSEGURANÇA · UTFPR', sepX + 14, yFooter + 1, 1.2, 'left');
  ctx.restore();

  ctx.restore(); // Fim do clip principal

  // Borda externa metálica
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(1, 1, LARGURA - 2, ALTURA - 2, raioCard);
  const borderGrad = ctx.createLinearGradient(0, 0, LARGURA, ALTURA);
  borderGrad.addColorStop(0, `rgba(${tema.accentRGB}, 0.55)`);
  borderGrad.addColorStop(0.45, 'rgba(255, 255, 255, 0.16)');
  borderGrad.addColorStop(1, `rgba(${tema.accentRGB}, 0.35)`);
  ctx.lineWidth = 2;
  ctx.strokeStyle = borderGrad;
  ctx.stroke();
  ctx.restore();

  return canvas.toBuffer('image/png');
}

async function postarCartao(client, channelId, params) {
  if (!channelId) return;

  try {
    const canal = await client.channels.fetch(channelId);
    const buffer = await gerarCartao(params);
    await canal.send({ files: [{ attachment: buffer, name: `cartao_${params.tipo}.png` }] });
  } catch (err) {
    console.error('Erro ao postar cartão de entrada/saída:', err);
  }
}

module.exports = { gerarCartao, postarCartao };
