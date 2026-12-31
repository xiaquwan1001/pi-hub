// 「过程」组（一轮一行）：把**一轮**里所有 assistant 项的思考块 + 工具卡包进一个可折叠的
// <details class="process-group">，组外只留该轮的正文与每条的 usage 行。
//
// 用户 2026-12-14 截图：「web 是一趟一趟的思考+工具组合（而且没有地方说明为什么这样组合），
// 安卓是整个过程收起，只留汇报 —— 我们选后者来对齐」。组边界因此是**轮级**的（`user` 换轮 /
// 正文非空收组），不再是一条 assistant 消息一个组：纯函数（分组、组头文案）住 `model-blocks.js`，
// 本模块只做 DOM：轮切片、组元素工厂、组头渲染、以及**原样搬运**块元素进组体（不重建：块自己的
// `refs`、`dataset.touched` 与事件绑定都要保住，重建会丢折叠态与滚动位置）。
"use strict";

import { groupProcessBlocks, hasTurnUsage, orderBlocks, processGroupHeaderLabel } from "./model.js";
import { isRecoveredTermination } from "./model-blocks.js";
// process-group-fold-r1 P0：组自动开合判据的纯函数（本轮还在跑，而不是每条 message 的 streaming）。
import { turnGroupAuto } from "./model-view.js";
// web-fix-r2 P7b：折叠态记忆优先于 auto（显式「收起全部过程」仍最高），键 = group.dataset.key。
import { isRunCollapsed, markAutoShown, resolveFoldOpen, wasAutoShown } from "./fold-memory.js";
// R3 展开/折叠补偿（PLAN web-scroll-anchor-r1）：before 快照与「收起全部过程」的标记都在叶子模块里。
import { noteFoldBefore } from "./scroll-anchor.js";

/** 组元素 → 这一组的 { entry, streaming, foldedAll, setDetailsOpen, refs }：用户点组头后要就地重算文案。 */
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

/** 开合态：口径与既有 `foldOpenFor` 同源（全收起 ⇒ 关，用户点过 ⇒ 不自动覆盖）。
 * `streaming` = **本轮**还在跑（一条轮级组横跨多条消息：段间工具执行/下一条消息到来前保持
 * 展开，只在轮收口折一次；判据见 `model-view.js#turnGroupAuto`）。
 *
 * 「收起全部过程」（`foldedAll`）是**用户意图**，走 R3 的补偿通道：先量 before（组体高度），
 * 程序化收组后把 `dataset.auto` 从 `1` 改认成 `fold` —— 程序化的流式自动开合仍是 `1`，不补偿（R3：
 * 否则与 R1 抢同一个位移）。 */
function paintGroupOpen(state) {
  const { streaming, foldedAll, refs } = state;
  const key = refs.group.dataset.key;
  // 组级自动展开（dispatch-r13 U3）：只允许「末轮在跑 + 当前最新过程段」首次自动展开；
  // 展开过的组用闩锁记下（本轮内不因新段出现而自动收起），早期已完成组的 open 因此全程不变；
  // 轮收口（streaming=false）所有组统一收敛一次。用户折叠（touched/记忆/foldedAll/runCollapsed）仍优先。
  const latest = state.latest === true;
  const auto = Boolean(streaming) && (latest || wasAutoShown(key));
  if (auto && latest) markAutoShown(key);
  // 折叠记忆键前缀（dispatch-r15 W-SUB）：子代理只读页用 `child:<id>:` 与父会话隔开；父会话为空串。
  const open = resolveFoldOpen(`${state.foldKeyPrefix ?? ""}${key}`, {
    foldedAll,
    touched: refs.group.dataset.touched === "1",
    auto,
    runCollapsed: Boolean(state.runCollapsed),
  });
  if (open === null || refs.group.open === open) return;
  if (foldedAll) noteFoldBefore(refs.group);
  state.setDetailsOpen(refs.group, open);
  if (foldedAll) refs.group.dataset.auto = "fold";
}

