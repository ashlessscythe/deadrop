// Muting a chat, end to end on a phone-sized touch screen, with the app's native bridge stubbed so that
// closed-app alerts can be on: mute from the hold menu, the bell mark and quiet badge, the relay is told
// which send token to keep silent, it survives a reload, unmute from the details sheet, a timed mute runs
// out on its own, and groups offer a mute only on the web.
// Start the app first, then: NODE_PATH=$(npm root -g) node test/mute.e2e.mjs [http://127.0.0.1:8791] [screenshot folder]
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const base = process.argv[2] || 'http://127.0.0.1:8791', shots = process.argv[3];
const FOREVER = 8640000000000000;
const browser = await chromium.launch();
const problems = [];
const step = (s) => console.log('ok  ' + s);

function stubNative(relay) {
  globalThis.DeadropNative = Object.freeze({
    platform: 'ios', mac: false, relay, haptic() {},
    push: { permission: async () => 'granted', enable: async () => 'test-token-' + 'x'.repeat(140), disable: async () => {}, token: async () => 'test-token-' + 'x'.repeat(140), onToken() {}, clearDelivered: async () => {} },
    biometric: { available: async () => ({ ok: false, label: '' }), save: async () => {}, load: async () => '', saved: async () => false, remove: async () => {} },
    store: { available: false },
    saveFile: async () => true, onOpenUrl() {}, version: async () => null, onActive() {}, takeShared: async () => [],
  });
}
const sent = [];   // the owner frames Alice's app sends to the relay
async function user(name, native) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 780 }, deviceScaleFactor: 2, hasTouch: native, isMobile: native, permissions: ['clipboard-read', 'clipboard-write'] });
  if (native) await ctx.addInitScript(stubNative, base);
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problems.push(`${name}: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`${name}: ${e.message}`));
  if (native) page.on('websocket', (ws) => ws.on('framesent', ({ payload }) => { if (payload !== 'ping') sent.push(JSON.parse(payload)); }));
  await page.goto(base + '/?app');
  await page.fill('#name', name); await page.fill('#pass1', 'device passphrase'); await page.fill('#pass2', 'device passphrase');
  await page.click('button[type=submit]');
  await page.waitForSelector('.shell');
  return page;
}
const mutes = () => sent.filter((f) => f.t === 'mute');
async function untilMutes(n) {
  for (let i = 0; i < 50 && mutes().length < n; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(mutes().length, n);
  return mutes()[n - 1];
}
async function hold(p, text) {
  const box = await p.locator('.contacts .contact', { hasText: text }).boundingBox();
  const cdp = await p.context().newCDPSession(p);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
  await p.waitForTimeout(700);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await p.waitForSelector('dialog.sheet[data-kind=chat-menu]');
}
const shot = (p, name) => (shots ? p.waitForTimeout(400).then(() => p.screenshot({ path: `${shots}/${name}.png` })) : null);
const choose = (p, label) => p.click(`dialog.sheet[data-kind=mute] .action:has-text("${label}")`);

const alice = await user('Alice', true), bob = await user('Bob', false);
await bob.click('.empty .btn'); await bob.waitForSelector('.qr svg'); await bob.click('text=Copy link');
const link = await bob.evaluate(() => navigator.clipboard.readText());
await alice.click('.empty .btn'); await alice.click('.tab[data-tab=scan]'); await alice.fill('dialog.sheet input[type=url]', link);
await alice.click('dialog.sheet button[type=submit]');
await bob.waitForSelector('.head-name:has-text("Alice")');
const say = async (text) => { await bob.fill('.pane.chat > .composer textarea', text); await bob.click('.pane.chat > .composer .icon-btn.send'); };
const list = async () => { await alice.locator('.pane.chat .icon-btn[aria-label^="Back"]:visible').first().click(); await alice.waitForSelector('.pane.list', { state: 'visible' }); };
await list();

// Alerts off: a mute stays on the device.
await hold(alice, 'Bob');
await shot(alice, '01-hold-menu');
await alice.click('dialog.sheet .action:has-text("Mute…")');
await shot(alice, '02-how-long');
await choose(alice, 'Always');
await alice.waitForSelector('.contact:has-text("Bob") .mute-mark[aria-label="Muted"]');
await alice.waitForTimeout(500);
assert.equal(mutes().length, 0);
step('hold, Mute, Always: marked in the list; the relay is not told while alerts are off');

// Turning alerts on tells the relay which of Alice's tokens to keep silent; it is the one Bob sends with.
await alice.click('.bar .icon-btn[aria-label="Settings"]');
await alice.click('[data-set=notifications]');
await alice.locator('dialog.sheet label.toggle:has-text("closed") input').click();
let m = await untilMutes(1);
assert.equal(m.until, FOREVER);
assert.ok(sent.some((f) => f.t === 'grant' && f.tok === m.tok));
const bobTok = m.tok;
await alice.reload();
await alice.fill('#pass', 'device passphrase'); await alice.click('button[type=submit]'); await alice.waitForSelector('.shell');
step('alerts on: the relay is told to keep that sender silent');

await say('are you there?');
await alice.waitForSelector('.contact:has-text("Bob") .badge.quiet:has-text("1")');
await alice.waitForSelector('.contact:has-text("Bob") .mute-mark');
assert.equal(mutes().length, 1, 'told once, not again on every connection');
await shot(alice, '03-muted');
step('still muted after a reload; a new message counts quietly');

// Unmute from the details sheet, then mute for an hour there.
await alice.click('.contact:has-text("Bob")');
await alice.click('.pane.chat .icon-btn[aria-label="Contact details"]');
await alice.click('.mute-row button:has-text("Unmute")');
m = await untilMutes(2);
assert.deepEqual([m.tok, m.until], [bobTok, 0]);
await alice.click('.mute-row button:has-text("Mute…")');
const before = Date.now();
await choose(alice, '1 hour');
m = await untilMutes(3);
assert.ok(m.tok === bobTok && m.until >= before + 3600e3 && m.until < before + 3600e3 + 120e3 && m.until % 60e3 === 0);
await alice.waitForSelector('.mute-row:has-text("Muted until")');
await shot(alice, '04-details');
await alice.click('dialog.sheet .sheet-head .icon-btn[aria-label="Close"]');
await list();
step('unmute, then 1 hour, from the contact details');

// The hour passes.
await alice.clock.install({ time: Date.now() });
await alice.reload();
await alice.fill('#pass', 'device passphrase'); await alice.click('button[type=submit]'); await alice.waitForSelector('.contact:has-text("Bob") .mute-mark');
await alice.clock.fastForward(62 * 60e3);
await alice.waitForSelector('.contact:has-text("Bob") .mute-mark', { state: 'detached' });
step('the mark goes away when the hour is up');

// Groups: offered on the web, with what it can and cannot do; not offered in the apps.
await bob.locator('.pane.chat .icon-btn[aria-label^="Back"]:visible').first().click();
await bob.click('.bar .icon-btn[aria-label^="New chat"]');
await bob.click('dialog.sheet .action:has-text("New group")');
await bob.fill('dialog.sheet input[type=text]', 'Trip');
await bob.click('dialog.sheet label:has-text("Alice")');
await bob.click('dialog.sheet button[type=submit]');
await bob.waitForSelector('.pane.chat .head-name:has-text("Trip")');
await bob.click('.pane.chat .icon-btn[aria-label="Group details"]');
await bob.click('.mute-row button:has-text("Mute…")');
await bob.waitForSelector('dialog.sheet[data-kind=mute]:has-text("can still alert you")');
await choose(bob, '1 day');
await bob.waitForSelector('.mute-row:has-text("Muted until")');
await alice.waitForSelector('.contact:has-text("Trip")');
await hold(alice, 'Trip');
assert.equal(await alice.locator('dialog.sheet .action:has-text("Mute")').count(), 0);
await alice.click('dialog.sheet .action:has-text("Group details")');
await alice.waitForSelector('dialog.sheet:has-text("cannot be muted in the app")');
step('a group can be muted on the web only');

assert.deepEqual(problems, []);
await browser.close();
console.log('\nmute e2e passed');
