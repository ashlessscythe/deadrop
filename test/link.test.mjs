// Link codes for a second device (docs/SYNC.md): format, the 6-digit code, and the device limits.
import assert from 'node:assert/strict';
import { encodeLink, parseLink, isLinkCode, linkCode, deviceLimit, FREE_DEVICES, PRO_DEVICES } from '../public/core/link.js';
import { randomBytes } from '../public/core/bytes.js';

const sid = randomBytes(16), tok = randomBytes(16), key = randomBytes(32);
const link = encodeLink('https://deadrop.tonysapps.info', sid, tok, key);
const back = parseLink(link);
assert.equal(back.relay, 'https://deadrop.tonysapps.info');
assert.deepEqual([back.sid, back.tok, back.bundleKey], [sid, tok, key]);
assert.ok(isLinkCode(link));
assert.ok(!isLinkCode('https://deadrop.tonysapps.info/#i=AQ'));
assert.throws(() => parseLink('https://deadrop.tonysapps.info/#i=AQ'), /invite for a new contact/);
assert.throws(() => parseLink('http://evil.example/#l=' + link.split('#l=')[1]), /not a Deadrop link code/);
assert.throws(() => parseLink('https://x.example/#l=AgAA'), /newer version/);

const a = randomBytes(32), b = randomBytes(32), prefix = randomBytes(1168);
const code = linkCode(a, b, prefix);
assert.match(code, /^\d{6}$/);
assert.equal(linkCode(a, b, prefix), code);
assert.notEqual(linkCode(b, a, prefix), code, 'the two roles are not interchangeable');
const other = prefix.slice(); other[0] ^= 1;
assert.notEqual(linkCode(a, b, other), code);

assert.equal(deviceLimit(false), FREE_DEVICES);
assert.equal(deviceLimit(true), PRO_DEVICES);
assert.deepEqual([FREE_DEVICES, PRO_DEVICES], [2, 5]);
console.log('link tests passed');
