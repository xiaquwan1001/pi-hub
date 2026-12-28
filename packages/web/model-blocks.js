// 历史消息 → 渲染项（块序稳定排序、tool_use/tool_result 配对、wireBlocks 的诚实降级）。
// 拆自 web/model.js：这是「历史数据 → 客户端块模型」的唯一构建入口，体积最大且自成一域，独立成模块后 model.js 只剩每轮用量/进度条/血缘等展示逻辑。
"use strict";

import { rawEntryId } from "./model-view.js";
import { t } from "./i18n.js";

/**
 * 块序的稳定排序：`index`（`content[]` 下标）升序，同 `index` 按 `seq`（到达序）升序。
 * 返回新数组 —— 调用方拿它决定 DOM 顺序，不能动原数组（重排要可反复执行）。
 * @template {{index?:number, seq?:number}} T
 * @param {T[]} blocks
 * @returns {T[]}
 */
export function orderBlocks(blocks) {
  return [...(blocks ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0) || (a.seq ?? 0) - (b.seq ?? 0));
}

/**
 * 过程分组（对齐安卓 `buildDisplayItems`）：把**一轮**里的 `thinking` / `toolCall` 块收成一个可折叠的
 * `{ kind: "process", key, blocks, items }`，其余块原样 `{ kind: "block", block, item }`。
 *
 * 为什么是**轮级**（用户 2026-12-14：「web 是一趟一趟的思考+工具组合，安卓是整个过程收起，选后者」）：
 * 旧口径把每一帧 assistant 消息各自分组 ⇒ 一轮 3 次工具往返就是 3 行同款组头，没有地方解释为什么这样分组。
 * 三条冻结口径（与安卓逐条对齐）：
 * - 组边界两条：`user` 收组换轮（调用方按轮切片传进来）、**正文非空**的块收组（正文自己留在组外）；
 * - 正文（`text`）**永不进组**：汇报结果留在外面，与安卓「正文留在标签外面」一致；空正文不收组
 *   （流式里正文块可能先空着出现，收组会让后面的思考/工具另起一行）；
 * - **非空正文一律收组**（dispatch-r13 U1）：同一 message 内 `[thinking, text(汇报), toolCall]`
 *   这种常见形状里，汇报之后的过程块必须另起 `grp:<turnKey>:<ordinal+1>` 落在正文之后，
 *   不得被吸回正文之前的上一个组；只有**空正文**（流式占位）不收组，避免空→非空之前把过程切碎；
 * - 组 key 只由「哪一轮 + 轮内第几段」决定（安卓 `processGroupKey` 的 JS 字符串版）：
 *   组内新增/更早的块进来时 key **不变**，DOM 才复用、展开态与用户点击态不丢。
 * 一轮里可以有多个组：中间夹了正文就按段落再开一组（与安卓一致，不做视觉合并）。
 * - 合成 `{ kind: "notice" }` 块（本轮随后被恢复的终止/错误提示，见 `isRecoveredTermination`）
 *   并入当前过程段：它不占独立行、不另起组，计数也不把它算作思考/工具。
 * 入参 = 本轮所有 assistant 项的 `orderBlocks(blocks)` 拼接（块序由数据决定，这里不再排一次）；
 * `ownerOf` 把块映射回它属于哪个渲染项（DOM 落点要用，纯分组逻辑不关心）。
 * @param {Array<any>} ordered 本轮按时间序的块
 * @param {{turnKey?:string, ownerOf?:(block:any)=>any}} [opts]
 * @returns {Array<{kind:"process", key:string, blocks:Array<any>, items:Array<any>}|{kind:"block", block:any, item:any}>}
 */
export function groupProcessBlocks(ordered, { turnKey = "", ownerOf = null } = {}) {
  const out = [];
  let open = null;
  let ordinal = 0;
  for (const block of ordered ?? []) {
    const item = ownerOf ? (ownerOf(block) ?? null) : null;
    if (block && (block.kind === "thinking" || block.kind === "toolCall" || block.kind === "notice")) {
      if (!open) {
        open = { kind: "process", key: `grp:${turnKey}:${ordinal}`, blocks: [], items: [] };
        ordinal += 1;
        out.push(open);
      }
      open.blocks.push(block);
      open.items.push(item);
      continue;
    }
    out.push({ kind: "block", block, item });
    // 正文非空 ⇒ 收组（正文自己成条，在组外；之后的过程块另起新组，不管是同 message 还是跨 message）；
    // 空正文块不收组（否则流式里先到的空正文会把过程切碎）。
    if (block?.kind !== "text" || String(block.text ?? "").trim()) open = null;
  }
  return out;
}

