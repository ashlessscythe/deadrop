// Start the relay first (npx wrangler dev --port 8791), then: node test/relay.test.mjs [http://127.0.0.1:8791]
import assert from 'node:assert/strict';
import { b64u, unb64u, randomBytes, equal, concat } from '../public/core/bytes.js';

const base = process.argv[2] || 'http://127.0.0.1:8791';
const id = () => b64u(randomBytes(16));

function connect(sid) {
  const ws = new WebSocket(base.replace(/^http/, 'ws') + '/relay/v1/ws', ['deadrop.' + sid]);
  const inbox = [], waiters = [];
  ws.onmessage = (e) => { const m = JSON.parse(e.data); const w = waiters.shift(); w ? w(m) : inbox.push(m); };
  const closed = new Promise((r) => { ws.onclose = (e) => r(e.code); });
  return {
    ws, closed,
    open: new Promise((r, j) => { ws.onopen = r; ws.onerror = j; }),
    send: (o) => ws.send(JSON.stringify(o)),
    next: () => (inbox.length ? Promise.resolve(inbox.shift()) : new Promise((r) => waiters.push(r))),
  };
}
const post = (sid, tok, body) => fetch(`${base}/relay/v1/send`, { method: 'POST', body: concat(unb64u(sid), unb64u(tok), body) });
const bundleOf = (sid, tok) => fetch(`${base}/relay/v1/bundle`, { method: 'POST', body: concat(unb64u(sid), unb64u(tok)) });

const sid = id(), token = b64u(randomBytes(32)), tok = id();
const c = connect(sid);
await c.open;

// Nothing works before auth.
c.send({ t: 'grant', rid: 1, tok });
assert.equal(await c.closed, 4401);

const o = connect(sid);
await o.open;
o.send({ t: 'auth', token });
assert.deepEqual(await o.next(), { t: 'ready' });

// A different token cannot open an existing mailbox.
const thief = connect(sid);
await thief.open;
thief.send({ t: 'auth', token: b64u(randomBytes(32)) });
assert.equal(await thief.closed, 4401);

// Unknown send tokens are refused; granted ones are accepted and pushed live.
assert.equal((await post(sid, tok, new Uint8Array([1]))).status, 404);
const bundle = randomBytes(1300);
o.send({ t: 'grant', rid: 2, tok, bundle: b64u(bundle) });
assert.deepEqual(await o.next(), { t: 'ok', rid: 2 });
const got = await bundleOf(sid, tok);
assert.equal(got.status, 200);
assert.equal(got.headers.get('access-control-allow-origin'), '*');
assert.ok(equal(new Uint8Array(await got.arrayBuffer()), bundle));

const body = randomBytes(300);
assert.equal((await post(sid, tok, body)).status, 202);
const m1 = await o.next();
assert.equal(m1.t, 'msg'); assert.equal(m1.k, tok); assert.ok(equal(unb64u(m1.d), body));

assert.equal((await post(sid, tok, new Uint8Array(0))).status, 400);
assert.equal((await post(sid, tok, new Uint8Array(64 * 1024 + 1))).status, 413);
assert.equal((await fetch(`${base}/relay/v1/send`)).status, 405);
assert.equal((await fetch(`${base}/relay/v1/send`, { method: 'POST', body: new Uint8Array(20) })).status, 400);
assert.equal((await fetch(`${base}/relay/v1/mb/${sid}/m/${tok}`, { method: 'POST', body })).status, 404);   // ids are never accepted in a URL

// Offline delivery: unacknowledged messages come back in order after reconnecting; acked ones do not.
o.ws.close();
await o.closed;
await post(sid, tok, new Uint8Array([2]));
await post(sid, tok, new Uint8Array([3]));
const o2 = connect(sid);
await o2.open;
o2.send({ t: 'auth', token });
assert.equal((await o2.next()).t, 'ready');
const again = [await o2.next(), await o2.next(), await o2.next()];
assert.deepEqual(again.map((m) => unb64u(m.d)[0]), [body[0], 2, 3]);
for (const m of again.slice(0, 2)) o2.send({ t: 'ack', id: m.id });
o2.send({ t: 'unbundle', rid: 3, tok });
assert.deepEqual(await o2.next(), { t: 'ok', rid: 3 });
assert.equal((await bundleOf(sid, tok)).status, 404);
o2.ws.close();
await o2.closed;

