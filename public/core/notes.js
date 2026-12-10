// Private notes and encrypted lists.
//
// They never leave the device except inside an encrypted backup: no relay, no contacts. Each one is a
// record in the vault's 'kv' store under `note:<id>`, so it is encrypted like everything else there.
//   { id, kind: 'note'|'list', title, body, items: [{ id, text, done }], replies: [{ id, ts, body, edited? }],
//     files: [{ id, name, type, size, n, key, thumb?, ts }], ttl?, expiresAt?, createdAt, updatedAt, pinned? }
// A note's body and a reply use the same formatting markers as messages (core/format.js).
//
// Files kept with a note are sealed under the file's own key (core/files.js) and kept in the 'files' store
// under `note:<note id>:<file id>:<chunk>`. They go to our other linked devices as encrypted copies
// (docs/SYNC.md, O7). In a backup a note's files become name-only entries (`gone: true`), as in chats.
//
// A note or list can disappear on its own: `ttl` seconds from when the timer was set, at `expiresAt`.
//
// A SHARED note belongs to one chat (`chat: { c: <contact identity key> } | { g: <group id> }`), and everyone
// in that chat can read and change it (docs/SHARED-NOTES.md). It also carries what is needed to merge two
// copies changed at the same time: `by` (who made it), `at` (when the title `t`, body `b`, item order `o`
// and timer `x` last changed), `at` on each item and reply, `by` on each reply, and `gone` (deleted items and
// replies, and removed files). Files travel as names; each person gets the bytes as their own copy. Only the person who made one, or a group's admin, deletes it for
// everyone; anyone can remove it from their own devices (`hidden`).
//
// FOLDERS (1.5) sort private notes: a private note may carry `folder: <folder id>`. The folders themselves
// are one kv record, `note-folders` = { list: [{ id, name, createdAt, at }], gone: [{ id, at }] }, kept in
// backups and sent whole to our other devices (docs/SYNC.md, O8), where the later change of each folder wins
// and a deletion beats any change made before it. A note whose folder is not (or no longer) there shows at
// the top level. Shared notes are never in a folder. Older apps drop the `folder` field and the record.

import { b64u, randomBytes, pack } from './bytes.js';
import * as F from './files.js';
import { isIk, isGid } from './groups.js';

export const NOTE_PREFIX = 'note:';
export const NOTE_LIMITS = { notes: 5000, title: 200, body: 20000, items: 500, item: 1000, replies: 1000, reply: 8000, files: 50, folders: 200, folder: 60 };
export const FOLDERS_KEY = 'note-folders';
export const NOTE_TTLS = [0, 3600, 86400, 604800, 2592000];   // off, 1 hour, 1 day, 1 week, 30 days
const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const L = NOTE_LIMITS;
/** A shared note travels whole in one message, which the relay caps at 64 KiB once encrypted and padded. */
export const SHARED_MAX = 56000;
const MAX_GONE = 400;           // deletions remembered per shared note, newest first
const MAX_HIDDEN = 2000;        // shared notes removed from this device only

export const newNoteId = () => b64u(randomBytes(16));

class Bad extends Error {}
const bad = (what) => { throw new Bad(what); };
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Uint8Array);
const str = (v, max) => (typeof v === 'string' && v.length <= max ? v : bad('text'));
const id = (v) => (typeof v === 'string' && ID_RE.test(v) ? v : bad('id'));
const time = (v) => (Number.isFinite(v) && v >= 0 && v < 1e14 ? v : bad('time'));

/** A clean copy of a note record, or a thrown error. Used when loading, saving, backing up and restoring. */
export function pickNote(v) {
  if (!isObj(v)) bad('note');
  const kind = v.kind === 'list' ? 'list' : v.kind === 'note' ? 'note' : bad('kind');
  const n = {
    id: id(v.id), kind,
    title: str(v.title ?? '', L.title),
    body: str(v.body ?? '', L.body),
    items: [],
    replies: [],
    createdAt: time(v.createdAt),
    updatedAt: time(v.updatedAt ?? v.createdAt),
  };
  if (v.pinned) n.pinned = true;
  if (v.chat === undefined && typeof v.folder === 'string' && ID_RE.test(v.folder)) n.folder = v.folder;   // a bad one is dropped, not fatal
  if (v.chat !== undefined) {
    n.chat = pickChat(v.chat);
    n.by = isIk(v.by) ? v.by : bad('by');
    const at = isObj(v.at) ? v.at : {};
    n.at = { t: time(at.t ?? 0), b: time(at.b ?? 0), o: time(at.o ?? 0), x: time(at.x ?? 0) };
    const gone = v.gone ?? [];
    if (!Array.isArray(gone) || gone.length > MAX_GONE) bad('gone');
    n.gone = gone.map((g) => (isObj(g) ? { id: id(g.id), at: time(g.at) } : bad('gone')));
  }
  if (v.ttl !== undefined && v.ttl !== 0) {
    if (!NOTE_TTLS.includes(v.ttl)) bad('timer');
    n.ttl = v.ttl; n.expiresAt = time(v.expiresAt);
  }
  const files = v.files ?? [];
  if (!Array.isArray(files) || files.length > L.files) bad('files');
  n.files = files.map(pickFile);
  const items = v.items ?? [];
  if (!Array.isArray(items) || items.length > L.items) bad('items');
  for (const it of items) {
    if (!isObj(it)) bad('item');
    const out = { id: id(it.id), text: str(it.text, L.item), done: !!it.done };
    if (n.chat) out.at = time(it.at ?? 0);
    n.items.push(out);
  }
  const replies = v.replies ?? [];
  if (!Array.isArray(replies) || replies.length > L.replies) bad('replies');
  for (const r of replies) {
    if (!isObj(r)) bad('reply');
    const out = { id: id(r.id), ts: time(r.ts), body: str(r.body, L.reply) };
    if (r.edited) out.edited = true;
    if (n.chat) { out.by = isIk(r.by) ? r.by : bad('by'); out.at = time(r.at ?? r.ts); }
    n.replies.push(out);
  }
  return n;
}

