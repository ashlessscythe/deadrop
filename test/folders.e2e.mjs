// Folders for notes (1.5) in one browser: make a folder, drag a note onto it with a mouse, hold to select on a
// phone, carry several selected notes at once, move with the sheet, and delete a folder keeping its notes.
// Start the app first, then: NODE_PATH=$(npm root -g) node test/folders.e2e.mjs [http://127.0.0.1:8791] [screenshot dir]
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const base = process.argv[2] || 'http://127.0.0.1:8791';
const shots = process.argv[3] || '';
const browser = await chromium.launch();
const problems = [];
const step = (s) => console.log('ok  ' + s);
const ctx = await browser.newContext({ viewport: { width: 390, height: 780 }, hasTouch: true, deviceScaleFactor: shots ? 3 : 1 });
const p = await ctx.newPage();
p.on('pageerror', (e) => problems.push(e.message));
p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problems.push(m.text()); });
const cdp = await ctx.newCDPSession(p);
const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
const center = async (sel) => { const b = await p.locator(sel).first().boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2]; };
const titles = () => p.locator('.notes-list .note-item .contact-name .clip').allTextContents();
const shot = async (name) => { if (shots) await p.screenshot({ path: `${shots}/${name}.png` }); };

await p.goto(base + '/?app');
await p.fill('#name', 'Alice'); await p.fill('#pass1', 'device passphrase'); await p.fill('#pass2', 'device passphrase');
await p.click('button[type=submit]');
await p.waitForSelector('.shell');

// Three notes, made from the notes index.
await p.click('.notes-row');
for (const t of ['Groceries', 'Trip ideas', 'Gift list']) {
  await p.click('.pane.chat > .bar .icon-btn[aria-label="New note, list or folder"]');
  await p.click('dialog.sheet .action:has-text("New note")');
  await p.fill('.note-title-input', t);
  await p.click('.note-edit button[type=submit]');
  await p.click('.pane.chat > .bar .icon-btn[aria-label="Back to notes"]');
  await p.waitForSelector('.notes-list');
}
// Holding a row must never select its text (the iPhone selected across rows before).
assert.equal(await p.locator('.notes-list .note-item .contact').first().evaluate((el) => getComputedStyle(el).webkitUserSelect || getComputedStyle(el).userSelect), 'none');
step('notes rows cannot be text-selected');

// A folder from the + menu.
await p.click('.pane.chat > .bar .icon-btn[aria-label="New note, list or folder"]');
await p.click('dialog.sheet .action:has-text("New folder")');
await p.fill('dialog.sheet input[aria-label="Folder name"]', 'Personal');
await p.click('dialog.sheet button[type=submit]');
await p.waitForSelector('.folder-row:has-text("Personal")');
assert.equal(await p.locator('.folder-row .contact-preview').innerText(), 'Empty folder');
step('new folder');

// Mouse: press on a note and drag it onto the folder.
{
  const [x, y] = await center('.note-item:has-text("Groceries")');
  const [fx, fy] = await center('.folder-row:has-text("Personal")');
  await p.mouse.move(x, y); await p.mouse.down();
  await p.mouse.move(x + 10, y + 5, { steps: 3 });
  await p.mouse.move(fx, fy, { steps: 8 });
  assert.equal(await p.locator('.folder-row.drop-over').count(), 1);
  await p.mouse.up();
  await p.waitForFunction(() => document.querySelector('.folder-row .contact-preview')?.textContent === '1 note');
  assert.deepEqual(await titles(), ['Gift list', 'Trip ideas']);
}
step('mouse drag onto a folder');

// Touch: hold a note to start selecting, tap another, then hold and carry both onto the folder.
{
  const [x, y] = await center('.note-item:has-text("Trip ideas")');
  await touch('touchStart', x, y); await p.waitForTimeout(550); await touch('touchEnd');
  await p.waitForSelector('.note-item.selected:has-text("Trip ideas")');
  assert.equal(await p.locator('.pane.chat > .bar .head-name').innerText(), '1 selected');
  await p.locator('.note-item:has-text("Gift list") .contact').tap();
  await p.waitForSelector('.note-item.selected:has-text("Gift list")');
  await shot('01-selecting');
  const [gx, gy] = await center('.note-item:has-text("Gift list")');
  const [fx, fy] = await center('.folder-row:has-text("Personal")');
  await touch('touchStart', gx, gy); await p.waitForTimeout(550);
  for (let i = 1; i <= 10; i++) await touch('touchMove', gx + ((fx - gx) * i) / 10, gy + ((fy - gy) * i) / 10);
  assert.equal(await p.locator('.drag-ghost .drag-count').innerText(), '2');
  assert.equal(await p.locator('.folder-row.drop-over').count(), 1);
  await shot('02-multi-drag');
  await touch('touchEnd');
  await p.waitForFunction(() => document.querySelector('.folder-row .contact-preview')?.textContent === '3 notes');
  assert.equal(await p.locator('.note-item').count(), 0);
  assert.equal(await p.locator('.select-bar').count(), 0, 'selecting ends after a drop');
}
step('hold to select, multi-select, multi-drag');

