// Deadrop UI. All rendering goes through h() and textContent, so message text is never parsed as HTML.

import { openPro, proAvailable, onProChange, PERKS } from './ui/pro.js';   // first: Pro state must be known before dom.js applies the theme
import { Messenger, REACTIONS, TTL_CHOICES, ttlLabel } from './core/messenger.js';
import { WrongPassphrase } from './core/store.js';
import { parseInvite } from './core/crypto.js';
import { canPost } from './core/groups.js';
import { THEMES, PRO_THEMES, isProTheme, BACKDROPS, BUBBLES, isPro, backdrop, setBackdrop, bubbleStyle, setBubbleStyle, refreshLook, currentTheme, applyTheme, fxEnabled, setFxEnabled, h, icon, iconBtn, toast, sheet, confirmDialog, displayName, avatar, timeFmt, sameDay, listTime, dayLabel, logo, passField, TEXT_STEPS, TEXT_NAMES, textSize, setTextSize, systemTextAvailable, haptic, FONTS, currentFont, setFont } from './ui/dom.js';
import * as vaultUi from './ui/vault.js';
import * as autoBackup from './ui/autobackup.js';
import * as devicesUi from './ui/devices.js';
import * as pushUi from './ui/push.js';
import { watchUpdates } from './ui/update.js';
import { attachButton, showSendFile, fileBlock } from './ui/files.js';
import { micButton, voiceBlock, stopVoice } from './ui/voice.js';
import { rich, plain, formatBar, continueList } from './ui/format.js';
import { Notes, chatKey, NOTE_LIMITS } from './core/notes.js';
import * as notesUi from './ui/notes.js';
import * as notesDrag from './ui/notes-drag.js';
import { morphAll, morphEnabled, setMorphEnabled } from './ui/morph.js';
import { MAX_FILE, sizeLabel } from './core/files.js';
import { replyLinks, place, threadsOf, threadMembers } from './core/threads.js';
import { usable, groupAvatar, groupStatus, closedReason, showNewGroup, showGroup } from './ui/groups.js';
import { native, relayOrigin } from './core/platform.js';
import { messageIndex, addMessage, searchMessages, searchNotes, searchChats } from './core/search.js';
import { searchBar, searchButton, searchRows } from './ui/search.js';
import { versionLabel } from './core/version.js';
import { listOrder } from './core/pins.js';
import { isMuted, nextMuteEnd } from './core/mute.js';
import * as pinsUi from './ui/pins.js';
import { muteRow, muteText } from './ui/mute.js';

onProChange(() => refreshLook());

const root = document.getElementById('app');
const coarse = matchMedia('(pointer: coarse)').matches;

let M = null;               // unlocked Messenger
let pendingInvite = null;   // invite link the app was opened with
let N = null;               // private notes and lists of the unlocked vault (core/notes.js)
let formatOpen = false;    // the format bar stays open across chats once shown
const ui = { search: null, notes: null, notesView: null, notesState: notesUi.indexState(), chat: null, thread: null, threadPeer: null, fresh: new Set(), msgs: [], editing: null, replyTo: null, replyThread: false, els: {} };

// ---------- boot ----------