function pickChat(c) {
  if (!isObj(c)) bad('chat');
  if (c.g !== undefined) return isGid(c.g) ? { g: c.g } : bad('chat');
  return isIk(c.c) ? { c: c.c } : bad('chat');
}

/** The key that names a chat: 'c:<identity key>' or 'g:<group id>'. */
export const chatKey = (chat) => (chat?.g ? 'g:' + chat.g : chat?.c ? 'c:' + chat.c : '');

/** A shared note as it travels: no pin (that is ours alone). */
export function wireNote(v) {
  const n = pickNote(v);
  delete n.pinned; delete n.folder;
  // Files travel as names only: each person gets the bytes as their own copy (snfile, N10).
  n.files = n.files.map(({ id, name, type, size, ts }) => ({ id, name, type, size, ts, gone: true }));
  return n;
}

/**
 * Merge two copies of one shared note. Title, body, item order and timer: the later change wins.
 * Items and replies: kept from both, the later change of each wins, and a deletion beats any change
 * made before it. `a` is ours: its chat, creator and pin stay. Both must have passed pickNote.
 */
export function mergeShared(a, b) {
  const out = structuredClone(a);
  const later = (k) => (b.at[k] > a.at[k] ? b : a);
  const t = later('t'), bo = later('b'), x = later('x');
  out.title = t.title; out.body = bo.body;
  delete out.ttl; delete out.expiresAt;
  if (x.ttl) { out.ttl = x.ttl; out.expiresAt = x.expiresAt; }
  out.at = { t: t.at.t, b: bo.at.b, o: Math.max(a.at.o, b.at.o), x: x.at.x };
  const gone = new Map();
  for (const g of [...a.gone, ...b.gone]) gone.set(g.id, Math.max(gone.get(g.id) ?? 0, g.at));
  out.gone = [...gone].map(([gid, at]) => ({ id: gid, at })).sort((p, q) => q.at - p.at).slice(0, MAX_GONE);
  const dead = (v) => gone.has(v.id) && gone.get(v.id) >= v.at;
  const win = (p, q) => (!p ? q : !q ? p : q.at > p.at ? q : p);

  const ia = new Map(a.items.map((i) => [i.id, i])), ib = new Map(b.items.map((i) => [i.id, i]));
  const [first, second] = b.at.o > a.at.o ? [b.items, a.items] : [a.items, b.items];
  const seen = new Set();
  out.items = [];
  for (const it of [...first, ...second]) {
    if (seen.has(it.id)) continue;
    seen.add(it.id);
    const w = win(ia.get(it.id), ib.get(it.id));
    if (!dead(w)) out.items.push({ ...w });
  }
  out.items = out.items.slice(0, L.items);

  const ra = new Map(a.replies.map((r) => [r.id, r])), rb = new Map(b.replies.map((r) => [r.id, r]));
  const replies = [];
  for (const rid of new Set([...ra.keys(), ...rb.keys()])) {
    const mine = ra.get(rid), w = win(mine, rb.get(rid));
    if (dead(w)) continue;
    replies.push(mine ? { ...w, by: mine.by } : { ...w });   // nobody can take over a reply
  }
  out.replies = replies.sort((p, q) => p.ts - q.ts || (p.id < q.id ? -1 : 1)).slice(-L.replies);

  // Files: kept from both (a copy held here wins over a name), removed by a later deletion.
  const fa = new Map(a.files.map((f) => [f.id, f]));
  const files = [...a.files];
  for (const f of b.files) if (!fa.has(f.id)) files.push(f);
  out.files = files.filter((f) => !(gone.has(f.id) && gone.get(f.id) >= f.ts)).sort((p, q) => p.ts - q.ts).slice(0, L.files);
  out.updatedAt = Math.max(a.updatedAt, b.updatedAt);
  return out;
}

