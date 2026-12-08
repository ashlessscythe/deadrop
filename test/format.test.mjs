// Message formatting: the marker parser that both sending and rendering rely on.
import assert from 'node:assert/strict';
import { inline, blocks, plain, hasFormat } from '../public/core/format.js';

assert.deepEqual(inline('plain text'), ['plain text']);
assert.deepEqual(inline('a *bold* b'), ['a ', { t: 'b', kids: ['bold'] }, ' b']);
assert.deepEqual(inline('_it_'), [{ t: 'i', kids: ['it'] }]);
assert.deepEqual(inline('*bold _and it_*!'), [{ t: 'b', kids: ['bold ', { t: 'i', kids: ['and it'] }] }, '!']);
assert.deepEqual(inline('~gone~ `x*y*`'), [{ t: 's', kids: ['gone'] }, ' ', { t: 'code', kids: ['x*y*'] }]);
// Things that are not formatting stay as typed.
for (const s of ['snake_case_name', '2 * 3 * 4', 'a* b*', '**', '*not closed', 'file_name.txt', 'x*y*z', '*a\nb*']) {
  assert.deepEqual(inline(s).filter((r) => typeof r !== 'string'), [], s);
}

assert.deepEqual(blocks('hi\nthere'), [{ t: 'p', text: 'hi\nthere' }]);
assert.deepEqual(blocks('Shopping:\n- milk\n- *eggs*\n\nthanks'), [
  { t: 'p', text: 'Shopping:' }, { t: 'ul', items: ['milk', '*eggs*'], start: undefined }, { t: 'p', text: 'thanks' }]);
assert.deepEqual(blocks('3. c\n4. d'), [{ t: 'ol', items: ['c', 'd'], start: 3 }]);
assert.deepEqual(blocks('> said\n> this'), [{ t: 'quote', text: 'said\nthis' }]);
assert.deepEqual(blocks('-not a bullet\n- '), [{ t: 'p', text: '-not a bullet\n- ' }]);

assert.equal(plain('*Hi* _you_\n- a\n- b'), 'Hi you\n• a\n• b');
assert.equal(plain(''), '');
assert.equal(hasFormat('just words'), false);
assert.equal(hasFormat('- item'), true);
assert.equal(hasFormat('a *b*'), true);
console.log('format ok');
