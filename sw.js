/* ==========================================================================
 * MUNJIZ PRO SERVICE WORKER (v19)
 * Clean Offline-First App Shell + Background Sync Queue Flush
 * ========================================================================== */
const CACHE_NAME = 'munjiz-pwa-v22';
const CDN_CACHE_NAME = 'munjiz-cdn-v22';

const CORE_ASSETS = [
  './',
  './index.html',
  './munjiz-tailwind.css',
  './munjiz-engine.js',
  './munjiz-sync.js',
  './munjiz-pro.js',
  './manifest.json',
  './icon.svg'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await Promise.allSettled(
        CORE_ASSETS.map((url) =>
          fetch(url, { cache: 'reload' })
            .then((res) => {
              if (res && res.ok) return cache.put(url, res);
            })
            .catch(() => {})
        )
      );
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== CACHE_NAME && k !== CDN_CACHE_NAME)
          .map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('sync', (event) => {
  if (event.tag === 'munjiz-offline-sync') {
    event.waitUntil(
      self.clients.matchAll({ includeUncontrolled: true, type: 'window' }).then((clients) => {
        clients.forEach((client) => {
          client.postMessage({ type: 'FLUSH_OFFLINE_SYNC_QUEUE' });
        });
      })
    );
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Cache static Tailwind & Google Font assets in CDN_CACHE_NAME for full offline styling
  const isCacheableCdn =
    url.hostname === 'cdn.tailwindcss.com' ||
    url.hostname === 'fonts.googleapis.com' ||
    url.hostname === 'fonts.gstatic.com';

  if (isCacheableCdn) {
    event.respondWith(
      caches.open(CDN_CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(req);
        const netPromise = fetch(req).then((res) => {
          if (res && res.ok) cache.put(req, res.clone());
          return res;
        }).catch(() => cached);
        return cached || netPromise;
      })
    );
    return;
  }

  // Never intercept Google Identity, Drive API, or Perpetual Apps Script Bridge calls
  if (
    url.hostname.includes('googleapis.com') ||
    url.hostname.includes('accounts.google.com') ||
    url.hostname.includes('gstatic.com') ||
    url.hostname.includes('script.google.com') ||
    url.hostname.includes('script.googleusercontent.com')
  ) {
    return;
  }

  const isSameOriginShell =
    url.origin === self.location.origin &&
    (req.mode === 'navigate' ||
      url.pathname.endsWith('/') ||
      url.pathname.endsWith('/index.html') ||
      url.pathname.endsWith('/munjiz-tailwind.css') ||
      url.pathname.endsWith('/munjiz-engine.js') ||
      url.pathname.endsWith('/munjiz-sync.js') ||
      url.pathname.endsWith('/munjiz-pro.js'));

  if (isSameOriginShell) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE_NAME);
        try {
          const networkRes = await fetch(req, { cache: 'no-store' });
          if (networkRes && networkRes.ok) {
            cache.put(req, networkRes.clone());
            if (req.mode === 'navigate' || url.pathname.endsWith('/')) {
              cache.put('./index.html', networkRes.clone());
            }
            return networkRes;
          }
        } catch (err) {}
        return (
          (await cache.match(req)) ||
          (await cache.match('./index.html')) ||
          (await cache.match('./')) ||
          Response.error()
        );
      })()
    );
    return;
  }

  event.respondWith(
    fetch(req)
      .then((networkRes) => {
        if (networkRes && networkRes.ok && url.origin === self.location.origin) {
          const clone = networkRes.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, clone));
        }
        return networkRes;
      })
      .catch(() => caches.match(req))
  );
});
