// 网页端的纯数据层：历史消息 → 渲染项、工具卡状态文案、时长格式。
// 不碰 DOM，所以能在 node 里直接 import 单测（`test/web-model.mjs`）；渲染与事件处理留在 app.js。
"use strict";

/** 毫秒 → 人读时长（`320ms` / `2.4s` / `1m05s`），历史回放与流式同一套口径。 */
export function formatDuration(ms) {
  if (ms === null || ms === undefined || ms === "") return "";
  const v = Number(ms);
  if (!Number.isFinite(v) || v < 0) return "";
  if (v < 1000) return `${Math.round(v)}ms`;
  if (v < 60_000) return `${(v / 1000).toFixed(1)}s`;
  const minutes = Math.floor(v / 60_000);
  const seconds = Math.round((v % 60_000) / 1000);
  return `${minutes}m${String(seconds).padStart(2, "0")}s`;
}

/** 工具卡右侧状态文案：耗时一律带上（只有「完成」看不出这条命令跑了多久）。 */
export function toolStateText(tool, now = Date.now()) {
  const took = formatDuration(tool.durationMs);
  if (tool.isError) return took ? `失败 · ${took}` : "失败";
  if (tool.state === "done") return took ? `完成 · ${took}` : "完成";
  if (tool.state === "running") {
    const elapsed = tool.startedAt ? formatDuration(now - tool.startedAt) : "";
    return elapsed ? `运行中… ${elapsed}` : "运行中…";
  }
  return "排队中";
}

/** 参数文本：单键 `command` 直接给命令本体，其余按 JSON 缩进（bash 展开后第一眼就是命令）。 */
export function toolInputText(tool) {
  const args = tool.args;
  if (args === undefined || args === null) return "";
  if (typeof args === "string") return args;
  if (typeof args === "object") {
    const keys = Object.keys(args);
    if (keys.length === 1 && typeof args.command === "string") return args.command;
    try {
      return JSON.stringify(args, null, 2);
    } catch {
      return String(args);
    }
  }
  return String(args);
}

/** option value 里的模型 id：`provider/id` 取最后一个 `/` 之后（provider 本身带点，不能按第一个切）。 */
export function modelIdPart(value) {
  const s = String(value ?? "");
  const slash = s.lastIndexOf("/");
  return slash === -1 ? s : s.slice(slash + 1);
}

/**
 * 会话模型 → 候选 option value。
 * `/v1/sessions` 的历史行给的是裸 id（`ustc-dsf`，来自 `model_change.modelId`），
 * live 快照给 `{provider,id}` 对象；而 `#model-select` 的 value 是 `provider/id`。
 * 所以裸 id 只能靠 id 部分匹配，这里把两种形态拉平成候选列表（精确值在前）。
 */
export function modelValueCandidates(model) {
  if (model && typeof model === "object") {
    const out = [];
    if (model.provider && model.id) out.push(`${model.provider}/${model.id}`);
    if (model.id) out.push(String(model.id));
    return out;
  }
  const raw = String(model ?? "");
  return raw ? [raw] : [];
}

/**
 * 在 option value 列表里挑出会话模型对应的那个：先精确匹配，再按 id 部分匹配。
 * 都匹配不上返回 null —— 调用方据此画「当前模型不在列表」的项，而不是停在「模型…」占位。
 */
export function matchModelValue(values, model) {
  const candidates = modelValueCandidates(model);
  if (!candidates.length) return null;
  const list = [...(values ?? [])];
  for (const candidate of candidates) if (list.includes(candidate)) return candidate;
  const wanted = candidates.map(modelIdPart);
  for (const value of list) if (wanted.includes(modelIdPart(value))) return value;
  return null;
}

/**
 * 历史消息 → 客户端渲染项。
 * `toolResult` 是独立消息行，必须按 `toolCallId` 并回对应工具卡片；丢弃它的话重开会话后
 * 卡片只有「完成」，展开看不到输出、也没有耗时（R4 网页实测）。
 * @param {Array<any>} messages `/history` 返回的 messages
 */
export function historyToItems(messages) {
  const items = [];
  const byCallId = new Map();
  for (const m of messages ?? []) {
    if (m.role === "user") {
      items.push({ role: "user", text: m.text ?? "", ts: m.ts });
      continue;
    }
    if (m.role === "toolResult" || m.role === "tool") {
      const tool = byCallId.get(m.toolCallId);
      if (!tool) continue;
      tool.state = "done";
      tool.isError = m.isError === true;
      if (m.durationMs !== undefined && m.durationMs !== null) tool.durationMs = m.durationMs;
      if (m.toolName) tool.name = m.toolName;
      if (m.text) tool.preview = m.text;
      continue;
    }
    if (m.role !== "assistant") continue;
    const toolMap = new Map();
    const order = [];
    for (const call of m.toolCalls ?? []) {
      if (!call?.id) continue;
      const tool = {
        id: call.id,
        name: call.name ?? "tool",
        args: call.args,
        state: "done",
        preview: null,
        isError: false,
        durationMs: null,
      };
      toolMap.set(call.id, tool);
      byCallId.set(call.id, tool);
      order.push(call.id);
    }
    items.push({
      role: "assistant",
      text: m.text ?? "",
      thinking: m.thinking ?? "",
      tools: toolMap,
      toolOrder: order,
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
