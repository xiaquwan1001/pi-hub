// 排队消息的单项操作（撤回 / 编辑 / 改序 / 切 kind）——纯函数 + 重提交计划 + 影子对账。
//
// 背景（ui-r17 T4）：pi RPC 只有 `clear_queue`（一次拿全量、清空，见 pi docs/rpc-commands.md），
// 没有「删一条 / 改一条 / 改序」。hub 的能力只能这样拼：`clear_queue` 拿到全量 → 在内存里改一项 →
// 按原顺序、原行为（steering→`steer` / followUp→`follow_up`）重新投回去。
//
// 这里只放**纯逻辑**（单测 test/queue-ops.mjs，不 spawn pi）：HTTP 路由只负责 clear / 重投 / 回滚。
// 改序/切 kind 的语义冻结在 `docs/archive/queue-reorder-r1/DESIGN.md` §4.2/§4.3：
//   - 同 kind：先 splice 移除源项，再按目标下标插入（`to.index === 删除前长度` 视为末尾）；
//   - 跨 kind：`to.index` 可省/为 null → `min(fromIndex, 目标组当前长度)`（保持原相对位置，用户 2026-12-19 裁定）；
//   - `items[].index` 永远是「该 kind 内下标」，不是 items 扁平数组下标。

/** 两种队列：本轮插话（steering）与说完再发（followUp）。 */
export const QUEUE_KINDS = ["steering", "followUp"];

/**
 * 插件/系统注入消息的标签（与 web `model.js#NOTIFY_TAG_RE`、android `NotifyTag` 同一把尺）：
 * `【pi:<source>(:<kind>)?】正文`。来源分类只此一份定义（sessions-index 也从这里取），不引第二把尺。
 */
export const SYSTEM_NOTIFY_TAG_RE = /^\s*【pi:([a-z0-9][a-z0-9._-]*)(?::([a-z0-9][a-z0-9._-]*))?】/;

/** 单项操作失败：`code` 直接当 HTTP 错误码用（400 系列），`queue` 是**当前真实队列**（已回滚）。 */
export class QueueOpError extends Error {
  constructor(code, message, queue = null) {
    super(message);
    this.name = "QueueOpError";
    this.code = code;
    this.queue = queue;
  }
}

const textOf = (v) => (typeof v === "string" ? v : "");

/** 把 `clear_queue` 的返回（或任何形状的入参）归一成 `{steering: string[], followUp: string[]}`。 */
export function normalizeQueue(raw) {
  const steering = Array.isArray(raw?.steering) ? raw.steering.map(textOf) : [];
  const followUp = Array.isArray(raw?.followUp) ? raw.followUp.map(textOf) : [];
  return { steering, followUp };
}

/** 拷贝一份（防止调用方改到入参；纯函数语义）。 */
export function cloneQueue(queue) {
  const q = normalizeQueue(queue);
  return { steering: [...q.steering], followUp: [...q.followUp] };
}

function validateKind(kind) {
  if (!QUEUE_KINDS.includes(kind)) {
    throw new QueueOpError("invalid_queue_kind", 'kind must be "steering" or "followUp"');
  }
}

function validateIndex(list, index) {
  if (!Number.isInteger(index) || index < 0 || index >= list.length) {
    throw new QueueOpError("invalid_queue_index", `queue index ${index} out of range (0..${list.length - 1})`);
  }
}

/** 撤回一条：返回新队列（原队列不动）。越界/坏 kind 抛 [QueueOpError]。 */
export function applyQueueRemove(queue, kind, index) {
  validateKind(kind);
  const next = cloneQueue(queue);
  validateIndex(next[kind], index);
  next[kind].splice(index, 1);
  return next;
}

/**
 * 编辑一条：返回新队列（原队列不动）。
 * 空文本/纯空白直接拒（编辑成空应该用「撤回」）——否则会往 pi 里投一条空消息。
 */
export function applyQueueUpdate(queue, kind, index, text) {
  validateKind(kind);
  const next = cloneQueue(queue);
  validateIndex(next[kind], index);
  const value = textOf(text);
  if (!value.trim()) throw new QueueOpError("invalid_queue_text", "text is required");
  next[kind][index] = value;
  return next;
}

/**
 * 重提交计划：`after` 里的每一项按原顺序回投，行为按它所在的队列（steering → steer，followUp → follow_up）。
 *
 * 只回投**目标队列**不够：`clear_queue` 把两种队列一起清空，所以 after 的两个列表都要投回去。
 */
export function queueResubmitPlan(after, opts = {}) {
  const q = normalizeQueue(after);
  const items = Array.isArray(opts?.items) ? opts.items : [];
  const plan = [];
  const pushStep = (command, kind, index, message) => {
    const step = { command, message };
    const item = items.find((it) => it && it.kind === kind && it.index === index);
    if (Array.isArray(item?.images) && item.images.length) step.images = item.images.map((it) => ({ ...it }));
    plan.push(step);
  };
  // steering 先投：插话语义是「本轮马上生效」，与 followUp 的先后在 pi 侧各走各的队列，互不影响顺序。
  q.steering.forEach((message, index) => pushStep("steer", "steering", index, message));
  q.followUp.forEach((message, index) => pushStep("follow_up", "followUp", index, message));
  return plan;
}

