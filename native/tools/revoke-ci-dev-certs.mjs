// Frees Apple Development certificate slots before a signed CI build.
//
// Each CI run signs its archive with automatic signing on a fresh runner, so Xcode makes a new
// "Apple Development: Created via API" certificate every time; its private key dies with the runner.
// Apple allows only a few per team, and once they are used up archives fail with "Your account has
// reached the maximum number of certificates". This revokes those leftovers. It only touches
// development certificates named "Created via API" (made by the CI key, never by Xcode on a Mac) that are
// more than 2 hours old, so a build running at the same time keeps its own.
// Env: KEY_ID, ISSUER_ID, KEY_P8 (the App Store Connect API key the workflow already uses).
import crypto from 'node:crypto';

const { KEY_ID, ISSUER_ID, KEY_P8 } = process.env;
const API = 'https://api.appstoreconnect.apple.com/v1';
const b64u = (b) => Buffer.from(b).toString('base64url');
const now = Math.floor(Date.now() / 1000);
const head = b64u(JSON.stringify({ alg: 'ES256', kid: KEY_ID, typ: 'JWT' }));
const body = b64u(JSON.stringify({ iss: ISSUER_ID, iat: now, exp: now + 600, aud: 'appstoreconnect-v1' }));
const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key: KEY_P8, dsaEncoding: 'ieee-p1363' });
const auth = { Authorization: `Bearer ${head}.${body}.${b64u(sig)}` };

const res = await fetch(`${API}/certificates?limit=200&fields[certificates]=name,displayName,certificateType,expirationDate`, { headers: auth })
  .catch((e) => ({ ok: false, status: e.message }));
if (!res.ok) { console.log(`::warning::Could not list certificates (${res.status}); skipping cleanup`); process.exit(0); }
const certs = (await res.json()).data;
const YEAR = 365 * 24 * 3600 * 1000, CUTOFF = Date.now() - 2 * 3600 * 1000;
const stale = certs.filter((c) => {
  const a = c.attributes;
  const dev = /DEVELOPMENT/.test(a.certificateType || '');
  const ci = /Created via API/.test(`${a.name} ${a.displayName}`);
  const created = new Date(a.expirationDate).getTime() - YEAR;   // development certificates last one year
  return dev && ci && created < CUTOFF;
});
console.log(`${certs.length} certificates, ${stale.length} old CI development certificates to revoke`);
for (const c of stale) {
  const r = await fetch(`${API}/certificates/${c.id}`, { method: 'DELETE', headers: auth }).catch((e) => ({ ok: false, status: e.message }));
  console.log(`${r.ok ? 'revoked' : `could not revoke (${r.status})`}: ${c.attributes.displayName || c.attributes.name}, expires ${c.attributes.expirationDate}`);
}
