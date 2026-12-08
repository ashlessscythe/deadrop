// Deletes provisioning profiles for Deadrop's App IDs that are missing the App Group, before a signed CI build.
//
// Automatic signing keeps reusing a profile it made earlier. A profile made before the App Group was added to an
// App ID (the share extension's was made by the first 1.2 run, before the group was set up) never gains it, so the
// archive fails with "Provisioning profile ... doesn't match the entitlements file's value for the
// com.apple.security.application-groups entitlement". Deleting those profiles makes Xcode create fresh ones.
// Profiles that already carry the group are left alone. Env: KEY_ID, ISSUER_ID, KEY_P8.
import crypto from 'node:crypto';

const GROUP = 'group.info.tonysapps.deadrop';
const IDS = ['info.tonysapps.deadrop', 'info.tonysapps.deadrop.share'];
const { KEY_ID, ISSUER_ID, KEY_P8 } = process.env;
const API = 'https://api.appstoreconnect.apple.com/v1';
const b64u = (b) => Buffer.from(b).toString('base64url');
const now = Math.floor(Date.now() / 1000);
const head = b64u(JSON.stringify({ alg: 'ES256', kid: KEY_ID, typ: 'JWT' }));
const body = b64u(JSON.stringify({ iss: ISSUER_ID, iat: now, exp: now + 600, aud: 'appstoreconnect-v1' }));
const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key: KEY_P8, dsaEncoding: 'ieee-p1363' });
const auth = { Authorization: `Bearer ${head}.${body}.${b64u(sig)}` };
const get = async (path) => {
  const r = await fetch(API + path, { headers: auth }).catch((e) => ({ ok: false, status: e.message }));
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return r.json();
};

try {
  for (const identifier of IDS) {
    const { data: ids } = await get(`/bundleIds?filter[identifier]=${identifier}&limit=5`);
    const bundle = ids.find((b) => b.attributes.identifier === identifier);
    if (!bundle) { console.log(`${identifier}: no App ID yet`); continue; }
    const { data: profiles } = await get(`/bundleIds/${bundle.id}/profiles?limit=200&fields[profiles]=name,profileType,profileContent`);
    for (const p of profiles) {
      const content = Buffer.from(p.attributes.profileContent || '', 'base64').toString('latin1');
      if (content.includes(GROUP)) { console.log(`keep: ${p.attributes.name}`); continue; }
      const r = await fetch(`${API}/profiles/${p.id}`, { method: 'DELETE', headers: auth }).catch((e) => ({ ok: false, status: e.message }));
      console.log(`${r.ok ? 'deleted (no App Group)' : `could not delete (${r.status})`}: ${p.attributes.name} [${p.attributes.profileType}]`);
    }
  }
} catch (e) {
  console.log(`::warning::Could not check provisioning profiles (${e.message}); continuing`);
}
