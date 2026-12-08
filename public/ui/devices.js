// Linked devices: the first-run "Link to my other device" flow and the Settings section (docs/SYNC.md).
import { NewDeviceLink, isLinkCode, deviceLimit, defaultDeviceName, MAX_DEVICES, MAX_DEVICE_NAME } from '../core/link.js';
import { h, toast, sheet, passField, confirmDialog } from './dom.js';
import { relayOrigin } from '../core/platform.js';

const codeView = (code) => h('p', { class: 'link-code', 'data-link-code': code, 'aria-label': 'Code ' + code.split('').join(' ') }, code.slice(0, 3) + ' ' + code.slice(3));

// ---------- the new device ----------

/** First-run button. `qrSvg(link)` draws a QR code; onLinked(store) gets the unlocked Store. */
export function setupLinkButton({ qrSvg, onLinked }) {
  return h('button', { class: 'btn link', type: 'button', 'data-link': 'new', onclick: () => showNewDevice({ qrSvg, onLinked }) }, 'Already use Deadrop? Link to my other device');
}

function showNewDevice({ qrSvg, onLinked }) {
  const body = h('div', { class: 'stack link-new' });
  let link = null;
  const s = sheet('Link to my other device', body, { onClose: () => link?.close() });
  s.el.dataset.kind = 'link-new';
  const fail = (msg) => body.replaceChildren(h('p', { class: 'error', role: 'alert' }, msg), h('button', { class: 'btn', type: 'button', onclick: () => { s.close(); showNewDevice({ qrSvg, onLinked }); } }, 'Start again'));
  body.replaceChildren(h('p', { class: 'muted' }, 'Preparing a link code…'));

  link = new NewDeviceLink(relayOrigin(), {
    code: (code) => body.replaceChildren(
      h('p', {}, 'Check that your other device shows this code, then tap “They match” there.'),
      codeView(code),
      h('p', { class: 'muted small' }, 'If the codes are different, cancel on both devices. Someone else may have scanned this code.')),
    progress: (i, n) => body.replaceChildren(h('p', { role: 'status' }, `Copying your chats… ${Math.round((i / n) * 100)}%`)),
    error: fail,
    ready: (contents) => {
      const name = h('input', { type: 'text', maxlength: MAX_DEVICE_NAME, value: defaultDeviceName(), 'aria-label': 'Name for this device' });
      const p1 = passField('Passphrase for this device', 'new-password', 'ln-pass1');
      const p2 = passField('Repeat passphrase', 'new-password', 'ln-pass2');
      const err = h('p', { class: 'error', role: 'alert' });
      const btn = h('button', { class: 'btn primary', type: 'submit' }, 'Finish linking');
      body.replaceChildren(h('form', { class: 'stack', onsubmit: async (e) => {
        e.preventDefault();
        err.textContent = '';
        if (p1.input.value.length < 8) return void (err.textContent = 'Use at least 8 characters.');
        if (p1.input.value !== p2.input.value) return void (err.textContent = 'The two passphrases do not match.');
        btn.disabled = true; btn.textContent = 'Saving…';
        let store;
        try { store = await link.finish(p1.input.value, name.value); } catch (ex) { err.textContent = ex.message || 'Could not save. Nothing was changed.'; btn.disabled = false; btn.textContent = 'Finish linking'; return; }
        s.close();
        try { await onLinked(store); } catch { location.reload(); }
      } },
      h('p', {}, `Linked as ${contents.profile.name || 'you'}. ${contents.contacts.length} contacts and ${contents.groups.length} groups arrived.`),
      h('label', { class: 'field' }, h('span', {}, 'Name for this device'), name),
      p1.el, p2.el,
      h('p', { class: 'muted small' }, 'This passphrase is only for this device. It can differ from the one on your other device.'),
      err, h('div', { class: 'row end' }, btn)));
    },
  });

  link.start().then(async (text) => {
    const svg = await qrSvg(text);
    body.replaceChildren(
      h('div', { class: 'qr', role: 'img', 'aria-label': 'Link code as a QR code', 'data-link-text': text }, svg),
      h('p', {}, 'On the device you already use: Settings, Linked devices, Link a device. Then scan this code.'),
      h('p', { class: 'muted small' }, 'The code works once and only for the next 15 minutes. Never show it to anyone else: it would let them read your chats.'));
  }).catch((ex) => fail(ex.message || 'Could not reach the relay. Check your connection and try again.'));
}

// ---------- the existing device ----------

