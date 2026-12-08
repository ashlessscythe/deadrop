// Deadrop protocol: pairing handshake, Double Ratchet, storage sealing.
//
// Built only from audited primitives (the noble libraries): X25519, ML-KEM-768, HKDF/HMAC-SHA-256,
// XChaCha20-Poly1305, Argon2id. The constructions follow published designs:
//   - Handshake: X3DH-style triple Diffie-Hellman mixed with an ML-KEM-768 secret (the PQXDH idea),
//     so the session key holds unless BOTH X25519 and ML-KEM are broken.
//   - Messages: the Signal Double Ratchet (https://signal.org/docs/specifications/doubleratchet/).
// This composition has not had an independent audit.

import { x25519, ml_kem768, sha256, hkdf, hmac, argon2idAsync, xchacha20poly1305 } from '../vendor/noble.js';
import { utf8, concat, lp, u32, readU32, equal, randomBytes, b64u, unb64u, pack, unpack } from './bytes.js';

const info = (s) => utf8('deadrop/v1/' + s);
const ZERO32 = new Uint8Array(32);

export const MAX_SKIP = 1000;          // most message keys skipped in one step
const MAX_STORED_SKIPPED = 2000;       // most skipped keys kept per contact
const HEADER_LEN = 40;                 // ratchet public key (32) + pn (4) + n (4)

export const TYPE_HANDSHAKE = 1;
export const TYPE_MESSAGE = 2;

// ---------- primitives ----------

export function genDH() {
  const priv = x25519.utils.randomSecretKey();
  return { priv, pub: x25519.getPublicKey(priv) };
}

function dh(priv, pub) {
  if (pub.length !== 32) throw new Error('bad public key');
  const out = x25519.getSharedSecret(priv, pub);
  if (equal(out, ZERO32)) throw new Error('bad public key');
  return out;
}

/** AEAD with a random 24-byte nonce prepended. Safe for many messages under one key. */
export function seal(key, plaintext, ad) {
  const nonce = randomBytes(24);
  return concat(nonce, xchacha20poly1305(key, nonce, ad).encrypt(plaintext));
}

export function open(key, sealed, ad) {
  if (sealed.length < 40) throw new Error('ciphertext too short');
  return xchacha20poly1305(key, sealed.subarray(0, 24), ad).decrypt(sealed.subarray(24));
}

/** One-shot AEAD where the key is used exactly once, so key and nonce both come from the KDF. */
function sealOnce(okm56, plaintext, ad) {
  return xchacha20poly1305(okm56.subarray(0, 32), okm56.subarray(32, 56), ad).encrypt(plaintext);
}
function openOnce(okm56, ct, ad) {
  return xchacha20poly1305(okm56.subarray(0, 32), okm56.subarray(32, 56), ad).decrypt(ct);
}

// ---------- padding (hides exact message length) ----------

function bucket(n) {
  let size = 256;
  while (size < n && size < 4096) size *= 2;
  if (size < n) size = Math.ceil(n / 4096) * 4096;
  return size;
}

export function pad(data) {
  const out = new Uint8Array(bucket(data.length + 4));
  out.set(u32(data.length), 0);
  out.set(data, 4);
  return out;
}

export function unpad(padded) {
  if (padded.length < 4) throw new Error('bad padding');
  const len = readU32(padded, 0);
  if (len > padded.length - 4) throw new Error('bad padding');
  return padded.subarray(4, 4 + len);
}

// ---------- Double Ratchet ----------

function kdfRk(rk, dhOut) {
  const okm = hkdf(sha256, dhOut, rk, info('ratchet'), 64);
  return [okm.subarray(0, 32), okm.subarray(32, 64)];
}

function kdfCk(ck) {
  return [hmac(sha256, ck, Uint8Array.of(2)), hmac(sha256, ck, Uint8Array.of(1))]; // [next chain key, message key]
}

const msgKeys = (mk) => hkdf(sha256, mk, ZERO32, info('message'), 56);

function header(dhPub, pn, n) {
  return concat(dhPub, u32(pn), u32(n));
}

/** The side that sends first. `remoteDh` is the other side's handshake key. */
export function initSender(sk, ad, remoteDh) {
  const dhs = genDH();
  const [rk, cks] = kdfRk(sk, dh(dhs.priv, remoteDh));
  return { ad, rk, dhs, dhr: remoteDh, cks, ckr: null, ns: 0, nr: 0, pn: 0, skipped: [] };
}

