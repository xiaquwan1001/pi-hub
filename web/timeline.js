// 会话时间线：右侧进度轨（全局检查点刻度）、按页加载更早历史与本地缓存、用量统计弹层。

import {
  $,
  HISTORY_CACHE_MAX,
  HISTORY_CACHE_TTL_MS,
  HISTORY_PAGE_SIZE,
  OLDER_SCROLL_THRESHOLD_PX,
  state,
  store,
  unstore,
} from "./state.js";
import { api, showError, toast } from "./net.js";
import { patchItem, renderMessages } from "./messages.js";
import { isPinned } from "./compose.js";
// R4 互斥（PLAN web-scroll-anchor-r1）：跳转 / prepend 恢复 / 进度轨手势期间，Restore 与折叠补偿都跳过（同安卓 barActive）。
import { followGateTransition } from "./scroll-anchor.js";
import { anchorGate, forgetReadAnchor, withoutAnchor } from "./scroll-anchor.js";
// 「↑ 最早 / ↓ 最新」行的显隐（jump-reach-r2）：判据纯函数在模型层，DOM 副作用与合帧在 jump-row.js。
import { refreshJumpRow, scheduleJumpRow } from "./jump-row.js";
import {
  HISTORY_CACHE_PREFIX,
  fullFetchAllowed,
  historyAroundQuery,
  historyCacheExpired,
  historyCacheKey,
  historyPageQuery,
  historyToItems,
  markRatio,
  markSeekIndex,
  markWindow,
  mergeOlderPage,
  oldestEntryId,
  oldestJumpPlan,
  progressHitTest,
  progressTickMarks,
  progressWindowMaxPx,
  statsUsageRows,
  windowBoxPx,
} from "./model.js";

// 上行回调（打破 import 环）：这些函数住在更上层的模块里，静态 import 会成环，
// 改由 app.js 在 boot() 之前用 link() 注入；模块内的调用写法与普通函数完全一致。
let openSession;

/** 由 app.js 装配：把上层模块的函数注入本模块（boot() 之前一定调用过）。 */
export function link(deps) {
  ({ openSession } = deps);
}

/** 松手后轨道保持粗的时长（ms，与安卓 `SCROLL_BAR_ACTIVE_HOLD_MS` 同值）。 */
const PROGRESS_RELEASE_HOLD_MS = 300;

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
  /** `entryId → state.items 下标`（renderMessages 时重建）：刻度/窗口块按身份查，不按像素猜。 */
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

/**
 * 把进度条贴到消息区右缘：容器 top/height = `#messages` 的实测矩形。
 * `#app` 是 `position: fixed`，天然是绝对定位的定位祖先，不用额外加 `position: relative`。
 */
