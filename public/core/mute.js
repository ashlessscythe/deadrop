// Muted chats (docs/SYNC.md, O11). Pure functions, no DOM, no storage.
// A chat record holds `mute`: the time it ends, or FOREVER. A mute that has run out needs no clean-up:
// it simply stops counting.

export const FOREVER = 8640000000000000;   // the last time a Date can hold
export const MUTE_CHOICES = [
  { label: '1 hour', ms: 3600e3 },
  { label: '1 day', ms: 86400e3 },
  { label: 'Always', ms: 0 },
];
const MINUTE = 60e3;

/** When a mute chosen now ends, on a whole minute so the relay is never given a precise time. */
export const muteUntil = (ms, now = Date.now()) => (ms ? Math.ceil((now + ms) / MINUTE) * MINUTE : FOREVER);

/** A stored or received mute time: 0 (not muted) up to FOREVER. */
export const validMute = (v) => Number.isSafeInteger(v) && v >= 0 && v <= FOREVER;

export const isMuted = (c, now = Date.now()) => !!c && validMute(c.mute) && c.mute > now;

/** Milliseconds until the next of these chats' timed mutes ends, or null. */
export function nextMuteEnd(chats, now = Date.now()) {
  let next = null;
  for (const c of chats) if (isMuted(c, now) && c.mute !== FOREVER && (next === null || c.mute < next)) next = c.mute;
  return next === null ? null : next - now;
}
