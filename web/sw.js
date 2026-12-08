// pi hub 的 Service Worker：只缓存外壳（HTML/CSS/JS/图标），网络优先、失败回落缓存。
// 不缓存 /v1 响应（会话与 SSE 都是实时的，缓存只会让状态错乱）。
"use strict";

const CACHE = "pihub-shell-v5";

// install 阶段**不**预热外壳：原来的 `cache.addAll([...])` 会让首访多下 4 个已在路上的文件
// （实测 `GET /` 304 + `/index.html` + `/manifest.webmanifest` 全被重复拉一次），
// 在慢网络下与页面自身加载抢带宽，首屏更卡。外壳靠下面的 fetch 处理按需填充。
self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/v1/")) return;

  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
        }
        return response;
      })
      .catch(() => caches.match(request).then((hit) => hit ?? caches.match("/index.html"))),
  );
});
