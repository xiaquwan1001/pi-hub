// 会话时间线：右侧进度轨（全局检查点刻度）、按页加载更早历史与本地缓存、用量统计弹层。

import { $, HISTORY_PAGE_SIZE, state } from "./state.js";
import { api, showError, toast } from "./net.js";
import { patchItem } from "./messages.js";
import { isPinned } from "./compose.js";
import { endpointPath } from "./protocol-path.js";
import { t } from "./i18n.js";
import { closeModal, isModalOpen, openModal, registerModalCloser } from "./modal-focus.js";
import { observeResize } from "./platform-observe.js";
// R4 互斥（PLAN web-scroll-anchor-r1）：跳转 / prepend 恢复 / 进度轨手势期间 Restore 与折叠补偿都跳过；「↑ 最早 / ↓ 最新」行判据与 DOM 在 jump-row.js。
import { anchorGate, followGateTransition, forgetReadAnchor, withoutAnchor } from "./scroll-anchor.js";
import { bindJumpRow, refreshJumpRow, scheduleJumpRow } from "./jump-row.js";
// P3 触发闸（web-scroll-top-jitter-r1）：纯函数在 model-view.js；scroll 事件做防抖后调用。
import { shouldAutoLoadOlder } from "./model-view.js";
// 历史分页/缓存/锚点（web-scroll-top-jitter-r1）：实现迁到 history-paging.js（800 行门限），按原名转出。
import { beginHistoryLoad, historyCooldownUntil, link as linkHistoryPaging, loadOlderHistory, renderHistoryMore, renderHistoryPreservingLive } from "./history-paging.js";
export {
  captureScrollAnchor,
  clearHistoryCaches,
  loadHistoryCache,
  loadOlderHistory,
  pruneHistoryCaches,
  renderHistoryMore,
  renderHistoryPreservingLive,
  restoreScrollAnchor,
  saveHistoryCache,
} from "./history-paging.js";
// 进度轨共享状态与窗口块绘制拆到 progress-view.js（让 scroll-prepend.js 同步进度条而不成环），按原名转出。
import { drawProgress, progress, progressInvalidate, scheduleProgress } from "./progress-view.js";
export { drawProgress, progress, progressInvalidate, scheduleProgress };
import {
  fullFetchAllowed,
  historyAroundQuery,
  historyPageQuery,
  jumpDirectionAfter,
  markRatio,
  markSeekIndex,
  mergeOlderPage,
  oldestEntryId,
  oldestJumpPlan,
  progressHitTest,
  progressTickMarks,
  statsUsageRows,
  turnStatsUsageRows,
  turnUsageStats,
  usageContextWindow,
  usagePieLitCount,
} from "./model.js";

// 上行回调（打破 import 环）：上层函数由 app.js 在 boot() 前用 link() 注入，调用写法不变。
// history-paging.js 的 stale_history_cursor 降级要 openSession，由这里转发。
/** 由 app.js 装配：把上层模块的函数注入本模块（boot() 之前一定调用过）。 */
export function link(deps) {
  linkHistoryPaging(deps);
}

/** 松手后轨道保持粗的时长（ms，与安卓 `SCROLL_BAR_ACTIVE_HOLD_MS` 同值）。 */
const PROGRESS_RELEASE_HOLD_MS = 300;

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
    if (state.marksTruncated) bar.title = t("timeline.marksTruncated", { total });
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
    const data = await api(endpointPath("session-marks", { id }));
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
  state.jumpDirection = "none";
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
    // 跳到历史中段时窗口末轮也可能不完整；仅给这次加载的边界项标记，不污染缓存。
    const tail = hist?.hasNewer && state.items.findLast(it => !it.live);
    if (tail?.role === "assistant") tail.usageTruncated = true;
    renderHistoryMore();
    return true;
  } catch (err) {
    if (err.code === "unknown_entry") {
      toast(t("error.unknown_entry"));
      loadMarks(id).catch(() => {});
      return false;
    }
    showError(t("timeline.jumpFailed", { message: err.message }));
    return false;
  }
}

