// Encrypted backup: what goes into one, the file format, and how a backup becomes a new device.
//
// File: one line of clear-text JSON { format, v, kdf, salt }, a newline, then one
// XChaCha20-Poly1305 ciphertext (random 24-byte nonce first) under an Argon2id key, with the
// header line as associated data.
//
// A backup never holds session state (SPEC V3). Restoring an old ratchet would reuse message keys,
// and two devices on one mailbox would corrupt each other. So the plaintext is built field by field
// from an allow-list, the same code checks a backup on the way in, and a second pass refuses any
// structure that still names a session field.

import { validMute } from './mute.js';
import { seal, open, deriveKek } from './crypto.js';
import { x25519 } from '../vendor/noble.js';
import { backupNote, pickFolders, NOTE_PREFIX, NOTE_LIMITS, FOLDERS_KEY } from './notes.js';
import { utf8, fromUtf8, concat, pack, unpack, randomBytes, equal, b64u, unb64u } from './bytes.js';

export const BACKUP_KDF = { m: 65536, t: 3, p: 1 };   // Argon2id: 64 MiB, 3 passes (the vault uses 32 MiB)
export const MIN_BACKUP_PASSPHRASE = 12;
export const MAX_BACKUP_FILE = 128 * 1024 * 1024;
const MAX_HEADER = 512;
const MAX_CONTACTS = 5000;
const MAX_MESSAGES = 500000;
const MAX_GROUPS = 1000;
const MAX_GROUP_BYTES = 65536;
const MAX_BODY = 20000;
const MAX_NAME = 48;
const TTLS = [0, 300, 3600, 86400, 604800];

const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const IK_RE = /^[A-Za-z0-9_-]{43}$/;                    // an identity key as base64url (group messages)
const MSG_KEY_RE = /^((?:g_)?[A-Za-z0-9_-]{22}):([A-Za-z0-9_-]{22})$/;
const GROUP_KEY_RE = /^group:([A-Za-z0-9_-]{22})$/;
const STATUS_RE = /^[a-z]{1,16}$/;

/** Field names that only ever belong to session, mailbox or invite records. None may appear in a backup. */
export const SESSION_FIELDS = ['ratchet', 'myTok', 'peer', 'token', 'tok', 'sid', 'mailbox', 'outbox', 'invite', 'invites',
  'bundleKey', 'devices', 'devs', 'did', 'kemSecret', 'kemPublic', 'ek', 'rk', 'cks', 'ckr', 'dhs', 'dhr', 'skipped', 'wire'];

export class BackupError extends Error {}
const bad = (what) => { throw new BackupError(`This backup cannot be used: ${what}.`); };

// ---------- shape checks (used for both export and restore) ----------

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Uint8Array);
const obj = (v, what) => (isObj(v) ? v : bad(`${what} is damaged`));
const list = (v, max, what) => (Array.isArray(v) && v.length <= max ? v : bad(`${what} is damaged`));
const str = (v, max, what) => (typeof v === 'string' && v.length <= max ? v : bad(`${what} is damaged`));
const match = (v, re, what) => (typeof v === 'string' && re.test(v) ? v : bad(`${what} is damaged`));
const time = (v, what) => (Number.isFinite(v) && v >= 0 && v < 1e14 ? v : bad(`${what} is damaged`));
const key32 = (v, what) => (v instanceof Uint8Array && v.length === 32 ? v.slice() : bad(`${what} is damaged`));
const who = (v, what) => (v === 'me' || v === 'them' || v === 'sys' || (typeof v === 'string' && IK_RE.test(v)) ? v : bad(`${what} is damaged`));

function pickIdentity(v) {
  obj(v, 'the identity key');
  const priv = key32(v.priv, 'the identity key'), pub = key32(v.pub, 'the identity key');
  let derived;
  try { derived = x25519.getPublicKey(priv); } catch { bad('the identity key is damaged'); }
  if (!equal(derived, pub)) bad('the identity key is damaged');
  return { priv, pub };
}

function pickSettings(v) {
  obj(v, 'the settings');
  return { readReceipts: v.readReceipts !== false, notify: v.notify === true };
}

function pickLast(v) {
  if (v == null) return null;
  obj(v, 'a contact');
  return { id: match(v.id, ID_RE, 'a contact'), ts: time(v.ts, 'a contact'), text: str(v.text ?? '', 200, 'a contact'), from: who(v.from, 'a contact') };
}

