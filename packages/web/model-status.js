// 抽屉会话行的状态语义（双端对齐 A1）：进行中 = 蓝色细环/蓝点，未读 = 每工作区最新一条绿点。
// 为什么单独一个叶子模块：真源是安卓 `Ui.kt#statusBadge()` + `newestIdsByWorkspace()`，
// 这组口径既要给抽屉渲染用、又要在 node 里单测（`test/web-model.mjs`）；`model.js` 已顶到
// 800 行模块门（`test/web-modules.mjs` S2），按「超了就拆域叶子模块」的口径搬出来。
// 只依赖纯叶子 `i18n.js`（两张数据键表）：浏览器与 node 都能直接跑。
"use strict";

import { onLocaleChange, t } from "./i18n.js";
import { normalizeWorkspacePath, workspaceSortModeOf } from "./workspaces.js";

// ---------- peek：会话能不能实时（owner 指针语义；文案与 model.js#peekState 同源） ----------

/** 另一处打开（owner 指针 `mode:"viewer"`）时的输入区提示：只读，发送即接管。
 * 导出的 `let` 是活绑定：`onLocaleChange` 时刷新（引用方读到当前 locale 的文案）。 */
export let PEEK_NOTE_VIEWER = t("model.peekViewer");
/** 桌面正在写（活 `mode:"owner"` 指针、hub 还没 attach）：**能实时跟随**（attach 零 spawn），但本端不是写者。 */
export let PEEK_NOTE_DESKTOP = t("model.peekDesktop");
/** 进程没运行时的提示：这条消息发出去会把 pi 拉起来（不是接管别人的）。 */
export let PEEK_NOTE_IDLE = t("model.peekIdle");
/** 归属判据不可用：绝不能冒充「未运行/发送即启动」，要说明已禁止自动接管并给 doctor 修复入口。 */
export let PEEK_NOTE_OWNER_UNAVAILABLE = t("model.peekOwnerUnavailable");
onLocaleChange(() => {
  PEEK_NOTE_VIEWER = t("model.peekViewer");
  PEEK_NOTE_DESKTOP = t("model.peekDesktop");
  PEEK_NOTE_IDLE = t("model.peekIdle");
  PEEK_NOTE_OWNER_UNAVAILABLE = t("model.peekOwnerUnavailable");
});

/**
 * 抽屉会话行的状态标记（网页版的「进行中 / 完成未读」）：
 * - `streaming`：live 且状态 ∈ starting/running/thinking/compacting ⇒ 蓝色细环转圈
 *   （与安卓 `Ui.kt#statusBadge()` 的 SPINNER 同表；`starting` 是两轮之间的瞬态，漏了会让行首空一下）；
 *   **安卓规则 1 的一比一对应**：`lastStatus == "running"` 不看 `live`/`status` 也算进行中
 *   （`src/server.mjs#rowLastStatus()` 在 `isStreaming/isCompacting` 为真而 `status` 还是 `idle` 时
 *   就写 `lastStatus = "running"`，漏了这条会出现「安卓在转圈、web 整行无标记」）。
 * - `unread`：**单行的**「更新晚于本机已读」事实。抽屉**不直接**用它上色：绿点口径是
 *   「每个工作区最新一条已完成未读」，由 `newestUnreadIdsByWorkspace()` 收窄后才画
 *   （安卓同一条：`newestIdsByWorkspace()` 归一，旧会话不追溯）。
 *
 * 已读时间戳只存 localStorage（`pihub.readAt`）：跨设备不一致是可接受的，
 * 服务端没有「谁读过」的口径，也不该为这个加接口。
 */
/**
 * 判活细粒度状态（dispatch-r12 U4；契约口径见 PLAN §1.2，服务端 `parked` 布尔只在 idle+parked 时为 true）：
 *   active   = 正在干活（streaming/compacting/status ∈ running|thinking|compacting）⇒ 永不判「待唤醒」；
 *   parked   = 非 active 且 pi-auto 说有待唤醒（keepAlive/timers/bg）；
 *   inactive = 非 active 且可回收（或旧服务端 contract 不可用）。
 * 旧服务端只有 `parked` 布尔：这里统一归一到三态，新字段缺失时按布尔兼容派生。
 */
export const LIVENESS_STATES = ["active", "parked", "inactive"];

/** 行是否「正在干活」（与 sessionIndicator 同一张表 + 服务端 isStreaming/isCompacting）。 */
export function rowIsBusy(row) {
  const status = String(row?.status ?? "").trim().toLowerCase();
  const last = String(row?.lastStatus ?? "").trim().toLowerCase();
  const live = Boolean(row?.live);
  return (
    row?.isStreaming === true ||
    row?.isCompacting === true ||
    (live && ["starting", "running", "thinking", "compacting"].includes(status)) ||
    last === "running"
  );
}

/**
 * 单行是否「正在活跃」（与组头活跃判据同口径：rowIsBusy 或 liveness=active；当前会话 streaming 也算）。
 * 用于 interaction 档组内「活跃先于完成」排序；待唤醒/不活跃不算。
 */
