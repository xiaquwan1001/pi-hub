// 工作区自定义分组（PLAN workspace-groups-r1）：纯逻辑、本地偏好（对齐 pins 口径），
// 与安卓 `WorkspaceGroups.kt` 逐条同口径。
// 存储形状：{"version":1,"groups":[{"id":"g1","name":"工作","paths":["/abs/a"]}]}（有序）。
// 不变量：id 唯一且非空；同一 canonical 工作区路径至多属于一个分组；坏值归一化不崩、不丢路径。
"use strict";

import { normalizeWorkspacePath } from "./workspaces.js";

/** 「未分组」虚拟 tab id（内部值保持 __all__ 兼容旧状态；避免与真实分组 id 相撞）。 */
export const ALL_GROUP_TAB = "__all__";
/** 旧「未分组」虚拟 tab id 别名（兼容旧值；等价于 ALL_GROUP_TAB）。 */
export const UNGROUPED_GROUP_TAB = "__ungrouped__";

function cleanName(raw) {
  return typeof raw === "string" ? raw.trim() : "";
}

function cleanId(raw) {
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * 归一化分组表（纯函数，不改入参）：坏元素丢弃、重复 id 丢弃（保首次）、
 * 跨组重复路径保留首次出现的组、路径经 normalizeWorkspacePath 归一且组内去重。
 * @param {any} raw 已解析对象（`{version,groups}` 或直接 groups 数组）
 * @returns {Array<{id:string,name:string,paths:string[]}>}
 */
export function normalizeWorkspaceGroups(raw) {
  const list = Array.isArray(raw) ? raw : raw && Array.isArray(raw.groups) ? raw.groups : [];
  const seenIds = new Set();
  const claimed = new Set();
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const id = cleanId(item.id);
    if (!id || seenIds.has(id)) continue;
    const name = cleanName(item.name) || id;
    const paths = [];
    for (const p of Array.isArray(item.paths) ? item.paths : []) {
      const path = normalizeWorkspacePath(p);
      if (!path || claimed.has(path) || paths.includes(path)) continue;
      paths.push(path);
    }
    seenIds.add(id);
    for (const path of paths) claimed.add(path);
    out.push({ id, name, paths });
  }
  return out;
}

/**
 * 所有自定义分组成员路径（归一化去重，按分组与组内顺序）。
 * 这些路径是用户显式选定的目录：即使还没有会话（服务端 `/v1/workspaces` 只聚合有会话/live 的目录），
 * 也应作为有效工作区保留，不能被本地占位/刷新裁剪误判为「已迁移/不存在」。
 * @param {any} groups 分组表（`{version,groups}` 或数组）
 * @returns {string[]}
 */
export function workspaceGroupPaths(groups) {
  const seen = new Set();
  const out = [];
  for (const group of normalizeWorkspaceGroups(groups)) {
    for (const path of group.paths) {
      if (!path || seen.has(path)) continue;
      seen.add(path);
      out.push(path);
    }
  }
  return out;
}

/** 解析 localStorage 里的 JSON 串：坏值/缺失 → 空表（不清别人的数据、不崩）。 */
export function parseWorkspaceGroups(text) {
  if (typeof text !== "string") return [];
  const trimmed = text.trim();
  if (!trimmed) return [];
  try {
    return normalizeWorkspaceGroups(JSON.parse(trimmed));
  } catch {
    return [];
  }
}

/** [normalizeWorkspaceGroups] 的逆：写成 `{version:1,groups:[...]}` JSON 串。 */
export function serializeWorkspaceGroups(groups) {
  return JSON.stringify({ version: 1, groups: normalizeWorkspaceGroups(groups) });
}

/** 该工作区路径所属分组 id；未归属 / 空路径 → `""`。 */
export function groupOfWorkspace(groups, rawPath) {
  const path = normalizeWorkspacePath(rawPath);
  if (!path) return "";
  for (const group of normalizeWorkspaceGroups(groups)) {
    if (group.paths.includes(path)) return group.id;
  }
  return "";
}

/**
 * 工作区是否属于某 tab 的可见集合（未分组 / UNGROUPED / 自定义组 id）。
 * 「未分组」tab 只收未归属任何自定义分组的工作区：已归属分组的工作区从它摘掉。
 */
