// web 端 L3 视口形态适配（client-audit 20261224 03-platform-adapt L-W1）：
// 桌面断点（`@media (min-width: 900px)`，与 style.css 的侧栏/抽屉断点一致）只在这里读一次；
// 渲染层只问语义 `layoutMode()` / `isWideScreen()`，不再各自写 `window.matchMedia`。
// 首次查询时建立 MediaQueryList 并只监上一次 resize（更新缓存），无 window 环境（node 单测）降级为 narrow。
"use strict";

/** 桌面宽屏断点查询串（与 style.css 媒体查询同值）。 */
export const WIDE_QUERY = "(min-width: 900px)";

let initialized = false;
let media = null;
let cachedMode = "narrow";

function initViewport() {
  if (initialized) return;
  initialized = true;
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
  try {
    media = window.matchMedia(WIDE_QUERY);
  } catch {
    media = null;
    return;
  }
  cachedMode = media.matches ? "wide" : "narrow";
  const syncMode = () => {
    cachedMode = media && media.matches ? "wide" : "narrow";
  };
  if (typeof window.addEventListener === "function") window.addEventListener("resize", syncMode);
  else if (media && typeof media.addEventListener === "function") media.addEventListener("change", syncMode);
}

/** 当前视口形态：`"wide"`（桌面 ≥900px，侧栏常驻）或 `"narrow"`（窄屏抽屉）。 */
export function layoutMode() {
  initViewport();
  if (media) cachedMode = media.matches ? "wide" : "narrow";
  return cachedMode;
}

/** 是否宽屏布局（`layoutMode() === "wide"`）；兼容 state.js 既有导出。 */
export function isWideScreen() {
  return layoutMode() === "wide";
}

/** 是否请求减少动效（系统 prefers-reduced-motion）；无 window/matchMedia 降级 false。 */
export function prefersReducedMotion() {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches === true;
  } catch {
    return false;
  }
}
