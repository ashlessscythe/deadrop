// Read-only: prints the App Store state of the Deadrop Pro in-app purchase and of the app versions.
// Only GET requests; prints states and counts, never keys or personal details (the logs are public).
import crypto from 'node:crypto';
const { KEY_ID, ISSUER_ID, KEY_P8 } = process.env;
const b64u = (b) => Buffer.from(b).toString('base64url');
const now = Math.floor(Date.now() / 1000);
const head = b64u(JSON.stringify({ alg: 'ES256', kid: KEY_ID, typ: 'JWT' }));
const body = b64u(JSON.stringify({ iss: ISSUER_ID, iat: now, exp: now + 600, aud: 'appstoreconnect-v1' }));
const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key: KEY_P8, dsaEncoding: 'ieee-p1363' });
const headers = { Authorization: `Bearer ${head}.${body}.${b64u(sig)}` };
async function get(path) {
  const r = await fetch(`https://api.appstoreconnect.apple.com${path}`, { headers });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) console.log('HTTP', r.status, path.split('?')[0].replace(/\d{6,}/g, 'ID'), (j.errors || []).map((e) => `${e.code}: ${e.title}`).join('; '));
  return r.ok ? j : null;
}
const app = (await get('/v1/apps?filter[bundleId]=info.tonysapps.deadrop'))?.data?.[0];
if (!app) process.exit(1);
for (const v of (await get(`/v1/apps/${app.id}/appStoreVersions?limit=10`))?.data || [])
  console.log('version', v.attributes.platform, v.attributes.versionString, v.attributes.appVersionState || v.attributes.appStoreState);
const iaps = (await get(`/v1/apps/${app.id}/inAppPurchasesV2?limit=50`))?.data || [];
console.log('in-app purchases:', iaps.length);
for (const p of iaps) {
  const a = p.attributes;
  console.log('iap', a.productId, a.inAppPurchaseType, a.state);
  const loc = await get(`/v2/inAppPurchases/${p.id}/inAppPurchaseLocalizations`);
  for (const l of loc?.data || []) console.log('  localization', l.attributes.locale, l.attributes.state);
  const shot = await get(`/v2/inAppPurchases/${p.id}/appStoreReviewScreenshot`);
  console.log('  review screenshot', shot?.data ? shot.data.attributes?.assetDeliveryState?.state : 'none');
  const av = await get(`/v2/inAppPurchases/${p.id}/inAppPurchaseAvailability`);
  if (av?.data) {
    const t = await get(`/v1/inAppPurchaseAvailabilities/${av.data.id}/availableTerritories?limit=200`);
    const ids = (t?.data || []).map((x) => x.id);
    console.log('  territories', ids.length, 'USA', ids.includes('USA'));
  }
  const pr = await get(`/v1/inAppPurchasePriceSchedules/${p.id}/manualPrices?include=inAppPurchasePricePoint,territory&limit=20`);
  console.log('  manual prices', pr?.data?.length ?? 'none', (pr?.included || []).filter((x) => x.type === 'inAppPurchasePricePoints').map((x) => x.attributes.customerPrice).join(','));
}
// Cross-checks: the older listing, subscriptions, and whether the product sits under another app.
const old = await get(`/v1/apps/${app.id}/inAppPurchases?limit=50`);
console.log('older listing:', old?.data?.length ?? 'error', (old?.data || []).map((x) => `${x.attributes.productId} ${x.attributes.state}`).join(', '));
const groups = await get(`/v1/apps/${app.id}/subscriptionGroups?limit=50`);
console.log('subscription groups:', groups?.data?.length ?? 'error');
const others = ((await get('/v1/apps?limit=50'))?.data || []).filter((x) => x.id !== app.id);
let hits = 0;
for (const o of others) hits += ((await get(`/v1/apps/${o.id}/inAppPurchasesV2?limit=50`))?.data || []).filter((x) => /deadrop/i.test(x.attributes.productId)).length;
console.log('other apps:', others.length, 'with a deadrop product:', hits);
