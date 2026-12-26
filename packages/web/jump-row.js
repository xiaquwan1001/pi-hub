// 「↑ 最早 / ↓ 最新」两条跳转条的显隐（jump-reach-r2；client-intent-r1 拆成两条；
// web-layout-r1 §2 B/D 把每条改成**两件并排**；web-fix-r2 P7 改成真悬浮）。
//
// 为什么单独一个模块：判据在 `model-view.js#jumpControlsVisibility`（纯函数，node 可测），这里只做三件副作用——
// ① 滚动事件合帧（一帧最多写一次 DOM）② 显隐 ③ 悬浮几何（行容器零高，top/bottom 按实测写入）。
// 抽出来的直接原因：timeline.js 加完这段后 826 行，撞 `test/web-modules.mjs` 的 800 行上限
// （口径是「就地拆域，不许回填基线」）。
//
// 两条容器 = 两个槽位（INTENT.md §1/§2 R1）：`#jump-oldest-row` 在 `#messages` **之上**（I-1，意图向上），
// `#jump-row` 在 `#messages` **之下**（I-2，意图向下）。宿主槽位不动，行容器 position:absolute + height:0 +
// pointer-events:none（见 style.css），胶囊 `.jump` 自身 pointer-events:auto。
//
// 行本身的显隐由**子元素决定**，不再由 JS 折叠：两件各自按自己的判据 hidden（非激活态不可见）。
// X18（android 0.52.0 同口径）：两键跟 `state.jumpDirection`（最近一次真实滚动方向）走 ——
// 上滚只弹「↑ 最早」、下滚只弹「↓ 最新」，贴底 / 跟随中 / 未滚动一律收起。
// `#peek-note` 已搬出 `#jump-row`（长文案不能跟着浮，改住 footer.composer 内一条流内行）。
import { $, state } from "./state.js";
import { isPinned } from "./compose.js";
import { jumpControlsVisibility } from "./model.js";
import { observeResize } from "./platform-observe.js";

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
 * 胶囊上滚轮转发（R-E，web-scroll-top-jitter-r1 单列待办）：胶囊 `.jump` 是 `#messages` 的**兄弟**
 * 浮层（pointer-events:auto），浏览器只滚命中目标的滚动祖先 ⇒ 滚轮落在胶囊上时正文被吞。
 * 行容器上委托 `wheel`（passive:false）：只接管落在 `.jump` 上的事件，按 delta 写
 * `#messages.scrollTop` 并 preventDefault，滚动照常走正文的 scroll 事件链（显隐/跟随/自动翻页
 * 由原监听结算）；点击、焦点、显隐判据不变。deltaMode 1=行（16px）、2=页（正文可视高）。
 */
function wheelDeltaPx(event, box) {
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? box.clientHeight : 1;
  return (Number(event.deltaY) || 0) * unit;
}

export function forwardCapsuleWheel(event, box = $("messages")) {
  if (!box || !event?.target?.closest?.(".jump")) return false;
  const delta = wheelDeltaPx(event, box);
  if (!delta) return false;
  event.preventDefault();
  box.scrollTop += delta;
  return true;
}

function bindCapsuleWheel(row) {
  if (!row) return;
  row.addEventListener("wheel", (event) => forwardCapsuleWheel(event), { passive: false });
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
  observeResize([$("messages"), document.querySelector(".composer")], positionJumpRow);
  window.addEventListener("resize", positionJumpRow);
  bindCapsuleWheel($("jump-oldest-row"));
  bindCapsuleWheel($("jump-row"));
}

/**
 * 「↑ 最早 / ↓ 最新」的显隐缝：判据在 `model-view.js#jumpControlsVisibility`（纯函数，可 node 单测；
 * 与 android 0.52.0 `JumpControls.kt#jumpControlsVisibility` 同表，X18），这里只读状态 + 写 DOM：
 * `following = state.pinned`、`atBottom = isPinned(box)`、`direction = state.jumpDirection`。
 *
 * 两个槽位各一个容器、各自装两件（web-layout-r1 §2 B/D）：
 *   - `#jump-oldest-row`（消息区之上，I-1）：「↑ 最早」+ 「加载更早」（后者由 timeline.js#renderHistoryMore 控制）；
 *   - `#jump-row`（消息区之下，I-2）：「↓ 最新」（`#peek-note` 已搬回 composer 流内行）。
 *
 * 本函数只写两颗胶囊的 hidden / disabled；行容器不隐藏（零高浮层，不占纵向空间）。
 */
export function refreshJumpRow() {
  const box = $("messages");
  const oldest = $("btn-jump-oldest");
  const latest = $("btn-jump");
  const visibility = jumpControlsVisibility({
    following: Boolean(state.pinned),
    atBottom: isPinned(box),
    direction: state.jumpDirection,
  });
  const hasItems = (state.items?.length ?? 0) > 0;
  if (oldest) {
    const show = hasItems && Boolean(state.sessionId) && visibility.showOldest;
    if (oldest.hidden !== !show) oldest.hidden = !show;
    const disabled = Boolean(state.historyLoadingOlder);
    if (oldest.disabled !== disabled) oldest.disabled = disabled;
  }
  if (latest) {
    const show = hasItems && visibility.showLatest;
    if (latest.hidden !== !show) latest.hidden = !show;
  }
}
