/* Service worker My Suno Lite (PWA).
   Strategi: network-first untuk shell aplikasi, cache hanya sebagai
   cadangan offline. API, audio, unduhan, dan panel admin tidak pernah
   di-cache — playlist dan lagu selalu diambil langsung dari server. */
'use strict';

var CACHE = 'mysuno-pwa-v1';
var SHELL = ['/', '/index.html', '/manifest.webmanifest', '/icon.svg'];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE)
      .then(function (cache) { return cache.addAll(SHELL); })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys()
      .then(function (keys) {
        return Promise.all(keys.map(function (key) {
          return key === CACHE ? null : caches.delete(key);
        }));
      })
      .then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;

  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  /* Jangan sentuh API/audio/unduhan/admin: biarkan langsung ke jaringan. */
  if (url.pathname.indexOf('/api/') === 0 ||
      url.pathname === '/admin.html' ||
      url.pathname.indexOf('/admin') === 0) {
    return;
  }

  event.respondWith(
    fetch(req)
      .then(function (res) {
        if (res && res.ok) {
          var copy = res.clone();
          caches.open(CACHE).then(function (cache) { cache.put(req, copy); });
        }
        return res;
      })
      .catch(function () {
        return caches.match(req, { ignoreSearch: true }).then(function (hit) {
          if (hit) return hit;
          if (req.mode === 'navigate') return caches.match('/');
          return Response.error();
        });
      })
  );
});
