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

/** 薄壳「＋」面板最大高度上限（px，对齐旧原生 Popup heightIn(max = 380.dp)）。 */
export const COMPOSER_PANEL_MAX_HEIGHT = 380;
/** 面板底边距输入条顶部的间隙（px，对齐旧原生 Popup offset -48dp 的悬浮口径）。 */
export const COMPOSER_PANEL_GAP_PX = 8;
/** 面板顶边距顶栏下沿/可视视口顶部的留白（px）。 */
export const COMPOSER_PANEL_EDGE_PX = 8;

/**
 * visualViewport 被软键盘压缩（但布局视口未 resize）时，应用底部需要让出的高度（px）。
 * 纯函数；无 visualViewport / 非 1 倍缩放 / 字段缺失时降级为 0（只依赖 layout viewport 行为）。
 * @param {{innerHeight?: number, visualViewport?: {height?: number, offsetTop?: number, scale?: number}|null}} [input]
 */
export function viewportBottomInset({ innerHeight = 0, visualViewport = null } = {}) {
  if (!visualViewport || typeof visualViewport !== "object") return 0;
  const height = Number(visualViewport.height);
  const layoutHeight = Number(innerHeight);
  if (!Number.isFinite(height) || !Number.isFinite(layoutHeight) || height <= 0 || layoutHeight <= 0) return 0;
  const scale = Number(visualViewport.scale);
  if (Number.isFinite(scale) && Math.abs(scale - 1) > 0.01) return 0;
  const offsetTop = Number.isFinite(Number(visualViewport.offsetTop)) ? Number(visualViewport.offsetTop) : 0;
  return Math.max(0, Math.round(layoutHeight - (height + offsetTop)));
}

/**
 * 「＋」面板可用最大高度（px）：面板浮在输入条上方且不顶进顶栏/可视视口上沿。
 * 纯函数；输入非有限值/负值时安全降级，返回值 clamp 到 [0, maxHeight]。
 * @param {{composerTop?: number, topbarBottom?: number, viewportTop?: number, gap?: number, edge?: number, maxHeight?: number}} [input]
 */
export function composerPanelMaxHeight({
  composerTop = 0,
  topbarBottom = 0,
  viewportTop = 0,
  gap = COMPOSER_PANEL_GAP_PX,
  edge = COMPOSER_PANEL_EDGE_PX,
  maxHeight = COMPOSER_PANEL_MAX_HEIGHT,
} = {}) {
  const top = Number(composerTop);
  if (!Number.isFinite(top)) return 0;
  const topBound = Math.max(Number.isFinite(Number(topbarBottom)) ? Number(topbarBottom) : 0, Number.isFinite(Number(viewportTop)) ? Number(viewportTop) : 0);
  const gapPx = Number.isFinite(Number(gap)) ? Math.max(0, Number(gap)) : COMPOSER_PANEL_GAP_PX;
  const edgePx = Number.isFinite(Number(edge)) ? Math.max(0, Number(edge)) : COMPOSER_PANEL_EDGE_PX;
  const cap = Number.isFinite(Number(maxHeight)) && Number(maxHeight) > 0 ? Number(maxHeight) : COMPOSER_PANEL_MAX_HEIGHT;
  const available = top - gapPx - topBound - edgePx;
  if (!Number.isFinite(available) || available <= 0) return 0;
  return Math.floor(Math.min(cap, available));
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
