// File transfer UI: picking and preparing a file, the send sheet, and how a file shows in a chat.
//
// Safety rules (docs/SPEC.md, A3): nothing opens by itself; only PNG, JPEG, WebP and GIF are ever
// shown, and only inside an <img>; every other type is offered as a download and saved as plain
// data; photos are re-encoded before sending, which drops location and camera details.

import { h, icon, toast, sheet } from './dom.js';
import { MAX_FILE, MAX_THUMB, INLINE_TYPES, safeName, sizeLabel } from '../core/files.js';
import { native } from '../core/platform.js';
import { zoomable } from './zoom.js';

const REENCODE = ['image/jpeg', 'image/png', 'image/webp'];
const urls = new Map();   // message id -> object URL of its thumbnail

function toBlob(canvas, type, quality) {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}
function draw(bitmap, maxSide) {
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/** Turn a picked File into { bytes, name, type, thumb }. Photos are redrawn unless `original` is set. */
export async function prepare(file, original) {
  let bytes = new Uint8Array(await file.arrayBuffer());
  let name = safeName(file.name), type = file.type || 'application/octet-stream', thumb;
  if (INLINE_TYPES.includes(type)) {
    let bitmap = null;
    try { bitmap = await createImageBitmap(file); } catch { /* not a readable image: sent as a plain file */ }
    if (bitmap) {
      if (!original && REENCODE.includes(type)) {
        const out = type === 'image/png' ? 'image/png' : 'image/jpeg';
        const blob = await toBlob(draw(bitmap, 4096), out, 0.9);
        if (blob) {
          bytes = new Uint8Array(await blob.arrayBuffer());
          if (out !== type) name = name.replace(/\.[^.]*$/, '') + '.jpg';
          type = out;
        }
      }
      for (const [side, q] of [[200, 0.7], [160, 0.5], [120, 0.4], [80, 0.3]]) {
        const blob = await toBlob(draw(bitmap, side), 'image/jpeg', q);
        if (blob && blob.size <= MAX_THUMB) { thumb = new Uint8Array(await blob.arrayBuffer()); break; }
      }
      bitmap.close?.();
    }
  }
  return { bytes, name, type, thumb };
}

/**
 * The + button for the composer: a small menu with "Photo or file" and "Format text".
 * `onPick(File)` runs when a file is chosen; `onFormat()` shows or hides the format bar, and
 * `formatOn()` says whether it is showing. The hidden file input stays inside the button.
 */
export function attachButton(onPick, { onFormat, formatOn } = {}) {
  const input = h('input', { type: 'file', hidden: true, tabindex: '-1', 'aria-hidden': 'true' });
  input.addEventListener('change', () => { const f = input.files[0]; input.value = ''; if (f) onPick(f); });
  let menu = null;
  const close = () => { menu?.remove(); menu = null; btn.setAttribute('aria-expanded', 'false'); document.removeEventListener('pointerdown', outside, true); };
  const outside = (e) => { if (!menu?.contains(e.target) && !btn.contains(e.target)) close(); };
  const item = (ic, label, fn) => h('button', { class: 'plus-item', type: 'button', role: 'menuitem', onpointerdown: (e) => e.preventDefault(), onclick: () => { close(); fn(); } }, icon(ic, 18), h('span', {}, label));
  const open = () => {
    if (!onFormat) return input.click();
    menu = h('div', { class: 'plus-menu', role: 'menu', 'aria-label': 'Add' },
      item('clip', 'Photo or file', () => input.click()),
      item('format', formatOn?.() ? 'Hide formatting' : 'Format text', onFormat));
    btn.closest('form')?.append(menu);
    btn.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', outside, true);
    menu.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); btn.focus(); } });
  };
  const btn = h('button', {
    class: 'icon-btn attach', type: 'button', 'aria-label': 'Attach or format', title: 'Attach or format', 'aria-haspopup': 'menu', 'aria-expanded': 'false',
    onpointerdown: (e) => e.preventDefault(),   // keep the keyboard up if it is open
    onclick: (e) => { if (e.target === input) return; menu ? close() : open(); },
  }, icon('plus'), input);
  return btn;
}