async function boot() {
  // Plain visit to the site root: no invite, Pro link or ?app. pro-line.js may already have cleared a #pro hash.
  const opened = new URL(performance.getEntriesByType?.('navigation')[0]?.name || location.href);
  const bare = !location.hash && !location.search && !opened.hash && !opened.search;
  if (/^#i=/.test(location.hash)) {
    pendingInvite = location.href;
    history.replaceState(null, '', location.pathname);   // keep the invite secret out of the address bar and history
  }
  native?.onActive((active) => { if (active) { native.push.clearDelivered(); checkShared(); } });
  // In the apps, an invite link (https://deadrop.tonysapps.info/#i=…) opens Deadrop through a universal link.
  // deadrop://share is the share extension handing over something shared from another app.
  native?.onOpenUrl((url) => {
    if (url.startsWith('deadrop://share')) return void checkShared();
    if (url.startsWith('deadrop://invite?')) url = new URLSearchParams(url.slice(url.indexOf('?') + 1)).get('u') || '';   // from the web invite page
    if (!/#i=/.test(url)) return;
    if (M) offerInvite(url); else pendingInvite = url;   // after unlock, showMain() offers it
  });
  if (!native && 'serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});   // the apps ship their files
  watchUpdates();
  if (navigator.locks) {
    // Two tabs sharing one key store would corrupt the ratchets, so only one may run.
    const got = await new Promise((resolve) => {
      navigator.locks.request('deadrop-app', { ifAvailable: true }, (lock) => {
        resolve(!!lock);
        return lock ? new Promise(() => {}) : undefined;
      });
    });
    if (!got) return screen(h('div', { class: 'card' }, logo(), h('h1', {}, 'Deadrop is open in another tab'), h('p', { class: 'muted' }, 'Close the other tab, then reload this one.'), h('button', { class: 'btn primary', onclick: () => location.reload() }, 'Reload')));
  }
  if (!window.indexedDB || !window.crypto?.getRandomValues) return screen(h('div', { class: 'card' }, logo(), h('h1', {}, 'This browser is not supported'), h('p', { class: 'muted' }, 'Deadrop needs IndexedDB and Web Crypto. Private browsing windows often disable them.')));
  try {
    if (!(await Messenger.exists())) return pendingInvite && appleMobile() ? showGetApp() : bare && browserTab() ? showWelcome() : showSetup();
    // A device you chose to trust opens straight away, until its time runs out or you lock it.
    const trusted = await vaultUi.tryTrusted();
    if (trusted) {
      try { M = await Messenger.fromStore(trusted); return showMain(); } catch { try { trusted.close(); } catch { /* closed */ } M = null; }
    }
    showUnlock();
  } catch {
    screen(h('div', { class: 'card' }, logo(), h('h1', {}, 'Storage is unavailable'), h('p', { class: 'muted' }, 'Deadrop could not open its local database. Private browsing windows often block it.')));
  }
}

function screen(...content) {
  root.replaceChildren(h('div', { class: 'center' }, content));
}

const APP_STORE = 'https://apps.apple.com/app/id6841588513';

/** An iPhone or iPad browser (iPadOS reports itself as a Mac, but has touch), not the installed home-screen web app. */
function appleMobile() {
  if (native || matchMedia('(display-mode: standalone)').matches || navigator.standalone) return false;
  const ua = navigator.userAgent;
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

/** A normal browser tab: not the iOS/Android/Mac app and not the installed home-screen web app. */
function browserTab() {
  return !native && !matchMedia('(display-mode: standalone)').matches && !navigator.standalone;
}

// First visit to the site root in a browser, with nothing on this device yet: say what Deadrop is before asking
// for a name and passphrase. Anyone with Deadrop already set up here, the apps, the installed web app, and every
// invite, Pro or ?app link skip it and open exactly as before.
let welcomed = false;
function showWelcome() {
  welcomed = true;
  screen(h('div', { class: 'card welcome' },
    logo(),
    h('h1', {}, 'Deadrop'),
    h('p', { class: 'lead' }, 'A private messenger with no account, phone number or email.'),
    h('ul', { class: 'points' },
      h('li', {}, 'Messages, photos and files are end-to-end encrypted. The relay only passes along scrambled data.'),
      h('li', {}, 'Your keys and chats are created and kept on your device, locked by a passphrase only you know.'),
      h('li', {}, 'You add people by scanning their QR code or opening their invite link.'),
      h('li', {}, 'Group chats, shared notes and lists, and linking your other devices.')),
    h('button', { class: 'btn primary block', type: 'button', onclick: () => showSetup() }, 'Open Deadrop in this browser'),
    h('a', { class: 'btn block', href: APP_STORE, rel: 'noopener' }, 'Get the iPhone and iPad app'),
    h('nav', { class: 'welcome-links small', 'aria-label': 'About Deadrop' },
      h('a', { href: '/about/' }, 'About'),
      h('a', { href: '/privacy/' }, 'Privacy'),
      h('a', { href: '/support/' }, 'Support'),
      h('a', { href: 'https://github.com/ashlessscythe/deadrop', rel: 'noopener' }, 'Source code'))));
}

// Someone opened an invite in the iPhone or iPad browser with no Deadrop here. When the app is installed, iOS
// opens invite links in it (universal link), so this page mostly greets people who don't have it yet: it points
// them to the App Store and still lets them use Deadrop in the browser.
function showGetApp() {
  const invite = pendingInvite;
  const copied = h('p', { class: 'hint', role: 'status' });
  screen(h('div', { class: 'card' },
    logo(),
    h('h1', {}, 'You have a Deadrop invite'),
    h('p', { class: 'lead' }, 'Someone wants to message you privately. Get the Deadrop app, or use Deadrop right here in your browser.'),
    h('a', { class: 'btn primary block', href: APP_STORE, rel: 'noopener' }, 'Get the app on the App Store'),
    h('p', { class: 'hint' }, 'After installing, tap the invite link again and it opens in the app. Or copy it now and paste it under Add a contact.'),
    h('button', { class: 'btn block', type: 'button', onclick: () => navigator.clipboard?.writeText(invite).then(() => { copied.textContent = 'Invite link copied.'; }, () => { copied.textContent = 'Could not copy. Tap the invite link again after installing.'; }) }, 'Copy invite link'),
    copied,
    h('button', { class: 'btn block', type: 'button', onclick: () => showSetup() }, 'Continue in browser'),
    h('p', { class: 'small' }, 'Already have the app? ', h('a', { href: 'deadrop://invite?u=' + encodeURIComponent(invite) }, 'Open the invite in Deadrop'))));
}

function showSetup() {
  const name = h('input', { type: 'text', id: 'name', maxlength: 48, required: true, autocomplete: 'off', placeholder: 'Shown to people you connect with' });
  const p1 = passField('Passphrase', 'new-password', 'pass1');
  const p2 = passField('Repeat passphrase', 'new-password', 'pass2');
  const err = h('p', { class: 'error', role: 'alert' });
  const btn = h('button', { class: 'btn primary block', type: 'submit' }, 'Create my keys');
  const form = h('form', { class: 'card', onsubmit: async (e) => {
    e.preventDefault();
    err.textContent = '';
    if (p1.input.value.length < 8) return void (err.textContent = 'Use at least 8 characters. Four random words is a good passphrase.');
    if (p1.input.value !== p2.input.value) return void (err.textContent = 'The two passphrases do not match.');
    btn.disabled = true; btn.textContent = 'Creating keys…';
    try {
      M = await Messenger.create(p1.input.value, name.value.trim(), relayOrigin());
      showMain();
    } catch (ex) { err.textContent = ex.message || 'Could not set up storage.'; btn.disabled = false; btn.textContent = 'Create my keys'; }
  } },
    logo(),
    h('h1', {}, 'Deadrop'),
    h('p', { class: 'lead' }, 'Private messages with no account, phone number or email.'),
    h('ul', { class: 'points' },
      h('li', {}, 'Your keys and chats are created and kept on this device.'),
      h('li', {}, 'Messages are end-to-end encrypted. The relay only ever holds scrambled data.'),
      h('li', {}, 'You connect with someone by scanning their code.')),
    h('label', { class: 'field' }, h('span', {}, 'Your name'), name),
    p1.el, p2.el,
    h('p', { class: 'hint' }, 'The passphrase encrypts everything stored here. It cannot be reset: if you forget it, your chats are gone.'),
    err, btn,
    // Other ways to start (for example restoring an encrypted backup) come from ui/vault.js.
    vaultUi.setupExtras({ onRestored: async (store) => { M = await Messenger.fromStore(store); showMain(); } }),
    devicesUi.setupLinkButton({ qrSvg: qrFor, onLinked: async (store) => { M = await Messenger.fromStore(store); showMain(); } }),
    welcomed ? h('button', { class: 'btn link', type: 'button', onclick: () => showWelcome() }, 'What is Deadrop?') : null);
  screen(form);
  name.focus();
}

function showUnlock() {
  const p = passField('Passphrase', 'current-password', 'pass');
  p.input.removeAttribute('minlength');   // a duress PIN is shorter than any passphrase (docs/SPEC.md, D3)
  const err = h('p', { class: 'error', role: 'alert' });
  const btn = h('button', { class: 'btn primary block', type: 'submit' }, 'Unlock');
  const form = h('form', { class: 'card', onsubmit: async (e) => {
    e.preventDefault();
    err.textContent = '';
    btn.disabled = true; btn.textContent = 'Unlocking…';
    try {
      M = await Messenger.unlock(p.input.value);
      showMain();
    } catch (ex) {
      err.textContent = ex instanceof WrongPassphrase ? 'Wrong passphrase.' : (ex.message || 'Could not unlock.');
      btn.disabled = false; btn.textContent = 'Unlock';
      p.input.select();
    }
  } },
    logo(), h('h1', {}, 'Deadrop'), h('p', { class: 'lead' }, 'Enter your passphrase to unlock your chats.'),
    p.el, err, btn,
    // Extra ways to unlock (for example a passkey) come from ui/vault.js.
    vaultUi.unlockExtras({ onUnlocked: async (store) => { M = await Messenger.fromStore(store); showMain(); }, onError: (msg) => { err.textContent = msg; } }),
    h('button', { class: 'btn link', type: 'button', onclick: async () => {
      if (!(await confirmDialog('Erase everything?', 'This deletes your keys, contacts and every chat on this device. It cannot be undone, and without the passphrase nothing can be recovered.', 'Erase everything', true))) return;
      const { Store } = await import('./core/store.js');
      try { await Store.wipe(); } catch (ex) { toast(ex.message || 'Could not erase everything.', 8000); return; }
      location.reload();
    } }, 'Forgot it? Erase and start over'));
  screen(form);
  p.input.focus();
}

// ---------- main layout ----------

function showMain() {
  pushUi.onUnlocked?.(M);   // re-register this browser's push address if it changed
  // Clicking the empty space around the rows (the list itself or the pane behind it) closes the open chat.
  const list = h('ul', { class: 'contacts', role: 'list', onclick: (e) => { if (e.target === e.currentTarget && (ui.chat || ui.notes)) closeChat(); } });
  const dot = h('span', { class: 'dot', role: 'img' });
  const chat = h('main', { class: 'pane chat' });
  const listBar = h('header', { class: 'bar' },
    h('h1', { class: 'brand', role: 'button', tabindex: '0', title: 'Close chat', onclick: () => { if (ui.chat || ui.notes) closeChat(); },
      onkeydown: (e) => { if ((e.key === 'Enter' || e.key === ' ') && (ui.chat || ui.notes)) { e.preventDefault(); closeChat(); } } }, 'Deadrop', dot),
    searchButton(openSearch),
    iconBtn('plus', 'New chat, group, note or list', showNew),
    iconBtn('gear', 'Settings', showSettings));
  const shell = h('div', { class: 'shell' }, h('aside', { class: 'pane list' }, listBar, list, versionFoot()), chat);
  ui.search = null;
  ui.els = { shell, list, dot, chat, listBar, barKids: [...listBar.childNodes] };
  pinsUi.watchHolds(list, (cid) => pinsUi.chatMenu(M, cid, { details: chatDetails }));
  root.replaceChildren(shell);
  N = new Notes(M.store, notesChanged);
  N.me = M.me;
  N.onFolders = (rec, remote) => {
    if (!remote) M.syncFolders(rec).catch(() => {});
    renderList();
    if (ui.notes === 'index') renderNotes();
  };
  const notesReady = N.load().then(() => renderList()).catch(() => toast('Your notes could not be read.'));
  // Shared notes in chats (docs/SHARED-NOTES.md): from the chat, or from another of our devices.
  M.addEventListener('shared-note', (e) => {
    const d = e.detail;
    notesReady.then(() => N.applyShared(d)).then((r) => {
      if (r !== 'new') return;
      const n = N.get(d.n?.id);
      if (n) M.chatNotice(d.cid, `${M.nameIn(d.cid, n.by)} added a shared ${n.kind === 'list' ? 'list' : 'note'}${n.title ? `: ${n.title}` : '.'}`).catch(() => {});
    }).catch(() => {});
  });
  // New people in a group we run get the group's shared notes.
  M.addEventListener('group-added', (e) => {
    const { cid, iks } = e.detail;
    notesReady.then(() => { for (const n of N.forChat(chatKey(M.chatOf(cid)))) M.shareNote(cid, { note: n, only: iks }).catch(() => {}); });
  });
  M.addEventListener('device-removed', async () => { toast('This device was removed from your other device. Erasing…', 5000); await M.wipe().catch(() => {}); location.reload(); });
  M.addEventListener('prefs', (e) => {   // a theme picked on another of our devices
    const id = e.detail.theme;
    if ([...THEMES, ...PRO_THEMES].some(([t]) => t === id) && (!isProTheme(id) || isPro())) applyTheme(id);
  });
  M.addEventListener('note-sync', (e) => N?.applyRemote(e.detail.note, e.detail.removed).catch(() => {}));   // from another of our devices
  M.addEventListener('note-folders', (e) => { notesReady.then(() => N.applyFolders(e.detail.folders)).catch(() => {}); });   // docs/SYNC.md, O8
  // A note's file from another of our devices, or a request for one we have.
  M.addEventListener('note-file', (e) => {
    const { note, f, c, chat } = e.detail;
    notesReady.then(() => N.receiveFile(note, f, (i) => M.noteFileChunk(c, i), chat)).catch(() => {}).finally(() => M.dropNoteFile(c));
  });
  M.addEventListener('note-file-want', (e) => {
    const { note, f, did, cid, ik } = e.detail;
    notesReady.then(async () => {
      if (!N.hasFile(note, f)) return;
      const n = N.get(note);
      if (cid && (!n.chat || chatKey(n.chat) !== chatKey(M.chatOf(cid)))) return;   // only to the chat the note belongs to
      const rec = n.files.find((x) => x.id === f);
      const bytes = await N.readFile(note, f);
      await (cid ? M.sendSharedNoteFile(cid, note, rec, bytes, ik) : M.sendNoteFile(note, rec, bytes, did));
    }).catch(() => {});
  });

  M.addEventListener('connection', renderConnection);
  M.addEventListener('contacts', (e) => {
    const { added, removed } = e.detail;
    if (removed && removed === ui.chat) closeChat();
    renderList();
    if (ui.chat) { renderChatHead(); syncComposer(); }
    if (added) {
      document.querySelector('dialog.sheet[data-kind="add"]')?.close();
      toast('Connected. Compare safety numbers to be sure it is them.');
      openChat(added);
    }
  });
  M.addEventListener('message', (e) => {
    searchSaw(e.detail.cid, e.detail.msg);
    if (e.detail.cid !== ui.chat) return;
    const i = ui.msgs.findIndex((m) => m.id === e.detail.msg.id);
    if (i >= 0) ui.msgs[i] = e.detail.msg; else ui.msgs.push(e.detail.msg);
    renderMessages(i < 0 && e.detail.msg.from === 'me');   // your own new message (text or file) always shows
    renderChatHead();   // the Threads badge
  });
  M.addEventListener('removed', (e) => {
    searchSaw(e.detail.cid, null, e.detail.id);
    if (e.detail.cid !== ui.chat) return;
    ui.msgs = ui.msgs.filter((m) => m.id !== e.detail.id);
    if (ui.thread === e.detail.id) closeThread();   // the message the thread hangs on is gone
    renderMessages();
    renderChatHead();
  });
  M.addEventListener('notice', (e) => toast(e.detail.text, 7000));
  M.addEventListener('incoming', (e) => {
    if (!M.settings.notify || document.visibilityState === 'visible' || !('Notification' in window) || Notification.permission !== 'granted') return;
    if (isMuted(M.conversation(e.detail.cid))) return;
    // Deliberately content-free: no sender, no text.
    try { new Notification('Deadrop', { body: 'New message', tag: 'deadrop', icon: 'icon-192.png' }); } catch { /* not allowed here */ }
  });
  document.addEventListener('visibilitychange', syncActive);
  // Tapping empty space puts the keyboard away. Taps on messages, the header, controls and the composer keep doing what they do.
  document.addEventListener('click', (e) => {
    const a = document.activeElement;
    if (!a?.matches?.('textarea, input:not([type=checkbox]):not([type=radio])')) return;
    if (e.target.closest('input, textarea, select, button, a, label, [role=button], .bubble, .msg, .bar, .composer, .fmt-bar, .plus-menu, dialog, .note-edit, .check-item')) return;
    a.blur();
  });

  renderConnection();
  renderList();
  renderChat();
  if (pendingInvite) { const link = pendingInvite; pendingInvite = null; offerInvite(link); }
  else checkShared();
  vaultUi.quickUnlockOffer(M).then((card) => { if (card && list.isConnected) list.before(card); }).catch(() => {});
  autoBackup.startAutoBackup(M);   // Pro: scheduled encrypted backups (ui/autobackup.js)
}

function syncActive() {
  if (!M?.identity) return;
  const visible = document.visibilityState === 'visible';
  M.activeChat = visible ? ui.chat : null;
  if (visible && ui.chat) { M.markRead(ui.chat); if (ui.thread) readThread(); }
}

function renderConnection() {
  const s = M.connection;
  ui.els.dot.className = 'dot ' + s;
  const label = { online: 'Connected to the relay', connecting: 'Connecting…', offline: 'Offline. Messages will send when you reconnect.' }[s];
  ui.els.dot.title = label;
  ui.els.dot.setAttribute('aria-label', label);
}

let muteTimer = null;

function renderList() {
  drawList();
  // Redraw when a timed mute runs out, so its mark goes away. At most a day at a time: a longer timer would overflow.
  clearTimeout(muteTimer);
  const ends = nextMuteEnd([...M.contacts.values(), ...M.groups.values()]);
  if (ends !== null) muteTimer = setTimeout(() => { if (M?.identity) renderList(); }, Math.min(ends, 86400e3) + 50);
  morphAll(ui.els.list);
}

function drawList() {
  if (ui.search) return drawSearch();
  const contacts = listOrder([...M.contacts.values(), ...M.groups.values()]);
  const notesRow = N ? notesUi.notesRow(N, !!ui.notes && !N.get(ui.notes)?.chat, () => openNotesTop()) : null;
  if (!contacts.length) {
    ui.els.list.replaceChildren(notesRow || '', h('li', { class: 'empty' },
      h('p', { class: 'empty-title' }, 'No contacts yet'),
      h('p', { class: 'muted' }, 'Show your code to someone, or scan theirs, to start a private chat.'),
      h('button', { class: 'btn primary', type: 'button', onclick: () => showAdd() }, 'Add a contact')));
    return;
  }
  ui.els.list.replaceChildren(notesRow || '', ...contacts.map((c) => {
    const reconnect = !c.gid && !c.ratchet;
    const muted = isMuted(c);
    let preview = 'Connected. Say hello.';
    if (c.gid) preview = c.asked ? 'You were added. Open to join or decline.' : closedReason(c) || groupStatus(M, c);
    else if (c.via) preview = `Met in ${M.conversation('g_' + c.via)?.name || 'a group'}. Say hello.`;
    if (c.last) preview = (c.last.from === 'me' ? 'You: ' : c.gid ? M.memberName(c.id, c.last.from) + ': ' : '') + (plain(c.last.text) || 'Message');
    if (reconnect) preview = M.devices.length > 1 ? (c.md === 1 ? 'Connecting…' : 'On your other device') : 'Reconnect needed';
    const count = c.gid ? `${c.members.length} ${c.members.length === 1 ? 'member' : 'members'}` : '';
    return h('li', {},
      h('button', { class: 'contact' + (c.gid ? ' group-row' : '') + (c.id === ui.chat ? ' current' : '') + (c.pin ? ' pinned' : ''), type: 'button', 'data-cid': c.id, onclick: () => openChat(c.id) },
        c.gid ? groupAvatar(c) : avatar(c),
        h('span', { class: 'contact-main' },
          h('span', { class: 'contact-name' }, h('span', { class: 'clip' }, displayName(c)),
            c.gid ? h('span', { class: 'count', title: count, 'aria-label': count }, String(c.members.length)) : null,
            c.verified && h('span', { class: 'verified', title: 'Verified' }, icon('shield', 15)),
            muted ? h('span', { class: 'mute-mark', title: muteText(c), 'aria-label': muteText(c) }, icon('mute', 14)) : null),
          h('span', { class: 'contact-preview clip' + (reconnect ? ' reconnect' : '') }, preview)),
        h('span', { class: 'contact-side' },
          h('span', { class: 'contact-time' }, c.pin ? h('span', { class: 'pin-mark', title: 'Pinned', 'aria-label': 'Pinned' }, icon('pin', 13)) : null, c.last ? listTime(c.last.ts) : ''),
          c.unread ? h('span', { class: 'badge' + (muted ? ' quiet' : ''), 'aria-label': `${c.unread} unread` }, String(c.unread > 99 ? '99+' : c.unread)) : null)));
  }));
}

// ---------- search (core/search.js, ui/search.js) ----------
// Everything is searched on this device. Opening search decrypts the vault's messages into memory once
// (kept current from the messenger's events while search stays open); notes are already in memory.
// Nothing about a search is stored or sent. Cancel or Lock drops it all.

function openSearch() {
  if (ui.search) { ui.search.field?.focus(); return; }
  const s = { q: '', index: null, field: null, timer: 0 };
  ui.search = s;
  const bar = searchBar({ onInput: (q) => { s.q = q; clearTimeout(s.timer); s.timer = setTimeout(() => { if (ui.search === s) renderList(); }, 120); }, onClose: closeSearch });
  s.field = bar.field;
  ui.els.listBar.replaceChildren(...bar.els);
  ui.els.listBar.classList.add('searching');
  renderList();
  s.field.focus();
  M.store.entries('messages').then((entries) => {
    if (ui.search !== s) return;
    s.index = messageIndex(entries, (cid) => !!M.conversation(cid)?.gid);
    renderList();
  }).catch(() => { if (ui.search === s) { toast('Messages could not be searched.'); s.index = new Map(); renderList(); } });
}

function closeSearch() {
  if (!ui.search) return;
  clearTimeout(ui.search.timer);
  ui.search = null;   // the decrypted copy goes with it
  ui.els.listBar.classList.remove('searching');
  ui.els.listBar.replaceChildren(...ui.els.barKids);
  renderList();
}

/** Keep the open search's copy of the messages current: a new or changed message, or (msg null) a removed one. */
function searchSaw(cid, msg, removedId) {
  const s = ui.search;
  if (!s?.index) return;
  if (!msg) s.index.delete(cid + ':' + removedId);
  else {
    const group = !!M.conversation(cid)?.gid;
    const byId = group ? new Map([...s.index.values()].filter((r) => r.cid === cid).map((r) => [r.m.id, r.m])) : null;
    addMessage(s.index, cid, msg, byId);
  }
  if (s.q.trim()) { clearTimeout(s.timer); s.timer = setTimeout(() => { if (ui.search === s) renderList(); }, 250); }
}

function drawSearch() {
  const s = ui.search;
  const q = s.q;
  const convs = [...M.contacts.values(), ...M.groups.values()];
  const r = {
    q, ready: !!s.index,
    chats: searchChats(convs.map((c) => ({ cid: c.id, name: displayName(c), c })), q).map((x) => x.c),
    notes: N ? searchNotes(N.all().filter((n) => !n.chat || M.cidOfChat(n.chat)), q) : { hits: [], more: false },
    msgs: s.index ? searchMessages(s.index, q, { keep: (cid) => !!M.conversation(cid) }) : { hits: [], more: false },
  };
  const noteWhere = (n) => {
    if (n.chat) { const c = M.conversation(M.cidOfChat(n.chat)); return c ? (c.gid ? `in ${c.name || 'a group'}` : `with ${displayName(c)}`) : ''; }
    const f = N.folderOf(n);
    return f ? `in ${N.folder(f)?.name || 'a folder'}` : '';
  };
  ui.els.list.replaceChildren(...searchRows(r, {
    on: { chat: (cid) => openChat(cid), message: openHit, note: (id) => openNotes(id, false, null) },
    who: (cid, from) => M.memberName(cid, from),
    conv: (cid) => M.conversation(cid),
    noteWhere,
    current: { chat: ui.chat, note: ui.notes, msg: s.shown },
  }));
}

/** Open the chat a found message is in, opening its thread if it is in one, and show it. */
async function openHit(hit) {
  const s = ui.search;
  if (s) s.shown = hit.m.id;
  await openChat(hit.cid);
  if (ui.chat !== hit.cid) return;
  const conv = M.conversation(hit.cid);
  const m = ui.msgs.find((x) => x.id === hit.m.id);
  if (!m) return toast('That message is not here any more');
  const where = place(m, new Map(ui.msgs.map((x) => [x.id, x])), !!conv?.gid);
  if (where && !where.hidden) openThread(where.root, where.peer);
  // After the chat has settled at its newest message, stop following the bottom and go to this one.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const sc = ui.els.scroller;
    if (sc) follow(sc).pinned = false;
    jumpTo(m.id);
  }));
}

