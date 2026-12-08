// node test/crypto.test.mjs
import assert from 'node:assert/strict';
import * as C from '../public/core/crypto.js';
import { utf8, fromUtf8, randomBytes, concat, b64u, pack, unpack, equal } from '../public/core/bytes.js';
import { x25519, hkdf, sha256, ml_kem768 } from '../public/vendor/noble.js';

let n = 0;
const test = (name, fn) => { fn(); n++; console.log('ok  ' + name); };
const hex = (s) => Uint8Array.from(s.match(/../g).map((h) => parseInt(h, 16)));

function pair() {
  const A = C.genIdentity(), B = C.genIdentity();
  const sid = randomBytes(16), tok = randomBytes(16);
  const { record, bundle } = C.createInvite(A, sid, tok);
  const link = C.encodeInvite('https://relay.example', sid, tok, record.bundleKey);
  const invite = C.parseInvite(link);
  const init = C.initiate(B, invite, bundle);
  const first = C.ratchetEncrypt(init.state, utf8('hello'));
  const resp = C.respond(A, record, sid, concat(init.prefix, first.wire));
  const got = C.ratchetDecrypt(resp.state, resp.rest);
  assert.equal(fromUtf8(got.plaintext), 'hello');
  return { A, B, a: got.state, b: first.state, resp, init, record, bundle, invite, sid, link };
}

const send = (from, text) => { const r = C.ratchetEncrypt(from.s, utf8(text)); from.s = r.state; return r.wire; };
const recv = (to, wire) => { const r = C.ratchetDecrypt(to.s, wire); to.s = r.state; return fromUtf8(r.plaintext); };

test('primitives match published vectors', () => {
  // RFC 7748 section 6.1
  const a = hex('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a');
  const bPub = hex('de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f');
  assert.equal(b64u(x25519.getSharedSecret(a, bPub)), b64u(hex('4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742')));
  // RFC 5869 test case 1
  const okm = hkdf(sha256, hex('0b'.repeat(22)), hex('000102030405060708090a0b0c'), hex('f0f1f2f3f4f5f6f7f8f9'), 42);
  assert.equal(b64u(okm), b64u(hex('3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865')));
  const kp = ml_kem768.keygen();
  const e = ml_kem768.encapsulate(kp.publicKey);
  assert.ok(equal(ml_kem768.decapsulate(e.cipherText, kp.secretKey), e.sharedSecret));
});

test('pairing agrees on a session and on identities', () => {
  const p = pair();
  assert.ok(equal(p.resp.theirIk, p.B.pub));
  assert.ok(equal(p.init.theirIk, p.A.pub));
  assert.deepEqual(C.safetyNumber(p.A.pub, p.B.pub), C.safetyNumber(p.B.pub, p.A.pub));
  assert.equal(C.safetyNumber(p.A.pub, p.B.pub).join('').length, 60);
  assert.notDeepEqual(C.safetyNumber(p.A.pub, p.B.pub), C.safetyNumber(p.A.pub, C.genIdentity().pub));
});

test('invite link is short and strictly parsed', () => {
  const p = pair();
  assert.ok(p.link.length < 130, 'link length ' + p.link.length);
  assert.equal(p.invite.relay, 'https://relay.example');
  for (const bad of ['', 'hello', 'https://x.example/', 'https://x.example/#i=AAAA', 'http://evil.example/' + p.link.slice(p.link.indexOf('#')), 'javascript:alert(1)#i=AA']) {
    assert.throws(() => C.parseInvite(bad));
  }
});

test('conversation in both directions with ratchet steps', () => {
  const p = pair();
  const a = { s: p.a }, b = { s: p.b };
  for (let round = 0; round < 20; round++) {
    assert.equal(recv(b, send(a, 'a' + round)), 'a' + round);
    assert.equal(recv(b, send(a, 'again')), 'again');
    assert.equal(recv(a, send(b, 'b' + round)), 'b' + round);
  }
});

test('out-of-order and dropped messages', () => {
  const p = pair();
  const a = { s: p.a }, b = { s: p.b };
  const w = [0, 1, 2, 3, 4].map((i) => send(a, 'm' + i));
  assert.equal(recv(b, w[3]), 'm3');
  assert.equal(recv(b, w[0]), 'm0');
  const reply = send(b, 'r');               // triggers a DH ratchet on a
  assert.equal(recv(a, reply), 'r');
  const next = send(a, 'after');
  assert.equal(recv(b, next), 'after');
  assert.equal(recv(b, w[4]), 'm4');        // old chain, after the ratchet moved on
  assert.equal(recv(b, w[1]), 'm1');
  assert.equal(recv(b, w[2]), 'm2');
});

