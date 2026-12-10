// Encrypted local storage on IndexedDB.
//
// A random master key encrypts every record (XChaCha20-Poly1305, record name bound as associated
// data). The master key itself is stored wrapped by a key derived from the passphrase with
// Argon2id. Only the wrapped key, salt and KDF parameters are stored in the clear.
//
// Trusting a device is a third wrapping: a random non-extractable AES-GCM key, kept in the same
// database, wraps the master key. The page can use that key but never read it out, and the entry
// ends after a chosen number of days. Anyone who can run Deadrop on this device can open it
// without a passphrase, so it is optional and off by default.
//
// A passkey is a second wrapping of the same master key: the WebAuthn PRF output for a stored
// random salt goes through HKDF-SHA-256 (info deadrop/v1/passkey) to make the wrapping key. Each
// enrolled passkey is { id, salt, wrapped, createdAt } in `passkeys` on the clear-text vault record.
//
// The duress PIN (docs/SPEC.md, section D) opens a second, separate vault: its own database
// (one of DECOY_DBS) under its own random master key. That key is wrapped by an Argon2id key from the PIN
// in `duress` { salt, wrapped } on the vault record. Every vault carries a `duress` slot, and with no
// PIN set it holds a wrapping of a random key nobody has, so the record alone does not say whether a
// PIN exists. Nothing in the decoy can reach the real master key or the real database.

import { seal, open, deriveKek, storeKey, KDF_DEFAULT } from './crypto.js';
import { hkdf, sha256 } from '../vendor/noble.js';
import { utf8, pack, unpack, randomBytes, concat, lp, equal } from './bytes.js';

const DB_NAME = 'deadrop';
// The decoy lives in one of two databases, so a new decoy is built beside the old one and the switch is one
// write of the vault record (docs/SPEC.md, D2). The real vault's kv 'duress' says which one is live.
const DECOY_DBS = ['deadrop-d', 'deadrop-d2'];
const BUSY = 'Close Deadrop in your other tabs and windows, then try again.';

/** Another tab or window holds the database open, so it cannot be deleted yet. The delete still happens once it lets go. */
export class StorageBusy extends Error {}
const DURESS_AD = utf8('deadrop/v1/duress');
/**
 * The shape of an entry that is also tried against the duress slot at unlock: 4 to 8 digits, so PINs set
 * before 1.6.2 keep working. A new PIN needs 6 to 8 (NEW_PIN_RE): with a copy of the vault record, every
 * 4-digit PIN can be tried in minutes, which would find the PIN and prove a decoy exists (docs/SPEC.md, D2).
 */
export const PIN_RE = /^[0-9]{4,8}$/;
export const NEW_PIN_RE = /^[0-9]{6,8}$/;
const STORES = ['meta', 'kv', 'contacts', 'invites', 'messages', 'outbox', 'files'];
const VAULT_AD = utf8('deadrop/v1/vault');
const PASSKEY_INFO = utf8('deadrop/v1/passkey');
const passkeyAd = (id) => concat(PASSKEY_INFO, lp(id));
const TRUST_AD = utf8('deadrop/v1/trust');
const DAY = 86400e3;

function passkeyKek(prf, salt) {
  if (!(prf instanceof Uint8Array) || prf.length !== 32) throw new Error('This passkey did not return a key.');
  return hkdf(sha256, prf, salt, PASSKEY_INFO, 32);
}

/** A duress slot that no PIN opens: what every vault holds until a PIN is set. */
const dummyDuress = () => ({ salt: randomBytes(16), wrapped: seal(randomBytes(32), randomBytes(32), DURESS_AD) });

function openDb(name = DB_NAME) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 2);   // 2 added the `files` store
    req.onupgradeneeded = () => { for (const s of STORES) if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s); };
    req.onsuccess = () => {
      // Let go when another tab deletes or upgrades this database, rather than blocking it.
      req.result.onversionchange = () => req.result.close();
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('Storage is busy in another tab.'));
  });
}

/** Open a database only if it already exists (never create an empty one). Resolves to null when it does not. */
function openExisting(name) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 2);
    req.onupgradeneeded = (e) => { if (e.oldVersion === 0) req.transaction.abort(); else for (const s of STORES) if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s); };
    req.onsuccess = () => { req.result.onversionchange = () => req.result.close(); resolve(req.result); };
    req.onerror = () => (req.error?.name === 'AbortError' ? resolve(null) : reject(req.error));
    req.onblocked = () => reject(new Error('Storage is busy in another tab.'));
  });
}

