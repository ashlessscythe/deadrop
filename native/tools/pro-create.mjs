// One-off: creates the Deadrop Pro in-app purchase ($3.99, non-consumable). Safe to run again: each step is skipped when done.
// Prints states only (the logs are public).
import crypto from 'node:crypto';
import fs from 'node:fs';
const { KEY_ID, ISSUER_ID, KEY_P8 } = process.env;
const PID = 'info.tonysapps.deadrop.pro', PRICE = '3.99';
const b64u = (b) => Buffer.from(b).toString('base64url');
const now = Math.floor(Date.now() / 1000);
const head = b64u(JSON.stringify({ alg: 'ES256', kid: KEY_ID, typ: 'JWT' }));
const body = b64u(JSON.stringify({ iss: ISSUER_ID, iat: now, exp: now + 900, aud: 'appstoreconnect-v1' }));
const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key: KEY_P8, dsaEncoding: 'ieee-p1363' });
const auth = { Authorization: `Bearer ${head}.${body}.${b64u(sig)}` };
async function api(method, path, data, soft) {
  const url = path.startsWith('http') ? path : `https://api.appstoreconnect.apple.com${path}`;
  const r = await fetch(url, { method, headers: { ...auth, ...(data ? { 'Content-Type': 'application/json' } : {}) }, body: data && JSON.stringify(data) });
  const j = await r.json().catch(() => ({}));
  if (r.ok) return j;
  if (soft && r.status === 404) return null;
  console.log('FAILED', method, url.split('?')[0].replace(/^https:\/\/[^/]+/, ''), r.status, (j.errors || []).map((e) => `${e.code}: ${e.detail}`).join(' | '));
  process.exit(1);
}
async function all(path) { const out = []; let n = path; while (n) { const j = await api('GET', n); out.push(...j.data); n = j.links?.next; } return out; }
const rel = (type, id) => ({ data: { type, id } });

const app = (await api('GET', '/v1/apps?filter[bundleId]=info.tonysapps.deadrop')).data[0];
let iap = (await all(`/v1/apps/${app.id}/inAppPurchasesV2?limit=200`)).find((p) => p.attributes.productId === PID);
if (!iap) {
  iap = (await api('POST', '/v2/inAppPurchases', { data: { type: 'inAppPurchases', attributes: {
    name: 'Deadrop Pro', productId: PID, inAppPurchaseType: 'NON_CONSUMABLE', familySharable: false,
    reviewNote: 'One-time purchase. To see it: open Settings, Appearance, and tap any theme tagged PRO. The Deadrop Pro page opens with the Buy button and Restore purchase. No account is needed; on first launch choose any name and passphrase.',
  }, relationships: { app: rel('apps', app.id) } } })).data;
  console.log('created', PID);
}
const P = `/v2/inAppPurchases/${iap.id}`;

if (!(await all(`${P}/inAppPurchaseLocalizations`)).length) {
  await api('POST', '/v1/inAppPurchaseLocalizations', { data: { type: 'inAppPurchaseLocalizations',
    attributes: { locale: 'en-US', name: 'Deadrop Pro', description: 'Themes, fonts, 5 devices, auto backups' },
    relationships: { inAppPurchaseV2: rel('inAppPurchases', iap.id) } } });
  console.log('added en-US name and description');
}

// Same countries as the app itself.
const av = await api('GET', `/v1/apps/${app.id}/appAvailabilityV2`);
const terr = await all(`/v2/appAvailabilities/${av.data.id}/territoryAvailabilities?limit=50&include=territory`);
const ids = terr.filter((t) => t.attributes.available).map((t) => t.relationships.territory.data.id);
console.log('app sells in', ids.length, 'of', terr.length, 'territories; new ones added:', av.data.attributes.availableInNewTerritories);
if (!ids.includes('USA')) { console.log('FAILED: USA missing from the app territories'); process.exit(1); }
if (!(await api('GET', `${P}/inAppPurchaseAvailability`, null, true))?.data) {
  await api('POST', '/v1/inAppPurchaseAvailabilities', { data: { type: 'inAppPurchaseAvailabilities',
    attributes: { availableInNewTerritories: av.data.attributes.availableInNewTerritories },
    relationships: { inAppPurchase: rel('inAppPurchases', iap.id), availableTerritories: { data: ids.map((id) => ({ type: 'territories', id })) } } } });
  console.log('availability set');
}

const prices = await api('GET', `/v1/inAppPurchasePriceSchedules/${iap.id}/manualPrices?limit=20`, null, true);
if (!prices?.data?.length) {
  const pt = (await all(`${P}/pricePoints?filter[territory]=USA&limit=200`)).find((x) => Number(x.attributes.customerPrice) === Number(PRICE));
  if (!pt) { console.log('FAILED: no 3.99 price point'); process.exit(1); }
  await api('POST', '/v1/inAppPurchasePriceSchedules', {
    data: { type: 'inAppPurchasePriceSchedules', relationships: { inAppPurchase: rel('inAppPurchases', iap.id), baseTerritory: rel('territories', 'USA'), manualPrices: { data: [{ type: 'inAppPurchasePrices', id: '${price}' }] } } },
    included: [{ type: 'inAppPurchasePrices', id: '${price}', attributes: { startDate: null }, relationships: { inAppPurchaseV2: rel('inAppPurchases', iap.id), inAppPurchasePricePoint: rel('inAppPurchasePricePoints', pt.id) } }] });
  console.log('price set');
}

if (!(await api('GET', `${P}/appStoreReviewScreenshot`, null, true))?.data) {
  const png = fs.readFileSync(new URL('./pro-review.png', import.meta.url));
  const s = (await api('POST', '/v1/inAppPurchaseAppStoreReviewScreenshots', { data: { type: 'inAppPurchaseAppStoreReviewScreenshots',
    attributes: { fileName: 'pro-review.png', fileSize: png.length }, relationships: { inAppPurchaseV2: rel('inAppPurchases', iap.id) } } })).data;
  for (const o of s.attributes.uploadOperations) {
    const r = await fetch(o.url, { method: o.method, headers: Object.fromEntries(o.requestHeaders.map((h) => [h.name, h.value])), body: png.subarray(o.offset, o.offset + o.length) });
    if (!r.ok) { console.log('FAILED screenshot upload', r.status); process.exit(1); }
  }
  await api('PATCH', `/v1/inAppPurchaseAppStoreReviewScreenshots/${s.id}`, { data: { type: 'inAppPurchaseAppStoreReviewScreenshots', id: s.id, attributes: { uploaded: true, sourceFileChecksum: crypto.createHash('md5').update(png).digest('hex') } } });
  console.log('review screenshot uploaded');
}

// Read everything back.
let st;
for (let i = 0; i < 10; i++) { st = (await api('GET', P)).data.attributes; if (st.state !== 'MISSING_METADATA') break; await new Promise((r) => setTimeout(r, 5000)); }
console.log('RESULT', st.productId, st.inAppPurchaseType, st.state);
const mp = await api('GET', `/v1/inAppPurchasePriceSchedules/${iap.id}/manualPrices?include=inAppPurchasePricePoint,territory&limit=20`);
console.log('RESULT price', (mp.included || []).map((x) => x.attributes?.customerPrice || x.id).join(' '));
const a2 = await api('GET', `${P}/inAppPurchaseAvailability`);
console.log('RESULT territories', (await all(`/v1/inAppPurchaseAvailabilities/${a2.data.id}/availableTerritories?limit=200`)).length);
console.log('RESULT screenshot', (await api('GET', `${P}/appStoreReviewScreenshot`)).data.attributes.assetDeliveryState?.state);
