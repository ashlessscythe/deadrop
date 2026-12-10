// Shared notes in chats (docs/SHARED-NOTES.md): a list shared in a 1:1 chat, edited from both sides and on
// a linked device, deleted for everyone by its creator only; and a note shared in a group.
// Start the app first, then: NODE_PATH=$(npm root -g) node test/shared-notes.e2e.mjs [http://127.0.0.1:8791]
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
const toList = async (p) => { const back = p.locator('.pane.chat .bar .icon-btn.only-narrow'); if (await back.isVisible()) await back.click(); };
const openChat = async (p, name) => { await toList(p); await p.click(`.contact:has(.contact-name:has-text("${name}"))`); await p.waitForSelector(`.head-name:has-text("${name}")`); };
async function invite(p) {
  await toList(p);
  if (await p.locator('.empty .btn').count()) await p.click('.empty .btn');
  else { await p.click('button[aria-label="New chat, group, note or list"]'); await p.click('dialog.sheet >> text="Add a contact"'); }
  await p.waitForSelector('.qr svg'); await p.click('text=Copy link');
  const link = await p.evaluate(() => navigator.clipboard.readText());
  await p.click('dialog.sheet .sheet-head .icon-btn');
  return link;
}
async function pair(a, an, b, bn) {
  const link = await invite(a);
  await toList(b);
  if (await b.locator('.empty .btn').count()) await b.click('.empty .btn');
  else { await b.click('button[aria-label="New chat, group, note or list"]'); await b.click('dialog.sheet >> text="Add a contact"'); }
  await b.click('.tab[data-tab=scan]');
  await b.fill('dialog.sheet input[type=url]', link); await b.click('dialog.sheet button[type=submit]');
  await b.waitForSelector(`.head-name:has-text("${an}")`); await a.waitForSelector(`.head-name:has-text("${bn}")`);
}
const notesBtn = (p) => p.locator('.pane.chat > .bar .notes-btn');
const items = (p) => p.locator('.check-text').allTextContents();
const until = (p, fn, arg) => p.waitForFunction(fn, arg, { timeout: 30000 });

const A = 'alice passphrase', AB = 'alice laptop pass', C = 'carol passphrase', D = 'dave passphrase';
const a = await page(); await setup(a, 'Alice', A);
const c = await page(); await setup(c, 'Carol', C);
await pair(c, 'Carol', a, 'Alice');

// Alice links a second device first, so it gets the shared list too.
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
await b.fill('#ln-pass1', AB); await b.fill('#ln-pass2', AB);
await b.click('dialog.sheet button:has-text("Finish linking")');
await b.waitForSelector('.shell');
await a.click('dialog[data-kind="link-existing"] button:has-text("Done")');
await a.click('dialog.sheet .sheet-head .icon-btn').catch(() => {});
await openChat(b, 'Carol');
await b.waitForSelector('.pane.chat > .composer textarea:not([disabled])', { timeout: 30000 });
step('Alice has two devices');

// Alice shares a list with Carol from the chat header.
await openChat(a, 'Carol');
await notesBtn(a).click();
await a.click('dialog.sheet .action:has-text("New shared list")');
await a.waitForSelector('.note-edit .note-title-input');
await a.fill('.note-title-input', 'Camping');
await a.press('.note-title-input', 'Enter');
const add = a.locator('.add-item textarea');
for (const item of ['tent', 'stove']) { await add.fill(item); await add.press('Enter'); await a.waitForSelector(`.check-item:has-text("${item}")`); }
assert.match(await a.locator('.pane.chat > .bar .head-sub').innerText(), /Shared with Carol/);
step('Alice made a shared list in the chat with Carol');

