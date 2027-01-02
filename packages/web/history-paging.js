// 历史分页 / 本地缓存 / 滚动锚（X5；web-scroll-top-jitter-r1 从 timeline.js 迁出，避免 800 行门限；
// timeline.js 按原名 import + re-export，其他模块与单测零改动）。
// 口径（PLAN web-scroll-top-jitter-r1）：P1 锚点改在 await 返回后 / DOM 变更前采集，恢复按 entryId → key → 对象引用
// 解析且不再用旧下标猜；P2 增量 prepend 走 scroll-prepend.js（整段替换仅留给 jumpToOldest / 回滚 / 重连 / 无游标降级）。
"use strict";

import { $, HISTORY_CACHE_MAX, HISTORY_PAGE_SIZE, state, store, unstore } from "./state.js";
import { SETTINGS_STORE_KEYS, historyCachePolicy } from "./model-settings.js";
import { api, showError, toast } from "./net.js";
import { t } from "./i18n.js";
import { withoutAnchor } from "./scroll-anchor.js";
import { refreshJumpRow } from "./jump-row.js";
import { renderMessages } from "./messages.js";
import { prependHistoryItems } from "./scroll-prepend.js";
import { AUTO_LOAD_COOLDOWN_MS } from "./model-view.js";
import {
  HISTORY_CACHE_PREFIX,
  historyCacheExpired,
  historyCacheKey,
  historyPageQuery,
  historyToItems,
  mergeOlderPage,
  oldestEntryId,
} from "./model.js";

// 上行回调（打破 import 环）：上层函数由 app.js 在 boot() 前用 link() 注入（timeline.link 转发过来）。
let openSession;

/** 由 app.js 装配：把上层模块的函数注入本模块（boot() 之前一定调用过）。 */
export function link(deps) {
  ({ openSession } = deps);
}

/** 自动翻页冷却截止时刻（epoch ms）：loadOlderHistory 的 finally 写，timeline 的触发闸读。 */
let historyLoadCooldownUntil = 0;

/** 当前自动翻页冷却截止时刻（ms）。 */
export function historyCooldownUntil() {
  return historyLoadCooldownUntil;
}

/** 当前设置面策略（开关 + 保留期）；读/写/清理都必须在动作发生时现取，迟到响应不能沿用旧策略。 */
function currentHistoryCachePolicy() {
  return historyCachePolicy(store(SETTINGS_STORE_KEYS.cacheEnabled), store(SETTINGS_STORE_KEYS.cacheRetentionDays));
}

export function loadHistoryCache(id) {
  const policy = currentHistoryCachePolicy();
  if (!policy.enabled) {
    // 关闭或 0 天（不保留）：残留旧缓存也不读，并立即清掉，避免界面统计/下次误用。
    clearHistoryCaches();
    return [];
  }
  const key = historyCacheKey(id);
  try {
    const raw = store(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.messages)) { unstore(key); return []; }
    if (historyCacheExpired(parsed.at, Date.now(), policy.ttlMs)) {
      unstore(key);
      return [];
    }
    return parsed.messages;
  } catch {
    unstore(key);
    return [];
  }
}

export function saveHistoryCache(id, messages) {
  if (!id || !Array.isArray(messages) || !messages.length) return;
  // 响应晚到时按当前设置判断：请求发出后才关闭/选 0 天，也不得回填持久缓存。
  if (!currentHistoryCachePolicy().enabled) return;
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

/**
 * 按当前设置收敛历史缓存：关闭或 0 天 ⇒ 清空全部；否则只清过期/损坏条目。
 * 设置面切换缓存开关/保留天数后立即调用，让存储与界面选择一致。
 */
export function pruneHistoryCaches() {
  const policy = currentHistoryCachePolicy();
  if (!policy.enabled) return clearHistoryCaches();
  let removed = 0;
  try {
    const keys = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key && key.startsWith(HISTORY_CACHE_PREFIX)) keys.push(key);
    }
    const now = Date.now();
    for (const key of keys) {
      let expired = false;
      try {
        const parsed = JSON.parse(localStorage.getItem(key) || "");
        expired = !parsed || !Array.isArray(parsed.messages) || historyCacheExpired(parsed.at, now, policy.ttlMs);
      } catch {
        expired = true;
      }
      if (!expired) continue;
      localStorage.removeItem(key);
      removed += 1;
    }
  } catch {
    // 隐私模式：没得清
  }
  return removed;
}

// 上翻和「跳最早」共用一把锁。切会话会重置锁；A → B → A 后还要区分两次 A 的请求。
let historyLoadSeq = 0;
export function beginHistoryLoad(id) {
  const seq = ++historyLoadSeq;
  state.historyLoadingOlder = true;
  renderHistoryMore();
  const isCurrent = () => state.sessionId === id && state.historyLoadingOlder && seq === historyLoadSeq;
  return {
    isCurrent,
    finish({ cooldown = false } = {}) {
      if (!isCurrent()) return;
      state.historyLoadingOlder = false;
      if (cooldown) historyLoadCooldownUntil = Date.now() + AUTO_LOAD_COOLDOWN_MS;
      renderHistoryMore();
    },
  };
}

