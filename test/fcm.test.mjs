// Unit tests for src/fcm.js (native-app push through FCM) under plain Node: node test/fcm.test.mjs
import assert from 'node:assert/strict';
import { validFcmTarget, parseServiceAccount, assertion, fcmMessage, sendFcm, resetTokenCache } from '../src/fcm.js';
import { validEndpoint, pingMailbox } from '../src/push.js';

const td = new TextDecoder();
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const now = 1_800_000_000_000;

// A throwaway service account.
const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...pkcs8)).replace(/.{64}/g, '$&\n')}\n-----END PRIVATE KEY-----\n`;
const account = JSON.stringify({ type: 'service_account', project_id: 'deadrop-test', client_email: 'push@deadrop-test.iam.gserviceaccount.com', private_key: pem });
const token = 'dXyZ123_abc-DEF:APA91b' + 'x'.repeat(120);

// Targets.
assert.ok(validFcmTarget('fcm:' + token));
assert.ok(validEndpoint('fcm:' + token), 'push-set accepts native tokens');
for (const bad of ['fcm:', 'fcm:short', 'fcm:has space' + 'x'.repeat(30), 'fcm:' + 'x'.repeat(5000), 'apns:' + token, token, 5, null]) assert.equal(validFcmTarget(bad), false, String(bad));
assert.equal(validEndpoint('fcm:https://evil.example/' + 'x'.repeat(30)), false);

// Service account parsing.
assert.equal(parseServiceAccount(undefined), null);
assert.equal(parseServiceAccount('not json'), null);
assert.equal(parseServiceAccount(JSON.stringify({ project_id: 'x/../y', client_email: 'a', private_key: 'b' })), null);
assert.deepEqual(Object.keys(parseServiceAccount(account)), ['project', 'email', 'key']);

// The JWT assertion verifies under the account's public key and asks only for the messaging scope.
const jwt = await assertion(parseServiceAccount(account), now);
const [h, c, s] = jwt.split('.');
assert.deepEqual(JSON.parse(td.decode(unb64u(h))), { alg: 'RS256', typ: 'JWT' });
const claims = JSON.parse(td.decode(unb64u(c)));
assert.deepEqual(claims, { iss: 'push@deadrop-test.iam.gserviceaccount.com', scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat: now / 1000, exp: now / 1000 + 3600 });
assert.ok(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', pair.publicKey, unb64u(s), new TextEncoder().encode(`${h}.${c}`)));

// The message carries fixed text and nothing else.
const msg = fcmMessage(token, now);
assert.equal(msg.message.apns.headers['apns-expiration'], String(now / 1000 + 86400), 'Apple keeps the alert for a day if the phone is offline');
assert.equal(msg.message.token, token);
assert.deepEqual(msg.message.notification, { title: 'Deadrop', body: 'New message' });
assert.equal(msg.message.data, undefined);

// sendFcm: one token exchange (cached), then one send per push.
const calls = [];
const stub = (sendStatus = 200) => async (url, init) => {
  calls.push({ url, init });
  if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'ya29.test', expires_in: 3599 });
  return new Response('{}', { status: sendStatus });
};
resetTokenCache();
assert.deepEqual(await sendFcm('fcm:' + token, account, stub(), now), { status: 200 });
assert.equal(calls.length, 2);
assert.match(calls[0].init.body, /grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=/);
assert.equal(calls[1].url, 'https://fcm.googleapis.com/v1/projects/deadrop-test/messages:send');
assert.equal(calls[1].init.headers.Authorization, 'Bearer ya29.test');
assert.deepEqual(JSON.parse(calls[1].init.body), msg);
assert.deepEqual(await sendFcm('fcm:' + token, account, stub(), now + 60e3), { status: 200 });
assert.equal(calls.length, 3, 'access token is reused');
assert.deepEqual(await sendFcm('fcm:' + token, account, stub(), now + 3600e3), { status: 200 });
assert.equal(calls.length, 5, 'access token is refreshed before it expires');

// Not configured, bad target, or network down: status 0, nothing thrown.
const before = calls.length;
assert.deepEqual(await sendFcm('fcm:' + token, undefined, stub(), now), { status: 0, reason: 'relay-not-configured' });
assert.deepEqual(await sendFcm('fcm:' + token, '{"nope":1}', stub(), now), { status: 0, reason: 'relay-bad-service-account' });
assert.deepEqual(await sendFcm('https://fcm.googleapis.com/x', account, stub(), now), { status: 0, reason: 'bad-target' });
assert.equal(calls.length, before);
resetTokenCache();
assert.deepEqual(await sendFcm('fcm:' + token, account, async () => { throw new Error('down'); }, now), { status: 0, reason: 'unreachable' });
resetTokenCache();
assert.deepEqual(await sendFcm('fcm:' + token, account, async () => Response.json({ error: 'invalid_grant' }, { status: 400 }), now), { status: 0, reason: 'google-auth-invalid_grant' });
resetTokenCache();
// FCM's own error code comes back as the reason (e.g. Apple rejected Firebase's APNs key).
const fcmErr = async (url) => url.includes('oauth2') ? Response.json({ access_token: 't', expires_in: 3600 })
  : Response.json({ error: { code: 401, status: 'UNAUTHENTICATED', details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'THIRD_PARTY_AUTH_ERROR' }] } }, { status: 401 });
assert.deepEqual(await sendFcm('fcm:' + token, account, fcmErr, now), { status: 401, reason: 'THIRD_PARTY_AUTH_ERROR' });
resetTokenCache();

// pingMailbox routes fcm: targets to FCM and forgets a token FCM says is gone.
const mem = () => { const d = new Map(); return { d, get: async (k) => d.get(k), put: async (k, v) => { d.set(k, v); }, delete: async (k) => { for (const x of [].concat(k)) d.delete(x); } }; };
const st = mem();
await st.put('push', 'fcm:' + token);
resetTokenCache();
const getKeys = async () => { throw new Error('VAPID keys must not be needed for FCM'); };
assert.equal(await pingMailbox({ store: st, getKeys, relayOrigin: 'https://x', fcmAccount: account, fetchImpl: stub(200), now }), 'sent');
assert.equal(await pingMailbox({ store: st, getKeys, relayOrigin: 'https://x', fcmAccount: account, fetchImpl: stub(404), now: now + 60e3 }), 'gone');
assert.equal(st.d.has('push'), false);
await st.put('push', 'fcm:' + token);
assert.equal(await pingMailbox({ store: st, getKeys, relayOrigin: 'https://x', fcmAccount: undefined, fetchImpl: stub(200), now: now + 120e3 }), 'failed');
assert.equal(st.d.has('push'), true, 'an unconfigured relay keeps the token');

console.log('fcm tests passed');