function pickFile(f) {
  if (!isObj(f)) bad('file');
  const out = { id: id(f.id), name: F.safeName(str(f.name, 200)), type: F.safeType(f.type), size: time(f.size), ts: time(f.ts) };
  if (out.size > F.MAX_FILE) bad('file');
  if (f.gone) { out.gone = true; return out; }   // a backup keeps only that a file was here
  if (!(f.key instanceof Uint8Array) || f.key.length !== 32 || f.n !== F.chunkCount(out.size) || out.size < 1) bad('file');
  out.key = f.key.slice(); out.n = f.n;
  if (f.thumb !== undefined) {
    if (!(f.thumb instanceof Uint8Array) || !f.thumb.length || f.thumb.length > F.MAX_THUMB) bad('file');
    out.thumb = f.thumb.slice();
  }
  return out;
}

/** A note as it goes into a backup: files reduced to their names, like files in chats. */
export function backupNote(v) {
  const n = pickNote(v);
  n.files = n.files.map(({ id, name, type, size, ts }) => ({ id, name, type, size, ts, gone: true }));
  return n;
}

export const ttlName = (ttl) => ({ 0: 'Off', 3600: '1 hour', 86400: '1 day', 604800: '1 week', 2592000: '30 days' }[ttl] || 'Off');

const chunkKey = (noteId, fileId, i) => `${NOTE_PREFIX}${noteId}:${fileId}:${String(i).padStart(2, '0')}`;

export const isNoteError = (e) => e instanceof Bad;

/** A short line for lists of notes: the title, else the first line of the body or first item. */
export function noteTitle(n) {
  const t = n.title.trim();
  if (t) return t;
  const first = (n.kind === 'list' ? n.items[0]?.text : n.body.split('\n').find((l) => l.trim())) || '';
  return first.trim().slice(0, 80) || (n.kind === 'list' ? 'Untitled list' : 'Untitled note');
}

// ---- folders ----

const MAX_FOLDER_GONE = 400;
export const newFolders = () => ({ list: [], gone: [] });

/** A clean copy of the folders record, or a thrown error. Used when loading, syncing, backing up and restoring. */
export function pickFolders(v) {
  if (v === undefined || v === null) return newFolders();
  if (!isObj(v)) bad('folders');
  const list = v.list ?? [], gone = v.gone ?? [];
  if (!Array.isArray(list) || list.length > L.folders || !Array.isArray(gone) || gone.length > MAX_FOLDER_GONE) bad('folders');
  const ids = new Set();
  const out = newFolders();
  for (const f of list) {
    if (!isObj(f)) bad('folder');
    const name = str(f.name, L.folder).trim();
    const rec = { id: id(f.id), name: name || 'Folder', createdAt: time(f.createdAt), at: time(f.at ?? f.createdAt) };
    if (ids.has(rec.id)) bad('folder');
    ids.add(rec.id);
    out.list.push(rec);
  }
  out.gone = gone.map((g) => (isObj(g) ? { id: id(g.id), at: time(g.at) } : bad('folders')));
  return out;
}

/** Two copies of the folders record as one: the later change of each folder wins; a later deletion removes it. */
export function mergeFolders(a, b) {
  const gone = new Map();
  for (const g of [...a.gone, ...b.gone]) gone.set(g.id, Math.max(gone.get(g.id) ?? 0, g.at));
  const all = new Map();
  for (const f of [...a.list, ...b.list]) { const have = all.get(f.id); if (!have || f.at > have.at) all.set(f.id, { ...f }); }
  const list = [...all.values()].filter((f) => !(gone.has(f.id) && gone.get(f.id) >= f.at))
    .sort((p, q) => p.createdAt - q.createdAt || (p.id < q.id ? -1 : 1)).slice(0, L.folders);
  return { list, gone: [...gone].map(([gid, at]) => ({ id: gid, at })).sort((p, q) => q.at - p.at).slice(0, MAX_FOLDER_GONE) };
}

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/**
 * The notes of an unlocked Store, kept in memory and written through on every change.
 * `onChange(note | null, removedId?)` runs after each write.
 */
export class Notes {
  #store; #all = new Map(); #onChange; #timer = null; #now;

