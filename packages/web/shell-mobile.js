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

/** 抽屉顶栏收起/唤回的位移阈值（px）：对齐旧端 DRAWER_TOP_BAR_COLLAPSE_THRESHOLD_PX。 */
export const DRAWER_TOP_COLLAPSE_PX = 48;
/** 回顶判据（px）：对齐旧端 DRAWER_TOP_BAR_TOP_OFFSET_PX。 */
export const DRAWER_TOP_OFFSET_PX = 24;
/** 折叠前要求的可达滚动余量（px）：近底部时不收起，避免收起把滚动位置钳回去又误判上滑。 */
const DRAWER_COLLAPSE_ROOM_RESERVE_PX = 220;

/** 一步滚动推进：返回 { collapsed, anchor }（纯函数，node 可单测）。 */
export function stepDrawerTopBar(state, scrollTop, scrollHeight, clientHeight) {
  const anchor = Number.isFinite(state?.anchor) ? state.anchor : 0;
  const top = Math.max(0, Number(scrollTop) || 0);
  const room = Math.max(0, (Number(scrollHeight) || 0) - top - (Number(clientHeight) || 0));
  if (top <= DRAWER_TOP_OFFSET_PX) return { collapsed: false, anchor: top };
  const delta = top - anchor;
  if (delta >= DRAWER_TOP_COLLAPSE_PX) {
    // 余量不足（近底部）时只重新定锚，不改折叠态。
    return { collapsed: room >= DRAWER_COLLAPSE_ROOM_RESERVE_PX ? true : Boolean(state?.collapsed), anchor: top };
  }
  if (delta <= -DRAWER_TOP_COLLAPSE_PX) return { collapsed: false, anchor: top };
  return { collapsed: Boolean(state?.collapsed), anchor };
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
    drawer: Boolean(drawer && !drawer.hidden && !isWideScreen()),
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
    let state = { collapsed: false, anchor: 0 };
    const forceVisible = () => {
      const search = $("session-search")?.value ?? "";
      const selecting = Boolean($("session-selection-bar") && !$("session-selection-bar").hidden);
      return Boolean(String(search).trim()) || selecting;
    };
    list.addEventListener(
      "scroll",
      () => {
        state = stepDrawerTopBar(state, list.scrollTop, list.scrollHeight, list.clientHeight);
        drawer.classList.toggle("drawer-top-collapsed", state.collapsed && !forceVisible());
      },
      { passive: true },
    );
  }
}
