// 锚定 / 长按浮层底座（client-audit 20261224 02 R4、03 W5/W11）。
// 为什么需要：锚定菜单与长按菜单原先在 dialogs / msg-menu / group-dialog / drawer 各写一份
// 「定位 + 外部 pointerdown/scroll/blur/resize/Esc 销毁 + 长按计时（400ms / 位移 10px）」。
// 这里收成唯一出口：
//   - openAnchoredPopup(el, anchor, { onClose, place })：单一实例、定位、外部销毁；
//   - closeAnchoredPopup(el?)：幂等关闭（命中 onClose）；
//   - bindLongPress(root, selector, onTrigger, { thresholdMs, movePx, enabled })：长按计时 + 位移取消，
//     复用 model-menu.js#rowMenuTrigger 判据；仅 mouse pointer 不启动计时器（桌面误触防护，W11）。
// 定位沿用 model.js#menuPlacement（与 web-model 的 menu-place 夹具同口径）；point 锚点按视口 clamp。
// Popover 渐进增强（client-audit 02 F2）：支持 `showPopover/hidePopover` 的浏览器把浮层挂到 top-layer
// （`popover="manual"` + showPopover）—— 外部 pointerdown/Esc/blur/scroll/resize 销毁仍由本模块统一接管；
// 不支持时回退现有手动定位/hidden 开关，调用方 API（openAnchoredPopup/closeAnchoredPopup/bindLongPress）不变。
import { menuPlacement } from "./model.js";
import { ROW_MENU_LONG_PRESS_MS, rowMenuTrigger } from "./model-menu.js";

/** 长按位移容差（px）：指针移动超过即取消长按计时。 */
export const LONG_PRESS_MOVE_PX = 10;

/** 当前唯一打开的浮层：{ el, anchor, onClose, usedPopover }。 */
let active = null;
let listenersBound = false;

/** 浏览器支持 Popover API 时把元素放进 top-layer（manual：light dismiss 仍走本模块统一监听）。 */
function popoverCapable(el) {
  return Boolean(el) && typeof el.showPopover === "function" && typeof el.hidePopover === "function" && typeof el.setAttribute === "function";
}

function showPopupLayer(el) {
  if (!popoverCapable(el)) return false;
  try {
    el.setAttribute("popover", "manual");
    const alreadyOpen = typeof el.matches === "function" && el.matches(":popover-open");
    if (!alreadyOpen) el.showPopover();
    return true;
  } catch {
    if (typeof el.removeAttribute === "function") el.removeAttribute("popover");
    return false;
  }
}

function hidePopupLayer(el, usedPopover) {
  if (!usedPopover || !el) return;
  try {
    if (typeof el.hidePopover === "function") el.hidePopover();
  } catch {
    // 已关闭/未连接：仍清属性，保持 DOM 回到旧形态。
  }
  if (typeof el.removeAttribute === "function") el.removeAttribute("popover");
}

function isPointAnchor(anchor) {
  return Boolean(anchor) && typeof anchor === "object" && typeof anchor.getBoundingClientRect !== "function";
}

function viewportSize() {
  const win = typeof window !== "undefined" ? window : null;
  return { width: win?.innerWidth ?? 1024, height: win?.innerHeight ?? 768 };
}

function positionPopup(el, anchor, options, capturedRect = null) {
  el.style.position = "fixed";
  el.style.left = "-9999px";
  el.style.top = "0px";
  const size = el.getBoundingClientRect?.() ?? { width: 0, height: 0 };
  const vp = viewportSize();
  const width = size.width ?? 0;
  const height = size.height ?? 0;
  let left = 4;
  let top = 4;
  if (isPointAnchor(anchor)) {
    left = Math.max(4, Math.min(anchor.x ?? 0, vp.width - width - 4));
    top = Math.max(4, Math.min(anchor.y ?? 0, vp.height - height - 4));
    if (el.dataset) delete el.dataset.anchor;
  } else {
    const rect = capturedRect ?? anchor?.getBoundingClientRect?.() ?? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    if (options.place === "below") {
      left = Math.max(4, Math.min(rect.left ?? 0, vp.width - width - 4));
      top = Math.max(4, Math.min((rect.bottom ?? 0) + 4, vp.height - height - 4));
    } else {
      const pos = menuPlacement(rect, size, vp);
      left = pos.left;
      top = pos.top;
      if (el.dataset) el.dataset.placement = pos.placement;
    }
    if (el.dataset) el.dataset.anchor = anchor?.id ?? "";
  }
  // 点锚点（消息长按/右键 #ctx-menu）与元素锚点都必须写回定位；此前点锚点提前 return 导致 left 恒 -9999px。
  el.style.left = `${Math.round(left)}px`;
  el.style.top = `${Math.round(top)}px`;
}

function closeOnOutsidePointer(event) {
  if (!active) return;
  const { el, anchor } = active;
  if (!el || el.hidden) return;
  const target = event?.target;
  if (target === el || el.contains?.(target)) return;
  if (!isPointAnchor(anchor) && anchor?.contains?.(target)) return;
  closeAnchoredPopup();
}

function closeOnEscape(event) {
  if (event?.key === "Escape") closeAnchoredPopup();
}

