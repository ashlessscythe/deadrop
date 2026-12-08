// Message formatting markers: *bold*, _italic_, ~strike~, `code`, "- " bullets, "1. " numbered lists, "> " quotes.
// Pure parsing, no DOM: ui/format.js renders and edits with it.

const MARKS = { '*': 'b', _: 'i', '~': 's', '`': 'code' };
const BEFORE_OPEN = /[\s([{"'“‘>*_~-]/;          // what may sit right before an opening marker
const AFTER_CLOSE = /[\s.,!?;:)\]}"'”’*_~-]/;     // what may sit right after a closing marker

function closeAt(s, i, ch) {
  for (let k = i + 2; k < s.length; k++) {
    if (s[k] === '\n') return -1;
    if (s[k] === ch && !/\s/.test(s[k - 1]) && (k + 1 === s.length || AFTER_CLOSE.test(s[k + 1]))) return k;
  }
  return -1;
}

/** Inline markers -> nested runs: strings and { t: 'b'|'i'|'s'|'code', kids }. */
export function inline(s) {
  const out = [];
  let buf = '';
  for (let i = 0; i < s.length;) {
    const ch = s[i], t = MARKS[ch];
    if (t && (i === 0 || BEFORE_OPEN.test(s[i - 1])) && s[i + 1] && !/\s/.test(s[i + 1]) && s[i + 1] !== ch) {
      const j = closeAt(s, i, ch);
      if (j > 0) {
        if (buf) { out.push(buf); buf = ''; }
        const inner = s.slice(i + 1, j);
        out.push({ t, kids: t === 'code' ? [inner] : inline(inner) });
        i = j + 1;
        continue;
      }
    }
    buf += ch; i++;
  }
  if (buf) out.push(buf);
  return out;
}

export const BULLET = /^\s{0,3}[-*•]\s+/;
export const NUMBER = /^\s{0,3}(\d{1,4})[.)]\s+/;
export const QUOTE = /^\s{0,3}>\s?/;

/** Lines -> blocks: { t: 'p', text } | { t: 'ul'|'ol', items, start } | { t: 'quote', text }. */
export function blocks(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    let kind = 'p', body = line, start;
    let m;
    if ((m = line.match(BULLET)) && line.slice(m[0].length).trim()) { kind = 'ul'; body = line.slice(m[0].length); }
    else if ((m = line.match(NUMBER)) && line.slice(m[0].length).trim()) { kind = 'ol'; body = line.slice(m[0].length); start = +m[1]; }
    else if ((m = line.match(QUOTE)) && line.trim() !== '>') { kind = 'quote'; body = line.slice(m[0].length); }
    const last = out[out.length - 1];
    if (last && last.t === kind) {
      if (kind === 'ul' || kind === 'ol') last.items.push(body); else last.text += '\n' + body;
    } else out.push(kind === 'ul' || kind === 'ol' ? { t: kind, items: [body], start } : { t: kind, text: body });
  }
  // Blank lines next to a list or quote are spacing, which the list's own margins already give.
  const rich = out.some((b) => b.t !== 'p');
  if (rich) for (const b of out) if (b.t === 'p') b.text = b.text.replace(/^\n+|\n+$/g, '');
  return out.filter((b) => b.t !== 'p' || b.text !== '' || !rich);
}

/** True when the text uses any formatting at all. */
export function hasFormat(text) {
  return blocks(text).some((b) => b.t !== 'p') || inline(String(text)).some((r) => typeof r !== 'string');
}

/** Markers removed, for one-line previews (chat list, quotes, notifications). */
export function plain(text) {
  const flat = (runs) => runs.map((r) => (typeof r === 'string' ? r : flat(r.kids))).join('');
  if (!text) return text || '';
  return blocks(text).map((b) => {
    if (b.t === 'ul') return b.items.map((x) => '• ' + flat(inline(x))).join('\n');
    if (b.t === 'ol') return b.items.map((x, n) => `${b.start + n}. ` + flat(inline(x))).join('\n');
    return b.text.split('\n').map((l) => flat(inline(l))).join('\n');
  }).join('\n');
}

