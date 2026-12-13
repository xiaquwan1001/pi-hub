// 「↑ 最早 / ↓ 最新」那一行的显隐（jump-reach-r2）。
//
// 为什么单独一个模块：判据在 `model-view.js#jumpOldestVisibility`（纯函数，node 可测），这里只做两件副作用——
// ① 滚动事件合帧（一帧最多写一次 DOM）② 显隐 + 「两颗都 hidden 时整行也 hidden」。
// 抽出来的直接原因：timeline.js 加完这段后 826 行，撞 `test/web-modules.mjs` 的 800 行上限
// （口径是「就地拆域，不许回填基线」）。
import { $, state } from "./state.js";
import { jumpOldestVisibility } from "./model.js";

/** 合帧句柄：0 = 本帧没有待跑的刷新。 */
let frame = 0;

/**
 * 「↑ 最早 / ↓ 最新」行的显隐合帧：滚动事件每帧可能来好几个，写 DOM 并到下一帧一次
 * （每帧最多碰一次 `#jump-row` + `#btn-jump-oldest`，不在事件里直接写）。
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
 * `#jump-row` 在**两颗按钮都 hidden 时自己也 hidden**，否则空行白占一条 30px。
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
  const row = $("jump-row");
  const latest = $("btn-jump");
  if (row && oldest && latest) {
    const blank = Boolean(oldest.hidden && latest.hidden);
    if (row.hidden !== blank) row.hidden = blank;
  }
}
