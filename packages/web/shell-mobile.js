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
import { closeAnchoredMenu, closeDrawer } from "./dialogs.js";
import { onLocaleChange, t } from "./i18n.js";
import { applyShellLocaleOverrides } from "./shell-locale.js";
import { closeAnchoredPopup, currentAnchoredPopup } from "./anchored-popup.js";
import { hasOpenModal } from "./modal-focus.js";
import { cancelSessionSelection, cancelTurnSelection } from "./selection.js";
import { closeChildSession } from "./subagent.js";
import { composerPanelMaxHeight, isWideScreen, viewportBottomInset } from "./platform-viewport.js";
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
    const forceVisible = () => {
      const search = searchInput?.value ?? "";
      const searching = Boolean(String(search).trim());
      const searchFocused = Boolean(searchInput && typeof document !== "undefined" && document.activeElement === searchInput);
      const selecting = Boolean(selectionBar && !selectionBar.hidden);
      return searching || searchFocused || selecting;
    };
    const refreshDrawer = () => {
      const forced = forceVisible();
      const collapsed = Boolean(state.collapsed) && !forced;
      const level = forced ? 0 : Math.min(2, Math.max(0, Math.trunc(Number(state.level) || 0)));
      drawer.classList.toggle("drawer-top-collapsed", collapsed);
      drawer.classList.toggle("drawer-header-level-1", !forced && level >= 1);
      drawer.classList.toggle("drawer-header-level-2", !forced && level >= 2);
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
    // 2 档时搜索框收起（搜索行入口常驻）；点「搜索」入口先展开再做既有聚焦，
    // 避免 drawer-shortcuts.js 聚焦到 display:none 的输入框。pointerdown/focusin 不新增 click 监听。
    const searchEntry = $("btn-drawer-search");
    if (searchEntry) {
      const revealForSearch = () => {
        state = { collapsed: false, level: 0, anchor: Math.max(0, Number(list.scrollTop) || 0) };
        refreshDrawer();
      };
      searchEntry.addEventListener("pointerdown", revealForSearch, { passive: true });
      searchEntry.addEventListener("focusin", revealForSearch);
    }
    refreshDrawer();
  }
}
