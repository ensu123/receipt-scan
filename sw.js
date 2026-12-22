'use strict';
/*
 * オフラインでも開けるようにする仕組み（サービスワーカー）
 * ネットにつながっているときは常に最新のファイルを取りに行き、
 * つながらないときは保存しておいたファイルを使う。
 */
const CACHE = 'receipt-scan-v4';
const ASSETS = [
  './', './index.html', './style.css', './app.js', './db.js', './imaging.js', './zoom.js', './corners.js',
  './ocr.js', './export.js', './guide.json',
  './manifest.json', './icons/icon-180.png', './icons/icon-192.png', './icons/icon-512.png',
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function timeout(ms) { return new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms)); }

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const key = url.origin + url.pathname;
  e.respondWith((async () => {
    try {
      const res = await Promise.race([fetch(url.href, { cache: 'no-cache' }), timeout(5000)]);
      if (res && res.ok) {
        const c = await caches.open(CACHE);
        c.put(key, res.clone());
      }
      return res;
    } catch (err) {
      const hit = await caches.match(key, { ignoreSearch: true });
      if (hit) return hit;
      if (req.mode === 'navigate') {
        const idx = await caches.match(new URL('./index.html', self.registration.scope).href);
        if (idx) return idx;
      }
      throw err;
    }
  })());
});
