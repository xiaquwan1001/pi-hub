// 工作区抽屉的纯逻辑（每组显示上限、cwd 归一化、排序三档与最近交互顺序）。
// 拆自 web/model.js：跨端对齐（安卓 Ui.kt / WorkspaceSort.kt）的一组独立口径，单独成模块后两端对照只读这一份文件。
"use strict";

import { onLocaleChange, t } from "./i18n.js";
import { SHARED } from "./protocol.generated.js";

// ---------- 跨端对齐 R1（crossalign-r1 §3）：工作区截断 / 排序 / 每轮用量 ----------

/**
 * 工作区抽屉里每组最多显示几个会话（逐字复刻安卓 `Ui.kt:3939` `workspacePreviewLimit`）：
 * `total <= 3` 全显；否则 base 按 3/4/5/6/7 分档；当前会话所在工作区 +1；结果夹在 3..7。
 * `total` 由调用方给「本组实际能显示的行数」（本地 rows.length，不是服务端磁盘行数）。
 */
export function workspacePreviewLimit(total, active) {
  const n = Math.max(0, Math.trunc(Number(total) || 0));
  if (n <= 3) return n;
  const base = n <= 5 ? 3 : n <= 10 ? 4 : n <= 20 ? 5 : n <= 35 ? 6 : 7;
  const bumped = active ? base + 1 : base;
  return Math.min(n, Math.min(7, Math.max(3, bumped)));
}

/**
 * POSIX 归一化 cwd（与 `src/workspaces.mjs:20-36` 逐字等价，纯字符串、不做 realpath）：
 * 合并重复 `/`、去掉 `.` 段、消解 `..` 段、去尾 `/`；空串/非字符串 → `""`（调用方丢弃 → 进「未分类」）。
 * 绝对路径的 `..` 越过根停在 `/`；相对路径的 `..` 保留（不猜基准目录）。
 * 为什么前端也要有一份：抽屉分组键必须与服务端 `/v1/workspaces` 的 `path` 对齐，
 * 否则同一目录的 `/w/` 与 `/w` 会拆成两组、组头数字也挂不上（W2）。
 */
export function normalizeWorkspacePath(raw) {
  if (typeof raw !== "string" || raw === "") return "";
  const absolute = raw.startsWith("/");
  const segments = [];
  for (const seg of raw.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (segments.length > 0 && segments[segments.length - 1] !== "..") segments.pop();
      else if (!absolute) segments.push("..");
      continue;
    }
    segments.push(seg);
  }
  const joined = segments.join("/");
  return absolute ? `/${joined}` : joined;
}

/**
 * 路径联想候选的展示标签：相对当前列举目录展示下级路径，而不是从根目录 `/` 开头。
 * `/a/b/c` + 基准 `/a/b` → `c`；基准 `/` → `a/b/c`（去掉根前导 `/`）；不在基准下则回退归一化后的完整路径。
 */
export function cwdSuggestionLabel(fullPath, baseDir) {
  const full = normalizeWorkspacePath(String(fullPath ?? ""));
  const base = normalizeWorkspacePath(String(baseDir ?? ""));
  if (!full) return "";
  if (!base) return full;
  if (base === "/") return full.startsWith("/") ? full.slice(1) : full;
  const prefix = `${base}/`;
  return full.startsWith(prefix) ? full.slice(prefix.length) : full;
}

/**
 * 合并「已有工作区」与「当前目录列举」两组候选：按归一化路径去重保序，known 在前。
 * 同一路径两边都出现时保留 known 项（调用方据此只画一枚「已有工作区」tag），dir 重复项丢弃。
 * 返回新数组，不修改入参。
 */
export function mergeCwdSuggestions(knownItems = [], dirItems = []) {
  const seen = new Set();
  const out = [];
  const add = (item) => {
    const key = normalizeWorkspacePath(String(item?.value ?? ""));
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push({ ...item });
  };
  for (const item of Array.isArray(knownItems) ? knownItems : []) add(item);
  for (const item of Array.isArray(dirItems) ? dirItems : []) add(item);
  return out;
}

/**
 * 搜索态的**工作区命中组**（纯函数）：名字/路径含 needle、但抽屉里一条会话都没载入的工作区，
 * 也要给一个只带组头的空组。
 *
 * 为什么需要（2026-12-13 用户报「搜 netease 没有匹配的会话」）：抽屉搜索只过滤**已载入的会话页**
 * （首屏 `FIRST_PAGE_LIMIT=40`），而 `state.workspaces` 是首屏一次拉全的（`limit=2000`）却没参与匹配
 * ⇒ netease 三个工作区（94/1/1 个会话）一条都命中不了，只剩空态文案。组头数字取服务端口径，
 * 所以「94 个会话」是真的；那 94 条会话本身可以点开组头进二级页看（`＋` 也能直接在该工作区开会话）。
 *
 * @param {Array<{path?:string,name?:string,sessions?:number,live?:number,lastUsedAt?:string|null}>} workspaces `/v1/workspaces` 的 `workspaces`
 * @param {string} needle 搜索词（大小写不敏感、首尾空白忽略）
 * @param {string[]} existingPaths 已经有会话行的组路径（去重，避免同一工作区画两遍）
 * @returns {Array<{path:string,cwd:string,rows:any[],sessions:number|null,live:number|null,lastUsedAt:string|null}>}
 */
