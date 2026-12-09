// "New code" cancels an invite; reporting a contact sends what the person chose and blocks them.
// Start the app first with an operator token:
//   npx wrangler dev --port 8791 --var REPORTS_TOKEN:dev-reports
// then: node test/report.e2e.mjs [http://127.0.0.1:8791]
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const base = process.argv[2] || 'http://127.0.0.1:8791';
const TOKEN = 'dev-reports';
const browser = await chromium.launch();
const problems = [];
const step = (s) => console.log('ok  ' + s);

async function user(name, pass) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 780 }, permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => problems.push(`${name}: ${e.message}`));
  await page.goto(base + '/?app');
  await page.fill('#name', name);
  await page.fill('#pass1', pass);
  await page.fill('#pass2', pass);
  await page.click('button[type=submit]');
  await page.waitForSelector('.shell');
  return { ctx, page };
}
const copyLink = async (u) => { await u.page.click('text=Copy link'); return u.page.evaluate(() => navigator.clipboard.readText()); };
const tryLink = async (u, link) => {
  await u.page.click('.tab[data-tab=scan]');
  await u.page.fill('input[type=url]', link);
  await u.page.click('dialog.sheet button[type=submit]');
};
const reports = async () => (await fetch(base + '/relay/v1/reports', { headers: { Authorization: 'Bearer ' + TOKEN } })).json();

const alice = await user('Alice', 'correct horse battery staple');
const mallory = await user('Mallory', 'another long passphrase');
const before = (await reports()).length;

// --- New code: the old code stops working at once ---
await alice.page.click('.empty .btn');
await alice.page.waitForSelector('.qr svg');
const oldLink = await copyLink(alice);
await alice.page.click('dialog.sheet button:has-text("New code")');
await alice.page.waitForSelector('.toast:has-text("New code ready")');
const newLink = await copyLink(alice);
assert.notEqual(newLink, oldLink);
await mallory.page.click('.empty .btn');
await tryLink(mallory, oldLink);
await mallory.page.waitForSelector('dialog.sheet .error');
step('"New code" replaces the code and the old one is refused');
await mallory.page.fill('input[type=url]', newLink);
await mallory.page.click('dialog.sheet button[type=submit]');
await alice.page.waitForSelector('.head-name:has-text("Mallory")');
step('the new code connects');

// --- report with messages, block and delete ---
await mallory.page.fill('.composer textarea', 'buy cheap pills now');
await mallory.page.click('.icon-btn.send');
await alice.page.locator('.msg', { hasText: 'buy cheap pills' }).first().waitFor();
await alice.page.click('.head-id');
await alice.page.click('dialog.sheet button:has-text("Report")');
await alice.page.click('dialog.sheet button:has-text("Send report")');
await alice.page.waitForSelector('dialog.sheet .error:has-text("Choose a reason")');
await alice.page.selectOption('dialog.sheet select', 'spam');
await alice.page.fill('dialog.sheet textarea', 'keeps sending ads');
await alice.page.click('dialog.sheet button:has-text("Send report")');
await alice.page.waitForSelector('.toast:has-text("Report sent")');
await alice.page.waitForFunction(() => !document.querySelector('.head-name'));
assert.equal(await alice.page.locator('.contacts li', { hasText: 'Mallory' }).count(), 0, 'contact deleted');
const list = await reports();
assert.equal(list.length, before + 1);
const r = list[0];
assert.equal(r.reason, 'spam');
assert.equal(r.note, 'keeps sending ads');
assert.equal(r.reported.name, 'Mallory');
assert.match(r.reported.sid, /^[A-Za-z0-9_-]{22}$/);
assert.ok(r.messages.some((m) => m.from === 'reported' && m.text === 'buy cheap pills now'));
assert.ok(!JSON.stringify(r).includes('Alice'), 'nothing about the reporter');
step('report holds the reason, note, messages and reported mailbox; contact is blocked');

// --- operator closes the reported mailbox ---
const res0 = await fetch(base + '/relay/v1/reports/close', { method: 'POST', headers: { Authorization: 'Bearer ' + TOKEN }, body: JSON.stringify({ sid: r.reported.sid }) });
assert.equal(res0.status, 400, 'no close without a corroboration');
const res = await fetch(base + '/relay/v1/reports/close', { method: 'POST', headers: { Authorization: 'Bearer ' + TOKEN }, body: JSON.stringify({ sid: r.reported.sid, corroboration: 'e2e test' }) });
assert.equal(res.status, 204);
assert.equal((await fetch(base + '/relay/v1/reports/' + r.id, { method: 'DELETE', headers: { Authorization: 'Bearer ' + TOKEN } })).status, 204);
step('operator can close the reported mailbox and clear the report');

assert.deepEqual(problems, []);
await browser.close();
console.log('report e2e passed');
