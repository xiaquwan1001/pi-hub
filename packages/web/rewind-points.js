// 「回退到任意点位」（rewind-any-point-r1 N6）的纯逻辑：`/entries` 原始树 → 可回退点列表 +
// 确认判据 + `/tree <entryId>` 命令文本。不碰 DOM / 网络 / 服务端，node 可直接 import 单测
// （`test/web-rewind.mjs`）。口径对齐 android `RewindPoints.kt` 与 server `navigateSessionTree`：
//   - landing "before" = pi `resolveTreeNavigationTarget` 的 user / custom_message（leaf 移到 parentId）；
//   - landing "at"     = 其它任何 entry（leaf 移到该 entry 自身）；
//   - warning "dangling_tool_call" = 落点路径上有 assistant 的 toolCall 没被路径上的 toolResult 配对。
// 过滤（rewind-fidelity-r1 PLAN §3）：默认列 `message` / `custom_message` / `compaction` /
// `branch_summary`；`includeAllEntries` 时再列 `label` / `model_change` / `thinking_level_change` /
// `context_edit` / `custom` / `session_info`；`type=="usage"` 与未知 type 永不列。
// 排队消息没有 entry，天然不进本函数。
"use strict";

import { notifyTagOf } from "./model.js";

/** 落点语义（PLAN S1 / android `RewindLanding`）。 */
export const REWIND_LANDING = Object.freeze({ BEFORE: "before", AT: "at" });

/** 悬挂 toolCall 的 warning 标识（与服务端 `warnings:["dangling_tool_call"]` 同值）。 */
export const REWIND_WARNING_DANGLING = "dangling_tool_call";

/** 可回退点类型（与 PLAN §3 / android `RewindKind` 同名同值）。 */
export const REWIND_KINDS = Object.freeze({
  USER: "user",
  SYSTEM: "system",
  ASSISTANT: "assistant",
  INTERRUPTED: "interrupted",
  TOOL_RESULT: "toolResult",
  CUSTOM_MESSAGE: "customMessage",
  BASH_EXECUTION: "bashExecution",
  COMPACTION: "compaction",
  BRANCH_SUMMARY: "branchSummary",
  SYSTEM_ENTRY: "systemEntry",
  LABEL: "label",
  MODEL_CHANGE: "modelChange",
  THINKING_LEVEL_CHANGE: "thinkingLevelChange",
  CONTEXT_EDIT: "contextEdit",
  CUSTOM: "custom",
  SESSION_INFO: "sessionInfo",
});

/** 默认就列的点位条目类型（`includeAllEntries=false`）。 */
const DEFAULT_ENTRY_TYPES = new Set(["message", "custom_message", "compaction", "branch_summary"]);
/** `includeAllEntries=true` 额外列的记账/设置条目类型（`usage` 与未知 type 永不列）。 */
const SETTINGS_ENTRY_TYPES = new Set(["label", "model_change", "thinking_level_change", "context_edit", "custom", "session_info"]);
const ALL_ENTRY_TYPES = new Set([...DEFAULT_ENTRY_TYPES, ...SETTINGS_ENTRY_TYPES]);
const SETTINGS_KIND_BY_TYPE = Object.freeze({
  __proto__: null,
  label: REWIND_KINDS.LABEL,
  model_change: REWIND_KINDS.MODEL_CHANGE,
  thinking_level_change: REWIND_KINDS.THINKING_LEVEL_CHANGE,
  context_edit: REWIND_KINDS.CONTEXT_EDIT,
  custom: REWIND_KINDS.CUSTOM,
  session_info: REWIND_KINDS.SESSION_INFO,
});

/**
 * 落点语义（pi 原生 `resolveTreeNavigationTarget` / server `treeLandingOf` 的 1:1 对照）：
 * user / 系统通知 / custom_message ⇒ `"before"`（leaf 移到 parentId）；其它任何 entry（assistant /
 * 中断 / toolResult 等）⇒ `"at"`（leaf 移到 entry 自身）。接受 kind 或 role 字符串，坏值按 "at"。
 * @param {string|null|undefined} kindOrRole
 * @returns {"before"|"at"}
 */
export function rewindLandingOfKind(kindOrRole) {
  return kindOrRole === REWIND_KINDS.USER || kindOrRole === REWIND_KINDS.SYSTEM || kindOrRole === REWIND_KINDS.CUSTOM_MESSAGE
    ? REWIND_LANDING.BEFORE
    : REWIND_LANDING.AT;
}