  // Every change runs one at a time, so two quick edits never both start from the same old copy.
  #queue = Promise.resolve();
  #locked(fn) { const run = this.#queue.then(fn); this.#queue = run.catch(() => {}); return run; }
  sweep(...a) { return this.#locked(() => this._sweep(...a)); }
  setTimer(...a) { return this.#locked(() => this._setTimer(...a)); }
  addFile(...a) { return this.#locked(() => this._addFile(...a)); }
  removeFile(...a) { return this.#locked(() => this._removeFile(...a)); }
  create(...a) { return this.#locked(() => this._create(...a)); }
  edit(...a) { return this.#locked(() => this._edit(...a)); }
  remove(...a) { return this.#locked(() => this._remove(...a)); }
  addItem(...a) { return this.#locked(() => this._addItem(...a)); }
  editItem(...a) { return this.#locked(() => this._editItem(...a)); }
  removeItem(...a) { return this.#locked(() => this._removeItem(...a)); }
  moveItem(...a) { return this.#locked(() => this._moveItem(...a)); }
  clearDone(...a) { return this.#locked(() => this._clearDone(...a)); }
  reply(...a) { return this.#locked(() => this._reply(...a)); }
  editReply(...a) { return this.#locked(() => this._editReply(...a)); }
  removeReply(...a) { return this.#locked(() => this._removeReply(...a)); }
  applyRemote(...a) { return this.#locked(() => this._applyRemote(...a)); }
  applyShared(...a) { return this.#locked(() => this._applyShared(...a)); }
  receiveFile(...a) { return this._receiveFile(...a); }   // fetches unlocked, then saves under the lock
  hide(...a) { return this.#locked(() => this._hide(...a)); }
  createFolder(...a) { return this.#locked(() => this._createFolder(...a)); }
  renameFolder(...a) { return this.#locked(() => this._renameFolder(...a)); }
  removeFolder(...a) { return this.#locked(() => this._removeFolder(...a)); }
  move(...a) { return this.#locked(() => this._move(...a)); }
  removeMany(...a) { return this.#locked(() => this._removeMany(...a)); }
  applyFolders(...a) { return this.#locked(() => this._applyFolders(...a)); }

  /** Runs after the folders change: `onFolders(record, remote)`. */
  onFolders = () => {};
  #folders = newFolders();

  /** Our identity key (base64url): the author of shared notes and replies made here. */
  me = '';
  #hidden = new Set();
  #receiving = new Set();

  constructor(store, onChange, now = () => Date.now()) { this.#store = store; this.#onChange = onChange || (() => {}); this.#now = now; }

  async load() {
    this.#all.clear();
    const hidden = await this.#store.get('kv', 'notes-hidden');
    this.#hidden = new Set(Array.isArray(hidden) ? hidden.filter((x) => typeof x === 'string' && ID_RE.test(x)) : []);
    try { this.#folders = pickFolders(await this.#store.get('kv', FOLDERS_KEY)); } catch { this.#folders = newFolders(); }
    for (const [key, v] of await this.#store.entries('kv', NOTE_PREFIX)) {
      try { const n = pickNote(v); if (key === NOTE_PREFIX + n.id) this.#all.set(n.id, n); } catch { /* a damaged record is skipped, not fatal */ }
    }
    await this._sweep();
    return this;
  }

  /** Delete every note whose timer has run out, then wait for the next one. */
  async _sweep() {
    clearTimeout(this.#timer); this.#timer = null;
    const now = this.#now();
    // A shared note's timer runs out on every device on its own: nothing is sent for it.
    for (const n of [...this.#all.values()]) if (n.expiresAt && n.expiresAt <= now) await this._remove(n.id, !!n.chat).catch(() => {});
    const next = Math.min(...[...this.#all.values()].map((n) => n.expiresAt || Infinity));
    if (next !== Infinity && typeof setTimeout === 'function') this.#timer = setTimeout(() => this.sweep(), Math.min(2 ** 31 - 1, Math.max(1000, next - this.#now() + 50)));
  }

  stop() { clearTimeout(this.#timer); this.#timer = null; }

  /** Set or clear a note's timer. It counts from now. */
  async _setTimer(id, ttl) {
    if (!NOTE_TTLS.includes(ttl)) throw new Error('That timer is not offered.');
    const n = this.#need(id);
    if (ttl) { n.ttl = ttl; n.expiresAt = this.#now() + ttl * 1000; } else { delete n.ttl; delete n.expiresAt; }
    if (n.chat) n.at.x = this.#stamp(n);
    const out = await this.#save(n, false);
    await this._sweep();
    return out;
  }

  // ---- files ----

  /** Keep a file with a note. `file` is { bytes, name, type, thumb? } as prepared by ui/files.js. */
  async _addFile(id, file, onProgress) {
    const n = this.#need(id);
    const bytes = file.bytes;
    if (!(bytes instanceof Uint8Array) || !bytes.length) throw new Error('That file is empty.');
    if (bytes.length > F.MAX_FILE) throw new Error(`Files can be up to ${F.sizeLabel(F.MAX_FILE)}.`);
    if (n.files.length >= L.files) throw new Error(`A note can hold up to ${L.files} files.`);
    const { id: fid, key } = F.newCopy();
    const count = F.chunkCount(bytes.length);
    try {
      for (let i = 0; i < count; i++) {
        await this.#store.putRaw('files', chunkKey(id, fid, i), F.sealChunk(key, fid, i, count, F.plainChunk(bytes, i)));
        onProgress?.(i + 1, count);
      }
      const now = this.#need(id);   // it may have changed while the chunks were written
      const meta = { id: fid, name: F.safeName(file.name), type: F.safeType(file.type), size: bytes.length, n: count, key, ts: now.chat ? this.#stamp(now) : this.#now() };
      if (file.thumb instanceof Uint8Array && file.thumb.length && file.thumb.length <= F.MAX_THUMB) meta.thumb = file.thumb;
      now.files.push(meta);
      return await this.#save(now);
    } catch (e) {
      await this.#store.tx([{ store: 'files', prefix: `${NOTE_PREFIX}${id}:${fid}:`, del: true }]).catch(() => {});
      throw e;
    }
  }

  /**
   * A note's file sent by another of our devices (docs/SYNC.md, O7) or, for a shared note, by someone in
   * its chat (`chat` set, docs/SHARED-NOTES.md N10). `meta` is
   * { id, name, type, size, thumb?, ts }; `chunk(i)` resolves to plaintext chunk i, or null when the copy
   * is gone. It is sealed again here under a key of this device's own. Returns true once it is kept.
   */
  async _receiveFile(noteId, meta, chunk, chat = null) {
    const have = this.#all.get(noteId);
    if (!have) return false;
    if (chat && chatKey(have.chat) !== chatKey(chat)) return false;   // from a chat: only into that chat's notes
    if (have.chat && !have.files.some((x) => x.id === meta.id)) return false;   // a shared note names its files first
    const old = have.files.find((x) => x.id === meta.id);
    if (old && !old.gone) return true;                  // already here
    if (!old && have.files.length >= L.files) return false;
    const size = meta.size, count = F.chunkCount(size);
    const { key } = F.newCopy();
    const fid = meta.id, busy = `${noteId}:${fid}`;
    if (this.#receiving.has(busy)) return false;   // already coming from another device
    this.#receiving.add(busy);
    try {
      for (let i = 0; i < count; i++) {
        const plain = await chunk(i);
        if (!plain) throw new Error('This file is no longer on the relay. Ask for it again from your other device.');
        await this.#store.putRaw('files', chunkKey(noteId, fid, i), F.sealChunk(key, fid, i, count, plain));
      }
      const rec = { id: fid, name: F.safeName(meta.name), type: F.safeType(meta.type), size, n: count, key, ts: Number.isFinite(meta.ts) ? meta.ts : this.#now() };
      if (meta.thumb instanceof Uint8Array && meta.thumb.length && meta.thumb.length <= F.MAX_THUMB) rec.thumb = meta.thumb;
      const saved = await this.#locked(async () => {
        const n = this.#all.get(noteId);
        if (!n) return false;   // deleted meanwhile
        const next = structuredClone(n);
        const at = next.files.findIndex((x) => x.id === fid);
        if (at >= 0 && !next.files[at].gone) return true;
        if (at >= 0) next.files[at] = rec; else if (next.files.length < L.files) next.files.push(rec); else return false;
        const clean = pickNote(next);   // updatedAt stays: receiving a file is not an edit
        await this.#store.put('kv', NOTE_PREFIX + clean.id, clean);
        this.#all.set(clean.id, clean);
        this.#onChange(clean, undefined, true);
        return 'new';
      });
      if (saved === false) await this.#store.tx([{ store: 'files', prefix: `${NOTE_PREFIX}${noteId}:${fid}:`, del: true }]).catch(() => {});
      return !!saved;
    } catch (e) {
      await this.#store.tx([{ store: 'files', prefix: `${NOTE_PREFIX}${noteId}:${fid}:`, del: true }]).catch(() => {});
      throw e;
    } finally { this.#receiving.delete(busy); }
  }

  /** Whether a note's file is kept on this device. */
  hasFile(noteId, fileId) {
    const n = this.#all.get(noteId);
    return !!n && n.files.some((x) => x.id === fileId && !x.gone);
  }

  /** The decrypted bytes of a file kept with a note. */
  async readFile(id, fileId) {
    const f = this.#all.get(id)?.files.find((x) => x.id === fileId);
    if (!f || f.gone) throw new Error('This file is not on this device.');
    const out = new Uint8Array(F.paddedSize(f.size));
    for (let i = 0; i < f.n; i++) {
      const sealed = await this.#store.getRaw('files', chunkKey(id, f.id, i));
      if (!sealed) throw new Error('This file is no longer on this device.');
      out.set(F.openChunk(f.key, f.id, i, f.n, sealed), i * F.CHUNK);
    }
    return out.subarray(0, f.size);
  }

  async _removeFile(id, fileId) {
    const n = this.#need(id);
    if (n.chat) this.#forget(n, [fileId]);
    n.files = n.files.filter((x) => x.id !== fileId);
    await this.#store.tx([{ store: 'files', prefix: `${NOTE_PREFIX}${id}:${fileId}:`, del: true }]);
    return this.#save(n);
  }

  get size() { return this.#all.size; }
  get(id) { return this.#all.get(id); }

  /** Private notes: pinned first, then the most recently changed. */
  list() { return this.#sorted((n) => !n.chat); }

  /** The private notes in one folder, or (null) those in none: the top level. */
  listIn(folderId = null) { return this.#sorted((n) => !n.chat && this.folderOf(n) === folderId); }

  /** The folder a note is in, or null when it is in none (or its folder is gone). */
  folderOf(n) { return n?.folder && this.#folders.list.some((f) => f.id === n.folder) ? n.folder : null; }

  /** The folders, by name. */
  folders() { return [...this.#folders.list].sort((a, b) => byName.compare(a.name, b.name) || a.createdAt - b.createdAt); }
  folder(fid) { return this.#folders.list.find((f) => f.id === fid) || null; }
  /** The folders record as stored (for sync and backups). */
  get foldersRecord() { return structuredClone(this.#folders); }

  async #saveFolders(next, remote = false) {
    const clean = pickFolders(next);
    await this.#store.put('kv', FOLDERS_KEY, clean);
    this.#folders = clean;
    this.onFolders(structuredClone(clean), remote);
    return clean;
  }

  #folderStamp() {
    const seen = Math.max(0, ...this.#folders.list.map((f) => f.at), ...this.#folders.gone.map((g) => g.at));
    return Math.max(this.#now(), seen + 1);
  }

  async _createFolder(name) {
    name = String(name ?? '').trim().slice(0, L.folder);
    if (!name) throw new Error('Give the folder a name.');
    if (this.#folders.list.length >= L.folders) throw new Error(`You can have up to ${L.folders} folders.`);
    const now = this.#folderStamp();
    const f = { id: newNoteId(), name, createdAt: now, at: now };
    await this.#saveFolders({ ...this.#folders, list: [...this.#folders.list, f] });
    return f;
  }

  async _renameFolder(fid, name) {
    name = String(name ?? '').trim().slice(0, L.folder);
    if (!name) throw new Error('Give the folder a name.');
    if (!this.folder(fid)) throw new Error('That folder is gone.');
    const at = this.#folderStamp();
    await this.#saveFolders({ ...this.#folders, list: this.#folders.list.map((f) => (f.id === fid ? { ...f, name, at } : f)) });
  }

  /** Delete a folder. Its notes move to the top level, or are deleted too with `withNotes`. */
  async _removeFolder(fid, { withNotes = false } = {}) {
    const notes = this.listIn(fid).map((n) => n.id);
    if (withNotes) await this._removeMany(notes);
    else await this._move(notes, null);
    const at = this.#folderStamp();
    await this.#saveFolders({ list: this.#folders.list.filter((f) => f.id !== fid), gone: [{ id: fid, at }, ...this.#folders.gone.filter((g) => g.id !== fid)] });
  }

  /** Put private notes into a folder, or (null) at the top level. Not an edit: they keep their place in the list. */
  async _move(ids, folderId = null) {
    if (folderId !== null && !this.folder(folderId)) throw new Error('That folder is gone.');
    let moved = 0;
    for (const nid of new Set(ids)) {
      const have = this.#all.get(nid);
      if (!have || have.chat || this.folderOf(have) === folderId) continue;
      const n = structuredClone(have);
      if (folderId) n.folder = folderId; else delete n.folder;
      await this.#save(n, false);
      moved++;
    }
    return moved;
  }

  /** Delete several private notes. */
  async _removeMany(ids) {
    for (const nid of new Set(ids)) if (this.#all.has(nid) && !this.#all.get(nid).chat) await this._remove(nid);
  }

  /** The folders as another of our devices has them (docs/SYNC.md, O8). */
  async _applyFolders(raw) {
    let theirs;
    try { theirs = pickFolders(raw); } catch { return; }
    const next = mergeFolders(this.#folders, theirs);
    if (JSON.stringify(next) === JSON.stringify(this.#folders)) return;
    await this.#saveFolders(next, true);
  }

  /** The shared notes of one chat (`chatKey`), in the same order. */
  forChat(key) { return key ? this.#sorted((n) => chatKey(n.chat) === key) : []; }

  /** Every note and list on this device, private and shared (for search, core/search.js). */
  all() { return this.#sorted(() => true); }

  #sorted(keep) {
    const now = this.#now();
    return [...this.#all.values()].filter((n) => keep(n) && (!n.expiresAt || n.expiresAt > now)).sort((a, b) => (!!b.pinned - !!a.pinned) || b.updatedAt - a.updatedAt);
  }

  /** A clock for a change to a shared note: now, but never behind what the note has already seen. */
  #stamp(n) {
    const seen = Math.max(n.updatedAt, n.at.t, n.at.b, n.at.o, n.at.x, ...n.items.map((i) => i.at), ...n.replies.map((r) => r.at), ...n.files.map((f) => f.ts));
    return Math.max(this.#now(), seen + 1);
  }

  #forget(n, ids) {
    const at = this.#stamp(n);
    n.gone = [...ids.map((gid) => ({ id: gid, at })), ...n.gone.filter((g) => !ids.includes(g.id))].slice(0, MAX_GONE);
  }

  async #save(n, touch = true) {
    if (touch) n.updatedAt = n.chat ? this.#stamp(n) : Math.max(this.#now(), n.updatedAt + 1);
    const clean = pickNote(n);
    if (clean.chat && pack(wireNote(clean)).length > SHARED_MAX) throw new Error('This shared note is too long to send. Shorten it, or clear some items or replies.');
    await this.#store.put('kv', NOTE_PREFIX + clean.id, clean);
    this.#all.set(clean.id, clean);
    this.#onChange(clean);
    return clean;
  }

  /** A new note or list; with `chat`, one shared with that chat. */
  async _create(kind, { title = '', body = '', items = [], chat, folder } = {}) {
    if (this.#all.size >= L.notes) throw new Error(`You can keep up to ${L.notes} notes and lists.`);
    const now = this.#now();
    const n = { id: newNoteId(), kind, title, body, items: items.map((text) => ({ id: newNoteId(), text, done: false })), replies: [], files: [], createdAt: now, updatedAt: now };
    if (folder && !chat && this.folder(folder)) n.folder = folder;
    if (chat) {
      if (!isIk(this.me)) throw new Error('Unlock first.');
      Object.assign(n, { chat, by: this.me, at: { t: now, b: now, o: now, x: 0 }, gone: [] });
      for (const it of n.items) it.at = now;
    }
    return this.#save(n, false);
  }

  #need(id) { const n = this.#all.get(id); if (!n) throw new Error('That note is gone.'); return structuredClone(n); }

  /** Change the title, body or pin. */
  async _edit(id, { title, body, pinned }) {
    const n = this.#need(id);
    if (title !== undefined && n.chat && String(title).slice(0, L.title) !== n.title) n.at.t = this.#stamp(n);
    if (body !== undefined && n.chat && String(body).slice(0, L.body) !== n.body) n.at.b = this.#stamp(n);
    if (title !== undefined) n.title = String(title).slice(0, L.title);
    if (body !== undefined) n.body = String(body).slice(0, L.body);
    if (pinned !== undefined) { if (pinned) n.pinned = true; else delete n.pinned; return this.#save(n, false); }
    return this.#save(n);
  }

  /**
   * Delete a note here. For a shared note, `everyone` asks the chat to delete it too (only its creator or
   * the group's admin may: the caller checks); otherwise it is only removed from our devices and stays
   * hidden here, so later changes from the chat do not bring it back.
   */
  async _remove(id, remote = false, everyone = false) {
    const n = this.#all.get(id);
    const ops = [{ store: 'kv', key: NOTE_PREFIX + id, del: true }, { store: 'files', prefix: `${NOTE_PREFIX}${id}:`, del: true }];
    if (n?.chat) {
      this.#hidden.add(id);
      ops.push({ store: 'kv', key: 'notes-hidden', value: [...this.#hidden].slice(-MAX_HIDDEN) });
    }
    await this.#store.tx(ops);
    this.#all.delete(id);
    this.#onChange(null, id, remote, n?.chat ? { chat: n.chat, everyone, by: n.by } : undefined);
  }

  /** Delete the stored chunks of files that were in `before` and are not in `after`. */
  async #dropChunks(noteId, before = [], after = []) {
    const keep = new Set(after.map((f) => f.id));
    const drop = before.filter((f) => !keep.has(f.id) && !f.gone);
    if (drop.length) await this.#store.tx(drop.map((f) => ({ store: 'files', prefix: `${NOTE_PREFIX}${noteId}:${f.id}:`, del: true }))).catch(() => {});
  }

  /** Remove a shared note from this device because of a message (the chat deleted it, or our other device hid it). */
  async _hide(id) { if (this.#all.has(id)) await this._remove(id, true); }

  /**
   * A shared note from a chat, or from our other device (`own`). `chat` is the chat it arrived in (for a
   * contact or group, never taken from the note itself). `from` is who sent it; `admin` the group's admin.
   * `del` deletes it: honoured only from its creator, the group's admin, or our own devices.
   * Returns 'new' when a note appeared here for the first time.
   */
  async _applyShared({ chat, from, n: raw, del, own = false, admin }) {
    if (typeof del === 'string') {
      const n = this.#all.get(del);
      if (!n?.chat || (!own && chatKey(n.chat) !== chatKey(chat))) return;
      if (own || from === n.by || (n.chat.g && from === admin)) await this._remove(del, true);
      return;
    }
    let n;
    try { n = pickNote({ ...raw, chat: own ? raw?.chat : chat }); } catch { return; }
    n.files = n.files.map(({ id: fid, name, type, size, ts }) => ({ id: fid, name, type, size, ts, gone: true }));   // never a key from the wire
    delete n.pinned;
    if (this.#hidden.has(n.id)) return;
    if (n.expiresAt && n.expiresAt <= this.#now()) return;
    const mine = this.#all.get(n.id);
    if (mine && chatKey(mine.chat) !== chatKey(n.chat)) return;   // an id we already use elsewhere: never let a chat overwrite it
    if (!mine && this.#all.size >= L.notes) return;
    if (!mine && !own && n.chat.c && n.by !== from && n.by !== this.me) n.by = from;   // in a 1:1 chat it is theirs or ours
    const next = mine ? mergeShared(mine, n) : n;
    if (mine && JSON.stringify(pickNote(next)) === JSON.stringify(pickNote(mine))) return;
    const clean = pickNote(next);
    await this.#store.put('kv', NOTE_PREFIX + clean.id, clean);
    this.#all.set(clean.id, clean);
    await this.#dropChunks(clean.id, mine?.files, clean.files);
    this.#onChange(clean, undefined, true, mine ? undefined : { fresh: true, from });
    await this._sweep();
    return mine ? 'changed' : 'new';
  }

  /**
   * A change made on another of our devices (docs/SYNC.md). The later edit wins per note. Files come
   * separately (`nfile`, _receiveFile); until then they show here as not on this device yet.
   */
  async _applyRemote(note, removedId) {
    if (removedId) { if (this.#all.has(removedId) && !this.#all.get(removedId).chat) await this._remove(removedId, true); return; }
    let n;
    try { n = pickNote(note); } catch { return; }
    if (n.chat || this.#all.get(n.id)?.chat) return;   // shared notes travel as 'snote' (_applyShared)
    const mine = this.#all.get(n.id);
    if (mine ? mine.updatedAt > n.updatedAt : this.#all.size >= L.notes) return;
    if (n.expiresAt && n.expiresAt <= this.#now()) return;
    const local = new Map((mine?.files || []).map((f) => [f.id, f]));
    n.files = n.files.map((f) => local.get(f.id) || { ...f, gone: true });
    const clean = pickNote(n);
    await this.#store.put('kv', NOTE_PREFIX + clean.id, clean);
    await this.#dropChunks(clean.id, mine?.files, clean.files);   // removed on the other device
    this.#all.set(clean.id, clean);
    this.#onChange(clean, undefined, true);
    await this._sweep();
  }

  // ---- list items ----

  async _addItem(id, text) {
    const n = this.#need(id);
    text = String(text).trim().slice(0, L.item);
    if (!text) return n;
    if (n.items.length >= L.items) throw new Error(`A list can hold up to ${L.items} items.`);
    const it = { id: newNoteId(), text, done: false };
    if (n.chat) it.at = this.#stamp(n);
    n.items.push(it);
    return this.#save(n);
  }

  async _editItem(id, itemId, { text, done }) {
    const n = this.#need(id);
    const it = n.items.find((x) => x.id === itemId);
    if (!it) return n;
    if (text !== undefined) { const t = String(text).trim().slice(0, L.item); if (!t) return this._removeItem(id, itemId); it.text = t; }
    if (done !== undefined) it.done = !!done;
    if (n.chat) it.at = this.#stamp(n);
    return this.#save(n);
  }

  async _removeItem(id, itemId) {
    const n = this.#need(id);
    if (n.chat) this.#forget(n, [itemId]);
    n.items = n.items.filter((x) => x.id !== itemId);
    return this.#save(n);
  }

  /** Move an item by `by` places (negative is up), clamped to the list. */
  async _moveItem(id, itemId, by) {
    const n = this.#need(id);
    const i = n.items.findIndex((x) => x.id === itemId);
    if (i < 0) return n;
    const j = Math.max(0, Math.min(n.items.length - 1, i + by));
    if (i === j) return n;
    const [it] = n.items.splice(i, 1);
    n.items.splice(j, 0, it);
    if (n.chat) n.at.o = this.#stamp(n);
    return this.#save(n);
  }

  async _clearDone(id) {
    const n = this.#need(id);
    if (n.chat) this.#forget(n, n.items.filter((x) => x.done).map((x) => x.id));
    n.items = n.items.filter((x) => !x.done);
    return this.#save(n);
  }

  // ---- thread replies ----

  async _reply(id, body) {
    const n = this.#need(id);
    body = String(body).slice(0, L.reply);
    if (!body.trim()) return n;
    if (n.replies.length >= L.replies) throw new Error(`A note can have up to ${L.replies} replies.`);
    const r = { id: newNoteId(), ts: this.#now(), body };
    if (n.chat) Object.assign(r, { by: this.me, at: this.#stamp(n) });
    n.replies.push(r);
    return this.#save(n);
  }

  async _editReply(id, replyId, body) {
    const n = this.#need(id);
    const r = n.replies.find((x) => x.id === replyId);
    if (!r) return n;
    body = String(body).slice(0, L.reply);
    if (!body.trim()) return this._removeReply(id, replyId);
    if (n.chat && r.by !== this.me) throw new Error('Only its author can change a reply.');
    r.body = body; r.edited = true;
    if (n.chat) r.at = this.#stamp(n);
    return this.#save(n);
  }

  async _removeReply(id, replyId) {
    const n = this.#need(id);
    if (n.chat) {
      if (n.replies.find((x) => x.id === replyId)?.by !== this.me) throw new Error('Only its author can delete a reply.');
      this.#forget(n, [replyId]);
    }
    n.replies = n.replies.filter((x) => x.id !== replyId);
    return this.#save(n);
  }
}
