// Search in the chat list, end to end: chats, messages (including a thread reply) and notes, found on the
// device, opened from the results, and no request made while searching.
// Start the app first, then: NODE_PATH=$(npm root -g) node test/search.e2e.mjs [http://127.0.0.1:8791]
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const base = process.argv[2] || 'http://127.0.0.1:8791';
const browser = await chromium.launch();
const problems = [];
const step = (s) => console.log('ok  ' + s);

async function user(name) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 780 }, permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => problems.push(`${name}: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problems.push(`${name}: ${m.text()}`); });
  await page.goto(base + '/?app');
  await page.fill('#name', name); await page.fill('#pass1', 'device passphrase'); await page.fill('#pass2', 'device passphrase');
  await page.click('button[type=submit]');
  await page.waitForSelector('.shell');
  return page;
}
const alice = await user('Alice'), bob = await user('Bob');
await alice.click('.empty .btn'); await alice.waitForSelector('.qr svg'); await alice.click('text=Copy link');
const link = await alice.evaluate(() => navigator.clipboard.readText());
await bob.click('.empty .btn'); await bob.click('.tab[data-tab=scan]'); await bob.fill('input[type=url]', link);
await bob.click('dialog.sheet button[type=submit]');
await alice.waitForSelector('.head-name:has-text("Bob")');

// Enough messages that the first one is well off screen.
// Back to the chat list on a phone-sized screen, from a chat, a note or the notes index.
async function toList(p) {
  for (let i = 0; i < 3 && !(await p.locator('.pane.list').isVisible()); i++) {
    await p.locator('.pane.chat .icon-btn[aria-label^="Back"]:visible').first().click();
  }
  await p.waitForSelector('.pane.list', { state: 'visible' });
}
const box = alice.locator('.pane.chat > .composer textarea');
async function send(text) {
  await box.fill(text);
  await alice.click('.pane.chat > .composer .icon-btn.send');
  await bob.locator('.msg', { hasText: text.replace(/\*/g, '') }).first().waitFor();
}
await send('Dinner at the *Café Rosa* on Friday?');
for (let i = 1; i <= 25; i++) await send(`filler message number ${i}`);
// A reply in a thread, on Bob's side.
await bob.click('.contact:has-text("Alice")').catch(() => {});
const root = bob.locator('.msg', { hasText: 'filler message number 3' }).first();
await root.locator('.bubble').click();
await bob.click('dialog.sheet .action:has-text("Reply in thread")');
await bob.fill('.pane.chat > .composer textarea', 'the zeppelin museum is closed then');
await bob.click('.pane.chat > .composer .icon-btn.send');
await bob.waitForSelector('.thread-link:has-text("1 reply")');
await alice.waitForSelector('.thread-link:has-text("1 reply")');
step('chat with 26 messages and a thread reply');

// A private note on Alice's side.
await toList(alice);
await alice.click('.bar .icon-btn[aria-label^="New chat"]');
await alice.click('dialog.sheet .action:has-text("New encrypted list")');
await alice.waitForSelector('.note-edit .note-title-input');
await alice.fill('.note-title-input', 'Packing');
await alice.press('.note-title-input', 'Enter');
const add = alice.locator('.add-item textarea');
await add.fill('rosa water'); await add.press('Enter');
await alice.waitForSelector('.check-item:has-text("rosa water")');
await toList(alice);
step('a list with an item to find');

// Search, watching the network: nothing goes out while typing or reading results.
const requests = [];
alice.on('request', (r) => requests.push(r.url()));
await alice.click('.pane.list .bar .icon-btn[aria-label="Search chats and notes"]');
await alice.waitForSelector('.search-field:focus');
assert.match(await alice.locator('.search-empty').innerText(), /only on this device/);
await alice.locator('.search-field').pressSequentially('cafe ROSA', { delay: 20 });
await alice.waitForFunction(() => document.querySelectorAll('.search-hit').length === 1);
const heads = await alice.locator('.search-head').allTextContents();
assert.deepEqual(heads.map((x) => x.toLowerCase()), ['messages'], 'only the message matches both words');
const hit = alice.locator('.search-hit', { hasText: 'Rosa' });
assert.equal(await hit.count(), 1);
assert.equal(await hit.locator('mark').first().textContent(), 'Café', 'accent-insensitive, original text marked');
assert.match(await hit.locator('.contact-preview').innerText(), /^You: Dinner at the Café Rosa on Friday\?/, 'markers dropped');
step('message found by accent- and case-insensitive words');

await alice.locator('.search-field').fill('rosa');
await alice.waitForFunction(() => document.querySelectorAll('.search-head').length === 2);
assert.deepEqual((await alice.locator('.search-head').allTextContents()).map((x) => x.toLowerCase()), ['notes & lists', 'messages']);
assert.match(await alice.locator('.search-hit', { hasText: 'Packing' }).innerText(), /List item: rosa water/);
step('notes and lists found by item text');

await alice.locator('.search-field').fill('bob');
await alice.waitForSelector('.search-head:has-text("Chats")');
await alice.locator('.search-field').fill('zeppelin');
await alice.waitForSelector('.search-hit:has-text("zeppelin")');
assert.match(await alice.locator('.search-hit', { hasText: 'zeppelin' }).locator('.contact-preview').innerText(), /^the zeppelin museum/);
await alice.locator('.search-field').fill('nothing like this');
await alice.waitForSelector('.search-empty:has-text("No results")');
assert.deepEqual(requests.filter((u) => !u.startsWith('data:')), [], 'no requests while searching');
step('chats by name, thread replies, no results, and no network');

// Opening a thread reply opens its thread and shows it.
await alice.locator('.search-field').fill('zeppelin');
await alice.click('.search-hit:has-text("zeppelin")');
await alice.waitForSelector('.thread-panel .msg:has-text("zeppelin")');
await alice.keyboard.press('Escape');
await alice.waitForSelector('.thread-panel', { state: 'detached' });
step('a thread reply opens in its thread');

// Opening the first message scrolls the chat up to it and flashes it.
await toList(alice);
await alice.locator('.search-field').fill('friday');
await alice.click('.search-hit:has-text("Friday")');
const target = alice.locator('.pane.chat .msg', { hasText: 'Café Rosa' });
await target.waitFor();
await alice.waitForFunction(() => {
  const el = [...document.querySelectorAll('.pane.chat .msg')].find((m) => m.textContent.includes('Café Rosa'));
  const s = el?.closest('.messages'); if (!el || !s) return false;
  const a = el.getBoundingClientRect(), b = s.getBoundingClientRect();
  return a.top >= b.top && a.bottom <= b.bottom;
}, null, { timeout: 5000 });
step('an old message opens in its chat, scrolled into view');

// Back on the list, the search is still there; a message that arrives meanwhile is found too; Cancel ends it.
await toList(alice);
await alice.waitForSelector('.search-field');
assert.equal(await alice.locator('.search-field').inputValue(), 'friday');
if (await bob.locator('.thread-panel').count()) { await bob.locator('.thread-backdrop').dispatchEvent('click'); await bob.waitForSelector('.thread-layer', { state: 'detached' }); }
await bob.fill('.pane.chat > .composer textarea', 'Friday works, see you');
await bob.click('.pane.chat > .composer .icon-btn.send');
await alice.waitForSelector('.search-hit:has-text("Friday works")');
await alice.click('.search-cancel');
await alice.waitForSelector('.pane.list .brand');
assert.ok(await alice.locator('.contact:has-text("Bob")').isVisible());
step('search stays while you look, sees new messages, Cancel goes back');

assert.deepEqual(problems, []);
await browser.close();
console.log('search e2e passed');
