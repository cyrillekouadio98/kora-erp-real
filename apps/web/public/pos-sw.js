/*
 * Kora ERP — service worker de la caisse.
 * Seuls l'écran de caisse et les fichiers statiques de l'application sont gardés : la caisse se recharge
 * sans réseau. Tout le reste (API, autres pages) passe directement par le réseau, sans cache.
 */
const CACHE = `kora-pos-${new URL(self.location.href).searchParams.get('v') || '1'}`;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('kora-pos-') && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Fichiers de l'application (noms versionnés) : le cache d'abord.
  if (url.pathname.startsWith('/_next/static/')) {
    e.respondWith(caches.open(CACHE).then(async (c) => (await c.match(req)) || fetch(req).then((r) => { if (r.ok) c.put(req, r.clone()); return r; })));
    return;
  }
  // Écran de caisse : le réseau d'abord, la dernière version vue sans réseau.
  if (req.mode === 'navigate' && url.pathname.startsWith('/app/pos/caisse/')) {
    e.respondWith(fetch(req).then((r) => { if (r.ok) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); } return r; })
      .catch(() => caches.open(CACHE).then((c) => c.match(req)).then((r) => r || Response.error())));
  }
});
