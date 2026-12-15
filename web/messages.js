// 消息渲染：历史条 → DOM、流式增量 patch、工具卡 / 思考块 / 本轮操作行、滚动跟随。

import { $, DELTA_FLUSH_MS, state } from "./state.js";
import { toast } from "./net.js";
import { renderMarkdown } from "./markdown.js";
import {
  notifyTagOf,
  orderBlocks,
  shouldRelocate,
  toolInputText,
  toolStateText,
  turnModelLabel,
  turnTails,
  turnUsageText,
} from "./model.js";
// 2026-12-13：回滚命名/丢弃条数的纯函数住在 model-view.js（不经 model.js 转发，否则 model.js 撞 800 行）。
import { turnActionRewindLabel } from "./model-view.js";
// web-fix-r2 P7b：折叠态内存表（整屏重画后回放用户展开态；键 = 组 key / 条目身份+块下标 / tool callId）。
import { blockFoldKey, latchAutoShown, rememberFold, resolveFoldOpen, setDetailsOpen } from "./fold-memory.js";
// 2026-12-14：一轮的过程（思考 + 工具卡）收成一个可折叠组（轮级，对齐安卓）；块工厂/填充/开合标记仍住本模块，
// 由这里注入，组模块不反向 import messages.js（渲染网不成环）。
import { isTurnMetaItem, placeTurnProcess, refreshProcessGroupHeader } from "./process-group.js";
// 2026-12-14（PLAN web-attachments-r1）：用户正文尾部的 `[附件] <path>` 尾注 → 气泡**之上**的附件卡片。
// 剥尾注的纯函数与卡片/预览面板都住在叶子模块 attachments.js，这里只把正文换成剥后的那份。
import { syncUserAttachments } from "./attachments.js";
// 2026-12-14（PLAN web-scroll-anchor-r1）：阅读锚 / 折叠补偿的决策与测量住叶子模块 scroll-anchor.js，
// 这里只在「内容真的变了」的两个入口包一层：patchItem 前的记锚、toggle 的开合（bindFoldToggles）。
import { beginAnchorBatch, beginAnchorWrite, bindReadAnchor, compensateFold, endAnchorBatch } from "./scroll-anchor.js";
// mobile-ux-r1 F2：I-5「收起本轮」侧边 pill 的显隐/折叠动作住叶子模块 run-fold.js（messages.js 只按渲染帧刷新）。
import { bindRunFold, refreshRunFoldRow } from "./run-fold.js";

// 上行回调（打破 import 环）：这些函数住在更上层的模块里，静态 import 会成环，
// 改由 app.js 在 boot() 之前用 link() 注入；模块内的调用写法与普通函数完全一致。
let drawProgress, progress, progressInvalidate, scheduleProgress, processFoldedNow, runMsgAction;

/** 由 app.js 装配：把上层模块的函数注入本模块（boot() 之前一定调用过）。 */
export function link(deps) {
  ({
  drawProgress,
  progress,
  progressInvalidate,
  scheduleProgress,
  processFoldedNow,
  runMsgAction,
} = deps);
}

// ---------- 消息渲染 ----------

export function lastAssistant() {
  for (let i = state.items.length - 1; i >= 0; i -= 1) {
    if (state.items[i].role === "assistant") return state.items[i];
  }
  return null;
}

/** live 条目的身份 = 一条 message：`turnIndex:messageIndex`（服务端给的三元组）；缺三元组返回 null。 */
function liveKey(ev) {
  const turnIndex = Number(ev?.turnIndex);
  const messageIndex = Number(ev?.messageIndex);
  return Number.isFinite(turnIndex) && Number.isFinite(messageIndex) ? `L${turnIndex}:${messageIndex}` : null;
}

/**
 * 取这条事件所属的 assistant 条目：按 message 身份查 `state.byKey`，没有就新建一条。
 * **不再**复用「最后一条 streaming 的 assistant」：那会把工具事件之后到达的 thinking 并进上一条消息。
 */
export function ensureAssistant(ev) {
  const key = liveKey(ev);
  if (key) {
    const hit = state.byKey.get(key);
    if (hit) return hit;
  } else {
    // 老服务端不带三元组：只能挂到最后一条 assistant 上（新服务端不会走这条路）
    const last = lastAssistant();
    if (last) return last;
  }
  const item = {
    role: "assistant",
    key,
    blocks: [],
    text: "",
    thinking: "",
    streaming: true,
    usage: null,
    model: null,
    // live 项由 SSE 追加，不在 historyRaw 里；历史 prepend 重画时必须原样保留。
    live: true,
    ts: Date.now(),
    el: null,
    refs: null,
  };
  if (key) state.byKey.set(key, item);
  state.items.push(item);
  appendItemEl(item);
  return item;
}