export function workspaceHitGroups(workspaces, needle, existingPaths = []) {
  const n = String(needle ?? "").trim().toLowerCase();
  if (!n) return [];
  const seen = new Set((Array.isArray(existingPaths) ? existingPaths : []).map((p) => normalizeWorkspacePath(p)));
  const out = [];
  for (const w of Array.isArray(workspaces) ? workspaces : []) {
    if (w?.exists === false) continue; // 已移动/已删除的旧工作区不当作搜索命中（旧服务端缺字段 = 不滤）
    const path = normalizeWorkspacePath(w?.path);
    if (!path || seen.has(path)) continue;
    const name = String(w?.name ?? "").toLowerCase();
    if (!path.toLowerCase().includes(n) && !name.includes(n)) continue;
    seen.add(path);
    out.push({
      path,
      cwd: path,
      rows: [],
      sessions: Number.isFinite(Number(w?.sessions)) ? Number(w.sessions) : null,
      live: Number.isFinite(Number(w?.live)) ? Number(w.live) : null,
      lastUsedAt: typeof w?.lastUsedAt === "string" ? w.lastUsedAt : null,
    });
  }
  return out;
}

/** 组内时间 → 毫秒；`lastUsedAt` 是 ISO 串或 null，坏值当 0（排序放在最后）。 */
function groupLastUsedMs(group) {
  const ms = Date.parse(group?.lastUsedAt ?? "");
  return Number.isFinite(ms) ? ms : 0;
}

/** 组会话数：优先服务端 `sessions`，接口不可达时退回本地行数（绝不用 `sessions + live` 求和）。 */
function groupSessionCount(group) {
  return Number.isFinite(group?.sessions) ? group.sessions : (group?.rows?.length ?? 0);
}

/**
 * 工作区「不活跃」档位（dispatch-r11 W2，逐字复刻安卓 `WorkspaceTier.kt:10` 的 `workspaceTier`）：
 * <7 天 = recent；7–30 天 = dormant7d；≥30 天 = dormant30d。`lastUsedMs <= 0`（时间未知）
 * 或 `lastUsedMs > nowMs`（时钟回拨/未来）一律按 recent —— 刚建的空工作区/只有 prefs 的保存项
 * 没有时间戳，不能按天折叠把它们藏起来。
 */
export const WORKSPACE_TIER_RECENT = "recent";
export const WORKSPACE_TIER_DORMANT_7D = "dormant7d";
export const WORKSPACE_TIER_DORMANT_30D = "dormant30d";
export const TIER_WARM_DAYS = SHARED.workspace.tierDays[0];
export const TIER_COLD_DAYS = SHARED.workspace.tierDays[1];
const TIER_DAY_MS = 86_400_000;

export function workspaceTier(lastUsedMs, nowMs, warmDays = TIER_WARM_DAYS, coldDays = TIER_COLD_DAYS) {
  const last = Number(lastUsedMs);
  if (!Number.isFinite(last) || last <= 0) return WORKSPACE_TIER_RECENT;
  const idle = Number(nowMs) - last;
  if (!Number.isFinite(idle) || idle < 0) return WORKSPACE_TIER_RECENT;
  if (idle >= coldDays * TIER_DAY_MS) return WORKSPACE_TIER_DORMANT_30D;
  if (idle >= warmDays * TIER_DAY_MS) return WORKSPACE_TIER_DORMANT_7D;
  return WORKSPACE_TIER_RECENT;
}

/** 工作区 `lastUsedAt` → 毫秒；缺失/坏值当 0（= 时间未知 ⇒ recent）。 */
export function workspaceLastUsedMs(workspace) {
  const ms = Date.parse(workspace?.lastUsedAt ?? "");
  return Number.isFinite(ms) ? ms : 0;
}

/** 该工作区是否属于 DORMANT_7D/30D 档（「加载更早工作区（不活跃 N 个）」的 N 口径）。 */
export function workspaceIsDormant(workspace, nowMs = Date.now()) {
  return workspaceTier(workspaceLastUsedMs(workspace), nowMs) !== WORKSPACE_TIER_RECENT;
}

/** 工作区一级分页每页条数（首屏可见行数；客户端尾切片，见 workspacePageSlice）。 */
export const WORKSPACE_PAGE_SIZE = 6;

/** `/v1/workspaces` 的 lastUsedAt 降序（平手 path 升序，确定性）；不改入参。 */
export function sortWorkspacesByLastUsed(workspaces) {
  const list = (Array.isArray(workspaces) ? workspaces : []).filter((w) => w && typeof w.path === "string");
  return [...list].sort((a, b) => {
    const used = workspaceLastUsedMs(b) - workspaceLastUsedMs(a);
    if (used !== 0) return used;
    const ap = normalizeWorkspacePath(a.path);
    const bp = normalizeWorkspacePath(b.path);
    if (ap === bp) return 0;
    return ap < bp ? -1 : 1;
  });
}

/**
 * 工作区一级分页（dispatch-r11 W2）：`/v1/workspaces` 一次拉全（limit=2000）后按 `lastUsedAt`
 * 降序客户端切片；「已标记不活跃」的工作区由抽屉折叠段单独处理，不占分页名额。
 * 返回 `{visible, hidden, dormantHidden}`：hidden 里属于 DORMANT_7D/30D 档的计数即横幅里的 N。
 * @param {Array<any>} workspaces
 * @param {number} limit `state.workspaceLimit`（0/缺省 = 一页）
 * @param {number} [nowMs]
 */
