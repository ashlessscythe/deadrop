// Unit tests for src/push.js under plain Node (no Workers runtime): node test/push.test.mjs
import assert from 'node:assert/strict';
import { validEndpoint, generateVapid, vapidAuth, sendPush, pingMailbox, b64u, unb64u, PUSH_MIN_GAP, JWT_LIFETIME } from '../src/push.js';

const te = new TextEncoder();
const keys = await generateVapid();
const origin = 'https://deadrop.example.workers.dev';
const endpoint = 'https://fcm.googleapis.com/fcm/send/abc:def';
const now = 1_800_000_000_000;

// Key shape.
assert.equal(unb64u(keys.pub).length, 65);
assert.equal(unb64u(keys.pub)[0], 4);

// Endpoint allow-list.
assert.ok(validEndpoint(endpoint));
assert.ok(validEndpoint('https://web.push.apple.com/x'));
assert.ok(validEndpoint('https://updates.push.services.mozilla.com/wpush/v2/x'));
assert.ok(validEndpoint('https://x.notify.windows.com/?t=1'));
for (const bad of ['http://fcm.googleapis.com/x', 'https://evil.example/', 'https://fcm.googleapis.com.evil.example/', 'https://notfcm.googleapis.com.x/', 'https://xfcm.googleapis.com/',
  'https://u:p@fcm.googleapis.com/', 'https://fcm.googleapis.com:444/', 'https://10.0.0.1/', 'junk', '', undefined, 5, 'https://fcm.googleapis.com/' + 'a'.repeat(3000)]) {
  assert.equal(validEndpoint(bad), false, String(bad));
}

// VAPID JWT verifies against the published public key and has the right claims.
const auth = await vapidAuth(endpoint, keys, origin, now);
const m = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(auth);
assert.ok(m, auth);
assert.equal(m[4], keys.pub);
const [h, c, s] = [m[1], m[2], m[3]];
assert.deepEqual(JSON.parse(new TextDecoder().decode(unb64u(h))), { typ: 'JWT', alg: 'ES256' });
const claims = JSON.parse(new TextDecoder().decode(unb64u(c)));
assert.deepEqual(claims, { aud: 'https://fcm.googleapis.com', exp: Math.floor(now / 1000) + JWT_LIFETIME, sub: origin });
assert.ok(JWT_LIFETIME <= 12 * 3600);
const sig = unb64u(s);
assert.equal(sig.length, 64);
const pub = await crypto.subtle.importKey('raw', unb64u(keys.pub), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
assert.equal(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, sig, te.encode(`${h}.${c}`)), true);
const tampered = te.encode(`${h}.${b64u(te.encode(JSON.stringify({ ...claims, aud: 'https://evil.example' })))}`);
assert.equal(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, sig, tampered), false);

// sendPush: exactly one POST with the right headers and no body; refuses off-list endpoints without fetching.
const calls = [];
const stub = (status) => async (url, init) => { calls.push({ url, init }); return new Response(null, { status }); };
assert.deepEqual(await sendPush(endpoint, keys, origin, stub(201), now), { status: 201 });
assert.equal(calls.length, 1);
assert.equal(calls[0].url, endpoint);
assert.equal(calls[0].init.method, 'POST');
assert.equal(calls[0].init.body, undefined);
const hd = calls[0].init.headers;
assert.equal(hd.TTL, '86400'); assert.equal(hd.Urgency, 'high'); assert.equal(hd.Topic, 'deadrop');
assert.match(hd.Authorization, /^vapid t=.+, k=.+$/);
assert.deepEqual(await sendPush('https://evil.example/x', keys, origin, stub(201), now), { status: 0 });
assert.equal(calls.length, 1);
assert.deepEqual(await sendPush(endpoint, keys, origin, async () => { throw new Error('down'); }, now), { status: 0 });

// pingMailbox: throttle, 410 clears, failures are swallowed.
const mem = () => {
  const d = new Map();
  return { d, get: async (k) => d.get(k), put: async (k, v) => { d.set(k, v); }, delete: async (k) => { for (const x of [].concat(k)) d.delete(x); } };
};
const run = (store, fetchImpl, at) => pingMailbox({ store, getKeys: async () => keys, relayOrigin: origin, fetchImpl, now: at });

let store = mem();
calls.length = 0;
assert.equal(await run(store, stub(201), now), 'none');
assert.equal(calls.length, 0);

store.d.set('push', endpoint);
assert.equal(await run(store, stub(201), now), 'sent');
assert.equal(calls.length, 1);
assert.equal(await run(store, stub(201), now + 1_000), 'throttled');
assert.equal(await run(store, stub(201), now + PUSH_MIN_GAP - 1), 'throttled');
assert.equal(calls.length, 1);
assert.equal(await run(store, stub(201), now + PUSH_MIN_GAP), 'sent');
assert.equal(calls.length, 2);

for (const status of [410, 404]) {
  store = mem(); store.d.set('push', endpoint);
  assert.equal(await run(store, stub(status), now), 'gone');
  assert.equal(store.d.has('push'), false);
  assert.equal(await run(store, stub(201), now + 60_000), 'none');
}

store = mem(); store.d.set('push', endpoint);
assert.equal(await run(store, stub(500), now), 'failed');
assert.ok(store.d.has('push'), 'a 5xx keeps the subscription');
assert.equal(await run(store, async () => { throw new Error('boom'); }, now + 60_000), 'failed');
assert.equal(await pingMailbox({ store, getKeys: async () => { throw new Error('no keys'); }, relayOrigin: origin, fetchImpl: stub(201), now: now + 120_000 }), 'failed');

console.log('push tests passed');
