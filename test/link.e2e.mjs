// Linking a second device (docs/SYNC.md): the new device shows a link code, the existing device
// pastes it, both show the same 6 digits, and only after "They match" do the keys, notes and
// contacts arrive. Also: the free limit of 2 devices, and an invite link is not taken as a link code.
// Start the app first, then: NODE_PATH=$(npm root -g) node test/link.e2e.mjs [http://127.0.0.1:8791]
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const base = process.argv[2] || 'http://127.0.0.1:8791';
const browser = await chromium.launch();
const problems = [];
const step = (s) => console.log('ok  ' + s);
async function page() {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 780 }, permissions: ['clipboard-read', 'clipboard-write'] });
  const p = await ctx.newPage();
  p.on('pageerror', (e) => problems.push(e.message));
  p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|camera|getUserMedia|NotAllowed|NotFound/i.test(m.text())) problems.push(m.text()); });
  await p.goto(base + '/?app');
  return p;
}

// Alice sets up and keeps a note.
const a = await page();
await a.fill('#name', 'Alice'); await a.fill('#pass1', 'device passphrase'); await a.fill('#pass2', 'device passphrase');
await a.click('button[type=submit]');
await a.waitForSelector('.shell');
await a.click('.bar .icon-btn[aria-label^="New chat"]');
await a.click('dialog.sheet .action:has-text("New note")');
await a.fill('.note-title-input', 'Linked note');
await a.fill('.note-editor', 'carried across');
await a.click('.note-edit button[type=submit]');
await a.waitForSelector('.note-body');
await a.reload();
await a.fill('#pass', 'device passphrase'); await a.click('button[type=submit]'); await a.waitForSelector('.notes-row');
step('Alice set up with a note');

// Carol pairs with Alice before Alice links a second device.
const c = await page();
await c.fill('#name', 'Carol'); await c.fill('#pass1', 'carol passphrase'); await c.fill('#pass2', 'carol passphrase');
await c.click('button[type=submit]'); await c.waitForSelector('.shell');
await c.click('.empty .btn');
await c.waitForSelector('.qr svg');
await c.click('text=Copy link');
const invite = await c.evaluate(() => navigator.clipboard.readText());
await a.click('.bar .icon-btn[aria-label^="New chat"]');
await a.click('dialog.sheet .action:has-text("Add a contact")');
await a.click('.tab[data-tab=scan]');
await a.fill('dialog.sheet input[type=url]', invite);
await a.click('dialog.sheet button[type=submit]');
await a.waitForSelector('.head-name:has-text("Carol")');
await c.waitForSelector('.head-name:has-text("Alice")');
await a.fill('.composer textarea', 'hello carol'); await a.click('.icon-btn.send');
await c.waitForSelector('.msg:has-text("hello carol")');
await a.reload();
await a.fill('#pass', 'device passphrase'); await a.click('button[type=submit]'); await a.waitForSelector('.shell');
step('Alice and Carol paired');

