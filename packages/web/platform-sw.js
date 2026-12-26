// web 端 L3 Service Worker 注册适配（client-audit 20261224 03-platform-adapt L-W7）：
// 生命周期入口只调语义（`registerServiceWorker()`），不直接绑 `navigator.serviceWorker`。
// 本轮仅新增本模块（`app.js` 的旧调用点因并行 lane 未接线，留待下一批切换）。
"use strict";

/**
 * 注册外壳 Service Worker（同源 `/sw.js`）。
 * 不支持或注册失败时静默降级（不阻塞启动）。
 * @param {string} [url="/sw.js"]
 * @returns {Promise<ServiceWorkerRegistration|null>}
 */
export async function registerServiceWorker(url = "/sw.js") {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator) || !navigator.serviceWorker) return null;
  try {
    return await navigator.serviceWorker.register(url);
  } catch {
    return null;
  }
}
