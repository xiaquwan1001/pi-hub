// 折叠态内存表（web-fix-r2 P7b）：过程组/思考块/工具卡的用户展开态在整屏重画后回放。
// 键必须是稳定身份：过程组 = dataset.key（`grp:<turnKey>:<ordinal>`）；思考块 = `<item 身份>:t:<block index>`；
// 工具卡 = `tool:<callId>`（无 id 退回 `<item 身份>:tool:<block key>`）。**不拿下标当唯一键** ——
// 整屏重画会把 item/block 对象全部换新（historyToItems 每次新造），只有身份键能跨重建命中。
import { foldOpenFor } from "./model-view.js";

const memory = new Map();
/** 本轮被「收起本轮」整轮折叠过的 turnKey（后续新流式块不得自动重开，直到用户手动展开/切会话）。 */
const collapsedRuns = new Set();
/** 已自动展开过一次的思考块/工具卡 key（P1 闩锁，对齐安卓 autoExpandedOnce）：跑完/定稿不再自动收起。 */
const autoShown = new Set();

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
  collapsedRuns.clear();
  autoShown.clear();
}

/** 记下「这块已经因自动口径（流式/运行中）展开过」：之后完成事件到来也不再自动收。 */
export function markAutoShown(key) {
  if (key) autoShown.add(String(key));
}

/** 这块是否已经自动展开过一次（跑完/定稿时保持展开闩锁）。 */
export function wasAutoShown(key) {
  return Boolean(key) && autoShown.has(String(key));
}

/** 闩锁一步到位：`active` 为真时记下并返回 true；之后即使 `active` 变假也返回 true（不再自动收）。 */
export function latchAutoShown(key, active) {
  if (active) markAutoShown(key);
  return Boolean(active) || wasAutoShown(key);
}

/** 记住「这一轮已被整轮收起」：本轮后续新建的过程组默认折叠（除非用户手动点开）。 */
export function markRunCollapsed(turnKey) {
  if (turnKey) collapsedRuns.add(String(turnKey));
}

/** 这一轮是否被整轮收起过（paintGroupOpen 读它决定新组默认关）。 */
export function isRunCollapsed(turnKey) {
  return Boolean(turnKey) && collapsedRuns.has(String(turnKey));
}

/**
 * 程序化改 `details.open` 的唯一入口：先打 `dataset.auto` 标记再改 open。
 * 程序化改动也会异步派发 toggle 事件，不隔离会被当成用户手动开合。
 * 返回这次是否真的改了 open（已经相等时不动，也不打标记）。
 */
export function setDetailsOpen(el, open) {
  if (!el || el.open === open) return false;
  el.dataset.auto = "1";
  el.open = open;
  return true;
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
 * 显式「收起全部过程」`foldedAll` 仍是最高优先级（否则收起全部会被旧记忆顶开）；
 * `runCollapsed`（本轮被「收起本轮」整轮折叠过）⇒ 新组默认关、流式也不重开（用户手动点过除外）。
 */
export function resolveFoldOpen(key, { foldedAll = false, touched = false, auto = false, runCollapsed = false } = {}) {
  const remembered = recallFold(key);
  if (remembered !== null && !foldedAll) return remembered;
  if (runCollapsed && !touched) return false;
  return foldOpenFor({ foldedAll, touched, auto });
}