export function workspacePageSlice(workspaces, limit = WORKSPACE_PAGE_SIZE, nowMs = Date.now()) {
  const pageSize = Math.max(1, Math.trunc(Number(limit) || WORKSPACE_PAGE_SIZE));
  const list = sortWorkspacesByLastUsed(
    (Array.isArray(workspaces) ? workspaces : []).filter((w) => w?.inactive !== true),
  );
  const visible = list.slice(0, pageSize);
  const hidden = list.slice(pageSize);
  const dormantHidden = hidden.filter((w) => workspaceIsDormant(w, nowMs));
  return { visible, hidden, dormantHidden };
}

/** 两个时间戳是否落在本机同一自然日（「当日活跃工作区不挤出热区」口径）。 */
function sameLocalDay(ms, nowMs) {
  const a = new Date(ms);
  const b = new Date(nowMs);
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/**
 * 工作区抽屉一级「热区」（subagent-hotzone-fix-r1）：可见 = 按当前排序档排好序的 [groups] 前 [limit] 条
 * ∪ 当日活跃（`live > 0` / `lastUsedAt` 与 `nowMs` 同日）∪ `activePath`；其余收进 hidden。
 * 不再用 [workspacePageSlice] 独立按 `lastUsedAt` 切片：排序档有 recent/interaction/size 三档，
 * 两套顺序不同源时，当前排序在前的工作区会被 lastUsedAt 切片误判成 hidden 而消失（Bug 2）。
 * 并入热区的当日活跃组保持传入 [groups] 的排序顺序（不重排）；hidden 顺序不变。
 * `dormantHidden` 只数真正 hidden 且 [workspaceIsDormant] 的组（横幅「不活跃 N 个」口径）。
 * @param {Array<any>} groups 已按当前排序档排好序的工作区分组（非 inactive）
 * @param {number} limit `state.workspaceLimit`（0/缺省 = 一页）
 * @param {{nowMs?:number, activePath?:string}} [ctx]
 */
export function workspaceHotZone(groups, limit = WORKSPACE_PAGE_SIZE, ctx = {}) {
  const pageSize = Math.max(1, Math.trunc(Number(limit) || WORKSPACE_PAGE_SIZE));
  const nowMs = Number.isFinite(Number(ctx?.nowMs)) ? Number(ctx.nowMs) : Date.now();
  const activePath = normalizeWorkspacePath(ctx?.activePath);
  const isHot = (group) => {
    const path = normalizeWorkspacePath(group?.path);
    if (activePath && path === activePath) return true;
    if (Number(group?.live) > 0) return true;
    const used = workspaceLastUsedMs(group);
    return used > 0 && sameLocalDay(used, nowMs);
  };
  const visible = [];
  const hidden = [];
  const list = Array.isArray(groups) ? groups : [];
  list.forEach((group, index) => {
    if (index < pageSize || isHot(group)) visible.push(group);
    else hidden.push(group);
  });
  const dormantHidden = hidden.filter((group) => workspaceIsDormant(group, nowMs));
  return { visible, hidden, dormantHidden };
}

/**
 * 一级横幅文案：`n > 0` 逐字 `加载更早工作区（不活跃 N 个）`；
 * 0（或坏值按 0）不带「不活跃 0 个」后缀，只显示 `加载更早工作区`。
 */
export function workspaceOlderLabel(dormantCount) {
  const n = Number.isFinite(Number(dormantCount)) ? Math.max(0, Math.trunc(Number(dormantCount))) : 0;
  return n > 0 ? t("workspaces.loadOlderDormant", { n }) : t("workspaces.loadOlder");
}

/** 工作区是否还有更早（`/v1/workspaces` 的 total/truncated 与已放下的条数对比）。 */
export function hasOlderWorkspaces(total, rendered, truncated = false) {
  if (truncated) return true;
  return Number.isFinite(Number(total)) && Number(total) > (Number(rendered) || 0);
}

/**
 * 非搜索态：首屏没载入会话的工作区也要有组头（形状与 `inactiveWorkspaceGroups` 一致，`rows: []`）。
 * 跳过 `inactive === true` 的工作区（折叠段另有 `inactiveWorkspaceGroups`）与已有会话行的组。
 * @param {Array<any>} workspaces `state.workspaces`
 * @param {string[]} [existingPaths] 已经有会话行的组路径
 */
export function workspaceOnlyGroups(workspaces, existingPaths = []) {
  const seen = new Set((Array.isArray(existingPaths) ? existingPaths : []).map((p) => normalizeWorkspacePath(p)));
  const out = [];
  for (const w of sortWorkspacesByLastUsed(workspaces)) {
    if (w?.inactive === true || w?.exists === false) continue;
    const path = normalizeWorkspacePath(w?.path);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    out.push({
      path,
      cwd: path,
      rows: [],
      sessions: Number.isFinite(Number(w?.sessions)) ? Number(w.sessions) : null,
      live: Number.isFinite(Number(w?.live)) ? Number(w.live) : null,
      lastUsedAt: typeof w?.lastUsedAt === "string" ? w.lastUsedAt : null,
    });
  }
  return out;
}

/**
 * 工作区排序三档（PLAN ui-r18 §1，跨端规范 X7）：与安卓 `WorkspaceSort.kt` 逐字同口径。
 * 循环顺序固定：最近活跃 → 客户端交互 → 工作区体积；默认 = 客户端交互（保持 R4「组序不自己跳」）。
 */
export const WORKSPACE_SORT_MODES = [
  { id: "recent", key: "workspaces.sortRecent" },
  { id: "interaction", key: "workspaces.sortInteraction" },
  { id: "size", key: "workspaces.sortSize" },
];

export const DEFAULT_WORKSPACE_SORT = "interaction";

/** 坏值 / 缺失 / 老版本没存过 ⇒ 回落默认（解析口径只在这一点，不在各处重复）。 */
export function workspaceSortModeOf(raw) {
  const id = String(raw ?? "").trim().toLowerCase();
  return WORKSPACE_SORT_MODES.some((m) => m.id === id) ? id : DEFAULT_WORKSPACE_SORT;
}

/** 下一档（循环）。 */
export function nextWorkspaceSortMode(mode) {
  const id = workspaceSortModeOf(mode);
  const index = WORKSPACE_SORT_MODES.findIndex((m) => m.id === id);
  return WORKSPACE_SORT_MODES[(index + 1) % WORKSPACE_SORT_MODES.length].id;
}

/** 排序键的无障碍文案（单一来源；网页 / 安卓同形状：`排序：<label>`）。 */
export function workspaceSortLabel(mode) {
  const id = workspaceSortModeOf(mode);
  const found = WORKSPACE_SORT_MODES.find((m) => m.id === id) ?? WORKSPACE_SORT_MODES[1];
  return t("workspaces.sortLabel", { label: t(found.key) });
}

/** 当前档位短标签（按钮旁边的小字）。 */
export function workspaceSortShortLabel(mode) {
  const id = workspaceSortModeOf(mode);
  return t((WORKSPACE_SORT_MODES.find((m) => m.id === id) ?? WORKSPACE_SORT_MODES[1]).key);
}

/** 客户端交互 LRU 上限（与 `touchRecentWorkspace` 缺省一致；对齐安卓 prefs `recentCwds` 语义）。 */
export const RECENT_WORKSPACES_CAP = 12;
/** 会话交互 LRU 上限（按工作区组内活跃会话排序输入，足够覆盖常用会话）。 */
export const RECENT_SESSIONS_CAP = 64;

/** 交互 LRU 公共实现：把 [key] 提到最前、去重、按上限裁剪（不改入参）。 */
function touchRecentKey(list, key, cap) {
  const current = Array.isArray(list) ? list : [];
  const p = String(key ?? "").trim();
  if (!p) return current.slice();
  const limit = Math.max(1, Math.trunc(Number(cap) || 12));
  return [p, ...current.filter((x) => x !== p)].slice(0, limit);
}

/**
 * 客户端最近交互顺序（LRU）：把 [path] 提到最前，去重，上限 [cap]。
 * 「按客户端最近交互排序」的唯一输入（与服务端时间戳无关）。纯函数（不改入参）。
 */
export function touchRecentWorkspace(list, path, cap = 12) {
  return touchRecentKey(list, path, cap);
}

/** 会话最近交互顺序（LRU，最近在前）：interaction 档组内活跃会话排序输入，纯函数（不改入参）。 */
export function touchRecentSession(list, id, cap = RECENT_SESSIONS_CAP) {
  return touchRecentKey(list, id, cap);
}

/**
 * 解析持久化的路径顺序列表（交互 LRU / 上一版组序）：
 * - 本版格式 = JSON 字符串数组；数组入参也接受；
 * - 旧版/手工/安卓 prefs 形态 = 换行分隔路径（每行一个，只认 `/` 或 `~/` 开头，避免把坏字符串当路径）；
 * - 坏值/非字符串元素/相对垃圾串丢弃、POSIX 归一去重、保序。纯函数（不改入参）。
 */
function parseStoredWorkspacePaths(raw) {
  const isPathLike = (item) => {
    if (typeof item !== "string") return false;
    const text = item.trim();
    return text.startsWith("/") || text.startsWith("~/");
  };
  if (Array.isArray(raw)) return parsePathList(raw.filter(isPathLike));
  if (typeof raw !== "string") return [];
  const text = raw.trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsePathList(parsed.filter(isPathLike)) : [];
  } catch {
    const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(isPathLike);
    return parsePathList(lines);
  }
}

