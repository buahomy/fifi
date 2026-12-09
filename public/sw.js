// fifi Today: a tiny service worker so the page installs to the home screen and opens offline.
// Pages: network first, falling back to the last copy. Live data (weather, air, fires) is never cached.
const CACHE = 'fifi-today-v1';
const SHELL = ['/today', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png', '/manifest.webmanifest'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;   // live APIs go straight to the network
  if (e.request.mode === 'navigate') {
    e.respondWith(fetch(e.request).then(res => {
      if (url.pathname === '/today' || url.pathname === '/air') caches.open(CACHE).then(c => c.put('/today', res.clone()));
      return res;
    }).catch(() => caches.match('/today')));
    return;
  }
  if (SHELL.includes(url.pathname)) e.respondWith(caches.match(e.request).then(hit => hit || fetch(e.request)));
});
