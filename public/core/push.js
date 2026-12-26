// Client side of push while the app is closed. The relay sends an empty Web Push; the service worker shows "New message".
// In the iOS and Android apps the address is instead "fcm:<token>" from Firebase Cloud Messaging, and the
// system shows the same fixed "New message" alert (see src/fcm.js).
// State lives in the encrypted kv store under 'push': { on: boolean, endpoint?: string }.

import { b64u, unb64u } from './bytes.js';
import { native } from './platform.js';

const nativeTarget = (token) => 'fcm:' + token;

/** True when alerts are allowed for Deadrop (browser permission, or the app's system setting). */
export async function permitted() {
  if (native) return (await native.push.permission()) === 'granted';
  return 'Notification' in globalThis && Notification.permission === 'granted';
}

/** null when push can work here, otherwise one plain sentence saying why not. */
export function unsupportedReason(env = globalThis) {
  if (env.DeadropNative) return null;
  const iosLike = /iPad|iPhone|iPod/.test(env.navigator?.userAgent || '') || (env.navigator?.platform === 'MacIntel' && env.navigator?.maxTouchPoints > 1);
  const standalone = env.matchMedia?.('(display-mode: standalone)')?.matches || env.navigator?.standalone === true;
  if (iosLike && !standalone) return 'On iPhone and iPad, add Deadrop to your Home Screen first (Share, then Add to Home Screen), then open it from there.';
  if (!('serviceWorker' in (env.navigator || {})) || !('PushManager' in env) || !('Notification' in env)) return 'This browser cannot show alerts while Deadrop is closed.';
  return null;
}

export const getState = async (M) => (await M.store.get('kv', 'push')) || { on: false };
const setState = (M, v) => M.store.put('kv', 'push', v);

async function relayKey(M) {
  const res = await fetch(new URL('/relay/v1/push/key', M.mailbox.relay));
  if (!res.ok) throw new Error('The relay could not give a push key. Try again later.');
  const key = unb64u((await res.text()).trim());
  if (key.length !== 65 || key[0] !== 4) throw new Error('The relay sent an invalid push key.');
  return key;
}

const sameKey = (sub, key) => {
  const cur = sub.options?.applicationServerKey;
  return !cur || b64u(new Uint8Array(cur)) === b64u(key);
};

/** Ask permission, subscribe, tell the relay. Throws an Error with a readable message. */
export async function enable(M) {
  if (native) {
    const endpoint = nativeTarget(await native.push.enable());
    await M.relayRequest({ t: 'push-set', endpoint });
    await setState(M, { on: true, endpoint });
    M.syncMutes();   // muted contacts stay silent from the first alert
    return;
  }
  const why = unsupportedReason();
  if (why) throw new Error(why);
  if ((await Notification.requestPermission()) !== 'granted') throw new Error('Notifications are blocked. Allow them for Deadrop in your browser settings, then try again.');
  const key = await relayKey(M);
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (sub && !sameKey(sub, key)) { await sub.unsubscribe(); sub = null; }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await M.relayRequest({ t: 'push-set', endpoint: sub.endpoint });
  await setState(M, { on: true, endpoint: sub.endpoint });
  M.syncMutes();
}

/** Ask the relay to send one alert now. Resolves to one plain sentence saying what happened. */
export async function test(M) {
  const r = await M.relayRequest({ t: 'push-test' }, 15000);
  if (r?.result === 'none') return 'The relay has no alert address for this device. Turn the switch off and on again.';
  if (r?.result === 'sent') return 'Sent. The alert should appear in a few seconds.';
  return `The push service refused the alert (${r?.reason || r?.status || 'no answer'}).`;
}

export async function disable(M) {
  if (native) {
    await M.relayRequest({ t: 'push-clear' });
    await native.push.disable();
    await setState(M, { on: false });
    M.syncMutes();   // no alerts, so the relay need not know who is muted
    return;
  }
  try {
    const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
    await sub?.unsubscribe();
  } catch { /* nothing to unsubscribe */ }
  await M.relayRequest({ t: 'push-clear' });
  await setState(M, { on: false });
  M.syncMutes();
}

/** After unlock: if the browser's endpoint changed (or the relay was reset), tell the relay again. Never throws. */
export async function resync(M) {
  try {
    const st = await getState(M);
    if (native) {
      if (!st.on) return;
      const token = await native.push.token();
      if (!token) { await setState(M, { on: false }); return; }   // alerts were turned off in system settings
      const endpoint = nativeTarget(token);
      if (endpoint !== st.endpoint) {
        await M.relayRequest({ t: 'push-set', endpoint });
        await setState(M, { on: true, endpoint });
      }
      return;
    }
    if (!st.on || unsupportedReason() || Notification.permission !== 'granted') return;
    const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
    if (!sub) { await setState(M, { on: false }); return; }
    if (sub.endpoint !== st.endpoint) {
      await M.relayRequest({ t: 'push-set', endpoint: sub.endpoint });
      await setState(M, { on: true, endpoint: sub.endpoint });
    }
  } catch { /* try again next unlock */ }
}