const done = (req) => new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
const getVault = (db) => done(db.transaction('meta').objectStore('meta').get('vault'));
const deleteDb = (name) => new Promise((resolve, reject) => {
  const req = indexedDB.deleteDatabase(name);
  req.onsuccess = () => resolve();
  req.onerror = () => reject(req.error);
  req.onblocked = () => reject(new StorageBusy(BUSY));
});
const txDone = (tx) => new Promise((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onerror = tx.onabort = () => reject(tx.error || new Error('storage write failed')); });

export class WrongPassphrase extends Error {
  constructor() { super('Wrong passphrase.'); }
}

export class Store {
  #db; #key; #mk; #decoy;

  constructor(db, mk, decoy = false) { this.#db = db; this.#mk = mk; this.#key = storeKey(mk); this.#decoy = decoy; }

  /** True when the duress PIN opened this store. Only the duress settings look at it, so the decoy can say "off". */
  get decoy() { return this.#decoy; }

  static async exists() {
    const db = await openDb();
    try { return !!(await done(db.transaction('meta').objectStore('meta').get('vault'))); } finally { db.close(); }
  }

  static async create(passphrase, kdf = KDF_DEFAULT) {
    const db = await openDb();
    const mk = randomBytes(32);
    await Store.#writeVault(db, mk, passphrase, kdf);
    return new Store(db, mk);
  }

  /** Replace the passphrase wrapping. Anything else on the vault record (enrolled passkeys) is kept. */
  static async #writeVault(db, mk, passphrase, kdf) {
    const salt = randomBytes(16);
    const kek = await deriveKek(passphrase, salt, kdf);
    await Store.#editVault(db, (old) => ({ duress: dummyDuress(), ...old, v: 1, kdf, salt, wrapped: seal(kek, mk, VAULT_AD) }));
  }

  /** Vaults made before 1.6 get their dummy duress slot at the first unlock, whichever way it happens. */
  static async #ensureDuress(db, vault) {
    if ((vault || await getVault(db))?.duress) return;
    await Store.#editVault(db, (v) => ({ ...v, duress: v.duress || dummyDuress() })).catch(() => {});
  }