// ---------- shared from other apps ----------
// In the apps, "Deadrop" in the share sheet (photos, files, links, text) leaves what was shared for the app
// (native/ios/App/ShareExtension). Once unlocked, the app asks which chat it goes to: text and links go into
// that chat's message box, files through the usual send sheet, one after another. Nothing is sent unasked.

let sharing = false;
async function checkShared() {
  if (!native?.takeShared || !M || sharing) return;   // still locked: showMain() checks again after unlock
  sharing = true;
  try {
    const items = await native.takeShared();
    if (items.length && M) showSharePicker(items);
  } finally { sharing = false; }
}

function sharedSummary(files, text) {
  const photos = files.filter((f) => f.file?.type.startsWith('image/')).length;
  const others = files.length - photos;
  const parts = [];
  if (photos) parts.push(photos === 1 ? 'a photo' : `${photos} photos`);
  if (others) parts.push(others === 1 ? 'a file' : `${others} files`);
  if (text) parts.push(/^https?:\/\/\S+$/.test(text.trim()) ? 'a link' : 'some text');
  return parts.length > 1 ? parts.slice(0, -1).join(', ') + ' and ' + parts.at(-1) : parts[0];
}

function showSharePicker(items) {
  const files = items.filter((i) => i.kind === 'file');
  const text = items.filter((i) => i.kind === 'text').map((i) => i.text).join('\n');
  const chats = [...M.contacts.values(), ...M.groups.values()].filter((c) => !lockedReason(c))
    .sort((a, b) => (b.last?.ts || b.createdAt) - (a.last?.ts || a.createdAt));
  if (!chats.length) return toast('Add a contact first, then share to them from other apps.', 5000);
  let picked = null;
  const s = sheet('Send to…', [
    h('p', { class: 'muted' }, `Choose who gets ${sharedSummary(files, text)}. You can check it before it is sent.`),
    h('ul', { class: 'contacts share-pick', role: 'list' }, ...chats.map((c) => h('li', {},
      h('button', { class: 'contact' + (c.gid ? ' group-row' : ''), type: 'button', onclick: () => { picked = c.id; s.close(); } },
        c.gid ? groupAvatar(c) : avatar(c),
        h('span', { class: 'contact-main' }, h('span', { class: 'contact-name' }, h('span', { class: 'clip' }, displayName(c)))))))),
  ], { onClose: () => { if (picked) sendShared(picked, files, text); } });
}

async function sendShared(cid, files, text) {
  await openChat(cid);
  if (ui.chat !== cid || !ui.main) return;
  if (text) {
    const { input, grow } = ui.main;
    input.value = input.value ? input.value + '\n' + text : text;
    grow();
  }
  const next = (i) => {
    if (ui.chat !== cid) return;   // they moved on to another chat
    if (i >= files.length) { if (text) ui.main?.input.focus(); return; }
    const f = files[i];
    if (!f.file) { toast(`${f.name} is ${sizeLabel(f.size)}. Files can be up to ${sizeLabel(MAX_FILE)}.`, 5000); return next(i + 1); }
    showSendFile(M, cid, f.file, { onDone: () => next(i + 1) });
  };
  next(0);
}

// ---------- chat ----------

async function openChat(cid) {
  if (!M.conversation(cid)) return;
  closeThread();
  ui.chat = cid; ui.thread = null; M.activeThread = null; ui.editing = null; ui.replyTo = null; ui.notes = null; ui.notesView = null;
  ui.msgs = await M.messages(cid);
  if (ui.chat !== cid) return;
  ui.els.shell.classList.add('chat-open');
  renderList();
  renderChat();
  syncActive();
}

function closeChat() {
  closeThread();
  ui.main?.mic?.cancelRecording();
  stopVoice();
  ui.chat = null; ui.thread = null; M.activeThread = null; ui.editing = null; ui.replyTo = null; ui.msgs = [];
  ui.notes = null; ui.notesView = null;
  M.activeChat = null;
  ui.els.shell.classList.remove('chat-open');
  renderList();
  renderChat();
}

/** The chat's own elements: header, messages, banner, lock bar, composer. `thread` builds the one for the thread panel. */
function buildView(thread) {
  const c = M.conversation(ui.chat);
  const head = h('header', { class: 'bar' });
  const scroller = h('div', { class: 'messages', tabindex: '0', role: 'log', 'aria-label': thread ? 'Thread messages' : 'Messages' });
  const banner = h('div', { class: 'banner', hidden: true });
  const lockbar = h('div', { class: 'lockbar', hidden: true, role: 'status' });
  const input = h('textarea', { rows: 1, maxlength: 8000, 'aria-label': 'Message', placeholder: thread ? 'Reply in thread' : 'Message', enterkeyhint: coarse ? 'enter' : 'send' });
  const sendBtn = iconBtn('send', 'Send', () => submit(), 'send');
  // With nothing typed, the send button becomes the mic (if this device can record).
  const mic = micButton(M, () => (lockedReason(M.conversation(ui.chat)) ? null : { cid: ui.chat, links: sendLinks(), onSent: (links) => { finishReply(links); stick(true); } }));
  const syncMic = () => { const empty = !input.value.trim() && !ui.editing && !mic.hidden; sendBtn.hidden = empty; mic.classList.toggle('shown', empty); };
  const grow = () => { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 160) + 'px'; syncMic(); };
  input.addEventListener('input', grow);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.shiftKey || coarse) && !e.isComposing && continueList(input)) { e.preventDefault(); return; }
    if (e.key === 'Enter' && !e.shiftKey && !coarse && !e.isComposing) { e.preventDefault(); submit(); }
    if (e.key === 'Escape' && ui.editing) { e.preventDefault(); e.stopPropagation(); setEditing(null); }
  });
  async function submit() {
    const text = input.value;
    if (!text.trim()) return;
    input.value = ''; grow();
    try {
      if (ui.editing) { const id = ui.editing; setEditing(null); await M.editMessage(c.id, id, text); }
      else { const links = sendLinks(); haptic('light'); await M.sendText(c.id, text, links); finishReply(links); stick(true); }
    } catch (ex) { input.value = text; grow(); toast(ex.message); }
    input.focus();
  }
  const fmt = formatBar(input, () => showFormat(false));
  fmt.hidden = !formatOpen;
  function showFormat(on) {
    formatOpen = on;
    fmt.hidden = !on;
    if (!input.disabled) input.focus();
  }
  const attach = attachButton((file) => showSendFile(M, ui.chat, file, sendLinks()), { onFormat: () => showFormat(fmt.hidden), formatOn: () => !fmt.hidden });
  // Pasting an image (or file) goes through the same confirm-and-send sheet as the paperclip. Plain text pastes as usual.
  input.addEventListener('paste', (e) => {
    const file = [...(e.clipboardData?.files || [])][0];
    if (!file) return;
    e.preventDefault();
    if (attach.disabled) return;
    showSendFile(M, ui.chat, file, sendLinks());
  });
  const form = h('form', { class: 'composer', onsubmit: (e) => { e.preventDefault(); submit(); } }, fmt, attach, input, sendBtn, mic);
  syncMic();
  return { head, scroller, input, banner, grow, lockbar, sendBtn, attach, mic, form };
}

function renderChat() {
  closeThread();
  const { chat } = ui.els;
  const c = ui.chat && M.conversation(ui.chat);
  if (!c && ui.notes) { ui.main = null; return renderNotes(); }
  if (!c) {
    ui.main = null;
    chat.replaceChildren(h('div', { class: 'placeholder' }, logo(), h('p', { class: 'muted' }, 'Pick a chat, or add a contact to start one.')));
    return;
  }
  const v = buildView(false);
  ui.main = v;
  Object.assign(ui.els, v);
  v.pinbar = h('div', { class: 'pinbar', hidden: true });
  chat.replaceChildren(v.head, v.pinbar, v.scroller, v.banner, v.lockbar, v.form);
  renderChatHead();
  syncComposer();
  syncReplyBar();
  renderMessages(true);
  if (!coarse && !v.input.disabled) v.input.focus();
}

/** Why the open chat cannot be written in right now, or null. */
function lockedReason(c) {
  if (!c) return null;
  if (c.gid && c.asked) return { text: 'You were added to this group. If you join, its other members can connect with you as new, unverified contacts.', join: true };
  if (c.gid) return canPost(c) ? null : { text: closedReason(c) };
  // A contact restored from a backup has no session until the two devices pair again.
  if (c.ratchet) return null;
  // On a linked device (docs/SYNC.md): contacts on 1.4 introduce themselves shortly; older apps only reach the device they paired with.
  if (M.devices.length > 1) return c.md === 1 ? { text: 'Connecting this device to them…' } : { text: 'New messages from them arrive on your other device until they update Deadrop.' };
  return { text: 'Reconnect needed. Scan a new code with this person to keep chatting here.', reconnect: true };
}

function syncComposer() {
  const c = M.conversation(ui.chat);
  if (!c) return;
  const why = lockedReason(c);
  for (const v of ui.thread ? [ui.main, ui.els] : [ui.main]) {
    if (!v?.lockbar?.isConnected) continue;
    v.input.disabled = v.sendBtn.disabled = !!why;
    if (v.attach) v.attach.disabled = !!why;
    if (v.mic) { v.mic.disabled = !!why; if (why) v.mic.cancelRecording(); }
    v.lockbar.hidden = !why;
    if (!why) continue;
    if (ui.editing) setEditing(null);
    fillLockbar(v.lockbar, c, why);
  }
}

