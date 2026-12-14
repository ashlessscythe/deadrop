// Touch gestures. Swipe right goes back: thread panel -> chat -> chat list. It can start at the left edge,
// or anywhere inside the chat that is not a message bubble, the composer, a text field or something that scrolls sideways.
// Swipe left on a message starts a reply to it (it fires a 'deadrop:reply' event the app listens for).
// It drives the same Back button a tap would, so there is one code path for going back.

const EDGE = 36;        // px from the left edge where a swipe may start
const COMMIT = 80;      // px of travel that counts as "go back"
const SLOP = 10;        // px a swipe started away from the edge must travel before we decide it is a swipe

// Places where a swipe that does not start at the edge must not go back.
const KEEP = '.bubble, .composer, .fmt-bar, input, textarea, select, [contenteditable], .plus-menu, [role="menu"]';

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

/** True when something between `el` and `root` scrolls sideways (a wide code block, a table, the format bar). */
function scrollsSideways(el, root) {
  for (let n = el; n && n !== root && n.nodeType === 1; n = n.parentElement) {
    if (n.scrollWidth > n.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(n).overflowX)) return true;
  }
  return false;
}

/** Whether a swipe from away from the edge, starting on `t`, may go back. */
function anywhereOk(t, host) {
  if (!t?.closest || !host.contains(t) || t.closest(KEEP)) return false;
  const sel = getSelection?.();
  if (sel && !sel.isCollapsed) return false;   // the user is selecting text
  return !scrollsSideways(t, host);
}

addEventListener('touchstart', (e) => {
  if (e.touches.length !== 1 || !backButton()) return;
  const host = panel() || document.querySelector('.pane.chat');
  const x = e.touches[0].clientX, edge = x <= EDGE;
  if (!host || (!edge && !anywhereOk(e.target, host))) return;
  start = { x, y: e.touches[0].clientY, moved: false, edge };
  pane = host;
}, { passive: true });

addEventListener('touchmove', (e) => {
  if (!start) return;
  const dx = e.touches[0].clientX - start.x, dy = e.touches[0].clientY - start.y;
  if (!start.moved) {
    if (!start.edge) {
      if (Math.abs(dx) < SLOP && Math.abs(dy) < SLOP) return;   // not sure yet
      if (dx <= 0 || Math.abs(dx) < Math.abs(dy) * 1.5) return reset(false);   // a scroll, or a leftward swipe (reply)
      const sel = getSelection?.();
      if (sel && !sel.isCollapsed) return reset(false);
    } else if (Math.abs(dy) > Math.abs(dx)) return reset(false);   // it is a scroll, not a swipe
  }
  start.moved = true;
  start.dx = dx;
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) pane.style.transform = `translateX(${Math.max(0, dx)}px)`;
}, { passive: true });

addEventListener('touchend', () => {
  if (!start) return;
  const go = start.moved && start.dx > COMMIT;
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
  const was = sw.dx;
  sw.dx = Math.max(-110, Math.min(0, dx));
  if (was > -REPLY_COMMIT && sw.dx <= -REPLY_COMMIT) globalThis.DeadropNative?.haptic?.('light');   // felt as the swipe reaches "reply"
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) sw.bubble.style.transform = `translateX(${sw.dx}px)`;
}, { passive: true });

function endSwipe(commit) {
  if (!sw) return;
  const { msg, bubble, dx } = sw;
  sw = null;
  bubble.style.transition = 'transform 0.38s cubic-bezier(0.34, 1.4, 0.64, 1)';   // springs back with a little overshoot
  bubble.style.transform = '';
  setTimeout(() => { bubble.style.transition = ''; }, 400);
  if (commit && dx <= -REPLY_COMMIT && msg.dataset.id) {
    if (!globalThis.DeadropNative && navigator.vibrate) try { navigator.vibrate(8); } catch { /* not supported */ }
    document.dispatchEvent(new CustomEvent('deadrop:reply', { detail: { id: msg.dataset.id } }));
  }
}
addEventListener('touchend', () => endSwipe(true));
addEventListener('touchcancel', () => endSwipe(false));

// ---- long press on a message: the same actions as a tap (copy, edit, reply, …), never a text selection ----
const HOLD_MS = 450, HOLD_SLOP = 10;
let hold = null, swallowClick = 0;

addEventListener('touchstart', (e) => {
  clearTimeout(hold?.timer);
  hold = null;
  swallowClick = 0;
  if (e.touches.length !== 1 || document.querySelector('dialog[open]')) return;
  const bubble = e.target.closest?.('.messages .msg .bubble');
  // Controls inside a bubble (play, download, a quoted message) keep their own press.
  if (!bubble || e.target.closest('button, a, input, .voice-wave')) return;
  const id = bubble.closest('.msg').dataset.id;
  hold = { x: e.touches[0].clientX, y: e.touches[0].clientY, timer: setTimeout(() => {
    hold = null;
    if (sw?.live) return;   // it turned into a swipe to reply
    globalThis.DeadropNative?.haptic?.('medium');
    swallowClick = Date.now() + 800;   // the finger lifting must not also count as a tap (it would land on the sheet's backdrop and close it)
    document.dispatchEvent(new CustomEvent('deadrop:hold', { detail: { id } }));
  }, HOLD_MS) };
}, { passive: true });
addEventListener('touchmove', (e) => {
  if (hold && Math.hypot(e.touches[0].clientX - hold.x, e.touches[0].clientY - hold.y) > HOLD_SLOP) { clearTimeout(hold.timer); hold = null; }
}, { passive: true });
for (const t of ['touchend', 'touchcancel']) addEventListener(t, () => { clearTimeout(hold?.timer); hold = null; });
addEventListener('click', (e) => { if (Date.now() < swallowClick) { swallowClick = 0; e.stopPropagation(); e.preventDefault(); } }, true);
// No system menu (Android) on a held message either.
addEventListener('contextmenu', (e) => { if (e.target.closest?.('.messages .msg')) e.preventDefault(); });

// Safari ignores user-scalable=no for pinch; its gesture events can still be cancelled.
for (const t of ['gesturestart', 'gesturechange', 'gestureend']) addEventListener(t, (e) => e.preventDefault());
