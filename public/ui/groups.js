// Group chat UI: the group avatar, "New group", and the group details sheet.
// Names and messages are untrusted text, so everything is built with h() (textContent), never HTML.

import { TTL_CHOICES, ttlLabel } from '../core/messenger.js';
import { canPost, MAX_MEMBERS } from '../core/groups.js';
import { h, icon, toast, sheet, confirmDialog, displayName, avatar } from './dom.js';
import { pinSwitch } from './pins.js';
import { canMute, muteRow, NO_GROUP_MUTE } from './mute.js';

// This workstream's styles live in their own file. If index.html already links it, this does nothing.
if (!document.querySelector('link[href$="ui/groups.css"]')) {
  document.head.append(h('link', { rel: 'stylesheet', href: 'ui/groups.css' }));
}

/** Contacts that can be put in a group: a working session, confirmed. */
export const usable = (c) => !!c.ratchet && !c.await;

/** A group's avatar: the same colour scheme as a person's, but a rounded square. */
export const groupAvatar = (group, cls = '') => avatar(group, 'grp ' + cls);

/** One line about where a group stands, for the chat header. */
export function groupStatus(M, group) {
  if (group.removed) return 'You were removed';
  if (group.left) return 'You left';
  if (group.closed) return 'Closed';
  const members = M.groupMembers(group.id);
  const waiting = members.filter((m) => m.state === 'connecting').length;
  if (waiting) return `Connecting to ${waiting} ${waiting === 1 ? 'member' : 'members'}`;
  const stale = members.filter((m) => m.state === 'reconnect').length;
  if (stale) return `Reconnect needed with ${stale} ${stale === 1 ? 'member' : 'members'}`;
  return `${group.members.length} ${group.members.length === 1 ? 'member' : 'members'}`;
}

/** Why nobody can write in this group any more, or '' if they can. */
export function closedReason(group) {
  if (group.removed) return 'You were removed from this group.';
  if (group.left) return 'You left this group.';
  if (group.closed) return 'The person who ran this group left, so it is closed.';
  return '';
}

function pickList(contacts, max) {
  const boxes = new Map();
  const count = h('p', { class: 'muted small', role: 'status' });
  const sync = () => {
    const n = [...boxes.values()].filter((b) => b.checked).length;
    count.textContent = `${n} of up to ${max} chosen`;
    for (const b of boxes.values()) b.disabled = !b.checked && n >= max;
  };
  const list = h('ul', { class: 'pick-list', role: 'list' }, contacts.map((c) => {
    const box = h('input', { type: 'checkbox', onchange: sync });
    boxes.set(c.id, box);
    return h('li', {}, h('label', { class: 'pick' }, avatar(c, 'small'), h('span', { class: 'pick-name clip' }, displayName(c)),
      c.verified ? h('span', { class: 'verified', title: 'Verified' }, icon('shield', 15)) : null, box));
  }));
  sync();
  return { el: [list, count], chosen: () => [...boxes].filter(([, b]) => b.checked).map(([id]) => id) };
}

const byName = (a, b) => displayName(a).localeCompare(displayName(b));

/** The "New group" sheet. Calls onCreated(conversation id) once the group exists. */
export function showNewGroup(M, { onCreated }) {
  const contacts = [...M.contacts.values()].filter(usable).sort(byName);
  const name = h('input', { type: 'text', id: 'group-name', maxlength: 48, required: true, autocomplete: 'off', placeholder: 'For example: Weekend plans' });
  const picks = pickList(contacts, MAX_MEMBERS - 1);
  const err = h('p', { class: 'error', role: 'alert' });
  const btn = h('button', { class: 'btn primary block', type: 'submit' }, 'Create group');
  const s = sheet('New group', h('form', { class: 'stack', onsubmit: async (e) => {
    e.preventDefault();
    err.textContent = '';
    btn.disabled = true;
    try {
      const cid = await M.createGroup(name.value, picks.chosen());
      s.close();
      onCreated(cid);
    } catch (ex) { err.textContent = ex.message; btn.disabled = false; }
  } },
    h('label', { class: 'field' }, h('span', {}, 'Group name'), name),
    h('section', { class: 'group' }, h('h3', {}, 'People'), picks.el),
    h('p', { class: 'muted small' }, 'Everyone in the group can see who else is in it. People who are not yet each other’s contacts are connected automatically through you.'),
    err, btn));
  s.el.dataset.kind = 'new-group';
  name.focus();
}

const STATE_TEXT = { me: '', connecting: 'Connecting…', reconnect: 'Reconnect needed', off: 'Not connected' };

