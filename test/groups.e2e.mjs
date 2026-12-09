// Group chats with three real browsers: Alice knows Bob and Carol, who do not know each other.
// Start the app first (npx wrangler dev --port 8801), then:
//   NODE_PATH=$(npm root -g) node test/groups.e2e.mjs [http://127.0.0.1:8801]
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
const { chromium } = createRequire(import.meta.url)('playwright');

const base = process.argv[2] || 'http://127.0.0.1:8801';
const browser = await chromium.launch();
const problems = [];

async function user(name, pass, width = 1000) {
  const ctx = await browser.newContext({ viewport: { width, height: 780 }, permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problems.push(`${name}: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`${name}: ${e.message}`));
  await page.goto(base + '/?app');
  await page.fill('#name', name);
  await page.fill('#pass1', pass);
  await page.fill('#pass2', pass);
  await page.click('button[type=submit]');
  await page.waitForSelector('.shell');
  return { ctx, page, name, pass };
}
const step = (s) => console.log('ok  ' + s);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const send = async (u, text) => {   // the thread panel, when open, has the composer that counts
  const at = (await u.page.locator('.thread-layer:not(.closing) .thread-panel').count()) ? '.thread-layer:not(.closing) .thread-panel ' : '';
  await u.page.fill(at + '.composer textarea', text);
  await u.page.click(at + '.icon-btn.send');
};
const bubble = (u, text) => u.page.locator('.msg', { hasText: text }).first();
const action = async (u, text, label) => { await bubble(u, text).locator('.bubble').click(); await u.page.click(`dialog.sheet >> text="${label}"`); };
const closeSheet = (u) => u.page.click('dialog.sheet .sheet-head .icon-btn');
const confirm = (u) => u.page.click('dialog.sheet .btn.danger >> nth=-1');
// On a narrow screen the chat covers the list: go back to it first.
const toList = async (u) => { const back = u.page.locator('.chat .bar .icon-btn.only-narrow'); if (await back.isVisible()) await back.click(); };
const open = async (u, name, kind = '') => { await toList(u); await u.page.click(`.contact${kind}:has(.contact-name:has-text("${name}"))`); await u.page.waitForSelector(`.head-name:has-text("${name}")`); };
const openGroup = (u, name) => open(u, name, '.group-row');
const row = (u, name, kind = ':not(.group-row)') => u.page.locator(`.contact${kind}:has(.contact-name:has-text("${name}"))`);

const unlock = async (u) => { await u.page.fill('#pass', u.pass); await u.page.click('button[type=submit]'); await u.page.waitForSelector('.shell'); };
const newId = () => randomBytes(16).toString('base64url');

/**
 * Act as a modified client: with the app locked, take this user's real sessions out of storage and
 * send hand-made payloads over them, properly encrypted, straight to the relay. Placeholders:
 * $GID (the group), $ME / $IK:<name> (identity keys), $MSG:<text> (id of the message with that text),
 * $REV, $REV-1 and $MEMBERS (the roster this user holds).
 */
async function forge(u, sends) {
  await u.page.reload();
  await u.page.waitForSelector('#pass');
  await u.page.evaluate(async ({ pass, sends }) => {
    const [{ Store }, C, B, T] = await Promise.all(['store', 'crypto', 'bytes', 'transport'].map((m) => import(`/core/${m}.js`)));
    const store = await Store.unlock(pass);
    const contacts = (await store.entries('contacts')).map(([, c]) => c);
    const group = (await store.entries('kv', 'group:'))[0][1];
    const messages = (await store.entries('messages', group.id + ':')).map(([, m]) => m);
    const me = B.b64u((await store.get('kv', 'identity')).pub);
    const fill = (v) => {
      if (Array.isArray(v)) return v.map(fill);
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)]));
      if (typeof v !== 'string' || v[0] !== '$') return v;
      if (v === '$GID') return group.gid;
      if (v === '$ME') return me;
      if (v === '$REV') return group.rev;
      if (v === '$REV-1') return group.rev - 1;
      if (v === '$MEMBERS') return group.members;
      if (v.startsWith('$IK:')) return B.b64u(contacts.find((c) => c.name === v.slice(4)).ik);
      if (v.startsWith('$MSG:')) return messages.find((m) => m.body === v.slice(5)).id;
      throw new Error('unknown placeholder ' + v);
    };
    for (const s of sends) {
      const c = contacts.find((x) => x.name === s.to);
      const { state, wire } = C.ratchetEncrypt(c.ratchet, B.pack(fill(s.payload)));
      c.ratchet = state;
      await store.put('contacts', c.id, c);   // never reuse a message key, even in a test
      const status = await T.postMessage(c.peer.relay, c.peer.sid, c.peer.tok, B.concat(Uint8Array.of(C.TYPE_MESSAGE), wire));
      if (status !== 202) throw new Error('the relay answered ' + status);
    }
    store.close();
  }, { pass: u.pass, sends });
  await unlock(u);
}

async function inviteLink(u) {
  await toList(u);
  if (await u.page.locator('.empty .btn').count()) await u.page.click('.empty .btn');
  else { await u.page.click('button[aria-label="New chat, group, note or list"]'); await u.page.click('dialog.sheet >> text="Add a contact"'); }
  await u.page.waitForSelector('.qr svg');
  await u.page.click('text=Copy link');
  return u.page.evaluate(() => navigator.clipboard.readText());
}
async function useLink(u, link) {
  await toList(u);
  if (await u.page.locator('.empty .btn').count()) await u.page.click('.empty .btn');
  else { await u.page.click('button[aria-label="New chat, group, note or list"]'); await u.page.click('dialog.sheet >> text="Add a contact"'); }
  await u.page.click('.tab[data-tab=scan]');
  await u.page.fill('input[type=url]', link);
  await u.page.click('dialog.sheet button[type=submit]');
}
async function pair(a, b) {
  await useLink(b, await inviteLink(a));
  await b.page.waitForSelector(`.head-name:has-text("${a.name}")`);
  await a.page.waitForSelector(`.head-name:has-text("${b.name}")`);
}

const alice = await user('Alice', 'correct horse battery staple');
const bob = await user('Bob', 'another long passphrase');
const carol = await user('Carol', 'a third long passphrase', 360);   // the narrowest supported screen

await pair(alice, bob);
await pair(alice, carol);
assert.equal(await row(bob, 'Carol').count(), 0);
assert.equal(await row(carol, 'Bob').count(), 0);
step('Alice knows Bob and Carol; Bob and Carol are strangers');

// --- Alice creates a group ---
await alice.page.click('button[aria-label="New chat, group, note or list"]');
await alice.page.click('dialog.sheet >> text="New group"');
await alice.page.fill('#group-name', 'Trip <i>plans</i>');
await alice.page.locator('.pick:has-text("Bob") input').check();
await alice.page.locator('.pick:has-text("Carol") input').check();
await alice.page.click('dialog.sheet button[type=submit]');
await alice.page.waitForSelector('.head-name:has-text("Trip")');
await alice.page.waitForSelector('.sys:has-text("You created this group")');
await row(bob, 'Trip', '.group-row').waitFor();
await toList(carol);
await row(carol, 'Trip', '.group-row').waitFor();
assert.equal(await row(bob, 'Trip', '.group-row').locator('.count').innerText(), '3');
assert.equal(await bob.page.locator('.contact-name i').count(), 0, 'a group name is never parsed as HTML');
step('group created; members see it in their chat list with a member count');

// --- nothing happens on a member's device until they agree to join ---
await openGroup(bob, 'Trip');
await bob.page.waitForSelector('.lockbar:has-text("You were added to this group")');
assert.ok(await bob.page.locator('.composer textarea').isDisabled(), 'cannot post before joining');
await bob.page.waitForTimeout(1500);
await toList(bob);
assert.equal(await row(bob, 'Carol').count(), 0, 'no introduction before Bob joins');
assert.equal(await row(carol, 'Bob').count(), 0, 'no introduction before Carol joins');
await openGroup(bob, 'Trip');
await bob.page.click('.lockbar >> text="Join"');
await bob.page.waitForSelector('.lockbar', { state: 'hidden' });
await toList(bob);
await openGroup(carol, 'Trip');
await carol.page.click('.lockbar >> text="Join"');
await toList(carol);
step('joining is asked first; no contacts are made before that');

// --- once both joined, Bob and Carol are introduced with no further step ---
await row(bob, 'Carol').waitFor();
await row(carol, 'Bob').waitFor();
assert.equal(await bob.page.locator('dialog.sheet').count(), 0, 'no prompt on Bob');
assert.equal(await carol.page.locator('dialog.sheet').count(), 0, 'no prompt on Carol');
await openGroup(bob, 'Trip');
await openGroup(carol, 'Trip');
await bob.page.waitForSelector('.head-sub:has-text("3 members")');
await carol.page.waitForSelector('.head-sub:has-text("3 members")');
await bob.page.waitForSelector('.sys:has-text("Alice added you to this group")');
// The introduced contact is real (same safety number on both sides) and starts out unverified.
const safety = async (u, name) => {
  await open(u, name, ':not(.group-row)');
  await u.page.waitForSelector('.head-sub:has-text("Not verified yet")');
  await u.page.click('.head-id');
  const digits = (await u.page.locator('.safety').innerText()).replace(/\s+/g, '');
  await u.page.waitForSelector('dialog.sheet >> text=/You met through the group/');
  assert.equal(await u.page.locator('dialog.sheet input[role=switch]').first().isChecked(), false);
  await closeSheet(u);
  return digits;
};
const sb = await safety(bob, 'Carol'), sc = await safety(carol, 'Bob');
assert.equal(sb.length, 60);
assert.equal(sb, sc);
await openGroup(bob, 'Trip');
await openGroup(carol, 'Trip');
step('Bob and Carol became contacts through the introduction, unverified, with matching safety numbers');

// --- a message from each, seen by the other two with the right sender name ---
const sender = async (u, text) => { await bubble(u, text).waitFor(); return bubble(u, text).locator('.sender').innerText(); };
await send(alice, 'hello from Alice <b>x</b>');
assert.equal(await sender(bob, 'hello from Alice'), 'Alice');
assert.equal(await sender(carol, 'hello from Alice'), 'Alice');
await send(bob, 'hello from Bob');
assert.equal(await sender(alice, 'hello from Bob'), 'Bob');
assert.equal(await sender(carol, 'hello from Bob'), 'Bob');
await send(carol, 'hello from Carol');
assert.equal(await sender(alice, 'hello from Carol'), 'Carol');
assert.equal(await sender(bob, 'hello from Carol'), 'Carol');
assert.equal(await bubble(alice, 'hello from Alice').locator('.sender').count(), 0, 'no sender label on your own message');
assert.equal(await bob.page.locator('.msg b').count(), 0, 'message text is never parsed as HTML');
await alice.page.waitForSelector('.msg.me:has-text("hello from Alice") .ticks.sent');
await carol.page.waitForSelector('.msg.me:has-text("hello from Carol") .ticks.sent');
step('a message from each member reaches the other two with the right sender name');

// --- thread reply ---
await action(bob, 'hello from Alice', 'Reply in thread');
await bob.page.waitForSelector('.banner:not([hidden]) .reply-to:has-text("hello from Alice")');
await send(bob, 'threaded reply from Bob');
await bob.page.waitForSelector('.head-name:has-text("Thread")');   // sending opens the thread
await bob.page.click('.thread-layer:not(.closing) .thread-panel .bar .icon-btn >> nth=0');
// the thread is private: Alice (the author) gets it, Carol sees nothing at all
await alice.page.waitForSelector('.thread-link:has-text("1 reply")');
assert.equal(await alice.page.locator('.msg:has-text("threaded reply from Bob")').count(), 0, 'thread replies stay out of the group chat');
await alice.page.click('.thread-link');
await alice.page.waitForSelector('.head-sub:has-text("Private with Bob")');
assert.equal(await alice.page.locator('.thread-layer:not(.closing) .thread-panel .msg').count(), 2);
await send(alice, 'private answer to Bob');
await bob.page.waitForSelector('.thread-link:has-text("2 replies")');
await alice.page.click('.thread-layer:not(.closing) .thread-panel .bar .icon-btn >> nth=0');
await carol.page.waitForTimeout(1500);
assert.equal(await carol.page.locator('.thread-link').count(), 0, 'Carol sees no thread');
assert.equal(await carol.page.locator('.thread-badge').count(), 0, 'Carol has no threads');
assert.equal(await carol.page.getByText('threaded reply from Bob').count(), 0);
assert.equal(await carol.page.getByText('private answer to Bob').count(), 0);
step('thread reply');

// --- reactions, with a count when two people use the same emoji ---
await bubble(carol, 'hello from Alice').locator('.bubble').click();
await carol.page.click('.react-pick >> nth=1');
await alice.page.waitForSelector('.msg.me:has-text("hello from Alice") .react:has-text("❤️")');
await bob.page.waitForSelector('.msg:has-text("hello from Alice") .react:has-text("❤️")');
assert.equal(await bob.page.locator('.msg:has-text("hello from Alice") .react-n').count(), 0, 'no count for a single reaction');
await bob.page.click('.msg:has-text("hello from Alice") .react');   // Bob joins in by tapping the chip
for (const u of [alice, bob, carol]) await u.page.waitForSelector('.msg:has-text("hello from Alice") .react:has-text("❤️") .react-n:has-text("2")');
assert.equal(await alice.page.locator('.msg:has-text("hello from Alice") .react').count(), 1, 'one chip per emoji');
step('reactions with a count');

// --- edit: only the author is offered it, and it reaches everyone ---
await bubble(bob, 'hello from Alice').locator('.bubble').click();
assert.equal(await bob.page.locator('dialog.sheet >> text="Edit"').count(), 0, 'cannot edit someone else’s message');
assert.equal(await bob.page.locator('dialog.sheet >> text="Delete for everyone"').count(), 0);
await closeSheet(bob);
await action(alice, 'hello from Alice', 'Edit');
await alice.page.fill('.composer textarea', 'hello from Alice, edited');
await alice.page.click('.icon-btn.send');
for (const u of [bob, carol]) await u.page.waitForSelector('.msg:has-text("hello from Alice, edited") .meta:has-text("edited")');
step('edit');

// --- delete for everyone ---
await bob.page.click('.thread-link:has-text("2 replies")');
await action(bob, 'threaded reply from Bob', 'Delete for everyone');
await confirm(bob);
await alice.page.click('.thread-link');
await bubble(alice, 'threaded reply from Bob').waitFor({ state: 'detached' });
await alice.page.click('.thread-layer:not(.closing) .thread-panel .bar .icon-btn >> nth=0');
await bob.page.click('.thread-layer:not(.closing) .thread-panel .bar .icon-btn >> nth=0');   // out of the thread
step('delete for everyone');

// --- disappearing timer: admin only, synced to the group ---
await carol.page.click('.head-id');
assert.equal(await carol.page.locator('dialog.sheet select').count(), 0, 'a member cannot change the timer');
assert.equal(await carol.page.locator('dialog.sheet button:has-text("Remove")').count(), 0, 'a member cannot remove people');
assert.equal(await carol.page.locator('dialog.sheet input[aria-label="Group name"]').count(), 0, 'a member cannot rename');
await carol.page.waitForSelector('dialog.sheet .member:has-text("Alice") >> text=Runs the group');
await carol.page.waitForSelector('dialog.sheet .member:has-text("Bob") >> text=Not verified');
await closeSheet(carol);
await alice.page.click('.head-id');
await alice.page.selectOption('dialog.sheet select', '3600');
await closeSheet(alice);
for (const u of [bob, carol]) await u.page.waitForSelector('.sys:has-text("Alice set messages to disappear after 1 hour")');
await send(bob, 'this one will vanish');
await carol.page.waitForSelector('.msg:has-text("this one will vanish") .meta svg');
step('disappearing timer is set by the admin and reaches every member');

// --- nothing readable at rest ---
const leaked = await alice.page.evaluate(async () => {
  const db = await new Promise((r) => { const q = indexedDB.open('deadrop'); q.onsuccess = () => r(q.result); });
  let text = '';
  for (const name of db.objectStoreNames) {
    const tx = db.transaction(name).objectStore(name);
    const [keys, vals] = await Promise.all([tx.getAllKeys(), tx.getAll()].map((q) => new Promise((r) => { q.onsuccess = () => r(q.result); })));
    for (const v of vals) text += v instanceof Uint8Array ? new TextDecoder('latin1').decode(v) : JSON.stringify(v);
    text += keys.join(' ');
  }
  db.close();
  return ['Trip', 'hello from', 'Carol', 'g-state'].filter((needle) => text.includes(needle));
});
assert.deepEqual(leaked, [], 'plaintext found in IndexedDB');
step('group name, roster and messages are encrypted at rest');

// --- Alice removes Carol: Carol stops receiving, Bob does not ---
await alice.page.click('.head-id');
await alice.page.click('button[aria-label="Remove Carol"]');
await confirm(alice);
await alice.page.waitForSelector('dialog.sheet h3:has-text("Members (2)")');
await closeSheet(alice);
await carol.page.waitForSelector('.sys:has-text("You were removed from this group")');
await carol.page.waitForSelector('.lockbar:has-text("You were removed")');
assert.equal(await carol.page.locator('.composer textarea').isDisabled(), true);
await bob.page.waitForSelector('.sys:has-text("Carol is no longer in the group")');
await bob.page.waitForSelector('.head-sub:has-text("2 members")');
await send(alice, 'after Carol was removed');
await bubble(bob, 'after Carol was removed').waitFor();
await send(bob, 'Bob after the removal');
await bubble(alice, 'Bob after the removal').waitFor();
// Carol is still a contact of both, so anything addressed to her would arrive. Prove the link works, then check nothing did.
await open(alice, 'Carol', ':not(.group-row)');
await send(alice, 'direct to Carol');
await toList(carol);
await carol.page.waitForSelector('.contact:not(.group-row) .badge');
await openGroup(carol, 'Trip');
await pause(1500);
assert.equal(await bubble(carol, 'after Carol was removed').count(), 0, 'a removed member got a group message');
assert.equal(await bubble(carol, 'Bob after the removal').count(), 0, 'a removed member got a group message');
await openGroup(alice, 'Trip');
step('a removed member no longer receives group messages; the others still do');

// --- hostile input: modified clients sending well-encrypted but illegitimate group payloads ---
// Carol is no longer a member but still has sessions with Alice and Bob.
await forge(carol, [
  { to: 'Alice', payload: { t: 'msg', g: '$GID', id: newId(), ts: Date.now(), body: 'intruder message' } },
  { to: 'Alice', payload: { t: 'react', g: '$GID', id: '$MSG:hello from Bob', emoji: '😮' } },
  { to: 'Alice', payload: { t: 'g-leave', g: '$GID' } },
  { to: 'Bob', payload: { t: 'msg', g: '$GID', id: newId(), ts: Date.now(), body: 'intruder message' } },
  // A roster from someone who is not the admin: once naming herself admin, once claiming to be Alice.
  { to: 'Bob', payload: { t: 'g-state', g: '$GID', name: 'Hacked', admin: '$ME', members: [{ ik: '$ME', name: 'Carol' }, { ik: '$IK:Bob', name: 'Bob' }], rev: 99, ttl: 0 } },
  { to: 'Bob', payload: { t: 'g-state', g: '$GID', name: 'Hacked', admin: '$IK:Alice', members: [{ ik: '$IK:Alice', name: 'A' }, { ik: '$ME', name: 'Carol' }, { ik: '$IK:Bob', name: 'Bob' }], rev: 99, ttl: 0 } },
  // A brand-new group "from Alice" that Carol made up.
  { to: 'Bob', payload: { t: 'g-state', g: newId(), name: 'Hacked', admin: '$IK:Alice', members: [{ ik: '$IK:Alice', name: 'A' }, { ik: '$IK:Bob', name: 'Bob' }], rev: 1, ttl: 0 } },
  { to: 'Bob', payload: { t: 'g-intro', g: '$GID', from: '$IK:Alice', link: 'https://evil.example/#i=' + 'A'.repeat(87) } },
  // Controls: ordinary 1:1 messages sent the same way, after the forged ones, must arrive.
  { to: 'Alice', payload: { t: 'msg', id: newId(), ts: Date.now(), body: 'control from Carol' } },
  { to: 'Bob', payload: { t: 'msg', id: newId(), ts: Date.now(), body: 'control from Carol' } },
]);
for (const u of [alice, bob]) {
  await open(u, 'Carol', ':not(.group-row)');
  await bubble(u, 'control from Carol').waitFor();
  await openGroup(u, 'Trip');
  assert.equal(await bubble(u, 'intruder message').count(), 0, 'a group message from a non-member was shown');
  assert.equal(await u.page.locator('.react:has-text("😮")').count(), 0, 'a reaction from a non-member was shown');
  assert.equal(await u.page.locator('.contact:has-text("Hacked")').count(), 0, 'a roster from a non-admin was accepted');
  assert.equal(await u.page.locator('.sys:has-text("Carol left")').count(), 0, 'a g-leave from a non-member was accepted');
  await u.page.waitForSelector('.head-sub:has-text("2 members")');
}
step('ignored: group payloads from a non-member, rosters from a non-admin');

// Bob is a member but not the admin, and not the author of Carol's message.
await forge(bob, [
  { to: 'Alice', payload: { t: 'edit', g: '$GID', id: '$MSG:hello from Carol', body: 'defaced' } },
  { to: 'Alice', payload: { t: 'del', g: '$GID', id: '$MSG:hello from Carol' } },
  { to: 'Alice', payload: { t: 'g-state', g: '$GID', name: 'Hacked', admin: '$ME', members: [{ ik: '$ME', name: 'Bob' }, { ik: '$IK:Alice', name: 'A' }], rev: 99, ttl: 0 } },
  { to: 'Alice', payload: { t: 'ttl', g: '$GID', ttl: 300 } },
  { to: 'Alice', payload: { t: 'msg', g: '$GID', id: newId(), ts: Date.now(), body: 'control from Bob' } },
]);
await bubble(alice, 'control from Bob').waitFor();
assert.equal(await bubble(alice, 'hello from Carol').count(), 1, 'a member deleted someone else’s message');
assert.equal(await bubble(alice, 'defaced').count(), 0, 'a member edited someone else’s message');
assert.equal(await alice.page.locator('.contact:has-text("Hacked")').count(), 0);
assert.equal(await alice.page.locator('.head-sub:has-text("5 minutes")').count(), 0, 'a member changed the timer');
await openGroup(bob, 'Trip');
step('ignored: edit and delete by someone other than the author, admin-only changes from a member');

// Alice is the admin, replaying rosters at the revision the others already hold, and an older one.
await forge(alice, [
  { to: 'Bob', payload: { t: 'g-state', g: '$GID', name: 'Stale', admin: '$ME', members: '$MEMBERS', rev: '$REV', ttl: 0 } },
  { to: 'Bob', payload: { t: 'g-state', g: '$GID', name: 'Stale', admin: '$ME', members: '$MEMBERS', rev: '$REV-1', ttl: 0 } },
  { to: 'Bob', payload: { t: 'g-state', g: '$GID', name: 'Stale', admin: '$ME', members: 'nonsense', rev: 1000, ttl: 0 } },
  { to: 'Bob', payload: { t: 'msg', g: '$GID', id: newId(), ts: Date.now(), body: 'control from Alice' } },
]);
await bubble(bob, 'control from Alice').waitFor();
assert.equal(await bob.page.locator('.head-name').innerText(), 'Trip <i>plans</i>');
assert.equal(await bob.page.locator('.sys:has-text("renamed")').count(), 0, 'a stale roster was applied');
await bob.page.waitForSelector('.head-sub:has-text("1 hour")');
await openGroup(alice, 'Trip');
step('ignored: a roster with a stale or repeated revision, and a malformed one');

// --- Bob leaves and Alice sees it ---
await bob.page.click('.head-id');
await bob.page.click('dialog.sheet >> text="Leave group"');
await confirm(bob);
await bob.page.waitForSelector('.lockbar:has-text("You left this group")');
await alice.page.waitForSelector('.sys:has-text("Bob left the group")');
await alice.page.waitForSelector('.head-sub:has-text("1 member")');
assert.equal(await bob.page.locator('.composer textarea').isDisabled(), true);
await closeSheet(bob);
step('a member leaves and the admin sees it');

// --- delete the group locally ---
await bob.page.click('.head-id');
await bob.page.click('dialog.sheet >> text="Delete group"');
await confirm(bob);
await row(bob, 'Trip', '.group-row').waitFor({ state: 'detached' });
await row(bob, 'Alice').waitFor();
step('a group can be deleted from the device');

// --- a contact with no session (as after restoring a backup) shows "Reconnect needed" ---
await bob.page.reload();
await bob.page.waitForSelector('#pass');
await bob.page.evaluate(async (pass) => {
  const { Store } = await import('/core/store.js');
  const store = await Store.unlock(pass);
  for (const [key, c] of await store.entries('contacts')) {
    if (c.name !== 'Alice') continue;
    for (const k of ['ratchet', 'peer', 'myTok']) delete c[k];
    await store.put('contacts', key, c);
  }
  store.close();
}, bob.pass);
await bob.page.fill('#pass', bob.pass);
await bob.page.click('button[type=submit]');
await bob.page.waitForSelector('.shell');
await row(bob, 'Alice').locator('.contact-preview:has-text("Reconnect needed")').waitFor();
await open(bob, 'Alice', ':not(.group-row)');
await bob.page.waitForSelector('.head-sub:has-text("Reconnect needed")');
assert.equal(await bob.page.locator('.composer textarea').isDisabled(), true);
assert.equal(await bob.page.locator('.icon-btn.send').isDisabled(), true);
await bob.page.click('.lockbar >> text="Add a contact"');
await bob.page.waitForSelector('dialog.sheet[data-kind=add] .qr svg');
// Pairing again re-attaches the session to the same chat.
await bob.page.click('text=Copy link');
const again = await bob.page.evaluate(() => navigator.clipboard.readText());
await closeSheet(bob);
await useLink(alice, again);
await bob.page.waitForSelector('.head-sub:has-text("Not verified yet")');
assert.equal(await bob.page.locator('.composer textarea').isDisabled(), false);
assert.equal(await row(bob, 'Alice').count(), 1, 'still one chat with Alice');
await send(bob, 'reconnected');
await alice.page.waitForSelector('.head-name:has-text("Bob")');
await bubble(alice, 'reconnected').waitFor();
step('a contact without a session shows "Reconnect needed" and works again after pairing');

// --- a second group: rename, add someone later, the admin deletes a contact, the admin leaves ---
await alice.page.click('button[aria-label="New chat, group, note or list"]');
await alice.page.click('dialog.sheet >> text="New group"');
await alice.page.fill('#group-name', 'Second');
await alice.page.locator('.pick:has-text("Bob") input').check();
await alice.page.click('dialog.sheet button[type=submit]');
await alice.page.waitForSelector('.head-sub:has-text("2 members")');
await openGroup(bob, 'Second');
await bob.page.click('.lockbar >> text="Join"');
await bob.page.waitForSelector('.lockbar', { state: 'hidden' });
await alice.page.click('.head-id');
await alice.page.fill('dialog.sheet input[aria-label="Group name"]', 'Second, renamed');
await alice.page.keyboard.press('Tab');
await bob.page.waitForSelector('.head-name:has-text("Second, renamed")');
await bob.page.waitForSelector('.sys:has-text("Alice renamed the group")');
await alice.page.click('dialog.sheet >> text="Add people"');
await alice.page.locator('.pick:has-text("Carol") input').check();
await alice.page.click('dialog.sheet >> text="Add to group"');
await alice.page.waitForSelector('dialog.sheet h3:has-text("Members (3)")');
await closeSheet(alice);
await bob.page.waitForSelector('.sys:has-text("Alice added Carol")');
await openGroup(carol, 'Second, renamed');
await carol.page.click('.lockbar >> text="Join"');
await carol.page.waitForSelector('.lockbar', { state: 'hidden' });
await send(carol, 'Carol in the second group');   // Bob and Carol already know each other: no new introduction is needed
assert.equal(await sender(bob, 'Carol in the second group'), 'Carol');
assert.equal(await sender(alice, 'Carol in the second group'), 'Carol');
assert.equal(await row(bob, 'Carol').count(), 1, 'no duplicate contact');
step('rename and add a member later');

// Deleting a contact as admin takes them out of the group for everyone.
await open(alice, 'Carol', ':not(.group-row)');
await alice.page.click('.head-id');
await alice.page.click('text=Delete contact and chat');
await confirm(alice);
await row(alice, 'Carol').waitFor({ state: 'detached' });
await bob.page.waitForSelector('.head-sub:has-text("2 members")');
await send(bob, 'only Alice should get this');
await openGroup(alice, 'Second, renamed');
await bubble(alice, 'only Alice should get this').waitFor();
await pause(1000);
assert.equal(await bubble(carol, 'only Alice should get this').count(), 0);
step('an admin who deletes a contact removes them from the group');

await alice.page.click('.head-id');
await alice.page.click('dialog.sheet >> text="Leave group"');
await confirm(alice);
await closeSheet(alice);
await bob.page.waitForSelector('.lockbar:has-text("so it is closed")');
assert.equal(await bob.page.locator('.composer textarea').isDisabled(), true);
await bubble(bob, 'only Alice should get this').locator('.bubble').click();
assert.equal(await bob.page.locator('dialog.sheet .react-pick').count(), 0, 'no reactions in a closed group');
assert.equal(await bob.page.locator('dialog.sheet >> text="Delete for me"').count(), 1);
await closeSheet(bob);
step('when the admin leaves, the group is read-only for everyone');

assert.deepEqual(problems, [], 'console errors');
await browser.close();
console.log('\ngroups e2e passed');
