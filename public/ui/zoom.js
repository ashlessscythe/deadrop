// Pinch to zoom a picture in the viewer: two fingers zoom around the point between them and can move it,
// one finger moves a zoomed picture, and a double tap zooms in (or back out). The app's page zoom is off
// (ui/gestures.js stops Safari's pinch), so the picture handles its own.

const MAX = 5, DOUBLE = 2.5, TAP_MS = 300;

/** Wrap an <img> so it can be pinched. Returns the wrapper to put in the page instead of the image. */
export function zoomable(img) {
  const box = document.createElement('div');
  box.className = 'zoom-box';
  box.append(img);
  let scale = 1, x = 0, y = 0;
  const pts = new Map();   // pointerId -> { x, y }
  let start = null, lastTap = 0;

  const clamp = () => {
    scale = Math.min(MAX, Math.max(1, scale));
    if (scale === 1) { x = 0; y = 0; return; }
    // Keep some of the picture on screen.
    const w = box.clientWidth, h = box.clientHeight;
    const mx = (w * (scale - 1)) / 2, my = (h * (scale - 1)) / 2;
    x = Math.min(mx, Math.max(-mx, x));
    y = Math.min(my, Math.max(-my, y));
  };
  const apply = () => {
    img.style.transform = scale === 1 ? '' : `translate(${x}px, ${y}px) scale(${scale})`;
    box.classList.toggle('zoomed', scale > 1);
  };
  // Zoom to `to`, keeping the point (cx, cy) on the box where it is.
  const zoomAt = (to, cx, cy, from = { scale, x, y }) => {
    const r = box.getBoundingClientRect();
    const px = cx - r.left - r.width / 2, py = cy - r.top - r.height / 2;
    const k = to / from.scale;
    x = px - (px - from.x) * k;
    y = py - (py - from.y) * k;
    scale = to;
    clamp();
    apply();
  };
  const two = () => { const [a, b] = [...pts.values()]; return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 }; };
  const begin = () => {
    if (pts.size === 2) { const t = two(); start = { kind: 'pinch', d: t.d, cx: t.cx, cy: t.cy, scale, x, y }; }
    else if (pts.size === 1) { const [p] = pts.values(); start = { kind: 'pan', px: p.x, py: p.y, x, y }; }
    else start = null;
  };

  box.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    try { box.setPointerCapture(e.pointerId); } catch { /* a pointer the browser no longer tracks */ }
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 1) {
      const now = Date.now();
      if (now - lastTap < TAP_MS) { lastTap = 0; zoomAt(scale > 1 ? 1 : DOUBLE, e.clientX, e.clientY); pts.clear(); start = null; return; }
      lastTap = now;
    }
    begin();
  });
  box.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId) || !start) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (start.kind === 'pinch' && pts.size === 2) {
      const t = two();
      zoomAt(start.scale * (t.d / start.d), start.cx, start.cy, start);
      // And follow the fingers as they move together.
      x += t.cx - start.cx; y += t.cy - start.cy;
      clamp(); apply();
    } else if (start.kind === 'pan' && scale > 1) {
      const [p] = pts.values();
      x = start.x + p.x - start.px; y = start.y + p.y - start.py;
      clamp(); apply();
    }
  });
  const end = (e) => { pts.delete(e.pointerId); begin(); };
  box.addEventListener('pointerup', end);
  box.addEventListener('pointercancel', end);
  // A computer: the wheel (or a trackpad pinch, which arrives as a wheel with ctrlKey) zooms too.
  box.addEventListener('wheel', (e) => {
    e.preventDefault();
    zoomAt(scale * Math.exp(-e.deltaY / (e.ctrlKey ? 100 : 400)), e.clientX, e.clientY);
  }, { passive: false });
  return box;
}
