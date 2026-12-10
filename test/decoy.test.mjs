// node test/decoy.test.mjs
// The decoy vault behind the duress PIN (docs/SPEC.md, section D). No browser needed.
import assert from 'node:assert/strict';
import { decoyOps, topUpOps, STATE_KEY, DECOY_RELAY } from '../public/core/decoy.js';
import { SESSION_FIELDS } from '../public/core/backup.js';
import { NOTE_PREFIX } from '../public/core/notes.js';

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log('ok  ' + name); };
const now = Date.UTC(2026, 11, 10, 17);

function fields(v, out = new Set(), depth = 0) {
  if (v && typeof v === 'object' && !(v instanceof Uint8Array) && depth < 20) for (const [k, x] of Object.entries(v)) { out.add(k); fields(x, out, depth + 1); }
  return out;
}

await test('the decoy looks like a restored vault: people, a group, notes, a new mailbox', () => {
  const ops = decoyOps({ name: 'Alice', settings: { readReceipts: false, notify: true }, relay: 'https://relay.example', now });
  const kv = Object.fromEntries(ops.filter((o) => o.store === 'kv').map((o) => [o.key, o.value]));
  assert.equal(kv.profile.name, 'Alice');
  assert.deepEqual(kv.settings, { readReceipts: false, notify: true });
  assert.equal(kv.mailbox.relay, 'https://relay.example');
  assert.equal(kv.mailbox.sid.length, 16);
  const contacts = ops.filter((o) => o.store === 'contacts').map((o) => o.value);
  assert.equal(contacts.length, 9);   // five people, and the four others in the group
  assert.ok(contacts.some((c) => c.name === 'Mom'));
  assert.ok(contacts.some((c) => c.name.endsWith('(work)')));
  const groups = Object.entries(kv).filter(([k]) => k.startsWith('group:')).map(([, g]) => g);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].name, 'Fantasy league');
  assert.ok(groups[0].members.some((m) => m.name === 'Alice'));
  const notes = Object.entries(kv).filter(([k]) => k.startsWith(NOTE_PREFIX)).map(([, v]) => v);
  assert.deepEqual(notes.map((x) => x.title).sort(), ['Books and shows', 'Car', 'Gift ideas', 'Groceries', 'To do']);
  const msgs = ops.filter((o) => o.store === 'messages').map((o) => o.value);
  assert.ok(msgs.length > 100, `only ${msgs.length} messages`);
  for (const m of msgs) assert.ok(m.ts < now && m.ts > now - 60 * 86400e3, 'a message outside the last 60 days');
  for (const m of msgs) assert.doesNotMatch(m.body, /\{\w+\}/, 'an unfilled placeholder');
  for (const c of contacts.filter((x) => x.last)) assert.ok(msgs.some((m) => m.id === c.last.id), 'a chat preview that is not a message');
  assert.equal(contacts.filter((x) => x.via === groups[0].gid).length, 4);
});

await test('the decoy\'s people have made-up sessions that go nowhere; nothing else holds session state; every run differs', () => {
  const a = decoyOps({ name: 'A', relay: 'https://r.example', now }), b = decoyOps({ name: 'A', relay: 'https://r.example', now });
  for (const o of a.filter((x) => x.store === 'contacts')) {
    assert.equal(o.value.peer.relay, DECOY_RELAY);
    assert.ok(o.value.ratchet && o.value.myTok);
  }
  const keys = fields(a.filter((o) => o.key !== 'mailbox' && o.store !== 'contacts').map((o) => o.value));
  for (const f of SESSION_FIELDS) assert.ok(!keys.has(f), `decoy has ${f}`);
  const ident = (ops) => ops.find((o) => o.key === 'identity').value.pub.join();
  assert.notEqual(ident(a), ident(b));
});

await test('opening the decoy later adds the chatter since, and nothing when little time passed', async () => {
  const ops = decoyOps({ name: 'A', relay: 'https://r.example', now });
  const db = new Map(ops.map((o) => [o.store + '/' + o.key, o.value]));
  const get = async (s, k) => db.get(s + '/' + k);
  assert.deepEqual(await topUpOps(get, now + 3600e3), []);
  const later = now + 14 * 86400e3;
  const more = await topUpOps(get, later);
  const msgs = more.filter((o) => o.store === 'messages').map((o) => o.value);
  assert.ok(msgs.length > 10, `only ${msgs.length} new messages after two weeks`);
  for (const m of msgs) assert.ok(m.ts > now && m.ts < later);
  assert.equal(more.find((o) => o.key === STATE_KEY).value.at, later);
  for (const o of more.filter((x) => x.store === 'contacts')) assert.ok(o.value.last.ts > now);
  // A chat the person deleted from the decoy stays deleted.
  const gone = ops.find((o) => o.store === 'contacts').key;
  db.delete('contacts/' + gone);
  const again = await topUpOps(get, later);
  assert.ok(!again.some((o) => o.key === gone || (o.store === 'messages' && o.key.startsWith(gone + ':'))));
});

await test('a chat does not repeat an exchange until it has had every one', () => {
  const ops = decoyOps({ name: 'A', relay: 'https://r.example', now });
  const state = ops.find((o) => o.key === STATE_KEY).value;
  for (const u of Object.values(state.used)) assert.equal(new Set(u).size, u.length);
});

console.log(`${n} decoy tests passed`);
