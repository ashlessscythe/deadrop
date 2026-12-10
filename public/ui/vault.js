// Unlock and backup extras: Face ID / passkey unlock, trusting a device, the duress PIN, encrypted backup export and restore.
// The contract for the three exported functions is in docs/SPEC.md (section V).

import { Store, NEW_PIN_RE, StorageBusy } from '../core/store.js';
import { decoyOps } from '../core/decoy.js';
import { deriveKek, KDF_DEFAULT } from '../core/crypto.js';
import { exportBackup, decryptBackup, restoreOps, backupFileName, BackupError, MIN_BACKUP_PASSPHRASE, MAX_BACKUP_FILE } from '../core/backup.js';
import { randomBytes, b64u, unb64u, utf8, equal } from '../core/bytes.js';
import { h, toast, sheet, confirmDialog, passField } from './dom.js';
import { native, relayOrigin } from '../core/platform.js';
import * as autoBackup from './autobackup.js';

// ---------- passkeys (WebAuthn with the PRF extension) ----------

// Inside the apps the page origin is not a web address a passkey can belong to, so the apps use the system's
// Face ID / fingerprint instead (see "native biometric unlock" below).
const webauthn = () => !native && !!(window.PublicKeyCredential && navigator.credentials?.create && navigator.credentials?.get);
const bytes = (buf) => (buf ? new Uint8Array(buf) : null);
const dateFmt = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' });

const NO_PRF = 'This passkey cannot unlock Deadrop, because it does not support the feature Deadrop needs. Nothing was saved. You can delete the new passkey in your device settings.';

function passkeyError(ex, doing) {
  if (ex?.name === 'NotAllowedError' || ex?.name === 'AbortError') return `${doing} was cancelled or timed out.`;
  if (ex?.name === 'InvalidStateError') return 'That passkey is already set up here.';
  if (ex?.name === 'SecurityError') return 'Passkeys are not available on this address.';
  if (ex?.name === 'NotSupportedError') return 'This device cannot make a passkey that works with Deadrop.';
  return ex instanceof Error && !(ex instanceof DOMException) && ex.message ? ex.message : `${doing} did not work.`;
}

/** Ask an enrolled passkey for its PRF output. `entries` is [{ id, salt }]. Returns { id, prf }. */
async function prfFor(entries) {
  const evalByCredential = {};
  for (const e of entries) evalByCredential[b64u(e.id)] = { first: e.salt };
  const cred = await navigator.credentials.get({ publicKey: {
    challenge: randomBytes(32),
    rpId: location.hostname,
    allowCredentials: entries.map((e) => ({ type: 'public-key', id: e.id })),
    userVerification: 'required',
    extensions: { prf: { evalByCredential } },
  } });
  return { id: bytes(cred.rawId), prf: bytes(cred.getClientExtensionResults().prf?.results?.first) };
}

async function enrol(store) {
  const salt = randomBytes(32);
  const existing = await Store.passkeys();
  const cred = await navigator.credentials.create({ publicKey: {
    challenge: randomBytes(32),
    rp: { id: location.hostname, name: 'Deadrop' },
    // Passkeys can sync to a cloud account, so the label carries no name from the profile.
    user: { id: randomBytes(16), name: 'Deadrop', displayName: 'Deadrop on this device' },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
    authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
    excludeCredentials: existing.map((e) => ({ type: 'public-key', id: e.id })),
    attestation: 'none',
    extensions: { prf: { eval: { first: salt } } },
  } });
  const id = bytes(cred.rawId);
  const ext = cred.getClientExtensionResults().prf;
  if (!ext?.enabled && !ext?.results?.first) throw new Error(NO_PRF);
  // Many authenticators only say "enabled" at creation and give the output on the next use.
  let prf = bytes(ext.results?.first);
  if (!prf) prf = (await prfFor([{ id, salt }])).prf;
  if (!prf || prf.length !== 32) throw new Error(NO_PRF);
  await store.addPasskey(id, salt, prf);
}

