// Private notes and encrypted lists in one browser: the + menu, a note with formatting and a thread,
// a checklist, and everything still there (and unreadable at rest) after a reload.
// Start the app first, then: NODE_PATH=$(npm root -g) node test/notes.e2e.mjs [http://127.0.0.1:8791]
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const base = process.argv[2] || 'http://127.0.0.1:8791';
const browser = await chromium.launch();
const problems = [];
const step = (s) => console.log('ok  ' + s);
const ctx = await browser.newContext({ viewport: { width: 390, height: 780 }, permissions: ['clipboard-read', 'clipboard-write'], acceptDownloads: true });
const p = await ctx.newPage();
p.on('pageerror', (e) => problems.push(e.message));
p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problems.push(m.text()); });
await p.goto(base + '/?app');
await p.fill('#name', 'Alice'); await p.fill('#pass1', 'device passphrase'); await p.fill('#pass2', 'device passphrase');
await p.click('button[type=submit]');
await p.waitForSelector('.shell');

// The Notes & lists row is there from the start, with an empty line; later it counts, never shows titles.
assert.equal(await p.locator('.notes-row .contact-preview').innerText(), 'Empty. Drop your first note here.');

// The top + offers contacts, groups (once there is someone), notes and lists.
await p.click('.bar .icon-btn[aria-label^="New chat"]');
const labels = await p.locator('dialog.sheet .action').allTextContents();
assert.deepEqual(labels, ['Add a contact', 'New note', 'New encrypted list']);
await p.click('dialog.sheet .action:has-text("New note")');
await p.waitForSelector('.note-edit');
step('+ menu: New note');

await p.fill('.note-title-input', 'Trip ideas');
await p.fill('.note-editor', 'Go to the *coast*\n- tent\n- _stove_');
await p.click('.note-edit button[type=submit]');
await p.waitForSelector('.note-body');
assert.equal(await p.locator('.note-body strong').textContent(), 'coast');
assert.deepEqual(await p.locator('.note-body li').allTextContents(), ['tent', 'stove']);
assert.equal(await p.locator('.note-title').textContent(), 'Trip ideas');
step('note saved and shown formatted');

// Thread under the note.
await p.fill('.pane.chat > .composer textarea', 'booked the *campsite*');
await p.click('.pane.chat > .composer .icon-btn.send');
await p.waitForSelector('.note-reply strong:has-text("campsite")');
step('thread reply under the note');

// Back to the index, then a list.
await p.click('.pane.chat > .bar .icon-btn[aria-label="Back to notes"]');
await p.waitForSelector('.notes-list');
await p.click('.pane.chat > .bar .icon-btn[aria-label="New note, list or folder"]');
await p.click('dialog.sheet .action:has-text("New encrypted list")');
await p.waitForSelector('.note-edit .note-title-input');
await p.fill('.note-title-input', 'Groceries');
await p.press('.note-title-input', 'Enter');
const add = p.locator('.add-item textarea');
for (const item of ['milk', 'eggs', 'bread']) { await add.fill(item); await add.press('Enter'); await p.waitForSelector(`.check-item:has-text("${item}")`); }
assert.deepEqual(await p.locator('.check-text').allTextContents(), ['milk', 'eggs', 'bread']);
await p.locator('.check-item', { hasText: 'bread' }).locator('.move[aria-label="Move up"]').click();
await p.waitForFunction(() => [...document.querySelectorAll('.check-text')].map((x) => x.textContent).join() === 'milk,bread,eggs');
await p.locator('.check-item', { hasText: 'milk' }).locator('input[type=checkbox]').check();
await p.waitForSelector('.check-item.done:has-text("milk")');
await p.click('.clear-done');
await p.waitForFunction(() => [...document.querySelectorAll('.check-text')].map((x) => x.textContent).join() === 'bread,eggs');
step('list: add, reorder, tick, clear done');

// The chat list shows a Notes & lists row; a reload keeps everything, and nothing is stored in the clear.
await p.click('.pane.chat > .bar .icon-btn[aria-label="Back to notes"]');
assert.deepEqual(await p.locator('.notes-list .contact-name').allTextContents(), ['Groceries', 'Trip ideas']);
await p.reload();
await p.fill('#pass', 'device passphrase'); await p.click('button[type=submit]'); await p.waitForSelector('.shell');
await p.waitForSelector('.notes-row');
const raw = await p.evaluate(async () => {
  const db = await new Promise((r) => { const q = indexedDB.open('deadrop'); q.onsuccess = () => r(q.result); });
  const all = await new Promise((r) => { const q = db.transaction('kv').objectStore('kv').getAll(); q.onsuccess = () => r(q.result); });
  return all.map((v) => new TextDecoder('latin1').decode(v instanceof Uint8Array ? v : new Uint8Array(v.buffer || v))).join('|');
});
for (const secret of ['Trip ideas', 'campsite', 'Groceries', 'bread']) assert.ok(!raw.includes(secret), `${secret} is readable at rest`);
await p.click('.notes-row');
await p.click('.notes-list .contact:has-text("Trip ideas")');
await p.waitForSelector('.note-reply:has-text("campsite")');
step('kept after reload, encrypted at rest');

