const CACHE_NAME = 'casttimer-v7';

const PRECACHE_URLS = [
  '/',
  '/m/_shell',
  '/o/_shell',
  '/static/favicon.svg',
  '/static/css/style.css',
  '/static/js/timer-core.js',
  '/static/js/audio.js',
  '/static/js/storage.js',
  '/static/js/sync.js',
  '/static/js/ui-common.js',
  '/static/js/home.js',
  '/static/js/master.js',
  '/static/js/observer.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/ws' || url.pathname === '/healthz') {
    return;
  }

  // Normalize dynamic /m/{id} and /o/{id} HTML pages to their shell cache key
  let cacheKey = url.pathname;
  if (url.pathname.startsWith('/m/')) {
    cacheKey = '/m/_shell';
  } else if (url.pathname.startsWith('/o/')) {
    cacheKey = '/o/_shell';
  }

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.status === 200) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(cacheKey, clone));
        }
        return res;
      })
      .catch(() => caches.match(cacheKey))
  );
});
