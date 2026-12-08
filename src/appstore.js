// What version of the iPhone app the App Store currently offers, so the app can show "Update now".
// The app asks its own relay rather than Apple, so the app still talks to nothing but the relay.
//
// Apple's lookup refuses requests from Cloudflare Workers (HTTP 403), so the relay does not ask Apple.
// A scheduled GitHub job (.github/workflows/app-version.yml, tools/app-version.mjs) asks instead and,
// when the App Store version changes, rewrites src/app-version.js and redeploys the relay.

import { IOS } from './app-version.js';

export const BUNDLE_ID = 'info.tonysapps.deadrop';
export const APP_ID = '6841588513';   // App Store Connect: Apple ID of Deadrop Messenger
export const LOOKUP = `https://itunes.apple.com/lookup?id=${APP_ID}&country=us`;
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

/** What the relay answers on /relay/v1/app/ios: the recorded App Store version, or { version: null }. */
export function storeVersion(record = IOS) {
  if (!record || !VERSION.test(record.version || '') || !STORE_URL.test(record.url || '')) return { version: null };
  return { version: record.version, url: record.url };
}
