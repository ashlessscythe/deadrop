// node test/backup.test.mjs
// What a backup may contain, the file format, and what a restore writes. No browser needed.
import assert from 'node:assert/strict';
import * as C from '../public/core/crypto.js';
import * as B from '../public/core/backup.js';
import { utf8, randomBytes, b64u, concat, equal, pack, unpack } from '../public/core/bytes.js';

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log('ok  ' + name); };
const id = () => b64u(randomBytes(16));
const latin1 = (b) => Buffer.from(b).toString('latin1');

// A device with everything a real one holds, including all the things a backup must leave out.
function device() {
  const identity = C.genIdentity(), peer = C.genIdentity();
  const sid = randomBytes(16), tok = randomBytes(16);
  const { record } = C.createInvite(identity, sid, tok);
  const ratchet = C.initSender(randomBytes(32), randomBytes(64), C.genDH().pub);
  const cid = id(), m1 = id(), m2 = id(), m3 = id(), m4 = id(), gid = id(), gm = id();
  const contact = {
    id: cid, ik: peer.pub, name: 'Bob Example', alias: 'Bobby', verified: true, ttl: 300, unread: 3, createdAt: 1700000000000,
    last: { id: m2, ts: 1700000002000, text: 'see you at nine', from: 'them' },
    peer: { relay: 'https://relay.example', sid: id(), tok: id() }, myTok: id(), ratchet, via: gid,
  };
  const pending = { id: id(), ik: C.genIdentity().pub, name: '', alias: '', verified: false, ttl: 0, unread: 0, last: null, createdAt: 1700000000500, ratchet, myTok: id(), peer: { relay: 'https://relay.example', sid: id(), tok: id() } };
  const messages = [
    [`${cid}:${m1}`, { id: m1, from: 'me', ts: 1700000001000, body: 'the secret plan', status: 'read', reactions: { them: '👍' } }],
    [`${cid}:${m2}`, { id: m2, from: 'them', ts: 1700000002000, body: 'see you at nine', reactions: {}, re: m1, edited: true }],
    [`${cid}:${m3}`, { id: m3, from: 'me', ts: 1700000003000, body: 'never left the outbox', status: 'queued', reactions: {} }],
    [`${cid}:${m4}`, { id: m4, from: 'them', ts: 1700000004000, body: 'gone soon', reactions: {}, expiresAt: 1700000300000 }],
    [`g_${gid}:${gm}`, { id: gm, from: b64u(peer.pub), ts: 1700000005000, body: 'group hello', reactions: { [b64u(peer.pub)]: '❤️', me: '😂' } }],
    [`${id()}:${m1}`, { id: m1, from: 'me', ts: 1, body: 'orphan of a deleted chat', status: 'sent', reactions: {} }],
  ];
  const group = { gid, name: 'Climbing', admin: b64u(identity.pub), members: [{ ik: b64u(peer.pub), name: 'Bob Example' }], rev: 2, ttl: 0 };
  return {
    identity, peer, cid, gid, ids: { m1, m2, m3, m4, gm },
    kv: {
      identity, profile: { name: 'Alice Example' }, settings: { readReceipts: false, notify: true, extra: 'x' },
      mailbox: { relay: 'https://relay.example', sid, token: randomBytes(32) },
      expiries: [{ cid, id: m4, at: 1700000300000 }], push: { endpoint: 'https://fcm.googleapis.com/x' },
    },
    contacts: [contact, pending], messages, groups: [[`group:${gid}`, group]],
    invites: [[b64u(tok), record]], outbox: [['k', { cid, relay: 'https://relay.example', sid: id(), tok: id(), wire: randomBytes(64) }]],
  };
}

// The Store surface readForBackup uses, serving full records.
function fakeStore(d) {
  const tables = { contacts: d.contacts.map((c) => [c.id, c]), messages: d.messages, invites: d.invites, outbox: d.outbox, kv: Object.entries(d.kv).concat(d.groups) };
  return {
    get: async (store, key) => structuredClone(tables[store].find(([k]) => k === key)?.[1]),
    entries: async (store, prefix = '') => structuredClone(tables[store].filter(([k]) => k.startsWith(prefix))),
  };
}

function keysOf(value, out = new Set()) {
  if (value && typeof value === 'object' && !(value instanceof Uint8Array)) {
    if (!Array.isArray(value)) for (const k of Object.keys(value)) out.add(k);
    for (const v of Object.values(value)) keysOf(v, out);
  }
  return out;
}
function bytesOf(value, out = []) {
  if (value instanceof Uint8Array) out.push(value);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) bytesOf(v, out);
  return out;
}

const d = device();
const contents = B.backupContents(await B.readForBackup(fakeStore(d)), 1700000100000);

