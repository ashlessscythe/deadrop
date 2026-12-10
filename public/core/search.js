// Search across chats, messages, notes and lists. Pure functions, no DOM, no storage, no network.
//
// Everything is searched on the device: the app decrypts the vault's messages and notes into memory when
// search opens (core/store.js already holds them encrypted) and matches them here. Nothing about a search,
// not even that one happened, leaves the device, and no index is written to storage.
//
// Matching ignores case and accents and formatting markers. Several words must all appear, in any order,
// anywhere in the same message or note. A message hidden from us (another pair's private thread in a group)
// is never a result.

import { plain } from './format.js';
import { place } from './threads.js';

export const MAX_MESSAGES = 200;   // newest first
export const MAX_NOTES = 50;
const SNIPPET = 90;                // characters of context in a result line

/** Lower case, accents dropped. Keeps one character per input character so match positions line up. */
export function fold(s) {
  let out = '';
  for (const ch of String(s || '')) {
    const bare = ch.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
    const low = ch.toLowerCase();
    out += bare.length === ch.length ? bare : low.length === ch.length ? low : ch;
  }
  return out;
}

/** The words of a query, folded, longest first (so a snippet centres on the most telling one). */
export function terms(query) {
  const words = [...new Set(fold(query).split(/\s+/).filter(Boolean))];
  return words.sort((a, b) => b.length - a.length).slice(0, 8);
}

/** True when every term appears in `text`. */
export function matches(text, ts) {
  if (!ts.length) return false;
  const f = fold(text);
  return ts.every((t) => f.includes(t));
}

/**
 * A one-line excerpt of `text` around the first hit, as runs: strings, and { hit } for matched parts.
 * Long text is cut with an ellipsis so the hit shows even in the middle of a long message.
 */
export function snippet(text, ts, width = SNIPPET) {
  const line = String(text || '').replace(/\s+/g, ' ').trim();
  const f = fold(line);
  let first = -1;
  for (const t of ts) { const i = f.indexOf(t); if (i >= 0 && (first < 0 || i < first)) first = i; }
  let start = 0, end = line.length;
  if (line.length > width) {
    start = Math.max(0, Math.min(first - Math.floor(width / 3), line.length - width));
    // Start at a word when the cut is not at the beginning.
    if (start > 0) { const sp = line.indexOf(' ', start); if (sp >= 0 && sp < start + 15 && sp < first) start = sp + 1; }
    end = Math.min(line.length, start + width);
  }
  const part = line.slice(start, end), pf = f.slice(start, end);
  // Mark every place any term matches, merging overlaps.
  const spans = [];
  for (const t of ts) for (let i = pf.indexOf(t); i >= 0; i = pf.indexOf(t, i + 1)) spans.push([i, i + t.length]);
  spans.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const s of spans) { const last = merged[merged.length - 1]; if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]); else merged.push([...s]); }
  const runs = [];
  if (start > 0) runs.push('…');
  let at = 0;
  for (const [a, b] of merged) { if (a > at) runs.push(part.slice(at, a)); runs.push({ hit: part.slice(a, b) }); at = b; }
  if (at < part.length) runs.push(part.slice(at));
  if (end < line.length) runs.push('…');
  return runs;
}

/** What a message can be found by: its text without markers, and a file's name. */
export function messageText(m) {
  return [plain(m.body || ''), m.file?.name || ''].filter(Boolean).join(' ');
}

/**
 * Build what message search runs over from vault records.
 * `entries` are [key, message] pairs from the 'messages' store (key `<cid>:<message id>`), and
 * `isGroup(cid)` says whether a conversation is a group. Returns a Map of key -> { cid, m, text }.
 */
export function messageIndex(entries, isGroup) {
  const byCid = new Map();
  for (const [key, m] of entries) {
    const cut = typeof key === 'string' ? key.lastIndexOf(':') : -1;
    if (cut <= 0 || !m || typeof m !== 'object') continue;
    const cid = key.slice(0, cut);
    if (!byCid.has(cid)) byCid.set(cid, []);
    byCid.get(cid).push(m);
  }
  const out = new Map();
  for (const [cid, list] of byCid) {
    const group = !!isGroup(cid);
    const byId = new Map(list.map((m) => [m.id, m]));
    for (const m of list) addMessage(out, cid, m, group ? byId : null);
  }
  return out;
}

/**
 * Add or replace one message in an index made by messageIndex. `byId` (the chat's messages by id) is needed
 * in a group to leave out other people's private threads; pass null in a one-to-one chat.
 */
export function addMessage(index, cid, m, byId = null) {
  const key = cid + ':' + m.id;
  if (m.from === 'sys' || (byId && place(m, byId, true)?.hidden)) { index.delete(key); return; }
  const text = messageText(m);
  if (!text) { index.delete(key); return; }
  index.set(key, { cid, m, text });
}

/** Messages matching `query`, newest first. `keep(cid)` drops chats that are gone. */
export function searchMessages(index, query, { keep = () => true, limit = MAX_MESSAGES } = {}) {
  const ts = terms(query);
  if (!ts.length) return { hits: [], more: false };
  const hits = [];
  for (const r of index.values()) if (keep(r.cid) && matches(r.text, ts)) hits.push(r);
  hits.sort((a, b) => b.m.ts - a.m.ts);
  return { hits: hits.slice(0, limit).map((r) => ({ ...r, runs: snippet(r.text, ts) })), more: hits.length > limit };
}

/** The parts of a note that search looks at, each as plain text. */
export function noteParts(n) {
  const parts = [];
  if (n.title) parts.push({ where: 'title', text: n.title });
  if (n.body) parts.push({ where: 'body', text: plain(n.body) });
  for (const it of n.items || []) if (it.text) parts.push({ where: 'item', text: it.text });
  for (const r of n.replies || []) if (r.body) parts.push({ where: 'reply', text: plain(r.body) });
  for (const f of n.files || []) if (f.name) parts.push({ where: 'file', text: f.name });
  return parts;
}

/**
 * Notes and lists matching `query`, most recently changed first. Every word must appear somewhere in the
 * note (title, body, list items, replies or file names). The excerpt comes from the part with the most hits.
 */
export function searchNotes(notes, query, { limit = MAX_NOTES } = {}) {
  const ts = terms(query);
  if (!ts.length) return { hits: [], more: false };
  const hits = [];
  for (const n of notes) {
    const parts = noteParts(n);
    if (!matches(parts.map((p) => p.text).join('\n'), ts)) continue;
    let best = null, bestScore = 0;
    for (const p of parts) {
      const f = fold(p.text);
      const score = ts.filter((t) => f.includes(t)).length;
      if (score > bestScore) { best = p; bestScore = score; }
    }
    hits.push({ n, where: best?.where || 'title', runs: best && best.where !== 'title' ? snippet(best.text, ts) : null });
  }
  hits.sort((a, b) => b.n.updatedAt - a.n.updatedAt);
  return { hits: hits.slice(0, limit), more: hits.length > limit };
}

/** Chats whose name matches. `chats` are { cid, name } pairs. */
export function searchChats(chats, query) {
  const ts = terms(query);
  if (!ts.length) return [];
  return chats.filter((c) => matches(c.name, ts));
}