/** 仅用于测试/日志：队列长度的可读描述。 */
export function queueSummary(queue) {
  const q = normalizeQueue(queue);
  return { steering: q.steering.length, followUp: q.followUp.length, total: q.steering.length + q.followUp.length };
}

// ---------- 改序 / 切 kind（DESIGN §4.2/§4.3） ----------

function requireMovePair(move) {
  const from = move?.from ?? null;
  const to = move?.to ?? null;
  if (!from || typeof from !== "object" || Array.isArray(from) || !to || typeof to !== "object" || Array.isArray(to)) {
    throw new QueueOpError("invalid_queue_move", "queue move requires from{kind,index} and to{kind,index?}");
  }
  return { from, to };
}

/** 同 kind 的目标下标：上界 = 删源后的长度（`len-1`）；`to.index === 删除前长度 len` 等价末尾。 */
function normalizeSameKindTarget(len, index) {
  if (!Number.isInteger(index) || index < 0 || index > len) {
    throw new QueueOpError("invalid_queue_index", `queue target index ${index} out of range (0..${len})`);
  }
  return index === len ? len - 1 : index;
}

/** 跨 kind 的目标下标：上界 = 目标 kind 当前长度（`0..targetLen`，targetLen = 放到目标组末尾）。 */
function validateCrossKindTarget(targetLen, index) {
  if (!Number.isInteger(index) || index < 0 || index > targetLen) {
    throw new QueueOpError("invalid_queue_index", `queue target index ${index} out of range (0..${targetLen})`);
  }
  return index;
}

/**
 * 把一项移到同 kind 的另一位置，或切到另一 kind（保持原相对位置）。
 * 返回新队列（原队列不动）。越界/坏 kind/形状错抛 [QueueOpError]。
 */
export function applyQueueMove(queue, move) {
  const { from, to } = requireMovePair(move);
  validateKind(from.kind);
  validateKind(to.kind);
  const next = cloneQueue(queue);
  const fromList = next[from.kind];
  validateIndex(fromList, from.index);
  const item = fromList[from.index];
  if (from.kind === to.kind) {
    if (to.index === undefined || to.index === null) {
      throw new QueueOpError("invalid_queue_move", "to.index is required when moving within the same kind");
    }
    const target = normalizeSameKindTarget(fromList.length, to.index);
    if (target === from.index) return next; // no-op：必须不触碰数组
    const [moved] = fromList.splice(from.index, 1);
    fromList.splice(target, 0, moved);
    return next;
  }
  const targetList = next[to.kind];
  // 跨 kind 且省略/为 null：保持原相对位置（钳制到目标组长度），用户 2026-12-19 裁定。
  const target =
    to.index === undefined || to.index === null
      ? Math.min(from.index, targetList.length)
      : validateCrossKindTarget(targetList.length, to.index);
  fromList.splice(from.index, 1);
  targetList.splice(target, 0, item);
  return next;
}

/**
 * 无操作判定（供 clear_queue 之前早退用）：同 kind 且规范化后的目标下标 === 源下标。
 * 切 kind 永不是 no-op；同 kind 省略 `to.index` 仍是形状错（400 invalid_queue_move）。
 */
export function queueMoveNoop(queue, move) {
  const { from, to } = requireMovePair(move);
  validateKind(from.kind);
  validateKind(to.kind);
  const q = normalizeQueue(queue);
  validateIndex(q[from.kind], from.index);
  if (from.kind !== to.kind) return false;
  if (to.index === undefined || to.index === null) {
    throw new QueueOpError("invalid_queue_move", "to.index is required when moving within the same kind");
  }
  const target = normalizeSameKindTarget(q[from.kind].length, to.index);
  return target === from.index;
}

/**
 * 切 kind 的目标位置（两端乐观 UI 与服务端同一公式）：钳制到 `min(index, 目标组当前长度)`。
 * 例：`steering:[A,B,C], followUp:[X]` 把 A(steering[0]) 切到排队 ⇒ `{kind:"followUp", index:0}`。
 */
export function toggleKindTarget(item, snapshot) {
  if (!item || typeof item !== "object") {
    throw new QueueOpError("invalid_queue_kind", "queue item is required");
  }
  validateKind(item.kind);
  if (!Number.isInteger(item.index) || item.index < 0) {
    throw new QueueOpError("invalid_queue_index", `queue item index ${item.index} is invalid`);
  }
  const q = normalizeQueue(snapshot);
  const targetKind = item.kind === "steering" ? "followUp" : "steering";
  const targetLen = q[targetKind].length;
  return { kind: targetKind, index: Math.min(item.index, targetLen) };
}

// ---------- 来源分类（DESIGN §4.6） ----------