// Carol sees it in the chat and can change it.
await openChat(c, 'Alice');
await c.waitForSelector('.sys:has-text("Alice added a shared list")', { timeout: 30000 });
await until(c, () => document.querySelector('.pane.chat > .bar .notes-btn .badge')?.textContent === '1');
await notesBtn(c).click();
await c.click('dialog.sheet .shared-note:has-text("Camping")');
await until(c, () => document.querySelectorAll('.check-text').length === 2);
assert.deepEqual(await items(c), ['tent', 'stove']);
await c.locator('.add-item textarea').fill('matches'); await c.locator('.add-item textarea').press('Enter');
await c.locator('.check-item', { hasText: 'tent' }).locator('input[type=checkbox]').check();
await c.fill('.pane.chat > .composer textarea', 'I can drive');
await c.click('.pane.chat > .composer .icon-btn.send');
await c.waitForSelector('.note-reply.me:has-text("I can drive")');
step('Carol opens it from the chat, ticks an item, adds one and replies');

await until(a, () => [...document.querySelectorAll('.check-text')].map((x) => x.textContent).join() === 'tent,stove,matches');
await a.waitForSelector('.check-item.done:has-text("tent")');
await a.waitForSelector('.note-reply.them:has-text("I can drive") .sender:has-text("Carol")');
step("Alice sees Carol's changes and reply, marked as Carol's");

// The linked device has it too, and its edits reach everyone.
await notesBtn(b).click();
await b.click('dialog.sheet .shared-note:has-text("Camping")', { timeout: 30000 });
await until(b, () => [...document.querySelectorAll('.check-text')].map((x) => x.textContent).join() === 'tent,stove,matches');
await b.locator('.add-item textarea').fill('lantern'); await b.locator('.add-item textarea').press('Enter');
await until(c, () => [...document.querySelectorAll('.check-text')].map((x) => x.textContent).join() === 'tent,stove,matches,lantern');
await until(a, () => [...document.querySelectorAll('.check-text')].map((x) => x.textContent).join() === 'tent,stove,matches,lantern');
step("Alice's linked device has the list and its edits reach Carol and Alice's phone");