/** 在 item.blocks 里 upsert 一个文本块（思考/正文）：同一 `kind:index` 只有一块；缺 index 就按到达序追加。 */
function upsertTextBlock(item, kind, blockIndex, text, { append = false } = {}) {
  const index = Number.isFinite(blockIndex) ? blockIndex : item.blocks.filter((b) => b.kind === kind).length;
  const key = `${kind}:${index}`;
  let block = item.blocks.find((b) => b.key === key);
  if (!block) {
    block = { kind, index, seq: item.blocks.length, key, text: "" };
    item.blocks.push(block);
  }
  block.text = append ? block.text + text : text;
  return block;
}

/**
 * 思考/正文类事件 → 这条 message 的条目 + 对应块的一次写入。
 * `append=true` 是流式增量，否则是收尾的整段文本；返回 item 供调用方节流/立即渲染。
 */
export function textEvent(ev, kind, value, append = false) {
  const item = ensureAssistant(ev);
  upsertTextBlock(item, kind, ev.blockIndex, value ?? "", { append });
  return item;
}

/** 定稿整段文本写回对应块。**只在同类最多一块时**写：多块同类时定稿文本是聚合串，塞进去会渲染出重复正文。 */
function syncFinalText(item, kind, text) {
  if (text === undefined) return;
  if (item.blocks.filter((b) => b.kind === kind).length > 1) return;
  setKindText(item, kind, text);
}

/** 定稿后的整条 message：正文/思考写回各自块，收尾标记由调用方置。 */
export function finalizeMessage(item, ev) {
  syncFinalText(item, "text", ev.text);
  syncFinalText(item, "thinking", ev.thinking);
  return item;
}

/** 定稿帧的整段文本写回该 kind 的最后一块；没有块（回放/attach 只给定稿）才新建。 */
function setKindText(item, kind, text) {
  const value = String(text ?? "");
  const same = item.blocks.filter((b) => b.kind === kind);
  if (same.length) {
    same[same.length - 1].text = value;
    return;
  }
  if (!value) return; // 没有内容就不建空块
  upsertTextBlock(item, kind, kind === "thinking" ? 0 : 1, value);
}

/**
 * live 工具块的身份键：有 `tool_use.id` 就按 id（并行工具各一张卡）；缺 id 时**不合成**
 * （旧实现用 `${name}-${序号}`，并行时会造出重复卡），按 `blockIndex` 归位并标 `unpaired`。
 */
function liveToolKey(ev, item) {
  if (ev.id) return `tool:${ev.id}`;
  return Number.isFinite(ev.blockIndex) ? `unpaired:${ev.blockIndex}` : `unpaired:${item.blocks.length}`;
}

/**
 * 工具事件（tool_call / tool_start / tool_progress / tool_end）一律 upsert **同一张卡**：身份 =
 * `tool_use.id`，卡片挂在声明它的 assistant message 的块位置（不是「当前 item」）并记进
 * `state.cardByCallId` —— 历史里已有的卡片也能被后到的 `tool_end` 收口。
 */
export function upsertToolBlock(ev) {
  let card = ev.id ? state.cardByCallId.get(ev.id) : null;
  // 块是这一帧新建的？只有「新工具卡」算新增块；后续 running/progress/end 都是同一张卡变长
  let created = false;
  if (!card) {
    const item = ensureAssistant(ev);
    const key = liveToolKey(ev, item);
    let block = item.blocks.find((b) => b.key === key);
    if (!block) {
      created = true;
      block = {
        kind: "toolCall",
        index: Number.isFinite(ev.blockIndex) ? ev.blockIndex : item.blocks.length,
        seq: item.blocks.length,
        key,
        // 没有 id 的调用无法与结果配对：标出来，不假装它是完整的一张卡
        unpaired: !ev.id,
        tool: {
          id: ev.id ?? null,
          name: ev.name ?? "tool",
          args: ev.args ?? null,
          state: "queued",
          preview: null,
          isError: false,
          durationMs: null,
          startedAt: null,
        },
      };
      item.blocks.push(block);
    }
    card = { item, block, tool: block.tool };
    if (ev.id) state.cardByCallId.set(ev.id, card);
  }
  const tool = card.tool;
  if (ev.name) tool.name = ev.name;
  if (ev.args !== undefined) tool.args = ev.args;
  if (ev.type === "tool_start") {
    tool.state = "running";
    tool.startedAt = Date.now();
  } else if (ev.type === "tool_progress") {
    tool.state = "running";
    tool.preview = ev.preview ?? tool.preview;
  } else if (ev.type === "tool_end") {
    tool.state = "done";
    tool.isError = ev.isError === true;
    tool.durationMs = ev.durationMs ?? null;
    tool.preview = ev.preview ?? tool.preview;
  }
  patchItem(card.item);
  // 新工具卡 = 新增块（贴底才跟到卡的开头）；同一张卡的 running/progress/end 只是变长，不重定位
  relocateFor(created ? "block" : "growth", { grewByBlock: created });
  return card;
}

