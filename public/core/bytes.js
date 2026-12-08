// Byte helpers shared by the app, the tests and nothing else. No dependencies.

const te = new TextEncoder();
const td = new TextDecoder('utf-8', { fatal: true });

export const utf8 = (s) => te.encode(s);
export const fromUtf8 = (b) => td.decode(b);

export function randomBytes(n) {
  return crypto.getRandomValues(new Uint8Array(n));
}

export function concat(...parts) {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** Concatenate with a 4-byte big-endian length before each part, so the encoding is unambiguous. */
export function lp(...parts) {
  const framed = [];
  for (const p of parts) { framed.push(u32(p.length), p); }
  return concat(...framed);
}

export function u32(n) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, false);
  return b;
}

export function readU32(b, off = 0) {
  return new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(off, false);
}

/** Constant-time comparison. */
export function equal(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

export function b64u(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function unb64u(str) {
  if (typeof str !== 'string' || !/^[A-Za-z0-9_-]*$/.test(str)) throw new Error('bad base64url');
  const s = atob(str.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** JSON that round-trips Uint8Array values (as {"$b": base64url}). */
export function pack(value) {
  return utf8(JSON.stringify(value, (k, v) => (v instanceof Uint8Array ? { $b: b64u(v) } : v)));
}

export function unpack(bytes) {
  return JSON.parse(fromUtf8(bytes), (k, v) =>
    (v && typeof v === 'object' && typeof v.$b === 'string' && Object.keys(v).length === 1 ? unb64u(v.$b) : v));
}