/** The group details sheet. `onContact(contact id)` opens a member's contact details. */
export function showGroup(M, cid, { onContact }) {
  if (!M.conversation(cid)) return;
  const body = h('div', { class: 'stack' });
  const s = sheet('Group', body, { onClose: () => M.removeEventListener('contacts', render) });
  s.el.dataset.kind = 'group';
  const run = (p) => p.catch((ex) => toast(ex.message));

  function addPeople(group) {
    const inGroup = new Set(M.groupMembers(cid).map((m) => m.contact?.id));
    const contacts = [...M.contacts.values()].filter((c) => usable(c) && !inGroup.has(c.id)).sort(byName);
    const room = MAX_MEMBERS - group.members.length;
    if (!contacts.length || room < 1) return toast(room < 1 ? `A group can have up to ${MAX_MEMBERS} people.` : 'All your contacts are already in this group.');
    const picks = pickList(contacts, room);
    const a = sheet('Add people', [picks.el, h('button', { class: 'btn primary block', type: 'button', onclick: () => {
      const add = picks.chosen();
      a.close();
      if (add.length) run(M.updateGroup(cid, { add }));
    } }, 'Add to group')]);
  }

  function render() {
    const group = M.conversation(cid);
    if (!group) return s.close();
    // Do not rebuild the sheet under someone who is typing a new name or choosing a timer.
    if (body.contains(document.activeElement) && /^(INPUT|SELECT)$/.test(document.activeElement.tagName)) return;
    const isAdmin = M.groupMembers(cid).some((m) => m.state === 'me' && m.admin);
    const open = canPost(group);
    const members = M.groupMembers(cid);
    const adminName = members.find((m) => m.admin)?.name || 'the person who made it';

    const name = h('input', { type: 'text', maxlength: 48, value: group.name, 'aria-label': 'Group name' });
    name.addEventListener('change', () => { name.blur(); if (name.value.trim()) run(M.updateGroup(cid, { name: name.value })); });
    const ttl = h('select', { 'aria-label': 'Disappearing messages' }, TTL_CHOICES.map((t) => h('option', { value: String(t) }, ttlLabel(t))));
    ttl.value = String(group.ttl || 0);
    ttl.addEventListener('change', () => { ttl.blur(); run(M.setTtl(cid, Number(ttl.value))); });

    const row = (m) => {
      const c = m.contact;
      let state = STATE_TEXT[m.state];
      if (m.state === 'ok') state = c.verified ? 'Verified' : 'Not verified';
      const label = h('span', { class: 'member-main' },
        h('span', { class: 'member-name clip' }, m.name, m.admin ? h('span', { class: 'member-role' }, 'Runs the group') : null),
        h('span', { class: 'member-state' + (m.state === 'ok' && c.verified ? ' ok' : m.state === 'reconnect' ? ' warn' : '') }, m.state === 'ok' && c.verified ? icon('shield', 13) : null, state));
      const who = c ? avatar(c, 'small') : avatar({ id: m.ik, name: m.name }, 'small');
      return h('li', { class: 'member' },
        c ? h('button', { class: 'member-id', type: 'button', 'aria-label': `${m.name}, contact details`, onclick: () => { s.close(); onContact(c.id); } }, who, label)
          : h('span', { class: 'member-id' }, who, label),
        isAdmin && open && m.state !== 'me' ? h('button', { class: 'btn ghost', type: 'button', 'aria-label': `Remove ${m.name}`, onclick: async () => {
          if (await confirmDialog(`Remove ${m.name}?`, 'They stop receiving messages from this group straight away. They keep the messages they already have.', 'Remove', true)) run(M.updateGroup(cid, { remove: [m.ik] }));
        } }, 'Remove') : null);
    };

    body.replaceChildren(...[
      h('div', { class: 'profile' }, groupAvatar(group, 'big'), h('p', { class: 'group-title' }, group.name), h('p', { class: 'muted small' }, groupStatus(M, group))),
      open ? null : h('p', { class: 'lockbar' }, closedReason(group)),
      isAdmin && open ? h('label', { class: 'field' }, h('span', {}, 'Group name'), name) : null,
      pinSwitch(M, cid),
      canMute(group) ? muteRow(M, cid) : h('p', { class: 'muted small' }, NO_GROUP_MUTE),
      h('section', { class: 'group' },
        h('h3', {}, `Members (${members.length})`),
        h('ul', { class: 'member-list', role: 'list' }, members.map(row)),
        isAdmin && open ? h('button', { class: 'btn', type: 'button', onclick: () => addPeople(group) }, 'Add people') : null,
        h('p', { class: 'muted small' }, `Messages go to each member separately, end-to-end encrypted. Members you had not met were introduced through ${isAdmin ? 'you' : adminName}, who could have connected you to someone else instead, so they stay “not verified” until you compare safety numbers with them.`)),
      h('section', { class: 'group' },
        h('h3', {}, 'Disappearing messages'),
        isAdmin && open ? h('label', { class: 'toggle' }, h('span', {}, 'Delete new messages after'), ttl) : h('p', {}, group.ttl ? `New messages disappear after ${ttlLabel(group.ttl).toLowerCase()}.` : 'Off.'),
        h('p', { class: 'muted small' }, isAdmin ? 'Applies to everyone in the group.' : `Only ${adminName} can change this.`)),
      h('div', { class: 'row' },
        !group.left && !group.removed ? h('button', { class: 'btn', type: 'button', onclick: async () => {
          const text = isAdmin ? 'You run this group. If you leave, nobody can post in it any more.' : 'The others are told that you left. You keep the messages you already have.';
          if (await confirmDialog('Leave this group?', text, 'Leave group', true)) run(M.leaveGroup(cid));
        } }, 'Leave group') : null,
        h('button', { class: 'btn danger', type: 'button', onclick: async () => {
          const text = group.left || group.removed ? 'This erases the group chat from this device.' : 'You leave the group, and the chat is erased from this device.';
          if (!(await confirmDialog('Delete this group?', text, 'Delete group', true))) return;
          s.close();
          run(M.deleteGroup(cid));
        } }, 'Delete group')),
    ].filter(Boolean));
  }

  M.addEventListener('contacts', render);
  render();
}
