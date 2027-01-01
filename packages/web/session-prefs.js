// 会话偏好与本机状态的小件（排序档/固定/分组/加载更早/新会话徽标）从 sessions.js 拆出：
// sessions.js 撞 800 行模块门；负责本地偏好、工作区对账与抽屉重画，不参与会话切换。
import { state, store, STORE_KEYS } from "./state.js";
import { toast } from "./net.js";
import { draftCwdOfKey } from "./compose.js";
import { statHostDir } from "./dir-browser.js";
import { t } from "./i18n.js";
import { NEW_BADGE_MS, newRowBadge, nextWorkspaceSortMode, parseCollapsedGroups, workspaceSortLabel, workspaceSortModeOf } from "./model.js";
import { cleanupSessionsByPaths, cleanupWorkspaceIndex, commitRecentActivity, reconcileWorkspaceIndex, refreshWorkspaceSortState } from "./model-status.js";
import { parsePinned, serializePinned } from "./pins.js";
import {
  addLocalWorkspacePaths, mergeWorkspaceList, removeHiddenWorkspacePaths,
  normalizeWorkspacePath, parsePathList, parseRecentWorkspaces, parseWorkspaceOrder,
  serializePathList, serializeWorkspaceOrder,
} from "./workspaces.js";
import { ALL_GROUP_TAB, effectiveGroupTab, parseWorkspaceGroups, serializeWorkspaceGroups, workspaceGroupPaths } from "./workspace-groups.js";
import { SETTINGS_STORE_KEYS } from "./model-settings.js";
import { applyWorkspaceSortButton, renderDrawer } from "./drawer.js";
import { invalidateInteractionOrder } from "./drawer-order.js";

/**
 * 工作区排序三档的当前态（ui-r18 T3，X7）：从 localStorage 读一次，坏值回落 interaction。
 * 持久化键是 [STORE_KEYS.workspaceSort]（与安卓 prefs `drawerSortMode` 语义同）。
 */
export function loadWorkspaceSortMode() {
  state.workspaceSortMode = workspaceSortModeOf(store(STORE_KEYS.workspaceSort));
  return state.workspaceSortMode;
}

/** 旧版本/历史遗留的交互顺序键（读到就迁到 [STORE_KEYS.recentWorkspaces]；旧键保留不删，回退旧版仍可用）。 */
const LEGACY_RECENT_WORKSPACES_KEY = "pihub.recentCwds";

/**
 * 工作区交互顺序从 localStorage 回放（升级/刷新保持排序，不再重置成空表）：
 * - `pihub.recentWorkspaces` = 客户端最近交互 LRU（旧键 `pihub.recentCwds` 缺新键时一次性迁移）；
 * - `pihub.workspaceOrder` = 上一版组序（交互档平手兜底）；
 * - 坏值/旧换行格式走 `parseRecentWorkspaces` / `parseWorkspaceOrder`（安全补全，不崩）。
 */
export function loadWorkspaceInteractionPrefs() {
  let rawRecent = store(STORE_KEYS.recentWorkspaces);
  let migrated = false;
  if (!rawRecent) {
    const legacy = store(LEGACY_RECENT_WORKSPACES_KEY);
    if (legacy) {
      rawRecent = legacy;
      migrated = true;
    }
  }
  state.recentWorkspaces = parseRecentWorkspaces(rawRecent);
  if (migrated && state.recentWorkspaces.length) {
    store(STORE_KEYS.recentWorkspaces, serializeWorkspaceOrder(state.recentWorkspaces));
  }
  state.workspaceOrder = parseWorkspaceOrder(store(STORE_KEYS.workspaceOrder));
  return { recentWorkspaces: state.recentWorkspaces, workspaceOrder: state.workspaceOrder };
}
/**
 * 工作区自定义分组（workspace-groups-r1）：从 localStorage 回放、归一化坏值（不崩不清别的键）。
 * 与安卓 prefs `workspaceGroups` 同口径（workspace-groups.js / WorkspaceGroups.kt）。
 */
export function loadWorkspaceGroupPrefs() {
  state.workspaceGroups = parseWorkspaceGroups(store(STORE_KEYS.workspaceGroups));
  const savedTab = store(STORE_KEYS.activeWorkspaceGroupTab) || ALL_GROUP_TAB;
  state.activeWorkspaceGroupTab = effectiveGroupTab(state.workspaceGroups, savedTab);
  return state.workspaceGroups;
}

