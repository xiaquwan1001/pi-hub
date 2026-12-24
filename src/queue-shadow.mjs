// hub 侧虚拟队列层（DESIGN §4.1/§4.4）：每会话影子快照 + version + hub id + 帧保持/合并 + opId LRU。
//
// 只做状态与纯变换的薄封装（真正的 pi 交互在 server.mjs 的事务外壳里）：
//   - `attachQueueShadow(session)` 给会话挂上 `queueFrameHook`：所有 `queue` 帧先过这里；
//     * hold 期间（一次 clear→改→重投窗口）只把真实快照记入 `pendingSnapshot`/`holdObserved`，
//       **不参与对账、不改写影子 items、不 emit 中间帧**（`clear_queue` 的空帧不得抹掉 id/来源元数据）；
//     * 自由态：对账（`reconcileItems`）后统一 emit 一帧权威 `queue`（含 items/version）；
//   - 事务结束时由 server 调 `publishQueueFrame` 统一出一帧权威帧并递增 version（DESIGN §4.1 不变量）；
//   - `opId` 会话内 LRU：同 opId 重放直接返回缓存响应，不再触碰 pi。
import { QUEUE_KINDS, normalizeQueue, queueItemsOf, reconcileItems } from "./queue-ops.mjs";

/** 会话内 `opId` LRU 容量（DESIGN §4.2 建议最近 32 条）。 */
export const QUEUE_OP_LRU_MAX = 32;
/** 用户入队文本短 LRU（来源分类用：hub 自己的 prompt/steer/follow-up 提交文本）。 */
const USER_TEXT_MAX = 64;
const USER_TEXT_TTL_MS = 10 * 60 * 1000;
/** 「刚落下的 queue 帧已移除同文本项」的守卫时间窗（pi 顺序安全：queue_update 先于 user_message）。 */
const QUEUE_REMOVED_GUARD_TTL_MS = 5000;

/** @type {WeakMap<object, object>} session → queue state。 */
const states = new WeakMap();

function createQueueState() {
  return {
    /** hub 单调递增；每次权威 queue 帧/操作成功 +1（首次可信快照 = 1）。 */
    version: 0,
    /** 是否观测过可信快照（GET queue 在 known:false 时如实回空/0，不伪造）。 */
    known: false,
    /** 短窗口释放锁后置 true：下一帧/下一次操作取真实快照对账后清 false（DESIGN §4.4）。 */
    needsReconcile: false,
    /** 影子 items（顺序 = [steering..., followUp...]）：{id,kind,index,text,source,sourceTag,locked,images}。 */
    items: [],
    /** 帧保持（一次事务期间为 true）。 */
    held: false,
    /** hold 期间最后观测到的真实快照 `{steering, followUp}`。 */
    pendingSnapshot: null,
    /** hold 期间观测到的所有快照（回滚保留窗口内外部新增用）。 */
    holdObserved: [],
    /** publish 时绕过 hook（避免权威帧被再次对账）。 */
    bypass: false,
    /** 等待「有队列帧到达」的短窗口锁持有者（prompt/steer/follow-up）。 */
    frameWaiters: new Set(),
    /** opId → 上次成功响应（LRU，Map 插入序）。 */
    opIds: new Map(),
    /** hub 近期自己入队的文本（来源分类 `user`；`{text, ts, kind}`，kind 可为 null）。 */
    userTexts: [],
    /** 最近一次自由态 queue 帧移除的项（`{ts, texts}`）：user_message 兜底钩子据此判「已由 queue 帧对账」。 */
    lastQueueRemoved: null,
  };
}

/** 规范化一份队列文本快照（`{steering: string[], followUp: string[]}`）。 */
export function queueSnap(snapshot) {
  return normalizeQueue(snapshot);
}

/** items → 文本队列（items 顺序 = [steering..., followUp...]）。 */
export function queueFromItems(items) {
  const q = { steering: [], followUp: [] };
  for (const item of items ?? []) {
    if (QUEUE_KINDS.includes(item?.kind) && typeof item.text === "string") q[item.kind].push(item.text);
  }
  return q;
}

/** 两份 `{steering, followUp}` 文本队列逐项相等（kind + 顺序 + 文本）。 */
export function queueEquals(a, b) {
  const qa = normalizeQueue(a);
  const qb = normalizeQueue(b);
  return (
    qa.steering.length === qb.steering.length &&
    qa.followUp.length === qb.followUp.length &&
    qa.steering.every((text, i) => text === qb.steering[i]) &&
    qa.followUp.every((text, i) => text === qb.followUp[i])
  );
}

