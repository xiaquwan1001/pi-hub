// T14（D18）薄壳 WebView 内移动端仿原生交互接线（仅 html.pihub-shell 生效；浏览器直连无副作用）。
// 样式见 style.css 末尾 html.pihub-shell 作用域；本模块只补 CSS 做不到的少量行为：
//   1) 顶栏自动朗读开关（checkbox + change，不用 click，A12 基线不变）；
//   2) ＋ 面板三行入口（用量 / 子代理 / 插件）与点面板外收起（pointerdown / Esc）；
//   3) 抽屉分档顶栏随会话列表滚动收起 / 上滑唤回（对齐旧端 DrawerTopBar.kt 口径）；
//   4) 薄壳返回键逐级消费（抽屉 / 锚定菜单 / ＋面板 / 子代理层 / 多选条），根页才交回壳退出。
import { $, state, store } from "./state.js";
import { AUTO_READ_STORE_KEY, encodeAutoReadPref, shouldAutoRead } from "./model-speech.js";
import { openUsageStats } from "./timeline.js";
import { openSettings, toggleAgentPanel } from "./panels.js";
import { closeAnchoredMenu, closeDrawer, openDrawer, showDrawer } from "./dialogs.js";
import { onLocaleChange, t } from "./i18n.js";
import { applyShellLocaleOverrides } from "./shell-locale.js";
import { closeAnchoredPopup, currentAnchoredPopup } from "./anchored-popup.js";
import { hasOpenModal } from "./modal-focus.js";
import { cancelSessionSelection, cancelTurnSelection } from "./selection.js";
import { closeChildSession } from "./subagent.js";
import { composerPanelMaxHeight, isWideScreen, prefersReducedMotion, viewportBottomInset } from "./platform-viewport.js";
import { SHELL_BACK_HANDLED, shellBindBack, shellMobileActive } from "./platform-shell.js";
export { shellMobileActive };

/**
 * 抽屉顶栏收起/唤回的位移阈值（px）：对齐旧端 DrawerTopBar.kt#DRAWER_TOP_BAR_COLLAPSE_THRESHOLD_PX。
 */
export const DRAWER_TOP_COLLAPSE_PX = 48;
/** 回顶判据（px）：对齐旧端 DRAWER_TOP_BAR_TOP_OFFSET_PX（index 0 且 offset ≤ 24 视为在顶部）。 */
export const DRAWER_TOP_OFFSET_PX = 24;
/** 折叠/升档前要求的可达滚动余量（px）：对齐旧端 DRAWER_COLLAPSE_ROOM_RESERVE_DP（220dp 等价）。 */
export const DRAWER_COLLAPSE_ROOM_RESERVE_PX = 220;
/**
 * 分档顶栏阈值（px，对齐旧端 stepDrawerHeaderLevel 的「offset > 24」「index >= 3」口径）：
 * 0 档三行全在；1 档收起「新建工作区」（余「开启新对话」+ 搜索行）；2 档再收起「开启新对话」（搜索行常驻）。
 * 旧端按 LazyColumn 首可见 index/offset 判定，Web 端是单滚动容器，用 scrollTop 映射：
 * 1 档阈值 = 回顶 offset 24px；2 档 ≈ 越过三行快捷入口（每行 46px）≈ 138px。
 */
export const DRAWER_HEADER_LEVEL2_PX = 138;

/**
 * 一步滚动推进：返回 { collapsed, level, anchor }（纯函数，node 可单测）。
 * 对应旧端 DrawerTopBar.kt 的 `stepDrawerTopBarCollapse` + `stepDrawerHeaderLevel`：
 * - 回顶（scrollTop ≤ 24）⇒ 顶栏与分档都回 0；
 * - 相对定锚点向下 ≥ 48px ⇒ 顶栏收起，但可达余量 < 220px（近底部）时只重新定锚、不改折叠态；
 * - 相对定锚点向上 ≥ 48px ⇒ 顶栏唤回；
 * - 已在底部（余量 0）时 scrollTop 自己往回跳（布局高度变化后的 clamp）⇒ 只重新定锚，不改折叠态/档位，
 *   排除「收起→clamp→误判上滑→展开→又收起」的自反馈抽搐；
 * - 位移不足阈值（小抖/回弹）⇒ 折叠态、档位与定锚点都保持（不闪烁）；
 * - 分档升档（0→1→2）同样受余量门槛保护，回落/回顶则立即展开。
 */
