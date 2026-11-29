const CACHE_NAME = 'tradetally-shell-v1';

const PRECACHE_URLS = [
  '/favicon.svg',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/bootstrap.js',
  '/manifest.webmanifest',
];

const BYPASS_PREFIXES = [
  '/api/',
  '/oauth/',
  '/og/',
  '/.well-known/',
];

const BYPASS_EXACT = new Set([
  '/api',
  '/runtime-config.js',
  '/sw.js',
]);

const STATIC_ASSET_EXTENSIONS = /\.(?:js|css|woff2?|ttf|otf|png|jpg|jpeg|gif|webp|svg|ico)$/i;

function shouldBypass(pathname) {
  if (BYPASS_EXACT.has(pathname)) {
    return true;
  }
  return BYPASS_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .catch(() => {
        // Ignore precache failures so installation still succeeds
      })
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith('tradetally-') && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;

  if (request.method !== 'GET') {
    return;
  }

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) {
    return;
  }

  if (shouldBypass(url.pathname)) {
    return;
  }

  // SPA navigations: network-first with cached app shell fallback
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok && response.type === 'basic') {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put('/', copy)).catch(() => {});
          }
          return response;
        })
        .catch(() => caches.match('/'))
    );
    return;
  }

  // Immutable Vite-hashed assets and static shell assets: cache-first
  if (url.pathname.startsWith('/assets/') || STATIC_ASSET_EXTENSIONS.test(url.pathname)) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) {
          return cached;
        }
        return fetch(request).then((response) => {
          if (response && response.ok && response.type === 'basic') {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
          }
          return response;
        });
      })
    );
  }
});
