// 「收起本轮」（client-intent-r1 I-5；mobile-ux-r1 F2 把落点从顶部/底部搬到侧边）：
// 消息区**左缘垂直居中**的浮动 pill（容器零高 + pointer-events:none、pill 自身 auto，不占纵向空间、
// 不与右侧进度条 / 顶部 I-1 / 底部 I-2 抢槽）。
// 可见性（X18；与 android 0.52.0 `RunCollapse.kt#collapseRunVisibility` 同表）= 当前会话最后一轮存在
// ≥1 个展开态过程组（含流式，纯函数 `collapseRunVisibility`）**且** 视野正落在其中某个展开组的中部
// （组头/组尾都在视口外，纯函数 `viewportInExpandedProcessMiddle`）；组头/组尾可见时本就有就地入口，pill 不占视野。
// 点击 = 原子折叠当前轮全部过程组（touched + rememberFold + setDetailsOpen(false)，本轮后续新流式块
// 不再自动重开）+ 走既有 noteFoldBefore/compensateFold 补偿通道回锚（R4）；不动上一轮、不动 I-4。
"use strict";

import { $, state } from "./state.js";
import { markRunCollapsed, rememberFold, setDetailsOpen } from "./fold-memory.js";
import { noteFoldBefore } from "./scroll-anchor.js";
import { collapseRunVisibility, lastTurnItems, viewportInExpandedProcessMiddle } from "./model-view.js";
import { turnKeyOf } from "./process-group.js";
import { observeResize } from "./platform-observe.js";

/** 最后一轮的过程组元素（从本轮 item 的 refs.processGroups 收，去重；别的轮不碰）。 */
export function lastTurnGroupsOf(items) {
  const seen = new Set();
  const out = [];
  for (const item of lastTurnItems(items)) {
    const groups = item?.refs?.processGroups;
    if (!groups || typeof groups.values !== "function") continue;
    for (const group of groups.values()) {
      const el = group?.el;
      if (!el || seen.has(el)) continue;
      seen.add(el);
      out.push(el);
    }
  }
  return out;
}

/** 合帧句柄：0 = 本帧没有待跑的刷新。 */
let frame = 0;

/** 滚动后按帧合着重算一次 pill 显隐（X18：视野是否落在过程组中部随滚动变）。 */
export function scheduleRunFoldRow() {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    measureRunFoldRow();
  });
}

/**
 * 显隐入口（渲染帧 / 折叠后调）：最后一轮有展开态过程组 ⇒ 合帧量几何再裁决；
 * 没有展开组 ⇒ 立即 hidden（不量几何：patchItem 中途量 rect 会提前强刷布局，把滚动位置夹在中间态上）。
 */
export function refreshRunFoldRow() {
  const btn = $("btn-fold-run");
  if (!btn) return false;
  const expanded = lastTurnGroupsOf(state.items).filter((el) => el.open);
  if (!expanded.length) {
    if (btn.hidden !== true) btn.hidden = true;
    return false;
  }
  scheduleRunFoldRow();
  return !btn.hidden;
}

/**
 * 按当前几何裁决 pill 显隐（只在 rAF / 首帧 / resize 后调）：
 * 最后一轮有展开态过程组**且**视野正落在其中某个展开组的中部
 * （`offsetPx < 0` 且 `offsetPx + sizePx > 视口高`，即组头/组尾都在视口外）才显示 pill。
 */
export function measureRunFoldRow() {
  const btn = $("btn-fold-run");
  if (!btn) return false;
  const box = $("messages");
  const expanded = lastTurnGroupsOf(state.items).filter((el) => el.open);
  const boxRect = box?.getBoundingClientRect?.();
  const spans = boxRect
    ? expanded.map((el, index) => {
      const rect = el.getBoundingClientRect();
      return { key: index, offsetPx: rect.top - boxRect.top, sizePx: rect.height };
    })
    : [];
  const inMiddle = viewportInExpandedProcessMiddle({
    expandedKeys: new Set(spans.map((span) => span.key)),
    visible: spans,
    viewportStartOffset: 0,
    viewportEndOffset: boxRect?.height ?? 0,
  });
  const shown = collapseRunVisibility(expanded.length > 0, inMiddle);
  if (btn.hidden !== !shown) btn.hidden = !shown;
  return shown;
}

/** 贴几何：左缘（CSS left:0）+ 消息区垂直中线（相对 .app 内容列，与 jump-row 同一坐标系，不 fixed）。 */
export function positionRunFoldRow() {
  const app = $("app");
  const box = $("messages");
  const row = $("run-fold-row");
  if (!app || !box || !row) return;
  const appRect = app.getBoundingClientRect();
  const boxRect = box.getBoundingClientRect();
  row.style.top = `${Math.round(boxRect.top - appRect.top + boxRect.height / 2)}px`;
}

/**
 * 「收起本轮」点击动作（原子）：
 * 1. 记住本轮已整轮收起（后续新流式块不自动重开）；
 * 2. 当前轮**全部**过程组：dataset.touched="1" + rememberFold(key,false) + setDetailsOpen(false)；
 *    开着的组先 noteFoldBefore 再折，并沿 dataset.auto="fold" 走既有 compensateFold 通道回锚（R4）；
 * 3. 立即刷新 pill 显隐。只动当前最后一轮（上一轮 / 会话级 I-4 原语义不变）。
 * @returns {number} 这次真正被折起来的组数
 */
export function foldCurrentRun() {
  const items = state.items ?? [];
  const turn = lastTurnItems(items);
  if (!turn.length) return 0;
  markRunCollapsed(turnKeyOf(items, turn[0]));
  for (const it of turn) if (it?.role === "user" && it.messageType === "custom_message") markRunCollapsed(turnKeyOf(items, it));
  let folded = 0;
  for (const el of lastTurnGroupsOf(items)) {
    el.dataset.touched = "1";
    rememberFold(el.dataset.key, false);
    if (!el.open) continue;
    noteFoldBefore(el);
    if (setDetailsOpen(el, false)) {
      el.dataset.auto = "fold";
      folded += 1;
    }
  }
  refreshRunFoldRow();
  return folded;
}

/** 启动接线（messages.js#bindMessages 调一次）：点击 + 几何重算 + 首帧显隐 + 滚动重算。 */
export function bindRunFold() {
  const btn = $("btn-fold-run");
  if (btn) btn.addEventListener("click", foldCurrentRun);
  positionRunFoldRow();
  refreshRunFoldRow();
  $("messages")?.addEventListener("scroll", scheduleRunFoldRow);
  observeResize([$("messages"), document.querySelector(".composer")], () => {
    positionRunFoldRow();
    measureRunFoldRow();
  });
  window.addEventListener("resize", positionRunFoldRow);
}
