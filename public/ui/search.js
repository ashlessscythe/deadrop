// Search screen in the chat list: the field that takes over the list's header, and the result rows.
// Matching is core/search.js; all of it runs on this device over the unlocked vault.

import { h, icon, iconBtn, avatar, displayName, listTime } from './dom.js';
import { groupAvatar } from './groups.js';
import { noteTitle } from '../core/notes.js';

/** The header's contents while searching: a field and Cancel. `onInput(q)` runs on every change. */
export function searchBar({ onInput, onClose, value = '' }) {
  const field = h('input', { type: 'text', class: 'search-field', inputmode: 'search', enterkeyhint: 'search', placeholder: 'Search chats and notes',
    'aria-label': 'Search chats, messages, notes and lists', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', value,
    oninput: () => { clear.hidden = !field.value; onInput(field.value); },
    onkeydown: (e) => { if (e.key === 'Escape') { e.preventDefault(); onClose(); } else if (e.key === 'Enter') field.blur(); } });
  const clear = h('button', { class: 'search-clear', type: 'button', 'aria-label': 'Clear search', hidden: !value,
    onclick: () => { field.value = ''; clear.hidden = true; onInput(''); field.focus(); } }, icon('close', 16));
  const box = h('label', { class: 'search-box' }, icon('search', 18), field, clear);
  const cancel = h('button', { class: 'btn link search-cancel', type: 'button', onclick: onClose }, 'Cancel');
  return { els: [box, cancel], field };
}

/** The button that opens search, for the list's header. */
export const searchButton = (onOpen) => iconBtn('search', 'Search chats and notes', onOpen);

const runsEl = (runs) => runs.map((r) => (typeof r === 'string' ? r : h('mark', {}, r.hit)));
const head = (text) => h('li', { class: 'search-head', role: 'presentation' }, text);

function row({ pic, name, sub, preview, time, onclick, current }) {
  return h('li', {},
    h('button', { class: 'contact search-hit' + (current ? ' current' : ''), type: 'button', onclick },
      pic,
      h('span', { class: 'contact-main' },
        h('span', { class: 'contact-name' }, h('span', { class: 'clip' }, name), sub ? h('span', { class: 'search-sub clip' }, sub) : null),
        preview ? h('span', { class: 'contact-preview clip' }, preview) : null),
      h('span', { class: 'contact-side' }, h('span', { class: 'contact-time' }, time ? listTime(time) : ''))));
}

const WHERE = { body: '', item: 'List item: ', reply: 'Reply: ', file: 'File: ' };

/**
 * The list's rows for a search. `r` = { q, ready, chats, msgs, notes } where chats are conversations,
 * msgs and notes are { hits, more } from core/search.js. `on` = { chat(cid), message(hit), note(id) },
 * `who(cid, from)` names a sender, `noteWhere(n)` says where a note lives (or ''), `current` is what is open.
 */
export function searchRows(r, { on, who, conv, noteWhere, current = {} }) {
  if (!r.q.trim()) {
    return [h('li', { class: 'empty search-empty' },
      h('p', { class: 'empty-title' }, 'Search'),
      h('p', { class: 'muted' }, 'Find chats, messages, notes and lists.'),
      h('p', { class: 'muted search-private' }, icon('lock', 13), ' Search runs only on this device. Nothing you type here is sent anywhere.'))];
  }
  const out = [];
  if (r.chats.length) {
    out.push(head('Chats'));
    for (const c of r.chats) out.push(row({ pic: c.gid ? groupAvatar(c) : avatar(c), name: displayName(c), sub: c.gid ? `${c.members.length} members` : '', current: current.chat === c.id && !current.msg, onclick: () => on.chat(c.id) }));
  }
  if (r.notes.hits.length) {
    out.push(head('Notes & lists'));
    for (const x of r.notes.hits) {
      const n = x.n;
      const where = noteWhere(n);
      out.push(row({
        pic: h('span', { class: 'avatar notes-avatar', 'aria-hidden': 'true' }, icon(n.kind === 'list' ? 'list' : 'note', 20)),
        name: noteTitle(n), sub: where,
        preview: x.runs ? [WHERE[x.where] || '', ...runsEl(x.runs)] : (n.kind === 'list' ? 'List' : 'Note'),
        time: n.updatedAt, current: current.note === n.id, onclick: () => on.note(n.id) }));
    }
    if (r.notes.more) out.push(h('li', { class: 'search-more muted' }, 'More notes match. Add a word to narrow it down.'));
  }
  if (r.msgs.hits.length) {
    out.push(head('Messages'));
    for (const x of r.msgs.hits) {
      const c = conv(x.cid);
      if (!c) continue;
      const from = x.m.from === 'me' ? 'You: ' : c.gid ? who(x.cid, x.m.from) + ': ' : '';
      out.push(row({ pic: c.gid ? groupAvatar(c) : avatar(c), name: displayName(c), preview: [from, ...runsEl(x.runs)], time: x.m.ts,
        current: current.msg === x.m.id, onclick: () => on.message(x) }));
    }
    if (r.msgs.more) out.push(h('li', { class: 'search-more muted' }, 'Showing the newest matches. Add a word to narrow it down.'));
  }
  if (!out.length) {
    out.push(h('li', { class: 'empty search-empty' },
      h('p', { class: 'empty-title' }, r.ready ? 'No results' : 'Searching…'),
      r.ready ? h('p', { class: 'muted' }, `Nothing matches “${r.q.trim()}”.`) : null));
  } else if (!r.ready) out.unshift(h('li', { class: 'search-more muted' }, 'Searching messages…'));
  return out;
}
