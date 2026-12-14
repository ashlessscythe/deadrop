// node test/files.test.mjs
import assert from 'node:assert/strict';
import * as F from '../public/core/files.js';
import { randomBytes, equal, concat } from '../public/core/bytes.js';

let n = 0;
const test = (name, fn) => { fn(); n++; console.log('ok  ' + name); };
const MiB = 1024 * 1024;
const big = (len) => { const out = new Uint8Array(len); for (let o = 0; o < len; o += 65536) crypto.getRandomValues(out.subarray(o, Math.min(len, o + 65536))); return out; };

function seal(bytes) {
  const copy = F.newCopy(), count = F.chunkCount(bytes.length);
  return { ...copy, n: count, chunks: Array.from({ length: count }, (_, i) => F.sealChunk(copy.key, copy.id, i, count, F.plainChunk(bytes, i))) };
}
function open(f, size) {
  return concat(...f.chunks.map((c, i) => F.openChunk(f.key, f.id, i, f.n, c))).subarray(0, size);
}

test('padding hides the exact size', () => {
  assert.equal(F.paddedSize(1), 64 * 1024);
  assert.equal(F.paddedSize(64 * 1024), 64 * 1024);
  assert.equal(F.paddedSize(64 * 1024 + 1), 128 * 1024);
  assert.equal(F.paddedSize(MiB), MiB);
  assert.equal(F.paddedSize(MiB + 1), 2 * MiB);
  assert.equal(F.chunkCount(1), 1);
  assert.equal(F.chunkCount(MiB + 1), 2);
  assert.equal(F.chunkCount(F.MAX_FILE), 50);
  assert.equal(seal(randomBytes(10)).chunks[0].length, seal(big(60000)).chunks[0].length);
});

test('round trip for sizes around every boundary', () => {
  for (const size of [1, 65535, 65536, 65537, MiB - 1, MiB, MiB + 1, 2 * MiB + 12345]) {
    const bytes = big(size);
    assert.ok(equal(open(seal(bytes), size), bytes), 'size ' + size);
  }
});

test('tampered, reordered, cross-file and shortened chunks are all refused', () => {
  const bytes = big(2 * MiB + 5);
  const f = seal(bytes), g = seal(bytes);
  assert.equal(f.n, 3);
  const bad = f.chunks[0].slice(); bad[100] ^= 1;
  assert.throws(() => F.openChunk(f.key, f.id, 0, f.n, bad));
  assert.throws(() => F.openChunk(f.key, f.id, 0, f.n, f.chunks[1]), 'chunk in the wrong place');
  assert.throws(() => F.openChunk(f.key, f.id, 0, f.n, g.chunks[0]), 'chunk from another copy');
  assert.throws(() => F.openChunk(f.key, g.id, 0, f.n, f.chunks[0]), 'another blob id');
  assert.throws(() => F.openChunk(f.key, f.id, 0, 2, f.chunks[0]), 'a file claimed to be shorter than it is');
  assert.ok(!equal(f.chunks[0], g.chunks[0]), 'each copy is encrypted under its own key');
});

test('file descriptions from a peer are checked', () => {
  const ok = { id: 'A'.repeat(22), key: randomBytes(32), size: 3 * MiB, n: 3, name: 'holiday.jpg', type: 'image/jpeg', thumb: randomBytes(100) };
  assert.deepEqual(Object.keys(F.parseMeta(ok)).sort(), ['id', 'key', 'n', 'name', 'size', 'thumb', 'type']);
  for (const patch of [{ id: 'short' }, { key: randomBytes(31) }, { key: 'x'.repeat(32) }, { size: 0 }, { size: F.MAX_FILE + 1 }, { size: 1.5 }, { n: 4 }, { n: 2 },
    { thumb: big(F.MAX_THUMB + 1) }, { thumb: 'abc' }]) {
    assert.equal(F.parseMeta({ ...ok, ...patch }), null, JSON.stringify(Object.keys(patch)));
  }
  assert.equal(F.parseMeta(null), null);
  assert.equal(F.parseMeta('file'), null);
  assert.equal(F.parseMeta({ ...ok, type: 'text/html; charset=x' }).type, 'application/octet-stream');
  assert.equal(F.parseMeta({ ...ok, type: 42 }).type, 'application/octet-stream');
  assert.equal(F.parseMeta({ ...ok, name: '../../etc/passwd' }).name, '_.._etc_passwd');
});

