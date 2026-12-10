// Linked devices, the rest of the sync (docs/SYNC.md): a file reaches both devices from one upload,
// groups and settings follow you, and resetting the safety number moves a contact to new keys.
// Start the app first, then: NODE_PATH=$(npm root -g) node test/sync.e2e.mjs [http://127.0.0.1:8791]
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const base = process.argv[2] || 'http://127.0.0.1:8791';
const browser = await chromium.launch();
const problems = [];
const step = (s) => console.log('ok  ' + s);
async function page() {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 780 }, permissions: ['clipboard-read', 'clipboard-write'], acceptDownloads: true });
  const p = await ctx.newPage();
  p.on('pageerror', (e) => problems.push(e.message));
  p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|camera|getUserMedia|NotAllowed|NotFound/i.test(m.text())) problems.push(m.text()); });
  await p.goto(base + '/?app');
  return p;
}
async function setup(p, name, pass) {
  await p.fill('#name', name); await p.fill('#pass1', pass); await p.fill('#pass2', pass);
  await p.click('button[type=submit]'); await p.waitForSelector('.shell');
}
const unlock = async (p, pass) => { await p.reload(); await p.fill('#pass', pass); await p.click('button[type=submit]'); await p.waitForSelector('.shell'); };
const msg = (p, text) => p.locator('.msg', { hasText: text }).first();
async function saved(p, trigger) {
  const [dl] = await Promise.all([p.waitForEvent('download'), trigger()]);
  const chunks = [];
  for await (const c of await dl.createReadStream()) chunks.push(c);
  return Buffer.concat(chunks).toString();
}

const A = 'device passphrase', B = 'other passphrase', C = 'carol passphrase';
const a = await page(); await setup(a, 'Alice', A);
const c = await page(); await setup(c, 'Carol', C);
await c.click('.empty .btn'); await c.waitForSelector('.qr svg'); await c.click('text=Copy link');
const invite = await c.evaluate(() => navigator.clipboard.readText());
await a.click('.empty .btn'); await a.click('.tab[data-tab=scan]');
await a.fill('dialog.sheet input[type=url]', invite); await a.click('dialog.sheet button[type=submit]');
await a.waitForSelector('.head-name:has-text("Carol")'); await c.waitForSelector('.head-name:has-text("Alice")');
await a.fill('.composer textarea', 'hi'); await a.click('.icon-btn.send');
await c.waitForSelector('.msg:has-text("hi")');

// Link Alice's second device.
const b = await page();
await b.click('[data-link="new"]');
const linkText = await b.getAttribute('dialog.sheet [data-link-text]', 'data-link-text', { timeout: 15000 });
await unlock(a, A);
await a.click('.bar .icon-btn[aria-label="Settings"]');
await a.click('[data-set=devices]');
await a.click('[data-link="existing"]');
await a.fill('dialog[data-kind="link-existing"] input[type=url]', linkText);
await a.click('dialog[data-kind="link-existing"] button[type=submit]');
await a.click('dialog[data-kind="link-existing"] button:has-text("They match")');
await b.waitForSelector('dialog.sheet form:has-text("Finish linking")', { timeout: 30000 });
await b.fill('#ln-pass1', B); await b.fill('#ln-pass2', B);
await b.click('dialog.sheet button:has-text("Finish linking")');
await b.waitForSelector('.shell');
await b.click('.contact:has-text("Carol")');
await b.waitForSelector('.composer textarea', { timeout: 30000 });
step('linked, and the new device is introduced to Carol');

// Settings: read receipts and the theme follow you.
await a.click('dialog[data-kind="link-existing"] button:has-text("Done")');
await a.click('.set-back');
await a.click('[data-set=security]');
await a.locator('dialog.sheet label.toggle:has-text("Send read receipts") input').uncheck();
await a.click('.set-back');
await a.click('[data-set=appearance]');
await a.click('dialog.sheet .theme-card[data-theme="matrix"]');
await b.waitForFunction(() => document.documentElement.dataset.theme === 'matrix', null, { timeout: 30000 });
await b.click('.pane.chat .bar .icon-btn >> nth=0').catch(() => {});
await b.click('.bar .icon-btn[aria-label="Settings"]');
await b.click('[data-set=security]');
assert.equal(await b.locator('dialog.sheet label.toggle:has-text("Send read receipts") input').isChecked(), false);
await b.click('dialog.sheet .icon-btn[aria-label="Close"]');
step('read receipts and theme follow you');

