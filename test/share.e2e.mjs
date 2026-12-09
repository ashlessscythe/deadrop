// Sharing into Deadrop from another app (the share sheet), with the app's native bridge stubbed in a browser.
// The real bridge (native/native-entry.js takeShared) reads what the share extension left in the App Group;
// here a stub hands over the same shapes: text, a photo, and a file over the size limit.
// Start the app first (npx wrangler dev --port 8791), then: node test/share.e2e.mjs [http://127.0.0.1:8791]
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const base = process.argv[2] || 'http://127.0.0.1:8791';
const browser = await chromium.launch();
const problems = [];
const step = (s) => console.log('ok  ' + s);

// A minimal DeadropNative, set before any module loads, as native.js does in the apps.
function stubNative(relay) {
  const active = [];
  globalThis.__shared = [];
  globalThis.__activate = () => { for (const fn of active) fn(true); };
  globalThis.DeadropNative = Object.freeze({
    platform: 'android', mac: false, relay,
    push: { permission: async () => 'denied', enable: async () => { throw new Error('off'); }, disable: async () => {}, token: async () => null, onToken() {}, clearDelivered: async () => {} },
    biometric: { available: async () => ({ ok: false, label: '' }), save: async () => {}, load: async () => '', saved: async () => false, remove: async () => {} },
    store: { available: false },
    saveFile: async () => true,
    onOpenUrl() {},
    version: async () => null,
    onActive(fn) { active.push(fn); },
    async takeShared() {
      const out = globalThis.__shared.map((it) => (it.bytes ? { kind: 'file', file: new File([new Uint8Array(it.bytes)], it.name, { type: it.type }) } : it));
      globalThis.__shared = [];
      return out;
    },
  });
}

async function user(name, native) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 780 }, permissions: ['clipboard-read', 'clipboard-write'] });
  if (native) await ctx.addInitScript(stubNative, base);
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problems.push(`${name}: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`${name}: ${e.message}`));
  await page.goto(base + '/?app');
  await page.fill('#name', name); await page.fill('#pass1', 'device passphrase'); await page.fill('#pass2', 'device passphrase');
  await page.click('button[type=submit]');
  await page.waitForSelector('.shell');
  return page;
}
const share = (p, items) => p.evaluate((items) => { globalThis.__shared = items; globalThis.__activate(); }, items);

const alice = await user('Alice', true), bob = await user('Bob', false);

// --- nothing to send to yet ---
await share(alice, [{ kind: 'text', text: 'hello' }]);
await alice.waitForSelector('.toast:has-text("Add a contact first")');
step('with no chats, the app says to add a contact');

await alice.click('.empty .btn');
await alice.waitForSelector('.qr svg');
await alice.click('text=Copy link');
const link = await alice.evaluate(() => navigator.clipboard.readText());
await alice.keyboard.press('Escape');
await bob.click('.empty .btn');
await bob.click('.tab[data-tab=scan]');
await bob.fill('input[type=url]', link);
await bob.click('dialog.sheet button[type=submit]');
await bob.waitForSelector('.composer');
await alice.waitForSelector('.head-name:has-text("Bob")');
await alice.locator('dialog.sheet').evaluateAll((ds) => ds.forEach((d) => d.close()));
await alice.locator('.brand').dispatchEvent('click');   // back to the list: the share opens its own chat

// --- a link, a photo and a too-big file, shared together ---
const photo = [...(await alice.screenshot({ type: 'jpeg', quality: 70 }))];
await share(alice, [
  { kind: 'text', text: 'https://example.com/article' },
  { kind: 'file', name: 'IMG_0001.jpg', type: 'image/jpeg', bytes: photo },
  { kind: 'file', file: null, name: 'holiday.mov', size: 80 * 1024 * 1024 },
]);
const picker = alice.locator('dialog.sheet', { hasText: 'Send to…' });
await picker.waitFor();
assert.match(await picker.innerText(), /a photo, a file and a link/);
assert.equal(await bob.locator('.msg').count(), 0, 'nothing is sent before a chat is picked');
await picker.locator('.share-pick .contact', { hasText: 'Bob' }).click();
step('the picker lists chats and says what was shared');

// The photo goes through the usual send sheet; the link waits in the message box.
await alice.waitForSelector('dialog.sheet .sendfile');
assert.equal(await alice.inputValue('.composer textarea'), 'https://example.com/article');
await alice.click('dialog.sheet .sendfile button[type=submit]');
await alice.waitForSelector('.toast:has-text("holiday.mov is 80 MB")');
await bob.locator('.msg .file-thumb').waitFor();
assert.equal(await bob.locator('.msg', { hasText: 'example.com' }).count(), 0, 'the link is not sent until Send');
await alice.click('.composer .send');
await bob.locator('.msg', { hasText: 'https://example.com/article' }).waitFor();
step('photo sent after confirming, too-big file explained, link sent from the message box');

// --- cancelling the picker sends nothing and does not ask again ---
await share(alice, [{ kind: 'text', text: 'never mind' }]);
await picker.waitFor();
await picker.locator('button[aria-label=Close]').click();
await alice.waitForTimeout(300);
assert.notEqual(await alice.inputValue('.composer textarea'), 'never mind');
await alice.evaluate(() => globalThis.__activate());
await alice.waitForTimeout(300);
assert.equal(await picker.count(), 0);
step('closing the picker drops the share');

assert.deepEqual(problems, []);
await browser.close();
console.log('\nshare e2e passed');
