// A backup taken while a group exists must export and restore, group included.
// Start the app first, then: NODE_PATH=$(npm root -g) node test/backup-groups.e2e.mjs [http://127.0.0.1:8791]
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const base = process.argv[2] || 'http://127.0.0.1:8791';
const browser = await chromium.launch();
const problems = [];
const pass = 'device passphrase one';

async function context(name) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 780 }, permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problems.push(`${name}: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`${name}: ${e.message}`));
  await page.goto(base + '/?app');
  return page;
}
async function user(name) {
  const page = await context(name);
  await page.fill('#name', name); await page.fill('#pass1', pass); await page.fill('#pass2', pass);
  await page.click('button[type=submit]');
  await page.waitForSelector('.shell');
  return page;
}
const send = async (p, text) => { await p.fill('.composer textarea', text); await p.click('.icon-btn.send'); };

const alice = await user('Alice'), bob = await user('Bob');
await alice.click('.empty .btn');
await alice.waitForSelector('.qr svg');
await alice.click('text=Copy link');
const link = await alice.evaluate(() => navigator.clipboard.readText());
await bob.click('.empty .btn');
await bob.click('.tab[data-tab=scan]');
await bob.fill('input[type=url]', link);
await bob.click('dialog.sheet button[type=submit]');
await bob.waitForSelector('.composer');
await alice.waitForSelector('.head-name:has-text("Bob")');

await alice.click('.chat .bar .icon-btn >> nth=0');
await alice.click('button[aria-label="New chat, group, note or list"]');
await alice.click('dialog.sheet >> text="New group"');
await alice.fill('#group-name', 'Crew');
await alice.locator('.pick:has-text("Bob") input').check();
await alice.click('dialog.sheet button[type=submit]');
await alice.waitForSelector('.head-name:has-text("Crew")');
await send(alice, 'group hello from Alice');
await bob.click('.chat .bar .icon-btn >> nth=0');
await bob.click('.group-row');
await bob.click('.lockbar >> text="Join"');
await bob.locator('.msg', { hasText: 'group hello from Alice' }).waitFor();
await send(bob, 'group reply from Bob');
await alice.locator('.msg', { hasText: 'group reply from Bob' }).waitFor();
await alice.locator('.msg', { hasText: 'group reply from Bob' }).locator('.bubble').click();
await alice.click('.react-pick >> nth=0');
await alice.waitForSelector('.msg .react');

await alice.click('.chat .bar .icon-btn >> nth=0');
await alice.click('[aria-label="Settings"]');
await alice.click('[data-set=backup]');
await alice.click('[data-vault=export]');
await alice.fill('#bk1', 'backup passphrase long'); await alice.fill('#bk2', 'backup passphrase long');
const [dl] = await Promise.all([alice.waitForEvent('download'), alice.click('dialog[data-kind=backup-export] button[type=submit]')]);
const chunks = [];
for await (const c of await dl.createReadStream()) chunks.push(c);
const file = Buffer.concat(chunks);
assert.ok(!file.includes('group hello') && !file.includes('Crew'), 'group text must not be readable in the file');
console.log('ok  export with a group present');

const fresh = await context('Alice (restored)');
await fresh.click('[data-vault=restore]');
await fresh.setInputFiles('dialog[data-kind=backup-restore] input[type=file]', { name: 'b.deadrop', mimeType: 'application/octet-stream', buffer: file });
const fields = fresh.locator('dialog[data-kind=backup-restore] input[type=password]');
await fields.nth(0).fill('backup passphrase long');
await fields.nth(1).fill(pass); await fields.nth(2).fill(pass);
await fresh.click('dialog[data-kind=backup-restore] button[type=submit]');
await fresh.waitForSelector('.shell');
await fresh.click('.group-row');
await fresh.locator('.msg', { hasText: 'group hello from Alice' }).waitFor();
await fresh.locator('.msg', { hasText: 'group reply from Bob' }).waitFor();
console.log('ok  restore shows the group and its messages');

assert.deepEqual(problems, [], 'console errors');
await browser.close();
console.log('\nbackup-groups e2e passed');
