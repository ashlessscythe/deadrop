// File transfer between two real browsers through a local relay.
// Start the app first, then: NODE_PATH=$(npm root -g) node test/files.e2e.mjs [http://127.0.0.1:8791]
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const base = process.argv[2] || 'http://127.0.0.1:8791';
const browser = await chromium.launch();
const problems = [];
const step = (s) => console.log('ok  ' + s);

async function user(name) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 780 }, permissions: ['clipboard-read', 'clipboard-write'], acceptDownloads: true });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problems.push(`${name}: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`${name}: ${e.message}`));
  await page.goto(base + '/?app');
  await page.fill('#name', name); await page.fill('#pass1', 'device passphrase'); await page.fill('#pass2', 'device passphrase');
  await page.click('button[type=submit]');
  await page.waitForSelector('.shell');
  return page;
}
const msg = (p, text) => p.locator('.msg', { hasText: text }).first();
async function sendFile(p, file, { caption = '', original = false } = {}) {
  await p.setInputFiles('.icon-btn.attach input[type=file]', file);
  await p.waitForSelector('dialog.sheet .sendfile');
  if (caption) await p.fill('dialog.sheet .sendfile input[type=text]', caption);
  if (original) await p.locator('dialog.sheet .sendfile input[role=switch]').check();
  await p.click('dialog.sheet .sendfile button[type=submit]');
  await p.waitForSelector('dialog.sheet', { state: 'detached' });
}
async function saved(p, trigger) {
  const [dl] = await Promise.all([p.waitForEvent('download'), trigger()]);
  const chunks = [];
  for await (const c of await dl.createReadStream()) chunks.push(c);
  return { name: dl.suggestedFilename(), bytes: Buffer.concat(chunks) };
}
const filesStore = (p) => p.evaluate(async () => {
  const db = await new Promise((r) => { const q = indexedDB.open('deadrop'); q.onsuccess = () => r(q.result); });
  const os = db.transaction('files').objectStore('files');
  const [keys, vals] = await Promise.all([os.getAllKeys(), os.getAll()].map((q) => new Promise((r) => { q.onsuccess = () => r(q.result); })));
  db.close();
  const dec = new TextDecoder('latin1');
  return { keys, leaked: vals.some((v) => dec.decode(v).includes('PLAINTEXT-MARKER')) };
});

// --- a device that still has the previous storage layout gains the files store on upgrade ---
{
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(base + '/manifest.json');
  await page.evaluate(() => new Promise((resolve, reject) => {
    const q = indexedDB.open('deadrop', 1);
    q.onupgradeneeded = () => { for (const s of ['meta', 'kv', 'contacts', 'invites', 'messages', 'outbox']) q.result.createObjectStore(s); };
    q.onsuccess = () => { q.result.close(); resolve(); };
    q.onerror = () => reject(q.error);
  }));
  await page.goto(base + '/?app');
  await page.fill('#name', 'Old'); await page.fill('#pass1', 'device passphrase'); await page.fill('#pass2', 'device passphrase');
  await page.click('button[type=submit]');
  await page.waitForSelector('.shell');
  const stores = await page.evaluate(() => new Promise((r) => { const q = indexedDB.open('deadrop'); q.onsuccess = () => { r([...q.result.objectStoreNames]); q.result.close(); }; }));
  assert.ok(stores.includes('files') && stores.includes('messages'));
  await ctx.close();
  step('older storage is upgraded in place');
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

// --- a photo: redrawn by default, so hidden details do not travel ---
const shot = await alice.screenshot({ type: 'jpeg', quality: 80 });
const secret = Buffer.from('Exif\0\0SECRET-GPS-51.5074N-0.1278W');
const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, (secret.length + 2) >> 8, (secret.length + 2) & 255]), secret]);
const photo = Buffer.concat([shot.subarray(0, 2), app1, shot.subarray(2)]);
assert.ok(photo.includes('SECRET-GPS'));
await sendFile(alice, { name: 'beach.jpg', mimeType: 'image/jpeg', buffer: photo }, { caption: 'from the trip' });
await msg(alice, 'from the trip').locator('.file-thumb').waitFor();
await msg(bob, 'from the trip').locator('.file-thumb').waitFor();
assert.equal(await bob.locator('dialog.sheet').count(), 0, 'nothing opens by itself');
assert.equal(await msg(bob, 'from the trip').locator('.file-act').innerText(), 'DOWNLOAD');
await msg(bob, 'from the trip').locator('.file-act').click();
await msg(bob, 'from the trip').locator('.file-act:has-text("View")').waitFor();
await msg(bob, 'from the trip').locator('.file-act').click();
await bob.waitForFunction(() => document.querySelector('dialog.sheet img.file-full')?.naturalWidth > 0);
let got = await saved(bob, () => bob.click('dialog.sheet >> text="Save"'));
assert.equal(got.name, 'beach.jpg');
assert.ok(got.bytes[0] === 0xff && got.bytes[1] === 0xd8, 'still a JPEG');
assert.ok(!got.bytes.includes('SECRET-GPS'), 'the redrawn photo carries no hidden details');
await bob.click('dialog.sheet .sheet-head .icon-btn');
await alice.waitForSelector('.msg.me:has-text("from the trip") .ticks.read');
if (process.env.SHOT) await bob.screenshot({ path: process.env.SHOT });
step('photo: thumbnail, tap to download, view, save; location data removed');

await sendFile(alice, { name: 'original.jpg', mimeType: 'image/jpeg', buffer: photo }, { caption: 'untouched', original: true });
await msg(bob, 'untouched').locator('.file-act').click();
await msg(bob, 'untouched').locator('.file-act:has-text("View")').waitFor();
await msg(bob, 'untouched').locator('.file-act').click();
got = await saved(bob, () => bob.click('dialog.sheet >> text="Save"'));
assert.ok(got.bytes.equals(photo), '"Send the original" sends the exact bytes');
await bob.click('dialog.sheet .sheet-head .icon-btn');
step('"send the original" keeps the file byte for byte');

// --- a multi-chunk binary file, and a type that must never be shown ---
const data = Buffer.alloc(2.5 * 1024 * 1024);
for (let i = 0; i < data.length; i += 4) data.writeUInt32LE((i * 2654435761) >>> 0, i);
await sendFile(bob, { name: 'archive.bin', mimeType: 'application/octet-stream', buffer: data });
await msg(alice, 'archive.bin').locator('.file-act').click();
await msg(alice, 'archive.bin').locator('.file-act:has-text("Save")').waitFor({ timeout: 60000 });
got = await saved(alice, () => msg(alice, 'archive.bin').locator('.file-act').click());
assert.ok(got.bytes.equals(data), 'a 2.5 MB file arrives intact');

const html = Buffer.from('<script>document.title="pwned"</script>PLAINTEXT-MARKER '.repeat(50));
await sendFile(bob, { name: '../evil<page>.html', mimeType: 'text/html', buffer: html });
const evil = msg(alice, 'evil');
await evil.locator('.file-act').click();
await evil.locator('.file-act:has-text("Save")').waitFor();
assert.match(await evil.locator('.file-name').innerText(), /^[^\/\\<>]*evil_page_\.html$/, 'no path or markup characters in a shown name');
got = await saved(alice, () => evil.locator('.file-act').click());
assert.ok(got.bytes.equals(html));
assert.equal(await alice.title(), 'Deadrop', 'an HTML file is never rendered');
assert.equal(await alice.locator('dialog.sheet').count(), 0, 'no viewer for anything but images');
step('multi-chunk file intact; HTML only ever saved, name made safe');

// --- at rest: chunks are stored encrypted; deleting the message removes them on both sides ---
const a1 = await filesStore(alice), b1 = await filesStore(bob);
assert.ok(a1.keys.length >= 4 && b1.keys.length >= 4);
assert.ok(!a1.leaked && !b1.leaked, 'no file plaintext in IndexedDB');
await msg(bob, 'evil').locator('.bubble').click({ position: { x: 5, y: 5 } });
await bob.click('dialog.sheet >> text="Delete for everyone"');
await bob.click('dialog.sheet .btn.danger');
await msg(alice, 'evil').waitFor({ state: 'detached' });
const a2 = await filesStore(alice), b2 = await filesStore(bob);
assert.equal(a2.keys.length, a1.keys.length - 1);
assert.equal(b2.keys.length, b1.keys.length - 1);
step('encrypted at rest; deleting a message deletes its file');

// --- into a group ---
await alice.click('.chat .bar .icon-btn >> nth=0');
await alice.click('button[aria-label="New chat, group, note or list"]');
await alice.click('dialog.sheet >> text="New group"');
await alice.fill('#group-name', 'Crew');
await alice.locator('.pick:has-text("Bob") input').check();
await alice.click('dialog.sheet button[type=submit]');
await alice.waitForSelector('.head-name:has-text("Crew")');
await bob.click('.chat .bar .icon-btn >> nth=0');
await bob.click('.group-row');
await bob.click('.lockbar >> text="Join"');
await bob.waitForSelector('.lockbar', { state: 'hidden' });
await sendFile(alice, { name: 'plan.txt', mimeType: 'text/plain', buffer: Buffer.from('meet at nine') }, { caption: 'for the group' });
await msg(bob, 'for the group').locator('.file-act').click();
await msg(bob, 'for the group').locator('.file-act:has-text("Save")').waitFor();
got = await saved(bob, () => msg(bob, 'for the group').locator('.file-act').click());
assert.equal(got.bytes.toString(), 'meet at nine');
step('a file sent into a group');

assert.deepEqual(problems, [], 'console errors');
await browser.close();
console.log('\nfiles e2e passed');
