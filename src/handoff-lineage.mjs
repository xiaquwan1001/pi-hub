/**
 * 交接血缘读取/写入（**已冻结**：maintenance-slim-r2 T4）。
 *
 * `handoffs.json` 是 hub 自有的持久状态（0600，CONFIG_DIR 下）——属 T4「handoff/血缘移回
 * peer-session」的退回对象；本轮冻结现状、不新增字段/触发面。保留的只读血缘展示仍以
 * pi 会话头 `parentSession`（pi 原生）为另一真源。收薄/退回方案见 T4 报告未决项。
 *
 * T9 口径：会话血缘（嵌套 `lineage` 与会话行的平铺 `parentId`）**只读派生** —— hub 记录优先，
 * 缺了按 pi 会话头 `parentSession`（`server.mjs#lineageForRow`）；`handoffs.json` 只是 hub 自有
 * 补充状态（relation/kind/goal/at 这些 pi 头没有的语义），写侧等 peer-session 插件承接后再定去留。
 */
// 交接血缘（`parentId` / `handedOffTo`）的唯一真源：内存表 + `handoffs.json`（0600）。
//
// 为什么要落盘：会话行上的 `parentId`/`handedOffTo` 是给客户端串「谁交棒给谁」用的；
// hub 重启很常见（`pi-hub restart`、开机），只在内存里的话链接就断了，页面上会出现
// 「有两个会话但看不出关系」的假象。文件很小（每个交接一行），坏文件一律当空表（不阻塞启动）。
//
// 语义边界（与 pi-plugins 的约定）：这是 **hub 自己的血缘**，不写 pi 会话头的 `parentSession`
// （pi CLI 没有 `--parent-session`，只有 TUI 的 `newSession({parentSession})` 会写；事后补写头
// 会和 pi 的并发写打架，所以不做）。导出/分享出去的会话文件里看不到这两个字段。
import fs from "node:fs";
import path from "node:path";
import { CONFIG_DIR } from "./config.mjs";

const FILE = path.join(CONFIG_DIR, "handoffs.json");
/** 上限：防止长期运行/坏数据把文件涨到没法解析（超出只保留最近的 N 条）。 */
const MAX_ENTRIES = 2000;
/** `goal` 落盘/输出的截断上限：客户端只拿它做一行标题，超长只浪费带宽。 */
export const GOAL_MAX = 200;
/** `kind` 词表（调用方原样传，不得归并）：handoff 触发面（`relay` = pi-relay 双机夜间接力）。 */
export const HANDOFF_KINDS = ["auto", "renew", "tool", "relay"];
/** `relation` 词表（DECISIONS Q2）：只有 `handoff` 是「交棒」，写 `handedOffTo` 并强制 inactive；
 * `spawn`/`relay`/`fork` 只保留 `parentId`/childIds 血缘，不算交棒（fork 父会话保持 active/parked）。 */
export const HUB_RELATIONS = ["handoff", "spawn", "relay", "fork"];
/** @typedef {"handoff"|"spawn"|"relay"|"fork"} HubRelation */
/** `isHubRelation` 守卫旧文件/坏值：缺省回落 `handoff`（旧版 `handoffs.json` 没有 `relation` 键，只写过 handoff）。 */
function isHubRelation(value) {
  return HUB_RELATIONS.includes(value);
}
function relationOf(value, fallback = "handoff") {
  return isHubRelation(value) ? value : fallback;
}

/** @type {Map<string, {parentId: string, relation: HubRelation, kind: string|null, goal: string|null, at: string}>} id -> 父 */
let childToParent = new Map();
/** @type {Map<string, {handedOffTo: string, relation: "handoff", at: string}>} 只存 relation=handoff 的交棒边 */
let parentToChild = new Map();
/** 父 id -> 子 id 列表的反查缓存（从 `childToParent` 派生；每次 link/load 失效）。 */
let childIndex = null;
let loaded = false;

function load() {
  if (loaded) return;
  loaded = true;
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, "utf8"));
    for (const [id, rec] of Object.entries(raw?.links ?? {})) {
      if (!rec || typeof rec !== "object") continue;
      if (typeof rec.parentId === "string") {
        // 合并记录里同 id 可能既是子又是父：父边取 `parentRelation`，老文件没有它时回落顶层 `relation`。
        childToParent.set(id, {
          parentId: rec.parentId,
          relation: relationOf(rec.parentRelation ?? rec.relation),
          kind: typeof rec.kind === "string" && HANDOFF_KINDS.includes(rec.kind) ? rec.kind : null,
          goal: truncateGoal(rec.goal),
          at: rec.at ?? "",
        });
      }
      // 历史文件里两种键名都出现过（旧 `save` 写 `handedOffTo`、旧 `load` 读 `childId`）：都认。
      const child = typeof rec.handedOffTo === "string" ? rec.handedOffTo : rec.childId;
      if (typeof child === "string") {
        // 仅 relation=handoff 进交棒表（非 handoff 的 handedOffTo 老条目按「不算交棒」处理）。
        const childRelation = relationOf(rec.childRelation ?? rec.relation);
        if (childRelation === "handoff") parentToChild.set(id, { handedOffTo: child, relation: "handoff", at: rec.at ?? "" });
      }
    }
  } catch {
    // 不存在/坏 JSON/权限都不影响主流程：血缘只用于展示
  }
}

