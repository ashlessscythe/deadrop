const CACHE = 'deadrop-v37';
const ASSETS = ['./', './style.css', './app.js', './core/bytes.js', './core/crypto.js', './core/store.js', './core/decoy.js', './core/transport.js', './core/messenger.js', './ui/dom.js', './ui/fx.js', './ui/vault.js', './ui/push.js', './ui/update.js', './ui/gestures.js', './ui/vault.css', './core/push.js', './core/platform.js', './core/backup.js', './core/autobackup.js', './ui/autobackup.js', './core/groups.js', './core/threads.js', './ui/groups.js', './ui/groups.css', './core/files.js', './ui/files.js', './ui/files.css', './ui/voice.js', './ui/zoom.js', './ui/voice.css', './ui/pro.js', './pro-line.js', './pro-line.css', './core/format.js', './ui/format.js', './core/notes.js', './ui/notes.js', './ui/notes-drag.js', './ui/morph.js', './core/link.js', './core/version.js', './ui/devices.js', './core/search.js', './ui/search.js', './core/pins.js', './ui/pins.js', './core/mute.js', './ui/mute.js',
  './vendor/noble.js', './vendor/qr.js', './manifest.json', './icon.svg', './icon-192.png', './icon-512.png'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
// Network-first so deploys show up immediately; the cache is the offline fallback. The relay is never cached.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/relay/')) return;
  e.respondWith(fetch(e.request).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
    return res;
  }).catch(() => caches.match(e.request, { ignoreSearch: true }).then((hit) => hit || caches.match('./'))));
});

// Push while the app is closed: the relay sends an empty push, so the text is fixed and reveals nothing.
self.addEventListener('push', (e) => {
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
    if (wins.some((w) => w.visibilityState === 'visible')) return;
    return self.registration.showNotification('Deadrop', { body: 'New message', tag: 'deadrop', icon: './icon-192.png', badge: './icon-192.png' });
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
    const win = wins.find((w) => 'focus' in w);
    return win ? win.focus() : self.clients.openWindow('./');
  }));
});
