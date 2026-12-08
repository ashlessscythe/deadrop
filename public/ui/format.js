// Text formatting: *bold*, _italic_, ~strike~, `code`, "- " bullets, "1. " numbered lists and "> " quotes.
//
// Formatting travels as these plain-text markers, so anyone on an older app (or with formatting off)
// still reads tidy text. Rendering only ever builds elements and text nodes, never HTML from a message.

import { h } from './dom.js';
import { inline, blocks, BULLET, NUMBER, QUOTE } from '../core/format.js';

export { plain, hasFormat } from '../core/format.js';

const TAGS = { b: 'strong', i: 'em', s: 's', code: 'code' };
const runs = (list) => list.map((r) => (typeof r === 'string' ? r : h(TAGS[r.t], {}, runs(r.kids))));

/** A message body as elements. Plain text stays a single text node. */
export function rich(text) {
  const bs = blocks(text);
  if (bs.length === 1 && bs[0].t === 'p') {
    const r = inline(bs[0].text);
    return r.length === 1 && typeof r[0] === 'string' ? r[0] : runs(r);
  }
  return bs.map((b) => {
    if (b.t === 'ul') return h('ul', { class: 'fmt-list' }, b.items.map((x) => h('li', {}, runs(inline(x)))));
    if (b.t === 'ol') return h('ol', { class: 'fmt-list', start: b.start !== 1 ? b.start : null }, b.items.map((x) => h('li', {}, runs(inline(x)))));
    if (b.t === 'quote') return h('blockquote', { class: 'fmt-quote' }, runs(inline(b.text)));
    return h('div', {}, runs(inline(b.text)));
  });
}

// ---------- editing ----------

/** Replace [start, end) with text, keeping the platform's undo where it can, then select [a, b). */
function replace(input, start, end, text, a, b) {
  input.focus();
  input.setSelectionRange(start, end);
  let ok = false;
  try { ok = document.execCommand('insertText', false, text); } catch { /* not supported */ }
  if (!ok || input.value.slice(start, start + text.length) !== text) input.setRangeText(text, start, end);
  input.setSelectionRange(a, b);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

/** Wrap the selection in a marker, or take the marker off when it is already there. */
export function toggleWrap(input, mark) {
  let { selectionStart: s, selectionEnd: e, value: v } = input;
  while (s < e && /\s/.test(v[s])) s++;
  while (e > s && /\s/.test(v[e - 1])) e--;
  const n = mark.length;
  if (s === e) {
    // Nothing selected: put the caret between a fresh pair, or step out of an empty pair.
    if (v.slice(s - n, s) === mark && v.slice(s, s + n) === mark) return replace(input, s - n, s + n, '', s - n, s - n);
    return replace(input, s, e, mark + mark, s + n, s + n);
  }
  const inner = v.slice(s, e);
  if (v.slice(s - n, s) === mark && v.slice(e, e + n) === mark) return replace(input, s - n, e + n, inner, s - n, e - n);
  if (inner.startsWith(mark) && inner.endsWith(mark) && inner.length > 2 * n) {
    const bare = inner.slice(n, -n);
    return replace(input, s, e, bare, s, s + bare.length);
  }
  return replace(input, s, e, mark + inner + mark, s + n, e + n);
}

const PREFIX = { ul: BULLET, ol: NUMBER, quote: QUOTE };

/** Turn the selected lines into bullets, a numbered list or a quote, or back into plain lines. */
export function toggleLines(input, kind) {
  const v = input.value;
  const s = v.lastIndexOf('\n', input.selectionStart - 1) + 1;
  let e = v.indexOf('\n', input.selectionEnd);
  if (e < 0) e = v.length;
  const lines = v.slice(s, e).split('\n');
  const all = lines.every((l) => PREFIX[kind].test(l));
  const bare = lines.map((l) => l.replace(BULLET, '').replace(NUMBER, '').replace(QUOTE, ''));
  const out = all ? bare : bare.map((l, n) => (kind === 'ul' ? '- ' : kind === 'ol' ? `${n + 1}. ` : '> ') + l);
  const text = out.join('\n');
  replace(input, s, e, text, lines.length === 1 ? s + text.length : s, s + text.length);
}

/**
 * Enter inside a list starts the next item; Enter on an empty item ends the list.
 * Returns true when it handled the key.
 */
export function continueList(input) {
  const { selectionStart: s, selectionEnd: e, value: v } = input;
  if (s !== e) return false;
  const ls = v.lastIndexOf('\n', s - 1) + 1;
  const line = v.slice(ls, s);
  if (v.slice(s, v.indexOf('\n', s) < 0 ? v.length : v.indexOf('\n', s)).trim()) return false;   // caret mid-line
  let m, next;
  if ((m = line.match(BULLET))) next = m[0];
  else if ((m = line.match(NUMBER))) next = m[0].replace(m[1], String(+m[1] + 1));
  else if ((m = line.match(QUOTE)) && line.trim() !== '>') next = '> ';
  else return false;
  if (!line.slice(m[0].length).trim()) { replace(input, ls, s, '', ls, ls); return true; }
  replace(input, s, s, '\n' + next, s + 1 + next.length, s + 1 + next.length);
  return true;
}

/** The format toolbar that sits above the composer. Buttons keep the keyboard up. */
export function formatBar(input, onClose) {
  const btn = (label, title, fn, cls = '') => h('button', {
    class: 'fmt-btn ' + cls, type: 'button', 'aria-label': title, title,
    onpointerdown: (ev) => ev.preventDefault(),   // keep focus (and the keyboard) in the text box
    onclick: () => { if (!input.disabled) fn(); },
  }, label);
  return h('div', { class: 'fmt-bar', role: 'toolbar', 'aria-label': 'Formatting' },
    btn('B', 'Bold', () => toggleWrap(input, '*'), 'b'),
    btn('I', 'Italic', () => toggleWrap(input, '_'), 'i'),
    btn('S', 'Strikethrough', () => toggleWrap(input, '~'), 's'),
    btn('</>', 'Code', () => toggleWrap(input, '`'), 'code'),
    h('span', { class: 'fmt-sep', 'aria-hidden': 'true' }),
    btn('•', 'Bulleted list', () => toggleLines(input, 'ul')),
    btn('1.', 'Numbered list', () => toggleLines(input, 'ol')),
    btn('❝', 'Quote', () => toggleLines(input, 'quote')),
    h('span', { class: 'fmt-gap' }),
    btn('×', 'Hide formatting', onClose, 'close'));
}