await test('export holds no ratchet, token, peer address, invite, outbox or mailbox', () => {
  const keys = keysOf(contents);
  for (const f of ['ratchet', 'myTok', 'peer', 'token', 'tok', 'sid', 'mailbox', 'invite', 'invites', 'outbox', 'bundleKey', 'kemSecret', 'ek', 'rk', 'cks', 'ckr', 'dhs', 'dhr', 'skipped', 'wire', 'push', 'expiries', 'unread', 'via', 'extra'])
    assert.ok(!keys.has(f), `field ${f} is in the backup`);
  assert.deepEqual([...keysOf(contents.contacts)].sort(), ['alias', 'createdAt', 'from', 'id', 'ik', 'last', 'name', 'text', 'ts', 'ttl', 'verified'].sort());
  assert.deepEqual(Object.keys(contents).sort(), ['contacts', 'exportedAt', 'groups', 'identity', 'messages', 'notes', 'profile', 'settings', 'v']);
  // The only private key material is the identity key: no other secret byte string from the device appears.
  const r = d.contacts[0].ratchet;
  const secrets = [r.rk, r.cks, r.dhs.priv, r.dhs.pub, d.kv.mailbox.token, d.kv.mailbox.sid, d.invites[0][1].kemSecret, d.invites[0][1].bundleKey, d.invites[0][1].ek.priv, d.outbox[0][1].wire];
  const present = bytesOf(contents);
  for (const s of secrets) assert.ok(!present.some((p) => equal(p, s)), 'a session secret is in the backup');
  const text = new TextDecoder().decode(pack(contents));
  for (const s of [d.contacts[0].myTok, d.contacts[0].peer.sid, d.contacts[0].peer.tok, 'relay.example', 'fcm.googleapis']) assert.ok(!text.includes(s), `${s} is in the backup`);
});

await test('export keeps identity, profile, settings, contacts, messages and groups', () => {
  assert.ok(equal(contents.identity.priv, d.identity.priv) && equal(contents.identity.pub, d.identity.pub));
  assert.deepEqual(contents.profile, { name: 'Alice Example' });
  assert.deepEqual(contents.settings, { readReceipts: false, notify: true });
  assert.equal(contents.contacts.length, 2);
  const c = contents.contacts[0];
  assert.deepEqual({ ...c, ik: null }, { id: d.cid, ik: null, name: 'Bob Example', alias: 'Bobby', verified: true, ttl: 300, createdAt: 1700000000000, last: { id: d.ids.m2, ts: 1700000002000, text: 'see you at nine', from: 'them' } });
  assert.ok(equal(c.ik, d.peer.pub));
  assert.equal(contents.messages.length, 4, 'the orphan and the disappearing message are left out, the rest are kept');
  assert.ok(!contents.messages.some(([, m]) => m.expiresAt !== undefined || m.body === 'gone soon'), 'disappearing messages never go into a backup');
  assert.deepEqual(contents.messages[1][1], { id: d.ids.m2, from: 'them', ts: 1700000002000, body: 'see you at nine', reactions: {}, re: d.ids.m1, edited: true });
  assert.deepEqual(contents.groups, d.groups);
});

await test('a record that smuggles a session field is refused, not exported', () => {
  const g = device();
  g.groups[0][1].members[0].ratchet = { rk: randomBytes(32) };
  assert.throws(() => B.backupContents({ ...g.kv, contacts: g.contacts, messages: g.messages, groups: g.groups }), B.BackupError);
  assert.throws(() => B.assertNoSessionFields({ a: [{ b: { myTok: 'x' } }] }), B.BackupError);
  assert.throws(() => B.assertNoSessionFields(JSON.parse('{"__proto__":{"x":1}}')), B.BackupError);
  B.assertNoSessionFields(contents);
});

const PASS = 'correct horse battery staple';
const file = await B.encryptBackup(contents, PASS);

await test('file format: clear header, then ciphertext with nothing readable', () => {
  const nl = file.indexOf(10);
  const head = JSON.parse(Buffer.from(file.subarray(0, nl)).toString());
  assert.deepEqual(Object.keys(head), ['format', 'v', 'kdf', 'salt']);
  assert.equal(head.format, 'deadrop-backup');
  assert.equal(head.v, 1);
  assert.ok(head.kdf.m >= C.KDF_DEFAULT.m * 2 && head.kdf.t >= C.KDF_DEFAULT.t, 'at least as strong as the vault');
  assert.match(head.salt, /^[A-Za-z0-9_-]{22}$/);
  const raw = latin1(file);
  for (const s of ['the secret plan', 'Bob Example', 'Alice Example', 'Bobby', 'Climbing', d.cid, b64u(d.identity.pub), '"body"']) assert.ok(!raw.includes(s), `${s} is readable in the file`);
  assert.match(B.backupFileName(new Date(2026, 0, 5)), /^deadrop-backup-2026-01-05\.deadrop$/);
});

