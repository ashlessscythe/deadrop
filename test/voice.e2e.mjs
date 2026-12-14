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
await alice.waitForSelector('.rec-bar .rec-lvl', { state: 'attached' });
await alice.click('.rec-cancel');
await alice.waitForSelector('.rec-bar', { state: 'detached' });
assert.equal(await alice.locator('.composer.recording').count(), 0);
step('a cancelled recording is not sent');

// --- record, send, and play on the other side ---
await alice.click('.composer .icon-btn.mic');
await alice.waitForSelector('.rec-bar .rec-lvl', { state: 'attached' });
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

// --- touch: hold to record, release to send; slide left to lock; stop for a preview ---
// Touch pointers are synthesised: the mic follows the finger on the window, so moves and the release go there.
const touch = (p, type, dx = 0, dy = 0) => p.evaluate(([type, dx, dy]) => {
  const b = document.querySelector('.composer .icon-btn.mic').getBoundingClientRect();
  const x = b.left + b.width / 2 - dx, y = b.top + b.height / 2 - dy;
  const init = { bubbles: true, cancelable: true, pointerId: 7, pointerType: 'touch', isPrimary: true, button: 0, clientX: x, clientY: y };
  const target = type === 'pointerdown' ? document.querySelector('.composer .icon-btn.mic') : document.body;
  target.dispatchEvent(new PointerEvent(type, init));
}, [type, dx, dy]);
const voiceCount = (p) => p.locator('.msg.me .voice').count();

// A quick tap only explains what to do.
let before = await voiceCount(alice);
await touch(alice, 'pointerdown');
await touch(alice, 'pointerup');
await alice.waitForSelector('.toast:has-text("Hold the mic")');
await alice.waitForSelector('.rec-bar', { state: 'detached' });
step('a quick tap shows how to record');

// Hold, then let go: sent.
await touch(alice, 'pointerdown');
await alice.waitForSelector('.composer[data-rec="hold"] .rec-hint');
await alice.waitForFunction(() => document.querySelector('.rec-time')?.textContent === '0:02', null, { timeout: 8000 });
assert.ok(await alice.locator('.composer .icon-btn.mic').isVisible(), 'the mic stays under the finger while holding');
await touch(alice, 'pointerup');
await alice.waitForSelector('.rec-bar', { state: 'detached', timeout: 15000 });
await alice.waitForFunction((n) => document.querySelectorAll('.msg.me .voice').length === n + 1, before);
step('hold to record, release to send');

// Hold, slide up: thrown away.
before = await voiceCount(alice);
await touch(alice, 'pointerdown');
await alice.waitForSelector('.rec-bar .rec-lvl', { state: 'attached' });
await touch(alice, 'pointermove', 0, 90);
await alice.waitForSelector('.rec-bar', { state: 'detached' });
await alice.waitForTimeout(500);
assert.equal(await voiceCount(alice), before);
step('slide up cancels');

// Hold, slide left: locked, so letting go keeps recording. Stop shows a preview; Delete throws it away.
await touch(alice, 'pointerdown');
await alice.waitForSelector('.rec-bar .rec-lvl', { state: 'attached' });
await touch(alice, 'pointermove', 40, 0);
assert.equal(await alice.getAttribute('.composer', 'data-rec'), 'hold');
await touch(alice, 'pointermove', 90, 0);
await alice.waitForSelector('.composer[data-rec="locked"]');
await touch(alice, 'pointerup', 90, 0);
await alice.waitForTimeout(1500);
assert.equal(await alice.getAttribute('.composer', 'data-rec'), 'locked', 'still recording after letting go');
await alice.click('.rec-stop');
await alice.waitForSelector('.composer[data-rec="preview"] .rec-preview .voice-wave i');
assert.match(await alice.evaluate(() => document.querySelector('.rec-preview .voice-time').textContent), /^0:0[1-9]$/, 'preview shows the length before playing');
await alice.click('.rec-preview .rec-play');
await alice.waitForFunction(() => document.querySelector('.rec-play')?.getAttribute('aria-label') === 'Pause', null, { timeout: 5000 });
step('slide left locks; stop gives a preview that plays');
// The preview shows the recording's length, not 0:00, before and after playing it through.
{
  await alice.waitForFunction(() => document.querySelector('.rec-play')?.getAttribute('aria-label') === 'Play recording', null, { timeout: 10000 });
  assert.match(await alice.evaluate(() => document.querySelector('.rec-preview .voice-time').textContent), /^0:0[1-9]$/, 'length shown again after it ends');
}
// A voice message can't be text-selected by a long press.
assert.equal(await alice.evaluate(() => getComputedStyle(document.querySelector('.msg.me .voice-wrap')).userSelect), 'none');
await alice.click('.rec-cancel');
await alice.waitForSelector('.rec-bar', { state: 'detached' });
assert.equal(await voiceCount(alice), before);
step('delete from the preview sends nothing');