/** Confirm and send one file into a conversation. `onDone` runs once the sheet closes (or when it never opens). */
export function showSendFile(M, cid, file, { re, onDone } = {}) {
  if (file.size > MAX_FILE) { toast(`Files can be up to ${sizeLabel(MAX_FILE)}. This one is ${sizeLabel(file.size)}.`, 5000); return void onDone?.(); }
  if (file.size === 0) { toast('That file is empty.'); return void onDone?.(); }
  const isPhoto = REENCODE.includes(file.type);
  const caption = h('input', { type: 'text', maxlength: 2000, placeholder: 'Add a message (optional)', 'aria-label': 'Message to go with the file', autocomplete: 'off' });
  const original = h('input', { type: 'checkbox', role: 'switch' });
  const status = h('p', { class: 'muted small', role: 'status' });
  const err = h('p', { class: 'error', role: 'alert' });
  const btn = h('button', { class: 'btn primary', type: 'submit' }, 'Send');
  const s = sheet('Send a file', h('form', { class: 'stack sendfile', onsubmit: async (e) => {
    e.preventDefault();
    err.textContent = '';
    btn.disabled = true;
    status.textContent = 'Encrypting…';
    try {
      const ready = await prepare(file, original.checked);
      await M.sendFile(cid, ready, { caption: caption.value, re, onProgress: (done, total) => { status.textContent = `Encrypting and uploading… ${Math.round((done / total) * 100)}%`; } });
      s.close();
    } catch (ex) { err.textContent = ex.message || 'The file could not be sent.'; status.textContent = ''; btn.disabled = false; }
  } },
    h('p', { class: 'file-line' }, icon('clip', 18), h('span', { class: 'clip' }, safeName(file.name)), h('span', { class: 'muted' }, sizeLabel(file.size))),
    caption,
    isPhoto ? h('label', { class: 'toggle' }, h('span', {}, 'Send the original'), original) : null,
    isPhoto ? h('p', { class: 'muted small' }, 'Photos are redrawn before sending, which removes location and camera details. The original keeps them.') : null,
    h('p', { class: 'muted small' }, 'The file is encrypted on this device. It waits on the relay for up to 7 days until it is picked up.'),
    status, err,
    h('div', { class: 'row end' }, h('button', { class: 'btn ghost', type: 'button', onclick: () => s.close() }, 'Cancel'), btn)), { onClose: onDone });
  caption.focus();
}

