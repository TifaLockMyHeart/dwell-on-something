const CACHE = 'dwell-shell-v1';
const SHELL = ['/manifest.json'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key !== CACHE).map(key => caches.delete(key)))));
  self.clients.claim();
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.pathname.startsWith('/api/')) return;
  // Never cache HTML: a cached authenticated page must not bypass the Worker password gate.
  if (event.request.mode === 'navigate') return;
  event.respondWith(fetch(event.request).then(response => {
    if (response.ok && !response.headers.get('content-type')?.includes('text/html')) {
      caches.open(CACHE).then(cache => cache.put(event.request, response.clone()));
    }
    return response;
  }).catch(() => caches.match(event.request)));
});