const TEXT_PREVIEW_MAX = 80;

/** 正文开头的 hub/插件注入标签（`【pi:<source>[:<kind>]】`；复用 `model.js#notifyTagOf` 同一判据）。 */
export function isInjectedSystemText(text) {
  return notifyTagOf(typeof text === "string" ? text : "") !== null;
}

/**
 * 活动路径：从 `leafId` 沿 `parentId` 回溯到根（root-first）。同 server `activeEntryPath`：
 * 环/缺父安全（遇到已访问 id 或父节点缺失即停，不抛、不死循环）。
 * @param {Array<any>} entries
 * @param {string|null|undefined} leafId
 * @returns {Array<any>}
 */
function activeEntryPath(entries, leafId) {
  const list = Array.isArray(entries) ? entries : [];
  if (leafId === null || leafId === undefined || leafId === "") return [];
  const byId = new Map();
  for (const entry of list) {
    if (typeof entry?.id === "string" && entry.id) byId.set(entry.id, entry);
  }
  const path = [];
  const seen = new Set();
  let cur = byId.get(String(leafId)) ?? null;
  while (cur && typeof cur.id === "string" && !seen.has(cur.id)) {
    seen.add(cur.id);
    path.push(cur);
    const parentId = cur.parentId;
    if (typeof parentId !== "string" || !parentId) break;
    cur = byId.get(parentId) ?? null;
  }
  return path.reverse();
}

/**
 * `/history` messages → `entries` 形状的兜底变换（无 parent 链 ⇒ 视为**活动路径序列**：
 * 上一条的 `entryId` 当下一条的 `parentId`；无 `entryId` 的消息/排队项直接跳过，不伪造锚点）。
 * @param {Array<any>} messages
 * @returns {Array<any>}
 */
export function messagesToEntries(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const entries = [];
  let parentId = null;
  for (const msg of list) {
    if (!msg || typeof msg !== "object") continue;
    const id = String(msg.entryId ?? "").trim();
    if (!id) continue;
    const content = [];
    const text = typeof msg.text === "string" ? msg.text : "";
    if (text) content.push({ type: "text", text });
    for (const call of Array.isArray(msg.toolCalls) ? msg.toolCalls : []) {
      if (call && typeof call.id === "string" && call.id) {
        content.push({ type: "toolCall", id: call.id, name: typeof call.name === "string" ? call.name : "" });
      }
    }
    entries.push({
      type: "message",
      id,
      parentId,
      message: {
        role: typeof msg.role === "string" ? msg.role : "",
        content,
        stopReason: msg.stopReason ?? null,
        toolCallId: msg.toolCallId ?? null,
        toolName: msg.toolName ?? null,
        isError: msg.isError === true,
      },
    });
    parentId = id;
  }
  return entries;
}

/** 输入归一：`/entries` 原始对象优先；没有 `type` 但有 `entryId` 的列表按 `/history` messages 兜底。 */
function normalizeInput(input) {
  const list = Array.isArray(input) ? input.filter((item) => item && typeof item === "object") : [];
  if (!list.length) return { entries: [], fromMessages: false };
  const hasRawType = list.some((item) => typeof item.type === "string" && item.type);
  const hasHistoryId = list.some((item) => typeof item.entryId === "string" && item.entryId);
  if (!hasRawType && hasHistoryId) return { entries: messagesToEntries(list), fromMessages: true };
  const entries = [];
  for (const item of list) {
    const id = typeof item.id === "string" ? item.id : item.id == null ? "" : String(item.id);
    if (!id.trim()) continue;
    entries.push(item);
  }
  return { entries, fromMessages: false };
}

/** 条目的内容块（`message.content` 字符串或数组；`custom_message` 的 `content` 同义）。 */
function contentBlocksOf(entry) {
  const holder = entry?.type === "custom_message" ? entry : entry?.message;
  const content = holder && typeof holder === "object" ? holder.content : undefined;
  if (Array.isArray(content)) return content.filter((block) => block && typeof block === "object");
  if (typeof content === "string") return [{ type: "text", text: content }];
  return [];
}