// A file kept with the note: added from the + in the thread composer, saved back intact.
await p.setInputFiles('.pane.chat > .composer .attach input[type=file]', { name: 'packing.txt', mimeType: 'text/plain', buffer: Buffer.from('tent, stove, rope') });
await p.waitForSelector('.note-file:has-text("packing.txt")');
const [dl] = await Promise.all([p.waitForEvent('download'), p.click('.note-file .file-act:has-text("Save")')]);
const got = []; for await (const c of await dl.createReadStream()) got.push(c);
assert.equal(Buffer.concat(got).toString(), 'tent, stove, rope');
const fileRaw = await p.evaluate(async () => {
  const db = await new Promise((r) => { const q = indexedDB.open('deadrop'); q.onsuccess = () => r(q.result); });
  const keys = await new Promise((r) => { const q = db.transaction('files').objectStore('files').getAllKeys(); q.onsuccess = () => r(q.result); });
  const vals = await new Promise((r) => { const q = db.transaction('files').objectStore('files').getAll(); q.onsuccess = () => r(q.result); });
  return { keys, text: vals.map((v) => new TextDecoder('latin1').decode(v)).join('') };
});
assert.ok(fileRaw.keys.length && fileRaw.keys.every((k) => k.startsWith('note:')));
assert.ok(!fileRaw.text.includes('tent, stove'), 'file is encrypted at rest');
step('file kept with a note, encrypted, saved back intact');

// Pasting a picture into the thread box (or the note's text) keeps it with the note; text pastes as usual.
async function pasteFile(sel, name, type, text) {
  await p.evaluate(([sel, name, type, text]) => {
    const dt = new DataTransfer();
    dt.items.add(new File([text], name, { type }));
    document.querySelector(sel).dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, [sel, name, type, text]);
}
await pasteFile('.pane.chat > .composer textarea', 'pasted.txt', 'text/plain', 'from the clipboard');
await p.waitForSelector('.note-file:has-text("pasted.txt")');
assert.equal(await p.inputValue('.pane.chat > .composer textarea'), '');
await p.click('.pane.chat > .bar .icon-btn[aria-label="Note options"]');
await p.click('dialog.sheet .action:has-text("Edit")');
await p.waitForSelector('.note-editor');
await pasteFile('.note-editor', 'in-body.txt', 'text/plain', 'pasted in the text');
await p.waitForSelector('.note-file:has-text("in-body.txt")');
await p.click('.note-edit button[type=submit]');
await p.waitForSelector('.note-body');
step('paste a file into the thread box and into the note text');

// A timer from the options menu.
await p.click('.pane.chat > .bar .icon-btn[aria-label="Note options"]');
await p.click('dialog.sheet .action:has-text("Disappear after")');
await p.click('dialog.sheet .action:has-text("1 day")');
await p.waitForSelector('.pane.chat > .bar .head-sub:has-text("Disappears in")');
step('disappearing timer set');

// Tapping empty space puts the keyboard away; tapping the header does not.
await p.focus('.pane.chat > .composer textarea');
await p.click('.note-page', { position: { x: 30, y: 600 } });
assert.equal(await p.evaluate(() => document.activeElement?.tagName), 'BODY');
step('tap on empty space hides the keyboard');

// Delete from the options menu.
await p.click('.pane.chat > .bar .icon-btn[aria-label="Note options"]');
await p.click('dialog.sheet .action:has-text("Delete note")');
await p.click('dialog.sheet .btn.danger');
await p.waitForSelector('.notes-list');
assert.deepEqual(await p.locator('.notes-list .contact-name').allTextContents(), ['Groceries']);
step('delete');

assert.equal(await p.evaluate(async () => {
  const db = await new Promise((r) => { const q = indexedDB.open('deadrop'); q.onsuccess = () => r(q.result); });
  return new Promise((r) => { const q = db.transaction('files').objectStore('files').count(); q.onsuccess = () => r(q.result); });
}), 0, 'deleting the note deleted its file');

// Morphing preview text: a Settings switch; previews keep their real text for screen readers.
await p.click('.pane.chat > .bar .icon-btn[aria-label="Back to chats"]').catch(() => {});
await p.click('.bar .icon-btn[aria-label="Settings"]');
await p.click('[data-set=appearance]');
await p.locator('label.toggle:has-text("Morphing preview text") input').check();
await p.click('dialog.sheet .sheet-head .icon-btn');
await p.waitForSelector('.notes-row .contact-preview .morph-real');
assert.equal(await p.locator('.notes-row .contact-preview .morph-real').textContent(), '1 list');
await p.waitForFunction(() => document.querySelector('.notes-row .morph-glyphs')?.textContent === '1 list');
step('matrix preview text');

await browser.close();
assert.deepEqual(problems, []);
console.log('notes e2e passed');