function positionProgressRail() {
  const bar = $("scroll-progress");
  const box = $("messages");
  if (!bar || !box) return;
  const rect = box.getBoundingClientRect();
  const appTop = $("app").getBoundingClientRect().top;
  bar.style.top = `${Math.round(rect.top - appTop)}px`;
  bar.style.height = `${Math.round(rect.height)}px`;
  progress.barTop = rect.top;
  const track = $("scroll-progress-track");
  if (track) {
    const rail = track.getBoundingClientRect();
    progress.railTop = rail.top;
    progress.railHeight = rail.height;
  }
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

/**
 * 刻度 = 服务端会话全局检查点（`state.marks`），位置按序号均分（`markRatio`）。
 * 与已加载多少页无关，也不测任何高度：只在刻度集合/渲染项变化后重建一次（`progress.ticksRev`）。
 * 服务端 `truncated` 时给轨道一个「旧刻度缺失」的标注（不伪造缺失的刻度）。
 */
function buildProgressTicks() {
  const bar = $("scroll-progress");
  const host = $("scroll-progress-ticks");
  if (!host) return;
  const total = state.marks?.length ?? 0;
  host.textContent = "";
  const frag = document.createDocumentFragment();
  const ticks = [];
  // 刻度集合 = model.js#progressTickMarks（服务端 marks 的纯搬运，两类不同样式）
  for (const mark of progressTickMarks(state.marks)) {
    const ratio = markRatio(mark.index, total);
    // 只能落到两种 class 上：`.scroll-progress-tick` 本体是不上色的底样式，kind 写错就看不见刻度
    const kind = mark.kind === "ai" ? "ai" : "user";
    const tick = document.createElement("div");
    tick.className = `scroll-progress-tick ${kind}`;
    tick.style.top = `${(ratio * 100).toFixed(3)}%`;
    frag.append(tick);
    ticks.push({ ratio, preview: mark.preview, kind, index: mark.index, entryId: mark.entryId });
  }
  host.append(frag);
  progress.ticks = ticks;
  progress.ticksRev = progress.rev;
  if (bar) {
    bar.classList.toggle("truncated", state.marksTruncated);
    if (state.marksTruncated) bar.title = `会话过长：只标了最近 ${total} 条检查点（旧刻度缺失）`;
    else bar.removeAttribute("title");
  }
}

/** 需要时重建刻度（渲染项没变就直接复用上一次的 DOM）。 */
function refreshProgressTicks() {
  if (progress.ticksRev === progress.rev) return;
  positionProgressRail();
  buildProgressTicks();
}

/**
 * 拉服务端会话**全局**检查点（刻度的唯一真源；`GET /v1/sessions/:id/marks`）。
 * 切会话/收到新 assistant 定稿时重拉；请求在飞时只记一个 pending，落地后再补拉一次。
 * 失败（老服务端没这条路由 / 网络）⇒ 清空刻度并整条隐藏。**不许**退回用 `state.items` 自算：
 * 那只能看到懒加载范围内的一部分检查点，正是用户报的错。
 */
export async function loadMarks(id) {
  if (!id) return;
  if (state.marksLoading) {
    state.marksPending = true;
    return;
  }
  state.marksLoading = true;
  try {
    const data = await api(`/v1/sessions/${encodeURIComponent(id)}/marks`);
    if (state.sessionId !== id) return; // 切会话了：晚到的回包丢掉
    state.marks = Array.isArray(data?.marks) ? data.marks : [];
    state.marksTruncated = data?.truncated === true;
  } catch {
    if (state.sessionId !== id) return;
    state.marks = [];
    state.marksTruncated = false;
  } finally {
    state.marksLoading = false;
    if (state.sessionId === id) {
      progressInvalidate();
      if ($("scroll-progress")?.classList.contains("active")) refreshProgressTicks();
      drawProgress();
    }
    if (state.marksPending) {
      state.marksPending = false;
      loadMarks(state.sessionId).catch(() => {});
    }
  }
}

/** 常驻 3px / 激活 6px + 刻度显隐都挂在容器的 `.active` 上。 */
function setProgressActive(on) {
  const bar = $("scroll-progress");
  if (!bar) return;
  clearTimeout(progress.idleTimer);
  progress.idleTimer = 0;
  bar.classList.toggle("active", on);
  if (on) refreshProgressTicks();
  else $("scroll-progress-preview").hidden = true;
}

/** 松手/移出后回常态（拖动中不回落）。 */
function scheduleProgressIdle(delayMs = PROGRESS_RELEASE_HOLD_MS) {
  clearTimeout(progress.idleTimer);
  progress.idleTimer = setTimeout(() => {
    progress.idleTimer = 0;
    if (progress.dragging) return;
    setProgressActive(false);
  }, delayMs);
}

/** 落在手指附近的轮首只用来填预览气泡（≤40 字），**不参与落点**。 */
function updateProgressPreview(clientY) {
  const preview = $("scroll-progress-preview");
  if (!preview) return;
  if (!progress.ticks.length || progress.railHeight <= 0) {
    preview.hidden = true;
    return;
  }
  const p = Math.min(1, Math.max(0, (clientY - progress.railTop) / progress.railHeight));
  let best = null;
  for (const tick of progress.ticks) {
    if (!best || Math.abs(tick.ratio - p) < Math.abs(best.ratio - p)) best = tick;
  }
  preview.textContent = best?.preview ?? "";
  preview.style.top = `${Math.round(clientY - progress.barTop)}px`;
  preview.hidden = !preview.textContent;
}

/** 跳转请求合流：拖动时每帧都会来一个序号，正在拉页就先记住最后一个（避免请求风暴）。 */
const markJump = { busy: false, pending: -1 };

/**
 * 手指/鼠标 y → 刻度序号 → 跳到该检查点。**p 只决定序号**（`markSeekIndex`），
 * 不吸附到像素位置、不做线性滚动（PLAN r5 §0.1）。手势 = 显式跳转 ⇒ 关跟随闸。
 */
function progressSeek(clientY) {
  const marks = state.marks ?? [];
  if (!marks.length || !(progress.railHeight > 0)) return;
  const p = (clientY - progress.railTop) / progress.railHeight;
  const k = markSeekIndex(p, marks.length);
  state.pinned = false;
  drawProgress();
  updateProgressPreview(clientY);
  seekMark(k);
}

/** 发起一次跳转；上一次的 `around` 还在飞就先记下序号，落地后再跳。 */
function seekMark(index) {
  const marks = state.marks ?? [];
  if (index < 0 || index >= marks.length) return;
  if (markJump.busy) {
    markJump.pending = index;
    return;
  }
  jumpToMark(index);
}

/**
 * 跳到第 k 条检查点（PLAN r5 §0.1 / P2）：
 * ① `entryId` 已在已加载条目里 ⇒ 上边缘贴视口顶；
 * ② 刻度 0（= 会话最开头）且未加载 ⇒ 走一次 `jumpToOldest()`（全量，一次到最早）；
 * ③ 中间刻度未加载 ⇒ `history?around=<entryId>` 取回该条邻域，重建列表（保留 live 尾部）后再滚过去 ——
 *    「拖到没加载的检查点」必须能触发懒加载，不许点了没反应。
 * 刻度 0 **不能**用 `around`：那页只是邻域，整段替换 `historyRaw` 会丢掉中间段、
 * 而且回包 `hasOlder=false` 把「加载更早」一起隐藏（孤岛，DRAFT history-reach-r1 §2.2 实测）。
 * **必须**关掉 `state.pinned`：否则紧跟的 block/turnEnd 事件会把视图拽回底部。
 */
async function jumpToMark(index) {
  const mark = (state.marks ?? [])[index];
  if (!mark) return;
  state.pinned = false;
  $("btn-jump").hidden = isPinned($("messages"));
  refreshJumpRow();
  const loaded = state.items[progress.entryIndex.get(mark.entryId)] ?? null;
  if (loaded) {
    scrollItemTop(loaded);
    return;
  }
  markJump.busy = true;
  try {
    // 刻度 0 = `markSeekIndex(p, n) === 0` 那一档 = 会话最开头：一次「到最早」，**不**走 around
    // （那一页只是目标邻域，整段替换 `historyRaw` 会丢掉中间段，回包 `hasOlder=false` 还把
    //  「加载更早」一起隐藏 —— DRAFT history-reach-r1 §2.2 的孤岛实测）。
    if (index === 0) {
      await jumpToOldest();
      return;
    }
    const ok = await loadMarkNeighborhood(mark.entryId);
    if (!ok) return;
    const landed = state.items[progress.entryIndex.get(mark.entryId)] ?? null;
    if (landed) scrollItemTop(landed);
  } finally {
    markJump.busy = false;
    const next = markJump.pending;
    markJump.pending = -1;
    if (next >= 0 && next !== index) jumpToMark(next);
  }
}

/**
 * 取回某检查点附近的一页历史（`history?around=<entryId>`），用回包重建列表并保留 live 尾部。
 * `404 unknown_entry` ⇒ 提示「该检查点已不存在」并重拉 marks（会话被压缩/分叉后会发生）。
 * 这一页是**目标邻域**（可能不在会话尾部），所以不写本地历史缓存。
 */
async function loadMarkNeighborhood(entryId) {
  const id = state.sessionId;
  if (!id) return false;
  try {
    const hist = await api(historyAroundQuery(id, entryId, HISTORY_PAGE_SIZE));
    if (state.sessionId !== id) return false; // 期间切了会话
    const page = hist?.messages ?? [];
    state.historyRaw = page;
    state.historyTotal = Number.isFinite(Number(hist?.total)) ? Number(hist.total) : page.length;
    state.historyNextBefore = hist?.nextBefore ?? oldestEntryId(page);
    state.historyHasMore = hist?.hasOlder ?? page.length < state.historyTotal;
    renderHistoryPreservingLive({ keepScroll: true });
    renderHistoryMore();
    return true;
  } catch (err) {
    if (err.code === "unknown_entry") {
      toast("该检查点已不存在");
      loadMarks(id).catch(() => {});
      return false;
    }
    showError(`跳转失败：${err.message}`);
    return false;
  }
}

/**
 * 一键到最早：一次 `?limit=0` 拉全会话（老服务端已支持、协议零改动），保留流式 live 项后落到顶部。
 *
 * 体积门：`oldestJumpPlan(state.historyTotal)` 先判（`FULL_MAX_ENTRIES = 1200` 条），超门就**不拉**、
 * 提示改用「加载更早」分页；回包里若 `total` 超门也不落地（不赌浏览器内存，DRAFT §3.3）。
 * **绝不**写 `state.items = historyToItems(...)`：那会覆盖掉正在流式生成的尾部项（DRAFT §5 末条）。
 * 落地后 `historyHasMore=false`（全量已在手），滚到 `scrollTop=0` 让第 0 问贴顶。
 *
 * @returns {Promise<boolean>} 是否真的落到了最早（超门/失败/切会话 ⇒ false）
 */
async function jumpToOldest() {
  const id = state.sessionId;
  if (!id || state.historyLoadingOlder) return false;
  const plan = oldestJumpPlan(state.historyTotal);
  if (plan.mode !== "full") {
    toast(`会话太长（${plan.total} 条），用「加载更早」分页翻到最早`);
    return false;
  }
  state.historyLoadingOlder = true;
  renderHistoryMore();
  try {
    const hist = await api(historyPageQuery(id, null, 0));
    if (state.sessionId !== id) return false; // 期间切了会话：晚到的全量丢掉
    const all = Array.isArray(hist?.messages) ? hist.messages : [];
    const total = Number.isFinite(Number(hist?.total)) ? Number(hist.total) : all.length;
    // 不缩水守卫（reviewer P2）：服务端回空页/少了消息时（夹具误配、会话被压缩或分叉），
    // 不能用它把已经在手的内容整段替掉 —— 宁可维持现视图 + 告警。
    if (all.length < (state.historyRaw?.length ?? 0)) {
      toast(`服务端返回的条数少于已载入（${all.length} < ${state.historyRaw.length}），保留当前视图`);
      return false;
    }
    if (!fullFetchAllowed(total)) {
      toast(`会话太长（${total} 条），保留分页加载`);
      return false;
    }
    state.pinned = false;
    state.historyRaw = all;
    state.historyTotal = Math.max(total, all.length);
    state.historyNextBefore = hist?.nextBefore ?? oldestEntryId(all);
    state.historyHasMore = false; // 全量已在手：不再显示「加载更早」
    renderHistoryPreservingLive({ keepScroll: true });
    const box = $("messages");
    if (box) {
      withoutAnchor(() => {
        box.scrollTop = 0;
        state.lastScrollTop = box.scrollTop;
        forgetReadAnchor();
      });
    }
    $("btn-jump").hidden = false;
    return true;
  } catch (err) {
    showError(`跳到最早失败：${err.message}`);
    return false;
  } finally {
    state.historyLoadingOlder = false;
    renderHistoryMore();
  }
}

/**
 * 跳转落点唯一语义：目标条目**上边缘贴视口顶部**，跳完不做二次纠偏（避免来回抖）。
 * `rect` 是缩放后的视口 px（`.messages` 有 zoom 档位），`scrollTop` 是本地下 px ⇒ 除以 scale。
 */
function scrollItemTop(item) {
  const box = $("messages");
  if (!box || !item?.el) return;
  const boxRect = box.getBoundingClientRect();
  const scale = box.clientHeight > 0 && boxRect.height > 0 ? boxRect.height / box.clientHeight : 1;
  const delta = (item.el.getBoundingClientRect().top - boxRect.top) / scale;
  withoutAnchor(() => { // R4：显式跳转期间 R1 的 Restore 不许抢跑（同安卓 jumping）
    if (Math.abs(delta) > 0.5) box.scrollTop += delta;
    state.lastScrollTop = box.scrollTop;
    forgetReadAnchor();
  });
}

/** 渲染项变了 / 尺寸变了：刻度失效，位置重贴一次。 */
export function progressRemeasure() {
  progressInvalidate();
  positionProgressRail();
  scheduleProgress();
}

/**
 * 进度条手势接线：只在右缘 18px 内起手才接管（容器本身就是那条透明命中区），
 * 单击与拖动走同一套线性映射（手指在哪，内容就到哪），拖动合帧到 requestAnimationFrame。
 */
export function bindScrollProgress() {
  const bar = $("scroll-progress");
  const track = $("scroll-progress-track");
  if (!bar || !track) return;
  const mine = (event) => progress.dragging && event.pointerId === progress.pointerId;
  bar.addEventListener("pointerdown", (event) => {
    if (event.button) return; // 只认主键 / 单指
    if (!progressHitTest(event.clientX, bar.getBoundingClientRect().right)) return; // 命中区外不接管
    positionProgressRail();
    if (!(progress.railHeight > 0)) return;
    event.preventDefault();
    progress.pointerId = event.pointerId;
    progress.dragging = true;
    anchorGate.dragging = true; // R4：拖动进度轨期间不写滚动（S5）
    progress.pendingY = event.clientY;
    // 捕获指针：手指/鼠标滑出 18px 后仍由这条轨道接管（拿不到捕获也不影响拖动本身）
    try {
      bar.setPointerCapture?.(event.pointerId);
    } catch {
      /* 合成事件/已被释放的 pointerId：忽略 */
    }
    setProgressActive(true);
    progressSeek(event.clientY);
  });
  bar.addEventListener("pointermove", (event) => {
    if (!mine(event)) return;
    event.preventDefault();
    progress.pendingY = event.clientY;
    if (progress.seekFrame) return;
    progress.seekFrame = requestAnimationFrame(() => {
      progress.seekFrame = 0;
      if (progress.dragging) progressSeek(progress.pendingY);
    });
  });
  const endDrag = (event) => {
    if (!mine(event)) return;
    progress.dragging = false;
    anchorGate.dragging = false;
    progress.pointerId = -1;
    try {
      if (bar.hasPointerCapture?.(event.pointerId)) bar.releasePointerCapture(event.pointerId);
    } catch {
      /* 同上 */
    }
    scheduleProgressIdle(PROGRESS_RELEASE_HOLD_MS);
  };
  bar.addEventListener("pointerup", endDrag);
  bar.addEventListener("pointercancel", endDrag);
  // 鼠标悬停也显刻度（触屏没有 hover，靠按下）
  bar.addEventListener("pointerenter", (event) => {
    if (event.pointerType === "touch") return;
    positionProgressRail();
    setProgressActive(true);
  });
  bar.addEventListener("pointerleave", () => {
    if (!progress.dragging) scheduleProgressIdle(120);
  });
  // 消息区尺寸变了（窗口缩放 / 输入框长高 / 字号档位）：轨道重贴 + 窗口块重画
  if ("ResizeObserver" in window) {
    new ResizeObserver(() => {
      // 尺寸变了：可见刻度范围要重算（刻度位置本身与像素无关，不必重量）
      progressInvalidate();
      positionProgressRail();
      scheduleProgress();
    }).observe($("messages"));
  }
  positionProgressRail();
  scheduleProgress();
}

// ---------- 用量（每轮行 + 直达条 ◔ 用量弹层，W4） ----------

/**
 * 会话级 `stats` 落地：缓存到 `state.stats` 并重画每轮用量行（上下文占比需要窗口）。
 * 不再有常驻用量条：统计只在「每轮末尾」与「直达条 ◔ 用量」两处出现。
 */
export function applyStats(stats) {
  state.stats = stats;
  for (const item of state.items) if (item.role === "assistant" && item.usage) patchItem(item);
  if ($("usage-stats") && !$("usage-stats").hidden) renderUsageStats();
}

/** 弹层内容：`state.stats` 的每个字段一行（缺失的不显示，不编数字）。 */
function renderUsageStats() {
  const box = $("usage-stats-grid");
  box.textContent = "";
  const rows = statsUsageRows(state.stats);
  if (!rows.length) {
    const empty = document.createElement("p");
    empty.className = "hint small";
    empty.textContent = state.sessionId ? "还没有用量数据（先发一条消息，或等本轮结束）" : "先打开一个会话";
    box.append(empty);
    return;
  }
  for (const [label, value] of rows) {
    const row = document.createElement("div");
    row.className = "usage-stat";
    const key = document.createElement("span");
    key.className = "usage-stat-label";
    key.textContent = label;
    const val = document.createElement("span");
    val.className = "usage-stat-value";
    val.textContent = value;
    row.append(key, val);
    box.append(row);
  }
}

export function openUsageStats() {
  renderUsageStats();
  $("usage-stats").hidden = false;
}

export function closeUsageStats() {
  $("usage-stats").hidden = true;
}

// ---------- 历史分页 / 本地缓存（X5） ----------

export function loadHistoryCache(id) {
  try {
    const raw = store(historyCacheKey(id));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.messages)) return [];
    if (historyCacheExpired(parsed.at, Date.now(), HISTORY_CACHE_TTL_MS)) {
      unstore(historyCacheKey(id));
      return [];
    }
    return parsed.messages;
  } catch {
    return [];
  }
}

