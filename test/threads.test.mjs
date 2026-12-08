// node test/threads.test.mjs: thread links and the reply tree.
import assert from 'node:assert/strict';
import { readLinks, replyLinks, place, threadOf, threadsOf, threadMembers } from '../public/core/threads.js';

const id = (n) => String(n).padStart(22, 'a');
const m = (n, ts, extra = {}) => ({ id: id(n), ts, from: 'them', body: String(n), ...extra });

// Messages from before the tree existed: `re` alone means a reply in a thread rooted there.
assert.equal(threadOf(m(2, 2, { re: id(1) })), id(1));
assert.equal(threadOf(m(2, 2, { re: id(1), q: 1 })), null, 'a quote is not a thread reply');
assert.equal(threadOf(m(3, 3, { re: id(2), th: id(1) })), id(1));
assert.equal(threadOf(m(1, 1)), null);

// Replying: to a quote-only message in a thread, the thread root is the message itself.
assert.deepEqual(replyLinks(m(1, 1), true), { re: id(1), th: id(1) });
assert.deepEqual(replyLinks(m(3, 3, { re: id(2), th: id(1) }), true), { re: id(3), th: id(1) });
assert.deepEqual(replyLinks(m(1, 1), false), { re: id(1), q: 1 });
assert.deepEqual(replyLinks(null, true), {});

// Incoming payloads: only well-formed ids survive, and `q` only means something without a thread.
assert.deepEqual(readLinks({ re: id(1), th: id(2) }), { re: id(1), th: id(2) });
assert.deepEqual(readLinks({ re: id(1), q: 1 }), { re: id(1), q: 1 });
assert.deepEqual(readLinks({ re: id(1), th: id(2), q: 1 }), { re: id(1), th: id(2) });
assert.deepEqual(readLinks({ re: 'x', th: 5, q: 1 }), {});

// Threads in a conversation.
const msgs = [m(1, 1), m(2, 2, { re: id(1), th: id(1) }), m(3, 3, { re: id(2), th: id(1) }), m(4, 4, { re: id(2), th: id(1) }),
  m(5, 5, { re: id(3), th: id(1) }), m(6, 6, { re: id(1), q: 1 }), m(7, 7), m(8, 8, { re: id(7) })];
const t = threadsOf(msgs);
assert.deepEqual([...t.keys()].sort(), [id(1) + '|', id(7) + '|']);
assert.equal(t.get(id(1) + '|').count, 4);
assert.equal(t.get(id(1) + '|').last, 5);

// A thread's messages, in order, whatever they reply to.
assert.deepEqual(threadMembers(msgs, id(1), null).map((x) => x.body), ['1', '2', '3', '4', '5']);

// Groups: a thread is private between the author of the root and one replier.
const ik = (c) => c.repeat(43), A = ik('A'), B = ik('B'), C = ik('C');
const g = (n, ts, from, extra = {}) => ({ id: id(n), ts, from, body: String(n), ...extra });
const byId = (l) => new Map(l.map((x) => [x.id, x]));
// Replying in a thread to someone else's message goes to them only; to your own main-chat message it is a quote.
assert.deepEqual(replyLinks(g(1, 1, A), true, { group: true, byId: byId([g(1, 1, A)]) }), { re: id(1), th: id(1), pr: A });
assert.deepEqual(replyLinks(g(1, 1, 'me'), true, { group: true, byId: byId([g(1, 1, 'me')]) }), { re: id(1), q: 1 });
const inThread = g(2, 2, 'me', { re: id(1), th: id(1), pr: A });
assert.deepEqual(replyLinks(inThread, true, { group: true, byId: byId([inThread]) }), { re: id(2), th: id(1), pr: A });
// Seen from the author of the root (me): threads with A and with B are separate.
const root = g(1, 1, 'me');
const gm = [root, g(2, 2, A, { re: id(1), th: id(1), pr: A }), g(3, 3, B, { re: id(1), th: id(1), pr: B }), g(4, 4, 'me', { re: id(2), th: id(1), pr: A })];
const gt = threadsOf(gm, true);
assert.deepEqual([...gt.keys()].sort(), [id(1) + '|' + A, id(1) + '|' + B].sort());
assert.equal(gt.get(id(1) + '|' + A).count, 2);
assert.deepEqual(threadMembers(gm, id(1), A, true).map((x) => x.body), ['1', '2', '4']);
assert.deepEqual(threadMembers(gm, id(1), B, true).map((x) => x.body), ['1', '3']);
// Threads from before they were private: kept only where I am the replier or the author of the root.
const old = [g(1, 1, A), g(2, 2, 'me', { re: id(1) }), g(3, 3, B, { re: id(1) }), g(5, 5, 'me'), g(6, 6, A, { re: id(5) }), g(7, 7, B, { re: id(1) })];
assert.equal(place(old[1], byId(old), true).peer, A);
assert.equal(place(old[2], byId(old), true).hidden, true, 'a legacy thread between two other people stays hidden');
assert.equal(place(old[4], byId(old), true).peer, A);
assert.deepEqual([...threadsOf(old, true).keys()].sort(), [id(1) + '|' + A, id(5) + '|' + A].sort());
console.log('threads: ok');
