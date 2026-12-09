// Notes & lists: private notes with a thread of replies, and encrypted checklists.
// They stay in this device's vault (and its encrypted backups, and our linked devices). Private ones can be sorted into folders.
// Everything renders through h() and text nodes; formatting comes from ui/format.js.

import { h, icon, iconBtn, toast, sheet, confirmDialog, listTime, timeFmt, dayLabel, sameDay, haptic } from './dom.js';
import { wireDrag } from './notes-drag.js';
import { rich, plain, formatBar, continueList } from './format.js';
import { noteTitle, NOTE_LIMITS, NOTE_TTLS, ttlName } from '../core/notes.js';
import { attachButton, prepare, storedFileBlock } from './files.js';
import { MAX_FILE, sizeLabel } from '../core/files.js';

/** "in 3 hours", "in 2 days": how long until a note disappears. */
function leftLabel(at) {
  const s = Math.max(0, (at - Date.now()) / 1000);
  if (s < 3600) return `in ${Math.max(1, Math.round(s / 60))} min`;
  if (s < 86400 * 2) return `in ${Math.round(s / 3600)} h`;
  return `in ${Math.round(s / 86400)} days`;
}

const coarse = matchMedia('(pointer: coarse)').matches;

const act = (s, label, fn, cls = '') => h('button', { class: 'action ' + cls, type: 'button', onclick: () => { s().close(); fn(); } }, label);   // s: () => the sheet, read on click
const oops = (ex) => toast(ex?.message || 'Something went wrong.');

/** One line under a note's title in the index. */
function summary(n) {
  if (n.kind === 'list') {
    const done = n.items.filter((i) => i.done).length;
    return n.items.length ? `${done} of ${n.items.length} done` : 'Empty list';
  }
  const text = plain(n.body).split('\n').find((l) => l.trim() && l.trim() !== noteTitle(n)) || '';
  return text || (n.replies.length ? '' : 'No text');
}

/** How many notes and lists there are, never their titles (the chat list can be seen over a shoulder). */
export function notesCount(all) {
  const notes = all.filter((n) => n.kind !== 'list').length, lists = all.length - notes;
  if (!all.length) return 'Empty. Drop your first note here.';
  const part = (k, one, many) => (k ? `${k} ${k === 1 ? one : many}` : '');
  return [part(notes, 'note', 'notes'), part(lists, 'list', 'lists')].filter(Boolean).join(' · ');
}

/** The "Notes & lists" row at the top of the chat list. */
export function notesRow(N, current, onOpen) {
  const all = N.list();
  const last = all.reduce((a, n) => Math.max(a, n.updatedAt), 0);
  return h('li', {},
    h('button', { class: 'contact notes-row' + (current ? ' current' : ''), type: 'button', onclick: onOpen },
      h('span', { class: 'avatar notes-avatar', 'aria-hidden': 'true' }, icon('note', 20)),
      h('span', { class: 'contact-main' },
        h('span', { class: 'contact-name' }, h('span', { class: 'clip' }, 'Notes & lists'), h('span', { class: 'verified', title: 'Only on your devices' }, icon('lock', 13))),
        h('span', { class: 'contact-preview clip' }, notesCount(all))),
      h('span', { class: 'contact-side' }, h('span', { class: 'contact-time' }, last ? listTime(last) : ''))));
}

/** "New note" and "New encrypted list" choices, shared by the + menus. */
export function newChoices(close, onNew) {
  const b = (label, kind) => h('button', { class: 'action', type: 'button', onclick: () => { close(); onNew(kind); } }, label);
  return [b('New note', 'note'), b('New encrypted list', 'list')];
}

/** A fresh index state: which folder is open, and what is selected. Kept by the app across redraws. */
export const indexState = () => ({ folder: null, selecting: false, sel: new Set() });

/** Ask for a folder name in a sheet. Resolves to the trimmed name, or null when cancelled. */
export function askFolderName(title, value = '', okLabel = 'Save') {
  return new Promise((resolve) => {
    let out = null;
    const field = h('input', { type: 'text', maxlength: NOTE_LIMITS.folder, placeholder: 'Folder name', 'aria-label': 'Folder name', value, autocomplete: 'off', enterkeyhint: 'done' });
    const s = sheet(title, h('form', { class: 'stack', onsubmit: (e) => { e.preventDefault(); if (!field.value.trim()) return field.focus(); out = field.value.trim(); s.close(); } },
      field,
      h('div', { class: 'row end' },
        h('button', { class: 'btn ghost', type: 'button', onclick: () => s.close() }, 'Cancel'),
        h('button', { class: 'btn primary', type: 'submit' }, okLabel))), { onClose: () => resolve(out) });
    field.focus(); field.select();
  });
}

