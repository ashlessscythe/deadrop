// Automatic backups (Pro) in a real browser: the Pro gate, setup, a file in the chosen folder that restores with the
// passphrase, keeping only the newest five, and turning off. The folder picker is replaced by a folder in the
// browser's private file system (OPFS), which has the same API as a folder on disk. The Pro server is mocked.
// Start the app first (npx wrangler dev --port 8791), then: node test/autobackup.e2e.mjs [http://127.0.0.1:8791] [shots-dir]
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const base = process.argv[2] || 'http://127.0.0.1:8791';
const shots = process.argv[3] || '';
const API = 'https://pro.drazenfire.workers.dev';
const PASS = 'five random words go here';
const browser = await chromium.launch();
const problems = [];
const step = (s) => console.log('ok  ' + s);

const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
await ctx.route(API + '/**', async (route) => {
  const url = route.request().url();
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' };
  if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
  let body;
  if (url.includes('/api/plans')) body = { plans: [{ key: 'deadrop-lifetime', name: 'Deadrop Pro Lifetime', kind: 'fixed', amount: 399, currency: 'usd', interval: null, buy: API + '/buy/deadrop-lifetime' }] };
  else if (url.endsWith('/activate')) body = { ok: true, activationId: '11111111-2222-3333-4444-555555555555' };
  else if (url.endsWith('/validate')) body = { valid: true, status: 'granted', plan: 'deadrop-lifetime' };
  else body = { ok: true };
  return route.fulfill({ status: 200, headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify(body) });
});
await ctx.addInitScript(() => {
  window.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('Backups', { create: true });
});
const page = await ctx.newPage();
page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problems.push(m.text()); });
page.on('pageerror', (e) => problems.push(e.message));
const files = () => page.evaluate(async () => {
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('Backups', { create: true });
  const out = [];
  for await (const [n] of dir.entries()) out.push(n);
  return out.sort();
});

await page.goto(base + '/?app');
await page.fill('#name', 'Alice');
await page.fill('#pass1', 'correct horse battery staple');
await page.fill('#pass2', 'correct horse battery staple');
await page.click('button[type=submit]');
await page.waitForSelector('.shell');

// Free: the setup button opens the Pro dialog.
await page.click('[aria-label="Settings"]');
await page.click('[data-set=backup]');
await page.click('[data-auto="setup"]');
await page.waitForSelector('.spro');
assert.match(await page.locator('.spro').innerText(), /Automatic backups are part of Deadrop Pro/);
step('free: automatic backups open the Pro dialog');
await page.fill('.spro input[aria-label="License key"]', 'DROP-TEST-KEY-1234');
await page.click('.spro button.pri:has-text("Activate")');
await page.waitForSelector('.spro >> text=Deadrop Pro is active');
await page.click('.spro .foot button');

// Pro: set up, weekly, and the first backup is made at once.
await page.click('[aria-label="Settings"]');
await page.click('[data-set=backup]');
await page.click('[data-auto="setup"]');
await page.waitForSelector('dialog[data-kind="autobackup-setup"]');
await page.selectOption('dialog[data-kind="autobackup-setup"] select', 'weekly');
await page.fill('#ab1', 'too short');
await page.fill('#ab2', 'too short');
await page.click('dialog[data-kind="autobackup-setup"] button[type=submit]');
assert.match(await page.locator('dialog[data-kind="autobackup-setup"] .error').innerText(), /at least 12/);
await page.fill('#ab1', PASS);
await page.fill('#ab2', PASS);
await page.click('dialog[data-kind="autobackup-setup"] button[type=submit]');
await page.waitForSelector('[data-auto="status"]:has-text("Last backup")', { timeout: 30000 });
assert.match(await page.locator('[data-auto="where"]').innerText(), /To Backups\./);
assert.equal(await page.locator('[data-auto="block"] select').inputValue(), 'weekly');
let names = await files();
assert.equal(names.length, 1);
assert.match(names[0], /^deadrop-auto-\d{4}-\d\d-\d\d-\d{4}\.deadrop$/);
step('setup makes the first backup in the chosen folder');
if (shots) await page.locator('[data-auto="block"]').screenshot({ path: `${shots}/autobackup-on.png` });

// The file is an ordinary backup that opens with the passphrase.
const restored = await page.evaluate(async ([name, pass]) => {
  const { decryptBackup } = await import('./core/backup.js');
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('Backups');
  const bytes = new Uint8Array(await (await (await dir.getFileHandle(name)).getFile()).arrayBuffer());
  const c = await decryptBackup(bytes, pass);
  let wrong = '';
  try { await decryptBackup(bytes, 'not the passphrase at all'); } catch (e) { wrong = e.message; }
  return { name: c.profile.name, wrong };
}, [names[0], PASS]);
assert.equal(restored.name, 'Alice');
assert.match(restored.wrong, /Wrong backup passphrase/);
step('the backup opens with its passphrase, not without');

// Older automatic backups beyond five are deleted; other files are left alone.
await page.evaluate(async () => {
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('Backups');
  for (const n of ['deadrop-auto-2020-01-01-0000.deadrop', 'deadrop-auto-2020-01-02-0000.deadrop', 'deadrop-auto-2020-01-03-0000.deadrop',
    'deadrop-auto-2020-01-04-0000.deadrop', 'deadrop-auto-2020-01-05-0000.deadrop', 'my-notes.txt', 'deadrop-backup-2020-01-01.deadrop']) {
    const w = await (await dir.getFileHandle(n, { create: true })).createWritable(); await w.write('x'); await w.close();
  }
});
await page.click('[data-auto="now"]');
await page.waitForSelector('[data-auto="now"]:not([disabled]):has-text("Back up now")', { timeout: 30000 });
assert.equal(await page.locator('[data-auto="block"] .error').allInnerTexts().then((t) => t.join('')), '');
names = await files();
assert.ok(names.includes('my-notes.txt') && names.includes('deadrop-backup-2020-01-01.deadrop'), 'other files stay');
assert.ok(!names.includes('deadrop-auto-2020-01-01-0000.deadrop') && names.includes('deadrop-auto-2020-01-05-0000.deadrop'), 'the oldest go first');
step('keeps the newest five automatic backups and nothing else is touched');

// Not due again after a reload and unlock (weekly, just made).
await page.keyboard.press('Escape');
await page.reload();
await page.fill('#pass', 'correct horse battery staple');
await page.click('button[type=submit]');
await page.waitForSelector('.shell');
await page.waitForTimeout(22000);
assert.equal((await files()).filter((n) => n.startsWith('deadrop-auto-')).length, 5);
step('a backup that is not due is not made again after unlocking');

// Turn off: the key and the folder handle are forgotten, the files stay.
await page.click('[aria-label="Settings"]');
await page.click('[data-set=backup]');
await page.click('[data-auto="off"]');
await page.click('dialog[aria-label="Turn off automatic backups?"] button.danger');
await page.waitForSelector('[data-auto="setup"]');
const handles = await page.evaluate(() => new Promise((res) => { const r = indexedDB.open('deadrop-backup-folder', 1); r.onsuccess = () => { const g = r.result.transaction('h').objectStore('h').count(); g.onsuccess = () => res(g.result); }; }));
assert.equal(handles, 0);
assert.equal((await files()).filter((n) => n.startsWith('deadrop-auto-')).length, 5);
step('turning off forgets the key and folder, and leaves the files');

assert.deepEqual(problems, []);
await browser.close();
console.log('automatic backup e2e passed');
