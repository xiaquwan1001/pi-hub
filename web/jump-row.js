// 「↑ 最早 / ↓ 最新」两条跳转条的显隐（jump-reach-r2；client-intent-r1 拆成两条；
// web-layout-r1 §2 B/D 把每条改成**两件并排**；web-fix-r2 P7 改成真悬浮）。
//
// 为什么单独一个模块：判据在 `model-view.js#jumpOldestVisibility`（纯函数，node 可测），这里只做三件副作用——
// ① 滚动事件合帧（一帧最多写一次 DOM）② 显隐 ③ 悬浮几何（行容器零高，top/bottom 按实测写入）。
// 抽出来的直接原因：timeline.js 加完这段后 826 行，撞 `test/web-modules.mjs` 的 800 行上限
// （口径是「就地拆域，不许回填基线」）。
//
// 两条容器 = 两个槽位（INTENT.md §1/§2 R1）：`#jump-oldest-row` 在 `#messages` **之上**（I-1，意图向上），
// `#jump-row` 在 `#messages` **之下**（I-2，意图向下）。宿主槽位不动，行容器 position:absolute + height:0 +
// pointer-events:none（见 style.css），胶囊 `.jump` 自身 pointer-events:auto。
//
// 行本身的显隐由**子元素决定**，不再由 JS 折叠：两件各自按自己的判据 hidden（非激活态不可见）。
// `#peek-note` 已搬出 `#jump-row`（长文案不能跟着浮，改住 footer.composer 内一条流内行）。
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
 * 浮起几何（P7）：行容器必须零高、绝对定位（相对 `.app` 内容列，**不是 fixed**）——
 * 上条贴消息区上沿（top = 消息区顶 + 8），下条贴 composer 上方（bottom = composer 高 + 8）。
 * 由 `bindJumpRow` 的 ResizeObserver / resize 重算，输入框长高或横幅出现都跟得上。
 */
export function positionJumpRow() {
  const app = $("app");
  const box = $("messages");
  const oldestRow = $("jump-oldest-row");
  const row = $("jump-row");
  const footer = document.querySelector(".composer");
  if (!app) return;
  const appRect = app.getBoundingClientRect();
  if (box && oldestRow) {
    oldestRow.style.top = `${Math.round(box.getBoundingClientRect().top - appRect.top + 8)}px`;
  }
  if (row && footer) {
    row.style.bottom = `${Math.round(appRect.bottom - footer.getBoundingClientRect().top + 8)}px`;
  }
}

/** 启动接线（`timeline.js#bindTimeline` 调一次）：窗口缩放 / 消息区或输入区尺寸变化都重贴。 */
export function bindJumpRow() {
  positionJumpRow();
  if (typeof ResizeObserver === "function") {
    const observer = new ResizeObserver(positionJumpRow);
    const box = $("messages");
    const footer = document.querySelector(".composer");
    if (box) observer.observe(box);
    if (footer) observer.observe(footer);
  }
  window.addEventListener("resize", positionJumpRow);
}

/**
 * 「↑ 最早」的显隐缝：判据在 `model-view.js#jumpOldestVisibility`（纯函数，可 node 单测），
 * 这里只读状态 + 写 DOM。核心：全量已在手但用户还滚在正文深处 ⇒ **仍显示**
 * （用户 2026-12-13 报「点一次就消失，必须切换会话才回来」的病根是旧判据只看 total>loaded）。
 *
 * 两个槽位各一个容器、各自装两件（web-layout-r1 §2 B/D）：
 *   - `#jump-oldest-row`（消息区之上，I-1）：「↑ 最早」+ 「加载更早」（后者由 timeline.js#renderHistoryMore 控制）；
 *   - `#jump-row`（消息区之下，I-2）：「↓ 最新」（`#peek-note` 已搬回 composer 流内行）。
 *
 * 本函数只写「↑ 最早」的 hidden / disabled；行容器不隐藏（零高浮层，不占纵向空间）。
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
