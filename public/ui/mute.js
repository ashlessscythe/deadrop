// Muting a chat: the "Mute for…" sheet, and the row in a chat's details.
// The apps have no way to silence one group: their alerts come from the relay, which cannot tell a group
// message from any other (docs/SPEC.md, G1). So they do not offer it, rather than offer a mute that does nothing.

import { h, sheet, toast, haptic, displayName } from './dom.js';
import { native } from '../core/platform.js';
import { MUTE_CHOICES, FOREVER, isMuted, muteUntil } from '../core/mute.js';

export const canMute = (c) => !c.gid || !native;
export const NO_GROUP_MUTE = 'A group cannot be muted in the app: alerts come from the relay, which cannot tell group messages apart.';

const at = (ts) => new Date(ts).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
/** "Muted", or "Muted until Tue 3:05 PM". */
export const muteText = (c) => (c.mute === FOREVER ? 'Muted' : `Muted until ${at(c.mute)}`);

function set(M, cid, until) {
  return M.setMuted(cid, until).then(() => {
    haptic('select');
    const c = M.conversation(cid);
    if (c) toast(isMuted(c) ? muteText(c) : 'Unmuted');
  }, (ex) => toast(ex.message));
}

export const unmute = (M, cid) => set(M, cid, 0);

/** Pick how long. `done` runs once the choice is saved. */
export function muteSheet(M, cid, done) {
  const c = M.conversation(cid);
  if (!c) return;
  const s = sheet(`Mute ${c.gid ? c.name || 'group' : displayName(c)}`, [
    h('p', { class: 'muted small' }, c.gid
      ? 'No alerts for this group while Deadrop is open in the background. While Deadrop is closed, a message can still alert you, because the relay cannot tell group messages apart.'
      : 'You get no alerts when they message you. While Deadrop is closed, that includes their messages in groups you share. They are not told.'),
    h('div', { class: 'actions' }, MUTE_CHOICES.map((m) => h('button', { class: 'action', type: 'button', onclick: () => { s.close(); set(M, cid, muteUntil(m.ms)).then(done); } }, m.label))),
  ]);
  s.el.dataset.kind = 'mute';
  return s;
}

/** The row for a details sheet: the state, and a button to change it. */
export function muteRow(M, cid) {
  const row = h('div', { class: 'toggle mute-row' });
  const draw = () => {
    const c = M.conversation(cid);
    if (!c) return;
    const on = isMuted(c);
    row.replaceChildren(h('span', {}, on ? muteText(c) : 'Mute alerts'),
      h('button', { class: 'btn', type: 'button', onclick: () => (on ? unmute(M, cid).then(draw) : muteSheet(M, cid, draw)) }, on ? 'Unmute' : 'Mute…'));
  };
  draw();
  return row;
}
