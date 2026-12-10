// Passkey unlock and encrypted backup, in real browsers against a local relay.
// Start the app first (npx wrangler dev --port 8803), then: node test/vault.e2e.mjs [http://127.0.0.1:8803]
// Needs Playwright with Chromium available to `require('playwright')`.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

// WebAuthn refuses an IP address as the relying-party id, so the whole test runs on "localhost".
const base = (process.argv[2] || 'http://127.0.0.1:8803').replace('//127.0.0.1', '//localhost');
const browser = await chromium.launch();
const problems = [];

async function context(name) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 780 }, permissions: ['clipboard-read', 'clipboard-write'], acceptDownloads: true });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problems.push(`${name}: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`${name}: ${e.message}`));
  await page.goto(base + '/?app');
  return { ctx, page, name };
}
async function user(name, pass) {
  const u = await context(name);
  await u.page.fill('#name', name);
  await u.page.fill('#pass1', pass);
  await u.page.fill('#pass2', pass);
  await u.page.click('button[type=submit]');
  await u.page.waitForSelector('.shell');
  return { ...u, pass };
}
const send = async (u, text) => { await u.page.fill('.composer textarea', text); await u.page.click('.icon-btn.send'); };
const bubble = (u, text) => u.page.locator('.msg', { hasText: text }).first();
const step = (s) => console.log('ok  ' + s);
const settings = async (u, cat = 'security') => { await u.page.click('[aria-label="Settings"]'); await u.page.click(`[data-set=${cat}]`); await u.page.waitForSelector('dialog.sheet .set-page:not([hidden]) .vault'); };
const closeSheet = (u) => u.page.click('dialog.sheet >> nth=-1 >> .sheet-head .icon-btn');
const toList = async (u) => { if (await u.page.locator('.shell.chat-open').count()) await u.page.click('.chat .bar .icon-btn >> nth=0'); };

/** Open "Add a contact": the + button goes straight there, or through a chooser once a group could be made. */
async function openAdd(u) {
  await u.page.click('[aria-label="New chat, group, note or list"]');
  await u.page.waitForSelector('dialog.sheet');
  if (!(await u.page.locator('.tab[data-tab=scan]').count())) await u.page.click('dialog.sheet >> text="Add a contact"');
  await u.page.waitForSelector('.tab[data-tab=scan]');
}

/** Pair two unlocked users through the normal Add-a-contact flow: `a` shows a code, `b` uses the link. */
async function pair(a, b) {
  await openAdd(a);
  await a.page.waitForSelector('.qr svg');
  await a.page.click('text=Copy link');
  const link = await a.page.evaluate(() => navigator.clipboard.readText());
  await openAdd(b);
  await b.page.click('.tab[data-tab=scan]');
  await b.page.fill('input[type=url]', link);
  await b.page.click('dialog.sheet button[type=submit]');
  await b.page.waitForSelector(`.head-name:has-text("${a.name}")`);
  await a.page.waitForSelector(`.head-name:has-text("${b.name}")`);
}

/** Read this device's decrypted records with the app's own Store, through a second connection. */
const inspect = (u, pass) => u.page.evaluate(async (p) => {
  const { Store } = await import('./core/store.js');
  const { b64u } = await import('./core/bytes.js');
  const s = await Store.unlock(p);
  const out = {
    contacts: (await s.entries('contacts')).map(([, c]) => ({ fields: Object.keys(c).sort(), name: c.name, ik: b64u(c.ik), hasSession: !!(c.ratchet || c.peer || c.myTok) })),
    messages: (await s.entries('messages')).map(([, m]) => m.body),
    mailbox: b64u((await s.get('kv', 'mailbox')).sid),
    identity: b64u((await s.get('kv', 'identity')).pub),
    invites: (await s.entries('invites')).length,
    outbox: (await s.entries('outbox')).length,
  };
  s.close();
  return out;
}, pass);

const alice = await user('Alice', 'correct horse battery staple');
const bob = await user('Bob', 'another long passphrase');
await pair(alice, bob);
await send(bob, 'hello Alice, this is Bob');
await bubble(alice, 'hello Alice, this is Bob').waitFor();
await send(alice, 'private reply from Alice');
await bubble(bob, 'private reply from Alice').waitFor();
await alice.page.waitForSelector('.msg.me .ticks.read');
step('setup: two users paired and chatting');

// ---------- (a) passkey unlock ----------

const cdp = await alice.ctx.newCDPSession(alice.page);
await cdp.send('WebAuthn.enable');
const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
  protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
  isUserVerified: true, automaticPresenceSimulation: true, hasPrf: true,
} });
const passkeyButton = alice.page.locator('[data-vault=passkey-unlock]');
const lockedScreen = async () => { await alice.page.reload(); await alice.page.waitForSelector('#pass'); };

await lockedScreen();
await alice.page.waitForTimeout(300);
assert.equal(await passkeyButton.count(), 0, 'no passkey button before one is enrolled');
await alice.page.fill('#pass', alice.pass);
await alice.page.click('button[type=submit]');
await alice.page.waitForSelector('.shell');

await settings(alice);
await alice.page.click('[data-vault=add-passkey]');
await alice.page.waitForSelector('.vault-passkey');
assert.equal(await alice.page.locator('.vault-passkey').count(), 1);
assert.match(await alice.page.locator('.vault-passkey').innerText(), /Face ID \/ passkey added/);
assert.equal((await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials.length, 1);
const vaultRecord = () => alice.page.evaluate(async () => {
  const db = await new Promise((r) => { const q = indexedDB.open('deadrop'); q.onsuccess = () => r(q.result); });
  const v = await new Promise((r) => { const q = db.transaction('meta').objectStore('meta').get('vault'); q.onsuccess = () => r(q.result); });
  db.close();
  return { keys: Object.keys(v).sort(), passkeys: (v.passkeys || []).map((p) => ({ keys: Object.keys(p).sort(), salt: p.salt.length, wrapped: p.wrapped.length })) };
});
assert.deepEqual(await vaultRecord(), { keys: ['duress', 'kdf', 'passkeys', 'salt', 'v', 'wrapped'], passkeys: [{ keys: ['createdAt', 'id', 'salt', 'wrapped'], salt: 32, wrapped: 24 + 32 + 16 }] });
step('passkey enrolled from Settings; vault record holds only id, salt and the wrapped key');

await lockedScreen();
await passkeyButton.waitFor();
await passkeyButton.click();
await alice.page.waitForSelector('.shell');
await alice.page.click('.contact:not(.notes-row)');
await bubble(alice, 'hello Alice, this is Bob').waitFor();
await bubble(alice, 'private reply from Alice').waitFor();
await send(alice, 'sent after passkey unlock');
await bubble(bob, 'sent after passkey unlock').waitFor();
step('unlock with passkey after reload: existing chat is there and still works');

await toList(alice);
await settings(alice);
const newPass = 'a brand new passphrase';
await alice.page.fill('#cp0', alice.pass);
await alice.page.fill('#cp1', newPass);
await alice.page.fill('#cp2', newPass);
await alice.page.click('dialog.sheet form.stack button[type=submit]');
await alice.page.waitForSelector('.toast:has-text("Passphrase changed")');
assert.equal((await vaultRecord()).passkeys.length, 1, 'changing the passphrase keeps the passkey');
await lockedScreen();
await passkeyButton.waitFor();
await passkeyButton.click();
await alice.page.waitForSelector('.shell');
await alice.page.click('.contact:not(.notes-row)');
await bubble(alice, 'sent after passkey unlock').waitFor();
await lockedScreen();
await alice.page.fill('#pass', alice.pass);
await alice.page.click('button[type=submit]');
await alice.page.waitForSelector('.error:has-text("Wrong passphrase")');
await alice.page.fill('#pass', newPass);
await alice.page.click('button[type=submit]');
await alice.page.waitForSelector('.shell');
alice.pass = newPass;
step('after a passphrase change the passkey and the new passphrase unlock, the old passphrase does not');

await settings(alice);
await alice.page.click('.vault-passkey button');
await alice.page.click('dialog.sheet >> nth=-1 >> .btn.danger');
await alice.page.waitForSelector('.vault-passkey', { state: 'detached' });
assert.deepEqual((await vaultRecord()).passkeys, []);
await lockedScreen();
await alice.page.waitForTimeout(500);
assert.equal(await passkeyButton.count(), 0, 'passkey button is gone after removal');
await alice.page.fill('#pass', alice.pass);
await alice.page.click('button[type=submit]');
await alice.page.waitForSelector('.shell');
step('passkey removed: the unlock button is gone, the passphrase works');

// Many real authenticators only report "enabled" when the passkey is made and give the PRF output on
// the next use. Hide the output at creation so enrolment has to take that second step.
await alice.page.evaluate(() => {
  const real = PublicKeyCredential.prototype.getClientExtensionResults;
  PublicKeyCredential.prototype.getClientExtensionResults = function () {
    const r = real.call(this);
    return this.response instanceof AuthenticatorAttestationResponse ? { ...r, prf: { enabled: true } } : r;
  };
});
await settings(alice);
await alice.page.click('[data-vault=add-passkey]');
await alice.page.waitForSelector('.vault-passkey');
await lockedScreen();
await passkeyButton.waitFor();
await passkeyButton.click();
await alice.page.waitForSelector('.shell');
await alice.page.waitForSelector('.contact:has-text("Bob")');
step('enrolment with a follow-up prompt (PRF output not given at creation) also unlocks');

// A passkey prompt that fails leaves the passphrase form usable. (This locks the virtual authenticator, so it comes last.)
await lockedScreen();
await passkeyButton.waitFor();
await cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: false });
await passkeyButton.click();
await alice.page.waitForSelector('.error:has-text("passphrase")');
assert.equal(await alice.page.locator('.shell').count(), 0);
await alice.page.fill('#pass', alice.pass);
await alice.page.click('button[type=submit]');
await alice.page.waitForSelector('.shell');
await settings(alice);
await alice.page.click('.vault-passkey button');
await alice.page.click('dialog.sheet >> nth=-1 >> .btn.danger');
await alice.page.waitForSelector('.vault-passkey', { state: 'detached' });
await closeSheet(alice);
step('failed passkey prompt reports an error and the passphrase still unlocks');


// An authenticator without PRF stores nothing.
await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId });
await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true, hasPrf: false } });
await settings(alice);
await alice.page.click('[data-vault=add-passkey]');
await alice.page.waitForSelector('.vault .error:has-text("Nothing was saved")');
assert.deepEqual((await vaultRecord()).passkeys, []);
await closeSheet(alice);
step('a passkey without PRF is refused and nothing is stored');

// ---------- (b) export and restore ----------

const backupPass = 'five random words for backup';
await toList(bob);
await settings(bob, 'backup');
await bob.page.click('[data-vault=export]');
await bob.page.fill('#bk1', 'too short');
await bob.page.fill('#bk2', 'too short');
await bob.page.click('dialog[data-kind=backup-export] button[type=submit]');
await bob.page.waitForSelector('dialog[data-kind=backup-export] .error:has-text("at least 12")');
await bob.page.fill('#bk1', backupPass);
await bob.page.fill('#bk2', backupPass + 'x');
await bob.page.click('dialog[data-kind=backup-export] button[type=submit]');
await bob.page.waitForSelector('dialog[data-kind=backup-export] .error:has-text("do not match")');
await bob.page.fill('#bk2', backupPass);
const [dl] = await Promise.all([bob.page.waitForEvent('download'), bob.page.click('dialog[data-kind=backup-export] button[type=submit]')]);
assert.match(dl.suggestedFilename(), /^deadrop-backup-\d{4}-\d\d-\d\d\.deadrop$/);
const file = await readFile(await dl.path());
const head = JSON.parse(file.subarray(0, file.indexOf(10)).toString());
assert.deepEqual(Object.keys(head), ['format', 'v', 'kdf', 'salt']);
assert.equal(head.format, 'deadrop-backup');
const raw = file.toString('latin1');
for (const s of ['Alice', 'Bob', 'hello', 'private reply', 'passkey unlock', 'body', 'contacts']) assert.ok(!raw.includes(s), `"${s}" is readable in the backup file`);
await bob.page.waitForSelector('dialog[data-kind=backup-export]', { state: 'detached' });
await closeSheet(bob);
const before = await inspect(bob, bob.pass);
assert.equal(before.contacts[0].hasSession, true);
step('export: file downloaded, clear header only, no names or message text readable');

const bob2 = await context('Bob (restored)');
const upload = { name: dl.suggestedFilename(), mimeType: 'application/octet-stream', buffer: file };
const restore = async (u, buffer, pass, devicePass) => {
  if (!(await u.page.locator('dialog[data-kind=backup-restore]').count())) await u.page.click('[data-vault=restore]');
  await u.page.setInputFiles('#rs-file', { ...upload, buffer });
  await u.page.fill('#rs-backup', pass);
  await u.page.fill('#rs-pass1', devicePass);
  await u.page.fill('#rs-pass2', devicePass);
  await u.page.click('dialog[data-kind=backup-restore] button[type=submit]');
};
const isEmpty = (u) => u.page.evaluate(async () => {
  const db = await new Promise((r) => { const q = indexedDB.open('deadrop'); q.onsuccess = () => r(q.result); });
  let count = 0;
  for (const name of db.objectStoreNames) count += await new Promise((r) => { const q = db.transaction(name).objectStore(name).count(); q.onsuccess = () => r(q.result); });
  db.close();
  return count === 0;
});
bob2.pass = 'passphrase on the new phone';
assert.match(await bob2.page.locator('[data-vault=restore]').innerText(), /Restore/);
await bob2.page.click('[data-vault=restore]');
assert.match(await bob2.page.locator('dialog[data-kind=backup-restore]').innerText(), /scan a new code/);
await restore(bob2, file, 'not the backup passphrase', bob2.pass);
await bob2.page.waitForSelector('dialog[data-kind=backup-restore] .error:has-text("Wrong backup passphrase")');
assert.ok(await isEmpty(bob2), 'a wrong backup passphrase writes nothing');
const damaged = Buffer.from(file); damaged[damaged.length - 20] ^= 1;
await restore(bob2, damaged, backupPass, bob2.pass);
await bob2.page.waitForSelector('dialog[data-kind=backup-restore] .error:has-text("damaged")');
await restore(bob2, Buffer.from('just some text, not a backup'), backupPass, bob2.pass);
await bob2.page.waitForSelector('dialog[data-kind=backup-restore] .error:has-text("not a Deadrop backup")');
assert.ok(await isEmpty(bob2), 'a damaged file writes nothing');
await bob2.page.reload();
await bob2.page.waitForSelector('#name');
step('restore refuses a wrong passphrase, a damaged file and a non-backup, writing nothing');

await restore(bob2, file, backupPass, bob2.pass);
await bob2.page.waitForSelector('.shell');
await bob2.page.waitForSelector('.contact:has-text("Alice")');
assert.equal(await bob2.page.locator('.contact:not(.notes-row)').count(), 1);
await bob2.page.click('.contact:not(.notes-row)');
await bubble(bob2, 'hello Alice, this is Bob').waitFor();
await bubble(bob2, 'private reply from Alice').waitFor();
await bubble(bob2, 'sent after passkey unlock').waitFor();
assert.equal(await bob2.page.locator('.msg.me', { hasText: 'hello Alice, this is Bob' }).count(), 1, 'own messages are still shown as own');
const after = await inspect(bob2, bob2.pass);
assert.equal(after.identity, before.identity, 'same identity key');
assert.notEqual(after.mailbox, before.mailbox, 'new mailbox');
assert.equal(after.contacts.length, 1);
assert.equal(after.contacts[0].ik, before.contacts[0].ik);
assert.equal(after.contacts[0].name, 'Alice');
assert.equal(after.contacts[0].hasSession, false, 'restored contact has no session');
assert.deepEqual(after.contacts[0].fields, ['alias', 'createdAt', 'id', 'ik', 'last', 'name', 'ttl', 'unread', 'verified']);
assert.deepEqual([...after.messages].sort(), [...before.messages].sort());
assert.equal(after.invites + after.outbox, 0);
step('restore into a fresh browser: history and contact present, contact has no session, new mailbox');

// The restored device survives a reload and unlocks with its new passphrase.
await bob2.page.reload();
await bob2.page.fill('#pass', bob2.pass);
await bob2.page.click('button[type=submit]');
await bob2.page.waitForSelector('.contact:has-text("Alice")');
step('restored device unlocks with its new passphrase');

// ---------- (c) pair again: same contact, same chat ----------

await bob.ctx.close();   // the old device is gone
bob2.name = 'Bob';
await toList(alice);
await pair(alice, bob2);
assert.equal(await alice.page.locator('.contact:not(.notes-row)').count(), 1, 'Alice still has one contact');
assert.equal(await bob2.page.locator('.contact:not(.notes-row)').count(), 1, 'Bob still has one contact');
await bubble(bob2, 'private reply from Alice').waitFor();
await bubble(alice, 'hello Alice, this is Bob').waitFor();
await send(bob2, 'back on a new device');
await bubble(alice, 'back on a new device').waitFor();
await send(alice, 'welcome back Bob');
await bubble(bob2, 'welcome back Bob').waitFor();
await bob2.page.waitForSelector('.msg.me:has-text("back on a new device") .ticks.read');
const paired = await inspect(bob2, bob2.pass);
assert.equal(paired.contacts.length, 1);
assert.equal(paired.contacts[0].hasSession, true);
assert.equal(paired.contacts[0].ik, before.contacts[0].ik);
step('pairing again reconnects the same contact; new messages land in the same chat both ways');

// ---------- (d) stay unlocked on this device ----------

const asking = async (u) => { await u.page.reload(); await u.page.waitForSelector('#pass, .shell'); return (await u.page.locator('#pass').count()) > 0; };
const trustRecord = (u) => u.page.evaluate(async () => {
  const db = await new Promise((r) => { const q = indexedDB.open('deadrop'); q.onsuccess = () => r(q.result); });
  const t = await new Promise((r) => { const q = db.transaction('meta').objectStore('meta').get('trust'); q.onsuccess = () => r(q.result); });
  db.close();
  return t && { keys: Object.keys(t).sort(), extractable: t.key.extractable, locked: t.locked, expires: t.expires, days: t.days };
});
const trust = async (u, days) => {
  await settings(u);
  await u.page.selectOption('#trust-days', days);
  await u.page.click('dialog.sheet >> nth=-1 >> button:text-is("Stay unlocked")');
  await u.page.waitForSelector('.toast:has-text("trusted")');
  await closeSheet(u);
};
await toList(alice);
const alicePass = alice.pass;   // whatever Alice last set
assert.equal(await asking(alice), true, 'trust is off by default: a reload asks');
await alice.page.fill('#pass', alicePass);
await alice.page.click('button[type=submit]');
await alice.page.waitForSelector('.shell');
await toList(alice);
await trust(alice, '7');
const rec = await trustRecord(alice);
assert.deepEqual(rec.keys, ['createdAt', 'days', 'expires', 'iv', 'key', 'locked', 'wrapped']);
assert.equal(rec.extractable, false, 'the device key cannot be read out');
assert.equal(await asking(alice), false, 'a trusted device opens without asking');
await alice.page.click('.contact:not(.notes-row)');
await bubble(alice, 'sent after passkey unlock').waitFor();
step('stay unlocked: reload opens straight into the chats with a non-extractable device key');

// "Lock now" asks again, even on a trusted device, until you unlock by hand
await toList(alice);
await settings(alice);
await alice.page.click('dialog.sheet >> text="Lock now" >> visible=true');
await alice.page.waitForSelector('#pass');
assert.equal(await asking(alice), true, 'after Lock now the next start asks');
assert.equal((await trustRecord(alice)).locked, true);
await alice.page.fill('#pass', alicePass);
await alice.page.click('button[type=submit]');
await alice.page.waitForSelector('.shell');
assert.equal(await asking(alice), false, 'unlocking by hand makes the device trusted again');
step('Lock now asks again; unlocking by hand restores it');

// an expired trust asks, and is removed
await alice.page.evaluate(async () => {
  const db = await new Promise((r) => { const q = indexedDB.open('deadrop'); q.onsuccess = () => r(q.result); });
  await new Promise((resolve) => { const tx = db.transaction('meta', 'readwrite'); const os = tx.objectStore('meta'); const q = os.get('trust'); q.onsuccess = () => { os.put({ ...q.result, expires: 1 }, 'trust'); }; tx.oncomplete = resolve; });
  db.close();
});
assert.equal(await asking(alice), true, 'an expired trust asks for the passphrase');
assert.equal(await trustRecord(alice), undefined, 'and is removed');
await alice.page.fill('#pass', alicePass);
await alice.page.click('button[type=submit]');
await alice.page.waitForSelector('.shell');
await toList(alice);
await trust(alice, '0');
assert.equal(await asking(alice), false);
await settings(alice);
await alice.page.selectOption('#trust-days', '');
await alice.page.waitForSelector('.toast:has-text("ask each time")');
assert.equal(await asking(alice), true, 'turning it off asks again');
await alice.page.fill('#pass', alicePass);
await alice.page.click('button[type=submit]');
await alice.page.waitForSelector('.shell');
step('expiry, "until I lock it" and turning it off');

// a new user is offered a faster way in once
const carol = await user('Carol', 'yet another long passphrase');
await carol.page.waitForSelector('.quick-unlock');
assert.equal(await carol.page.locator('[data-vault=offer-passkey]').count(), 1);
await carol.page.click('[data-vault=offer-dismiss]');
await carol.page.waitForSelector('.quick-unlock', { state: 'detached' });
await carol.page.reload();
await carol.page.fill('#pass', carol.pass);
await carol.page.click('button[type=submit]');
await carol.page.waitForSelector('.shell');
await carol.page.waitForTimeout(500);
assert.equal(await carol.page.locator('.quick-unlock').count(), 0, 'dismissed once, never shown again');
step('new users are offered Face ID or staying unlocked once');

assert.deepEqual(problems, [], 'console errors');
await browser.close();
console.log('\nvault e2e passed');