/** 组头文案：永远显示计数（折叠/展开/运行中/定稿同文案，见 model-blocks#processGroupLabel）。
 * 每次 patch 都会调用这里（placeTurnProcess）⇒ 流式新增思考/工具块时计数实时更新。 */
function paintGroupLabel(state) {
  const { entry, streaming, foldedAll, refs } = state;
  const userCollapsed = !refs.group.open && (Boolean(foldedAll) || refs.group.dataset.touched === "1");
  refs.label.textContent = processGroupHeaderLabel(entry, { userCollapsed, active: Boolean(streaming) });
  refs.group.classList.toggle("running", Boolean(streaming));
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
 * 渲染项数组里某一条所属的一**轮**（口径 = 安卓 `buildDisplayItems` 的 `turnKey`）：
 * 往前回到最近的 `user` 条目（含 `custom_message` 注入条）、往后到下一个 `user` 之前；
 * 轮 key = 轮首 user 的身份
 * （历史项有 `entryId`；live user 项现在带创建时定死的 `key`（`echo.js#nextLiveUserKey`），
 * 不再退回「下标」—— prepend 更早历史会让下标整体平移、组 key 跟着变（复核 P2-3 登记债））。
 *
 * `custom_message` 也是过程组边界：它不是用户提问（分享/用量/回滚仍跳过），但在会话树里是
 * 真实插入的消息条目，前后 assistant 属于不同请求轮次。若不在此切段，注入提醒之后的工具块会被
 * 并进提醒之前的轮级过程组、整体搬到提醒上方（自动通知总在 session_handoff 下面的根因）。
 * 组 key 只认「哪一轮 + 轮内序号」，所以正文/工具再怎么增减都不会换 key。
 * @param {Array<any>} items
 * @param {any} item
 * @returns {{items:Array<any>, key:string}}
 */
/** 只算「这一轮的身份 key」（纯函数，供 `test/web-model.mjs` 断言；越界/坏入参不抛）。 */
export function turnKeyOf(items, item) {
  const list = Array.isArray(items) ? items : [];
  const index = list.indexOf(item);
  if (index < 0) return "";
  let start = index;
  while (start > 0 && list[start]?.role !== "user") start -= 1;
  const head = list[start]?.role === "user" ? list[start] : null;
  return String(head?.key ?? head?.entryId ?? `idx:${start}`);
}

function turnOf(items, item) {
  const list = Array.isArray(items) ? items : [];
  const index = list.indexOf(item);
  if (index < 0) return { items: [item], key: "" };
  let start = index;
  while (start > 0 && list[start]?.role !== "user") start -= 1;
  let end = start + 1;
  while (end < list.length && list[end]?.role !== "user") end += 1;
  return { items: list.slice(start, end), key: turnKeyOf(list, item) };
}

/** 本轮小字只挂最后一条已落定的正文，纯思考/工具不挂。end 是下一轮 user 的位置。 */
export function turnMetaItem(items, end = items.length) {
  for (let i = end - 1; i >= 0; i--) {
    const it = items[i];
    if (it.role === "user" && it.messageType !== "custom_message") break;
    if (it.role !== "assistant") continue;
    if ((it.blocks ?? []).some(b => b.kind === "text" && String(b.text ?? "").trim())) {
      return it.streaming ? null : it;
    }
  }
  return null;
}

/** 纯工具轮（没有正文）的小字落点：本轮最后一条有用量且已定稿的 assistant；空壳轮返回 null。 */
export function turnMetaFallbackItem(items) {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it?.role === "user" && it.messageType !== "custom_message") break;
    if (it?.role === "assistant" && !it.streaming && hasTurnUsage(it)) return it;
  }
  return null;
}

/** 只比较之前各轮实际展示的答复；跳过缺模型记录的轮次，绝不用当前选择回填历史。 */
export function previousTurnModel(items, item) {
  for (let i = items.indexOf(item) - 1; i >= 0; i--) {
    if (items[i].role !== "user" || items[i].messageType === "custom_message") continue;
    const model = turnMetaItem(items, i)?.model;
    if (typeof model === "string" && model.trim()) return model;
  }
  return "";
}

