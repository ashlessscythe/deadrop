// Press, hold and drag for the notes index: hold a note to pick it up (or to start selecting), drag it
// (or every selected note) onto a folder to move it there.
//
// Touch: hold still for HOLD_MS, then the row lifts. Let go without moving to start selecting; move to
// drag. Moving before the row lifts is a normal scroll. Mouse: press and move a few pixels to drag.
// Drop targets are elements with `data-drop` ('' = the top level, else a folder id).

import { h, icon, haptic } from './dom.js';

const HOLD_MS = 380;
const SLOP = 10;        // px a finger may wander before the hold counts as a scroll
const MOUSE_START = 6;  // px a mouse moves before a press becomes a drag
const EDGE = 80;        // px from the list's visible top or bottom that scrolls it while dragging

let active = false;
/** True while a note is being dragged (the index waits to redraw until it is dropped). */
export const dragging = () => active;

/**
 * Wire `list` (the <ul> of the index). Rows are `[data-id]` elements inside it.
 * opts: { ids(row) => [note ids to drag], label(ids) => text on the ghost, onHold(row), onDrop(ids, folder), onEnd() }
 */
export function wireDrag(list, opts) {
  let g = null;   // the gesture in progress
  // Whichever box actually scrolls: the list itself, or the page around it.
  const scroller = () => {
    for (let el = list; el && el !== document.body; el = el.parentElement) {
      const o = getComputedStyle(el).overflowY;
      if ((o === 'auto' || o === 'scroll') && el.scrollHeight > el.clientHeight + 1) return el;
    }
    return list.closest('.note-page') || list;
  };

  const rowAt = (t) => t?.closest?.('[data-id]');
  const clear = () => {
    if (!g) return;
    clearTimeout(g.timer);
    cancelAnimationFrame(g.raf);
    g.row?.classList.remove('lifted');
    g.ghost?.remove();
    g.over?.classList.remove('drop-over');
    document.documentElement.classList.remove('notes-dragging');
    const was = active;
    active = false;
    g = null;
    if (was) opts.onEnd?.();
  };

  function lift() {
    if (!g) return;
    g.lifted = true;
    g.row.classList.add('lifted');
    haptic('medium');
  }

  function begin() {
    g.ids = opts.ids(g.row);
    if (!g.ids.length) return clear();
    active = true;
    document.documentElement.classList.add('notes-dragging');
    const n = g.ids.length;
    g.ghost = h('div', { class: 'drag-ghost', 'aria-hidden': 'true' },
      icon('note', 16), h('span', { class: 'clip' }, opts.label(g.ids)), n > 1 ? h('span', { class: 'drag-count' }, String(n)) : null);
    document.body.append(g.ghost);
    place();
    const tick = () => { if (!g) return; edgeScroll(); g.raf = requestAnimationFrame(tick); };
    g.raf = requestAnimationFrame(tick);
  }

  function place() {
    g.ghost.style.transform = `translate(${g.x + 14}px, ${g.y - 22}px)`;
    const el = document.elementFromPoint(g.x, g.y);
    const over = el?.closest?.('[data-drop]') || null;
    const ok = over && over.dataset.drop !== g.from;   // not back where it already is
    if (over !== g.over) {
      g.over?.classList.remove('drop-over');
      g.over = ok ? over : null;
      if (g.over) { g.over.classList.add('drop-over'); haptic('select'); }
    }
  }

  function edgeScroll() {
    const sc = scroller(), r = sc.getBoundingClientRect();
    // The glass bar floats over the top of the list: the edge that scrolls up starts below it.
    const bar = list.closest('.pane')?.querySelector(':scope > .bar');
    const visTop = Math.max(r.top, bar ? bar.getBoundingClientRect().bottom : r.top);
    const top = g.y - visTop, bottom = r.bottom - g.y;
    const speed = (d) => Math.min(18, 2 + ((EDGE - Math.max(d, 0)) / EDGE) * 16);   // faster the closer to the edge
    const v = top < EDGE ? -speed(top) : bottom < EDGE ? speed(bottom) : 0;
    if (!v) return;
    const before = sc.scrollTop;
    sc.scrollTop += v;
    if (sc.scrollTop !== before) place();
  }

  function end() {
    if (!g) return;
    if (active) {
      const target = g.over, ids = g.ids;
      clear();
      if (target) opts.onDrop(ids, target.dataset.drop || null);
      return true;
    }
    if (g.lifted) { const row = g.row; clear(); opts.onHold(row); return true; }
    clear();
    return false;
  }

  // ---- touch ----
  list.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return clear();
    const row = rowAt(e.target);
    if (!row) return;
    const t = e.touches[0];
    clear();
    g = { row, x: t.clientX, y: t.clientY, x0: t.clientX, y0: t.clientY, touch: true, from: row.dataset.folder || '' };
    g.timer = setTimeout(lift, HOLD_MS);
  }, { passive: true });
  list.addEventListener('touchmove', (e) => {
    if (!g?.touch) return;
    const t = e.touches[0];
    g.x = t.clientX; g.y = t.clientY;
    if (!g.lifted) { if (Math.hypot(g.x - g.x0, g.y - g.y0) > SLOP) clear(); return; }
    e.preventDefault();   // holds the page still while a note is carried
    if (!active && Math.hypot(g.x - g.x0, g.y - g.y0) > 4) begin();
    if (active) place();
  }, { passive: false });
  list.addEventListener('touchend', (e) => { if (g?.touch && end()) e.preventDefault(); });   // no click after a hold or a drop
  list.addEventListener('touchcancel', clear);
  // A long press must never select text or open the callout menu.
  list.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (g?.touch || e.pointerType === 'touch' || e.sourceCapabilities?.firesTouchEvents) return;
    const row = rowAt(e.target);
    if (row) opts.onHold(row);   // right-click on a computer selects
  });
  list.addEventListener('selectstart', (e) => e.preventDefault());
  list.addEventListener('dragstart', (e) => e.preventDefault());

  // ---- mouse ----
  list.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    const row = rowAt(e.target);
    if (!row) return;
    clear();
    g = { row, x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, touch: false, from: row.dataset.folder || '' };
    const move = (ev) => {
      if (!g || g.touch) return;
      g.x = ev.clientX; g.y = ev.clientY;
      if (!active && Math.hypot(g.x - g.x0, g.y - g.y0) > MOUSE_START) { g.lifted = true; begin(); }
      if (active) place();
    };
    const up = () => {
      removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up);
      if (!g || g.touch) return;
      const dragged = active;
      if (dragged) { end(); swallowClick(); } else clear();
    };
    addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', up);
  });

  return { cancel: clear };
}

/** The click that follows a mouse drag lands on whatever is under it: drop it. */
function swallowClick() {
  const stop = (e) => { e.stopPropagation(); e.preventDefault(); };
  addEventListener('click', stop, { capture: true, once: true });
  setTimeout(() => removeEventListener('click', stop, { capture: true }), 50);
}
