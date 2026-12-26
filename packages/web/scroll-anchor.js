// 阅读锚 + 跟随闸 + 折叠补偿 + 互斥（PLAN `docs/archive/web-scroll-anchor-r1/PLAN.md` R1–R5）。
//
// 语义照搬安卓（基准端只读对照，不改）：`ReadAnchor.kt`（锚 = 身份 + 视口偏移）/ `FollowGate.kt`
// （自动贴底只在「用户想跟」且「真在底部」时发生）/ `ExpandAnchor.kt`（组体高度变化做期望补偿，
// 最多两笔）/ `ChatScrollBar.kt`（锚定与进度轨手势互斥）。
//
// 为什么 web 需要它：安卓是 `reverseLayout`（内容变长时组头被顶上屏幕），web 是正序 ——
// AI 的思考块/工具卡在**视口上方**重贴一帧，视口里的正文就被往下推一段（用户 2026-12-14 报的
// 「思考和工具调用引发的排版重排让焦点跳变」）。浏览器自带的 scroll anchoring 只在部分帧生效、
// 且与程序化滚动互相打架，所以这里自己持有「锚 + 闸」，并把决策做成可 node 单测的纯函数。
//
// 分工：本模块 = 决策（纯函数）+ 测量/接线（`$("messages")`）；调用点在
// `messages.js#patchItem`（流式重贴/工具卡新增）与 `#bindMessages` 的 toggle 捕获监听器（展开/折叠），
// `timeline.js` 只负责把互斥闸（跳转 / 进度轨手势 / prepend 恢复）置上。
"use strict";

import { $, state } from "./state.js";
import { isPinned } from "./compose.js";
import { t } from "./i18n.js";

/** 纠正阈值（px）：漂移在这之内算亚像素舍入，不写 `scrollTop`（与 `timeline.js#restoreScrollAnchor` 同口径）。 */
export const ANCHOR_DRIFT_PX = 0.5;
/** 组体高度变化小于这个数就当「没变」（展开/折叠的最小可测差）。 */
export const FOLD_GROWTH_MIN_PX = 1;
/** 第二笔的收敛阈值（px）：残差进 2px 就收工，不再追（验收口径 ≤2px）。 */
export const FOLD_CONVERGE_PX = 2;

/**
 * 跟随闸的**状态迁移**（复核 L-SA-REVIEW P2-2；纯函数，单测 `test/web-model.mjs`）。
 *
 * 安卓 `FollowGate` 的口径是「**只有用户意图**能改 following」：`isPinned` 只是「现在离底多近」，
 * 不是意图。旧写法 `if (isPinned(box)) pinned = true` 会在任何 scroll 事件（内容增长的被动 scroll、
 * 重画后的纠正、亚像素抖动）上、用 32px 容差重新开闸 ⇒ 用户停在距底 20px 看东西，下一张工具卡就把人
 * 拽到底部（用户 2026-12-14：「ai生成工作过程的时候会话焦点不断被拉到底部」）。
 *
 * - 用户主动**往下滚**且真贴底 ⇒ 开闸（`true`）；
 * - 用户主动**往上滚**（越过 2px）⇒ 关闸（`false`）；
 * - 其余（scrollTop 几乎没动 = 被动 scroll）⇒ **原样不动**（`pinned` 不变）。
 * @param {{top:number, prev:number, atBottom:boolean, pinned:boolean, thresholdPx?:number}} input
 * @returns {boolean} 迁移后的 `pinned`
 */
export function followGateTransition({ top = 0, prev = 0, atBottom = false, pinned = false, thresholdPx = 2 } = {}) {
  const t = Number(top) || 0;
  const p = Number(prev) || 0;
  const eps = Math.max(0, Number(thresholdPx) || 0);
  if (t > p + eps) return atBottom ? true : pinned; // 用户往下滚：贴底才开闸，否则保持
  if (t < p - eps) return false; // 用户往上滚：无条件失跟
  return pinned; // 被动 scroll：不动
}

/**
 * 内容变化之后要不要把阅读焦点纠回去（R1/R2/R4 的唯一裁决，纯函数，单测 `test/web-model.mjs`）。
 *
 * - `anchor`：内容变化**前**记下的阅读锚（`{entryId|itemKey, offsetPx}`；没有就不锚）；
 * - `atBottom`：`state.pinned && isPinned(box)`（R2 的双闸：只在「想跟」且「真在底部」时算贴底）；
 * - `userScrolledUp`：这一帧 `scrollTop` 真的变小了 > 2px（用户自己在往上翻，认他的落点）；
 * - `compensating`：折叠补偿进行中（R3 有自己的通道，别和它抢）；
 * - `jumping`：进度轨手势 / 显式跳转 / prepend 恢复期间（R4 互斥）。
 *
 * @returns {"rebase"|"restore"|"skip"} rebase = 重设锚点（不写 scrollTop）/ restore = 把锚点放回原偏移 / skip = 这一帧什么都不做
 */