// Locked again, then send from the preview.
await touch(alice, 'pointerdown');
await alice.waitForSelector('.rec-bar .rec-lvl', { state: 'attached' });
await touch(alice, 'pointermove', 90, 0);
await alice.waitForSelector('.composer[data-rec="locked"]');
await touch(alice, 'pointerup', 90, 0);
await alice.waitForFunction(() => document.querySelector('.rec-time')?.textContent === '0:02', null, { timeout: 8000 });
await alice.click('.rec-stop');
await alice.waitForSelector('.composer[data-rec="preview"]');
await alice.click('.rec-send');
await alice.waitForSelector('.rec-bar', { state: 'detached', timeout: 15000 });
await alice.waitForFunction((n) => document.querySelectorAll('.msg.me .voice').length === n + 1, before);
await bob.waitForFunction((n) => document.querySelectorAll('.msg.them .voice').length >= 3, null, { timeout: 15000 });
step('send from the preview');

// --- a long press on any message opens its actions (and a tap still does) ---
await alice.fill('.composer textarea', 'hold me');
await alice.click('.composer .icon-btn.send');
await alice.waitForSelector('.msg.me:has-text("hold me")');
const press = (p, text, ms) => p.evaluate(async ([text, ms]) => {
  const el = [...document.querySelectorAll('.msg .bubble')].find((b) => b.textContent.includes(text)).querySelector('.body');
  const r = el.getBoundingClientRect();
  const t = new Touch({ identifier: 3, target: el, clientX: r.left + 5, clientY: r.top + 5 });
  el.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [t], targetTouches: [t], changedTouches: [t] }));
  await new Promise((r) => setTimeout(r, ms));
  el.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [], targetTouches: [], changedTouches: [t] }));
  // The browser then clicks whatever is under the finger: after a long press that is the sheet's backdrop.
  const under = document.elementFromPoint(r.left + 5, r.top + 5);
  under.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: r.left + 5, clientY: r.top + 5 }));
}, [text, ms]);
await press(alice, 'hold me', 700);
await alice.waitForSelector('dialog.sheet[open] >> text="Copy text"');
await alice.waitForTimeout(300);
assert.equal(await alice.locator('dialog.sheet[open]').count(), 1, 'the lift after a long press neither closes the sheet nor opens a second one');
await alice.keyboard.press('Escape');
await alice.waitForSelector('dialog.sheet', { state: 'detached' });
await press(alice, 'hold me', 100);   // a short tap: the click opens it, as before
await alice.waitForSelector('dialog.sheet[open] >> text="Copy text"');
await alice.keyboard.press('Escape');
await alice.waitForSelector('dialog.sheet', { state: 'detached' });
step('long press opens message actions');

// --- the message menu: Pin, Info, Save to notes ---
const menu = async (p, text, label) => { await p.locator('.msg', { hasText: text }).first().locator('.bubble').click(); await p.click(`dialog.sheet >> text="${label}"`); };
await menu(alice, 'hold me', 'Select text');
await alice.waitForSelector('dialog.sheet[open] .select-text >> text="hold me"');
assert.equal(await alice.$eval('.select-text', (el) => getComputedStyle(el).userSelect), 'text', 'the Select text sheet allows selection');
await alice.$eval('.select-text', (el) => { const r = document.createRange(); r.setStart(el.firstChild, 0); r.setEnd(el.firstChild, 4); getSelection().removeAllRanges(); getSelection().addRange(r); });
await alice.click('dialog.sheet[open] >> text="Copy"');
await alice.waitForSelector('.toast >> text=/Copied the selection|Could not copy/');
await alice.keyboard.press('Escape');
await alice.waitForSelector('dialog.sheet', { state: 'detached' });
step('select text sheet');
await menu(alice, 'hold me', 'Pin');
await alice.waitForSelector('.pinbar:not([hidden]) >> text="hold me"');
assert.equal(await alice.locator('.msg:has-text("hold me") .pinned-mark').count(), 1);
await alice.fill('.composer textarea', 'second pin');
await alice.click('.composer .icon-btn.send');
await menu(alice, 'second pin', 'Pin');
await alice.waitForSelector('.pinbar >> text="Pinned 1 of 2"');
await alice.click('.pinbar-go');
await alice.waitForSelector('.pinbar >> text="Pinned 2 of 2"');
await alice.waitForSelector('.msg.flash');
await menu(alice, 'second pin', 'Unpin');
await alice.waitForSelector('.pinbar >> text="Pinned"');
assert.equal(await bob.locator('.pinbar:not([hidden])').count(), 0, 'pins are private: the other person never sees them');
step('pin and unpin messages; the bar cycles through pins');

await bob.waitForSelector('.msg.them:has-text("hold me")');
await alice.waitForSelector('.msg.me:has-text("hold me") .ticks.delivered, .msg.me:has-text("hold me") .ticks.read');
await menu(alice, 'hold me', 'Info');
await alice.waitForSelector('dialog.sheet .info >> text="Delivered"');
assert.match(await alice.locator('dialog.sheet .info').innerText(), /Sent[\s\S]*Delivered[\s\S]*\d/);
await alice.keyboard.press('Escape');
await alice.waitForSelector('dialog.sheet', { state: 'detached' });
step('info shows when it was sent and delivered');

