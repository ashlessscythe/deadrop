// The composer + menu and the format bar, end to end between two browsers.
// Start the app first, then: NODE_PATH=$(npm root -g) node test/format.e2e.mjs [http://127.0.0.1:8791]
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

// The + opens a menu with files and formatting; the bar shows and hides.
await alice.click('.composer .icon-btn.attach');
await alice.waitForSelector('.plus-menu');
assert.ok(await alice.locator('.plus-item', { hasText: 'Photo or file' }).isVisible());
await alice.click('.plus-item:has-text("Format text")');
await alice.waitForSelector('.plus-menu', { state: 'detached' });
assert.ok(await alice.locator('.fmt-bar').isVisible(), 'format bar shows');
step('+ menu opens the format bar');

// Bold on a selection, then a bulleted list continued with Enter.
const box = alice.locator('.composer textarea');
await box.fill('hello world');
await box.evaluate((t) => t.setSelectionRange(6, 11));
await alice.click('.fmt-btn[aria-label=Bold]');
assert.equal(await box.inputValue(), 'hello *world*');
await alice.click('.fmt-btn[aria-label=Bold]');
assert.equal(await box.inputValue(), 'hello world', 'bold again takes it off');
await alice.click('.fmt-btn[aria-label=Bold]');
await box.evaluate((t) => t.setSelectionRange(t.value.length, t.value.length));
await box.press('Shift+Enter');
await alice.click('.fmt-btn[aria-label="Bulleted list"]');
await box.pressSequentially('milk');
await box.press('Shift+Enter');
await box.pressSequentially('_eggs_');
assert.equal(await box.inputValue(), 'hello *world*\n- milk\n- _eggs_');
await alice.click('.icon-btn.send');
step('bold toggles, bullets continue on Enter');

const msg = bob.locator('.msg', { hasText: 'milk' }).first();
await msg.waitFor();
assert.equal(await msg.locator('.body strong').textContent(), 'world');
assert.deepEqual(await msg.locator('.body ul li').allTextContents(), ['milk', 'eggs']);
assert.equal(await msg.locator('.body ul li em').textContent(), 'eggs');
assert.match(await bob.evaluate(() => document.body.innerText), /hello world/);
step('recipient sees it formatted');

// The bar stays open across chats until it is closed.
await alice.click('.fmt-btn[aria-label="Hide formatting"]');
assert.equal(await alice.locator('.fmt-bar').isVisible(), false);
step('format bar closes');

// A file still goes through the + menu's hidden input.
await alice.setInputFiles('.icon-btn.attach input[type=file]', { name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('hi') });
await alice.waitForSelector('dialog.sheet .sendfile');
step('file picking still works');

await browser.close();
assert.deepEqual(problems, []);
console.log('format e2e passed');
