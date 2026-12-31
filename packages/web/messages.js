// 消息渲染：历史条 → DOM、流式增量 patch、工具卡 / 思考块 / 本轮操作行、滚动跟随。

import { $, DELTA_FLUSH_MS, state, store } from "./state.js";
import { renderMarkdown } from "./markdown.js";
import {
  notifyTagOf,
  orderBlocks,
  shouldRelocate,
  terminationNotice,
  toolStateText,
  usageContextWindow,
  turnModelLabel,
  turnUsageText,
  turnAggregateUsageText,
  planReplayText,
  blockIndexFromEvent,
} from "./model.js";
import { generatingLabel } from "./model-view.js";
import { AUTO_READ_STORE_KEY, shouldAutoRead } from "./model-speech.js";
// web-fix-r2 P7b：折叠态内存表（整屏重画后回放用户展开态；键 = 组 key / 条目身份+块下标 / tool callId）。
import { blockFoldKey, resolveFoldOpen, setDetailsOpen } from "./fold-memory.js";
// 一轮过程组（process-group.js）/ 附件卡片（attachments.js）/ 滚动锚（scroll-anchor.js）/ 收起本轮（run-fold.js）。
import { placeTurnProcess, previousTurnModel, turnMetaFallbackItem, turnMetaItem } from "./process-group.js";
import { turnUsageDetail } from "./selection-model.js";
import { syncUserAttachments } from "./attachments.js";
import { beginAnchorBatch, beginAnchorWrite, bindReadAnchor, endAnchorBatch } from "./scroll-anchor.js";
import { bindRunFold, refreshRunFoldRow } from "./run-fold.js";
import { refreshJumpRow } from "./jump-row.js";
// dispatch-r15 W-SUB：`[data-copy]` 复制代理 + 折叠记忆的共用绑定（主会话与子代理只读页同一份）。
import { applyUserBubbleCollapse, bindMessageInteractions } from "./message-bind.js";
import { thinkingHint, toolSections } from "./message-parts.js";
import { t } from "./i18n.js";
import { rebuildSessionIndex } from "./session-index.js";
import { USER_TOOL_ICONS, iconSvg } from "./message-icons.js";
import { shellUiActive } from "./platform-shell.js";
import { buildShellWelcome } from "./shell-welcome.js";
// 每轮操作行迁到 turn-actions.js（web-modules S2 800 行余量，P2-4）；此处转出保持原导入面。
import { linkTurnActions, syncTurnActions } from "./turn-actions.js";
export { syncTurnActions };

// 上行回调（打破 import 环）：由 app.js 在 boot() 之前用 link() 注入。
let drawProgress, progress, progressInvalidate, scheduleProgress, processFoldedNow, runMsgAction, pickWelcomeCwd;

/** 由 app.js 装配：把上层模块的函数注入本模块（boot() 之前一定调用过）。 */
export function link(deps) {
  ({ drawProgress, progress, progressInvalidate, scheduleProgress, processFoldedNow, runMsgAction, pickWelcomeCwd } = deps);
  linkTurnActions({ runMsgAction });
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
    // 历史项（blocksToItems）也带同一把身份键：刷新/重进流式会话后，live 增量续接同一条消息，不另起一条。
    const hit = state.byKey.get(key) ?? state.items.find((it) => it.key === key) ?? null;
    if (hit) {
      state.byKey.set(key, hit);
      return hit;
    }
  } else if (state.activeAssistant?.streaming && ev.type !== "assistant_start") return state.activeAssistant;
  const item = {
    role: "assistant",
    key,
    blocks: [],
    text: "",
    thinking: "",
    streaming: true,
    usage: null,
    model: null,
    stopReason: null,
    errorMessage: null,
    // live 项由 SSE 追加，不在 historyRaw 里；历史 prepend 重画时必须原样保留。
    live: true,
    ts: Date.now(),
    el: null,
    refs: null,
  };
  if (key) state.byKey.set(key, item);
  else state.activeAssistant = item;
  state.items.push(item);
  appendItemEl(item);
  return item;
}