/** 影子 items 与一份真实文本快照是否逐项一致（同 kind/顺序/文本）。 */
export function queueItemsEqualSnapshot(items, snapshot) {
  return queueEquals(queueFromItems(items), snapshot);
}

function flattenQueue(snapshot) {
  const q = normalizeQueue(snapshot);
  const out = [];
  for (const kind of QUEUE_KINDS) q[kind].forEach((text, index) => out.push({ kind, index, text }));
  return out;
}

function userTextsOf(state) {
  const now = Date.now();
  const kept = [];
  for (const entry of state.userTexts) {
    if (!entry || typeof entry.text !== "string") continue;
    if (now - entry.ts > USER_TEXT_TTL_MS) continue;
    kept.push(entry);
  }
  state.userTexts = kept;
  return new Set(kept.map((entry) => entry.text));
}

/** 最近 hub 自己入队文本 → images 列表（来源分类与队列影子补图共用同一 TTL）。 */
export function queueKnownImages(state) {
  if (!state) return new Map();
  userTextsOf(state);
  const out = new Map();
  for (const entry of state.userTexts) {
    if (entry?.images && Array.isArray(entry.images) && entry.images.length && !out.has(entry.text)) {
      out.set(entry.text, entry.images);
    }
  }
  return out;
}

/** 当前有效的 hub 入队文本集合（来源分类 `user` 判据；也供已知/未知分支直接构造 items 用）。 */
export function queueKnownTexts(state) {
  return userTextsOf(state);
}

/** 记一条 hub 自己真会写进队列的文本（带 `streamingBehavior` 的 prompt / steer / follow-up；
 * attach 与不带 `streamingBehavior` 的 prompt 不入队，不记），用于来源分类 `user`。
 * `kind`（可选，默认 null）：记录提交对应的队列种类 `steering`/`followUp`（兼容旧两参调用）。 */
export function recordQueueUserText(state, text, kind = null, images = null) {
  if (!state) return false;
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (!trimmed) return false;
  const normalizedKind = QUEUE_KINDS.includes(kind) ? kind : null;
  const cleanImages = Array.isArray(images)
    ? images.filter((it) => it && typeof it.data === "string" && typeof it.mimeType === "string").map((it) => ({ data: it.data, mimeType: it.mimeType }))
    : null;
  state.userTexts = state.userTexts.filter((entry) => entry.text !== trimmed);
  state.userTexts.push({ text: trimmed, ts: Date.now(), kind: normalizedKind, images: cleanImages && cleanImages.length ? cleanImages : null });
  if (state.userTexts.length > USER_TEXT_MAX) state.userTexts.splice(0, state.userTexts.length - USER_TEXT_MAX);
  return true;
}

/** 权威快照（GET queue 与 409 `error.data.current` 用）：`{steering,followUp,items,version,known}`。 */
export function queueSnapshot(state) {
  const items = queueItemsOf(state.items);
  const steering = [];
  const followUp = [];
  for (const item of items) {
    if (item.kind === "steering") steering.push(item.text);
    else if (item.kind === "followUp") followUp.push(item.text);
  }
  return { steering, followUp, items, version: state.version, known: state.known };
}

/** 队列操作 200 响应体（旧字段 steering/followUp 逐字不变 + 只增 items/version）。 */
export function queueOpResponse(state) {
  const { steering, followUp, items, version } = queueSnapshot(state);
  return { steering, followUp, items, version };
}

/**
 * 统一发一帧权威 `queue`（先对账、再递增 version、走 session.emit 保持 seq/ring/replay 一致）。
 * `bump:false` 用于 known:false 首次建可信快照（version 置 1，不额外 +1）。
 * @returns {{type:string,steering:string[],followUp:string[],items:object[],version:number}}
 */
export function publishQueueFrame(session, state, snapshot, { bump = true } = {}) {
  const q = normalizeQueue(snapshot);
  state.items = reconcileItems(state.items, q, { knownTexts: userTextsOf(state) });
  state.known = true;
  if (bump) state.version = state.version > 0 ? state.version + 1 : 1;
  else if (state.version < 1) state.version = 1;
  state.needsReconcile = false;
  const payload = {
    type: "queue",
    steering: q.steering,
    followUp: q.followUp,
    items: queueItemsOf(state.items),
    version: state.version,
  };
  state.bypass = true;
  try {
    session.emit(payload);
  } finally {
    state.bypass = false;
  }
  return payload;
}

