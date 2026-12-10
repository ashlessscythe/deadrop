// Duress PIN and decoy vault (docs/SPEC.md, section D), in a real browser against a local relay.
// Start the app first (npx wrangler dev --port 8803), then: node test/duress.e2e.mjs [http://127.0.0.1:8803] [screenshot dir]
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const base = process.argv[2] || 'http://127.0.0.1:8803';
const shots = process.argv[3] || '';
const browser = await chromium.launch();
const problems = [];
const step = (s) => console.log('ok  ' + s);

async function user(name, pass) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 780 }, deviceScaleFactor: shots ? 2 : 1, permissions: ['clipboard-read', 'clipboard-write'] });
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
const settings = async (u) => { await u.page.click('[aria-label="Settings"]'); await u.page.click('[data-set=security]'); await u.page.waitForSelector('dialog.sheet .vault'); };
const closeSheets = async (u) => { for (let i = 0; i < 5 && await u.page.locator('dialog.sheet[open]').count(); i++) { await u.page.keyboard.press('Escape'); await u.page.waitForTimeout(300); } };
const lock = async (u) => { await settings(u); await u.page.click('dialog.sheet >> text="Lock now" >> visible=true'); await u.page.waitForSelector('#pass'); };
async function unlock(u, secret) {
  await u.page.fill('#pass', secret);
  await u.page.click('button[type=submit]');
  await u.page.waitForSelector('.shell, .card .error:not(:empty)');
  return u.page.locator('.shell').count();
}
const names = (u) => u.page.locator('.contacts .contact-name').allInnerTexts();
const shot = async (u, file) => { if (shots) await u.page.screenshot({ path: `${shots}/${file}` }); };

const alice = await user('Alice', 'correct horse battery staple');
await settings(alice);
assert.doesNotMatch(await alice.page.locator('.vault:not(.backup)').innerText(), /\bnull\b/, 'Settings show the word null');
await alice.page.click('[data-duress=set]');
await alice.page.waitForSelector('dialog[data-kind=duress]');
await shot(alice, '01-set-pin.png');

// the PIN must be digits, match, and not be the passphrase
await alice.page.fill('#du1', '12ab');
await alice.page.fill('#du2', '12ab');
await alice.page.click('dialog[data-kind=duress] button[type=submit]');
await alice.page.waitForSelector('dialog[data-kind=duress] .error:has-text("6 to 8 digits")');
await alice.page.fill('#du1', '24680');   // 5 digits: allowed at unlock for old PINs, not for a new one
await alice.page.fill('#du2', '24680');
await alice.page.click('dialog[data-kind=duress] button[type=submit]');
await alice.page.waitForSelector('dialog[data-kind=duress] .error:has-text("6 to 8 digits")');
await alice.page.fill('#du1', '246802');
await alice.page.fill('#du2', '246802');
await alice.page.click('dialog[data-kind=duress] button[type=submit]');
await alice.page.waitForSelector('dialog[data-kind=duress]', { state: 'detached', timeout: 30000 });
await alice.page.waitForSelector('[data-duress=change]');
await alice.page.locator('.vault h3:has-text("Duress PIN")').scrollIntoViewIfNeeded();
await shot(alice, '05-settings.png');
step('set a duress PIN; a bad PIN is refused');
await closeSheets(alice);
const realNames = await names(alice);
assert.ok(!realNames.includes('Mom'), 'the decoy leaked into the real vault');

// the PIN opens the decoy
await lock(alice);
await alice.page.waitForTimeout(3000);   // let the toast go
assert.equal(await unlock(alice, '246802'), 1, 'the PIN did not open anything');
assert.equal(await alice.page.locator('.quick-unlock').count(), 0, 'the decoy offers Face ID');
await alice.page.waitForSelector('.contacts .contact-name:has-text("Mom")');
const decoyNames = await names(alice);
assert.ok(decoyNames.length >= 9, `decoy has only ${decoyNames.length} rows`);
assert.ok(decoyNames.some((n) => n.includes('Fantasy league')));
assert.ok(decoyNames.some((n) => /\(work\)/.test(n)));
assert.equal(await alice.page.locator('.contact-preview.reconnect').count(), 0, 'decoy chats say reconnect needed');
await shot(alice, '02-decoy-list.png');
await alice.page.click('.contact:has-text("Mom")');
await alice.page.waitForSelector('.msg');
assert.ok((await alice.page.locator('.msg').count()) > 10);
await shot(alice, '03-decoy-mom.png');
// sending to a decoy person looks like any other sent message, and nothing goes on the network
const posts = [];
alice.page.on('request', (r) => { if (r.url().includes('decoy.invalid')) posts.push(r.url()); });
await alice.page.fill('.composer textarea', 'ok see you then');
await alice.page.click('.icon-btn.send');
await alice.page.waitForFunction(() => [...document.querySelectorAll('.msg')].some((m) => m.textContent.includes('ok see you then')));
await alice.page.waitForTimeout(1500);
assert.equal(await alice.page.locator('.msg:has-text("ok see you then") .failed, .msg.failed:has-text("ok see you then")').count(), 0, 'decoy send shows failed');
assert.equal(posts.length, 0);
step('the PIN opens the decoy: everyday chats that look connected, a group, sends that go nowhere');