export function rowIsActive(row, ctx = {}) {
  if (row?.id && ctx?.sessionId && row.id === ctx.sessionId && ctx.streaming === true) return true;
  return rowIsBusy(row) || liveLivenessOf(row) === "active";
}

/**
 * 行的 liveness（`active` | `parked` | `inactive`；非 live 行返回 null）：
 * 1) 正在干活（rowIsBusy）一律 `active` —— 陈旧 `parked:true` 绝不让运行中会话显示「待唤醒」（U4 的 bug）；
 * 2) 反之用服务端给的 `liveness`（只认三个合法值）；
 * 3) 旧服务端只有 `parked` 布尔：true → `parked`，其余 → `inactive`。
 * @param {any} row 行/live 快照项（[`/v1/sessions` 行、`session_live` 帧、`live_sessions` 项）
 * @returns {"active"|"parked"|"inactive"|null}
 */
export function liveLivenessOf(row) {
  if (!row || typeof row !== "object") return null;
  if (row.live === false || row.live == null) {
    // 非 live 行：没有 liveness 语义（除非显式给了一个合法值，仍以 live 为准）
    if (row.live == null && LIVENESS_STATES.includes(String(row.liveness ?? "").trim().toLowerCase())) {
      return String(row.liveness).trim().toLowerCase();
    }
    return null;
  }
  if (rowIsBusy(row)) return "active";
  const explicit = String(row.liveness ?? "").trim().toLowerCase();
  if (LIVENESS_STATES.includes(explicit)) return explicit;
  return row.parked === true ? "parked" : "inactive";
}

/**
 * 抽屉行状态徽标的文字（单一真源：`drawer.js` 整表渲染与 `live-status.js` 增量 patch 共用，不再各写一份）：
 * 生成中/active ⇒「生成中」（优先，不管 parked）；idle+parked ⇒「待唤醒」；其余 live（进程活着但空闲）⇒「空闲」；
 * 非 live：会话带 `inactive:true`（会话级不活跃标记，dispatch-r12 U1）⇒「不活跃」；否则是调用方给的时间文案（`time`）。
 * 「运行中」不再作为状态标签：只有真正在生成/干活才叫「生成中」，live idle 是「空闲」（与活跃清单同一文案）。
 * @param {any} row 会话行
 * @param {{streaming?: boolean, time?: string}} [opts] `streaming` = `sessionIndicator().streaming`
 * @returns {string}
 */
export function sessionBadgeText(row, { streaming = false, time = "" } = {}) {
  if (streaming) return t("modelStatus.generating");
  if (row?.live) {
    const liveness = liveLivenessOf(row);
    if (liveness === "active") return t("modelStatus.generating");
    if (liveness === "parked") return t("modelStatus.parked");
    return t("modelStatus.idle");
  }
  if (row?.inactive === true) return t("modelStatus.inactive");
  return time ?? "";
}

/** 顶栏会话运行态（modelStatus.* 键）；与 `sessionBadgeText` 同一张 live/liveness 口径，另补 `未运行/只读/桌面正在写`。 */
const SESSION_RUNTIME_LABEL_KEYS = {
  generating: "modelStatus.generating",
  parked: "modelStatus.parked",
  idle: "modelStatus.idle",
  inactive: "modelStatus.inactive",
  notRunning: "modelStatus.notRunning",
  viewer: "modelStatus.viewer",
  desktop: "modelStatus.desktop",
  ownerUnavailable: "modelStatus.ownerUnavailable",
};

/** 顶栏运行态点样式（生成中=绿、空闲=中性、待唤醒=琥珀、只读/桌面=accent、未运行/不活跃=灰）。 */
const SESSION_RUNTIME_DOT_CLASS = {
  generating: "dot running",
  parked: "dot parked",
  idle: "dot idle",
  inactive: "dot off",
  notRunning: "dot off",
  viewer: "dot attached",
  desktop: "dot attached",
  ownerUnavailable: "dot parked",
};

function sessionBusyOf(session) {
  if (!session || typeof session !== "object") return false;
  const status = String(session.status ?? "").trim().toLowerCase();
  const last = String(session.lastStatus ?? "").trim().toLowerCase();
  return (
    session.isStreaming === true ||
    session.isCompacting === true ||
    ["starting", "running", "thinking", "compacting"].includes(status) ||
    last === "running"
  );
}

/**
 * 顶栏「当前会话」运行态（唯一真源，纯函数）：
 * - generating：本地 streaming / 行忙（rowIsBusy）/ `/state` 快照 isStreaming/compacting/status 忙；
 * - parked：live 且 liveness=parked（待唤醒）；
 * - idle：live 且非忙非待唤醒（进程活着但空闲）；
 * - viewer / desktop：非 live 但别处有活写者（只读打开 / 桌面正在写）；
 * - ownerUnavailable：非 live 且服务端明确 owner 判据不可用（归属未知，不等于可发送/空闲）；
 * - inactive：非 live 且会话带 inactive:true 标记；
 * - notRunning：其余（没有活写者，不冒充运行中）。
 * @param {{streaming?:boolean, row?:any, session?:any, peek?:any}} [input]
 * @returns {"generating"|"parked"|"idle"|"viewer"|"desktop"|"ownerUnavailable"|"inactive"|"notRunning"}
 */