function fillLockbar(lockbar, c, why) {
  lockbar.replaceChildren(...[h('span', {}, why.text),
    why.reconnect ? h('button', { class: 'btn primary', type: 'button', onclick: () => showAdd() }, 'Add a contact') : null,
    why.join ? h('div', { class: 'row' },
      h('button', { class: 'btn primary', type: 'button', onclick: () => M.joinGroup(c.id).catch((ex) => toast(ex.message)) }, 'Join'),
      h('button', { class: 'btn danger', type: 'button', onclick: async () => {
        if (await confirmDialog('Decline this group?', 'The group is removed from this device and its members are told you left.', 'Decline', true)) M.deleteGroup(c.id).catch((ex) => toast(ex.message));
      } }, 'Decline')) : null].filter(Boolean));
}

function renderChatHead() {
  const c = M.conversation(ui.chat);
  if (!c || !ui.main?.head) return;
  mainHead(c, ui.main.head);
  if (ui.thread) threadHead(c, ui.els.head);
}

function threadHead(c, head) {
  head.replaceChildren(
    iconBtn('close', 'Close thread', closeThread),
    h('div', { class: 'head-main' }, h('span', { class: 'head-name' }, 'Thread'), h('span', { class: 'head-sub clip' }, c.gid && ui.threadPeer ? `Private with ${M.memberName(c.id, ui.threadPeer)}. Nobody else in the group sees it.` : 'with ' + displayName(c))));
}

function mainHead(c, head) {
  if (c.gid) {
    const details = () => showGroup(M, c.id, { onContact: showContact });
    head.replaceChildren(
      iconBtn('back', 'Back to chats', closeChat, 'only-narrow'),
      h('button', { class: 'head-id', type: 'button', onclick: details, 'aria-label': `${c.name}, group details` },
        groupAvatar(c, 'small'),
        h('span', { class: 'head-main' },
          h('span', { class: 'head-name clip' }, c.name),
          h('span', { class: 'head-sub' + (canPost(c) ? '' : ' warn') }, groupStatus(M, c), c.ttl ? [' · ', icon('clock', 13), ttlLabel(c.ttl)] : null))),
      notesBtn(c), threadsBtn(c), iconBtn('info', 'Group details', details));
    return;
  }
  const sub = !c.ratchet ? (M.devices.length > 1 ? (c.md === 1 ? 'Connecting…' : 'On your other device') : 'Reconnect needed') : c.verified ? 'Verified' : 'Not verified yet';
  head.replaceChildren(
    iconBtn('back', 'Back to chats', closeChat, 'only-narrow'),
    h('button', { class: 'head-id', type: 'button', onclick: () => showContact(c.id), 'aria-label': `${displayName(c)}, contact details` },
      avatar(c, 'small'),
      h('span', { class: 'head-main' },
        h('span', { class: 'head-name clip' }, displayName(c)),
        h('span', { class: 'head-sub' + (!c.ratchet ? ' warn' : c.verified ? ' ok' : '') }, c.ratchet && c.verified && icon('shield', 13), sub, c.ttl ? [' · ', icon('clock', 13), ttlLabel(c.ttl)] : null))),
    notesBtn(c), threadsBtn(c), iconBtn('info', 'Contact details', () => showContact(c.id)));
}

/** The chat's shared notes (docs/SHARED-NOTES.md), with how many there are. */
function notesBtn(c) {
  const n = N ? N.forChat(chatKey(M.chatOf(c.id))).length : 0;
  const b = iconBtn('note', n ? `Shared notes, ${n}` : 'Shared notes', () => showChatNotes(c.id));
  b.classList.add('notes-btn');
  if (n) b.append(h('span', { class: 'badge thread-badge', 'aria-hidden': 'true' }, String(n)));
  return b;
}

function showChatNotes(cid) {
  if (!N) return;
  notesUi.chatNotesSheet(N, chatKey(M.chatOf(cid)), {
    reach: M.notesReach(cid),
    onOpen: (id) => openNotes(id, false, cid),
    onNew: async (kind) => {
      try {
        const n = await N.create(kind, { chat: M.chatOf(cid) });
        M.chatNotice(cid, `You added a shared ${kind === 'list' ? 'list' : 'note'}.`).catch(() => {});
        openNotes(n.id, true, cid);
      } catch (ex) { toast(ex.message); }
    },
  });
}

function threadsBtn() {
  const all = [...threadsOf(ui.msgs, !!M.conversation(ui.chat)?.gid).values()];
  const n = all.length, fresh = all.reduce((x, t) => x + t.unread, 0);
  const b = iconBtn('thread', n ? `Threads, ${n}${fresh ? `, ${fresh} new` : ''}` : 'Threads', showThreads);
  if (n) b.append(h('span', { class: 'badge thread-badge' + (fresh ? ' fresh' : ''), 'aria-hidden': 'true' }, String(n)));
  return b;
}

/** Every thread in this conversation, newest activity first. */
function showThreads() {
  const conv = M.conversation(ui.chat);
  const list = [...threadsOf(ui.msgs, !!conv.gid).values()].sort((a, b) => b.last - a.last);
  const s = sheet('Threads', list.length
    ? h('div', { class: 'actions thread-list' }, list.map((t) => {
      const root = messageById(t.root);
      const name = conv.gid && t.peer ? `Private with ${M.memberName(conv.id, t.peer)}` : !root ? 'Original message' : root.from === 'me' ? 'You' : displayName(conv);
      return h('button', { class: 'action thread-item' + (t.unread ? ' fresh' : ''), type: 'button', onclick: () => { s.close(); openThread(t.root, t.peer); } },
        h('span', { class: 'thread-item-who' }, name),
        h('span', { class: 'clip' }, root ? plain(root.body) || root.file?.name || '' : 'This message is gone'),
        h('span', { class: 'thread-item-meta' }, `${t.count} ${t.count === 1 ? 'reply' : 'replies'} \u00b7 ${listTime(t.last)}`, t.unread ? h('span', { class: 'new-pill' }, `${t.unread} new`) : null));
    }))
    : h('p', { class: 'muted' }, 'No threads yet. Swipe left on a message, then tap In thread, to start one.' + (conv.gid ? ' In a group, a thread is private between you and the person you reply to.' : '')));
}

function stick(force) { stickTo(ui.els.scroller, force); }

// Keeping a chat at its newest message. A scroller is "pinned" while the person is at (or near) the
// bottom; it stays pinned until they scroll up themselves. While pinned, anything that changes the
// layout (a new message, a picture loading, the keyboard or composer changing size, the reply banner
// closing) scrolls it back down, instead of measuring once and hoping nothing moves afterwards.
const NEAR_BOTTOM = 140;
const pins = new WeakMap();   // scroller -> { pinned, ro }
const toBottom = (s) => { s.scrollTop = s.scrollHeight; };

function follow(s) {
  let pin = pins.get(s);
  if (pin) return pin;
  pin = { pinned: true, ro: null };
  pins.set(s, pin);
  s.addEventListener('scroll', () => { pin.pinned = s.scrollHeight - s.scrollTop - s.clientHeight < NEAR_BOTTOM; }, { passive: true });
  s.addEventListener('load', () => { if (pin.pinned) toBottom(s); }, true);   // pictures in file previews
  if (window.ResizeObserver) pin.ro = new ResizeObserver(() => { if (pin.pinned) toBottom(s); });
  return pin;
}

/** Watch the scroller and its last few rows for size changes. Called after each render. */
function watchRows(s) {
  const pin = follow(s);
  if (!pin.ro) return;
  pin.ro.disconnect();
  pin.ro.observe(s);
  const rows = s.children;
  for (let i = Math.max(0, rows.length - 4); i < rows.length; i++) pin.ro.observe(rows[i]);
}

function stickTo(s, force) {
  if (!s) return;
  const pin = follow(s);
  if (force) pin.pinned = true;
  if (!pin.pinned) return;
  toBottom(s);
  requestAnimationFrame(() => { if (pin.pinned) toBottom(s); });
}

function setEditing(id) {
  ui.editing = id;
  const { banner, input, grow } = ui.els;
  if (!id) { input.value = ''; grow(); syncReplyBar(); return; }
  const msg = ui.msgs.find((m) => m.id === id);
  ui.replyTo = null;
  banner.hidden = false;
  banner.replaceChildren(h('span', {}, 'Editing message'), h('button', { class: 'btn link', type: 'button', onclick: () => setEditing(null) }, 'Cancel'));
  input.value = msg.body; grow(); input.focus();
}

const messageById = (id) => ui.msgs.find((m) => m.id === id);

/** Links to put on the next message: a reply to one message, a reply inside a thread, or nothing. */
function sendLinks() {
  const parent = ui.replyTo && messageById(ui.replyTo);
  const group = !!M.conversation(ui.chat)?.gid;
  if (ui.thread) {   // inside a thread everything stays in it, to the same person
    const to = parent || messageById(ui.thread);
    return { re: to ? to.id : ui.thread, th: ui.thread, ...(group && ui.threadPeer ? { pr: ui.threadPeer } : {}) };
  }
  return replyLinks(parent, ui.replyThread, { group, byId: new Map(ui.msgs.map((x) => [x.id, x])) });
}

/** After a send: clear the reply, and if it started a thread, go there. */
function finishReply(links) {
  const wasThread = !ui.thread && links.th;
  ui.replyTo = null; ui.replyThread = false;
  if (wasThread) return openThread(links.th, links.pr || null);
  syncReplyBar();
  if (ui.els.input) ui.els.input.placeholder = ui.thread ? 'Reply in thread' : 'Message';
}

/** Whether a reply to this message can be a thread: in a group that is a private chat with its author. */
function canThread(m) {
  const conv = M.conversation(ui.chat);
  if (!conv?.gid) return m.from !== 'sys';
  return !!replyLinks(m, true, { group: true, byId: new Map(ui.msgs.map((x) => [x.id, x])) }).th;
}

/** Start replying to a message (swipe left, or the menu). Inside a thread the reply nests under it. */
function startReply(id, inThread = false) {
  if (!messageById(id) || lockedReason(M.conversation(ui.chat))) return;
  ui.editing = null; ui.replyTo = id; ui.replyThread = inThread && canThread(messageById(id));
  syncReplyBar();
  ui.els.input?.focus();
}

function syncReplyBar() {
  const { banner, input } = ui.els;
  if (!banner?.isConnected || ui.editing) return;
  const m = ui.replyTo && messageById(ui.replyTo);
  if (!m) ui.replyTo = null;
  if (input) input.placeholder = ui.thread ? 'Reply in thread' : m ? 'Reply' : 'Message';
  banner.hidden = !m;
  if (!m) return;
  const conv = M.conversation(ui.chat);
  const name = m.from === 'me' ? 'yourself' : conv.gid ? M.memberName(conv.id, m.from) : displayName(conv);
  banner.replaceChildren(
    h('span', { class: 'clip reply-to' }, 'Replying to ', h('b', {}, name), ': ', plain(m.body) || m.file?.name || ''),
    h('span', { class: 'row' },
      ui.thread || !canThread(m) ? null : h('button', { class: 'btn link', type: 'button', 'aria-pressed': String(ui.replyThread),
        onclick: () => { ui.replyThread = !ui.replyThread; syncReplyBar(); } }, ui.replyThread ? 'In thread \u2713' : 'In thread'),
      h('button', { class: 'btn link', type: 'button', onclick: () => { ui.replyTo = null; ui.replyThread = false; syncReplyBar(); } }, 'Cancel')));
}

document.addEventListener('deadrop:reply', (e) => { if (ui.chat) startReply(e.detail.id, !!ui.thread); });
document.addEventListener('deadrop:hold', (e) => { const m = ui.chat && messageById(e.detail.id); if (m && m.from !== 'sys') showActions(m); });

const TICKS = { queued: ['◷', 'Waiting to send'], sent: ['✓', 'Sent'], delivered: ['✓✓', 'Delivered'], read: ['✓✓', 'Read'], failed: ['!', 'Not delivered'] };

/** Redraw the main chat, and the thread panel on top of it when one is open. */
function renderMessages(forceBottom) {
  renderPinbar();
  if (ui.main?.scroller) drawMessages(ui.main.scroller, null, null, forceBottom && !ui.thread);
  if (ui.thread) drawMessages(ui.els.scroller, ui.thread, ui.threadPeer, forceBottom);
}