const o3 = connect(sid);
await o3.open;
o3.send({ t: 'auth', token });
assert.equal((await o3.next()).t, 'ready');
assert.equal(unb64u((await o3.next()).d)[0], 3);

// File chunks: only a holder of a send token may store them; the blob id is the capability to read them.
const u32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, false); return b; };
const blobPut = (sid, tok, id, i, data) => fetch(`${base}/relay/v1/blob/put`, { method: 'POST', body: concat(unb64u(sid), unb64u(tok), unb64u(id), u32(i), data) });
const blobGet = (sid, id, i) => fetch(`${base}/relay/v1/blob/get`, { method: 'POST', body: concat(unb64u(sid), unb64u(id), u32(i)) });
const big = (len) => { const out = new Uint8Array(len); for (let o = 0; o < len; o += 65536) crypto.getRandomValues(out.subarray(o, Math.min(len, o + 65536))); return out; };
const blob = id(), c0 = big(1024 * 1024 + 16), c1 = randomBytes(5000);
assert.equal((await blobPut(sid, id(), blob, 0, c1)).status, 404, 'unknown send token');
assert.equal((await blobPut(sid, tok, blob, 0, c0)).status, 201);
assert.equal((await blobPut(sid, tok, blob, 1, c1)).status, 201);
assert.equal((await blobPut(sid, tok, blob, 1, c1)).status, 201, 're-sending a chunk is allowed');
assert.equal((await blobPut(sid, tok, blob, 64, c1)).status, 413, 'chunk index past the cap');
assert.equal((await blobPut(sid, tok, blob, 2, new Uint8Array(1024 * 1024 + 17))).status, 413, 'chunk too large');
assert.equal((await blobPut(sid, tok, blob, 2, new Uint8Array(0))).status, 400);
assert.ok(equal(new Uint8Array(await (await blobGet(sid, blob, 0)).arrayBuffer()), c0));
assert.ok(equal(new Uint8Array(await (await blobGet(sid, blob, 1)).arrayBuffer()), c1));
assert.equal((await blobGet(sid, blob, 2)).status, 404);
assert.equal((await blobGet(sid, id(), 0)).status, 404, 'a guessed blob id finds nothing');
assert.equal((await blobGet(id(), blob, 0)).status, 404, 'a blob is only in the mailbox it was sent to');
assert.equal((await fetch(`${base}/relay/v1/blob/get`)).status, 405);
o3.send({ t: 'blob-del', rid: 30, id: blob });
assert.deepEqual(await o3.next(), { t: 'ok', rid: 30 });
assert.equal((await blobGet(sid, blob, 0)).status, 404, 'deleted once the owner has it');
assert.equal((await blobGet(sid, blob, 1)).status, 404);

// Revoking a token blocks that sender; destroying the mailbox erases it.
o3.send({ t: 'revoke', rid: 4, tok });
assert.deepEqual(await o3.next(), { t: 'ok', rid: 4 });
assert.equal((await post(sid, tok, body)).status, 404);
o3.send({ t: 'destroy', rid: 5 });
assert.deepEqual(await o3.next(), { t: 'ok', rid: 5 });
assert.equal(await o3.closed, 4410);
const fresh = connect(sid);
await fresh.open;
fresh.send({ t: 'auth', token: b64u(randomBytes(32)) });   // the address is free again and empty
assert.deepEqual(await fresh.next(), { t: 'ready' });
fresh.ws.close();

// Push: the public key is a 65-byte uncompressed P-256 point, stable across calls, readable cross-origin.
const keyRes = await fetch(`${base}/relay/v1/push/key`);
assert.equal(keyRes.status, 200);
assert.equal(keyRes.headers.get('access-control-allow-origin'), '*');
const pushKey = unb64u((await keyRes.text()).trim());
assert.equal(pushKey.length, 65); assert.equal(pushKey[0], 4);
assert.ok(equal(unb64u((await (await fetch(`${base}/relay/v1/push/key`)).text()).trim()), pushKey));
assert.equal((await fetch(`${base}/relay/v1/push/key`, { method: 'POST' })).status, 405);