/**
 * The index of private notes and lists, with folders. Returns the pane's children.
 * `st` is indexState(), owned by the caller and changed here; `redraw()` draws the index again.
 * Hold a note to select it (then tap to select more), or hold and drag it, or all selected notes, onto a folder.
 */
export function notesIndex(N, st, { onOpen, onNew, onBack, redraw }) {
  if (st.folder && !N.folder(st.folder)) st.folder = null;   // deleted, maybe on another device
  const folder = st.folder ? N.folder(st.folder) : null;
  const all = N.listIn(st.folder);
  const folders = folder ? [] : N.folders();
  for (const nid of [...st.sel]) if (!all.some((n) => n.id === nid)) st.sel.delete(nid);
  if (st.selecting && !all.length) st.selecting = false;

  const go = (fid) => { st.folder = fid; st.selecting = false; st.sel.clear(); redraw(); };
  const stopSelecting = () => { st.selecting = false; st.sel.clear(); redraw(); };
  const toggle = (nid, on = !st.sel.has(nid)) => { if (on) st.sel.add(nid); else st.sel.delete(nid); };

  const newFolder = async () => {
    const name = await askFolderName('New folder', '', 'Create');
    if (!name) return null;
    try { return await N.createFolder(name); } catch (ex) { oops(ex); return null; }
  };
  const add = () => {
    const s = sheet(folder ? `New in ${folder.name}` : 'New', h('div', { class: 'actions' },
      newChoices(() => s.close(), (kind) => onNew(kind, st.folder)),
      folder ? null : h('button', { class: 'action', type: 'button', onclick: () => { s.close(); newFolder(); } }, 'New folder')));
  };

  /** Where to move notes: a sheet of folders. */
  const moveSheet = (ids) => {
    if (!ids.length) return;
    const what = ids.length === 1 ? 'Move 1 item to' : `Move ${ids.length} items to`;
    const to = (fid) => async () => {
      s.close();
      try {
        const moved = await N.move(ids, fid);
        st.selecting = false; st.sel.clear();
        if (moved) toast(`Moved to ${fid ? N.folder(fid)?.name : 'Notes & lists'}`);
        redraw();
      } catch (ex) { oops(ex); }
    };
    const here = st.folder;
    const s = sheet(what, h('div', { class: 'actions move-to' },
      h('button', { class: 'action', type: 'button', disabled: here === null, onclick: to(null) }, icon('note', 16), ' Notes & lists', here === null ? ' ✓' : ''),
      N.folders().map((f) => h('button', { class: 'action', type: 'button', 'data-folder': f.id, disabled: here === f.id, onclick: to(f.id) }, icon('folder', 16), ' ', h('span', { class: 'clip' }, f.name), here === f.id ? ' ✓' : '')),
      h('button', { class: 'action', type: 'button', onclick: async () => { s.close(); const f = await newFolder(); if (f) await to(f.id)(); } }, icon('plus', 16), ' New folder…')));
  };

  const deleteSelected = async () => {
    const ids = [...st.sel];
    if (!ids.length) return;
    const one = ids.length === 1;
    if (!(await confirmDialog(one ? 'Delete 1 item?' : `Delete ${ids.length} items?`, `${one ? 'It is' : 'They are'} removed from this device and your linked devices, along with ${one ? 'its' : 'their'} thread and files. Backups you already made still have ${one ? 'it' : 'them'}.`, 'Delete', true))) return;
    try { await N.removeMany(ids); } catch (ex) { oops(ex); }
    st.selecting = false; st.sel.clear(); redraw();
  };

  const folderMenu = () => {
    if (!folder) return;
    const count = all.length;
    const s = sheet(folder.name, h('div', { class: 'actions' },
      act(() => s, 'Rename folder', async () => {
        const name = await askFolderName('Rename folder', folder.name);
        if (name && name !== folder.name) N.renameFolder(folder.id, name).catch(oops);
      }),
      count ? act(() => s, 'Select notes', () => { st.selecting = true; redraw(); }) : null,
      act(() => s, 'Delete folder', async () => {
        if (!count) { if (await confirmDialog('Delete this folder?', 'It is empty.', 'Delete', true)) { await N.removeFolder(folder.id).catch(oops); go(null); } return; }
        const pick = sheet('Delete folder', [
          h('p', { class: 'muted' }, `${folder.name} has ${count === 1 ? '1 item' : `${count} items`}.`),
          h('div', { class: 'actions' },
            act(() => pick, 'Delete folder, keep its notes', async () => { await N.removeFolder(folder.id).catch(oops); toast('Its notes are back in Notes & lists'); go(null); }),
            act(() => pick, count === 1 ? 'Delete folder and its 1 item' : `Delete folder and its ${count} items`, async () => {
              if (!(await confirmDialog('Delete the folder and everything in it?', 'Its notes and lists are removed from this device and your linked devices. Backups you already made still have them.', 'Delete', true))) return;
              await N.removeFolder(folder.id, { withNotes: true }).catch(oops); go(null);
            }, 'danger'))]);
      }, 'danger')));
  };

  // ---- header ----
  const n = st.sel.size;
  const head = h('header', { class: 'bar' + (st.selecting ? ' selecting' : '') }, st.selecting
    ? [
        h('button', { class: 'btn link bar-text', type: 'button', onclick: stopSelecting }, 'Done'),
        h('div', { class: 'head-id static' }, h('span', { class: 'head-main' }, h('span', { class: 'head-name' }, n ? `${n} selected` : 'Select notes'), h('span', { class: 'head-sub' }, 'Drag onto a folder to move'))),
        h('button', { class: 'btn link bar-text', type: 'button', onclick: () => { if (n === all.length) st.sel.clear(); else for (const x of all) st.sel.add(x.id); redraw(); } }, n === all.length ? 'None' : 'All'),
      ]
    : folder
      ? [
          h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Back to notes & lists', title: 'Back to notes & lists', 'data-drop': '', onclick: () => go(null) }, icon('back')),
          h('div', { class: 'head-id static' },
            h('span', { class: 'avatar small notes-avatar', 'aria-hidden': 'true' }, icon('folder', 16)),
            h('span', { class: 'head-main' }, h('span', { class: 'head-name clip' }, folder.name), h('span', { class: 'head-sub' }, icon('lock', 12), ` ${all.length === 1 ? '1 item' : `${all.length} items`}`))),
          iconBtn('info', 'Folder options', folderMenu),
          iconBtn('plus', 'New note or list', add),
        ]
      : [
          iconBtn('back', 'Back to chats', onBack, 'only-narrow'),
          h('div', { class: 'head-id static' },
            h('span', { class: 'avatar small notes-avatar', 'aria-hidden': 'true' }, icon('note', 16)),
            h('span', { class: 'head-main' }, h('span', { class: 'head-name' }, 'Notes & lists'), h('span', { class: 'head-sub' }, icon('lock', 12), ' Private, encrypted on this device'))),
          all.length ? iconBtn('select', 'Select notes', () => { st.selecting = true; redraw(); }) : null,
          iconBtn('plus', 'New note, list or folder', add),
        ]);

  // ---- rows ----
  const folderRow = (f) => {
    const inside = N.listIn(f.id);
    const last = inside.reduce((a, x) => Math.max(a, x.updatedAt), 0);
    return h('li', { class: 'folder-item' },
      h('button', { class: 'contact folder-row', type: 'button', 'data-drop': f.id, onclick: () => { if (!st.selecting) go(f.id); } },
        h('span', { class: 'avatar notes-avatar folder-avatar', 'aria-hidden': 'true' }, icon('folder', 20)),
        h('span', { class: 'contact-main' },
          h('span', { class: 'contact-name' }, h('span', { class: 'clip' }, f.name)),
          h('span', { class: 'contact-preview clip' }, inside.length ? notesCount(inside) : 'Empty folder')),
        h('span', { class: 'contact-side' }, h('span', { class: 'contact-time' }, last ? listTime(last) : ''))));
  };

  const noteRow = (x) => {
    const on = st.sel.has(x.id);
    const click = (e) => {
      if (st.selecting) { toggle(x.id); redraw(); return; }
      if (e.metaKey || e.ctrlKey) { st.selecting = true; toggle(x.id, true); redraw(); return; }
      onOpen(x.id);
    };
    return h('li', { class: 'note-item' + (on ? ' selected' : ''), 'data-id': x.id, 'data-folder': st.folder || '' },
      h('button', { class: 'contact', type: 'button', 'aria-pressed': st.selecting ? String(on) : null, onclick: click },
        st.selecting ? h('span', { class: 'pick' + (on ? ' on' : ''), 'aria-hidden': 'true' }, on ? icon('select', 22) : null) : null,
        h('span', { class: 'avatar notes-avatar', 'aria-hidden': 'true' }, icon(x.kind === 'list' ? 'list' : 'note', 20)),
        h('span', { class: 'contact-main' },
          h('span', { class: 'contact-name' }, h('span', { class: 'clip' }, noteTitle(x)), x.pinned ? h('span', { class: 'pin', title: 'Pinned' }, '📌') : null,
            x.expiresAt ? h('span', { class: 'verified', title: `Disappears ${leftLabel(x.expiresAt)}` }, icon('clock', 13)) : null),
          h('span', { class: 'contact-preview clip' }, summary(x))),
        h('span', { class: 'contact-side' },
          h('span', { class: 'contact-time' }, listTime(x.updatedAt)),
          x.replies.length ? h('span', { class: 'note-replies', title: `${x.replies.length} in thread` }, icon('thread', 12), ' ', String(x.replies.length)) : null)));
  };

  const empty = !all.length && !folders.length;
  const list = h('ul', { class: 'contacts notes-list', role: 'list' }, folders.map(folderRow), all.map(noteRow),
    folder && !all.length ? h('li', { class: 'empty folder-empty' }, h('p', { class: 'muted' }, 'This folder is empty. Tap + to add a note here, or hold a note in Notes & lists and drag it onto this folder.')) : null);
  const body = h('div', { class: 'note-page notes-index' + (st.selecting ? ' selecting' : '') },
    empty && !folder
      ? h('div', { class: 'empty' },
          h('p', { class: 'empty-title' }, 'No notes yet'),
          h('p', { class: 'muted' }, 'Notes and lists are encrypted and kept only on this device, and in your encrypted backups. Nobody else can see them.'),
          h('div', { class: 'row' },
            h('button', { class: 'btn primary', type: 'button', onclick: () => onNew('note', null) }, 'New note'),
            h('button', { class: 'btn', type: 'button', onclick: () => onNew('list', null) }, 'New list')))
      : list,
    // While dragging inside a folder: drop here to take notes out of it.
    folder ? h('div', { class: 'drop-out', 'data-drop': '' }, icon('back', 16), ' Move out to Notes & lists') : null);

  wireDrag(list, {
    ids: (row) => {
      const nid = row.dataset.id;
      if (!st.selecting) return [nid];
      if (!st.sel.has(nid)) { st.sel.add(nid); row.classList.add('selected'); }
      return all.filter((x) => st.sel.has(x.id)).map((x) => x.id);
    },
    label: (ids) => (ids.length === 1 ? noteTitle(N.get(ids[0]) || { title: '', body: '', items: [], kind: 'note' }) : `${ids.length} items`),
    onHold: (row) => { haptic('light'); st.selecting = true; toggle(row.dataset.id); redraw(); },
    onDrop: async (ids, fid) => {
      try {
        const moved = await N.move(ids, fid);
        haptic('success');
        st.selecting = false; st.sel.clear();
        if (moved) toast(`Moved ${moved === 1 ? '1 item' : `${moved} items`} to ${fid ? N.folder(fid)?.name : 'Notes & lists'}`);
      } catch (ex) { oops(ex); }
      redraw();
    },
    onEnd: () => queueMicrotask(redraw),   // anything that changed while a note was carried
  });

  const bar = st.selecting ? h('footer', { class: 'select-bar' },
    h('button', { class: 'btn', type: 'button', disabled: !n, onclick: () => moveSheet([...st.sel]) }, icon('folder', 16), ' Move'),
    h('span', { class: 'muted small' }, n ? `${n} selected` : 'Tap notes to select'),
    h('button', { class: 'btn danger', type: 'button', disabled: !n, onclick: deleteSelected }, 'Delete')) : null;
  return [head, body, bar].filter(Boolean);
}