export function saveHistoryCache(id, messages) {
  if (!id || !Array.isArray(messages) || !messages.length) return;
  try {
    // 只留尾部（最新）HISTORY_CACHE_MAX 条：往上翻过很多页也不至于把 localStorage 写爆。
    store(historyCacheKey(id), JSON.stringify({ at: Date.now(), messages: messages.slice(-HISTORY_CACHE_MAX) }));
  } catch {
    // 配额满/隐私模式：缓存是增强，不阻塞主流程
  }
}

export function clearHistoryCaches() {
  let removed = 0;
  try {
    const keys = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key && key.startsWith(HISTORY_CACHE_PREFIX)) keys.push(key);
    }
    for (const key of keys) {
      localStorage.removeItem(key);
      removed += 1;
    }
  } catch {
    // 隐私模式：没得清
  }
  return removed;
}

/** 「加载更早」：按最旧一条的 entryId 拉上一页，prepend 后锚定当前阅读位置。 */
export async function loadOlderHistory() {
  const id = state.sessionId;
  if (!id || state.historyLoadingOlder || !state.historyHasMore) return;
  state.historyLoadingOlder = true;
  renderHistoryMore();
  // 先记锚点再改 DOM：prepend 后把视口顶部那条消息贴回原位置。
  const anchor = captureScrollAnchor();
  try {
    const before = state.historyNextBefore || oldestEntryId(state.historyRaw);
    const hist = before
      ? await api(historyPageQuery(id, before, HISTORY_PAGE_SIZE))
      : await api(historyPageQuery(id, null, 0)); // 老消息没 entryId：退回全量，诚实降级
    const older = hist?.messages ?? [];
    state.historyRaw = before ? mergeOlderPage(older, state.historyRaw) : older;
    state.historyTotal = Number.isFinite(Number(hist?.total)) ? Number(hist.total) : state.historyRaw.length;
    state.historyNextBefore = hist?.nextBefore ?? oldestEntryId(state.historyRaw);
    state.historyHasMore = state.historyRaw.length < state.historyTotal;
    // R4：prepend 的落点由 restoreScrollAnchor 独家负责，期间 R1/R3 都跳过（别再补第二次）
    withoutAnchor(() => {
      renderHistoryPreservingLive({ keepScroll: true });
      restoreScrollAnchor(anchor);
    });
    saveHistoryCache(id, state.historyRaw);
  } catch (err) {
    if (err.code === "stale_history_cursor") {
      // 会话被压缩/分叉后游标失效：清空重拉最新一页（不装作「没有更早」）。
      toast("历史游标已失效，正在重新加载");
      unstore(historyCacheKey(id));
      state.historyRaw = [];
      state.historyNextBefore = null;
      await openSession(id);
      return;
    }
    showError(`加载更早失败：${err.message}`);
  } finally {
    state.historyLoadingOlder = false;
    renderHistoryMore();
  }
}

