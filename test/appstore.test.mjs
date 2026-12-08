// Unit tests for the "Update now" check: src/appstore.js and newerVersion. node test/appstore.test.mjs
import assert from 'node:assert/strict';
import { parseLookup, storeVersion, BUNDLE_ID, APP_ID, LOOKUP } from '../src/appstore.js';
import { IOS } from '../src/app-version.js';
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
assert.equal(LOOKUP, `https://itunes.apple.com/lookup?id=${APP_ID}&country=us`);

// The relay serves the recorded version, and nothing that does not look like one.
assert.deepEqual(storeVersion(), { version: IOS.version, url: IOS.url });
assert.ok(storeVersion().version, 'src/app-version.js holds a version');
assert.deepEqual(storeVersion({ version: '1.5', url: 'https://apps.apple.com/us/app/x/id1' }), { version: '1.5', url: 'https://apps.apple.com/us/app/x/id1' });
assert.deepEqual(storeVersion({ version: '1.5', url: 'https://evil.example/' }), { version: null });
assert.deepEqual(storeVersion({ version: 'x', url: 'https://apps.apple.com/x' }), { version: null });
assert.deepEqual(storeVersion(null), { version: null });
console.log('appstore tests passed');