/** 解析最近交互工作区列表（旧格式迁移 + 坏值兜底 + 上限裁剪）；缺省/坏值回落空表。 */
export function parseRecentWorkspaces(raw, cap = RECENT_WORKSPACES_CAP) {
  const limit = Math.max(1, Math.trunc(Number(cap) || RECENT_WORKSPACES_CAP));
  return parseStoredWorkspacePaths(raw).slice(0, limit);
}

/** 解析上一版工作区组序（交互档兜底）；旧换行格式与坏值同上。 */
export function parseWorkspaceOrder(raw) {
  return parseStoredWorkspacePaths(raw);
}

/** 路径顺序列表 → localStorage 字符串（归一化 JSON 数组）。 */
export function serializeWorkspaceOrder(list) {
  return JSON.stringify(parsePathList(list));
}

/**
 * 升级后首次加载/没有持久交互历史时的初始组序（与安卓 `WorkspaceSort.kt#initialWorkspaceOrder` 同口径）：
 * 组会话数降序 → 最近使用（服务端 `lastUsedAt` 与组内最新会话取大）降序 → path 升序；未分类不进入。
 * 为什么不按字典序：升级后首次载入若退化成 path 升序，`.pi/.../pi-2860-*` 这类零星测试工作区会压过
 * 会话多的高频真实工作区；按「体积优先」先把高频工作区立成上一版组序基线，之后由用户交互/持久顺序接管。
 * @param {Array<any>} workspaces `/v1/workspaces.workspaces`（可缺）
 * @param {Array<any>} sessions 会话行（可缺）
 * @returns {string[]} 归一化 path 列表
 */
