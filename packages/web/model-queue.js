// 排队取回与队列行（platform-intent-r1 B-4，纯函数）：从 DOM 底座 state.js 抽到模型层叶子，
// 渲染层/状态层只调用（A6 模型层 DOM-free，A14 渲染层不得定义与意图表同名的纯函数）。
// 口径逐字照 TUI `restoreQueuedMessagesToEditor`（PLAN r11 D6 冻结口径）。
"use strict";

import { t } from "./i18n.js";

/** `queue` SSE 帧 / `/queue/*` 回包 → `{steering, followUp}` 两个字符串列表（坏形状归一成空）。 */
export function normalizeQueueFrame(raw) {
  const list = (value) => (Array.isArray(value) ? value.map((item) => (typeof item === "string" ? item : "")) : []);
  return { steering: list(raw?.steering), followUp: list(raw?.followUp) };
}

/** 排队条总数（会话副标题 `排队 N 条` 同口径）。 */
export function queueCount(queue) {
  const normalized = normalizeQueueFrame(queue);
  return normalized.steering.length + normalized.followUp.length;
}

/** 排队条的行数据：steering 在前、followUp 在后（与 TUI 取回顺序一致），每行带 kind/index 供单条撤回。 */
export function queueRows(queue) {
  const normalized = normalizeQueueFrame(queue);
  return [
    ...normalized.steering.map((text, index) => ({ kind: "steering", index, text })),
    ...normalized.followUp.map((text, index) => ({ kind: "followUp", index, text })),
  ];
}

/** 排队消息附件尾注前缀（与 composer.send 拼进文本、attachments.splitAttachments 剥的是同一个）。 */
const QUEUE_ATTACH_PREFIX = t("attachment.tag");

/**
 * 队列项文本 → `{text, docs}`：剥掉尾部连续的 `[附件] <path>` 行（连同其前空行）并把路径还原成文档附件。
 * 只剥尾部（与 messages 附件卡片同一口径），正文中间的同样文案不动。
 */
export function stripQueuedAttachments(text) {
  const lines = String(text ?? "").split("\n");
  const docs = [];
  let end = lines.length;
  let stripped = false;
  while (end > 0) {
    const line = lines[end - 1].trim();
    if (line === QUEUE_ATTACH_PREFIX || line.startsWith(`${QUEUE_ATTACH_PREFIX} `)) {
      const path = line.slice(QUEUE_ATTACH_PREFIX.length).trim();
      if (path) docs.unshift({ name: path.split(/[\\/]/).filter(Boolean).pop() || path, path });
      end -= 1;
      stripped = true;
      continue;
    }
    if (stripped && line === "") {
      end -= 1;
      continue;
    }
    break;
  }
  return { text: lines.slice(0, end).join("\n"), docs };
}

/** 从登记副本里按文本 FIFO 取一条（返回并移除；没有返回 null）。 */
function takeQueueRecord(pool, text) {
  if (!Array.isArray(pool)) return null;
  const want = String(text ?? "");
  const index = pool.findIndex((record) => String(record?.text ?? "") === want);
  return index >= 0 ? pool.splice(index, 1)[0] : null;
}

/**
 * 「撤回并编辑」的回填计划（逐字照 TUI `restoreQueuedMessagesToEditor`，PLAN r11 D6 冻结口径）：
 * `[steering..., followUp...]` 以空行（`\n\n`）连接，**排在当前草稿之前**；0 条时草稿原样不动。
 * 空/纯空白草稿不产生尾随空行（与 TUI 的 `filter(t => t.trim())` 同义）。
 * 同时把每条队列项尾部的 `[附件] <path>` 尾注剥掉并按顺序收进 `docs`（登记里的图片/文档原件一并放进
 * 计划快照，不再让 `[附件]` 文本残留在输入框/跑到附件卡片里）。N3 分支 B（2026-12-20）：计划里的
 * `images` 只是原件快照，调用方回填输入区时只取 `docs`、图片不回填（`state.js#restoreRestoredAttachments`）。
 * @param {{steering?:string[], followUp?:string[]}} queue
 * @param {string} [currentText] 当前草稿
 * @param {Array<{text:string, images?:any[], docs?:any[]}>|null} [records] 附件登记副本（缺省无附件）
 */
