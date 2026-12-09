// The chat follows the newest message: always after your own send, and for incoming messages only
// while you are at the bottom. Start the app first (npx wrangler dev --port 8791), then:
// node test/scroll.e2e.mjs [http://127.0.0.1:8791]
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const base = process.argv[2] || 'http://127.0.0.1:8791';
const browser = await chromium.launch();
const step = (s) => console.log('ok  ' + s);

async function user(name, pass) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 700 }, permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await ctx.newPage();
  await page.goto(base + '/?app');
  await page.fill('#name', name);
  await page.fill('#pass1', pass);
  await page.fill('#pass2', pass);
  await page.click('button[type=submit]');
  await page.waitForSelector('.shell');
  return { ctx, page };
}
const send = async (u, text) => { await u.page.fill('.composer textarea', text); await u.page.click('.icon-btn.send'); };
const gap = (u) => u.page.$eval('.messages', (s) => s.scrollHeight - s.scrollTop - s.clientHeight);
const settle = (u) => u.page.waitForTimeout(400);

const alice = await user('Alice', 'correct horse battery staple');
const bob = await user('Bob', 'another long passphrase');
await alice.page.click('.empty .btn');
await alice.page.waitForSelector('.qr svg');
await alice.page.click('text=Copy link');
const link = await alice.page.evaluate(() => navigator.clipboard.readText());
await bob.page.click('.empty .btn');
await bob.page.click('.tab[data-tab=scan]');
await bob.page.fill('input[type=url]', link);
await bob.page.click('dialog.sheet button[type=submit]');
await alice.page.waitForSelector('.head-name:has-text("Bob")');
await bob.page.waitForSelector('.composer');

for (let i = 0; i < 30; i++) await send(bob, `filler ${i} ` + 'words '.repeat(12));
await alice.page.locator('.msg', { hasText: 'filler 29' }).waitFor();
await settle(alice);
assert.ok(await gap(alice) < 2, 'at the bottom while reading along');
step('incoming messages follow while at the bottom');

// Scrolled up: an incoming message must not yank the view, but your own send always shows.
await alice.page.$eval('.messages', (s) => { s.scrollTop = 0; });
await settle(alice);
await send(bob, 'while you were reading');
await alice.page.locator('.msg', { hasText: 'while you were reading' }).waitFor();
await settle(alice);
assert.ok(await gap(alice) > 200, 'stays where the person scrolled to');
step('scrolled up: incoming messages leave the view alone');

await alice.page.fill('.composer textarea', 'line\n'.repeat(6) + 'my long reply');
await alice.page.click('.icon-btn.send');
await alice.page.locator('.msg', { hasText: 'my long reply' }).waitFor();
await settle(alice);
assert.ok(await gap(alice) < 2, `own send scrolls to the bottom (gap ${await gap(alice)})`);
step('own send scrolls to the bottom, after the composer shrinks back');

// The chat area changes size (as when the keyboard opens): still at the bottom.
await alice.page.setViewportSize({ width: 390, height: 420 });
await settle(alice);
assert.ok(await gap(alice) < 2, `still at the bottom after the viewport shrinks (gap ${await gap(alice)})`);
step('stays at the bottom when the chat area shrinks');

// Delivery ticks re-render the chat; it must stay at the bottom through them.
for (let i = 0; i < 5; i++) await send(alice, `quick ${i}`);
await bob.page.locator('.msg', { hasText: 'quick 4' }).waitFor();
await settle(alice);
assert.ok(await gap(alice) < 2, 'at the bottom after a burst and its receipts');
step('bursts and delivery receipts keep the bottom in view');

// The iPhone app: the keyboard slides over a web view that keeps its size, and native.js sets --kb.
// The chat must shrink with it (composer right above the keyboard) and stay at the bottom the whole way.
await alice.page.setViewportSize({ width: 390, height: 700 });
await settle(alice);
const slide = (px) => alice.page.evaluate((px) => {
  const r = document.documentElement;
  r.classList.add('kb-anim'); r.style.setProperty('--kb', px + 'px');
  setTimeout(() => r.classList.remove('kb-anim'), 400);
}, px);
const composerBottom = () => alice.page.$eval('.composer', (c) => Math.round(c.getBoundingClientRect().bottom));
await slide(300);
await alice.page.waitForTimeout(150);
const mid = await composerBottom();
assert.ok(mid < 700 && mid > 400, `composer is on its way up mid-slide (bottom ${mid})`);
assert.ok(await gap(alice) < 2, `at the bottom mid-slide (gap ${await gap(alice)})`);
await settle(alice);
assert.equal(await composerBottom(), 400, 'composer sits right above the keyboard');
assert.ok(await gap(alice) < 2, `at the bottom with the keyboard up (gap ${await gap(alice)})`);
await slide(0);
await settle(alice);
assert.equal(await composerBottom(), 700, 'composer back at the bottom once the keyboard is gone');
step('follows the iPhone keyboard up and down, staying at the bottom');

await browser.close();
console.log('scroll e2e passed');