/** 在 item.blocks 里 upsert 一个文本块（思考/正文）：同一 `kind:index` 只有一块；缺 index 就按到达序追加。 */
function upsertTextBlock(item, kind, blockIndex, text, { append = false } = {}) {
  const same = item.blocks.filter((b) => b.kind === kind);
  const index = Number.isFinite(blockIndex) ? blockIndex : (same.length ? same[same.length - 1].index : 0);
  const key = `${kind}:${index}`;
  let block = item.blocks.find((b) => b.key === key);
  if (!block) {
    block = { kind, index, seq: item.blocks.length, key, text: "" };
    item.blocks.push(block);
  }
  block.text = append ? block.text + text : text;
  return block;
}

/** 思考/正文类事件 → 条目 + 块的一次写入；`append=true` 是流式增量，否则整段覆盖。 */
export function textEvent(ev, kind, value, append = false) {
  const item = ensureAssistant(ev);
  // 块身份与重放合并共用同一判据（blockIndex 优先、旧帧 index 兜底，缺字段才归位同 kind 末块）。
  const index = blockIndexFromEvent(ev, item.blocks, kind);
  upsertTextBlock(item, kind, index, value ?? "", { append });
  return item;
}

/** SSE 首连回放帧 → 已有历史项：把重放文本按 `mergeStreamText` 合并进历史块（前缀不丢不重），有变化才重渲。 */
export function applyReplayText(item, events) {
  const edits = planReplayText(item.blocks, events);
  for (const edit of edits) {
    let block = item.blocks.find((b) => b.key === edit.key);
    if (!block) {
      block = { kind: edit.kind, index: edit.index, seq: item.blocks.length, key: edit.key, text: "" };
      item.blocks.push(block);
    }
    block.text = edit.text;
  }
  if (edits.length) patchItem(item);
  return edits.length;
}

/** 定稿整段文本写回对应块。**只在同类最多一块时**写：多块同类时定稿文本是聚合串，塞进去会渲染出重复正文。 */
function syncFinalText(item, kind, text) {
  if (text === undefined) return;
  if (item.blocks.filter((b) => b.kind === kind).length > 1) return;
  setKindText(item, kind, text);
}

/** 定稿后的整条 message：正文/思考写回各自块，收尾标记由调用方置。 */
export function finalizeMessage(item, ev) {
  // 收尾状态与错误原文（R5 additive `errorMessage`）：旧服务端缺字段时按 null，不伪造。
  item.stopReason = ev.stopReason ?? null;
  item.errorMessage = ev.errorMessage ?? null;
  syncFinalText(item, "text", ev.text);
  syncFinalText(item, "thinking", ev.thinking);
  // B-13（U2=A）：自动朗读偏好开着 ⇒ 新回答定稿后自动朗读（默认关）
  if (shouldAutoRead(store(AUTO_READ_STORE_KEY)) && String(item.text ?? "").trim()) runMsgAction?.("speak", item);
  // 定稿帧带消息身份，断流时即使没有 turn_end 也能回看；模型标识与历史一致。
  if (ev.model) item.model = ev.provider ? `${ev.provider}/${ev.model}` : ev.model;
  if (ev.usage) item.usage = ev.usage;
  if (ev.durationMs != null) item.durationMs = ev.durationMs;
  return item;
}

