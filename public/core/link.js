// Linking a second device of your own (docs/SYNC.md, L rules).
//
// The NEW device shows a link code (QR). The EXISTING device scans it and runs the ordinary pairing
// handshake against a throwaway identity on the new device. Both then show the same 6-digit code,
// derived from the handshake, and nothing secret is sent until the person confirms on the existing
// device that the codes match. Then the existing device sends a link package: exactly what an
// encrypted backup holds (identity, profile, settings, contacts without sessions, groups, notes,
// history), sealed under a one-off key as file chunks in the new device's mailbox. The key travels
// in a ratchet message. The new device accepts the package only if its identity is the one that
// answered the handshake.

import * as C from './crypto.js';
import * as F from './files.js';
import { MailboxConnection, postMessage, fetchBundle, blobPut, blobGet } from './transport.js';
import { b64u, unb64u, concat, pack, unpack, randomBytes, equal, utf8 } from './bytes.js';
import { backupContents, readForBackup, restoreOps } from './backup.js';
import { Store } from './store.js';
import { sha256 } from '../vendor/noble.js';

export const FREE_DEVICES = 2;
export const PRO_DEVICES = 5;
export const MAX_DEVICES = PRO_DEVICES;     // every app refuses more than this, whatever it is told
export const MAX_DEVICE_NAME = 40;
const LINK_TTL = 15 * 60e3;               // a link code is only good for a short while
const ID_RE = /^[A-Za-z0-9_-]{22}$/;

/** How many devices this person may have, counting the one in hand. */
export const deviceLimit = (pro) => (pro ? PRO_DEVICES : FREE_DEVICES);

export function encodeLink(relayOrigin, sid, tok, bundleKey) {
  return `${relayOrigin}/#l=${b64u(concat(Uint8Array.of(1), sid, tok, bundleKey))}`;
}

