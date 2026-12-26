// Deadrop relay: a blind store-and-forward mailbox.
//
// It never sees keys, names or plaintext. A mailbox is a Durable Object addressed by a random id.
// The owner authenticates with a bearer token (only its SHA-256 is stored) over one WebSocket and
// hands out per-contact send tokens. Anyone holding a send token may drop ciphertext into the
// mailbox; the relay keeps it until the owner acknowledges it, or for 30 days.
//
//   GET  /relay/v1/ws           owner WebSocket; mailbox id in Sec-WebSocket-Protocol ("deadrop.<sid>")
//   POST /relay/v1/bundle       body = sid(16) | tok(16): the encrypted invite bundle published under a token
//   POST /relay/v1/send         body = sid(16) | tok(16) | ciphertext: deliver one message
//                               ("?quiet": deliver without a push, for read/delivery receipts)
//   POST /relay/v1/blob/put     body = sid(16) | tok(16) | blob id(16) | chunk index(4) | ciphertext: store one file chunk
//   POST /relay/v1/blob/get     body = sid(16) | blob id(16) | chunk index(4): fetch one file chunk
//   GET  /relay/v1/push/key     the relay's VAPID public key (base64url), for Web Push subscriptions
//   POST /relay/v1/report       an abuse report the user chose to send (see src/reports.js, also operator routes)
//   GET  /relay/v1/app/ios      { version, url } of the iPhone app in the App Store, for the app's "Update now" banner
//   (native apps send "fcm:<token>" as their push endpoint; see src/fcm.js)
//
// Nothing to hand over: this file must never log (a test enforces it), mailbox ids and tokens
// travel in headers and bodies rather than URLs so they cannot show up in any URL-level log, no
// IP address is read or stored, and stored times are rounded to the day.

import { DurableObject } from 'cloudflare:workers';
import { validEndpoint, generateVapid, pingMailbox, sendPush } from './push.js';
import { sendFcm, FCM_PREFIX } from './fcm.js';
import { storeVersion } from './appstore.js';
import { handleReports } from './reports.js';
export { Reports } from './reports.js';

const PROTO = /^deadrop\.([A-Za-z0-9_-]{22})$/;
const DAY = 86400e3;
// Encrypted file chunks, held for the mailbox owner to fetch. The caps bound what one mailbox can cost to store.
const CHUNK_MAX = 1024 * 1024 + 16;  // one encrypted chunk
const BLOB_CHUNKS = 64;              // chunks per file (about 50 MB plus padding)
const BLOB_QUOTA = 200 * 1024 * 1024; // bytes of file chunks waiting in one mailbox
const SENDER_QUOTA = 128 * 1024 * 1024; // of those, bytes from any one sender (send token): two of the largest files, so one contact cannot fill a mailbox
const BLOB_TTL = 7 * DAY;
// Bytes of file chunks waiting across the whole relay: a hard ceiling on storage cost. Full, it is
// about 50 GB of SQLite storage, roughly $10 a month at Cloudflare's $0.20 per GB-month.
const BLOB_BUDGET = 50 * 1024 * 1024 * 1024;
const u32 = (b, off) => new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(off, false);
const today = () => Math.floor(Date.now() / DAY) * DAY;
const ID = /^[A-Za-z0-9_-]{22}$/;

const MAX_MESSAGE = 64 * 1024;       // bytes of ciphertext per message
const MAX_BUNDLE = 4096;
const MAX_QUEUED = 1000;             // undelivered messages per mailbox
const MAX_TOKENS = 5000;             // send tokens per mailbox: one per contact device (up to 5 each), plus invites
const MAX_FRAME = 16 * 1024;         // owner control frames
const MESSAGE_TTL = 30 * 86400e3;
const IDLE_TTL = 180 * 86400e3;      // an untouched mailbox is erased after this
const SWEEP_EVERY = 86400e3;
const ACK_WAIT = 2000;               // ms a live socket gets to acknowledge a message before the owner is pushed anyway
const MAX_TIME = 8640000000000000;   // the last time a Date can hold: "muted always"
const SEQ_BLOCK = 1000;              // message ids are reserved on disk this many at a time (see Mailbox.#queue)