export function initialWorkspaceOrder(workspaces = [], sessions = []) {
  const stats = new Map();
  const ensure = (rawPath) => {
    const path = normalizeWorkspacePath(rawPath);
    if (!path) return null;
    if (!stats.has(path)) stats.set(path, { path, serverCount: null, localCount: 0, lastUsedMs: 0 });
    return stats.get(path);
  };
  for (const row of Array.isArray(workspaces) ? workspaces : []) {
    if (!row || typeof row !== "object" || row.exists === false) continue;
    const entry = ensure(row.path);
    if (!entry) continue;
    const count = Number(row.sessions);
    if (Number.isFinite(count)) entry.serverCount = Math.max(entry.serverCount ?? 0, count);
    const used = Date.parse(row.lastUsedAt ?? "");
    if (Number.isFinite(used)) entry.lastUsedMs = Math.max(entry.lastUsedMs, used);
  }
  for (const row of Array.isArray(sessions) ? sessions : []) {
    if (!row || typeof row !== "object" || row.cwdExists === false) continue;
    const entry = ensure(row.cwd);
    if (!entry) continue;
    entry.localCount += 1;
    const used = Date.parse(row.updatedAt ?? "");
    if (Number.isFinite(used)) entry.lastUsedMs = Math.max(entry.lastUsedMs, used);
  }
  return [...stats.values()]
    .map((entry) => ({ ...entry, count: Math.max(entry.serverCount ?? 0, entry.localCount) }))
    .sort((a, b) => (b.count - a.count) || (b.lastUsedMs - a.lastUsedMs) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((entry) => entry.path);
}

/** 客户端交互顺序 = activePath → recentWorkspaces（都被归一化、去重）。 */
function interactionOrderOf(ctx) {
  const out = [];
  const push = (raw) => {
    const p = normalizeWorkspacePath(raw);
    if (p && !out.includes(p)) out.push(p);
  };
  push(ctx?.activePath);
  for (const p of ctx?.recentWorkspaces ?? []) push(p);
  return out;
}

function indexOfOrder(list, path) {
  const i = list.indexOf(path);
  return i < 0 ? Number.POSITIVE_INFINITY : i;
}

/**
 * 按模式比较两个工作区分组（PLAN ui-r18 §1）。
 * - `recent`：`lastUsedAt` 降序；若 ctx 提供提交式 `recentWorkspaceRanks` 则优先用它（未列出的才回落 lastUsedAt）；
 * - `interaction`：交互顺序（activePath → recentWorkspaces）升序；
 * - `size`：组会话数降序 → `lastUsedAt` 降序；
 * 平手一律「上一版相对位置 → path 升序」（确定性，新组不插队）。未分类固定最后。
 */
export function compareWorkspaceGroupsBy(mode, a, b, ctx = {}) {
  const id = workspaceSortModeOf(mode);
  const ap = normalizeWorkspacePath(a?.path);
  const bp = normalizeWorkspacePath(b?.path);
  const aUncategorized = !ap;
  const bUncategorized = !bp;
  if (aUncategorized !== bUncategorized) return aUncategorized ? 1 : -1;
  if (id === "recent") {
    const frozen = ctx?.recentWorkspaceRanks;
    const rankOf = (rawPath, group) => {
      if (frozen instanceof Map && frozen.has(rawPath)) return Number(frozen.get(rawPath)) || 0;
      if (frozen && typeof frozen === "object" && Object.prototype.hasOwnProperty.call(frozen, rawPath)) {
        return Number(frozen[rawPath]) || 0;
      }
      return groupLastUsedMs(group);
    };
    const used = rankOf(bp, b) - rankOf(ap, a);
    if (used !== 0) return used;
  } else if (id === "interaction") {
    const order = interactionOrderOf(ctx);
    const ai = indexOfOrder(order, ap);
    const bi = indexOfOrder(order, bp);
    if (ai !== bi) return ai < bi ? -1 : 1;
  } else {
    const sessions = groupSessionCount(b) - groupSessionCount(a);
    if (sessions !== 0) return sessions;
    const used = groupLastUsedMs(b) - groupLastUsedMs(a);
    if (used !== 0) return used;
  }
  const prev = Array.isArray(ctx?.previousOrder) ? ctx.previousOrder : [];
  const ai = indexOfOrder(prev, ap);
  const bi = indexOfOrder(prev, bp);
  if (ai !== bi) return ai < bi ? -1 : 1;
  if (ap === bp) return 0;
  return ap < bp ? -1 : 1;
}

/**
 * 兼容旧单参调用：`compareWorkspaceGroups(a,b)` = 「工作区体积」档（W2 的历史口径）。
 * 新代码用 `compareWorkspaceGroupsBy(mode, a, b, ctx)`。
 */
export function compareWorkspaceGroups(a, b) {
  return compareWorkspaceGroupsBy("size", a, b, {});
}

/**
 * 排好序的分组（不改入参；「未分类」组固定最后）。
 * @param {Array<any>} groups
 * @param {"recent"|"interaction"|"size"} [mode] 缺省 = [DEFAULT_WORKSPACE_SORT]
 * @param {{activePath?:string, recentWorkspaces?:string[], previousOrder?:string[]}} [ctx]
 */
export function sortWorkspaceGroups(groups, mode = DEFAULT_WORKSPACE_SORT, ctx = {}) {
  return [...(groups ?? [])].sort((a, b) => compareWorkspaceGroupsBy(mode, a, b, ctx));
}

/**
 * 按冻结的展示顺序排列工作区分组（interaction 档快照，纯函数、不改入参）：
 * - 快照里出现的组按快照下标排列；
 * - 快照外的新组不插队（排在有快照的组之后，彼此按 path 升序）；未分类固定最后。
 * 这样「只在分组视图切换/刷新时重排工作区」不因新会话、live 时间戳或选择会话而抖动。
 */
export function applyFrozenWorkspaceOrder(groups, frozenOrder = []) {
  const rank = new Map();
  (Array.isArray(frozenOrder) ? frozenOrder : []).forEach((raw, index) => {
    const p = normalizeWorkspacePath(raw);
    if (p && !rank.has(p)) rank.set(p, index);
  });
  return [...(Array.isArray(groups) ? groups : [])].sort((a, b) => {
    const ap = normalizeWorkspacePath(a?.path);
    const bp = normalizeWorkspacePath(b?.path);
    const aUncategorized = !ap;
    const bUncategorized = !bp;
    if (aUncategorized !== bUncategorized) return aUncategorized ? 1 : -1;
    const ar = rank.has(ap) ? rank.get(ap) : Number.POSITIVE_INFINITY;
    const br = rank.has(bp) ? rank.get(bp) : Number.POSITIVE_INFINITY;
    if (ar !== br) return ar - br;
    if (ap === bp) return 0;
    return ap < bp ? -1 : 1;
  });
}

// ---------- 工作区「不活跃」标记（mobile-ux-r1 契约 A，服务端 `/v1/workspaces.inactive`） ----------

/** 不活跃折叠段的标题前缀（`已标记不活跃（N）`）；`let` 是活绑定，语言切换时由 `onLocaleChange` 刷新。 */
export let INACTIVE_SECTION_LABEL = t("workspaces.inactiveSection");
onLocaleChange(() => {
  INACTIVE_SECTION_LABEL = t("workspaces.inactiveSection");
});

/** 折叠段标题：逐字 `已标记不活跃（N）`，N = 段内工作区数（坏值按 0）。 */
export function inactiveSectionTitle(count) {
  const n = Number.isFinite(Number(count)) ? Math.max(0, Math.trunc(Number(count))) : 0;
  return t("workspaces.inactiveSectionTitle", { n });
}

/** 工作区组头 ⋮ 菜单项文案：未标记时「标记为不活跃」，已标记时「取消不活跃标记」。 */
export function inactiveMenuLabel(inactive) {
  return inactive ? t("workspaces.unmarkInactive") : t("workspaces.markInactive");
}

/**
 * 某个工作区（按归一化路径）在 `/v1/workspaces` 里是否被标记为不活跃。
 * 数据源只信服务端 `inactive` 字段：旧服务端缺该字段 / 非布尔 true ⇒ 一律 false（不崩、不隐藏）。
 * @param {Array<{path?:string,inactive?:boolean}>} workspaces
 * @param {string} rawPath
 */
export function workspaceIsInactive(workspaces, rawPath) {
  const path = normalizeWorkspacePath(rawPath);
  if (!path) return false;
  for (const w of Array.isArray(workspaces) ? workspaces : []) {
    if (w?.inactive !== true) continue;
    if (normalizeWorkspacePath(w?.path) === path) return true;
  }
  return false;
}

/**
 * 不活跃折叠段里缺会话行的组：`/v1/workspaces` 标了 `inactive:true`、但首屏 `FIRST_PAGE_LIMIT`
 * 还没载入它任何一条会话的工作区，也要在折叠段里露面（只带组头，数字取服务端口径）。
 * 形状与 `workspaceHitGroups` 一致（`rows: []`）。
 * @param {Array<any>} workspaces `/v1/workspaces` 的 `workspaces`
 * @param {string[]} [existingPaths] 已经有会话行的组路径（去重，避免同一工作区画两遍）
 */
/** 本地路径偏好列表（localWorkspaces / hiddenWorkspaces）解析：JSON 数组或数组；坏值/非字符串丢弃并 POSIX 归一、去重。 */
export function parsePathList(raw) {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      value = [];
    }
  }
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(value) ? value : []) {
    const path = normalizeWorkspacePath(item);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    out.push(path);
  }
  return out;
}

