// 折叠态内存表（web-fix-r2 P7b）：过程组/思考块/工具卡的用户展开态在整屏重画后回放。
// 键必须是稳定身份：过程组 = dataset.key（`grp:<turnKey>:<ordinal>`）；思考块 = `<item 身份>:t:<block index>`；
// 工具卡 = `tool:<callId>`（无 id 退回 `<item 身份>:tool:<block key>`）。**不拿下标当唯一键** ——
// 整屏重画会把 item/block 对象全部换新（historyToItems 每次新造），只有身份键能跨重建命中。
import { foldOpenFor } from "./model-view.js";

const memory = new Map();
/** 本轮被「收起本轮」整轮折叠过的 turnKey（后续新流式块不得自动重开，直到用户手动展开/切会话）。 */
const collapsedRuns = new Set();
/**
 * 过程组「自动展开过」的闩锁（dispatch-r13 U3）：组一旦因流式被自动展开，本轮内不再因
 * 「不再是最新段」自动收起（只许轮收口 streaming=false 统一收敛）；早期组因此不会随新工作段到来翻转。
 */
const autoShownGroups = new Set();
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
  autoShownGroups.clear();
}

/** 记住某个过程组已经自动展开过（组 key）；空 key 忽略。 */
export function markAutoShown(key) {
  if (key) autoShownGroups.add(String(key));
}

/** 该过程组本页会话内是否自动展开过（clearFoldMemory 时清零）。 */
export function wasAutoShown(key) {
  return Boolean(key) && autoShownGroups.has(String(key));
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
 * 程序化改 `details.open` 的唯一入口：先把**目标开合值**记进 `dataset.auto`（`"1"` 展开 / `"0"` 收起）再改 open。
 * 程序化改动也会异步派发 toggle 事件，不隔离会被当成用户手动开合。
 * 记目标值（而不是恒记 `"1"`）让 `isAutoToggleEcho` 能分辨「这次 toggle 是程序化改动的回声」还是
 * 「标记早已过期、用户真的点了一次」；「收起全部过程」的 `dataset.auto = "fold"` 语义不变（见 run-fold.js）。
 * 返回这次是否真的改了 open（已经相等时不动，也不打标记）。
 */
export function setDetailsOpen(el, open) {
  if (!el || el.open === open) return false;
  const target = Boolean(open);
  if (target) el.dataset.auto = "1";
  else el.dataset.auto = "0";
  // 连翻多次（同 tick 双帧）会排多个异步 toggle 事件：记下待消费的回声数，
  // 后面的 toggle 处理器逐个消费（不能只认一个标记，否则第二个回声会被误记成用户点击）。
  const pending = Number(el.dataset.autoPending ?? "0");
  el.dataset.autoPending = String((Number.isFinite(pending) ? pending : 0) + 1);
  el.open = target;
  return true;
}

/** `dataset.auto` 记录的目标开合值：`"1"` 展开、`"0"` 收起、`"fold"` = 「收起全部过程」（目标必关）。
 * 未知值返回 null（沿用旧口径：非空 auto 都当程序化回声）。 */
function autoExpectedOpen(auto) {
  if (auto === "1") return true;
  if (auto === "0" || auto === "fold") return false;
  return null;
}

/**
 * toggle 事件归因（纯函数）：这次 toggle 是不是程序化改动（`dataset.auto` 标记）的回声 ——
 * 是 ⇒ 调用方消费标记、不算用户意图（不写 `touched` / `rememberFold`）。
 * 判据 = 当前 `open` 与标记记录的目标开合值一致：同元素连翻两次（`setDetailsOpen(true)` 又 `setDetailsOpen(false)`）
 * 时 `dataset.auto` 已被后一次改写成新目标，只有与目标一致的那次事件才是回声，
 * 程序化翻转不会被误记成用户手动；标记过期（目标和当前 open 不符）时按用户手动处理，真实点击不被旧标记吞掉。
 */
export function isAutoToggleEcho(auto, open) {
  if (!auto) return false;
  const expected = autoExpectedOpen(auto);
  return expected === null || Boolean(open) === expected;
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
