// node test/autobackup.test.mjs
// Automatic backups (Pro): the stored key, the schedule, file names and which old files are deleted. No browser needed.
import assert from 'node:assert/strict';
import * as C from '../public/core/crypto.js';
import * as B from '../public/core/backup.js';
import * as A from '../public/core/autobackup.js';
import { utf8, fromUtf8, pack, unpack } from '../public/core/bytes.js';

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log('ok  ' + name); };
const HOUR = 3600e3, DAY = 24 * HOUR;
const PASS = 'correct horse battery staple';

const identity = C.genIdentity();
const src = { identity, profile: { name: 'Alice' }, settings: {}, contacts: [], messages: [], groups: [], notes: [] };
const store = {
  get: async (s, k) => ({ identity, profile: { name: 'Alice' }, settings: {} })[k],
  entries: async () => [],
};

let rec;
await test('setting up keeps a key and salt, never the passphrase', async () => {
  rec = await A.newAutoBackup(PASS, 'daily', { name: 'Deadrop Backups', ref: 'bookmark', icloud: true });
  assert.equal(rec.key.length, 32);
  assert.equal(rec.salt.length, 16);
  assert.deepEqual(rec.kdf, B.BACKUP_KDF);
  assert.equal(rec.every, 'daily');
  assert.deepEqual(rec.folder, { name: 'Deadrop Backups', ref: 'bookmark', icloud: true });
  assert.ok(!fromUtf8(pack(rec)).includes(PASS), 'the passphrase is not in the record');
  assert.deepEqual(unpack(pack(rec)).key, rec.key, 'the record survives the store’s packing');
});

await test('setting up refuses a short passphrase, an unknown schedule, or no folder', async () => {
  await assert.rejects(A.newAutoBackup('short', 'daily', { name: 'x' }), B.BackupError);
  await assert.rejects(A.newAutoBackup(PASS, 'hourly', { name: 'x' }), B.BackupError);
  await assert.rejects(A.newAutoBackup(PASS, 'daily', null), B.BackupError);
});

await test('an automatic backup is an ordinary backup file that opens with the passphrase', async () => {
  const file = await A.makeAutoBackup(store, rec);
  const head = JSON.parse(fromUtf8(file.subarray(0, file.indexOf(10))));
  assert.equal(head.format, 'deadrop-backup');
  const back = await B.decryptBackup(file, PASS);
  assert.deepEqual(back.identity.pub, identity.pub);
  assert.equal(back.profile.name, 'Alice');
  await assert.rejects(B.decryptBackup(file, 'the wrong passphrase'), /Wrong backup passphrase/);
  // Two backups from the same key differ (fresh nonce) but share the header salt.
  const again = await A.makeAutoBackup(store, rec);
  assert.notDeepEqual(again, file);
  assert.equal(JSON.parse(fromUtf8(again.subarray(0, again.indexOf(10)))).salt, head.salt);
});

await test('a damaged stored key is refused', async () => {
  assert.throws(() => B.encryptBackupWithKey(src, { ...rec, key: new Uint8Array(5) }), B.BackupError);
  assert.throws(() => B.encryptBackupWithKey(src, { ...rec, kdf: { m: 1, t: 1, p: 1 } }), B.BackupError);
});

await test('schedule: due at once, then after a day or a week; failures wait before trying again', () => {
  const t = Date.UTC(2026, 11, 10, 9);
  assert.equal(A.isDue(null, t), false);
  assert.equal(A.isDue({ ...rec, last: 0 }, t), true);
  assert.equal(A.isDue({ ...rec, last: t - 23 * HOUR }, t), false);
  assert.equal(A.isDue({ ...rec, last: t - DAY + 60e3 }, t), true, 'a minute early still counts');
  assert.equal(A.isDue({ ...rec, every: 'weekly', last: t - 3 * DAY }, t), false);
  assert.equal(A.isDue({ ...rec, every: 'weekly', last: t - 7 * DAY }, t), true);
  assert.equal(A.isDue({ ...rec, last: 0, error: 'no folder', tried: t - HOUR }, t), false);
  assert.equal(A.isDue({ ...rec, last: 0, error: 'no folder', tried: t - 7 * HOUR }, t), true);
  assert.equal(A.nextDue({ ...rec, last: t }), t + DAY);
});

await test('file names sort by date, and only automatic backups are ever deleted', () => {
  const name = A.autoFileName(new Date(2026, 0, 2, 3, 4));
  assert.equal(name, 'deadrop-auto-2026-01-02-0304.deadrop');
  assert.ok(A.isAutoFile(name));
  const names = ['notes.txt', 'deadrop-backup-2026-01-01.deadrop', '../deadrop-auto-2026-01-09-0000.deadrop'];
  for (let d = 1; d <= 8; d++) names.push(`deadrop-auto-2026-01-0${d}-1200.deadrop`);
  const gone = A.toPrune(names, 5);
  assert.deepEqual(gone, ['deadrop-auto-2026-01-03-1200.deadrop', 'deadrop-auto-2026-01-02-1200.deadrop', 'deadrop-auto-2026-01-01-1200.deadrop']);
  assert.deepEqual(A.toPrune(names.slice(0, 5), 5), []);
  assert.equal(A.toPrune(names, 0).length, 7, 'always keeps at least the newest');
});

console.log(`\n${n} automatic backup tests passed`);