// Rate limits (Workers Rate Limiting bindings, see wrangler.jsonc). Keys are mailbox ids and send
// tokens, never an address. The counts are per Cloudflare location and approximate: they stop
// floods and runaway scripts, not a determined attacker. A missing binding (an older config) allows all.
async function allowed(limiter, key) {
  if (!limiter) return true;
  try { return (await limiter.limit({ key })).success; } catch { return true; }
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};
const reply = (status, body = null) => new Response(body, { status, headers: { ...CORS, 'Cache-Control': 'no-store' } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/relay/')) return env.ASSETS.fetch(request);
    if (request.method === 'OPTIONS') return reply(204);
    if (url.pathname === '/relay/v1/push/key') {
      if (request.method !== 'GET') return reply(405);
      const pub = await env.PUSH_CONFIG.get(env.PUSH_CONFIG.idFromName('v1')).publicKey();
      return new Response(pub, { headers: { ...CORS, 'Cache-Control': 'public, max-age=3600', 'Content-Type': 'text/plain' } });
    }
    if (url.pathname === '/relay/v1/app/ios') {
      if (request.method !== 'GET') return reply(405);
      const found = storeVersion();
      return new Response(JSON.stringify(found), { headers: { ...CORS, 'Cache-Control': found.version ? 'public, max-age=3600' : 'no-store', 'Content-Type': 'application/json' } });
    }
    const mailbox = (sid) => env.MAILBOX.get(env.MAILBOX.idFromName(sid));
    if (url.pathname === '/relay/v1/report' || url.pathname.startsWith('/relay/v1/reports')) return handleReports(request, env, url, reply, mailbox);

    if (url.pathname === '/relay/v1/ws') {
      const m = PROTO.exec(request.headers.get('Sec-WebSocket-Protocol') || '');
      if (request.method !== 'GET' || request.headers.get('Upgrade') !== 'websocket' || !m) return reply(426);
      if (!(await allowed(env.MAILBOX_LIMIT, 'ws:' + m[1]))) return reply(429);
      return mailbox(m[1]).fetch(request);
    }
    if (url.pathname === '/relay/v1/blob/put' || url.pathname === '/relay/v1/blob/get') {
      if (request.method !== 'POST') return reply(405);
      if (Number(request.headers.get('Content-Length') || 0) > CHUNK_MAX + 52) return reply(413);
      const b = new Uint8Array(await request.arrayBuffer());
      if (url.pathname === '/relay/v1/blob/get') {
        if (b.length !== 36) return reply(400);
        if (!(await allowed(env.FILE_LIMIT, 'get:' + b64u(b.subarray(0, 16))))) return reply(429);
        const chunk = await mailbox(b64u(b.subarray(0, 16))).blobGet(b64u(b.subarray(16, 32)), u32(b, 32));
        return chunk ? reply(200, chunk) : reply(404);
      }
      if (b.length <= 52) return reply(400);
      if (b.length > CHUNK_MAX + 52) return reply(413);
      const putTok = b64u(b.subarray(16, 32));
      if (!(await allowed(env.FILE_LIMIT, 'put:' + putTok))) return reply(429);
      // A refusal says why in the body ("mailbox-full", "sender-full", "relay-full"), so the app can say it plainly.
      const r = await mailbox(b64u(b.subarray(0, 16))).blobPut(putTok, b64u(b.subarray(32, 48)), u32(b, 48), b.slice(52));
      const [status, why] = Array.isArray(r) ? r : [r];   // a mailbox still on the previous code answers a bare status
      return reply(status, why || null);
    }
    if (url.pathname !== '/relay/v1/send' && url.pathname !== '/relay/v1/bundle') return reply(404);
    if (request.method !== 'POST') return reply(405);
    if (Number(request.headers.get('Content-Length') || 0) > MAX_MESSAGE + 32) return reply(413);
    const body = new Uint8Array(await request.arrayBuffer());
    if (body.length < 32) return reply(400);
    const sid = b64u(body.subarray(0, 16)), tok = b64u(body.subarray(16, 32));
    if (url.pathname === '/relay/v1/bundle') {
      if (!(await allowed(env.MAILBOX_LIMIT, 'bundle:' + sid))) return reply(429);
      const bundle = body.length === 32 ? await mailbox(sid).bundle(tok) : null;
      return bundle ? reply(200, bundle) : reply(404);
    }
    if (body.length === 32) return reply(400);
    if (body.length > MAX_MESSAGE + 32) return reply(413);
    // 429 is "busy, try later" to the apps: they keep the message and retry (build 16 included).
    if (!(await allowed(env.SENDER_LIMIT, tok)) || !(await allowed(env.MAILBOX_LIMIT, 'send:' + sid))) return reply(429);
    return reply(await mailbox(sid).deliver(tok, body.slice(32), url.origin, url.searchParams.has('quiet')));
  },
};