/** 无身份的 turn_end 只能给当前请求补缺，不能改写历史或覆盖定稿帧。 */
export function finishTurn(ev) {
  const item = state.activeAssistant;
  state.activeAssistant = null;
  if (!item || !state.items.includes(item)) return;
  item.usage ??= ev.usage;
  item.durationMs ??= ev.durationMs;
  patchItem(item);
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
    empty.textContent = tool.state === "done" ? t("messages.toolNoOutput") : t("messages.toolWaitingOutput");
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

/** 思考块元素（块序里的一个位置）：折叠头 + 正文，内容由 `patchBlock` 填。 */
function createThinkingEl() {
  const thinking = document.createElement("details");
  thinking.className = "thinking-block";
  const summary = document.createElement("summary");
  const summaryLabel = document.createElement("span");
  summaryLabel.textContent = t("messages.thinkingProcess");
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
 * 用户气泡旁的图钉定义（纯函数）：复制原文 + 回到此处编辑。
 * **只读渲染（子代理只读页）不得出现 ✎「修改」**：那一条走 `dialogs.js#rewindTo → inline-edit.js`，
 * 提交后会在**父会话**上发 `POST /v1/sessions/<parent>/command {text:"/tree <子会话 entryId>"}`
 * ⇒ 只读旁路里带出一个跨会话写入口（dispatch-r15 审计 O1/P0）。
 * @param {{readOnly?: boolean}} [opts]
 */
export function userToolDefs({ readOnly = false } = {}) {
  const defs = [{ act: "copy", icon: USER_TOOL_ICONS.copy, label: t("messages.copyPrompt") }];
  if (!readOnly) defs.push({ act: "rewind", icon: USER_TOOL_ICONS.rewind, label: t("messages.edit") });
  return defs;
}

/**
 * 用户气泡旁的图钉行（图标而非文字条是为了不占行高；大小按触控下限用 padding 撑）。
 * @param {any} item 渲染项
 * @param {{readOnly?: boolean}} [opts] 只读渲染只留复制图钉（见 `userToolDefs`）
 */
function createUserTools(item, { readOnly = false } = {}) {
  const row = document.createElement("div");
  row.className = "msg-tools";
  for (const def of userToolDefs({ readOnly })) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.dataset.act = def.act;
    btn.innerHTML = iconSvg(def.icon);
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
    item.editing = false;
    const bubble = document.createElement("div");
    bubble.className = "bubble md";
    const tools = createUserTools(item, { readOnly: renderOverride?.readOnly === true });
    wrap.append(bubble, tools);
    // B-28：用户气泡折叠键（点气泡折叠 1 行 + …；判据在 model-view.js#userBubbleCollapsed）
    wrap.dataset.userKey = item.key || item.entryId || "";
    item.refs = { bubble, tools };
    item.el = wrap;
    return wrap;
  }

  const blocks = document.createElement("div");
  blocks.className = "msg-blocks";
  // 竖排 + 6px 间距：块顺序完全由数据决定，不再有固定槽位
  blocks.style.display = "flex";
  blocks.style.flexDirection = "column";
  blocks.style.gap = "6px";
  blocks.style.minWidth = "0";
  const meta = document.createElement("div");
  meta.className = "meta";
  // R5：终止/错误条（纯文本 textContent，空正文错误也显示；由 patchItem 决定显隐）。
  const term = Object.assign(document.createElement("div"), { className: "msg-termination", hidden: true });

  // B-25：生成中状态行（单一文案键 ui.generating；不区分首次输出、不画 token 计数）
  const gen = Object.assign(document.createElement("div"), { className: "generating-label", hidden: true });
  wrap.append(blocks, term, meta, gen);
  item.refs = { blocks, meta, gen, term };
  for (const block of item.blocks ?? []) {
    block.el = null;
    block.refs = null;
  }
  item.el = wrap;
  return wrap;
}

export function appendItemEl(item) {
  const box = $("messages");
  box.querySelectorAll(".empty, .welcome").forEach((el) => el.remove());
  const el = buildItemEl(item);
  box.append(el);
  patchItem(item);
  scheduleProgress();
  // 新消息只在贴底时跟随（F8）；用户上滑后在读上文，位置必须原地不动
  relocateFor("block", { grewByBlock: true });
}

/** 实时 custom_message 通知（user_message source=custom_message）按 entryId 去重追加。 */
export function appendCustomNotice(ev) {
  const entryId = typeof ev?.entryId === "string" && ev.entryId ? ev.entryId : "";
  if (!entryId) return null;
  if (state.items.some((it) => it?.role === "user" && it.entryId === entryId && it.messageType === "custom_message")) return null;
  const item = { role: "user", entryId, text: typeof ev.text === "string" ? ev.text : "", messageType: "custom_message", ts: ev.ts, el: null, refs: null, live: true };
  state.items.push(item);
  appendItemEl(item);
  return item;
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
    // 流式增量只是同一个气泡变长：不动 scrollTop（R4 抖动根因），焦点停在原位。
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
  // 只有终止事件会走 flushPatch：在这里同步每轮操作行的挂载/摘除。
  syncTurnActions();
}

/** R5：意外终止/错误收尾条（textContent 纯文本，禁止 innerHTML —— errorMessage 是上游原文，XSS 阴控）。 */
function patchTermination(item) {
  const term = item?.refs?.term;
  if (!term) return;
  const notice = terminationNotice(item);
  term.hidden = !notice;
  term.textContent = notice ? notice.text : "";
  term.dataset.kind = notice ? notice.kind : "";
  term.classList.toggle("is-error", Boolean(notice) && notice.kind !== "aborted");
  term.classList.toggle("is-aborted", Boolean(notice) && notice.kind === "aborted");
}

/** 渲染一个块（思考 / 正文 / 工具卡 / 恢复态 notice）。只填空，不决定位置 —— 位置由 `patchItem` 按块序摆。 */
function patchBlock(item, block) {
  if (block.kind === "notice") {
    patchTermination(item);
    return;
  }
  if (block.kind === "thinking") {
    // 思考块归属的 message entryId（跨 message 过程组搬运后仍指向原属消息；缺则空串不伪造）
    block.refs.thinking.dataset.rewindOwner = item?.entryId ?? "";
    // 没有思考正文就整块不画（以前会留一个空的虚线框，看着像空行）
    const thinking = block.text ?? "";
    block.refs.thinking.hidden = !thinking;
    if (!thinking) return;
    block.refs.thinkingBody.textContent = thinking;
    block.refs.thinkingHint.textContent = thinkingHint(item);
    // 折叠口径 = fold-memory#resolveFoldOpen（记忆优先）→ model-view#foldOpenFor（全收起/auto/用户点过）
    // 过程组内默认只展开「最近一次」（processLatest）；用户手动/收起本轮/收起全部仍优先。
    const thinkKey = blockFoldKey(item, block);
    block.refs.thinking.dataset.foldKey = thinkKey;
    const thinkOpen = resolveFoldOpen(`${renderOverride?.foldKeyPrefix ?? ""}${thinkKey}`, {
      foldedAll: foldedAllNow(),
      touched: block.refs.thinking.dataset.touched === "1",
      auto: block.processLatest === true,
    });
    if (thinkOpen !== null) setDetailsOpen(block.refs.thinking, thinkOpen);
    return;
  }
  if (block.kind === "text") {
    // 正文为空时不画气泡（否则「思考过程」与工具卡之间多出一个空框）
    const html = renderMarkdown(block.text ?? "", { role: "assistant" });
    const visible = Boolean(block.text);
    block.refs.bubble.hidden = !visible;
    block.refs.bubble.innerHTML = visible ? html + (item.streaming ? '<span class="typing"></span>' : "") : "";
    return;
  }
  const tool = block.tool;
  // 工具调用卡没有独立 entry：锚定所属 assistant message 的 entryId（缺则空串不伪造）
  block.refs.card.dataset.rewindOwner = item?.entryId ?? "";
  block.refs.name.textContent = tool.name || "tool";
  block.refs.status.textContent = toolStateText(tool);
  block.refs.status.classList.toggle("err", Boolean(tool.isError));
  renderToolBody(block.refs.body, tool);
  // 与思考块同一套口径：只有组内最新块（最近一次思考/工具调用）默认展开，其余折叠
  const cardKey = blockFoldKey(item, block);
  block.refs.card.dataset.foldKey = cardKey;
  const cardOpen = resolveFoldOpen(`${renderOverride?.foldKeyPrefix ?? ""}${cardKey}`, {
    foldedAll: foldedAllNow(),
    touched: block.refs.card.dataset.touched === "1",
    auto: block.processLatest === true,
  });
  if (cardOpen !== null) setDetailsOpen(block.refs.card, cardOpen);
}

/** 插件注入消息/通知的系统条（只造一次）；custom_message 用同一容器纯文本展示。 */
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
  const label = document.createElement("span");
  label.className = "sys-tag-tag";
  const more = document.createElement("span");
  more.className = "sys-tag-more";
  summary.append(glyph, head, label, more);
  const body = document.createElement("div");
  body.className = "sys-tag-body md";
  bar.append(summary, body);
  item.el.insertBefore(bar, item.el.firstChild);
  item.refs.sysTag = bar;
  item.refs.sysTagHead = head;
  item.refs.sysTagMore = more;
  item.refs.sysTagLabel = label;
  item.refs.sysTagBody = body;
  bar.addEventListener("toggle", () => syncSysTagChrome(item));
  syncSysTagChrome(item);
  return bar;
}