/** The side that receives first. `dhs` is its own handshake key pair. */
export function initReceiver(sk, ad, dhs) {
  return { ad, rk: sk, dhs, dhr: null, cks: null, ckr: null, ns: 0, nr: 0, pn: 0, skipped: [] };
}

/** Returns { state, wire }. The input state is not modified. */
export function ratchetEncrypt(state, plaintext) {
  if (!state.cks) throw new Error('cannot send before the first message is received');
  const s = structuredClone(state);
  const [cks, mk] = kdfCk(s.cks);
  const hdr = header(s.dhs.pub, s.pn, s.ns);
  s.cks = cks;
  s.ns += 1;
  const ct = sealOnce(msgKeys(mk), pad(plaintext), concat(s.ad, hdr));
  return { state: s, wire: concat(hdr, ct) };
}

function skipKeys(s, until) {
  if (until < s.nr) return;
  if (until - s.nr > MAX_SKIP) throw new Error('too many skipped messages');
  if (!s.ckr) return;
  const id = b64u(s.dhr);
  while (s.nr < until) {
    const [ckr, mk] = kdfCk(s.ckr);
    s.ckr = ckr;
    s.skipped.push({ dh: id, n: s.nr, mk });
    s.nr += 1;
  }
  if (s.skipped.length > MAX_STORED_SKIPPED) s.skipped.splice(0, s.skipped.length - MAX_STORED_SKIPPED);
}

/** Returns { state, plaintext }. Throws on any failure, leaving the input state untouched. */
export function ratchetDecrypt(state, wire) {
  if (wire.length < HEADER_LEN + 16) throw new Error('message too short');
  const s = structuredClone(state);
  const hdr = wire.subarray(0, HEADER_LEN);
  const ct = wire.subarray(HEADER_LEN);
  const dhPub = hdr.subarray(0, 32);
  const pn = readU32(hdr, 32);
  const n = readU32(hdr, 36);
  const ad = concat(s.ad, hdr);

  const id = b64u(dhPub);
  const idx = s.skipped.findIndex((k) => k.dh === id && k.n === n);
  if (idx >= 0) {
    const plaintext = unpad(openOnce(msgKeys(s.skipped[idx].mk), ct, ad));
    s.skipped.splice(idx, 1);
    return { state: s, plaintext };
  }

  if (!s.dhr || !equal(dhPub, s.dhr)) {
    skipKeys(s, pn);
    s.pn = s.ns;
    s.ns = 0;
    s.nr = 0;
    s.dhr = dhPub.slice();
    [s.rk, s.ckr] = kdfRk(s.rk, dh(s.dhs.priv, s.dhr));
    s.dhs = genDH();
    [s.rk, s.cks] = kdfRk(s.rk, dh(s.dhs.priv, s.dhr));
  }
  if (n < s.nr) throw new Error('message already received');
  skipKeys(s, n);
  const [ckr, mk] = kdfCk(s.ckr);
  s.ckr = ckr;
  s.nr += 1;
  const plaintext = unpad(openOnce(msgKeys(mk), ct, ad));
  return { state: s, plaintext };
}

// ---------- pairing handshake ----------
//
// Inviter (A) publishes an encrypted bundle {IK_A, EK_A, KEM_A} on its relay and shows an invite
// code holding the mailbox address, a one-time send token and the bundle key. Scanner (B) answers
// with one message: EK_B, a KEM ciphertext, IK_B encrypted, then the first ratchet message.
// Neither identity key is ever visible to a relay.

export function genIdentity() {
  return genDH();
}

/** Inviter: create the secret invite record and the encrypted bundle to publish. */
export function createInvite(identity, sid, tok) {
  const ek = genDH();
  const kem = ml_kem768.keygen();
  const bundleKey = randomBytes(32);
  const bundle = seal(bundleKey, pack({ v: 1, ik: identity.pub, ek: ek.pub, kem: kem.publicKey }), concat(info('bundle'), lp(sid, tok)));
  return { record: { tok, ek, kemSecret: kem.secretKey, kemPublic: kem.publicKey, bundleKey }, bundle };
}

export function encodeInvite(relayOrigin, sid, tok, bundleKey) {
  return `${relayOrigin}/#i=${b64u(concat(Uint8Array.of(1), sid, tok, bundleKey))}`;
}

