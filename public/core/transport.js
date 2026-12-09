// Client side of the relay protocol: one WebSocket to our own mailbox, plain HTTPS to other people's.

import { b64u, unb64u, concat, u32 } from './bytes.js';
import { native } from './platform.js';

// Mailbox ids and tokens go in the request body or a header, never in the URL, so they cannot end
// up in any URL-level log on the way.
const opts = { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' };

/**
 * Deliver one ciphertext. `quiet` asks the relay not to push the recipient (receipts). Resolves to the
 * HTTP status, or 0 when the network failed.
 */
export async function postMessage(relay, sid, tok, bytes, quiet = false) {
  try {
    return (await fetch(relay + (quiet ? '/relay/v1/send?quiet' : '/relay/v1/send'), { ...opts, body: concat(unb64u(sid), unb64u(tok), bytes) })).status;
  } catch { return 0; }
}

export async function fetchBundle(relay, sid, tok) {
  let res;
  try {
    res = await fetch(`${relay}/relay/v1/bundle`, { ...opts, body: concat(unb64u(sid), unb64u(tok)) });
  } catch { throw new Error('Could not reach the relay. Check your connection and try again.'); }
  if (res.status === 404) throw new Error('This invite has expired or was already used. Ask for a new one.');
  if (!res.ok) throw new Error('The relay refused the request.');
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * Store one encrypted file chunk in someone's mailbox. Resolves to { status, why }: status 0 when the
 * network failed; on a 507 `why` says which limit was hit ('mailbox-full', 'sender-full' or 'relay-full').
 */
export async function blobPut(relay, sid, tok, id, index, bytes) {
  try {
    const res = await fetch(`${relay}/relay/v1/blob/put`, { ...opts, body: concat(unb64u(sid), unb64u(tok), unb64u(id), u32(index), bytes) });
    let why = '';
    try { why = res.status === 201 ? '' : (await res.text()).slice(0, 40); } catch { /* no body */ }
    return { status: res.status, why };
  } catch { return { status: 0, why: '' }; }
}

/** Fetch one encrypted file chunk from our own mailbox. Resolves to the bytes, null if it is gone, or throws when offline. */
export async function blobGet(relay, sid, id, index) {
  let res;
  try {
    res = await fetch(`${relay}/relay/v1/blob/get`, { ...opts, body: concat(unb64u(sid), unb64u(id), u32(index)) });
  } catch { throw new Error('Could not reach the relay. Check your connection and try again.'); }
  if (res.status === 404) return null;
  if (!res.ok) throw new Error('The relay refused the request.');
  return new Uint8Array(await res.arrayBuffer());
}

export class MailboxConnection {
  #ws = null; #closed = false; #retry = 0; #timer = null; #ping = null; #pongDue = null;
  #rid = 0; #pending = new Map(); #chain = Promise.resolve(); #readyWaiters = [];
  state = 'offline';

  /** onMessage({ k, d }) may be async; the message is acknowledged once it settles. */
  constructor({ relay, sid, token, onMessage, onState }) {
    Object.assign(this, { relay, sid, token: b64u(token), onMessage, onState });
    addEventListener('online', this.#wake);
    document.addEventListener('visibilitychange', this.#wake);
    native?.onActive((active) => (active ? this.#wake() : this.#sleep()));
    this.#connect();
  }

  #wake = () => {
    if (this.#closed) return;
    if (document.visibilityState === 'hidden') return void (native && this.#sleep());
    if (this.state === 'offline') { this.#retry = 0; clearTimeout(this.#timer); this.#connect(); }
  };

  // In the apps the system freezes a backgrounded app without closing its socket, so the relay would keep
  // handing messages to a dead connection instead of sending a push. Hang up while in the background.
  #sleep() {
    if (this.#closed) return;
    clearTimeout(this.#timer);
    const ws = this.#ws;
    this.#ws = null;
    try { ws?.close(1000); } catch { /* already closed */ }
    if (ws) this.#lost(-1);
  }

  #setState(s) {
    if (this.state === s) return;
    this.state = s;
    this.onState?.(s);
    if (s === 'online') { for (const w of this.#readyWaiters.splice(0)) w.resolve(); }
  }

  #connect() {
    if (this.#closed || this.#ws) return;
    if (native && document.visibilityState === 'hidden') return this.#setState('offline');   // reconnects on #wake
    let ws;
    try { ws = new WebSocket(this.relay.replace(/^http/, 'ws') + '/relay/v1/ws', ['deadrop.' + this.sid]); } catch { return this.#lost(); }
    this.#ws = ws;
    this.#setState('connecting');
    ws.onopen = () => ws.send(JSON.stringify({ t: 'auth', token: this.token }));
    ws.onmessage = (e) => { if (ws === this.#ws) this.#frame(e.data); };
    ws.onclose = (e) => { if (ws === this.#ws) { this.#ws = null; this.#lost(e.code); } };
    ws.onerror = () => {};
  }

  #lost(code) {
    clearInterval(this.#ping); clearTimeout(this.#pongDue);
    for (const p of this.#pending.values()) p.reject(new Error('Connection lost. Try again.'));
    this.#pending.clear();
    this.#setState('offline');
    if (this.#closed || code === 4401 || code === 4410 || code === -1) return;
    const delay = Math.min(30000, 1000 * 2 ** this.#retry++) * (0.75 + Math.random() / 2);
    this.#timer = setTimeout(() => this.#connect(), delay);
  }

  #frame(data) {
    if (data === 'pong') { clearTimeout(this.#pongDue); return; }
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (m.t === 'ready') {
      this.#retry = 0;
      this.#ping = setInterval(() => {
        try { this.#ws?.send('ping'); } catch { /* closing */ }
        clearTimeout(this.#pongDue);
        this.#pongDue = setTimeout(() => this.#ws?.close(), 10000);
      }, 25000);
      this.#setState('online');
    } else if (m.t === 'msg') {
      const ws = this.#ws;
      this.#chain = this.#chain
        .then(() => this.onMessage({ k: m.k, d: m.d }))
        .catch(() => {})
        .then(() => { try { ws.send(JSON.stringify({ t: 'ack', id: m.id })); } catch { /* will be redelivered and dropped as a duplicate */ } });
    } else if (m.t === 'ok' || m.t === 'err') {
      const p = this.#pending.get(m.rid);
      if (!p) return;
      this.#pending.delete(m.rid);
      if (m.t === 'ok') p.resolve(m); else p.reject(new Error('The relay refused the request (' + m.error + ').'));
    }
  }

  #ready(timeout) {
    if (this.state === 'online') return Promise.resolve();
    this.#wake();
    return new Promise((resolve, reject) => {
      const w = { resolve: () => { clearTimeout(t); resolve(); } };
      const t = setTimeout(() => {
        this.#readyWaiters = this.#readyWaiters.filter((x) => x !== w);
        reject(new Error('Not connected to the relay. Check your connection and try again.'));
      }, timeout);
      this.#readyWaiters.push(w);
    });
  }

  /** Owner request (grant, revoke, unbundle, destroy). Rejects if the relay cannot be reached. */
  async request(obj, timeout = 10000) {
    await this.#ready(timeout);
    const rid = ++this.#rid;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.#pending.delete(rid); reject(new Error('The relay did not answer. Try again.')); }, timeout);
      this.#pending.set(rid, { resolve: (m) => { clearTimeout(t); resolve(m); }, reject: (e) => { clearTimeout(t); reject(e); } });
      try { this.#ws.send(JSON.stringify({ ...obj, rid })); } catch { this.#pending.delete(rid); clearTimeout(t); reject(new Error('Connection lost. Try again.')); }
    });
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#timer); clearInterval(this.#ping); clearTimeout(this.#pongDue);
    removeEventListener('online', this.#wake);
    document.removeEventListener('visibilitychange', this.#wake);
    try { this.#ws?.close(1000); } catch { /* already closed */ }
    this.#ws = null;
  }
}