// The new device shows a link code.
const b = await page();
await b.click('[data-link="new"]');
const linkText = await b.getAttribute('dialog.sheet [data-link-text]', 'data-link-text', { timeout: 15000 });
assert.match(linkText, /\/#l=[A-Za-z0-9_-]+$/);
step('new device shows a link code');

// An invite link is refused as a link code.
await a.click('.bar .icon-btn[aria-label="Settings"]');
await a.click('[data-set=devices]');
await a.click('[data-link="existing"]');
await a.fill('dialog[data-kind="link-existing"] input[type=url]', base + '/#i=AQ');
await a.click('dialog[data-kind="link-existing"] button[type=submit]');
await a.waitForSelector('dialog[data-kind="link-existing"] [role=status]:has-text("not a link code")');
step('an invite link is not a link code');

// The existing device uses the code; both show the same 6 digits.
await a.fill('dialog[data-kind="link-existing"] input[type=url]', linkText);
await a.click('dialog[data-kind="link-existing"] button[type=submit]');
const codeA = await a.getAttribute('dialog[data-kind="link-existing"] [data-link-code]', 'data-link-code', { timeout: 15000 });
const codeB = await b.getAttribute('dialog.sheet [data-link-code]', 'data-link-code', { timeout: 15000 });
assert.match(codeA, /^\d{6}$/);
assert.equal(codeA, codeB);
step('both devices show the same code: ' + codeA);

// Nothing arrives before "They match".
await b.waitForTimeout(1500);
assert.equal(await b.locator('dialog.sheet form').count(), 0);
await a.click('dialog[data-kind="link-existing"] button:has-text("They match")');
await a.waitForSelector('dialog[data-kind="link-existing"] [role=status]:has-text("Sent")');
await b.waitForSelector('dialog.sheet form:has-text("Finish linking")', { timeout: 30000 });
step('transfer only after "They match"');

await b.fill('dialog.sheet input[aria-label="Name for this device"]', 'Test Mac');
await b.fill('#ln-pass1', 'other passphrase'); await b.fill('#ln-pass2', 'other passphrase');
await b.click('dialog.sheet button:has-text("Finish linking")');
await b.waitForSelector('.shell');
await b.waitForSelector('.notes-row');
await b.click('.notes-row');
await b.waitForSelector('.notes-list .contact:has-text("Linked note")');
step('new device has the note, under its own passphrase');

// Carol's app understands linked devices, so the new device is introduced to her and can chat at once.
await b.reload();
await b.fill('#pass', 'other passphrase'); await b.click('button[type=submit]'); await b.waitForSelector('.shell');
await b.click('.contact:has-text("Carol")');
await b.waitForSelector('.composer textarea', { timeout: 30000 });
await b.waitForSelector('.msg:has-text("hello carol")');
await b.fill('.composer textarea', 'from the mac'); await b.click('.icon-btn.send');
await c.waitForSelector('.msg:has-text("from the mac")', { timeout: 30000 });
step('new device introduced to Carol; its message reaches her');
await c.fill('.composer textarea', 'hi both'); await c.click('.icon-btn.send');
await b.waitForSelector('.msg:has-text("hi both")', { timeout: 30000 });
step('Carol\'s message reaches the new device');

// The existing device learns the new device's name.
await a.click('dialog[data-kind="link-existing"] button:has-text("Done")');
await a.waitForSelector('dialog.sheet .device:has-text("Test Mac")', { timeout: 15000 });
assert.equal(await a.locator('dialog.sheet .device').count(), 2);
step('existing device lists "Test Mac"');

// A reload on the new device asks for its own passphrase.
await b.reload();
await b.fill('#pass', 'other passphrase'); await b.click('button[type=submit]'); await b.waitForSelector('.shell');
step('new device unlocks with its own passphrase');

// Free allows 2 devices: a third link is not offered.
await a.click('[data-link="existing"]');
await a.waitForTimeout(500);
assert.equal(await a.locator('dialog[data-kind="link-existing"]').count(), 0);
step('free limit: no third device');

// Carol's message also reached the device Alice had all along.
await a.reload();
await a.fill('#pass', 'device passphrase'); await a.click('button[type=submit]'); await a.waitForSelector('.shell');
await a.click('.contact:has-text("Carol")');
await a.waitForSelector('.msg:has-text("hi both")', { timeout: 30000 });
step('Carol\'s message reaches both of Alice\'s devices');

// Own-device sync: what one device sends shows on the other as ours.
await a.waitForSelector('.msg.me:has-text("from the mac")', { timeout: 30000 });
await a.fill('.composer textarea', 'from the phone'); await a.click('.icon-btn.send');
await b.click('.contact:has-text("Carol")');
await b.waitForSelector('.msg.me:has-text("from the phone")', { timeout: 30000 });
await c.waitForSelector('.msg:has-text("from the phone")', { timeout: 30000 });
step('sent messages show on both of Alice\'s devices');

// A chat muted on one device is muted on the other, and unmuted the same way.
await a.click('.pane.chat .icon-btn[aria-label="Contact details"]');
await a.click('.mute-row button:has-text("Mute…")');
await a.click('dialog.sheet[data-kind=mute] .action:has-text("Always")');
await b.waitForSelector('.contact:has-text("Carol") .mute-mark', { state: 'attached', timeout: 30000 });
await a.click('.mute-row button:has-text("Unmute")');
await b.waitForSelector('.contact:has-text("Carol") .mute-mark', { state: 'detached', timeout: 30000 });
await a.click('dialog.sheet .sheet-head .icon-btn[aria-label="Close"]');
step('muting syncs to the other device');

// A note made on one device appears on the other.
await a.click('.pane.chat > .bar .icon-btn[aria-label^="Back"]').catch(() => {});
await a.click('.bar .icon-btn[aria-label^="New chat"]');
await a.click('dialog.sheet .action:has-text("New encrypted list")');
await a.fill('.note-title-input', 'Synced list');
await a.press('.note-title-input', 'Enter');
await a.waitForSelector('.add-item textarea');
await b.reload();
await b.fill('#pass', 'other passphrase'); await b.click('button[type=submit]'); await b.waitForSelector('.shell');
await b.click('.notes-row');
await b.waitForSelector('.notes-list .contact:has-text("Synced list")', { timeout: 30000 });
step('a new list shows on the other device');

// A contact paired on the new device reaches Alice's first device too.
const d = await page();
await d.fill('#name', 'Dave'); await d.fill('#pass1', 'dave passphrase'); await d.fill('#pass2', 'dave passphrase');
await d.click('button[type=submit]'); await d.waitForSelector('.shell');
await d.click('.empty .btn');
await d.waitForSelector('.qr svg');
await d.click('text=Copy link');
const daveInvite = await d.evaluate(() => navigator.clipboard.readText());
await b.reload();
await b.fill('#pass', 'other passphrase'); await b.click('button[type=submit]'); await b.waitForSelector('.shell');
await b.click('.bar .icon-btn[aria-label^="New chat"]');
await b.click('dialog.sheet .action:has-text("Add a contact")');
await b.click('.tab[data-tab=scan]');
await b.fill('dialog.sheet input[type=url]', daveInvite);
await b.click('dialog.sheet button[type=submit]');
await d.waitForSelector('.head-name:has-text("Alice")');
await a.reload();
await a.fill('#pass', 'device passphrase'); await a.click('button[type=submit]'); await a.waitForSelector('.shell');
await a.click('.contact:has-text("Dave")', { timeout: 30000 });
await a.waitForSelector('.composer textarea', { timeout: 30000 });
await d.fill('.composer textarea', 'hello alices'); await d.click('.icon-btn.send');
await a.waitForSelector('.msg:has-text("hello alices")', { timeout: 30000 });
step('a contact paired on the new device reaches the first device too');

// Pinning a chat on one device pins it on the other (docs/SYNC.md, O9), and unpinning comes back.
for (const p of [a, b]) await p.click('.pane.chat > .bar .icon-btn[aria-label^="Back"]', { timeout: 3000 }).catch(() => {});
await a.click('.contacts .contact:has-text("Carol")', { button: 'right' });
await a.click('dialog.sheet[data-kind=chat-menu] .action:has-text("Pin to top")');
await a.waitForSelector('.contacts .contact.pinned:has-text("Carol")');
assert.match(await a.locator('.contacts .contact[data-cid]').first().innerText(), /Carol/, 'the pinned chat is first');
await b.waitForSelector('.contacts .contact.pinned:has-text("Carol")', { timeout: 30000 });
assert.match(await b.locator('.contacts .contact[data-cid]').first().innerText(), /Carol/);
await b.click('.contacts .contact:has-text("Carol")', { button: 'right' });
await b.click('dialog.sheet[data-kind=chat-menu] .action:has-text("Unpin")');
await a.waitForSelector('.contacts .contact.pinned', { state: 'detached', timeout: 30000 });
step('a pin and an unpin reach the other device');

// Removing the new device: it erases itself, and contacts keep reaching the first device.
await a.click('.bar .icon-btn[aria-label="Settings"]').catch(async () => {
  await a.click('.pane.chat > .bar .icon-btn[aria-label^="Back"]'); await a.click('.bar .icon-btn[aria-label="Settings"]');
});
await a.click('[data-set=devices]');
await a.click('dialog.sheet .device:has-text("Test Mac") [data-remove]');
await a.click('dialog.sheet[aria-label="Remove Test Mac?"] .btn.danger');
await a.waitForSelector('dialog.sheet .device:has-text("Test Mac")', { state: 'detached', timeout: 15000 });
await b.waitForSelector('#name', { timeout: 30000 });
step('removed device erased itself');
await a.reload();
await a.fill('#pass', 'device passphrase'); await a.click('button[type=submit]'); await a.waitForSelector('.shell');
await a.click('.contact:has-text("Dave")');
await d.fill('.composer textarea', 'still there?'); await d.click('.icon-btn.send');
await a.waitForSelector('.msg:has-text("still there?")', { timeout: 30000 });
await a.fill('.composer textarea', 'yes'); await a.click('.icon-btn.send');
await d.waitForSelector('.msg:has-text("yes")', { timeout: 30000 });
step('Dave, who paired with the removed device, still reaches the first one');

assert.deepEqual(problems, []);
await browser.close();
console.log('\nlink e2e passed');
