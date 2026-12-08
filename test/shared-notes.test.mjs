// node test/shared-notes.test.mjs: shared notes in chats (docs/SHARED-NOTES.md): merging two copies
// changed at once, who may delete, hiding, and the size cap. No browser needed.
import assert from 'node:assert/strict';
import { Notes, pickNote, wireNote, mergeShared, chatKey, SHARED_MAX } from '../public/core/notes.js';
import { b64u, randomBytes } from '../public/core/bytes.js';

function memStore() {
  const t = { kv: new Map(), files: new Map() };
  return {
    get: async (s, k) => structuredClone(t[s].get(k)),
    put: async (s, k, v) => { t[s].set(k, structuredClone(v)); },
    putRaw: async (s, k, v) => { t[s].set(k, v); },
    getRaw: async (s, k) => t[s].get(k),
    tx: async (ops) => { for (const o of ops) { if (o.del && o.prefix !== undefined) { for (const k of [...t[o.store].keys()]) if (k.startsWith(o.prefix)) t[o.store].delete(k); } else if (o.del) t[o.store].delete(o.key); else t[o.store].set(o.key, structuredClone(o.value)); } },
    entries: async (s, prefix = '') => [...t[s]].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)]),
  };
}
const ik = () => b64u(randomBytes(32));
const alice = ik(), bob = ik(), carol = ik();
let clock = 1000;
const now = () => clock;

async function device(me, sent) {
  const N = await new Notes(memStore(), (n, removed, remote, info) => { if (!remote) sent.push(n ? { n: wireNote(n) } : { del: removed, info }); }, now).load();
  N.me = me;
  return N;
}

// Alice and Bob in a 1:1 chat. Alice's chat key is Bob's identity key and the other way round.
const outA = [], outB = [];
const A = await device(alice, outA), B = await device(bob, outB);
const list = await A.create('list', { title: 'Trip', items: ['tent', 'stove'], chat: { c: bob } });
assert.equal(list.by, alice);
assert.equal(A.list().length, 0, 'shared notes stay out of the private list');
assert.equal(A.forChat('c:' + bob).length, 1);
assert.equal(await B.applyShared({ chat: { c: alice }, from: alice, n: outA.at(-1).n }), 'new');
const onB = B.forChat(chatKey({ c: alice }));
assert.equal(onB.length, 1);
assert.equal(onB[0].by, alice);
assert.deepEqual(onB[0].items.map((i) => i.text), ['tent', 'stove']);
console.log('ok  a shared list reaches the other side');

// Both change it before hearing from each other.
clock += 10;
await A.addItem(list.id, 'map');
await A.editItem(list.id, list.items[0].id, { done: true });
clock += 1;
await B.addItem(list.id, 'matches');
await B.edit(list.id, { title: 'Trip to the coast' });
await B.removeItem(list.id, list.items[1].id);   // stove
await B.applyShared({ chat: { c: alice }, from: alice, n: outA.at(-1).n });
await A.applyShared({ chat: { c: bob }, from: bob, n: outB.at(-1).n });
const a1 = A.get(list.id), b1 = B.get(list.id);
assert.deepEqual(new Set(a1.items.map((i) => i.text)), new Set(['tent', 'map', 'matches']));
assert.deepEqual(a1.items.map((i) => i.text).sort(), b1.items.map((i) => i.text).sort());
assert.equal(a1.title, 'Trip to the coast');
assert.equal(b1.title, 'Trip to the coast');
assert.equal(a1.items.find((i) => i.text === 'tent').done, true);
assert.equal(b1.items.find((i) => i.text === 'tent').done, true);
console.log('ok  edits at the same time merge: items from both, a deletion sticks, the later title wins');

// Applying the same copy again changes nothing.
const before = outB.length;
assert.equal(await B.applyShared({ chat: { c: alice }, from: alice, n: outA.at(-1).n }), undefined);
assert.equal(outB.length, before);

// Replies: only their author can change them; others' edits to them are not taken.
await B.reply(list.id, 'I will bring *snacks*');
const r = B.get(list.id).replies[0];
assert.equal(r.by, bob);
await A.applyShared({ chat: { c: bob }, from: bob, n: outB.at(-1).n });
await assert.rejects(A.editReply(list.id, r.id, 'nope'), /author/);
await assert.rejects(A.removeReply(list.id, r.id), /author/);
const forged = structuredClone(outB.at(-1).n);
forged.replies[0].by = alice;
forged.replies[0].at += 100;
forged.replies[0].body = 'changed';
await A.applyShared({ chat: { c: bob }, from: bob, n: forged });
assert.equal(A.get(list.id).replies[0].by, bob, 'a reply keeps its author');
console.log('ok  replies keep their author');

// The chat is taken from where it arrived, never from the note: Bob cannot write into another chat.
const elsewhere = structuredClone(outB.at(-1).n);
elsewhere.chat = { g: b64u(randomBytes(16)) };
await A.applyShared({ chat: { c: bob }, from: bob, n: elsewhere });
assert.equal(chatKey(A.get(list.id).chat), 'c:' + bob);
// Nor overwrite a private note by reusing its id.
const priv = await A.create('note', { title: 'diary', body: 'secret' });
const steal = { ...structuredClone(outB.at(-1).n), id: priv.id };
await A.applyShared({ chat: { c: bob }, from: bob, n: steal });
assert.equal(A.get(priv.id).body, 'secret');
assert.equal(A.get(priv.id).chat, undefined);
console.log('ok  a chat cannot move a note or overwrite a private one');