/** The Settings section. `deps` = { startScan(video, onText), isPro(), openPro(why) }. */
export function settingsSection(M, deps) {
  const list = h('ul', { class: 'devices' });
  const remove = async (d) => {
    if (!(await confirmDialog(`Remove ${d.name}?`, 'It stops getting your messages, your contacts forget it, and if it is online it erases itself. You can link it again later.', 'Remove', true))) return;
    try { await M.removeDevice(d.did); toast(`${d.name} removed`); } catch (ex) { toast(ex.message); }
  };
  const render = () => list.replaceChildren(...M.devices.map((d) => h('li', { class: 'device', 'data-device': d.did },
    h('span', { class: 'device-name' }, d.name), ' ',
    h('span', { class: 'muted small' }, d.self ? 'This device' : d.pending ? 'Finishing…' : `Linked ${new Date(d.linkedAt).toLocaleDateString()}`),
    d.self ? null : h('button', { class: 'btn link small', type: 'button', 'data-remove': d.did, onclick: () => remove(d) }, 'Remove'))));
  render();
  M.addEventListener('devices', render);
  const limit = deviceLimit(deps.isPro());
  return h('section', { class: 'group' },
    h('h3', {}, 'Linked devices'),
    list,
    h('p', { class: 'muted small' }, `Use Deadrop on up to ${limit} devices${limit < MAX_DEVICES ? ` (${MAX_DEVICES} with Deadrop Pro)` : ''}. Each device has its own keys for every chat.`),
    h('div', { class: 'row' }, h('button', { class: 'btn', type: 'button', 'data-link': 'existing', onclick: () => showLinkDevice(M, deps) }, 'Link a device')),
    h('p', { class: 'muted small' }, 'Lost a device that may still be unlocked? Remove it above, then reset your safety number so it can no longer pose as you.'),
    h('div', { class: 'row' }, h('button', { class: 'btn danger', type: 'button', 'data-reset': 'identity', onclick: () => resetIdentity(M) }, 'Reset my safety number')));
}

function showLinkDevice(M, deps) {
  const pro = deps.isPro();
  if (M.devices.length >= deviceLimit(pro)) {
    if (!pro) return deps.openPro(`Deadrop links ${deviceLimit(false)} devices for free. Deadrop Pro links up to ${MAX_DEVICES}.`);
    return toast(`You can link up to ${MAX_DEVICES} devices. Remove one first.`, 5000);
  }
  let stopScan = null, pending = null;
  const body = h('div', { class: 'stack link-existing' });
  const s = sheet('Link a device', body, { onClose: () => { stopScan?.(); pending?.cancel(); } });
  s.el.dataset.kind = 'link-existing';
  const history = h('input', { type: 'checkbox', role: 'switch', checked: true });

  const showCode = (link) => {
    pending = link;
    const err = h('p', { class: 'error', role: 'alert' });
    const ok = h('button', { class: 'btn primary', type: 'button', onclick: async () => {
      ok.disabled = true; ok.textContent = 'Copying…';
      try {
        await link.confirm({ history: history.checked });
        pending = null;
        body.replaceChildren(h('p', { role: 'status' }, 'Sent. Finish setting up on the new device.'), h('div', { class: 'row end' }, h('button', { class: 'btn', type: 'button', onclick: () => s.close() }, 'Done')));
      } catch (ex) { err.textContent = ex.message; ok.disabled = false; ok.textContent = 'They match'; }
    } }, 'They match');
    body.replaceChildren(
      h('p', {}, 'Does the new device show this code?'),
      codeView(link.code),
      h('label', { class: 'toggle' }, h('span', {}, 'Copy chat history'), history),
      h('p', { class: 'muted small' }, 'Only tap “They match” if the codes are the same. The new device gets your keys, contacts, groups, notes and settings.'),
      err,
      h('div', { class: 'row end' }, h('button', { class: 'btn', type: 'button', onclick: () => s.close() }, 'Cancel'), ok));
  };

  const start = async (text, status) => {
    if (!isLinkCode(text)) { status.textContent = 'That is not a link code. On the new device, choose “Link to my other device”.'; return false; }
    stopScan?.(); stopScan = null;
    status.textContent = 'Connecting…';
    try {
      const link = await M.linkDevice(text, { pro });
      showCode(link);
    } catch (ex) { status.textContent = ex.message; }
    return true;
  };

  const video = h('video', { playsinline: true, muted: true, 'aria-label': 'Camera preview' });
  const status = h('p', { class: 'muted small', role: 'status' }, 'Scan the code on the new device.');
  const paste = h('input', { type: 'url', placeholder: 'Or paste the link code', 'aria-label': 'Link code', autocomplete: 'off', spellcheck: 'false' });
  body.replaceChildren(
    h('div', { class: 'viewfinder' }, video), status,
    h('form', { class: 'row', onsubmit: (e) => { e.preventDefault(); start(paste.value, status); } }, paste, h('button', { class: 'btn primary', type: 'submit' }, 'Link')));
  deps.startScan(video, (text) => start(text, status)).then((stop) => { if (!s.el.open || pending) stop(); else stopScan = stop; })
    .catch(() => { status.textContent = 'The camera is not available. Paste the link code instead.'; video.parentElement.hidden = true; });
}

async function resetIdentity(M) {
  const ok = await confirmDialog('Reset your safety number?',
    'You get new keys. Every other linked device is removed (link the ones you still have again). Contacts on Deadrop 1.4 or later move to your new keys by themselves and see that your safety number changed; contacts on older versions need to scan a new code with you. Your chats stay.',
    'Reset', true);
  if (!ok) return;
  try {
    const { moved, rescan } = await M.resetIdentity();
    toast(rescan ? `Done. ${moved} contacts moved to your new keys; ${rescan} on older versions need a new code.` : `Done. ${moved} contacts moved to your new keys.`, 6000);
  } catch (ex) { toast(ex.message || 'Could not reset. Nothing was changed.'); }
}