  /** Read, change and write the vault record in one transaction. */
  static #editVault(db, fn) {
    const tx = db.transaction('meta', 'readwrite');
    const os = tx.objectStore('meta');
    const req = os.get('vault');
    req.onsuccess = () => { try { os.put(fn(req.result), 'vault'); } catch { tx.abort(); } };
    return txDone(tx);
  }

  /**
   * First-run restore: make a new vault and write `ops` ({ store, key, value }) in one transaction,
   * so a failure leaves the device empty. Refuses when a vault already exists.
   */
  static async restore(passphrase, ops, kdf = KDF_DEFAULT) {
    const db = await openDb();
    try {
      if (await getVault(db)) throw new Error('This device already has Deadrop data. Erase it before restoring a backup.');
      const mk = randomBytes(32);
      const salt = randomBytes(16);
      const kek = await deriveKek(passphrase, salt, kdf);
      const store = new Store(db, mk);
      const tx = db.transaction(STORES, 'readwrite');
      const meta = tx.objectStore('meta');
      const check = meta.get('vault');
      check.onsuccess = () => {
        if (check.result) return tx.abort();   // another tab set up in the meantime
        meta.put({ v: 1, kdf, salt, wrapped: seal(kek, mk, VAULT_AD), duress: dummyDuress() }, 'vault');
        for (const o of ops) tx.objectStore(o.store).put(store.#enc(o.store, o.key, o.value), o.key);
      };
      await txDone(tx);
      return store;
    } catch (e) { db.close(); throw e; }
  }

  // ---------- passkeys ----------

  /** Enrolled passkeys as [{ id, salt, createdAt }]. Readable while locked; holds nothing secret. */
  static async passkeys() {
    const db = await openDb();
    try { return ((await getVault(db))?.passkeys || []).map(({ id, salt, createdAt }) => ({ id, salt, createdAt })); } finally { db.close(); }
  }

  /** Unlock with the PRF output of the enrolled passkey `id`. */
  static async unlockWithPasskey(id, prf) {
    const db = await openDb();
    try {
      const entry = ((await getVault(db))?.passkeys || []).find((p) => equal(p.id, id));
      if (!entry) throw new Error('That passkey is not set up for this device.');
      let mk;
      try { mk = open(passkeyKek(prf, entry.salt), entry.wrapped, passkeyAd(entry.id)); } catch { throw new Error('That passkey could not unlock this device. Use your passphrase.'); }
      await Store.#ensureDuress(db);
      await Store.#renewTrust(db);
      return new Store(db, mk);
    } catch (e) { db.close(); throw e; }
  }

  /** Wrap the master key for a passkey whose PRF output for `salt` is `prf`. */
  async addPasskey(id, salt, prf) {
    this.#realOnly();
    if (!(id instanceof Uint8Array) || !id.length || id.length > 1023 || !(salt instanceof Uint8Array) || salt.length !== 32) throw new Error('That passkey cannot be used.');
    const entry = { id, salt, wrapped: seal(passkeyKek(prf, salt), this.#mk, passkeyAd(id)), createdAt: Date.now() };
    await Store.#editVault(this.#db, (v) => ({ ...v, passkeys: [...(v.wrapped && v.passkeys || []).filter((p) => !equal(p.id, id)), entry] }));
  }

  async removePasskey(id) {
    this.#realOnly();
    await Store.#editVault(this.#db, (v) => ({ ...v, passkeys: (v.passkeys || []).filter((p) => !equal(p.id, id)) }));
  }

  static async unlock(passphrase) {
    const db = await openDb();
    const vault = await getVault(db);
    if (!vault) { db.close(); throw new Error('Nothing to unlock.'); }
    // An entry shaped like a PIN is always tried against both slots, so it takes the same time whichever opens.
    const pin = PIN_RE.test(passphrase) && vault.duress;
    const [kek, dkek] = await Promise.all([deriveKek(passphrase, vault.salt, vault.kdf), pin ? deriveKek(passphrase, vault.duress.salt, vault.kdf) : null]);
    let mk;
    try { mk = open(kek, vault.wrapped, VAULT_AD); } catch { /* not the passphrase */ }
    if (mk) {
      await Store.#ensureDuress(db, vault);
      await Store.#renewTrust(db);
      return new Store(db, mk);
    }
    let dmk;
    if (dkek) try { dmk = open(dkek, vault.duress.wrapped, DURESS_AD); } catch { /* not the PIN either */ }
    db.close();
    if (!dmk) throw new WrongPassphrase();
    // The decoy: nothing about trust or passkeys changes, so the real vault stays exactly as it was.
    // It is whichever decoy database this key opens.
    for (const name of DECOY_DBS) {
      const ddb = await openExisting(name);
      if (!ddb) continue;
      const store = new Store(ddb, dmk, true);
      try { if (await store.get('kv', 'identity')) return store; } catch { /* another key's records */ }
      ddb.close();
    }
    throw new WrongPassphrase();
  }

  // ---------- duress PIN ----------

  /** The vault record's duress slot and the real vault's kv 'duress' entry, changed in one transaction. */
  async #writeDuress(slot, entry) {
    const tx = this.#db.transaction(['meta', 'kv'], 'readwrite');
    const meta = tx.objectStore('meta'), kv = tx.objectStore('kv');
    const req = meta.get('vault');
    req.onsuccess = () => {
      try {
        meta.put({ ...req.result, duress: slot }, 'vault');
        if (entry) kv.put(this.#enc('kv', 'duress', entry), 'duress'); else kv.delete('duress');
      } catch { tx.abort(); }
    };
    await txDone(tx);
  }

  /** The decoy database the real vault points at, or null when no PIN is set. */
  async #liveDecoy() {
    const d = await this.get('kv', 'duress');
    return d ? (DECOY_DBS.includes(d.db) ? d.db : DECOY_DBS[0]) : null;   // PINs set in 1.6.1 or before used the first
  }

  /**
   * Set (or replace) the duress PIN and make the decoy vault from `ops` ({ store, key, value }). The new decoy is
   * written to the database the current one is not using; only then does one transaction point the PIN at it, so
   * a failure before that leaves the old PIN and decoy as they were. The PIN may not be the passphrase. Resolves
   * to { leftover: true } when the old decoy could not be deleted yet (another tab has it open).
   */
  async setDuress(pin, ops) {
    if (this.#decoy) throw new Error('Could not change this setting.');
    if (!NEW_PIN_RE.test(pin)) throw new Error('Use 6 to 8 digits.');
    const vault = await getVault(this.#db);
    let same = false;
    try { open(await deriveKek(pin, vault.salt, vault.kdf), vault.wrapped, VAULT_AD); same = true; } catch { /* good: it is not the passphrase */ }
    if (same) throw new Error('Choose a PIN that is not your passphrase.');
    const live = await this.#liveDecoy();
    const target = DECOY_DBS.find((n) => n !== live);
    await deleteDb(target);   // anything left there from before; if another tab blocks this, nothing has changed yet
    const dmk = randomBytes(32);
    const ddb = await openDb(target);
    try {
      const decoy = new Store(ddb, dmk, true);
      const tx = ddb.transaction(STORES, 'readwrite');
      for (const o of ops) tx.objectStore(o.store).put(decoy.#enc(o.store, o.key, o.value), o.key);
      await txDone(tx);
    } finally { ddb.close(); }
    const salt = randomBytes(16);
    const dkek = await deriveKek(pin, salt, vault.kdf);
    await this.#writeDuress({ salt, wrapped: seal(dkek, dmk, DURESS_AD) }, { setAt: Date.now(), db: target, digits: pin.length });
    try { if (live) await deleteDb(live); } catch { return { leftover: true }; }
    return { leftover: false };
  }

  /**
   * Turn the duress PIN off: first the slot goes back to one no PIN opens (in the same transaction as the kv
   * entry), then both decoy databases are deleted. Throws StorageBusy when another tab keeps one open: the PIN
   * is off by then, and the delete finishes once that tab lets go (or at the next unlock, see tidyDecoys).
   */
  async clearDuress() {
    if (this.#decoy) throw new Error('Could not change this setting.');
    await this.#writeDuress(dummyDuress(), null);
    const results = await Promise.allSettled(DECOY_DBS.map(deleteDb));
    if (results.some((r) => r.status === 'rejected')) throw new StorageBusy('The duress PIN is off. Close Deadrop in your other tabs and windows to finish deleting the decoy.');
  }

  /** After a real unlock: delete a decoy database nothing points at any more (left by a blocked delete). */
  async tidyDecoys() {
    if (this.#decoy) return;
    const live = await this.#liveDecoy();
    await Promise.allSettled(DECOY_DBS.filter((n) => n !== live).map(deleteDb));
  }

  // ---------- trusted device ----------

  /** Change one record in `meta` in one transaction. `fn` gets the old value and returns the new one, or undefined to delete it. */
  static #editMeta(db, key, fn) {
    const tx = db.transaction('meta', 'readwrite');
    const os = tx.objectStore('meta');
    const req = os.get(key);
    req.onsuccess = () => { try { const v = fn(req.result); if (v === undefined) os.delete(key); else os.put(v, key); } catch { tx.abort(); } };
    return txDone(tx);
  }

  /** After a manual unlock (passphrase or passkey): trust is live again, and its clock restarts. */
  static async #renewTrust(db) {
    await Store.#editMeta(db, 'trust', (t) => (t ? { ...t, locked: false, expires: t.days ? Date.now() + t.days * DAY : 0 } : undefined)).catch(() => {});
  }

  /** The trust setting as { days, expires, createdAt } (days 0 = until locked), or null. Holds nothing secret. */
  static async trust() {
    const db = await openDb();
    try {
      const t = (await done(db.transaction('meta').objectStore('meta').get('trust')));
      return t ? { days: t.days, expires: t.expires, createdAt: t.createdAt } : null;
    } finally { db.close(); }
  }

  /** Unlock without a passphrase when this device is trusted, not locked on purpose and not expired. Otherwise null. */
  static async unlockTrusted() {
    const db = await openDb();
    try {
      const t = await done(db.transaction('meta').objectStore('meta').get('trust'));
      if (!t || t.locked) { db.close(); return null; }
      if (t.expires && Date.now() > t.expires) { await Store.#editMeta(db, 'trust', () => undefined); db.close(); return null; }
      const mk = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: t.iv, additionalData: TRUST_AD }, t.key, t.wrapped));
      await Store.#ensureDuress(db);
      return new Store(db, mk);
    } catch { db.close(); return null; }
  }

  /** Trust this device for `days` days (0: until it is locked on purpose). */
  async enableTrust(days) {
    this.#realOnly();
    if (!Number.isInteger(days) || days < 0 || days > 365) throw new Error('Choose how long to stay unlocked.');
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const iv = randomBytes(12);
    const wrapped = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: TRUST_AD }, key, this.#mk));
    await Store.#editMeta(this.#db, 'trust', () => ({ key, iv, wrapped, days, createdAt: Date.now(), expires: days ? Date.now() + days * DAY : 0, locked: false }));
  }

  async disableTrust() { this.#realOnly(); await Store.#editMeta(this.#db, 'trust', () => undefined); }

  /** "Lock now": the next start asks for the passphrase or a passkey, even on a trusted device. */
  async lockTrust() { if (this.#decoy) return; await Store.#editMeta(this.#db, 'trust', (t) => (t ? { ...t, locked: true } : undefined)); }

  async changePassphrase(current, next) {
    if (this.#decoy) throw new WrongPassphrase();
    const vault = await getVault(this.#db);
    const kek = await deriveKek(current, vault.salt, vault.kdf);
    try { open(kek, vault.wrapped, VAULT_AD); } catch { throw new WrongPassphrase(); }
    // A passphrase the duress slot also opens would always unlock the real vault, so the decoy could never
    // be reached. Every vault has a slot (a dummy one when no PIN is set), so this check runs either way.
    if (PIN_RE.test(next) && vault.duress) {
      let same = false;
      try { open(await deriveKek(next, vault.duress.salt, vault.kdf), vault.duress.wrapped, DURESS_AD); same = true; } catch { /* good */ }
      if (same) throw new Error('Choose a passphrase that is not your duress PIN.');
    }
    await Store.#writeVault(this.#db, this.#mk, next, KDF_DEFAULT);
  }

  /** Erase everything on this device: the vault and the decoy, whichever one is open. */
  static async wipe() {
    // Every database is asked to go, even if one is held open by another tab; then any that could not be is reported.
    const results = await Promise.allSettled([...DECOY_DBS, 'deadrop-backup-folder', DB_NAME].map(deleteDb));   // folder handles: ui/autobackup.js
    const failed = results.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason instanceof StorageBusy ? new StorageBusy('Close Deadrop in your other tabs and windows to finish erasing, then open it again.') : failed.reason;
  }

  /** Settings that live on the real vault record (passkeys, trust) cannot be changed from the decoy. */
  #realOnly() { if (this.#decoy) throw new Error('Could not change this setting.'); }

  close() { this.#db.close(); this.#key = null; this.#mk = null; }

  #enc(store, key, value) { return seal(this.#key, pack(value), utf8(store + ':' + key)); }
  #dec(store, key, blob) { return unpack(open(this.#key, blob, utf8(store + ':' + key))); }

  async get(store, key) {
    const blob = await done(this.#db.transaction(store).objectStore(store).get(key));
    return blob === undefined ? undefined : this.#dec(store, key, blob);
  }

  /** All records whose key starts with `prefix`, as [key, value] pairs in key order. */
  async entries(store, prefix = '') {
    const os = this.#db.transaction(store).objectStore(store);
    const range = prefix ? IDBKeyRange.bound(prefix, prefix + '￿') : undefined;
    const [keys, blobs] = await Promise.all([done(os.getAllKeys(range)), done(os.getAll(range))]);
    return keys.map((k, i) => [k, this.#dec(store, k, blobs[i])]);
  }

  /** Apply several writes atomically. Each op is { store, key, value } or { store, key, del: true } or { store, prefix, del: true }. */
  async tx(ops) {
    if (!ops.length) return;
    // Deleting a message always deletes its file chunks (kept under `<message key>:<chunk>`), whatever the reason.
    ops = [...ops, ...ops.filter((o) => o.store === 'messages' && o.del).map((o) => ({ store: 'files', del: true, prefix: o.prefix !== undefined ? o.prefix : o.key + ':' }))];
    const names = [...new Set(ops.map((o) => o.store))];
    const tx = this.#db.transaction(names, 'readwrite');
    for (const o of ops) {
      const os = tx.objectStore(o.store);
      if (o.del && o.prefix !== undefined) os.delete(IDBKeyRange.bound(o.prefix, o.prefix + '￿'));
      else if (o.del) os.delete(o.key);
      else if (o.raw) os.put(o.value, o.key);
      else os.put(this.#enc(o.store, o.key, o.value), o.key);
    }
    await txDone(tx);
  }

  put(store, key, value) { return this.tx([{ store, key, value }]); }

  /** File chunks are already encrypted under their own file key, so they are stored as they are. */
  putRaw(store, key, bytes) { return this.tx([{ store, key, value: bytes, raw: true }]); }
  getRaw(store, key) { return done(this.#db.transaction(store).objectStore(store).get(key)); }
  del(store, key) { return this.tx([{ store, key, del: true }]); }
}
