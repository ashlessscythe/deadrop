// The messaging engine: identity, contacts, pairing, sending, receiving. No DOM beyond events.
//
// Everything that touches ratchet state runs under one lock and is written to storage in a single
// transaction before anything leaves the device or is acknowledged to the relay.

import * as C from './crypto.js';
import { Store } from './store.js';
import { topUpOps, DECOY_RELAY } from './decoy.js';
import { MailboxConnection, postMessage, fetchBundle, blobPut, blobGet } from './transport.js';
import * as F from './files.js';
import { b64u, unb64u, concat, pack, unpack, randomBytes, equal } from './bytes.js';
import { isMuted, validMute } from './mute.js';
import * as G from './groups.js';
import { readLinks, threadOf, threadMembers } from './threads.js';
import { backupNote, wireNote } from './notes.js';
import { linkFromExisting, deviceLimit, defaultDeviceName, MAX_DEVICES, MAX_DEVICE_NAME } from './link.js';

/** What to tell the sender when the relay will not take a file chunk. */
function fileRefusal(status, why) {
  if (status === 0) return 'Could not reach the relay. Check your connection and try again.';
  if (status === 429) return 'Too many files at once. Wait a minute and try again.';
  if (status === 507 && why === 'relay-full') return 'The relay is out of room for files right now. Try again later.';
  if (status === 507 && why === 'sender-full') return 'You have sent them a lot of files they have not downloaded yet. Try again once they have.';
  if (status === 507) return 'Their mailbox is full of files they have not downloaded yet. Try again later.';
  return 'They can no longer receive files from you.';
}

const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const INVITE_TTL = 86400e3;           // an unused invite code stops working after a day
const INVITE_SHOW_MIN = 2 * 3600e3;  // a code is shown again only while it has at least this long left
const MAX_BODY = 8000;
const MAX_NAME = 48;
const MAX_GROUPS = 200;
const MAX_INTROS = 64;              // most introduction invites waiting at once
const INTRO_RETRY = 86400e3;        // offer a fresh introduction if one is still unanswered after a day
const INTRO_REPLACE = 60e3;         // an unconfirmed introduced session may be replaced after this long
// Payloads the recipient should not be notified about: the relay is asked to deliver them without a push.
const QUIET = new Set(['rcpt']);
export const TTL_CHOICES = [0, 300, 3600, 86400, 604800];
export const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];

const newId = () => b64u(randomBytes(16));
const clean = (s, max) => (typeof s === 'string' ? s.slice(0, max) : '');
const STATUS_RANK = { queued: 0, failed: 0, sent: 1, delivered: 2, read: 3 };

class IntroMismatch extends Error {}
const INTRO_WARNING = 'A group introduction did not match the person it was for, so it was ignored. Tell the person who runs the group.';

function validLink(link) {
  if (typeof link !== 'string' || link.length > 400) return false;
  try { C.parseInvite(link); return true; } catch { return false; }
}

export function ttlLabel(ttl) {
  return { 0: 'Off', 300: '5 minutes', 3600: '1 hour', 86400: '1 day', 604800: '1 week' }[ttl] || 'Off';
}

export class Messenger extends EventTarget {
  #store; #conn; #lock = Promise.resolve(); #flushing = false; #flushTimer = null; #sweepTimer = null;
  #ownDevices = []; #devByTok = new Map();
  #muting = Promise.resolve();
  #receipts = new Map(); #receiptTimer = null; #seq = 0; #dead = false; #flushAgain = false; #byTok = new Map(); #devTok = new Map(); #expiries = []; #intros = {};
  contacts = new Map(); invites = new Map();
  groups = new Map();  // gid -> group record (see docs/SPEC.md, G1). Its conversation id is 'g_' + gid.
  identity = null; profile = null; mailbox = null; settings = null;
  activeThread = null; // { root, peer } of the thread the UI has open in activeChat, so its new messages count as read
  activeChat = null;   // conversation id the UI is showing, so new messages there do not count as unread

  static exists() { return Store.exists(); }

  static async create(passphrase, name, relay) {
    const store = await Store.create(passphrase);
    await store.tx([
      { store: 'kv', key: 'identity', value: C.genIdentity() },
      { store: 'kv', key: 'profile', value: { name: clean(name, MAX_NAME) } },
      { store: 'kv', key: 'mailbox', value: { relay, sid: randomBytes(16), token: randomBytes(32), did: randomBytes(16) } },
      { store: 'kv', key: 'settings', value: { readReceipts: true, notify: false } },
    ]);
    return new Messenger().#start(store);
  }

  static async unlock(passphrase) {
    return new Messenger().#start(await Store.unlock(passphrase));
  }

