// Two real browsers talking through a local relay.
// Start the app first (npx wrangler dev --port 8791), then: node test/e2e.test.mjs [http://127.0.0.1:8791]
// Needs Playwright with Chromium available to `require('playwright')`.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const base = process.argv[2] || 'http://127.0.0.1:8791';
const browser = await chromium.launch();
const problems = [];

async function user(name, pass) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 780 }, permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problems.push(`${name}: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`${name}: ${e.message}`));
  await page.goto(base);   // a first visit to the site root shows the welcome page first
  await page.waitForSelector('.welcome');
  for (const href of ['/about/', '/privacy/', '/support/']) assert.equal(await page.locator(`.welcome a[href="${href}"]`).count(), 1, `welcome links ${href}`);
  await page.click('text=Open Deadrop in this browser');
  await page.fill('#name', name);
  await page.fill('#pass1', pass);
  await page.fill('#pass2', pass);
  await page.click('button[type=submit]');
  await page.waitForSelector('.shell');
  return { ctx, page, name, pass };
}
const send = async (u, text) => {   // the thread panel, when open, has the composer that counts
  const at = (await u.page.locator('.thread-layer:not(.closing) .thread-panel').count()) ? '.thread-layer:not(.closing) .thread-panel ' : '';
  await u.page.fill(at + '.composer textarea', text);
  await u.page.click(at + '.icon-btn.send');
};
const bubble = (u, text) => u.page.locator('.msg', { hasText: text }).first();
const action = async (u, text, label) => { await bubble(u, text).locator('.bubble').click(); await u.page.click(`dialog.sheet >> text="${label}"`); };
const unlock = async (u) => { await u.page.fill('#pass', u.pass); await u.page.click('button[type=submit]'); await u.page.waitForSelector('.shell'); };
const step = (s) => console.log('ok  ' + s);

const alice = await user('Alice', 'correct horse battery staple');
const bob = await user('Bob', 'another long passphrase');

// --- pairing ---
await alice.page.click('.empty .btn');
await alice.page.waitForSelector('.qr svg');
await alice.page.click('text=Copy link');
const link = await alice.page.evaluate(() => navigator.clipboard.readText());
assert.match(link, /#i=[A-Za-z0-9_-]{87}$/);
{ // An invite link opened by someone new skips the welcome page and goes straight to setup, as it always has.
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  await p.goto(link);
  await p.waitForSelector('#name');
  assert.equal(await p.locator('.welcome').count(), 0, 'invite links skip the welcome page');
  await ctx.close();
}
await bob.page.click('.empty .btn');
await bob.page.click('.tab[data-tab=scan]');
await bob.page.fill('input[type=url]', link);
await bob.page.click('dialog.sheet button[type=submit]');
await bob.page.waitForSelector('.composer');
await alice.page.waitForSelector('.composer');
await bob.page.waitForSelector('.head-name:has-text("Alice")');
await alice.page.waitForSelector('.head-name:has-text("Bob")');
assert.equal(await alice.page.locator('dialog.sheet').count(), 0, 'add sheet closes once connected');
step('pairing by invite link, names exchanged');

// The same invite cannot be used twice.
const eve = await user('Eve', 'eve eve eve eve eve');
await eve.page.click('.empty .btn');
await eve.page.click('.tab[data-tab=scan]');
await eve.page.fill('input[type=url]', link);
await eve.page.click('dialog.sheet button[type=submit]');
await eve.page.waitForSelector('dialog.sheet .error:has-text("already used")');
await eve.ctx.close();
step('a used invite is refused');

// --- safety numbers match on both sides ---
const safety = async (u) => {
  await u.page.click('.head-id');
  const digits = await u.page.locator('.safety').innerText();
  await u.page.click('dialog.sheet .sheet-head .icon-btn');
  return digits.replace(/\s+/g, '');
};
const sa = await safety(alice), sb = await safety(bob);
assert.equal(sa.length, 60);
assert.equal(sa, sb);
step('safety numbers match');

// --- messages, receipts ---
await send(bob, 'hello Alice');
await bubble(alice, 'hello Alice').waitFor();
await send(alice, 'hi Bob <b>not html</b>');
await bubble(bob, 'hi Bob <b>not html</b>').waitFor();
assert.equal(await bob.page.locator('.msg b').count(), 0, 'message text is never parsed as HTML');
await alice.page.waitForSelector('.msg.me .ticks.read');
step('messages both ways, read receipt');

// --- thread ---
await action(alice, 'hello Alice', 'Reply in thread');
await alice.page.waitForSelector('.banner:not([hidden]) .reply-to:has-text("hello Alice")');
await send(alice, 'threaded reply');
await alice.page.waitForSelector('.head-name:has-text("Thread")');   // sending starts the thread and opens it
await bob.page.waitForSelector('.thread-link:has-text("1 reply")');
assert.equal(await bob.page.locator('.msg', { hasText: 'threaded reply' }).count(), 0, 'thread replies stay out of the main chat');
await bob.page.waitForSelector('.thread-badge:has-text("1")');
await bob.page.click('.thread-link');
assert.equal(await bob.page.locator('.thread-layer:not(.closing) .thread-panel .msg').count(), 2);
assert.equal(await bob.page.locator('.pane.chat').evaluate((el) => el.inert), true, 'the chat behind the panel is inert');
assert.ok(await bob.page.locator('.pane.chat .messages').isVisible(), 'the chat stays on screen behind the panel');
assert.match(await bob.page.locator('.thread-layer:not(.closing) .thread-backdrop').evaluate((el) => getComputedStyle(el).backdropFilter), /blur/);
assert.equal(await bob.page.locator('.thread-layer:not(.closing) .thread-panel').evaluate((el) => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)', 'no sheet behind the bubbles');
// tapping a message does not dismiss; tapping empty space does
await bubble(bob, 'threaded reply').locator('.bubble').click();
await bob.page.waitForSelector('dialog.sheet[open]');
await bob.page.keyboard.press('Escape');
await bob.page.waitForSelector('dialog.sheet[open]', { state: 'detached' });
assert.equal(await bob.page.locator('.thread-layer:not(.closing)').count(), 1, 'a message tap keeps the panel');
await bob.page.locator('.thread-layer:not(.closing) .thread-panel .messages').click({ position: { x: 4, y: 4 } });
await bob.page.waitForSelector('.thread-layer', { state: 'detached' });
await bob.page.click('.thread-link');
await bob.page.waitForSelector('.thread-layer:not(.closing) .thread-panel .msg');await bob.page.waitForSelector('.thread-layer:not(.closing) .thread-panel .msg');
await bob.page.click('.thread-layer:not(.closing) .thread-panel .bar .icon-btn');
await bob.page.waitForSelector('.thread-layer', { state: 'detached' });
await bob.page.click('.thread-link');

await send(bob, 'second in thread');
await bubble(alice, 'second in thread').waitFor();
// replying to an older message in the thread lands at the bottom, with a quote of what it answers
await bubble(alice, 'threaded reply').locator('.thread-link:has-text("Reply")').click();
await send(alice, 'nested reply');
await bubble(bob, 'nested reply').waitFor();
assert.equal(await bob.page.locator('.thread-layer:not(.closing) .thread-panel .msg').last().innerText().then((t) => t.includes('nested reply')), true, 'newest message is last');
await bubble(bob, 'nested reply').locator('.quote:has-text("threaded reply")').waitFor();
await bubble(bob, 'nested reply').locator('.quote').click();   // jumps to the original
await bob.page.waitForSelector('.msg.flash');
assert.equal(await alice.page.locator('.thread-layer:not(.closing) .thread-panel .msg').count(), 4);
await alice.page.click('.thread-layer:not(.closing) .thread-panel .bar .icon-btn');   // back to the chat
await bob.page.click('.thread-layer:not(.closing) .thread-panel .bar .icon-btn');
await alice.page.waitForSelector('.thread-link:has-text("3 replies")');
// the Threads list reaches the thread again
await bob.page.click('.chat .bar [aria-label^="Threads"]');
await bob.page.click('dialog.sheet .thread-item');
await bob.page.waitForSelector('.head-name:has-text("Thread")');
await bob.page.click('.thread-layer:not(.closing) .thread-panel .bar .icon-btn');
// a reply that arrives while you are in the main chat is marked as unread until you open the thread
await bob.page.click('.thread-link');
await send(bob, 'unread one');
await bob.page.click('.thread-layer:not(.closing) .thread-panel .bar .icon-btn');
await alice.page.waitForSelector('.thread-link.fresh:has-text("1 new")');
await alice.page.waitForSelector('.thread-badge.fresh');
await alice.page.click('.thread-link.fresh');
await alice.page.waitForSelector('.new-divider');
assert.equal(await alice.page.locator('.thread-layer:not(.closing) .thread-panel .msg.fresh').count(), 1);
await alice.page.click('.thread-layer:not(.closing) .thread-panel .bar .icon-btn');
assert.equal(await alice.page.locator('.thread-link.fresh').count(), 0, 'reading the thread clears the mark');

await bob.page.click('.thread-link');
await bob.page.waitForSelector('.thread-layer:not(.closing) .thread-panel .msg');
// a long thread still scrolls inside the floating panel, by wheel and by touch, and scrolling does not dismiss it
for (let i = 1; i <= 18; i++) await send(bob, `long thread filler ${i} with enough words to take a line or two`);
const sc = bob.page.locator('.thread-layer:not(.closing) .thread-panel .messages');
await bob.page.waitForFunction(() => { const m = document.querySelector('.thread-layer:not(.closing) .messages'); return m && m.scrollHeight > m.clientHeight + 200 && m.scrollTop + m.clientHeight >= m.scrollHeight - 5; });
assert.equal(await sc.evaluate((el) => getComputedStyle(el).overflowY), 'auto');
await sc.hover();
await bob.page.mouse.wheel(0, -600);
await bob.page.waitForFunction(() => { const m = document.querySelector('.thread-layer:not(.closing) .messages'); return m.scrollTop < m.scrollHeight - m.clientHeight - 300; });
// touch drag: swipe down on empty space moves the content and does not close the panel
const before = await sc.evaluate((el) => el.scrollTop);
const cdp = await bob.page.context().newCDPSession(bob.page);
const box = await sc.boundingBox();
const x = box.x + box.width - 6;   // the empty strip right of the bubbles
await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: box.y + 200 }] });
for (let k = 1; k <= 10; k++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: box.y + 200 + k * 25 }] });
await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
await bob.page.waitForTimeout(300);
assert.ok(await sc.evaluate((el) => el.scrollTop) < before, 'touch drag scrolls the thread');
assert.equal(await bob.page.locator('.thread-layer:not(.closing)').count(), 1, 'scrolling keeps the panel open');
await bob.page.keyboard.press('Escape');
await bob.page.waitForSelector('.thread-layer', { state: 'detached' });
// swipe-left reply: a quote in the main chat, not a thread
await alice.page.evaluate((id) => document.dispatchEvent(new CustomEvent('deadrop:reply', { detail: { id } })), await bubble(alice, 'hi Bob').getAttribute('data-id'));
await alice.page.waitForSelector('.banner:not([hidden]) .reply-to:has-text("hi Bob")');
await send(alice, 'quoted answer');
await bob.page.waitForSelector('.msg .quote:has-text("hi Bob")');
step('threads: tree, collapse, list, quote reply');

// --- reactions, edit, delete ---
await bubble(bob, 'hi Bob').locator('.bubble').click();
await bob.page.click('.react-pick >> nth=1');
await alice.page.waitForSelector('.msg.me .react:has-text("❤️")');
await action(alice, 'hi Bob', 'Edit');
await alice.page.fill('.composer textarea', 'hi Bob, edited');
await alice.page.click('.icon-btn.send');
await bubble(bob, 'hi Bob, edited').waitFor();
await bob.page.waitForSelector('.msg .meta:has-text("edited")');
await alice.page.click('.thread-link:has-text("replies")');
await action(alice, 'threaded reply', 'Delete for everyone');
await alice.page.click('dialog.sheet .btn.danger');
await bubble(bob, 'threaded reply').waitFor({ state: 'detached' });
step('reactions, edit, delete for everyone');

// --- swipe right from anywhere in the chat goes back to the list; not from a bubble or the composer, not when scrolling ---
{
  const pg = bob.page, touch = await pg.context().newCDPSession(pg);
  const drag = async (x, y, dx, dy) => {
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    for (let k = 1; k <= 8; k++) await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx * k / 8, y: y + dy * k / 8 }] });
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await pg.waitForTimeout(250);
  };
  const open = () => pg.evaluate(() => document.querySelector('.shell').classList.contains('chat-open'));
  // an empty point in the middle of the messages (not on a bubble), well away from the left edge
  const empty = await pg.evaluate(() => {
    const r = document.querySelector('.pane.chat .messages').getBoundingClientRect();
    for (let y = r.top + 20; y < r.bottom - 20; y += 10) for (let x = r.left + 80; x < r.right - 80; x += 10) {
      const el = document.elementFromPoint(x, y);
      if (el && el.closest('.messages') && !el.closest('.bubble')) return { x, y };
    }
    return null;
  });
  assert.ok(empty, 'found an empty point in the chat');
  const bub = await bubble(bob, 'hi Bob, edited').locator('.bubble').boundingBox();
  const field = await pg.locator('.pane.chat .composer textarea').boundingBox();
  assert.ok(await open(), 'chat open before swiping');
  await drag(Math.max(bub.x + bub.width / 2, 60), bub.y + bub.height / 2, 200, 0);
  assert.ok(await open(), 'a swipe on a message bubble does not go back');
  await drag(Math.max(field.x + 20, 60), field.y + field.height / 2, 200, 0);
  assert.ok(await open(), 'a swipe in the composer does not go back');
  await drag(empty.x, empty.y, 30, 220);
  assert.ok(await open(), 'a vertical scroll does not go back');
  await drag(empty.x, empty.y, -150, 0);
  assert.ok(await open(), 'a left swipe does not go back');
  await drag(empty.x, empty.y, 160, 10);
  assert.ok(!(await open()), 'a right swipe from an empty point goes back to the list');
  await touch.detach();
  // the chat list itself does not offer text selection on a long press
  assert.equal(await pg.$eval('.contact-preview', (el) => getComputedStyle(el).userSelect), 'none');
  await pg.click('.contact:not(.notes-row)');
  await pg.locator('.pane.chat .composer').waitFor();
  assert.notEqual(await bubble(bob, 'hi Bob, edited').locator('.bubble').evaluate((el) => getComputedStyle(el).userSelect), 'none', 'message text stays selectable');
}
step('swipe back from anywhere in a chat; chat list rows not selectable');

// --- storage: nothing readable at rest, survives reload, wrong passphrase rejected ---
const leaked = await alice.page.evaluate(async () => {
  const db = await new Promise((r) => { const q = indexedDB.open('deadrop'); q.onsuccess = () => r(q.result); });
  let text = '';
  for (const name of db.objectStoreNames) {
    const tx = db.transaction(name).objectStore(name);
    const [keys, vals] = await Promise.all([tx.getAllKeys(), tx.getAll()].map((q) => new Promise((r) => { q.onsuccess = () => r(q.result); })));
    for (const v of vals) text += v instanceof Uint8Array ? new TextDecoder('latin1').decode(v) : JSON.stringify(v);
    // Record names are store prefixes plus random 22-character ids, which now and then spell "Bob" by chance
    // (about 1 run in 100): leave the ids out and check the rest of each name.
    text += keys.map((k) => String(k).replace(/[A-Za-z0-9_-]{22}/g, '#')).join(' ');
  }
  db.close();
  return ['hello Alice', 'Bob', 'edited'].filter((needle) => text.includes(needle));
});
assert.deepEqual(leaked, [], 'plaintext found in IndexedDB');
await alice.page.reload();
await alice.page.fill('#pass', 'wrong passphrase');
await alice.page.click('button[type=submit]');
await alice.page.waitForSelector('.error:has-text("Wrong passphrase")');
await unlock(alice);
await alice.page.click('.contact:not(.notes-row)');
await bubble(alice, 'hi Bob, edited').waitFor();
step('encrypted at rest, unlock after reload, wrong passphrase refused');

// --- offline delivery: Alice is closed while Bob sends ---
await alice.page.goto('about:blank');
await send(bob, 'sent while you were away 1');
await send(bob, 'sent while you were away 2');
await bob.page.waitForSelector('.msg.me:has-text("away 2") .ticks.sent');
await alice.page.goto(base);
await unlock(alice);
await alice.page.waitForSelector('.badge:has-text("2")');
await alice.page.click('.contact:not(.notes-row)');
await bubble(alice, 'away 1').waitFor();
await bubble(alice, 'away 2').waitFor();
await bob.page.waitForSelector('.msg.me:has-text("away 2") .ticks.read');
step('offline delivery through the relay, unread badge');

// --- sender offline: message queues and goes out on reconnect ---
await bob.ctx.setOffline(true);
await send(bob, 'queued offline');
await bob.page.waitForSelector('.msg.me:has-text("queued offline") .ticks.queued');
await bob.ctx.setOffline(false);
await bob.page.evaluate(() => dispatchEvent(new Event('online')));
await bubble(alice, 'queued offline').waitFor();
step('outbox retries after being offline');

// --- disappearing messages setting propagates ---
await alice.page.click('.head-id');
await alice.page.selectOption('dialog.sheet select', '300');
await alice.page.click('dialog.sheet .sheet-head .icon-btn');
await bob.page.waitForSelector('.sys:has-text("disappear after 5 minutes")');
await send(bob, 'this will vanish');
await alice.page.waitForSelector('.msg:has-text("this will vanish") .meta svg');
step('disappearing timer syncs');

// --- deleting a contact blocks them ---
await alice.page.click('.head-id');
await alice.page.click('text=Delete contact and chat');
await alice.page.click('dialog.sheet .btn.danger >> nth=-1');
await alice.page.waitForSelector('.empty');
await send(bob, 'are you there?');
await bob.page.waitForSelector('.msg.me:has-text("are you there?") .ticks.failed');
step('deleted contact can no longer deliver');

assert.deepEqual(problems, [], 'console errors');
await browser.close();
console.log('\ne2e passed');
