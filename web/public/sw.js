/* GOLD news — minimal PWA service worker.
 *
 * THE RULE: only our own STATIC SHELL is ever cached. Supabase auth/REST/storage
 * responses — i.e. every byte of authenticated user data — are NEVER written to
 * a cache; they fall through to the browser's normal network path (see fetch).
 * Cross-origin requests and non-GET requests are likewise untouched.
 *
 * Bump CACHE only when the shell contract changes; activate() then drops every
 * older cache, so a new deploy can't be served an old shell.
 */
const CACHE = 'gold-shell-v1';

// Stable, unhashed paths. Vite's hashed /assets/* files can't be listed at
// build time from a static file, so they're cached on first use below — safe,
// because a content hash in the name makes them immutable.
const SHELL = [
  '/',
  '/manifest.webmanifest',
  '/icon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-512-maskable.png',
  '/icons/apple-touch-icon-180.png',
];

// A path we are willing to cache. Everything else is network-only.
function isShell(pathname) {
  return pathname.startsWith('/assets/') || pathname.startsWith('/icons/') || SHELL.includes(pathname);
}

self.addEventListener('install', (event) => {
  // addAll is atomic: one missing file aborts the install rather than leaving a
  // half-populated cache. Failure is tolerated — the app runs fine without a SW.
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()).catch(() => {}));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // NETWORK-ONLY, no respondWith at all: anything that isn't a same-origin GET
  // for a shell path. That is every Supabase call (different origin), every
  // POST/auth exchange, and every third-party font — none of it is cacheable
  // here, so no authenticated data can ever land in the cache.
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;

  if (req.mode === 'navigate') {
    // Network-FIRST for the document, cache only as an offline fallback:
    // index.html names HASHED asset files, so a cached copy served after a
    // deploy would point at files that no longer exist.
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put('/', copy));
          return res;
        })
        .catch(() => caches.match('/')),
    );
    return;
  }

  if (!isShell(url.pathname)) return; // network-only

  // Cache-first for the shell assets (hashed => immutable).
  event.respondWith(
    caches.match(req).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy));
      }
      return res;
    })),
  );
});

/* ---- Push notifications (Phase 29) -------------------------------------
 * The sender (push/send.mjs) posts a small JSON: { title, body, tag, url }.
 * One tag per list, so a newer round REPLACES the older banner instead of
 * stacking. Nothing here touches the cache rules above.
 */
self.addEventListener('push', (event) => {
  let d = {};
  try {
    d = (event.data && event.data.json()) || {};
  } catch {
    d = {}; // unreadable payload: still show something — a silent push is penalised by browsers
  }
  event.waitUntil(
    self.registration.showNotification(d.title || 'GOLD', {
      body: d.body || '',
      tag: d.tag || 'gold',
      renotify: true,
      dir: 'rtl',
      lang: 'he',
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      data: { url: d.url || '/' },
    }),
  );
});

// Where a tap goes. A notification about one item carries that item's own link
// (the article, the filed document) so the tap lands ON it; list/summary
// notifications carry a path inside GOLD. The link originates in stored feed
// data, so only plain http(s) is ever opened (the dashboard's safeUrl rule) —
// anything else lands on GOLD's home.
function tapTarget(raw) {
  const home = self.location.origin + '/';
  try {
    const u = new URL(raw || '/', self.location.origin);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return { url: home, own: true };
    return { url: u.href, own: u.origin === self.location.origin };
  } catch {
    return { url: home, own: true };
  }
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const { url, own } = tapTarget(event.notification.data && event.notification.data.url);
  // An outside link opens in its own window: the GOLD window stays where it is.
  if (!own) return event.waitUntil(self.clients.openWindow(url));
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
      const win = wins.find((w) => 'navigate' in w);
      if (!win) return self.clients.openWindow(url);
      // navigate() rejects for a window this worker does not control yet.
      return win.navigate(url).then((w) => (w || win).focus()).catch(() => self.clients.openWindow(url));
    }),
  );
});
