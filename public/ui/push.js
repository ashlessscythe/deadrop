// Settings section for push while the app is closed. The contract is in docs/SPEC.md (section P).

import { h, toast } from './dom.js';
import { unsupportedReason, getState, enable, disable, resync, permitted, test } from '../core/push.js';
import { native } from '../core/platform.js';

/** Call once after unlock (app.js may wire this; settingsSection also calls it as a fallback). */
export function onUnlocked(M) { return resync(M); }

/** A <section class="group"> for Settings. */
export function settingsSection(M) {
  resync(M);
  const why = unsupportedReason();
  const box = h('input', { type: 'checkbox', role: 'switch', disabled: !!why });
  const label = h('label', { class: 'toggle' }, h('span', {}, 'Notify me when Deadrop is closed'), box);
  if (!why) Promise.all([getState(M), permitted()]).then(([s, ok]) => { box.checked = !!s.on && ok; }).catch(() => {});
  box.addEventListener('change', async () => {
    const want = box.checked;
    box.disabled = true;
    try {
      await (want ? enable(M) : disable(M));
      toast(want ? 'Alerts while Deadrop is closed are on.' : 'Alerts while Deadrop is closed are off.');
    } catch (e) {
      box.checked = !want;
      toast(e.message || 'Could not change that. Try again.');
    } finally { box.disabled = false; showTest(); }
  });
  const result = h('p', { class: 'muted small', role: 'status' });
  const testBtn = h('button', { class: 'btn', type: 'button', hidden: true, onclick: async () => {
    testBtn.disabled = true;
    result.textContent = 'Sending…';
    try { result.textContent = await test(M); } catch (e) { result.textContent = e.message || 'Could not reach the relay.'; }
    testBtn.disabled = false;
  } }, 'Send a test alert');
  const showTest = () => { testBtn.hidden = !box.checked; if (!box.checked) result.textContent = ''; };
  if (!why) Promise.all([getState(M), permitted()]).then(showTest).catch(() => {});
  return h('section', { class: 'group' },
    h('h3', {}, 'Alerts when closed'),
    label,
    h('div', { class: 'row' }, testBtn),
    result,
    why ? h('p', { class: 'muted small' }, why) : null,
    h('p', { class: 'muted small' }, native
      ? `The alert only says “New message”. To send it, the relay stores a push address for this ${native.mac ? 'Mac' : native.platform === 'ios' ? 'iPhone or iPad' : 'device'}. Google’s Firebase${native.platform === 'ios' ? ' and Apple’s' : ''} push service can see that something arrived and when, but never who sent it or what it says.`
      : 'The alert only says “New message”. To send it, the relay stores a push address for this browser. The browser maker’s push service can see that something arrived and when, but never who sent it or what it says.'));
}
