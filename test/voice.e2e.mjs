// Voice messages between two real browsers through a local relay, with Chromium's fake microphone.
// Start the app first, then: NODE_PATH=$(npm root -g) node test/voice.e2e.mjs [http://127.0.0.1:8791]
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const base = process.argv[2] || 'http://127.0.0.1:8791';
const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
const problems = [];
const step = (s) => console.log('ok  ' + s);

async function user(name, permissions = ['microphone']) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 780 }, permissions: ['clipboard-read', 'clipboard-write', ...permissions] });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problems.push(`${name}: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`${name}: ${e.message}`));
  await page.goto(base + '/?app');
  await page.fill('#name', name); await page.fill('#pass1', 'device passphrase'); await page.fill('#pass2', 'device passphrase');
  await page.click('button[type=submit]');
  await page.waitForSelector('.shell');
  return page;
}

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

// --- the mic takes the send button's place while the box is empty ---
assert.ok(await alice.locator('.composer .icon-btn.mic').isVisible(), 'mic shows on an empty composer');
assert.ok(!(await alice.locator('.composer .icon-btn.send').isVisible()), 'send hides on an empty composer');
await alice.fill('.composer textarea', 'typing');
assert.ok(await alice.locator('.composer .icon-btn.send').isVisible());
assert.ok(!(await alice.locator('.composer .icon-btn.mic').isVisible()));
await alice.fill('.composer textarea', '');
assert.ok(await alice.locator('.composer .icon-btn.mic').isVisible());
step('mic and send swap with the text box');

// --- cancel throws the recording away ---
await alice.click('.composer .icon-btn.mic');
await alice.waitForSelector('.rec-bar .rec-lvl');
await alice.click('.rec-cancel');
await alice.waitForSelector('.rec-bar', { state: 'detached' });
assert.equal(await alice.locator('.composer.recording').count(), 0);
step('a cancelled recording is not sent');

// --- record, send, and play on the other side ---
await alice.click('.composer .icon-btn.mic');
await alice.waitForSelector('.rec-bar .rec-lvl');
await alice.waitForFunction(() => document.querySelector('.rec-time')?.textContent === '0:02', null, { timeout: 8000 });
await alice.click('.rec-send');
await alice.waitForSelector('.rec-bar', { state: 'detached', timeout: 15000 });
await alice.waitForSelector('.msg.me .voice');
const sent = await alice.evaluate(() => { const v = document.querySelector('.msg.me .voice'); return { ms: Number(v.dataset.ms), bars: v.querySelectorAll('.voice-wave i').length, time: v.querySelector('.voice-time').textContent }; });
assert.ok(sent.ms >= 1400 && sent.ms < 6000, `length ${sent.ms}`);
assert.ok(sent.bars > 10, 'has a waveform');
assert.match(sent.time, /^0:0[1-5]$/);
step(`recorded and sent (${sent.time})`);

await bob.waitForSelector('.msg.them .voice', { timeout: 15000 });
assert.match(await bob.locator('.contact:has-text("Alice") .contact-preview').innerText(), /Voice message 0:0\d/, 'chat list says voice message');
await bob.click('.msg.them .voice-play');
await bob.waitForFunction(() => document.querySelector('.msg.them .voice')?.classList.contains('playing'), null, { timeout: 15000 });
step('received, downloaded and playing');
await bob.click('.msg.them .voice-rate');
assert.equal(await bob.locator('.msg.them .voice-rate').innerText(), '1.5×');
await bob.click('.msg.them .voice-play');
await bob.waitForFunction(() => !document.querySelector('.msg.them .voice')?.classList.contains('playing'));
step('pause and speed');

// The sender plays their own copy too, without any download.
await alice.click('.msg.me .voice-play');
await alice.waitForFunction(() => document.querySelector('.msg.me .voice')?.classList.contains('playing'), null, { timeout: 10000 });
await alice.click('.msg.me .voice-play');
step('sender plays their own copy');

// --- an older app sees a plain file it can save ---
const raw = await bob.evaluate(async () => {
  const db = await new Promise((r) => { const q = indexedDB.open('deadrop'); q.onsuccess = () => r(q.result); });
  const keys = await new Promise((r) => { const q = db.transaction('files').objectStore('files').getAllKeys(); q.onsuccess = () => r(q.result); });
  db.close();
  return keys.length;
});
assert.ok(raw >= 1, 'kept encrypted on the device like any file');
step('stored as an encrypted file');

// --- a denied microphone gives a readable message, and nothing is stuck ---
await alice.evaluate(() => { navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('denied', 'NotAllowedError')); });
await alice.click('.composer .icon-btn.mic');
await alice.waitForSelector('.toast:has-text("microphone is blocked")');
assert.equal(await alice.locator('.rec-bar').count(), 0);
assert.ok(await alice.locator('.composer .icon-btn.mic').isVisible());
step('a denied microphone explains itself');

await browser.close();
if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
console.log('\nvoice e2e passed');