/** 工具卡元素（块序里的一个位置；内容由 `patchBlock` 填）。 */
function createToolCard() {
  const card = document.createElement("details");
  card.className = "tool-card";
  const summary = document.createElement("summary");
  const name = document.createElement("span");
  name.className = "tool-name";
  const status = document.createElement("span");
  status.className = "tool-state";
  summary.append(name, status);
  const body = document.createElement("div");
  body.className = "tool-body";
  card.append(summary, body);
  return { el: card, refs: { card, name, status, body } };
}

/** 卡片正文分「参数 / 输出」两段；空段不画。 */
function toolSections(tool) {
  const sections = [];
  const input = toolInputText(tool);
  if (input) sections.push({ title: "参数", text: input, isError: false });
  if (tool.preview) sections.push({ title: tool.isError ? "错误输出" : "输出", text: tool.preview, isError: Boolean(tool.isError) });
  return sections;
}

function renderToolBody(body, tool) {
  const sections = toolSections(tool);
  // 只在内容真变了才重建：流式 tool_progress 每帧都来，重建会丢滚动位置
  const signature = `${tool.isError ? "E" : "O"}|${sections.map((s) => `${s.title}\u0000${s.text}`).join("\u0001")}`;
  if (body.dataset.sig === signature) return;
  body.dataset.sig = signature;
  body.textContent = "";
  if (!sections.length) {
    const empty = document.createElement("div");
    empty.className = "tool-empty";
    empty.textContent = tool.state === "done" ? "（这次调用没有文本输出）" : "等待输出…";
    body.append(empty);
    return;
  }
  for (const section of sections) {
    const wrap = document.createElement("div");
    wrap.className = "tool-section";
    const title = document.createElement("h4");
    title.textContent = section.title;
    const pre = document.createElement("pre");
    if (section.isError) pre.classList.add("is-error");
    pre.textContent = section.text;
    wrap.append(title, pre);
    body.append(wrap);
  }
}

function thinkingHint(item) {
  if (item.streaming) return "思考中…";
  const chars = [...(item.thinking ?? "")].length;
  return chars ? `${chars} 字` : "";
}

/** 思考块元素（块序里的一个位置）：折叠头 + 正文，内容由 `patchBlock` 填。 */
function createThinkingEl() {
  const thinking = document.createElement("details");
  thinking.className = "thinking-block";
  const summary = document.createElement("summary");
  const summaryLabel = document.createElement("span");
  summaryLabel.textContent = "思考过程";
  const hint = document.createElement("span");
  hint.className = "thinking-hint";
  summary.append(summaryLabel, hint);
  const body = document.createElement("div");
  body.className = "thinking-body";
  thinking.append(summary, body);
  return { el: thinking, refs: { thinking, thinkingBody: body, thinkingHint: hint } };
}

/** 按块类型造元素（每个块位置一个元素，存在 `block.refs` 上复用）。 */
function createBlockEl(block) {
  if (block.kind === "thinking") return createThinkingEl();
  if (block.kind === "text") {
    const bubble = document.createElement("div");
    bubble.className = "bubble md";
    return { el: bubble, refs: { bubble } };
  }
  return createToolCard();
}

/**
 * 用户气泡旁的两个常显图钉：复制原文 + 回到此处编辑（用户反馈：提问侧原先只能靠右键/长按才发现）。
 * 图标而非文字条是为了不占行高；大小按触控下限用 padding 撑。
 * @param {any} item 渲染项
 */
function createUserTools(item) {
  const row = document.createElement("div");
  row.className = "msg-tools";
  const defs = [
    { act: "copy", glyph: "⧉", label: "复制这条提问" },
    { act: "rewind", glyph: "✎", label: "回到此处编辑（同会话回滚到这条提问之前并回填输入框）" },
  ];
  for (const def of defs) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.dataset.act = def.act;
    btn.textContent = def.glyph;
    btn.title = def.label;
    btn.setAttribute("aria-label", def.label);
    btn.addEventListener("click", () => runMsgAction(def.act, item));
    row.append(btn);
  }
  return row;
}

function buildItemEl(item) {
  const wrap = document.createElement("div");
  wrap.className = `msg ${item.role}`;

  if (item.role === "user") {
    const bubble = document.createElement("div");
    bubble.className = "bubble md";
    const tools = createUserTools(item);
    wrap.append(bubble, tools);
    item.refs = { bubble, tools };
    item.el = wrap;
    return wrap;
  }

  const blocks = document.createElement("div");
  blocks.className = "msg-blocks";
  // 竖排 + 6px 间距（与 .msg 的 gap 同值）：块顺序完全由数据决定，不再有固定槽位
  blocks.style.display = "flex";
  blocks.style.flexDirection = "column";
  blocks.style.gap = "6px";
  blocks.style.minWidth = "0";
  const meta = document.createElement("div");
  meta.className = "meta";

  // 不再有常显操作行（`.msg-actions`）：复制/分叉/用量走气泡上的右键 / 长按上下文菜单
  wrap.append(blocks, meta);
  item.refs = { blocks, meta };
  // 整屏重画后旧块元素已脱离文档：清掉元素引用，让 patchItem 重新造（块数据留在 item.blocks 上）
  for (const block of item.blocks ?? []) {
    block.el = null;
    block.refs = null;
  }
  item.el = wrap;
  return wrap;
}

