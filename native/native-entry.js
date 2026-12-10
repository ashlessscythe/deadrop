// The bridge between Deadrop's web code and the native shell, bundled by build-www.mjs into www/native.js.
// It is the only file that talks to Capacitor. The web code reads globalThis.DeadropNative and never
// imports anything native, so the same public/ folder still runs as the PWA.
//
// Plugins are registered by name (no web fallbacks bundled): this file only ever runs inside the apps.

import { Capacitor, CapacitorHttp, registerPlugin } from '@capacitor/core';
import { LOOKUP, parseLookup } from '../src/appstore.js';

const RELAY = 'https://deadrop.tonysapps.info';
const SECRET_KEY = 'deadrop.unlock';
const BIOMETRY_CURRENT_SET = 1;

const FirebaseMessaging = registerPlugin('FirebaseMessaging');
const NativeBiometric = registerPlugin('NativeBiometric');
const App = registerPlugin('App');
const Filesystem = registerPlugin('Filesystem');
const Share = registerPlugin('Share');
const NativePurchases = registerPlugin('NativePurchases');
const Keyboard = registerPlugin('Keyboard');
const ShareInbox = registerPlugin('ShareInbox');
const Haptics = registerPlugin('Haptics');
const BackupFolder = registerPlugin('BackupFolder');   // the app's own plugin: ios/App/App/BackupFolder.swift

// No Previous / Next / Done bar above the iPhone keyboard: Deadrop's forms have their own buttons.
if (Capacitor.getPlatform() === 'ios') Keyboard.setAccessoryBarVisible({ isVisible: false }).catch(() => {});

// The keyboard slides over the web view, which keeps its size (capacitor.config.json: resize "none"). The page
// follows it with CSS instead (--kb in style.css), in step with the keyboard's own animation, so the composer
// rides up with it rather than jumping into place after it lands. html.kb-anim switches the transition on only
// for that slide, so rotating the phone or a window resize is not animated.
if (Capacitor.getPlatform() === 'ios') {
  const root = document.documentElement;
  let settle = null;
  const slide = (height) => {
    clearTimeout(settle);
    root.classList.add('kb-anim');
    root.style.setProperty('--kb', `${Math.max(0, Math.round(height || 0))}px`);
    settle = setTimeout(() => root.classList.remove('kb-anim'), 400);
  };
  Keyboard.addListener('keyboardWillShow', ({ keyboardHeight }) => slide(keyboardHeight)).catch(() => {});
  Keyboard.addListener('keyboardWillHide', () => slide(0)).catch(() => {});
  // The web view no longer knows the keyboard covers part of it, so bring a field that ended up under it
  // (a form on the setup screens, a sheet's text box) into view once the keyboard is up.
  // If WebKit still nudges the whole page up to reveal a field, put it back: the layout already moved.
  addEventListener('scroll', () => { if (scrollY || scrollX) scrollTo(0, 0); }, { passive: true });
  Keyboard.addListener('keyboardDidShow', () => {
    const el = document.activeElement;
    if (el && el !== document.body && !el.closest('.composer')) el.scrollIntoView({ block: 'nearest' });
  }).catch(() => {});
}

const PRO_PRODUCT = 'info.tonysapps.deadrop.pro';   // App Store Connect: in-app purchase, non-consumable

const CHUNK = 768 * 1024;   // bytes per bridge call; keeps each base64 string small
const b64 = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(s); };

/** Write bytes to a file in the app's cache, a chunk per bridge call. */
async function writeCache(path, bytes) {
  let first = true;
  for (let i = 0; i < Math.max(bytes.length, 1); i += CHUNK) {
    const data = b64(bytes.subarray(i, i + CHUNK));
    if (first) await Filesystem.writeFile({ path, data, directory: 'CACHE', recursive: true });
    else await Filesystem.appendFile({ path, data, directory: 'CACHE' });
    first = false;
  }
}

const platform = Capacitor.getPlatform();   // 'ios' | 'android'
// The Mac app is the iOS app built for Mac Catalyst: Capacitor still says 'ios', but its web view reports a
// Mac with no touch screen (an iPad reports 'iPad', or touch points when it asks for the desktop site).
const mac = platform === 'ios' && navigator.platform === 'MacIntel' && !(navigator.maxTouchPoints > 0);

async function permission() {
  const { receive } = await FirebaseMessaging.checkPermissions();
  return receive;   // 'granted' | 'denied' | 'prompt' | 'prompt-with-rationale'
}

let tokenListeners = [];
FirebaseMessaging.addListener('tokenReceived', ({ token }) => { for (const fn of tokenListeners) { try { fn(token); } catch { /* listener failed */ } } }).catch(() => {});