export function stepDrawerTopBar(state, scrollTop, scrollHeight, clientHeight) {
  const anchor = Number.isFinite(state?.anchor) ? state.anchor : 0;
  const top = Math.max(0, Number(scrollTop) || 0);
  const height = Number(scrollHeight) || 0;
  const client = Number(clientHeight) || 0;
  const room = Math.max(0, height - top - client);
  const collapsed = Boolean(state?.collapsed);
  const currentLevel = Math.min(2, Math.max(0, Math.trunc(Number(state?.level) || 0)));
  if (top <= DRAWER_TOP_OFFSET_PX) return { collapsed: false, level: 0, anchor: top };
  const delta = top - anchor;
  // 底部 clamp 只可能是布局反馈，不是用户上滑：保持折叠态与档位，仅重定锚点。
  if (room === 0 && delta < 0) return { collapsed, level: currentLevel, anchor: top };
  const level = stepDrawerHeaderLevel(currentLevel, top, height, client);
  if (delta >= DRAWER_TOP_COLLAPSE_PX) {
    // 余量不足（近底部）时只重新定锚，不改折叠态。
    return { collapsed: room >= DRAWER_COLLAPSE_ROOM_RESERVE_PX ? true : collapsed, level, anchor: top };
  }
  if (delta <= -DRAWER_TOP_COLLAPSE_PX) return { collapsed: false, level, anchor: top };
  return { collapsed, level, anchor };
}

/**
 * 分档顶栏状态推进（纯函数）：0=三行全在，1=收起「新建工作区」，2=只剩常驻搜索行。
 * 目标档位按 scrollTop 绝对位置映射旧端首可见 index/offset；升档（收起）必须过可达余量门槛，
 * 否则近底部会「收起→clamp→档位回落→展开→又收起」；降档/回顶直接展开。
 */
export function stepDrawerHeaderLevel(level, scrollTop, scrollHeight, clientHeight) {
  const top = Math.max(0, Number(scrollTop) || 0);
  const room = Math.max(0, (Number(scrollHeight) || 0) - top - (Number(clientHeight) || 0));
  const target = top <= DRAWER_TOP_OFFSET_PX ? 0 : top >= DRAWER_HEADER_LEVEL2_PX ? 2 : 1;
  const current = Math.min(2, Math.max(0, Math.trunc(Number(level) || 0)));
  if (target > current && room < DRAWER_COLLAPSE_ROOM_RESERVE_PX) return current;
  return target;
}

/** 顶栏/分档最终是否显示：折叠了也不许在搜索态/多选态消失（搜索入口与设置仍可达）。 */
export function drawerTopBarVisible(state, { searchActive = false, selecting = false } = {}) {
  return !state?.collapsed || Boolean(searchActive) || Boolean(selecting);
}


// ---------- 薄壳抽屉手势（对齐旧端 ModalNavigationDrawer gesturesEnabled=true） ----------
/** 判定锁轴所需的最小位移（px）：小于它视为点击/抖动，不抢滚动与长按。 */
export const SHELL_SWIPE_START_PX = 8;
/** 松手即提交开/关的比例阈值（按抽屉宽度）。 */
export const SHELL_SWIPE_COMMIT_RATIO = 0.32;
/** 快速轻扫的速度阈值（px/ms，约 350px/s）：配最小进度 0.08 防止误触。 */
export const SHELL_SWIPE_VELOCITY = 0.35;

/** 锁轴判据（纯函数）：只接受与当前抽屉状态相反方向的水平拖动，纵向留给列表滚动。 */
export function shellSwipeAxis({ dx = 0, dy = 0, startedOpen = false } = {}) {
  const x = Number(dx) || 0;
  const y = Number(dy) || 0;
  const ax = Math.abs(x);
  const ay = Math.abs(y);
  if (Math.max(ax, ay) < SHELL_SWIPE_START_PX) return "";
  if (ay >= ax) return "";
  if (startedOpen ? x >= 0 : x <= 0) return "";
  return "x";
}

/** 位移 → 抽屉平移量与遮罩进度（纯函数）：关闭时从 -width 随右拖回到 0，打开时从 0 随左拖到 -width。 */
export function shellSwipeTransform({ dx = 0, width = 0, startedOpen = false } = {}) {
  const w = Math.max(1, Number(width) || 0);
  const d = Number(dx) || 0;
  const offset = startedOpen
    ? Math.min(0, Math.max(-w, d))
    : Math.min(0, Math.max(-w, -w + d));
  const progress = Math.min(1, Math.max(0, (offset + w) / w));
  return { offset, progress };
}