export function dequeuePlan(queue, currentText = "", records = null) {
  const rawRows = queueRows(queue);
  const draft = typeof currentText === "string" ? currentText : "";
  if (!rawRows.length) return { count: 0, text: draft, images: [], docs: [], rows: [] };
  const pool = Array.isArray(records) ? records.map((record) => ({ ...record, images: [...(record?.images ?? [])], docs: [...(record?.docs ?? [])] })) : [];
  const images = [];
  const docs = [];
  const rows = rawRows.map((row) => {
    const record = takeQueueRecord(pool, row.text);
    const parsed = stripQueuedAttachments(row.text);
    for (const img of record?.images ?? []) images.push(img);
    const seen = new Set();
    for (const doc of [...(record?.docs ?? []), ...parsed.docs]) {
      if (!doc?.path || seen.has(doc.path)) continue;
      seen.add(doc.path);
      docs.push(doc);
    }
    return { ...row, text: parsed.text };
  });
  const queued = rows.map((row) => row.text).join("\n\n");
  const text = [queued, draft].filter((part) => part.trim()).join("\n\n");
  return { count: rawRows.length, text, images, docs, rows };
}

/**
 * 停止发送的取回计划（B-35 / R2-28，修 X8 假绿；跨端夹具 `abort-plan-*`）：
 * 顺序恒为 `clear → dequeue → abort`；队列取回口径与 B-4 `dequeuePlan` 逐字同源。
 * `clearOk=false`（`POST /queue/clear` 失败）⇒ `degraded:true`，仍按同一快照算取回文本并继续 abort
 * （失败降级：不把 abort 搭进去）。
 * @param {{steering?:string[], followUp?:string[]}} queue
 * @param {{currentText?:string, clearOk?:boolean, records?:any[]|null}} [opts]
 * @returns {{order:string[], degraded:boolean, count:number, text:string, images:any[], docs:any[], rows:any[]}}
 */
export function abortPlan(queue, { currentText = "", clearOk = true, records = null } = {}) {
  const plan = dequeuePlan(queue, currentText, records);
  return {
    order: ["clear", "dequeue", "abort"],
    degraded: clearOk === false,
    count: plan.count,
    text: plan.text,
    images: plan.images,
    docs: plan.docs,
    rows: plan.rows,
  };
}

// ---------- queue-reorder-r1 Stage 2：改序/切 kind/来源/快照合并（纯函数，DOM-free） ----------

const QUEUE_KINDS = ["steering", "followUp"];

/** 行数据按 steering 在前、followUp 在后重排，并把 index 归一成该 kind 内下标（契约冻结口径）。 */
function rebuildQueueRows(rows) {
  const steering = rows.filter((row) => row.kind === "steering").map((row, index) => ({ ...row, index }));
  const followUp = rows.filter((row) => row.kind === "followUp").map((row, index) => ({ ...row, index }));
  return [...steering, ...followUp];
}

/**
 * `queue` 帧/回包 → 统一行数据 `[{id, kind, index, text, source, sourceTag, locked, legacy}]`。
 * 新服务端带 `items`（`index` 是 kind 内下标，顺序 `[steering..., followUp...]`）；旧服务端的帧没有 `items`
 * ⇒ 从 `steering/followUp` 合成无 id 行并标 `legacy: true`（UI 按它隐藏排序/切 kind 控件、不弹警告）。
 */
export function queueItemsOf(frame) {
  const raw = Array.isArray(frame?.items) ? frame.items : null;
  if (raw && raw.length) {
    const rows = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const kind = QUEUE_KINDS.includes(item.kind) ? item.kind : null;
      if (!kind) continue;
      const tag = item.sourceTag && typeof item.sourceTag === "object" ? item.sourceTag : null;
      rows.push({
        id: typeof item.id === "string" && item.id ? item.id : null,
        kind,
        index: Number.isInteger(item.index) && item.index >= 0 ? item.index : 0,
        text: typeof item.text === "string" ? item.text : "",
        source: item.source === "system" || item.source === "user" || item.source === "unknown" ? item.source : "unknown",
        sourceTag: tag ? { source: String(tag.source ?? ""), kind: tag.kind == null ? null : String(tag.kind) } : null,
        locked: item.locked === true,
        legacy: false,
      });
    }
    if (rows.length) return rebuildQueueRows(rows);
  }
  return queueRows(frame).map((row) => ({
    ...row,
    id: null,
    source: "unknown",
    sourceTag: null,
    locked: false,
    legacy: true,
  }));
}

/** 是否支持新控件（排序/切 kind/丢失面警告）：帧带 items 且每行都有 id；旧服务端帧一律 false。 */
export function queueSupportsReorder(queue) {
  const items = Array.isArray(queue?.items) ? queue.items : null;
  return Boolean(items && items.length && items.every((row) => !row.legacy && typeof row.id === "string" && row.id));
}

/** 把行数组套回队列快照（乐观更新用；保留 version 等既有字段；行按 steering 在前/kind 内下标归一，对齐安卓 QueueOps.kt）。 */
export function queueWithRows(queue, rows) {
  const list = rebuildQueueRows((Array.isArray(rows) ? rows : []).map((row) => ({ ...row })));
  const base = queue && typeof queue === "object" ? queue : {};
  return {
    ...base,
    steering: list.filter((row) => row.kind === "steering").map((row) => row.text),
    followUp: list.filter((row) => row.kind === "followUp").map((row) => row.text),
    items: list,
  };
}

