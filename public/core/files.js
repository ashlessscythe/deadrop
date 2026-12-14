// File transfer: chunked encryption and the rules for file descriptions. No DOM, no network.
//
// A file is padded to a size bucket, cut into 1 MiB chunks, and each chunk is sealed with
// XChaCha20-Poly1305 under a random key used for this one file and this one recipient. The blob
// id, the chunk's index and the total chunk count are bound as associated data, so chunks cannot
// be swapped between files, reordered, dropped or cut short without the receiver noticing.

import { xchacha20poly1305 } from '../vendor/noble.js';
import { utf8, concat, u32, randomBytes, b64u, unb64u } from './bytes.js';

export const CHUNK = 1024 * 1024;
export const MAX_FILE = 50 * 1024 * 1024;
export const MAX_THUMB = 16 * 1024;
export const MAX_FILE_NAME = 120;
/** The only types ever shown inside the app. Everything else is only offered as a download. */
export const INLINE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
/**
 * Voice messages are ordinary files with a `voice` note ({ ms, w }): length in milliseconds and a small
 * waveform (one byte per bar). Only these audio types are ever played, and only from a voice message.
 * Apps without voice messages drop the note and show the recording as a file to save.
 */
export const VOICE_TYPES = ['audio/mp4', 'audio/aac', 'audio/webm', 'audio/ogg', 'audio/mpeg'];
export const MAX_VOICE_MS = 10 * 60 * 1000;
export const WAVE_BARS = 48;

const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const TYPE_RE = /^[a-z0-9][a-z0-9.+-]{0,40}\/[a-z0-9][a-z0-9.+-]{0,60}$/;
const INFO = utf8('deadrop/v1/file');

/** Size after padding: the next 64 KiB step for small files, the next 1 MiB step otherwise. */
export function paddedSize(size) {
  const step = size <= CHUNK ? 64 * 1024 : CHUNK;
  return Math.max(step, Math.ceil(size / step) * step);
}
export const chunkCount = (size) => Math.ceil(paddedSize(size) / CHUNK);

/** Plaintext of chunk `i` of a file: its bytes, zero-padded where the file ends. */
export function plainChunk(bytes, i) {
  const len = Math.min(CHUNK, paddedSize(bytes.length) - i * CHUNK);
  const part = bytes.subarray(Math.min(bytes.length, i * CHUNK), Math.min(bytes.length, i * CHUNK + len));
  if (part.length === len) return part;
  const out = new Uint8Array(len);
  out.set(part);
  return out;
}

const nonce = (i) => { const n = new Uint8Array(24); n.set(u32(i), 20); return n; };   // the key is single-use per file, so a counter is safe
const ad = (id, i, n) => concat(INFO, unb64u(id), u32(i), u32(n));

export function sealChunk(key, id, i, n, plain) {
  return xchacha20poly1305(key, nonce(i), ad(id, i, n)).encrypt(plain);
}
export function openChunk(key, id, i, n, sealed) {
  return xchacha20poly1305(key, nonce(i), ad(id, i, n)).decrypt(sealed);
}

/** A fresh key and blob id for one copy of a file. */
export const newCopy = () => ({ id: b64u(randomBytes(16)), key: randomBytes(32) });