/** A small composer: optional format bar, text box, send. Used for replies and for list items. */
function composer({ placeholder, maxlength, onSend, format = true, label, onFile }) {
  const input = h('textarea', { rows: 1, maxlength, placeholder, 'aria-label': label || placeholder, enterkeyhint: coarse ? 'enter' : 'send' });
  const grow = () => { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 160) + 'px'; };
  const fmt = format ? formatBar(input, () => { fmt.hidden = true; input.focus(); }) : null;
  if (fmt) fmt.hidden = true;
  const send = async () => {
    const text = input.value;
    if (!text.trim()) return;
    input.value = ''; grow();
    try { await onSend(text); } catch (ex) { input.value = text; grow(); oops(ex); }
    input.focus();
  };
  input.addEventListener('input', grow);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.shiftKey || coarse) && !e.isComposing && format && continueList(input)) { e.preventDefault(); return; }
    if (e.key === 'Enter' && !e.isComposing && (!format || (!e.shiftKey && !coarse))) { e.preventDefault(); send(); }
  });
  const toggleFmt = () => { fmt.hidden = !fmt.hidden; input.focus(); };
  const fmtBtn = !format ? null
    : onFile ? attachButton(onFile, { onFormat: toggleFmt, formatOn: () => !fmt.hidden })
    : h('button', { class: 'icon-btn attach', type: 'button', 'aria-label': 'Format text', title: 'Format text', onpointerdown: (e) => e.preventDefault(), onclick: toggleFmt }, icon('format'));
  const form = h('form', { class: 'composer', onsubmit: (e) => { e.preventDefault(); send(); } }, fmt, fmtBtn, input, iconBtn('send', label || 'Send', send, 'send'));
  return { form, input };
}

