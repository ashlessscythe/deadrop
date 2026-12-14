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

// A seeded random source, so the statistics below are the same on every run.
function seeded(seed) { return () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const afternoon = new Date(2026, 11, 10, 16, 30).getTime();   // local time, like the phone

function unreadCheck(ops, now) {
  const msgs = ops.filter((o) => o.store === 'messages');
  const byConv = new Map();
  for (const o of msgs) {
    assert.ok(o.value.ts <= now, 'a message in the future');
    if (o.value.from !== 'me' && !o.value.read) { const cid = o.key.slice(0, o.key.lastIndexOf(':')); byConv.set(cid, (byConv.get(cid) || 0) + 1); }
  }
  for (const o of ops) {
    const cid = o.store === 'contacts' ? o.key : o.store === 'kv' && o.key.startsWith('group:') ? 'g_' + o.key.slice(6) : null;
    if (cid) assert.equal(o.value.unread || 0, byConv.get(cid) || 0, 'an unread count that does not match its messages');
  }
  return { unread: [...byConv.values()].reduce((a, b) => a + b, 0), newest: Math.max(...msgs.map((o) => o.value.ts)) };
}

await test('a new decoy usually has something from today, often still unread, with matching counts', () => {
  let withUnread = 0, today = 0;
  const N = 60;
  for (let i = 0; i < N; i++) {
    const { unread, newest } = unreadCheck(decoyOps({ name: 'A', relay: 'https://r.example', now: afternoon, rand: seeded(i + 1) }), afternoon);
    if (unread) withUnread++;
    if (newest > afternoon - 86400e3) today++;
  }
  assert.ok(withUnread > N / 2, `only ${withUnread}/${N} decoys have an unread message`);
  assert.ok(today > N * 0.8, `only ${today}/${N} decoys have a message from the last day`);
});

await test('a top-up after a day or more brings something recent, and keeps counts right', async () => {
  let recent = 0;
  const N = 40;
  for (let i = 0; i < N; i++) {
    const rand = seeded(1000 + i);
    const ops = decoyOps({ name: 'A', relay: 'https://r.example', now: afternoon - 3 * 86400e3, rand });
    const db = new Map(ops.map((o) => [o.store + '/' + o.key, o.value]));
    const more = await topUpOps(async (s, k) => db.get(s + '/' + k), afternoon, rand);
    const msgs = more.filter((o) => o.store === 'messages').map((o) => o.value);
    for (const m of msgs) assert.ok(m.ts > afternoon - 3 * 86400e3 && m.ts <= afternoon);
    if (msgs.length && Math.max(...msgs.map((m) => m.ts)) > afternoon - 86400e3) recent++;
    for (const o of more.filter((x) => x.store === 'contacts' || x.key.startsWith('group:'))) {
      const cid = o.store === 'contacts' ? o.key : 'g_' + o.key.slice(6);
      const fresh = msgs.filter((m, j) => more.filter((x) => x.store === 'messages')[j].key.startsWith(cid + ':') && m.from !== 'me' && !m.read).length;
      assert.equal(o.value.unread, (db.get(o.store + '/' + o.key).unread || 0) + fresh);
    }
  }
  assert.ok(recent > N * 0.8, `only ${recent}/${N} top-ups brought a message from the last day`);
});

await test('a damaged decoy state skips what is broken and still moves on', async () => {
  const ops = decoyOps({ name: 'A', relay: 'https://r.example', now });
  const db = new Map(ops.map((o) => [o.store + '/' + o.key, o.value]));
  const state = db.get('kv/' + STATE_KEY);
  const [first] = Object.keys(state.roles);
  db.set('kv/' + STATE_KEY, { ...state, iks: 'nope', used: { [first]: [999, -1, 'x', 0, 0] } });
  const get = async (s, k) => { if (k === first) throw new Error('broken record'); return db.get(s + '/' + k); };
  const later = now + 10 * 86400e3;
  const more = await topUpOps(get, later);
  const next = more.find((o) => o.key === STATE_KEY).value;
  assert.equal(next.at, later);
  assert.deepEqual(next.iks, []);
  assert.ok(!more.some((o) => o.store === 'messages' && o.key.startsWith('g_')), 'the group grew without its members');
  assert.ok(more.some((o) => o.store === 'messages'), 'nothing grew');
});

await test('about half the decoys have Mom pinned, weeks ago', () => {
  let pinned = 0;
  for (let i = 0; i < 40; i++) {
    const ops = decoyOps({ name: 'A', relay: 'https://relay.example', now });
    const pins = ops.filter((o) => o.store === 'contacts' && o.value.pin).map((o) => o.value);
    assert.ok(pins.length <= 1);
    if (pins.length) { pinned++; assert.equal(pins[0].name, 'Mom'); assert.ok(pins[0].pin < now - 14 * 86400e3); }
  }
  assert.ok(pinned > 5 && pinned < 35, `${pinned} of 40 pinned`);
});

console.log(`${n} decoy tests passed`);