export function sessionRuntimeStatus({ streaming = false, row = null, session = null, peek = null } = {}) {
  if (streaming === true || rowIsBusy(row) || sessionBusyOf(session)) return "generating";
  if (row?.live === true || peek?.live === true) {
    const liveness = row ? liveLivenessOf(row) : null;
    if (liveness === "parked" || (!liveness && row?.parked === true)) return "parked";
    return "idle";
  }
  if (peek?.ownerUnavailable === true) return "ownerUnavailable";
  const viewer = peek?.viewer && peek.viewer.alive === true ? peek.viewer : null;
  if (viewer) return viewer.mode === "viewer" ? "viewer" : "desktop";
  if (row?.inactive === true || session?.inactive === true) return "inactive";
  return "notRunning";
}

/**
 * 薄壳顶栏副标题是否隐藏：旧原生空闲（含无会话草稿）不显示 `model · 推理强度 · 空闲` 副行；
 * 忙碌/待唤醒等状态保留。浏览器直连永不隐藏（作用域只在 html.pihub-shell）。
 * @param {{shell?:boolean, hasSession?:boolean, runtimeState?:string}} [input]
 * @returns {boolean}
 */
export function shellSubtitleHidden({ shell = false, hasSession = true, runtimeState = "" } = {}) {
  if (shell !== true) return false;
  return hasSession !== true || runtimeState === "idle";
}

/** 顶栏运行态视图：`{state, text, dotClass}`（文案走 i18n，locale 切换时由渲染层重画）。 */
export function sessionRuntimeView(input = {}) {
  const state = sessionRuntimeStatus(input);
  return {
    state,
    text: t(SESSION_RUNTIME_LABEL_KEYS[state]),
    dotClass: SESSION_RUNTIME_DOT_CLASS[state],
  };
}

/**
 * 子代理 run 的状态标识（复用主会话状态口径，仅在 `running`/`queued` 这种与主会话同义的状态上映射；
 * 终态保留服务端 state 原文）。`alive` 只用于轮询/steer/过程组自动展开，不参与状态展示——
 * 终态 run 的 marker 可能还在（alive:true），不能因此再亮一个「活跃」标记。
 * @param {{state?: unknown}} agent 服务端 `agents[]` 的一项或 `subagentRow` 产物
 * @returns {{state:string, text:string, className:string, live:boolean, failed:boolean}}
 */
export function subagentStatusView(agent) {
  const raw = typeof agent?.state === "string" ? agent.state.trim() : "";
  const state = raw || "unknown";
  const lower = state.toLowerCase();
  const live = lower === "running" || lower === "queued";
  const row =
    lower === "running"
      ? { live: true, status: "running", isStreaming: true }
      : lower === "queued"
        ? { live: true, status: "idle", liveness: "parked" }
        : { live: false, status: state };
  const streaming = live && rowIsBusy(row);
  return {
    state,
    text: live ? sessionBadgeText(row, { streaming }) : state,
    className: "badge" + (live ? " live" : "") + (lower === "failed" ? " failed" : ""),
    live,
    failed: lower === "failed",
  };
}

export function sessionIndicator(row, { readAtMs = 0, isCurrent = false } = {}) {
  const status = String(row?.status ?? "").trim().toLowerCase();
  const last = String(row?.lastStatus ?? "").trim().toLowerCase();
  const live = Boolean(row?.live);
  const streaming = (live && ["starting", "running", "thinking", "compacting"].includes(status)) || last === "running";
  const updated = Date.parse(row?.updatedAt ?? "");
  const seen = Number(readAtMs) || 0;
  const unread = !streaming && !isCurrent && Number.isFinite(updated) && updated > seen;
  return { streaming, unread };
}

/**
 * 「已完成」三态：`lastStatus` 缺失/空（老服务端不报这个字段）与 `done` 都算完成；
 * `running`/`error`/`aborted` 都不算（对齐安卓 `statusBadge()` 的 `last == null || last == "done"`）。
 */
function isCompletedRow(row) {
  const last = String(row?.lastStatus ?? "").trim().toLowerCase();
  return last === "" || last === "done";
}