// ---------- native biometric unlock (iOS and Android apps) ----------
// The same wrapping slot as a passkey: a random 32-byte secret stands in for the PRF output. The secret
// lives in the Keychain / Android Keystore under an access control that releases it only after Face ID,
// Touch ID or a fingerprint on this device, and is dropped if the enrolled biometrics change.

const bio = native?.biometric || null;
const NATIVE_ID = utf8('deadrop-native-biometric');
const isNativeEntry = (p) => equal(p.id, NATIVE_ID);

async function enrolNative(store) {
  const secret = randomBytes(32);
  await bio.save(b64u(secret));
  await store.addPasskey(NATIVE_ID, randomBytes(32), secret);
}

async function removeNative(store) {
  await store.removePasskey(NATIVE_ID);
  await bio.remove();
}

function bioError(ex, label) {
  const msg = String(ex?.message || ex || '');
  if (/cancel/i.test(msg)) return `${label} was cancelled.`;
  if (/not found|no protected|item.*not/i.test(msg)) return `${label} is no longer set up on this device. Use your passphrase, then turn it on again in Settings.`;
  return `${label} did not work. Use your passphrase.`;
}

function nativeBlock(M) {
  const err = h('p', { class: 'error', role: 'alert' });
  const row = h('div', { class: 'row' });
  const info = h('p', { class: 'muted small' });
  async function render() {
    const { ok, label } = await bio.available();
    let on = false;
    try { on = (await Store.passkeys()).some(isNativeEntry); } catch { /* storage closed */ }
    title.textContent = label || 'Face ID';
    info.textContent = !ok ? 'This device has no Face ID, Touch ID or fingerprint set up.'
      : on ? `${label} unlocks Deadrop on this device. The passphrase keeps working, and you still need to remember it.`
        : `Unlock with ${label} instead of typing your passphrase. The passphrase keeps working, and you still need to remember it.`;
    row.replaceChildren(!ok ? '' : on
      ? h('button', { class: 'btn danger', type: 'button', 'data-vault': 'remove-biometric', onclick: async () => {
        err.textContent = '';
        try { await removeNative(M.store); toast(`${label} unlock is off`); } catch { err.textContent = 'Could not turn this off.'; }
        render();
      } }, `Turn off ${label}`)
      : h('button', { class: 'btn', type: 'button', 'data-vault': 'add-biometric', onclick: async () => {
        err.textContent = '';
        try { await enrolNative(M.store); toast(`${label} unlock is on`); } catch (ex) { err.textContent = bioError(ex, `Turning on ${label}`); }
        render();
      } }, `Turn on ${label}`));
  }
  const title = h('h3', {}, 'Face ID');
  render();
  return [title, info, row, err];
}

function passkeyBlock(M) {
  if (bio) return nativeBlock(M);
  const items = h('ul', { class: 'vault-passkeys', role: 'list' });
  const err = h('p', { class: 'error', role: 'alert' });
  const add = h('button', { class: 'btn', type: 'button', 'data-vault': 'add-passkey', onclick: async () => {
    err.textContent = '';
    add.disabled = true;
    try {
      await enrol(M.store);
      toast('Passkey added. You can now unlock with it.');
    } catch (ex) { err.textContent = passkeyError(ex, 'Adding the passkey'); }
    add.disabled = false;
    render();
  } }, 'Turn on Face ID / passkey');

  async function render() {
    let list = [];
    try { list = await Store.passkeys(); } catch { /* storage closed: show none */ }
    items.hidden = !list.length;
    items.replaceChildren(...list.map((p) => {
      const label = 'Face ID / passkey added ' + dateFmt.format(p.createdAt);
      return h('li', { class: 'vault-passkey' },
        h('span', {}, label),
        h('button', { class: 'btn danger', type: 'button', 'aria-label': `Remove: ${label}`, onclick: async () => {
          if (!(await confirmDialog('Remove this passkey?', 'It will no longer unlock Deadrop on this device. Your passphrase keeps working.', 'Remove', true))) return;
          try { await M.store.removePasskey(p.id); toast('Passkey removed'); } catch { err.textContent = 'Could not remove the passkey.'; }
          render();
        } }, 'Remove'));
    }));
  }
  render();

  return [
    h('h3', {}, 'Face ID, Touch ID or passkey'),
    h('p', { class: 'muted small' }, webauthn()
      ? 'Unlock with Face ID, Touch ID, your fingerprint or a security key instead of typing your passphrase. The passphrase keeps working, and you still need to remember it.'
      : 'This browser does not support passkeys.'),
    items,
    webauthn() && h('div', { class: 'row' }, add),
    err,
  ];
}

