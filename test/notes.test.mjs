// node test/notes.test.mjs: private notes and lists, and how they ride in a backup. No browser needed.
import assert from 'node:assert/strict';
import * as C from '../public/core/crypto.js';
import * as B from '../public/core/backup.js';
import { Notes, pickNote, noteTitle, NOTE_PREFIX } from '../public/core/notes.js';
import { pack, unpack } from '../public/core/bytes.js';

// An in-memory stand-in for the Store surface Notes uses.
function memStore() {
  const kv = new Map(), files = new Map();
  const t = { kv, files };
  return {
    kv, files,
    get: async (s, k) => structuredClone(t[s].get(k)),
    put: async (s, k, v) => { t[s].set(k, structuredClone(v)); },
    del: async (s, k) => { t[s].delete(k); },
    putRaw: async (s, k, v) => { t[s].set(k, v); },
    getRaw: async (s, k) => t[s].get(k),
    tx: async (ops) => { for (const o of ops) { if (o.del && o.prefix !== undefined) { for (const k of [...t[o.store].keys()]) if (k.startsWith(o.prefix)) t[o.store].delete(k); } else if (o.del) t[o.store].delete(o.key); else t[o.store].set(o.key, structuredClone(o.value)); } },
    entries: async (s, prefix = '') => [...t[s]].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, structuredClone(v)]),
  };
}

const store = memStore();
const changes = [];
const notes = await new Notes(store, (n, gone) => changes.push(n ? n.id : 'gone:' + gone)).load();
assert.equal(notes.size, 0);

const a = await notes.create('note', { title: 'Ideas', body: '*bold* plan' });
const l = await notes.create('list', { title: 'Groceries', items: ['milk', 'eggs'] });
assert.equal(store.kv.get(NOTE_PREFIX + a.id).body, '*bold* plan');
assert.deepEqual(l.items.map((i) => [i.text, i.done]), [['milk', false], ['eggs', false]]);

// Lists: add, tick, move, clear done, empty text removes.
await notes.addItem(l.id, '  bread ');
await notes.addItem(l.id, '   ');
let x = notes.get(l.id);
assert.deepEqual(x.items.map((i) => i.text), ['milk', 'eggs', 'bread']);
await notes.editItem(l.id, x.items[0].id, { done: true });
await notes.moveItem(l.id, x.items[2].id, -5);
assert.deepEqual(notes.get(l.id).items.map((i) => i.text), ['bread', 'milk', 'eggs']);
await notes.clearDone(l.id);
assert.deepEqual(notes.get(l.id).items.map((i) => i.text), ['bread', 'eggs']);
await notes.editItem(l.id, notes.get(l.id).items[1].id, { text: ' ' });
assert.deepEqual(notes.get(l.id).items.map((i) => i.text), ['bread']);

// Thread replies under a note.
await notes.reply(a.id, 'first thought');
await notes.reply(a.id, '  ');
const r = notes.get(a.id).replies;
assert.equal(r.length, 1);
await notes.editReply(a.id, r[0].id, 'better thought');
assert.equal(notes.get(a.id).replies[0].edited, true);
await notes.removeReply(a.id, r[0].id);
assert.equal(notes.get(a.id).replies.length, 0);

// Order: pinned first, then most recent. Reload from storage gives the same.
await notes.edit(a.id, { pinned: true });
assert.deepEqual(notes.list().map((n) => n.id), [a.id, l.id]);
const again = await new Notes(store).load();
assert.deepEqual(again.list().map((n) => n.id), [a.id, l.id]);
assert.deepEqual(again.get(a.id), notes.get(a.id));
assert.ok(changes.length > 5);

// Titles fall back to content.
assert.equal(noteTitle({ kind: 'note', title: ' ', body: '\nfirst line\nsecond', items: [] }), 'first line');
assert.equal(noteTitle({ kind: 'list', title: '', body: '', items: [] }), 'Untitled list');

// Damaged records are refused by pickNote and skipped on load.
assert.throws(() => pickNote({ ...notes.get(a.id), kind: 'html' }));
assert.throws(() => pickNote({ ...notes.get(a.id), id: '../x' }));
assert.throws(() => pickNote({ ...notes.get(a.id), body: 'x'.repeat(20001) }));
store.kv.set(NOTE_PREFIX + 'junk', { kind: 'note' });
assert.equal((await new Notes(store).load()).size, 2);
store.kv.delete(NOTE_PREFIX + 'junk');