/**
 * One note or list. Returns { els, refresh, startEdit } where `els` are the pane's children and
 * `refresh()` redraws from the latest record without touching what is being typed.
 * `shared` is set for a note shared in a chat: { where, nameOf(ik), canDeleteAll, onRemove(everyone) }.
 */
export function noteView(N, id, { onBack, fresh = false, shared = null, files: sync = null }) {
  const head = h('header', { class: 'bar' });
  const page = h('div', { class: 'note-page' });
  const content = h('section', { class: 'note-content' });
  const items = h('ul', { class: 'checklist', role: 'list' });
  const thread = h('section', { class: 'note-thread', 'aria-label': 'Thread' });
  let editing = false;
  const n0 = N.get(id);
  const isList = n0?.kind === 'list';

  // List items get their own add box inside the page; the bottom composer is always the thread.
  const addItem = isList ? composer({ placeholder: 'Add an item', label: 'Add item', maxlength: NOTE_LIMITS.item, format: false, onSend: (t) => N.addItem(id, t) }) : null;
  if (addItem) addItem.form.classList.add('add-item');
  const files = h('section', { class: 'note-files', 'aria-label': 'Files' });
  async function addFile(file) {
    if (file.size > MAX_FILE) return toast(`Files can be up to ${sizeLabel(MAX_FILE)}. This one is ${sizeLabel(file.size)}.`, 5000);
    if (!file.size) return toast('That file is empty.');
    toast('Encrypting…', 1500);
    try {
      const n = await N.addFile(id, await prepare(file));
      toast('File kept with this note');
      const f = n?.files[n.files.length - 1];
      if (f && sync) sync.added(id, f);   // copied to our other devices
    } catch (ex) { oops(ex); }
  }
  // Pasting a picture or file into the thread box or the note's text keeps it with the note.
  // Plain text pastes as usual.
  const onPaste = (e) => {
    const list = [...(e.clipboardData?.files || [])];
    if (!list.length) return;
    e.preventDefault();
    (async () => { for (const f of list.slice(0, 10)) await addFile(f); })();
  };
  const reply = composer({ placeholder: 'Add to thread', label: 'Add to thread', maxlength: NOTE_LIMITS.reply, onFile: addFile, onSend: async (t) => { await N.reply(id, t); page.scrollTop = page.scrollHeight; } });
  reply.input.addEventListener('paste', onPaste);

  page.append(...[content, files, isList ? h('div', { class: 'note-list-wrap' }, items, addItem.form) : null, thread].filter(Boolean));

  function menu() {
    const n = N.get(id);
    if (!n) return;
    const s = sheet(noteTitle(n), h('div', { class: 'actions' },
      act(() => s, n.kind === 'list' ? 'Rename' : 'Edit', () => startEdit()),
      act(() => s, n.pinned ? 'Unpin' : 'Pin to top', () => N.edit(id, { pinned: !n.pinned }).catch(oops)),
      act(() => s, n.expiresAt ? `Disappears ${leftLabel(n.expiresAt)} · change` : 'Disappear after…', () => timer()),
      act(() => s, 'Add a photo or file', () => reply.form.querySelector('.attach input[type=file]')?.click()),
      n.kind === 'list' && n.items.some((i) => i.done) ? act(() => s, 'Clear done items', () => N.clearDone(id).catch(oops)) : null,
      act(() => s, 'Copy as text', async () => {
        const text = [n.title, n.kind === 'list' ? n.items.map((i) => `${i.done ? '[x]' : '[ ]'} ${i.text}`).join('\n') : n.body].filter(Boolean).join('\n\n');
        try { await navigator.clipboard.writeText(text); toast('Copied'); } catch { toast('Could not copy'); }
      }),
      ...(shared ? sharedDeletes(n) : [act(() => s, n.kind === 'list' ? 'Delete list' : 'Delete note', async () => {
        if (!(await confirmDialog(n.kind === 'list' ? 'Delete this list?' : 'Delete this note?', 'It is removed from this device, along with its thread. Backups you already made still have it.', 'Delete', true))) return;
        await N.remove(id).catch(oops);
        onBack();
      }, 'danger')])));
    function sharedDeletes(n) {
      const what = n.kind === 'list' ? 'list' : 'note';
      return [
        shared.canDeleteAll ? act(() => s, 'Delete for everyone', async () => {
          if (!(await confirmDialog(`Delete this ${what} for everyone?`, `It is removed from this chat for everyone, along with its thread, the next time their devices connect.`, 'Delete', true))) return;
          await shared.onRemove(true).catch(oops);
        }, 'danger') : null,
        act(() => s, 'Remove from my devices', async () => {
          if (!(await confirmDialog(`Remove this ${what}?`, `It is removed from your devices only. Everyone else in the chat keeps it${n.by === N.me ? '' : ', and only the person who made it can delete it for everyone'}.`, 'Remove', true))) return;
          await shared.onRemove(false).catch(oops);
        }, shared.canDeleteAll ? '' : 'danger'),
      ];
    }
  }

  function timer() {
    const n = N.get(id);
    if (!n) return;
    const s = sheet('Disappear after', [
      h('p', { class: 'muted small' }, shared
        ? `The ${n.kind === 'list' ? 'list' : 'note'} and its thread are deleted for everyone in the chat when the time is up. The timer starts now.`
        : `The ${n.kind === 'list' ? 'list' : 'note'}, its thread and its files are deleted from this device when the time is up. The timer starts now.`),
      h('div', { class: 'actions' }, NOTE_TTLS.map((t) => act(() => s, (t === (n.ttl || 0) ? '✓ ' : '') + ttlName(t), () => N.setTimer(id, t).then(() => toast(t ? `Disappears in ${ttlName(t).replace(/^1 /, 'one ')}` : 'Timer off')).catch(oops)))),
    ]);
  }

  function renderFiles(n) {
    files.replaceChildren(...n.files.map((f) => storedFileBlock(f, () => N.readFile(id, f.id), {
      onGet: sync?.canGet(id) ? () => sync.get(id, f.id) : null,
      onRemove: async () => { if (await confirmDialog('Remove this file?', shared ? 'It is removed from this note for everyone in the chat.' : 'It is deleted from this device.', 'Remove', true)) N.removeFile(id, f.id).catch(oops); },
    })));
    files.hidden = !n.files.length;
  }

  function renderHead(n) {
    head.replaceChildren(
      iconBtn('back', 'Back to notes', onBack),
      h('div', { class: 'head-id static' },
        h('span', { class: 'avatar small notes-avatar', 'aria-hidden': 'true' }, icon(n.kind === 'list' ? 'list' : 'note', 16)),
        h('span', { class: 'head-main' },
          h('span', { class: 'head-name clip' }, noteTitle(n)),
          h('span', { class: 'head-sub' }, n.expiresAt ? [icon('clock', 12), ` Disappears ${leftLabel(n.expiresAt)}`]
            : shared ? [icon('lock', 12), ` Shared ${shared.where} · edited ${listTime(n.updatedAt)}`]
            : [icon('lock', 12), ` ${n.kind === 'list' ? 'Encrypted list' : 'Private note'} · edited ${listTime(n.updatedAt)}`]))),
      iconBtn('info', 'Note options', menu));
  }

  function renderContent(n) {
    if (editing) return;
    content.replaceChildren(...[
      n.title ? h('h2', { class: 'note-title' }, n.title) : null,
      n.kind === 'note'
        ? h('div', { class: 'note-body body', role: 'button', tabindex: '0', 'aria-label': 'Edit note', onclick: () => startEdit(), onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); startEdit(); } } },
            n.body ? rich(n.body) : h('span', { class: 'muted' }, 'Empty note. Tap to write.'))
        : null].filter(Boolean));
  }

  function renderItems(n) {
    if (!isList) return;
    items.replaceChildren(...n.items.map((it, i) => {
      const box = h('input', { type: 'checkbox', 'aria-label': it.text, onchange: () => N.editItem(id, it.id, { done: box.checked }).catch(oops) });
      box.checked = it.done;
      const options = () => {
        const s = sheet('Item', [
          h('p', { class: 'action-quote clip-2' }, plain(it.text)),
          h('div', { class: 'actions' },
            act(() => s, 'Edit', () => editItem(it)),
            i > 0 ? act(() => s, 'Move up', () => N.moveItem(id, it.id, -1).catch(oops)) : null,
            i < n.items.length - 1 ? act(() => s, 'Move down', () => N.moveItem(id, it.id, 1).catch(oops)) : null,
            i > 0 ? act(() => s, 'Move to top', () => N.moveItem(id, it.id, -i).catch(oops)) : null,
            act(() => s, 'Delete item', () => N.removeItem(id, it.id).catch(oops), 'danger'))]);
      };
      return h('li', { class: 'check-item' + (it.done ? ' done' : ''), 'data-id': it.id },
        h('label', { class: 'check' }, box),
        h('span', { class: 'check-text body', role: 'button', tabindex: '0', onclick: options, onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); options(); } } }, rich(it.text)),
        h('span', { class: 'check-moves' },
          h('button', { class: 'move', type: 'button', 'aria-label': 'Move up', disabled: i === 0, onclick: () => N.moveItem(id, it.id, -1).catch(oops) }, '↑'),
          h('button', { class: 'move', type: 'button', 'aria-label': 'Move down', disabled: i === n.items.length - 1, onclick: () => N.moveItem(id, it.id, 1).catch(oops) }, '↓')));
    }));
    if (!n.items.length) items.replaceChildren(h('li', { class: 'muted small check-empty' }, 'No items yet. Add the first one below.'));
    const done = n.items.filter((x) => x.done).length;
    items.parentElement?.querySelector('.clear-done')?.remove();
    if (done) items.after(h('button', { class: 'btn link clear-done', type: 'button', onclick: () => N.clearDone(id).catch(oops) }, `Clear ${done} done`));
  }

  function editItem(it) {
    const field = h('textarea', { rows: 2, maxlength: NOTE_LIMITS.item, 'aria-label': 'Item', value: it.text });
    const s = sheet('Edit item', h('form', { class: 'stack', onsubmit: async (e) => { e.preventDefault(); s.close(); await N.editItem(id, it.id, { text: field.value }).catch(oops); } },
      field, h('div', { class: 'row end' }, h('button', { class: 'btn ghost', type: 'button', onclick: () => s.close() }, 'Cancel'), h('button', { class: 'btn primary', type: 'submit' }, 'Save'))));
    field.focus();
  }

  const mine = (r) => !shared || r.by === N.me;

  function renderThread(n) {
    const out = [h('div', { class: 'note-thread-head' }, icon('thread', 14), n.replies.length ? ` Thread · ${n.replies.length}` : ' Thread')];
    if (!n.replies.length) out.push(h('p', { class: 'muted small' }, 'Add follow-ups, updates or ideas under this ' + (n.kind === 'list' ? 'list.' : 'note.')));
    let lastDay = null;
    for (const r of n.replies) {
      if (!lastDay || !sameDay(lastDay, r.ts)) { out.push(h('div', { class: 'day' }, h('span', {}, dayLabel(r.ts)))); lastDay = r.ts; }
      const own = mine(r);
      const options = () => {
        const s = sheet('Reply', [
          h('p', { class: 'action-quote clip-2' }, plain(r.body)),
          h('div', { class: 'actions' },
            own ? act(() => s, 'Edit', () => editReply(r)) : null,
            act(() => s, 'Copy text', async () => { try { await navigator.clipboard.writeText(r.body); toast('Copied'); } catch { toast('Could not copy'); } }),
            own ? act(() => s, 'Delete', () => N.removeReply(id, r.id).catch(oops), 'danger') : null)]);
      };
      out.push(h('div', { class: 'msg note-reply ' + (own ? 'me' : 'them'), 'data-id': r.id },
        h('div', { class: 'bubble', role: 'button', tabindex: '0', 'aria-label': 'Reply options', onclick: options, onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); options(); } } },
          !own ? h('div', { class: 'sender' }, shared.nameOf(r.by)) : null,
          h('div', { class: 'body' }, rich(r.body)),
          h('span', { class: 'meta' }, r.edited ? 'edited · ' : '', timeFmt.format(r.ts)))));
    }
    thread.replaceChildren(...out);
  }

  function editReply(r) {
    const field = h('textarea', { rows: 4, maxlength: NOTE_LIMITS.reply, 'aria-label': 'Reply', value: r.body });
    const s = sheet('Edit reply', h('form', { class: 'stack', onsubmit: async (e) => { e.preventDefault(); s.close(); await N.editReply(id, r.id, field.value).catch(oops); } },
      formatBar(field, () => {}), field,
      h('div', { class: 'row end' }, h('button', { class: 'btn ghost', type: 'button', onclick: () => s.close() }, 'Cancel'), h('button', { class: 'btn primary', type: 'submit' }, 'Save'))));
    s.el.querySelector('.fmt-btn.close')?.remove();
    field.focus();
  }

  /** Title and body editing in place, with the format bar always showing for a note. */
  function startEdit() {
    const n = N.get(id);
    if (!n || editing) return;
    editing = true;
    const title = h('input', { type: 'text', class: 'note-title-input', maxlength: NOTE_LIMITS.title, placeholder: 'Title', 'aria-label': 'Title', value: n.title, autocomplete: 'off' });
    const body = n.kind === 'note' ? h('textarea', { class: 'note-editor', maxlength: NOTE_LIMITS.body, placeholder: shared ? 'Write something. Everyone in this chat can read and change it.' : 'Write something. Only you can read it.', 'aria-label': 'Note', value: n.body }) : null;
    const grow = () => { if (body) { body.style.height = 'auto'; body.style.height = Math.max(body.scrollHeight, 160) + 'px'; } };
    body?.addEventListener('input', grow);
    body?.addEventListener('paste', onPaste);
    body?.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing && continueList(body)) e.preventDefault(); });
    const done = async () => {
      editing = false;
      try { await N.edit(id, body ? { title: title.value.trim(), body: body.value } : { title: title.value.trim() }); } catch (ex) { oops(ex); }
      refresh();
    };
    title.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); body ? body.focus() : done(); } });
    const bar = body ? formatBar(body, () => {}) : null;
    bar?.querySelector('.fmt-btn.close')?.remove();
    content.replaceChildren(h('form', { class: 'note-edit', onsubmit: (e) => { e.preventDefault(); done(); } },
      title, bar, body,
      h('div', { class: 'row end' },
        h('button', { class: 'btn ghost', type: 'button', onclick: () => { editing = false; refresh(); } }, 'Cancel'),
        h('button', { class: 'btn primary', type: 'submit' }, 'Done'))));
    requestAnimationFrame(grow);
    (body && n.title ? body : title).focus();
  }

  function refresh() {
    const n = N.get(id);
    if (!n) return;
    renderHead(n); renderContent(n); renderFiles(n); renderItems(n); renderThread(n);
  }

  refresh();
  if (fresh) queueMicrotask(() => (isList ? (N.get(id)?.title ? addItem.input.focus() : startEdit()) : startEdit()));
  return { els: [head, page, reply.form], refresh };
}