/** 路径列表 → localStorage 字符串（JSON 数组）。 */
export function serializePathList(list) {
  return JSON.stringify(parsePathList(list));
}

/**
 * 本地工作区登记（N4 新建分组带目录）：保留原顺序并在末尾追加新路径，归一去重、坏值丢弃。
 * 复用 [parsePathList] 的归一/去重（append 后整体过一遍即得「原顺序 + 新增」清单）。
 */
export function addLocalWorkspacePaths(localPaths, rawPaths) {
  const base = parsePathList(localPaths);
  const added = Array.isArray(rawPaths) ? rawPaths : [];
  return parsePathList([...base, ...added]);
}

/** 从 hidden 列表里移除给定路径（N4：登记为本地工作区时同时恢复被隐藏的同路径）。 */
export function removeHiddenWorkspacePaths(hiddenPaths, rawPaths) {
  const drop = new Set(parsePathList(rawPaths));
  return parsePathList(hiddenPaths).filter((p) => !drop.has(p));
}

/** 工作区路径末段名（`/a/b` → `b`；根 `/` 保留 `/`）。 */
function workspaceBaseName(path) {
  return path.split("/").filter(Boolean).pop() ?? path;
}

/**
 * 服务端 + 本地工作区合并（dual-client-align-r2 B-17；U9=web 补；同参对齐安卓 WorkspaceSort）：
 * 按归一化 path 去重（服务端优先，local 只补缺，不覆盖服务端 sessions），本地新增行 sessions=0；
 * activeCwd 不在结果行里时回退首行 path（无行则空串）。返回 `{rows:[{path,name,sessions}], activeCwd}`。
 * @param {Array<{path:string,name?:string,sessions?:number}>} server
 * @param {Array<{path:string,name?:string}>} local
 * @param {string} [activeCwd]
 * @returns {{rows:Array<{path:string,name:string,sessions:number}>, activeCwd:string}}
 */