function save() {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    // 同 id 合并落盘（链式 A→B→C 时 B 既是 A 的子又是 C 的父）：先写父边字段、再补交棒边，
    // 不能用后写的整条记录覆盖前一条（旧实现会把 B 的 parentId 冲掉）。
    const links = {};
    for (const [id, rec] of childToParent) {
      const out = (links[id] ??= {});
      out.parentId = rec.parentId;
      out.parentRelation = rec.relation;
      if (out.relation === undefined) out.relation = rec.relation;
      if (out.at === undefined) out.at = rec.at;
      if (rec.kind) out.kind = rec.kind;
      if (rec.goal) out.goal = rec.goal;
    }
    // parentToChild 只存 relation=handoff 的交棒边：只有它写 `handedOffTo`（非 handoff 血缘由子侧 parentId 保留）。
    for (const [id, rec] of parentToChild) {
      const out = (links[id] ??= {});
      out.handedOffTo = rec.handedOffTo;
      out.childRelation = rec.relation;
      if (out.relation === undefined) out.relation = rec.relation;
      if (out.at === undefined) out.at = rec.at;
    }
    for (const out of Object.values(links)) if (out.at === undefined) out.at = "";
    const tmp = `${FILE}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, links }, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, FILE);
    try {
      fs.chmodSync(FILE, 0o600);
    } catch {
      /* 文件系统不支持 chmod（如某些网络盘）：不阻塞 */
    }
  } catch {
    // 写不进去就只留内存；不把「血缘查不到」升级成会话操作失败
  }
}

/** 清空（测试用：临时 CONFIG_DIR 之间不互相污染；生产不调用）。 */
export function resetHandoffLineage() {
  childToParent = new Map();
  parentToChild = new Map();
  childIndex = null;
  loaded = true;
}

function link(oldId, newId, relation, { kind = null, goal = null } = {}) {
  if (typeof oldId !== "string" || !oldId || typeof newId !== "string" || !newId) return;
  load();
  const at = new Date().toISOString();
  const cleanKind = typeof kind === "string" && HANDOFF_KINDS.includes(kind) ? kind : null;
  const cleanGoal = truncateGoal(goal);
  const cleanRelation = relationOf(relation);
  childToParent.set(newId, { parentId: oldId, relation: cleanRelation, kind: cleanKind, goal: cleanGoal, at });
  // 交棒表只记 relation=handoff：fork/spawn/relay 不写 handedOffTo（也不覆盖该父会话此前已有的交棒边）。
  if (cleanRelation === "handoff") parentToChild.set(oldId, { handedOffTo: newId, relation: "handoff", at });
  childIndex = null;
  if (childToParent.size + parentToChild.size > MAX_ENTRIES) {
    const oldest = [...childToParent.entries()].sort((a, b) => String(a[1].at).localeCompare(String(b[1].at)))[0];
    if (oldest) childToParent.delete(oldest[0]);
  }
  save();
}

/** 记录一次 hub 的交接/派生边：`oldId -> newId`。同 id 重复交接只保留最后一条（最新一次）。
 * `meta.relation` 按 `HUB_RELATIONS` 原样存（缺省/未知回落 `handoff`，兼容旧调用方）；
 * 只有 `handoff` 才写 `handedOffTo`，`spawn|relay|fork` 只保留 `parentId` 血缘。
 * `meta.kind` 按词表原样存（`auto|renew|tool|relay`，不归并）；`meta.goal` 截断到 `GOAL_MAX`。 */
export function linkHandoff(oldId, newId, meta = {}) {
  link(oldId, newId, relationOf(meta.relation), meta);
}

/** 记录一次 hub 自己的 fork/clone：`oldId -> newId`（relation=fork，不算 handedOffTo）。 */
export function linkFork(oldId, newId, meta = {}) {
  link(oldId, newId, "fork", meta);
}

/** `goal` 归一化：非字符串/空串 → null；超长截到 `GOAL_MAX` 字。 */
function truncateGoal(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > GOAL_MAX ? trimmed.slice(0, GOAL_MAX) : trimmed;
}

/** hub 侧父记录（`handoffs.json` / fork 路由）：`{parentId, relation, kind, goal, at}`，没有则 null。 */
export function hubParentOf(id) {
  load();
  const rec = childToParent.get(String(id));
  return rec ? { parentId: rec.parentId, relation: rec.relation, kind: rec.kind, goal: rec.goal, at: rec.at || null } : null;
}

/** hub 侧的子会话 id（同一父会话可能有多个 fork 分支）：从父记录反查，不另存一份。 */
export function hubChildIds(id) {
  load();
  if (!childIndex) {
    childIndex = new Map();
    for (const [child, rec] of childToParent) {
      const kids = childIndex.get(rec.parentId);
      if (kids) kids.push(child);
      else childIndex.set(rec.parentId, [child]);
    }
  }
  return childIndex.get(String(id)) ?? [];
}

/** 这条会话是从哪条交接出来的（没有则 null）。 */
export function parentOf(id) {
  load();
  return childToParent.get(id)?.parentId ?? null;
}

/** 这条会话交棒给了谁（仅 relation=handoff；fork/spawn/relay 不算交棒 ⇒ null）。 */
export function handedOffTo(id) {
  load();
  const rec = parentToChild.get(id);
  return rec?.relation === "handoff" ? rec.handedOffTo : null;
}

/** 血缘链深度上限（防环/坏数据把父链走成无限循环）。 */
export const MAX_LINEAGE_DEPTH = 20;

/** 去重并保持首次出现顺序。 */
function uniqueIds(...lists) {
  const out = [];
  for (const list of lists) for (const id of Array.isArray(list) ? list : []) if (id && !out.includes(id)) out.push(id);
  return out;
}

/**
 * 会话血缘聚合（纯函数：所有真源通过 `ctx` 注入，不读盘、不碰网络）。
 *
 * - `parentId`：hub 的 handoff/spawn/relay/fork 记录优先（hub 知道 relation），否则用 pi 会话头的 `parentSession`。
 * - `relation`：hub handoff ⇒ `handoff`；hub spawn/relay/fork 或只有 pi `parentSession` ⇒ `fork`（公开词表只有这两个值）
 *   （pi 原生分不清 fork/handoff，统一按 fork 记，README 有写）。
 * - `source`：`hub` | `pi`（与 `parentId` 同一来源）；没有父会话时 `relation`/`source` 均为 null。
 * - `at`：hub 记录的时间（pi 的 `parentSession` 不带时间）⇒ 没有则 null。
 * - `childIds`：hub 子会话 + pi 头里把自己写成父会话的 id，去重。
 * - `depth`：沿父链往上数（父=1）；`seen` 防环，最多 `MAX_LINEAGE_DEPTH`。
 * - `kind`：hub 记录里的触发面（`auto|renew|tool`），pi 来源为 null。
 * - `goal`：hub 交接目标（已截断 `GOAL_MAX`）；没有时**omit**（不输出空串）。
 *
 * **按边判**（r6-compat §6.1）：每一条父边先看 hub 记录，缺了才看会话头的 `parentSession`；
 * 所以混合链（祖边只有 hub、父边只有头）能正确串起来，而不是整行二选一。
 *
 * @param {string} id
 * @param {{
 *   hubParentOf?: (id: string) => ({parentId: string, relation?: HubRelation, kind?: string|null, goal?: string|null, at?: string|null}|null),
 *   hubChildIdsOf?: (id: string) => string[],
 *   piParentOf?: (id: string) => (string|null),
 *   piChildIdsOf?: (id: string) => string[],
 * }} [ctx]
 * @returns {{parentId: string|null, childIds: string[], relation: HubRelation|null, source: "pi"|"hub"|null, at: string|null, depth: number, kind: string|null, goal?: string}}
 */
export function sessionLineage(id, ctx = {}) {
  const hubParentOf = ctx.hubParentOf ?? (() => null);
  const hubChildIdsOf = ctx.hubChildIdsOf ?? (() => []);
  const piParentOf = ctx.piParentOf ?? (() => null);
  const piChildIdsOf = ctx.piChildIdsOf ?? (() => []);
  const self = String(id);
  const hubParent = hubParentOf(self) ?? null;
  const piParent = piParentOf(self) ?? null;
  const parentId = hubParent?.parentId ?? piParent ?? null;
  // 公开 `lineage.relation` 词表仍只有 fork|handoff（协议冻结）：非 handoff 边（spawn/relay/fork）
  // 统一按 fork 展示（web 的「派生」）；交棒语义判定只认 handedOffTo（仅 relation=handoff 才有）。
  const relation = parentId ? (hubParent ? (hubParent.relation === "handoff" ? "handoff" : "fork") : "fork") : null;
  const source = parentId ? (hubParent ? "hub" : "pi") : null;
  const at = hubParent?.at ?? null;
  const childIds = uniqueIds(hubChildIdsOf(self), piChildIdsOf(self));
  let depth = 0;
  let cur = parentId;
  const seen = new Set([self]);
  while (cur && depth < MAX_LINEAGE_DEPTH && !seen.has(cur)) {
    seen.add(cur);
    depth += 1;
    cur = hubParentOf(cur)?.parentId ?? piParentOf(cur) ?? null;
  }
  return { parentId, childIds, relation, source, at, depth, kind: hubParent?.kind ?? null, ...(hubParent?.goal ? { goal: hubParent.goal } : {}) };
}

/**
 * 会话行上的血缘字段（只增字段，老客户端忽略）。
 * **只有存在时才出现**：没有血缘的行不加两个 `null` 键，保持既有行形状不变。
 * @param {string} id
 * @returns {{parentId?:string, handedOffTo?:string}}
 */
export function lineageFields(id) {
  const out = {};
  const parent = parentOf(id);
  if (parent) out.parentId = parent;
  const child = handedOffTo(id);
  if (child) out.handedOffTo = child;
  return out;
}
