// Web Push without a payload (VAPID only). Pure WebCrypto + fetch, so it runs in Workers and in plain Node.
// Native apps register "fcm:<token>" instead of an endpoint; those go through src/fcm.js.

import { validFcmTarget, sendFcm, FCM_PREFIX } from './fcm.js';

export const PUSH_TTL = 86400;
export const PUSH_MIN_GAP = 5e3;        // at most one push per mailbox per this many ms (alerts collapse into one anyway)
export const JWT_LIFETIME = 12 * 3600;  // seconds; the push services cap this at 24 hours

// SSRF guard: the relay only ever POSTs to these push services.
const ALLOWED_HOSTS = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'push.apple.com', 'notify.windows.com'];

const te = new TextEncoder();
export const b64u = (bytes) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
export const unb64u = (str) => Uint8Array.from(atob(str.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

/** True for an https URL (no credentials, default port) on an allowed push service, or a native app's "fcm:<token>". */
export function validEndpoint(endpoint) {
  if (validFcmTarget(endpoint)) return true;
  if (typeof endpoint !== 'string' || endpoint.length > 2048) return false;
  let u;
  try { u = new URL(endpoint); } catch { return false; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
  const host = u.hostname.toLowerCase();
  return ALLOWED_HOSTS.some((a) => host === a || host.endsWith('.' + a));
}

/** A fresh VAPID key pair: { pub: base64url uncompressed point, priv: private JWK }. */
export async function generateVapid() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { pub: b64u(pub), priv: await crypto.subtle.exportKey('jwk', pair.privateKey) };
}

/** Value of the Authorization header for one endpoint (VAPID, RFC 8292). `now` is in ms. */
export async function vapidAuth(endpoint, keys, relayOrigin, now = Date.now()) {
  const enc = (o) => b64u(te.encode(JSON.stringify(o)));
  const claims = { aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + JWT_LIFETIME, sub: relayOrigin };
  const input = enc({ typ: 'JWT', alg: 'ES256' }) + '.' + enc(claims);
  const key = await crypto.subtle.importKey('jwk', keys.priv, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  // WebCrypto already returns raw r||s, which is what JWS ES256 wants.
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, te.encode(input)));
  return `vapid t=${input}.${b64u(sig)}, k=${keys.pub}`;
}

/** One empty Web Push request. Returns { status }; status 0 means refused locally or unreachable. */
export async function sendPush(endpoint, keys, relayOrigin, fetchImpl = fetch, now = Date.now()) {
  if (!validEndpoint(endpoint)) return { status: 0 };
  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        Authorization: await vapidAuth(endpoint, keys, relayOrigin, now),
        TTL: String(PUSH_TTL), Urgency: 'high', Topic: 'deadrop',
      },
      signal: AbortSignal.timeout(4000),
    });
    try { await res.body?.cancel(); } catch { /* nothing to drain */ }
    return { status: res.status };
  } catch { return { status: 0 }; }
}

/**
 * Called when a message was stored and nobody is connected. `store` is the mailbox's storage
 * (get/put/delete). Never throws: push is best effort and must not affect delivery.
 */
export async function pingMailbox({ store, getKeys, relayOrigin, fcmAccount, fetchImpl = fetch, now = Date.now() }) {
  try {
    const endpoint = await store.get('push');
    if (!endpoint) return 'none';
    const last = (await store.get('pushLast')) || 0;
    if (now >= last && now - last < PUSH_MIN_GAP) return 'throttled';
    await store.put('pushLast', now);
    const { status } = endpoint.startsWith(FCM_PREFIX)
      ? await sendFcm(endpoint, fcmAccount, fetchImpl, now)
      : await sendPush(endpoint, await getKeys(), relayOrigin, fetchImpl, now);
    if (status === 404 || status === 410) { await store.delete(['push', 'pushLast']); return 'gone'; }
    return status >= 200 && status < 300 ? 'sent' : 'failed';
  } catch { return 'failed'; }
}