export function readAnchorAction({ anchor = null, atBottom = false, userScrolledUp = false, compensating = false, jumping = false } = {}) {
  if (jumping || compensating) return "skip";
  if (userScrolledUp) return "rebase";
  if (atBottom) return "rebase";
  if (!anchor) return "rebase";
  return "restore";
}

/**
 * 一次展开/折叠的补偿计划（R3，纯函数，单测 `test/web-model.mjs`）。
 *
 * 期望值取**组体自身的高度变化**（展开为正、折叠为负）：它有独立真源，不依赖可能被钳位污染的
 * 实测读数（与安卓 `expandCompensation` 同口径）。第二笔**只补残差、不乘增益**：
 * 残差进 `FOLD_CONVERGE_PX` 就收工；方向反了（补过头）也收工（越追越抖）；残差比第一笔还大
 * （> 期望量）说明测量不可信 ⇒ 回滚到折叠前的位置，不留给用户一个更远的位置。
 *
 * @param {number} growthPx 组体高度变化（展开为正 / 折叠为负）
 * @param {number|null} residualPx 第一笔之后实测残差（null/undefined = 还没补过，要第一笔）
 * @returns {{px:number, second:boolean, rollback:boolean}} px = 这一笔写多少（0 = 不写）/ second = 还允许补第二笔 / rollback = 放弃补偿并回滚
 */
export function compensationFor(growthPx, residualPx = null) {
  const growth = Number(growthPx);
  if (!Number.isFinite(growth)) return { px: 0, second: false, rollback: false };
  if (residualPx === null || residualPx === undefined) {
    // 第一笔：期望补偿量 = 组体高度变化
    if (Math.abs(growth) <= FOLD_GROWTH_MIN_PX) return { px: 0, second: false, rollback: false };
    return { px: growth, second: true, rollback: false };
  }
  const residual = Number(residualPx);
  if (!Number.isFinite(residual)) return { px: 0, second: false, rollback: false };
  // 第二笔：只补残差（不乘增益）
  if (Math.abs(residual) <= FOLD_CONVERGE_PX) return { px: 0, second: false, rollback: false };
  if (residual * growth <= 0) return { px: 0, second: false, rollback: false }; // 补过头：不再往反方向追
  if (Math.abs(residual) > Math.abs(growth)) return { px: 0, second: false, rollback: true }; // 越补越偏：测量不可信
  return { px: residual, second: false, rollback: false };
}

/**
 * 这次展开/折叠的实测位移是否与组体高度变化对得上（纯函数）：对不上 = 混进了别的东西，
 * 测量不可信 ⇒ 不补（否则会把用户甩走一屏）。容差 `max(4px, 2%×|growth|)`（同安卓）。
 *
 * web 上「组头」不一定动（正序布局里组体在组头下方长出来，组头本身不挪），
 * 所以实测对象是**阅读锚**（视口顶部那条）被推走了多少 —— 用户正在读的正是它。
 */
export function foldGrowthTrusted(growthPx, measuredPx) {
  const growth = Number(growthPx) || 0;
  const measured = Number(measuredPx) || 0;
  return Math.abs(measured - growth) <= Math.max(4, 0.02 * Math.abs(growth));
}

// ---------- 互斥闸（R4）与运行时锚 ----------

/**
 * 互斥闸：`jumping` = 显式跳转/prepend 恢复的层数，`dragging` = 进度轨手势，
 * `compensating` = 折叠补偿进行中，`batch` = 整批重画层数。任一非零 ⇒ R1 不写 `scrollTop`。
 */
export const anchorGate = { jumping: 0, dragging: false, compensating: false, batch: 0 };

/** 当前阅读锚：身份优先 `entryId`，其次 live 消息 key（`item.key`）；**绝不**用下标当锚。 */
let held = null;
/** 同一批 toggle 的共同快照 + 累计期望量（toggle 事件是异步的，所以要跨任务攒）。 */
let foldBatch = null;
/** 这一帧里已经排过一次「写入后纠正」（同帧多次重贴只纠一次）。 */
let endScheduled = false;
/** 本帧写入前的 `scrollHeight`：纠正时用它给「锚点位移」验真（见 endAnchorWrite）。 */
let baselineHeight = null;