/** 条目正文（只取 text 块；thinking/toolCall 不算正文）。 */
function textOfEntry(entry) {
  const parts = [];
  for (const block of contentBlocksOf(entry)) {
    if (block.type === "text" && typeof block.text === "string" && block.text) parts.push(block.text);
  }
  return parts.join("\n");
}

/**
 * 条目的 toolCall 清单（两种形状通吃：原始 `entries.message.content` 的 toolCall 块 +
 * `/history` messages 的 `toolCalls[]`；`tool_use` 兼容名一并收）。
 * @returns {Array<{id:string, name:string}>}
 */
function toolCallsOf(entry) {
  const out = [];
  for (const block of contentBlocksOf(entry)) {
    if (block.type !== "toolCall" && block.type !== "tool_use") continue;
    if (typeof block.id !== "string" || !block.id) continue;
    out.push({ id: block.id, name: typeof block.name === "string" ? block.name : "" });
  }
  for (const call of Array.isArray(entry?.message?.toolCalls) ? entry.message.toolCalls : []) {
    const id = typeof call?.id === "string" ? call.id : "";
    if (!id || out.some((known) => known.id === id)) continue;
    out.push({ id, name: typeof call?.name === "string" ? call.name : "" });
  }
  return out;
}

/** 一条目是哪种可回退点；不是聊天回退点返回 null（usage / 未知 type / 未开 all 的设置条目）。 */
function classifyEntry(entry, includeAllEntries) {
  const type = typeof entry?.type === "string" ? entry.type : "";
  if (type === "custom_message") {
    return { kind: REWIND_KINDS.CUSTOM_MESSAGE, role: "custom", landing: REWIND_LANDING.BEFORE };
  }
  if (type === "compaction") return { kind: REWIND_KINDS.COMPACTION, role: "compaction", landing: REWIND_LANDING.AT };
  if (type === "branch_summary") return { kind: REWIND_KINDS.BRANCH_SUMMARY, role: "branchSummary", landing: REWIND_LANDING.AT };
  if (includeAllEntries && SETTINGS_KIND_BY_TYPE[type]) {
    return { kind: SETTINGS_KIND_BY_TYPE[type], role: type, landing: REWIND_LANDING.AT };
  }
  if (type !== "message") return null;
  const message = entry?.message && typeof entry.message === "object" ? entry.message : null;
  const role = typeof message?.role === "string" ? message.role : "";
  if (role === "bashExecution") return { kind: REWIND_KINDS.BASH_EXECUTION, role, landing: REWIND_LANDING.AT };
  if (role === "system") return { kind: REWIND_KINDS.SYSTEM_ENTRY, role, landing: REWIND_LANDING.AT };
  if (role === "user") {
    return isInjectedSystemText(textOfEntry(entry))
      ? { kind: REWIND_KINDS.SYSTEM, role, landing: REWIND_LANDING.BEFORE }
      : { kind: REWIND_KINDS.USER, role, landing: REWIND_LANDING.BEFORE };
  }
  if (role === "assistant") {
    return message?.stopReason === "aborted"
      ? { kind: REWIND_KINDS.INTERRUPTED, role, landing: REWIND_LANDING.AT }
      : { kind: REWIND_KINDS.ASSISTANT, role, landing: REWIND_LANDING.AT };
  }
  if (role === "toolResult") return { kind: REWIND_KINDS.TOOL_RESULT, role, landing: REWIND_LANDING.AT };
  return null;
}

/** 各种非聊天条目的 preview 字段（PLAN §3：compaction/branchSummary=summary；label=label；…）。 */
const PREVIEW_FIELDS = Object.freeze({
  [REWIND_KINDS.COMPACTION]: "summary",
  [REWIND_KINDS.BRANCH_SUMMARY]: "summary",
  [REWIND_KINDS.LABEL]: "label",
  [REWIND_KINDS.MODEL_CHANGE]: "modelId",
  [REWIND_KINDS.THINKING_LEVEL_CHANGE]: "thinkingLevel",
  [REWIND_KINDS.CONTEXT_EDIT]: "targetId",
  [REWIND_KINDS.CUSTOM]: "customType",
  [REWIND_KINDS.SESSION_INFO]: "name",
  [REWIND_KINDS.BASH_EXECUTION]: "command",
});