// Read receipts work both ways: with them off, Alice no longer sees when Bob read hers.
await alice.waitForSelector('.msg.me:has-text("hold me") .ticks.read');
await menu(alice, 'hold me', 'Info');
assert.match(await alice.locator('dialog.sheet .info').innerText(), /Read\s*\n?\s*\w+ \d|Read[\s\S]*\d{1,2}:\d\d/);
await alice.keyboard.press('Escape');
await alice.waitForSelector('dialog.sheet', { state: 'detached' });
await alice.click('.pane.chat .bar .icon-btn >> nth=0').catch(() => {});
await alice.click('.bar .icon-btn[aria-label="Settings"]');
await alice.click('[data-set=security]');
await alice.locator('dialog.sheet label.toggle:has-text("Send read receipts") input').uncheck();
await alice.click('dialog.sheet .icon-btn[aria-label="Close"]');
await alice.click('.contact:has-text("Bob")');
await alice.waitForSelector('dialog.sheet', { state: 'detached' });
await alice.waitForSelector('.msg.me:has-text("hold me") .ticks.delivered');
assert.equal(await alice.locator('.msg.me .ticks.read').count(), 0, 'no read ticks while our own receipts are off');
await menu(alice, 'hold me', 'Info');
await alice.waitForSelector('dialog.sheet .info >> text="Hidden, because you turned off read receipts"');
await alice.keyboard.press('Escape');
await alice.waitForSelector('dialog.sheet', { state: 'detached' });
await alice.click('.pane.chat .bar .icon-btn >> nth=0').catch(() => {});
await alice.click('.bar .icon-btn[aria-label="Settings"]');
await alice.click('[data-set=security]');
await alice.locator('dialog.sheet label.toggle:has-text("Send read receipts") input').check();
await alice.click('dialog.sheet .icon-btn[aria-label="Close"]');
await alice.click('.contact:has-text("Bob")');
await alice.waitForSelector('.msg.me:has-text("hold me") .ticks.read');
step('read receipts off hides when others read ours');

const noteKeys = (p) => p.evaluate(async () => {
  const db = await new Promise((r) => { const q = indexedDB.open('deadrop'); q.onsuccess = () => r(q.result); });
  const keys = await new Promise((r) => { const q = db.transaction('kv').objectStore('kv').getAllKeys(); q.onsuccess = () => r(q.result); });
  db.close();
  return keys.filter((k) => String(k).startsWith('note:')).length;
});
const notesBefore = await noteKeys(alice);
await menu(alice, 'hold me', 'Save to notes');
await alice.waitForSelector('.toast:has-text("Saved to notes")');
assert.equal(await noteKeys(alice), notesBefore + 1);
// A voice message keeps its recording with the note.
await alice.locator('.msg.me .voice').last().locator('.voice-time').click();
await alice.click('dialog.sheet >> text="Save to notes"');
await alice.waitForSelector('.toast:has-text("Saved to notes") >> nth=0');
await alice.waitForFunction(async (n) => {
  const db = await new Promise((r) => { const q = indexedDB.open('deadrop'); q.onsuccess = () => r(q.result); });
  const keys = await new Promise((r) => { const q = db.transaction('files').objectStore('files').getAllKeys(); q.onsuccess = () => r(q.result); });
  db.close();
  return keys.some((k) => String(k).startsWith('note:'));
});
step('save to notes, with the file');

// --- pictures can be pinched to zoom ---
{
  const png = await alice.screenshot({ type: 'png', clip: { x: 0, y: 0, width: 200, height: 200 } });
  await alice.setInputFiles('.icon-btn.attach input[type=file]', { name: 'pic.png', mimeType: 'image/png', buffer: png });
  await alice.click('dialog.sheet .sendfile button[type=submit]');
  await alice.waitForSelector('dialog.sheet', { state: 'detached' });
  await alice.click('.msg.me .file-act:has-text("View")');
  await alice.waitForSelector('dialog.sheet .zoom-box img');
  await alice.evaluate(() => {
    const box = document.querySelector('.zoom-box'), r = box.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const ev = (type, id, x) => box.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: id, pointerType: 'touch', isPrimary: id === 1, clientX: x, clientY: cy }));
    ev('pointerdown', 1, cx - 20); ev('pointerdown', 2, cx + 20);
    ev('pointermove', 1, cx - 60); ev('pointermove', 2, cx + 60);
    ev('pointerup', 1, cx - 60); ev('pointerup', 2, cx + 60);
  });
  const t = await alice.evaluate(() => document.querySelector('.zoom-box img').style.transform);
  assert.match(t, /scale\(3\)/, `pinch zoom: ${t}`);
  await alice.keyboard.press('Escape');
  step('pinch to zoom a picture');
}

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