/**
 * 定位到指定 entryId（高级搜索命中片段跳转）：已加载 ⇒ 贴顶；未加载 ⇒ `history?around=<entryId>` 取邻域后再贴顶。
 * 返回是否真的定位到位；缺 entryId / 取邻域失败（404 unknown_entry 由 loadMarkNeighborhood 提示）返回 false。
 * @param {unknown} entryId
 * @returns {Promise<boolean>}
 */
export async function locateEntry(entryId) {
  const id = String(entryId ?? "").trim();
  if (!id || !state.sessionId) return false;
  state.pinned = false;
  state.jumpDirection = "none";
  refreshJumpRow();
  const loaded = state.items[progress.entryIndex.get(id)] ?? null;
  if (loaded) {
    scrollItemTop(loaded);
    return true;
  }
  const ok = await loadMarkNeighborhood(id);
  if (!ok) return false;
  const landed = state.items[progress.entryIndex.get(id)] ?? null;
  if (!landed) return false;
  scrollItemTop(landed);
  return true;
}

/**
 * 一键到最早：一次 `?limit=0` 拉全会话（协议零改动），保留流式 live 项后落到顶部。
 * 体积门：`oldestJumpPlan`（`FULL_MAX_ENTRIES=1200`）超门就不拉；回包 `total` 超门也不落地。
 * **绝不**写 `state.items = historyToItems(...)`（会覆盖正在流式生成的尾部项）。
 * 落地后 `historyHasMore=false`，滚到 `scrollTop=0` 让第 0 问贴顶。
 * @returns {Promise<boolean>} 是否真的落到了最早（超门/失败/切会话 ⇒ false）
 */