/** 过程组计数：思考轮次（thinking 块数）与工具调用次数（toolCall 块数），坏入参按 0。 */
export function processGroupCounts(group) {
  const blocks = Array.isArray(group?.blocks) ? group.blocks : [];
  let thinking = 0;
  let tools = 0;
  for (const b of blocks) {
    if (b?.kind === "thinking") thinking += 1;
    else if (b?.kind === "toolCall") tools += 1;
  }
  return { thinking, tools };
}

/**
 * 过程组标题（process-stats-dividers-r1，跨端 X7 与安卓 `processLabel` 逐字同口径）：
 * 永远显示计数 `过程 · 思考 N 轮、调用工具 M 次`（0 也显式显示）；
 * 运行中/定稿/手动折叠/展开同一文案，不再出现「已折叠 / 思考中… / 运行 bash…」。
 * @param {{blocks?:Array<any>}} group
 */
export function processGroupLabel(group) {
  const { thinking, tools } = processGroupCounts(group);
  return t("modelBlocks.processLabel", { thinking, tools });
}

/**
 * 组头文案：与 `processGroupLabel` 同源（参数保留签名兼容，不再因折叠/运行态改文案）。
 * @param {{blocks?:Array<any>}} group
 * @param {{userCollapsed?:boolean, active?:boolean, runningToolName?:string|null}} [_state]
 */
export function processGroupHeaderLabel(group, _state = {}) {
  return processGroupLabel(group);
}

/**
 * 工具卡配对（批量口径）：`tool_use.id` ↔ `tool_result.toolCallId`。
 * 每条调用**恰好一张卡**，顺序 = 声明序（`tool_result` 乱序到达也不改卡片顺序，只填状态与输出）；
 * `Map` 的插入序就是声明序，客户端不再用 `${name}-${序号}` 合成 id。
 * @param {Array<{kind:"toolUse"|"toolResult", id?:string, name?:string, args?:any,
 *                preview?:string, isError?:boolean, durationMs?:number}>} events
 * @returns {Map<string, {id:string,name:string,args:any,state:"done",preview:string|null,isError:boolean,durationMs:number|null}>}
 */
export function pairTools(events) {
  const cards = new Map();
  for (const ev of events ?? []) {
    const id = ev?.id ?? null;
    if (!id) continue;
    let card = cards.get(id);
    if (!card) {
      card = { id, name: ev.name ?? "tool", args: ev.args ?? null, state: "done", preview: null, isError: false, durationMs: null };
      cards.set(id, card);
    }
    if (ev.kind === "toolUse") {
      if (ev.name) card.name = ev.name;
      if (ev.args !== undefined) card.args = ev.args;
      continue;
    }
    // toolResult：并回同一张卡（历史里 tool_use 一定已完整，状态就是「完成」）
    if (ev.name) card.name = ev.name;
    card.isError = ev.isError === true;
    if (ev.durationMs !== undefined && ev.durationMs !== null) card.durationMs = ev.durationMs;
    if (ev.preview) card.preview = ev.preview;
  }
  return cards;
}

/**
 * live 消息身份键：`L<turnIndex>:<messageIndex>`（与 `web/messages.js#liveKey` 同一把钥匙）。
 * 缺三元组（老服务端/夹具）返回 null —— 不编造键，避免把两条消息误并成一条。
 */
export function liveMessageKey(turnIndex, messageIndex) {
  const turn = Number(turnIndex);
  const msg = Number(messageIndex);
  return Number.isFinite(turn) && Number.isFinite(msg) ? `L${turn}:${msg}` : null;
}

/** 历史消息 → 与 live 事件同一把身份键（消息级三元组优先，缺了看保序块）。 */
function historyMessageKey(m) {
  const direct = liveMessageKey(m?.turnIndex, m?.messageIndex);
  if (direct) return direct;
  const block = (Array.isArray(m?.blocks) ? m.blocks : []).find((b) => b && Number.isFinite(Number(b.turnIndex)) && Number.isFinite(Number(b.messageIndex)));
  return block ? liveMessageKey(block.turnIndex, block.messageIndex) : null;
}

