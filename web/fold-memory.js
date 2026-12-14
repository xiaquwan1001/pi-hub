// 折叠态内存表（web-fix-r2 P7b）：过程组/思考块/工具卡的用户展开态在整屏重画后回放。
// 键必须是稳定身份：过程组 = dataset.key（`grp:<turnKey>:<ordinal>`）；思考块 = `<item 身份>:t:<block index>`；
// 工具卡 = `tool:<callId>`（无 id 退回 `<item 身份>:tool:<block key>`）。**不拿下标当唯一键** ——
// 整屏重画会把 item/block 对象全部换新（historyToItems 每次新造），只有身份键能跨重建命中。
import { foldOpenFor } from "./model-view.js";

const memory = new Map();

export function rememberFold(key, open) {
  if (!key) return;
  memory.set(String(key), Boolean(open));
}

/** 未命中必须返回 `null`（不是 `false`：false 是「用户收起」的合法记忆值）。 */
export function recallFold(key) {
  if (!key) return null;
  const k = String(key);
  return memory.has(k) ? memory.get(k) : null;
}

export function clearFoldMemory() {
  memory.clear();
}

/** 渲染项 + 块 → 稳定折叠键（tool callId 优先；其余 = 条目身份 + 块下标）。 */
export function blockFoldKey(item, block) {
  const owner = item?.key ?? item?.entryId ?? (item?.ts != null ? `ts:${item.ts}` : "?");
  if (block?.kind === "toolCall") {
    if (block.tool?.id) return `tool:${block.tool.id}`;
    return `${owner}:tool:${block.key ?? block.index ?? "?"}`;
  }
  return `${owner}:t:${block?.index ?? block?.key ?? "?"}`;
}

/**
 * 开合态解析：记忆优先于 auto（用户意图永久有效），未命中走原口径 `foldOpenFor`；
 * 显式「收起全部过程」`foldedAll` 仍是最高优先级（否则收起全部会被旧记忆顶开）。
 */
export function resolveFoldOpen(key, { foldedAll = false, touched = false, auto = false } = {}) {
  const remembered = recallFold(key);
  if (remembered !== null && !foldedAll) return remembered;
  return foldOpenFor({ foldedAll, touched, auto });
}
