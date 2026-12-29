// 桌面宽屏侧栏宽度拖拽：纯宽度钳制 + DOM 绑定（偏好存 localStorage pihub.sidebarWidth）。
// 宽度写 CSS 变量 --sidebar-width 并挂 html[data-sidebar-width]；默认 264px 仍由 style.css 提供。
// 窄屏抽屉（<900px）、折叠图标栏（body.sidebar-collapsed）、薄壳（html.pihub-shell）均不显示把手。
import { $, STORE_KEYS, store, unstore } from "./state.js";
import { isWideScreen } from "./platform-viewport.js";

export const SIDEBAR_WIDTH_DEFAULT = 264;
export const SIDEBAR_WIDTH_MIN = 200;
export const SIDEBAR_WIDTH_MAX = 480;
/** 为正文列保留的最小宽度：视口变窄时上限自动收紧。 */
export const SIDEBAR_WIDTH_CONTENT_MIN = 360;

/** 当前视口下允许的宽度范围（px）：上限同时受 480 与「正文至少留 360px」约束。 */
export function sidebarWidthRange(viewportWidth = 1024) {
  const vw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1024;
  const max = Math.max(SIDEBAR_WIDTH_MIN, Math.min(SIDEBAR_WIDTH_MAX, Math.floor(vw) - SIDEBAR_WIDTH_CONTENT_MIN));
  return { min: SIDEBAR_WIDTH_MIN, max };
}

/** 把任意输入钳到 [min,max] 的整数像素；坏值回落默认 264。 */
export function clampSidebarWidth(value, viewportWidth = 1024) {
  const n = typeof value === "number" ? value : Number.parseFloat(String(value ?? ""));
  if (!Number.isFinite(n)) return SIDEBAR_WIDTH_DEFAULT;
  const { min, max } = sidebarWidthRange(viewportWidth);
  return Math.round(Math.min(max, Math.max(min, n)));
}

/** 从存储原串解析宽度：未保存/坏值返回 null（沿用 CSS 默认 264px）。 */
export function parseStoredSidebarWidth(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === "") return null;
  const n = Number.parseFloat(String(raw));
  return Number.isFinite(n) ? Math.round(n) : null;
}

function syncHandleAria(width) {
  const handle = $("drawer-resize");
  if (!handle) return;
  const vw = typeof window !== "undefined" && Number.isFinite(window.innerWidth) ? window.innerWidth : 1024;
  const { min, max } = sidebarWidthRange(vw);
  const effective = clampSidebarWidth(width, vw);
  handle.setAttribute("aria-valuemin", String(min));
  handle.setAttribute("aria-valuemax", String(max));
  handle.setAttribute("aria-valuenow", String(effective));
}

function applyWidth(width) {
  const root = document.documentElement;
  if (width === null) {
    root.removeAttribute("data-sidebar-width");
    root.style.removeProperty("--sidebar-width");
  } else {
    root.dataset.sidebarWidth = String(width);
    root.style.setProperty("--sidebar-width", `${width}px`);
  }
  syncHandleAria(width);
}

/** 按当前视口回放本地保存的侧栏宽度；未保存/坏值恢复 CSS 默认 264px。 */
export function applySidebarWidth() {
  // 薄壳沿用原生抽屉宽度规则（style.css html.pihub-shell .drawer），不吃浏览器桌面宽度偏好。
  if (document.documentElement.classList.contains("pihub-shell")) {
    applyWidth(null);
    return;
  }
  const stored = parseStoredSidebarWidth(store(STORE_KEYS.sidebarWidth));
  if (stored === null) {
    applyWidth(null);
    return;
  }
  const vw = typeof window !== "undefined" && Number.isFinite(window.innerWidth) ? window.innerWidth : 1024;
  applyWidth(clampSidebarWidth(stored, vw));
}

function currentDrawerWidth() {
  const rect = $("drawer")?.getBoundingClientRect();
  return rect && rect.width > 0 ? Math.round(rect.width) : SIDEBAR_WIDTH_DEFAULT;
}

function persistWidth(width) {
  const vw = typeof window !== "undefined" && Number.isFinite(window.innerWidth) ? window.innerWidth : 1024;
  const next = clampSidebarWidth(width, vw);
  store(STORE_KEYS.sidebarWidth, String(next));
  applyWidth(next);
}

function resetSidebarWidth() {
  unstore(STORE_KEYS.sidebarWidth);
  applyWidth(null);
}

let dragState = null;

/** 绑定侧栏拖拽把手（由 dialogs.js#bindDialogs 调用一次）。 */
export function bindSidebarResize() {
  const handle = $("drawer-resize");
  if (!handle) return;
  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || !isWideScreen() || document.body.classList.contains("sidebar-collapsed")) return;
    event.preventDefault();
    dragState = { pointerId: event.pointerId, startX: event.clientX, startWidth: currentDrawerWidth() };
    handle.setPointerCapture?.(event.pointerId);
    document.body.classList.add("sidebar-resizing");
  });
  handle.addEventListener("pointermove", (event) => {
    if (!dragState || event.pointerId !== dragState.pointerId) return;
    event.preventDefault();
    const vw = typeof window !== "undefined" && Number.isFinite(window.innerWidth) ? window.innerWidth : 1024;
    applyWidth(clampSidebarWidth(dragState.startWidth + (event.clientX - dragState.startX), vw));
  });
  const finish = (event) => {
    if (!dragState || (event.pointerId !== undefined && event.pointerId !== dragState.pointerId)) return;
    const width = currentDrawerWidth() || dragState.startWidth;
    dragState = null;
    document.body.classList.remove("sidebar-resizing");
    handle.releasePointerCapture?.(event.pointerId);
    persistWidth(width);
  };
  handle.addEventListener("pointerup", finish);
  handle.addEventListener("pointercancel", finish);
  handle.addEventListener("dblclick", () => {
    dragState = null;
    document.body.classList.remove("sidebar-resizing");
    resetSidebarWidth();
  });
  handle.addEventListener("keydown", (event) => {
    const step = event.shiftKey ? 32 : 8;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      persistWidth(currentDrawerWidth() - step);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      persistWidth(currentDrawerWidth() + step);
    } else if (event.key === "Home") {
      event.preventDefault();
      persistWidth(SIDEBAR_WIDTH_DEFAULT);
    } else if (event.key === "End") {
      event.preventDefault();
      const vw = typeof window !== "undefined" && Number.isFinite(window.innerWidth) ? window.innerWidth : 1024;
      persistWidth(sidebarWidthRange(vw).max);
    }
  });
  syncHandleAria(null);
}