// Files kept with a note: sealed chunks in the 'files' store, readable back, gone with the note.
const big = new Uint8Array(1500000).map((_, i) => i % 251);
await notes.addFile(l.id, { bytes: big, name: '../evil/plan.pdf', type: 'application/pdf' });
const f = notes.get(l.id).files[0];
assert.equal(f.name, '.._evil_plan.pdf'.replace(/^\.+/, ''));
assert.equal(f.n, 2);
assert.equal([...store.files.keys()].filter((k) => k.startsWith(NOTE_PREFIX + l.id + ':')).length, 2);
assert.ok(![...store.files.values()].some((v) => Buffer.from(v).includes(Buffer.from(big.subarray(0, 64)))), 'chunks are sealed');
assert.deepEqual(await notes.readFile(l.id, f.id), big);
await notes.addFile(l.id, { bytes: new Uint8Array([1, 2, 3]), name: 'x.txt', type: 'text/plain' });
await notes.removeFile(l.id, f.id);
assert.deepEqual(notes.get(l.id).files.map((x) => x.name), ['x.txt']);
assert.equal([...store.files.keys()].length, 1);

await notes.remove(l.id);
assert.equal(store.files.size, 0, 'deleting a list deletes its files');
assert.equal(store.kv.has(NOTE_PREFIX + l.id), false);
assert.equal(changes.at(-1), 'gone:' + l.id);

// Timers: a note disappears once its time is up, on the next sweep or load.
let clock = 1700000000000;
const ts = memStore();
const timed = await new Notes(ts, null, () => clock).load();
const t1 = await timed.create('note', { body: 'brief' });
const t2 = await timed.create('note', { body: 'stays' });
await assert.rejects(timed.setTimer(t1.id, 42));
await timed.setTimer(t1.id, 3600);
assert.equal(timed.get(t1.id).expiresAt, clock + 3600e3);
await timed.setTimer(t2.id, 86400); await timed.setTimer(t2.id, 0);
assert.equal(timed.get(t2.id).expiresAt, undefined);
clock += 3601e3;
assert.deepEqual(timed.list().map((n) => n.id), [t2.id], 'hidden as soon as it is due');
await timed.sweep();
assert.equal(ts.kv.has(NOTE_PREFIX + t1.id), false);
timed.stop();

// Backups: notes go in, come back out, and a damaged one spoils the file.
const identity = C.genIdentity();
const src = { identity, profile: { name: 'A' }, settings: { readReceipts: true, notify: false }, contacts: [], messages: [], groups: [], notes: notes.list() };
const contents = B.backupContents(src, 1700000000000);
assert.equal(contents.notes.length, 1);
const file = await B.encryptBackup(contents, 'a long backup passphrase', { m: 32768, t: 3, p: 1 });
const back = await B.decryptBackup(file, 'a long backup passphrase');
assert.deepEqual(back.notes, contents.notes);
const ops = B.restoreOps(back, 'https://new.example');
assert.deepEqual(ops.find((o) => o.key === NOTE_PREFIX + a.id)?.value, notes.get(a.id));
// A note's files go into a backup as names only, and an expired note is not restored.
const withFile = await notes.create('note', { title: 'has a file' });
await notes.addFile(withFile.id, { bytes: new Uint8Array([9, 9, 9]), name: 'a.bin', type: '' });
const bc = B.backupContents({ ...src, notes: notes.list() });
const bf = bc.notes.find((n) => n.id === withFile.id).files[0];
assert.deepEqual(Object.keys(bf).sort(), ['gone', 'id', 'name', 'size', 'ts', 'type']);
const exp = { ...structuredClone(notes.get(a.id)), ttl: 3600, expiresAt: 1000 };
assert.equal(B.restoreOps(B.backupContents({ ...src, notes: [exp] }), 'https://n.example', 2000).some((o) => o.key === NOTE_PREFIX + a.id), false);
assert.equal(B.backupContents({ ...src, notes: undefined }).notes.length, 0, 'older backups have no notes');
const bad = unpack(pack(src)); bad.notes[0].items = 'x';
assert.throws(() => B.backupContents(bad), B.BackupError);
const twice = { ...src, notes: [src.notes[0], src.notes[0]] };
assert.throws(() => B.backupContents(twice), B.BackupError);
console.log('notes ok');