/** 最近一次折叠补偿的读数（真 DOM 验收用）：`{growth, first, residual, second, rollback}`。 */
export let lastFoldReport = null;
/** 最近一次 R1 纠正的读数（真 DOM 验收用）：`{action, drift, wrote}`。 */
export let lastAnchorReport = null;

/** R4 互斥的三个来源（显式跳转/prepend 恢复、进度轨手势、整批重画）—— 只有这一处拼写。 */
const mutexOn = () => anchorGate.jumping > 0 || anchorGate.dragging || anchorGate.batch > 0;
const gated = () => mutexOn() || anchorGate.compensating;
/** 折叠批次的兜底时限（ms）：toggle 事件被摘节点吞掉时，`compensating` 不能长期卡住 R1（复核 L-SA P2-3）。 */
export const FOLD_BATCH_TIMEOUT_MS = 1000;
let foldTimer = null;
function clearFoldTimer() {
  if (foldTimer) {
    clearTimeout(foldTimer);
    foldTimer = null;
  }
}

/** 丢掉阅读锚（整批重画 / 显式跳转之后旧锚属于另一份 DOM）。 */
export function forgetReadAnchor() {
  held = null;
}

/** 整批重画（`renderItemsInto`）的开合：期间内容的每一帧都不许自己改滚动。 */
export function beginAnchorBatch() {
  anchorGate.batch += 1;
  forgetReadAnchor();
  forgetFoldBatch();
}

export function endAnchorBatch() {
  anchorGate.batch = Math.max(0, anchorGate.batch - 1);
}

/** 一段「程序自己改滚动」的窗口（跳转/prepend 恢复）：R1 与 R3 都跳过。 */
export function withoutAnchor(fn) {
  anchorGate.jumping += 1;
  try {
    return fn();
  } finally {
    anchorGate.jumping = Math.max(0, anchorGate.jumping - 1);
  }
}

/** 容器有字号档位（zoom）：rect 是缩放后视口 px，`scrollTop` 是本地下 px ⇒ 换算比例。 */
function scaleOf(box, boxRect) {
  return box.clientHeight > 0 && boxRect.height > 0 ? boxRect.height / box.clientHeight : 1;
}

/** 写一次 `scrollTop`，返回**真实**增量（贴底/贴顶被钳住时小于请求量），并同步 `state.lastScrollTop`。 */
function scrollBy(box, px) {
  const before = box.scrollTop;
  box.scrollTop += px;
  state.lastScrollTop = box.scrollTop;
  return box.scrollTop - before;
}

/**
 * 视口里的阅读锚：**第一条从视口顶之下开始的渲染项** + 它距容器顶的偏移
 * （`offsetPx` = 本地 px，与 `scrollTop` 同口径，可以为负）。
 *
 * 为什么不用安卓那条「第一条 bottom 跨过视口顶的项」：一条比视口还高的消息（长正文/长工具输出）
 * 会整段跨过视口顶，用户读的是它的中段 —— 它自己的 top 在长高时**不动**，拿它的 top 当锚就等于不锚，
 * 下方内容照样被顶走。取它下面那条真正「从头开始」的项，位移才是可信的读数。
 * 整屏都被一条项覆盖（找不到起始于视口内的项）时才退回按 bottom 找。
 */
export function captureReadAnchor() {
  const box = $("messages");
  if (!box) return null;
  const boxRect = box.getBoundingClientRect();
  const scale = scaleOf(box, boxRect);
  const top = boxRect.top;
  const items = (state.items ?? []).filter((it) => it.el);
  const item = items.find((it) => it.el.getBoundingClientRect().top >= top - 1)
    ?? items.find((it) => it.el.getBoundingClientRect().bottom > top + 1);
  if (!item) return null;
  return {
    entryId: item.entryId ?? null,
    itemKey: item.key ?? null,
    offsetPx: (item.el.getBoundingClientRect().top - top) / scale,
    // 捕获时的 scrollTop：用户之后自己滚动过（差值 > 2px）⇒ 旧锚作废，必须重设（Rebase）。
    scrollTop: box.scrollTop,
  };
}

/** 用户滚动重设阈值（px）：与 followGateTransition 的上滑阈值同口径。 */
const SCROLL_REBASE_PX = 2;

