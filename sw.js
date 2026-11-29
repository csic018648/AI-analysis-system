// TruthLens service worker: offline app shell + Web Share Target.
const VERSION = 'truthlens-v1.3.0';
const SHARE_CACHE = 'truthlens-share';
const ASSETS = [
  './', './index.html', './manifest.webmanifest', './css/style.css',
  './js/app.js', './js/i18n.js', './js/providers.js', './js/metadata.js', './js/media.js',
  './js/forensics.js', './js/prompt.js', './js/report.js', './js/store.js', './js/link.js', './js/config.js', './js/heuristics.js',
  './icons/icon.svg', './icons/icon-192.png', './icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then(keys => Promise.all(
    keys.filter(k => k !== VERSION && k !== SHARE_CACHE).map(k => caches.delete(k)),
  )).then(() => self.clients.claim()));
});

async function handleShare(request) {
  const fd = await request.formData();
  const file = fd.get('media');
  const text = ['title', 'text', 'url'].map(k => fd.get(k)).filter(Boolean).join('\n');
  const cache = await caches.open(SHARE_CACHE);
  if (file && file.size) {
    await cache.put('shared-file', new Response(file, {
      headers: { 'content-type': file.type || 'application/octet-stream', 'x-filename': encodeURIComponent(file.name || 'shared') },
    }));
  }
  await cache.put('shared-text', new Response(text));
  return Response.redirect('./?shared=1', 303);
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method === 'POST' && url.pathname.endsWith('/share-target')) {
    e.respondWith(handleShare(e.request));
    return;
  }
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // never touch API calls
  if (url.pathname.includes('/api/')) return; // link-downloader API (same-origin server mode)
  // Network first (so updates arrive immediately); fall back to cache when offline or slow.
  e.respondWith((async () => {
    const cached = () => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match('./index.html'));
    const net = fetch(e.request).then((res) => {
      if (res.ok && res.type === 'basic') {
        const copy = res.clone();
        caches.open(VERSION).then(c => c.put(e.request, copy));
      }
      return res;
    });
    const timeout = new Promise(r => setTimeout(r, 3500, null));
    const res = await Promise.race([net.catch(() => null), timeout]);
    if (res) return res;
    return (await cached()) || net;
  })());
});