/**
 * 摆一整轮的过程组（**判据全在纯函数里，这里只管 DOM 落点与复用**）：
 *
 * - 组落点 = 本轮该组**第一个过程块**所在 item 的 `.msg-blocks`（不在轮首、也不在末尾）：
 *   跨消息的块被原样搬进这个组体，所以「组在正文之上、正文在组外」是结构保证；
 * - 组 key = `grp:<turnKey>:<轮内序号>`：同轮新增/更早的块进来时复用同一个 `<details>`（含 `touched`、
 *   展开态），只有组真的消失（内容重组）才摘掉；
 * - 正文（`.bubble`）与 usage（`refs.meta`）永远留在各条自己的容器/条目里，不进组；
 * - `fillItem` = 这次 `patchItem` 的那一条：只重填它的块内容（其余条的块只摆位置，内容由它们自己的
 *   那一帧负责 —— 与改前「只重画本 item 的块」同成本）。
 *
 * @param {any} item 被 patch 的渲染项
 * @param {{createBlockEl:Function, patchBlock:Function, setDetailsOpen:Function,
 *          foldedAll?:boolean, foldKeyPrefix?:string, items?:Array<any>, turnRunning?:boolean}} hooks
 *   三个 DOM 钩子住在 `messages.js`（块工厂 / 块填充 / 程序化开合标记），这里注入而不反向 import；
 *   `items` = 渲染项数组（父会话传 `state.items`，子代理只读页传自己那批）；
 *   `foldKeyPrefix` = 折叠记忆键前缀（旁路渲染与父会话隔开）；
 *   `turnRunning` = 会话级「本轮还在跑」（`state.streaming`；子代理只读页传 `alive`）。
 * @returns {Array<any>} 本轮完整切片，供轮末小字复用。
 */
