// Morphing preview text: the one-line previews in the chat list and the notes list decode out of
// falling-code glyphs, and now and then one of them scrambles and settles again. Off by default;
// a switch in Settings turns it on. Purely cosmetic: screen readers get the real text throughout,
// and nothing moves when the system asks for reduced motion or the tab is hidden.

// Each theme scrambles through its own characters; the colour comes from the theme's --accent.
const KANA = 'ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍﾎﾏﾐﾑﾒﾓﾔﾕﾖﾗﾘﾙﾚﾛﾜﾝ0123456789';
const SETS = {
  matrix: KANA, toxic: KANA,
  neon: '░▒▓█▀▄▌▐■□▪▫', blackout: '░▒▓█▀▄▌▐■□▪▫', ultraviolet: '░▒▓█▀▄▌▐◆◇○●',
  synthwave: '▲△◆◇●○■□◢◣◤◥', vapor: '▲△◆◇●○■□◢◣◤◥', holo: '◐◑◒◓◔◕○●◌◍◎',
  redline: 'ᚠᚢᚦᚨᚱᚲᚷᚹᚺᚾᛁᛃᛇᛈᛉᛊᛏᛒᛖᛗᛚᛜᛞᛟ', bloodmoon: 'ᚠᚢᚦᚨᚱᚲᚷᚹᚺᚾᛁᛃᛇᛈᛉᛊᛏᛒᛖᛗᛚᛜᛞᛟ',
  amber: '#$%&@*+=<>?/\\|~^', circuit: '01010110ABCDEF',
  ghost: '·∙•°˚*⁘⁙∴∵', glacier: '❄❅❆✱✲✳·°*',
};
const glyphSet = () => SETS[document.documentElement.dataset.theme] || KANA;
const KEY = 'deadrop-morph';
const SELECTOR = '.contact-preview';
const glyph = (set) => set[(Math.random() * set.length) | 0];
const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

let ambient = null;
const running = new WeakMap();   // element -> animation frame id

export function morphEnabled() { try { return localStorage.getItem(KEY) === 'on'; } catch { return false; } }

export function setMorphEnabled(on) {
  try { localStorage.setItem(KEY, on ? 'on' : 'off'); } catch { /* storage blocked */ }
  if (on) morphAll(document); else unmorphAll(document);
  syncAmbient();
}

/** Decode one preview from glyphs to its text. The real text stays in a hidden span for screen readers. */
export function morph(el, { delay = 0, instant = false } = {}) {
  if (!el?.isConnected) return;
  let text = el.dataset.morphText;
  if (text === undefined) {
    text = el.textContent;
    el.dataset.morphText = text;
    el.replaceChildren(
      Object.assign(document.createElement('span'), { className: 'morph-real', textContent: text }),
      Object.assign(document.createElement('span'), { className: 'morph-glyphs', ariaHidden: 'true', textContent: text }));
    el.querySelector('.morph-glyphs').setAttribute('aria-hidden', 'true');
  }
  const out = el.querySelector('.morph-glyphs');
  if (!out || still() || instant) return;
  cancelAnimationFrame(running.get(el));
  const chars = [...text];
  const set = [...glyphSet()];
  const dur = Math.min(1400, 350 + chars.length * 22);
  let start = 0;
  const frame = (now) => {
    if (!start) start = now + delay;
    const t = Math.max(0, (now - start) / dur);
    const shown = Math.floor(t * chars.length * 1.1);
    out.textContent = chars.map((c, i) => (c === ' ' || i < shown ? c : glyph(set))).join('');
    out.classList.toggle('settled', t >= 1);
    if (t < 1 && el.isConnected) running.set(el, requestAnimationFrame(frame));
    else out.textContent = text;
  };
  running.set(el, requestAnimationFrame(frame));
}

const seen = new Set();   // preview texts already decoded once, so a redraw does not replay every row

/** Morph the previews under `root` after a list is drawn: new text decodes, text already seen just shows. */
export function morphAll(root) {
  if (!morphEnabled()) return;
  let i = 0;
  for (const el of root.querySelectorAll(SELECTOR)) {
    const text = el.dataset.morphText ?? el.textContent;
    const fresh = !seen.has(text);
    if (fresh) { seen.add(text); if (seen.size > 500) seen.delete(seen.values().next().value); }
    morph(el, { delay: Math.min(i, 12) * 45, instant: !fresh });
    if (fresh) i++;
  }
  syncAmbient();
}

function unmorphAll(root) {
  for (const el of root.querySelectorAll(SELECTOR)) {
    if (el.dataset.morphText === undefined) continue;
    cancelAnimationFrame(running.get(el));
    el.textContent = el.dataset.morphText;
    delete el.dataset.morphText;
  }
}

// Every few seconds one visible preview scrambles and settles again.
function syncAmbient() {
  const want = morphEnabled() && !still();
  if (want && !ambient) {
    ambient = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      const all = [...document.querySelectorAll(SELECTOR)].filter((el) => el.offsetParent !== null);
      if (all.length) morph(all[(Math.random() * all.length) | 0]);
    }, 2600);
  } else if (!want && ambient) { clearInterval(ambient); ambient = null; }
}
