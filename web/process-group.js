// 「过程」组（一轮一行）：把连续的思考块 + 工具卡包进一个可折叠的 <details class="process-group">。
//
// 用户 2026-12-14 截图：旧口径「收起全部过程」只是把每个思考块/工具卡**各自**关掉，收起后一屏仍是
// N 行「思考过程 / bash / bash」；安卓早就是一轮一行的组头（`过程 · 思考 + 3 个工具` /
// `过程 · 已折叠` / `过程 · 运行 bash…`）。纯函数（分组、组头文案）住 `model-blocks.js`，
// 本模块只做 DOM：组元素工厂、组头渲染、以及**原样搬运**块元素进组体（不重建：块自己的 `refs`、
// `dataset.touched` 与事件绑定都要保住，重建会丢折叠态与滚动位置）。
"use strict";

import { foldOpenFor, groupProcessBlocks, processGroupHeaderLabel } from "./model.js";

/** 组元素 → 这一组当前的 { item, entry, foldedAll, refs }：用户点组头后要就地重算文案。 */
const groupState = new WeakMap();

function createProcessGroup() {
  const group = document.createElement("details");
  group.className = "process-group";
  /* intent:I-3 */
  const summary = document.createElement("summary");
  const label = document.createElement("span");
  label.className = "process-group-label";
  summary.append(label);
  const body = document.createElement("div");
  body.className = "process-group-body";
  group.append(summary, body);
  return { el: group, refs: { group, label, body } };
}

/** 这一组里**最后**一个还在跑的工具名（对齐安卓 `processRunningLabel`）；没有就 null。 */
function runningToolNameOf(entry) {
  const blocks = entry?.blocks ?? [];
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i];
    if (block?.kind !== "toolCall") continue;
    if (block.tool?.state === "running") return block.tool.name ?? "";
    return null; // 最后一个工具块已跑完 ⇒ 后面不会再冒出运行中的工具
  }
  return null;
}

/** 开合态：口径与既有 `foldOpenFor` 同源（全收起 ⇒ 关，用户点过 ⇒ 不自动覆盖）。 */
function paintGroupOpen(state) {
  const { item, foldedAll, refs } = state;
  const open = foldOpenFor({
    foldedAll,
    touched: refs.group.dataset.touched === "1",
    auto: Boolean(item.streaming),
  });
  if (open !== null) state.setDetailsOpen(refs.group, open);
}

/** 组头文案。手动收起（或点了「收起全部过程」）才用稳定形态「过程 · 已折叠」：
 * 定稿轮默认是**折叠但没被用户收起**，仍显示「过程 · 思考 + N 个工具」（与安卓一致）。 */
function paintGroupLabel(state) {
  const { item, entry, foldedAll, refs } = state;
  const userCollapsed = !refs.group.open && (Boolean(foldedAll) || refs.group.dataset.touched === "1");
  refs.label.textContent = processGroupHeaderLabel(entry, {
    userCollapsed,
    active: Boolean(item.streaming),
    runningToolName: runningToolNameOf(entry),
  });
  refs.group.classList.toggle("running", Boolean(item.streaming));
}

/**
 * 用户手动点组头后重算文案（`messages.js` 的 toggle 捕获监听器调用）。
 * **只重画文案、不碰 open**：用户这一次点开/收起就是他要的状态，程序化口径（`foldedAll` /
 * 流式自动展开）不得当场把它搬回去；下一个渲染帧才重新过 `foldOpenFor`（touched 之后就不会再被盖）。
 * 程序化改 `open` 走的是 `setDetailsOpen` 的 `dataset.auto` 标记，不会进到这里。
 * @param {Element} el 组元素（不是组元素时静默返回）
 * @param {{foldedAll?:boolean}} [opts]
 */
export function refreshProcessGroupHeader(el, { foldedAll = false } = {}) {
  const state = groupState.get(el);
  if (!state) return;
  state.foldedAll = foldedAll;
  paintGroupLabel(state);
}

/**
 * 按分组结果把块摆进 `.msg-blocks`（**只挪位置、不整段重画**）：
 * 过程组各自一个 `<details>`，组内块原样搬进 `.process-group-body`；正文等其余块留在容器顶层。
 *
 * 复用口径：组按纯函数给的 key 记在 `item.refs.processGroups` 上（同组新增工具进来时 key 不变，
 * 组元素与它的展开态就留在原地）；块元素仍挂在 `block.el` / `block.refs` 上。摆完之后把
 * 「不再属于本容器 / 本组」的旧元素摘掉（块搬去别的组、或段落重组导致组消失）。
 * @param {any} item 渲染项（读 `streaming`，写 `refs.processGroups`）
 * @param {HTMLElement} container `.msg-blocks`
 * @param {Array<any>} ordered `orderBlocks(item.blocks)` 的输出
 * @param {{createBlockEl:Function, patchBlock:Function, setDetailsOpen:Function, foldedAll?:boolean}} hooks
 *   三个 DOM 钩子住在 `messages.js`（块工厂 / 块填充 / 程序化开合标记），这里注入而不反向 import。
 */
export function placeProcessEntries(item, container, ordered, hooks) {
  const { createBlockEl, patchBlock, setDetailsOpen, foldedAll = false } = hooks ?? {};
  const groups = item.refs.processGroups ?? (item.refs.processGroups = new Map());
  const seen = new Set();
  const kept = new Map(); // host → 本趟摆进去的元素
  const cursor = new Map(); // host → 最后摆好的元素（下一个插在它后面）
  const keep = (host, el) => {
    let set = kept.get(host);
    if (!set) kept.set(host, (set = new Set()));
    set.add(el);
  };
  const place = (host, el) => {
    const want = cursor.has(host) ? cursor.get(host).nextSibling : host.firstChild;
    if (want !== el) host.insertBefore(el, want);
    cursor.set(host, el);
    keep(host, el);
  };
  const blockEl = (block) => {
    if (!block.el) {
      const made = createBlockEl(block);
      block.el = made.el;
      block.refs = made.refs;
    }
    return block.el;
  };

  for (const entry of groupProcessBlocks(ordered)) {
    if (entry.kind !== "process") {
      place(container, blockEl(entry.block));
      patchBlock(item, entry.block);
      continue;
    }
    seen.add(entry.key);
    let group = groups.get(entry.key);
    if (!group) {
      group = createProcessGroup();
      groups.set(entry.key, group);
    }
    place(container, group.el);
    for (const block of entry.blocks) {
      place(group.refs.body, blockEl(block));
      patchBlock(item, block);
    }
    const state = { item, entry, foldedAll, setDetailsOpen, refs: group.refs };
    groupState.set(group.el, state);
    paintGroupOpen(state);
    paintGroupLabel(state);
  }

  // 摘掉本趟没摆到的旧元素：容器顶层的（组消失 / 块搬进组）与各组体内的（块搬去别的组）
  for (const el of [...container.children]) if (!kept.get(container)?.has(el)) el.remove();
  for (const [key, group] of groups) {
    if (!seen.has(key)) {
      groups.delete(key);
      group.el.remove();
      continue;
    }
    for (const el of [...group.refs.body.children]) if (!kept.get(group.refs.body)?.has(el)) el.remove();
  }
}