/** 重画历史但保留流式/live 追加项（用户上翻时可能在生成），并可用 keepScroll 保住阅读位置。 */
export function renderHistoryPreservingLive({ keepScroll = false } = {}) {
  const live = state.items.filter((it) => it.live);
  state.items = historyToItems(state.historyRaw).concat(live);
  renderMessages({ keepScroll });
}

/**
 * 「加载更早」行与「⤒ 最早」入口的可见性 + 文案，全部由 `historyRaw/historyTotal/historyHasMore` 决定。
 * 两个按钮各自的判据不同（DRAFT §2.2 第 4 条：隐藏状态与文案曾经不同步）：
 * - 「加载更早」只在 `historyHasMore` 时出现（没有更早可拉了就不给按钮，文案也不会再写「（60/400）」）；
 * - 「加载更早」只在 `historyHasMore` 时出现（没有更早可拉了就不给按钮，文案也不会再写「（60/400）」）；
 * - 「↑ 最早」不再由这一行判：显隐走 `jumpOldestVisibility`（全量在手但还滚在正文里也要显示）。
 */
export function renderHistoryMore() {
  const wrap = $("history-more");
  if (!wrap) return;
  const loaded = state.historyRaw.length;
  const more = Boolean(state.sessionId) && state.historyHasMore && loaded > 0;
  const oldest = Boolean(state.sessionId) && state.historyTotal > loaded;
  wrap.hidden = !more && !oldest;
  const btn = $("btn-load-history");
  if (btn) {
    btn.hidden = !more;
    btn.disabled = state.historyLoadingOlder;
    btn.textContent = state.historyLoadingOlder ? "加载中…" : `加载更早（${loaded}/${state.historyTotal}）`;
  }
  // 「↑ 最早」只有一个入口：底部「↑ 最早」，显隐判据是 `jumpOldestVisibility`（纯函数，见模型层）：
  // 还有更早 ⇒ 显示；全量已在手但还滚在正文里 ⇒ **仍显示**；贴顶才隐藏（2026-12-13 用户报「点一次就消失」）。
  // 「加载更早」行与它各自判据，不互相同步。
  refreshJumpRow();
}