/** 把源项挪到目标 kind 的下标（splice 语义：先摘源项再按目标下标插入），再归一各 kind 的 index。 */
function moveRows(rows, item, toKind, toIndex) {
  const rest = rows.filter((row) => row !== item);
  const target = rest.filter((row) => row.kind === toKind);
  const others = rest.filter((row) => row.kind !== toKind);
  const inserted = [...target.slice(0, toIndex), { ...item, kind: toKind }, ...target.slice(toIndex)];
  return rebuildQueueRows([...others, ...inserted]);
}

/**
 * 同 kind 改序 / 跨 kind 显式落点的计划：`{id, from, to, omitIndex, noop, next}`（找不到项/坏参数返回 null）。
 * 同 kind 必须给整数 `toIndex`；`to.index === 删除前长度` 规范化为末尾（`len-1`）；等价目标判 `noop`。
 * 跨 kind 省略 `toIndex` 按 §4.3 钳制 `min(fromIndex, targetLen)`；显式下标越界返回 null。
 */
export function movePlan(rows, id, toKind, toIndex) {
  const list = Array.isArray(rows) ? rows : [];
  const item = list.find((row) => row?.id && row.id === id);
  if (!item || !QUEUE_KINDS.includes(toKind)) return null;
  const targetLen = list.filter((row) => row.kind === toKind).length;
  if (toKind === item.kind) {
    if (!Number.isInteger(toIndex)) return null;
    const lastIndex = Math.max(0, targetLen - 1);
    const normalized = toIndex === targetLen ? lastIndex : toIndex;
    if (normalized < 0 || normalized > lastIndex) return null;
    const next = moveRows(list, item, toKind, normalized);
    return {
      id,
      from: { kind: item.kind, index: item.index },
      to: { kind: toKind, index: normalized },
      omitIndex: false,
      noop: normalized === item.index,
      next,
    };
  }
  const index = toIndex == null ? Math.min(item.index, targetLen) : toIndex;
  if (!Number.isInteger(index) || index < 0 || index > targetLen) return null;
  return {
    id,
    from: { kind: item.kind, index: item.index },
    to: { kind: toKind, index },
    omitIndex: false,
    noop: false,
    next: moveRows(list, item, toKind, index),
  };
}

/** 切 kind 的目标位置（两端/服务端同一公式）：`min(fromIndex, 目标组当前长度)`，保持原相对位置。 */
export function toggleKindTarget(item, snapshot) {
  const list = Array.isArray(snapshot) ? snapshot : queueItemsOf(snapshot);
  const kind = item?.kind === "steering" ? "followUp" : "steering";
  const targetLen = list.filter((row) => row.kind === kind).length;
  const fromIndex = Number.isInteger(item?.index) && item.index >= 0 ? item.index : 0;
  return { kind, index: Math.min(fromIndex, targetLen) };
}

/** 切 kind 计划：请求省略 `to.index`（`omitIndex: true`，由服务端按同一公式钳制）；本地乐观预演用 `next`。 */
export function toggleKindPlan(rows, id) {
  const list = Array.isArray(rows) ? rows : [];
  const item = list.find((row) => row?.id && row.id === id);
  if (!item) return null;
  const to = toggleKindTarget(item, list);
  return {
    id,
    from: { kind: item.kind, index: item.index },
    to,
    omitIndex: true,
    noop: false,
    next: moveRows(list, item, to.kind, to.index),
  };
}

/** 来源徽标文案（system → 带 tag；unknown → 外部；user 无徽标；旧帧 legacy 不显示）。 */
export function sourceBadgeOf(item) {
  if (!item || item.legacy) return null;
  if (item.source === "system") {
    const tag = item.sourceTag?.source
      ? (item.sourceTag.kind ? `${item.sourceTag.source}:${item.sourceTag.kind}` : item.sourceTag.source)
      : "";
    return tag ? t("state.queueSourceSystem", { tag }) : t("state.queueSourceSystemPlain");
  }
  if (item.source === "unknown") return t("state.queueSourceUnknown");
  return null;
}

/**
 * 附件登记按队列项 id 对账/重排：id 优先（改序/切 kind 后附件跟着项走），但 id 命中还须文本一致
 * （hub 重启/影子重建后 id 会复用，只认 id 会把附件串到别项）；文本不符或无 id 的记录按文本 FIFO 认领
 * 当前行并回写 id（旧服务端/首次绑定）；未被任何当前行认领的记录（项已撤回/被消费）丢弃。
 * 返回按 `nextRows` 顺序排好的新登记表。
 */