export function appendItemEl(item) {
  const box = $("messages");
  const empty = box.querySelector(".empty");
  if (empty) empty.remove();
  const el = buildItemEl(item);
  box.append(el);
  patchItem(item);
  scheduleProgress();
  // 新消息只在贴底时跟随（F8）；用户上滑后在读上文，位置必须原地不动
  relocateFor("block", { grewByBlock: true });
}

/** 删掉一条渲染项（发送失败的乐观气泡）：数据与 DOM 一起删，否则屏上留下一条服务端不认的假消息。 */
export function removeItem(item) {
  const index = state.items.indexOf(item);
  if (index >= 0) state.items.splice(index, 1);
  item?.el?.remove();
  scheduleProgress();
  refreshRunFoldRow();
}

/** 流式增量节流（X3，与安卓 deltaFlushMs=80 同值）：80ms 内只重渲一次；终止事件走 flushPatch 立即落屏。 */
export function schedulePatch(item) {
  if (!item || item.flushTimer) return;
  item.flushTimer = setTimeout(() => {
    item.flushTimer = null;
    // 流式增量只是「同一个气泡变长」：**不**动 scrollTop（R4 抖动根因）；
    // 用户的焦点就停在原位，新内容在下方追加，不会被每帧顶上去。
    patchItem(item);
  }, DELTA_FLUSH_MS);
}

export function flushPatch(item) {
  if (!item) return;
  if (item.flushTimer) {
    clearTimeout(item.flushTimer);
    item.flushTimer = null;
  }
  patchItem(item);
  // 只有终止事件（text_end / assistant_message / settled / turn_end）会走 flushPatch：
  // 在这里同步「每轮操作行」的挂载/摘除，流式增量（schedulePatch）不做整表扫描。
  syncTurnActions();
}

/**
 * 每轮回答末尾的直达按键（对齐安卓 `TurnActions.kt#ReplyQuickActions`）：宿主 = 一轮最后一条定稿的
 * assistant（`turnTails`），本轮无正文时只留回滚与分叉。**分叉 / 回滚只在这里出现**（2026-12-13 用户：
 * 「他们应该只在每一个调用的末尾出现」），顶栏操作条不再常驻这两颗键。键序同安卓：复制/朗读/用量/分叉/回滚。
 */
const TURN_ACTION_DEFS = [
  { act: "copy", label: "复制", title: "复制这条回答全文" },
  { act: "speak", label: "朗读", title: "朗读 / 停止（浏览器 TTS）" },
  { act: "usage", label: "用量", title: "这一轮的用量" },
  { act: "fork", label: "分叉", title: "从这一轮之后分叉成新会话" },
  { act: "rewind", label: "回滚", title: "回滚到这一轮之前（同会话回滚，旧分支保留）并把用户原文回填输入框" },
];

export function syncTurnActions() {
  const tails = turnTails(state.items, { streaming: state.streaming });
  const byReply = new Map(tails.map((tail) => [tail.reply, tail]));
  for (const item of state.items) {
    const refs = item.refs;
    if (item.role !== "assistant" || !refs) continue;
    const tail = byReply.get(item);
    if (!tail) {
      if (refs.actions) {
        refs.actions.remove();
        refs.actions = null;
      }
      continue;
    }
    if (!refs.actions) {
      const row = document.createElement("div");
      row.className = "turn-actions";
      row.setAttribute("role", "group");
      row.setAttribute("aria-label", "这一轮的操作");
      for (const def of TURN_ACTION_DEFS) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.dataset.act = def.act;
        btn.textContent = def.label;
        btn.title = def.title;
        btn.addEventListener("click", () => runMsgAction(def.act, item));
        row.append(btn);
      }
      refs.actions = row;
      item.el.append(row);
    }
    // 正文为空（abort 空回答 / 只跑了工具）时复制与朗读没有意义，回滚改叫「撤回本轮」：
    // 用户报的就是这个——中断后的空轮没任何按键，撤不回去。
    const hasText = Boolean(String(item.text ?? "").trim());
    for (const act of ["copy", "speak"]) {
      const btn = refs.actions.querySelector(`[data-act="${act}"]`);
      if (btn) btn.hidden = !hasText;
    }
    const speak = refs.actions.querySelector('[data-act="speak"]');
    if (speak) speak.textContent = state.speakingItem === item ? "停止" : "朗读";
    const usage = refs.actions.querySelector('[data-act="usage"]');
    if (usage) usage.hidden = !item.usage;
    // 分叉/回滚都要落到「这一轮的 user 消息」上（服务端按 entryId / userIndex 分叉）：
    // 会话首条 assistant（前面没有 user）就没地方可分 —— 与安卓 `canFork` / `rollbackEntryId` 同口径。
    const fork = refs.actions.querySelector('[data-act="fork"]');
    if (fork) fork.hidden = !tail.user;
    const rewind = refs.actions.querySelector('[data-act="rewind"]');
    if (rewind) {
      rewind.hidden = !tail.user;
      // 2026-12-13 用户：「撤回本轮会跳太多」——旧实现按「有没有正文」命名，历史每个空回答轮都写成
      // 「撤回本轮」，满屏同名按钮。现在只有**最后一轮 + 无正文**才叫「撤回本轮」（纯函数在 model-view.js）。
      const isLastTurn = tail === tails[tails.length - 1];
      rewind.textContent = turnActionRewindLabel({ isLast: isLastTurn, hasText });
      rewind.title = isLastTurn && !hasText
        ? "撤回这一轮（被中断/没有回答）：同会话回滚到这条提问之前重问（旧分支保留），并把提问原文回填输入框"
        : `回滚到这一轮之前（同会话回滚：后面 ${Math.max(0, state.items.length - 1 - state.items.indexOf(tail.user))} 条保留在旧分支）`;
    }
  }
}