function closeOnWindowChange(event) {
  // 浮层自身内部滚动（长清单/拖滚动条）不应被当成页面滚动而关掉；
  // scroll 捕获阶段会收到所有后代滚动元素的事件，只忽略落在当前浮层内的。
  if (event?.type === "scroll" && active?.el) {
    const target = event.target;
    if (target === active.el || active.el.contains?.(target)) return;
  }
  closeAnchoredPopup();
}

function bindGlobalListeners() {
  if (listenersBound) return;
  if (typeof document !== "undefined") {
    document.addEventListener("pointerdown", closeOnOutsidePointer, true);
    document.addEventListener("keydown", closeOnEscape);
  }
  if (typeof window !== "undefined") {
    window.addEventListener("blur", closeOnWindowChange);
    window.addEventListener("scroll", closeOnWindowChange, true);
    window.addEventListener("resize", closeOnWindowChange);
  }
  listenersBound = true;
}

/**
 * 打开锚定浮层（单一实例：已有别的浮层先关闭）。anchor 可为元素（menuPlacement / place:"below"）
 * 或指针点 `{ x, y }`（视口 clamp）。
 * @param {HTMLElement} el @param {HTMLElement|{x:number,y:number}} anchor
 * @param {{onClose?:()=>void, place?:"below"|"menu"}} [options]
 */
export function openAnchoredPopup(el, anchor, options = {}) {
  if (!el) return null;
  // 锚点可能就在当前浮层内部（如 ⋯ 菜单里的「导出 / 分享」条目）：先量 rect 再关旧浮层，
  // 否则旧浮层 hidden 后锚点 rect 归零，新浮层会被放到视口左上角。
  const capturedRect = isPointAnchor(anchor) ? null : anchor?.getBoundingClientRect?.() ?? null;
  const previous = active;
  if (active && active.el !== el) closeAnchoredPopup();
  bindGlobalListeners();
  el.hidden = false;
  const usedPopover = previous && previous.el === el && previous.usedPopover ? true : showPopupLayer(el);
  positionPopup(el, anchor, options, capturedRect);
  active = { el, anchor, onClose: typeof options.onClose === "function" ? options.onClose : null, usedPopover };
  return el;
}

/** 关闭当前浮层（给了 el 则只关它）；返回是否真的关掉。 */
export function closeAnchoredPopup(el) {
  if (!active) return false;
  if (el && active.el !== el) return false;
  const current = active;
  active = null;
  if (current.el) {
    hidePopupLayer(current.el, current.usedPopover);
    current.el.hidden = true;
    if (current.el.dataset) delete current.el.dataset.anchor;
  }
  if (typeof current.onClose === "function") current.onClose();
  return true;
}

/** 当前打开中的浮层元素（无则 null）。 */
export function currentAnchoredPopup() {
  return active ? active.el : null;
}

/**
 * 长按绑定工具：在 root 上按 selector 委托 pointerdown/pointermove/pointerup/pointercancel。
 * 阈值复用 ROW_MENU_LONG_PRESS_MS（400ms）+ model-menu.js#rowMenuTrigger；位移 > movePx 取消。
 * 仅 mouse pointer 不启动计时器（桌面右键交给 contextmenu、左键交给 click，防误触）。
 * onTrigger 参数：{ target, event, x, y }（target = closest(selector) 元素）。
 */
export function bindLongPress(root, selector, onTrigger, options = {}) {
  if (!root || typeof root.addEventListener !== "function" || !selector) return () => {};
  const thresholdMs = Number(options.thresholdMs) > 0 ? Number(options.thresholdMs) : ROW_MENU_LONG_PRESS_MS;
  const movePx = Number(options.movePx) > 0 ? Number(options.movePx) : LONG_PRESS_MOVE_PX;
  let press = null;
  const cancel = () => {
    if (press?.timer) clearTimeout(press.timer);
    press = null;
  };
  root.addEventListener("pointerdown", (event) => {
    // mouse pointer 不启动长按计时器（W11：桌面误触防护；右键由 contextmenu 负责）
    if (event.pointerType === "mouse") return;
    if (event.button && event.button !== 0) return;
    const target = event.target && typeof event.target.closest === "function" ? event.target.closest(selector) : null;
    if (!target) return;
    if (typeof options.enabled === "function" && !options.enabled(target, event)) return;
    cancel();
    const point = { x: event.clientX ?? 0, y: event.clientY ?? 0 };
    const state = { target, event, point, startedAt: Date.now(), timer: null };
    state.timer = setTimeout(() => {
      const elapsed = Date.now() - state.startedAt;
      press = null;
      if (!rowMenuTrigger(Math.max(elapsed, thresholdMs), thresholdMs)) return;
      onTrigger?.({ target: state.target, event: state.event, x: state.point.x, y: state.point.y });
    }, thresholdMs);
    press = state;
  });
  root.addEventListener("pointermove", (event) => {
    if (!press) return;
    if (Math.hypot((event.clientX ?? 0) - press.point.x, (event.clientY ?? 0) - press.point.y) > movePx) cancel();
  });
  root.addEventListener("pointerup", cancel);
  root.addEventListener("pointercancel", cancel);
  return cancel;
}
