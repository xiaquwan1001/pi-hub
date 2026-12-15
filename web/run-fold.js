// 「收起本轮」（client-intent-r1 I-5；mobile-ux-r1 F2 把落点从顶部/底部搬到侧边）：
// 消息区**左缘垂直居中**的浮动 pill（容器零高 + pointer-events:none、pill 自身 auto，不占纵向空间、
// 不与右侧进度条 / 顶部 I-1 / 底部 I-2 抢槽）。
// 可见性 = 当前会话最后一轮存在 ≥1 个展开态过程组（含流式，纯函数 collapseRunVisibility）；否则隐藏。
// 点击 = 原子折叠当前轮全部过程组（touched + rememberFold + setDetailsOpen(false)，本轮后续新流式块
// 不再自动重开）+ 走既有 noteFoldBefore/compensateFold 补偿通道回锚（R4）；不动上一轮、不动 I-4。
"use strict";

import { $, state } from "./state.js";
import { markRunCollapsed, rememberFold, setDetailsOpen } from "./fold-memory.js";
import { noteFoldBefore } from "./scroll-anchor.js";
import { collapseRunVisibility, lastTurnItems } from "./model-view.js";
import { turnKeyOf } from "./process-group.js";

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

/** 显隐跟着渲染帧走：最后一轮有任一展开过程组才显示 pill。 */
export function refreshRunFoldRow() {
  const btn = $("btn-fold-run");
  if (!btn) return false;
  const visible = collapseRunVisibility(lastTurnGroupsOf(state.items));
  if (btn.hidden !== !visible) btn.hidden = !visible;
  return visible;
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

/** 启动接线（messages.js#bindMessages 调一次）：点击 + 几何重算 + 首帧显隐。 */
export function bindRunFold() {
  const btn = $("btn-fold-run");
  if (btn) btn.addEventListener("click", foldCurrentRun);
  positionRunFoldRow();
  refreshRunFoldRow();
  if (typeof ResizeObserver === "function") {
    const observer = new ResizeObserver(positionRunFoldRow);
    const box = $("messages");
    const footer = document.querySelector(".composer");
    if (box) observer.observe(box);
    if (footer) observer.observe(footer);
  }
  window.addEventListener("resize", positionRunFoldRow);
}
