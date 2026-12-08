// Animated backdrop drawn on one fixed canvas behind the app, coloured with --fx-color.
// A theme opts in with --fx: rain. With Deadrop Pro the person may pick any backdrop for any theme
// (data-fx on <html>, set by dom.js). Off when the person disables it, asks for reduced motion, or the tab is hidden.
// Purely decorative: nothing here touches messages, keys or the network.

const GLYPHS = 'ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍﾎﾏﾐﾑﾒﾓﾔﾕﾖﾗﾘﾙﾚﾛﾜﾝ0123456789:.=*+-<>|';
const CELL = 18;
let canvas = null, ctx = null, timer = null, color = '#0f0', enabled = true, kind = '', W = 0, H = 0, t = 0;
let parts = [];
const rnd = (a, b) => a + Math.random() * (b - a);

// Each effect: init() builds its particles for the current size, frame() draws one step.
// trail: true fades the previous frame instead of clearing it.
export const EFFECTS = {
  rain: {
    trail: true,
    init() { const cols = Math.ceil(W / CELL); parts = Array.from({ length: cols }, (_, i) => parts[i] ?? -Math.random() * 60); ctx.font = `${CELL - 3}px ui-monospace, Menlo, Consolas, monospace`; },
    frame() {
      for (let i = 0; i < parts.length; i++) {
        const y = parts[i] * CELL;
        if (y > 0) ctx.fillText(GLYPHS[(Math.random() * GLYPHS.length) | 0], i * CELL, y);
        parts[i] = y > H && Math.random() > 0.975 ? -Math.random() * 20 : parts[i] + 1;
      }
    },
  },
  stars: {
    trail: true,
    init() { parts = Array.from({ length: 140 }, () => ({ x: rnd(-1, 1), y: rnd(-1, 1), z: rnd(0.05, 1) })); },
    frame() {
      const cx = W / 2, cy = H / 2, s = Math.max(W, H) / 2;
      for (const p of parts) {
        p.z -= 0.012;
        if (p.z <= 0.02) { p.x = rnd(-1, 1); p.y = rnd(-1, 1); p.z = 1; }
        const x = cx + (p.x / p.z) * s * 0.5, y = cy + (p.y / p.z) * s * 0.5, r = Math.max(0.4, (1 - p.z) * 2.4);
        if (x < 0 || x > W || y < 0 || y > H) { p.z = 1; continue; }
        ctx.fillRect(x, y, r, r);
      }
    },
  },
  snow: {
    init() { parts = Array.from({ length: Math.round(W * H / 9000) + 30 }, () => ({ x: rnd(0, W), y: rnd(0, H), r: rnd(0.8, 2.6), v: rnd(0.4, 1.4), p: rnd(0, 6.3) })); },
    frame() {
      for (const p of parts) {
        p.y += p.v; p.x += Math.sin(t / 40 + p.p) * 0.4;
        if (p.y > H + 4) { p.y = -4; p.x = rnd(0, W); }
        ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, 6.283); ctx.fill();
      }
    },
  },
  embers: {
    init() { parts = Array.from({ length: Math.round(W * H / 14000) + 20 }, () => ({ x: rnd(0, W), y: rnd(0, H), r: rnd(0.8, 2.2), v: rnd(0.5, 1.6), l: rnd(0, 1) })); },
    frame() {
      for (const p of parts) {
        p.y -= p.v; p.x += Math.sin((t + p.l * 100) / 25) * 0.6; p.l += 0.004;
        if (p.y < -4 || p.l > 1) { p.y = H + 4; p.x = rnd(0, W); p.l = 0; }
        ctx.globalAlpha = Math.max(0, 1 - p.l);
        ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, 6.283); ctx.fill();
      }
      ctx.globalAlpha = 1;
    },
  },
  fireflies: {
    init() { parts = Array.from({ length: Math.round(W * H / 40000) + 12 }, () => ({ x: rnd(0, W), y: rnd(0, H), a: rnd(0, 6.3), s: rnd(0.2, 0.7), p: rnd(0, 6.3) })); },
    frame() {
      for (const p of parts) {
        p.a += rnd(-0.15, 0.15); p.x += Math.cos(p.a) * p.s; p.y += Math.sin(p.a) * p.s;
        if (p.x < 0) p.x = W; if (p.x > W) p.x = 0; if (p.y < 0) p.y = H; if (p.y > H) p.y = 0;
        ctx.globalAlpha = 0.25 + 0.75 * Math.max(0, Math.sin(t / 18 + p.p));
        ctx.shadowBlur = 12; ctx.shadowColor = color;
        ctx.beginPath(); ctx.arc(p.x, p.y, 2.2, 0, 6.283); ctx.fill();
      }
      ctx.globalAlpha = 1; ctx.shadowBlur = 0;
    },
  },
};

function size() {
  const dpr = Math.min(devicePixelRatio || 1, 2);
  W = innerWidth; H = innerHeight;
  canvas.width = W * dpr; canvas.height = H * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  EFFECTS[kind].init();
}

// Hold still while the person scrolls or the keyboard slides: a redrawn full-screen canvas under the chat
// competes with the scroll for every frame on a phone. It picks up again a moment after the page settles.
let quietUntil = 0;
const hush = () => { quietUntil = performance.now() + 300; };

function frame() {
  if (performance.now() < quietUntil || document.documentElement.classList.contains('kb-anim')) return;
  t++;
  const fx = EFFECTS[kind];
  if (fx.trail) {
    ctx.globalCompositeOperation = 'destination-out';   // fade old marks while keeping the canvas transparent
    ctx.fillStyle = 'rgb(0 0 0 / 0.09)';
    ctx.fillRect(0, 0, W, H);
    ctx.globalCompositeOperation = 'source-over';
  } else ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = color;
  fx.frame();
}

function stop() { clearInterval(timer); timer = null; }

/** Re-read the theme (and any chosen backdrop) and start or stop the animation to match. */
export function refreshFx(on = enabled) {
  enabled = on;
  const root = document.documentElement, style = getComputedStyle(root);
  const want = root.dataset.fx || style.getPropertyValue('--fx').trim();
  const wanted = enabled && EFFECTS[want] && !matchMedia('(prefers-reduced-motion: reduce)').matches && document.visibilityState === 'visible';
  if (!wanted) {
    stop();
    if (canvas) { ctx.clearRect(0, 0, innerWidth, innerHeight); canvas.hidden = true; }
    return;
  }
  if (!canvas) {
    canvas = document.createElement('canvas');
    canvas.id = 'fx';
    canvas.setAttribute('aria-hidden', 'true');
    ctx = canvas.getContext('2d');
    document.body.prepend(canvas);
    addEventListener('resize', () => { if (timer) size(); });
    document.addEventListener('scroll', hush, { capture: true, passive: true });
    document.addEventListener('touchmove', hush, { capture: true, passive: true });
    document.addEventListener('visibilitychange', () => refreshFx());
  }
  canvas.hidden = false;
  color = style.getPropertyValue('--fx-color').trim() || '#0f0';
  if (want !== kind) { stop(); kind = want; parts = []; ctx.clearRect(0, 0, W || innerWidth, H || innerHeight); }
  size();
  if (!timer) timer = setInterval(frame, kind === 'rain' ? 60 : 40);
}