// A file from Carol: one copy on the relay, both of Alice's devices can open it.
await c.setInputFiles('.icon-btn.attach input[type=file]', { name: 'plan.txt', mimeType: 'text/plain', buffer: Buffer.from('meet at nine') });
await c.waitForSelector('dialog.sheet .sendfile');
await c.fill('dialog.sheet .sendfile input[type=text]', 'the plan');
await c.click('dialog.sheet .sendfile button[type=submit]');
await c.waitForSelector('dialog.sheet', { state: 'detached' });
await b.click('.contact:has-text("Carol")');
await msg(b, 'the plan').locator('.file-act').click({ timeout: 30000 });
await msg(b, 'the plan').locator('.file-act:has-text("Save")').waitFor();
assert.equal(await saved(b, () => msg(b, 'the plan').locator('.file-act').click()), 'meet at nine');
await unlock(a, A);
await a.click('.contact:has-text("Carol")');
await msg(a, 'the plan').locator('.file-act').click({ timeout: 30000 });
await msg(a, 'the plan').locator('.file-act:has-text("Save")').waitFor();
assert.equal(await saved(a, () => msg(a, 'the plan').locator('.file-act').click()), 'meet at nine');
step('a file uploaded once opens on both devices');

// A file kept with a private note on one device reaches the other and opens there.
await a.click('.chat .bar .icon-btn >> nth=0');
await a.click('button[aria-label="New chat, group, note or list"]');
await a.click('dialog.sheet .action:has-text("New note")');
await a.fill('.note-title-input', 'Keys');
await a.click('.note-edit button[type=submit]');
await a.waitForSelector('.note-body, .note-title');
await a.setInputFiles('.pane.chat > .composer .attach input[type=file]', { name: 'key.txt', mimeType: 'text/plain', buffer: Buffer.from('the key') });
await a.waitForSelector('.note-file:has-text("key.txt") .file-act:has-text("Save")');
await unlock(b, B);
await b.click('.notes-row', { timeout: 30000 });
await b.click('.notes-list .contact:has-text("Keys")');
await b.waitForSelector('.note-file:has-text("key.txt") .file-act:has-text("Save")', { timeout: 30000 });
assert.equal(await saved(b, () => b.click('.note-file .file-act:has-text("Save")')), 'the key');
step('a file kept with a note on one device opens on the other');
await unlock(a, A);
await a.click('.contact:has-text("Carol")');

// A group made on one device shows on the other, which can post in it.
await a.click('.chat .bar .icon-btn >> nth=0');
await a.click('button[aria-label="New chat, group, note or list"]');
await a.click('dialog.sheet >> text="New group"');
await a.fill('#group-name', 'Crew');
await a.locator('.pick:has-text("Carol") input').check();
await a.click('dialog.sheet button[type=submit]');
await a.waitForSelector('.head-name:has-text("Crew")');
await c.click('.chat .bar .icon-btn >> nth=0');
await c.click('.group-row');
await c.click('.lockbar >> text="Join"');
await c.waitForSelector('.lockbar', { state: 'hidden' });
await unlock(b, B);
await b.click('.group-row', { timeout: 30000 });
await b.fill('.composer textarea', 'from the mac to the crew'); await b.click('.icon-btn.send');
await c.waitForSelector('.msg:has-text("from the mac to the crew")', { timeout: 30000 });
step('a group made on one device shows on the other, which posts in it');

// Reset my safety number: the other device is removed, Carol moves to the new keys.
await unlock(a, A);
await a.click('.bar .icon-btn[aria-label="Settings"]');
await a.click('[data-set=devices]');
await a.click('[data-reset="identity"]');
await a.click('dialog.sheet[aria-label="Reset your safety number?"] .btn.danger');
await b.waitForSelector('#name', { timeout: 30000 });
await unlock(c, C);
await c.click('.contact:has-text("Alice")');
await c.waitForSelector('.sys:has-text("safety number changed")', { timeout: 30000 });
await c.fill('.composer textarea', 'still you?'); await c.click('.icon-btn.send');
await unlock(a, A);
await a.click('.contact:has-text("Carol")');
await a.waitForSelector('.msg:has-text("still you?")', { timeout: 30000 });
await a.fill('.composer textarea', 'yes, new keys'); await a.click('.icon-btn.send');
await c.waitForSelector('.msg:has-text("yes, new keys")', { timeout: 30000 });
await a.click('.chat .bar .icon-btn >> nth=0');
await a.click('.group-row');
await a.fill('.composer textarea', 'crew still works'); await a.click('.icon-btn.send');
await c.click('.chat .bar .icon-btn >> nth=0');
await c.click('.group-row');
await c.waitForSelector('.msg:has-text("crew still works")', { timeout: 30000 });
step('reset: other device removed, Carol moved to the new keys, group still works');

assert.deepEqual(problems, []);
await browser.close();
console.log('\nsync e2e passed');