/**
 * 历史前缀 + 重放/续接文本的合并（流式思考/正文的前缀续接唯一口径）：
 * - 重放文本以历史前缀开头 ⇒ 取重放文本（重放覆盖了历史快照之后的部分）；
 * - 重放落后于历史 ⇒ 保留历史（历史是权威前缀）；
 * - 环被滚掉/起点缺失 ⇒ 找最大「历史后缀 = 重放前缀」重叠再接上（不重复）。
 * 只在「重放/续接」这一层用；普通 live 增量是纯追加（不做字符级去重，避免重复标点被误吞）。
 */
export function mergeStreamText(historyText, replayText) {
  const base = String(historyText ?? "");
  const incoming = String(replayText ?? "");
  if (!incoming) return base;
  if (!base) return incoming;
  if (incoming.startsWith(base)) return incoming;
  if (base.startsWith(incoming)) return base;
  const max = Math.min(base.length, incoming.length);
  for (let k = max; k > 0; k -= 1) {
    if (base.endsWith(incoming.slice(0, k))) return base + incoming.slice(k);
  }
  return base + incoming;
}

/** 缺 `blockIndex` 的老事件归位到最后一块同类块（与 messages.js#upsertTextBlock 同口径）。 */
function lastKindIndex(blocks, kind) {
  let index = 0;
  for (const block of blocks ?? []) {
    if (block?.kind === kind && Number.isFinite(Number(block.index))) index = Number(block.index);
  }
  return index;
}

/**
 * 事件里的显式块下标：`blockIndex` 优先、旧帧的 `index` 兜底。
 * `null` / `""` / 非有限数一律算「没给」——`Number(null) === 0` 会把缺字段当成第 0 块，
 * 在历史正文块位于 `content[]` 非 0 下标（如 thinking 之后的 `text:1`）时会造出第二块重复正文。
 * @param {any} ev 事件帧
 * @returns {number|null}
 */