/** 取指定字段（entry 本体或 message 上均可；空串/坏值跳过）。 */
function fieldTextOf(entry, field) {
  for (const holder of [entry, entry?.message]) {
    if (!holder || typeof holder !== "object") continue;
    const value = holder[field];
    if (typeof value === "string" && value.trim()) return value;
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return "";
}

/** 树和单行预览共用正文提取；不展示思考块、工具参数、图片或 custom.data。 */
export function rewindPreviewText(entry, kind) {
  const field = PREVIEW_FIELDS[kind];
  let text = field ? fieldTextOf(entry, field) : "";
  if (!text) text = textOfEntry(entry);
  if (kind === REWIND_KINDS.SYSTEM) {
    const tag = notifyTagOf(text);
    text = tag ? tag.body || tag.tag : text;
  }
  return text;
}

function previewOf(entry, kind) {
  const line = rewindPreviewText(entry, kind).trimStart().split(/\r?\n/, 1)[0].trimEnd();
  return line.length > TEXT_PREVIEW_MAX ? `${line.slice(0, TEXT_PREVIEW_MAX)}…` : line;
}

/**
 * 落点路径（root→该 entry）上是否存在**未配对 toolCall**：assistant 条目声明的每个 toolCall id
 * 都要有路径上 `role==="toolResult"` 条目的 `toolCallId` 与之对应（同 server `warnings` 规则）。
 * @returns {boolean}
 */
export function danglingToolCallOnPath(entries, entryId) {
  const path = activeEntryPath(entries, entryId);
  const results = new Set();
  for (const entry of path) {
    if (entry?.type !== "message" || entry?.message?.role !== "toolResult") continue;
    const toolCallId = typeof entry.message.toolCallId === "string" ? entry.message.toolCallId : "";
    if (toolCallId) results.add(toolCallId);
  }
  for (const entry of path) {
    if (entry?.type !== "message" || entry?.message?.role !== "assistant") continue;
    for (const call of toolCallsOf(entry)) {
      if (!results.has(call.id)) return true;
    }
  }
  return false;
}

/** 轮次号（1 基）：该 entry 自身路径上（含自身）的 user 消息条数；一条 user 都没有时记第 1 轮。 */
function turnIndexFor(entries, entryId) {
  let turns = 0;
  for (const entry of activeEntryPath(entries, entryId)) {
    if (entry?.type === "message" && entry?.message?.role === "user") turns += 1;
  }
  return Math.max(1, turns);
}

/** 单点描述不回溯路径，供整棵树一次性建索引；工具配对只在选中具体落点时检查。 */
export function rewindPointInfo(entry, includeAllEntries) {
  const classified = classifyEntry(entry, includeAllEntries);
  if (!classified) return null;
  const toolName = classified.kind === REWIND_KINDS.TOOL_RESULT
    ? String(entry?.message?.toolName ?? "")
    : classified.role === "assistant" ? toolCallsOf(entry)[0]?.name ?? "" : "";
  return { ...classified, toolName, textPreview: previewOf(entry, classified.kind) };
}

/**
 * 可回退点列表。默认只列**活动路径**点（root→leaf 顺序）；`includeOffPath` 时把其余可列入的条目
 * （旧分支）按 append 顺序追加在末尾（`onActivePath:false`）；`includeAllEntries` 时额外列设置/记账条目。
 * @param {Array<any>} entriesOrMessages `/entries` 原始条目，或 `/history` messages（兜底变换）
 * @param {string|null} [leafId] 当前 leaf（`/entries` 的 `leafId`）
 * @param {{includeOffPath?:boolean, includeAllEntries?:boolean}} [opts]
 * @returns {{points:Array<any>, activeLeafId:string|null}}
 */
export function rewindPoints(entriesOrMessages, leafId, opts = {}) {
  const includeOffPath = opts?.includeOffPath === true;
  const includeAllEntries = opts?.includeAllEntries === true;
  const pointTypes = includeAllEntries ? ALL_ENTRY_TYPES : DEFAULT_ENTRY_TYPES;
  const { entries: list, fromMessages } = normalizeInput(entriesOrMessages);
  let leaf = typeof leafId === "string" && leafId ? leafId : null;
  // `/history` messages 没有 parent 链：整段就是活动路径 ⇒ leaf 缺省取最后一条。
  if (!leaf && fromMessages && list.length) leaf = list[list.length - 1].id;

  const path = activeEntryPath(list, leaf);
  const onPath = new Set(path.map((entry) => entry.id));
  const points = [];
  const seen = new Set();
  const addPoint = (entry, onActivePath) => {
    if (!entry || typeof entry.id !== "string" || !entry.id || seen.has(entry.id)) return;
    if (!pointTypes.has(entry.type)) return;
    const classified = rewindPointInfo(entry, includeAllEntries);
    if (!classified) return;
    seen.add(entry.id);
    const warning =
      classified.landing === REWIND_LANDING.AT && danglingToolCallOnPath(list, entry.id)
        ? REWIND_WARNING_DANGLING
        : null;
    const point = {
      entryId: entry.id,
      ...classified,
      onActivePath,
      isCurrentLeaf: entry.id === leaf,
      turnIndex: turnIndexFor(list, entry.id),
    };
    if (warning) point.warning = warning;
    points.push(point);
  };
  for (const entry of path) addPoint(entry, true);
  if (includeOffPath) {
    for (const entry of list) if (!onPath.has(entry?.id)) addPoint(entry, false);
  }
  return { points, activeLeafId: leaf };
}

/**
 * 确认判据（纯函数）：选择器与直达（长按/菜单）共用同一份（mobile-menu-r1 B 对齐 pi TUI `/tree`）。
 * - 只读（peek/attach 无 relay rewind）⇒ `disabled`（`rewind.confirmReadOnly`）；
 * - 没有 entryId（老会话缺锚点）⇒ `disabled`（`rewind.confirmNoEntry`）；
 * - 其余（含流式中）一律 `confirm`（含 user 点：纯回退，不进入编辑、不自动发送）；流式中且
 *   attach relay rewind 不可用时标 `needsAbort:true` —— 确认后先 abort + 等 settled 再 `/tree`（TUI 同序）；
 *   attach relay rewind 可用时由 owner handler 自己 abort+waitIdle，客户端跳过前置 abort。
 *   `warning` 只在 `confirm` 上进一步标明 `warn:true`（二次确认时拼接 `rewind.confirmWarnBody`）。
 * @param {{streaming?:boolean, readOnly?:boolean, hasEntry?:boolean, warning?:string|null, kind?:string|null, landing?:string|null, attachRewind?:boolean}} [input]
 * @returns {{action:"disabled"|"confirm", messageKey?:string, warn?:boolean, warningKey?:string|null, needsAbort?:boolean}}
 */
export function rewindConfirmPlan(input = {}) {
  const { streaming = false, readOnly = false, hasEntry = false, warning = null, attachRewind = false } = input ?? {};
  if (readOnly) return { action: "disabled", messageKey: "rewind.confirmReadOnly" };
  if (!hasEntry) return { action: "disabled", messageKey: "rewind.confirmNoEntry" };
  const base = {
    action: "confirm",
    warn: Boolean(warning),
    warningKey: warning ? "rewind.pickerWarnDangling" : null,
  };
  return streaming && !attachRewind ? { ...base, needsAbort: true } : base;
}

/**
 * 纯回退成功后的输入框回填判据（pi TUI `navigateTree` 返回 editorText，且只在 editor 为空时填入）：
 * - 服务端 `text` 为空（assistant/at 落点）⇒ 不填；
 * - 当前 composer 草稿非空白 ⇒ 不覆盖用户草稿；
 * - 行内编辑态进行中 ⇒ 不抢同一屏输入区（与行内编辑不冲突）；
 * - 否则回填被回退的 user/custom_message 原文；**只回填不自动发送**。
 * @param {{currentText?:string, serverText?:string|null, inlineEditing?:boolean}} [input]
 * @returns {{apply:boolean, text:string}}
 */
export function planRewindEditorFill({ currentText = "", serverText = "", inlineEditing = false } = {}) {
  const text = typeof serverText === "string" ? serverText : "";
  if (!text || inlineEditing === true) return { apply: false, text: "" };
  if (String(currentText ?? "").trim() !== "") return { apply: false, text: "" };
  return { apply: true, text };
}

/**
 * 回退命令文本：`/tree <entryId>`（与 `actions.js#rewindSessionAt` / android `editRewindCommand` 同口径）。
 * 空 entryId 返回空串（调用方据此拒绝，不发一个尾巴空的 `/tree `）。
 * @param {unknown} entryId
 * @returns {string}
 */
export function rewindCommandText(entryId) {
  const anchor = String(entryId ?? "").trim();
  return anchor ? `/tree ${anchor}` : "";
}