test('file names are made safe', () => {
  assert.equal(F.safeName('a/b\\c:d.txt'), 'a_b_c_d.txt');
  assert.equal(F.safeName('.htaccess'), 'htaccess');
  assert.equal(F.safeName('evil‮gpj.exe'), 'evilgpj.exe');
  assert.equal(F.safeName('line\nbreak\u0000.txt'), 'linebreak.txt');
  assert.equal(F.safeName(''), 'file');
  assert.equal(F.safeName(undefined), 'file');
  const long = F.safeName('x'.repeat(300) + '.pdf');
  assert.equal(long.length, F.MAX_FILE_NAME);
  assert.ok(long.endsWith('.pdf'));
});


test('a shared copy is only fetched from our own relay or a linked device\'s', () => {
  const self = { relay: 'https://deadrop.example', sid: 'S'.repeat(22) };
  const ours = [self.relay, 'https://other-device.example'];
  const sid = 'A'.repeat(22);
  // No `at`: the copy is in our own mailbox.
  assert.deepEqual(F.copySource(undefined, self, ours), self);
  // `at` names our own mailbox: always our relay, whatever origin it gives.
  assert.deepEqual(F.copySource({ relay: 'https://attacker.example', sid: self.sid }, self, ours), self);
  // A linked device's mailbox on our relay, or on that device's relay.
  assert.deepEqual(F.copySource({ relay: self.relay, sid }, self, ours), { relay: self.relay, sid });
  assert.deepEqual(F.copySource({ relay: 'https://other-device.example', sid }, self, ours), { relay: 'https://other-device.example', sid });
  // Anywhere else (a server the sender runs, look-alike origins): gone, never fetched.
  for (const relay of ['https://attacker.example', 'https://deadrop.example.attacker.example', 'http://deadrop.example', 'https://deadrop.example:444', undefined]) {
    assert.equal(F.copySource({ relay, sid }, self, ours), null, String(relay));
  }
  // parseMeta still only checks shape: authorising the origin is copySource's job.
  const meta = F.parseMeta({ id: sid, key: new Uint8Array(32), size: 10, n: F.chunkCount(10), name: 'a', type: 'text/plain', at: { relay: 'https://attacker.example', sid } });
  assert.equal(meta.at.relay, 'https://attacker.example');
  assert.equal(F.copySource(meta.at, self, ours), null);
});

test('voice notes are checked, and a bad one only drops the note', () => {
  const ok = { id: 'B'.repeat(22), key: randomBytes(32), size: 40000, n: 1, name: 'Voice message.m4a', type: 'audio/mp4', voice: { ms: 7300, w: randomBytes(F.WAVE_BARS) } };
  const meta = F.parseMeta(ok);
  assert.equal(meta.voice.ms, 7300);
  assert.equal(meta.voice.w.length, F.WAVE_BARS);
  assert.notEqual(meta.voice.w, ok.voice.w, 'copied, not shared');
  for (const patch of [{ type: 'image/jpeg' }, { type: 'text/html' }, { voice: { ms: 0, w: randomBytes(4) } }, { voice: { ms: F.MAX_VOICE_MS + 1, w: randomBytes(4) } },
    { voice: { ms: 1.5, w: randomBytes(4) } }, { voice: { ms: 1000, w: randomBytes(65) } }, { voice: { ms: 1000, w: [1, 2] } }, { voice: 'yes' }]) {
    const m = F.parseMeta({ ...ok, ...patch });
    assert.ok(m, 'the file itself still arrives');
    assert.equal(m.voice, undefined, JSON.stringify(patch));
  }
  for (const t of ['audio/webm', 'audio/ogg', 'audio/aac', 'audio/mpeg']) assert.ok(F.parseMeta({ ...ok, type: t }).voice);
});

test('voice labels and waveforms', () => {
  assert.equal(F.voiceLabel(0), '0:00');
  assert.equal(F.voiceLabel(7400), '0:07');
  assert.equal(F.voiceLabel(83000), '1:23');
  assert.equal(F.voiceLabel(F.MAX_VOICE_MS), '10:00');
  assert.equal(F.waveform([]).length, 0);
  assert.deepEqual([...F.waveform([0.1, 0.2])], [128, 255]);
  const w = F.waveform(Array.from({ length: 1000 }, (_, i) => (i === 500 ? 0.5 : 0.05)));
  assert.equal(w.length, F.WAVE_BARS);
  assert.equal(Math.max(...w), 255);
  assert.equal(w.filter((x) => x === 255).length, 1);
  assert.deepEqual([...F.waveform([0, 0, 0])], [0, 0, 0]);
});

console.log(`\n${n} tests passed`);