// ---------- trusting this device ----------

const TRUST_CHOICES = [['', 'Always ask'], ['1', '1 day'], ['7', '7 days'], ['30', '30 days'], ['0', 'Until I lock it']];
const TRUST_WARNING = 'Anyone who can use this phone or computer can open your chats, without Face ID or a passphrase. Face ID is safer. Locking Deadrop yourself always asks again.';

/** Open Deadrop without asking when this device is trusted and the time has not run out. Returns an unlocked Store, or null. */
export async function tryTrusted() {
  try { return await Store.unlockTrusted(); } catch { return null; }
}

function trustBlock(M) {
  const err = h('p', { class: 'error', role: 'alert' });
  const info = h('p', { class: 'muted small' });
  const sel = h('select', { id: 'trust-days', 'aria-label': 'Stay unlocked on this device', 'data-vault': 'trust' }, TRUST_CHOICES.map(([v, label]) => h('option', { value: v }, label)));
  async function show() {
    let t = null;
    try { t = await Store.trust(); } catch { /* closed */ }
    sel.value = t ? String(t.days) : '';
    info.textContent = !t ? 'Off. Deadrop asks for your passphrase or Face ID each time it opens.'
      : t.days ? `Deadrop opens without asking until ${dateFmt.format(t.expires)}, then asks again.` : 'Deadrop opens without asking until you lock it.';
  }
  sel.addEventListener('change', async () => {
    err.textContent = '';
    try {
      if (sel.value === '') { await M.store.disableTrust(); toast('Deadrop will ask each time'); }
      else {
        if (!(await confirmDialog('Stay unlocked on this device?', TRUST_WARNING, 'Stay unlocked'))) return show();
        await M.store.enableTrust(Number(sel.value));
        toast('This device is trusted');
      }
    } catch { err.textContent = 'Could not change this setting.'; }
    show();
  });
  show();
  return [
    h('h3', {}, 'Stay unlocked on this device'),
    h('p', { class: 'muted small' }, 'Skip the passphrase when you open Deadrop here. Use it only on a device that is yours and has its own lock.'),
    h('label', { class: 'field' }, h('span', {}, 'Ask me again after'), sel),
    info, err,
  ];
}

/** A one-time card for the chat list that offers a faster way in. Resolves to an element, or null when there is nothing to offer. */
export async function quickUnlockOffer(M) {
  let bioLabel = 'Face ID';
  try {
    if (await M.store.get('kv', 'quick-unlock-asked')) return null;
    if ((await Store.passkeys()).length || (await Store.trust())) return null;
    if (bio) bioLabel = (await bio.available()).label || bioLabel;   // "Touch ID" on a Mac
  } catch { return null; }
  const done = () => { M.store.put('kv', 'quick-unlock-asked', { at: Date.now() }).catch(() => {}); card.remove(); };
  const err = h('p', { class: 'error', role: 'alert' });
  const card = h('section', { class: 'quick-unlock', 'aria-label': 'Unlock faster' },
    h('strong', {}, 'Unlock faster'),
    h('p', { class: 'muted small' }, 'Skip typing your passphrase each time.'),
    err,
    h('div', { class: 'row' },
      bio ? h('button', { class: 'btn primary', type: 'button', 'data-vault': 'offer-biometric', onclick: async () => {
        err.textContent = '';
        try { await enrolNative(M.store); toast(`${bioLabel} unlock is on`); done(); } catch (ex) { err.textContent = bioError(ex, `Turning on ${bioLabel}`); }
      } }, native.platform === 'ios' ? `Use ${bioLabel}` : 'Use fingerprint') : null,
      webauthn() ? h('button', { class: 'btn primary', type: 'button', 'data-vault': 'offer-passkey', onclick: async () => {
        err.textContent = '';
        try { await enrol(M.store); toast('Face ID / passkey is on'); done(); } catch (ex) { err.textContent = passkeyError(ex, 'Turning on Face ID'); }
      } }, 'Use Face ID') : null,
      h('button', { class: 'btn', type: 'button', 'data-vault': 'offer-trust', onclick: async () => {
        if (!(await confirmDialog('Stay unlocked on this device?', TRUST_WARNING, 'Stay unlocked for 30 days'))) return;
        try { await M.store.enableTrust(30); toast('This device is trusted for 30 days'); done(); } catch { err.textContent = 'Could not turn this on.'; }
      } }, 'Stay unlocked'),
      h('button', { class: 'btn link', type: 'button', 'data-vault': 'offer-dismiss', onclick: done }, 'Not now')));
  return card;
}