/**
 * 来源分类：`system`（`【pi:<source>[:<kind>]】` 前缀）/ `user`（hub 近期观测到由自己的 prompt/steer/follow-up 入队）/ `unknown`。
 * 枚举收敛为 3 值，**不产出 `plugin`**（标签本身区分不出系统/插件；细分类看 `sourceTag.source`）。
 */
export function classifySource(text, { knownTexts = [] } = {}) {
  const value = typeof text === "string" ? text : "";
  const m = SYSTEM_NOTIFY_TAG_RE.exec(value);
  if (m) return { source: "system", sourceTag: { source: m[1], kind: m[2] ?? null } };
  const known = knownTexts instanceof Set ? knownTexts : new Set(Array.isArray(knownTexts) ? knownTexts : []);
  if (known.has(value.trim())) return { source: "user", sourceTag: null };
  return { source: "unknown", sourceTag: null };
}

// ---------- 影子对账（DESIGN §4.1） ----------

/** 影子里 id 的编号（`q1,q2,…`）：新 id 从 base 里现有最大编号继续，重跑稳定。 */
function nextIdSeed(baseItems) {
  let seq = 0;
  for (const item of baseItems) {
    const m = typeof item.id === "string" ? /^q(\d+)$/.exec(item.id) : null;
    if (m) seq = Math.max(seq, Number(m[1]));
  }
  return seq;
}

/**
 * 影子对账（两遍配对）：把真实快照摊平成 `[steering..., followUp...]` 后
 *   第一遍：同 kind 内按「同文本出现次序 FIFO」配对（沿用 id/source/sourceTag/locked/images）；
 *   第二遍：剩余项跨 kind 再按同文本 FIFO 配对（切 kind 后不重新分配 id）；
 *   两遍都配不上的快照新项分配新 id；base 里仍未匹配的项视为已消费/被外部删除，丢弃（绝不复活）。
 * `snapshot` 是 `{steering, followUp}` 文本队列；返回带 kind 内 `index` 的 items 数组。
 */
export function reconcileItems(baseItems, snapshot, opts = {}) {
  const base = Array.isArray(baseItems) ? baseItems.filter((it) => it && typeof it === "object").map((it) => ({ ...it })) : [];
  const q = normalizeQueue(snapshot);
  const flat = [];
  for (const kind of QUEUE_KINDS) {
    q[kind].forEach((text, index) => flat.push({ kind, index, text }));
  }
  const used = new Array(base.length).fill(false);
  const matched = new Array(flat.length).fill(null);
  const knownImages = opts?.knownImages instanceof Map ? opts.knownImages : null;
  const imagesOf = (text) => {
    const v = knownImages?.get(text);
    return Array.isArray(v) && v.length ? v.map((it) => ({ ...it })) : null;
  };
  // 第一遍：同 kind FIFO 配对
  for (let i = 0; i < flat.length; i++) {
    const target = flat[i];
    for (let j = 0; j < base.length; j++) {
      if (used[j]) continue;
      if (base[j].kind === target.kind && base[j].text === target.text) {
        used[j] = true;
        matched[i] = base[j];
        break;
      }
    }
  }
  // 第二遍：跨 kind FIFO 配对（切 kind 保持 id/元数据）
  for (let i = 0; i < flat.length; i++) {
    if (matched[i]) continue;
    const target = flat[i];
    for (let j = 0; j < base.length; j++) {
      if (used[j]) continue;
      if (base[j].text === target.text) {
        used[j] = true;
        matched[i] = base[j];
        break;
      }
    }
  }
  let seq = nextIdSeed(base);
  return flat.map((target, i) => {
    const prev = matched[i];
    if (prev) {
      return {
        id: prev.id,
        kind: target.kind,
        index: target.index,
        text: target.text,
        source: prev.source ?? "unknown",
        sourceTag: prev.sourceTag ?? null,
        locked: prev.locked === true,
        images: prev.images ?? imagesOf(target.text),
      };
    }
    seq += 1;
    const cls = classifySource(target.text, opts);
    return {
      id: `q${seq}`,
      kind: target.kind,
      index: target.index,
      text: target.text,
      source: cls.source,
      sourceTag: cls.sourceTag,
      // 用户 2026-12-19 裁定：系统/插件通知**不锁**；字段保留为未来扩展位（策略钩子）。
      locked: false,
      images: imagesOf(target.text),
    };
  });
}

/**
 * 影子 → 线上 `items` 形状（`index` 永远是 kind 内下标，不是数组下标）。
 * 接受 shadow 对象（读 `.items`）或直接 items 数组。
 */
export function queueItemsOf(shadow) {
  const items = Array.isArray(shadow) ? shadow : Array.isArray(shadow?.items) ? shadow.items : [];
  const counters = { steering: 0, followUp: 0 };
  return items.map((item) => {
    const index = counters[item.kind] ?? 0;
    counters[item.kind] = index + 1;
    return {
      id: item.id,
      kind: item.kind,
      index,
      text: item.text,
      source: item.source,
      sourceTag: item.sourceTag ?? null,
      locked: item.locked === true,
      images: Array.isArray(item.images) && item.images.length ? item.images.map((it) => ({ ...it })) : null,
    };
  });
}
