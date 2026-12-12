// 排队消息的单项操作（撤回 / 编辑）——纯函数 + 重提交计划。
//
// 背景（ui-r17 T4）：pi RPC 只有 `clear_queue`（一次拿全量、清空，见 pi docs/rpc-commands.md），
// 没有「删一条 / 改一条」。hub 的能力只能这样拼：`clear_queue` 拿到全量 → 在内存里改一项 →
// 按原顺序、原行为（steering→`steer` / followUp→`follow_up`）重新投回去。
//
// 这里只放**纯逻辑**（单测 test/queue-ops.mjs，不 spawn pi）：HTTP 路由只负责 clear / 重投 / 回滚。

/** 两种队列：本轮插话（steering）与说完再发（followUp）。 */
export const QUEUE_KINDS = ["steering", "followUp"];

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
export function queueResubmitPlan(after) {
  const q = normalizeQueue(after);
  const plan = [];
  // steering 先投：插话语义是「本轮马上生效」，与 followUp 的先后在 pi 侧各走各的队列，互不影响顺序。
  for (const message of q.steering) plan.push({ command: "steer", message });
  for (const message of q.followUp) plan.push({ command: "follow_up", message });
  return plan;
}

/** 仅用于测试/日志：队列长度的可读描述。 */
export function queueSummary(queue) {
  const q = normalizeQueue(queue);
  return { steering: q.steering.length, followUp: q.followUp.length, total: q.steering.length + q.followUp.length };
}