/** 渲染一个块（思考 / 正文 / 工具卡）。只填空，不决定位置 —— 位置由 `patchItem` 按块序摆。 */
function patchBlock(item, block) {
  if (block.kind === "thinking") {
    // 没有思考正文就整块不画（以前会留一个空的虚线框，看着像空行）
    const thinking = block.text ?? "";
    block.refs.thinking.hidden = !thinking;
    if (!thinking) return;
    block.refs.thinkingBody.textContent = thinking;
    block.refs.thinkingHint.textContent = thinkingHint(item);
    // 折叠口径 = fold-memory#resolveFoldOpen（记忆优先）→ model-view#foldOpenFor（全收起/auto/用户点过）
    // P1 闩锁：流式中自动展开过就不再在定稿瞬间自动收（用户手动/收起本轮/收起全部仍可折）。
    const thinkKey = blockFoldKey(item, block);
    block.refs.thinking.dataset.foldKey = thinkKey;
    const thinkOpen = resolveFoldOpen(thinkKey, {
      foldedAll: processFoldedNow(),
      touched: block.refs.thinking.dataset.touched === "1",
      auto: latchAutoShown(thinkKey, Boolean(item.streaming)),
    });
    if (thinkOpen !== null) setDetailsOpen(block.refs.thinking, thinkOpen);
    return;
  }
  if (block.kind === "text") {
    // 正文为空时不画气泡（否则「思考过程」与工具卡之间多出一个空框）
    const html = renderMarkdown(block.text ?? "");
    const visible = Boolean(block.text);
    block.refs.bubble.hidden = !visible;
    block.refs.bubble.innerHTML = visible ? html + (item.streaming ? '<span class="typing"></span>' : "") : "";
    return;
  }
  const tool = block.tool;
  block.refs.name.textContent = tool.name || "tool";
  block.refs.status.textContent = toolStateText(tool);
  block.refs.status.classList.toggle("err", Boolean(tool.isError));
  renderToolBody(block.refs.body, tool);
  // 与思考块同一套口径（foldOpenFor + P1 闩锁）：默认「跑着的卡展开」，跑完后不再自动收起
  const cardKey = blockFoldKey(item, block);
  block.refs.card.dataset.foldKey = cardKey;
  const cardOpen = resolveFoldOpen(cardKey, {
    foldedAll: processFoldedNow(),
    touched: block.refs.card.dataset.touched === "1",
    auto: latchAutoShown(cardKey, tool.state === "running"),
  });
  if (cardOpen !== null) setDetailsOpen(block.refs.card, cardOpen);
}

/**
 * 插件注入消息（pi-plugins `notifyTag`，语法冻结）的可折叠系统条：标签当 `summary` 徽标，
 * `【pi:handoff:kickoff】` 后面的正文放折叠体。只造一次，之后复用同一个 `<details>`（保留展开态）。
 */
function ensureSysTag(item) {
  if (item.refs.sysTag) return item.refs.sysTag;
  const bar = document.createElement("details");
  bar.className = "sys-tag";
  const summary = document.createElement("summary");
  const glyph = document.createElement("span");
  glyph.className = "sys-tag-glyph";
  glyph.textContent = "▸";
  const head = document.createElement("span");
  head.className = "sys-tag-head";
  head.textContent = "系统消息";
  const label = document.createElement("span");
  label.className = "sys-tag-tag";
  summary.append(glyph, head, label);
  const body = document.createElement("div");
  body.className = "sys-tag-body md";
  bar.append(summary, body);
  item.el.insertBefore(bar, item.el.firstChild);
  item.refs.sysTag = bar;
  item.refs.sysTagLabel = label;
  item.refs.sysTagBody = body;
  return bar;
}

