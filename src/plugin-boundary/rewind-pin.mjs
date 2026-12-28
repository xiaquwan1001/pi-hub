/**
 * rewind 换叶哨兵（custom entry）的编解码唯一真源（hub 核心与 owner 侧 live-relay 扩展共用）。
 *
 * 哨兵本身是插件私有格式知识：custom entry（`customType:REWIND_PIN_ENTRY`、
 * `data:{v:1, at:<实际 leafId 或 null>}`）。这里只做纯函数编解码，不决定会话树/落点策略
 * （落点 `before/at`、越界/坏 pin 忽略由消费方按各自既有语义处理）。
 */

/** 桌面 rewind 成功后追加的 custom entry 类型（与插件同值；不进 LLM 上下文）。 */
export const REWIND_PIN_ENTRY = "pi-undo-pin";
/** 认识的 pin 数据版本（`data.v`）。 */
export const REWIND_PIN_VERSION = 1;

/** 编：生成 `appendEntry` 用的 data（`at` 缺失按根回退 null）。 */
export function encodeRewindPinData(leafId) {
  return { v: REWIND_PIN_VERSION, at: typeof leafId === "string" && leafId ? leafId : null };
}

/**
 * 解：严格按 `data.v === 1` 校验；`at === null` 是根回退，string 必须存在于可选 `hasEntryId` 判定里。
 * 返回 `{ valid: true, at }` 或 `{ valid: false, at: undefined }`（坏 pin 由调用方忽略、保持上一 leaf）。
 * @param {any} data
 * @param {(id: string) => boolean} [hasEntryId]
 */
export function decodeRewindPinData(data, hasEntryId = () => true) {
  if (!data || typeof data !== "object" || data.v !== REWIND_PIN_VERSION) return { valid: false, at: undefined };
  if (data.at === null) return { valid: true, at: null };
  if (typeof data.at === "string" && data.at && hasEntryId(data.at)) return { valid: true, at: data.at };
  return { valid: false, at: undefined };
}

/** 一条记录是不是 rewind pin custom entry。 */
export function isRewindPinRecord(rec) {
  return rec?.type === "custom" && rec?.customType === REWIND_PIN_ENTRY;
}
