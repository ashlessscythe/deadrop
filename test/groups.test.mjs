// node test/groups.test.mjs
// The rules that decide which group payloads are accepted (docs/SPEC.md, G1 to G3).
// The engine calls exactly these functions before it touches a group.
import assert from 'node:assert/strict';
import * as G from '../public/core/groups.js';
import { b64u, randomBytes } from '../public/core/bytes.js';

let n = 0;
const test = (name, fn) => { fn(); n++; console.log('ok  ' + name); };
const TTL = [0, 300, 3600, 86400, 604800];
const ik = () => b64u(randomBytes(32));
const gid = () => b64u(randomBytes(16));

const admin = ik(), bob = ik(), carol = ik(), mallory = ik();
const g = gid();
const state = (over = {}) => ({ t: 'g-state', g, name: 'Trip', admin, members: [{ ik: admin, name: 'Alice' }, { ik: bob, name: 'Bob' }, { ik: carol, name: 'Carol' }], rev: 1, ttl: 0, ...over });
const held = (over = {}) => ({ id: G.convId(g), ...G.parseState(state(), TTL), ...over });

test('a well-formed g-state parses to a clean snapshot', () => {
  const s = G.parseState({ ...state(), extra: 'ignored', members: state().members.map((m) => ({ ...m, role: 'x' })) }, TTL);
  assert.deepEqual(s, { gid: g, name: 'Trip', admin, members: state().members, rev: 1, ttl: 0 });
  assert.equal(G.parseState(state({ name: 'x'.repeat(200) }), TTL).name.length, 48);
});

test('malformed g-state payloads are rejected', () => {
  const bad = [
    null, 'x', [], {},
    state({ g: 'short' }), state({ g: 42 }),
    state({ admin: 'nope' }), state({ admin: mallory }),                      // the admin must be in the roster
    state({ rev: 0 }), state({ rev: 1.5 }), state({ rev: '2' }), state({ rev: 2 ** 60 }),
    state({ ttl: 7 }), state({ ttl: '0' }),
    state({ members: [] }), state({ members: 'abc' }), state({ members: [null, { ik: admin }] }),
    state({ members: [{ ik: admin, name: 'A' }, { ik: bob }, { ik: bob }] }),   // the same key twice
    state({ members: [{ ik: admin }, { ik: 'x'.repeat(43) + '!' }] }),
    state({ members: Array.from({ length: 17 }, (_, i) => ({ ik: i ? ik() : admin, name: '' })) }),
  ];
  for (const p of bad) assert.equal(G.parseState(p, TTL), null, JSON.stringify(p)?.slice(0, 80));
  assert.ok(G.parseState(state({ members: Array.from({ length: 16 }, (_, i) => ({ ik: i ? ik() : admin, name: '' })) }), TTL));
});

test('identity keys must be canonical base64url of 32 bytes', () => {
  const k = ik();
  assert.ok(G.isIk(k));
  // The last character carries two unused bits: other spellings decode to the same bytes and must not pass.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const alias = k.slice(0, 42) + alphabet[alphabet.indexOf(k[42]) ^ 1];
  assert.equal(G.isIk(alias), false);
  for (const v of [k.slice(1), k + 'A', '', 5, null, b64u(randomBytes(31))]) assert.equal(G.isIk(v), false);
});

test('a g-state is only accepted from the admin identity', () => {
  const snap = G.parseState(state(), TTL);
  assert.equal(G.stateVerdict(null, snap, admin, bob), 'create');
  assert.equal(G.stateVerdict(null, snap, mallory, bob), null, 'a contact who is not the admin');
  assert.equal(G.stateVerdict(null, snap, carol, bob), null, 'a member who is not the admin');
  // A member tries to take over an existing group by naming themselves admin.
  const coup = G.parseState(state({ admin: carol, rev: 9 }), TTL);
  assert.equal(G.stateVerdict(held(), coup, carol, bob), null);
  assert.equal(G.stateVerdict(held(), G.parseState(state({ rev: 2 }), TTL), carol, bob), null);
  assert.equal(G.stateVerdict(held(), G.parseState(state({ rev: 2 }), TTL), admin, bob), 'update');
  assert.equal(G.stateVerdict(null, null, admin, bob), null);
});

test('a g-state with a stale or repeated rev is ignored', () => {
  const h = held({ rev: 5 });
  for (const rev of [1, 4, 5]) assert.equal(G.stateVerdict(h, G.parseState(state({ rev }), TTL), admin, bob), null, 'rev ' + rev);
  assert.equal(G.stateVerdict(h, G.parseState(state({ rev: 6 }), TTL), admin, bob), 'update');
});

test('we never learn about a group we are not in, and a closed group stays closed', () => {
  const snap = G.parseState(state(), TTL);
  assert.equal(G.stateVerdict(null, snap, admin, mallory), null);
  // ... but a member who is dropped still gets the update that shows it.
  const without = G.parseState(state({ rev: 2, members: state().members.slice(0, 2) }), TTL);
  assert.equal(G.stateVerdict(held(), without, admin, carol), 'update');
  assert.equal(G.stateVerdict(held({ closed: true }), G.parseState(state({ rev: 2 }), TTL), admin, bob), null);
});

test('a payload tagged with a group is accepted only from a current member', () => {
  const h = held();
  assert.equal(G.acceptsFrom(h, bob), true);
  assert.equal(G.acceptsFrom(h, admin), true);
  assert.equal(G.acceptsFrom(h, mallory), false, 'a contact outside the group');
  assert.equal(G.acceptsFrom(undefined, bob), false, 'a group we do not hold');
  const after = { ...h, members: h.members.filter((m) => m.ik !== carol) };
  assert.equal(G.acceptsFrom(after, carol), false, 'a removed member');
  for (const flag of ['left', 'removed', 'closed']) assert.equal(G.acceptsFrom({ ...h, [flag]: true }, bob), false, flag);
});

test('exactly one of two strangers offers the introduction', () => {
  for (let i = 0; i < 50; i++) {
    const a = ik(), b = ik();
    assert.notEqual(G.offers(a, b), G.offers(b, a));
  }
  assert.equal(G.offers(admin, admin), false);
  const lo = b64u(new Uint8Array(32)), hi = b64u(new Uint8Array(32).fill(255));
  assert.ok(G.offers(lo, hi) && !G.offers(hi, lo));
  // Byte order, not the order of the base64 text ('-' sorts before 'A' as text but is the larger value).
  const x = new Uint8Array(32), y = new Uint8Array(32);
  x[0] = 0xf8; y[0] = 0x04;
  assert.ok(b64u(x) < b64u(y) && G.offers(b64u(y), b64u(x)));
});

test('conversation ids and roster diffs', () => {
  assert.ok(G.isGroupId(G.convId(g)));
  assert.equal(G.isGroupId(g), false, 'a contact id is never a group id');
  assert.equal(G.isGroupId('g_' + g.slice(2)), false, 'even one that starts with g_');
  const d = G.diffMembers([{ ik: admin }, { ik: bob }], [{ ik: admin }, { ik: carol }]);
  assert.deepEqual([d.added.map((m) => m.ik), d.removed.map((m) => m.ik)], [[carol], [bob]]);
});

console.log(`\n${n} tests passed`);