const b64u = (bytes) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const unb64u = (str) => Uint8Array.from(atob(str.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const seqKey = (n) => 'm:' + String(n).padStart(16, '0');

// Holds the relay's one VAPID key pair, made on first use. Only the Mailbox objects read the private half.
export class PushConfig extends DurableObject {
  async #keys() {
    let keys = await this.ctx.storage.get('vapid');
    if (!keys) {
      // Serialise first use so two callers cannot end up with different pairs.
      await this.ctx.blockConcurrencyWhile(async () => {
        keys = await this.ctx.storage.get('vapid');
        if (!keys) { keys = await generateVapid(); await this.ctx.storage.put('vapid', keys); }
      });
    }
    return keys;
  }
  async publicKey() { return (await this.#keys()).pub; }

  // The relay-wide file budget lives here because this is the one object every mailbox can reach.
  /** Claim `bytes` of the relay-wide file budget. False when the relay is full. */
  async reserve(bytes) {
    const total = (await this.ctx.storage.get('blobTotal')) || 0;
    if (total + bytes > BLOB_BUDGET) return false;
    await this.ctx.storage.put('blobTotal', total + bytes);
    return true;
  }
  async release(bytes) {
    const total = (await this.ctx.storage.get('blobTotal')) || 0;
    await this.ctx.storage.put('blobTotal', Math.max(0, total - bytes));
  }
  async keys() { return this.#keys(); }
}

export class Mailbox extends DurableObject {
  #vapid = null;
  #pushLast = 0;
  // Queued-message bookkeeping, kept in memory so a message costs one row write to store and one to
  // acknowledge. { next, hi, count }: the next message id, the highest id reserved on disk ('seqHi'),
  // and how many messages are waiting. Rebuilt from storage when the object wakes.
  #q = null;

  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  /** Owner WebSocket. The worker has already checked the upgrade and the subprotocol. */
  async fetch(request) {
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ origin: new URL(request.url).origin });   // the relay's own address, for the VAPID claim in a push test
    return new Response(null, { status: 101, webSocket: client, headers: { 'Sec-WebSocket-Protocol': request.headers.get('Sec-WebSocket-Protocol') } });
  }

  /** The encrypted invite bundle published under a send token, or null. */
  async bundle(tok) {
    return (await this.ctx.storage.get('b:' + tok)) || null;
  }

  /**
   * The queue bookkeeping, loaded once per wake. Ids must never repeat while an owner might still
   * acknowledge an old one, so after a restart they continue past the last reserved block. Counting
   * the waiting messages reads their rows (cheap) instead of writing a counter on every message.
   */
  #queue() {
    this.#q ??= (async () => {
      const store = this.ctx.storage;
      let last = 0, count = 0, after = 'm:';
      for (;;) {
        const page = await store.list({ prefix: 'm:', startAfter: after, limit: 50 });
        if (page.size === 0) break;
        for (const key of page.keys()) { after = key; count++; }
        last = Number(after.slice(2));
      }
      const old = (await store.get('stats'))?.seq || 0;   // the per-message counter before 'seqHi' existed
      const hi = Math.max(last, old, (await store.get('seqHi')) || 0);
      return { next: hi + 1, hi, count };
    })().catch((e) => { this.#q = null; throw e; });
    return this.#q;
  }

  /**
   * Store one ciphertext and hand it to the owner's socket. Pushes the owner's device unless `quiet`
   * (the sender's app marks receipts quiet: nobody wants a notification because a message was read) or the
   * owner has muted this sender. The sender gets the same answer either way.
   * Resolves to an HTTP status.
   */
  async deliver(tok, body, relayOrigin, quiet = false) {
    const store = this.ctx.storage;
    const grant = await store.get('t:' + tok);   // 1, or when the owner's mute of this sender ends
    if (!grant) return 404;
    const q = await this.#queue();
    if (q.count >= MAX_QUEUED) return 507;
    const id = q.next++;
    q.count++;
    const puts = { [seqKey(id)]: { k: tok, d: body, ts: today() } };
    if (id > q.hi) { q.hi = id + SEQ_BLOCK - 1; puts.seqHi = q.hi; }
    await store.put(puts);
    await this.#ensureAlarm();
    const frame = JSON.stringify({ t: 'msg', id, k: tok, d: b64u(body) });
    let live = 0;
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.deserializeAttachment()?.ok) { try { ws.send(frame); live++; } catch { /* socket is gone */ } }
    }
    // Not awaited: the sender must not be able to tell from timing whether the owner is offline.
    // A socket can look open while its device is asleep (a phone suspends a backgrounded app before its
    // close frame goes out), so a message handed to a socket still gets a push if it is not acknowledged soon.
    if (!quiet && !(grant > Date.now())) this.ctx.waitUntil(live ? this.#pushIfUnacked(seqKey(id), relayOrigin) : this.#push(relayOrigin));
    return 202;
  }

  #push(relayOrigin) {
    return pingMailbox({ store: this.#pushStore(), getKeys: () => this.#keys(), relayOrigin, fcmAccount: this.env.FCM_SERVICE_ACCOUNT });
  }

  async #pushIfUnacked(key, relayOrigin) {
    await new Promise((r) => setTimeout(r, ACK_WAIT));
    if (await this.ctx.storage.get(key)) await this.#push(relayOrigin);
  }

  /**
   * Store one encrypted file chunk for the owner. Only someone holding a send token for this mailbox may.
   * Resolves to [HTTP status, reason]; the reason tells the sender's app which limit refused it.
   */
  async blobPut(tok, id, index, data) {
    const store = this.ctx.storage;
    if (!(await store.get('t:' + tok))) return [404];
    if (index >= BLOB_CHUNKS) return [413];
    const meta = (await store.get('fm:' + id)) || { k: tok, ts: today(), sizes: {} };
    if (meta.k !== tok) return [404];                     // a blob belongs to the token that started it
    const stats = (await store.get('stats')) || {};
    const grow = data.length - (meta.sizes[index] || 0);  // re-sending a chunk replaces it
    const used = (stats.blob || 0) + grow;
    if (used > BLOB_QUOTA) return [507, 'mailbox-full'];
    const senders = stats.senders || {};                  // bytes waiting per send token
    const mine = (senders[tok] || 0) + grow;
    if (mine > SENDER_QUOTA) return [507, 'sender-full'];
    if (grow > 0 && !(await this.#config().reserve(grow))) return [507, 'relay-full'];   // the whole relay is at its file ceiling
    meta.sizes[index] = data.length;
    stats.blob = used;
    senders[tok] = mine;
    stats.senders = senders;
    await store.put({ ['f:' + id + ':' + String(index).padStart(2, '0')]: data, ['fm:' + id]: meta, stats });
    await this.#ensureAlarm();
    return [201];
  }

  /** One stored file chunk, or null. The blob id is a secret only the sender and the owner know. */
  async blobGet(id, index) {
    return index < BLOB_CHUNKS ? (await this.ctx.storage.get('f:' + id + ':' + String(index).padStart(2, '0'))) || null : null;
  }

  async #blobDrop(id) {
    const store = this.ctx.storage;
    const meta = await store.get('fm:' + id);
    if (!meta) return;
    const keys = [...(await store.list({ prefix: 'f:' + id + ':' })).keys()];
    await store.delete([...keys, 'fm:' + id]);
    const stats = await store.get('stats');
    const freed = Object.values(meta.sizes).reduce((a, b) => a + b, 0);
    if (stats) {
      stats.blob = Math.max(0, (stats.blob || 0) - freed);
      if (stats.senders) {   // files stored before per-sender counts existed have no entry: nothing to take off
        const left = (stats.senders[meta.k] || 0) - freed;
        if (left > 0) stats.senders[meta.k] = left; else delete stats.senders[meta.k];
      }
      await store.put('stats', stats);
    }
    await this.#config().release(freed);
  }

  #config() { return this.env.PUSH_CONFIG.get(this.env.PUSH_CONFIG.idFromName('v1')); }

  /** Operator action on an abuse report: erase this mailbox and drop its owner's connection. */
  async close() {
    await this.ctx.storage.deleteAlarm();
    await this.#erase();
    for (const s of this.ctx.getWebSockets()) s.close(4410, 'destroyed');
  }

  /** Erase the whole mailbox, giving its share of the file budget back first. */
  async #erase() {
    const held = (await this.ctx.storage.get('stats'))?.blob || 0;
    if (held) await this.#config().release(held);
    await this.ctx.storage.deleteAll();
    this.#q = null;
  }

  /** Storage as the push code sees it, with the last-push time kept in memory only (no precise times on disk). */
  #pushStore() {
    const store = this.ctx.storage;
    return {
      get: (k) => (k === 'pushLast' ? this.#pushLast : store.get(k)),
      put: (k, v) => { if (k === 'pushLast') this.#pushLast = v; else return store.put(k, v); },
      delete: (k) => { this.#pushLast = 0; return store.delete([k].flat().filter((x) => x !== 'pushLast')); },
    };
  }

  async webSocketMessage(ws, data) {
    if (typeof data !== 'string' || data.length > MAX_FRAME) return ws.close(4400, 'bad frame');
    let msg;
    try { msg = JSON.parse(data); } catch { return ws.close(4400, 'bad frame'); }
    const store = this.ctx.storage;
    const authed = ws.deserializeAttachment()?.ok === true;

    if (msg.t === 'auth') {
      if (typeof msg.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(msg.token)) return ws.close(4401, 'unauthorized');
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', unb64u(msg.token)));
      const known = await store.get('auth');
      if (!known) {
        await store.put({ auth: hash, seen: today() });
      } else if (known.length !== hash.length || !crypto.subtle.timingSafeEqual(known, hash)) {
        return ws.close(4401, 'unauthorized');
      } else {
        if ((await store.get('seen')) !== today()) await store.put('seen', today());
      }
      ws.serializeAttachment({ ok: true, origin: ws.deserializeAttachment()?.origin });
      await this.#ensureAlarm();
      ws.send(JSON.stringify({ t: 'ready' }));
      let after = 'm:';
      for (;;) {
        const page = await store.list({ prefix: 'm:', startAfter: after, limit: 50 });
        if (page.size === 0) break;
        for (const [key, m] of page) {
          ws.send(JSON.stringify({ t: 'msg', id: Number(key.slice(2)), k: m.k, d: b64u(m.d) }));
          after = key;
        }
      }
      return;
    }
    if (!authed) return ws.close(4401, 'unauthorized');

    const ok = (extra) => ws.send(JSON.stringify({ t: 'ok', rid: msg.rid, ...extra }));
    const fail = (error) => ws.send(JSON.stringify({ t: 'err', rid: msg.rid, error }));
    const tok = msg.tok;
    const tokOk = typeof tok === 'string' && ID.test(tok);

    switch (msg.t) {
      case 'ack': {
        if (!Number.isSafeInteger(msg.id)) return;
        const q = await this.#queue();
        if (await store.delete(seqKey(msg.id))) q.count = Math.max(0, q.count - 1);
        return;
      }
      case 'grant': {
        if (!tokOk) return fail('bad token');
        const held = await store.get('t:' + tok);
        const puts = { ['t:' + tok]: held || 1 };
        if (msg.bundle !== undefined) {
          if (typeof msg.bundle !== 'string' || msg.bundle.length > MAX_BUNDLE * 2) return fail('bad bundle');
          let bundle;
          try { bundle = unb64u(msg.bundle); } catch { return fail('bad bundle'); }
          if (bundle.length > MAX_BUNDLE) return fail('bad bundle');
          puts['b:' + tok] = bundle;
        }
        if (!held) {
          const tokens = await store.list({ prefix: 't:', limit: MAX_TOKENS + 1 });
          if (tokens.size >= MAX_TOKENS) return fail('too many tokens');
        }
        await store.put(puts);
        return ok();
      }
      case 'unbundle':
        if (!tokOk) return fail('bad token');
        await store.delete('b:' + tok);
        return ok();
      case 'revoke':
        if (!tokOk) return fail('bad token');
        await store.delete(['t:' + tok, 'b:' + tok]);
        return ok();
      case 'mute': {   // no pushes for messages on this send token until a time, or 0 to push again
        if (!tokOk) return fail('bad token');
        if (!Number.isSafeInteger(msg.until) || msg.until < 0 || msg.until > MAX_TIME) return fail('bad time');
        const held = await store.get('t:' + tok);
        const next = msg.until > Date.now() ? msg.until : 1;
        if (held && held !== next) await store.put('t:' + tok, next);   // a token that is gone needs no mute
        return ok();
      }
      case 'push-set':
        if (!validEndpoint(msg.endpoint)) return fail('bad endpoint');
        this.#pushLast = 0;
        await store.put('push', msg.endpoint);
        return ok();
      case 'push-test': {   // Settings: send one alert now and report what the push service said
        const endpoint = await store.get('push');
        if (!endpoint) return ok({ result: 'none' });
        const { status, reason } = endpoint.startsWith(FCM_PREFIX)
          ? await sendFcm(endpoint, this.env.FCM_SERVICE_ACCOUNT)
          : await sendPush(endpoint, await this.#keys(), ws.deserializeAttachment()?.origin || 'https://deadrop.tonysapps.info');
        return ok({ result: status >= 200 && status < 300 ? 'sent' : 'failed', status, reason: reason || null });
      }
      case 'push-clear':
        this.#pushLast = 0;
        await store.delete('push');
        return ok();
      case 'blob-del':
        if (typeof msg.id !== 'string' || !ID.test(msg.id)) return fail('bad id');
        await this.#blobDrop(msg.id);
        return ok();
      case 'destroy':
        await store.deleteAlarm();
        await this.#erase();
        ok();
        for (const s of this.ctx.getWebSockets()) s.close(4410, 'destroyed');
        return;
      default:
        return fail('unknown request');
    }
  }

  async #keys() {
    this.#vapid ??= await this.#config().keys();
    return this.#vapid;
  }

  webSocketClose(ws, code) {
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code); } catch { /* already closed */ }
  }

  async #ensureAlarm() {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + SWEEP_EVERY);
  }

  async alarm() {
    const store = this.ctx.storage;
    const now = Date.now();
    const seen = (await store.get('seen')) || 0;
    if (now - seen > IDLE_TTL && this.ctx.getWebSockets().length === 0) {
      await this.#erase();
      return;
    }
    const q = await this.#queue();   // loaded first, so the count it holds and the deletes below agree
    // Messages are stored in arrival order, so expired ones are always at the front.
    let removed = 0;
    for (;;) {
      const page = await store.list({ prefix: 'm:', limit: 100 });
      const expired = [...page].filter(([, m]) => now - m.ts > MESSAGE_TTL).map(([k]) => k);
      if (expired.length) { await store.delete(expired); removed += expired.length; }
      if (expired.length < 100) break;
    }
    if (removed) q.count = Math.max(0, q.count - removed);
    for (const [key, meta] of await store.list({ prefix: 'fm:' })) {
      if (now - meta.ts > BLOB_TTL) await this.#blobDrop(key.slice(3));
    }
    await store.setAlarm(now + SWEEP_EVERY);
  }
}