/** 切换当前分组 tab 并落盘（F5 保持选中新建分组/自定义分组）。 */
export function setActiveWorkspaceGroupTab(tabId) {
  state.activeWorkspaceGroupTab = effectiveGroupTab(state.workspaceGroups, tabId || ALL_GROUP_TAB);
  store(STORE_KEYS.activeWorkspaceGroupTab, state.activeWorkspaceGroupTab);
  return state.activeWorkspaceGroupTab;
}


/**
 * 显式刷新（⟳）的本地状态全量回放：重读本地偏好/索引，并把页面级分组 tab 过滤复位到默认
 * （F5 保持上次选中的 tab，但刷新按钮要能看到别的分组/未分组里 TUI 新开的会话）。
 * 只读 localStorage 与内存 state，不碰服务端；调用方随后用 loadSessions() 重拉会话/工作区/live。
 */
export function resyncDrawerLocalState() {
  state.collapsedGroups = parseCollapsedGroups(store(STORE_KEYS.collapsedGroups));
  loadWorkspaceSortMode();
  loadWorkspaceInteractionPrefs();
  loadPinnedPrefsImpl();
  loadWorkspaceGroupPrefs();
  state.activeWorkspaceGroupTab = effectiveGroupTab(state.workspaceGroups, ALL_GROUP_TAB);
  store(STORE_KEYS.activeWorkspaceGroupTab, state.activeWorkspaceGroupTab);
  // 显式刷新 = 展示顺序快照重建提交点。
  invalidateInteractionOrder({ workspace: true, sessions: true });
}

/** 写回工作区自定义分组（唯一写入口：归一化 → state → localStorage）。 */
export function saveWorkspaceGroups(groups) {
  state.workspaceGroups = Array.isArray(groups) ? groups : [];
  store(STORE_KEYS.workspaceGroups, serializeWorkspaceGroups(state.workspaceGroups));
  state.activeWorkspaceGroupTab = effectiveGroupTab(state.workspaceGroups, state.activeWorkspaceGroupTab);
  store(STORE_KEYS.activeWorkspaceGroupTab, state.activeWorkspaceGroupTab);
  return state.workspaceGroups;
}

/** 切换下一档 + 写盘 + 重画抽屉（保搜索词与滚动位置，机制同 refreshSessionList）。 */
export function cycleWorkspaceSortMode() {
  const next = nextWorkspaceSortMode(state.workspaceSortMode);
  state.workspaceSortMode = next;
  store(STORE_KEYS.workspaceSort, next);
  applyWorkspaceSortButton();
  invalidateInteractionOrder({ workspace: true, sessions: true });
  renderDrawer();
  // dispatch-r12 §1.2d：排序键常驻长文案已去掉 ⇒ 切换时短暂气泡提示当前档位（约 1.5s 自动消失）。
  toast(workspaceSortLabel(next), 1500);
  return next;
}

/** 顶栏、抽屉与欢迎页共用本标签页的目录，最后才回退上次保存的偏好。 */
export const newSessionCwd = () => state.session?.cwd || draftCwdOfKey(state.draftKey) || store(STORE_KEYS.cwd) || null;

/** 新建会话、抽屉和分组共用：登记新路径并恢复被隐藏的目录。 */
export function registerLocalWorkspacePaths(paths) {
  const local = addLocalWorkspacePaths(parsePathList(store(SETTINGS_STORE_KEYS.localWorkspaces)), paths);
  store(SETTINGS_STORE_KEYS.localWorkspaces, serializePathList(local));
  const hidden = removeHiddenWorkspacePaths(parsePathList(store(SETTINGS_STORE_KEYS.hiddenWorkspaces)), paths);
  store(SETTINGS_STORE_KEYS.hiddenWorkspaces, serializePathList(hidden));
  state.workspaces = mergeWorkspaceList(state.workspaces, paths, hidden);
  state.migratedWorkspaces = state.migratedWorkspaces.filter((row) => !paths.includes(row.path));
}

/** 汇总接口只列有会话的目录。只补查缺席且未分组的本地目录，不把空目录当成失效占位。
 * 显式刷新失败时交给 refreshSessionList 报错，不能用不完整结果裁剪本地索引。 */
export async function localWorkspaceRows(serverRows, refresh) {
  const known = new Set(serverRows.map((row) => normalizeWorkspacePath(row?.path)));
  for (const path of workspaceGroupPaths(state.workspaceGroups)) known.add(path);
  const paths = parsePathList(store(SETTINGS_STORE_KEYS.localWorkspaces)).filter((path) => !known.has(path));
  const rows = [];
  for (let i = 0; i < paths.length; i += 4) {
    const checks = await Promise.all(paths.slice(i, i + 4).map((path) => {
      const check = statHostDir(path, { reuse: !refresh });
      return refresh ? check : check.catch(() => null);
    }));
    for (const dir of checks) {
      if (dir?.exists && dir.isDir) rows.push({ path: dir.path, sessions: 0, exists: true });
    }
  }
  return rows;
}