const chatBack = alice.page.locator('.chat .bar .icon-btn').first();
if (await alice.page.locator('.shell.chat-open').count()) await chatBack.click();
await alice.page.click('.notes-row');
await alice.page.waitForSelector('text=Groceries');
await shot(alice, '04-decoy-notes.png');
if (await alice.page.locator('.shell.chat-open').count()) await chatBack.click();

// inside the decoy the duress PIN looks off, and Face ID / trust cannot be changed from it
await settings(alice);
await alice.page.waitForSelector('[data-duress=set]');
step('in the decoy, Settings show no duress PIN');
await closeSheets(alice);

// the passphrase opens the real vault, untouched
await lock(alice);
assert.equal(await unlock(alice, alice.pass), 1);
assert.deepEqual(await names(alice), realNames);
await settings(alice);
await alice.page.waitForSelector('[data-duress=change]');
step('the passphrase opens the real vault; the decoy left no trace in it');

// a wrong PIN is just a wrong passphrase
await closeSheets(alice);
await lock(alice);
assert.equal(await unlock(alice, '111111'), 0);
assert.match(await alice.page.locator('.card .error').innerText(), /Wrong passphrase/);
step('a wrong PIN says wrong passphrase');

// turning it off: the PIN no longer opens anything, and the decoy database is gone
assert.equal(await unlock(alice, alice.pass), 1);
await settings(alice);
await alice.page.click('[data-duress=off]');
await alice.page.click('dialog.sheet >> nth=-1 >> button.danger');
await alice.page.waitForSelector('[data-duress=set]');
await closeSheets(alice);
await lock(alice);
assert.equal(await unlock(alice, '246802'), 0);
const dbs = await alice.page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name));
assert.deepEqual(dbs, ['deadrop']);
step('turning the PIN off deletes the decoy, and the PIN stops working');

// every vault carries a duress slot, so the record does not show whether a PIN is set
const slot = await alice.page.evaluate(async () => {
  const db = await new Promise((r) => { const q = indexedDB.open('deadrop'); q.onsuccess = () => r(q.result); });
  const v = await new Promise((r) => { const q = db.transaction('meta').objectStore('meta').get('vault'); q.onsuccess = () => r(q.result); });
  return { salt: v.duress?.salt?.length, wrapped: v.duress?.wrapped?.length };
});
assert.deepEqual(slot, { salt: 16, wrapped: 72 });
step('the vault record always has a duress slot of the same size');

// the passphrase can never become the duress PIN (that would always open the real vault, never the decoy)
async function setPin(u, pin) {
  await settings(u);
  await u.page.click('[data-duress=set], [data-duress=change]');
  await u.page.fill('#du1', pin);
  await u.page.fill('#du2', pin);
  await u.page.click('dialog[data-kind=duress] button[type=submit]');
  await u.page.waitForSelector('dialog[data-kind=duress]', { state: 'detached', timeout: 30000 });
  await closeSheets(u);
}
async function changePass(u, cur, next) {
  await settings(u);
  const form = u.page.locator('form:has(#cp0)');
  await form.locator('#cp0').fill(cur);
  await form.locator('#cp1').fill(next);
  await form.locator('#cp2').fill(next);
  await form.locator('button[type=submit]').click();
  await u.page.waitForFunction(() => document.querySelector('#cp0')?.value === '' || document.querySelector('form:has(#cp0) .error')?.textContent, null, { timeout: 30000 });
  const err = await form.locator('.error').innerText();
  await closeSheets(u);
  return err;
}
assert.equal(await unlock(alice, alice.pass), 1);
await setPin(alice, '13572468');
assert.match(await changePass(alice, alice.pass, '13572468'), /not your duress PIN/);
await lock(alice);
assert.equal(await unlock(alice, '13572468'), 1);
await alice.page.waitForSelector('.contacts .contact-name:has-text("Mom")');
await lock(alice);
assert.equal(await unlock(alice, alice.pass), 1);
step('changing the passphrase to the duress PIN is refused; both still open what they did');