// ---------- duress PIN (docs/SPEC.md, section D) ----------
// A PIN typed where the passphrase goes opens a decoy: a separate vault of everyday chats and notes.
// Inside the decoy this section looks and behaves the same, but only ever changes the decoy itself.

const DURESS_ABOUT = 'A second PIN that opens a decoy instead of your chats. If someone makes you unlock Deadrop, type the PIN where your passphrase goes. They see a few weeks of everyday chats and notes, and your real chats stay locked.';
const DURESS_LIMITS = 'It only helps when Deadrop asks for your passphrase. With Face ID or Stay unlocked on, Deadrop opens your real chats without asking, and anyone holding your phone up to your face gets in. It does not hide the decoy from someone who copies the phone’s storage with forensic tools, and a shorter PIN makes that easier: they can try every 6-digit PIN. 8 digits is safest.';
const OLD_PIN = 'Your PIN was set when 4 or 5 digits were allowed. If it is that short, change it to 6 to 8 digits. 8 is safest.';

async function quickWayIn() {
  try {
    const [keys, trust] = await Promise.all([Store.passkeys(), Store.trust()]);
    const label = bio ? ((await bio.available()).label || 'Face ID') : 'Face ID';
    if (trust) return 'Stay unlocked is on, so Deadrop opens your real chats without asking. Turn it off above for the duress PIN to work.';
    if (keys.length) return `${label} is on, so Deadrop can open your real chats with your face or finger. Turn it off above if someone could make you unlock.`;
  } catch { /* storage closed */ }
  return '';
}

function showDuress(M, done) {
  const p1 = passField('Duress PIN (6 to 8 digits, 8 is safest)', 'off', 'du1');
  const p2 = passField('Repeat duress PIN', 'off', 'du2');
  for (const f of [p1, p2]) { f.input.inputMode = 'numeric'; f.input.minLength = 6; f.input.maxLength = 8; f.input.pattern = '[0-9]*'; }
  const err = h('p', { class: 'error', role: 'alert' });
  const btn = h('button', { class: 'btn primary', type: 'submit' }, 'Turn on');
  const form = h('form', { class: 'stack', novalidate: true, onsubmit: async (e) => {
    e.preventDefault();
    err.textContent = '';
    const pin = p1.input.value;
    if (!NEW_PIN_RE.test(pin)) return void (err.textContent = 'Use 6 to 8 digits.');
    if (pin !== p2.input.value) return void (err.textContent = 'The two PINs do not match.');
    btn.disabled = true; btn.textContent = 'Making the decoy…';
    try {
      if (M.store.decoy) {
        await deriveKek(pin, new Uint8Array(16), KDF_DEFAULT);   // the same wait as the real thing
        await M.store.put('kv', 'duress', { setAt: Date.now(), digits: pin.length });
      } else {
        const { leftover } = await M.store.setDuress(pin, decoyOps({ name: M.profile?.name || '', settings: M.settings || {}, relay: M.mailbox.relay }));
        if (leftover) { toast('Duress PIN is on. Close Deadrop in your other tabs to finish deleting the old decoy.', 6000); s.close(); return done(); }
      }
      toast('Duress PIN is on');
      s.close();
      done();
    } catch (ex) {
      err.textContent = ex?.message && !(ex instanceof DOMException) ? ex.message : 'Could not turn this on.';
      btn.disabled = false; btn.textContent = 'Turn on';
    }
  } },
    h('p', { class: 'muted' }, DURESS_ABOUT),
    h('p', { class: 'muted small' }, 'Choose a PIN that is not your passphrase. Setting a new PIN makes a fresh decoy. You can open the decoy with the PIN at any time and use it like a normal account, to add your own notes or chats.'),
    h('p', { class: 'muted small', 'data-duress': 'limits' }, DURESS_LIMITS),
    p1.el, p2.el, err, h('div', { class: 'row end' }, btn));
  const s = sheet('Duress PIN', form);
  s.el.dataset.kind = 'duress';
  p1.input.focus();
}

