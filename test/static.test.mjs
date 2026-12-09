// node test/static.test.mjs: rules that are checked by reading the source.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const files = (dir) => fs.readdirSync(path.join(root, dir), { recursive: true }).filter((f) => f.endsWith('.js')).map((f) => path.join(dir, f));

// The relay has nothing to hand over: it never logs, never reads the caller's address, and
// Cloudflare's own log collection stays off.
for (const f of files('src')) {
  const src = read(f);
  assert.ok(!/console\s*\./.test(src), `${f} must not log`);
  assert.ok(!/CF-Connecting-IP|X-Forwarded-For|X-Real-IP|request\.cf\b/i.test(src), `${f} must not read the caller's address or location`);
}
const wrangler = read('wrangler.jsonc');
assert.match(wrangler, /"observability"\s*:\s*\{\s*"enabled"\s*:\s*false/, 'observability must stay off');
assert.ok(!/logpush|tail_consumers|analytics_engine/i.test(wrangler), 'no log or analytics sinks');

// The app never builds HTML from strings, and never logs.
for (const f of files('public').filter((f) => !f.includes('vendor'))) {
  const src = read(f);
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function\(/.test(src), `${f} must not build HTML or code from strings`);
  assert.ok(!/console\s*\./.test(src), `${f} must not log`);
}

// No request to the relay carries an id in its URL.
assert.ok(!/relay\/v1\/[^'"`]*\$\{/.test(read('public/core/transport.js')), 'no ids in relay URLs');
// A received file is fetched only from where copySource() allows (our relay or a linked device's),
// never from an origin a contact put in the file's description.
{
  const m = read('public/core/messenger.js');
  const dl = m.slice(m.indexOf('async downloadFile('), m.indexOf('async #blobGot('));
  assert.match(dl, /const from = F\.copySource\(/, 'downloadFile must pick its source with copySource');
  assert.match(dl, /let gone = !from;/, 'a refused source must count as gone');
  const gets = [...dl.matchAll(/blobGet\(([^)]*)\)/g)].map((x) => x[1]);
  assert.deepEqual(gets, ['from.relay, from.sid, f.id, i'], 'downloadFile fetches only from the allowed source');
  assert.ok(!/blobGet\([^)]*\.at\b/.test(m), 'no blobGet straight from a received `at`');
}
console.log('static checks passed');
