// Threads. Pure functions, no DOM, no storage.
//
// A message carries up to three links:
//   re  the message it answers (its parent)
//   th  the root of the thread it belongs to; every message in a thread has one
//   q   1 when `re` is only a quote in the main chat and the message is not in a thread
// Messages from before threads had a tree have `re` and neither `th` nor `q`: they were replies in a
// thread rooted at `re`, and still are (see `threadOf`).

export const ID_RE = /^[A-Za-z0-9_-]{22}$/;

/** Read the links off an incoming payload, keeping only well-formed ids. */
export function readLinks(p) {
  const out = {};
  if (typeof p.re === 'string' && ID_RE.test(p.re)) out.re = p.re;
  if (typeof p.th === 'string' && ID_RE.test(p.th)) out.th = p.th;
  if (p.q === 1 && out.re && !out.th) out.q = 1;
  return out;
}

/**
 * Where a message lives. null for a message in the main chat; otherwise { root, peer, hidden }.
 * In a group a thread is a private conversation between two people (the author of the root and one
 * replier), so `peer` is the other person's identity key as seen from this device, and a message that
 * is not between us and someone is `hidden`. In a one-to-one chat `peer` is always null.
 * `byId` maps message ids to messages and `group` says whether this is a group.
 */
export function place(m, byId, group) {
  const root = threadOf(m);
  if (!root) return null;
  if (!group) return { root, peer: null, hidden: false };
  if (m.pr) return { root, peer: m.pr, hidden: false };
  // Threads made before they were private: they belong to the replier and the author of the root.
  const r = byId.get(root);
  const a = m.from, b = r?.from;
  if (a === 'me' && b && b !== 'me') return { root, peer: b, hidden: false };
  if (b === 'me' && a !== 'me') return { root, peer: a, hidden: false };
  return { root, peer: null, hidden: true };
}

/**
 * Links for a new reply to `parent`. `inThread` puts it in a thread; otherwise it is a quote.
 * In a group a thread reply goes to one person, so the parent must be someone else's message or already
 * inside a thread; replying in a thread to your own main-chat message falls back to a quote.
 */
export function replyLinks(parent, inThread, { group = false, byId = new Map() } = {}) {
  if (!parent) return {};
  if (!inThread) return { re: parent.id, q: 1 };
  if (!group) return { re: parent.id, th: threadOf(parent) || parent.id };
  const at = place(parent, byId, true);
  if (at) return at.peer ? { re: parent.id, th: at.root, pr: at.peer } : { re: parent.id, q: 1 };
  return parent.from !== 'me' && parent.from !== 'sys' ? { re: parent.id, th: parent.id, pr: parent.from } : { re: parent.id, q: 1 };
}

/** Root id of the thread a message is a reply in, or null for a message that is not a thread reply. */
export function threadOf(m) {
  if (m.th) return m.th;
  return m.re && !m.q ? m.re : null;
}

/** The threads this device can see: key -> { root, peer, count, last }, key being `${root}|${peer || ''}`. */
export function threadsOf(msgs, group = false) {
  const byId = new Map(msgs.map((m) => [m.id, m]));
  const out = new Map();
  for (const m of msgs) {
    const at = place(m, byId, group);
    if (!at || at.hidden) continue;
    const key = at.root + '|' + (at.peer || '');
    const t = out.get(key) || { key, root: at.root, peer: at.peer, count: 0, unread: 0, last: 0 };
    t.count += 1; if (m.read === false && m.from !== 'me') t.unread += 1; t.last = Math.max(t.last, m.ts);
    out.set(key, t);
  }
  return out;
}

/** The root and the replies of one thread, in the order of `msgs` (pass them oldest first). */
export function threadMembers(msgs, root, peer, group = false) {
  const byId = new Map(msgs.map((m) => [m.id, m]));
  return msgs.filter((m) => {
    if (m.id === root) return true;
    const at = place(m, byId, group);
    return at && !at.hidden && at.root === root && at.peer === peer;
  });
}
