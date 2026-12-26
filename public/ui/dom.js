// Shared UI building blocks: themes, DOM helpers, sheets, toasts. Every feature's UI imports from here.
// All rendering goes through h() and textContent, so untrusted text is never parsed as HTML.

import { refreshFx } from './fx.js';

// The theme is a look-and-feel preference only, so it lives in localStorage and applies before unlock.
export const THEMES = [['neon', 'Neon'], ['matrix', 'Matrix'], ['synthwave', 'Synthwave'], ['ultraviolet', 'Ultraviolet'], ['redline', 'Redline'], ['amber', 'Amber'], ['ghost', 'Ghost'], ['holo', 'Holo']];
// Deadrop Pro adds looks (extra themes, backdrops, bubble styles) and more linked devices. Nothing that sends, keeps or protects a
// message ever depends on it, and the free themes above stay free. ProLine (pro-line.js) holds the key state.
export const PRO_THEMES = [['blackout', 'Blackout'], ['toxic', 'Toxic'], ['glacier', 'Glacier'], ['bloodmoon', 'Blood Moon'], ['vapor', 'Vapor'], ['circuit', 'Circuit']];
export const BACKDROPS = [['', 'Theme default'], ['rain', 'Digital rain'], ['stars', 'Starfield'], ['snow', 'Snow'], ['embers', 'Embers'], ['fireflies', 'Fireflies']];
// Message font (Settings > Font). '' = the theme's own font. Free ones first; `pro` ones need Deadrop Pro.
// Every file is a bundled OFL font in public/fonts (the CSP allows fonts from 'self' only). style.css maps data-font to --font.
export const FONTS = [
  ['', 'Theme font', 'free', ''], ['jetbrains', 'JetBrains Mono', 'console', ''], ['vt323', 'Retro Terminal', 'console', ''], ['comic', 'Comic Neue', 'fun', ''],
  ['fira', 'Fira Code', 'console', 'pro'], ['geist', 'Geist Mono', 'console', 'pro'], ['martian', 'Martian Mono', 'console', 'pro'], ['redhat', 'Red Hat Mono', 'console', 'pro'],
  ['caveat', 'Caveat', 'fun', 'pro'], ['dancing', 'Dancing Script', 'fun', 'pro'], ['shantell', 'Shantell Sans', 'fun', 'pro'],
];
const fontInfo = (id) => FONTS.find(([f]) => f === id);
export const isProFont = (id) => fontInfo(id)?.[3] === 'pro';
/** The font in use: a Pro font only while Pro is on (the choice is kept, so it comes back with the key). */
export const currentFont = () => { const f = pref('deadrop-font') || ''; return fontInfo(f) && (!isProFont(f) || isPro()) ? f : ''; };
export function setFont(id) { setPref('deadrop-font', id); applyTheme(currentTheme(), false); }
export const BUBBLES = [['', 'Classic'], ['round', 'Round'], ['sharp', 'Sharp'], ['terminal', 'Terminal'], ['glass', 'Glass']];
const pref = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const setPref = (k, v) => { try { localStorage.setItem(k, v); } catch { /* storage blocked */ } };
export const isPro = () => { try { return !!(globalThis.DeadropPro || globalThis.ProLine)?.isPro(); } catch { return false; } };   // DeadropPro: ui/pro.js (web key or App Store)
export const isProTheme = (id) => PRO_THEMES.some(([t]) => t === id);