assert.equal(await changePass(alice, alice.pass, '97531864'), '');
await lock(alice);
assert.equal(await unlock(alice, '13572468'), 1);
await alice.page.waitForSelector('.contacts .contact-name:has-text("Mom")');
await lock(alice);
assert.equal(await unlock(alice, '97531864'), 1);
assert.deepEqual(await names(alice), realNames);
step('another all-digit passphrase is fine, and the PIN still opens the decoy');

await settings(alice);
await alice.page.click('[data-duress=off]');
await alice.page.click('dialog.sheet >> nth=-1 >> button.danger');
await alice.page.waitForSelector('[data-duress=set]');
await closeSheets(alice);
assert.equal(await changePass(alice, '97531864', '24682468'), '');
await lock(alice);
assert.equal(await unlock(alice, '24682468'), 1);
step('with no PIN set, any all-digit passphrase is allowed (the dummy slot never matches)');

// a vault from before 1.6 gets its dummy slot however it is unlocked, here by a trusted device
await alice.page.evaluate(async () => {
  const { Store } = await import('./core/store.js');
  const s = await Store.unlock('24682468'); await s.enableTrust(7); s.close();
  const db = await new Promise((r) => { const q = indexedDB.open('deadrop'); q.onsuccess = () => r(q.result); });
  await new Promise((r) => { const tx = db.transaction('meta', 'readwrite'); const os = tx.objectStore('meta'); const g = os.get('vault'); g.onsuccess = () => { const v = g.result; delete v.duress; os.put(v, 'vault'); }; tx.oncomplete = r; });
  db.close();
});
await alice.page.reload();
await alice.page.waitForSelector('.shell');
const migrated = await alice.page.evaluate(async () => {
  const db = await new Promise((r) => { const q = indexedDB.open('deadrop'); q.onsuccess = () => r(q.result); });
  const v = await new Promise((r) => { const q = db.transaction('meta').objectStore('meta').get('vault'); q.onsuccess = () => r(q.result); });
  return v.duress?.wrapped?.length;
});
assert.equal(migrated, 72);
step('an old vault gets its duress slot on a trusted-device unlock too');

// ---- another tab holding a decoy database open (docs/SPEC.md, D2) ----
// A raw connection with no versionchange handler stands in for an old version of Deadrop in another tab.
const bob = await user('Bob', 'bob has a long passphrase');
const hold = (name) => bob.page.evaluate((n) => new Promise((r) => { const q = indexedDB.open(n); q.onsuccess = () => { (window.__held ||= []).push(q.result); r(); }; }), name);
const release = () => bob.page.evaluate(() => { for (const d of window.__held || []) d.close(); window.__held = []; });
const dbNames = () => bob.page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name).sort());
const decoyFirst = async () => (await names(bob)).join('|');

await setPin(bob, '135792');
await lock(bob);
assert.equal(await unlock(bob, '135792'), 1);
await bob.page.waitForSelector('.contacts .contact-name:has-text("Mom")');
const firstDecoy = await decoyFirst();
await lock(bob);
assert.equal(await unlock(bob, bob.pass), 1);

await hold('deadrop-d2');   // where the next decoy would be built
await settings(bob);
await bob.page.click('[data-duress=change]');
await bob.page.fill('#du1', '246813');
await bob.page.fill('#du2', '246813');
await bob.page.click('dialog[data-kind=duress] button[type=submit]');
await bob.page.waitForSelector('dialog[data-kind=duress] .error:has-text("other tabs")');
await closeSheets(bob);
await release();
await lock(bob);
assert.equal(await unlock(bob, '246813'), 0, 'the new PIN works after a blocked change');
assert.equal(await unlock(bob, '135792'), 1);
await bob.page.waitForSelector('.contacts .contact-name:has-text("Mom")');
assert.equal(await decoyFirst(), firstDecoy, 'the old decoy changed');
await lock(bob);
assert.equal(await unlock(bob, bob.pass), 1);
step('a blocked PIN change fails visibly and leaves the old PIN and decoy as they were');