/**
 * 用户侧渲染项的两种形态：无标签（手敲提问）⇒ md 气泡 + 复制/回填图钉；有 `【pi:<source>[:<kind>]】`
 * 标签（插件注入的 handoff kickoff 等）⇒ 可折叠系统徽标条（气泡与图钉都隐藏，正文放折叠体里）。
 */
function patchUserItem(item) {
  const refs = item.refs;
  const wrap = item.el;
  const tag = notifyTagOf(item.text);
  if (!tag) {
    wrap?.classList.remove("tagged");
    if (refs.sysTag) refs.sysTag.hidden = true;
    refs.bubble.hidden = false;
    refs.tools.hidden = false;
    // 附件卡片在气泡之上（用户口径，对齐安卓与 DeepSeek 网页版）：sync 顺带把尾注从正文里剥掉
    refs.bubble.innerHTML = renderMarkdown(syncUserAttachments(item));
    return;
  }
  const bar = ensureSysTag(item);
  bar.hidden = false;
  bar.title = item.text ?? "";
  wrap?.classList.add("tagged");
  refs.bubble.hidden = true;
  refs.bubble.innerHTML = "";
  refs.tools.hidden = true;
  refs.sysTagLabel.textContent = tag.tag;
  refs.sysTagBody.innerHTML = tag.body ? renderMarkdown(tag.body) : "";
}

export function patchItem(item) {
  const refs = item.refs;
  if (!refs) return;
  // R1：块重贴可能改高度（流式正文/思考变长、工具卡新增）⇒ 先记锚，纠正合帧到本任务末尾。
  beginAnchorWrite();
  // 内容变了：窗口块按「可见刻度范围」重画（刻度位置与像素无关，不用重量高度）。
  // 旁路渲染（`renderItemsInto` 画子代理页）不碰父会话的刻度轨道：那批 item 不属于 `progress.entryIndex`。
  if (!renderOverride) progressInvalidate();
  if (item.role === "user") {
    patchUserItem(item);
    refreshRunFoldRow();
    return;
  }
  // 块顺序 = 数据顺序（index 升序、同 index 按到达序 seq）。文本聚合也从块算，只有一处真源。
  const ordered = orderBlocks(item.blocks);
  item.text = ordered.filter((b) => b.kind === "text").map((b) => b.text).join("\n");
  item.thinking = ordered.filter((b) => b.kind === "thinking").map((b) => b.text).join("\n");
  // 依序摆位：只挪位置、不整段重画（重画会丢工具卡/思考块的折叠状态与滚动位置）。
  // 分组是**轮级**的（process-group.js#placeTurnProcess）：一轮所有思考/工具块进同一个组，正文与 usage 行在组外。
  placeTurnProcess(item, { createBlockEl, patchBlock, setDetailsOpen, foldedAll: processFoldedNow(), items: renderOverride?.items ?? state.items, turnRunning: renderOverride ? false : Boolean(state.streaming) });
  // 每轮一行（R4 用户口径）：`模型（仅变化时） · 耗时 · 缓存命中 · 本轮上下文 216.2k/1M · 速率 · 费用`。
  // stopReason 一律不上屏（`toolUse` 那种值只是个流式阶段的内部标记，用户看到的却是「本轮状态」）。
  // 字段顺序与四舍五入都由 model.js#turnUsageText 定，这里只决定「模型名要不要出现」。
  const usageText = turnUsageText(item.usage, {
    durationMs: item.durationMs,
    // 旁路渲染（子代理页）用自己的窗口口径；不知道窗口就只报 tokens（不报 %）。
    contextWindow: renderOverride ? renderOverride.contextWindow : (state.stats?.contextUsage?.contextWindow ?? null),
  });
  const metaLine = [turnModelLabel(item.model, previousTurnModel(item)), usageText].filter(Boolean).join(" · ");
  // B-1：每轮只让「最后一条有正文且已落定」的 assistant 挂 meta/usage 行；中间消息（正文空的
  // 思考+工具那一批）不挂，否则组下面会跟一串孤立 usage 行。注：`.meta{display:flex}` 的权重高于
  // UA 的 `[hidden]{display:none}`，所以既置 hidden 也显式 display:none，别留空行高度。
  const showMeta = isTurnMetaItem(renderOverride?.items ?? state.items, item);
  refs.meta.hidden = !showMeta;
  refs.meta.style.display = showMeta ? "" : "none";
  if (showMeta) {
    refs.meta.textContent = metaLine;
    // `turn-usage` 标记：这一行带本轮用量（CSS 用它上 `tabular-nums`，流式时数字不会左右抽动）
    refs.meta.classList.toggle("turn-usage", Boolean(metaLine));
  } else {
    refs.meta.textContent = "";
    refs.meta.classList.remove("turn-usage");
  }
  refreshRunFoldRow();
}