/** 用户在我们捕获锚之后自己滚过 ⇒ 用当前视口重捕锚（R1「用户在滚则 Rebase」，防把用户上翻量当漂移纠回去）。 */
function rebaseIfUserScrolled(box) {
  if (!held) return false;
  if (Math.abs((Number(held.scrollTop) || 0) - box.scrollTop) <= SCROLL_REBASE_PX) return false;
  held = captureReadAnchor();
  return true;
}

/** 按身份找回锚点那条：`entryId` 优先（历史/定稿），live 项退到消息 key（一轮里稳定）。 */
function resolveAnchor(anchor) {
  if (!anchor) return null;
  if (anchor.entryId) {
    const hit = (state.items ?? []).find((it) => it.entryId === anchor.entryId);
    if (hit) return hit;
  }
  if (anchor.itemKey) return (state.items ?? []).find((it) => it.key === anchor.itemKey) ?? null;
  return null;
}

/** 锚点那条现在离它原偏移多远（正数 = 被内容顶上去了/被往下推了，需要把 `scrollTop` 加这么多）。 */
export function anchorDrift(anchor) {
  const box = $("messages");
  const item = resolveAnchor(anchor);
  if (!box || !item?.el) return null;
  const boxRect = box.getBoundingClientRect();
  const scale = scaleOf(box, boxRect);
  return (item.el.getBoundingClientRect().top - boxRect.top) / scale - anchor.offsetPx;
}

/**
 * 内容写入**前**：记下这一帧的阅读锚，并把纠正排进下一帧（同一帧里多次重贴只纠一次）。
 * 贴底读最新 / 内容不够一屏 / 互斥期间都不锚：不记锚，写入后的 [endAnchorWrite] 也就不会动滚动。
 * @returns {boolean} 这一刻有没有锚住（false = 这一帧不管滚动）
 */
export function beginAnchorWrite() {
  if (gated()) return false;
  const box = $("messages");
  if (!box) return false;
  if (box.scrollHeight - box.clientHeight <= 1) {
    held = null; // 没有可滚的空间：谈不上跳变
    return false;
  }
  if (state.pinned && isPinned(box)) {
    held = null; // R2 双闸：想跟 且 真在底部 ⇒ 交给跟随通道，不锚
    return false;
  }
  if (held) rebaseIfUserScrolled(box);
  if (!held) held = captureReadAnchor();
  if (!held) return false;
  if (baselineHeight === null) baselineHeight = box.scrollHeight;
  if (!endScheduled) {
    endScheduled = true;
    // **下一帧**再纠正，不在微任务里：`placeTurnProcess` 会做一整轮 DOM 手术（块在容器/组体之间搬家），
    // 微任务时量到的是中途状态（实测把「没动」读成位移 904px，反而写出一记反向滚动）；
    // 帧前 rAF 拿到的才是这一帧最终布局，改完紧接着就绘制，用户看不到中间态。
    requestAnimationFrame(() => {
      endScheduled = false;
      endAnchorWrite();
    });
  }
  return true;
}

/**
 * 内容写入**后**：按 [readAnchorAction] 纠正/重设/跳过。返回这一帧写进 `scrollTop` 的像素（0 = 没写）。
 * 写入后同步 `state.lastScrollTop`：否则紧随的 scroll 事件会被当成「用户上滑」而关掉跟随闸。
 */