/** 当前活跃工作区路径（用于刷新对账时保留它，不因为首屏还没会话被误删）。 */
export function currentActiveWorkspacePath() {
  const row = state.sessions.find((item) => item.id === state.sessionId);
  return normalizeWorkspacePath(row?.cwd ?? state.session?.cwd ?? store(STORE_KEYS.cwd) ?? "");
}

/** 索引对账/占位清理共用的落盘与分组重建（唯一写入口）。 */
function writeWorkspaceIndexes(rec, groups) {
  store(SETTINGS_STORE_KEYS.localWorkspaces, serializePathList(rec.localPaths));
  store(SETTINGS_STORE_KEYS.hiddenWorkspaces, serializePathList(rec.hiddenPaths));
  state.pinnedWorkspaces = rec.pinnedPaths;
  store(STORE_KEYS.pinnedWorkspaces, serializePinned(rec.pinnedPaths));
  state.collapsedGroups = rec.collapsedPaths;
  store(STORE_KEYS.collapsedGroups, JSON.stringify(rec.collapsedPaths));
  state.recentWorkspaces = rec.recentPaths;
  store(STORE_KEYS.recentWorkspaces, serializeWorkspaceOrder(rec.recentPaths));
  const kept = new Set(rec.groupPaths);
  const nextGroups = groups
    .map((g) => ({ ...g, paths: (Array.isArray(g?.paths) ? g.paths : []).map(normalizeWorkspacePath).filter((p) => p && kept.has(p)) }));
  state.workspaceGroups = nextGroups;
  store(STORE_KEYS.workspaceGroups, serializeWorkspaceGroups(nextGroups));
  state.activeWorkspaceGroupTab = effectiveGroupTab(nextGroups, state.activeWorkspaceGroupTab);
  store(STORE_KEYS.activeWorkspaceGroupTab, state.activeWorkspaceGroupTab);
}

/** 当前所有本地索引快照（prune 与清理共用同一批键）。 */
function workspaceIndexSnapshot(groups) {
  return {
    localPaths: parsePathList(store(SETTINGS_STORE_KEYS.localWorkspaces)),
    hiddenPaths: parsePathList(store(SETTINGS_STORE_KEYS.hiddenWorkspaces)),
    pinnedPaths: state.pinnedWorkspaces,
    collapsedPaths: state.collapsedGroups,
    recentPaths: state.recentWorkspaces,
    groupPaths: groups.flatMap((g) => (Array.isArray(g?.paths) ? g.paths : [])),
  };
}

/**
 * 刷新按钮的目录索引对账（副作用）：服务端工作区表 + 当前会话 cwd + 当前工作区之外的全部本地目录索引
 * （local/hidden/pinned/collapsed/recent/groups）立刻剔除；坏值不崩。
 */
export function pruneWorkspaceIndexes(serverRows, sessions, trusted = true) {
  const groups = Array.isArray(state.workspaceGroups) ? state.workspaceGroups : [];
  const rec = reconcileWorkspaceIndex({
    trusted,
    serverRows,
    sessions,
    activePath: currentActiveWorkspacePath(),
    ...workspaceIndexSnapshot(groups),
  });
  writeWorkspaceIndexes(rec, groups);
}

/**
 * 清理已迁移/占位工作区引用（用户点「清理占位」/「清理全部占位符」）：只剔除客户端索引引用与内存占位行，
 * 绝不调用删除会话/工作区 API、不碰磁盘文件；当前活跃工作区与其会话行始终保留。
 * @param {string|string[]} rawPaths
 * @returns {{dropped:string[], keptActive:string[]}}
 */