/**
 * 只读旁路（子代理页）渲染时的「本轮口径覆盖」：只在 `renderItemsInto` 期间有效。
 *
 * 为什么需要：每轮 meta 行的上下文窗口原来只认 `state.stats.contextUsage`（父会话），
 * 模型兜底也只认 `state.session.model`。把别处的 items 画进另一个容器时会串台：
 * 子代理页会显示**父会话**的模型名与窗口分母。这里给这批渲染显式带上自己的口径。
 * @type {{items:Array<any>, contextWindow:number|null, sessionModel:any}|null}
 */
let renderOverride = null;

/** 上一条已渲染轮次的模型（模型名只在变时出现，见 model.js#turnModelLabel）：
 * 先找它前面最近一条带模型的渲染项，本轮是第一条时用会话默认模型做基准。
 */
function previousTurnModel(item) {
  const items = renderOverride?.items ?? state.items ?? [];
  const idx = items.indexOf(item);
  for (let i = (idx === -1 ? items.length : idx) - 1; i >= 0; i -= 1) {
    if (items[i]?.model) return items[i].model;
  }
  const sessionModel = renderOverride ? renderOverride.sessionModel : state.session?.model;
  return typeof sessionModel === "string" ? sessionModel : (sessionModel?.id ?? "");
}

/**
 * 把一批渲染项画进**任意**容器（离线拼好再一次性插入，理由同 `renderMessages`）。
 * 只建 DOM，不认 `state.items`：子代理只读页（`web/subagent.js`）用它在自己的容器里复用
 * 同一套背景/气泡/工具卡样式，父会话的 `#messages` 与渲染顺序一点不动。
 * @param {HTMLElement} box 目标容器（调用方负责先清空）
 * @param {Array<any>} items `blocksToItems` / `historyToItems` 的产物
 * @param {{contextWindow?:number|null, sessionModel?:any}} [opts]
 *   本轮口径覆盖：子代理页传自己的（不知道窗口就传 `null`，兜底模型传空串 —— 只是不拿父会话
 *   的模型名当基准，子代理自己每轮的 `item.model` 照常显示）。
 *   **不传（undefined）= 父会话口径**（`state.stats` / `state.session`），主聊天行为一字不变；
 *   传 `{}` 才是「自带口径但不给值」（子代理页就是这么用的：窗口未知 + 模型空串）。
 */
export function renderItemsInto(box, items, opts) {
  const outer = renderOverride;
  renderOverride = opts
    ? { items, contextWindow: opts.contextWindow ?? null, sessionModel: opts.sessionModel ?? "" }
    : null;
  // R1/R4：整批重画（首屏 / 换会话 / prepend / 子代理页）期间的每一帧都不许自己改滚动 ——
  // prepend 的落点由 timeline.js#restoreScrollAnchor 负责，别的路径一律不碰。
  beginAnchorBatch();
  try {
    const frag = document.createDocumentFragment();
    for (const item of items ?? []) {
      frag.append(buildItemEl(item));
      patchItem(item);
    }
    box.append(frag);
  } finally {
    endAnchorBatch();
    renderOverride = outer;
  }
}

export function renderMessages({ keepScroll = false } = {}) {
  const box = $("messages");
  box.textContent = "";
  // 渲染即重建会话级索引：byKey 只装 live 项（身份 = 一条 message），
  // cardByCallId 覆盖历史 + 实时两个来源（历史卡片也能被后到的 tool_end 收口）。
  state.byKey.clear();
  state.cardByCallId.clear();
  progress.entryIndex = new Map();
  state.items.forEach((item, index) => {
    if (item.key) state.byKey.set(item.key, item);
    // 刻度/跳转按 entryId 认条目：拿不到就说明这条检查点还没加载（跳转会走 around 拉页）
    if (item.entryId) progress.entryIndex.set(item.entryId, index);
    for (const block of item.blocks ?? []) {
      if (block.kind === "toolCall" && block.tool?.id) state.cardByCallId.set(block.tool.id, { item, block, tool: block.tool });
    }
  });
  if (!state.items.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = state.sessionId ? "还没有消息，直接发第一条吧。" : "从左上角选一个会话，或新建一个。";
    box.append(empty);
    progressInvalidate();
    drawProgress();
    refreshRunFoldRow();
    return;
  }
  // 先离屏拼好再一次性插入：逐条 append 会让每条消息各触发一次布局，
  // 60 条历史在低端机/公网上就是肉眼可见的卡顿。
  renderItemsInto(box, state.items);
  syncTurnActions();
  refreshRunFoldRow();
  // 渲染项整批换了（item 对象全新建）：刻度与窗口块失效，按新的 scrollHeight 重画
  progressInvalidate();
  drawProgress();
  // 整屏重画只在开会话/载入历史时发生（F8 的「主动进入」），默认强制贴底；
  // 「加载更早」是 prepend，必须由调用方先 captureScrollAnchor 再 restore，绝不贴底。
  if (!keepScroll) scrollToBottom();
}