export function mergeWorkspaces(server = [], local = [], activeCwd = "") {
  const rows = [];
  const seen = new Set();
  const add = (row, fromServer) => {
    const path = normalizeWorkspacePath(row?.path);
    if (!path || seen.has(path)) return;
    seen.add(path);
    const sessions = Number(row?.sessions);
    rows.push({
      path,
      name: typeof row?.name === "string" && row.name ? row.name : workspaceBaseName(path),
      sessions: fromServer && Number.isFinite(sessions) ? sessions : 0,
    });
  };
  for (const row of Array.isArray(server) ? server : []) add(row, true);
  for (const row of Array.isArray(local) ? local : []) add(row, false);
  const wanted = normalizeWorkspacePath(activeCwd);
  const active = wanted && seen.has(wanted) ? wanted : rows[0]?.path ?? "";
  return { rows, activeCwd: active };
}

/**
 * 抽屉工作区列表合并（web 侧接线）：服务端行原样保留（按 hidden 过滤），本地路径按 mergeWorkspaces 补缺。
 * 本地新增行只带 `{path,name,sessions}`，服务端行对象字段（live/lastUsedAt/inactive…）不动。
 * 已迁移（服务端 `exists===false`）路径与「无服务端行且无有效会话」的本地占位路径不进普通列表
 * （由 `collectMigratedWorkspaces` 收口展示）；`sessions` 未提供（非会话列表调用）时不判本地占位。
 * `groupPaths`（自定义分组成员路径）是用户显式选定的目录：即使还没建立会话（无服务端工作区行/有效会话），
 * 也保留在普通列表里（否则新建分组后未发言的目录会被判占位/消失）。
 * @param {Array<any>} serverRows `/v1/workspaces` 行
 * @param {string[]} localPaths 本地新建工作区路径
 * @param {string[]} hiddenPaths 已隐藏工作区路径
 * @param {string} [activeCwd]
 * @param {Array<any>|null} [sessions] 会话行（提供时才过滤无有效会话的本地占位路径）
 * @param {string[]} [groupPaths] 自定义分组成员路径（豁免本地占位过滤）
 * @returns {Array<any>}
 */
export function mergeWorkspaceList(serverRows, localPaths = [], hiddenPaths = [], activeCwd = "", sessions = null, groupPaths = []) {
  const hidden = new Set(parsePathList(hiddenPaths));
  const rows = Array.isArray(serverRows) ? serverRows : [];
  const server = rows.filter(
    (row) => row && typeof row.path === "string" && row.exists !== false && !hidden.has(normalizeWorkspacePath(row.path)),
  );
  const existing = new Set(server.map((row) => normalizeWorkspacePath(row.path)));
  const missing = new Set(rows.filter((row) => row && typeof row.path === "string" && row.exists === false).map((row) => normalizeWorkspacePath(row.path)));
  const hasSessionInfo = Array.isArray(sessions);
  const validSession = new Set((hasSessionInfo ? sessions : []).filter((row) => row && row.cwdExists !== false).map((row) => normalizeWorkspacePath(row.cwd)));
  const grouped = new Set(parsePathList(groupPaths));
  const local = parsePathList(localPaths)
    .filter((path) => !hidden.has(path) && !missing.has(path))
    .filter((path) => !(hasSessionInfo && !existing.has(path) && !validSession.has(path) && !grouped.has(path)));
  const merged = mergeWorkspaces(server, local.map((path) => ({ path })), activeCwd).rows;
  const serverByPath = new Map(server.map((row) => [normalizeWorkspacePath(row.path), row]));
  return merged
    .filter((row) => !hidden.has(row.path))
    .map((row) => {
      const base = serverByPath.get(row.path);
      if (!base) return row;
      return { ...base, path: row.path, name: base.name || row.name, sessions: Number.isFinite(Number(base.sessions)) ? Number(base.sessions) : row.sessions };
    });
}

