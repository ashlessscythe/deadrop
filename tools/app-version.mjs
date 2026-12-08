// Records the iPhone app version the App Store offers in src/app-version.js, for the relay's
// "Update now" check (src/appstore.js). Run by .github/workflows/app-version.yml; prints "changed"
// when it rewrote the file. Leaves the file alone when Apple gives no usable answer.
// Run: node tools/app-version.mjs
import fs from 'node:fs';
import path from 'node:path';
import { LOOKUP, parseLookup, storeVersion } from '../src/appstore.js';

const file = path.join(import.meta.dirname, '..', 'src', 'app-version.js');

const res = await fetch(LOOKUP, { headers: { 'User-Agent': 'deadrop-ci (+https://github.com/ashlessscythe/deadrop)' } });
if (!res.ok) throw new Error(`Apple lookup: HTTP ${res.status}`);
const found = parseLookup(JSON.parse(await res.text()));
if (!found.version) { console.log('not listed; left as is'); process.exit(0); }

const now = storeVersion();
if (now.version === found.version && now.url === found.url) { console.log(`unchanged: ${found.version}`); process.exit(0); }
fs.writeFileSync(file, `// Written by tools/app-version.mjs (scheduled: .github/workflows/app-version.yml). Do not edit by hand.
export const IOS = { version: ${JSON.stringify(found.version).replaceAll('"', "'")}, url: ${JSON.stringify(found.url).replaceAll('"', "'")} };
`);
console.log(`changed: ${now.version} -> ${found.version}`);