export function workspaceInGroupTab(groups, tabId, rawPath) {
  const id = groupOfWorkspace(groups, rawPath);
  if (tabId === ALL_GROUP_TAB || tabId === UNGROUPED_GROUP_TAB) return id === "";
  return id === tabId;
}

/**
 * 把工作区移到指定分组（幂等；`targetGroupId === ""` = 移出到未分组）。
 * 先剥旧组再加新组；目标组不存在时等同移出；空路径不改表。
 */
export function moveWorkspaceToGroup(groups, rawPath, targetGroupId) {
  const path = normalizeWorkspacePath(rawPath);
  const base = normalizeWorkspaceGroups(groups);
  if (!path) return base;
  const target = cleanId(targetGroupId);
  const exists = target !== "" && base.some((g) => g.id === target);
  const stripped = base.map((g) => ({ id: g.id, name: g.name, paths: g.paths.filter((p) => p !== path) }));
  if (!exists) return stripped;
  return stripped.map((g) => (g.id === target ? { ...g, paths: [...g.paths, path] } : g));
}

/**
 * 批量把工作区移到指定分组（D9，幂等；`targetGroupId === ""` = 全部移出到未分组）。
 * 先批量剥旧组，再按 `rawPaths` 顺序加入目标组；重复/空路径丢弃；目标组不存在时等同全部移出。
 * 与单条 [moveWorkspaceToGroup] 同口径（一个工作区至多属一组）。
 * @param {any} groups
 * @param {string[]|any} rawPaths
 * @param {string} targetGroupId
 * @returns {Array<{id:string,name:string,paths:string[]}>}
 */
export function moveWorkspacesToGroup(groups, rawPaths, targetGroupId) {
  const base = normalizeWorkspaceGroups(groups);
  const paths = normalizeSelectedPaths(rawPaths);
  if (!paths.length) return base;
  const target = cleanId(targetGroupId);
  const exists = target !== "" && base.some((g) => g.id === target);
  const moved = new Set(paths);
  const stripped = base.map((g) => ({ id: g.id, name: g.name, paths: g.paths.filter((p) => !moved.has(p)) }));
  if (!exists) return stripped;
  return stripped.map((g) => (g.id === target ? { ...g, paths: [...g.paths, ...paths] } : g));
}

/** 生成不与现有 id 冲突的新分组 id（`g1`、`g2`…）。 */
function nextGroupId(groups) {
  const used = new Set(groups.map((g) => g.id));
  let max = 0;
  for (const g of groups) {
    const m = /^g(\d+)$/.exec(g.id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  let n = max + 1;
  while (used.has(`g${n}`)) n += 1;
  return `g${n}`;
}

/**
 * 原始路径数组 → 归一去重且保序（选择顺序）；非数组/坏值/空串丢弃（N4 新建分组带目录）。
 * 不校验目录是否存在（存在性由调用方查 `/v1/workspace?path=`），这里只做纯字符串归一。
 */
function normalizeSelectedPaths(rawPaths) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(rawPaths) ? rawPaths : []) {
    const path = normalizeWorkspacePath(item);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    out.push(path);
  }
  return out;
}

/**
 * 新建分组（空名忽略；追加到末尾）。
 * N4（user-todo-20261220-r2）：第三参 = 要并入新组的目录（归一去重、保选择顺序）；
 * 这些路径若原属别组 → 从旧组剥除（「一个工作区至多属一组」不变量，口径同 moveWorkspaceToGroup）。
 */
export function createWorkspaceGroupWithPaths(groups, name, rawPaths = []) {
  const base = normalizeWorkspaceGroups(groups);
  const clean = cleanName(name);
  if (!clean) return base;
  const paths = normalizeSelectedPaths(rawPaths);
  const stripped = base.map((g) => ({ id: g.id, name: g.name, paths: g.paths.filter((p) => !paths.includes(p)) }));
  return [...stripped, { id: nextGroupId(base), name: clean, paths }];
}

/** 新建空分组（旧签名：等价于 [createWorkspaceGroupWithPaths] 第三参为空）。 */
export function createWorkspaceGroup(groups, name) {
  return createWorkspaceGroupWithPaths(groups, name, []);
}

/**
 * 新建成功后应切到的分组 tab id（PLAN D-N4-1：新组永远追加在末尾，切过去让用户立刻看到它的工作区）。
 * 空表 / 坏值 → ALL_GROUP_TAB。
 */