/** The theme in use: a Pro theme only while Pro is on (the choice is kept, so it comes back with the key). */
export function currentTheme() {
  const t = pref('deadrop-theme');
  if (THEMES.some(([id]) => id === t)) return t;
  return isProTheme(t) && isPro() ? t : 'neon';
}
/** Show a theme; save = remember it as the choice (only when the person picks it). */
export function applyTheme(id, save = true) {
  if (!THEMES.some(([t]) => t === id) && !(isProTheme(id) && isPro())) id = 'neon';
  else if (save) setPref('deadrop-theme', id);
  const root = document.documentElement;
  root.dataset.theme = id;
  const pro = isPro(), fx = pref('deadrop-backdrop') || '', bub = pref('deadrop-bubble') || '';
  if (pro && BACKDROPS.some(([b]) => b && b === fx)) root.dataset.fx = fx; else delete root.dataset.fx;
  if (pro && BUBBLES.some(([b]) => b && b === bub)) root.dataset.bubble = bub; else delete root.dataset.bubble;
  const font = currentFont();
  if (font) root.dataset.font = font; else delete root.dataset.font;
  const bg = getComputedStyle(root).getPropertyValue('--bg').trim();
  for (const m of document.querySelectorAll('meta[name="theme-color"]')) { m.removeAttribute('media'); m.content = bg; }
  refreshFx(fxEnabled());
}
export const backdrop = () => (isPro() && pref('deadrop-backdrop')) || '';
export const bubbleStyle = () => (isPro() && pref('deadrop-bubble')) || '';
/** Pro only; callers check isPro() first. */
export function setBackdrop(id) { setPref('deadrop-backdrop', id); applyTheme(currentTheme(), false); }
export function setBubbleStyle(id) { setPref('deadrop-bubble', id); applyTheme(currentTheme(), false); }
/** Re-apply the look when Pro turns on or off. */
export const refreshLook = () => applyTheme(currentTheme(), false);

// ---- text size: a look preference too, so it also applies before unlock ----
// Everything is sized in rem, so the root font size scales the whole app the way iOS Dynamic Type does.
// 'system' follows the iPhone's own text size (Settings > Display & Brightness > Text Size), which WebKit
// exposes as the -apple-system-body font: 17px at the iPhone's default size, which is Deadrop's 16px.
export const TEXT_STEPS = [14, 16, 18, 20, 22];   // px: Small, Default, Large, Larger, Largest
export const TEXT_NAMES = ['Small', 'Default', 'Large', 'Larger', 'Largest'];
const nativeApp = globalThis.DeadropNative;
export const systemTextAvailable = () => { try { return CSS.supports('font', '-apple-system-body') && !nativeApp?.mac; } catch { return false; } };
/** The saved choice: 'system' or a step index (as a number). iPhone/iPad app default: follow the system. */
export function textSize() {
  const v = pref('deadrop-text');
  if (v === 'system') return systemTextAvailable() ? 'system' : 1;
  if (v != null && TEXT_STEPS[+v] != null) return +v;
  return nativeApp && systemTextAvailable() ? 'system' : 1;
}
function systemTextPx() {
  const probe = h('span', { 'aria-hidden': 'true' }, 'A');   // CSSOM, not a style attribute: the CSP has no unsafe-inline
  probe.style.font = '-apple-system-body'; probe.style.position = 'absolute'; probe.style.visibility = 'hidden';
  document.documentElement.append(probe);
  const px = parseFloat(getComputedStyle(probe).fontSize) || 17;
  probe.remove();
  return Math.min(28, Math.max(13, (px * 16) / 17));
}
export function applyTextSize(v = textSize()) {
  const px = v === 'system' ? systemTextPx() : TEXT_STEPS[v] ?? 16;
  const root = document.documentElement;
  if (px === 16) root.style.removeProperty('--text-px'); else root.style.setProperty('--text-px', `${+px.toFixed(2)}px`);
  root.dataset.text = px < 15 ? 'small' : px > 19 ? 'large' : '';
}
export function setTextSize(v) { setPref('deadrop-text', String(v)); applyTextSize(v); }
applyTextSize();
// The iPhone's text size can change while Deadrop is in the background.
document.addEventListener('visibilitychange', () => { if (!document.hidden && textSize() === 'system') applyTextSize(); });

