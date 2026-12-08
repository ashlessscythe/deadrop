// Regenerates the app icons and splash screens from public/icon.svg.
// Run from native/: NODE_PATH=$(npm root -g) node tools/icons.cjs   (needs Playwright + Chromium, and ImageMagick `convert`)
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { chromium } = require('playwright');

const native = path.resolve(__dirname, '..');
const svg = fs.readFileSync(path.join(native, '..', 'public', 'icon.svg'), 'utf8');
const BG = '#05060a';
const glyph = svg.replace(/<rect width="512" height="512"[^>]*\/>/, '');          // the mark without its tile
const fullBleed = svg.replace(/ rx="112"/, '');                                     // iOS masks corners itself
const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'icons-'));

async function render(markup, size, file, { transparent = false, scale = 1 } = {}) {
  const page = await browser.newPage({ viewport: { width: size, height: size } });
  const inner = Math.round(size * scale), off = Math.round((size - inner) / 2);
  await page.setContent(`<html><body style="margin:0;background:${transparent ? 'transparent' : BG}">
    <div style="position:absolute;left:${off}px;top:${off}px;width:${inner}px;height:${inner}px">${markup.replace('<svg ', `<svg width="${inner}" height="${inner}" `)}</div></body></html>`);
  await page.screenshot({ path: file, omitBackground: transparent });
  await page.close();
}

let browser;
(async () => {
  browser = await chromium.launch();
  // iOS: one 1024 icon, no transparency.
  const ios = path.join(native, 'ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png');
  await render(fullBleed, 1024, ios);
  execFileSync('convert', [ios, '-background', BG, '-alpha', 'remove', '-alpha', 'off', ios]);
  // Android legacy, round and adaptive foreground icons.
  const res = path.join(native, 'android/app/src/main/res');
  for (const [d, s] of [['mdpi', 48], ['hdpi', 72], ['xhdpi', 96], ['xxhdpi', 144], ['xxxhdpi', 192]]) {
    await render(svg, s, path.join(res, `mipmap-${d}/ic_launcher.png`), { transparent: true });
    const round = path.join(res, `mipmap-${d}/ic_launcher_round.png`);
    await render(fullBleed, s, round);
    execFileSync('convert', [round, '(', '-size', `${s}x${s}`, 'xc:none', '-fill', 'white', '-draw', `circle ${s / 2 - 0.5},${s / 2 - 0.5} ${s / 2 - 0.5},0`, ')', '-compose', 'DstIn', '-composite', round]);
    const fg = Math.round(s * 108 / 48);
    await render(glyph, fg, path.join(res, `mipmap-${d}/ic_launcher_foreground.png`), { transparent: true, scale: 0.72 });
  }
  fs.writeFileSync(path.join(res, 'values/ic_launcher_background.xml'), `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">${BG}</color>\n</resources>\n`);
  // Splash screens: the mark centred on the app background, at each existing file's size.
  const splashes = [path.join(native, 'ios/App/App/Assets.xcassets/Splash.imageset')]
    .flatMap((d) => fs.readdirSync(d).filter((f) => f.endsWith('.png')).map((f) => path.join(d, f)))
    .concat(fs.readdirSync(res).filter((d) => d.startsWith('drawable')).map((d) => path.join(res, d, 'splash.png')).filter((f) => fs.existsSync(f)));
  const mark = path.join(tmp, 'mark.png');
  await render(svg, 512, mark, { transparent: true });
  for (const f of splashes) {
    const [w, h] = execFileSync('identify', ['-format', '%w %h', f]).toString().split(' ').map(Number);
    const m = Math.round(Math.min(w, h) * 0.28);
    execFileSync('convert', ['-size', `${w}x${h}`, `xc:${BG}`, '(', mark, '-resize', `${m}x${m}`, ')', '-gravity', 'center', '-composite', '-alpha', 'off', f]);
  }
  await browser.close();
  console.log('icons and splash screens written');
})();