async function jumpToOldest() {
  const id = state.sessionId;
  if (!id || state.historyLoadingOlder) return false;
  const plan = oldestJumpPlan(state.historyTotal);
  if (plan.mode !== "full") {
    toast(t("timeline.tooLongUsePaging", { total: plan.total }));
    return false;
  }
  const load = beginHistoryLoad(id);
  try {
    const hist = await api(historyPageQuery(id, null, 0));
    if (!load.isCurrent()) return false;
    const all = Array.isArray(hist?.messages) ? hist.messages : [];
    const total = Number.isFinite(Number(hist?.total)) ? Number(hist.total) : all.length;
    // 不缩水守卫（reviewer P2）：服务端回空页/少了消息时（夹具误配、会话被压缩或分叉），
    // 不能用它把已经在手的内容整段替掉 —— 宁可维持现视图 + 告警。
    if (all.length < (state.historyRaw?.length ?? 0)) {
      toast(t("timeline.fewerThanLoaded", { got: all.length, loaded: state.historyRaw.length }));
      return false;
    }
    if (!fullFetchAllowed(total)) {
      toast(t("timeline.tooLongKeepPaging", { total }));
      return false;
    }
    state.pinned = false;
    state.jumpDirection = "none"; // 显式跳转：重置方向（同 android jumpDirection = None）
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
    refreshJumpRow();
    return true;
  } catch (err) {
    if (load.isCurrent()) showError(t("timeline.jumpOldestFailed", { message: err.message }));
    return false;
  } finally {
    load.finish();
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
  observeResize($("messages"), () => {
    // 尺寸变了：可见刻度范围要重算（刻度位置本身与像素无关，不必重量）
    progressInvalidate();
    positionProgressRail();
    scheduleProgress();
  });
  positionProgressRail();
  scheduleProgress();
}

// ---------- 用量（每轮行 + 直达条 ◔ 用量弹层，W4） ----------

/**
 * 顶栏用量饼图：按 `stats.contextUsage.percent` 的 25/50/75/100 基线点亮前 N 个扇区
 * （无 stats / 非法 / 负数 ⇒ 0 格，不亮扇区走 CSS 弱化）；扇区按 `data-seg` 固定顺序排。
 */
export function renderUsagePie(stats = state.stats) {
  const button = $("act-usage");
  if (!button) return;
  const lit = usagePieLitCount(stats?.contextUsage?.percent);
  const segs = [...button.querySelectorAll(".usage-pie-seg")]
    .sort((a, b) => Number(a.dataset.seg ?? 0) - Number(b.dataset.seg ?? 0));
  segs.forEach((seg, index) => seg.classList.toggle("lit", index < lit));
}

/** 换叶、切会话、回空态都要撤销旧请求（包括 A → B → A）并关闭旧明细。 */
export function resetUsageView() {
  state.statsRequest++;
  state.activeAssistant = null;
  state.usageDetail = null;
  state.stats = null;
  renderUsagePie(null);
  if (isModalOpen("usage-stats")) closeUsageStats();
}

/** 会话统计只更新顶栏和用量行；弹层选中的历史点位不会被后台刷新覆盖。 */
export function applyStats(stats) {
  const windowChanged = state.stats?.contextUsage?.contextWindow !== stats?.contextUsage?.contextWindow;
  state.stats = stats;
  renderUsagePie(stats);
  if (windowChanged) {
    for (const item of state.items) if (item.role === "assistant" && item.usage) patchItem(item);
  }
  if (!state.usageDetail && $("usage-stats") && !$("usage-stats").hidden) renderUsageStats();
}

/** 合计不把多次请求的上下文相加；选择单次后按该次请求的模型显示窗口。 */
function renderUsageStats() {
  const box = $("usage-stats-grid");
  box.textContent = "";
  const detail = state.usageDetail;
  let rows;
  if (detail) {
    const selected = detail.calls[Number($("usage-call").value) - 1];
    const calls = selected ? [selected] : detail.calls;
    const contextWindow = calls.length === 1 ? usageContextWindow(calls[0].model, state.models, state.session?.model, state.stats?.contextUsage?.contextWindow) : null;
    rows = turnStatsUsageRows(turnUsageStats(calls, contextWindow), !selected);
  } else {
    rows = statsUsageRows(state.stats);
  }
  if (!rows.length) {
    const empty = document.createElement("p");
    empty.className = "hint small";
    empty.textContent = state.sessionId ? t("timeline.usageEmpty") : t("timeline.usageNoSession");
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

export function openUsageStats(detail = null) {
  // 顶栏监听器也会把 click 事件传进来，只有明确给出 calls 才切到本轮。
  state.usageDetail = detail?.calls?.length ? detail : null;
  const calls = state.usageDetail?.calls ?? [];
  const title = $("usage-stats-title");
  title.textContent = !calls.length ? t("usageStats.title") : detail.partial ? t("usageStats.partial") : t("usageStats.turnTitle");
  const picker = $("usage-call");
  picker.textContent = "";
  picker.hidden = calls.length < 2;
  if (!picker.hidden) {
    picker.append(new Option(t("usageStats.allCalls", { count: calls.length }), "0"));
    calls.forEach((call, i) => {
      const label = t("usageStats.call", { index: i + 1, model: call.model || t("app.unknown") });
      picker.append(new Option(label, String(i + 1)));
    });
  }
  renderUsageStats();
  openModal("usage-stats");
}

export function closeUsageStats() {
  state.usageDetail = null;
  closeModal("usage-stats");
}

registerModalCloser("usage-stats", closeUsageStats);

/** 自动翻页防抖（ms）：等惯性/拖拽停下来再拉页，不把 DOM 手术插在滚动中途。 */
const AUTO_LOAD_DEBOUNCE_MS = 100;
let autoLoadTimer = 0;
/** 最近一次「向上滚」的 {top, prev}；向下滚立刻撤销，避免拿旧探针触发。 */
let autoLoadProbe = null;

/**
 * P3 触发闸接线（web-scroll-top-jitter-r1）：先记向上滚探针，防抖 ~100ms 后再用纯函数
 * shouldAutoLoadOlder 判（hasMore / !loading / cooldown / 向上滚 / top<=120）。
 * 程序化滚动（scrollItemTop/restoreScrollAnchor/scrollToBottom）已同步 state.lastScrollTop ⇒ top===prev ⇒ 不记探针。
 */
function queueAutoLoadOlder(top, prev) {
  if (!Number.isFinite(top) || !Number.isFinite(prev)) return;
  if (top < prev - 1) autoLoadProbe = { top, prev };
  else if (top > prev + 1) autoLoadProbe = null;
  if (!autoLoadProbe) return;
  clearTimeout(autoLoadTimer);
  autoLoadTimer = setTimeout(() => {
    autoLoadTimer = 0;
    const probe = autoLoadProbe;
    autoLoadProbe = null;
    if (!probe) return;
    const ready = shouldAutoLoadOlder({
      top: probe.top,
      prev: probe.prev,
      hasMore: state.historyHasMore,
      loading: state.historyLoadingOlder,
      now: Date.now(),
      cooldownUntil: historyCooldownUntil(),
    });
    if (ready) loadOlderHistory().catch(() => {});
  }, AUTO_LOAD_DEBOUNCE_MS);
}

/** #messages 滚动（贴底判定 / 自动翻页 / 进度轨合帧）+ 进度轨手势 + 用量弹层入口（由 app.js#wire 调用）。 */
export function bindTimeline() {
  $("messages").addEventListener("scroll", () => {
    const box = $("messages");
    // 贴底判定走 compose.isPinned（阈值 32）；F8：流式 append 让 scrollHeight 变长而 scrollTop 不动 ⇒ gap>32 不等于「用户上滑」。
    const top = box.scrollTop;
    const prev = state.lastScrollTop;
    // 复核 P2-2（安卓 `FollowGate` 口径）：「贴底」本身不是意图。旧写法 `if (isPinned(box)) pinned = true`
    // 会在**任何** scroll 事件（包括内容增长引起的被动 scroll、重画后的纠正）上、用 32px 容差重新开闸
    // ⇒ 用户距底 20px 时正因为生成而被动滚一下，就被判成「想跟最新」；这也正是「生成过程反复被拽到底部」
    // 的另一半根因。现在只有 **scrollTop 真的变大（用户主动往下滚）且贴底** 才开闸。
    // 迁移规则见 `scroll-anchor.js#followGateTransition`（纯函数，矩阵在 test/web-model.mjs）：
    // 只有「用户主动往下滚 + 真贴底」才开闸；往上滚无条件失跟；被动 scroll（top 没动）不改状态。
    state.pinned = followGateTransition({ top, prev, atBottom: isPinned(box), pinned: state.pinned });
    state.jumpDirection = jumpDirectionAfter(prev, top, state.jumpDirection);
    state.lastScrollTop = top;
    // 跳转双键按滚动方向重算（合帧，不每帧写 DOM，X18）；同帧的「收起本轮」由 run-fold 自己的 scroll 监听合帧重算
    scheduleJumpRow();
    // 窗口块只跟着 scroll 更新（合帧，不重建 DOM）
    scheduleProgress();
    // 上翻到阈值内就自动 prepend 一页更早历史（按钮仍保留；到底后 historyHasMore=false 自己停）
    queueAutoLoadOlder(top, prev);
  });
  bindScrollProgress();
  bindJumpRow();
  renderUsagePie();
  $("act-usage").addEventListener("click", openUsageStats);
  $("usage-call").addEventListener("change", renderUsageStats);
  $("usage-stats-close").addEventListener("click", closeUsageStats);
  $("usage-stats").addEventListener("click", (event) => {
    if (event.target === $("usage-stats")) closeUsageStats();
  });
  // 「加载更早」按钮与上翻触底是同一入口（都走 loadOlderHistory；分页状态由 historyHasMore 判）
  $("btn-load-history").addEventListener("click", () => loadOlderHistory());
  // 「↑ 最早」（底部常驻，唯一入口）：一次全量到会话开头
  $("btn-jump-oldest").addEventListener("click", () => jumpToOldest());
}