export function reconcileQueuedAttachments(records, nextRows) {
  const list = Array.isArray(records) ? records : [];
  const rows = Array.isArray(nextRows) ? nextRows : [];
  const byId = new Map();
  for (const row of rows) if (row?.id) byId.set(row.id, row);
  const taken = new Map();
  const claimed = new Set();
  for (const record of list) {
    if (!record?.id) continue;
    const row = byId.get(record.id);
    if (row && !taken.has(row) && String(row?.text ?? "") === String(record?.text ?? "")) {
      taken.set(row, record);
      claimed.add(record);
    }
  }
  for (const record of list) {
    if (claimed.has(record)) continue;
    const want = String(record?.text ?? "");
    const row = rows.find((candidate) => !taken.has(candidate) && String(candidate?.text ?? "") === want);
    if (row) taken.set(row, record);
  }
  const out = [];
  for (const row of rows) {
    const record = taken.get(row);
    if (!record) continue;
    out.push(row.id ? { ...record, id: row.id } : { ...record });
  }
  return out;
}

/**
 * 权威队列快照合并（version 单调 + 附件按 id 重排）：
 *  - 帧带更旧 version → 丢弃（`stale: true`，保持当前快照）；
 *  - `deps.inFlight`（本端有乐观操作在飞）且帧 version 不高于当前 → 丢弃（中间/旧帧不闪回，等权威回包或更高版帧）；
 *  - 旧服务端帧（无 items）保留 `items: null`（UI 隐藏新控件、走旧文本差口径）；
 *  - `deps.queuedAttachments`（Map）按 id 对账重排该会话的附件登记。
 */
export function applyQueueSnapshot(prevQueue, frame, deps = {}) {
  const prev = prevQueue && typeof prevQueue === "object" ? prevQueue : null;
  const prevVersion = Number.isFinite(prev?.version) ? prev.version : null;
  const frameVersion = Number.isFinite(frame?.version) ? frame.version : null;
  if (prevVersion !== null && frameVersion !== null) {
    if (frameVersion < prevVersion) return { queue: prev, stale: true };
    if (deps.inFlight && frameVersion <= prevVersion) return { queue: prev, stale: true };
  }
  const normalized = normalizeQueueFrame(frame);
  const hasItems = Array.isArray(frame?.items);
  const rows = queueItemsOf(frame);
  const queue = {
    steering: normalized.steering,
    followUp: normalized.followUp,
    items: hasItems ? rows : null,
    version: frameVersion !== null ? frameVersion : (prevVersion ?? undefined),
  };
  const sessionId = deps.sessionId;
  const map = deps.queuedAttachments;
  if (sessionId && map && typeof map.get === "function") {
    const before = map.get(sessionId) ?? [];
    const next = reconcileQueuedAttachments(before, rows);
    if (next.length) map.set(sessionId, next);
    else if (before.length || (typeof map.has === "function" && map.has(sessionId))) map.delete(sessionId);
  }
  return { queue, stale: false };
}

/**
 * 改序/切 kind 请求体（纯函数，便于断言「切 kind 省略 to.index」）：
 * `{id, from, to:{kind,index?}, expectedVersion?, opId?}`。
 */
export function queueMoveRequestBody(plan, expectedVersion, opId) {
  if (!plan || !plan.id) return null;
  const to = plan.omitIndex ? { kind: plan.to.kind } : { kind: plan.to.kind, index: plan.to.index };
  const body = { id: plan.id, from: { kind: plan.from.kind, index: plan.from.index }, to };
  if (Number.isFinite(expectedVersion)) body.expectedVersion = expectedVersion;
  if (opId) body.opId = opId;
  return body;
}

/** 旧队列 → 新队列里被撤掉的那些文本（按出现次数，重复文本一次撤几条就吐几次；旧服务端无 id 帧的回退口径）。 */
export function removedQueueTexts(prevQueue, nextQueue) {
  const count = (queue) => {
    const map = new Map();
    for (const row of queueRows(queue)) map.set(row.text, (map.get(row.text) ?? 0) + 1);
    return map;
  };
  const oldCounts = count(prevQueue);
  const newCounts = count(nextQueue);
  const out = [];
  for (const [text, oldN] of oldCounts) {
    for (let i = 0; i < oldN - (newCounts.get(text) ?? 0); i += 1) out.push(text);
  }
  return out;
}

/**
 * 拖动计划：同组内走 `movePlan`；跨组分支第一阶段不接线（Stage 4 放开）——返回 null，不产生 move 请求。
 */
export function dragPlan(rows, id, toKind, toIndex) {
  const list = Array.isArray(rows) ? rows : [];
  const item = list.find((row) => row?.id && row.id === id);
  if (!item) return null;
  if (toKind !== item.kind) return null; // 第一阶段不接线（Stage 4 放开）：跨组拖动不产生 move 请求
  return movePlan(list, id, toKind, toIndex);
}
