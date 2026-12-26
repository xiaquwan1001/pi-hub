// 组头状态指示器（platform-intent-r1 B-3，纯函数）：与安卓
// `WorkspaceHeader.kt#workspaceHeaderIndicator` / `Ui.kt#workspaceGroupIndicator` 同优先级。
// 为什么单独一个模型层叶子：`drawer.js` 是 DOM 渲染层（A6 要求模型层 DOM-free），
// 整表渲染与 SSE patch（live-status.js）都只调用这里的判据，不各写一份分支。
"use strict";

import { liveLivenessOf, newestUnreadIdsByWorkspace, rowIsBusy } from "./model-status.js";
import { normalizeWorkspacePath } from "./workspaces.js";
import { workspaceInGroupTab } from "./workspace-groups.js";

/** 单行是否活跃/生成中（与安卓 `statusBadge==SPINNER || effectiveLiveness==active` 同口径）。 */
function rowActive(row) {
  return rowIsBusy(row) || liveLivenessOf(row) === "active";
}

/** 组里有没有活跃（active/生成中）会话：待唤醒（idle+parked）与不活跃**不算**；调用方传入当前 state/ctx。 */
export function groupHasActive(group, ctx = null) {
  if (!group?.cwd) return false;
  const source = ctx ?? {};
  const streaming = Boolean(source.streaming);
  const sessionId = source.sessionId ?? null;
  const liveSessions = Array.isArray(source.liveSessions) ? source.liveSessions : [];
  if (
    liveSessions.some(
      (row) => normalizeWorkspacePath(row?.cwd) === group.cwd && ((row?.id === sessionId && streaming) || rowActive(row)),
    )
  ) {
    return true;
  }
  return (group.rows ?? []).some((row) => (row?.id === sessionId && streaming) || rowActive(row));
}

/** 组里有没有已完成未读（绿点判据，与行内同一份 newestUnreadIdsByWorkspace）。 */
export function groupHasUnread(group, { readAtMs = {}, currentId = null } = {}) {
  if (!group || typeof group !== "object") return false;
  return newestUnreadIdsByWorkspace([group], { readAtMs, currentId }).size > 0;
}

/** 组头指示器（与安卓 workspaceGroupIndicator 同优先级）：活跃→streaming(蓝圈) / 未读→unread(绿点) / none。 */
export function groupIndicator(group, ctx = {}) {
  if (groupHasActive(group, ctx)) return "streaming";
  const readAtMs = ctx?.readAtMs ?? ctx?.readAt ?? {};
  const currentId = ctx?.currentId ?? ctx?.sessionId ?? null;
  if (groupHasUnread(group, { readAtMs, currentId })) return "unread";
  return "none";
}

/**
 * 分组切换条 chip 指示器（与组头同一把尺子）：该 tab 所含工作区里
 * 有活跃会话 → streaming（蓝点）/ 否则有已完成未读 → unread（绿点）/ 否则 none。
 * 「默认」只算了未归属分组的会话（与默认列表过滤同口径）；custom 组算其 paths 内会话。
 */
export function workspaceGroupTabIndicator(groups, tabId, ctx = {}) {
  const inTab = (rawPath) => workspaceInGroupTab(groups, tabId, rawPath);
  const rows = (Array.isArray(ctx.rows) ? ctx.rows : []).filter((row) => row && inTab(row.cwd));
  const liveSessions = (Array.isArray(ctx.liveSessions) ? ctx.liveSessions : []).filter(
    (row) => row && normalizeWorkspacePath(row.cwd) && inTab(row.cwd),
  );
  const streaming = Boolean(ctx.streaming);
  const sessionId = ctx.sessionId ?? null;
  const active = (row) => (row?.id === sessionId && streaming) || rowActive(row);
  if (liveSessions.some(active) || rows.some(active)) return "streaming";
  const readAtMs = ctx.readAtMs ?? ctx.readAt ?? {};
  const currentId = ctx.currentId ?? ctx.sessionId ?? null;
  const byCwd = new Map();
  for (const row of rows) {
    const cwd = normalizeWorkspacePath(row.cwd);
    if (!byCwd.has(cwd)) byCwd.set(cwd, []);
    byCwd.get(cwd).push(row);
  }
  const workspaces = [...byCwd].map(([cwd, list]) => ({ cwd, rows: list }));
  return newestUnreadIdsByWorkspace(workspaces, { readAtMs, currentId }).size > 0 ? "unread" : "none";
}
