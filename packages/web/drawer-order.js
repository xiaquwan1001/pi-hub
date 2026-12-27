// 抽屉 interaction 档展示顺序快照（DOM-free 的模块级状态小件）：
// 工作区顺序只在分组视图切换/首载/刷新/排序档切换时重排；工作区内会话顺序只在分组切换或该工作区
// 展开/折叠时重排。选择会话、live 时间戳更新只记录交互顺序，不立即改展示顺序。
import {
  applyFrozenWorkspaceOrder, DEFAULT_WORKSPACE_SORT, normalizeWorkspacePath, sortWorkspaceGroups,
  touchRecentSession, workspaceSortModeOf,
} from "./workspaces.js";
import { orderInteractionGroupRows, sortGroupRows } from "./model-status.js";
import { pinnedFirst } from "./pins.js";

const ORDER = {
  /** 客户端最近交互会话 LRU（最近在前）：交互档活跃会话排序输入。 */
  recentSessions: [],
  workspaceOrder: [],
  workspaceTab: null,
  workspaceMode: null,
  sessionOrder: {},
  sessionTab: null,
};

/** 让展示顺序快照失效（下次 renderDrawer 才重排）。 */
export function invalidateInteractionOrder({ workspace = false, sessions = false, sessionPath = "" } = {}) {
  if (workspace) {
    ORDER.workspaceOrder = [];
    ORDER.workspaceTab = null;
  }
  if (sessionPath) {
    if (ORDER.sessionOrder && typeof ORDER.sessionOrder === "object") delete ORDER.sessionOrder[sessionPath];
  } else if (sessions) {
    ORDER.sessionOrder = {};
    ORDER.sessionTab = null;
  }
}

/** 记录一次会话交互（只改 LRU，不立即触发重排）。 */
export function rememberRecentSession(id) {
  ORDER.recentSessions = touchRecentSession(ORDER.recentSessions, id);
}

/** renderDrawer 开头同步：排序档或分组视图变化 ⇒ 对应快照失效。 */
export function syncInteractionOrder({ mode, tab, searching = false }) {
  const modeId = workspaceSortModeOf(mode);
  if (modeId !== ORDER.workspaceMode) {
    ORDER.workspaceMode = modeId;
    invalidateInteractionOrder({ workspace: true, sessions: true });
  }
  if (tab !== ORDER.sessionTab) {
    ORDER.sessionTab = tab;
    ORDER.sessionOrder = {};
    if (!searching) invalidateInteractionOrder({ workspace: true });
  }
}

export function interactionSessionOrder() {
  return ORDER.recentSessions;
}

export function sessionDisplayOrderMap() {
  return ORDER.sessionOrder;
}

export function workspaceDisplayOrderTab() {
  return ORDER.workspaceTab;
}

export function commitWorkspaceDisplayOrder(paths, tab) {
  ORDER.workspaceOrder = Array.isArray(paths) ? paths : [];
  ORDER.workspaceTab = tab;
}

/** interaction 档是否有可用冻结组序（快照与当前可见组有交集）；其他档或搜索态不启用。 */
export function interactionWorkspaceFrozen(mode, searching, groups) {
  const modeId = workspaceSortModeOf(mode);
  if (modeId !== "interaction" || searching) return { eligible: false, usable: false, frozen: [] };
  const frozen = ORDER.workspaceOrder;
  const frozenPaths = frozen.map((p) => normalizeWorkspacePath(p)).filter(Boolean);
  const candidate = new Set((Array.isArray(groups) ? groups : []).map((g) => normalizeWorkspacePath(g?.path)));
  return {
    eligible: true,
    usable: frozenPaths.length > 0 && frozenPaths.some((p) => candidate.has(p)),
    frozen,
  };
}

/** 按冻结顺序安排工作区列表（不可用时原样返回 fallback 排序结果）。 */
export function orderWorkspaceGroupsForDisplay(fallbackGroups, frozenState) {
  if (!frozenState?.usable) return fallbackGroups;
  return applyFrozenWorkspaceOrder(fallbackGroups, frozenState.frozen);
}

/**
 * 会话 → 工作区分组（W2）：分组键是**归一化 cwd**（与服务端 `normalizeWorkspacePath` 同一套 POSIX 折叠），
 * 组序交给 model.js 的 `sortWorkspaceGroups(groups, mode, ctx)`（ui-r18 T3 / 跨端 X7）：
 * 最近活跃 / 客户端交互 / 工作区体积三档，未分类固定最后。
 * 组头数字只用服务端 `/v1/workspaces.sessions`（磁盘行数口径）；接口不可达时 `sessions: null`，
 * 渲染端退回本地行数，**绝不**把 `sessions + live` 相加（同一 live 会话在两个计数器里各算一次，WEB-AUDIT P1-1）。
 * @param {Array<any>} sessions `/v1/sessions` 的行
 * @param {Array<any>} [workspaces] `/v1/workspaces.workspaces`（不可达时为空数组）
 * @param {{activePath?:string, recentWorkspaces?:string[], previousOrder?:string[]}} [ctx]
 */
export function groupSessions(sessions, workspaces = [], ctx = {}) {
  const byPath = new Map();
  for (const s of sessions) {
    // 「未分类」组用空串当键：没有 cwd 的会话不知道属于哪个工作区（与服务端 `normalizeWorkspacePath` 的丢弃口径同源）
    const path = normalizeWorkspacePath(s.cwd);
    if (!byPath.has(path)) byPath.set(path, []);
    byPath.get(path).push(s);
  }
  const server = new Map((workspaces ?? []).map((w) => [normalizeWorkspacePath(w?.path), w]));
  const groups = [...byPath.entries()].map(([path, rows]) => {
    const stat = server.get(path) ?? null;
    const newest = rows.reduce((max, row) => Math.max(max, Date.parse(row.updatedAt) || 0), 0);
    const sortMode = workspaceSortModeOf(ctx.mode);
    let orderedRows;
    if (sortMode === "recent") {
      orderedRows = sortGroupRows(rows, ctx);
    } else if (sortMode === "interaction") {
      // interaction 档：固定调度（活跃先于完成，活跃按交互顺序/更新时间），只在快照失效时重排。
      const frozen = ctx.sessionDisplayOrder && typeof ctx.sessionDisplayOrder === "object"
        ? ctx.sessionDisplayOrder[path] ?? []
        : [];
      const result = orderInteractionGroupRows(rows, frozen, ctx);
      if (ctx.sessionDisplayOrder && typeof ctx.sessionDisplayOrder === "object") {
        ctx.sessionDisplayOrder[path] = result.order;
      }
      orderedRows = result.rows;
    } else {
      orderedRows = rows.slice().sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    }
    return {
      path,
      // 组头/新建会话用的 cwd：未分类组是空串，`workspaceHeader("")` 会给占位文案
      cwd: path,
      rows: pinnedFirst(orderedRows, (ctx.pinnedSessions ?? []), (row) => row.id),
      sessions: stat && Number.isFinite(Number(stat.sessions)) ? Number(stat.sessions) : null,
      live: stat && Number.isFinite(Number(stat.live)) ? Number(stat.live) : null,
      lastUsedAt: stat?.lastUsedAt ?? (newest ? new Date(newest).toISOString() : null),
    };
  });
  return sortWorkspaceGroups(groups, ctx.mode ?? DEFAULT_WORKSPACE_SORT, ctx);
}