  /** Start from a Store that something else unlocked (for example a passkey). */
  static fromStore(store) { return new Messenger().#start(store); }

  /** The unlocked Store, for features that keep their own records (use the 'kv' store with a namespaced key). */
  get store() { return this.#store; }

  /** Send an owner request to our mailbox on the relay. Rejects when offline. */
  relayRequest(obj, timeout) { return this.#conn.request(obj, timeout); }

  async #start(store) {
    this.#store = store;
    if (store.decoy) await store.tx(await topUpOps((s, k) => store.get(s, k))).catch(() => {});   // the decoy keeps up with time (docs/SPEC.md, D4)
    else store.tidyDecoys().catch(() => {});   // a decoy database a blocked delete left behind (D2)
    [this.identity, this.profile, this.mailbox, this.settings] = await Promise.all(['identity', 'profile', 'mailbox', 'settings'].map((k) => store.get('kv', k)));
    this.#expiries = (await store.get('kv', 'expiries')) || [];
    this.#intros = (await store.get('kv', 'intros')) || {};
    this.#ownDevices = (await store.get('kv', 'devices')) || [];
    for (const d of this.#ownDevices) this.#devByTok.set(d.myTok, d);
    if (!this.mailbox.did) {   // vaults made before 1.4: give this device its id (docs/SYNC.md)
      this.mailbox.did = randomBytes(16);
      await store.put('kv', 'mailbox', this.mailbox);
    }
    for (const [, c] of await store.entries('contacts')) { this.contacts.set(c.id, c); if (c.myTok) this.#byTok.set(c.myTok, c); for (const d of c.devs || []) this.#devTok.set(d.myTok, { contact: c, dev: d }); }
    for (const [, i] of await store.entries('invites')) this.invites.set(b64u(i.tok), i);
    for (const [, g] of await store.entries('kv', 'group:')) if (G.isGid(g?.gid) && Array.isArray(g.members)) this.groups.set(g.gid, g);
    this.#conn = new MailboxConnection({
      relay: this.mailbox.relay, sid: b64u(this.mailbox.sid), token: this.mailbox.token,
      onMessage: (m) => this.#locked(() => this.#receive(m)),
      onState: (s) => { this.#emit('connection', { state: s }); if (s === 'online') { this.#flush(); this.syncMutes(); this.#after(() => this.#introduce()); this.#after(() => this.#announceDevices()); } },
    });
    addEventListener('online', this.#flushNow);
    this.#sweepTimer = setInterval(() => this.#sweep(), 15000);
    this.#sweep();
    this.#flush();
    return this;
  }

  get connection() { return this.#conn.state; }

  lock() {
    clearInterval(this.#sweepTimer); clearTimeout(this.#flushTimer); clearTimeout(this.#receiptTimer);
    removeEventListener('online', this.#flushNow);
    this.#dead = true;
    this.#conn.close();
    this.#store.close();
    this.contacts.clear(); this.invites.clear(); this.groups.clear(); this.identity = null;
  }

  async wipe() {
    try { await this.#conn.request({ t: 'destroy' }, 4000); } catch { /* the relay erases idle mailboxes on its own */ }
    this.lock();
    await Store.wipe();
  }

  changePassphrase(current, next) { return this.#store.changePassphrase(current, next); }

  #emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  #locked(fn) {
    const run = this.#lock.then(fn, fn);
    this.#lock = run.catch(() => {});
    return run;
  }

  /** Run something under the lock once the current work is done. For follow-ups that need the network. */
  #after(fn) {
    setTimeout(() => { if (!this.#dead) this.#locked(fn).catch(() => {}); }, 0);
  }

  #me() { return b64u(this.identity.pub); }

  #ikMap() {
    const map = new Map();
    for (const c of this.contacts.values()) map.set(b64u(c.ik), c);
    return map;
  }

  /** A contact or a group, by conversation id. */
  #conv(cid) { return G.isGroupId(cid) ? this.groups.get(cid.slice(2)) : this.contacts.get(cid); }
  conversation(cid) { return this.#conv(cid); }

  #saveOp(conv) {
    return conv.gid ? { store: 'kv', key: 'group:' + conv.gid, value: conv } : { store: 'contacts', key: conv.id, value: conv };
  }

  // ---------- settings and profile ----------

  async setSettings(patch) {
    await this.setSettingsHere(patch);
    if ('readReceipts' in patch) await this.#locked(() => this.#syncOut({ t: 'prefs', readReceipts: !!patch.readReceipts }));
  }

  /** Change settings on this device only. */
  async setSettingsHere(patch) {
    Object.assign(this.settings, patch);
    await this.#store.put('kv', 'settings', this.settings);
    this.#emit('settings', {});
  }

  /** The theme is a device preference (it applies before unlock); tell our other devices when it changes. */
  syncTheme(theme) {
    if (!this.#ownDevices.length || typeof theme !== 'string') return Promise.resolve();
    return this.#locked(() => this.#syncOut({ t: 'prefs', theme: theme.slice(0, 24) }));
  }

  setName(name) {
    return this.#locked(async () => {
      this.profile.name = clean(name.trim(), MAX_NAME);
      await this.#store.put('kv', 'profile', this.profile);
      for (const c of this.contacts.values()) if (c.ratchet) await this.#send(c, this.#profileMsg());
    });
  }

  /**
   * Our profile message. `md: 1` says this app understands linked devices (docs/SYNC.md): only
   * contacts that sent it may ever be told about another device of ours, because older apps treat
   * a second session from the same identity key as a replacement.
   */
  #profileMsg() { return { t: 'profile', name: this.profile.name, md: 1, sn: 1, did: b64u(this.mailbox.did) }; }

  /** Once per vault, tell every contact that this app understands linked devices and shared notes. Caller holds the lock. */
  async #announceDevices() {
    if (this.settings.md && this.settings.sn) return;
    for (const c of this.contacts.values()) {
      if (!c.ratchet) continue;
      try { await this.#send(c, this.#profileMsg()); } catch { /* reconnect needed: they hear it on the next pairing */ }
    }
    await this.setSettings({ md: 1, sn: 1 });
  }

  /** True once a contact's app has said it understands linked devices. */
  linksDevices(cid) { return this.contacts.get(cid)?.md === 1; }

  // ---------- linked devices (docs/SYNC.md) ----------

  /** This device first, then the others linked to it. Names and dates only. */
  get devices() {
    const me = { did: this.mailbox.did ? b64u(this.mailbox.did) : '', name: this.mailbox.name || defaultDeviceName(), self: true };
    return [me, ...this.#ownDevices.map((d) => ({ did: d.did || '', name: d.name || 'New device', linkedAt: d.linkedAt, pending: !!d.pending }))];
  }

  renameDevice(name) {
    return this.#locked(async () => {
      this.mailbox.name = clean(String(name).trim(), MAX_DEVICE_NAME);
      await this.#store.put('kv', 'mailbox', this.mailbox);
      this.#emit('devices', {});
    });
  }

  /**
   * Scan a link code shown by a new device. Resolves to { code, confirm(), cancel() }: show the code,
   * and call confirm() only once the person says it matches the one on the new device.
   */
  async linkDevice(text, { pro = false, onProgress } = {}) {
    const limit = Math.min(deviceLimit(pro), MAX_DEVICES);
    if (this.#ownDevices.length + 1 >= limit) {
      throw new Error(pro ? `You can link up to ${limit} devices. Remove one first.` : `Deadrop links ${limit} devices for free. Remove one first, or get Deadrop Pro for up to ${MAX_DEVICES}.`);
    }
    const link = await linkFromExisting({
      identity: this.identity, mailbox: this.mailbox, store: this.#store, deviceName: this.mailbox.name || defaultDeviceName(),
      grant: (tok) => this.#conn.request({ t: 'grant', tok }),
      revoke: (tok) => this.#conn.request({ t: 'revoke', tok }).catch(() => {}),
    }, text, { onProgress });
    return {
      code: link.code,
      cancel: link.cancel,
      // Under the lock, so the new device's first answer waits until its record is stored.
      confirm: (opts) => this.#locked(async () => {
        const record = await link.confirm(opts);
        this.#ownDevices.push(record);
        this.#devByTok.set(record.myTok, record);
        await this.#store.put('kv', 'devices', this.#ownDevices);
        this.#emit('devices', {});
      }),
    };
  }

  /**
   * Remove one of our other devices. It wipes itself if it is online; every contact that knows it
   * drops its sessions; our remaining devices forget it. Removing is always allowed (docs/SYNC.md, D5).
   */
  removeDevice(did) {
    return this.#locked(async () => {
      const dev = this.#ownDevices.find((d) => d.did === did || (!d.did && !did));
      if (!dev) throw new Error('That device is no longer linked.');
      await this.#removeDevice(dev);
    });
  }

  /** Caller holds the lock. */
  async #removeDevice(dev) {
    {
      await this.#toDevice(dev, { t: 'dev-removed' }).catch(() => {});
      this.#ownDevices = this.#ownDevices.filter((d) => d !== dev);
      this.#devByTok.delete(dev.myTok);
      await this.#store.put('kv', 'devices', this.#ownDevices);
      this.#conn.request({ t: 'revoke', tok: dev.myTok }).catch(() => {});
      if (dev.did) {
        for (const c of this.contacts.values()) {
          if (c.md !== 1) continue;
          for (const s of this.#sessions(c)) { try { await this.#sendTo(c, s, { t: 'dev-gone', did: dev.did }); } catch { /* that session cannot send */ } }
        }
        await this.#syncOut({ t: 'devices-gone', did: dev.did });
      }
      this.#emit('devices', { removed: dev.did });
    }
  }

  // ---------- Reset my safety number (docs/SYNC.md, K) ----------

  /**
   * A new identity key for a lost or stolen device that may still hold the old one. Every other
   * linked device is removed (link the ones you still have again). Contacts on 1.4 or later move to
   * the new key over their existing session and see that the safety number changed; contacts on older
   * apps keep the old one until you scan a new code with them. Resolves to { moved, rescan } counts.
   */
  resetIdentity() {
    return this.#locked(async () => {
      for (const dev of [...this.#ownDevices]) await this.#removeDevice(dev);
      const oldIk = this.#me();
      this.identity = C.genIdentity();
      const newIk = this.#me();
      const ops = [{ store: 'kv', key: 'identity', value: this.identity }];
      for (const g of this.groups.values()) if (this.#swapIk(g, oldIk, newIk)) ops.push(this.#saveOp(g));
      let moved = 0, rescan = 0;
      const notes = [];
      for (const c of this.contacts.values()) {
        c.verified = false;
        const note = this.#sysMsg('Your safety number changed because you reset it. Compare it again to verify.');
        notes.push([c.id, note]);
        ops.push({ store: 'contacts', key: c.id, value: c }, { store: 'messages', key: c.id + ':' + note.id, value: note });
      }
      await this.#store.tx(ops);
      for (const c of this.contacts.values()) {
        if (!c.ratchet) continue;
        if (c.md !== 1) { rescan++; continue; }
        for (const sess of this.#sessions(c)) {
          try {
            const record = await this.#mint({ rekey: { ik: b64u(c.ik), via: sess.myTok } });
            const key = b64u(record.tok);
            await this.#sendTo(c, sess, { t: 'rekey', link: this.#inviteLink(record) }, [{ store: 'invites', key, value: record }]);
            this.invites.set(key, record);
          } catch { /* offline: they keep the old key until you reset again or scan a new code */ }
        }
        moved++;
      }
      for (const [cid, msg] of notes) this.#emit('message', { cid, msg });
      this.#emit('contacts', {});
      return { moved, rescan };
    });
  }

  /** Replace one identity key with another in a group's roster. True if anything changed. */
  #swapIk(group, from, to) {
    let changed = false;
    for (const m of group.members) if (m.ik === from) { m.ik = to; changed = true; }
    if (group.admin === from) { group.admin = to; changed = true; }
    if (Array.isArray(group.skip)) group.skip = group.skip.map((x) => (x === from ? to : x));
    return changed;
  }

  /** A contact reset their safety number: answer their invite, which carries their new key, over the session it came on. */
  async #acceptRekey(contact, session, link) {
    let invite, init;
    try {
      invite = C.parseInvite(link);
      init = C.initiate(this.identity, invite, await fetchBundle(invite.relay, b64u(invite.sid), b64u(invite.tok)));
    } catch { return; }
    if (equal(init.theirIk, this.identity.pub) || [...this.contacts.values()].some((c) => c !== contact && equal(c.ik, init.theirIk))) return;
    const myTok = newId();
    await this.#conn.request({ t: 'grant', tok: myTok });
    const hello = { t: 'hello', relay: this.mailbox.relay, sid: b64u(this.mailbox.sid), tok: myTok, name: this.profile.name, md: 1, sn: 1, did: b64u(this.mailbox.did) };
    const first = C.ratchetEncrypt(init.state, pack(hello));
    const oldTok = session.myTok, oldIk = b64u(contact.ik), newIk = b64u(init.theirIk);
    const peer = { relay: invite.relay, sid: b64u(invite.sid), tok: b64u(invite.tok) };
    if (session === contact) { this.#byTok.delete(oldTok); this.#byTok.set(myTok, contact); }
    else { this.#devTok.delete(oldTok); this.#devTok.set(myTok, { contact, dev: session }); }
    Object.assign(session, { peer, myTok, ratchet: first.state });
    contact.ik = init.theirIk;
    contact.verified = false;
    const who = contact.alias || contact.name || 'Your contact';
    const note = this.#sysMsg(`${who}'s safety number changed. Compare it again to verify.`);
    const ops = [
      { store: 'contacts', key: contact.id, value: contact },
      { store: 'messages', key: contact.id + ':' + note.id, value: note },
      this.#outboxOp({ id: contact.id, peer }, concat(Uint8Array.of(C.TYPE_HANDSHAKE), init.prefix, first.wire)),
    ];
    for (const g of this.groups.values()) if (this.#swapIk(g, oldIk, newIk)) ops.push(this.#saveOp(g));
    await this.#store.tx(ops);
    this.#conn.request({ t: 'revoke', tok: oldTok }).catch(() => {});
    this.syncMutes();
    this.#flush();
    this.#emit('message', { cid: contact.id, msg: note });
    this.#emit('contacts', {});
  }

  /** A contact removed one of their devices: drop our session with it. Caller holds the lock. */
  async #dropSession(contact, did) {
    if (!ID_RE.test(did)) return;
    const gone = [];
    if (contact.did === did && contact.ratchet) {
      gone.push(contact.myTok);
      this.#byTok.delete(contact.myTok);
      const next = (contact.devs || []).shift();
      if (next) {
        // Their next device becomes the session the chat runs on.
        this.#devTok.delete(next.myTok);
        Object.assign(contact, { peer: next.peer, myTok: next.myTok, ratchet: next.ratchet, did: next.did });
        if (!next.did) delete contact.did;
        this.#byTok.set(contact.myTok, contact);
      } else {
        delete contact.ratchet; delete contact.peer; delete contact.myTok; delete contact.did;
      }
    }
    for (const d of (contact.devs || []).filter((x) => x.did === did)) { gone.push(d.myTok); this.#devTok.delete(d.myTok); }
    contact.devs = (contact.devs || []).filter((x) => x.did !== did);
    await this.#store.put('contacts', contact.id, contact);
    for (const tok of gone) if (tok) this.#conn.request({ t: 'revoke', tok }).catch(() => {});
    if (gone.length) this.#emit('contacts', {});
  }

  /** A message from one of our own devices. Caller holds the lock. */
  async #fromDevice(device, body) {
    const { state, plaintext } = C.ratchetDecrypt(device.ratchet, body);
    device.ratchet = state;
    const p = unpack(plaintext);
    await this.#store.put('kv', 'devices', this.#ownDevices);
    if (p?.t === 'link-done' && device.pending && ID_RE.test(p.did)) {
      device.did = p.did;
      device.name = clean(p.name, MAX_DEVICE_NAME);
      delete device.pending;
      await this.#store.put('kv', 'devices', this.#ownDevices);
      this.#emit('devices', { linked: p.did });
      await this.#introduceDevice(p.did);
    } else if (p?.t === 'dev-inv' && typeof p.ik === 'string' && typeof p.link === 'string') {
      // An invite from a contact for this device, passed on by the device that knows them.
      if (!this.#ikMap().has(p.ik)) return;
      await this.#accept(p.link, { ik: p.ik }, true).catch(() => {});   // inline, so a closed app gets the message again
    } else if (p?.t === 'dev-removed') {
      this.#emit('device-removed', {});   // the app wipes this device
    } else if (p?.t === 'devices-gone' && typeof p.did === 'string') {
      const gone = this.#ownDevices.find((d) => d.did === p.did);
      if (gone && gone !== device) {
        this.#ownDevices = this.#ownDevices.filter((d) => d !== gone);
        this.#devByTok.delete(gone.myTok);
        await this.#store.put('kv', 'devices', this.#ownDevices);
        this.#conn.request({ t: 'revoke', tok: gone.myTok }).catch(() => {});
        this.#emit('devices', { removed: p.did });
      }
    } else if (p?.t === 'sent') await this.#applySent(p);
    else if (p?.t === 'seen') await this.#applySeen(p);
    else if (p?.t === 'pin' && Number.isSafeInteger(p.pin) && p.pin >= 0) {
      const conv = typeof p.g === 'string' ? this.groups.get(p.g) : typeof p.c === 'string' ? this.#ikMap().get(p.c) : null;
      if (conv && (conv.pin || 0) !== p.pin) await this.#applyPin(conv, p.pin);
    }
    else if (p?.t === 'mute' && validMute(p.until)) {   // a muted chat (O11)
      const conv = typeof p.g === 'string' ? this.groups.get(p.g) : typeof p.c === 'string' ? this.#ikMap().get(p.c) : null;
      if (conv && (conv.mute || 0) !== p.until) await this.#applyMute(conv, p.until);
    }
    else if (p?.t === 'mpin' && ID_RE.test(p.id) && Number.isSafeInteger(p.pin) && p.pin >= 0) {   // a pinned message (O10)
      const conv = typeof p.g === 'string' ? this.groups.get(p.g) : typeof p.c === 'string' ? this.#ikMap().get(p.c) : null;
      const cid = conv && (conv.gid ? 'g_' + conv.gid : conv.id);
      const msg = cid && await this.#msg(cid, p.id);
      if (msg && msg.from !== 'sys' && (msg.pin || 0) !== p.pin) await this.#applyMsgPin(cid, msg, p.pin);
    }
    else if (p?.t === 'contact') await this.#applyContact(p);
    else if (p?.t === 'group') await this.#applyGroup(p);
    else if (p?.t === 'blob-got' && device.did) await this.#blobGot(p.id, device.did);
    else if (p?.t === 'prefs') {
      if (typeof p.readReceipts === 'boolean' && p.readReceipts !== this.settings.readReceipts) await this.setSettingsHere({ readReceipts: p.readReceipts });
      if (typeof p.theme === 'string') this.#emit('prefs', { theme: p.theme });
    }
    else if (p?.t === 'snote' && p.chat && typeof p.chat === 'object') {
      const cid = this.cidOfChat(p.chat);
      if (cid) this.#emit('shared-note', { cid, chat: p.chat, from: this.#me(), own: true, n: p.n, del: p.del });
    }
    else if (p?.t === 'note') this.#emit('note-sync', { note: p.n, removed: typeof p.del === 'string' ? p.del : null });
    else if (p?.t === 'nfolders' && p.f && typeof p.f === 'object') this.#emit('note-folders', { folders: p.f });
    else if (p?.t === 'nfile' && ID_RE.test(p.note) && ID_RE.test(p.f?.id) && ID_RE.test(p.c?.id) && p.c.key instanceof Uint8Array && p.c.key.length === 32
      && Number.isInteger(p.f.size) && p.f.size > 0 && p.f.size <= F.MAX_FILE && p.c.n === F.chunkCount(p.f.size)) {
      this.#emit('note-file', { note: p.note, f: p.f, c: { id: p.c.id, key: p.c.key, n: p.c.n } });
    }
    else if (p?.t === 'nfile-want' && ID_RE.test(p.note) && ID_RE.test(p.f) && device.did) this.#emit('note-file-want', { note: p.note, f: p.f, did: device.did });
  }

  /** Queue a payload to one of our own devices. Caller holds the lock. */
  async #toDevice(device, payload) {
    if (!device?.ratchet || device.pending) return;
    const { state, wire } = C.ratchetEncrypt(device.ratchet, pack(payload));
    device.ratchet = state;
    await this.#store.tx([
      { store: 'kv', key: 'devices', value: this.#ownDevices },
      this.#outboxOp({ id: 'dev:' + device.did, peer: device.peer }, concat(Uint8Array.of(C.TYPE_MESSAGE), wire)),
    ]);
    this.#flush();
  }

  /**
   * A new device of ours just linked: ask every device of every contact whose app understands
   * linked devices (md: 1) for an invite for it. Older apps are never asked (docs/SYNC.md, D1).
   */
  async #introduceDevice(did) {
    for (const c of this.contacts.values()) {
      if (c.md !== 1) continue;
      for (const s of this.#sessions(c)) {
        try { await this.#sendTo(c, s, { t: 'dev-req', did }); } catch { /* that session cannot send: it asks again on the next link */ }
      }
    }
  }

  /** Ask a contact (md: 1) for invites for each of our other devices. Duplicates are refused on their side by device id. */
  async #introduceDevicesTo(contact) {
    if (contact.md !== 1 || !this.contacts.has(contact.id)) return;
    for (const d of this.#ownDevices) {
      if (d.pending || !d.did) continue;
      for (const s of this.#sessions(contact)) {
        try { await this.#sendTo(contact, s, { t: 'dev-req', did: d.did }); } catch { /* asks again next time */ }
      }
    }
  }

  /** The same payload to each of our other devices. Caller holds the lock. */
  async #syncOut(payload) {
    for (const d of this.#ownDevices) { try { await this.#toDevice(d, payload); } catch { /* that device catches up on the next change */ } }
  }

  /** Tell our other devices about a contact paired here (they get their own sessions through dev-req). */
  #syncContact(contact) {
    return this.#syncOut({ t: 'contact', ik: b64u(contact.ik), name: contact.name || '', md: contact.md === 1 ? 1 : 0, sn: contact.sn === 1 ? 1 : 0 });
  }

  /** Something we did in a chat, copied to our other devices so it shows there as ours. */
  #syncSent(conv, payload, pr) {
    if (!this.#ownDevices.length || !['msg', 'edit', 'del', 'react', 'ttl'].includes(payload.t)) return;
    const out = { t: 'sent', p: payload };
    if (conv.gid) out.g = conv.gid; else out.c = b64u(conv.ik);
    if (pr) out.pr = pr;
    return this.#syncOut(out);
  }

  /** Note and list changes from this device (ui passes them in). */
  syncNote(note, removedId) {
    if (!this.#ownDevices.length) return Promise.resolve();
    return this.#locked(() => this.#syncOut(removedId ? { t: 'note', del: removedId } : { t: 'note', n: backupNote(note) }));
  }

  /** The folders of private notes, whole, to our other devices (docs/SYNC.md, O8). */
  syncFolders(record) {
    if (!this.#ownDevices.length) return Promise.resolve();
    return this.#locked(() => this.#syncOut({ t: 'nfolders', f: record }));
  }

  /** True when this device has other devices linked to it. */
  get hasLinkedDevices() { return this.#ownDevices.some((d) => d.did && !d.pending); }

  /**
   * Copy a file kept with a private note to our other devices (all of them, or the one with device id
   * `did`). Each device gets its own encrypted copy in its own mailbox, then a `nfile` message with the
   * key; it fetches the copy, keeps it with the note and clears it off the relay (docs/SYNC.md, O7).
   * `file` is the note's file record, `bytes` its contents.
   */
  async sendNoteFile(noteId, file, bytes, did) {
    if (!ID_RE.test(noteId) || !ID_RE.test(file?.id) || !(bytes instanceof Uint8Array) || !bytes.length) return;
    const n = F.chunkCount(bytes.length);
    const meta = { id: file.id, name: F.safeName(file.name), type: F.safeType(file.type), size: bytes.length, ts: file.ts };
    if (file.thumb instanceof Uint8Array && file.thumb.length && file.thumb.length <= F.MAX_THUMB) meta.thumb = file.thumb;
    const to = this.#ownDevices.filter((d) => d.did && !d.pending && d.peer && (!did || d.did === did));
    for (const d of to) {
      const copy = F.newCopy();
      let ok = true;
      for (let i = 0; i < n && ok; i++) {
        const { status } = await blobPut(d.peer.relay, d.peer.sid, d.peer.tok, copy.id, i, F.sealChunk(copy.key, copy.id, i, n, F.plainChunk(bytes, i)));
        ok = status === 201;
      }
      if (!ok) continue;   // that device can still ask for it later ("Get it")
      await this.#locked(() => this.#toDevice(d, { t: 'nfile', note: noteId, f: meta, c: { id: copy.id, key: copy.key, n } }).catch(() => {}));
    }
  }

  /**
   * Send a shared note's file to the people in its chat (docs/SHARED-NOTES.md, N10): one encrypted copy per
   * device of each person whose app has shared notes, in that device's mailbox, then `snfile` with the key
   * over that session. `onlyIk` limits it to one person (they asked for it). Our own devices get it as `nfile`.
   */
  async sendSharedNoteFile(cid, noteId, file, bytes, onlyIk) {
    const conv = this.#conv(cid);
    if (!conv || !ID_RE.test(noteId) || !ID_RE.test(file?.id) || !(bytes instanceof Uint8Array) || !bytes.length) return;
    const n = F.chunkCount(bytes.length);
    const meta = { id: file.id, name: F.safeName(file.name), type: F.safeType(file.type), size: bytes.length, ts: file.ts };
    if (file.thumb instanceof Uint8Array && file.thumb.length && file.thumb.length <= F.MAX_THUMB) meta.thumb = file.thumb;
    const people = conv.gid ? (G.canPost(conv) ? this.#reach(conv) : []) : [conv];
    for (const c of people.filter((x) => x.sn === 1 && (!onlyIk || b64u(x.ik) === onlyIk))) {
      for (const sess of this.#sessions(c)) {
        const copy = F.newCopy();
        let ok = true;
        for (let i = 0; i < n && ok; i++) {
          const { status } = await blobPut(sess.peer.relay, sess.peer.sid, sess.peer.tok, copy.id, i, F.sealChunk(copy.key, copy.id, i, n, F.plainChunk(bytes, i)));
          ok = status === 201;
        }
        if (!ok) continue;   // they can ask for it later ("Get it")
        const payload = { t: 'snfile', note: noteId, f: meta, c: { id: copy.id, key: copy.key, n } };
        if (conv.gid) payload.g = conv.gid;
        await this.#locked(() => (this.#sessions(c).includes(sess) ? this.#sendTo(c, sess, payload) : null)).catch(() => {});
      }
    }
    if (!onlyIk) await this.sendNoteFile(noteId, file, bytes);
  }

  /** Ask the chat (and our other devices) for a shared note's file that is not on this device. */
  askSharedNoteFile(cid, noteId, fileId) {
    return this.#locked(async () => {
      const conv = this.#conv(cid);
      const body = { t: 'snfile-want', note: noteId, f: fileId };
      await this.#syncOut({ t: 'nfile-want', note: noteId, f: fileId });
      if (!conv) return;
      if (!conv.gid) { if (conv.sn === 1 && conv.ratchet) await this.#send(conv, body); return; }
      if (!G.canPost(conv)) return;
      const fan = this.#fanOps(this.#reach(conv).filter((c) => c.sn === 1), { ...body, g: conv.gid });
      if (!fan.length) return;
      await this.#store.tx(fan);
      this.#flush();
    });
  }

  /** A note file copy or a request for one, from someone in a chat. Caller holds the lock. */
  #noteFileIn(cid, from, p) {
    if (p.t === 'snfile-want') {
      if (ID_RE.test(p.note) && ID_RE.test(p.f)) this.#emit('note-file-want', { note: p.note, f: p.f, cid, ik: from });
      return;
    }
    if (ID_RE.test(p.note) && ID_RE.test(p.f?.id) && ID_RE.test(p.c?.id) && p.c.key instanceof Uint8Array && p.c.key.length === 32
      && Number.isInteger(p.f.size) && p.f.size > 0 && p.f.size <= F.MAX_FILE && p.c.n === F.chunkCount(p.f.size)) {
      this.#emit('note-file', { note: p.note, f: p.f, c: { id: p.c.id, key: p.c.key, n: p.c.n }, chat: this.chatOf(cid) });
    }
  }

  /** Ask our other devices for a note's file that is not on this device. Whichever has it sends it. */
  askNoteFile(noteId, fileId) {
    if (!this.hasLinkedDevices) return Promise.resolve();
    return this.#locked(() => this.#syncOut({ t: 'nfile-want', note: noteId, f: fileId }));
  }

  /** One opened chunk of a note file copy waiting in our mailbox (from `nfile`). Null when it is gone. */
  async noteFileChunk(c, i) {
    const sealed = await blobGet(this.mailbox.relay, b64u(this.mailbox.sid), c.id, i);
    if (!sealed) return null;
    return F.openChunk(c.key, c.id, i, c.n, sealed);
  }

  /** Clear a fetched note file copy off the relay. */
  dropNoteFile(c) { this.#conn.request({ t: 'blob-del', id: c.id }).catch(() => {}); }

  // ---------- shared notes in chats (docs/SHARED-NOTES.md) ----------

  /** How a chat is named inside a shared note: the contact's identity key or the group id. */
  chatOf(cid) {
    const conv = this.#conv(cid);
    return !conv ? null : conv.gid ? { g: conv.gid } : { c: b64u(conv.ik) };
  }

  /** The conversation id of a shared note's chat, if we still have that chat. */
  cidOfChat(chat) {
    if (G.isGid(chat?.g)) return this.groups.has(chat.g) ? G.convId(chat.g) : null;
    return typeof chat?.c === 'string' ? this.#ikMap().get(chat.c)?.id ?? null : null;
  }

  /** Our identity key, base64url. */
  get me() { return this.identity ? this.#me() : ''; }

  /**
   * Who in a chat can see its shared notes: `ok` once at least one other person's app has them,
   * `old` the names of those whose app is older, `canWrite` false when nothing can be sent (closed group).
   */
  notesReach(cid) {
    const conv = this.#conv(cid);
    if (!conv) return { ok: false, old: [], canWrite: false };
    if (!conv.gid) return { ok: conv.sn === 1, old: conv.sn === 1 ? [] : [conv.alias || conv.name || 'Your contact'], canWrite: true };
    const byIk = this.#ikMap(), me = this.#me();
    const others = conv.members.filter((m) => m.ik !== me);
    const old = others.filter((m) => byIk.get(m.ik)?.sn !== 1).map((m) => this.#nameOf(conv, m.ik));
    return { ok: old.length < others.length, old, canWrite: G.canPost(conv) };
  }

  /**
   * Send a shared note (whole: the other side merges it) or its deletion (`del`) to the chat and to our
   * other devices. `ownOnly` sends to our devices only (removing it here only); `only` limits a group to
   * those identity keys (new members). Contacts whose app does not have shared notes are skipped.
   */
  shareNote(cid, { note, del, ownOnly = false, only } = {}) {
    return this.#locked(async () => {
      const conv = this.#conv(cid);
      const chat = this.chatOf(cid);
      if (!conv || !chat) return;
      const body = del ? { t: 'snote', del } : { t: 'snote', n: wireNote(note) };
      if (!only) await this.#syncOut({ ...body, chat });
      if (ownOnly) return;
      if (!conv.gid) {
        if (conv.sn !== 1 || !conv.ratchet) return;
        await this.#send(conv, body);
        return;
      }
      if (!G.canPost(conv)) return;
      const to = this.#reach(conv).filter((c) => c.sn === 1 && (!only || only.includes(b64u(c.ik))));
      const fan = this.#fanOps(to, { ...body, g: conv.gid });
      if (!fan.length) return;
      await this.#store.tx(fan);
      this.#flush();
    });
  }

  /** A line in a chat that only this device shows ("Bob added a shared list"). */
  chatNotice(cid, text) {
    return this.#locked(async () => {
      const conv = this.#conv(cid);
      if (!conv) return;
      const msg = this.#sysMsg(clean(text, 300));
      await this.#putMsg(cid, msg);
    });
  }

  /** A name for the person with this identity key in a chat: "You", their alias or name. */
  nameIn(cid, ik) {
    if (ik === this.#me()) return 'You';
    const conv = this.#conv(cid);
    if (conv?.gid) return this.#nameOf(conv, ik);
    const c = this.#ikMap().get(ik);
    return c ? c.alias || c.name || 'Your contact' : 'Someone';
  }

  /** A copy of something we did on another of our devices. Caller holds the lock. */
  async #applySent(p) {
    const conv = typeof p.g === 'string' ? this.groups.get(p.g) : typeof p.c === 'string' ? this.#ikMap().get(p.c) : null;
    const q = p.p;
    if (!conv || !q || typeof q !== 'object') return;
    const cid = conv.gid ? 'g_' + conv.gid : conv.id;
    const target = typeof q.id === 'string' && ID_RE.test(q.id) ? await this.#msg(cid, q.id) : null;
    const now = Date.now();
    switch (q.t) {
      case 'msg': {
        const body = clean(q.body, MAX_BODY);
        const file = q.file && typeof q.file === 'object' ? { name: F.safeName(String(q.file.name || 'file')), type: F.safeType(q.file.type), size: Number(q.file.size) || 0, n: Number(q.file.n) || 0, gone: true } : null;
        if (!ID_RE.test(q.id) || target || (!body && !file)) return;
        const msg = { id: q.id, from: 'me', ts: Math.min(Number(q.ts) || now, now), body, status: 'sent', reactions: {}, ...readLinks(q) };
        if (file) {
          const voice = F.parseVoice(q.file.voice, file.type);
          if (voice) file.voice = voice;
          msg.file = file;
        }
        if (conv.gid && G.isIk(p.pr)) msg.pr = p.pr;
        const ops = [this.#saveOp(conv)];
        if (TTL_CHOICES.includes(q.ttl) && q.ttl) { msg.expiresAt = msg.ts + q.ttl * 1000; ops.push(this.#expiryOp(cid, msg)); }
        this.#touch(conv, msg);
        await this.#putMsg(cid, msg, ops);
        this.#emit('contacts', {});
        return;
      }
      case 'edit': {
        const body = clean(q.body, MAX_BODY);
        if (!target || target.from !== 'me' || !body) return;
        target.body = body; target.edited = true;
        const ops = target.expiresAt ? [] : this.#unpreview(conv, q.id, body.slice(0, 80));
        return this.#putMsg(cid, target, ops);
      }
      case 'del': {
        if (!target || target.from !== 'me') return;
        await this.#store.tx([{ store: 'messages', key: cid + ':' + q.id, del: true }, ...this.#unpreview(conv, q.id)]);
        this.#emit('removed', { cid, id: q.id });
        return;
      }
      case 'react': {
        if (!target || target.from === 'sys') return;
        const emoji = clean(q.emoji, 16);
        if (emoji) target.reactions.me = emoji; else delete target.reactions.me;
        return this.#putMsg(cid, target);
      }
      case 'ttl': {
        if (conv.gid || !TTL_CHOICES.includes(q.ttl) || conv.ttl === q.ttl) return;
        conv.ttl = q.ttl;
        const note = this.#sysMsg(q.ttl ? `You set messages to disappear after ${ttlLabel(q.ttl).toLowerCase()}.` : 'You turned off disappearing messages.');
        await this.#putMsg(cid, note, [this.#saveOp(conv)]);
        this.#emit('contacts', {});
      }
    }
  }

  /** A group as this device holds it, for our other devices (docs/SYNC.md, O5). Caller holds the lock. */
  async #syncGroup(gid) {
    const g = this.groups.get(gid);
    if (!g || !this.#ownDevices.length) return;
    const { unread, last, ...rec } = g;   // what has been read and the preview stay per device
    await this.#syncOut({ t: 'group', g: rec });
  }

  /** A group created, joined, left, changed or deleted on another of our devices. */
  async #applyGroup(p) {
    if (typeof p.del === 'string') {
      const g = this.groups.get(p.del);
      if (!g) return;
      const cid = G.convId(g.gid);
      this.#expiries = this.#expiries.filter((e) => e.cid !== cid);
      await this.#store.tx([{ store: 'kv', key: 'group:' + g.gid, del: true }, { store: 'messages', prefix: cid + ':', del: true }, { store: 'kv', key: 'expiries', value: this.#expiries }]);
      this.groups.delete(g.gid);
      this.#emit('contacts', { removed: cid });
      return;
    }
    const r = p.g;
    const snap = r && typeof r === 'object' ? G.parseState({ t: 'g-state', g: r.gid, name: r.name, admin: r.admin, members: r.members, rev: r.rev, ttl: r.ttl }, TTL_CHOICES) : null;
    if (!snap || !G.isMember(snap, this.#me()) && !r.left && !r.removed) return;
    const held = this.groups.get(snap.gid);
    if (held && held.admin !== snap.admin) return;
    if (held && snap.rev < held.rev) return;
    const group = { ...(held || { id: G.convId(snap.gid), createdAt: Date.now(), unread: 0, last: null }), ...snap };
    for (const k of ['closed', 'left', 'removed', 'asked']) { if (r[k]) group[k] = r[k]; else delete group[k]; }
    if (Array.isArray(r.skip)) group.skip = r.skip.filter(G.isIk).slice(0, G.MAX_MEMBERS); else delete group.skip;
    await this.#store.tx([this.#saveOp(group)]);
    this.groups.set(group.gid, group);
    this.#emit('contacts', held ? {} : { added: group.id });
    if (!held) this.#after(() => this.#introduce());
  }

  /** A chat was read on another of our devices: clear it here too (no receipts: that device sent them). */
  async #applySeen(p) {
    const conv = typeof p.g === 'string' ? this.groups.get(p.g) : typeof p.c === 'string' ? this.#ikMap().get(p.c) : null;
    if (!conv) return;
    const cid = conv.gid ? 'g_' + conv.gid : conv.id;
    const unread = conv.gid ? [] : (await this.messages(cid)).filter((m) => m.from === 'them' && !m.read && m.read !== false && m.ts <= (Number(p.at) || 0));
    if (!unread.length && !conv.unread) return;
    for (const m of unread) m.read = true;
    conv.unread = 0;
    await this.#store.tx([this.#saveOp(conv), ...unread.map((m) => ({ store: 'messages', key: cid + ':' + m.id, value: m }))]);
    this.#emit('contacts', {});
  }

  /** A contact paired on another of our devices. */
  async #applyContact(p) {
    let ik;
    try { ik = unb64u(String(p.ik)); } catch { return; }
    if (ik.length !== 32 || equal(ik, this.identity.pub) || this.#ikMap().has(b64u(ik))) return;
    const contact = { id: newId(), ik, name: clean(p.name, MAX_NAME), alias: '', verified: false, ttl: 0, unread: 0, last: null, createdAt: Date.now(), md: p.md === 1 ? 1 : 0, sn: p.sn === 1 ? 1 : 0 };
    await this.#store.put('contacts', contact.id, contact);
    this.contacts.set(contact.id, contact);
    this.#emit('contacts', { added: contact.id });
  }

  /** One of a contact's devices asks for an invite for another of their devices. */
  async #offerDeviceInvite(contact, session, p) {
    if (!ID_RE.test(p.did) || contact.md !== 1 || this.#sessions(contact).length >= MAX_DEVICES) return;
    if (this.#sessions(contact).some((x) => x.did === p.did)) return;   // we already talk to that device
    const ik = b64u(contact.ik);
    const waiting = [...this.invites.values()].filter((i) => i.dev);
    if (waiting.length >= MAX_INTROS || waiting.some((i) => i.dev.ik === ik && i.dev.did === p.did && i.dev.via === session.myTok)) return;
    const record = await this.#mint({ dev: { ik, did: p.did, via: session.myTok } });
    const key = b64u(record.tok);
    await this.#sendTo(contact, session, { t: 'dev-inv', did: p.did, link: this.#inviteLink(record) }, [{ store: 'invites', key, value: record }]);
    this.invites.set(key, record);
  }

  /** A contact's invite for one of our devices, sent to us: pass it to that device over our own link. */
  async #forwardDeviceInvite(contact, p) {
    if (!ID_RE.test(p.did) || typeof p.link !== 'string' || p.link.length > 400) return;
    const device = this.#ownDevices.find((d) => d.did === p.did);
    if (device) await this.#toDevice(device, { t: 'dev-inv', ik: b64u(contact.ik), link: p.link });
  }

  // ---------- pairing ----------

  /** A link/QR that lets exactly one person connect. Reuses the current unused invite if there is one. */
  getInvite() {
    return this.#locked(async () => {
      const now = Date.now();
      for (const [key, inv] of this.invites) {
        if (inv.intro || inv.dev || inv.rekey) continue;   // reserved for one group member or one device, never shown as a code
        if (now - inv.createdAt < INVITE_TTL - INVITE_SHOW_MIN) return this.#inviteLink(inv);
        await this.#dropInvite(key);
      }
      const record = await this.#mint();
      await this.#store.put('invites', b64u(record.tok), record);
      this.invites.set(b64u(record.tok), record);
      return this.#inviteLink(record);
    });
  }

  /** Cancels every unused invite code (they stop working at once) and makes a fresh one. */
  newInvite() {
    return this.#locked(async () => {
      for (const [key, inv] of [...this.invites]) if (!inv.intro && !inv.dev && !inv.rekey) await this.#dropInvite(key);
    }).then(() => this.getInvite());
  }

  /** A brand-new single-use invite, granted on the relay but not stored yet. */
  async #mint(extra) {
    const tok = randomBytes(16);
    const { record, bundle } = C.createInvite(this.identity, this.mailbox.sid, tok);
    Object.assign(record, { createdAt: Date.now() }, extra);
    await this.#conn.request({ t: 'grant', tok: b64u(tok), bundle: b64u(bundle) });
    return record;
  }

  async #dropInvite(key) {
    this.invites.delete(key);
    await this.#store.del('invites', key);
    this.#conn.request({ t: 'revoke', tok: key }).catch(() => {});
  }