/**
 * 每个工作区**最新一条已完成未读**会话的 id 集合（抽屉绿点的唯一口径）。
 *
 * 与安卓 `Ui.kt#newestIdsByWorkspace()` + `statusBadge()` 同义：绿点不追溯——同工作区里更旧的那些
 * 即使未读也不给绿（用户 R2），这样「有新东西」不会被历史噪声长期点亮。判定链：
 * 1. 组内按 `updatedAt` 取最大者（同值取 id 字典序最小 ⇒ 与输入顺序无关）；
 * 2. 该条不是当前会话、不是进行中（`sessionIndicator().streaming`）、`lastStatus` 是完成态；
 * 3. `updatedAt` 晚于本机已读时间戳。
 *
 * @param {Array<{rows?:Array<any>}>} groups 抽屉分组（`drawer.js#groupSessions` 的产物，只读 `rows`）
 * @param {{readAtMs?:Record<string,number>|Map<string,number>|((id:string)=>number), currentId?:string|null}} [opts]
 *   `readAtMs` = 已读时间戳映射（就是 localStorage `pihub.readAt`：会话 id → 毫秒）
 * @returns {Set<string>}
 */
export function newestUnreadIdsByWorkspace(groups, { readAtMs = {}, currentId = null } = {}) {
  const out = new Set();
  const readOf = (id) => {
    let v;
    if (typeof readAtMs === "function") v = readAtMs(id);
    else if (readAtMs instanceof Map) v = readAtMs.get(id);
    else v = readAtMs?.[id];
    return Number(v) || 0;
  };
  const ms = (row) => Date.parse(row?.updatedAt ?? "");
  for (const group of Array.isArray(groups) ? groups : []) {
    const rows = Array.isArray(group?.rows) ? group.rows : [];
    let newest = null;
    for (const row of rows) {
      if (!row || typeof row !== "object" || !row.id) continue;
      const at = ms(row);
      if (!Number.isFinite(at)) continue;
      if (!newest) {
        newest = row;
        continue;
      }
      const prev = ms(newest);
      if (at > prev || (at === prev && String(row.id) < String(newest.id))) newest = row;
    }
    if (!newest || newest.id === currentId) continue;
    if (!isCompletedRow(newest)) continue;
    if (sessionIndicator(newest).streaming) continue;
    if (ms(newest) > readOf(newest.id)) out.add(newest.id);
  }
  return out;
}

/**
 * 正式汇报绿色标记的会话 id 集合（复用 [newestUnreadIdsByWorkspace] 同一条绿点判据）。
 * 输入是扁平 sessions 数组，内部分组后走同一状态源；坏入参返回空集合。
 */
export function greenReportIds(sessions, { readAtMs = {}, currentId = null } = {}) {
  const groups = new Map();
  for (const row of Array.isArray(sessions) ? sessions : []) {
    if (!row || typeof row !== "object" || !row.id) continue;
    const path = normalizeWorkspacePath(row.cwd);
    if (!groups.has(path)) groups.set(path, { rows: [] });
    groups.get(path).rows.push(row);
  }
  return newestUnreadIdsByWorkspace([...groups.values()], { readAtMs, currentId });
}

/** 最近活跃（recent）排序的提交式状态：只有绿色正式汇报出现/更新才改变顺序。 */
export function createRecentActivityState() {
  return { order: [], ranks: {}, workspaceOrder: [], workspaceRanks: {}, seenReports: {}, initialized: false };
}

/** 把未知/坏值 prev 归一成合法状态结构（不改入参）。 */
function normalizeRecentActivity(prev) {
  const base = createRecentActivityState();
  if (!prev || typeof prev !== "object") return base;
  return {
    order: Array.isArray(prev.order) ? prev.order.filter((id) => typeof id === "string" && id) : [],
    ranks: prev.ranks && typeof prev.ranks === "object" ? { ...prev.ranks } : {},
    workspaceOrder: Array.isArray(prev.workspaceOrder) ? prev.workspaceOrder.filter((p) => typeof p === "string") : [],
    workspaceRanks: prev.workspaceRanks && typeof prev.workspaceRanks === "object" ? { ...prev.workspaceRanks } : {},
    seenReports: prev.seenReports && typeof prev.seenReports === "object" ? { ...prev.seenReports } : {},
    initialized: prev.initialized === true,
  };
}

/** 已解析毫秒时间；坏值返回 null。 */
function msOf(row) {
  const ms = Date.parse(row?.updatedAt ?? "");
  return Number.isFinite(ms) ? ms : null;
}

/** 把一个新 id 按冻结 rank 插到已有顺序里（只插不挪其他已有项）。 */
function insertSessionByRank(order, ranks, id, rankMs) {
  let at = order.length;
  for (let i = 0; i < order.length; i += 1) {
    const other = ranks[order[i]];
    if (Number.isFinite(other) && other < rankMs) { at = i; break; }
  }
  order.splice(at, 0, id);
}

/**
 * 提交一次最近活跃排序状态（纯函数，不改入参）。
 * - 首次调用按当前 `updatedAt` 建基线（之后工作会话的 updatedAt 再变也不移动位置）；
 * - 只有「绿色正式汇报标记」出现/更新（`greenReportIds` 命中且 updatedAt 变化）才把该会话
 *   及其工作区提到最前；工具调用/流式/中间输出/完成但无绿点都不改顺序；
 * - 返回 `{state, changed, promotedIds, promotedWorkspaces}`；幂等。
 */
