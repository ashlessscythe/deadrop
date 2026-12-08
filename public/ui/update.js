// "Update now" banner.
//  - iPhone app: asks Apple's public lookup which version the App Store offers (native.storeVersion),
//    falling back to the relay, which serves the version a scheduled GitHub job records. An app cannot
//    install its own update, so the button opens the App Store page. Before the app is listed, or on TestFlight builds with nothing newer, nothing shows.
//  - Website: the service worker changes with each release; when the new one takes over an open page,
//    the button reloads it. A first visit (no worker yet) shows nothing.
import { native, newerVersion } from '../core/platform.js';
import { h, iconBtn } from './dom.js';

const STORE_CHECK_EVERY = 6 * 3600e3;
const WEB_CHECK_EVERY = 30 * 60e3;
const DISMISSED = 'deadrop.update-dismissed';
let lastCheck = 0;

function show(text, action, version) {
  document.querySelector('.update-bar')?.remove();
  const bar = h('div', { class: 'update-bar', role: 'status' },
    h('span', {}, text), action,
    iconBtn('close', 'Not now', () => {
      bar.remove();
      if (version) try { localStorage.setItem(DISMISSED, version); } catch { /* storage off: it may show again */ }
    }));
  document.body.append(bar);
}

async function checkStore() {
  if (Date.now() - lastCheck < STORE_CHECK_EVERY) return;
  lastCheck = Date.now();
  try {
    const mine = await native.version();
    // 1.4.2 and later ask Apple themselves; the relay's answer (kept current by a scheduled job) is the
    // fallback, and the only source for builds before 1.4.2.
    let found = native.storeVersion ? await native.storeVersion() : { version: null };
    if (!found?.version) found = await (await fetch(native.relay + '/relay/v1/app/ios', { cache: 'no-store' })).json();
    const { version, url } = found || {};
    if (!mine || typeof version !== 'string' || !newerVersion(version, mine)) return;
    if (typeof url !== 'string' || !url.startsWith('https://apps.apple.com/')) return;
    let dismissed = null;
    try { dismissed = localStorage.getItem(DISMISSED); } catch { /* storage off */ }
    if (dismissed === version) return;
    show(`Deadrop ${version} is in the App Store.`, h('a', { class: 'btn primary', href: url, target: '_blank', rel: 'noopener' }, 'Update now'), version);
  } catch { /* offline or relay unreachable: try again next time */ }
}

export function watchUpdates() {
  if (native) {
    if (native.platform !== 'ios') return;   // Android: no store check yet
    if (native.mac) return;   // Mac: the relay only knows the iPhone version, which can be ahead of the Mac one
    checkStore();
    native.onActive((active) => { if (active) checkStore(); });
    return;
  }
  if (!('serviceWorker' in navigator)) return;
  const sw = navigator.serviceWorker;
  if (sw.controller) {
    sw.addEventListener('controllerchange', () => show('A new version of Deadrop is ready.',
      h('button', { class: 'btn primary', type: 'button', onclick: () => location.reload() }, 'Update now')));
  }
  // An installed web app can stay open for days, so look for a new release whenever it comes back.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || Date.now() - lastCheck < WEB_CHECK_EVERY) return;
    lastCheck = Date.now();
    sw.getRegistration().then((r) => r?.update()).catch(() => {});
  });
}