export function placeTurnProcess(item, hooks) {
  const { createBlockEl, patchBlock, setDetailsOpen, foldedAll = false, items = null } = hooks ?? {};
  const turn = turnOf(items ?? [item], item);
  const placed = turn.items.filter((it) => it?.refs?.blocks);
  const ownerOf = new Map();
  const flat = [];
  // 恢复过的终止条（同轮后面还有 assistant）不再单独占一行：合成一个 notice 块并入本轮过程段，
  // DOM 复用 item.refs.term（见 blockEl/messages.js#patchBlock），轮末终态照旧独立显示。
  const recovered = new Set();
  for (const it of placed) {
    if (it?.role === "assistant" && it.refs?.term && isRecoveredTermination(turn.items, it)) recovered.add(it);
  }
  // 之前被收进过程组、现在又不是恢复态的终态条：先搬回自己的消息壳（避免下面清理组体时误删）
  for (const it of placed) {
    const term = it?.refs?.term;
    if (!term || recovered.has(it)) continue;
    if (it.el && term.parentElement !== it.el) it.el.insertBefore(term, it.refs.meta ?? null);
  }
  for (const it of placed) {
    for (const block of orderBlocks(it.blocks)) {
      ownerOf.set(block, it);
      flat.push(block);
    }
    if (recovered.has(it)) {
      const noticeBlock = { kind: "notice", key: `notice:${it.key ?? it.entryId ?? ""}`, owner: it };
      ownerOf.set(noticeBlock, it);
      flat.push(noticeBlock);
    }
  }
  // 组元素仍按 key 记在宿主 item 的 `refs.processGroups` 上（同轮可能换宿主 ⇒ 先按轮合并再回写）
  const groups = new Map();
  for (const it of placed) for (const [key, group] of it.refs.processGroups ?? []) if (!groups.has(key)) groups.set(key, group);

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
    if (block.kind === "notice") return block.owner?.refs?.term ?? null;
    if (!block.el) {
      const made = createBlockEl(block);
      block.el = made.el;
      block.refs = made.refs;
    }
    return block.el;
  };

  // 末轮 = 本轮最后一条 user 对应的 turn；只有它会吃会话级 `turnRunning`（旧组不得被 busy 顶开）。
  const list = items ?? [item];
  let isTailTurn = true;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.role !== "user") continue;
    isTailTurn = turnKeyOf(list, list[i]) === turn.key;
    break;
  }
  const streaming = turnGroupAuto({
    hasStreamingItem: turn.items.some((it) => it.streaming),
    isTailTurn,
    sessionStreaming: Boolean(hooks?.turnRunning),
  });
  const runCollapsed = isRunCollapsed(turn.key);
  const hosts = new Map(); // 组 key → 本轮宿主 item
  const seen = new Set();
  const entries = groupProcessBlocks(flat, { turnKey: turn.key, ownerOf: (block) => ownerOf.get(block) ?? null });
  // 当前最新过程段 = 本轮 groupProcessBlocks 产出的最后一个过程组（只它随流式推进自动展开）。
  let latestKey = "";
  for (const entry of entries) if (entry.kind === "process") latestKey = entry.key;
  for (const entry of entries) {
    if (entry.kind !== "process") {
      place(entry.item.refs.blocks, blockEl(entry.block));
      if (entry.item === item) patchBlock(item, entry.block);
      continue;
    }
    seen.add(entry.key);
    const host = entry.items[0];
    hosts.set(entry.key, host);
    let group = groups.get(entry.key);
    if (!group) {
      group = createProcessGroup();
      groups.set(entry.key, group);
    }
    group.el.dataset.key = entry.key;
    place(host.refs.blocks, group.el);
    let lastProcessIndex = -1;
    for (let i = 0; i < entry.blocks.length; i += 1) {
      if (entry.blocks[i]?.kind !== "notice") lastProcessIndex = i;
    }
    for (let i = 0; i < entry.blocks.length; i += 1) {
      const block = entry.blocks[i];
      const wasLatest = block.processLatest === true;
      // 过程组内默认只展开「最近一次」思考/工具调用：最新块 = 组内最后一个过程块。
      // patchBlock 读这个标记决定 auto 开合；最新身份变化时（新块追加）要重画旧末块，
      // 否则上一块会停在被闩锁展开的状态（跨 item 的块本帧不会走自己的 patchItem）。
      block.processLatest = i === entry.blocks.length - 1;
      if (block.kind === "notice") block.processLatest = false;
      else if (i === lastProcessIndex) block.processLatest = true;
      place(group.refs.body, blockEl(block));
      const owner = entry.items[i] ?? item;
      if (owner === item || wasLatest !== block.processLatest || block.kind === "notice") patchBlock(owner, block);
    }
    const state = { entry, streaming, latest: entry.key === latestKey, foldedAll, runCollapsed, foldKeyPrefix: hooks?.foldKeyPrefix ?? "", setDetailsOpen, refs: group.refs };
    groupState.set(group.el, state);
    paintGroupOpen(state);
    paintGroupLabel(state);
  }

  // 组登记回**本轮宿主**（宿主可能换了一条 item）；本趟没见到的组连元素一起摘掉
  for (const it of placed) {
    const map = it.refs.processGroups ?? (it.refs.processGroups = new Map());
    for (const [key, group] of [...map]) {
      if (hosts.get(key) === it) continue;
      map.delete(key);
      if (!seen.has(key)) group.el.remove();
    }
  }
  for (const key of seen) hosts.get(key).refs.processGroups.set(key, groups.get(key));

  // 摘掉本趟没摆到的旧元素：容器顶层的（组搬走了 / 块进了组）与各组体内的（块搬去别的组）
  for (const it of placed) {
    const container = it.refs.blocks;
    for (const el of [...container.children]) if (!kept.get(container)?.has(el)) el.remove();
  }
  for (const key of seen) {
    const body = groups.get(key).refs.body;
    for (const el of [...body.children]) if (!kept.get(body)?.has(el)) el.remove();
  }
  return turn.items;
}