/** A light tap felt in the hand, in the apps (ui feedback only; does nothing on the web or a Mac). */
export function haptic(kind = 'light') { try { nativeApp?.haptic?.(kind); } catch { /* old app without haptics */ } }
// Switches and checklist ticks give a tap, like iOS toggles.
document.addEventListener('change', (e) => { if (e.target.matches?.('input[type=checkbox]')) haptic('light'); });
export const fxEnabled = () => pref('deadrop-fx') !== 'off';
export function setFxEnabled(on) { setPref('deadrop-fx', on ? 'on' : 'off'); refreshFx(on); }
applyTheme(currentTheme(), false);

export function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat(Infinity).filter((x) => x != null && x !== false));
  return el;
}

export const ICONS = {
  plus: 'M12 5v14M5 12h14',
  gear: 'M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM19.4 13a7.6 7.6 0 0 0 0-2l2-1.5-2-3.5-2.4 1a7.6 7.6 0 0 0-1.7-1L15 3.5h-4l-.4 2.5a7.6 7.6 0 0 0-1.7 1l-2.4-1-2 3.5 2 1.5a7.6 7.6 0 0 0 0 2l-2 1.5 2 3.5 2.4-1a7.6 7.6 0 0 0 1.700 1l.4 2.5h4l.4-2.5a7.6 7.6 0 0 0 1.7-1l2.4 1 2-3.5z',
  back: 'M15 5l-7 7 7 7',
  send: 'M4 12l16-8-6 16-3-7z',
  shield: 'M12 3l8 3v6c0 4.5-3.2 8-8 9-4.800-1-8-4.500-8-9V6zM8.5 12l2.500 2.500 4.500-5',
  info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v6M12 7.500v.5',
  close: 'M6 6l12 12M18 6L6 18',
  thread: 'M5 5h14v10H10l-5 4z',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2',
  lock: 'M6 11h12v9H6zM8.500 11V8a3.500 3.500 0 0 1 7 0v3',
  format: 'M4 19l5-14h1l5 14M6.2 14h7.6M16 19h4M18 11v8',
  note: 'M6 3h9l4 4v14H6zM14 3v5h5M9 12h7M9 16h5',
  list: 'M9 6h11M9 12h11M9 18h11M4 6l1 1 2-2M4 12l1 1 2-2M4 18l1 1 2-2',
  folder: 'M3 7.5A1.5 1.5 0 0 1 4.5 6H9l2 2h8.5A1.5 1.5 0 0 1 21 9.5v8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z',
  select: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM8 12.5l2.8 2.8L16.5 9.5',
  search: 'M10.5 17.5a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM15.6 15.6L20.5 20.5',
  bell: 'M6 16v-5a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20.5a2 2 0 0 0 4 0',
  mute: 'M9 5.200A6 6 0 0 1 18 11v4M6 9.500V16l-1.500 2H17M10 20.500a2 2 0 0 0 4 0M4 4l16 16',
  palette: 'M12 3a9 9 0 0 0 0 18c1.1 0 1.7-.8 1.7-1.7 0-.5-.2-.9-.5-1.2-.3-.3-.5-.7-.5-1.2 0-.9.8-1.7 1.7-1.7H16a5 5 0 0 0 5-5c0-4-4-7.2-9-7.2zM7.5 12h.01M9.5 8h.01M14.5 8h.01',
  star: 'M12 3.5l2.6 5.3 5.8.8-4.2 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.2-4.1 5.8-.8z',
  archive: 'M4 5h16v4H4zM5 9v10h14V9M10 13h4',
  devices: 'M3 5h12v9H3zM1 17h14M17 8h5v12h-5zM19 17.5h1',
  chevron: 'M9 5l7 7-7 7',
  pin: 'M9 3.5h6M10 3.5v6l-3.5 4h11L14 9.5v-6M12 13.5V21',
  mic: 'M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M9 21h6',
  play: 'M8 5.5v13l10.5-6.5z',
  pause: 'M8.5 5.5v13M15.5 5.5v13',
  stop: 'M7 7h10v10H7z',
  trash: 'M4.5 7h15M10 7V4.5h4V7M6.5 7l1 13h9l1-13M10 11v5.5M14 11v5.5',
  clip: 'M20 11.5l-8.2 8.2a5 5 0 0 1-7.1-7.1l8.5-8.5a3.3 3.3 0 0 1 4.700 4.700l-8.500 8.500a1.700 1.700 0 0 1-2.400-2.400l7.800-7.800',
};

