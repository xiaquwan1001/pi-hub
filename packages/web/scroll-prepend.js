// 增量 prepend 更早一页历史（web-scroll-top-jitter-r1 P2 / 修 R-B）：
// 只把新页离屏建成 DOM（`renderItemsInto` 到 DocumentFragment）再 `prepend` 进 `#messages`，
// **不清空** `#messages`（旧消息的 DOM / 折叠态 / 阅读位置原样保留），避免每次翻页整屏重建 O(N) 卡顿。
// 锚点恢复仍由 history-paging.js#restoreScrollAnchor 独家负责（调用方包在 withoutAnchor 里）。
"use strict";

import { $, state } from "./state.js";
import { historyToItems } from "./model.js";
import { renderItemsInto, syncTurnActions } from "./messages.js";
import { refreshRunFoldRow } from "./run-fold.js";
import { forgetReadAnchor } from "./scroll-anchor.js";
import { drawProgress, progress, progressInvalidate } from "./progress-view.js";
import { rebuildSessionIndex } from "./session-index.js";

/**
 * 把一页更早的原始历史（older）增量 prepend 到当前消息区：
 * 1. 仅新页 `historyToItems` + `renderItemsInto` 到 DocumentFragment（离屏，不碰 `#messages`）；
 * 2. 先更新 `state.items`（patchItem 计算 meta / 前轮模型需要看到自己在 items 里），再 `box.prepend(fragment)`；
 * 3. 同口径重建 `state.byKey` / `state.cardByCallId` / `progress.entryIndex`，刷操作行 / 收起本轮 / 进度条；
 * 4. 丢掉整批重画前记的阅读锚（增量路径旧 DOM 还在，锚由调用方 restoreScrollAnchor 负责）。
 * `keepLive=false` 时顺带摘掉尾部 live 项（口径同 renderHistoryPreservingLive；翻页默认保留 true）。
 * @param {{box?:HTMLElement, older?:Array<any>, keepLive?:boolean}} input
 * @returns {{added:number}}
 */
export function prependHistoryItems({ box = $("messages"), older, keepLive = true } = {}) {
  const items = historyToItems(older ?? []);
  if (!items.length || !box) return { added: 0 };
  const dropped = keepLive === false ? state.items.filter((it) => it.live) : [];
  for (const it of dropped) it.el?.remove();
  const kept = dropped.length ? state.items.filter((it) => !it.live) : state.items;
  // 先入 state.items：patchItem 里的 isTurnMetaItem / previousTurnModel 按 state.items 算位置。
  state.items = items.concat(kept);
  const holder = document.createDocumentFragment();
  renderItemsInto(holder, items);
  box.querySelectorAll(".empty, .welcome").forEach((el) => el.remove());
  box.prepend(holder);
  rebuildSessionIndex({ items: state.items, byKey: state.byKey, cardByCallId: state.cardByCallId, progress });
  syncTurnActions();
  refreshRunFoldRow();
  progressInvalidate();
  drawProgress();
  forgetReadAnchor();
  return { added: items.length };
}
