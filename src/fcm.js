// Native-app push through Firebase Cloud Messaging (HTTP v1). Used for the iOS and Android apps,
// whose devices register an FCM token instead of a Web Push endpoint. Like Web Push, the message
// carries no content: the alert always says "New message". Pure WebCrypto + fetch.
//
// Needs the Worker secret FCM_SERVICE_ACCOUNT: the JSON key of a Firebase service account
// (Firebase console, Project settings, Service accounts, Generate new private key).
// Without it, native push is simply not sent; delivery itself never depends on push.

const te = new TextEncoder();
const b64u = (bytes) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export const FCM_PREFIX = 'fcm:';
const TOKEN_RE = /^[A-Za-z0-9_:-]{20,4096}$/;
const OAUTH_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

/** True for a stored push target of the form "fcm:<registration token>". */
export function validFcmTarget(target) {
  return typeof target === 'string' && target.startsWith(FCM_PREFIX) && TOKEN_RE.test(target.slice(FCM_PREFIX.length));
}

/** Parse the service-account JSON from the secret. Returns null when missing or unusable. */
export function parseServiceAccount(raw) {
  if (!raw) return null;
  try {
    const sa = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (typeof sa.project_id !== 'string' || !/^[a-z0-9-]{4,40}$/.test(sa.project_id)) return null;
    if (typeof sa.client_email !== 'string' || typeof sa.private_key !== 'string') return null;
    return { project: sa.project_id, email: sa.client_email, key: sa.private_key };
  } catch { return null; }
}

function pemToPkcs8(pem) {
  const body = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s+/g, '');
  return Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
}

/** A signed service-account JWT asking Google for an FCM access token (RFC 7523). `now` in ms. */
export async function assertion(sa, now = Date.now()) {
  const enc = (o) => b64u(te.encode(JSON.stringify(o)));
  const iat = Math.floor(now / 1000);
  const input = enc({ alg: 'RS256', typ: 'JWT' }) + '.' + enc({ iss: sa.email, scope: SCOPE, aud: OAUTH_URL, iat, exp: iat + 3600 });
  const key = await crypto.subtle.importKey('pkcs8', pemToPkcs8(sa.key), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, te.encode(input)));
  return `${input}.${b64u(sig)}`;
}

// Access tokens live an hour; keep one per isolate and refresh a few minutes early.
let cached = null;   // { email, token, until }
export function resetTokenCache() { cached = null; }

async function accessToken(sa, fetchImpl, now) {
  if (cached && cached.email === sa.email && now < cached.until) return { token: cached.token };
  const res = await fetchImpl(OAUTH_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: await assertion(sa, now) }).toString(),
    signal: AbortSignal.timeout(4000),
  });
  if (!res.ok) {
    let why = 'google-auth-' + res.status;
    try { const j = await res.json(); if (typeof j.error === 'string') why = 'google-auth-' + j.error.slice(0, 40); } catch { /* not JSON */ }
    return { error: why };
  }
  const j = await res.json();
  if (typeof j.access_token !== 'string') return { error: 'google-auth-no-token' };
  cached = { email: sa.email, token: j.access_token, until: now + Math.max(60, (Number(j.expires_in) || 3600) - 300) * 1000 };
  return { token: cached.token };
}

/** The FCM v1 message: fixed text, no data, collapsed so a burst shows one alert. */
export function fcmMessage(token, now = Date.now()) {
  return {
    message: {
      token,
      notification: { title: 'Deadrop', body: 'New message' },
      android: { priority: 'high', collapse_key: 'deadrop', ttl: '86400s', notification: { tag: 'deadrop' } },
      apns: { headers: { 'apns-priority': '10', 'apns-collapse-id': 'deadrop', 'apns-expiration': String(Math.floor(now / 1000) + 86400) }, payload: { aps: { sound: 'default' } } },
    },
  };
}

/**
 * Send one native push. `target` is "fcm:<token>". Returns { status, reason? }: status 0 when not
 * configured, refused locally or unreachable; 404/410 means the token is gone and should be forgotten.
 * `reason` is a short code (FCM's error code, or what went wrong before it) for the alert test in Settings.
 */
export async function sendFcm(target, serviceAccount, fetchImpl = fetch, now = Date.now()) {
  if (!validFcmTarget(target)) return { status: 0, reason: 'bad-target' };
  if (!serviceAccount) return { status: 0, reason: 'relay-not-configured' };
  const sa = parseServiceAccount(serviceAccount);
  if (!sa) return { status: 0, reason: 'relay-bad-service-account' };
  try {
    try { await assertion(sa, now); } catch { return { status: 0, reason: 'relay-bad-private-key' }; }
    const auth = await accessToken(sa, fetchImpl, now);
    if (auth.error) return { status: 0, reason: auth.error };
    const bearer = auth.token;
    const res = await fetchImpl(`https://fcm.googleapis.com/v1/projects/${sa.project}/messages:send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(fcmMessage(target.slice(FCM_PREFIX.length), now)),
      signal: AbortSignal.timeout(4000),
    });
    if (res.status === 401) cached = null;
    if (res.ok) { try { await res.body?.cancel(); } catch { /* nothing to drain */ } return { status: res.status }; }
    let reason = 'fcm-' + res.status;
    try {
      const e = (await res.json()).error || {};
      const code = (e.details || []).map((d) => d?.errorCode).find((c) => typeof c === 'string') || e.status;
      if (typeof code === 'string') reason = code.slice(0, 40);
    } catch { /* not JSON */ }
    return { status: res.status, reason };
  } catch { return { status: 0, reason: 'unreachable' }; }
}