  #inviteLink(inv) { return C.encodeInvite(this.mailbox.relay, this.mailbox.sid, inv.tok, inv.bundleKey); }

  /** Connect using someone else's invite link. Resolves to the new contact. */
  acceptInvite(link) {
    return this.#locked(() => this.#accept(link));
  }

  /** `intro` is { ik, g } when the invite came through a group: the peer must then be exactly that member. */
  async #accept(link, intro, asDevice = false) {
    const invite = C.parseInvite(link);
    if (equal(invite.sid, this.mailbox.sid)) throw new Error('That is your own invite. Share it with someone else.');
    const bundle = await fetchBundle(invite.relay, b64u(invite.sid), b64u(invite.tok));
    let init;
    try { init = C.initiate(this.identity, invite, bundle); } catch { throw new Error('This invite is damaged. Ask for a new one.'); }
    if (equal(init.theirIk, this.identity.pub)) throw new Error('That is your own invite. Share it with someone else.');
    if (intro && b64u(init.theirIk) !== intro.ik) throw new IntroMismatch();
    const myTok = newId();
    await this.#conn.request({ t: 'grant', tok: myTok });
    const hello = { t: 'hello', relay: this.mailbox.relay, sid: b64u(this.mailbox.sid), tok: myTok, name: this.profile.name, md: 1, sn: 1, did: b64u(this.mailbox.did) };
    const first = C.ratchetEncrypt(init.state, pack(hello));
    const existing = [...this.contacts.values()].find((c) => equal(c.ik, init.theirIk));
    if (asDevice && existing?.ratchet) {
      // Another device of a contact we already have a session with: a session of its own beside the others.
      const dev = { peer: { relay: invite.relay, sid: b64u(invite.sid), tok: b64u(invite.tok) }, myTok, ratchet: first.state, at: Date.now() };
      if ((existing.devs || []).length + 1 >= MAX_DEVICES) throw new Error('too many devices');
      existing.devs = [...(existing.devs || []), dev];
      await this.#store.tx([
        { store: 'contacts', key: existing.id, value: existing },
        this.#outboxOp({ id: existing.id, peer: dev.peer }, concat(Uint8Array.of(C.TYPE_HANDSHAKE), init.prefix, first.wire)),
      ]);
      this.#devTok.set(myTok, { contact: existing, dev });
      this.syncMutes();
      this.#flush();
      return existing;
    }
    const contact = existing || { id: newId(), name: '', alias: '', verified: false, ttl: 0, unread: 0, last: null, createdAt: Date.now() };
    const oldTok = existing?.myTok;
    Object.assign(contact, { ik: init.theirIk, peer: { relay: invite.relay, sid: b64u(invite.sid), tok: b64u(invite.tok) }, myTok, ratchet: first.state });
    // The key in an introduction is only a claim until the peer answers with it (see #receive).
    if (intro && !asDevice) { contact.await = Date.now(); if (!existing) contact.via = intro.g; } else delete contact.await;
    await this.#store.tx([
      { store: 'contacts', key: contact.id, value: contact },
      this.#outboxOp(contact, concat(Uint8Array.of(C.TYPE_HANDSHAKE), init.prefix, first.wire)),
    ]);
    this.#adopt(contact, oldTok, !!intro);
    this.#flush();
    await this.#syncContact(contact);
    return contact;
  }

  #adopt(contact, oldTok, introduced) {
    if (oldTok && oldTok !== contact.myTok) {
      this.#byTok.delete(oldTok);
      this.#conn.request({ t: 'revoke', tok: oldTok }).catch(() => {});
    }
    this.contacts.set(contact.id, contact);
    this.#byTok.set(contact.myTok, contact);
    this.syncMutes();
    this.#emit('contacts', introduced ? { introduced: contact.id } : { added: contact.id });
  }

  async #handshake(tokStr, body) {
    const inv = this.invites.get(tokStr);
    if (!inv) return;
    const { state, theirIk, rest } = C.respond(this.identity, inv, this.mailbox.sid, body);
    const first = C.ratchetDecrypt(state, rest);
    const hello = unpack(first.plaintext);
    const relay = new URL(hello.relay);
    if (hello.t !== 'hello' || !ID_RE.test(hello.sid) || !ID_RE.test(hello.tok) || hello.relay !== relay.origin) throw new Error('bad hello');
    if (relay.protocol !== 'https:' && relay.hostname !== 'localhost' && relay.hostname !== '127.0.0.1') throw new Error('bad hello');
    if (equal(theirIk, this.identity.pub)) throw new Error('self');
    if (inv.intro && b64u(theirIk) !== inv.intro.ik) {
      // This invite was made for one named group member and someone else answered it: no session.
      await this.#dropInvite(tokStr);
      this.#conn.request({ t: 'unbundle', tok: tokStr }).catch(() => {});
      this.#emit('notice', { text: INTRO_WARNING });
      return;
    }
    if (inv.rekey) {
      // A contact answering our new key: replace the one session this invite was made for.
      const contact = b64u(theirIk) === inv.rekey.ik && [...this.contacts.values()].find((c) => equal(c.ik, theirIk));
      const sess = contact && (contact.myTok === inv.rekey.via ? contact : (contact.devs || []).find((d) => d.myTok === inv.rekey.via));
      this.#conn.request({ t: 'unbundle', tok: tokStr }).catch(() => {});
      if (!sess) return void (await this.#dropInvite(tokStr));
      this.invites.delete(tokStr);
      await this.#store.del('invites', tokStr);   // its token stays: it is how they reach us now
      const oldTok = sess.myTok;
      if (sess === contact) { this.#byTok.delete(oldTok); this.#byTok.set(tokStr, contact); }
      else { this.#devTok.delete(oldTok); this.#devTok.set(tokStr, { contact, dev: sess }); }
      Object.assign(sess, { peer: { relay: relay.origin, sid: hello.sid, tok: hello.tok }, myTok: tokStr, ratchet: first.state });
      await this.#store.tx([{ store: 'contacts', key: contact.id, value: contact }]);
      this.#conn.request({ t: 'revoke', tok: oldTok }).catch(() => {});
      this.syncMutes();
      await this.#sendTo(contact, sess, this.#profileMsg());
      return;
    }
    if (inv.dev && b64u(theirIk) !== inv.dev.ik) {
      // A device invite answered by someone other than that contact: no session.
      await this.#dropInvite(tokStr);
      this.#conn.request({ t: 'unbundle', tok: tokStr }).catch(() => {});
      return;
    }
    const existing = [...this.contacts.values()].find((c) => equal(c.ik, theirIk));
    if (inv.dev && existing?.ratchet) {
      // One more device of a contact (docs/SYNC.md): its own session beside the others, never a replacement.
      const dev = { peer: { relay: relay.origin, sid: hello.sid, tok: hello.tok }, myTok: tokStr, ratchet: first.state, at: Date.now() };
      if (ID_RE.test(hello.did)) dev.did = hello.did;
      existing.devs = [...(existing.devs || []).filter((d) => !dev.did || d.did !== dev.did), dev].slice(-(MAX_DEVICES - 1));
      await this.#store.tx([
        { store: 'contacts', key: existing.id, value: existing },
        { store: 'invites', key: tokStr, del: true },
      ]);
      this.invites.delete(tokStr);
      this.#devTok.set(tokStr, { contact: existing, dev });
      this.syncMutes();
      this.#conn.request({ t: 'unbundle', tok: tokStr }).catch(() => {});
      await this.#sendTo(existing, dev, this.#profileMsg());
      return;
    }
    const contact = existing || { id: newId(), alias: '', verified: false, ttl: 0, unread: 0, last: null, createdAt: Date.now() };
    if (inv.intro && !existing) contact.via = inv.intro.g;
    delete contact.await;
    const oldTok = existing?.myTok;
    Object.assign(contact, { ik: theirIk, name: clean(hello.name, MAX_NAME), peer: { relay: relay.origin, sid: hello.sid, tok: hello.tok }, myTok: tokStr, ratchet: first.state, md: hello.md === 1 ? 1 : 0, sn: hello.sn === 1 ? 1 : 0 });
    if (ID_RE.test(hello.did)) contact.did = hello.did;
    await this.#store.tx([
      { store: 'contacts', key: contact.id, value: contact },
      { store: 'invites', key: tokStr, del: true },
    ]);
    this.invites.delete(tokStr);
    this.#adopt(contact, oldTok, !!inv.intro);
    this.#conn.request({ t: 'unbundle', tok: tokStr }).catch(() => {});
    await this.#send(contact, this.#profileMsg());
    await this.#syncContact(contact);
    if (contact.md === 1) this.#after(() => this.#introduceDevicesTo(contact));
  }

  // ---------- sending ----------

  /** `conv` is set for a copy of a group message: its status is then counted per copy (see #settle). */
  #outboxOp(contact, wire, msgId, conv) {
    const key = String(Date.now()).padStart(14, '0') + ':' + String(this.#seq++).padStart(8, '0') + ':' + newId();
    const value = { cid: contact.id, ...contact.peer, wire, msgId };
    if (conv) value.conv = conv;
    return { store: 'outbox', key, value };
  }

  /** Every session we hold with a contact: the one we paired with, then their other devices (docs/SYNC.md). */
  #sessions(contact) {
    const out = contact.ratchet && contact.peer ? [contact] : [];
    for (const d of contact.devs || []) if (d.ratchet && d.peer) out.push(d);
    return out;
  }

  /**
   * Encrypt one payload for every device of a contact. `payload` may be a function of the session
   * (a file copy per device). Returns the writes that must commit before it may be sent. Caller holds the lock.
   */
  #sealOps(contact, payload, msgId, conv) {
    const sessions = this.#sessions(contact);
    if (!sessions.length) throw new Error('Scan a new code with this contact to reconnect before sending.');
    const ops = [{ store: 'contacts', key: contact.id, value: contact }];
    for (const s of sessions) {
      const p = typeof payload === 'function' ? payload(s) : payload;
      if (!p) continue;
      const { state, wire } = C.ratchetEncrypt(s.ratchet, pack(p));
      s.ratchet = state;
      const op = this.#outboxOp({ id: contact.id, peer: s.peer }, concat(Uint8Array.of(C.TYPE_MESSAGE), wire), msgId, conv);
      if (QUIET.has(p.t)) op.value.quiet = true;
      ops.push(op);
    }
    return ops;
  }

  /** One payload to one session of a contact only (device introductions). Caller holds the lock. */
  async #sendTo(contact, session, payload, ops = []) {
    const { state, wire } = C.ratchetEncrypt(session.ratchet, pack(payload));
    session.ratchet = state;
    await this.#store.tx([{ store: 'contacts', key: contact.id, value: contact }, this.#outboxOp({ id: contact.id, peer: session.peer }, concat(Uint8Array.of(C.TYPE_MESSAGE), wire)), ...ops]);
    this.#flush();
  }

  /** The same payload sealed separately for each contact (pairwise fan-out). */
  #fanOps(contacts, payload, msgId, conv) {
    const ops = [];
    for (const c of contacts) {
      try { ops.push(...this.#sealOps(c, payload, msgId, conv)); } catch { /* this session cannot send yet */ }
    }
    return ops;
  }

  /** Group members we hold a working session with. */
  #reach(group, byIk = this.#ikMap(), only) {
    const me = this.#me();
    return group.members.filter((m) => m.ik !== me && (!only || m.ik === only)).map((m) => byIk.get(m.ik)).filter((c) => c?.ratchet && c.peer && !c.await);
  }

  /** Throws a readable error unless a new message in this group would reach someone. */
  #checkPost(group) {
    if (!G.canPost(group)) throw new Error('You can no longer post in this group.');
    if (group.members.length < 2) throw new Error('There is nobody else in this group.');
    if (this.#reach(group).length) return;
    const stale = this.groupMembers(group.id).some((m) => m.state === 'reconnect');
    throw new Error(stale ? 'Reconnect with the people in this group first: scan a new code with each of them.' : 'Still connecting to the people in this group. Try again in a moment.');
  }

  /**
   * Send one payload into a conversation: to the contact, or to every reachable member of a group,
   * in a single transaction with `ops`. `msg` is the stored message whose status follows delivery.
   */
  async #post(conv, payload, ops = [], msg, only) {
    await this.#postOnly(conv, payload, ops, msg, only);
    await this.#syncSent(conv, payload, only);
  }

  async #postOnly(conv, payload, ops = [], msg, only) {
    if (!conv.gid) return this.#send(conv, payload, ops, msg?.id);
    if (!G.canPost(conv)) throw new Error('You can no longer post in this group.');
    const to = this.#reach(conv, undefined, only);
    if (only && !to.length) throw new Error('Still connecting to them. Try again in a moment.');
    const fan = this.#fanOps(to, { ...payload, g: conv.gid }, msg?.id, msg && conv.id);
    if (msg) {
      if (!fan.length) throw new Error('Still connecting to the people in this group. Try again in a moment.');
      msg.pending = fan.filter((o) => o.store === 'outbox').length;
    }
    await this.#store.tx([...ops, this.#saveOp(conv), ...fan]);
    if (fan.length) this.#flush();
  }

  /** Encrypt one payload for a contact and queue it. Caller must hold the lock. */
  async #send(contact, payload, ops = [], msgId) {
    // A contact restored from a backup has no session until the two devices pair again.
    if (!contact.ratchet) throw new Error('Scan a new code with this contact to reconnect before sending.');
    await this.#store.tx([...this.#sealOps(contact, payload, msgId), ...ops]);
    this.#flush();
  }

  #flushNow = () => this.#flush();

  async #flush() {
    if (this.#flushing) { this.#flushAgain = true; return; }   // something was queued mid-flush: go round again after
    this.#flushing = true;
    this.#flushAgain = false;
    clearTimeout(this.#flushTimer);
    let retry = false;
    try {
      for (const [key, e] of await this.#store.entries('outbox')) {
        // The decoy's made-up people have no mailbox: what is sent to them is taken as handed over, and goes nowhere.
        const status = e.relay === DECOY_RELAY && this.#store.decoy ? 202 : await postMessage(e.relay, e.sid, e.tok, e.wire, !!e.quiet);
        if (status === 0 || status === 429 || status >= 500) { retry = true; break; }   // offline, busy or full: keep order, try later
        await this.#store.del('outbox', key);
        if (e.msgId) await this.#locked(() => (e.conv ? this.#settle(e.conv, e.msgId, status === 202) : this.#setStatus(e.cid, e.msgId, status === 202 ? 'sent' : 'failed')));
      }
    } catch { retry = true; } finally { this.#flushing = false; }
    if (this.#dead) return;
    if (retry) this.#flushTimer = setTimeout(() => this.#flush(), 8000);
    else if (this.#flushAgain) this.#flush();
  }

  async #setStatus(cid, id, status) {
    const msg = await this.#msg(cid, id);
    if (!msg || msg.from !== 'me' || STATUS_RANK[status] <= STATUS_RANK[msg.status] && status !== 'failed') return;
    if (status === 'failed' && STATUS_RANK[msg.status] > 0) return;
    msg.status = status;
    // When it got there and was read, for the message's Info. A read receipt also means it was delivered.
    const now = Date.now();
    if (status === 'delivered' || status === 'read') msg.dAt ??= now;
    if (status === 'read') msg.rAt ??= now;
    await this.#putMsg(cid, msg);
  }

  /** One copy of a group message left the outbox. It is 'sent' once every copy has, if the relay took at least one. */
  async #settle(conv, id, ok) {
    const msg = await this.#msg(conv, id);
    if (!msg || msg.from !== 'me' || !(msg.pending > 0)) return;
    msg.pending -= 1;
    if (ok) msg.reached = (msg.reached || 0) + 1;
    if (!msg.pending) { msg.status = msg.reached ? 'sent' : 'failed'; delete msg.pending; }
    await this.#putMsg(conv, msg);
  }

  #msg(cid, id) { return this.#store.get('messages', cid + ':' + id); }

  async #putMsg(cid, msg, ops = []) {
    await this.#store.tx([{ store: 'messages', key: cid + ':' + msg.id, value: msg }, ...ops]);
    this.#emit('message', { cid, msg });
  }

  #need(cid) {
    const c = this.#conv(cid);
    if (!c) throw new Error(G.isGroupId(cid) ? 'That group no longer exists.' : 'That contact no longer exists.');
    return c;
  }

  #needGroup(cid) {
    const g = G.isGroupId(cid) && this.groups.get(cid.slice(2));
    if (!g) throw new Error('That group no longer exists.');
    return g;
  }

  #touch(contact, msg) {
    // Disappearing messages never leave a preview behind.
    contact.last = { id: msg.id, ts: msg.ts, text: msg.expiresAt ? '' : (msg.body || (msg.file?.voice ? '🎤 Voice message ' + F.voiceLabel(msg.file.voice.ms) : msg.file ? '📎 ' + msg.file.name : '')).slice(0, 80), from: msg.from };
  }

  /** Blank the chat-list preview if it showed this message. Returns the write needed, if any. */
  #unpreview(contact, id, text = '') {
    if (contact.last?.id !== id) return [];
    contact.last.text = text;
    this.#emit('contacts', {});
    return [this.#saveOp(contact)];
  }

  /** In a group, the one member a thread message goes to (links.pr), checked to be a member other than us. */
  #threadPeer(conv, links) {
    if (!conv.gid || !links.th) return undefined;
    if (!G.isIk(links.pr) || links.pr === this.#me() || !G.isMember(conv, links.pr)) throw new Error('That person is no longer in this group.');
    return links.pr;
  }

  sendText(cid, body, links = {}) {
    return this.#locked(async () => {
      const contact = this.#need(cid);
      body = body.trim();
      if (!body) return;
      if (body.length > MAX_BODY) throw new Error(`Messages can be up to ${MAX_BODY} characters.`);
      if (contact.gid) this.#checkPost(contact);
      const now = Date.now();
      const msg = { id: newId(), from: 'me', ts: now, body, status: 'queued', reactions: {} };
      const only = this.#threadPeer(contact, links);
      links = readLinks(links);
      Object.assign(msg, links);
      if (only) msg.pr = only;
      const payload = { t: 'msg', id: msg.id, ts: now, body, ...links };
      const ops = [{ store: 'messages', key: cid + ':' + msg.id, value: msg }];
      if (contact.ttl) { payload.ttl = contact.ttl; msg.expiresAt = now + contact.ttl * 1000; ops.push(this.#expiryOp(cid, msg)); }
      this.#touch(contact, msg);
      await this.#post(contact, payload, ops, msg, only);
      this.#emit('message', { cid, msg });
      this.#emit('contacts', {});
    });
  }

  /**
   * Send a file. `file` is { bytes, name, type, thumb?, voice? } as prepared by the UI (photos already
   * re-encoded). Each recipient gets its own encrypted copy under its own key, uploaded to their
   * mailbox before the message that describes it is sent. `onProgress(done, total)` counts chunks.
   */
  async sendFile(cid, file, { caption = '', onProgress, ...links } = {}) {
    const conv = this.#need(cid);
    const bytes = file.bytes;
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) throw new Error('That file is empty.');
    if (bytes.length > F.MAX_FILE) throw new Error(`Files can be up to ${F.sizeLabel(F.MAX_FILE)}.`);
    caption = caption.trim();
    if (caption.length > MAX_BODY) throw new Error(`Messages can be up to ${MAX_BODY} characters.`);
    const only = this.#threadPeer(conv, links);
    if (conv.gid) this.#checkPost(conv);
    else if (!conv.ratchet) throw new Error('Scan a new code with this contact to reconnect before sending.');
    const to = conv.gid ? this.#reach(conv, undefined, only) : [conv];
    if (conv.gid && !to.length) throw new Error('Still connecting to them. Try again in a moment.');
    const n = F.chunkCount(bytes.length);
    const total = n * (to.length + 1);
    let done = 0;
    const tick = () => onProgress?.(++done, total);
    const base = { size: bytes.length, n, name: F.safeName(file.name), type: F.safeType(file.type) };
    if (file.thumb instanceof Uint8Array && file.thumb.length && file.thumb.length <= F.MAX_THUMB) base.thumb = file.thumb;
    const voice = F.parseVoice(file.voice, base.type);   // a voice message: older apps ignore it and show a file
    if (voice) base.voice = voice;
    const msgId = newId();
    const local = F.newCopy();
    const copies = new Map();
    try {
      // Our own copy first, so the sender can open what they sent.
      for (let i = 0; i < n; i++) {
        await this.#store.putRaw('files', `${cid}:${msgId}:${String(i).padStart(2, '0')}`, F.sealChunk(local.key, local.id, i, n, F.plainChunk(bytes, i)));
        tick();
      }
      // One copy per person, in the mailbox of the device we paired with. Their other devices fetch it
      // from there (docs/SYNC.md, F1), so a file costs the same however many devices they have.
      for (const c of to) {
        const copy = F.newCopy();
        for (let i = 0; i < n; i++) {
          const { status, why } = await blobPut(c.peer.relay, c.peer.sid, c.peer.tok, copy.id, i, F.sealChunk(copy.key, copy.id, i, n, F.plainChunk(bytes, i)));
          if (status !== 201) {
            if (conv.gid && status !== 0 && status !== 429 && why !== 'relay-full') break;   // one member's mailbox refused it: the others still get the file
            throw new Error(fileRefusal(status, why));
          }
          tick();
          if (i === n - 1) copies.set(c.id, { ...copy, at: { relay: c.peer.relay, sid: c.peer.sid } });
        }
      }
      if (!copies.size) throw new Error('Nobody in this group could receive the file. Try again later.');
    } catch (e) {
      await this.#store.tx([{ store: 'files', prefix: `${cid}:${msgId}:`, del: true }]);
      throw e;
    }
    return this.#locked(async () => {
      const now = Date.now();
      const msg = { id: msgId, from: 'me', ts: now, body: caption, status: 'queued', reactions: {}, file: { ...base, ...local, state: 'local' } };
      const payload = { t: 'msg', id: msgId, ts: now, body: caption };
      links = readLinks(links);
      Object.assign(msg, links); Object.assign(payload, links);
      if (only) msg.pr = only;
      const ops = [{ store: 'messages', key: cid + ':' + msgId, value: msg }];
      if (conv.ttl) { payload.ttl = conv.ttl; msg.expiresAt = now + conv.ttl * 1000; ops.push(this.#expiryOp(cid, msg)); }
      this.#touch(conv, msg);
      // Every device of a person gets the same copy; `at` says where it waits (older apps ignore it, and they only have the one device).
      const withCopy = (c, extra) => {
        const copy = copies.get(c.id);
        if (!copy) return () => null;
        const { at, ...rest } = copy;
        return (sess) => ({ ...payload, ...extra, file: { ...base, ...rest, ...(this.#sessions(c).length > 1 ? { at } : {}) } });
      };
      if (!conv.gid) {
        await this.#send(conv, withCopy(conv, {}), ops, msgId);
      } else {
        const fan = [];
        for (const c of to) {
          try {
            const sealed = this.#sealOps(c, withCopy(c, { g: conv.gid }), msgId, conv.id);
            if (sealed.length > 1) fan.push(...sealed);
          } catch { /* this session cannot send right now */ }
        }
        if (!fan.length) throw new Error('Still connecting to the people in this group. Try again in a moment.');
        msg.pending = fan.filter((o) => o.store === 'outbox').length;
        await this.#store.tx([...ops, this.#saveOp(conv), ...fan]);
        this.#flush();
      }
      await this.#syncSent(conv, { ...payload, file: base }, only);
      this.#emit('message', { cid, msg });
      this.#emit('contacts', {});
    });
  }

  /** Fetch a received file from our mailbox, check every chunk, keep it on this device, and clear it off the relay. */
  async downloadFile(cid, id, onProgress) {
    const msg = await this.#msg(cid, id);
    const f = msg?.file;
    if (!f || f.state !== 'remote') return;
    const self = { relay: this.mailbox.relay, sid: b64u(this.mailbox.sid) };
    const mine = !f.at || f.at.sid === self.sid;
    // Only our relay or a linked device's: a copy said to be anywhere else counts as gone, and is never asked for.
    const from = F.copySource(f.at, self, [self.relay, ...this.#ownDevices.map((d) => d.peer?.relay).filter(Boolean)]);
    let gone = !from;
    for (let i = 0; i < f.n && !gone; i++) {
      const sealed = await blobGet(from.relay, from.sid, f.id, i);
      if (!sealed) { gone = true; break; }
      try { F.openChunk(f.key, f.id, i, f.n, sealed); } catch { throw new Error('This file was damaged on the way and cannot be opened. Ask them to send it again.'); }
      await this.#store.putRaw('files', `${cid}:${id}:${String(i).padStart(2, '0')}`, sealed);
      onProgress?.(i + 1, f.n);
    }
    await this.#locked(async () => {
      const now = await this.#msg(cid, id);
      if (!now?.file) return this.#store.tx([{ store: 'files', prefix: `${cid}:${id}:`, del: true }]);   // deleted meanwhile
      now.file.state = gone ? 'gone' : 'local';
      await this.#putMsg(cid, now, gone ? [{ store: 'files', prefix: `${cid}:${id}:`, del: true }] : []);
    });
    if (gone) throw new Error('This file is no longer on the relay. Files wait there for 7 days.');
    if (!f.at) return void this.#conn.request({ t: 'blob-del', id: f.id }).catch(() => {});
    // A copy shared by our devices: the one holding it clears it once every device has it.
    await this.#locked(() => (mine ? this.#blobGot(f.id, 'self') : this.#syncOut({ t: 'blob-got', id: f.id })));
  }

  /**
   * Count devices that have fetched a shared file copy held in our mailbox. It is cleared once this
   * device and each of our other devices have it, or by the relay after 7 days. Caller holds the lock.
   */
  async #blobGot(id, who) {
    if (!ID_RE.test(id)) return;
    const waits = (await this.#store.get('kv', 'blobwait')) || {};
    const w = waits[id] || { got: [], at: Date.now() };
    if (!w.got.includes(who)) w.got.push(who);
    const need = ['self', ...this.#ownDevices.filter((d) => d.did).map((d) => d.did)];
    const now = Date.now();
    for (const [k, v] of Object.entries(waits)) if (now - v.at > 8 * 86400e3) delete waits[k];   // the relay dropped those already
    if (need.every((x) => w.got.includes(x))) {
      delete waits[id];
      this.#conn.request({ t: 'blob-del', id }).catch(() => {});
    } else waits[id] = w;
    await this.#store.put('kv', 'blobwait', waits);
  }

  /** The decrypted bytes of a file kept on this device. */
  async readFile(cid, id) {
    const f = (await this.#msg(cid, id))?.file;
    if (!f || f.state !== 'local') throw new Error('This file is not on this device.');
    const out = new Uint8Array(F.paddedSize(f.size));
    for (let i = 0; i < f.n; i++) {
      const sealed = await this.#store.getRaw('files', `${cid}:${id}:${String(i).padStart(2, '0')}`);
      if (!sealed) throw new Error('This file is no longer on this device.');
      out.set(F.openChunk(f.key, f.id, i, f.n, sealed), i * F.CHUNK);
    }
    return out.subarray(0, f.size);
  }

  editMessage(cid, id, body) {
    return this.#locked(async () => {
      const contact = this.#need(cid);
      const msg = await this.#msg(cid, id);
      body = body.trim();
      if (!msg || msg.from !== 'me' || !body || body.length > MAX_BODY) return;
      if (contact.gid && !G.canPost(contact)) throw new Error('You can no longer post in this group.');
      msg.body = body; msg.edited = true;
      if (!msg.expiresAt) this.#unpreview(contact, id, body.slice(0, 80));
      await this.#post(contact, { t: 'edit', id, body }, [{ store: 'messages', key: cid + ':' + id, value: msg }], undefined, msg.pr);
      this.#emit('message', { cid, msg });
    });
  }

  /** Delete a message. Your own messages are also removed on the other device. */
  deleteMessage(cid, id) {
    return this.#locked(async () => {
      const contact = this.#need(cid);
      const msg = await this.#msg(cid, id);
      if (!msg) return;
      const ops = [{ store: 'messages', key: cid + ':' + id, del: true }, ...this.#unpreview(contact, id)];
      // Where we can no longer send (a closed group, a contact that must reconnect), deleting only clears this device.
      if (msg.from === 'me' && (contact.gid ? G.canPost(contact) : contact.ratchet)) await this.#post(contact, { t: 'del', id }, ops, undefined, msg.pr);
      else await this.#store.tx(ops);
      this.#emit('removed', { cid, id });
    });
  }

  /** Set, change or (with the same emoji again) clear your reaction. */
  react(cid, id, emoji) {
    return this.#locked(async () => {
      const contact = this.#need(cid);
      const msg = await this.#msg(cid, id);
      if (!msg || msg.from === 'sys') return;
      if (contact.gid && !G.canPost(contact)) throw new Error('You can no longer post in this group.');
      if (msg.reactions.me === emoji) emoji = '';
      if (emoji) msg.reactions.me = emoji; else delete msg.reactions.me;
      await this.#post(contact, { t: 'react', id, emoji }, [{ store: 'messages', key: cid + ':' + id, value: msg }], undefined, msg.pr);
      this.#emit('message', { cid, msg });
    });
  }

  setTtl(cid, ttl) {
    if (G.isGroupId(cid)) return this.updateGroup(cid, { ttl });
    return this.#locked(async () => {
      const contact = this.#need(cid);
      if (!TTL_CHOICES.includes(ttl) || contact.ttl === ttl) return;
      contact.ttl = ttl;
      const note = this.#sysMsg(ttl ? `You set messages to disappear after ${ttlLabel(ttl).toLowerCase()}.` : 'You turned off disappearing messages.');
      await this.#send(contact, { t: 'ttl', ttl }, [{ store: 'messages', key: cid + ':' + note.id, value: note }]);
      await this.#syncSent(contact, { t: 'ttl', ttl });
      this.#emit('message', { cid, msg: note });
      this.#emit('contacts', {});
    });
  }

  #sysMsg(body) { return { id: newId(), from: 'sys', ts: Date.now(), body, reactions: {} }; }

  // ---------- contacts ----------

  updateContact(cid, patch) {
    return this.#locked(async () => {
      const contact = this.#need(cid);
      if ('alias' in patch) contact.alias = clean(patch.alias.trim(), MAX_NAME);
      if ('verified' in patch) contact.verified = !!patch.verified;
      await this.#store.put('contacts', cid, contact);
      this.#emit('contacts', {});
    });
  }

  /**
   * Pin a chat to the top of the list, or unpin it (`on` false). `pin` is when it was pinned, so the
   * newest pin sits on top. It stays on this device's records and goes to our other devices end-to-end
   * encrypted; contacts and the relay never see it (docs/SYNC.md, O9).
   */
  setPinned(cid, on) {
    return this.#locked(async () => {
      const conv = this.#need(cid);
      const pin = on ? Date.now() : 0;
      if (!!conv.pin === !!on) return;
      await this.#applyPin(conv, pin);
      const out = { t: 'pin', pin };
      if (conv.gid) out.g = conv.gid; else out.c = b64u(conv.ik);
      await this.#syncOut(out);
    });
  }

  /**
   * Mute a chat until a time (`FOREVER` for always), or unmute it (0). It is kept on this device's records
   * and goes to our other devices end-to-end encrypted; the contact or group is never told (docs/SYNC.md, O11).
   */
  setMuted(cid, until) {
    return this.#locked(async () => {
      const conv = this.#need(cid);
      if (!validMute(until)) throw new Error('That is not a time to mute for.');
      await this.#applyMute(conv, until);
      const out = { t: 'mute', until };
      if (conv.gid) out.g = conv.gid; else out.c = b64u(conv.ik);
      await this.#syncOut(out);
    });
  }

  /** Save a mute (when it ends) or an unmute (0) on a chat. Caller holds the lock. */
  async #applyMute(conv, until) {
    if (until) conv.mute = until; else delete conv.mute;
    await this.#store.tx([this.#saveOp(conv)]);
    this.syncMutes();
    this.#emit('contacts', {});
  }

  /**
   * Ask our mailbox not to push for messages from muted contacts, so they stay silent while Deadrop is closed.
   * Only the send tokens we gave a contact are named, and only while closed-app alerts are on. Muted groups are
   * never sent: their members' tokens, muted together, would show the relay who is in the group. `kv/mutes`
   * holds what the relay was last told, so a change made offline is sent on the next connection. Never rejects.
   */
  syncMutes() {
    this.#muting = this.#muting.then(() => this.#tellMutes()).catch(() => {});
    return this.#muting;
  }

  async #tellMutes() {
    if (this.#dead || this.#conn.state !== 'online') return;
    const told = (await this.#store.get('kv', 'mutes')) || {};
    const want = {};
    if ((await this.#store.get('kv', 'push'))?.on) {
      for (const c of this.contacts.values()) {
        if (!isMuted(c)) continue;
        for (const tok of [c.myTok, ...(c.devs || []).map((d) => d.myTok)]) if (tok) want[tok] = c.mute;
      }
    }
    for (const tok of new Set([...Object.keys(told), ...Object.keys(want)])) {
      if ((want[tok] || 0) === (told[tok] || 0)) continue;
      if (want[tok] || told[tok] > Date.now()) await this.#conn.request({ t: 'mute', tok, until: want[tok] || 0 });   // one that ran out needs no unmute
      if (want[tok]) told[tok] = want[tok]; else delete told[tok];
      await this.#store.put('kv', 'mutes', told);
    }
  }

  /**
   * Pin a message to the top of its chat, or unpin it. Like a pinned chat it is private: it stays on this
   * device's record of the message and goes only to our other devices (docs/SYNC.md, O10).
   */
  setMessagePinned(cid, id, on) {
    return this.#locked(async () => {
      const conv = this.#need(cid);
      const msg = await this.#msg(cid, id);
      if (!msg || msg.from === 'sys') throw new Error('That message is gone.');
      if (!!msg.pin === !!on) return;
      const pin = on ? Date.now() : 0;
      await this.#applyMsgPin(cid, msg, pin);
      const out = { t: 'mpin', id, pin };
      if (conv.gid) out.g = conv.gid; else out.c = b64u(conv.ik);
      await this.#syncOut(out);
    });
  }

  async #applyMsgPin(cid, msg, pin) {
    if (pin) msg.pin = pin; else delete msg.pin;
    await this.#putMsg(cid, msg);
  }

  /** Save a pin (a time) or an unpin (0) on a chat. Caller holds the lock. */
  async #applyPin(conv, pin) {
    if (pin) conv.pin = pin; else delete conv.pin;
    await this.#store.tx([this.#saveOp(conv)]);
    this.#emit('contacts', {});
  }

  deleteContact(cid) {
    return this.#locked(async () => {
      const contact = this.contacts.get(cid);
      if (!contact) throw new Error('That contact no longer exists.');
      const queued = (await this.#store.entries('outbox')).filter(([, e]) => e.cid === cid);
      const outbox = queued.map(([key]) => ({ store: 'outbox', key, del: true }));
      this.#expiries = this.#expiries.filter((e) => e.cid !== cid);
      this.contacts.delete(cid);   // before the group writes below, so nothing more is sealed for this contact
      const groupOps = this.#forget(b64u(contact.ik));
      await this.#store.tx([
        { store: 'contacts', key: cid, del: true },
        { store: 'messages', prefix: cid + ':', del: true },
        { store: 'kv', key: 'expiries', value: this.#expiries },
        ...outbox, ...groupOps,
      ]);
      if (groupOps.length) this.#flush();
      for (const [, e] of queued) if (e.conv && e.msgId) await this.#settle(e.conv, e.msgId, false);
      for (const tok of [contact.myTok, ...(contact.devs || []).map((d) => d.myTok)]) {
        if (!tok) continue;
        this.#byTok.delete(tok); this.#devTok.delete(tok);
        this.#conn.request({ t: 'revoke', tok }).catch(() => {});
      }
      this.#emit('contacts', { removed: cid });
    });
  }

  /**
   * A deleted contact must not come back through a group. Where we run the group they are removed
   * from it; elsewhere they are remembered so no introduction is offered to or accepted from them.
   */
  #forget(ik) {
    const me = this.#me(), ops = [];
    for (const g of this.groups.values()) {
      if (!G.isMember(g, ik)) continue;
      if (g.admin === me && G.canPost(g)) {
        const note = this.#sysMsg(`${g.members.find((m) => m.ik === ik).name || 'A member'} is no longer in the group.`);
        g.members = g.members.filter((m) => m.ik !== ik);
        g.rev += 1;
        ops.push({ store: 'messages', key: g.id + ':' + note.id, value: note }, ...this.#stateOps(g));
        this.#emit('message', { cid: g.id, msg: note });
      } else if (!g.skip?.includes(ik)) g.skip = [...(g.skip || []), ik];
      ops.push(this.#saveOp(g));
    }
    return ops;
  }

  /**
   * Send an abuse report about a contact to this device's relay. Only what is listed here leaves the
   * device, in readable form: the reason, the note, the contact's chosen name, identity key and
   * mailbox address, and (if `include`) the text of the last 20 messages of the chat. Nothing about
   * the reporter is added. See src/reports.js.
   */
  async report(cid, { reason, note = '', include = false }) {
    const c = this.#need(cid);
    const messages = include
      ? (await this.messages(cid)).filter((m) => (m.from === 'me' || m.from === 'them') && !m.deleted).slice(-20)
        .map((m) => ({ from: m.from === 'me' ? 'reporter' : 'reported', at: m.ts, text: String(m.body || ''), file: m.file?.name || undefined }))
      : [];
    const body = JSON.stringify({ reason, note, reported: { name: c.name || '', key: b64u(c.ik), relay: c.peer?.relay || '', sid: c.peer?.sid || '' }, messages });
    let res;
    try {
      res = await fetch(new URL('/relay/v1/report', this.mailbox.relay), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, cache: 'no-store', referrerPolicy: 'no-referrer' });
    } catch { throw new Error('The report could not be sent. Check your connection and try again.'); }
    if (!res.ok) throw new Error('The report was not accepted (' + res.status + '). Try again later.');
  }

  safetyNumber(cid) { return C.safetyNumber(this.identity.pub, this.#need(cid).ik); }

  async messages(cid) {
    const list = (await this.#store.entries('messages', cid + ':')).map(([, m]) => m);
    return list.sort((a, b) => a.ts - b.ts);
  }

  /** True for a message that is not in a thread, or is in the thread the UI has open. */
  #threadOpen(msg) {
    const root = threadOf(msg);
    return !root || (this.activeThread?.root === root && (this.activeThread.peer || null) === (msg.pr || null));
  }

  /** Mark the messages of one thread as read (and tell the sender in a one-to-one chat). Returns the ids that were new. */
  markThreadRead(cid, root, peer = null) {
    return this.#locked(async () => {
      const conv = this.#conv(cid);
      if (!conv) return [];
      const msgs = await this.messages(cid);
      const fresh = threadMembers(msgs, root, peer, !!conv.gid).filter((m) => m.from !== 'me' && m.from !== 'sys' && m.read === false);
      if (!fresh.length) return [];
      for (const m of fresh) m.read = true;
      await this.#store.tx(fresh.map((m) => ({ store: 'messages', key: cid + ':' + m.id, value: m })));
      if (!conv.gid && this.settings.readReceipts) for (const m of fresh) this.#queueReceipt(cid, m.id, 'r');
      return fresh.map((m) => m.id);
    });
  }

  /** Mark everything in a chat as read and, if enabled, tell the other side. */
  markRead(cid) {
    return this.#locked(async () => {
      const contact = this.#conv(cid);
      if (!contact) return;
      if (contact.gid) {   // no receipts in groups
        if (!contact.unread) return;
        contact.unread = 0;
        await this.#store.tx([this.#saveOp(contact)]);
        await this.#syncOut({ t: 'seen', g: contact.gid, at: Date.now() });
        this.#emit('contacts', {});
        return;
      }
      const unread = (await this.messages(cid)).filter((m) => m.from === 'them' && !m.read && m.read !== false);   // thread replies wait for their thread
      if (!unread.length && !contact.unread) return;
      for (const m of unread) m.read = true;
      contact.unread = 0;
      await this.#store.tx([
        { store: 'contacts', key: cid, value: contact },
        ...unread.map((m) => ({ store: 'messages', key: cid + ':' + m.id, value: m })),
      ]);
      if (this.settings.readReceipts) for (const m of unread) this.#queueReceipt(cid, m.id, 'r');
      await this.#syncOut({ t: 'seen', c: b64u(contact.ik), at: Date.now() });
      this.#emit('contacts', {});
    });
  }

  // ---------- receiving ----------

  async #receive({ k, d }) {
    try {
      const bytes = unb64u(d);
      const body = bytes.subarray(1);
      if (bytes[0] === C.TYPE_HANDSHAKE) return await this.#handshake(k, body);
      const device = this.#devByTok.get(k);
      if (device && bytes[0] === C.TYPE_MESSAGE) return await this.#fromDevice(device, body);
      const other = this.#devTok.get(k);
      if (other && bytes[0] === C.TYPE_MESSAGE) {
        const { state, plaintext } = C.ratchetDecrypt(other.dev.ratchet, body);
        other.dev.ratchet = state;
        return await this.#handle(other.contact, unpack(plaintext), other.dev);
      }
      const contact = this.#byTok.get(k);
      if (bytes[0] !== C.TYPE_MESSAGE || !contact) return;
      const { state, plaintext } = C.ratchetDecrypt(contact.ratchet, body);
      contact.ratchet = state;
      // A valid message proves the peer holds the identity key an introduction named.
      const confirmed = !!contact.await;
      delete contact.await;
      await this.#handle(contact, unpack(plaintext));
      if (confirmed) this.#emit('contacts', {});
    } catch {
      // Undecryptable, replayed or malformed: drop it. The transport still acknowledges it.
    }
  }

  async #handle(contact, p, session = contact) {
    const cid = contact.id;
    const save = { store: 'contacts', key: cid, value: contact };   // always persists the advanced ratchet
    if (!p || typeof p !== 'object') return this.#store.tx([save]);
    if (p.g !== undefined || (typeof p.t === 'string' && p.t.startsWith('g-'))) return this.#handleGroup(contact, p, save);
    const target = typeof p.id === 'string' && ID_RE.test(p.id) ? await this.#msg(cid, p.id) : null;
    const now = Date.now();

    switch (p.t) {
      case 'msg': {
        const body = clean(p.body, MAX_BODY);
        const file = F.parseMeta(p.file);
        if (!ID_RE.test(p.id) || (!body && !file) || target) break;
        const msg = { id: p.id, from: 'them', ts: Math.min(Number(p.ts) || now, now), body, reactions: {} };
        if (file) msg.file = { ...file, state: 'remote' };
        Object.assign(msg, readLinks(p));
        const ops = [];
        if (TTL_CHOICES.includes(p.ttl) && p.ttl) { msg.expiresAt = now + p.ttl * 1000; ops.push(this.#expiryOp(cid, msg)); }
        const here = this.activeChat === cid && document.visibilityState === 'visible';
        const seen = here && this.#threadOpen(msg);
        if (seen) msg.read = true;
        else { if (threadOf(msg)) msg.read = false; if (!here) contact.unread = (contact.unread || 0) + 1; }
        this.#touch(contact, msg);
        await this.#putMsg(cid, msg, [save, ...ops]);
        this.#queueReceipt(cid, msg.id, 'd');
        if (seen && this.settings.readReceipts) this.#queueReceipt(cid, msg.id, 'r');
        this.#emit('contacts', {});
        this.#emit('incoming', { cid, msg });
        return;
      }
      case 'rcpt': {
        const status = p.k === 'r' ? 'read' : 'delivered';
        await this.#store.tx([save]);
        for (const id of (Array.isArray(p.ids) ? p.ids.slice(0, 200) : [])) if (ID_RE.test(id)) await this.#setStatus(cid, id, status);
        return;
      }
      case 'react': {
        if (!target || target.from === 'sys') break;
        const emoji = clean(p.emoji, 16);
        if (emoji) target.reactions.them = emoji; else delete target.reactions.them;
        return this.#putMsg(cid, target, [save]);
      }
      case 'edit': {
        const body = clean(p.body, MAX_BODY);
        if (!target || target.from !== 'them' || !body) break;
        target.body = body; target.edited = true;
        if (!target.expiresAt) this.#unpreview(contact, p.id, body.slice(0, 80));
        return this.#putMsg(cid, target, [save]);
      }
      case 'del': {
        if (!target || target.from !== 'them') break;
        this.#unpreview(contact, p.id);
        await this.#store.tx([save, { store: 'messages', key: cid + ':' + p.id, del: true }]);
        this.#emit('removed', { cid, id: p.id });
        return;
      }
      case 'ttl': {
        if (!TTL_CHOICES.includes(p.ttl) || p.ttl === contact.ttl) break;
        contact.ttl = p.ttl;
        const who = contact.alias || contact.name || 'Your contact';
        const note = this.#sysMsg(p.ttl ? `${who} set messages to disappear after ${ttlLabel(p.ttl).toLowerCase()}.` : `${who} turned off disappearing messages.`);
        await this.#putMsg(cid, note, [save]);
        this.#emit('contacts', {});
        return;
      }
      case 'snote':       // a shared note in this chat (docs/SHARED-NOTES.md)
        await this.#store.tx([save]);
        this.#emit('shared-note', { cid, chat: { c: b64u(contact.ik) }, from: b64u(contact.ik), n: p.n, del: p.del });
        return;
      case 'snfile':      // a shared note's file, or a request for one (docs/SHARED-NOTES.md, N10)
      case 'snfile-want':
        await this.#store.tx([save]);
        this.#noteFileIn(cid, b64u(contact.ik), p);
        return;
      case 'dev-req':     // one of their devices asks for an invite for another of their devices (docs/SYNC.md)
        await this.#store.tx([save]);
        return this.#offerDeviceInvite(contact, session, p);
      case 'rekey':       // they reset their safety number (docs/SYNC.md, K)
        await this.#store.tx([save]);
        // Inline, not deferred: if the app closes first, the message is not acknowledged and comes again.
        if (contact.md === 1 && typeof p.link === 'string' && p.link.length < 400) await this.#acceptRekey(contact, session, p.link);
        return;
      case 'dev-gone':    // they removed one of their devices
        await this.#store.tx([save]);
        return this.#dropSession(contact, p.did);
      case 'dev-inv':     // a contact's invite for one of our new devices: pass it to that device
        await this.#store.tx([save]);
        return this.#forwardDeviceInvite(contact, p);
      case 'profile': {
        const was = contact.md;
        contact.name = clean(p.name, MAX_NAME);
        contact.md = p.md === 1 ? 1 : 0;   // an app can go back to an older version (a restore), so this follows the latest
        contact.sn = p.sn === 1 ? 1 : 0;   // shared notes in chats (docs/SHARED-NOTES.md)
        if (typeof p.did === 'string' && ID_RE.test(p.did)) session.did = p.did;
        if (contact.md === 1 && was !== 1) this.#after(() => this.#introduceDevicesTo(contact));
        await this.#store.tx([save]);
        this.#emit('contacts', {});
        return;
      }
    }
    await this.#store.tx([save]);
  }

  #queueReceipt(cid, id, kind) {
    const key = cid + ':' + kind;
    if (!this.#receipts.has(key)) this.#receipts.set(key, []);
    this.#receipts.get(key).push(id);
    clearTimeout(this.#receiptTimer);
    this.#receiptTimer = setTimeout(() => this.#locked(async () => {
      const batch = [...this.#receipts];
      this.#receipts.clear();
      for (const [k, ids] of batch) {
        const [c, kd] = k.split(':');
        const contact = this.contacts.get(c);
        if (contact) await this.#send(contact, { t: 'rcpt', k: kd, ids });
      }
    }), 350);
  }

  // ---------- groups ----------
  //
  // Pairwise fan-out: a group message is an ordinary 1:1 message, sealed once per member, that
  // carries the group id. The roster is a snapshot only the admin may issue (docs/SPEC.md, G).

  #nameOf(group, ik) {
    if (ik === this.#me()) return 'You';
    const c = this.#ikMap().get(ik);
    return (c && (c.alias || c.name)) || group?.members.find((m) => m.ik === ik)?.name || 'Someone';
  }

  /** What to call a group member: our own name for them if they are a contact, else the roster's. */
  memberName(cid, ik) { return this.#nameOf(this.#conv(cid), ik); }

  /** The roster with how each member is connected to us: 'me', 'ok', 'connecting', 'reconnect' or 'off'. */
  groupMembers(cid) {
    const group = this.#needGroup(cid);
    const me = this.#me(), byIk = this.#ikMap();
    return group.members.map((m) => {
      const contact = byIk.get(m.ik) || null;
      let state = 'ok';
      if (m.ik === me) state = 'me';
      else if (!contact) state = group.skip?.includes(m.ik) ? 'off' : 'connecting';
      else if (!contact.ratchet) state = 'reconnect';
      else if (contact.await) state = 'connecting';
      return { ik: m.ik, name: this.#nameOf(group, m.ik), admin: m.ik === group.admin, contact, state };
    });
  }

  #stateOps(group, alsoTo = []) {
    const { gid, name, admin, members, rev, ttl } = group;
    return this.#fanOps([...this.#reach(group), ...alsoTo], { t: 'g-state', g: gid, name, admin, members: members.map((m) => ({ ik: m.ik, name: m.name })), rev, ttl });
  }

  #noteOps(group, texts) {
    const now = Date.now();
    const notes = texts.slice(0, 8).map((text, i) => ({ ...this.#sysMsg(text), ts: now + i }));
    return { notes, ops: notes.map((n) => ({ store: 'messages', key: group.id + ':' + n.id, value: n })) };
  }

  #announce(group, notes) {
    for (const msg of notes) this.#emit('message', { cid: group.id, msg });
    this.#emit('contacts', {});
    this.#after(() => this.#syncGroup(group.gid));
  }

  /** Start a group with some of our contacts. Resolves to its conversation id. */
  createGroup(name, cids) {
    return this.#locked(async () => {
      name = clean(String(name ?? '').trim(), MAX_NAME);
      if (!name) throw new Error('Give the group a name.');
      const picked = [...new Set(cids)].map((id) => this.contacts.get(id)).filter(Boolean);
      if (!picked.length) throw new Error('Pick at least one person.');
      if (picked.length > G.MAX_MEMBERS - 1) throw new Error(`A group can have up to ${G.MAX_MEMBERS} people, including you.`);
      if (picked.some((c) => !c.ratchet || c.await)) throw new Error('One of these contacts needs to reconnect first.');
      const gid = newId();
      const group = {
        id: G.convId(gid), gid, name, admin: this.#me(), rev: 1, ttl: 0, createdAt: Date.now(), unread: 0, last: null,
        // Only the name each person gave themselves is shared, never our private name for them.
        members: [{ ik: this.#me(), name: this.profile.name }, ...picked.map((c) => ({ ik: b64u(c.ik), name: c.name || '' }))],
      };
      const { notes, ops } = this.#noteOps(group, ['You created this group.']);
      await this.#store.tx([this.#saveOp(group), ...ops, ...this.#stateOps(group)]);
      this.groups.set(gid, group);
      this.#flush();
      this.#announce(group, notes);
      return group.id;
    });
  }

  /** Admin only: rename, add contacts (by contact id), remove members (by identity key) or set the timer. */
  updateGroup(cid, { name, add = [], remove = [], ttl } = {}) {
    return this.#locked(async () => {
      const group = this.#needGroup(cid);
      const me = this.#me();
      if (group.admin !== me) throw new Error('Only the person who made the group can change it.');
      if (!G.canPost(group)) throw new Error('This group is closed.');
      const byIk = this.#ikMap();
      const members = group.members.filter((m) => m.ik === me || !remove.includes(m.ik));
      for (const id of add) {
        const c = this.contacts.get(id);
        if (!c || members.some((m) => m.ik === b64u(c.ik))) continue;
        if (!c.ratchet || c.await) throw new Error('One of these contacts needs to reconnect first.');
        members.push({ ik: b64u(c.ik), name: c.name || '' });
      }
      if (members.length > G.MAX_MEMBERS) throw new Error(`A group can have up to ${G.MAX_MEMBERS} people, including you.`);
      const newName = name === undefined ? group.name : clean(String(name).trim(), MAX_NAME) || group.name;
      const newTtl = ttl === undefined ? group.ttl : ttl;
      if (!TTL_CHOICES.includes(newTtl)) return;
      const { added, removed } = G.diffMembers(group.members, members);
      const texts = [];
      if (newName !== group.name) texts.push(`You renamed the group to “${newName}”.`);
      for (const m of added) texts.push(`You added ${this.#nameOf({ members }, m.ik)}.`);
      for (const m of removed) texts.push(`You removed ${this.#nameOf(group, m.ik)}.`);
      if (newTtl !== group.ttl) texts.push(newTtl ? `You set messages to disappear after ${ttlLabel(newTtl).toLowerCase()}.` : 'You turned off disappearing messages.');
      if (!texts.length) return;
      // Removed members get the new roster once, so their copy shows they are out.
      const gone = removed.map((m) => byIk.get(m.ik)).filter((c) => c?.ratchet && c.peer && !c.await);
      Object.assign(group, { name: newName, members, ttl: newTtl, rev: group.rev + 1 });
      const { notes, ops } = this.#noteOps(group, texts);
      await this.#store.tx([this.#saveOp(group), ...ops, ...this.#stateOps(group, gone)]);
      this.#flush();
      this.#announce(group, notes);
      if (added.length) this.#emit('group-added', { cid: group.id, iks: added.map((m) => m.ik) });   // they get the group's shared notes
    });
  }

  #leaveOps(group) {
    const fan = G.canPost(group) ? this.#fanOps(this.#reach(group), { t: 'g-leave', g: group.gid }) : [];
    group.left = true;
    if (group.admin === this.#me()) group.closed = true;   // nobody else can run it
    return fan;
  }

  /** Tell the others we are gone. The chat stays on this device, read-only, until it is deleted. */
  /** Agree to be in a group we were added to. Only now does this device connect with its other members. */
  joinGroup(cid) {
    return this.#locked(async () => {
      const group = this.#needGroup(cid);
      if (!group.asked) return;
      delete group.asked;
      const held = this.#intros[group.gid] || [];
      delete this.#intros[group.gid];
      await this.#store.tx([this.#saveOp(group), { store: 'kv', key: 'intros', value: this.#intros }]);
      this.#emit('contacts', {});
      await this.#syncGroup(group.gid);
      this.#after(async () => {
        for (const x of held) await this.#acceptIntro(x.link, { ik: x.from, g: group.gid });
        await this.#introduce();
      });
    });
  }

  leaveGroup(cid) {
    return this.#locked(async () => {
      const group = this.#needGroup(cid);
      if (group.left || group.removed) return;
      const fan = this.#leaveOps(group);
      const { notes, ops } = this.#noteOps(group, ['You left this group.']);
      await this.#store.tx([this.#saveOp(group), ...ops, ...fan]);
      this.#flush();
      this.#announce(group, notes);
    });
  }

  /** Erase a group and its messages from this device, leaving it first if we are still in it. */
  deleteGroup(cid) {
    return this.#locked(async () => {
      const group = this.#needGroup(cid);
      const fan = group.left || group.removed ? [] : this.#leaveOps(group);
      this.#expiries = this.#expiries.filter((e) => e.cid !== cid);
      await this.#store.tx([
        ...fan,
        { store: 'kv', key: 'group:' + group.gid, del: true },
        { store: 'messages', prefix: cid + ':', del: true },
        { store: 'kv', key: 'expiries', value: this.#expiries },
      ]);
      this.groups.delete(group.gid);
      this.#flush();
      this.#emit('contacts', { removed: cid });
      await this.#syncOut({ t: 'group', del: group.gid });
    });
  }

  async #handleGroup(contact, p, save) {
    if (p.t === 'g-state') return this.#onState(contact, p, save);
    const from = b64u(contact.ik), me = this.#me(), now = Date.now();
    const group = G.isGid(p.g) ? this.groups.get(p.g) : null;
    // Anything tagged with a group counts only if the sender is in that group right now.
    if (!G.acceptsFrom(group, from)) return this.#store.tx([save]);
    const cid = group.id;
    const target = typeof p.id === 'string' && ID_RE.test(p.id) ? await this.#msg(cid, p.id) : null;

    switch (p.t) {
      case 'msg': {
        const body = clean(p.body, MAX_BODY);
        const file = F.parseMeta(p.file);
        if (typeof p.id !== 'string' || !ID_RE.test(p.id) || (!body && !file) || target) break;
        const msg = { id: p.id, from, ts: Math.min(Number(p.ts) || now, now), body, reactions: {} };
        if (file) msg.file = { ...file, state: 'remote' };
        Object.assign(msg, readLinks(p));
        // A thread in a group is private to two people: we take part only if one of us wrote the root
        // message and the other is the sender. Anything else is not for us and is dropped.
        if (msg.th) {
          const root = await this.#msg(cid, msg.th);
          if (!root || !(root.from === 'me' || root.from === from)) break;
          msg.pr = from;
        }
        const ops = [];
        if (TTL_CHOICES.includes(p.ttl) && p.ttl) { msg.expiresAt = now + p.ttl * 1000; ops.push(this.#expiryOp(cid, msg)); }
        const here = this.activeChat === cid && document.visibilityState === 'visible';
        if (!(here && this.#threadOpen(msg)) && threadOf(msg)) msg.read = false;   // a thread reply stays unread until its thread is opened
        if (!here) group.unread = (group.unread || 0) + 1;
        this.#touch(group, msg);
        await this.#putMsg(cid, msg, [save, this.#saveOp(group), ...ops]);
        this.#emit('contacts', {});
        this.#emit('incoming', { cid, msg });
        return;
      }
      case 'react': {
        if (!target || target.from === 'sys') break;
        const emoji = clean(p.emoji, 16);
        if (emoji) target.reactions[from] = emoji; else delete target.reactions[from];
        return this.#putMsg(cid, target, [save]);
      }
      case 'edit': {   // only the original sender may change a message
        const body = clean(p.body, MAX_BODY);
        if (!target || target.from !== from || !body) break;
        target.body = body; target.edited = true;
        const ops = target.expiresAt ? [] : this.#unpreview(group, p.id, body.slice(0, 80));
        return this.#putMsg(cid, target, [save, ...ops]);
      }
      case 'del': {
        if (!target || target.from !== from) break;
        await this.#store.tx([save, { store: 'messages', key: cid + ':' + p.id, del: true }, ...this.#unpreview(group, p.id)]);
        this.#emit('removed', { cid, id: p.id });
        return;
      }
      case 'snote': {   // a shared note in this group (docs/SHARED-NOTES.md)
        await this.#store.tx([save]);
        this.#emit('shared-note', { cid, chat: { g: group.gid }, from, admin: group.admin, n: p.n, del: p.del });
        return;
      }
      case 'snfile':
      case 'snfile-want': {
        await this.#store.tx([save]);
        if (group.members.some((m) => m.ik === from)) this.#noteFileIn(cid, from, p);
        return;
      }
      case 'g-leave': {
        const who = this.#nameOf(group, from);
        const fan = [];
        let text = `${who} left the group.`;
        if (from === group.admin) {
          group.closed = true;
          text = `${who} left. They ran this group, so nobody can post in it any more.`;
        } else {
          group.members = group.members.filter((m) => m.ik !== from);
          // As admin, make it official for everyone, including the one who left.
          if (group.admin === me) { group.rev += 1; fan.push(...this.#stateOps(group, [contact])); }
        }
        const { notes, ops } = this.#noteOps(group, [text]);
        await this.#store.tx([save, this.#saveOp(group), ...ops, ...fan]);
        if (fan.length) this.#flush();
        this.#announce(group, notes);
        return;
      }
      case 'g-intro-offer': {   // we run the group: pass a member's invite on to another member
        if (group.admin !== me || !G.isIk(p.to) || p.to === from || p.to === me || !G.isMember(group, p.to) || !validLink(p.link)) break;
        const to = this.#ikMap().get(p.to);
        if (!to?.ratchet || !to.peer || to.await) break;
        await this.#store.tx([save, ...this.#sealOps(to, { t: 'g-intro', g: group.gid, from, link: p.link })]);
        this.#flush();
        return;
      }
      case 'g-intro': {   // the admin passes on an invite from a member we have no session with
        if (from !== group.admin || !G.isIk(p.from) || p.from === me || !G.isMember(group, p.from) || !validLink(p.link)) break;
        if (group.skip?.includes(p.from) || !G.offers(p.from, me) || !this.#wantsIntro(p.from)) break;
        // Only follow a link to a relay this device already talks to (ours or the admin's), so being added
        // to a group can never make it contact a server of someone else's choosing.
        const linkOrigin = new URL(p.link).origin;
        if (linkOrigin !== this.mailbox.relay && linkOrigin !== contact.peer?.relay) break;
        if (group.asked) {   // keep it for when (and if) the person joins
          this.#intros[group.gid] = [...(this.#intros[group.gid] || []).filter((x) => x.from !== p.from), { from: p.from, link: p.link }].slice(-16);
          await this.#store.put('kv', 'intros', this.#intros);
          break;
        }
        const intro = { ik: p.from, g: group.gid }, link = p.link;
        this.#after(() => this.#acceptIntro(link, intro));   // needs the network, so not inside this transaction
        break;
      }
    }
    await this.#store.tx([save]);
  }

  async #onState(contact, p, save) {
    const from = b64u(contact.ik), me = this.#me();
    const snap = G.parseState(p, TTL_CHOICES);
    const held = snap ? this.groups.get(snap.gid) : null;
    const verdict = G.stateVerdict(held, snap, from, me);
    if (!verdict || (verdict === 'create' && this.groups.size >= MAX_GROUPS)) return this.#store.tx([save]);
    const who = this.#nameOf(snap, from);
    const amIn = G.isMember(snap, me);
    const texts = [];
    let group = held;
    if (verdict === 'create') {
      const seen = this.activeChat === G.convId(snap.gid);
      // `asked`: nothing is done on this group's behalf (no introductions, no posting) until the person agrees to join.
      group = { id: G.convId(snap.gid), ...snap, createdAt: Date.now(), unread: seen ? 0 : 1, last: null, asked: true };
      texts.push(`${who} added you to this group.`);
    } else {
      const wasIn = !group.left && !group.removed;
      const { added, removed } = G.diffMembers(group.members, snap.members);
      if (snap.name !== group.name) texts.push(`${who} renamed the group to “${snap.name}”.`);
      for (const m of added) if (m.ik !== me) texts.push(`${who} added ${this.#nameOf(snap, m.ik)}.`);
      for (const m of removed) if (m.ik !== me) texts.push(`${this.#nameOf(group, m.ik)} is no longer in the group.`);
      if (snap.ttl !== group.ttl) texts.push(snap.ttl ? `${who} set messages to disappear after ${ttlLabel(snap.ttl).toLowerCase()}.` : `${who} turned off disappearing messages.`);
      Object.assign(group, { name: snap.name, members: snap.members, rev: snap.rev, ttl: snap.ttl });
      if (amIn && !wasIn) { delete group.left; delete group.removed; texts.push(`${who} added you back.`); }
      if (!amIn && wasIn) { group.removed = true; texts.push('You were removed from this group.'); }
    }
    const { notes, ops } = this.#noteOps(group, texts);
    await this.#store.tx([save, this.#saveOp(group), ...ops]);
    this.groups.set(group.gid, group);
    this.#announce(group, notes);
    if (amIn) this.#after(() => this.#introduce());
  }

  // ---------- introductions (docs/SPEC.md, G3) ----------

  #wantsIntro(ik) {
    const c = this.#ikMap().get(ik);
    return !c || !c.ratchet || (!!c.await && Date.now() - c.await > INTRO_REPLACE);
  }

  /** For every group member we have no contact for, and whose key is higher than ours: send them an invite through the admin. */
  async #introduce() {
    if (this.#conn.state !== 'online') return;
    const me = this.#me(), now = Date.now(), byIk = this.#ikMap();
    const waiting = new Set();
    for (const [key, inv] of [...this.invites]) {
      if (!inv.intro) { if (now - inv.createdAt > INVITE_TTL) await this.#dropInvite(key); continue; }
      const c = byIk.get(inv.intro.ik);
      if (now - inv.createdAt > INTRO_RETRY || (c?.ratchet && !c.await)) await this.#dropInvite(key);
      else waiting.add(inv.intro.ik);
    }
    for (const group of this.groups.values()) {
      const admin = byIk.get(group.admin);
      if (!G.canPost(group) || !admin?.ratchet || admin.await) continue;
      for (const m of group.members) {
        if (m.ik === me || byIk.has(m.ik) || waiting.has(m.ik) || group.skip?.includes(m.ik) || !G.offers(me, m.ik)) continue;
        if (waiting.size >= MAX_INTROS) return;
        const record = await this.#mint({ intro: { g: group.gid, ik: m.ik } });
        const key = b64u(record.tok);
        await this.#send(admin, { t: 'g-intro-offer', g: group.gid, to: m.ik, link: this.#inviteLink(record) }, [{ store: 'invites', key, value: record }]);
        this.invites.set(key, record);
        waiting.add(m.ik);
      }
    }
  }

  async #acceptIntro(link, intro) {
    const group = this.groups.get(intro.g);
    if (!G.canPost(group) || !G.isMember(group, intro.ik) || group.skip?.includes(intro.ik) || !this.#wantsIntro(intro.ik)) return;
    try { await this.#accept(link, intro); } catch (e) {
      if (e instanceof IntroMismatch) this.#emit('notice', { text: INTRO_WARNING });
      // Anything else (expired invite, relay unreachable): the other side offers again later.
    }
  }

  // ---------- disappearing messages ----------

  #expiryOp(cid, msg) {
    this.#expiries.push({ cid, id: msg.id, at: msg.expiresAt });
    return { store: 'kv', key: 'expiries', value: this.#expiries };
  }

  #sweep() {
    const now = Date.now();
    if (!this.#expiries.some((e) => e.at <= now)) return;
    return this.#locked(async () => {
      const due = this.#expiries.filter((e) => e.at <= now);
      this.#expiries = this.#expiries.filter((e) => e.at > now);
      await this.#store.tx([
        { store: 'kv', key: 'expiries', value: this.#expiries },
        ...due.map((e) => ({ store: 'messages', key: e.cid + ':' + e.id, del: true })),
      ]);
      for (const e of due) this.#emit('removed', { cid: e.cid, id: e.id });
    });
  }
}
