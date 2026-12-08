// Where Deadrop is running. In the iOS and Android apps, native/www/native.js sets globalThis.DeadropNative
// before any module loads; on the web it is absent and everything behaves as the PWA always has.

/** The native bridge, or null on the web. Its shape is documented in native/native-entry.js. */
export const native = globalThis.DeadropNative || null;

/** The relay a new mailbox lives on: the app always uses the public relay; the web uses whoever served it. */
export const relayOrigin = () => native?.relay || location.origin;

/** True when version a (like "1.2.0") is newer than b. Missing parts count as 0. */
export function newerVersion(a, b) {
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}
