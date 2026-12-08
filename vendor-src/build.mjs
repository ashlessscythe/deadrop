// Bundles the pinned dependencies into single ES modules under ../public/vendor/.
import { build } from 'esbuild';
const common = { bundle: true, format: 'esm', target: 'es2022', minify: true, legalComments: 'inline' };
await build({ ...common, entryPoints: ['noble.entry.js'], outfile: '../public/vendor/noble.js' });
await build({ ...common, entryPoints: ['qr.entry.js'], outfile: '../public/vendor/qr.js' });