/** 旧影子 items 相对新快照被移除的文本（多重集差；空文本忽略）。 */
function queueRemovedTexts(beforeItems, snapshot) {
  const q = normalizeQueue(snapshot);
  const remaining = new Map();
  for (const kind of QUEUE_KINDS) {
    for (const text of q[kind]) {
      const t = String(text ?? "").trim();
      if (!t) continue;
      remaining.set(t, (remaining.get(t) ?? 0) + 1);
    }
  }
  const removed = [];
  for (const item of beforeItems ?? []) {
    const t = String(item?.text ?? "").trim();
    if (!t) continue;
    const n = remaining.get(t) ?? 0;
    if (n > 0) remaining.set(t, n - 1);
    else removed.push(t);
  }
  return removed;
}

/** 把本次 queue 帧移除的文本并入 `lastQueueRemoved`（窗口内累加，供紧随其后的 user_message 判定）。 */
function recordQueueRemoved(state, removed) {
  if (!removed.length) return;
  const now = Date.now();
  const prev = state.lastQueueRemoved;
  const kept = prev && now - prev.ts <= QUEUE_REMOVED_GUARD_TTL_MS && Array.isArray(prev.texts) ? prev.texts : [];
  state.lastQueueRemoved = { ts: now, texts: [...kept, ...removed].slice(-16) };
}

/** hold 期间收到的帧只记入 `pendingSnapshot` / `holdObserved`，不 emit（DESIGN §4.1）。 */
function handleQueueFrame(session, state, event) {
  if (state.bypass) return event;
  const snapshot = normalizeQueue(event);
  if (state.held) {
    state.pendingSnapshot = snapshot;
    state.holdObserved.push(snapshot);
  } else {
    const removed = queueRemovedTexts(state.items, snapshot);
    publishQueueFrame(session, state, snapshot, { bump: true });
    recordQueueRemoved(state, removed);
  }
  for (const resolve of [...state.frameWaiters]) {
    try {
      resolve();
    } catch {
      /* waiter 自己处理 */
    }
  }
  // 自由态：权威帧已在 publishQueueFrame 里 emit（含 items/version）；原始裸帧一律不重复发。
  return null;
}

/**
 * 投递文本匹配：trim 后逐字相等，或 pi 带图时在正文后追加 `\n\n<尺寸提示>` ⇒ 前缀命中
 * （agent-session.js:819-828；覆盖 user_message 回显正文与队列原文不完全相等的情况）。
 */
function deliveryTextMatches(itemText, deliveredText) {
  const item = typeof itemText === "string" ? itemText.trim() : "";
  if (!item) return false;
  const delivered = typeof deliveredText === "string" ? deliveredText.trim() : "";
  if (!delivered) return false;
  return delivered === item || delivered.startsWith(`${item}\n\n`);
}

/** 刚落下的 queue 帧是否已移除同文本项（是则消费一条记录返回 true，本次 user_message 不再重复删项）。 */
function takeRecentQueueRemoved(state, deliveredText) {
  const rec = state.lastQueueRemoved;
  if (!rec || !Array.isArray(rec.texts) || rec.texts.length === 0) return false;
  if (Date.now() - rec.ts > QUEUE_REMOVED_GUARD_TTL_MS) {
    state.lastQueueRemoved = null;
    return false;
  }
  const index = rec.texts.findIndex((removedText) => deliveryTextMatches(removedText, deliveredText));
  if (index < 0) return false;
  rec.texts.splice(index, 1);
  if (rec.texts.length === 0) state.lastQueueRemoved = null;
  return true;
}

/**
 * `user_message` 到达 = 排队项已投递（pi 的 queue_update 可能漏发/滞后）：
 * 若刚落下的 queue 帧已移除同文本项（`lastQueueRemoved`），本次视为已由 queue 帧对账、返回 false
 * （不得误删仍在队列的同文本另一项：同文本 steer+followUp 时 steering 的 queue_update 先到）；
 * 否则按 steering 优先、followUp 次之的 FIFO 从影子移除首个同文本项并广播权威 queue 帧。
 * hold 期间跳过（事务结束会统一发布权威帧，不破坏 clear→改→重投窗口）。
 */
function handleUserMessageDelivered(session, state, text) {
  if (state.held) return false;
  const target = typeof text === "string" ? text.trim() : "";
  if (!target) return false;
  if (takeRecentQueueRemoved(state, target)) return false;
  let index = state.items.findIndex((item) => item?.kind === "steering" && deliveryTextMatches(item?.text, target));
  if (index < 0) index = state.items.findIndex((item) => item?.kind === "followUp" && deliveryTextMatches(item?.text, target));
  if (index < 0) return false;
  const next = queueFromItems(state.items.filter((_, i) => i !== index));
  publishQueueFrame(session, state, next, { bump: true });
  return true;
}

