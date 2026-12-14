// Pinned chats, end to end on a phone-sized touch screen: hold a chat row for its menu, pin it, it moves
// to the top with a pin mark and stays there when other chats get newer messages and after a reload;
// the hold does not open the chat; the details sheet switch unpins it.
// Start the app first, then: NODE_PATH=$(npm root -g) node test/pins.e2e.mjs [http://127.0.0.1:8791]
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const base = process.argv[2] || 'http://127.0.0.1:8791';
const browser = await chromium.launch();
const problems = [];
const step = (s) => console.log('ok  ' + s);

async function user(name, touch = false) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 780 }, hasTouch: touch, isMobile: touch, permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => problems.push(`${name}: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problems.push(`${name}: ${m.text()}`); });
  await page.goto(base + '/?app');
  await page.fill('#name', name); await page.fill('#pass1', 'device passphrase'); await page.fill('#pass2', 'device passphrase');
  await page.click('button[type=submit]');
  await page.waitForSelector('.shell');
  return page;
}
async function invite(p) {
  await p.click('.empty .btn'); await p.waitForSelector('.qr svg'); await p.click('text=Copy link');
  return p.evaluate(() => navigator.clipboard.readText());
}
async function toList(p) {
  for (let i = 0; i < 3 && !(await p.locator('.pane.list').isVisible()); i++) await p.locator('.pane.chat .icon-btn[aria-label^="Back"]:visible').first().click();
  await p.waitForSelector('.pane.list', { state: 'visible' });
}
async function pair(alice, other) {
  const link = await invite(other);
  await toList(alice);
  await alice.click('.bar .icon-btn[aria-label^="New chat"]');
  const add = alice.locator('dialog.sheet .action:has-text("Add a contact")');
  if (await add.count()) await add.click();
  await alice.click('.tab[data-tab=scan]'); await alice.fill('dialog.sheet input[type=url]', link);
  await alice.click('dialog.sheet button[type=submit]');
  await other.waitForSelector('.head-name:has-text("Alice")');
}
async function say(from, text, to) {
  await from.fill('.pane.chat > .composer textarea', text);
  await from.click('.pane.chat > .composer .icon-btn.send');
  await to.locator('.msg', { hasText: text }).first().waitFor();
}
const rows = (p) => p.locator('.contacts .contact[data-cid] .contact-name').allInnerTexts();

// A finger held still on a row, through the browser's own touch input.
async function hold(p, text, ms = 700) {
  const box = await p.locator('.contacts .contact', { hasText: text }).boundingBox();
  const cdp = await p.context().newCDPSession(p);
  const pt = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [pt] });
  await p.waitForTimeout(ms);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

const alice = await user('Alice', true), bob = await user('Bob'), carol = await user('Carol');
await pair(alice, bob);
await say(bob, 'hi from bob', alice);
await pair(alice, carol);
await say(carol, 'hi from carol', alice);
await toList(alice);
assert.deepEqual(await rows(alice), ['Carol', 'Bob']);
step('Alice has Bob and Carol, Carol newest');

// A short tap still opens the chat.
await hold(alice, 'Bob', 80);
await alice.waitForSelector('.pane.chat .head-name:has-text("Bob")');
await toList(alice);
step('a quick tap opens the chat');

// A hold opens the menu, not the chat.
await hold(alice, 'Bob');
await alice.waitForSelector('dialog.sheet[data-kind=chat-menu]');
assert.equal(await alice.locator('.pane.list').isVisible(), true, 'the hold did not open the chat');
await alice.click('dialog.sheet[data-kind=chat-menu] .action:has-text("Pin to top")');
await alice.waitForSelector('.contacts .contact.pinned:has-text("Bob") .pin-mark');
assert.deepEqual(await rows(alice), ['Bob', 'Carol']);
step('hold, Pin to top: Bob moves to the top with a pin');

await carol.fill('.pane.chat > .composer textarea', 'carol again');
await carol.click('.pane.chat > .composer .icon-btn.send');
await alice.waitForSelector('.contacts .contact:has-text("Carol") .contact-preview:has-text("carol again")');
assert.deepEqual(await rows(alice), ['Bob', 'Carol'], 'a newer message does not push a pinned chat down');
await alice.reload();
await alice.fill('#pass', 'device passphrase'); await alice.click('button[type=submit]'); await alice.waitForSelector('.shell');
assert.deepEqual(await rows(alice), ['Bob', 'Carol']);
await alice.waitForSelector('.contacts .contact.pinned:has-text("Bob")');
step('stays on top after newer messages elsewhere and a reload');

// The details sheet has the same switch.
await alice.click('.contacts .contact:has-text("Bob")');
await alice.click('.pane.chat .icon-btn[aria-label="Contact details"]');
const sw = alice.locator('dialog.sheet label.toggle:has-text("Pin to the top") input');
assert.equal(await sw.isChecked(), true);
await sw.click();
await alice.click('dialog.sheet .sheet-head .icon-btn[aria-label="Close"]');
await toList(alice);
await alice.waitForSelector('.contacts .contact.pinned', { state: 'detached' });
assert.deepEqual(await rows(alice), ['Carol', 'Bob']);
step('unpinned from the contact details switch');

assert.deepEqual(problems, []);
await browser.close();
console.log('\npins e2e passed');