/** A link code shown by a new device. Throws a readable error for anything else. */
export function parseLink(link) {
  let url;
  try { url = new URL(String(link).trim()); } catch { throw new Error('That is not a Deadrop link code.'); }
  const m = /^#l=([A-Za-z0-9_-]+)$/.exec(url.hash);
  if (/^#i=/.test(url.hash)) throw new Error('That is an invite for a new contact, not a link code. On the new device, choose “Link to my other device”.');
  if (!m || (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1')) throw new Error('That is not a Deadrop link code.');
  const raw = unb64u(m[1]);
  if (raw.length !== 65 || raw[0] !== 1) throw new Error('This link code is from a newer version of Deadrop. Update this device first.');
  return { relay: url.origin, sid: raw.slice(1, 17), tok: raw.slice(17, 33), bundleKey: raw.slice(33, 65) };
}

export const isLinkCode = (text) => /#l=[A-Za-z0-9_-]+$/.test(String(text || '').trim());

/** The 6 digits both screens show. Bound to both keys and the whole handshake prefix. */
export function linkCode(ikExisting, ikNew, prefix) {
  const h = sha256(concat(utf8('deadrop-link-code-v1'), ikExisting, ikNew, prefix));
  const n = ((h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3]) >>> 0;
  return String(n % 1e6).padStart(6, '0');
}

const cleanName = (s) => (typeof s === 'string' ? s.trim().slice(0, MAX_DEVICE_NAME) : '');

/** A guess at a name for this device, shown in the device list. People can rename it. */
export function defaultDeviceName() {
  const ua = typeof navigator === 'object' ? navigator.userAgent || '' : '';
  if (/iPad/.test(ua)) return 'iPad';
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/Android/.test(ua)) return 'Android';
  if (/Macintosh/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows';
  return 'This device';
}

// ---------- the existing device ----------

/**
 * Scan a link code. Resolves to { code, confirm(), cancel() } once the handshake is on its way.
 * `existing` = { identity, mailbox, profile, store, grant(tok), devices } from the unlocked Messenger.
 * confirm() sends the link package and resolves to the device record to keep.
 */
export async function linkFromExisting(existing, text, { onProgress } = {}) {
  const invite = parseLink(text);
  const bundle = await fetchBundle(invite.relay, b64u(invite.sid), b64u(invite.tok));
  let init;
  try { init = C.initiate(existing.identity, invite, bundle); } catch { throw new Error('This link code is damaged. Show a new one on the other device.'); }
  if (equal(init.theirIk, existing.identity.pub)) throw new Error('That device is already linked to you.');
  const myTok = b64u(randomBytes(16));
  await existing.grant(myTok);
  const did = b64u(existing.mailbox.did);
  const hello = { t: 'link-hello', relay: existing.mailbox.relay, sid: b64u(existing.mailbox.sid), tok: myTok, did, name: cleanName(existing.deviceName) };
  const first = C.ratchetEncrypt(init.state, pack(hello));
  let ratchet = first.state;
  const peer = { relay: invite.relay, sid: b64u(invite.sid), tok: b64u(invite.tok) };
  const status = await postMessage(peer.relay, peer.sid, peer.tok, concat(Uint8Array.of(C.TYPE_HANDSHAKE), init.prefix, first.wire));
  if (status !== 202 && status !== 200) throw new Error('Could not reach the other device. Check both are online and try again.');
  const code = linkCode(existing.identity.pub, init.theirIk, init.prefix);
  let done = false;
  return {
    code,
    myTok,
    cancel() { done = true; existing.revoke?.(myTok); },
    /** Only after the person said the two codes match. */
    async confirm({ history = true } = {}) {
      if (done) throw new Error('This link was cancelled.');
      done = true;
      const src = await readForBackup(existing.store);
      if (!history) src.messages = [];
      // Which contacts understand linked devices travels beside the backup contents, which leave it out.
      const md = src.contacts.filter((c) => c.md === 1).map((c) => b64u(c.ik));
      const sn = src.contacts.filter((c) => c.sn === 1).map((c) => b64u(c.ik));   // shared notes (docs/SHARED-NOTES.md)
      const plain = pack({ v: 1, contents: backupContents(src), md, sn });
      if (plain.length > F.MAX_FILE) throw new Error('There is too much history to copy. Link again with “Copy chat history” off.');
      const copy = F.newCopy();
      const n = F.chunkCount(plain.length);
      for (let i = 0; i < n; i++) {
        const r = await blobPut(peer.relay, peer.sid, peer.tok, copy.id, i, F.sealChunk(copy.key, copy.id, i, n, F.plainChunk(plain, i)));
        if (r.status !== 200 && r.status !== 201 && r.status !== 202 && r.status !== 204) throw new Error('The relay would not take the transfer. Try again later.');
        onProgress?.(i + 1, n);
      }
      const msg = C.ratchetEncrypt(ratchet, pack({ t: 'link-pkg', id: copy.id, key: copy.key, n, size: plain.length }));
      ratchet = msg.state;
      const s2 = await postMessage(peer.relay, peer.sid, peer.tok, concat(Uint8Array.of(C.TYPE_MESSAGE), msg.wire));
      if (s2 !== 202 && s2 !== 200) throw new Error('Could not reach the other device. Try again.');
      return { did: null, name: '', peer, myTok, ratchet, linkedAt: Date.now(), pending: true };
    },
  };
}

// ---------- the new device ----------

/**
 * Show a link code on a device with no Deadrop data yet. Events go to `on`:
 *   on.code(code)         the 6 digits to compare, once the existing device has scanned
 *   on.progress(i, n)     the transfer
 *   on.ready(contents)    the package arrived and checked out; call finish(passphrase)
 *   on.error(message)
 */
export class NewDeviceLink {
  #conn; #record; #id; #sid; #token; #tok; #relay; #session = null; #contents = null; #md = new Set(); #sn = new Set(); #timer; #busy = Promise.resolve();
  link = '';

  constructor(relay, on) {
    this.#relay = relay;
    this.on = on;
  }

  async start() {
    this.#id = C.genIdentity();
    this.#sid = randomBytes(16);
    this.#token = randomBytes(32);
    this.#tok = randomBytes(16);
    const { record, bundle } = C.createInvite(this.#id, this.#sid, this.#tok);
    this.#record = record;
    this.#conn = new MailboxConnection({
      relay: this.#relay, sid: b64u(this.#sid), token: this.#token,
      onMessage: (m) => (this.#busy = this.#busy.then(() => this.#receive(m)).catch(() => {})),
      onState: () => {},
    });
    await this.#conn.request({ t: 'grant', tok: b64u(this.#tok), bundle: b64u(bundle) });
    this.link = encodeLink(this.#relay, this.#sid, this.#tok, record.bundleKey);
    this.#timer = setTimeout(() => this.on.error?.('The link code expired. Start again.'), LINK_TTL);
    return this.link;
  }

  async #receive({ k, d }) {
    if (k !== b64u(this.#tok)) return;
    const bytes = unb64u(d);
    const body = bytes.subarray(1);
    if (bytes[0] === C.TYPE_HANDSHAKE) {
      if (this.#session) return;                    // one existing device per link code
      let r, hello;
      try {
        r = C.respond(this.#id, this.#record, this.#sid, body);
        const first = C.ratchetDecrypt(r.state, r.rest);
        hello = unpack(first.plaintext);
        if (hello?.t !== 'link-hello' || !ID_RE.test(hello.sid) || !ID_RE.test(hello.tok) || !ID_RE.test(hello.did)) throw new Error('bad');
        if (new URL(hello.relay).origin !== hello.relay) throw new Error('bad');
        this.#session = { ik: r.theirIk, ratchet: first.state, hello };
      } catch { return; }
      this.#conn.request({ t: 'unbundle', tok: b64u(this.#tok) }).catch(() => {});
      this.on.code?.(linkCode(r.theirIk, this.#id.pub, body.subarray(0, 32 + 1088 + 48)));
      return;
    }
    if (bytes[0] !== C.TYPE_MESSAGE || !this.#session || this.#contents) return;
    let p;
    try {
      const out = C.ratchetDecrypt(this.#session.ratchet, body);
      this.#session.ratchet = out.state;
      p = unpack(out.plaintext);
    } catch { return; }
    if (p?.t !== 'link-pkg') return;
    try {
      this.#contents = await this.#fetchPackage(p);
      clearTimeout(this.#timer);
      this.on.ready?.(this.#contents);
    } catch (ex) {
      this.on.error?.(ex.message || 'The transfer failed. Start again.');
    }
  }

  async #fetchPackage(p) {
    if (!ID_RE.test(p.id) || !(p.key instanceof Uint8Array) || p.key.length !== 32 || !Number.isInteger(p.n) || !Number.isInteger(p.size)
      || p.size < 1 || p.size > F.MAX_FILE || p.n !== F.chunkCount(p.size)) throw new Error('The transfer was damaged. Start again.');
    const parts = [];
    for (let i = 0; i < p.n; i++) {
      const sealed = await blobGet(this.#relay, b64u(this.#sid), p.id, i);
      if (!sealed) throw new Error('The transfer did not arrive. Start again.');
      parts.push(F.openChunk(p.key, p.id, i, p.n, sealed));
      this.on.progress?.(i + 1, p.n);
    }
    this.#conn.request({ t: 'blob-del', id: p.id }).catch(() => {});
    const pkg = unpack(concat(...parts).subarray(0, p.size));
    if (pkg?.v !== 1) throw new Error('This device needs a newer version of Deadrop to link.');
    const contents = backupContents(pkg.contents, pkg.contents?.exportedAt);
    // The package must belong to the identity that answered the handshake: only it could have sent it.
    if (!equal(contents.identity.pub, this.#session.ik)) throw new Error('The transfer did not match the device that scanned the code. Start again.');
    this.#md = new Set(Array.isArray(pkg.md) ? pkg.md.filter((x) => typeof x === 'string').slice(0, 10000) : []);
    this.#sn = new Set(Array.isArray(pkg.sn) ? pkg.sn.filter((x) => typeof x === 'string').slice(0, 10000) : []);
    return contents;
  }

  /** A contact with what its app can do, as the linking device knew it (md: linked devices, sn: shared notes). */
  #caps(c) {
    const ik = b64u(c.ik), out = { ...c };
    if (this.#md.has(ik)) out.md = 1;
    if (this.#sn.has(ik)) out.sn = 1;
    return out;
  }

  /** Make this device's vault from the package. Resolves to the unlocked Store. */
  async finish(passphrase, deviceName) {
    if (!this.#contents) throw new Error('Nothing has arrived yet.');
    const h = this.#session.hello;
    const did = randomBytes(16);
    const name = cleanName(deviceName) || defaultDeviceName();
    // Tell the existing device who we are, sealed now so the ratchet we store is the one after it.
    const done = C.ratchetEncrypt(this.#session.ratchet, pack({ t: 'link-done', did: b64u(did), name }));
    const ops = restoreOps(this.#contents, this.#relay).map((op) => (op.store === 'kv' && op.key === 'mailbox'
      ? { ...op, value: { relay: this.#relay, sid: this.#sid, token: this.#token, did, name } }
      : op.store === 'contacts' ? { ...op, value: this.#caps(op.value) } : op));
    const peer = { relay: h.relay, sid: h.sid, tok: h.tok };
    ops.push({ store: 'kv', key: 'devices', value: [{
      did: h.did, name: cleanName(h.name), peer, myTok: b64u(this.#tok), ratchet: done.state, linkedAt: Date.now(),
    }] });
    const store = await Store.restore(passphrase, ops);
    this.close();
    await postMessage(peer.relay, peer.sid, peer.tok, concat(Uint8Array.of(C.TYPE_MESSAGE), done.wire));
    return store;
  }

  close() {
    clearTimeout(this.#timer);
    this.#conn?.close();
  }
}
