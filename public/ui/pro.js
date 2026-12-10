// Deadrop Pro: a lifetime upgrade that adds looks (themes, backdrops, bubble styles) and more linked devices.
// Imported first by app.js so the Pro state is known before dom.js applies the theme.
//
// Web: a $3.99 Polar key, through the shared ProLine (pro-line.js, loaded as a classic script before the app).
// iPhone app: bought through the App Store (StoreKit), or unlocked with a Polar key bought on the web
// (App Review 3.1.3(b): allowed because the same thing is also sold in the app). The ProLine dialog with its
// web prices is never shown in the app; ui/pro-native.js has the app's own sheet.
// Privacy: with no key stored nothing here touches the Pro server. With a key, Deadrop asks the Pro server
// (pro.drazenfire.workers.dev) at most once a day whether the key is still valid; that request carries the key and
// nothing else: no contacts, no messages, no identity key. App Store ownership is checked on the device.

export const PERKS = [
  '6 more themes: Blackout, Toxic, Glacier, Blood Moon, Vapor and Circuit',
  '5 animated backgrounds for any theme: digital rain, starfield, snow, embers and fireflies',
  '4 more message bubble styles: round, sharp, terminal and glass',
  '7 more fonts: Fira Code, Geist Mono, Martian Mono, Red Hat Mono, Caveat, Dancing Script and Shantell Sans',
  'Link up to 5 devices (2 without Pro)',
  'Automatic encrypted backups every day or week, to iCloud Drive or a folder you choose',
];
export const FREE = 'Messaging, groups, files, encrypted backups you make yourself, passkeys and every privacy and security feature are the same for everyone and always free, along with 2 linked devices and the 8 standard themes. If Pro ever ends, nothing you have stops working: automatic backups pause and you cannot link another device.';

const P = globalThis.ProLine;
const store = globalThis.DeadropNative?.store?.available ? globalThis.DeadropNative.store : null;
const IAP_KEY = 'deadrop-iap-pro';   // last known App Store ownership, so the theme is right at launch before StoreKit answers

if (P) P.init({ line: 'deadrop', app: 'Deadrop', perks: PERKS, free: FREE });

const listeners = new Set();
let iap = false;
try { iap = !!store && localStorage.getItem(IAP_KEY) === '1'; } catch { /* storage off */ }

export const isPro = () => iap || !!(P && P.isPro());
export const proAvailable = () => !!P || !!store;
export const proState = () => (iap ? 'active' : P ? P.state() : 'none');
export const viaAppStore = () => iap;
export function onProChange(fn) {
  listeners.add(fn);
  const off = P ? P.onChange(fn) : () => {};
  return () => { listeners.delete(fn); off(); };
}
// dom.js reads this to decide whether Pro looks may be applied.
globalThis.DeadropPro = Object.freeze({ isPro });

/** Record App Store ownership and tell listeners when it changed. */
export function setAppStorePro(owned) {
  owned = !!owned;
  try { if (owned) localStorage.setItem(IAP_KEY, '1'); else localStorage.removeItem(IAP_KEY); } catch { /* storage off */ }
  if (owned === iap) return;
  const before = isPro();
  iap = owned;
  if (isPro() !== before) for (const fn of listeners) { try { fn(proState()); } catch { /* listener failed */ } }
}

// Confirm App Store ownership once at launch (it also catches refunds and purchases made on another device).
if (store) store.owned().then((owned) => { if (owned !== null) setAppStorePro(owned); }).catch(() => {});

/** Open the Deadrop Pro dialog. It is a plain overlay, so any open <dialog> (which sits in the top layer) is closed first. */
export function openPro(why) {
  if (store) { import('./pro-native.js').then((m) => m.showProSheet(why)); return; }
  if (!P) return;
  for (const d of document.querySelectorAll('dialog[open]')) d.close();
  P.open(why ? { why } : {});
}