export function icon(name, size = 22) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v);
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', ICONS[name]);
  svg.append(p);
  return svg;
}

export const iconBtn = (name, label, onclick, cls = '') => h('button', { class: 'icon-btn ' + cls, type: 'button', 'aria-label': label, title: label, onclick }, icon(name));

export function toast(text, ms = 3200) {
  let host = document.querySelector('.toasts');
  if (!host) { host = h('div', { class: 'toasts', role: 'status', 'aria-live': 'polite', popover: 'manual' }); document.body.append(host); }
  const t = h('div', { class: 'toast' }, text);
  host.append(t);
  // Re-open as a popover so it sits above any open dialog.
  try { if (host.matches(':popover-open')) host.hidePopover(); host.showPopover(); } catch { /* popover unsupported: plain fixed element */ }
  setTimeout(() => { t.remove(); if (!host.children.length) { try { host.hidePopover(); } catch { /* not open */ } } }, ms);
}

/** Modal sheet built on <dialog>. Returns { el, close }. */
export function sheet(title, body, { onClose, wide } = {}) {
  const dlg = h('dialog', { class: 'sheet' + (wide ? ' wide' : ''), 'aria-label': title },
    h('header', { class: 'sheet-head' }, h('h2', {}, title), iconBtn('close', 'Close', () => dlg.close())),
    h('div', { class: 'sheet-body' }, body));
  dlg.addEventListener('close', () => { dlg.remove(); onClose?.(); });
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  document.body.append(dlg);
  dlg.showModal();
  return { el: dlg, close: () => { if (dlg.open) dlg.close(); } };
}

export function confirmDialog(title, text, okLabel, danger = false) {
  return new Promise((resolve) => {
    let answer = false;
    const s = sheet(title, [
      h('p', { class: 'muted' }, text),
      h('div', { class: 'row end' },
        h('button', { class: 'btn ghost', type: 'button', onclick: () => s.close() }, 'Cancel'),
        h('button', { class: 'btn ' + (danger ? 'danger' : 'primary'), type: 'button', onclick: () => { answer = true; s.close(); } }, okLabel)),
    ], { onClose: () => resolve(answer) });
  });
}

export const displayName = (c) => c.alias || c.name || 'New contact';
export const initial = (c) => [...displayName(c).trim()][0]?.toUpperCase() || '?';

export function avatar(c, cls = '') {
  let hash = 0;
  for (const ch of c.id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  const el = h('span', { class: 'avatar ' + cls, 'aria-hidden': 'true' }, initial(c));
  el.style.setProperty('--hue', hash % 360);
  return el;
}

export const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
const shortDay = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
export const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
export function listTime(ts) { return sameDay(ts, Date.now()) ? timeFmt.format(ts) : shortDay.format(ts); }
export function dayLabel(ts) {
  if (sameDay(ts, Date.now())) return 'Today';
  if (sameDay(ts, Date.now() - 86400e3)) return 'Yesterday';
  return dayFmt.format(ts);
}


export function logo() {
  return h('img', { class: 'logo', src: 'icon.svg', alt: '', width: 64, height: 64 });
}

export function passField(label, autocomplete, id) {
  const input = h('input', { type: 'password', id, autocomplete, required: true, minlength: 8, spellcheck: 'false', autocapitalize: 'off' });
  return { input, el: h('label', { class: 'field' }, h('span', {}, label), input) };
}