// push-set needs auth, refuses endpoints off the allow-list or without https, and round-trips with push-clear.
const sid2 = id(), token2 = b64u(randomBytes(32));
const p = connect(sid2);
await p.open;
p.send({ t: 'auth', token: token2 });
assert.deepEqual(await p.next(), { t: 'ready' });
const good = 'https://fcm.googleapis.com/fcm/send/abc:def';
let rid = 100;
for (const bad of ['http://fcm.googleapis.com/x', 'https://evil.example/x', 'https://fcm.googleapis.com.evil.example/x', 'https://evilfcm.googleapis.com.example/x',
  'https://user:pw@fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'https://127.0.0.1/x', 'ftp://push.apple.com/x', 'not a url', '', 7, null, { a: 1 }]) {
  p.send({ t: 'push-set', rid: ++rid, endpoint: bad });
  assert.deepEqual(await p.next(), { t: 'err', rid, error: 'bad endpoint' }, String(bad));
}
p.send({ t: 'push-set', rid: ++rid });
assert.equal((await p.next()).t, 'err');
for (const okEp of [good, 'https://updates.push.services.mozilla.com/wpush/v2/xyz', 'https://web.push.apple.com/abc', 'https://wns2-par02p.notify.windows.com/?token=x']) {
  p.send({ t: 'push-set', rid: ++rid, endpoint: okEp });
  assert.deepEqual(await p.next(), { t: 'ok', rid });
}
// With a subscription set and no socket open, a delivery still succeeds even if the push service is unreachable or rejects us.
const ptok = id();
p.send({ t: 'grant', rid: ++rid, tok: ptok });
assert.deepEqual(await p.next(), { t: 'ok', rid });
p.send({ t: 'push-set', rid: ++rid, endpoint: good });
assert.deepEqual(await p.next(), { t: 'ok', rid });
p.ws.close();
await p.closed;
assert.equal((await post(sid2, ptok, new Uint8Array([9]))).status, 202);
// A quiet delivery (receipts) is stored and delivered the same way; it just skips the push.
assert.equal((await fetch(`${base}/relay/v1/send?quiet`, { method: 'POST', body: concat(unb64u(sid2), unb64u(ptok), new Uint8Array([10])) })).status, 202);
const p2 = connect(sid2);
await p2.open;
p2.send({ t: 'auth', token: token2 });
assert.deepEqual(await p2.next(), { t: 'ready' });
assert.equal(unb64u((await p2.next()).d)[0], 9);
assert.equal(unb64u((await p2.next()).d)[0], 10);
p2.send({ t: 'push-clear', rid: ++rid });
assert.deepEqual(await p2.next(), { t: 'ok', rid });
p2.send({ t: 'push-clear', rid: ++rid });
assert.deepEqual(await p2.next(), { t: 'ok', rid });
const nopush = connect(sid2);
await nopush.open;
nopush.send({ t: 'push-set', rid: 1, endpoint: good });
assert.equal(await nopush.closed, 4401);
p2.send({ t: "destroy", rid: ++rid });
await p2.next();

// Muting a sender: a granted token stays usable, whatever the mute; bad times are refused; an unknown token is
// answered the same and does not become a way in. (That a mute skips the push is in test/mute-relay.test.mjs.)
{
  const ms = id(), mtok = id();
  const q = connect(ms);
  await q.open;
  q.send({ t: 'auth', token: b64u(randomBytes(32)) });
  assert.deepEqual(await q.next(), { t: 'ready' });
  q.send({ t: 'mute', rid: 1, tok: mtok, until: Date.now() + 3600e3 });
  assert.deepEqual(await q.next(), { t: 'ok', rid: 1 });
  assert.equal((await post(ms, mtok, new Uint8Array([1]))).status, 404, 'muting grants nothing');
  q.send({ t: 'grant', rid: 2, tok: mtok });
  assert.deepEqual(await q.next(), { t: 'ok', rid: 2 });
  let r = 2;
  for (const until of [-1, 1.5, 'x', null, undefined, 8640000000000001]) {
    q.send({ t: 'mute', rid: ++r, tok: mtok, until });
    assert.deepEqual(await q.next(), { t: 'err', rid: r, error: 'bad time' }, String(until));
  }
  for (const until of [8640000000000000, Date.now() + 60e3, 5, 0]) {
    q.send({ t: 'mute', rid: ++r, tok: mtok, until });
    assert.deepEqual(await q.next(), { t: 'ok', rid: r });
    assert.equal((await post(ms, mtok, new Uint8Array([2]))).status, 202, 'a muted sender still delivers');
    assert.equal((await q.next()).t, 'msg');
  }
  q.send({ t: 'destroy', rid: ++r });
  await q.next();
}

// Message ids keep increasing after messages are acknowledged and after the owner reconnects,
// so a late ack can never remove a newer message.
{
  const qs = id(), qtoken = b64u(randomBytes(32)), qtok = id();
  const q = connect(qs);
  await q.open;
  q.send({ t: 'auth', token: qtoken });
  assert.deepEqual(await q.next(), { t: 'ready' });
  q.send({ t: 'grant', rid: 1, tok: qtok });
  assert.deepEqual(await q.next(), { t: 'ok', rid: 1 });
  const ids = [];
  for (let i = 0; i < 3; i++) {
    assert.equal((await post(qs, qtok, new Uint8Array([i]))).status, 202);
    const m = await q.next();
    ids.push(m.id);
    q.send({ t: 'ack', id: m.id });
  }
  q.ws.close();
  await q.closed;
  assert.equal((await post(qs, qtok, new Uint8Array([7]))).status, 202);
  const q2 = connect(qs);
  await q2.open;
  q2.send({ t: 'auth', token: qtoken });
  assert.deepEqual(await q2.next(), { t: 'ready' });
  const late = await q2.next();
  assert.equal(unb64u(late.d)[0], 7, 'acknowledged messages are not sent again');
  ids.push(late.id);
  for (let i = 1; i < ids.length; i++) assert.ok(ids[i] > ids[i - 1], 'ids only go up');
  q2.send({ t: 'ack', id: ids[0] });   // a stale ack touches nothing
  q2.ws.close();
  await q2.closed;
  const q3 = connect(qs);
  await q3.open;
  q3.send({ t: 'auth', token: qtoken });
  assert.deepEqual(await q3.next(), { t: 'ready' });
  assert.equal((await q3.next()).id, late.id, 'still waiting until acknowledged itself');

  // One sender (send token) is rate limited: a script hammering a mailbox gets 429 ("busy, try later").
  // The limit (120 a minute) counts in fixed one-minute windows, so a run that crosses a minute boundary can
  // split the flood between two windows: 241 sends always put more than 120 into one of them. Stop at the first 429.
  let busy = 0;
  for (let i = 0; i < 2 * 120 + 1 && !busy; i++) if ((await post(qs, qtok, new Uint8Array([1]))).status === 429) busy++;
  assert.ok(busy > 0, 'a flood from one sender is slowed down');

  // File limits say which one was hit: one sender may hold 128 MB in a mailbox, the mailbox 200 MB.
  const ft1 = id(), ft2 = id();
  for (const [r, t] of [[2, ft1], [3, ft2]]) { q3.send({ t: 'grant', rid: r, tok: t }); while ((await q3.next()).t !== 'ok'); }
  const chunk = big(1024 * 1024 + 16);
  const fill = async (tok, chunks) => {
    let res;
    for (let n = 0; n < chunks; n++) {
      res = await blobPut(qs, tok, n % 64 === 0 ? (fill.blob = id()) : fill.blob, n % 64, chunk);
      if (res.status !== 201) return { n, status: res.status, why: await res.text() };
    }
    return { n: chunks, status: 201 };
  };
  const s1 = await fill(ft1, 130);
  assert.deepEqual(s1, { n: 127, status: 507, why: 'sender-full' }, 'the 128th full chunk from one sender is refused');
  const s2 = await fill(ft2, 80);
  assert.deepEqual(s2, { n: 72, status: 507, why: 'mailbox-full' }, 'then the mailbox itself is full');
  q3.send({ t: 'destroy', rid: 9 });
  while ((await q3.next()).t !== 'ok');
}

console.log('relay tests passed');
process.exit(0);