export function cleanupPlaceholderReferences(rawPaths) {
  const activePath = currentActiveWorkspacePath();
  const requested = parsePathList(Array.isArray(rawPaths) ? rawPaths : [rawPaths]);
  const keptActive = requested.filter((p) => p && p === activePath);
  const dropPaths = requested.filter((p) => p && p !== activePath);
  if (!dropPaths.length) {
    if (keptActive.length) toast(t("workspaces.cleanActiveKept"));
    return { dropped: [], keptActive };
  }
  const groups = Array.isArray(state.workspaceGroups) ? state.workspaceGroups : [];
  const rec = cleanupWorkspaceIndex({ dropPaths, ...workspaceIndexSnapshot(groups) });
  writeWorkspaceIndexes(rec, groups);
  const drop = new Set(rec.droppedPaths);
  const dropPathOf = (raw) => normalizeWorkspacePath(raw);
  if (Array.isArray(state.workspaces)) state.workspaces = state.workspaces.filter((w) => !drop.has(dropPathOf(w?.path)));
  if (Array.isArray(state.migratedWorkspaces)) state.migratedWorkspaces = state.migratedWorkspaces.filter((w) => !drop.has(dropPathOf(w?.path)));
  state.sessions = cleanupSessionsByPaths(state.sessions, [...drop], { activePath, keepId: state.sessionId });
  renderDrawer();
  toast(t("workspaces.cleanedPlaceholders", { n: rec.droppedPaths.length }));
  return { dropped: rec.droppedPaths, keptActive };
}

/** 刷新按钮：按当前排序档执行一次状态更新（剔除已消失路径，recent 档保冻结 rank 等下次 render 重排）。 */
export function refreshWorkspaceSortStateForCurrentMode() {
  const paths = new Set();
  for (const w of state.workspaces ?? []) {
    const p = normalizeWorkspacePath(w?.path);
    if (p) paths.add(p);
  }
  for (const s of state.sessions ?? []) {
    const p = normalizeWorkspacePath(s?.cwd);
    if (p) paths.add(p);
  }
  const ctx = {
    mode: state.workspaceSortMode,
    activePath: currentActiveWorkspacePath(),
    recentWorkspaces: state.recentWorkspaces,
    previousOrder: state.workspaceOrder,
    recentWorkspaceRanks: state.recentActivity?.workspaceRanks ?? {},
  };
  const next = refreshWorkspaceSortState(state.workspaceSortMode, ctx, [...paths]);
  state.recentWorkspaces = next.recentWorkspaces;
  store(STORE_KEYS.recentWorkspaces, serializeWorkspaceOrder(next.recentWorkspaces));
  state.workspaceOrder = next.previousOrder;
  if (workspaceSortModeOf(state.workspaceSortMode) === "recent") {
    const prev = state.recentActivity ?? {};
    state.recentActivity = {
      ...prev,
      order: Array.isArray(prev.order) ? prev.order.filter((id) => state.sessions.some((s) => s?.id === id)) : [],
      workspaceOrder: (Array.isArray(prev.workspaceOrder) ? prev.workspaceOrder : []).filter((p) => paths.has(normalizeWorkspacePath(p))),
      workspaceRanks: next.recentWorkspaceRanks ?? {},
    };
  }
}

/** live 帧后检查是否出现新的绿色正式汇报：有提升才整表重画一次，否则只保留增量 patch。 */
export function syncRecentActivityAfterLive() {
  const commit = commitRecentActivity(state.recentActivity, state.sessions, {
    readAtMs: state.readAt,
    currentId: state.sessionId,
  });
  state.recentActivity = commit.state;
  if (commit.promotedIds.length > 0) {
    renderDrawer();
    return true;
  }
  return false;
}

/**
 * 给 `session_added` 插入的行挂 `new` 徽标（`NEW_BADGE_MS` = 30s）：
 * 记过期时间戳（调用方随即 renderDrawer 显示徽标）→ 到期再重画一次把徽标摘掉
 * （只重画抽屉，不碰 `#messages` 与滚动位置）。
 */
export function markNewRow(id) {
  state.newRows.set(id, Date.now() + NEW_BADGE_MS);
  setTimeout(() => {
    const expiresAt = state.newRows.get(id);
    if (expiresAt === undefined) return;
    if (newRowBadge(expiresAt)) return;
    state.newRows.delete(id);
    renderDrawer();
  }, NEW_BADGE_MS + 50);
}


/**
 * 固定会话 / 固定工作区（dispatch-r14 W-PIN）：从 localStorage 回放有序列表；坏值由 parsePinned
 * 吃掉（回空表不崩、不清别的数据）。本地 prefs 语义，与安卓 Pins.kt 同口径。
 */
export function loadPinnedPrefsImpl() {
  state.pinnedSessions = parsePinned(store(STORE_KEYS.pinnedSessions));
  state.pinnedWorkspaces = parsePinned(store(STORE_KEYS.pinnedWorkspaces));
  return { pinnedSessions: state.pinnedSessions, pinnedWorkspaces: state.pinnedWorkspaces };
}