/** A name that is safe to show and to save under: no paths, no control characters, not hidden, not too long. */
export function safeName(name) {
  let s = typeof name === 'string' ? name : '';
  s = s.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, '').replace(/[\\/:*?"<>|]/g, '_').trim().replace(/^\.+/, '');
  if (s.length > MAX_FILE_NAME) {
    const dot = s.lastIndexOf('.');
    const ext = dot > 0 && s.length - dot <= 12 ? s.slice(dot) : '';
    s = s.slice(0, MAX_FILE_NAME - ext.length) + ext;
  }
  return s || 'file';
}

export const safeType = (type) => (typeof type === 'string' && TYPE_RE.test(type.toLowerCase()) ? type.toLowerCase() : 'application/octet-stream');

/** Check a file description received from a peer. Returns a clean copy, or null if anything is off. */
export function parseMeta(f) {
  if (!f || typeof f !== 'object') return null;
  if (typeof f.id !== 'string' || !ID_RE.test(f.id)) return null;
  if (!(f.key instanceof Uint8Array) || f.key.length !== 32) return null;
  if (!Number.isSafeInteger(f.size) || f.size < 1 || f.size > MAX_FILE) return null;
  if (f.n !== chunkCount(f.size)) return null;
  const meta = { id: f.id, key: f.key.slice(), size: f.size, n: f.n, name: safeName(f.name), type: safeType(f.type) };
  if (f.thumb !== undefined) {
    if (!(f.thumb instanceof Uint8Array) || f.thumb.length === 0 || f.thumb.length > MAX_THUMB) return null;
    meta.thumb = f.thumb.slice();
  }
  const voice = parseVoice(f.voice, meta.type);
  if (voice) meta.voice = voice;
  // Linked devices (docs/SYNC.md, F1): the one copy waits in this mailbox, shared by all of the recipient's devices.
  // The origin here is only checked for shape: it is untrusted input from the sender, and copySource() must
  // allow it before anything is fetched, so a file can never make this device contact a server of the sender's choosing.
  if (f.at !== undefined) {
    if (!f.at || typeof f.at !== 'object' || typeof f.at.sid !== 'string' || !ID_RE.test(f.at.sid) || typeof f.at.relay !== 'string') return null;
    let origin;
    try { origin = new URL(f.at.relay); } catch { return null; }
    if (origin.origin !== f.at.relay || (origin.protocol !== 'https:' && origin.hostname !== 'localhost' && origin.hostname !== '127.0.0.1')) return null;
    meta.at = { relay: f.at.relay, sid: f.at.sid };
  }
  return meta;
}

/** Check a voice note from a peer. Anything off only drops the note: the file still arrives as a file. */
export function parseVoice(v, type) {
  if (!v || typeof v !== 'object' || !VOICE_TYPES.includes(type)) return null;
  if (!Number.isSafeInteger(v.ms) || v.ms < 1 || v.ms > MAX_VOICE_MS) return null;
  if (!(v.w instanceof Uint8Array) || v.w.length > 64) return null;
  return { ms: v.ms, w: v.w.slice() };
}

/** 0:07, 1:23, 10:00 */
export function voiceLabel(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Squeeze level samples (0..1) into `bars` bytes, each bar the loudest sample it covers, scaled to the loudest bar. */
export function waveform(levels, bars = WAVE_BARS) {
  const n = Math.min(bars, levels.length);
  const raw = Array.from({ length: n }, (_, i) => {
    const a = Math.floor((i * levels.length) / n), b = Math.max(a + 1, Math.floor(((i + 1) * levels.length) / n));
    let peak = 0;
    for (let j = a; j < b; j++) peak = Math.max(peak, Number(levels[j]) || 0);
    return peak;
  });
  const top = Math.max(...raw, 1e-6);
  return Uint8Array.from(raw, (v) => Math.round(Math.min(1, v / top) * 255));
}

/**
 * Where to fetch a received file from: our own mailbox, or the mailbox of one of our linked devices that holds
 * the copy all our devices share (`at`). `self` is { relay, sid } of this device's mailbox; `ours` lists the relays
 * of this device and our linked devices. A copy on any other relay is treated as gone (null), so a contact cannot
 * point this device at a server they run and learn its address.
 */
export function copySource(at, self, ours) {
  if (!at) return { relay: self.relay, sid: self.sid };
  if (at.sid === self.sid) return { relay: self.relay, sid: self.sid };
  if (typeof at.relay !== 'string' || !ours.includes(at.relay)) return null;
  return { relay: at.relay, sid: at.sid };
}

export function sizeLabel(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}
