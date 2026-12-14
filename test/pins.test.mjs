// node test/pins.test.mjs
// Pinned chats come first, newest pin on top; the rest by their newest message (docs/SYNC.md, O9).
import assert from 'node:assert/strict';
import { listOrder } from '../public/core/pins.js';

const chat = (id, ts, pin) => ({ id, createdAt: 1, last: ts ? { ts } : null, ...(pin ? { pin } : {}) });

const order = (list) => listOrder(list).map((c) => c.id);
assert.deepEqual(order([chat('a', 10), chat('b', 30), chat('c', 20)]), ['b', 'c', 'a'], 'unpinned: newest message first');
assert.deepEqual(order([chat('a', 10, 500), chat('b', 30), chat('c', 20, 900)]), ['c', 'a', 'b'], 'pinned first, newest pin on top');
assert.deepEqual(order([chat('a', 99, 500), chat('c', 1, 900)]), ['c', 'a'], 'a new message does not move a pinned chat above a newer pin');
assert.deepEqual(order([{ id: 'g', createdAt: 50, last: null }, chat('a', 40)]), ['g', 'a'], 'a chat with no messages sorts by when it was made');
const input = [chat('a', 1), chat('b', 2, 3)];
listOrder(input);
assert.deepEqual(input.map((c) => c.id), ['a', 'b'], 'does not reorder the caller\'s array');
console.log('pins tests passed');