function drawMessages(s, thread, peer, forceBottom) {
  if (!s) return;
  const nearBottom = forceBottom || follow(s).pinned;
  const conv = M.conversation(ui.chat);
  if (!conv) return;
  const group = conv.gid ? conv : null;
  const who = (from) => (from === 'me' ? 'You' : group ? M.memberName(conv.id, from) : displayName(conv));
  const byId = new Map(ui.msgs.map((m) => [m.id, m]));
  const threads = threadsOf(ui.msgs, !!group);
  const sorted = [...ui.msgs].sort((a, b) => a.ts - b.ts);
  // The main chat leaves thread replies out. A thread reads like a chat, oldest first, so new messages are always at the bottom.
  const shown = thread ? threadMembers(sorted, thread, peer, !!group) : sorted.filter((m) => !place(m, byId, !!group));
  const out = [];
  if (!thread) out.push(h('p', { class: 'notice' }, icon('lock', 14), ' Messages here are end-to-end encrypted and stored only on your devices.'));
  let lastDay = null;
  let divided = false;
  for (const m of shown) {
    if (thread && !divided && ui.fresh.has(m.id)) { divided = true; out.push(h('div', { class: 'new-divider' }, h('span', {}, 'New'))); }
    if (!lastDay || !sameDay(lastDay, m.ts)) { out.push(h('div', { class: 'day' }, h('span', {}, dayLabel(m.ts)))); lastDay = m.ts; }
    if (m.from === 'sys') { out.push(h('p', { class: 'sys' }, m.body)); continue; }
    const root = m.re && !(thread && m.re === thread) ? byId.get(m.re) : null;
    const quoted = m.re && (!thread ? m.q : root);   // in a thread, a reply to the root needs no quote
    const status = m.from === 'me' ? TICKS[shownStatus(m)] : null;
    // One chip per emoji, with a count when several people chose it.
    const tally = new Map();
    for (const [by, emoji] of Object.entries(m.reactions || {})) {
      const t = tally.get(emoji) || { n: 0, mine: false };
      t.n += 1; if (by === 'me') t.mine = true;
      tally.set(emoji, t);
    }
    const canJoin = group && canPost(group);   // in a group, tapping someone else's reaction adds yours
    const reacts = [...tally].map(([emoji, t]) => h('button', {
      class: 'react' + (t.mine ? ' mine' : '') + (canJoin ? ' open' : ''), type: 'button',
      'aria-label': group ? `${emoji}, ${t.n} ${t.n === 1 ? 'person' : 'people'}${t.mine ? ', including you' : ''}` : `${emoji} from ${t.n > 1 ? 'both of you' : t.mine ? 'you' : 'them'}`,
      onclick: (e) => { e.stopPropagation(); if (t.mine || canJoin) M.react(ui.chat, m.id, emoji).catch((ex) => toast(ex.message)); } },
      emoji, t.n > 1 ? h('span', { class: 'react-n' }, String(t.n)) : null));
    const mine = thread ? [] : [...threads.values()].filter((t) => t.root === m.id);
    const count = mine.reduce((n, t) => n + t.count, 0);
    const newer = mine.reduce((n, t) => n + t.unread, 0);
    out.push(h('div', { class: 'msg ' + (m.from === 'me' ? 'me' : 'them') + (m.status === 'failed' ? ' failed' : '') + (ui.fresh.has(m.id) ? ' fresh' : '') , 'data-id': m.id },
      h('div', { class: 'bubble', role: 'button', tabindex: '0', 'aria-label': 'Message options',
        onclick: () => showActions(m), onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); showActions(m); } } },
        group && m.from !== 'me' ? h('span', { class: 'sender' }, who(m.from)) : null,
        quoted ? h(root ? 'button' : 'div', { class: 'quote', type: root ? 'button' : null, 'aria-label': root ? 'Jump to the message you replied to' : null, onclick: root ? (e) => { e.stopPropagation(); jumpTo(root.id); } : null }, h('span', { class: 'quote-who' }, root ? who(root.from) : 'Reply'), h('span', { class: 'clip' }, root ? plain(root.body) || root.file?.name || '' : 'Original message is gone')) : null,
        m.file?.voice ? voiceBlock(M, ui.chat, m) : m.file ? fileBlock(M, ui.chat, m) : null,
        m.body ? h('div', { class: 'body' }, rich(m.body)) : null,
        h('span', { class: 'meta' },
          m.pin ? h('span', { class: 'pinned-mark', title: 'Pinned', 'aria-label': 'Pinned' }, '📌 ') : null,
          m.edited ? 'edited · ' : '', m.expiresAt ? [icon('clock', 11), ' '] : null, timeFmt.format(m.ts),
          status ? h('span', { class: 'ticks ' + shownStatus(m), title: status[1], 'aria-label': status[1] }, ' ' + status[0]) : null)),
      reacts.length || count || thread ? h('div', { class: 'under' }, reacts,
        thread ? h('button', { class: 'thread-link', type: 'button', onclick: () => startReply(m.id, true) }, 'Reply') : null,
        count ? h('button', { class: 'thread-link' + (newer ? ' fresh' : ''), type: 'button', onclick: () => (mine.length === 1 ? openThread(m.id, mine[0].peer) : showThreads()) }, icon('thread', 13), ` ${count} ${count === 1 ? 'reply' : 'replies'}`, newer ? h('span', { class: 'new-pill' }, `${newer} new`) : null) : null) : null));
  }
  // A message that just arrived (not on screen in the last draw) slides in; the first draw of a chat does not animate.
  const seen = s.deadropSeen;
  s.deadropSeen = new Set(shown.map((m) => m.id));
  if (seen) for (const el of out) if (el.dataset?.id && !seen.has(el.dataset.id)) el.classList.add('arrive');
  s.replaceChildren(...out);
  watchRows(s);
  if (nearBottom) stickTo(s, true);
}

/** Open a thread as a panel over the chat: translucent, with the chat blurred behind it. */
function openThread(id, peer = null) {
  if (!ui.main) return;
  closeThread();
  ui.thread = id; ui.threadPeer = peer; ui.editing = null; ui.replyTo = null; ui.replyThread = false;
  const group = !!M.conversation(ui.chat)?.gid;
  // Remember what was new so it can be shown as new, then count it as read.
  ui.fresh = new Set(threadMembers(ui.msgs, id, peer, group).filter((m) => m.from !== 'me' && m.read === false).map((m) => m.id));
  M.activeThread = { root: id, peer };
  const v = buildView(true);
  const layer = h('div', { class: 'thread-layer' },
    h('div', { class: 'thread-backdrop', onclick: closeThread }),
    h('section', { class: 'thread-panel', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Thread' },
      h('div', { class: 'grab', 'aria-hidden': 'true' }), v.head, v.scroller, v.banner, v.lockbar, v.form));
  // Tapping anywhere that is not a message, the composer or a control puts the panel away, like an iOS peek.
  layer.addEventListener('click', (e) => { if (!e.target.closest('.msg, .composer, .banner, .lockbar, button, a, input, textarea')) closeThread(); });
  layer.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !ui.editing && !document.querySelector('dialog[open]')) closeThread(); });
  ui.els.shell.append(layer);
  ui.layer = layer;
  for (const pane of ui.els.shell.querySelectorAll(':scope > .pane')) pane.inert = true;
  Object.assign(ui.els, v);
  renderChatHead();
  syncComposer();
  syncReplyBar();
  renderMessages(true);
  const first = v.scroller.querySelector('.new-divider');
  if (first) first.scrollIntoView({ block: 'center' });
  readThread();
  if (!coarse && !v.input.disabled) v.input.focus();
}

/** Close the thread panel and go back to the chat underneath. */
function closeThread() {
  if (!ui.thread) return;
  ui.els.mic?.cancelRecording();
  const layer = ui.layer;
  ui.thread = null; ui.threadPeer = null; ui.layer = null;
  if (M) M.activeThread = null;
  ui.fresh = new Set(); ui.replyTo = null; ui.replyThread = false; ui.editing = null;
  if (ui.main) Object.assign(ui.els, ui.main);
  for (const pane of ui.els.shell.querySelectorAll(':scope > .pane')) pane.inert = false;
  layer.classList.add('closing');
  setTimeout(() => layer.remove(), 200);
  if (M?.conversation(ui.chat)) { renderMessages(); renderChatHead(); syncReplyBar(); }
  if (!coarse) ui.main?.input.focus();
}

/** The open thread is on screen: its messages are read. The "new" marks stay until you leave. */
function readThread() {
  const cid = ui.chat, root = ui.thread, peer = ui.threadPeer;
  M.markThreadRead(cid, root, peer).then((ids) => {
    if (ui.chat !== cid || !ids.length) return;
    for (const m of ui.msgs) if (ids.includes(m.id)) m.read = true;
    renderChatHead();
  }).catch(() => {});
}

/** Scroll to a message in the open view and flash it. */
function jumpTo(id) {
  const el = ui.els.scroller?.querySelector(`[data-id="${id}"]`);
  if (!el) return toast('That message is not here any more');
  el.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 1400);
}

/** Pinned messages of the open chat, newest pin first, in a bar under the header. Tapping it goes to
 *  the pinned message, then the next one on the next tap. */
function renderPinbar() {
  const bar = ui.main?.pinbar;
  if (!bar) return;
  const pinned = ui.msgs.filter((m) => m.pin && m.from !== 'sys').sort((a, b) => b.pin - a.pin);
  bar.hidden = !pinned.length;
  if (!pinned.length) { bar.replaceChildren(); return; }
  const at = Math.min(Number(bar.dataset.at) || 0, pinned.length - 1);
  const m = pinned[at];
  const text = plain(m.body) || (m.file?.voice ? 'Voice message' : m.file?.name) || '';
  bar.replaceChildren(h('button', { class: 'pinbar-go', type: 'button', 'aria-label': `Pinned message${pinned.length > 1 ? ` ${at + 1} of ${pinned.length}` : ''}: ${text}`, onclick: () => {
    if (m.th && m.id !== m.th && !ui.main.scroller.querySelector(`[data-id="${m.id}"]`)) openThread(m.th, m.pr || null);
    else jumpTo(m.id);
    bar.dataset.at = String((at + 1) % pinned.length);
    renderPinbar();
  } }, h('span', { class: 'pinbar-icon', 'aria-hidden': 'true' }, '📌'),
    h('span', { class: 'pinbar-text' }, h('span', { class: 'pinbar-label' }, pinned.length > 1 ? `Pinned ${at + 1} of ${pinned.length}` : 'Pinned'), h('span', { class: 'clip' }, text))),
  h('button', { class: 'icon-btn pinbar-x', type: 'button', 'aria-label': 'Unpin', title: 'Unpin', onclick: () => M.setMessagePinned(ui.chat, m.id, false).then(() => toast('Unpinned'), (ex) => toast(ex.message)) }, icon('close', 16)));
}

/** Keep a copy of a message (and its file) as a private note. */
async function saveToNotes(cid, m) {
  const conv = M.conversation(cid);
  if (!N || !conv) return;
  const who = m.from === 'me' ? 'You' : conv.gid ? M.memberName(conv.id, m.from) : displayName(conv);
  const when = new Date(m.ts).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const what = m.file?.voice ? 'Voice message' : m.file ? m.file.name : '';
  try {
    let n = await N.create('note', { title: `${who}, ${when}`.slice(0, NOTE_LIMITS.title), body: (m.body || what).slice(0, NOTE_LIMITS.body) });
    if (m.file && m.file.state !== 'gone' && !m.file.gone) {
      if (m.file.state === 'remote') { toast('Downloading…', 1500); await M.downloadFile(cid, m.id); }
      const bytes = await M.readFile(cid, m.id);
      n = await N.addFile(n.id, { bytes, name: m.file.name, type: m.file.type, thumb: m.file.thumb });
      const f = n?.files[n.files.length - 1];
      if (f) noteFileSync.added(n.id, f);   // copied to our other devices
    }
    haptic('select');
    toast('Saved to notes');
  } catch (ex) { toast(ex.message || 'Could not save it to notes.', 5000); }
}

/** Read receipts work both ways: with sending them turned off, we don't show when others read ours either. */
function shownStatus(m) { return m.status === 'read' && !M.settings.readReceipts ? 'delivered' : m.status; }

