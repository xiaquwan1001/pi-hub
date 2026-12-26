// 右侧进度轨的共享状态与窗口块绘制（web-scroll-top-jitter-r1：从 timeline.js 拆出，避免 timeline 行额超限，
// 也让 scroll-prepend.js 在增量 prepend 后同步 progress.entryIndex / drawProgress 而不形成 import 环）。
"use strict";

import { $, state } from "./state.js";
import { markWindow, progressWindowMaxPx, windowBoxPx } from "./model.js";

export const progress = {
  dragging: false,
  pointerId: -1,
  /** 手势用的轨道几何（视口 px，取自 track 的 rect；只在起手/尺寸变化时量）。 */
  railTop: 0,
  railHeight: 0,
  /** 容器顶（视口 px）：预览气泡按手指 y 定位用。 */
  barTop: 0,
  /** 渲染项/字号变化就 +1；刻度 DOM 用它判断要不要重建（滚动帧一律不重建）。 */
  rev: 0,
  ticksRev: -1,
  /** 刻度渲染缓存：[{ratio, preview, kind, index, entryId}]，ratio 0=轨道顶/最旧。 */
  ticks: [],
  /** `entryId → state.items 下标`（renderMessages / 增量 prepend 时重建）：刻度/窗口块按身份查，不按像素猜。 */
  entryIndex: new Map(),
  drawFrame: 0,
  seekFrame: 0,
  pendingY: 0,
  idleTimer: 0,
};

/**
 * 渲染项或刻度集合换了（新消息 / prepend / 整屏重画 / `/marks` 落地）：刻度 DOM 失效。
 * 滚动帧不重建，只有 `rev` 变了才重建一次（`refreshProgressTicks`）。
 */
export function progressInvalidate() {
  progress.rev += 1;
}

/** 视口里首/末可见刻度的序号（拿不到某刻度的已加载条目就跳过它）。 */
function visibleMarkRange() {
  const box = $("messages");
  const marks = state.marks ?? [];
  if (!box || !marks.length) return { first: -1, last: -1 };
  const boxRect = box.getBoundingClientRect();
  const top = boxRect.top;
  const bottom = boxRect.bottom;
  let firstItem = -1;
  let lastItem = -1;
  state.items.forEach((item, index) => {
    if (!item.el) return;
    const rect = item.el.getBoundingClientRect();
    if (rect.bottom <= top + 1 || rect.top >= bottom - 1) return;
    if (firstItem < 0) firstItem = index;
    lastItem = index;
  });
  if (firstItem < 0) return { first: -1, last: -1 };
  let first = -1;
  let last = -1;
  let atOrBefore = -1;
  marks.forEach((mark, k) => {
    const index = progress.entryIndex.get(mark?.entryId);
    if (index === undefined) return; // 该检查点还没加载：窗口块无从映射
    if (index <= firstItem) atOrBefore = k;
    if (index >= firstItem && index <= lastItem) {
      if (first < 0) first = k;
      last = k;
    }
  });
  // 视口里一个刻度都没有（超长单条）：退化到「视口顶之前的最后一条刻度」，块高给最小值
  if (first < 0) {
    const k = atOrBefore >= 0 ? atOrBefore : 0;
    return { first: k, last: k };
  }
  return { first, last };
}

/** 窗口块（当前可见刻度范围）。滚动帧只碰 transform/height，不重建 DOM。 */
export function drawProgress() {
  const bar = $("scroll-progress");
  const box = $("messages");
  const track = $("scroll-progress-track");
  const block = $("scroll-progress-window");
  if (!bar || !box || !track || !block) return;
  const contentPx = box.scrollHeight;
  const viewportPx = box.clientHeight;
  const marksCount = state.marks?.length ?? 0;
  // 内容不够一屏就没有可滚的；刻度是服务端全局检查点，拿不到（未回/失败）就整条收起 ——
  // 绝不退回「用已加载 items 自算」：那正是用户报的错（只看得到懒加载范围内的检查点）。
  bar.hidden = contentPx - viewportPx <= 1 || marksCount <= 0;
  if (bar.hidden) return;
  const range = visibleMarkRange();
  const win = markWindow(state.marks, range.first, range.last);
  // translateY 用布局 px；轨道高度取 positionProgressRail 缓存的 railHeight（= 轨道 rect 高）。
  // **不要**在这里读 track.clientHeight：滚动帧里「先写 style.height 再读布局」会强制一次同步布局，
  // 长会话 60fps 下拉低帧率（复核 #1）。缓存失效由 ResizeObserver → positionProgressRail 负责。
  // 块高写 px（不是 %）：轮次少的会话比例窗口能到轨道的 50–55%，靠 `windowBoxPx` 削到 96px 上限；
  // 刻度多时 `progressWindowMaxPx` 退回纯比例，块仍等于可见范围。
  const px = windowBoxPx({
    top: win.top,
    height: win.height,
    railHeightPx: progress.railHeight,
    maxPx: progressWindowMaxPx(marksCount, progress.railHeight),
  });
  block.style.height = `${px.height}px`;
  block.style.transform = `translateY(${px.top}px)`;
}

/** 合帧：滚动事件可能每帧来好几个，画窗口块并到下一帧一次。 */
export function scheduleProgress() {
  if (progress.drawFrame) return;
  progress.drawFrame = requestAnimationFrame(() => {
    progress.drawFrame = 0;
    drawProgress();
  });
}
