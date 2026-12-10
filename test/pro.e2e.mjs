// Deadrop Pro (looks only) in a real browser, with the Pro server mocked.
// Start the app first (npx wrangler dev --port 8791), then: node test/pro.e2e.mjs [http://127.0.0.1:8791] [shots-dir]
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const base = process.argv[2] || 'http://127.0.0.1:8791';
const shots = process.argv[3] || '';
const API = 'https://pro.drazenfire.workers.dev';
const browser = await chromium.launch();
const problems = [], proCalls = [];
let keyValid = true;
const step = (s) => console.log('ok  ' + s);

const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
await ctx.route(API + '/**', async (route) => {
  const url = route.request().url();
  proCalls.push(url);
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' };
  if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
  let body;
  if (url.includes('/api/plans')) body = { plans: [{ key: 'deadrop-lifetime', name: 'Deadrop Pro Lifetime', kind: 'fixed', amount: 399, currency: 'usd', interval: null, buy: API + '/buy/deadrop-lifetime' }] };
  else if (url.endsWith('/activate')) body = { ok: true, activationId: '11111111-2222-3333-4444-555555555555' };
  else if (url.endsWith('/validate')) body = keyValid ? { valid: true, status: 'granted', plan: 'deadrop-lifetime' } : { valid: false, status: 'revoked' };
  else body = { ok: true };
  return route.fulfill({ status: 200, headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify(body) });
});
const page = await ctx.newPage();
page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problems.push(m.text()); });
page.on('pageerror', (e) => problems.push(e.message));
await page.goto(base + '/?app');
await page.fill('#name', 'Alice');
await page.fill('#pass1', 'correct horse battery staple');
await page.fill('#pass2', 'correct horse battery staple');
await page.click('button[type=submit]');
await page.waitForSelector('.shell');
const theme = () => page.evaluate(() => document.documentElement.dataset.theme);

// Free: the 8 themes work, Pro themes are shown locked, and nothing calls the Pro server.
await page.click('[aria-label="Settings"]');
await page.click('[data-set=appearance]');
await page.waitForSelector('.theme-card.locked');
assert.equal(await page.locator('.theme-card').count(), 14);
assert.equal(await page.locator('.theme-card.locked').count(), 6);
await page.click('.theme-card[data-theme="amber"]');
assert.equal(await theme(), 'amber');
assert.equal(proCalls.length, 0, 'a free user never touches the Pro server');
step('free: 8 themes usable, 6 Pro themes locked, no Pro server calls');
if (shots) await page.screenshot({ path: `${shots}/settings-free.png`, fullPage: false });

// A locked theme opens the Pro dialog (settings closes first so the overlay is on top), with the live price.
await page.click('.theme-card[data-theme="blackout"]');
await page.waitForSelector('.spro');
assert.equal(await theme(), 'amber', 'a locked theme does not apply');
assert.equal(await page.locator('dialog[open]').count(), 0);
await page.waitForSelector('.spro .plan');
assert.match(await page.locator('.spro').innerText(), /Deadrop Pro[\s\S]*Blackout[\s\S]*\$3\.99/);
const bg = await page.locator('.spro').evaluate((e) => getComputedStyle(e).backgroundColor);
assert.equal(bg, 'rgb(22, 20, 31)', 'dialog styled by pro-line.css despite the CSP');
step('locked theme opens the Deadrop Pro dialog with $3.99, styled under the CSP');
if (shots) await page.screenshot({ path: `${shots}/pro-dialog.png` });

// Activate a key.
await page.fill('.spro input[aria-label="License key"]', 'DROP-TEST-KEY-1234');
await page.click('.spro button.pri:has-text("Activate")');
await page.waitForSelector('.spro >> text=Deadrop Pro is active');
await page.click('.spro .foot button');
assert.ok(proCalls.some((u) => u.endsWith('/activate')));
step('key activates');

await page.click('[aria-label="Settings"]');
await page.click('[data-set=appearance]');
await page.waitForSelector('.theme-card');
assert.equal(await page.locator('.theme-card.locked').count(), 0);
await page.click('.theme-card[data-theme="glacier"]');
assert.equal(await theme(), 'glacier');
await page.click('.set-back');
await page.click('[data-set=pro]');
await page.selectOption('select[aria-label="Animated background"]', 'stars');
await page.selectOption('select[aria-label="Bubble style"]', 'terminal');
const root = await page.evaluate(() => ({ ...document.documentElement.dataset }));
assert.equal(root.fx, 'stars'); assert.equal(root.bubble, 'terminal');
assert.equal(await page.locator('#fx').isVisible(), true);
step('Pro: theme, backdrop and bubble style apply');
if (shots) await page.screenshot({ path: `${shots}/settings-pro.png` });
await page.keyboard.press('Escape');

// The choice survives a reload, and a lapsed key falls back to the free look but remembers the choice.
await page.reload();
await page.waitForSelector('#pass');
assert.equal(await theme(), 'glacier');
keyValid = false;
await page.evaluate(() => window.ProLine.recheck({ force: true }));
assert.equal(await theme(), 'neon');
assert.equal(await page.evaluate(() => document.documentElement.dataset.fx), undefined);
assert.equal(await page.evaluate(() => localStorage.getItem('deadrop-theme')), 'glacier');
keyValid = true;
await page.evaluate(() => localStorage.setItem('deadrop.pro', JSON.stringify({ ...JSON.parse(localStorage.getItem('deadrop.pro')), status: 'active', okAt: Date.now() })));
await page.reload();
await page.waitForSelector('#pass');
assert.equal(await theme(), 'glacier');
step('lapse falls back to Neon; the choice comes back with the key');

assert.deepEqual(problems, []);
await browser.close();
console.log('pro e2e passed');