export function commitRecentActivity(prev, sessions, { readAtMs = {}, currentId = null } = {}) {
  const next = normalizeRecentActivity(prev);
  const rows = Array.isArray(sessions) ? sessions.filter((r) => r && typeof r === "object" && r.id) : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const baseline = rows
    .map((r) => ({ id: r.id, ms: msOf(r) ?? 0, path: normalizeWorkspacePath(r.cwd) }))
    .sort((a, b) => (b.ms - a.ms) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  let changed = false;
  if (!next.initialized) {
    next.initialized = true;
    next.order = baseline.map((r) => r.id);
    next.ranks = Object.fromEntries(baseline.map((r) => [r.id, r.ms]));
    const wsRank = new Map();
    for (const r of baseline) {
      if (!r.path) continue;
      wsRank.set(r.path, Math.max(wsRank.get(r.path) ?? -Infinity, r.ms));
    }
    next.workspaceOrder = [...wsRank.keys()].sort((a, b) => (wsRank.get(b) - wsRank.get(a)) || (a < b ? -1 : a > b ? 1 : 0));
    next.workspaceRanks = Object.fromEntries(next.workspaceOrder.map((p) => [p, wsRank.get(p)]));
    changed = rows.length > 0;
  }
  const present = new Set(rows.map((r) => r.id));
  const beforeOrder = next.order.join("|");
  next.order = next.order.filter((id) => present.has(id));
  for (const id of Object.keys(next.ranks)) if (!present.has(id)) delete next.ranks[id];
  for (const id of Object.keys(next.seenReports)) if (!present.has(id)) delete next.seenReports[id];
  const known = new Set(next.order);
  for (const r of baseline) {
    if (known.has(r.id)) continue;
    next.ranks[r.id] = r.ms;
    insertSessionByRank(next.order, next.ranks, r.id, r.ms);
    known.add(r.id);
    changed = true;
  }
  if (next.order.join("|") !== beforeOrder) changed = true;
  const presentPaths = new Set();
  for (const r of baseline) if (r.path) presentPaths.add(r.path);
  next.workspaceOrder = next.workspaceOrder.filter((p) => presentPaths.has(p));
  for (const p of Object.keys(next.workspaceRanks)) if (!presentPaths.has(p)) delete next.workspaceRanks[p];
  for (const p of presentPaths) {
    if (Object.prototype.hasOwnProperty.call(next.workspaceRanks, p)) continue;
    const maxMs = baseline.filter((r) => r.path === p).reduce((m, r) => Math.max(m, r.ms), 0);
    next.workspaceRanks[p] = maxMs;
    if (!next.workspaceOrder.includes(p)) next.workspaceOrder.push(p);
    changed = true;
  }
  const greenIds = greenReportIds(rows, { readAtMs, currentId });
  const promotions = [];
  for (const id of greenIds) {
    const row = byId.get(id);
    const rank = msOf(row);
    if (rank === null) continue;
    if (next.seenReports[id] === rank) continue;
    promotions.push({ id, rank, path: normalizeWorkspacePath(row.cwd) });
  }
  promotions.sort((a, b) => (a.rank - b.rank) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const promotedIds = [];
  const promotedWorkspaces = [];
  for (const p of promotions) {
    next.order = [p.id, ...next.order.filter((id) => id !== p.id)];
    next.ranks[p.id] = Math.max(next.ranks[p.id] ?? -Infinity, p.rank);
    next.seenReports[p.id] = p.rank;
    promotedIds.push(p.id);
    if (p.path) {
      next.workspaceOrder = [p.path, ...next.workspaceOrder.filter((path) => path !== p.path)];
      next.workspaceRanks[p.path] = Math.max(next.workspaceRanks[p.path] ?? -Infinity, p.rank);
      if (!promotedWorkspaces.includes(p.path)) promotedWorkspaces.push(p.path);
    }
  }
  if (promotions.length) changed = true;
  return { state: next, changed, promotedIds, promotedWorkspaces };
}

/**
 * 一键已读的时间戳表（platform-intent-r1 B-9，纯函数）：与安卓 `Api.kt#withAllReadAt` 同口径。
 * 对每条会话写入 `max(nowMs, 该会话 updatedMs, 旧已读时间)`（旧值不倒退）；空 id 忽略；
 * 列表之外的旧条目原样保留。`updatedMs` 缺失/非法按 0 处理 ⇒ 结果回落到 nowMs（或旧值）。
 * 会话项可带 `updatedAtMs`（跨端夹具/安卓口径）、`updatedMs` 或 ISO 字符串 `updatedAt`（`/v1/sessions` 行）。
 * 返回新对象，不改入参。
 * @param {Record<string, number>} map 旧已读时间戳表（localStorage `pihub.readAt`）
 * @param {Array<{id?:string, updatedAtMs?:number, updatedMs?:number, updatedAt?:string}>} sessions 会话行
 * @param {number} nowMs 当前毫秒时间戳
 * @returns {Record<string, number>}
 */
/**
 * 未读定期清理（B-15 U9：0/1/7/30 天；0=不清理）：保留 `nowMs - days*86400000` 之后的已读时间戳，
 * 返回新表（不改入参）；坏值/空表原样归一成空对象。
 * @param {Record<string, number>} map 已读时间戳表（localStorage `pihub.readAt`）
 * @param {number} [nowMs]
 * @param {number} [days]
 * @returns {Record<string, number>}
 */
export function pruneReadAt(map, nowMs = Date.now(), days = 0) {
  const source = map && typeof map === "object" && !Array.isArray(map) ? map : {};
  const n = Number(days);
  if (!(n > 0)) return { ...source };
  const cutoff = Number(nowMs) - n * 86_400_000;
  const out = {};
  for (const [id, ts] of Object.entries(source)) {
    const at = Number(ts);
    if (Number.isFinite(at) && at >= cutoff) out[id] = at;
  }
  return out;
}

export function allReadAt(map, sessions, nowMs) {
  const next = { ...(map && typeof map === "object" && !Array.isArray(map) ? map : {}) };
  const nowRaw = Number(nowMs);
  const now = Number.isFinite(nowRaw) ? nowRaw : 0;
  const updatedOf = (row) => {
    if (!row || typeof row !== "object") return 0;
    const pick = row.updatedAtMs ?? row.updatedMs;
    if (pick !== undefined) {
      const raw = Number(pick);
      return Number.isFinite(raw) ? raw : 0;
    }
    const parsed = Date.parse(row.updatedAt ?? "");
    return Number.isFinite(parsed) ? parsed : 0;
  };
  for (const row of Array.isArray(sessions) ? sessions : []) {
    const key = String(row?.id ?? "").trim();
    if (!key) continue;
    const prevRaw = Number(next[key]);
    const prev = Number.isFinite(prevRaw) ? prevRaw : 0;
    next[key] = Math.max(now, updatedOf(row), prev);
  }
  return next;
}

/**
 * 抽屉组内会话行排序：`recent` 档走提交式最近活跃状态（`recentSessionOrder`/`recentSessionRanks`），
 * 其余档保持原样（`updatedAt` 降序）；未在状态里的新行按冻结 rank / updatedAt 兜底。
 */
export function sortGroupRows(rows, ctx = {}) {
  const list = Array.isArray(rows) ? rows.slice() : [];
  const mode = workspaceSortModeOf(ctx?.mode);
  if (mode !== "recent") {
    return list.sort((a, b) => (Date.parse(b?.updatedAt ?? "") || 0) - (Date.parse(a?.updatedAt ?? "") || 0));
  }
  const order = Array.isArray(ctx?.recentSessionOrder) ? ctx.recentSessionOrder : [];
  const ranks = ctx?.recentSessionRanks && typeof ctx.recentSessionRanks === "object" ? ctx.recentSessionRanks : {};
  const index = new Map(order.map((id, i) => [id, i]));
  const pos = (row) => (index.has(row?.id) ? index.get(row.id) : Number.POSITIVE_INFINITY);
  const rank = (row) => {
    const frozen = Number(ranks[row?.id]);
    if (Number.isFinite(frozen)) return frozen;
    const ms = Date.parse(row?.updatedAt ?? "");
    return Number.isFinite(ms) ? ms : 0;
  };
  return list.sort((a, b) => (pos(a) - pos(b)) || (rank(b) - rank(a)) || (String(a?.id ?? "") < String(b?.id ?? "") ? -1 : 1));
}

/**
 * `interaction` 档工作区内会话行的固定排序（纯函数，不改入参）：
 * - 活跃（rowIsActive / 当前会话 streaming）先于已完成；
 * - 活跃行按客户端交互顺序（`ctx.interactionSessionOrder` LRU，最近在前），未记录再按 updatedAt 降序；
 * - 已完成行按 updatedAt 降序；同档按 id 升序确定性兜底。
 *
 * [frozenOrder] 非空时复用上一条快照：已存在的行相对顺序不变，新行按比较器插入（不动已有行）；
 * 只有快照被清空（分组切换 / 工作区展开折叠 / 排序档切换）才全量重排。
 * @returns {{rows:Array<any>, order:string[]}}
 */
export function orderInteractionGroupRows(rows, frozenOrder = [], ctx = {}) {
  const list = Array.isArray(rows) ? rows.slice() : [];
  const interactionOrder = Array.isArray(ctx?.interactionSessionOrder) ? ctx.interactionSessionOrder : [];
  const interIndex = new Map(interactionOrder.map((id, i) => [id, i]));
  const updatedMs = (row) => Date.parse(row?.updatedAt ?? "") || 0;
  const compare = (a, b) => {
    const aa = rowIsActive(a, ctx);
    const ba = rowIsActive(b, ctx);
    if (aa !== ba) return aa ? -1 : 1;
    if (aa) {
      const ai = interIndex.has(a?.id) ? interIndex.get(a.id) : Number.POSITIVE_INFINITY;
      const bi = interIndex.has(b?.id) ? interIndex.get(b.id) : Number.POSITIVE_INFINITY;
      if (ai !== bi) return ai - bi;
    }
    const timeDiff = updatedMs(b) - updatedMs(a);
    if (timeDiff !== 0) return timeDiff;
    const aid = String(a?.id ?? "");
    const bid = String(b?.id ?? "");
    return aid < bid ? -1 : aid > bid ? 1 : 0;
  };
  const prior = Array.isArray(frozenOrder) ? frozenOrder : [];
  if (!prior.length) {
    const sorted = list.sort(compare);
    return { rows: sorted, order: sorted.map((row) => row.id) };
  }
  const byId = new Map(list.filter((row) => row && row.id).map((row) => [row.id, row]));
  const out = [];
  const seen = new Set();
  for (const id of prior) {
    const row = byId.get(id);
    if (!row || seen.has(id)) continue;
    seen.add(id);
    out.push(row);
  }
  const fresh = list.filter((row) => row && row.id && !seen.has(row.id)).sort(compare);
  for (const row of fresh) {
    let at = out.findIndex((existing) => compare(row, existing) < 0);
    if (at < 0) at = out.length;
    out.splice(at, 0, row);
  }
  return { rows: out, order: out.map((row) => row.id) };
}

/** 索引路径列表归一/去重/按 keep 过滤（prune 与占位清理共用同一口径）。 */
function filterWorkspaceIndexPaths(list, keep = () => true) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const p = normalizeWorkspacePath(raw);
    if (!p || seen.has(p) || !keep(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

/**
 * 刷新时的工作区目录索引对账（纯函数）：只保留「当前主机/服务端工作区表 + 当前会话 cwd + active + 自定义分组成员」
 * 里仍存在的路径；不存在的目录与其他主机的旧索引一律剔除（local/hidden/pinned/collapsed/recent/groups）。
 * 自定义分组成员路径算已知：`/v1/workspaces` 只聚合有会话/live 的目录，新建分组选了目录但还没发言时
 * 服务端表里没有它；若不豁免，刷新会把成员路径连同分组一起剪掉（用户报的「分组回来不见了」）。
 * `trusted=false`（服务端工作区表没拿到 / 旧服务端 `supported:false`）时跳过破坏性裁剪：
 * 只归一化去重，一条索引都不删（否则一次断网/旧服务端会永久抹掉用户的置顶/分组/本地目录）。
 */
export function reconcileWorkspaceIndex({
  serverRows = [], sessions = [], activePath = "", localPaths = [], hiddenPaths = [], pinnedPaths = [], collapsedPaths = [], recentPaths = [], groupPaths = [], trusted = true,
} = {}) {
  const known = new Set();
  const add = (raw) => { const p = normalizeWorkspacePath(raw); if (p) known.add(p); };
  for (const row of Array.isArray(serverRows) ? serverRows : []) add(row?.path);
  for (const row of Array.isArray(sessions) ? sessions : []) add(row?.cwd);
  add(activePath);
  for (const p of filterWorkspaceIndexPaths(groupPaths)) known.add(p);
  const filter = (list) => filterWorkspaceIndexPaths(list, (p) => !trusted || known.has(p));
  return {
    knownPaths: [...known],
    localPaths: filter(localPaths),
    hiddenPaths: filter(hiddenPaths),
    pinnedPaths: filter(pinnedPaths),
    collapsedPaths: filter(collapsedPaths),
    recentPaths: filter(recentPaths),
    groupPaths: filter(groupPaths),
  };
}

/**
 * 占位符清理的索引口径（纯函数）：只剔除 `dropPaths` 里的路径（归一/去重后），
 * 其余索引与 `reconcileWorkspaceIndex` 一样归一化保序，绝不误删正常路径。
 */
export function cleanupWorkspaceIndex({
  dropPaths = [], localPaths = [], hiddenPaths = [], pinnedPaths = [], collapsedPaths = [], recentPaths = [], groupPaths = [],
} = {}) {
  const drop = new Set(filterWorkspaceIndexPaths(dropPaths));
  const keep = (p) => !drop.has(p);
  const filter = (list) => filterWorkspaceIndexPaths(list, keep);
  return {
    droppedPaths: [...drop],
    localPaths: filter(localPaths),
    hiddenPaths: filter(hiddenPaths),
    pinnedPaths: filter(pinnedPaths),
    collapsedPaths: filter(collapsedPaths),
    recentPaths: filter(recentPaths),
    groupPaths: filter(groupPaths),
  };
}

/**
 * 占位清理的会话行口径（纯函数）：移除 `dropPaths` 下的会话占位行，但保留当前会话行与 activePath
 * （当前工作区即使目录不存在也不因清理丢失）。
 */
export function cleanupSessionsByPaths(sessions, dropPaths = [], { activePath = "", keepId = null } = {}) {
  const drop = new Set(filterWorkspaceIndexPaths(dropPaths));
  const active = normalizeWorkspacePath(activePath);
  return (Array.isArray(sessions) ? sessions : []).filter((row) => {
    if (!row || typeof row !== "object") return false;
    if (keepId != null && row.id === keepId) return true;
    const p = normalizeWorkspacePath(row.cwd);
    if (p && p === active) return true;
    return !drop.has(p);
  });
}

/**
 * 显式刷新的会话列表对账（纯函数，不改入参）：
 * - `incoming` 命中 id 的行已被 `mergeSessionPages(preferIncoming)` 覆盖（cwd/name/cwdExists 取新值）；
 * - 保留更早翻页窗口里仍有效（cwd 在服务端可用工作区表里，或当前 active）的旧行，窗口不缩水；
 * - 移除本次未返回、且属于已迁移/不存在工作区（`cwdExists===false` / 服务端 `exists===false` /
 *   服务端可用工作区表不含该 cwd）的过期占位行；
 * - 会话被删除/移走但工作区还在时：`complete` 为真（本次响应已覆盖全量）⇒ 未返回的旧行全部剔除；
 *   否则按 `incoming` 最旧一行的 updatedAt 当窗口下界，旧行时间**新于**该下界却未返回 ⇒ 也已不存在。
 *   这样「删了会话，点刷新列表还在，点进去 404 unknown session」的死行会被清掉，同时不把用户
 *   翻出来的更早页（时间早于下界）整块打回首屏。
 */
export function reconcileRefreshedSessions(existing, incoming, serverRows = [], { activePath = "", complete = false } = {}) {
  const rows = Array.isArray(existing) ? existing : [];
  const inc = Array.isArray(incoming) ? incoming : [];
  const incomingIds = new Set(inc.map((row) => row?.id).filter(Boolean));
  const existingPaths = new Set();
  const missingPaths = new Set();
  for (const row of Array.isArray(serverRows) ? serverRows : []) {
    const p = normalizeWorkspacePath(row?.path);
    if (!p) continue;
    if (row?.exists === false) missingPaths.add(p);
    else existingPaths.add(p);
  }
  let newestWindowFloorMs = null;
  for (const row of inc) {
    const ms = Date.parse(row?.updatedAt ?? "");
    if (!Number.isFinite(ms)) continue;
    if (newestWindowFloorMs === null || ms < newestWindowFloorMs) newestWindowFloorMs = ms;
  }
  const active = normalizeWorkspacePath(activePath);
  const isStale = (row) => {
    if (!row || incomingIds.has(row.id)) return false;
    if (complete) return true;
    if (newestWindowFloorMs !== null) {
      const ms = Date.parse(row.updatedAt ?? "");
      if (Number.isFinite(ms) && ms > newestWindowFloorMs) return true;
    }
    const p = normalizeWorkspacePath(row.cwd);
    if (p && p === active) return false;
    if (row.cwdExists === false) return true;
    if (p && missingPaths.has(p)) return true;
    if (p && !existingPaths.has(p)) return true;
    return false;
  };
  return rows.filter((row) => !isStale(row));
}

/**
 * 刷新按钮：按当前排序档执行一次状态更新（纯函数）。
 * - 所有档位都剔除已不存在的路径（recentWorkspaces / previousOrder / recentWorkspaceRanks）；
 * - interaction 档保留仍存在的 LRU 顺序；size 档由调用方用新服务端计数重算；recent 档保留冻结 rank，
 *   下一次 render 只对「新出现的绿色汇报」提升（工作会话不因时间戳变化而跳）。
 */
export function refreshWorkspaceSortState(mode, ctx = {}, workspacePaths = []) {
  const present = new Set((Array.isArray(workspacePaths) ? workspacePaths : []).map(normalizeWorkspacePath).filter(Boolean));
  const keep = (list) => {
    const seen = new Set();
    const out = [];
    for (const raw of Array.isArray(list) ? list : []) {
      const p = normalizeWorkspacePath(raw);
      if (!p || seen.has(p) || !present.has(p)) continue;
      seen.add(p);
      out.push(p);
    }
    return out;
  };
  const modeId = workspaceSortModeOf(mode);
  const next = {
    ...ctx,
    mode: modeId,
    previousOrder: keep(ctx?.previousOrder),
    recentWorkspaces: keep(ctx?.recentWorkspaces),
  };
  if (modeId === "recent") {
    const ranks = {};
    const raw = ctx?.recentWorkspaceRanks;
    const entries = raw instanceof Map ? [...raw.entries()] : raw && typeof raw === "object" ? Object.entries(raw) : [];
    for (const [rawPath, value] of entries) {
      const p = normalizeWorkspacePath(rawPath);
      if (p && present.has(p)) ranks[p] = Number(value) || 0;
    }
    next.recentWorkspaceRanks = ranks;
  }
  return next;
}