await test('round trip', async () => {
  assert.deepEqual(await B.decryptBackup(file, PASS), contents);
  // NFKC: the same passphrase typed with a different Unicode form still opens it.
  const f2 = await B.encryptBackup(contents, 'café au lait ok', { m: 32768, t: 3, p: 1 });
  assert.deepEqual(await B.decryptBackup(f2, 'café au lait ok'), contents);
});

await test('wrong passphrase, tampering and bad headers are refused', async () => {
  await assert.rejects(B.decryptBackup(file, 'correct horse battery stapler'), /Wrong backup passphrase/);
  const nl = file.indexOf(10);
  const flip = (i) => { const f = file.slice(); f[i] ^= 1; return f; };
  await assert.rejects(B.decryptBackup(flip(file.length - 1), PASS), B.BackupError);
  await assert.rejects(B.decryptBackup(flip(nl + 30), PASS), B.BackupError);
  await assert.rejects(B.decryptBackup(file.subarray(0, file.length - 40), PASS), B.BackupError);
  // The header is authenticated: lowering the cost or changing anything else breaks decryption.
  const head = JSON.parse(Buffer.from(file.subarray(0, nl)).toString());
  const withHead = (hd) => concat(utf8(JSON.stringify(hd)), file.subarray(nl));
  await assert.rejects(B.decryptBackup(withHead({ ...head, extra: 1 }), PASS), /Wrong backup passphrase/);
  // Hostile cost parameters are refused before any work is done.
  for (const kdf of [{ m: 8, t: 1, p: 1 }, { m: 2 ** 30, t: 3, p: 1 }, { m: 65536, t: 1e6, p: 1 }, { m: 65536, t: 3 }, { m: '65536', t: 3, p: 1 }, null])
    await assert.rejects(B.decryptBackup(withHead({ ...head, kdf }), PASS), /not supported/);
  await assert.rejects(B.decryptBackup(withHead({ ...head, v: 2 }), PASS), /newer version/);
  await assert.rejects(B.decryptBackup(withHead({ ...head, format: 'x' }), PASS), /not a Deadrop backup/);
  await assert.rejects(B.decryptBackup(withHead({ ...head, salt: 'AAAA' }), PASS), B.BackupError);
  await assert.rejects(B.decryptBackup(utf8('hello, I am a text file'), PASS), /not a Deadrop backup/);
  await assert.rejects(B.decryptBackup(new Uint8Array(0), PASS), /not a Deadrop backup/);
  await assert.rejects(B.encryptBackup(contents, 'short'), /at least 12/);
});

await test('a validly encrypted file with bad or dangerous records is refused whole', async () => {
  // Someone who knows the passphrase (or a buggy exporter) cannot get session state restored.
  const kdf = { m: 32768, t: 3, p: 1 };
  const forge = async (mutate) => {
    const c = unpack(pack(contents)); mutate(c);
    const salt = randomBytes(16);
    const header = utf8(JSON.stringify({ format: 'deadrop-backup', v: 1, kdf, salt: b64u(salt) }));
    return concat(header, Uint8Array.of(10), C.seal(await C.deriveKek(PASS, salt, kdf), pack(c), header));
  };
  assert.deepEqual(await B.decryptBackup(await forge(() => {}), PASS), contents);
  await assert.rejects(B.decryptBackup(await forge((c) => { c.contacts[0].ratchet = d.contacts[0].ratchet; }), PASS), /session data/);
  await assert.rejects(B.decryptBackup(await forge((c) => { c.mailbox = d.kv.mailbox; }), PASS), /session data/);
  await assert.rejects(B.decryptBackup(await forge((c) => { c.identity.pub = randomBytes(32); }), PASS), /identity key/);
  await assert.rejects(B.decryptBackup(await forge((c) => { c.contacts[1].id = c.contacts[0].id; }), PASS), /twice/);
  // Shape checks (pure, no key derivation needed).
  const broken = (mutate) => { const c = unpack(pack(contents)); mutate(c); return () => B.backupContents(c, c.exportedAt); };
  assert.throws(broken((c) => { c.contacts[0].ik = randomBytes(31); }), B.BackupError);
  assert.throws(broken((c) => { c.contacts[0].id = '../../x'; }), B.BackupError);
  assert.throws(broken((c) => { c.contacts[0].name = 'x'.repeat(49); }), B.BackupError);
  assert.throws(broken((c) => { c.contacts[0].ttl = 7; }), B.BackupError);
  assert.throws(broken((c) => { c.contacts[1].ik = c.identity.pub; }), B.BackupError);
  assert.throws(broken((c) => { c.messages[0][1].body = { html: '<b>' }; }), B.BackupError);
  assert.throws(broken((c) => { c.messages[0][1].id = c.messages[1][1].id; }), B.BackupError);
  assert.throws(broken((c) => { c.messages[0][0] = 'kv:identity'; }), B.BackupError);
  assert.throws(broken((c) => { c.messages[0][1].ts = 'now'; }), B.BackupError);
  assert.throws(broken((c) => { c.messages[0][1].reactions = { 'someone else': 'x' }; }), B.BackupError);
  assert.throws(broken((c) => { c.messages.push(c.messages[0]); }), B.BackupError);
  assert.throws(broken((c) => { c.groups[0][0] = 'mailbox'; }), B.BackupError);
  assert.throws(broken((c) => { c.groups[0][0] = 'identity'; }), B.BackupError);
  assert.throws(broken((c) => { c.groups[0][1].blob = 'x'.repeat(70000); }), B.BackupError);
  assert.throws(broken((c) => { c.contacts = 'none'; }), B.BackupError);
  assert.throws(broken((c) => { delete c.profile; }), B.BackupError);
});