/**
 * The shared notes of one chat, in a sheet: open one, or start a new note or list. `reach` is
 * M.notesReach(cid): who in the chat has an app with shared notes.
 */
export function chatNotesSheet(N, chatKey, { reach, onOpen, onNew }) {
  const list = N.forChat(chatKey);
  const close = () => s.close();
  const pick = (fn) => () => { close(); fn(); };
  const oldNote = reach.old.length
    ? h('p', { class: 'muted small notes-old' }, reach.ok
      ? `${namesList(reach.old)} ${reach.old.length === 1 ? 'needs' : 'need'} to update Deadrop to see shared notes.`
      : `${namesList(reach.old)} ${reach.old.length === 1 ? 'needs' : 'need'} to update Deadrop before you can share notes here.`)
    : null;
  const s = sheet('Shared notes', [
    h('p', { class: 'muted small' }, 'Everyone in this chat can read and change these. They are end-to-end encrypted, like your messages.'),
    oldNote,
    list.length ? h('div', { class: 'actions shared-notes' }, list.map((n) => h('button', { class: 'action shared-note', type: 'button', 'data-id': n.id, onclick: pick(() => onOpen(n.id)) },
      icon(n.kind === 'list' ? 'list' : 'note', 16), ' ', h('span', { class: 'clip' }, noteTitle(n)), h('span', { class: 'muted small' }, ' · ' + summary(n))))) : null,
    reach.ok && !reach.canWrite ? h('p', { class: 'muted small' }, 'You cannot add notes here: you have not joined this group, or it is closed.') : null,
    reach.ok && reach.canWrite ? h('div', { class: 'actions' },
      h('button', { class: 'action', type: 'button', onclick: pick(() => onNew('note')) }, 'New shared note'),
      h('button', { class: 'action', type: 'button', onclick: pick(() => onNew('list')) }, 'New shared list')) : null,
  ]);
  return s;
}

function namesList(names) {
  if (names.length <= 2) return names.join(' and ');
  return `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`;
}
