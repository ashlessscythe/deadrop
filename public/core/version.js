// The version shown under the chat list and in Settings. Nothing here is typed by hand:
//  - In the apps it comes from the native app itself (MARKETING_VERSION and the build number that
//    .github/workflows/native.yml stamps on each build), e.g. "1.5.3 (136)".
//  - On the website it comes from version.json, which .github/workflows/deploy.yml writes at deploy time
//    (the app version in the iOS project plus the commit deployed), e.g. "1.5.3 · d5050a8".
//    A local `wrangler dev` has no version.json, so it shows "dev".
import { native } from './platform.js';

let pending = null;

/** A short label for this build of Deadrop. Never throws. */
export function versionLabel() {
  return pending ||= (async () => {
    if (native) {
      const { version, build } = native.info ? await native.info() : { version: await native.version?.(), build: null };
      if (!version) return '';
      return build && build !== version ? `${version} (${build})` : version;
    }
    try {
      const res = await fetch('version.json', { cache: 'no-store' });
      const { version, commit } = await res.json();
      const v = typeof version === 'string' ? version.slice(0, 20) : '';
      const c = typeof commit === 'string' ? commit.slice(0, 7) : '';
      return [v, c].filter(Boolean).join(' · ') || 'dev';
    } catch { return 'dev'; }
  })();
}