/** 松手提交判据（纯函数）：拖过 32% 宽度或快速轻扫即开/关，否则回弹。 */
export function shellSwipeCommit({ dx = 0, width = 0, elapsedMs = 0 } = {}) {
  const dist = Math.abs(Number(dx) || 0);
  const w = Math.max(1, Number(width) || 0);
  const progress = Math.min(1, Math.max(0, dist / w));
  const elapsed = Math.max(1, Number(elapsedMs) || 0);
  const velocity = dist / elapsed;
  return {
    progress,
    commit: progress >= SHELL_SWIPE_COMMIT_RATIO || (velocity >= SHELL_SWIPE_VELOCITY && progress >= 0.08),
  };
}

/** 抽屉跟手开合：右拖打开、左拖关闭；松手按阈值/速度提交，否则 180ms 回弹。仅薄壳窄屏生效。 */
function bindShellDrawerSwipe() {
  if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
  const drawer = $("drawer");
  const scrim = $("scrim");
  if (!drawer || !scrim) return;
  let gesture = null;
  const clock = () => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now());
  const isOpen = () => !drawer.hidden && !drawer.classList?.contains?.("drawer-closing");
  const drawerWidth = () => {
    const width = Number(drawer.getBoundingClientRect?.()?.width);
    if (Number.isFinite(width) && width > 0) return width;
    const winWidth = typeof window !== "undefined" ? Number(window.innerWidth) : 0;
    return Number.isFinite(winWidth) && winWidth > 0 ? winWidth : 360;
  };
  const ignored = (target, startedOpen) => {
    if (!target || typeof target.closest !== "function") return true;
    // 输入/控件与横向滚动区（代码块、宽表、分组标签、子代理横列、进度条等）不抢抽屉手势。
    if (target.closest("input, textarea, select, [contenteditable], .group-tabs, .modal, .menu, .ctx-menu, pre, .table-wrap, .subagent-list, .thinking-chips, .select-text-body, .scroll-progress")) return true;
    if (target.closest("#drawer") || target.closest(".drawer") || target.closest("#scrim")) return false;
    if (startedOpen) return false;
    return Boolean(target.closest("button, a, label, .composer-row, #slash, .composer-panel-items, .attach-preview, .image-viewer"));
  };
  const clearInline = () => {
    if (drawer.style) {
      drawer.style.removeProperty?.("transition");
      drawer.style.removeProperty?.("transform");
    }
    if (scrim.style) {
      scrim.style.removeProperty?.("transition");
      scrim.style.removeProperty?.("opacity");
    }
  };
  const settleOpen = () => {
    clearInline();
    openDrawer();
  };
  const settleClosed = () => {
    clearInline();
    drawer.hidden = true;
    scrim.hidden = true;
    closeDrawer();
  };
  const snapBackOpen = () => {
    clearInline();
  };
  const animateTo = (targetOffset, targetProgress, startedOpen, commit) => {
    const duration = prefersReducedMotion() ? 0 : 180;
    if (!duration) {
      if (commit) {
        if (startedOpen) settleClosed();
        else settleOpen();
      } else if (startedOpen) {
        snapBackOpen();
      } else {
        settleClosed();
      }
      return;
    }
    if (drawer.style) drawer.style.transition = `transform ${duration}ms cubic-bezier(0.2, 0.7, 0.2, 1)`;
    if (scrim.style) {
      scrim.style.transition = `opacity ${duration}ms cubic-bezier(0.2, 0.7, 0.2, 1)`;
      scrim.style.opacity = String(targetProgress);
    }
    drawer.getBoundingClientRect?.();
    if (drawer.style) drawer.style.transform = `translateX(${targetOffset}px)`;
    let settled = false;
    let timer = 0;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      drawer.removeEventListener?.("transitionend", onEnd);
      if (commit) {
        if (startedOpen) settleClosed();
        else settleOpen();
      } else if (startedOpen) {
        snapBackOpen();
      } else {
        settleClosed();
      }
    };
    const onEnd = (event) => {
      if (event?.target && event.target !== drawer) return;
      finish();
    };
    drawer.addEventListener?.("transitionend", onEnd);
    timer = setTimeout(finish, duration + 40);
  };

  document.addEventListener(
    "pointerdown",
    (event) => {
      if (gesture) return;
      if (!shellMobileActive() || isWideScreen()) return;
      if (event?.button === 1 || event?.button === 2) return;
      if (hasOpenModal() || currentAnchoredPopup()) return;
      const panel = $("composer-panel-toggle");
      if (panel?.checked) return;
      if (typeof event?.clientX !== "number" || typeof event?.clientY !== "number") return;
      const startedOpen = isOpen();
      if (ignored(event.target, startedOpen)) return;
      // 已关闭时只在主界面区域起手；抽屉关闭时主界面就是 body 下可见内容，交给目标过滤即可。
      gesture = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        lastX: event.clientX,
        lastY: event.clientY,
        startedAt: clock(),
        width: drawerWidth(),
        startedOpen,
        locked: false,
      };
    },
    { passive: true },
  );

  document.addEventListener(
    "pointermove",
    (event) => {
      if (!gesture) return;
      if (event?.pointerId !== undefined && gesture.pointerId !== undefined && event.pointerId !== gesture.pointerId) return;
      if (typeof event?.clientX !== "number" || typeof event?.clientY !== "number") return;
      gesture.lastX = event.clientX;
      gesture.lastY = event.clientY;
      const dx = gesture.lastX - gesture.startX;
      const dy = gesture.lastY - gesture.startY;
      if (!gesture.locked) {
        const axis = shellSwipeAxis({ dx, dy, startedOpen: gesture.startedOpen });
        if (!axis) {
          if (Math.abs(dy) > SHELL_SWIPE_START_PX && Math.abs(dy) >= Math.abs(dx)) gesture = null;
          return;
        }
        gesture.locked = true;
        if (!gesture.startedOpen) showDrawer();
        drawer.classList?.add?.("drawer-dragging");
        if (drawer.style) drawer.style.transition = "none";
        if (scrim.style) scrim.style.transition = "none";
      }
      if (!gesture) return;
      const view = shellSwipeTransform({ dx, width: gesture.width, startedOpen: gesture.startedOpen });
      if (drawer.style) drawer.style.transform = `translateX(${view.offset}px)`;
      if (scrim.style) scrim.style.opacity = String(view.progress);
      event.preventDefault?.();
    },
    { passive: false },
  );

  const endGesture = (event, cancelled) => {
    const active = gesture;
    gesture = null;
    if (!active || !active.locked) return;
    if (event?.pointerId !== undefined && active.pointerId !== undefined && event.pointerId !== active.pointerId) return;
    if (cancelled) {
      if (active.startedOpen) animateTo(0, 1, true, false);
      else animateTo(-active.width, 0, false, false);
      return;
    }
    const dx = active.lastX - active.startX;
    const verdict = shellSwipeCommit({ dx, width: active.width, elapsedMs: clock() - active.startedAt });
    if (verdict.commit) {
      if (active.startedOpen) animateTo(-active.width, 0, true, true);
      else animateTo(0, 1, false, true);
      return;
    }
    if (active.startedOpen) animateTo(0, 1, true, false);
    else animateTo(-active.width, 0, false, false);
  };
  document.addEventListener("pointerup", (event) => endGesture(event, false), { passive: true });
  document.addEventListener("pointercancel", (event) => endGesture(event, true), { passive: true });
}

