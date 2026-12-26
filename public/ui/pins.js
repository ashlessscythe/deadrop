// Pinning a chat from the chat list: hold a row on a phone, or right-click it (or the Menu key) on a
// computer, for a short menu with Pin to top / Unpin and Mute / Unmute (ui/mute.js). The chat's details
// sheet has the same choices.
// Holding never opens the chat: the tap that ends a hold is dropped.

import { h, sheet, toast, haptic, displayName } from './dom.js';
import { isMuted } from '../core/mute.js';
import { canMute, muteSheet, unmute } from './mute.js';

const HOLD_MS = 450;   // a little longer than a notes hold, so a slow tap still opens the chat
const SLOP = 10;       // px a finger may drift before the hold becomes a scroll

/** Pin or unpin, with a short confirmation. */
export function togglePin(M, cid) {
  const c = M.conversation(cid);
  if (!c) return Promise.resolve();
  const on = !c.pin;
  return M.setPinned(cid, on).then(() => { haptic('select'); toast(on ? 'Pinned to the top' : 'Unpinned'); }, (ex) => toast(ex.message));
}

/** The switch for a details sheet. */
export function pinSwitch(M, cid) {
  const box = h('input', { type: 'checkbox', role: 'switch' });
  box.checked = !!M.conversation(cid)?.pin;
  box.addEventListener('change', () => M.setPinned(cid, box.checked).catch((ex) => { box.checked = !box.checked; toast(ex.message); }));
  return h('label', { class: 'toggle' }, h('span', {}, 'Pin to the top of your chats'), box);
}

/** The menu for one chat row. `details` opens its contact or group details. */
export function chatMenu(M, cid, { details } = {}) {
  const c = M.conversation(cid);
  if (!c) return;
  const act = (label, fn) => h('button', { class: 'action', type: 'button', onclick: () => { s.close(); fn(); } }, label);
  const s = sheet(c.gid ? c.name || 'Group' : displayName(c), h('div', { class: 'actions' },
    act(c.pin ? 'Unpin' : 'Pin to top', () => togglePin(M, cid)),
    isMuted(c) ? act('Unmute', () => unmute(M, cid)) : canMute(c) ? act('Mute…', () => muteSheet(M, cid)) : null,
    details ? act(c.gid ? 'Group details' : 'Contact details', () => details(cid)) : null));
  s.el.dataset.kind = 'chat-menu';
  return s;
}

/**
 * Watch the chat list for holds and right-clicks on rows (`button[data-cid]`). The list is redrawn in
 * place, so this is set up once on the list element.
 */
export function watchHolds(list, onHold) {
  let g = null;
  const clear = () => { if (g) clearTimeout(g.timer); g = null; };
  const rowAt = (t) => t.closest?.('button[data-cid]');
  const fire = (row) => { haptic('medium'); onHold(row.dataset.cid); };

  list.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') return;   // a mouse right-clicks instead
    const row = rowAt(e.target);
    clear();
    if (!row) return;
    g = { row, x: e.clientX, y: e.clientY, id: e.pointerId };
    g.timer = setTimeout(() => {
      if (!g) return;
      g.fired = true;
      row.classList.add('held');
      fire(row);
    }, HOLD_MS);
  });
  list.addEventListener('pointermove', (e) => {
    if (g && !g.fired && e.pointerId === g.id && Math.hypot(e.clientX - g.x, e.clientY - g.y) > SLOP) clear();
  });
  const up = () => {
    if (!g) return;
    const { fired, row } = g;
    clear();
    if (fired) { swallowClick(); setTimeout(() => row.classList.remove('held'), 150); }
  };
  list.addEventListener('pointerup', up);
  list.addEventListener('pointercancel', () => { if (g?.fired) g.row.classList.remove('held'); clear(); });
  list.addEventListener('scroll', clear, { passive: true });
  // Right-click or the Menu key on a computer. A touch long-press also fires this on some phones: the
  // timer above has it covered, so only stop the browser's own menu there.
  list.addEventListener('contextmenu', (e) => {
    const row = rowAt(e.target);
    if (!row) return;
    e.preventDefault();
    if (g || e.pointerType === 'touch' || e.sourceCapabilities?.firesTouchEvents) return;
    fire(row);
  });
}

/** The click that ends a hold lands on the row: drop it so the chat does not open under the menu. */
function swallowClick() {
  const stop = (e) => { e.stopPropagation(); e.preventDefault(); };
  addEventListener('click', stop, { capture: true, once: true });
  setTimeout(() => removeEventListener('click', stop, { capture: true }), 400);
}