function duressBlock(M) {
  const info = h('p', { class: 'muted small' });
  const warn = h('p', { class: 'error', 'data-duress': 'warning', hidden: true });
  const err = h('p', { class: 'error', role: 'alert' });
  const row = h('div', { class: 'row' });
  async function render() {
    let entry = null;
    try { entry = await M.store.get('kv', 'duress'); } catch { /* closed */ }
    const on = !!entry;
    // Face ID or Stay unlocked first (they bypass the PIN entirely), then a PIN that may be too short.
    const w = on ? (await quickWayIn()) || (entry.digits >= 6 ? '' : OLD_PIN) : '';
    warn.textContent = w; warn.hidden = !w;
    info.textContent = on ? 'On. Typing the duress PIN where your passphrase goes opens the decoy.' : DURESS_ABOUT;
    // replaceChildren() turns null into the text "null", so the Turn off button is only passed when it exists.
    row.replaceChildren(...[
      h('button', { class: 'btn', type: 'button', 'data-duress': on ? 'change' : 'set', onclick: () => showDuress(M, render) }, on ? 'Change duress PIN' : 'Set a duress PIN'),
      on ? h('button', { class: 'btn danger', type: 'button', 'data-duress': 'off', onclick: async () => {
        if (!(await confirmDialog('Turn off the duress PIN?', 'The decoy and anything you added to it are deleted.', 'Turn off', true))) return;
        err.textContent = '';
        try {
          if (M.store.decoy) await M.store.del('kv', 'duress'); else await M.store.clearDuress();
          toast('Duress PIN is off');
        } catch (ex) { err.textContent = ex instanceof StorageBusy ? ex.message : 'Could not turn this off.'; }
        render();
      } }, 'Turn off') : null].filter(Boolean));
  }
  render();
  return [h('h3', {}, 'Duress PIN'), info, warn, h('p', { class: 'muted small' }, DURESS_LIMITS), row, err];
}

// ---------- backup export ----------

function download(data, name) {
  if (native) return native.saveFile(data, name);   // the share sheet; "Save to Files" keeps it
  const url = URL.createObjectURL(new Blob([data], { type: 'application/octet-stream' }));
  const a = h('a', { href: url, download: name, hidden: true });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);   // revoking straight away cancels the download in some browsers
}