export function endAnchorWrite() {
  const box = $("messages");
  if (!box) return 0;
  const atBottom = Boolean(state.pinned) && isPinned(box); // R2：只有 pinned 且真在底部才算贴底
  // 用户在帧间自己滚过（scrollTop 与捕获锚时不同）⇒ 认当前落点重设，不拿旧锚把人拉回去。
  const scrolledSinceCapture = Boolean(held) && Math.abs((Number(held.scrollTop) || 0) - box.scrollTop) > SCROLL_REBASE_PX;
  const userScrolledUp = state.lastScrollTop - box.scrollTop > 2 || scrolledSinceCapture;
  const action = readAnchorAction({
    anchor: held,
    atBottom,
    userScrolledUp,
    compensating: anchorGate.compensating,
    jumping: mutexOn(),
  });
  const drift = held ? anchorDrift(held) : null;
  // 验真（R1）：锚点只在「有内容真源」时才许被纠 —— 内容总高度这一帧没变（或只变了一点）却量到
  // 几百像素的锚点位移，量到的是 DOM 手术的中途态（`placeTurnProcess` 把块在容器/组体之间搬家、
  // `<details>` 展开的那一帧），照它写就是一次凭空的反向滚动。实测：无此门时首次 `thinking_delta`
  // 会把「没动」读成 904px 并反向滚一屏，下一帧再滚回来（用户看到的就是「焦点被拽」）。
  const heightDelta = baselineHeight === null ? 0 : box.scrollHeight - baselineHeight;
  baselineHeight = null;
  lastAnchorReport = { action, drift: drift === null ? null : Math.round(drift), heightDelta, wrote: 0, scrollTop: Math.round(box.scrollTop) };
  if (action === "skip") return 0;
  if (action === "rebase" || drift === null) {
    held = atBottom || userScrolledUp ? null : captureReadAnchor();
    return 0;
  }
  if (Math.abs(drift) <= ANCHOR_DRIFT_PX) return 0;
  if (Math.abs(drift) > Math.abs(heightDelta) + ANCHOR_DRIFT_PX) {
    held = captureReadAnchor(); // 位移没有内容真源：认当前落点，不硬纠
    return 0;
  }
  box.scrollTop += drift;
  state.lastScrollTop = box.scrollTop;
  if (held) held.scrollTop = box.scrollTop;
  lastAnchorReport.wrote = Math.round(drift);
  return drift;
}

// ---------- 展开/折叠补偿（R3） ----------

/** 折叠族元素：过程组 / 思考块 / 工具卡（都是 `<details>`，toggle 语义一致）。 */
export function isFoldElement(el) {
  return Boolean(el?.classList) && (el.classList.contains("process-group") || el.classList.contains("thinking-block") || el.classList.contains("tool-card"));
}

/**
 * 补偿只认**过程组**（R3 的冻结口径）：组体高度已经包含组内思考块/工具卡的高度，
 * 若连内层的 toggle 一起补，`#btn-process-fold` 那次「组 + 组内块」会各补一笔、合计翻倍。
 */
export function isProcessGroup(el) {
  return Boolean(el?.classList?.contains("process-group"));
}

/**
 * 折叠体的高度真源 = `<details>` 元素自身的高度（`offsetHeight`）。
 * 为什么不用 `.process-group-body.offsetHeight`（PLAN R3 的原始口径）：Firefox 用 `content-visibility: hidden`
 * 实现折叠态，收起后**组体盒子仍在**（实测收起态仍是 503px），差值恒为 0 —— 拿它当期望值等于不补偿。
 * `<details>` 自身的高度（组头 + 展开时的组体）随开合真实变化，是这条通道唯一可信的量。
 */
function foldBodyOf(el) {
  return el;
}

function forgetFoldBatch() {
  clearFoldTimer();
  foldBatch = null;
  anchorGate.compensating = false;
}

/** 锚 + 折叠补偿通道只对父会话 `#messages` 定义：旁路容器（子代理只读页 `#subagent-view-body`）直接跳过。 */
const isAnchorBox = (box) => Boolean(box) && box.id === "messages";

/**
 * 展开/折叠**前**量一次（用户点击走 `click` 捕获阶段；「收起全部过程」走 `setDetailsOpen`）。
 * 同一次动作的多组 toggle（`#btn-process-fold`）共用一份快照：toggle 是异步任务，攒齐了再补一次总量。
 * @param {HTMLElement} el 折叠族元素
 * @param {HTMLElement} [box] 该元素所在的消息容器（只认 `#messages`）
 */
export function noteFoldBefore(el, box = $("messages")) {
  if (!isAnchorBox(box)) return;
  if (!isProcessGroup(el) || anchorGate.jumping > 0 || anchorGate.dragging) return;
  el.__foldBefore = foldBodyOf(el).offsetHeight;
  if (!foldBatch) {
    // `headerTop` = 组头距视口顶的距离（正 = 在视口内）：用户点的就是它时（≈0 或正）**不补**，见 compensateFold
    foldBatch = { anchor: captureReadAnchor(), growth: 0, pending: 0, startTop: box.scrollTop, headerTop: Infinity };
  }
  foldBatch.headerTop = Math.min(
    foldBatch.headerTop,
    (el.getBoundingClientRect().top - box.getBoundingClientRect().top) / scaleOf(box, box.getBoundingClientRect()),
  );
  foldBatch.pending += 1;
  anchorGate.compensating = true; // R4：补偿期间 R1 不许抢
  // 兜底（复核 L-SA P2-3）：details 的 toggle 是异步任务，若节点在派发前被摘掉，compensateFold 永远等不到
  // ⇒ `compensating` 会一直为 true、R1 静默失效。超过时限就放弃这一批并告警，保证 R1 能恢复工作。
  if (!foldTimer) {
    foldTimer = setTimeout(() => {
      foldTimer = null;
      if (!foldBatch) return;
      try {
        console.warn(t("dev.scrollAnchorFoldTimeout", { ms: FOLD_BATCH_TIMEOUT_MS }));
      } catch {}
      forgetFoldBatch();
    }, FOLD_BATCH_TIMEOUT_MS);
  }
}

