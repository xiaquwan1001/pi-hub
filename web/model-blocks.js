// 历史消息 → 渲染项（块序稳定排序、tool_use/tool_result 配对、wireBlocks 的诚实降级）。
// 拆自 web/model.js：这是「历史数据 → 客户端块模型」的唯一构建入口，体积最大且自成一域，独立成模块后 model.js 只剩每轮用量/进度条/血缘等展示逻辑。
"use strict";

import { rawEntryId } from "./model-view.js";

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
    if (m?.role === "user") {
      // `entryId` 是服务端检查点（`/marks`）与分页（`nextBefore`/`around`）的同一把钥匙：
      // 渲染项必须带着它，否则「刻度 → 已加载条目」和 prepend 锚点都没法按身份复原。
      items.push({ role: "user", entryId: rawEntryId(m), text: m.text ?? "", ts: m.ts, el: null, refs: null });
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
      blocks: ordered,
      // 兼容视图（turnTails / 复制 / 朗读 / 历史测试都读它们）：文本由块聚合而来，不在渲染时另算一份
      text: ordered.filter((b) => b.kind === "text").map((b) => b.text).join("\n"),
      thinking: ordered.filter((b) => b.kind === "thinking").map((b) => b.text).join("\n"),
      tools,
      toolOrder,
      streaming: false,
      usage: m.usage ?? null,
      model: m.model ?? null,
      durationMs: m.durationMs ?? null,
      stopReason: m.stopReason ?? null,
      ts: m.ts,
      el: null,
      refs: null,
    });
  }
  return items;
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