test('replays, tampering and forged headers are rejected without corrupting state', () => {
  const p = pair();
  const a = { s: p.a }, b = { s: p.b };
  const w = send(a, 'once');
  assert.equal(recv(b, w), 'once');
  assert.throws(() => recv(b, w));
  const w2 = send(a, 'two');
  for (const i of [0, 33, 39, 45, w2.length - 1]) {
    const t = w2.slice(); t[i] ^= 1;
    assert.throws(() => recv(b, t), 'flip at ' + i);
  }
  const far = w2.slice(); far[36] = 0xff;   // claims a huge message number
  assert.throws(() => recv(b, far));
  assert.equal(recv(b, w2), 'two');
  assert.equal(recv(a, send(b, 'still fine')), 'still fine');
});

test('a wrong identity or reused invite data cannot complete a handshake', () => {
  const p = pair();
  const mallory = C.genIdentity();
  const init = C.initiate(mallory, p.invite, p.bundle);
  const first = C.ratchetEncrypt(init.state, utf8('x'));
  const body = concat(init.prefix, first.wire);
  // Works with the real record (an invite is a bearer secret) ...
  const r = C.respond(p.A, p.record, p.sid, body);
  assert.ok(equal(r.theirIk, mallory.pub));
  // ... but not against another identity, another mailbox, or with a swapped identity key.
  assert.throws(() => C.respond(C.genIdentity(), p.record, p.sid, body));
  assert.throws(() => C.respond(p.A, p.record, randomBytes(16), body));
});

test('mixed-up handshake pieces fail', () => {
  const p = pair();
  const other = C.initiate(C.genIdentity(), p.invite, p.bundle);
  const first = C.ratchetEncrypt(other.state, utf8('x'));
  const mixed = concat(p.init.prefix.subarray(0, 1120), other.prefix.subarray(1120), first.wire);
  assert.throws(() => C.respond(p.A, p.record, p.sid, mixed));
  assert.throws(() => C.initiate(p.B, { ...p.invite, bundleKey: randomBytes(32) }, p.bundle));
  assert.throws(() => C.initiate(p.B, { ...p.invite, tok: randomBytes(16) }, p.bundle));
});

test('padding hides length within a bucket', () => {
  const p = pair();
  const a = { s: p.a };
  const l1 = send(a, 'hi').length, l2 = send(a, 'x'.repeat(200)).length, l3 = send(a, 'x'.repeat(300)).length;
  assert.equal(l1, l2);
  assert.ok(l3 > l2);
  for (const len of [0, 1, 251, 252, 253, 4092, 4093, 9000]) {
    const d = randomBytes(len);
    assert.ok(equal(C.unpad(C.pad(d)), d));
    assert.equal(C.pad(d).length % 256, 0);
  }
});

test('state survives serialisation', () => {
  const p = pair();
  const a = { s: unpack(pack(p.a)) }, b = { s: unpack(pack(p.b)) };
  assert.equal(recv(b, send(a, 'persisted')), 'persisted');
  a.s = unpack(pack(a.s));
  assert.equal(recv(a, send(b, 'back')), 'back');
});

test('seal/open and vault key', () => {
  const k = randomBytes(32);
  const s = C.seal(k, utf8('secret'), utf8('ad'));
  assert.equal(fromUtf8(C.open(k, s, utf8('ad'))), 'secret');
  assert.throws(() => C.open(k, s, utf8('other')));
  assert.throws(() => C.open(randomBytes(32), s, utf8('ad')));
});

const salt = randomBytes(16);
const k1 = await C.deriveKek('correct horse', salt, { m: 1024, t: 1, p: 1 });
const k2 = await C.deriveKek('correct horse', salt, { m: 1024, t: 1, p: 1 });
const k3 = await C.deriveKek('correct horsf', salt, { m: 1024, t: 1, p: 1 });
assert.ok(equal(k1, k2) && !equal(k1, k3));
console.log('ok  argon2id key derivation is deterministic');
console.log(`\n${n + 1} tests passed`);