/**
 * 记「视口顶部第一条消息」的锚：`{entryId, index, offsetPx}`（offsetPx = 它距滚动容器顶的距离，本地 px）。
 *
 * **不能存 DOM 元素**：`renderMessages` 会把整棵子树换掉，旧元素脱离文档后 rect 全 0，
 * 恢复时算出的 drift 是负数 ⇒ 视野上移进刚 prepend 的旧内容（AUDIT W5/S1，用户报的「焦点跳变」）。
 * 身份用 `entryId`（`blocksToItems` 带进 item），老消息没有 id 时退回下标。
 */
export function captureScrollAnchor() {
  const box = $("messages");
  if (!box) return null;
  const boxRect = box.getBoundingClientRect();
  const scale = box.clientHeight > 0 && boxRect.height > 0 ? boxRect.height / box.clientHeight : 1;
  const top = boxRect.top;
  const index = state.items.findIndex((item) => item.el && item.el.getBoundingClientRect().bottom > top + 1);
  if (index < 0) return null;
  const item = state.items[index];
  return {
    entryId: item.entryId ?? null,
    index,
    offsetPx: (item.el.getBoundingClientRect().top - top) / scale,
  };
}

/**
 * 重画后按**新**元素恢复锚点：先按 `entryId` 认身份，认不到（该条没有 id）才退回按旧下标取新 item。
 * 内容真的被换掉了（压缩/分叉/整页替换）就不猜 scrollTop —— 只记一条审计日志，绝不硬补。
 */