/** 「加载更早」：按最旧一条的 entryId 拉上一页，增量 prepend 后锚定当前阅读位置。 */
export async function loadOlderHistory() {
  const id = state.sessionId;
  if (!id || state.historyLoadingOlder || !state.historyHasMore) return;
  const load = beginHistoryLoad(id);
  try {
    const before = state.historyNextBefore || oldestEntryId(state.historyRaw);
    const hist = before
      ? await api(historyPageQuery(id, before, HISTORY_PAGE_SIZE))
      : await api(historyPageQuery(id, null, 0)); // 老消息没 entryId：退回全量，诚实降级
    if (!load.isCurrent()) return;
    // P1（R-A）：锚点必须在 await 返回后、DOM 变更前一刻采 —— 网络等待期间用户继续上滑的落点才算数。
    const anchor = captureScrollAnchor();
    const older = hist?.messages ?? [];
    const prevRaw = Array.isArray(state.historyRaw) ? state.historyRaw : [];
    const merged = before ? mergeOlderPage(older, prevRaw) : older;
    // P2-1：只 prepend 去重后新增的前缀（页边界重叠时勿把已在 historyRaw 的条目重复插入 DOM）
    const added = before ? merged.slice(0, Math.max(0, merged.length - prevRaw.length)) : older;
    state.historyRaw = merged;
    state.historyTotal = Number.isFinite(Number(hist?.total)) ? Number(hist.total) : state.historyRaw.length;
    state.historyNextBefore = hist?.nextBefore ?? oldestEntryId(state.historyRaw);
    state.historyHasMore = state.historyRaw.length < state.historyTotal;
    // R4：prepend 的落点由 restoreScrollAnchor 独家负责，期间 R1/R3 都跳过（别再补第二次）
    withoutAnchor(() => {
      if (before) prependHistoryItems({ box: $("messages"), older: added });
      else renderHistoryPreservingLive({ keepScroll: true });
      restoreScrollAnchor(anchor);
    });
    saveHistoryCache(id, state.historyRaw);
  } catch (err) {
    if (!load.isCurrent()) return;
    if (err.code === "stale_history_cursor") {
      // 会话被压缩/分叉后游标失效：清空重拉最新一页（不装作「没有更早」）。
      toast(t("error.stale_history_cursor"));
      unstore(historyCacheKey(id));
      state.historyRaw = [];
      state.historyNextBefore = null;
      await openSession(id);
      return;
    }
    showError(t("timeline.loadOlderFailed", { message: err.message }));
  } finally {
    load.finish({ cooldown: true });
  }
}

/**
 * 历史已落下的消息 / live 追加项的身份签名（去重兜底用）：正文 + 思考 + 工具 id。
 * 只在 live 项没有消息级 key/entryId（老服务端）时才拿来认领「这条历史里已经有了」。
 */
function itemContentSig(item) {
  const blocks = Array.isArray(item?.blocks) ? item.blocks : [];
  const text = blocks.filter((b) => b?.kind === "text").map((b) => String(b.text ?? "")).join("\n");
  const thinking = blocks.filter((b) => b?.kind === "thinking").map((b) => String(b.text ?? "")).join("\n");
  const toolIds = blocks.filter((b) => b?.kind === "toolCall").map((b) => b?.tool?.id ?? "").filter(Boolean).sort();
  return `${item?.role ?? ""}\u0000${text.trim()}\u0000${thinking.trim()}\u0000${toolIds.join(",")}`;
}

/**
 * live 项里挑出「历史已经覆盖」的冗余项（历史重拉幂等）：
 * - 消息级 key 相同（`L<turn>:<msg>`）或 entryId 相同 ⇒ 历史那份是权威，live 副本丢弃；
 * - live user 气泡还没补 entryId ⇒ 按文本出现次数对账（与回放 `user_message` 同口径）；
 * - 老服务端缺三元组（无 key）的 live assistant 项 ⇒ 同内容签名（正文+思考+工具 id）认领；
 * - 同一 key 的多个 live 项只留第一个。
 * 否则重连 gap 重拉历史 / 跳检查点重画时，同一条已落盘的汇报会同时以「历史项 + live 项」出现两遍。
 * @param {Array<any>} liveItems `state.items` 里的 live 项
 * @param {Array<any>} historyItems 本次重画用的历史项
 * @returns {Array<any>}
 */