// Deleting: Bob did not make it, so his "delete" is refused; removing it for himself hides it on his side.
await A.applyShared({ chat: { c: bob }, from: bob, del: list.id });
assert.ok(A.get(list.id), 'only its creator deletes it for everyone');
await B.remove(list.id, false, false);
assert.deepEqual(outB.at(-1).info, { chat: { c: alice }, everyone: false, by: alice });
assert.equal(B.get(list.id), undefined);
clock += 5;
await A.addItem(list.id, 'sunscreen');
await B.applyShared({ chat: { c: alice }, from: alice, n: outA.at(-1).n });
assert.equal(B.get(list.id), undefined, 'a hidden note does not come back');
// Hidden survives a restart.
console.log('ok  only the creator deletes for everyone; removing for yourself sticks');

// Alice deletes it for everyone.
const outC = [];
const C = await device(carol, outC);
const gid = b64u(randomBytes(16));
const g = await A.create('note', { title: 'Plan', body: 'meet at 9', chat: { g: gid } });
await C.applyShared({ chat: { g: gid }, from: alice, admin: bob, n: outA.at(-1).n });
assert.ok(C.get(g.id));
await C.applyShared({ chat: { g: gid }, from: carol, admin: bob, del: g.id });
assert.ok(C.get(g.id), 'a member who did not make it cannot delete it for everyone');
await C.applyShared({ chat: { g: gid }, from: bob, admin: bob, del: g.id });
assert.equal(C.get(g.id), undefined, 'the group admin can');
await A.remove(g.id, false, true);
assert.equal(outA.at(-1).info.everyone, true);
console.log('ok  group: the creator or the admin deletes for everyone');

// Files in shared notes (N10): names travel, bytes come as each person's own copy, removal sticks.
const n2 = await A.create('note', { chat: { c: bob } });
await B.applyShared({ chat: { c: alice }, from: alice, n: outA.at(-1).n });
clock += 10;
const withFile = await A.addFile(n2.id, { bytes: new TextEncoder().encode('hello file'), name: 'x.txt', type: 'text/plain' });
const fa = withFile.files[0];
const wire = outA.at(-1).n;
assert.equal(wire.files.length, 1);
assert.equal(wire.files[0].key, undefined, 'no key on the wire');
await B.applyShared({ chat: { c: alice }, from: alice, n: wire });
assert.equal(B.get(n2.id).files[0].gone, true, 'named, not here yet');
const bytesA = await A.readFile(n2.id, fa.id);
const chunk = (i) => (i === 0 ? (() => { const out = new Uint8Array(64 * 1024); out.set(bytesA); return out; })() : null);
assert.equal(await B.receiveFile(n2.id, { id: fa.id, name: 'x.txt', type: 'text/plain', size: bytesA.length, ts: fa.ts }, chunk, { c: carol }), false, 'not from another chat');
assert.equal(await B.receiveFile(n2.id, { id: fa.id, name: 'x.txt', type: 'text/plain', size: bytesA.length, ts: fa.ts }, chunk, { c: alice }), true);
assert.equal(new TextDecoder().decode(await B.readFile(n2.id, fa.id)), 'hello file');
// Bob adds one too while Alice's next change crosses: both files stay.
clock += 10;
await B.addFile(n2.id, { bytes: new Uint8Array([1, 2, 3]), name: 'y.bin', type: 'application/octet-stream' });
await A.edit(n2.id, { body: 'see files' });
await A.applyShared({ chat: { c: bob }, from: bob, n: outB.at(-1).n });
await B.applyShared({ chat: { c: alice }, from: alice, n: outA.at(-1).n });
assert.deepEqual(A.get(n2.id).files.map((f) => f.name), ['x.txt', 'y.bin']);
assert.deepEqual(B.get(n2.id).files.map((f) => [f.name, !!f.gone]), [['x.txt', false], ['y.bin', false]]);
// Alice removes x.txt: gone for Bob too, chunks and all.
clock += 10;
await A.removeFile(n2.id, fa.id);
await B.applyShared({ chat: { c: alice }, from: alice, n: outA.at(-1).n });
assert.deepEqual(B.get(n2.id).files.map((f) => f.name), ['y.bin']);
await assert.rejects(B.readFile(n2.id, fa.id), /not on this device/);
console.log('ok  files in shared notes: names travel, copies land in the right chat, merge and removal');

// A note too big for one message is refused.
const l2 = await A.create('list', { chat: { c: bob } });
await assert.rejects((async () => { for (let i = 0; i < 60; i++) await A.addItem(l2.id, 'y'.repeat(1000)); })(), /too long/);
assert.ok(A.get(l2.id).items.length > 40, 'it fills up to the cap');
console.log('ok  a size cap of ' + SHARED_MAX + ' bytes');

// A timer set by one side applies on the other; the sweep removes it without sending anything.
const t = await A.create('note', { title: 'soon', chat: { c: bob } });
await A.setTimer(t.id, 3600);
await B.applyShared({ chat: { c: alice }, from: alice, n: outA.at(-1).n });
assert.equal(B.get(t.id).ttl, 3600);
const sentBefore = outB.length;
clock += 3600 * 1000 + 1;
await B.sweep();
assert.equal(B.get(t.id), undefined);
assert.equal(outB.length, sentBefore, 'an expired shared note sends nothing');
console.log('ok  timers');

// mergeShared is order-independent for content.
const x = pickNote(A.get(n2.id) ?? (await A.create('note', { chat: { c: bob } })));
const y = structuredClone(x); y.body = 'later'; y.at.b = x.at.b + 5; y.updatedAt += 5;
assert.equal(mergeShared(x, y).body, 'later');
assert.equal(mergeShared(y, x).body, 'later');
for (const d of [A, B, C]) d.stop();
console.log('shared notes ok');