export function restoreScrollAnchor(anchor) {
  if (!anchor) return;
  const box = $("messages");
  if (!box) return;
  let item = anchor.entryId ? state.items.find((it) => it.entryId === anchor.entryId) : null;
  if (!item) item = state.items[anchor.index] ?? null;
  if (!item?.el) {
    console.warn("[pi-hub] prepend 锚点丢失（entryId/下标都没命中），跳过滚动恢复", anchor);
    return;
  }
  const boxRect = box.getBoundingClientRect();
  const scale = box.clientHeight > 0 && boxRect.height > 0 ? boxRect.height / box.clientHeight : 1;
  const drift = (item.el.getBoundingClientRect().top - boxRect.top) / scale - anchor.offsetPx;
  if (Math.abs(drift) > 0.5) box.scrollTop += drift;
  state.lastScrollTop = box.scrollTop; // 同步：否则紧随的 scroll 事件会把这次纠正读成「用户上滑」
}

/** #messages 滚动（贴底判定 / 自动翻页 / 进度轨合帧）+ 进度轨手势 + 用量弹层入口（由 app.js#wire 调用）。 */
export function bindTimeline() {
  $("messages").addEventListener("scroll", () => {
    const box = $("messages");
    // 贴底判定走 compose.isPinned（阈值 32，可 node 单测）。
    // F8 修复（W-VERIFY）：流式 append 会让 scrollHeight 变长而 scrollTop 不动，
    // 此刻 gap>32 不等于「用户上滑」——只有 scrollTop 真的变小才失跟，否则保持原状态。
    const top = box.scrollTop;
    const prev = state.lastScrollTop;
    // 复核 P2-2（安卓 `FollowGate` 口径）：「贴底」本身不是意图。旧写法 `if (isPinned(box)) pinned = true`
    // 会在**任何** scroll 事件（包括内容增长引起的被动 scroll、重画后的纠正）上、用 32px 容差重新开闸
    // ⇒ 用户距底 20px 时正因为生成而被动滚一下，就被判成「想跟最新」；这也正是「生成过程反复被拽到底部」
    // 的另一半根因。现在只有 **scrollTop 真的变大（用户主动往下滚）且贴底** 才开闸。
    // 迁移规则见 `scroll-anchor.js#followGateTransition`（纯函数，矩阵在 test/web-model.mjs）：
    // 只有「用户主动往下滚 + 真贴底」才开闸；往上滚无条件失跟；被动 scroll（top 没动）不改状态。
    state.pinned = followGateTransition({ top, prev, atBottom: isPinned(box), pinned: state.pinned });
    state.lastScrollTop = top;
    $("btn-jump").hidden = state.pinned;
    // 「↑ 最早」的显隐跟着滚动位置重算（合帧，不每帧写 DOM）：全量在手后滚下去也要回来
    scheduleJumpRow();
    // 窗口块只跟着 scroll 更新（合帧，不重建 DOM）
    scheduleProgress();
    // 上翻到阈值内就自动 prepend 一页更早历史（按钮仍保留；到底后 historyHasMore=false 自己停）
    if (top < OLDER_SCROLL_THRESHOLD_PX && state.historyHasMore && !state.historyLoadingOlder) {
      loadOlderHistory().catch(() => {});
    }
  });
  bindScrollProgress();
  $("act-usage").addEventListener("click", openUsageStats);
  // 用量弹层（◔）的两个关法：右上角叉 / 点背板（Escape 由全局 keydown 统一处理）
  $("usage-stats-close").addEventListener("click", closeUsageStats);
  $("usage-stats").addEventListener("click", (event) => {
    if (event.target === $("usage-stats")) closeUsageStats();
  });
  // 「加载更早」按钮与上翻触底是同一入口（都走 loadOlderHistory；分页状态由 historyHasMore 判）
  $("btn-load-history").addEventListener("click", () => loadOlderHistory());
  // 「↑ 最早」（底部常驻，唯一入口）：一次全量到会话开头
  $("btn-jump-oldest").addEventListener("click", () => jumpToOldest());
}