export function dropLiveCoveredByHistory(liveItems, historyItems) {
  const historyKeys = new Set();
  const historyEntryIds = new Set();
  const historyUserTexts = new Map();
  const historySigs = new Map();
  for (const it of historyItems ?? []) {
    if (!it) continue;
    if (it.key) historyKeys.add(it.key);
    if (it.entryId) historyEntryIds.add(it.entryId);
    if (it.role === "user" && it.messageType !== "custom_message") {
      const text = String(it.text ?? "").trim();
      historyUserTexts.set(text, (historyUserTexts.get(text) ?? 0) + 1);
    }
    if (it.role === "assistant") {
      const sig = itemContentSig(it);
      if (sig !== "assistant\u0000\u0000\u0000") historySigs.set(sig, (historySigs.get(sig) ?? 0) + 1);
    }
  }
  const kept = [];
  const seenLiveKeys = new Set();
  for (const it of liveItems ?? []) {
    if (!it) continue;
    if (it.key) {
      if (historyKeys.has(it.key) || seenLiveKeys.has(it.key)) continue;
    }
    if (it.entryId && historyEntryIds.has(it.entryId)) continue;
    if (it.role === "user" && !it.entryId && it.messageType !== "custom_message") {
      const text = String(it.text ?? "").trim();
      const left = historyUserTexts.get(text) ?? 0;
      if (left > 0) {
        historyUserTexts.set(text, left - 1);
        continue;
      }
    }
    if (!it.key && it.role === "assistant") {
      const sig = itemContentSig(it);
      const left = historySigs.get(sig) ?? 0;
      if (left > 0) {
        historySigs.set(sig, left - 1);
        continue;
      }
    }
    if (it.key) seenLiveKeys.add(it.key);
    kept.push(it);
  }
  return kept;
}

/** 重画历史但保留流式/live 追加项（用户上翻时可能在生成），并可用 keepScroll 保住阅读位置；`keepLive=false`：回滚刷新时连 live 旧项一并丢弃。 */
export function renderHistoryPreservingLive({ keepScroll = false, keepLive = true } = {}) {
  const historyItems = historyToItems(state.historyRaw);
  const liveItems = keepLive ? state.items.filter((it) => it.live) : [];
  state.items = historyItems.concat(dropLiveCoveredByHistory(liveItems, historyItems));
  renderMessages({ keepScroll });
}

/**
 * 「加载更早」行与「↑ 最早」入口的可见性与文案：由 `historyRaw/historyTotal/historyHasMore` 决定
 * （DRAFT §2.2 第 4 条：两键判据不同，隐藏状态与文案曾经不同步）。
 * - 「加载更早」只在 `historyHasMore` 时出现（文案带 loaded/total）；
 * - 「↑ 最早」不由本行判：显隐走 `jumpOldestVisibility`（全量在手但还滚在正文里也要显示）。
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
    btn.textContent = state.historyLoadingOlder ? t("common.loading") : t("timeline.loadOlderCount", { loaded, total: state.historyTotal });
  }
  // 「↑ 最早」只有一个入口，显隐判据是 `jumpOldestVisibility`（纯函数，见模型层）：
  // 还有更早 / 全量在手但还滚在正文里都显示，贴顶才隐藏（2026-12-13 用户报「点一次就消失」）。
  refreshJumpRow();
}

/**
 * 记「视口顶部第一条消息」的锚：`{entryId, key, index, item, offsetPx}`（offsetPx = 它距滚动容器顶的距离，本地 px）。
 *
 * **不能存 DOM 元素**：整段替换时旧元素脱离文档后 rect 全 0，恢复算出的 drift 是负数 ⇒ 视野上移
 * （AUDIT W5/S1「焦点跳变」）。身份按 entryId → key → item 对象引用解析；index 只作审计/兜底参考，
 * 恢复时不再拿旧下标去猜（prepend 后旧下标指向新插入的更早条目，R-D）。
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
    key: item.key ?? null,
    index,
    item,
    offsetPx: (item.el.getBoundingClientRect().top - top) / scale,
  };
}

/**
 * 按锚的身份在**当前** state.items 里找那一条：entryId → live key → item 对象引用（增量 prepend 后旧对象仍在）。
 * 都认不到（内容真被换掉：压缩/分叉/整页替换的老消息）就不猜 scrollTop —— 只记审计日志，绝不硬补。
 */
function resolveScrollAnchor(anchor) {
  if (anchor.entryId) {
    const byEntry = state.items.find((it) => it.entryId === anchor.entryId);
    if (byEntry) return byEntry;
  }
  if (anchor.key) {
    const byKey = state.items.find((it) => it.key === anchor.key) ?? state.byKey?.get?.(anchor.key) ?? null;
    if (byKey) return byKey;
  }
  if (anchor.item) {
    const at = state.items.indexOf(anchor.item);
    if (at >= 0) return state.items[at];
  }
  return null;
}

/** 重画/增量 prepend 后按**新**元素恢复锚点（身份解析见 resolveScrollAnchor；不用旧下标猜）。 */
export function restoreScrollAnchor(anchor) {
  if (!anchor) return;
  const box = $("messages");
  if (!box) return;
  const item = resolveScrollAnchor(anchor);
  if (!item?.el) {
    console.warn(t("dev.prependAnchorLost"), anchor);
    return;
  }
  const boxRect = box.getBoundingClientRect();
  const scale = box.clientHeight > 0 && boxRect.height > 0 ? boxRect.height / box.clientHeight : 1;
  const drift = (item.el.getBoundingClientRect().top - boxRect.top) / scale - anchor.offsetPx;
  if (Math.abs(drift) > 0.5) box.scrollTop += drift;
  state.lastScrollTop = box.scrollTop; // 同步：否则紧随的 scroll 事件会把这次纠正读成「用户上滑」
}