await setPin(bob, '246813');
await lock(bob);
assert.equal(await unlock(bob, '135792'), 0);
assert.equal(await unlock(bob, '246813'), 1);
await bob.page.waitForSelector('.contacts .contact-name:has-text("Mom")');
assert.notEqual(await decoyFirst(), firstDecoy);
await lock(bob);
assert.equal(await unlock(bob, bob.pass), 1);
assert.deepEqual(await dbNames(), ['deadrop', 'deadrop-d2']);
step('changing the PIN builds the new decoy beside the old one, then deletes the old one');

await hold('deadrop-d2');
await settings(bob);
await bob.page.click('[data-duress=off]');
await bob.page.click('dialog.sheet >> nth=-1 >> button.danger');
await bob.page.waitForSelector('.vault .error:has-text("finish deleting the decoy")');
await bob.page.waitForSelector('[data-duress=set]');
await closeSheets(bob);
await release();
await lock(bob);
assert.equal(await unlock(bob, '246813'), 0, 'the PIN still works after it was turned off');
assert.equal(await unlock(bob, bob.pass), 1);
await bob.page.waitForFunction(async () => (await indexedDB.databases()).every((d) => !d.name.startsWith('deadrop-d')), null, { timeout: 10000 });
step('a blocked turn-off says so; the PIN is off at once and the decoy is gone once the tab lets go');

await hold('deadrop');
await settings(bob);
await bob.page.click('dialog.sheet >> text="Erase everything" >> visible=true');
await bob.page.click('dialog.sheet >> nth=-1 >> button.danger');
await bob.page.waitForSelector('text=finish erasing');
await release();
step('a blocked erase says so instead of reporting success');

// ---- a PIN set before 1.6.2 may be 4 or 5 digits: it still opens its decoy, and Settings asks for a longer one ----
const carol = await user('Carol', 'carol has a long passphrase');
await carol.page.evaluate(async (pass) => {
  // Make the slot and decoy database the way 1.6 did for the PIN 4321, by hand.
  const { Store } = await import('./core/store.js');
  const { seal, deriveKek, storeKey } = await import('./core/crypto.js');
  const { utf8, pack, randomBytes } = await import('./core/bytes.js');
  const { decoyOps } = await import('./core/decoy.js');
  const dmk = randomBytes(32), key = storeKey(dmk);
  const ddb = await new Promise((r) => { const q = indexedDB.open('deadrop-d', 2); q.onupgradeneeded = () => { for (const n of ['meta', 'kv', 'contacts', 'invites', 'messages', 'outbox', 'files']) q.result.createObjectStore(n); }; q.onsuccess = () => r(q.result); });
  await new Promise((r) => { const tx = ddb.transaction(['meta', 'kv', 'contacts', 'invites', 'messages', 'outbox', 'files'], 'readwrite'); for (const o of decoyOps({ name: 'Carol', relay: location.origin })) tx.objectStore(o.store).put(seal(key, pack(o.value), utf8(o.store + ':' + o.key)), o.key); tx.oncomplete = r; });
  ddb.close();
  const db = await new Promise((r) => { const q = indexedDB.open('deadrop'); q.onsuccess = () => r(q.result); });
  const v = await new Promise((r) => { const q = db.transaction('meta').objectStore('meta').get('vault'); q.onsuccess = () => r(q.result); });
  const salt = randomBytes(16);
  v.duress = { salt, wrapped: seal(await deriveKek('4321', salt, v.kdf), dmk, utf8('deadrop/v1/duress')) };
  await new Promise((r) => { const tx = db.transaction('meta', 'readwrite'); tx.objectStore('meta').put(v, 'vault'); tx.oncomplete = r; });
  db.close();
  const s = await Store.unlock(pass); await s.put('kv', 'duress', { setAt: Date.now() }); s.close();
}, carol.pass);
await settings(carol);
await carol.page.waitForSelector('[data-duress=warning]:has-text("4 or 5 digits")');
await closeSheets(carol);
await lock(carol);
assert.equal(await unlock(carol, '4321'), 1, 'an old 4-digit PIN no longer opens its decoy');
await carol.page.waitForSelector('.contacts .contact-name:has-text("Mom")');
await lock(carol);
assert.equal(await unlock(carol, carol.pass), 1);
await setPin(carol, '86420864');
await settings(carol);
assert.equal(await carol.page.locator('[data-duress=warning]:visible').count(), 0, 'the short-PIN warning stays after a new PIN');
await closeSheets(carol);
step('an old 4-digit PIN still opens its decoy; Settings asks for 6 to 8 digits until it is changed');

await browser.close();
if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
console.log('duress e2e passed');