export function parseInvite(link) {
  let url;
  try { url = new URL(String(link).trim()); } catch { throw new Error('That is not a Deadrop invite.'); }
  const m = /^#i=([A-Za-z0-9_-]+)$/.exec(url.hash);
  if (!m || (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1')) throw new Error('That is not a Deadrop invite.');
  const raw = unb64u(m[1]);
  if (raw.length !== 65 || raw[0] !== 1) throw new Error('This invite is from an unsupported version.');
  return { relay: url.origin, sid: raw.slice(1, 17), tok: raw.slice(17, 33), bundleKey: raw.slice(33, 65) };
}

function openBundle(invite, bundle) {
  const b = unpack(open(invite.bundleKey, bundle, concat(info('bundle'), lp(invite.sid, invite.tok))));
  if (b.v !== 1 || b.ik?.length !== 32 || b.ek?.length !== 32 || b.kem?.length !== 1184) throw new Error('bad invite bundle');
  return b;
}

const transcript = (sid, tok, ikA, ekA, kemA, ekB, kemCt) => sha256(lp(info('handshake'), sid, tok, ikA, ekA, kemA, ekB, kemCt));
const sessionAd = (ikA, ikB) => concat(info('ad'), ikA, ikB);

/** Scanner: returns { prefix, state, theirIk }. Send `prefix || first ratchet message` as a TYPE_HANDSHAKE. */
export function initiate(identity, invite, bundleBytes) {
  const b = openBundle(invite, bundleBytes);
  const ekB = genDH();
  const { cipherText: kemCt, sharedSecret: ss } = ml_kem768.encapsulate(b.kem);
  const th = transcript(invite.sid, invite.tok, b.ik, b.ek, b.kem, ekB.pub, kemCt);
  const dh1 = dh(ekB.priv, b.ek);
  const encIk = sealOnce(hkdf(sha256, concat(dh1, ss), th, info('hs0'), 56), identity.pub, th);
  const dh2 = dh(identity.priv, b.ek);
  const dh3 = dh(ekB.priv, b.ik);
  const sk = hkdf(sha256, concat(dh1, dh2, dh3, ss), sha256(concat(th, identity.pub)), info('hs1'), 32);
  const state = initSender(sk, sessionAd(b.ik, identity.pub), b.ek);
  return { prefix: concat(ekB.pub, kemCt, encIk), state, theirIk: b.ik };
}

const HS_PREFIX_LEN = 32 + 1088 + 48;

/** Inviter: process a handshake message. Returns { state, theirIk, rest } where rest is the first ratchet message. */
export function respond(identity, record, sid, body) {
  if (body.length < HS_PREFIX_LEN + HEADER_LEN + 16) throw new Error('handshake too short');
  const ekB = body.subarray(0, 32);
  const kemCt = body.subarray(32, 32 + 1088);
  const encIk = body.subarray(32 + 1088, HS_PREFIX_LEN);
  const ss = ml_kem768.decapsulate(kemCt, record.kemSecret);
  const th = transcript(sid, record.tok, identity.pub, record.ek.pub, record.kemPublic, ekB, kemCt);
  const dh1 = dh(record.ek.priv, ekB);
  const ikB = openOnce(hkdf(sha256, concat(dh1, ss), th, info('hs0'), 56), encIk, th);
  const dh2 = dh(record.ek.priv, ikB);
  const dh3 = dh(identity.priv, ekB);
  const sk = hkdf(sha256, concat(dh1, dh2, dh3, ss), sha256(concat(th, ikB)), info('hs1'), 32);
  const state = initReceiver(sk, sessionAd(identity.pub, ikB), record.ek);
  return { state, theirIk: ikB, rest: body.subarray(HS_PREFIX_LEN) };
}

/** 60 digits both people can compare to rule out an interception during pairing. */
export function safetyNumber(ikMine, ikTheirs) {
  let a = ikMine, b = ikTheirs;
  for (let i = 0; i < 32; i++) { if (a[i] !== b[i]) { if (a[i] > b[i]) [a, b] = [b, a]; break; } }
  const okm = hkdf(sha256, concat(a, b), ZERO32, info('safety'), 60);
  const groups = [];
  for (let i = 0; i < 12; i++) {
    let v = 0;
    for (let j = 0; j < 5; j++) v = (v * 256 + okm[i * 5 + j]) % 100000;
    groups.push(String(v).padStart(5, '0'));
  }
  return groups;
}

// ---------- vault (passphrase to storage key) ----------

export const KDF_DEFAULT = { m: 32768, t: 3, p: 1 }; // Argon2id: 32 MiB, 3 passes

export async function deriveKek(passphrase, salt, params) {
  return argon2idAsync(utf8(passphrase.normalize('NFKC')), salt, { ...params, dkLen: 32, asyncTick: 20 });
}

export const storeKey = (mk) => hkdf(sha256, mk, ZERO32, info('store'), 32);

export { sha256 };