function pickContact(v) {
  obj(v, 'a contact');
  return {
    id: match(v.id, ID_RE, 'a contact'),
    ik: key32(v.ik, 'a contact'),
    name: str(v.name ?? '', MAX_NAME, 'a contact'),
    alias: str(v.alias ?? '', MAX_NAME, 'a contact'),
    verified: v.verified === true,
    ttl: TTLS.includes(v.ttl ?? 0) ? (v.ttl ?? 0) : bad('a contact is damaged'),
    createdAt: time(v.createdAt, 'a contact'),
    last: pickLast(v.last),
    ...(Number.isSafeInteger(v.pin) && v.pin > 0 ? { pin: v.pin } : {}),
    ...(validMute(v.mute) && v.mute > 0 ? { mute: v.mute } : {}),
  };
}

function pickMessage(v) {
  obj(v, 'a message');
  const m = {
    id: match(v.id, ID_RE, 'a message'),
    from: who(v.from, 'a message'),
    ts: time(v.ts, 'a message'),
    body: str(v.body, MAX_BODY, 'a message'),
    reactions: {},
  };
  const reactions = Object.entries(obj(v.reactions ?? {}, 'a message'));
  if (reactions.length > 64) bad('a message is damaged');
  for (const [k, emoji] of reactions) {
    if (k !== 'me' && k !== 'them' && !IK_RE.test(k)) bad('a message is damaged');
    m.reactions[k] = str(emoji, 16, 'a message');
  }
  if (v.status !== undefined) m.status = match(v.status, STATUS_RE, 'a message');
  if (v.re !== undefined) m.re = match(v.re, ID_RE, 'a message');
  if (v.th !== undefined) m.th = match(v.th, ID_RE, 'a message');
  if (v.q === 1) m.q = 1;
  if (v.pr !== undefined) m.pr = match(v.pr, IK_RE, 'a message');
  if (v.edited) m.edited = true;
  if (v.read) m.read = true;
  if (v.expiresAt !== undefined) m.expiresAt = time(v.expiresAt, 'a message');
  if (v.pin !== undefined) m.pin = time(v.pin, 'a message');
  if (v.dAt !== undefined) m.dAt = time(v.dAt, 'a message');
  if (v.rAt !== undefined) m.rAt = time(v.rAt, 'a message');
  // Files themselves are not in a backup; only the note that one was here.
  if (v.file !== undefined) {
    obj(v.file, 'a message');
    m.file = { name: str(v.file.name, 200, 'a message'), size: time(v.file.size, 'a message'), type: str(v.file.type, 120, 'a message'), state: 'gone' };
  }
  return m;
}

/** Group records are kept as they are, but only if they are plain data of a sane size. */
function pickGroup(v) {
  obj(v, 'a group');
  let bytes;
  try { bytes = pack(v); } catch { bad('a group is damaged'); }
  if (bytes.length > MAX_GROUP_BYTES) bad('a group is too large');
  return unpack(bytes);   // a deep copy that holds only JSON data and byte arrays
}

/** Throws if any object in `value` has a session, mailbox or invite field. */
export function assertNoSessionFields(value, depth = 0) {
  if (value === null || typeof value !== 'object' || value instanceof Uint8Array) return;
  if (depth > 12) bad('it is nested too deeply');
  if (Array.isArray(value)) { for (const v of value) assertNoSessionFields(v, depth + 1); return; }
  for (const [k, v] of Object.entries(value)) {
    if (SESSION_FIELDS.includes(k) || k === '__proto__') bad('it contains session data');
    assertNoSessionFields(v, depth + 1);
  }
}

/**
 * The one place that decides what a backup holds. `src` is
 * { identity, profile, settings, contacts: [record], messages: [[key, record]], groups: [[key, record]], notes?: [record], folders? }
 * with full records from storage (export) or from a decrypted file (restore). The result is rebuilt
 * from the allow-list above; anything else in `src` is left behind.
 */