/** 给会话挂影子状态与队列帧钩子（幂等）。 */
export function attachQueueShadow(session) {
  if (!session || typeof session !== "object") return null;
  let state = states.get(session);
  if (state) return state;
  state = createQueueState();
  states.set(session, state);
  // 暴露为会话属性（DESIGN §4.1 口径；测试/排障可读）。
  session.queueShadow = state;
  session.queueFrameHook = (event) => handleQueueFrame(session, state, event);
  session.queueUserMessageHook = (event) => handleUserMessageDelivered(session, state, event?.text);
  return state;
}

export function ensureQueueState(session) {
  return attachQueueShadow(session);
}

export function queueStateOf(session) {
  return states.get(session) ?? null;
}

/** 事务进入 clear→改→重投窗口：开始 hold（必须在 clear_queue **之前**调用）。 */
export function beginQueueHold(state) {
  state.held = true;
  state.pendingSnapshot = null;
  state.holdObserved = [];
}

/** 事务结束/失败/早退的唯一释放点：清 hold 与暂存观测。 */
export function endQueueHold(state) {
  state.held = false;
  state.pendingSnapshot = null;
  state.holdObserved = [];
}

/** opId 命中（命中时刷新 LRU 顺序）返回缓存响应，否则 null。 */
export function lookupQueueOp(state, opId) {
  if (!opId || !state.opIds.has(opId)) return null;
  const cached = state.opIds.get(opId);
  state.opIds.delete(opId);
  state.opIds.set(opId, cached);
  return cached;
}

/** 记录一次成功响应（同会话 LRU 上限 32；只存内存，重启即失效 = 用户 2026-12-19 裁定）。 */
export function rememberQueueOp(state, opId, response) {
  if (!opId) return response;
  if (state.opIds.has(opId)) state.opIds.delete(opId);
  state.opIds.set(opId, response);
  while (state.opIds.size > QUEUE_OP_LRU_MAX) {
    const oldest = state.opIds.keys().next().value;
    state.opIds.delete(oldest);
  }
  return response;
}

/**
 * 窗口内观测到的「外部新增」项（不在原快照、不在本次重投集合里的新文本）：
 * 按出现顺序保留，供回滚时追加在后（DESIGN §4.4 残余外部窗口策略）。
 * @returns {{kind:string,text:string}[]}
 */
export function externalQueueItems(observed, cleared, planned) {
  const knownKeys = new Set();
  for (const source of [cleared, planned]) {
    for (const item of flattenQueue(source)) knownKeys.add(`${item.kind}\u0000${item.text}`);
  }
  const maxSeen = new Map();
  for (const snap of observed ?? []) {
    const counts = new Map();
    for (const item of flattenQueue(snap)) {
      const key = `${item.kind}\u0000${item.text}`;
      if (knownKeys.has(key)) continue;
      const entry = counts.get(key) ?? { kind: item.kind, text: item.text, count: 0 };
      entry.count += 1;
      counts.set(key, entry);
    }
    for (const [key, entry] of counts) {
      const prev = maxSeen.get(key);
      if (!prev || entry.count > prev.count) maxSeen.set(key, { kind: entry.kind, text: entry.text, count: entry.count });
    }
  }
  if (maxSeen.size === 0) return [];
  const emitted = new Map();
  const out = [];
  for (const snap of observed ?? []) {
    const counts = new Map();
    for (const item of flattenQueue(snap)) {
      const key = `${item.kind}\u0000${item.text}`;
      if (!maxSeen.has(key)) continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    for (const [key, count] of counts) {
      const want = Math.min(count, maxSeen.get(key).count);
      const already = emitted.get(key) ?? 0;
      if (want <= already) continue;
      const entry = maxSeen.get(key);
      for (let i = already; i < want; i++) out.push({ kind: entry.kind, text: entry.text });
      emitted.set(key, want);
    }
  }
  return out;
}

/** 把外部新增项追加到原快照各 kind 的末尾（回滚用）。 */
export function appendQueueItems(queue, items) {
  const q = normalizeQueue(queue);
  const next = { steering: [...q.steering], followUp: [...q.followUp] };
  for (const item of items ?? []) {
    if (QUEUE_KINDS.includes(item?.kind) && typeof item.text === "string") next[item.kind].push(item.text);
  }
  return next;
}
