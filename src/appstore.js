// What version of the iPhone app the App Store currently offers, so the app can show "Update now".
// The app asks its own relay rather than Apple, so the app still talks to nothing but the relay.
// Nothing about the caller is sent on: the relay asks Apple's public lookup for the bundle id only.

export const BUNDLE_ID = 'info.tonysapps.deadrop';
export const APP_ID = '6841588513';   // App Store Connect: Apple ID of Deadrop Messenger
// By App Store id and storefront: the bundleId form with no country came back empty when asked from the Worker.
const LOOKUP = `https://itunes.apple.com/lookup?id=${APP_ID}&country=us`;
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

/**
 * Asks Apple (through Cloudflare's cache, an hour at a time; failures are not cached). Never throws.
 * When Apple gives no usable answer, `error` says why (an HTTP status or "unlisted"), so a broken check
 * shows up from outside; it holds nothing about any caller.
 */
export async function storeVersion(fetchImpl = fetch) {
  try {
    const res = await fetchImpl(LOOKUP, {
      headers: { 'User-Agent': 'deadrop-relay (+https://github.com/ashlessscythe/deadrop)', Accept: 'application/json' },
      cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': 3600, '300-599': 0 } },
    });
    if (!res.ok) return { version: null, error: `http ${res.status}` };
    const found = parseLookup(JSON.parse(await res.text()));
    return found.version ? found : { version: null, error: 'unlisted' };
  } catch (e) {
    return { version: null, error: e instanceof SyntaxError ? 'bad json' : 'unreachable' };
  }
}