/** When a message was sent, delivered and read, and anything else about it. */
function showInfo(cid, m) {
  const conv = M.conversation(cid);
  const full = (t) => new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
  const row = (k, v) => (v ? h('div', { class: 'info-row' }, h('dt', {}, k), h('dd', {}, v)) : null);
  const mine = m.from === 'me';
  const who = mine ? 'You' : conv?.gid ? M.memberName(conv.id, m.from) : conv ? displayName(conv) : '';
  const st = shownStatus(m);
  const status = { queued: 'Waiting to send', sent: 'Sent', delivered: 'Delivered', read: 'Read', failed: 'Not delivered' }[st];
  const known = (t, k) => (t ? full(t) : st === k || (k === 'delivered' && st === 'read') ? 'Yes' : null);
  const read = !M.settings.readReceipts ? (st === 'delivered' ? 'Hidden, because you turned off read receipts' : null)
    : known(m.rAt, 'read') || (st === 'delivered' ? 'Not yet, or they turned off read receipts' : null);
  sheet('Message info', h('dl', { class: 'info' },
    row('From', who),
    row(mine ? 'Sent' : 'Sent (their clock)', full(m.ts)),
    mine && !conv?.gid ? row('Delivered', known(m.dAt, 'delivered')) : null,
    mine && !conv?.gid ? row('Read', read) : null,
    mine ? row('Status', status) : null,
    mine && conv?.gid && m.reached ? row('Reached', `${m.reached} ${m.reached === 1 ? 'person' : 'people'}`) : null,
    m.edited ? row('Edited', 'Yes') : null,
    m.pin ? row('Pinned', full(m.pin)) : null,
    m.expiresAt ? row('Disappears', full(m.expiresAt)) : null,
    m.file ? row(m.file.voice ? 'Voice message' : 'File', m.file.voice ? `${Math.round(m.file.voice.ms / 1000)} s, ${sizeLabel(m.file.size)}` : `${m.file.name}, ${sizeLabel(m.file.size)}`) : null,
    row('Encryption', 'End-to-end. The relay only saw scrambled data.')));
}

/** The whole message in a sheet where text can be selected, so part of a long message can be copied. */
function showSelectText(m) {
  const text = plain(m.body);
  const box = h('div', { class: 'select-text', tabindex: '0' }, text);
  const s = sheet('Select text', [
    box,
    h('div', { class: 'actions' },
      h('button', { class: 'action', type: 'button', onclick: async () => {
        const part = String(getSelection() || '');
        try { await navigator.clipboard.writeText(part || text); toast(part ? 'Copied the selection' : 'Copied'); s.close(); } catch { toast('Could not copy'); }
      } }, 'Copy')),
  ]);
}

function showActions(m) {
  const cid = ui.chat;
  const mine = m.from === 'me';
  const conv = M.conversation(cid);
  if (!conv) return;
  const locked = !!lockedReason(conv);   // nothing can be sent here: only local actions make sense
  const oops = (ex) => toast(ex.message);
  const act = (label, fn, cls = '') => h('button', { class: 'action ' + cls, type: 'button', onclick: () => { s.close(); fn(); } }, label);
  const s = sheet('Message', [
    h('p', { class: 'action-quote clip-2' }, plain(m.body) || m.file?.name || ''),
    locked ? null : h('div', { class: 'react-row', role: 'group', 'aria-label': 'React' }, REACTIONS.map((emoji) =>
      h('button', { class: 'react-pick' + (m.reactions?.me === emoji ? ' on' : ''), type: 'button', 'aria-label': 'React ' + emoji, onclick: () => { s.close(); haptic('select'); M.react(cid, m.id, emoji).catch(oops); } }, emoji))),
    h('div', { class: 'actions' },
      locked ? null : act('Reply', () => startReply(m.id, !!ui.thread)),
      !ui.thread && !locked && canThread(m) && act('Reply in thread', () => startReply(m.id, true)),
      !ui.thread && [...threadsOf(ui.msgs, !!conv.gid).values()].filter((t) => t.root === m.id).map((t) => act(conv.gid ? `Open thread with ${M.memberName(conv.id, t.peer)}` : 'Open thread', () => openThread(m.id, t.peer))),
      m.body ? act('Copy text', async () => { try { await navigator.clipboard.writeText(m.body); toast('Copied'); } catch { toast('Could not copy'); } }) : null,
      m.body ? act('Select text', () => showSelectText(m)) : null,
      act(m.pin ? 'Unpin' : 'Pin', () => M.setMessagePinned(cid, m.id, !m.pin).then(() => { haptic('select'); toast(m.pin ? 'Unpinned' : 'Pinned to the top of the chat'); }, oops)),
      act('Save to notes', () => saveToNotes(cid, m)),
      mine && !locked && act('Edit', () => setEditing(m.id)),
      act('Info', () => showInfo(cid, m)),
      act(mine && !locked ? 'Delete for everyone' : 'Delete for me', async () => {
        let text = 'The message is removed from this device only.';
        if (mine && !locked) text = conv.gid ? 'The message is removed here and for everyone in the group the next time they connect.' : 'The message is removed here and on their device the next time it connects.';
        if (await confirmDialog('Delete message?', text, 'Delete', true)) M.deleteMessage(cid, m.id).catch(oops);
      }, 'danger')),
  ]);
}

// ---------- adding contacts and groups ----------

/** The + button: straight to "Add a contact" until there is someone to make a group with. */
function showNew() {
  const act = (label, fn) => h('button', { class: 'action', type: 'button', onclick: () => { s.close(); fn(); } }, label);
  const s = sheet('New', h('div', { class: 'actions' },
    act('Add a contact', () => showAdd()),
    [...M.contacts.values()].some(usable) ? act('New group', () => showNewGroup(M, { onCreated: openChat })) : null,
    notesUi.newChoices(() => s.close(), newNote),
    N?.list().length || N?.folders().length ? act('All notes & lists', () => openNotesTop()) : null));
}

// ---------- private notes and lists (ui/notes.js) ----------

/** Show the notes index, or one note when `id` is given. `from` is the chat a shared note was opened from. */
function openNotes(id = null, fresh = false, from = null) {
  if (ui.chat) { closeThread(); ui.chat = null; ui.thread = null; M.activeThread = null; ui.editing = null; ui.replyTo = null; ui.msgs = []; M.activeChat = null; }
  ui.notes = id || 'index';
  ui.notesFrom = from;
  ui.els.shell.classList.add('chat-open');
  renderList();
  renderNotes(fresh);
}

/** The notes index at its top level, nothing selected. */
function openNotesTop() { ui.notesState = notesUi.indexState(); openNotes(); }

async function newNote(kind, folder = null) {
  try { const n = await N.create(kind, { folder }); openNotes(n.id, true); } catch (ex) { toast(ex.message); }
}

function renderNotes(fresh = false) {
  const { chat } = ui.els;
  if (ui.notes === 'index' || !N.get(ui.notes)) {
    ui.notes = 'index'; ui.notesView = null;
    if (notesDrag.dragging()) return;   // drawn again once the note is dropped
    chat.replaceChildren(...notesUi.notesIndex(N, ui.notesState, { onOpen: (id) => openNotes(id), onNew: newNote, onBack: closeChat, redraw: () => { if (ui.notes === 'index') renderNotes(); } }));
    morphAll(chat);
    return;
  }
  const n = N.get(ui.notes);
  const cid = n.chat ? M.cidOfChat(n.chat) : null;
  const back = cid ? () => openChat(cid) : () => { ui.notesState.folder = N.folderOf(N.get(n.id)); openNotes(); };
  const v = notesUi.noteView(N, ui.notes, { fresh, onBack: back, shared: n.chat ? sharedOpts(n, cid, back) : null, files: noteFileSync });
  ui.notesView = { id: ui.notes, ...v };
  chat.replaceChildren(...v.els);
}

/** Files of private notes travel to our other linked devices (docs/SYNC.md, O7). */
// A shared note's files go to everyone in its chat too (docs/SHARED-NOTES.md, N10).
const noteCid = (id) => { const c = N.get(id)?.chat; return c ? M.cidOfChat(c) : null; };
const noteFileSync = {
  added: (id, f) => {
    const cid = noteCid(id);
    if (!cid && !M.hasLinkedDevices) return;
    N.readFile(id, f.id).then((b) => (cid ? M.sendSharedNoteFile(cid, id, f, b) : M.sendNoteFile(id, f, b))).catch(() => {});
  },
  canGet: (id) => !!noteCid(id) || !!M?.hasLinkedDevices,
  get: async (id, fid) => {
    const cid = noteCid(id);
    if (cid) { await M.askSharedNoteFile(cid, id, fid); toast('Asked the chat for it. It comes over when someone who has it opens Deadrop.', 5000); return; }
    await M.askNoteFile(id, fid); toast('Asked your other devices. It comes over the next time one of them is open.', 5000);
  },
};

/** What the note view needs for a note shared in a chat. */
function sharedOpts(n, cid, back) {
  const conv = cid && M.conversation(cid);
  const admin = conv?.gid && conv.admin === M.me;
  return {
    where: !conv ? 'in a chat you no longer have' : conv.gid ? `in ${conv.name || 'this group'}` : `with ${displayName(conv)}`,
    nameOf: (ik) => (cid ? M.nameIn(cid, ik) : 'Someone'),
    canDeleteAll: !!cid && (n.by === M.me || !!admin),
    onRemove: async (everyone) => { await N.remove(n.id, false, everyone); back(); },
  };
}

function notesChanged(n, removed, remote, info) {
  const shared = n?.chat || info?.chat;
  if (!remote && shared) {
    // To the chat and our other devices (docs/SHARED-NOTES.md). Removing it for ourselves only goes to our devices.
    const cid = M?.cidOfChat(shared);
    if (cid) (n ? M.shareNote(cid, { note: n }) : M.shareNote(cid, { del: removed, ownOnly: !info.everyone })).catch(() => {});
  } else if (!remote) M?.syncNote(n, removed).catch(() => {});   // to our other devices (docs/SYNC.md)
  renderList();
  if (shared && ui.chat && !ui.notes) { renderChatHead(); return; }
  if (!ui.notes) return;
  if (ui.notes === 'index') return renderNotes();
  if (removed && removed === ui.notes) { const cid = shared && M.cidOfChat(shared); return cid ? openChat(cid) : openNotes(); }
  if (n && ui.notesView?.id === n.id) ui.notesView.refresh();
}

async function offerInvite(link) {
  try { parseInvite(link); } catch (ex) { return toast(ex.message); }
  if (await confirmDialog('Connect with this invite?', 'You opened an invite link. Connecting shares your name with the person who sent it and lets you message each other.', 'Connect')) accept(link);
}

async function accept(link, onError) {
  try {
    await M.acceptInvite(link);   // the 'contacts' event opens the chat
  } catch (ex) { onError ? onError(ex.message) : toast(ex.message, 5000); }
}

function showAdd(startTab = 'show') {
  let stopScan = null, current = null;
  const body = h('div', { class: 'add' });
  const tabs = h('div', { class: 'tabs', role: 'tablist' });
  const s = sheet('Add a contact', [tabs, body], { onClose: () => stopScan?.() });
  s.el.dataset.kind = 'add';

  async function showMine(fresh) {
    stopScan?.(); stopScan = null;
    body.replaceChildren(h('p', { class: 'muted' }, 'Preparing your code…'));
    let link;
    try { link = await (fresh === true ? M.newInvite() : M.getInvite()); } catch (ex) {
      if (current !== 'show') return;
      body.replaceChildren(h('p', { class: 'error' }, ex.message), h('button', { class: 'btn primary', type: 'button', onclick: showMine }, 'Try again'));
      return;
    }
    const { qrcode } = await import('./vendor/qr.js');
    if (current !== 'show') return;   // the person switched tabs while the code was loading
    const qr = qrcode(0, 'M');
    qr.addData(link);
    qr.make();
    body.replaceChildren(
      h('div', { class: 'qr', role: 'img', 'aria-label': 'Your invite as a QR code' }, qrSvg(qr)),
      h('p', { class: 'muted small' }, 'Let them scan this from your screen. The code connects one person, once, and stops working after 24 hours. If you send the link instead, anyone who reads it first could connect in their place, so compare safety numbers afterwards.'),
      h('div', { class: 'row' },
        h('button', { class: 'btn', type: 'button', title: 'Cancel this code and make a new one', onclick: async () => { await showMine(true); if (current === 'show') toast('New code ready. The old one no longer works.'); } }, 'New code'),
        h('button', { class: 'btn', type: 'button', onclick: async () => { try { await navigator.clipboard.writeText(link); toast('Invite link copied'); } catch { toast('Could not copy'); } } }, 'Copy link'),
        navigator.share && h('button', { class: 'btn', type: 'button', onclick: () => navigator.share({ title: 'Deadrop invite', url: link }).catch(() => {}) }, 'Share…')));
  }

  function showScan() {
    const video = h('video', { playsinline: true, muted: true, 'aria-label': 'Camera preview' });
    const status = h('p', { class: 'muted small', role: 'status' }, 'Point the camera at their code.');
    const paste = h('input', { type: 'url', placeholder: 'Or paste an invite link', 'aria-label': 'Invite link', autocomplete: 'off', spellcheck: 'false' });
    const err = h('p', { class: 'error', role: 'alert' });
    const go = h('button', { class: 'btn primary', type: 'submit' }, 'Connect');
    const connect = async (link) => {
      err.textContent = '';
      try { parseInvite(link); } catch (ex) { err.textContent = ex.message; return false; }
      go.disabled = true; status.textContent = 'Connecting…';
      await accept(link, (msg) => { err.textContent = msg; status.textContent = ''; });
      go.disabled = false;
      return true;
    };
    body.replaceChildren(
      h('div', { class: 'viewfinder' }, video), status,
      h('form', { class: 'row', onsubmit: (e) => { e.preventDefault(); connect(paste.value); } }, paste, go), err);
    startScan(video, (text) => connect(text)).then((stop) => { if (!s.el.open || current !== 'scan') stop(); else stopScan = stop; })
      .catch(() => { status.textContent = 'The camera is not available. You can paste an invite link instead.'; video.parentElement.hidden = true; });
  }

  const tab = (id, label, fn) => h('button', { class: 'tab', type: 'button', role: 'tab', 'data-tab': id, onclick: () => select(id) }, label);
  const views = { show: showMine, scan: showScan };
  function select(id) {
    current = id;
    for (const b of tabs.children) b.setAttribute('aria-selected', String(b.dataset.tab === id));
    views[id]();
  }
  tabs.append(tab('show', 'My code'), tab('scan', 'Scan a code'));
  select(startTab);
}

