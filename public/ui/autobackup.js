// Automatic encrypted backups (Deadrop Pro): the Settings controls, the folder they go to, and the schedule.
//
// Where the files go:
//  - iPhone, iPad and Mac app: a folder picked in Files (iCloud Drive, On My iPhone, or another provider), through
//    the app's BackupFolder plugin (native/ios/App/App/BackupFolder.swift).
//  - Web: a folder on the computer, through the File System Access API (Chrome, Edge and other Chromium browsers).
//    The folder handle is kept in its own small IndexedDB database, since the encrypted store holds only plain data.
// When: while Deadrop is open and unlocked, shortly after unlocking, when the app comes back to the front, and every
// half hour; a backup is made when the last one is older than the schedule. Details: core/autobackup.js.

import { AUTO_KEY, AUTO_KEEP, SCHEDULES, newAutoBackup, isDue, nextDue, autoFileName, toPrune, makeAutoBackup } from '../core/autobackup.js';
import { BackupError, MIN_BACKUP_PASSPHRASE } from '../core/backup.js';
import { h, toast, sheet, confirmDialog, passField } from './dom.js';
import { isPro, openPro } from './pro.js';
import { native } from '../core/platform.js';

const whenFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const PERMISSION = 'Your browser needs permission to use the backup folder again. Tap “Back up now” to allow it.';

class NeedsPermission extends Error { constructor() { super(PERMISSION); } }

// ---------- where backups go ----------

export const FOLDER_DB = 'deadrop-backup-folder';