export function backupContents(src, exportedAt = Date.now()) {
  obj(src, 'the file');
  const out = {
    v: 1,
    exportedAt: time(exportedAt, 'the file'),
    identity: pickIdentity(src.identity),
    profile: { name: str(obj(src.profile, 'the profile').name ?? '', MAX_NAME, 'the profile') },
    settings: pickSettings(src.settings),
    contacts: [],
    messages: [],
    groups: [],
    notes: [],
  };
  const chats = new Set(), iks = new Set([b64u(out.identity.pub)]);
  for (const c of list(src.contacts, MAX_CONTACTS, 'the contact list')) {
    const contact = pickContact(c);
    const ik = b64u(contact.ik);
    if (chats.has(contact.id) || iks.has(ik)) bad('a contact appears twice');
    chats.add(contact.id); iks.add(ik);
    out.contacts.push(contact);
  }
  for (const entry of list(src.groups ?? [], MAX_GROUPS, 'the group list')) {
    if (!Array.isArray(entry) || entry.length !== 2) bad('a group is damaged');
    const gid = GROUP_KEY_RE.exec(typeof entry[0] === 'string' ? entry[0] : '')?.[1];
    if (!gid || chats.has('g_' + gid)) bad('a group is damaged');
    chats.add('g_' + gid);
    out.groups.push([entry[0], pickGroup(entry[1])]);
  }
  const seen = new Set();
  for (const entry of list(src.messages, MAX_MESSAGES, 'the message list')) {
    if (!Array.isArray(entry) || entry.length !== 2) bad('a message is damaged');
    const k = MSG_KEY_RE.exec(typeof entry[0] === 'string' ? entry[0] : '');
    const msg = pickMessage(entry[1]);
    if (!k || k[2] !== msg.id || seen.has(entry[0])) bad('a message is damaged');
    seen.add(entry[0]);
    if (msg.expiresAt !== undefined) continue;                   // disappearing messages never go into a backup
    if (chats.has(k[1])) out.messages.push([entry[0], msg]);   // messages of a chat that no longer exists are left out
  }
  // Private notes and lists (added after v1 shipped: older apps ignore the field, older files have none).
  const noteIds = new Set();
  for (const v of list(src.notes ?? [], NOTE_LIMITS.notes, 'the notes')) {
    let n;
    try { n = backupNote(v); } catch { bad('a note is damaged'); }
    if (noteIds.has(n.id)) bad('a note appears twice');
    noteIds.add(n.id);
    out.notes.push(n);
  }
  // Folders for private notes (1.5; older apps leave the field behind, older files have none).
  if (src.folders !== undefined && src.folders !== null) {
    try { out.folders = pickFolders(src.folders); } catch { bad('the note folders are damaged'); }
  }
  assertNoSessionFields(out);
  return out;
}

/** Read everything a backup may draw on from an unlocked Store. */
export async function readForBackup(store) {
  const [identity, profile, settings, contacts, messages, groups, notes, folders] = await Promise.all([
    store.get('kv', 'identity'), store.get('kv', 'profile'), store.get('kv', 'settings'),
    store.entries('contacts'), store.entries('messages'), store.entries('kv', 'group:'), store.entries('kv', NOTE_PREFIX),
    store.get('kv', FOLDERS_KEY),
  ]);
  return { identity, profile, settings, contacts: contacts.map(([, c]) => c), messages, groups, notes: notes.map(([, n]) => n), folders: folders ?? undefined };
}

// ---------- file format ----------

function checkKdf(kdf) {
  const ok = isObj(kdf) && Object.keys(kdf).length === 3 && [kdf.m, kdf.t, kdf.p].every(Number.isInteger)
    && kdf.m >= 32768 && kdf.m <= 1048576 && kdf.t >= 3 && kdf.t <= 16 && kdf.p >= 1 && kdf.p <= 4;
  if (!ok) bad('its settings are not supported');
  return { m: kdf.m, t: kdf.t, p: kdf.p };
}

/** Encrypt backup contents. Returns the bytes of the .deadrop file. */
export async function encryptBackup(contents, passphrase, kdf = BACKUP_KDF) {
  return encryptBackupWithKey(contents, await backupKey(passphrase, kdf));
}

/**
 * The key a backup passphrase makes: { key, salt, kdf }. Automatic backups (core/autobackup.js) make it once,
 * keep it in the encrypted store, and so never need the passphrase again. Files made with it open with the passphrase.
 */
export async function backupKey(passphrase, kdf = BACKUP_KDF) {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_BACKUP_PASSPHRASE) throw new BackupError(`Use at least ${MIN_BACKUP_PASSPHRASE} characters for the backup passphrase.`);
  const salt = randomBytes(16);
  kdf = checkKdf(kdf);
  return { key: await deriveKek(passphrase, salt, kdf), salt, kdf };
}