function showExport(M) {
  const p1 = passField('Backup passphrase', 'new-password', 'bk1');
  const p2 = passField('Repeat backup passphrase', 'new-password', 'bk2');
  p1.input.minLength = p2.input.minLength = MIN_BACKUP_PASSPHRASE;
  const err = h('p', { class: 'error', role: 'alert' });
  const btn = h('button', { class: 'btn primary', type: 'submit' }, 'Export');
  const form = h('form', { class: 'stack', novalidate: true, onsubmit: async (e) => {
    e.preventDefault();
    err.textContent = '';
    if (p1.input.value.length < MIN_BACKUP_PASSPHRASE) return void (err.textContent = `Use at least ${MIN_BACKUP_PASSPHRASE} characters. Five random words is a good backup passphrase.`);
    if (p1.input.value !== p2.input.value) return void (err.textContent = 'The two passphrases do not match.');
    btn.disabled = true; btn.textContent = 'Encrypting…';
    try {
      if ((await download(await exportBackup(M.store, p1.input.value), backupFileName())) === false) throw new BackupError('The backup was not saved. Try again and choose “Save to Files”.');
      toast('Backup saved. Keep the file and its passphrase safe.');
      s.close();
    } catch (ex) {
      err.textContent = ex instanceof BackupError ? ex.message : 'Could not make the backup.';
      btn.disabled = false; btn.textContent = 'Export';
    }
  } },
    h('p', { class: 'muted' }, 'The backup holds your identity, contacts and every chat, encrypted with a passphrase you choose now. It can be different from your device passphrase.'),
    h('p', { class: 'muted small' }, 'Anyone with the file and this passphrase can read your chats and pretend to be you. If you forget the passphrase, the backup cannot be opened.'),
    p1.el, p2.el, err, h('div', { class: 'row end' }, btn));
  const s = sheet('Export encrypted backup', form);
  s.el.dataset.kind = 'backup-export';
  p1.input.focus();
}

function backupBlock(M) {
  return [
    h('h3', {}, 'Backup'),
    h('p', { class: 'muted small' }, 'Save an encrypted file with your contacts and chats, to move to a new device or recover from a lost one. After restoring, each contact has to scan a new code with you before you can message again.'),
    h('div', { class: 'row' }, h('button', { class: 'btn', type: 'button', 'data-vault': 'export', onclick: () => showExport(M) }, 'Export encrypted backup')),

    autoBackup.settingsBlock(M),
  ];
}

// ---------- restore ----------

function showRestore(onRestored) {
  const file = h('input', { type: 'file', id: 'rs-file', accept: '.deadrop,application/octet-stream', required: true });
  const bp = passField('Backup passphrase', 'off', 'rs-backup');
  const p1 = passField('New passphrase for this device', 'new-password', 'rs-pass1');
  const p2 = passField('Repeat new passphrase', 'new-password', 'rs-pass2');
  const err = h('p', { class: 'error', role: 'alert' });
  const btn = h('button', { class: 'btn primary', type: 'submit' }, 'Restore');
  const fail = (msg) => { err.textContent = msg; btn.disabled = false; btn.textContent = 'Restore'; };
  const form = h('form', { class: 'stack', novalidate: true, onsubmit: async (e) => {
    e.preventDefault();
    err.textContent = '';
    const f = file.files[0];
    if (!f) return void (err.textContent = 'Choose your backup file first.');
    if (f.size > MAX_BACKUP_FILE) return void (err.textContent = 'That file is too large to be a Deadrop backup.');
    if (!bp.input.value) return void (err.textContent = 'Enter the passphrase you chose for the backup.');
    if (p1.input.value.length < 8) return void (err.textContent = 'Use at least 8 characters for the new device passphrase.');
    if (p1.input.value !== p2.input.value) return void (err.textContent = 'The two new passphrases do not match.');
    btn.disabled = true; btn.textContent = 'Restoring…';
    let store;
    try {
      // Everything is decrypted and checked before the first write, and the write is one transaction.
      const contents = await decryptBackup(new Uint8Array(await f.arrayBuffer()), bp.input.value);
      store = await Store.restore(p1.input.value, restoreOps(contents, relayOrigin()));
    } catch (ex) {
      return fail(ex instanceof BackupError ? ex.message : (/already has Deadrop data/.test(ex?.message) ? ex.message : 'Could not restore the backup. Nothing was changed.'));
    }
    s.close();
    try { await onRestored(store); } catch { location.reload(); }   // the data is saved: fall back to the unlock screen
  } },
    h('p', { class: 'muted' }, 'Your identity, contacts and chats come back from the backup file. Each contact then has to scan a new code with you before you can message them again.'),
    h('p', { class: 'muted small' }, 'Restore only to replace a device you no longer use. The same identity on two devices will not work.'),
    h('label', { class: 'field' }, h('span', {}, 'Backup file'), file),
    bp.el, p1.el, p2.el, err, h('div', { class: 'row end' }, btn));
  bp.input.minLength = 1;
  const s = sheet('Restore from a backup', form);
  s.el.dataset.kind = 'backup-restore';
}