/** 同步薄壳视口几何：键盘压缩可视视口时抬升 #app 底部，并给 ＋ 面板写入可用最大高度 CSS 变量。 */
export function syncShellViewport() {
  if (typeof document === "undefined") return null;
  const root = document.documentElement;
  if (!root?.style || typeof root.style.setProperty !== "function") return null;
  const vv = typeof window !== "undefined" ? window.visualViewport ?? null : null;
  const inset = viewportBottomInset({ innerHeight: typeof window !== "undefined" ? window.innerHeight : 0, visualViewport: vv });
  root.style.setProperty("--shell-vv-inset-bottom", `${inset}px`);
  const row = typeof document.querySelector === "function" ? document.querySelector(".composer-row") : null;
  const topbar = typeof document.querySelector === "function" ? document.querySelector(".topbar") : null;
  const composerTop = row?.getBoundingClientRect?.().top;
  if (!Number.isFinite(Number(composerTop))) return { inset, maxHeight: null };
  const topbarBottom = topbar?.getBoundingClientRect?.().bottom ?? 0;
  const viewportTop = Number.isFinite(Number(vv?.offsetTop)) ? Number(vv.offsetTop) : 0;
  const maxHeight = composerPanelMaxHeight({ composerTop, topbarBottom, viewportTop });
  root.style.setProperty("--composer-panel-max-h", `${maxHeight}px`);
  return { inset, maxHeight };
}