export function nextActiveGroupTabAfterCreate(groups) {
  const base = normalizeWorkspaceGroups(groups);
  return base.length ? base[base.length - 1].id : ALL_GROUP_TAB;
}

/** 重命名分组（空名 / 不存在不改表）。 */
export function renameWorkspaceGroup(groups, id, name) {
  const base = normalizeWorkspaceGroups(groups);
  const clean = cleanName(name);
  const target = cleanId(id);
  if (!clean || !target) return base;
  return base.map((g) => (g.id === target ? { ...g, name: clean } : g));
}

/** 删除分组（不丢路径：其路径回到未分组；不存在的 id 不改表）。 */
export function deleteWorkspaceGroup(groups, id) {
  const base = normalizeWorkspaceGroups(groups);
  const target = cleanId(id);
  if (!target) return base;
  return base.filter((g) => g.id !== target);
}

/**
 * 把分组拖到目标位置：`insertIndex` 是「移除该组后的剩余列表」里的插入下标（0..n-1；
 * 拖到末尾传剩余长度也夹到 n-1）；不存在 / 非数 / 原位原样返回。
 */
export function moveWorkspaceGroupToIndex(groups, id, insertIndex) {
  const base = normalizeWorkspaceGroups(groups);
  const target = cleanId(id);
  const from = base.findIndex((g) => g.id === target);
  if (from < 0) return base;
  const raw = Number(insertIndex);
  if (!Number.isFinite(raw)) return base;
  const to = Math.max(0, Math.min(base.length - 1, Math.trunc(raw)));
  if (to === from) return base;
  const out = base.slice();
  const [item] = out.splice(from, 1);
  out.splice(to, 0, item);
  return out;
}

/** 调整分组顺序：`delta` = -1 上移 / +1 下移（越界 / 不存在原样返回）。 */
export function moveWorkspaceGroup(groups, id, delta) {
  const base = normalizeWorkspaceGroups(groups);
  const target = cleanId(id);
  const step = Number(delta) < 0 ? -1 : Number(delta) > 0 ? 1 : 0;
  const from = base.findIndex((g) => g.id === target);
  if (from < 0 || !step) return base;
  const to = from + step;
  if (to < 0 || to >= base.length) return base;
  const out = base.slice();
  const [item] = out.splice(from, 1);
  out.splice(to, 0, item);
  return out;
}

/**
 * 分组切换条的 tab 列表（有序）：「未分组」→ 自定义组（按序）。
 * 未归属任何自定义分组的工作区只出现在「未分组」tab 里（web-group-ux-r1 + web-group-ux-r2 D6）。
 * `workspaces` 参数保留兼容（不再参与 tab 生成）。
 * @returns {Array<{id:string, kind:"all"|"group"}>}
 */
export function workspaceGroupTabs(groups, _workspaces = [], options = {}) {
  const base = normalizeWorkspaceGroups(groups);
  const tabs = [];
  if (!options?.hideUngrouped) tabs.push({ id: ALL_GROUP_TAB, kind: "all" });
  for (const g of base) tabs.push({ id: g.id, kind: "group" });
  return tabs;
}

/** 当前活跃工作区所在 tab id（用于在对应 chip 上给指示点）；未归属/空路径 → `""`。 */
export function activeWorkspaceGroupTab(groups, rawPath) {
  const path = normalizeWorkspacePath(rawPath);
  if (!path) return "";
  return groupOfWorkspace(groups, path);
}

/** 当前选中的 tab 是否仍有效（组被删 / 旧未分组值 / 坏值 ⇒ 回落 ALL）。 */
export function resolveGroupTab(groups, tabId) {
  if (tabId === ALL_GROUP_TAB) return tabId;
  if (tabId === UNGROUPED_GROUP_TAB) return ALL_GROUP_TAB;
  const base = normalizeWorkspaceGroups(groups);
  return base.some((g) => g.id === tabId) ? tabId : ALL_GROUP_TAB;
}

/**
 * 实际应选中的分组 tab：开启「隐藏未分组」后未分组 tab 不可选，回落到第一个自定义组（没有自定义组时仍保留默认值）。
 */
export function effectiveGroupTab(groups, tabId, options = {}) {
  const resolved = resolveGroupTab(groups, tabId);
  if (!options?.hideUngrouped || resolved !== ALL_GROUP_TAB) return resolved;
  const first = normalizeWorkspaceGroups(groups)[0];
  return first ? first.id : ALL_GROUP_TAB;
}