// ---------- hooks used by app.js ----------

/** Extra controls for the first-run screen (for example "Restore a backup"), or null. Call onRestored(store) with an unlocked Store. */
export function setupExtras({ onRestored }) {
  return h('button', { class: 'btn link', type: 'button', 'data-vault': 'restore', onclick: () => showRestore(onRestored) }, 'Have a backup? Restore it');
}

/** Extra controls for the unlock screen, or null. Call onUnlocked(store) with an unlocked Store. */
export function unlockExtras({ onUnlocked, onError }) {
  if (bio) return nativeUnlock({ onUnlocked, onError });
  if (!webauthn()) return null;
  // Whether a passkey is enrolled is only known after a storage read, so the button appears once that finishes.
  const box = h('div', { class: 'vault-unlock', hidden: true });
  Store.passkeys().then((list) => {
    if (!list.length) return;
    const btn = h('button', { class: 'btn block', type: 'button', 'data-vault': 'passkey-unlock', onclick: async () => {
      onError('');
      btn.disabled = true;
      let store;
      try {
        const { id, prf } = await prfFor(await Store.passkeys());
        if (!prf) throw new Error('That passkey did not return a key. Use your passphrase.');
        store = await Store.unlockWithPasskey(id, prf);
        await onUnlocked(store);
      } catch (ex) {
        if (store) { try { store.close(); } catch { /* already closed */ } }
        onError(store ? 'Could not open your chats. Try your passphrase.' : passkeyError(ex, 'Passkey unlock') + (ex?.name === 'NotAllowedError' ? ' You can use your passphrase instead.' : ''));
        btn.disabled = false;
      }
    } }, 'Unlock with passkey');
    box.append(btn);
    box.hidden = false;
  }).catch(() => { /* storage unavailable: the passphrase form reports it */ });
  return box;
}

function nativeUnlock({ onUnlocked, onError }) {
  const box = h('div', { class: 'vault-unlock', hidden: true });
  Promise.all([Store.passkeys(), bio.available()]).then(([list, { ok, label }]) => {
    if (!ok || !list.some(isNativeEntry)) return;
    const go = async () => {
      onError('');
      btn.disabled = true;
      let store;
      try {
        const secret = unb64u(await bio.load('Unlock your chats'));
        store = await Store.unlockWithPasskey(NATIVE_ID, secret);
        await onUnlocked(store);
      } catch (ex) {
        if (store) { try { store.close(); } catch { /* already closed */ } }
        onError(store ? 'Could not open your chats. Try your passphrase.' : bioError(ex, `${label} unlock`));
        btn.disabled = false;
      }
    };
    const btn = h('button', { class: 'btn block', type: 'button', 'data-vault': 'biometric-unlock', onclick: go }, `Unlock with ${label}`);
    box.append(btn);
    box.hidden = false;
    go();   // ask straight away, like other apps do; cancelling leaves the passphrase form
  }).catch(() => { /* storage unavailable: the passphrase form reports it */ });
  return box;
}

/** A <section class="group"> for Settings, or null. */
/** Settings > Privacy & Security: Face ID or passkey, Stay unlocked, duress PIN. */
export function securitySection(M) {
  return h('section', { class: 'group vault' }, passkeyBlock(M), trustBlock(M), duressBlock(M));
}

/** Settings > Backup: export now, and automatic backups (Pro). */
export function backupSection(M) {
  return h('section', { class: 'group vault backup' }, backupBlock(M));
}