function explicitBlockIndex(ev) {
  for (const raw of [ev?.blockIndex, ev?.index]) {
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    if (typeof raw === "string" && raw.trim() !== "") {
      const n = Number(raw);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

/**
 * 一条内容事件 → 目标块下标：显式下标优先，缺了按同 kind 末块归位（live/replay 共用同一判据）。
 * @param {any} ev 事件帧
 * @param {Array<any>} blocks 条目当前块表
 * @param {"text"|"thinking"} kind 块类型
 * @returns {number}
 */
export function blockIndexFromEvent(ev, blocks, kind) {
  const explicit = explicitBlockIndex(ev);
  return explicit !== null ? explicit : lastKindIndex(blocks, kind);
}

/**
 * 一条消息的重放帧（thinking_delta/thinking_end/text_delta/text_end）→ 要写进历史块的文本编辑清单。
 * 只做纯计算（不碰 DOM/状态）：`replayText` 按块累加重放增量（相对于消息起点），再与历史块现有文本
 * 按 `mergeStreamText` 合并；`*_end` 是整段权威文本，优先于增量累加。
 * 缺 `blockIndex`（含 `null` / 旧帧只有 `index`）时：有 `index` 用它；都没有则按「一个 `*_end` 收一段」
 * 的顺序归位到同 kind 的第 k 块（单块消息就是那一块；多 text 块消息按内容顺序各归各块，不重复正文）。
 * @param {Array<any>} blocks 历史项的 `blocks`
 * @param {Array<any>} events 该消息身份键下的重放帧
 * @returns {Array<{key:string, kind:"thinking"|"text", index:number, text:string, create:boolean}>}
 */
export function planReplayText(blocks, events) {
  const list = Array.isArray(blocks) ? blocks : [];
  const acc = new Map();
  const full = new Map();
  /** 缺下标事件的按段累加：`kind → { ordinal, text }`；`nextOrdinal` 记下一段序号。 */
  const openSeg = new Map();
  const nextOrdinal = new Map();
  const segments = [];
  const kindOf = (ev) =>
    ev?.type === "thinking_delta" || ev?.type === "thinking_end"
      ? "thinking"
      : ev?.type === "text_delta" || ev?.type === "text_end"
        ? "text"
        : null;
  const ordinalOf = (kind) => nextOrdinal.get(kind) ?? 0;
  for (const ev of events ?? []) {
    const kind = kindOf(ev);
    if (!kind) continue;
    const isEnd = ev.type.endsWith("_end");
    const explicit = explicitBlockIndex(ev);
    if (explicit === null) {
      if (isEnd) {
        const cur = openSeg.get(kind) ?? { ordinal: ordinalOf(kind), text: "" };
        openSeg.delete(kind);
        const text = String(ev.text ?? "") || cur.text;
        segments.push({ kind, ordinal: cur.ordinal, text });
        nextOrdinal.set(kind, Math.max(ordinalOf(kind), cur.ordinal + 1));
        continue;
      }
      const cur = openSeg.get(kind) ?? { ordinal: ordinalOf(kind), text: "" };
      cur.text += String(ev.delta ?? "");
      openSeg.set(kind, cur);
      continue;
    }
    const key = `${kind}:${explicit}`;
    if (isEnd) {
      if (!full.has(key)) full.set(key, { kind, index: explicit, text: String(ev.text ?? "") });
      continue;
    }
    if (full.has(key)) continue;
    const prev = acc.get(key);
    acc.set(key, { kind, index: explicit, text: (prev?.text ?? "") + String(ev.delta ?? "") });
  }
  for (const [kind, cur] of openSeg) if (cur.text) segments.push({ kind, ordinal: cur.ordinal, text: cur.text });
  for (const segment of segments) {
    const same = list
      .filter((b) => b?.kind === segment.kind && Number.isFinite(Number(b.index)))
      .slice()
      .sort((a, b) => Number(a.index) - Number(b.index));
    const hit = same[segment.ordinal];
    const maxIndex = same.length ? Number(same[same.length - 1].index) : -1;
    const index = hit ? Number(hit.index) : same.length ? maxIndex + (segment.ordinal - same.length + 1) : segment.ordinal;
    const key = `${segment.kind}:${index}`;
    if (full.has(key)) continue;
    const prev = acc.get(key);
    if (prev) prev.text = mergeStreamText(prev.text, segment.text);
    else acc.set(key, { kind: segment.kind, index, text: segment.text });
  }
  const out = [];
  const keys = new Set([...acc.keys(), ...full.keys()]);
  for (const key of keys) {
    const entry = full.get(key) ?? acc.get(key);
    const existing = list.find((b) => b?.key === key) ?? null;
    const before = existing?.text ?? "";
    const text = mergeStreamText(before, entry.text);
    if (!existing && text) out.push({ key, kind: entry.kind, index: entry.index, text, create: true });
    else if (existing && text !== before) out.push({ key, kind: entry.kind, index: entry.index, text, create: false });
  }
  return out;
}

/**
 * 一条历史 message 的块：优先用服务端下发的保序 `blocks[]`；
 * 老服务端 / 本地旧缓存没有它，就按改前口径合成「思考 → 正文 → 工具」（顺序信息的诚实降级）。
 * @param {any} m
 * @returns {Array<{type:"thinking"|"text"|"toolCall", index:number}>}
 */
function wireBlocks(m) {
  if (Array.isArray(m.blocks) && m.blocks.length) return m.blocks;
  const out = [];
  if (m.thinking) out.push({ type: "thinking", index: 0, text: m.thinking });
  if (m.text) out.push({ type: "text", index: 1, text: m.text });
  (m.toolCalls ?? []).forEach((call, i) => out.push({ type: "toolCall", index: 2 + i, id: call?.id, name: call?.name, args: call?.args }));
  return out;
}

/**
 * 历史消息 → 客户端渲染项（**唯一**构建函数；live 由 app.js 往同一份块模型里增量写）。
 *
 * 一条 assistant message = 一个 item，`blocks` 按 `index` 排（思考/正文/工具卡可以任意交错），
 * 客户端因此不再有「思考槽在工具槽之前」这种写死的槽位顺序。`toolResult` 是独立消息行，
 * 必须按 `toolCallId` 并回对应工具卡片；丢弃它的话重开会话后卡片只有「完成」、展开看不到输出。
 * @param {Array<any>} messages `/history` 返回的 messages
 * @returns {Array<any>}
 */
export function blocksToItems(messages) {
  const list = messages ?? [];
  // 第一遍：先把 tool_use 与 tool_result 配对（结果行可能乱序，块顺序不能跟着结果序走）。
  const uses = [];
  for (const m of list) {
    if (m?.role !== "assistant") continue;
    for (const b of wireBlocks(m)) {
      if (b.type === "toolCall" && b.id) uses.push({ kind: "toolUse", id: b.id, name: b.name, args: b.args });
    }
  }
  const useIds = new Set(uses.map((u) => u.id));
  const results = [];
  for (const m of list) {
    if (m?.role === "toolResult" || m?.role === "tool") {
      if (!m.toolCallId || !useIds.has(m.toolCallId)) continue; // 孤立结果：没有宿主卡片，丢弃（不新增假消息）
    } else continue;
    results.push({
      kind: "toolResult",
      id: m.toolCallId,
      name: m.toolName,
      preview: m.text,
      isError: m.isError === true,
      durationMs: m.durationMs,
    });
  }
  const cards = pairTools([...uses, ...results]);

  // 第二遍：按消息建 item + 块。
  const items = [];
  for (const m of list) {
    if (m?.role === "user" || m?.role === "custom" || m?.messageType === "custom_message") {
      // `entryId` 是服务端检查点（`/marks`）与分页（`nextBefore`/`around`）的同一把钥匙：
      // 渲染项必须带着它，否则「刻度 → 已加载条目」和 prepend 锚点都没法按身份复原。
      // `attachments`（attachment-cross-client-visibility-r1 方案 A）：服务端 history 投影的结构化附件清单
      // 原样保留（不拼进 text —— 正文与旧口径逐字一致）；纯图消息 text="" 也照样建 item，卡片由清单渲染。
      // custom_message（若 history 投影带过来）：按注入系统条同形展示，entryId 原样保留（before 落点）。
      const custom = m?.role === "custom" || m?.messageType === "custom_message";
      items.push({
        role: "user",
        entryId: rawEntryId(m),
        text: m.text ?? (custom ? customMessageText(m) : ""),
        messageType: custom ? "custom_message" : undefined,
        customType: custom ? String(m.customType ?? m.custom_message?.customType ?? "") : undefined,
        attachments: Array.isArray(m.attachments) ? m.attachments : [],
        ts: m.ts,
        el: null,
        refs: null,
      });
      continue;
    }
    if (m?.role !== "assistant") continue;
    const blocks = [];
    for (const b of wireBlocks(m)) {
      const index = Number.isFinite(b.index) ? b.index : blocks.length;
      if (b.type === "thinking") {
        blocks.push({ kind: "thinking", index, seq: index, key: `thinking:${index}`, text: b.text ?? "" });
      } else if (b.type === "text") {
        blocks.push({ kind: "text", index, seq: index, key: `text:${index}`, text: b.text ?? "" });
      } else if (b.type === "toolCall" && b.id && cards.has(b.id)) {
        // 卡片按 tool_use 的块位置挂，不按「当前 item」/到达序
        blocks.push({ kind: "toolCall", index, seq: index, key: `tool:${b.id}`, tool: cards.get(b.id) });
      }
    }
    const ordered = orderBlocks(blocks);
    const tools = new Map();
    const toolOrder = [];
    for (const b of ordered) {
      if (b.kind !== "toolCall") continue;
      tools.set(b.tool.id, b.tool);
      toolOrder.push(b.tool.id);
    }
    items.push({
      role: "assistant",
      entryId: rawEntryId(m),
      key: historyMessageKey(m),
      blocks: ordered,
      // 兼容视图（turnTails / 复制 / 朗读 / 历史测试都读它们）：文本由块聚合而来，不在渲染时另算一份
      text: ordered.filter((b) => b.kind === "text").map((b) => b.text).join("\n"),
      thinking: ordered.filter((b) => b.kind === "thinking").map((b) => b.text).join("\n"),
      tools,
      toolOrder,
      streaming: false,
      usage: m.usage ?? null,
      // 历史消息里 provider 与 model 分列：合成 provider/id，回退选模型时不会按裸 id 选到别家后端。
      model: m.model ? (m.provider ? `${m.provider}/${m.model}` : m.model) : null,
      durationMs: m.durationMs ?? null,
      stopReason: m.stopReason ?? null,
      errorMessage: m.errorMessage ?? null,
      ts: m.ts,
      el: null,
      refs: null,
    });
  }
  return items;
}

/**
 * 消息收尾提示（R5，纯函数；展示层负责 textContent 上屏）：只看 `stopReason` + `errorMessage`。
 * - `aborted` ⇒ 中止提示（`errorMessage` 原文附后；空则给通用说明，不硬编码 pi 的 bash 文案）；
 * - `error`（或只带 `errorMessage`）⇒ 错误提示，`errorMessage` 逐字保留不截关键字；
 * - `length` / `max_tokens` ⇒ 长度截断提示；
 * - `stop` / `end_turn` / `toolUse` / 缺字段 ⇒ null（正常收尾不打扰，旧数据兼容）。
 * @param {{stopReason?:string|null, errorMessage?:string|null}} item
 * @returns {{kind:"aborted"|"error"|"length", text:string}|null}
 */
export function terminationNotice(item) {
  const stop = typeof item?.stopReason === "string" ? item.stopReason : "";
  const detail = typeof item?.errorMessage === "string" ? item.errorMessage.trim() : "";
  if (stop === "aborted") {
    return { kind: "aborted", text: detail ? t("termination.aborted", { message: detail }) : t("termination.abortedNoMessage") };
  }
  if (stop === "length" || stop === "max_tokens") {
    return { kind: "length", text: detail ? t("termination.lengthDetail", { message: detail }) : t("termination.length") };
  }
  if (stop === "error" || detail) {
    return { kind: "error", text: detail ? t("termination.error", { message: detail }) : t("termination.errorNoMessage") };
  }
  return null;
}

/**
 * 本轮随后被恢复的终态提示（用户 2026-12-23）：空正文 `error/aborted` 消息在**同一轮**后面还有
 * assistant 项（重试/续写已接上）⇒ 它只是中途断流警告，不该一直独占一行造成「整轮失败」的误判。
 * 判据只看同一轮（遇到下一条 `user` 即止）后面是否还有 assistant 项；轮末终态（没有被接上）
 * 仍保持独立终止条（`terminationNotice` 可读）。坏入参/越界返回 false，不抛。
 * @param {Array<any>} items 渲染项数组（通常传本轮切片）
 * @param {any} item 候选 assistant 项
 * @returns {boolean}
 */
export function isRecoveredTermination(items, item) {
  if (!item || item.role !== "assistant" || !terminationNotice(item)) return false;
  const list = Array.isArray(items) ? items : [];
  const index = list.indexOf(item);
  if (index < 0) return false;
  for (let i = index + 1; i < list.length; i += 1) {
    const next = list[i];
    if (!next) continue;
    if (next.role === "user") return false;
    if (next.role === "assistant") return true;
  }
  return false;
}

/** `custom_message` 形状的 history 消息 → 正文（兼容 text / content 字符串 / content 块数组）。
 * 正常 `/history` 只投影 `type:"message"`（服务端不投影 custom_message）；若上游/夹具带来该形状，
 * 客户端按注入系统条渲染并保留 entryId，不伪造聊天行。 */
function customMessageText(m) {
  if (typeof m?.text === "string" && m.text) return m.text;
  const content = Array.isArray(m?.content) ? m.content : typeof m?.content === "string" ? [{ type: "text", text: m.content }] : [];
  return content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
}

/** `blocksToItems` 的旧名字（薄包装）：两条入口共用同一个构建函数，别再分叉。 */
export function historyToItems(messages) {
  return blocksToItems(messages);
}

/**
 * 子代理只读会话页的渲染项：**就是**主聊天那一套（子代理 jsonl = 标准 pi 会话，见
 * subagent-visibility-r1 PLAN §2.1）。这层薄包装只做两件事：给只读页一个明确的入口名，
 * 并把「子会话和普通会话用同一条渲染链路」这条契约写在 import 图上（调用方不必自己知道
 * `/history` 的原始消息怎么变成 items）。块序/工具配对的判据全在 `blocksToItems`，不在这里。
 * @param {Array<any>} historyMessages `/v1/sessions/<childId>/history` 的 `messages`
 * @returns {Array<any>}
 */
export function subagentChildItems(historyMessages) {
  return historyToItems(Array.isArray(historyMessages) ? historyMessages : []);
}