/**
 * 已迁移 / 占位工作区收集（纯函数，不改入参）：普通列表只放可用工作区，这里收口不该被静默丢弃的引用。
 * - `migrated`：`/v1/workspaces` 行 `exists === false`（目录已不存在/已迁移），或会话行 `cwdExists === false` 的 cwd；
 * - `placeholder`：本地登记路径（localWorkspaces）既不在服务端可用工作区、也没有有效会话（`cwdExists !== false`）；
 * - `active`：当前会话所在工作区即使目录已不存在也保留并标 `active:true`（清理时也不丢）。
 * `trusted=false`（服务端工作区表不可信）时跳过 localPaths 占位判定，避免断网把本地工作区全判成占位。
 * `groupPaths`（自定义分组成员路径）即使无会话也不判 placeholder（用户显式选入分组的目录不是失效占位）。
 * @param {{serverRows?:Array<any>, localPaths?:string[]|string, sessions?:Array<any>, activePath?:string, trusted?:boolean, groupPaths?:string[]}} [opts]
 * @returns {Array<{path:string,name:string,kind:"migrated"|"placeholder",sessions:number,lastUsedAt:string|null,active:boolean}>}
 */
export function collectMigratedWorkspaces({ serverRows = [], localPaths = [], sessions = [], activePath = "", trusted = true, groupPaths = [] } = {}) {
  const rows = Array.isArray(serverRows) ? serverRows : [];
  const list = Array.isArray(sessions) ? sessions : [];
  const serverByPath = new Map();
  for (const row of rows) {
    const p = normalizeWorkspacePath(row?.path);
    if (p) serverByPath.set(p, row);
  }
  const existing = new Set();
  const missing = new Set();
  for (const [p, row] of serverByPath) {
    if (row?.exists === false) missing.add(p);
    else existing.add(p);
  }
  const validSession = new Set();
  const sessionCount = new Map();
  const sessionLastUsed = new Map();
  const sessionMissing = new Set();
  for (const row of list) {
    const p = normalizeWorkspacePath(row?.cwd);
    if (!p) continue;
    sessionCount.set(p, (sessionCount.get(p) ?? 0) + 1);
    if (typeof row?.updatedAt === "string" && row.updatedAt && !sessionLastUsed.has(p)) sessionLastUsed.set(p, row.updatedAt);
    if (row?.cwdExists === false) sessionMissing.add(p);
    else validSession.add(p);
  }
  const active = normalizeWorkspacePath(activePath);
  const entries = new Map();
  const add = (rawPath, kind) => {
    const p = normalizeWorkspacePath(rawPath);
    if (!p) return;
    if (entries.has(p)) {
      if (kind === "migrated") entries.get(p).kind = "migrated";
      return;
    }
    const row = serverByPath.get(p);
    const name = typeof row?.name === "string" && row.name ? row.name : (p.split("/").filter(Boolean).pop() ?? p);
    entries.set(p, {
      path: p,
      name,
      kind,
      sessions: Number.isFinite(Number(row?.sessions)) ? Number(row.sessions) : (sessionCount.get(p) ?? 0),
      lastUsedAt: typeof row?.lastUsedAt === "string" ? row.lastUsedAt : (sessionLastUsed.get(p) ?? null),
      active: p === active,
    });
  };
  for (const p of missing) add(p, "migrated");
  for (const p of sessionMissing) if (!existing.has(p)) add(p, "migrated");
  if (trusted) {
    const grouped = new Set(parsePathList(groupPaths));
    for (const p of parsePathList(localPaths)) {
      if (grouped.has(p)) continue;
      if (existing.has(p) || validSession.has(p) || missing.has(p) || sessionMissing.has(p)) continue;
      add(p, "placeholder");
    }
  }
  return [...entries.values()].sort((a, b) =>
    Number(b.active) - Number(a.active) ||
    (a.kind === b.kind ? 0 : a.kind === "migrated" ? -1 : 1) ||
    (Date.parse(b.lastUsedAt ?? "") || 0) - (Date.parse(a.lastUsedAt ?? "") || 0) ||
    (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function inactiveWorkspaceGroups(workspaces, existingPaths = []) {
  const seen = new Set((Array.isArray(existingPaths) ? existingPaths : []).map((p) => normalizeWorkspacePath(p)));
  const out = [];
  for (const w of Array.isArray(workspaces) ? workspaces : []) {
    if (w?.inactive !== true || w?.exists === false) continue;
    const path = normalizeWorkspacePath(w?.path);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    out.push({
      path,
      cwd: path,
      rows: [],
      sessions: Number.isFinite(Number(w?.sessions)) ? Number(w.sessions) : null,
      live: Number.isFinite(Number(w?.live)) ? Number(w.live) : null,
      lastUsedAt: typeof w?.lastUsedAt === "string" ? w.lastUsedAt : null,
    });
  }
  return out;
}