/** A QR code for some text, as SVG. */
async function qrFor(text) {
  const { qrcode } = await import('./vendor/qr.js');
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  return qrSvg(qr);
}

function qrSvg(qr) {
  const ns = 'http://www.w3.org/2000/svg';
  const n = qr.getModuleCount(), q = 4;
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + q} ${r + q}h1v1h-1z`;
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${n + q * 2} ${n + q * 2}`);
  svg.setAttribute('shape-rendering', 'crispEdges');
  const bg = document.createElementNS(ns, 'rect');
  bg.setAttribute('width', '100%'); bg.setAttribute('height', '100%'); bg.setAttribute('fill', '#fff');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', d); p.setAttribute('fill', '#000');
  svg.append(bg, p);
  return svg;
}

/** Scan QR codes from the camera until one is accepted. Resolves to a stop function. */
async function startScan(video, onText) {
  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
  let stopped = false, busy = false, timer = null;
  const stop = () => { stopped = true; clearTimeout(timer); for (const t of stream.getTracks()) t.stop(); };
  video.srcObject = stream;
  await video.play();
  let detector = null, jsQR = null;
  if ('BarcodeDetector' in window) { try { detector = new BarcodeDetector({ formats: ['qr_code'] }); } catch { detector = null; } }
  if (!detector) ({ jsQR } = await import('./vendor/qr.js'));
  const canvas = document.createElement('canvas');
  const tick = async () => {
    if (stopped) return;
    if (!busy && video.readyState >= 2 && video.videoWidth) {
      let text = null;
      try {
        if (detector) text = (await detector.detect(video))[0]?.rawValue || null;
        else {
          const scale = Math.min(1, 640 / video.videoWidth);
          canvas.width = Math.round(video.videoWidth * scale); canvas.height = Math.round(video.videoHeight * scale);
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
          text = jsQR(img.data, img.width, img.height)?.data || null;
        }
      } catch { text = null; }
      if (text && !stopped) { busy = true; try { await onText(text); } finally { busy = false; } }
    }
    timer = setTimeout(tick, 220);
  };
  tick();
  return stop;
}

// ---------- contact details ----------

/** Contact or group details, whichever the chat is. */
function chatDetails(cid) {
  if (M.conversation(cid)?.gid) showGroup(M, cid, { onContact: showContact });
  else showContact(cid);
}

function showContact(cid) {
  const c = M.contacts.get(cid);
  if (!c) return;
  const alias = h('input', { type: 'text', maxlength: 48, value: c.alias || '', placeholder: c.name || 'Name', 'aria-label': 'Your name for this contact' });
  alias.addEventListener('change', () => M.updateContact(cid, { alias: alias.value }));
  const verified = h('input', { type: 'checkbox', role: 'switch' });
  verified.checked = !!c.verified;
  verified.addEventListener('change', () => M.updateContact(cid, { verified: verified.checked }));
  const ttl = h('select', { 'aria-label': 'Disappearing messages' }, TTL_CHOICES.map((t) => h('option', { value: String(t) }, ttlLabel(t))));
  ttl.value = String(c.ttl || 0);
  ttl.addEventListener('change', () => M.setTtl(cid, Number(ttl.value)));
  const s = sheet(displayName(c), [
    h('div', { class: 'profile' }, avatar(c, 'big'), c.name && c.alias ? h('p', { class: 'muted small' }, `They call themselves “${c.name}”.`) : null),
    h('label', { class: 'field' }, h('span', {}, 'Your name for them'), alias),
    pinsUi.pinSwitch(M, cid),
    muteRow(M, cid),
    h('section', { class: 'group' },
      h('h3', {}, 'Safety number'),
      h('div', { class: 'safety', 'aria-label': 'Safety number' }, M.safetyNumber(cid).map((g) => h('span', {}, g))),
      h('p', { class: 'muted small' }, 'Compare these digits with the ones on their screen, in person or on a call. If they match, nobody intercepted your connection.'),
      c.via ? h('p', { class: 'muted small' }, `You met through ${M.conversation('g_' + c.via) ? `the group “${M.conversation('g_' + c.via).name}”` : 'a group'}. The person who runs that group passed on the invite and could have swapped it, so compare the digits before you rely on this contact.`) : null,
      h('label', { class: 'toggle' }, h('span', {}, 'I compared them and they match'), verified)),
    h('section', { class: 'group' },
      h('h3', {}, 'Disappearing messages'),
      h('label', { class: 'toggle' }, h('span', {}, 'Delete new messages after'), ttl),
      h('p', { class: 'muted small' }, 'Applies to both of you. Messages are removed from each device once the time is up.')),
    h('button', { class: 'btn block', type: 'button', onclick: () => { s.close(); showReport(cid); } }, 'Report…'),
    h('button', { class: 'btn danger block', type: 'button', onclick: async () => {
      if (!(await confirmDialog(`Delete ${displayName(c)}?`, 'This erases the chat and its keys from this device and stops them from sending you messages. They are not told.', 'Delete contact', true))) return;
      s.close();
      M.deleteContact(cid);
    } }, 'Delete contact and chat'),
  ]);
}

/** Report a contact for abuse. The person chooses what is sent; by default the contact is also blocked and deleted. */
function showReport(cid) {
  const c = M.contacts.get(cid);
  if (!c) return;
  const REASONS = [['spam', 'Spam or scam'], ['harassment', 'Harassment, bullying or threats'], ['sexual', 'Sexual content'], ['violence', 'Violence or self-harm'], ['illegal', 'Something illegal'], ['other', 'Something else']];
  const reason = h('select', { 'aria-label': 'What is wrong' }, h('option', { value: '' }, 'Choose a reason'), REASONS.map(([v, label]) => h('option', { value: v }, label)));
  const note = h('textarea', { maxlength: 1000, rows: 3, placeholder: 'Anything that helps us understand (optional)', 'aria-label': 'Details' });
  const include = h('input', { type: 'checkbox', role: 'switch', checked: true });
  const block = h('input', { type: 'checkbox', role: 'switch', checked: true });
  const err = h('p', { class: 'error', role: 'alert' });
  const send = h('button', { class: 'btn danger block', type: 'submit' }, 'Send report');
  const s = sheet(`Report ${displayName(c)}`, h('form', { onsubmit: async (e) => {
    e.preventDefault();
    if (!reason.value) { err.textContent = 'Choose a reason.'; return; }
    err.textContent = ''; send.disabled = true;
    try {
      await M.report(cid, { reason: reason.value, note: note.value.trim(), include: include.checked });
    } catch (ex) { err.textContent = ex.message; send.disabled = false; return; }
    s.close();
    if (block.checked) { try { await M.deleteContact(cid); } catch { /* already gone */ } }
    toast(block.checked ? 'Report sent. They are blocked and the chat is deleted.' : 'Report sent. Thank you.', 5000);
  } },
    h('p', { class: 'muted small' }, 'Your chats are end-to-end encrypted, so nobody else can see them. A report sends what you choose below to the people who run Deadrop, who review reports and can shut down the reported account.'),
    h('label', { class: 'field' }, h('span', {}, 'What is wrong'), reason),
    h('label', { class: 'field' }, h('span', {}, 'Details'), note),
    h('label', { class: 'toggle' }, h('span', {}, 'Include the last 20 messages of this chat'), include),
    h('p', { class: 'muted small' }, 'They are sent readable, along with their name and the key that identifies them. Nothing that identifies you is sent. You can also write to support@notice.tonysapps.info.'),
    h('label', { class: 'toggle' }, h('span', {}, `Block and delete ${displayName(c)}`), block),
    err, send));
}

// ---------- settings ----------