/** 触发式 checkbox：用户点 label → checked=true → change → 复位并执行动作（面板随之收起）。 */
function bindPanelTrigger(id, run) {
  const el = $(id);
  if (!el) return;
  el.addEventListener("change", () => {
    if (!el.checked) return;
    el.checked = false;
    const panel = $("composer-panel-toggle");
    if (panel) panel.checked = false;
    run(el);
  });
}

/**
 * 返回键逐级消费判定（纯函数，Node 可单测）：返回应该先关的最上层 id；空串 = 无层可关（交回薄壳）。
 * 弹层（modal）走 modal-focus.js 的 history/popstate 链，返回空串保持既有返回行为不变；
 * 其余层从最上层往下：锚定浮层（顶栏 ⋯ / 会话行 ⋮ / 消息长按菜单 / 子代理面板 / 分组菜单 / 导出菜单）
 * → 输入条 ＋ 面板 → 子代理只读层 → 多选工具条 → 窄屏抽屉。
 */
export function pickShellBackLayer(layers = {}) {
  if (!layers || typeof layers !== "object") return "";
  if (layers.modal) return "";
  if (layers.anchored) return "anchored";
  if (layers.composerPanel) return "composerPanel";
  if (layers.subagent) return "subagent";
  if (layers.sessionSelection) return "sessionSelection";
  if (layers.turnSelection) return "turnSelection";
  if (layers.drawer) return "drawer";
  return "";
}

/**
 * 薄壳返回键处理器（`PiHubShell.onBack`）：关最上层并返回 `"handled"`；
 * 没有可关的层返回 `""`，交回壳照旧 `history.back()`（弹层）或 `finish()`（根页退出 App）。
 */
export function handleShellBack() {
  const drawer = $("drawer");
  const subagent = $("subagent-view");
  const toggle = $("composer-panel-toggle");
  const layers = {
    modal: hasOpenModal(),
    anchored: Boolean(currentAnchoredPopup()),
    composerPanel: Boolean(toggle && toggle.checked),
    subagent: Boolean(subagent && !subagent.hidden),
    sessionSelection: Boolean(state.sessionSelection),
    turnSelection: Boolean(state.turnSelection),
    drawer: Boolean(drawer && !drawer.hidden && !drawer.classList?.contains?.("drawer-closing") && !isWideScreen()),
  };
  const layer = pickShellBackLayer(layers);
  if (!layer) return "";
  if (layer === "anchored") {
    if (!closeAnchoredPopup()) return "";
  } else if (layer === "composerPanel") {
    if (toggle) toggle.checked = false;
  } else if (layer === "subagent") {
    closeChildSession();
  } else if (layer === "sessionSelection") {
    cancelSessionSelection();
  } else if (layer === "turnSelection") {
    cancelTurnSelection();
  } else if (layer === "drawer") {
    closeDrawer();
  }
  return SHELL_BACK_HANDLED;
}