export function scrollToBottom() {
  const box = $("messages");
  box.scrollTop = box.scrollHeight;
  // 程序化滚底后 scroll 事件会异步回来复核一次，这里先把状态置上，避免在回包前被当成“已上滑”
  state.pinned = true;
  state.lastScrollTop = box.scrollTop;
  $("btn-jump").hidden = true;
}

/**
 * 「要不要改 scrollTop」的唯一闸门（判据 = model.js#shouldRelocate，可 node 单测）。
 * **贴底（pinned）不等于「跟随生成中的尾部增长」**（R4）：尾部同一个气泡/工具卡变长时不碰 `scrollTop`，
 * 只有 ①用户主动 ②新增块 ③轮次结束 三种情况重定位一次。返回真的重定位了没有。
 * @param {"user"|"block"|"turnEnd"|"growth"} reason
 */
export function relocateFor(reason, { grewByBlock = false } = {}) {
  if (!shouldRelocate({ pinned: state.pinned, reason, grewByBlock })) return false;
  // R2 / 安卓 FollowGate：**程序化滚动不许重新武装跟随闸**。
  // 这里**不需要**再存/还原 `state.pinned`：`shouldRelocate` 对 block/turnEnd 已经要求 pinned 本来就为真，
  // 所以 `scrollToBottom()` 把它置 true 是个恒等操作（复核 P2-1：旧写的 `const wasPinned = …; …; state.pinned = wasPinned`
  // 是 no-op，删掉仍全绿；而且将来若给 `"user"` 加上调用者，那行会把“用户主动跟最新”静默还原成 false）。
  scrollToBottom();
  return true;
}

// ---------- 会话右侧进度条（r5：全局刻度 + 按次数均分） ----------
//
// 口径 = PLAN `.pi/plans/r5-paging-focus/PLAN.md` §0.1，纯函数全在 `model.js`，这里只做测量 + 接线：
// - 刻度集合来自**服务端** `GET /v1/sessions/:id/marks`（`state.marks`），与已加载多少页无关；
// - 位置 `markRatio(k, n) = (k + 0.5) / n`：按次数均分，像素长度完全不参与；
// - 拖动/点按只决定序号（`markSeekIndex`），落点 = 该检查点条目上边缘贴视口顶；未加载则先 `around` 拉页；
// - 窗口块由「视口首/末可见刻度序号」算（`markWindow`），不用像素比例；
// - 只有右缘 18px 内起手才接管（容器本身就是那 18px 宽的透明命中区），其它区域照常滚动/选字；
// - 纯视觉辅助（容器 aria-hidden），内容可读性不押在它身上。

/** #messages 的「最新」跳转键 + 代码块「复制」+ 思考卡/工具卡的手动折叠记录（由 app.js#wire 调用）。 */
export function bindMessages() {
  $("btn-jump").addEventListener("click", scrollToBottom);
  $("messages").addEventListener("click", async (event) => {
    const copy = event.target.closest("[data-copy]");
    if (!copy) return;
    const code = copy.closest(".code-card")?.querySelector("code");
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code.textContent ?? "");
      copy.textContent = "已复制";
      setTimeout(() => {
        copy.textContent = "复制";
      }, 1500);
    } catch {
      toast("复制失败（浏览器不允许）");
    }
  });
  // toggle 不冒泡，但捕获阶段仍会经过祖先：记下用户手动开关过思考块 / 工具卡。
  // `dataset.auto` 是 setDetailsOpen() 打的标记（程序化改动不算用户意图；`fold` = 「收起全部过程」）。
  $("messages").addEventListener(
    "toggle",
    (event) => {
      const block = event.target;
      const isFold = block?.classList?.contains("thinking-block") || block?.classList?.contains("tool-card") || block?.classList?.contains("process-group");
      if (!isFold) return;
      const auto = block.dataset.auto ?? "";
      if (auto) {
        delete block.dataset.auto;
        if (auto === "fold") compensateFold(block); // R3：收起全部过程与手动开合同一条补偿通道
        return;
      }
      block.dataset.touched = "1";
      rememberFold(block.dataset.foldKey || block.dataset.key || "", block.open);
      compensateFold(block); // R3：过程组开合按高度变化补一笔（其它折叠元素不量 before，自然是 0）
      refreshProcessGroupHeader(block, { foldedAll: processFoldedNow() });
      refreshRunFoldRow();
    },
    true,
  );
  // R1/R3 的启动接线：关掉浏览器自带的 scroll anchoring + 在 click 捕获阶段量折叠前的高度
  bindReadAnchor($("messages"));
  /* intent:I-5 */
  bindRunFold();
}
