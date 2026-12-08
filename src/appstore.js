// What version of the iPhone app the App Store currently offers, so the app can show "Update now".
// The app asks its own relay rather than Apple, so the app still talks to nothing but the relay.
// Nothing about the caller is sent on: the relay asks Apple's public lookup for the bundle id only.

export const BUNDLE_ID = 'info.tonysapps.deadrop';
const LOOKUP = `https://itunes.apple.com/lookup?bundleId=${BUNDLE_ID}`;
const VERSION = /^\d{1,4}(\.\d{1,4}){0,3}$/;
const STORE_URL = /^https:\/\/apps\.apple\.com\//;

/** Reads Apple's lookup answer. Returns { version, url }, or { version: null } before the app is listed. */
export function parseLookup(body) {
  const app = body?.results?.find?.((r) => r?.bundleId === BUNDLE_ID);
  if (!app || !VERSION.test(app.version || '') || !STORE_URL.test(app.trackViewUrl || '')) return { version: null };
  const url = new URL(app.trackViewUrl);
  url.search = '';   // drop Apple's tracking parameters
  return { version: app.version, url: url.href };
}

/** Asks Apple (through Cloudflare's cache, an hour at a time). Never throws. */
export async function storeVersion(fetchImpl = fetch) {
  try {
    const res = await fetchImpl(LOOKUP, { cf: { cacheEverything: true, cacheTtl: 3600 } });
    if (!res.ok) return { version: null };
    return parseLookup(JSON.parse(await res.text()));
  } catch {
    return { version: null };
  }
}