/** Encrypt backup contents under a key from backupKey(). Same file format: the header names the salt the key was made with. */
export function encryptBackupWithKey(contents, { key, salt, kdf }) {
  if (!(key instanceof Uint8Array) || key.length !== 32 || !(salt instanceof Uint8Array) || salt.length !== 16) throw new BackupError('The backup key is damaged.');
  const plain = pack(backupContents(contents, contents.exportedAt));   // checked again here so no caller can skip the allow-list
  const header = utf8(JSON.stringify({ format: 'deadrop-backup', v: 1, kdf: checkKdf(kdf), salt: b64u(salt) }));
  return concat(header, Uint8Array.of(10), seal(key, plain, header));
}

/** Decrypt and check a .deadrop file. Throws BackupError with a message that can be shown as it is. */
export async function decryptBackup(file, passphrase) {
  if (!(file instanceof Uint8Array) || file.length > MAX_BACKUP_FILE) bad('it is too large');
  const nl = file.subarray(0, MAX_HEADER).indexOf(10);
  if (nl < 0) throw new BackupError('That is not a Deadrop backup file.');
  const header = file.subarray(0, nl);
  let head;
  try { head = JSON.parse(fromUtf8(header)); } catch { throw new BackupError('That is not a Deadrop backup file.'); }
  if (!isObj(head) || head.format !== 'deadrop-backup') throw new BackupError('That is not a Deadrop backup file.');
  if (head.v !== 1) throw new BackupError('This backup was made by a newer version of Deadrop.');
  const kdf = checkKdf(head.kdf);
  let salt;
  try { salt = unb64u(head.salt); } catch { bad('it is damaged'); }
  if (salt.length !== 16) bad('it is damaged');
  const key = await deriveKek(String(passphrase), salt, kdf);
  let plain;
  try { plain = open(key, file.subarray(nl + 1), header); } catch { throw new BackupError('Wrong backup passphrase, or the file is damaged.'); }
  let src;
  try { src = unpack(plain); } catch { bad('it is damaged'); }
  if (!isObj(src) || src.v !== 1) bad('it is damaged');
  assertNoSessionFields(src);
  return backupContents(src, src.exportedAt);
}

export async function exportBackup(store, passphrase) {
  return encryptBackup(backupContents(await readForBackup(store)), passphrase);
}

export function backupFileName(d = new Date()) {
  const two = (n) => String(n).padStart(2, '0');
  return `deadrop-backup-${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}.deadrop`;
}

// ---------- restore ----------

/**
 * The records of a new device made from a backup: the saved identity, contacts without sessions,
 * history, and a brand-new mailbox. Nothing here comes from the old device's mailbox or sessions.
 */
export function restoreOps(contents, relayOrigin, now = Date.now()) {
  const c = backupContents(contents, contents.exportedAt);
  const expiries = [];
  const ops = [
    { store: 'kv', key: 'identity', value: c.identity },
    { store: 'kv', key: 'profile', value: c.profile },
    { store: 'kv', key: 'settings', value: c.settings },
    { store: 'kv', key: 'mailbox', value: { relay: relayOrigin, sid: randomBytes(16), token: randomBytes(32) } },
  ];
  for (const [key, group] of c.groups) ops.push({ store: 'kv', key, value: group });
  if (c.folders) ops.push({ store: 'kv', key: FOLDERS_KEY, value: c.folders });
  for (const note of c.notes) {
    if (note.expiresAt !== undefined && note.expiresAt <= now) continue;   // its timer ran out while it sat in the backup
    ops.push({ store: 'kv', key: NOTE_PREFIX + note.id, value: note });
  }
  for (const contact of c.contacts) ops.push({ store: 'contacts', key: contact.id, value: { ...contact, unread: 0 } });
  for (const [key, msg] of c.messages) {
    if (msg.expiresAt !== undefined) {
      if (msg.expiresAt <= now) continue;                       // its timer ran out while it sat in the backup
      expiries.push({ cid: key.slice(0, key.lastIndexOf(':')), id: msg.id, at: msg.expiresAt });
    }
    if (msg.status === 'queued') msg.status = 'failed';         // the outbox is not restored, so it will never be sent
    if (msg.from !== 'me' && msg.from !== 'sys') msg.read = true;   // no read receipts for old messages after reconnecting
    ops.push({ store: 'messages', key, value: msg });
  }
  ops.push({ store: 'kv', key: 'expiries', value: expiries });
  return ops;
}