// A long list: carrying a note from the bottom up to the top edge scrolls the list up to the folder.
{
  for (let i = 1; i <= 12; i++) {
    await p.click('.pane.chat > .bar .icon-btn[aria-label="New note, list or folder"]');
    await p.click('dialog.sheet .action:has-text("New note")');
    await p.fill('.note-title-input', `Filler ${i}`);
    await p.click('.note-edit button[type=submit]');
    await p.click('.pane.chat > .bar .icon-btn[aria-label="Back to notes"]');
    await p.waitForSelector('.notes-list');
  }
  const page = p.locator('.note-page.notes-index');
  await page.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  const last = p.locator('.note-item').last();
  const lastTitle = await last.locator('.contact-name .clip').innerText();
  const b = await last.boundingBox();
  const [x, y] = [b.x + b.width / 2, b.y + b.height / 2];
  const barBottom = await p.locator('.pane.chat > .bar').evaluate((el) => el.getBoundingClientRect().bottom);
  await touch('touchStart', x, y); await p.waitForTimeout(550);
  for (let i = 1; i <= 10; i++) await touch('touchMove', x, y + ((barBottom + 15 - y) * i) / 10);
  await p.waitForFunction(() => document.querySelector('.note-page.notes-index').scrollTop === 0, null, { timeout: 5000 });
  await p.waitForSelector('.folder-row.drop-over');
  await touch('touchEnd');
  await p.waitForFunction(() => document.querySelector('.folder-row .contact-preview')?.textContent === '4 notes');
  const named = () => p.locator('.note-item').filter({ has: p.locator('.contact-name .clip', { hasText: new RegExp(`^${lastTitle}$`) }) });
  assert.equal(await named().count(), 0);
  // Put it back out so the rest of the test sees three notes in the folder.
  await p.click('.folder-row:has-text("Personal")');
  await named().locator('.contact').click({ modifiers: ['Control'] });
  await p.click('.select-bar .btn:has-text("Move")');
  await p.click('dialog.sheet .move-to .action:has-text("Notes & lists")');
  await p.click('.pane.chat > .bar .icon-btn[aria-label="Back to notes & lists"]');
  await p.waitForSelector('.folder-row:has-text("3 notes")');
}
step('dragging near the top scrolls the list up');

// Inside the folder: select one, move it out with the sheet.
await p.click('.folder-row:has-text("Personal")');
await p.waitForSelector('.pane.chat > .bar .head-name:has-text("Personal")');
assert.deepEqual((await titles()).sort(), ['Gift list', 'Groceries', 'Trip ideas']);
await shot('03-folder');
await p.click('.pane.chat > .bar .icon-btn[aria-label="Folder options"]');
await p.click('dialog.sheet .action:has-text("Select notes")');
await p.locator('.note-item:has-text("Groceries") .contact').click();
await p.click('.select-bar .btn:has-text("Move")');
await p.click('dialog.sheet .move-to .action:has-text("Notes & lists")');
await p.waitForFunction(() => document.querySelectorAll('.note-item').length === 2);
step('move out with the Move sheet');

// Opening a note in a folder and going back returns to that folder.
await p.click('.note-item:has-text("Gift list") .contact');
await p.waitForSelector('.note-title:has-text("Gift list")');
await p.click('.pane.chat > .bar .icon-btn[aria-label="Back to notes"]');
await p.waitForSelector('.pane.chat > .bar .head-name:has-text("Personal")');
step('back from a note returns to its folder');

// Rename, then delete the folder keeping its notes.
await p.click('.pane.chat > .bar .icon-btn[aria-label="Folder options"]');
await p.click('dialog.sheet .action:has-text("Rename folder")');
await p.fill('dialog.sheet input[aria-label="Folder name"]', 'Home');
await p.click('dialog.sheet button[type=submit]');
await p.waitForSelector('.pane.chat > .bar .head-name:has-text("Home")');
// Reload keeps folders and where each note is.
await p.reload();
await p.fill('#pass', 'device passphrase'); await p.click('button[type=submit]'); await p.waitForSelector('.shell');
await p.click('.notes-row');
await p.waitForSelector('.folder-row:has-text("Home")');
assert.deepEqual((await titles()).filter((t) => !t.startsWith('Filler')), ['Groceries']);
await p.click('.folder-row:has-text("Home")');
await p.click('.pane.chat > .bar .icon-btn[aria-label="Folder options"]');
await p.click('dialog.sheet .action:has-text("Delete folder")');
await p.click('dialog.sheet .action:has-text("keep its notes")');
await p.waitForFunction(() => !document.querySelector('.folder-row') && document.querySelectorAll('.note-item').length === 15);
step('rename, reload, delete folder keeping notes');

assert.deepEqual(problems, []);
await browser.close();
console.log('folders e2e passed');