/** 启动接线（app.js#wire 经 shell-share-in.js 同批调用一次）：幂等、无桥/无 shell class 时不报错。 */
export function bindShellMobile() {
  // 薄壳返回键：只在薄壳（shell-shim 注入 PiHubShell 后）由壳的 onBackPressed 调用；浏览器无副作用。
  shellBindBack(handleShellBack);
  // 薄壳文案覆盖（短占位 + 空标题 Pi）；shim 后到时再落一次。
  // ⋯ 菜单「压缩上下文」使用静态 #btn-compact（带二次确认）；不再动态追加第二项。
  applyShellLocaleOverrides();
  window.addEventListener("pihub:shell-ready", () => {
    applyShellLocaleOverrides();
  });
  onLocaleChange(() => {
    applyShellLocaleOverrides();
  });
  const autoRead = $("auto-read-toggle");
  if (autoRead) {
    autoRead.checked = shouldAutoRead(store(AUTO_READ_STORE_KEY));
    autoRead.addEventListener("change", () => {
      store(AUTO_READ_STORE_KEY, encodeAutoReadPref(autoRead.checked));
    });
  }

  // ＋ 面板：点面板/输入条外部收起（pointerdown，不用 click）；Esc 也收起。
  const toggle = $("composer-panel-toggle");
  if (toggle) {
    document.addEventListener(
      "pointerdown",
      (event) => {
        if (!toggle.checked) return;
        const row = toggle.closest?.(".composer-row");
        const target = event?.target;
        if (row && target && typeof row.contains === "function" && row.contains(target)) return;
        toggle.checked = false;
      },
      true,
    );
    document.addEventListener("keydown", (event) => {
      if (event?.key === "Escape" && toggle.checked) toggle.checked = false;
    });
    toggle.addEventListener("change", () => {
      if (!toggle.checked) return;
      syncShellViewport();
    });
  }
  // 视口几何：Android adjustResize 时 window resize 触发；visualViewport 可用时再监听键盘压缩/滚动；
  // 两者都不可用时纯 CSS fallback（max-height: min(380px, calc(100vh - ...))）兜底。
  const syncViewport = () => {
    if (!document.documentElement?.classList?.contains("pihub-shell")) return;
    syncShellViewport();
  };
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("resize", syncViewport);
    window.addEventListener("orientationchange", syncViewport);
  }
  const vv = typeof window !== "undefined" ? window.visualViewport : null;
  if (vv && typeof vv.addEventListener === "function") {
    vv.addEventListener("resize", syncViewport);
    vv.addEventListener("scroll", syncViewport);
  }
  syncViewport();

  bindPanelTrigger("panel-usage-trigger", () => openUsageStats());
  bindPanelTrigger("panel-subagent-trigger", () => {
    const anchor = $("panel-subagent-label") ?? $("panel-subagent-trigger");
    if (anchor) toggleAgentPanel(anchor);
  });
  bindPanelTrigger("panel-plugins-trigger", () => {
    openSettings();
    const section = $("settings-plugins");
    if (section) {
      section.open = true;
      section.scrollIntoView?.({ block: "start" });
    }
  });

  // 抽屉分档顶栏：向下滚收起 / 上滑或回顶唤回；搜索态与多选条期间强制显示。
  const list = $("session-list");
  const drawer = $("drawer");
  if (list && drawer) {
    let state = { collapsed: false, level: 0, anchor: 0 };
    const searchInput = $("session-search");
    const selectionBar = $("session-selection-bar");
    const searchState = () => {
      const search = searchInput?.value ?? "";
      const searching = Boolean(String(search).trim());
      const searchFocused = Boolean(searchInput && typeof document !== "undefined" && document.activeElement === searchInput);
      return { searching, searchFocused };
    };
    const forceVisible = () => {
      const { searching, searchFocused } = searchState();
      const selecting = Boolean(selectionBar && !selectionBar.hidden);
      return searching || searchFocused || selecting;
    };
    const refreshDrawer = () => {
      const forced = forceVisible();
      const { searching, searchFocused } = searchState();
      const collapsed = Boolean(state.collapsed) && !forced;
      const level = forced ? 0 : Math.min(2, Math.max(0, Math.trunc(Number(state.level) || 0)));
      drawer.classList.toggle("drawer-top-collapsed", collapsed);
      drawer.classList.toggle("drawer-header-level-1", !forced && level >= 1);
      drawer.classList.toggle("drawer-header-level-2", !forced && level >= 2);
      drawer.classList?.toggle?.("drawer-search-open", Boolean(searching || searchFocused));
    };
    list.addEventListener(
      "scroll",
      () => {
        state = stepDrawerTopBar(state, list.scrollTop, list.scrollHeight, list.clientHeight);
        refreshDrawer();
      },
      { passive: true },
    );
    for (const eventName of ["input", "focus", "blur"]) {
      searchInput?.addEventListener?.(eventName, refreshDrawer);
    }
    // 多选条显隐由 selection.js#syncSelectionUi 在点击/按键处理内改写；交互事件落定后的下一拍刷新，
    // 不引入 MutationObserver（A7 平台边界白名单外不得新增）。
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      const refreshAfterInteraction = () => {
        if (typeof setTimeout === "function") setTimeout(refreshDrawer, 0);
      };
      document.addEventListener("pointerup", refreshAfterInteraction, { passive: true });
      document.addEventListener("keyup", refreshAfterInteraction, { passive: true });
    }
    refreshDrawer();
  }
  bindShellDrawerSwipe();
}
