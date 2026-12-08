// Unit tests for the "Update now" check: src/appstore.js and newerVersion. node test/appstore.test.mjs
import assert from 'node:assert/strict';
import { parseLookup, storeVersion, BUNDLE_ID, APP_ID } from '../src/appstore.js';
import { newerVersion } from '../public/core/platform.js';

assert.equal(newerVersion('1.1', '1.0'), true);
assert.equal(newerVersion('1.0.1', '1.0'), true);
assert.equal(newerVersion('1.0', '1.0.0'), false);
assert.equal(newerVersion('1.0', '1.10'), false);
assert.equal(newerVersion('2', '1.9.9'), true);

const listed = { resultCount: 1, results: [{ bundleId: BUNDLE_ID, version: '1.2', trackViewUrl: 'https://apps.apple.com/us/app/deadrop-messenger/id123?uo=4' }] };
assert.deepEqual(parseLookup(listed), { version: '1.2', url: 'https://apps.apple.com/us/app/deadrop-messenger/id123' });
assert.deepEqual(parseLookup({ resultCount: 0, results: [] }), { version: null });
assert.deepEqual(parseLookup({ results: [{ bundleId: 'other', version: '9', trackViewUrl: 'https://apps.apple.com/x' }] }), { version: null });
assert.deepEqual(parseLookup({ results: [{ bundleId: BUNDLE_ID, version: '1.2', trackViewUrl: 'https://evil.example/x' }] }), { version: null });
assert.deepEqual(parseLookup({ results: [{ bundleId: BUNDLE_ID, version: '<b>', trackViewUrl: 'https://apps.apple.com/x' }] }), { version: null });
assert.deepEqual(parseLookup(null), { version: null });

let asked, init;
assert.deepEqual(await storeVersion(async (url, i) => { asked = url; init = i; return new Response(JSON.stringify(listed)); }), { version: '1.2', url: 'https://apps.apple.com/us/app/deadrop-messenger/id123' });
assert.equal(asked, `https://itunes.apple.com/lookup?id=${APP_ID}&country=us`);
assert.match(init.headers['User-Agent'], /^deadrop-relay/);   // a fetch with no User-Agent can be refused
assert.equal(init.cf.cacheTtlByStatus['300-599'], 0);   // a failed lookup is not kept for an hour
assert.deepEqual(await storeVersion(async () => new Response('nope', { status: 503 })), { version: null, error: 'http 503' });
assert.deepEqual(await storeVersion(async () => { throw new Error('offline'); }), { version: null, error: 'unreachable' });
assert.deepEqual(await storeVersion(async () => new Response('not json')), { version: null, error: 'bad json' });
assert.deepEqual(await storeVersion(async () => new Response(JSON.stringify({ resultCount: 0, results: [] }))), { version: null, error: 'unlisted' });
console.log('appstore tests passed');