globalThis.DeadropNative = Object.freeze({
  platform,
  mac,
  relay: RELAY,

  /** A small tap felt in the hand: 'light' | 'medium' | 'select' | 'success' | 'warning'. Nothing on a Mac. Never throws. */
  haptic(kind = 'light') {
    if (mac) return;
    const p = kind === 'select' ? Haptics.selectionStart().then(() => Haptics.selectionChanged())
      : kind === 'success' || kind === 'warning' ? Haptics.notification({ type: kind.toUpperCase() })
      : Haptics.impact({ style: kind === 'medium' ? 'MEDIUM' : 'LIGHT' });
    p?.catch?.(() => {});
  },

  push: Object.freeze({
    permission,
    /** Ask for permission and return this device's FCM token. Throws with a readable message. */
    async enable() {
      let state = await permission();
      if (state !== 'granted') state = (await FirebaseMessaging.requestPermissions()).receive;
      if (state !== 'granted') throw new Error('Notifications are off for Deadrop. Turn them on in Settings, then try again.');
      const { token } = await FirebaseMessaging.getToken();
      if (!token) throw new Error('This device did not give a notification address. Try again later.');
      return token;
    },
    async disable() { try { await FirebaseMessaging.deleteToken(); } catch { /* nothing to delete */ } },
    /** The current token when permission is granted, else null. Never throws. */
    async token() {
      try { return (await permission()) === 'granted' ? (await FirebaseMessaging.getToken()).token || null : null; } catch { return null; }
    },
    onToken(fn) { tokenListeners.push(fn); },
    async clearDelivered() { try { await FirebaseMessaging.removeAllDeliveredNotifications(); } catch { /* none */ } },
  }),

  biometric: Object.freeze({
    /** { ok, label } where label is "Face ID", "Touch ID" or "fingerprint". */
    async available() {
      try {
        const r = await NativeBiometric.isAvailable();
        const label = platform === 'ios' ? (r.biometryType === 2 ? 'Face ID' : r.biometryType === 4 ? 'Optic ID' : 'Touch ID') : 'fingerprint';
        return { ok: !!r.isAvailable, label };
      } catch { return { ok: false, label: '' }; }
    },
    /** Keep a secret in the Keychain / Keystore, readable only after a biometric check on this device. */
    async save(secret) {
      await NativeBiometric.setData({ key: SECRET_KEY, value: secret, accessControl: BIOMETRY_CURRENT_SET, title: 'Turn on biometric unlock', negativeButtonText: 'Cancel' });
    },
    /** Ask for Face ID / fingerprint and return the secret. Throws when cancelled or missing. */
    async load(reason) {
      const { value } = await NativeBiometric.getSecureData({ key: SECRET_KEY, reason, title: 'Unlock Deadrop', negativeButtonText: 'Use passphrase' });
      return value;
    },
    async saved() { try { return (await NativeBiometric.isDataSaved({ key: SECRET_KEY })).isSaved; } catch { return false; } },
    async remove() { try { await NativeBiometric.deleteData({ key: SECRET_KEY }); } catch { /* nothing stored */ } },
  }),

  /**
   * Hand bytes to the system share sheet ("Save to Files", AirDrop, another app). The file is written
   * to the app's cache only for as long as the sheet is open, then deleted. Resolves false if cancelled.
   */
  async saveFile(bytes, name) {
    const path = 'share/' + name;
    await writeCache(path, bytes);
    try {
      const { uri } = await Filesystem.getUri({ path, directory: 'CACHE' });
      await Share.share({ title: name, files: [uri] });
      return true;
    } catch (e) {
      if (/cancel/i.test(String(e?.message || e))) return false;
      throw e;
    } finally {
      try { await Filesystem.deleteFile({ path, directory: 'CACHE' }); } catch { /* already gone */ }
    }
  },

  /**
   * Automatic backups into a folder the person picks once (iCloud Drive, On My iPhone, or another provider's
   * folder in Files). The app keeps a bookmark to that folder, not a copy of anything. iPhone, iPad and Mac.
   */
  backups: platform !== 'ios' ? null : Object.freeze({
    /** Show the folder picker. Resolves { name, ref, icloud } (ref: the folder bookmark), or null when cancelled. */
    async pick() {
      try {
        const r = await BackupFolder.pick();
        return { name: String(r.name || 'Folder'), ref: String(r.bookmark), icloud: !!r.icloud };
      } catch (e) {
        if (/cancel/i.test(String(e?.message || e))) return null;
        throw new Error('Deadrop cannot use that folder. Choose another one.');
      }
    },
    /**
     * Write `bytes` as `name` into the folder, then delete all but the newest `keep` automatic backups there.
     * Resolves a fresh folder bookmark when the old one went stale (keep it), else null. Throws a readable message.
     */
    async write(ref, bytes, name, keep) {
      const path = 'autobackup/' + name;
      await writeCache(path, bytes);
      try {
        const { uri } = await Filesystem.getUri({ path, directory: 'CACHE' });
        const r = await BackupFolder.write({ bookmark: ref, source: uri, name, keep });
        return r?.bookmark || null;
      } catch (e) {
        throw new Error(String(e?.message || '') || 'Could not write the backup to its folder.');
      } finally {
        try { await Filesystem.deleteFile({ path, directory: 'CACHE' }); } catch { /* already gone */ }
      }
    },
  }),

  /** Calls fn(url) for an https link that opened the app (an invite link), including the one it was launched with. */
  onOpenUrl(fn) {
    App.addListener('appUrlOpen', ({ url }) => fn(url)).catch(() => {});
    App.getLaunchUrl().then((r) => { if (r?.url) fn(r.url); }).catch(() => {});
  },

  /** Deadrop Pro through the App Store (StoreKit 2, on-device verification). iPhone only for now. */
  store: Object.freeze({
    available: platform === 'ios',
    /** The App Store country as ISO alpha-3 (for example "USA"), or "" when unknown. */
    async storefront() { try { return (await NativePurchases.getStorefront()).countryCode || ''; } catch { return ''; } },
    /** { price } as the App Store shows it, or null when the product is not available. */
    async product() {
      try {
        const { products } = await NativePurchases.getProducts({ productIdentifiers: [PRO_PRODUCT], productType: 'inapp' });
        const p = products?.find((x) => x.identifier === PRO_PRODUCT);
        return p ? { price: p.priceString || '' } : null;
      } catch { return null; }
    },
    /** True when this Apple ID owns Pro (verified current entitlement), null when the App Store could not be asked. Never throws. */
    async owned() {
      try {
        const { purchases } = await NativePurchases.getPurchases({ productType: 'inapp', onlyCurrentEntitlements: true });
        return !!purchases?.some((t) => t.productIdentifier === PRO_PRODUCT);
      } catch { return null; }
    },
    /** Buy Pro. Resolves true when bought, false when cancelled; throws with a readable message otherwise. */
    async buy() {
      try {
        const t = await NativePurchases.purchaseProduct({ productIdentifier: PRO_PRODUCT, productType: 'inapp', quantity: 1 });
        return t?.productIdentifier === PRO_PRODUCT;
      } catch (e) {
        if (/cancel/i.test(String(e?.message || e))) return false;
        throw new Error('The App Store could not complete the purchase. Try again later.');
      }
    },
    /** Ask the App Store for earlier purchases (may show an Apple ID sign-in), then report ownership. */
    async restore() { try { await NativePurchases.restorePurchases(); } catch { /* signed out or offline */ } return this.owned(); },
  }),

  /**
   * What other apps shared to Deadrop from the share sheet (iPhone, iPad and Mac), taken out of the inbox
   * the share extension fills (ios/App/ShareExtension). Each item is { kind: 'text', text } or
   * { kind: 'file', file: File } or, for a file over the size limit, { kind: 'file', file: null, name, size }.
   * The copies are deleted once read. Resolves [] when nothing is waiting. Never throws.
   */
  async takeShared() {
    if (platform !== 'ios') return [];
    let batches;
    try { ({ batches } = await ShareInbox.pending()); } catch { return []; }
    if (!batches?.length) return [];
    const items = [];
    for (const b of batches) {
      for (const it of b.items || []) {
        if (it.kind === 'text' && typeof it.text === 'string' && it.text) items.push({ kind: 'text', text: it.text });
        else if (it.kind === 'file' && it.tooBig) items.push({ kind: 'file', file: null, name: String(it.name || 'file'), size: Number(it.size) || 0 });
        else if (it.kind === 'file' && typeof it.path === 'string') {
          try {
            const res = await fetch(Capacitor.convertFileSrc(encodeURI(it.path)));
            if (!res.ok) continue;
            const blob = await res.blob();
            items.push({ kind: 'file', file: new File([blob], String(it.name || 'file'), { type: String(it.type || blob.type || '') }) });
          } catch { /* unreadable: left out */ }
        }
      }
    }
    try { await ShareInbox.discard({ ids: batches.map((b) => b.id) }); } catch { /* removed after a day anyway */ }
    return items;
  },

  /**
   * The version the App Store offers, asked of Apple's public lookup (by App Store id only, nothing about
   * the user) through the native HTTP client, since Apple's answer carries no CORS header for the web view.
   * Returns { version, url } or { version: null }. Never throws.
   */
  async storeVersion() {
    try {
      const res = await CapacitorHttp.get({ url: LOOKUP, responseType: 'text' });
      if (res.status !== 200) return { version: null };
      return parseLookup(typeof res.data === 'string' ? JSON.parse(res.data) : res.data);
    } catch { return { version: null }; }
  },

  /** This app's own version, as the App Store shows it (for example "1.0"). */
  async version() { try { return (await App.getInfo()).version || null; } catch { return null; } },

  /** This app's version and build number, as the native app reports them: { version: "1.5.3", build: "136" }. */
  async info() { try { const { version, build } = await App.getInfo(); return { version: version || null, build: build || null }; } catch { return { version: null, build: null }; } },

  /** Calls fn(true) when the app comes to the front and fn(false) when it goes to the background. */
  onActive(fn) { App.addListener('appStateChange', ({ isActive }) => fn(isActive)).catch(() => {}); },
});
