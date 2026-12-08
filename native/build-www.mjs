// Builds www/ for Capacitor from Deadrop's PWA in ../public:
//  - copies every file except the service worker and Cloudflare's _headers (neither applies in the app),
//  - turns the CSP from _headers into a <meta> tag, since the app's pages are not served by the Worker,
//  - bundles native-entry.js (Capacitor plugin bridge) into www/native.js and loads it before the app.
// Run: node build-www.mjs   (then `npx cap sync`)
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

const here = import.meta.dirname;
const src = path.join(here, '..', 'public');
const out = path.join(here, 'www');
// Deadrop Pro in the app is bought through the App Store or unlocked with a web key (public/ui/pro-native.js).
// pro-line.js stays for key checks; its web dialog and stylesheet are never used in the app.
// The privacy and support pages are web pages the app links to, not part of the app.
const SKIP = new Set(['sw.js', '_headers', 'pro-line.css', 'privacy', 'support', 'about', 'legal.css']);

fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(src, out, { recursive: true, filter: (f) => !SKIP.has(path.basename(f)) });

// CSP: same policy as the website. frame-ancestors is ignored in <meta>, so it is dropped;
// the relay origin stays reachable through `connect-src https: wss:`.
const headers = fs.readFileSync(path.join(src, '_headers'), 'utf8');
const csp = /Content-Security-Policy:\s*(.+)/.exec(headers)?.[1]?.trim();
if (!csp) throw new Error('No Content-Security-Policy in public/_headers');
const metaCsp = csp.split(';').map((d) => d.trim()).filter((d) => d && !d.startsWith('frame-ancestors') && !d.startsWith('manifest-src') && !d.startsWith('worker-src')).join('; ');

const indexPath = path.join(out, 'index.html');
let html = fs.readFileSync(indexPath, 'utf8');
const marker = '<meta charset="utf-8">';
if (!html.includes(marker)) throw new Error('index.html changed: no charset meta to anchor the CSP');
html = html.replace(marker, `${marker}\n<meta http-equiv="Content-Security-Policy" content="${metaCsp}">`);
// The Safari "Open / Get" App Store bar means nothing inside the app itself.
for (const tag of ['<meta name="apple-itunes-app" content="app-id=6841588513">\n', '<link rel="manifest" href="manifest.json">\n', '<link rel="stylesheet" href="pro-line.css">\n']) {
  if (!html.includes(tag)) throw new Error(`index.html changed: expected ${tag.trim()}`);
  html = html.replace(tag, '');
}
const firstScript = html.indexOf('<script');
if (firstScript < 0) throw new Error('index.html changed: no <script> to load the native bridge before');
html = html.slice(0, firstScript) + '<script src="native.js"></script>\n' + html.slice(firstScript);
fs.writeFileSync(indexPath, html);

await build({
  entryPoints: [path.join(here, 'native-entry.js')],
  outfile: path.join(out, 'native.js'),
  bundle: true, format: 'iife', target: ['safari15', 'chrome100'], minify: true, legalComments: 'none',
});
console.log('www/ built from ../public');