/** 系统通知条文案：浏览器「系统消息」（原样）；薄壳「系统提示 + tag + 展开/收起」（P1-7/P0-2）。 */
function syncSysTagChrome(item) {
  const refs = item?.refs;
  const bar = refs?.sysTag;
  if (!bar) return;
  const shell = shellUiActive();
  if (refs.sysTagHead) refs.sysTagHead.textContent = t(shell ? "shell.systemNotice" : "messages.systemMessage");
  if (refs.sysTagMore) refs.sysTagMore.textContent = shell ? t(bar.open ? "shell.collapse" : "shell.expand") : "";
}

/** 用户侧渲染项：普通提问 md 气泡+图钉；标签注入/ custom_message 走系统条（气泡与图钉隐藏）。 */
function patchUserItem(item) {
  const refs = item.refs;
  const wrap = item.el;
  // dispatch-r12 §1.2e：行内编辑中不重画/不覆盖气泡（bubble 已隐藏、编辑框在 DOM 里）。
  if (item.editing === true) return;
  const custom = item.messageType === "custom_message";
  const rawTag = custom ? null : notifyTagOf(item.text);
  const tag = rawTag ?? (custom ? { tag: t("rewind.pickerKindCustomMessage"), body: item.text } : null);
  if (!tag) {
    wrap?.classList.remove("tagged");
    if (refs.sysTag) refs.sysTag.hidden = true;
    refs.bubble.hidden = false;
    refs.tools.hidden = false;
    // 附件卡片在气泡之上（用户口径，对齐安卓与 DeepSeek 网页版）：sync 顺带把尾注从正文里剥掉
    refs.bubble.innerHTML = renderMarkdown(syncUserAttachments(item), { role: "user" });
    // B-28：重建 innerHTML 后把折叠态刷回（折叠表在 message-bind.js#collapsedUserKeys）
    wrap.dataset.userText = item.text ?? "";
    wrap.dataset.multiselect = state.turnSelection === true ? "1" : "0";
    applyUserBubbleCollapse(wrap, { key: wrap.dataset.userKey ?? "", text: wrap.dataset.userText, multiselect: wrap.dataset.multiselect === "1" });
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
  if (custom) {
    bar.open = true;
    refs.sysTagBody.className = "sys-tag-body sys-tag-plain";
    refs.sysTagBody.textContent = tag.body ?? "";
  } else {
    refs.sysTagBody.className = "sys-tag-body md";
    refs.sysTagBody.innerHTML = tag.body ? renderMarkdown(tag.body, { role: "system" }) : "";
  }
  syncSysTagChrome(item);
}

export function patchItem(item) {
  const refs = item.refs;
  if (!refs) return;
  // R1：块重贴可能改高度（流式正文/思考变长、工具卡新增）⇒ 先记锚，纠正合帧到本任务末尾。
  // 旁路渲染（`renderItemsInto` 画子代理页）：进程里 `#messages` 不是本次渲染的容器，不进父会话锚通道。
  if (!renderOverride) beginAnchorWrite();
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
  const turnItems = placeTurnProcess(item, { createBlockEl, patchBlock, setDetailsOpen, foldedAll: foldedAllNow(), foldKeyPrefix: renderOverride?.foldKeyPrefix ?? "", items: renderOverride?.items ?? state.items, turnRunning: renderOverride ? Boolean(renderOverride.running) : Boolean(state.streaming) });
  // R5：意外终止/错误收尾条（textContent 纯文本，禁止 innerHTML —— errorMessage 是上游原文，XSS 阴控）。
  patchTermination(item);
  // live 同一轮先有正文、后替换；纯工具轮（无正文）退回末条有量 assistant，仍只挂一行整轮汇总用量。
  const tail = turnMetaItem(turnItems) ?? turnMetaFallbackItem(turnItems);
  for (const it of turnItems) {
    if (!it.refs?.meta) continue;
    if (it === tail) patchTurnMeta(it);
    else if (!it.refs.meta.hidden) setTurnMeta(it, "");
  }
  // B-25：生成中一行（generatingLabel 恒定给单一 ui.generating；不再按首个输出/token 数分支）
  const gen = refs.gen;
  if (gen) {
    gen.hidden = !item.streaming;
    const label = item.streaming ? generatingLabel() : null;
    if (label) gen.textContent = t(label.key);
  }
  refreshRunFoldRow();
}

/**
 * 旁路渲染时的「本轮口径覆盖」：只在 `renderItemsInto(box, items, opts)` 期间有效。
 * 旁路只比较自己的答复，且不能套用父会话的上下文窗口。
 * 只读旁路的另外四个口径位（dispatch-r15 W-SUB）：`readOnly`（用户图钉只留复制）、
 * `running`（在跑 ⇒ 末轮过程组自动展开）、`foldKeyPrefix`（折叠记忆键前缀，与父会话隔开）、
 * `foldedAll`（只读页恒 false：**不**读父会话的「收起全部过程」）。
 * @type {{items:Array<any>, contextWindow:number|null, readOnly:boolean,
 *        running:boolean, foldKeyPrefix:string, foldedAll:boolean}|null}
 */
let renderOverride = null;

/** 这一帧的「全部过程是否收起」：父会话读 `state.processFolded[state.sessionId]`；旁路渲染不碰父会话。 */
function foldedAllNow() {
  return renderOverride ? Boolean(renderOverride.foldedAll) : processFoldedNow();
}

/** 只重算这条已定稿答复的小字；翻到更早的历史时也用它修正原页首的模型标记。 */
export function patchTurnMeta(item) {
  const items = renderOverride?.items ?? state.items;
  const shellMeta = shellUiActive();
  // 整轮汇总：工具轮（无正文）的 token 同样计入，与「这一轮的用量」弹层同源；上下文取最后一次有效请求。
  const detail = turnUsageDetail(item, items, false);
  const calls = detail?.calls ?? [];
  // 旁路渲染（子代理页）用自己的窗口口径；不知道窗口就只报 tokens（不报 %）。
  const contextWindow = renderOverride ? renderOverride.contextWindow : usageContextWindow(item.model, state.models, state.session?.model, state.stats?.contextUsage?.contextWindow);
  const usageText = calls.length
    ? turnAggregateUsageText(calls, { durationPrefix: shellMeta, contextWindow })
    : turnUsageText(item.usage, { durationMs: item.durationMs, durationPrefix: shellMeta, contextWindow, stopReason: item.stopReason });
  const modelName = turnModelLabel(item.model, previousTurnModel(items, item));
  const modelLabel = shellMeta && modelName ? `${t("modelFormat.rowModel")} ${modelName}` : modelName;
  const metaLine = [modelLabel, usageText].filter(Boolean).join(" · ");
  setTurnMeta(item, metaLine);
}

function setTurnMeta({ refs }, metaLine) {
  // .meta 的 display:flex 会覆盖 UA 的 [hidden]，空行也要显式隐藏。
  refs.meta.hidden = !metaLine;
  refs.meta.style.display = metaLine ? "" : "none";
  refs.meta.textContent = metaLine;
  refs.meta.classList.toggle("turn-usage", Boolean(metaLine));
}

/**
 * 把一批渲染项画进**任意**容器（离线拼好再一次性插入，理由同 `renderMessages`）。
 * 只建 DOM，不认 `state.items`：旁路只读渲染（`renderItemsInto`）用它在自己的容器里复用
 * 同一套背景/气泡/工具卡样式，父会话的 `#messages` 与渲染顺序一点不动。
 * @param {HTMLElement} box 目标容器（调用方负责先清空）
 * @param {Array<any>} items `blocksToItems` / `historyToItems` 的产物
 * @param {{contextWindow?:number|null, readOnly?:boolean, running?:boolean, foldKeyPrefix?:string, foldedAll?:boolean}} [opts]
 *   不传为主会话；传入时使用旁路自己的消息列表与窗口，未知窗口只报 tokens。
 */
export function renderItemsInto(box, items, opts) {
  const outer = renderOverride;
  renderOverride = opts
    ? {
        items,
        contextWindow: opts.contextWindow ?? null,
        // dispatch-r15 W-SUB：只读旁路的四个口径位
        readOnly: opts.readOnly === true,
        running: opts.running === true,
        foldKeyPrefix: opts.foldKeyPrefix ?? "",
        foldedAll: opts.foldedAll === true,
      }
    : null;
  // R1/R4：整批重画（首屏 / 换会话 / prepend）期间的每一帧都不许自己改滚动 ——
  // prepend 的落点由 timeline.js#restoreScrollAnchor 负责，别的路径一律不碰。
  // 旁路渲染（`opts` 给出 = 画进子代理页的容器）与父会话 `#messages` 无关，不进这条批闸
  // （否则每 2 s 重画会把父会话正在进行的折叠补偿/阅读锚清掉）。
  const batch = !opts;
  if (batch) beginAnchorBatch();
  try {
    const frag = document.createDocumentFragment();
    for (const item of items ?? []) {
      frag.append(buildItemEl(item));
      patchItem(item);
    }
    box.append(frag);
  } finally {
    if (batch) endAnchorBatch();
    renderOverride = outer;
  }
}

export function renderMessages({ keepScroll = false } = {}) {
  const box = $("messages");
  box.textContent = "";
  // 渲染即重建会话级索引：byKey 只装 live 项（身份 = 一条 message），
  // cardByCallId 覆盖历史 + 实时两个来源（历史卡片也能被后到的 tool_end 收口）。
  // 索引重建口径抽到 session-index.js（增量 prepend 走同一份，见 scroll-prepend.js）
  rebuildSessionIndex({ items: state.items, byKey: state.byKey, cardByCallId: state.cardByCallId, progress });
  if (!state.items.length) {
    if (shellUiActive() && !state.streaming) {
      box.append(buildShellWelcome({ onPickCwd: pickWelcomeCwd }));
    } else {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = state.sessionId ? t("messages.emptySession") : t("messages.emptyNoSession");
      box.append(empty);
    }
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
  state.jumpDirection = "none"; // 程序化滚底：重置方向（同 android requestSnapBottom）
  state.lastScrollTop = box.scrollTop;
  refreshJumpRow();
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
// 口径 = PLAN `docs/archive/r5-paging-focus/PLAN.md` §0.1，纯函数全在 `model.js`，这里只做测量 + 接线：
// - 刻度集合来自**服务端** `GET /v1/sessions/:id/marks`（`state.marks`），与已加载多少页无关；
// - 位置 `markRatio(k, n) = (k + 0.5) / n`：按次数均分，像素长度完全不参与；
// - 拖动/点按只决定序号（`markSeekIndex`），落点 = 该检查点条目上边缘贴视口顶；未加载则先 `around` 拉页；
// - 窗口块由「视口首/末可见刻度序号」算（`markWindow`），不用像素比例；
// - 只有右缘 18px 内起手才接管（容器本身就是那 18px 宽的透明命中区），其它区域照常滚动/选字；
// - 纯视觉辅助（容器 aria-hidden），内容可读性不押在它身上。

/** #messages 的「最新」跳转键 + 共用消息交互（复制代理 / 折叠记忆 / 折叠补偿）+ 阅读锚（由 app.js#wire 调用）。 */
export function bindMessages() {
  $("btn-jump").addEventListener("click", scrollToBottom);
  bindMessageInteractions($("messages"), { foldedAll: processFoldedNow, runFold: refreshRunFoldRow });
  // R1/R3 的启动接线：关掉浏览器自带的 scroll anchoring + 在 click 捕获阶段量折叠前的高度
  bindReadAnchor($("messages"));
  /* intent:I-5 */
  bindRunFold();
  if (typeof window !== "undefined") window.addEventListener("pihub:shell-ready", () => { if (!state.items.length && !state.streaming) renderMessages(); });
}