// Carol pastes a picture into the thread box: it is kept with the shared list for everyone (N10).
await c.evaluate(() => {
  const dt = new DataTransfer();
  dt.items.add(new File(['map of the site'], 'site-map.txt', { type: 'text/plain' }));
  document.querySelector('.pane.chat > .composer textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
});
await c.waitForSelector('.note-file:has-text("site-map.txt") .file-act:has-text("Save")');
for (const p of [a, b]) await p.waitForSelector('.note-file:has-text("site-map.txt") .file-act:has-text("Save")', { timeout: 30000 });
const [dl] = await Promise.all([a.waitForEvent('download'), a.click('.note-file .file-act:has-text("Save")')]);
const got = []; for await (const ch of await dl.createReadStream()) got.push(ch);
assert.equal(Buffer.concat(got).toString(), 'map of the site');
step('a file pasted into a shared list reaches everyone in the chat and their linked devices');

// Carol did not make it: she can only remove it from her own devices.
await c.click('.pane.chat > .bar .icon-btn[aria-label="Note options"]');
const labels = await c.locator('dialog.sheet .action').allTextContents();
assert.ok(!labels.includes('Delete for everyone'));
assert.ok(labels.includes('Remove from my devices'));
assert.ok(labels.includes('Add a photo or file'));
await c.click('dialog.sheet .sheet-head .icon-btn');
// Alice deletes it for everyone.
await a.click('.pane.chat > .bar .icon-btn[aria-label="Note options"]');
await a.click('dialog.sheet .action:has-text("Delete for everyone")');
await a.click('dialog.sheet .btn.danger >> nth=-1');
await a.waitForSelector('.head-name:has-text("Carol")');
await c.waitForSelector('.head-name:has-text("Alice")', { timeout: 30000 });
await until(c, () => !document.querySelector('.pane.chat > .bar .notes-btn .badge'));
await until(b, () => !document.querySelector('.check-text'));
step('only the creator deletes it for everyone, and it goes from every device');

// A group: Alice, Carol and Dave. Dave is added later and gets the group's notes.
const d = await page(); await setup(d, 'Dave', D);
await pair(d, 'Dave', a, 'Alice');
await toList(a);
await a.click('button[aria-label="New chat, group, note or list"]');
await a.click('dialog.sheet >> text="New group"');
await a.fill('#group-name', 'Trip');
await a.locator('.pick:has-text("Carol") input').check();
await a.click('dialog.sheet button[type=submit]');
await a.waitForSelector('.head-name:has-text("Trip")');
await toList(c);
await c.click('.contact.group-row:has-text("Trip")', { timeout: 30000 });
await c.waitForSelector('.lockbar:not([hidden]) button:has-text("Join"), .pane.chat > .composer textarea:not([disabled])');
const join = c.locator('.lockbar button:has-text("Join")');
if (await join.isVisible()) { await join.click(); await c.waitForSelector('.pane.chat > .composer textarea:not([disabled])'); }
await notesBtn(c).click();
await c.click('dialog.sheet .action:has-text("New shared note")');
await c.waitForSelector('.note-edit');
await c.fill('.note-title-input', 'Plan');
await c.fill('.note-editor', 'Meet at *nine*');
await c.click('.note-edit button[type=submit]');
await c.waitForSelector('.note-body strong:has-text("nine")');
await toList(a); await a.click('.contact.group-row:has-text("Trip")');
await until(a, () => document.querySelector('.pane.chat > .bar .notes-btn .badge')?.textContent === '1');
await a.waitForSelector('.sys:has-text("Carol added a shared note")');
step('Carol shares a note in the group');

// Alice is the admin: she adds Dave, who gets the note, and she may delete it for everyone.
await a.click('.pane.chat > .bar .icon-btn[aria-label="Group details"]');
await a.click('dialog.sheet >> text="Add people"');
await a.locator('.pick:has-text("Dave") input').check();
await a.click('dialog.sheet >> text="Add to group"');
await a.waitForSelector('dialog.sheet h3:has-text("Members (3)")');
await a.click('dialog.sheet .sheet-head .icon-btn');
await toList(d);
await d.click('.contact.group-row:has-text("Trip")', { timeout: 30000 });
await until(d, () => document.querySelector('.pane.chat > .bar .notes-btn .badge')?.textContent === '1');
await notesBtn(d).click();
await d.click('dialog.sheet .shared-note:has-text("Plan")');
await d.waitForSelector('.note-body strong:has-text("nine")');
step('Dave, added later, gets the group note');

// In the group, Alice adds a file with +: Carol and Dave each get their own copy.
await notesBtn(a).click();
await a.click('dialog.sheet .shared-note:has-text("Plan")');
await a.waitForSelector('.note-body strong:has-text("nine")');
await a.setInputFiles('.pane.chat > .composer .attach input[type=file]', { name: 'route.txt', mimeType: 'text/plain', buffer: Buffer.from('north then east') });
await a.waitForSelector('.note-file:has-text("route.txt") .file-act:has-text("Save")');
for (const p of [c, d]) await p.waitForSelector('.note-file:has-text("route.txt") .file-act:has-text("Save")', { timeout: 30000 });
await a.click('.pane.chat > .bar .icon-btn >> nth=0');
await a.waitForSelector('.head-name:has-text("Trip")');
step('a file added to a group note reaches the others');

await notesBtn(a).click();
await a.click('dialog.sheet .shared-note:has-text("Plan")');
await a.click('.pane.chat > .bar .icon-btn[aria-label="Note options"]');
assert.ok((await a.locator('dialog.sheet .action').allTextContents()).includes('Delete for everyone'), 'the admin can delete it');
await a.click('dialog.sheet .sheet-head .icon-btn');
step('the group admin may delete it for everyone');

assert.deepEqual(problems, []);
await browser.close();
console.log('shared notes e2e passed');