function idb(mode, fn) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(FOLDER_DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore('h');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('h', mode);
      const req = fn(tx.objectStore('h'));
      tx.oncomplete = () => { db.close(); resolve(req?.result); };
      tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

const webFolder = {
  async pick() {
    let dir;
    try { dir = await globalThis.showDirectoryPicker({ id: 'deadrop-backups', mode: 'readwrite', startIn: 'documents' }); } catch (ex) {
      if (ex?.name === 'AbortError') return null;
      throw new Error('Deadrop cannot use that folder. Choose another one.');
    }
    // Each vault keeps its own entry (the duress decoy has its own settings), named by a random id kept in its settings.
    const ref = 'f' + Math.random().toString(36).slice(2) + Date.now().toString(36);
    await idb('readwrite', (s) => s.put(dir, ref));
    return { name: dir.name, ref };
  },
  /** Ask the browser for permission again (needs a tap). Resolves true when allowed. */
  async allow(ref) {
    const dir = await idb('readonly', (s) => s.get(ref)).catch(() => null);
    if (!dir) return false;
    try { return (await dir.requestPermission({ mode: 'readwrite' })) === 'granted'; } catch { return false; }
  },
  async write(ref, bytes, name, keep) {
    const dir = await idb('readonly', (s) => s.get(ref));
    if (!dir) throw new Error('The backup folder can no longer be found. Choose it again.');
    if ((await dir.queryPermission({ mode: 'readwrite' })) !== 'granted') throw new NeedsPermission();
    try {
      const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
      await w.write(bytes);
      await w.close();
    } catch { throw new Error('Could not write the backup to its folder. Check that it still exists, or choose it again.'); }
    const names = [];
    for await (const [n, handle] of dir.entries()) if (handle.kind === 'file') names.push(n);
    for (const n of toPrune(names, keep)) await dir.removeEntry(n).catch(() => {});
    return null;
  },
  async forget(ref) { if (ref) await idb('readwrite', (s) => s.delete(ref)).catch(() => {}); },
};

const nativeFolder = native?.backups && {
  pick: () => native.backups.pick(),
  allow: async () => true,
  write: (ref, bytes, name, keep) => native.backups.write(ref, bytes, name, keep),
  forget: async () => {},
};

/** Where automatic backups can go on this device, or null when nowhere. */
export function destination() {
  if (native) return nativeFolder || null;
  return typeof globalThis.showDirectoryPicker === 'function' && typeof indexedDB !== 'undefined' ? webFolder : null;
}

const folderLabel = (f) => (f?.icloud && f.name !== 'iCloud Drive' ? `iCloud Drive › ${f.name}` : f?.name || 'your folder');

// ---------- the schedule ----------

let current = null, timer = null, running = null, warned = false;
const views = new Map();   // render function -> its element, for the Settings blocks that are open
function refresh() {
  for (const [fn, el] of views) {
    if (!el.isConnected) { if (el.dataset.shown) views.delete(fn); continue; }
    fn().catch(() => {});
  }
}

async function update(M, patch) {
  const rec = await M.store.get('kv', AUTO_KEY);
  if (!rec) return null;   // turned off in the meantime
  const next = { ...rec, ...patch };
  await M.store.put('kv', AUTO_KEY, next);
  return next;
}

/**
 * Make a backup if one is due (or now, with force). Resolves 'done', 'off', 'later', 'pro', 'locked' or 'nowhere';
 * rejects with a readable message when a forced backup fails. Only one runs at a time.
 */
export function backUpIfDue(M, { force = false } = {}) {
  if (running) return running;
  running = (async () => {
    if (!M?.identity) return 'locked';
    const rec = await M.store.get('kv', AUTO_KEY);
    if (!rec) return 'off';
    if (!isPro()) return 'pro';
    if (!force && !isDue(rec)) return 'later';
    const dest = destination();
    if (!dest) return 'nowhere';
    try {
      const bytes = await makeAutoBackup(M.store, rec);
      const fresh = await dest.write(rec.folder.ref, bytes, autoFileName(), AUTO_KEEP);
      const now = Date.now();
      await update(M, { last: now, tried: now, error: '', ...(fresh ? { folder: { ...rec.folder, ref: fresh } } : {}) });
      return 'done';
    } catch (ex) {
      if (!M.identity) return 'locked';   // locked halfway: nothing to report
      const msg = ex instanceof BackupError || ex instanceof NeedsPermission || ex?.message ? ex.message : 'The backup could not be made.';
      await update(M, { tried: Date.now(), error: msg }).catch(() => {});
      if (force) throw new Error(msg);
      if (!warned) { warned = true; toast('Automatic backup did not work. See Settings › Backup.', 6000); }
      return 'failed';
    }
  })().finally(() => { running = null; refresh(); });
  return running;
}

const tick = () => { if (current) backUpIfDue(current).catch(() => {}); };

/** Start the schedule for an unlocked Messenger (app.js calls this from showMain). Replaces any earlier one. */
export function startAutoBackup(M) {
  current = M;
  warned = false;
  clearInterval(timer);
  timer = setInterval(tick, 30 * 60e3);
  setTimeout(tick, 20e3);   // after unlocking, once the first messages are in
}

let wired = false;
function wire() {
  if (wired) return;
  wired = true;
  const soon = () => setTimeout(tick, 5000);
  if (native) native.onActive((active) => { if (active) soon(); });
  else document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') soon(); });
}
wire();

// ---------- Settings ----------

function showSetup(M, dest, done) {
  const every = h('select', { 'aria-label': 'How often', 'data-auto': 'every' }, SCHEDULES.map(([id, label]) => h('option', { value: id }, label)));
  const p1 = passField('Backup passphrase', 'new-password', 'ab1');
  const p2 = passField('Repeat backup passphrase', 'new-password', 'ab2');
  p1.input.minLength = p2.input.minLength = MIN_BACKUP_PASSPHRASE;
  const err = h('p', { class: 'error', role: 'alert' });
  const btn = h('button', { class: 'btn primary', type: 'submit' }, 'Choose folder and turn on');
  const reset = () => { btn.disabled = false; btn.textContent = 'Choose folder and turn on'; };
  const form = h('form', { class: 'stack', novalidate: true, onsubmit: async (e) => {
    e.preventDefault();
    err.textContent = '';
    if (p1.input.value.length < MIN_BACKUP_PASSPHRASE) return void (err.textContent = `Use at least ${MIN_BACKUP_PASSPHRASE} characters. Five random words is a good backup passphrase.`);
    if (p1.input.value !== p2.input.value) return void (err.textContent = 'The two passphrases do not match.');
    btn.disabled = true;
    let folder;
    try { folder = await dest.pick(); } catch (ex) { err.textContent = ex.message; return reset(); }   // first, while the tap still counts
    if (!folder) return reset();
    btn.textContent = 'Encrypting…';
    try {
      await M.store.put('kv', AUTO_KEY, await newAutoBackup(p1.input.value, every.value, folder));
    } catch (ex) { err.textContent = ex instanceof BackupError ? ex.message : 'Could not turn on automatic backups.'; return reset(); }
    s.close();
    done();
    try { await backUpIfDue(M, { force: true }); toast(`Automatic backups are on. The first one is in ${folderLabel(folder)}.`, 5000); }
    catch (ex) { toast(`Automatic backups are on, but the first one did not work: ${ex.message}`, 7000); }
  } },
    h('p', { class: 'muted' }, 'Deadrop saves an encrypted backup of your identity, contacts, chats and notes to a folder you choose, on a schedule. Files are not included.'),
    native ? h('p', { class: 'muted small' }, 'Choose a folder in iCloud Drive (for example a new folder called Deadrop Backups) so your backups are safe if you lose this device.')
      : h('p', { class: 'muted small' }, 'Choose a folder that your cloud drive syncs (iCloud Drive, Dropbox, OneDrive…) so your backups are safe if you lose this computer.'),
    h('label', { class: 'field' }, h('span', {}, 'How often'), every),
    p1.el, p2.el,
    h('p', { class: 'muted small' }, 'You need this passphrase to restore. Deadrop does not store it: it keeps a key made from it inside its encrypted storage on this device, so it can back up without asking. Write the passphrase down somewhere safe.'),
    err, h('div', { class: 'row end' }, btn));
  const s = sheet('Automatic backups', form);
  s.el.dataset.kind = 'autobackup-setup';
  p1.input.focus();
}

/** The "Automatic backups" part of the Backup block in Settings. */
export function settingsBlock(M) {
  const dest = destination();
  const box = h('div', { class: 'stack autobackup', 'data-auto': 'block' });
  const err = h('p', { class: 'error', role: 'alert' });
  const title = h('h3', {}, 'Automatic backups ', h('span', { class: 'pro-tag' }, 'PRO'));

  async function render() {
    let rec = null;
    try { rec = await M.store.get('kv', AUTO_KEY); } catch { /* locked */ }
    box.dataset.shown = '1';
    if (!dest) {
      return box.replaceChildren(title, h('p', { class: 'muted small' }, native
        ? 'Automatic backups are not available in this version of the app yet.'
        : 'Automatic backups need the Deadrop app on iPhone, iPad or Mac, or Chrome or Edge on a computer.'));
    }
    if (!rec) {
      return box.replaceChildren(title,
        h('p', { class: 'muted small' }, `With Deadrop Pro, Deadrop saves an encrypted backup every day or week to ${native ? 'iCloud Drive or another folder' : 'a folder'} you choose. It happens while Deadrop is open and unlocked.`),
        err,
        h('div', { class: 'row' }, h('button', { class: 'btn', type: 'button', 'data-auto': 'setup', onclick: () => {
          if (!isPro()) return openPro('Automatic backups are part of Deadrop Pro.');
          showSetup(M, dest, render);
        } }, 'Set up automatic backups')));
    }
    const sel = h('select', { 'aria-label': 'How often', 'data-auto': 'every' }, SCHEDULES.map(([id, label]) => h('option', { value: id, selected: id === rec.every }, label)));
    sel.addEventListener('change', async () => { try { await update(M, { every: sel.value }); } catch { err.textContent = 'Could not change this setting.'; } render(); });
    const next = nextDue(rec);
    const status = !isPro() ? 'Paused: automatic backups need Deadrop Pro. Backups already in the folder still open.'
      : rec.last ? `Last backup ${whenFmt.format(rec.last)}. Next one ${next <= Date.now() ? 'when Deadrop is next open' : `after ${whenFmt.format(next)}`}.`
        : 'No backup yet.';
    const now = h('button', { class: 'btn', type: 'button', 'data-auto': 'now', onclick: async () => {
      err.textContent = '';
      if (!isPro()) return openPro('Automatic backups are part of Deadrop Pro.');
      now.disabled = true; now.textContent = 'Backing up…';
      if (!(await dest.allow(rec.folder.ref))) { now.disabled = false; now.textContent = 'Back up now'; return void (err.textContent = PERMISSION); }
      try { await backUpIfDue(M, { force: true }); toast('Backup saved'); } catch (ex) { err.textContent = ex.message; }
      render();
    } }, 'Back up now');
    box.replaceChildren(...[title,
      h('p', { class: 'muted small', 'data-auto': 'where' }, `To ${folderLabel(rec.folder)}. Deadrop keeps the newest ${AUTO_KEEP} and deletes older automatic backups there.`),
      h('p', { class: 'muted small', 'data-auto': 'status' }, status),
      rec.error ? h('p', { class: 'error', 'data-auto': 'error' }, rec.error) : null,
      err,
      h('label', { class: 'field' }, h('span', {}, 'How often'), sel),
      h('div', { class: 'row' },
        now,
        h('button', { class: 'btn', type: 'button', 'data-auto': 'folder', onclick: async () => {
          err.textContent = '';
          let folder;
          try { folder = await dest.pick(); } catch (ex) { err.textContent = ex.message; return; }
          if (!folder) return;
          try {
            await update(M, { folder: { name: folder.name, ref: folder.ref ?? null, icloud: !!folder.icloud }, error: '', tried: 0 });
            if (folder.ref !== rec.folder.ref) await dest.forget(rec.folder.ref);
          } catch { err.textContent = 'Could not change the folder.'; }
          render();
        } }, 'Change folder'),
        h('button', { class: 'btn danger', type: 'button', 'data-auto': 'off', onclick: async () => {
          if (!(await confirmDialog('Turn off automatic backups?', 'Deadrop stops making backups and forgets the backup key. Backups already in the folder stay there and still open with their passphrase.', 'Turn off', true))) return;
          try { await M.store.del('kv', AUTO_KEY); await dest.forget(rec.folder.ref); toast('Automatic backups are off'); } catch { err.textContent = 'Could not turn this off.'; }
          render();
        } }, 'Turn off'))].filter(Boolean));
  }
  views.set(render, box);
  render().catch(() => {});
  return box;
}