await test('restore writes a new mailbox, session-less contacts and nothing from the old device', () => {
  const now = 1700000200000;
  const ops = B.restoreOps(contents, 'https://new.example', now);
  const other = B.restoreOps(contents, 'https://new.example', now);
  const get = (list, store, key) => list.find((o) => o.store === store && o.key === key)?.value;
  assert.deepEqual([...new Set(ops.map((o) => o.store))].sort(), ['contacts', 'kv', 'messages']);
  assert.ok(ops.every((o) => !o.del && typeof o.key === 'string'));
  assert.deepEqual(ops.filter((o) => o.store === 'kv').map((o) => o.key).sort(), ['expiries', `group:${d.gid}`, 'identity', 'mailbox', 'profile', 'settings']);

  const mb = get(ops, 'kv', 'mailbox');
  assert.deepEqual(Object.keys(mb), ['relay', 'sid', 'token']);
  assert.equal(mb.relay, 'https://new.example');
  assert.equal(mb.sid.length, 16);
  assert.equal(mb.token.length, 32);
  assert.ok(!equal(mb.sid, d.kv.mailbox.sid) && !equal(mb.token, d.kv.mailbox.token), 'the old mailbox is not reused');
  assert.ok(!equal(mb.sid, get(other, 'kv', 'mailbox').sid), 'every restore gets its own mailbox');

  const c = get(ops, 'contacts', d.cid);
  assert.deepEqual(Object.keys(c).sort(), ['alias', 'createdAt', 'id', 'ik', 'last', 'name', 'ttl', 'unread', 'verified']);
  assert.equal(c.unread, 0);
  const keys = keysOf(ops.filter((o) => o.key !== 'mailbox').map((o) => o.value));
  for (const f of ['ratchet', 'myTok', 'peer', 'token', 'tok', 'sid']) assert.ok(!keys.has(f), `restore writes ${f}`);

  const m = (mid) => get(ops, 'messages', `${d.cid}:${mid}`);
  assert.equal(m(d.ids.m1).status, 'read');
  assert.equal(m(d.ids.m3).status, 'failed', 'a message that was still queued cannot be sent any more');
  assert.equal(m(d.ids.m2).read, true);
  assert.deepEqual(get(ops, 'kv', 'expiries'), [], 'no disappearing message is restored, so no timers');
  assert.equal(get(ops, 'messages', `${d.cid}:${d.ids.m4}`), undefined, 'a disappearing message is never restored');
  assert.ok(get(ops, 'messages', `g_${d.gid}:${d.ids.gm}`));
  // A disappearing message whose time has passed is not restored.
  const late = B.restoreOps(contents, 'https://new.example', 1700000300001);
  assert.equal(get(late, 'messages', `${d.cid}:${d.ids.m4}`), undefined);
  assert.deepEqual(get(late, 'kv', 'expiries'), []);
});

await test('a muted chat stays muted through a backup; a damaged mute is dropped', () => {
  const src = unpack(pack(contents));
  src.contacts[0].mute = 8640000000000000;
  src.contacts[1].mute = 'soon';
  const out = B.backupContents(src, src.exportedAt);
  assert.equal(out.contacts[0].mute, 8640000000000000);
  assert.ok(!('mute' in out.contacts[1]));
});

await test('a pinned chat stays pinned through a backup; a damaged pin is dropped', () => {
  const src = unpack(pack(contents));
  src.contacts[0].pin = 1700000050000;
  src.contacts[1].pin = 'soon';
  const out = B.backupContents(src, src.exportedAt);
  assert.equal(out.contacts[0].pin, 1700000050000);
  assert.ok(!('pin' in out.contacts[1]));
});

console.log(`\n${n} backup tests passed`);
