// 「↑ 最早 / ↓ 最新」两条跳转条的显隐（jump-reach-r2；client-intent-r1 拆成两条）。
//
// 为什么单独一个模块：判据在 `model-view.js#jumpOldestVisibility`（纯函数，node 可测），这里只做两件副作用——
// ① 滚动事件合帧（一帧最多写一次 DOM）② 显隐 + 「空容器自己也 hidden」。
// 抽出来的直接原因：timeline.js 加完这段后 826 行，撞 `test/web-modules.mjs` 的 800 行上限
// （口径是「就地拆域，不许回填基线」）。
//
// 两条容器 = 两个槽位（INTENT.md §1/§2 R1）：`#jump-oldest-row` 在 `#messages` **之上**（I-1，意图向上），
// `#jump-row` 在 `#messages` **之下**（I-2，意图向下）。各条只按自己那颗按钮显隐。
import { $, state } from "./state.js";
import { jumpOldestVisibility } from "./model.js";

/** 合帧句柄：0 = 本帧没有待跑的刷新。 */
let frame = 0;

/**
 * 两条跳转条的显隐合帧：滚动事件每帧可能来好几个，写 DOM 并到下一帧一次
 * （每帧最多碰一次 `#jump-oldest-row` / `#btn-jump-oldest` / `#jump-row`，不在事件里直接写）。
 */
export function scheduleJumpRow() {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    refreshJumpRow();
  });
}

/**
 * 「↑ 最早」的显隐缝：判据在 `model-view.js#jumpOldestVisibility`（纯函数，可 node 单测），
 * 这里只读状态 + 写 DOM。核心：全量已在手但用户还滚在正文深处 ⇒ **仍显示**
 * （用户 2026-12-13 报「点一次就消失，必须切换会话才回来」的病根是旧判据只看 total>loaded）。
 *
 * 两个容器各按自己的按钮显隐（空容器不白占一条）：
 *   - `#jump-oldest-row`（消息区之上，I-1）只看 `#btn-jump-oldest`；
 *   - `#jump-row`（消息区之下，I-2）只看 `#btn-jump`。
 */
export function refreshJumpRow() {
  const box = $("messages");
  const oldest = $("btn-jump-oldest");
  if (oldest) {
    const show = jumpOldestVisibility({
      sessionId: state.sessionId,
      loaded: state.historyRaw.length,
      total: state.historyTotal,
      scrollTop: box?.scrollTop ?? 0,
    });
    if (oldest.hidden !== !show) oldest.hidden = !show;
    const disabled = Boolean(state.historyLoadingOlder);
    if (oldest.disabled !== disabled) oldest.disabled = disabled;
  }
  const oldestRow = $("jump-oldest-row");
  if (oldestRow) {
    const blankOldest = oldest ? oldest.hidden : true;
    if (oldestRow.hidden !== blankOldest) oldestRow.hidden = blankOldest;
  }
  const row = $("jump-row");
  const latest = $("btn-jump");
  if (row && latest) {
    const blank = latest.hidden;
    if (row.hidden !== blank) row.hidden = blank;
  }
}