/**
 * 展开/折叠**后**补偿（toggle 捕获监听器调用）：按组体高度变化补一笔，第二笔只补残差（最多两笔）。
 * 只在「实测位移与组体高度变化对得上」时发（`foldGrowthTrusted`）：用户点的就是自己正在读的那个组的组头时，
 * 组头不动 ⇒ 不该把内容往上甩一屏 —— 这条就是安卓 `expandGrowthMatchesMeasured` 的 web 对应物。
 * @param {HTMLElement} el 折叠族元素
 * @param {HTMLElement} [box] 该元素所在的消息容器（只认 `#messages`；旁路容器不写任何 `scrollTop`）
 * @returns {number} 这一批实际写进 `scrollTop` 的像素（0 = 没写）
 */
export function compensateFold(el, box = $("messages")) {
  if (!isAnchorBox(box)) return 0;
  if (!foldBatch || typeof (el?.__foldBefore) !== "number") return 0;
  const startH = el.__foldBefore;
  delete el.__foldBefore;
  foldBatch.growth += foldBodyOf(el).offsetHeight - startH;
  foldBatch.pending -= 1;
  if (foldBatch.pending > 0) return 0; // 还有同批的组没 toggle 完：等最后一件一起补
  const { anchor, growth, startTop, headerTop } = foldBatch;
  forgetFoldBatch();
  let wrote = 0;
  const report = { growth, headerTop: Math.round(headerTop), measured: 0, first: 0, residual: 0, second: 0, rollback: false };
  const first = compensationFor(growth, null);
  const measured = anchorDrift(anchor);
  report.measured = measured === null ? null : Math.round(measured);
  // 组头还在视口里（用户点的/看的就是它）⇒ 内容往下流是**该有的**样子，不许补偿把它甩走；
  // 只有组头已经滚出视口上方（用户读的是它下面的内容）才补。
  if (first.px && headerTop < -2 && measured !== null && foldGrowthTrusted(growth, measured)) {
    // 补偿量取 [compensationFor] 的期望值（组体高度变化），方向与浏览器一致（web 是正序，不做取号）。
    // `wrote` 记 scrollTop 的**真实增量**：贴底/贴顶被钳住时它小于期望值，第二笔补的就是这个差。
    wrote = scrollBy(box, first.px);
  }
  report.first = Math.round(wrote);
  if (wrote && first.second) {
    const residual = anchorDrift(anchor);
    const second = compensationFor(growth, residual);
    if (second.px) {
      wrote += scrollBy(box, second.px);
    } else if (second.rollback) {
      box.scrollTop = startTop; // 越补越偏 ⇒ 回到折叠前的位置（宁可没补偿，也不留一个更远的位置）
      state.lastScrollTop = box.scrollTop;
      report.rollback = true;
    }
    report.second = Math.round(second.px);
  }
  report.residual = anchorDrift(anchor) ?? 0;
  lastFoldReport = report;
  forgetReadAnchor(); // 这次补偿已经把位置改过了：旧的阅读锚作废，下一帧重新记
  return wrote;
}

/**
 * 启动接线（`bindMessages` 调用一次）：
 * ① 关掉浏览器自带的 scroll anchoring —— 它与本模块盯的是同一件事，两条真源叠加会把
 *    「该补 600px」补成 1200px 或反向扯回（用内联样式，不占全局样式表：样式表是别的 lane 的工作面）；
 * ② `click` 捕获阶段先量 before —— 这是唯一能读到「收起前高度」的时机（默认动作一折就变了）。
 * toggle 本身由 `messages.js` 的捕获监听器收口（那里还要置 `touched` / 重算组头文案）。
 * @param {HTMLElement} box 会话消息容器
 */
export function bindReadAnchor(box) {
  if (!box) return;
  box.style.overflowAnchor = "none";
  box.addEventListener(
    "click",
    (event) => {
      const el = event.target?.closest?.("summary")?.parentElement;
      if (el && isFoldElement(el)) noteFoldBefore(el, box);
    },
    true,
  );
}
