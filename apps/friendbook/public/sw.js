// friendbook service worker：靜態殼快取（離線可開）、API 走網路不快取（登入/個人資料）
const CACHE = 'friendbook-v1';
const SHELL = [
  '/',
  '/index.html',
  '/app.js',
  '/style.css',
  '/manifest.json',
  '/icon-192.png',
  '/icon-512.png',
  '/vendor/marked.min.js',
  '/vendor/purify.min.js',
  '/vendor/katex.min.js',
  '/vendor/katex.min.css',
  // mermaid 2.6MB 不預快取，用到時才進快取（下面的同網域策略）
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  // API：永遠走網路、不快取（動態牆即時、換帳號不看到別人的）
  if (url.pathname.startsWith('/api/')) return;
  // 同網域靜態檔與圖片：網路優先、快取墊底（更新即時，離線可逛）
  e.respondWith(
    fetch(e.request)
      .then((r) => {
        if (r.ok && url.origin === location.origin) {
          const copy = r.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return r;
      })
      .catch(() => caches.match(e.request)),
  );
});