export function save(bytes, name) {
  // In the apps a download link does nothing: hand the file to the system share sheet instead.
  if (native) return void native.saveFile(bytes, safeName(name)).catch(() => toast('Could not save the file.'));
  // Always saved as plain data, whatever the sender said the type was.
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  const a = h('a', { href: url, download: safeName(name), hidden: true });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function view(M, cid, m) {
  const bytes = await M.readFile(cid, m.id);
  const url = URL.createObjectURL(new Blob([bytes], { type: m.file.type }));
  sheet(m.file.name, [
    zoomable(h('img', { class: 'file-full', src: url, alt: m.file.name, draggable: 'false' })),
    h('div', { class: 'row end' }, h('button', { class: 'btn', type: 'button', onclick: () => save(bytes, m.file.name) }, 'Save')),
  ], { onClose: () => URL.revokeObjectURL(url), wide: true });
}

/** The file part of a message bubble. */
export function fileBlock(M, cid, m) {
  const f = m.file;
  const stop = (fn) => (e) => { e.stopPropagation(); fn(e); };
  const run = (label, fn) => async (e) => {
    const b = e.currentTarget;
    b.disabled = true;
    const was = b.textContent;
    try { await fn((done, total) => { b.textContent = `${label} ${Math.round((done / total) * 100)}%`; }); } catch (ex) { toast(ex.message, 5000); }
    if (b.isConnected) { b.disabled = false; b.textContent = was; }
  };
  let thumb = null;
  if (f.thumb) {
    if (!urls.has(m.id)) urls.set(m.id, URL.createObjectURL(new Blob([f.thumb], { type: 'image/jpeg' })));
    thumb = h('img', { class: 'file-thumb', src: urls.get(m.id), alt: '' });
  }
  const inline = INLINE_TYPES.includes(f.type);
  let action;
  if (f.state === 'remote') action = h('button', { class: 'btn file-act', type: 'button', onclick: stop(run('Downloading', (p) => M.downloadFile(cid, m.id, p))) }, 'Download');
  else if (f.state === 'local' && inline) action = h('button', { class: 'btn file-act', type: 'button', onclick: stop(run('Opening', () => view(M, cid, m))) }, 'View');
  else if (f.state === 'local') action = h('button', { class: 'btn file-act', type: 'button', onclick: stop(run('Saving', async () => save(await M.readFile(cid, m.id), f.name))) }, 'Save');
  else action = h('span', { class: 'muted small' }, 'No longer available');
  return h('div', { class: 'file' }, thumb,
    h('div', { class: 'file-line' }, icon('clip', 16), h('span', { class: 'file-name' }, f.name), h('span', { class: 'file-size' }, sizeLabel(f.size))),
    action);
}

/**
 * A file kept on this device outside a chat (a note's files). `read()` returns its bytes.
 * Pictures open in a sheet, everything else is only saved; `onRemove` adds a Remove button. A file that
 * is not here (`gone`) gets a "Get it" button when `onGet` is set (it asks our other devices for it).
 */
export function storedFileBlock(f, read, { onRemove, onGet } = {}) {
  const run = (label, fn) => async (e) => {
    e.stopPropagation();
    const b = e.currentTarget;
    b.disabled = true;
    const was = b.textContent;
    b.textContent = label;
    try { await fn(); } catch (ex) { toast(ex.message, 5000); }
    if (b.isConnected) { b.disabled = false; b.textContent = was; }
  };
  let thumb = null;
  if (f.thumb) {
    if (!urls.has(f.id)) urls.set(f.id, URL.createObjectURL(new Blob([f.thumb], { type: 'image/jpeg' })));
    thumb = h('img', { class: 'file-thumb', src: urls.get(f.id), alt: '' });
  }
  const inline = INLINE_TYPES.includes(f.type);
  const open = async () => {
    const bytes = await read();
    if (!inline) return save(bytes, f.name);
    const url = URL.createObjectURL(new Blob([bytes], { type: f.type }));
    sheet(f.name, [
      zoomable(h('img', { class: 'file-full', src: url, alt: f.name, draggable: 'false' })),
      h('div', { class: 'row end' }, h('button', { class: 'btn', type: 'button', onclick: () => save(bytes, f.name) }, 'Save')),
    ], { onClose: () => URL.revokeObjectURL(url), wide: true });
  };
  return h('div', { class: 'file note-file' }, thumb,
    h('div', { class: 'file-line' }, icon('clip', 16), h('span', { class: 'file-name' }, f.name), h('span', { class: 'file-size' }, sizeLabel(f.size))),
    f.gone && onGet ? h('div', { class: 'row' },
        h('span', { class: 'muted small' }, 'Not on this device yet.'),
        h('button', { class: 'btn file-act', type: 'button', onclick: run('Asking…', onGet) }, 'Get it'))
    : f.gone ? h('span', { class: 'muted small' }, 'Not on this device. Only its name was copied here.')
      : h('div', { class: 'row' },
          h('button', { class: 'btn file-act', type: 'button', onclick: run(inline ? 'Opening…' : 'Saving…', open) }, inline ? 'View' : 'Save'),
          onRemove ? h('button', { class: 'btn ghost file-act', type: 'button', onclick: (e) => { e.stopPropagation(); onRemove(); } }, 'Remove') : null),
    f.gone && onRemove ? h('button', { class: 'btn link', type: 'button', onclick: onRemove }, 'Remove') : null);
}
