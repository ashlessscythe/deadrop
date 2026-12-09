// node test/folders.test.mjs: folders for private notes (1.5): moving, deleting, syncing between our devices, backups.
import assert from 'node:assert/strict';
import * as C from '../public/core/crypto.js';
import * as B from '../public/core/backup.js';
import { Notes, pickNote, wireNote, pickFolders, mergeFolders, FOLDERS_KEY, NOTE_PREFIX } from '../public/core/notes.js';

function memStore() {
  const t = { kv: new Map(), files: new Map(), contacts: new Map(), messages: new Map() };
  return {
    kv: t.kv,
    get: async (s, k) => structuredClone(t[s].get(k)),
    put: async (s, k, v) => { t[s].set(k, structuredClone(v)); },
    putRaw: async (s, k, v) => { t[s].set(k, v); },
    getRaw: async (s, k) => t[s].get(k),
    tx: async (ops) => { for (const o of ops) { if (o.del && o.prefix !== undefined) { for (const k of [...t[o.store].keys()]) if (k.startsWith(o.prefix)) t[o.store].delete(k); } else if (o.del) t[o.store].delete(o.key); else t[o.store].set(o.key, structuredClone(o.value)); } },
    entries: async (s, prefix = '') => [...t[s]].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)]),
  };
}

let clock = 1_000_000;
const now = () => clock++;
const store = memStore();
const synced = [], foldersOut = [];
const N = await new Notes(store, (n, gone) => synced.push(n ? n.id : 'gone:' + gone), now).load();
N.onFolders = (rec, remote) => foldersOut.push({ rec, remote });

const a = await N.create('note', { title: 'a' });
const b = await N.create('note', { title: 'b' });
const c = await N.create('list', { title: 'c' });
const work = await N.createFolder('  Work  ');
const home = await N.createFolder('home');
assert.equal(work.name, 'Work');
assert.deepEqual(N.folders().map((f) => f.name), ['home', 'Work'], 'by name, case ignored');
await assert.rejects(N.createFolder('   '), /name/);
assert.equal(foldersOut.length, 2);
assert.ok(store.kv.has(FOLDERS_KEY));

// New in a folder; moving several; moving is not an edit.
const d = await N.create('note', { title: 'd', folder: work.id });
assert.equal(N.folderOf(N.get(d.id)), work.id);
const before = N.get(a.id).updatedAt;
assert.equal(await N.move([a.id, b.id, a.id], work.id), 2);
assert.equal(N.get(a.id).updatedAt, before, 'moving keeps its place');
assert.deepEqual(N.listIn(work.id).map((n) => n.id).sort(), [a.id, b.id, d.id].sort());
assert.deepEqual(N.listIn(null).map((n) => n.id), [c.id]);
assert.equal(N.list().length, 4, 'list() still has every private note');
assert.equal(await N.move([a.id], work.id), 0, 'already there');
await assert.rejects(N.move([c.id], 'x'.repeat(22)), /gone/);

// Rename; delete keeping notes; delete with notes.
await N.renameFolder(home.id, 'Home');
assert.equal(N.folder(home.id).name, 'Home');
await N.move([c.id], home.id);
await N.removeFolder(home.id);
assert.equal(N.folder(home.id), null);
assert.equal(N.folderOf(N.get(c.id)), null);
assert.equal(N.get(c.id).folder, undefined, 'notes come back to the top level');
await N.removeFolder(work.id, { withNotes: true });
assert.equal(N.size, 1);
assert.deepEqual(N.foldersRecord.gone.map((g) => g.id).sort(), [home.id, work.id].sort());

// Shared notes are never in a folder, and a folder never goes over the wire to a chat.
const me = C.genIdentity();
N.me = Buffer.from(me.pub).toString('base64url');
const f2 = await N.createFolder('Trips');
const sn = await N.create('note', { title: 'shared', chat: { c: N.me }, folder: f2.id });
assert.equal(sn.folder, undefined);
assert.equal(await N.move([sn.id], f2.id), 0);
await N.move([c.id], f2.id);
assert.equal(wireNote(N.get(c.id)).folder, undefined);
assert.equal(pickNote({ ...N.get(c.id), folder: 'nope' }).folder, undefined, 'a bad folder id is dropped, not fatal');

// Another device: folders merge, a note in a folder it does not know yet shows at the top level until it does.
const s2 = memStore();
const N2 = await new Notes(s2, () => {}, now).load();
await N2.applyRemote(N.get(c.id));
assert.equal(N2.get(c.id).folder, f2.id);
assert.deepEqual(N2.listIn(null).map((n) => n.id), [c.id]);
await N2.applyFolders(N.foldersRecord);
assert.deepEqual(N2.listIn(f2.id).map((n) => n.id), [c.id]);
// Both rename; the later wins. One deletes; a later rename elsewhere does not bring it back past the deletion.
await N2.renameFolder(f2.id, 'Trips 2026');
await N.applyFolders(N2.foldersRecord);
assert.equal(N.folder(f2.id).name, 'Trips 2026');
const solo = await N2.createFolder('Solo');
await N.applyFolders(N2.foldersRecord);
await N.removeFolder(solo.id);
await N2.applyFolders(N.foldersRecord);
assert.equal(N2.folder(solo.id), null);
const stale = { list: [{ id: solo.id, name: 'Solo', createdAt: solo.createdAt, at: solo.at }], gone: [] };
assert.deepEqual(mergeFolders(N2.foldersRecord, pickFolders(stale)).list.map((f) => f.id), [f2.id]);
assert.throws(() => pickFolders({ list: 'x' }));
await N2.applyFolders({ list: 'x' });   // ignored, not thrown
// A reload keeps folders.
const N3 = await new Notes(store, () => {}, now).load();
assert.equal(N3.folder(f2.id).name, 'Trips 2026');

// Backups carry folders; older backups have none; a damaged record spoils the file.
const src = { identity: me, profile: { name: 'A' }, settings: { readReceipts: true, notify: false }, contacts: [], messages: [], groups: [], notes: N.list(), folders: N.foldersRecord };
const contents = B.backupContents(src, 1700000000000);
assert.deepEqual(contents.folders, N.foldersRecord);
assert.equal(contents.notes.find((n) => n.id === c.id).folder, f2.id);
const file = await B.encryptBackup(contents, 'a long backup passphrase', { m: 32768, t: 3, p: 1 });
const back = await B.decryptBackup(file, 'a long backup passphrase');
const ops = B.restoreOps(back, 'https://new.example');
assert.deepEqual(ops.find((o) => o.key === FOLDERS_KEY)?.value, N.foldersRecord);
assert.equal(ops.find((o) => o.key === NOTE_PREFIX + c.id)?.value.folder, f2.id);
assert.equal(B.backupContents({ ...src, folders: undefined }).folders, undefined);
assert.equal(B.restoreOps(B.backupContents({ ...src, folders: undefined }), 'https://n.example').some((o) => o.key === FOLDERS_KEY), false);
assert.throws(() => B.backupContents({ ...src, folders: { list: [{ id: 'bad' }] } }), B.BackupError);
const rs = memStore(); await rs.put('kv', FOLDERS_KEY, N.foldersRecord);
assert.deepEqual((await B.readForBackup({ ...rs, get: rs.get, entries: rs.entries })).folders, N.foldersRecord);
console.log('folders ok');
