// 「↑ 最早 / ↓ 最新」两条跳转条的显隐（jump-reach-r2；client-intent-r1 拆成两条；
// web-layout-r1 §2 B/D 把每条改成**两件并排**）。
//
// 为什么单独一个模块：判据在 `model-view.js#jumpOldestVisibility`（纯函数，node 可测），这里只做两件副作用——
// ① 滚动事件合帧（一帧最多写一次 DOM）② 显隐。
// 抽出来的直接原因：timeline.js 加完这段后 826 行，撞 `test/web-modules.mjs` 的 800 行上限
// （口径是「就地拆域，不许回填基线」）。
//
// 两条容器 = 两个槽位（INTENT.md §1/§2 R1）：`#jump-oldest-row` 在 `#messages` **之上**（I-1，意图向上），
// `#jump-row` 在 `#messages` **之下**（I-2，意图向下）。
//
// 行本身的显隐由**子元素决定**，不再由 JS 折叠：两件各自按自己的判据 hidden，都 hidden 时行高为 0
// （`.jump-row` 的 padding 为 0、纵向留白在 `.jump`/`.peek-note` 的 margin 上）。
// 这样就不需要「行自己 hidden」与「子元素 hidden」两套开关互相同步 —— `#peek-note` 的显隐在
// sessions.js#applyPeek 里落，滚帧之外的变更也能立刻上屏。
import { $, state } from "./state.js";
import { jumpOldestVisibility } from "./model.js";

/** 合帧句柄：0 = 本帧没有待跑的刷新。 */
let frame = 0;

/**
 * 两条跳转条的显隐合帧：滚动事件每帧可能来好几个，写 DOM 并到下一帧一次
 * （每帧最多碰一次 `#btn-jump-oldest` / `#btn-jump`，不在事件里直接写）。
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
 * 两个槽位各一个容器、各自装两件（web-layout-r1 §2 B/D）：
 *   - `#jump-oldest-row`（消息区之上，I-1）：「↑ 最早」+ 「加载更早」（后者由 timeline.js#renderHistoryMore 控制）；
 *   - `#jump-row`（消息区之下，I-2）：「↓ 最新」+ 只读提示 `#peek-note`（由 sessions.js#applyPeek 控制）。
 *
 * 本函数只写「↑ 最早」与「↓ 最新」两颗的 hidden；行容器不隐藏（空时行高 0，不占纵向空间）。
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
}
