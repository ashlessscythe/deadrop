// Touch gestures. Swipe right from the left edge goes back: thread panel -> chat -> chat list.
// Swipe left on a message starts a reply to it (it fires a 'deadrop:reply' event the app listens for).
// It drives the same Back button a tap would, so there is one code path for going back.

const EDGE = 36;        // px from the left edge where a swipe may start
const COMMIT = 80;      // px of travel that counts as "go back"

let start = null, pane = null;

const panel = () => document.querySelector('.thread-layer:not(.closing) .thread-panel');   // the thread panel, when open

function backButton() {
  if (document.querySelector('dialog[open]')) return null;
  const p = panel();
  if (p) return p.querySelector(':scope > .bar > .icon-btn');   // swipe right from the edge closes the panel
  const btn = document.querySelector('.pane.chat > .bar > .icon-btn');
  return btn && btn.offsetParent !== null ? btn : null;   // only when a Back button is actually showing
}

function reset(animate) {
  if (!pane) return;
  pane.style.transition = animate ? 'transform 0.18s ease-out' : '';
  pane.style.transform = '';
  const p = pane;
  setTimeout(() => { p.style.transition = ''; }, 200);
  pane = null; start = null;
}

addEventListener('touchstart', (e) => {
  if (e.touches.length !== 1 || e.touches[0].clientX > EDGE || !backButton()) return;
  start = { x: e.touches[0].clientX, y: e.touches[0].clientY, moved: false };
  pane = panel() || document.querySelector('.pane.chat');
}, { passive: true });

addEventListener('touchmove', (e) => {
  if (!start) return;
  const dx = e.touches[0].clientX - start.x, dy = e.touches[0].clientY - start.y;
  if (!start.moved && Math.abs(dy) > Math.abs(dx)) return reset(false);   // it is a scroll, not a swipe
  start.moved = true;
  start.dx = dx;
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) pane.style.transform = `translateX(${Math.max(0, dx)}px)`;
}, { passive: true });

addEventListener('touchend', () => {
  if (!start) return;
  const go = start.dx > COMMIT;
  reset(!go);
  if (go) backButton()?.click();
});
addEventListener('touchcancel', () => reset(true));

// ---- swipe left on a message to reply ----
const REPLY_COMMIT = 64;   // px of leftward travel that counts as "reply"
let sw = null;

addEventListener('touchstart', (e) => {
  sw = null;
  if (e.touches.length !== 1 || document.querySelector('dialog[open]')) return;
  const msg = e.target.closest?.('.messages .msg');
  if (!msg || e.touches[0].clientX <= EDGE) return;
  sw = { msg, bubble: msg.querySelector('.bubble'), x: e.touches[0].clientX, y: e.touches[0].clientY, dx: 0, live: false };
}, { passive: true });

addEventListener('touchmove', (e) => {
  if (!sw) return;
  const dx = e.touches[0].clientX - sw.x, dy = e.touches[0].clientY - sw.y;
  if (!sw.live) {
    if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 8) { sw = null; return; }   // a scroll
    if (dx > -8) return;
    sw.live = true;
  }
  sw.dx = Math.max(-110, Math.min(0, dx));
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) sw.bubble.style.transform = `translateX(${sw.dx}px)`;
}, { passive: true });

function endSwipe(commit) {
  if (!sw) return;
  const { msg, bubble, dx } = sw;
  sw = null;
  bubble.style.transition = 'transform 0.18s ease-out';
  bubble.style.transform = '';
  setTimeout(() => { bubble.style.transition = ''; }, 200);
  if (commit && dx <= -REPLY_COMMIT && msg.dataset.id) {
    if (navigator.vibrate) try { navigator.vibrate(8); } catch { /* not supported */ }
    document.dispatchEvent(new CustomEvent('deadrop:reply', { detail: { id: msg.dataset.id } }));
  }
}
addEventListener('touchend', () => endSwipe(true));
addEventListener('touchcancel', () => endSwipe(false));

// Safari ignores user-scalable=no for pinch; its gesture events can still be cancelled.
for (const t of ['gesturestart', 'gesturechange', 'gestureend']) addEventListener(t, (e) => e.preventDefault());
