// Unit tests for the "Update now" check: src/appstore.js and newerVersion. node test/appstore.test.mjs
import assert from 'node:assert/strict';
import { parseLookup, storeVersion, BUNDLE_ID } from '../src/appstore.js';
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

let asked;
assert.deepEqual(await storeVersion(async (url) => { asked = url; return new Response(JSON.stringify(listed)); }), { version: '1.2', url: 'https://apps.apple.com/us/app/deadrop-messenger/id123' });
assert.equal(asked, `https://itunes.apple.com/lookup?bundleId=${BUNDLE_ID}`);
assert.deepEqual(await storeVersion(async () => new Response('nope', { status: 503 })), { version: null });
assert.deepEqual(await storeVersion(async () => { throw new Error('offline'); }), { version: null });
assert.deepEqual(await storeVersion(async () => new Response('not json')), { version: null });
console.log('appstore tests passed');
