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
await alice.page.waitForSelector('dialog[data-kind=duress] .error:has-text("4 to 8 digits")');
await alice.page.fill('#du1', '24680');
await alice.page.fill('#du2', '24680');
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
assert.equal(await unlock(alice, '24680'), 1, 'the PIN did not open anything');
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
assert.equal(await unlock(alice, '11111'), 0);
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
assert.equal(await unlock(alice, '24680'), 0);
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

await browser.close();
if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
console.log('duress e2e passed');
