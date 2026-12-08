// Group rules with no storage, network or DOM, so they can be unit-tested on their own.
//
// A group has no server-side state and no group key: every message is fanned out over the existing
// 1:1 sessions. What makes something "a group" is only the roster each member holds, and the roster
// is only ever accepted from the admin's identity key. Everything here treats its input as hostile.

import { b64u, unb64u } from './bytes.js';

export const MAX_MEMBERS = 16;
const MAX_NAME = 48;
const GID_RE = /^[A-Za-z0-9_-]{22}$/;
const IK_RE = /^[A-Za-z0-9_-]{43}$/;

export const convId = (gid) => 'g_' + gid;
/** Contact ids are 22 characters, group conversation ids are 'g_' plus 22, so the two never collide. */
export const isGroupId = (cid) => typeof cid === 'string' && cid.length === 24 && cid.startsWith('g_') && GID_RE.test(cid.slice(2));
export const isGid = (g) => typeof g === 'string' && GID_RE.test(g);

/** An identity key as canonical base64url (32 bytes). Rejects other spellings of the same bytes. */
export function isIk(s) {
  if (typeof s !== 'string' || !IK_RE.test(s)) return false;
  try { const raw = unb64u(s); return raw.length === 32 && b64u(raw) === s; } catch { return false; }
}

const cleanName = (s) => (typeof s === 'string' ? s.slice(0, MAX_NAME) : '');

/** Validate a received `g-state` payload. Returns a clean snapshot, or null if anything is off. */
export function parseState(p, ttlChoices) {
  if (!p || typeof p !== 'object' || !isGid(p.g) || !isIk(p.admin)) return null;
  if (!Number.isSafeInteger(p.rev) || p.rev < 1) return null;
  if (!ttlChoices.includes(p.ttl)) return null;
  if (!Array.isArray(p.members) || p.members.length < 1 || p.members.length > MAX_MEMBERS) return null;
  const seen = new Set();
  const members = [];
  for (const m of p.members) {
    if (!m || typeof m !== 'object' || !isIk(m.ik) || seen.has(m.ik)) return null;
    seen.add(m.ik);
    members.push({ ik: m.ik, name: cleanName(m.name) });
  }
  if (!seen.has(p.admin)) return null;
  return { gid: p.g, name: cleanName(p.name), admin: p.admin, members, rev: p.rev, ttl: p.ttl };
}

/**
 * Decide what to do with a snapshot that arrived over the session with `fromIk`.
 * `held` is the group we already store, if any. Returns 'create', 'update' or null (ignore).
 */
export function stateVerdict(held, snap, fromIk, myIk) {
  if (!snap || snap.admin !== fromIk || fromIk === myIk) return null;   // only the admin speaks for the roster
  if (held) {
    if (held.admin !== fromIk || held.closed) return null;              // the admin never changes; a closed group stays closed
    return snap.rev > held.rev ? 'update' : null;                        // stale or replayed
  }
  return snap.members.some((m) => m.ik === myIk) ? 'create' : null;     // never learn about groups we are not in
}

export const isMember = (group, ik) => !!group && group.members.some((m) => m.ik === ik);

/** False once we left, were removed, or the admin left (which makes the group read-only for everyone). */
const active = (group) => !!group && !group.left && !group.removed && !group.closed;
/** Also false while `asked`: we were added but have not agreed to join yet. */
export const canPost = (group) => active(group) && !group.asked;

/** Whether a payload tagged with this group may be accepted from the session with `fromIk`. */
export const acceptsFrom = (group, fromIk) => active(group) && isMember(group, fromIk);

/** Of two strangers, the one with the lower identity key (byte order) creates the invite. */
export function offers(myIk, theirIk) {
  const a = unb64u(myIk), b = unb64u(theirIk);
  for (let i = 0; i < 32; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

/** Roster changes between two member lists, as identity keys. */
export function diffMembers(before, after) {
  const was = new Set(before.map((m) => m.ik)), now = new Set(after.map((m) => m.ik));
  return { added: after.filter((m) => !was.has(m.ik)), removed: before.filter((m) => !now.has(m.ik)) };
}
