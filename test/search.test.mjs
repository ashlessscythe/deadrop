// node test/search.test.mjs: on-device search over messages, notes and chat names (core/search.js).
import assert from 'node:assert/strict';
import { fold, terms, matches, snippet, messageIndex, addMessage, searchMessages, searchNotes, searchChats } from '../public/core/search.js';

const id = (n) => String(n).padStart(22, 'a');
const m = (n, ts, body, extra = {}) => ({ id: id(n), ts, from: 'them', body, reactions: {}, ...extra });
const text = (runs) => runs.map((r) => (typeof r === 'string' ? r : r.hit)).join('');
const hits = (runs) => runs.filter((r) => typeof r !== 'string').map((r) => r.hit);

// Folding keeps positions: one output unit per input unit.
for (const s of ['Café Über', 'İstanbul', 'straße', 'emoji 🎉 ok', 'ÅNGSTRÖM']) assert.equal(fold(s).length, s.length, s);
assert.equal(fold('Café ÜBER'), 'cafe uber');

// Terms: folded, unique, longest first.
assert.deepEqual(terms('  Pizza  café pizza '), ['pizza', 'cafe']);
assert.deepEqual(terms('   '), []);

// Every word must be there, in any order, accents and case ignored.
assert.ok(matches('Meet at the Café at noon', terms('noon cafe')));
assert.ok(!matches('Meet at the Café at noon', terms('noon pizza')));
assert.ok(!matches('anything', []));

// Snippets mark the hits and keep the original text.
const r = snippet('Meet at the Café at noon', terms('cafe'));
assert.equal(text(r), 'Meet at the Café at noon');
assert.deepEqual(hits(r), ['Café']);
const long = 'word '.repeat(60) + 'needle in the middle ' + 'more '.repeat(60);
const rl = snippet(long, terms('needle'), 60);
assert.equal(rl[0], '…', 'cut at the start');
assert.equal(rl[rl.length - 1], '…', 'cut at the end');
assert.deepEqual(hits(rl), ['needle']);
assert.ok(text(rl).length <= 64);
assert.deepEqual(hits(snippet('aaa', terms('a aa'))), ['aaa'], 'overlapping hits merge');

// Message index: system notices, empty messages and other pairs' private threads are left out.
const entries = [
  ['c1:' + id(1), m(1, 1, 'Lunch at *Rosa\'s* tomorrow?')],
  ['c1:' + id(2), m(2, 2, '', { file: { name: 'menu-rosa.pdf' } })],
  ['c1:' + id(3), m(3, 3, 'Safety number changed', { from: 'sys' })],
  ['c1:' + id(4), m(4, 4, '')],
  ['g_x:' + id(5), m(5, 5, 'Rosa is closed', { from: 'ikA' })],
  ['g_x:' + id(6), m(6, 6, 'rosa? which one', { from: 'ikB', re: id(5), th: id(5) })],   // between A and B: hidden from us
  ['g_x:' + id(7), m(7, 7, 'rosa on 5th', { from: 'me', re: id(5), th: id(5), pr: 'ikA' })],
];
const idx = messageIndex(entries, (cid) => cid.startsWith('g_'));
assert.deepEqual([...idx.keys()].sort(), ['c1:' + id(1), 'c1:' + id(2), 'g_x:' + id(5), 'g_x:' + id(7)]);

let res = searchMessages(idx, 'rosa');
assert.deepEqual(res.hits.map((x) => x.m.id), [id(7), id(5), id(2), id(1)], 'newest first');
assert.equal(res.more, false);
assert.deepEqual(hits(res.hits[3].runs), ['Rosa'], 'formatting markers are not part of the text');
assert.equal(text(res.hits[3].runs), "Lunch at Rosa's tomorrow?");
assert.deepEqual(searchMessages(idx, 'menu pdf').hits.map((x) => x.m.id), [id(2)], 'file names are searched');
assert.deepEqual(searchMessages(idx, 'rosa', { keep: (cid) => cid !== 'g_x' }).hits.map((x) => x.cid), ['c1', 'c1'], 'gone chats dropped');
res = searchMessages(idx, 'rosa', { limit: 2 });
assert.equal(res.hits.length, 2);
assert.equal(res.more, true);
assert.deepEqual(searchMessages(idx, '').hits, []);

// Keeping the index current: an edit replaces, a message turned empty goes.
addMessage(idx, 'c1', m(1, 1, 'Lunch at Luigi\'s instead'));
assert.deepEqual(searchMessages(idx, 'luigi').hits.map((x) => x.m.id), [id(1)]);
assert.ok(!searchMessages(idx, 'rosa').hits.some((x) => x.m.id === id(1)));
addMessage(idx, 'c1', m(1, 1, ''));
assert.ok(!idx.has('c1:' + id(1)));

// Notes: title, body, list items, replies and file names; every word somewhere in the note.
const notes = [
  { id: id(10), kind: 'note', title: 'Trip', body: 'Book the *ferry* to Naxos', items: [], replies: [{ id: id(11), body: 'ferry leaves at 7' }], files: [], updatedAt: 5 },
  { id: id(12), kind: 'list', title: 'Groceries', body: '', items: [{ id: id(13), text: 'Jalapeños', done: false }], replies: [], files: [{ id: id(14), name: 'receipt.jpg' }], updatedAt: 9 },
  { id: id(15), kind: 'note', title: 'Ferry times', body: '', items: [], replies: [], files: [], updatedAt: 1 },
];
let nr = searchNotes(notes, 'ferry');
assert.deepEqual(nr.hits.map((x) => x.n.id), [id(10), id(15)], 'most recently changed first');
assert.equal(nr.hits[0].where, 'body');
assert.equal(text(nr.hits[0].runs), 'Book the ferry to Naxos');
assert.equal(nr.hits[1].where, 'title');
assert.equal(nr.hits[1].runs, null, 'a title hit needs no excerpt');
assert.deepEqual(searchNotes(notes, 'jalapenos').hits.map((x) => x.where), ['item']);
assert.deepEqual(searchNotes(notes, 'receipt').hits.map((x) => x.where), ['file']);
assert.deepEqual(searchNotes(notes, 'trip naxos').hits.map((x) => x.n.id), [id(10)], 'words across title and body');
assert.deepEqual(searchNotes(notes, 'trip groceries').hits, []);

// Chats by name.
assert.deepEqual(searchChats([{ cid: 'c1', name: 'Zoë' }, { cid: 'g_x', name: 'Book club' }], 'zoe').map((c) => c.cid), ['c1']);

console.log('search tests passed');