function showSettings() {
  const name = h('input', { type: 'text', maxlength: 48, value: M.profile.name, 'aria-label': 'Your name' });
  name.addEventListener('change', () => { if (name.value.trim()) M.setName(name.value); });
  const receipts = h('input', { type: 'checkbox', role: 'switch' });
  receipts.checked = M.settings.readReceipts;
  receipts.addEventListener('change', () => M.setSettings({ readReceipts: receipts.checked }).then(() => { if (ui.chat) renderMessages(); }));
  const notify = h('input', { type: 'checkbox', role: 'switch' });
  notify.checked = M.settings.notify && 'Notification' in window && Notification.permission === 'granted';
  notify.addEventListener('change', async () => {
    if (notify.checked) {
      const ok = 'Notification' in window && (await Notification.requestPermission()) === 'granted';
      if (!ok) { notify.checked = false; toast('Notifications are blocked for this site in your browser.'); }
    }
    M.setSettings({ notify: notify.checked });
  });

  const cur = passField('Current passphrase', 'current-password', 'cp0');
  const n1 = passField('New passphrase', 'new-password', 'cp1');
  const n2 = passField('Repeat new passphrase', 'new-password', 'cp2');
  const perr = h('p', { class: 'error', role: 'alert' });
  const pbtn = h('button', { class: 'btn', type: 'submit' }, 'Change passphrase');
  const pform = h('form', { class: 'stack', onsubmit: async (e) => {
    e.preventDefault();
    perr.textContent = '';
    if (n1.input.value.length < 8) return void (perr.textContent = 'Use at least 8 characters.');
    if (n1.input.value !== n2.input.value) return void (perr.textContent = 'The two new passphrases do not match.');
    pbtn.disabled = true;
    try {
      await M.changePassphrase(cur.input.value, n1.input.value);
      pform.reset(); toast('Passphrase changed');
    } catch (ex) { perr.textContent = ex.message; }
    pbtn.disabled = false;
  } }, cur.el, n1.el, n2.el, perr, pbtn);

  const morphSw = h('input', { type: 'checkbox', role: 'switch' });
  morphSw.checked = morphEnabled();
  morphSw.addEventListener('change', () => setMorphEnabled(morphSw.checked));
  const fx = h('input', { type: 'checkbox', role: 'switch' });
  fx.checked = fxEnabled();
  fx.addEventListener('change', () => setFxEnabled(fx.checked));
  // Text size: five steps, or follow the iPhone's own text size.
  const ts0 = textSize();
  const range = h('input', { type: 'range', min: 0, max: TEXT_STEPS.length - 1, step: 1, 'aria-label': 'Text size', class: 'text-range' });
  range.value = ts0 === 'system' ? 1 : ts0;
  const tsName = h('span', { class: 'text-size-name' });
  const sysSw = h('input', { type: 'checkbox', role: 'switch' });
  sysSw.checked = ts0 === 'system';
  const showTs = () => { range.disabled = sysSw.checked; tsName.textContent = sysSw.checked ? 'iPhone setting' : TEXT_NAMES[+range.value]; };
  range.addEventListener('input', () => { setTextSize(+range.value); haptic('select'); showTs(); });
  sysSw.addEventListener('change', () => { setTextSize(sysSw.checked ? 'system' : +range.value); showTs(); });
  showTs();
  const textGroup = h('section', { class: 'group' }, h('h3', {}, 'Text size'),
    h('div', { class: 'text-size' }, h('span', { class: 'a-small', 'aria-hidden': 'true' }, 'A'), range, h('span', { class: 'a-big', 'aria-hidden': 'true' }, 'A')),
    tsName,
    systemTextAvailable() ? h('label', { class: 'toggle' }, h('span', {}, native ? 'Match iPhone text size' : 'Match system text size'), sysSw) : null);
  // Font: the theme's own, console fonts, and handwritten/fun ones. Locked Pro fonts stay visible and open the Pro dialog.
  const fontCard = ([id, label, , tier]) => {
    const locked = tier === 'pro' && !isPro();
    return h('button', { class: 'font-card' + (locked ? ' locked' : ''), type: 'button', role: 'radio', 'data-font': id || null, 'data-theme': id ? null : currentTheme(),
      'aria-checked': String(id === currentFont()), 'aria-label': locked ? `${label}, Deadrop Pro` : label, onclick: () => {
        if (locked) return openPro(`The ${label} font is part of Deadrop Pro.`);
        setFont(id); haptic('select');
        for (const b of fontsEl.querySelectorAll('.font-card')) b.setAttribute('aria-checked', String((b.dataset.font || '') === id));
      } },
      h('span', { class: 'sample' }, id === 'vt323' || FONTS.find((f) => f[0] === id)?.[2] === 'console' ? '> hello_' : 'Hey there!'),
      h('span', { class: 'font-name' }, label, locked ? h('span', { class: 'pro-tag' }, 'PRO') : null));
  };
  const fontsGroup = (title, kinds) => [h('p', { class: 'font-sub' }, title), h('div', { class: 'fonts' }, FONTS.filter((f) => kinds.includes(f[2]) && (f[3] !== 'pro' || proAvailable())).map(fontCard))];
  const fontsEl = h('section', { class: 'group', role: 'radiogroup', 'aria-label': 'Font' }, h('h3', {}, 'Font'),
    fontsGroup('Theme', ['free']), fontsGroup('Console', ['console']), fontsGroup('Handwritten & fun', ['fun']));
  const pro = isPro();
  const themeCard = ([id, label], locked) => h('button', { class: 'theme-card' + (locked ? ' locked' : ''), type: 'button', role: 'radio', 'data-theme': id, 'aria-checked': String(id === currentTheme()),
    'aria-label': locked ? `${label}, Deadrop Pro` : null, onclick: () => {
      if (locked) return openPro(`The ${label} theme is part of Deadrop Pro.`);
      applyTheme(id); haptic('select');
      M.syncTheme(id).catch(() => {});
      for (const b of themes.children) b.setAttribute('aria-checked', String(b.dataset.theme === id));
    } }, h('span', { class: 'demo' }, 'Hey'), h('span', { class: 'demo me' }, 'Hello!'), h('span', { class: 'theme-name' }, label, locked ? h('span', { class: 'pro-tag' }, 'PRO') : null));
  const themes = h('div', { class: 'themes', role: 'radiogroup', 'aria-label': 'Theme' }, THEMES.map((t) => themeCard(t, false)), proAvailable() ? PRO_THEMES.map((t) => themeCard(t, !pro)) : []);

  // Deadrop Pro: looks only. Locked choices stay visible and open the Pro dialog.
  const picker = (label, list, value, set) => {
    const sel = h('select', { 'aria-label': label }, list.map(([id, name]) => h('option', { value: id, selected: id === value }, name + (id && !pro ? ' (Pro)' : ''))));
    sel.addEventListener('change', () => {
      if (sel.value && !isPro()) { const name = sel.selectedOptions[0].textContent.replace(' (Pro)', ''); sel.value = ''; return openPro(`${label}: ${name} is part of Deadrop Pro.`); }
      set(sel.value);
    });
    return h('label', { class: 'field' }, h('span', {}, label), sel);
  };
  const proSection = !proAvailable() ? null : h('section', { class: 'group pro-group' },
    h('h3', {}, 'Deadrop Pro'),
    pro ? h('p', { class: 'muted small' }, 'Deadrop Pro is on. Thank you for supporting Deadrop!')
      : h('div', { class: 'stack' },
        h('p', { class: 'muted small' }, `Optional, ${native ? 'one purchase' : '$3.99 once'}. Adds looks, up to 5 linked devices and automatic backups. Everything that sends, stores or protects your messages is free for everyone.`),
        h('ul', { class: 'muted small pro-perks' }, PERKS.map((x) => h('li', {}, x)))),
    picker('Animated background', BACKDROPS, backdrop(), setBackdrop),
    picker('Bubble style', BUBBLES, bubbleStyle(), setBubbleStyle),
    h('div', { class: 'row' }, h('button', { class: 'btn' + (pro ? '' : ' primary'), type: 'button', onclick: () => openPro() }, pro ? (native ? 'Deadrop Pro' : 'Manage key') : 'Get Deadrop Pro')),
    h('p', { class: 'muted small' }, 'Deadrop Pro has no account. Without a key Deadrop never contacts the Pro server; with one, it checks the key about once a day, and that check carries only the key.' + (native ? ' An App Store purchase is checked on this device.' : '')));

  const security = h('section', { class: 'group' },
    h('h3', {}, 'Privacy'),
    h('label', { class: 'toggle' }, h('span', {}, 'Send read receipts'), receipts),
    h('p', { class: 'muted small' }, 'When this is off, people can\'t see when you read their messages, and you can\'t see when they read yours.'));
  const eraseGroup = h('section', { class: 'group' },
    h('h3', {}, 'This device'),
    h('div', { class: 'row' },
      h('button', { class: 'btn', type: 'button', onclick: () => { s.close(); lockNow(); } }, 'Lock now'),
      h('button', { class: 'btn danger', type: 'button', onclick: async () => {
        if (!(await confirmDialog('Erase everything?', 'This deletes your keys, contacts and every chat on this device, and empties your mailbox on the relay. It cannot be undone.', 'Erase everything', true))) return;
        // A tab still holding the storage open blocks the erase until it lets go: say so, then start over.
        try { await M.wipe(); } catch (ex) { toast(ex.message || 'Could not erase everything.', 8000); await new Promise((r) => setTimeout(r, 8000)); }
        location.reload();
      } }, 'Erase everything')));

  // Each category is its own page. [id, title, icon, one-line hint, content]
  const pages = [
    ['appearance', 'Appearance', 'palette', 'Theme, text size, font', [
      h('section', { class: 'group' }, h('h3', {}, 'Theme'), themes,
        h('label', { class: 'toggle' }, h('span', {}, 'Animated background'), fx),
        h('label', { class: 'toggle' }, h('span', {}, 'Morphing preview text'), morphSw)),
      textGroup,
      fontsEl]],
    proSection ? ['pro', 'Deadrop Pro', 'star', pro ? 'On' : 'Backgrounds, bubbles, more devices', [proSection]] : null,
    ['notifications', 'Notifications', 'bell', 'Alerts for new messages', [
      native ? null : h('section', { class: 'group' },
        h('h3', {}, 'While open'),
        h('label', { class: 'toggle' }, h('span', {}, 'Notify me while Deadrop is open in the background'), notify),
        h('p', { class: 'muted small' }, 'Notifications only ever say “New message”.')),
      pushUi.settingsSection(M)]],
    ['security', 'Privacy & Security', 'shield', native ? 'Face ID, duress PIN, passphrase' : 'Passkey, duress PIN, passphrase', [
      security,
      vaultUi.securitySection(M),
      h('section', { class: 'group' }, h('h3', {}, 'Passphrase'), pform),
      eraseGroup]],
    ['backup', 'Backup', 'archive', 'Encrypted backups', [vaultUi.backupSection(M)]],
    ['devices', 'Linked devices', 'devices', 'Your other devices, safety number', [devicesUi.settingsSection(M, { startScan, isPro, openPro })]],
    ['about', 'About', 'info', 'Version, privacy, support', [
      h('section', { class: 'group' },
        h('h3', {}, 'About'),
        h('p', { class: 'muted small' }, versionText(), ` Relay: ${new URL(M.mailbox.relay).host}. Encryption: X25519 with ML-KEM-768 for pairing, Double Ratchet with XChaCha20-Poly1305 for messages, Argon2id for the passphrase. The protocol follows published designs but has not been independently audited.`),
        appStoreLink(),
        // Absolute links: in the apps they open in the browser rather than inside the app.
        h('p', { class: 'small' },
          h('a', { href: 'https://deadrop.tonysapps.info/privacy/', target: '_blank', rel: 'noopener noreferrer' }, 'Privacy policy'), ' · ',
          h('a', { href: 'https://deadrop.tonysapps.info/support/', target: '_blank', rel: 'noopener noreferrer' }, 'Support')))]],
  ].filter(Boolean);

  const nav = h('nav', { class: 'set-nav', 'aria-label': 'Settings categories' },
    h('label', { class: 'field set-name' }, h('span', {}, 'Your name'), name),
    h('ul', { class: 'set-list' }, pages.map(([id, title, ic, hint]) => h('li', {},
      h('button', { class: 'set-row', type: 'button', 'data-set': id, onclick: () => go(id, true) },
        h('span', { class: 'set-ic', 'aria-hidden': 'true' }, icon(ic, 20)),
        h('span', { class: 'set-text' }, h('span', { class: 'set-title' }, title), h('span', { class: 'set-hint' }, hint)),
        icon('chevron', 16))))),
    h('div', { class: 'set-lock' }, h('button', { class: 'btn', type: 'button', 'data-set': 'lock', onclick: () => { s.close(); lockNow(); } }, icon('lock', 18), ' Lock now')),
    versionFoot());
  const pageEls = Object.fromEntries(pages.map(([id, title, , , body]) =>
    [id, h('div', { class: 'set-page', 'data-page': id, role: 'region', 'aria-label': title, hidden: true }, h('h2', { class: 'set-page-title' }, title), body)]));
  const box = h('div', { class: 'settings' }, nav, h('div', { class: 'set-pages' }, Object.values(pageEls)));

  const s = sheet('Settings', box, { wide: true });
  s.el.dataset.kind = 'settings';
  const head = s.el.querySelector('.sheet-head');
  const title = head.querySelector('h2');
  const back = iconBtn('back', 'Back to Settings', () => go(null), 'set-back');
  head.append(back);   // after Close in the DOM (tests and screen readers find Close first); shown first by CSS
  const split = matchMedia('(min-width: 761px)');
  let shown = null;
  // On a phone the list and a page take turns; on iPad, Mac and wide windows they sit side by side.
  function go(id, user) {
    if (!id && split.matches) id = shown || pages[0][0];
    shown = id;
    s.el.dataset.page = id || '';
    for (const [k, el] of Object.entries(pageEls)) el.hidden = k !== id;
    for (const b of nav.querySelectorAll('.set-row')) b.setAttribute('aria-current', String(b.dataset.set === id));
    title.textContent = id && !split.matches ? pages.find((p) => p[0] === id)[1] : 'Settings';
    s.el.querySelector('.sheet-body').scrollTop = 0;
    box.lastChild.scrollTop = 0;
    if (user) haptic('select');
  }
  const resplit = () => go(shown);
  split.addEventListener('change', resplit);
  s.el.addEventListener('close', () => split.removeEventListener('change', resplit));
  go(null);
  // Swipe right from the left edge goes back to the list, like iOS.
  let sx = null;
  s.el.addEventListener('touchstart', (e) => {
    sx = !split.matches && shown && e.touches.length === 1 && e.touches[0].clientX <= 36 ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
  }, { passive: true });
  s.el.addEventListener('touchend', (e) => {
    if (!sx) return;
    const t = e.changedTouches[0], dx = t.clientX - sx.x, dy = Math.abs(t.clientY - sx.y);
    sx = null;
    if (dx > 70 && dy < dx * 0.6) go(null);
  }, { passive: true });
}

/** Tiny "Deadrop 1.5.3 (136)" line under the chat list. Fills in once the version is known. */
function versionFoot() {
  const el = h('footer', { class: 'list-foot muted' });
  versionLabel().then((v) => { el.textContent = v ? `Deadrop ${v}` : ''; });
  return el;
}

/** "Deadrop 1.5.3 (136)." for the About section. */
function versionText() {
  const el = h('span', {}, 'Deadrop.');
  versionLabel().then((v) => { if (v) el.textContent = `Deadrop ${v}.`; });
  return el;
}

/** On the website: a link to the iPhone app, shown only once the App Store lists it (the relay asks Apple). */
function appStoreLink() {
  if (native) return null;
  const p = h('p', { class: 'small', hidden: true });
  fetch(new URL('/relay/v1/app/ios', relayOrigin())).then((r) => r.json()).then(({ url }) => {
    if (typeof url !== 'string' || !url.startsWith('https://apps.apple.com/')) return;
    p.replaceChildren(h('a', { href: url, target: '_blank', rel: 'noopener' }, 'Get Deadrop for iPhone and iPad'));
    p.hidden = false;
  }).catch(() => {});
  return p;
}

async function lockNow() {
  document.removeEventListener('visibilitychange', syncActive);
  closeThread();
  ui.main?.mic?.cancelRecording();
  stopVoice();
  try { await M.store.lockTrust(); } catch { /* nothing to lock */ }   // a trusted device asks again after Lock now
  M.lock();
  M = null;
  ui.chat = null; ui.thread = null; ui.msgs = []; ui.search = null;
  for (const d of document.querySelectorAll('dialog')) d.close();
  showUnlock();
}

boot();
