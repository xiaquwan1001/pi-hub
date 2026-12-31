// 展示文案与数字口径（时长 / token / 上下文窗口 / 会话标题 / 工具卡状态与参数文本 / 用量行与用量统计字段表）。
// 拆自 web/model.js（1635 行纯函数大杂烩）：这些函数只做「文案 + 数字格式」，无状态、无 DOM。
// 文案走 `i18n.js` 键表（`modelFormat.*`）；数字/百分比/金额/时长小数位走 `locale-format.js`（按 locale 排版）。
"use strict";

import { t } from "./i18n.js";
import { sessionIndexPreview } from "./model-session-resume.js";
import { formatCost, formatDecimal, formatPercent } from "./locale-format.js";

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

/**
 * 推理强度的标签（`off` → 关 …）。`#thinking-select` 的 option **value 仍是原始 level**，
 * 只换 label，否则 `POST /v1/sessions/:id/thinking` 会收到本地化串。
 */
const THINKING_LEVEL_KEY = {
  off: "modelFormat.thinkingOff",
  minimal: "modelFormat.thinkingMinimal",
  low: "modelFormat.thinkingLow",
  medium: "modelFormat.thinkingMedium",
  high: "modelFormat.thinkingHigh",
  xhigh: "modelFormat.thinkingXHigh",
  max: "modelFormat.thinkingMax",
};

export function thinkingLevelLabel(level) {
  const raw = String(level ?? "");
  const key = THINKING_LEVEL_KEY[raw.trim().toLowerCase()];
  return key ? t(key) : raw;
}

/** 工具卡右侧状态文案：耗时一律带上（只有「完成」看不出这条命令跑了多久）。 */
export function toolStateText(tool, now = Date.now()) {
  const took = formatDuration(tool.durationMs);
  if (tool.isError) return took ? t("modelFormat.toolFailedWith", { took }) : t("modelFormat.toolFailed");
  if (tool.state === "done") return took ? t("modelFormat.toolDoneWith", { took }) : t("modelFormat.toolDone");
  if (tool.state === "running") {
    const elapsed = tool.startedAt ? formatDuration(now - tool.startedAt) : "";
    return elapsed ? t("modelFormat.toolRunningWith", { elapsed }) : t("modelFormat.toolRunning");
  }
  return t("modelFormat.toolQueued");
}

/** 顶栏会话标题的截断上限（首次用户发言摘要；含省略号）。 */
export const SESSION_TITLE_SNIPPET_MAX = 16;

/** 插件的 `【pi:<source>[:<kind>]】` 注入标签（handoff kickoff 等）；标题取用户侧正文，不展示标签。 */
const LEADING_NOTIFY_TAG_RE = /^\s*【pi:[a-z0-9][a-z0-9._-]*(?::[a-z0-9][a-z0-9._-]*)?】\s*/;

function previewTitleLine(raw) {
  const line = sessionIndexPreview(raw).split(/[\r\n]/, 1)[0];
  const body = line.replace(LEADING_NOTIFY_TAG_RE, "").trim() || line;
  return body.replace(/\s+/g, " ").trim();
}

/** 首次用户侧发言 → 顶栏标题摘要：首行、压空白、去插件标签、超长截断加省略号。 */
export function sessionTitleSnippet(raw, maxChars = SESSION_TITLE_SNIPPET_MAX) {
  const text = previewTitleLine(raw);
  if (!text) return "";
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : SESSION_TITLE_SNIPPET_MAX;
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

/** 渲染项里第一条用户侧发言（跳过 custom_message 注入条；空正文忽略）。 */
export function firstUserTextFromItems(items) {
  for (const item of Array.isArray(items) ? items : []) {
    if (item?.role !== "user" || item.messageType === "custom_message") continue;
    const text = String(item.text ?? "").trim();
    if (text) return text;
  }
  return "";
}

/** 会话标题的完整来源文案（标题 hover 用；不截断）。 */
export function sessionTitleFull(session, firstUserText = "") {
  const name = String(session?.name ?? "").trim();
  if (name) return name;
  for (const raw of [session?.preview, session?.firstUserText, firstUserText]) {
    const line = previewTitleLine(raw);
    if (line) return line;
  }
  return "";
}

/**
 * 顶栏当前会话行：列表行（磁盘扫描，可能有会话名）合并 live 快照（只有运行态字段，name/preview 可能为 null）。
 * 不能直接 `{...listRow,...liveRow}`：liveRow 的 name: null 会盖掉列表里已解析出的自定义/自动标题，
 * 顶栏便退回首条用户消息，与抽屉行标题不一致（2026-12-31 UI 对照复查 P1）。
 */
export function mergeTopbarRow(listRow, liveRow) {
  if (!listRow) return liveRow ?? null;
  if (!liveRow) return listRow;
  const merged = { ...listRow, ...liveRow };
  for (const key of ["name", "preview"]) {
    if (!(typeof liveRow[key] === "string" && liveRow[key].trim()) && typeof listRow[key] === "string" && listRow[key].trim()) {
      merged[key] = listRow[key];
    }
  }
  return merged;
}

/**
 * 顶栏会话标题：显式 `name` 优先；否则用会话首次用户侧发言摘要（preview / firstUserText / items 首条用户消息）；
 * 空草稿/空会话回落到占位 `pi hub`。不再用工作目录名或短 id（用户要求：去掉工作路径标题）。
 */
export function sessionTitle(session, firstUserText = "") {
  const name = String(session?.name ?? "").trim();
  if (name) return name;
  for (const raw of [session?.preview, session?.firstUserText, firstUserText]) {
    const text = sessionTitleSnippet(raw);
    if (text) return text;
  }
  return "pi hub";
}

// 复制摘要按 12 个汉字宽截取：ASCII 占一格，其他完整字素占两格，省略号另计。
const SESSION_INDEX_TITLE_WIDTH = 12 * 2;

function sessionIndexTitle(raw) {
  const title = sessionIndexPreview(raw, { forCopy: true }).replace(/\s+/g, " ").trim();
  let remaining = SESSION_INDEX_TITLE_WIDTH;
  for (const { segment, index } of new Intl.Segmenter().segment(title)) {
    remaining -= /^[\x00-\x7f]$/.test(segment) ? 1 : 2;
    if (remaining < 0) return `${title.slice(0, index).trimEnd()}…`;
  }
  return title;
}

/** 顶栏与会话行共用：可选标题摘要 + 完整恢复命令。 */
export function sessionResumeInfoText(info = {}) {
  const id = String(info?.id ?? info?.sessionId ?? "").trim();
  if (!id) return "";
  const command = `pi --session ${id}`;
  const title = sessionIndexTitle(info?.title);
  return title ? `title: ${title}\n${command}` : command;
}

/**
 * 上下文窗口 → `1M` / `200k`（每轮用量行里 `216.2k/1M` 的分母）。
 * 与 `formatTokens` 的 `1.00M` 不同：窗口是档位（1M / 200k），不是测量值。
 */
export function formatContextWindow(n) {
  const v = Number(n) || 0;
  if (v <= 0) return "";
  if (v >= 1_000_000) {
    const m = v / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (v >= 1000) {
    const k = v / 1000;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}k`;
  }
  return String(v);
}

/**
 * 每轮用量行里的耗时：一律秒（`3.7s` / `0.3s` / `1m05s`）。
 * 与 `formatDuration` 的唯一区别是**短轮次也归一到秒**（用户口径：整行只出现一种时间单位）。
 */
export function formatTurnSeconds(ms) {
  // null/undefined/空串 = 没这个数据（`Number(null)` 是 0，不先挡掉就会每轮都画一个假的 `0.0s`）
  if (ms === null || ms === undefined || ms === "") return "";
  const v = Number(ms);
  if (!Number.isFinite(v) || v < 0) return "";
  if (v < 60_000) return `${formatDecimal(v / 1000, 1)}s`;
  return formatDuration(v);
}

/**
 * token 数 → `1.60M` / `160.0k` / `980`（脚注与历史回放同一套口径）。
 * M 两位是安卓 `Stats.kt` 的口径（`1.00M / 28.39M`）：同一会话换端看数字不能变。
 */
export function formatTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${formatDecimal(v / 1_000_000, 2)}M`;
  if (v >= 1000) return `${formatDecimal(v / 1000, 1)}k`;
  return String(v);
}

/**
 * 底部用量脚注：同一条信息只出现一次，合成一行（W1-b）。
 * 宽屏 `上下文 16% · 160.0k/1M · 速率 100.3 tok/s · 缓存命中 98.2% · $1.235`；
 * 窄屏（<420px，CSS 切）只留 `16% · $1.23`。
 * 四舍五入口径对齐安卓（速率/命中率 1 位、M 两位、成本 3 位），字段名对齐「速率 / 缓存命中」。
 * 窗口分母走 `formatContextWindow`（B-24/U11=A：窗口档位 `1M`，不是测量值 `1.00M`）。
 * 字段缺失就整段不画，不编数字；`tokensPerSecond`/`cacheHitRate` 为 null 一律跳过。
 */
export function usageLines(stats, usage) {
  const parts = [];
  const narrow = [];
  const ctx = stats?.contextUsage ?? null;
  if (ctx && Number.isFinite(ctx.percent)) {
    const pct = formatPercent(ctx.percent / 100, 0);
    parts.push(t("modelFormat.usageContext", { pct }));
    narrow.push(pct);
    if (Number.isFinite(ctx.tokens)) {
      const window = Number.isFinite(ctx.contextWindow) ? `/${formatContextWindow(ctx.contextWindow)}` : "";
      parts.push(`${formatTokens(ctx.tokens)}${window}`);
    }
  } else if (usage?.totalTokens) {
    parts.push(t("modelFormat.usageLocalTotal", { tokens: formatTokens(usage.totalTokens) }));
  }
  const rate = stats?.tokensPerSecond;
  if (typeof rate === "number" && Number.isFinite(rate) && rate > 0) {
    parts.push(t("modelFormat.usageRate", { rate: formatDecimal(rate, 1) }));
  }
  const hit = stats?.cacheHitRate;
  if (typeof hit === "number" && Number.isFinite(hit)) {
    parts.push(t("modelFormat.usageCacheHit", { hit: formatPercent(hit, 1) }));
  }
  const cost = stats?.cost ?? usage?.cost ?? null;
  if (typeof cost === "number" && cost > 0) {
    parts.push(formatCost(cost, 3));
    narrow.push(formatCost(cost, 2));
  }
  return { full: parts.join(" · "), narrow: narrow.join(" · ") };
}

/**
 * 顶栏用量饼图点亮的格数（0..4），基线 25% / 50% / 75% / 100%。
 * 会话刚开始（无 stats / percent 缺失 / 非法 / 负数）⇒ 0 格，不许按满格画。
 */
export function usagePieLitCount(percent) {
  const p = Number(percent);
  if (!Number.isFinite(p) || p < 25) return 0;
  if (p < 50) return 1;
  if (p < 75) return 2;
  if (p < 100) return 3;
  return 4;
}

/**
 * 每轮用量行（W4/R4；B-24/U11=A 统一字段表）：`turn_end.usage` 的真实字段是
 * `{input, output, cacheRead, cacheWrite, reasoning, totalTokens, cost:{total}}`
 * —— 不是 `inputTokens/outputTokens`（WEB-AUDIT P0-1）。
 * 本轮 prompt = `input + cacheRead + cacheWrite`；缓存命中 = `cacheRead / prompt`；
 * 速率 = `output / (durationMs/1000)`（`durationMs` 由 `pi-session.mjs` 的 `turn_end` 透传）；
 * 成本取 `cost.total`（是对象，不是数字）。缺数据的段整段跳过，不编数字。
 *
 * 字段顺序固定（R4 用户口径）：`耗时 · 缓存命中 · 上下文 · 速率 · 费用`；
 * 上下文只报 `216.2k/1M`（tokens/窗口），**不再算百分比，也不显示任何 stopReason**。
 * @param {any} usage
 * @param {{durationMs?:number|null, contextWindow?:number|null}} [opts]
 * @returns {string} `3.7s · 缓存命中 99.9% · 本轮上下文 216.2k/1M · 速率 62.8 tok/s · $0.022` 或 `""`
 */
export function turnUsageText(usage, { durationMs = null, contextWindow = null, durationPrefix = false, stopReason = null, contextTokens = null } = {}) {
  const parts = [];
  const took = formatTurnSeconds(durationMs);
  // durationPrefix（薄壳对齐旧原生 P1-3）：耗时段带「耗时」前缀；浏览器默认 false 保持原「3.7s · …」口径。
  if (took) parts.push(durationPrefix ? t("modelFormat.turnDuration", { duration: took }) : took);
  if (!usage || typeof usage !== "object") return parts.join(" · ");
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const prompt = num(usage.input) + num(usage.cacheRead) + num(usage.cacheWrite);
  const suppressContext = stopReason === "error" || stopReason === "aborted";
  if (prompt > 0 && !suppressContext) {
    parts.push(t("modelFormat.turnCacheHit", { hit: formatPercent(num(usage.cacheRead) / prompt, 1) }));
    // 多请求轮次不能把各自 prompt 相加当上下文；调用方可传 contextTokens 指定最后一次有效请求的 prompt。
    const ctx = Number.isFinite(contextTokens) ? contextTokens : prompt;
    if (ctx > 0) {
      const win = formatContextWindow(contextWindow);
      parts.push(t("modelFormat.turnContext", { tokens: `${formatTokens(ctx)}${win ? `/${win}` : ""}` }));
    }
  }
  const output = num(usage.output);
  const ms = Number(durationMs);
  if (output > 0 && Number.isFinite(ms) && ms > 0) parts.push(t("modelFormat.usageRate", { rate: formatDecimal(output / (ms / 1000), 1) }));
  const cost = typeof usage.cost === "number" ? usage.cost : num(usage.cost?.total);
  if (cost > 0) parts.push(formatCost(cost, 3));
  return parts.join(" · ");
}

/**
 * 一轮内所有有效请求的聚合用量行：token/成本/耗时/速率/命中率按整轮合计，
 * 上下文只取最后一次有效请求（不跨请求相加）。纯工具轮（没有正文）也走同一口径。
 */
export function turnAggregateUsageText(calls, { contextWindow = null, durationPrefix = false } = {}) {
  const stats = turnUsageStats(calls, contextWindow);
  if (!stats) return "";
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  let contextTokens = 0;
  for (let i = (calls ?? []).length - 1; i >= 0; i -= 1) {
    const call = calls[i];
    if (call?.stopReason === "error" || call?.stopReason === "aborted") continue;
    const prompt = num(call?.usage?.input) + num(call?.usage?.cacheRead) + num(call?.usage?.cacheWrite);
    if (prompt > 0) {
      contextTokens = prompt;
      break;
    }
  }
  return turnUsageText({
    input: stats.tokens.input,
    output: stats.tokens.output,
    cacheRead: stats.tokens.cacheRead,
    cacheWrite: stats.tokens.cacheWrite,
    cost: stats.cost,
  }, {
    durationMs: stats.durationMs,
    contextWindow,
    durationPrefix,
    contextTokens,
    // 聚合口径下模型调用并非单次中断；有上下文才出缓存/上下文，不整段隐藏
    stopReason: contextTokens > 0 ? null : "error",
  });
}

/**
 * 每轮用量行首的模型名：**只在模型变了时出现**（R4 用户口径：同一个模型别每轮重复一遍）。
 * 首条有记录的答复显示模型；与上一条已知模型相同或当前缺失时省略。
 */
export function turnModelLabel(model, previousModel) {
  const cur = String(model ?? "").trim();
  if (!cur) return "";
  return cur === String(previousModel ?? "").trim() ? "" : cur;
}

/**
 * 每轮用量行的统一字段表（B-24/U11=A；跨端夹具 `turn-usage-line-*` 的期望形状）：
 * `[{field, value}]`，顺序 `model → duration → cacheHit → context → speed → cost`，缺数据的字段不出现。
 * 与 `turnUsageText` 同一套算式/四舍五入，只是不拼本地化标签（两端逐值对账用）。
 * @param {{model?:any, usage?:any, durationMs?:number|null, contextWindow?:number|null}} [input]
 * @returns {Array<{field:string, value:string}>}
 */
export function turnUsageLine(input = {}) {
  const { model = null, usage = null, durationMs = null, contextWindow = null } = input ?? {};
  const rows = [];
  const push = (field, value) => {
    if (value !== "" && value !== null && value !== undefined) rows.push({ field, value });
  };
  push("model", String(model ?? "").trim());
  push("duration", formatTurnSeconds(durationMs));
  if (usage && typeof usage === "object") {
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    const prompt = num(usage.input) + num(usage.cacheRead) + num(usage.cacheWrite);
    if (prompt > 0) {
      push("cacheHit", formatPercent(num(usage.cacheRead) / prompt, 1));
      const win = formatContextWindow(contextWindow);
      push("context", `${formatTokens(prompt)}${win ? `/${win}` : ""}`);
    }
    const output = num(usage.output);
    const ms = Number(durationMs);
    if (output > 0 && Number.isFinite(ms) && ms > 0) push("speed", t("modelFormat.rateValue", { rate: formatDecimal(output / (ms / 1000), 1) }));
    const cost = typeof usage.cost === "number" ? usage.cost : num(usage.cost?.total);
    if (cost > 0) push("cost", formatCost(cost, 3));
  }
  return rows;
}

/**
 * 顶栏 ⋯「用量统计」弹层的统一字段表（B-33/R-6；跨端夹具 `usage-stat-rows-*` 的期望形状）：
 * `[{field, value}]`，顺序 `context → model → tokensInput → tokensCacheRead → tokensOutput →
 * tokensTotal → messages → toolThinking → userMessages → assistantMessages → cost → speed → cacheHit`，缺失字段不出现。
 * 上下文合并为一行：`已用 tokens/上下文窗口总量`（无窗口就只报已用 tokens）。
 * `toolThinking` = `toolCalls + thinkingBlocks`（思考块计数由服务端聚合，缺任一项按 0 计）。
 * 数字口径与 B-24 同源（`formatTokens` / `formatContextWindow` / `formatPercent` / `formatCost`）。
 * @param {any} stats `state.stats`（会话累计 `/v1/sessions/:id/stats`）
 * @returns {Array<{field:string, value:string}>}
 */
export function usageStatRows(stats) {
  const rows = [];
  const push = (field, value) => rows.push({ field, value });
  const ctx = stats?.contextUsage ?? null;
  // 累计账单含旧分支和多次请求，不能代替未知的当前上下文（如压缩后、只读跟随）。
  const ctxTokens = Number.isFinite(ctx?.tokens) ? ctx.tokens : null;
  const win = Number.isFinite(ctx?.contextWindow) ? formatContextWindow(ctx.contextWindow) : "";
  if (Number.isFinite(ctxTokens) && win) push("context", `${formatTokens(ctxTokens)}/${win}`);
  else if (Number.isFinite(ctxTokens)) push("context", formatTokens(ctxTokens));
  else if (win) push("context", win);
  const model = String(stats?.model ?? "").trim();
  if (model) push("model", model);
  for (const [field, value] of [
    ["tokensInput", stats?.tokens?.input],
    ["tokensCacheRead", stats?.tokens?.cacheRead],
    ["tokensOutput", stats?.tokens?.output],
    ["tokensTotal", stats?.tokens?.total],
  ]) {
    if (Number.isFinite(value)) push(field, formatTokens(value));
  }
  if (Number.isFinite(stats?.totalMessages)) push("messages", String(stats.totalMessages));
  const toolCalls = Number.isFinite(stats?.toolCalls) ? stats.toolCalls : null;
  const thinkingBlocks = Number.isFinite(stats?.thinkingBlocks) ? stats.thinkingBlocks : null;
  if (toolCalls !== null || thinkingBlocks !== null) push("toolThinking", String((toolCalls ?? 0) + (thinkingBlocks ?? 0)));
  if (Number.isFinite(stats?.userMessages)) push("userMessages", String(stats.userMessages));
  if (Number.isFinite(stats?.assistantMessages)) push("assistantMessages", String(stats.assistantMessages));
  const cost = Number(stats?.cost);
  if (Number.isFinite(cost) && cost > 0) push("cost", formatCost(cost, 3));
  const rate = Number(stats?.tokensPerSecond);
  if (Number.isFinite(rate) && rate > 0) push("speed", t("modelFormat.rateValue", { rate: formatDecimal(rate, 1) }));
  const hit = stats?.cacheHitRate;
  if (Number.isFinite(hit) && hit >= 0) push("cacheHit", formatPercent(hit, 1));
  return rows;
}

/** 网关失败、空轮可能带全零占位；有实际计费的中断仍可查账，但不能用来估算上下文。 */
export function hasTurnUsage(item) {
  const u = item?.usage;
  return item?.role === "assistant" && !item.streaming && !!u &&
    [u.input, u.output, u.cacheRead, u.cacheWrite, u.totalTokens, u.cost?.total ?? u.cost].some((n) => Number.isFinite(n) && n > 0);
}

/** 一次请求或一轮内多次请求。只合计可加的量；上下文属于单次请求，不能相加。 */
export function turnUsageStats(calls, contextWindow = null) {
  if (!calls?.length) return null;
  const single = calls.length === 1 ? calls[0] : null;
  const tokens = {};
  let cost = 0;
  let duration = 0;
  const add = (key, n) => {
    if (Number.isFinite(n) && n >= 0) tokens[key] = (tokens[key] ?? 0) + n;
  };
  for (const { usage: u, durationMs } of calls) {
    for (const key of ["input", "output", "cacheRead", "cacheWrite"]) add(key, u[key]);
    const parts = [u.input, u.output, u.cacheRead, u.cacheWrite].filter(Number.isFinite);
    add("total", u.totalTokens > 0 ? u.totalTokens : parts.length ? parts.reduce((a, b) => a + b, 0) : null);
    const price = u.cost?.total ?? u.cost;
    if (Number.isFinite(price)) cost += price;
    duration += Number.isFinite(durationMs) && durationMs > 0 ? durationMs : NaN;
  }
  const prompt = (tokens.input ?? 0) + (tokens.cacheRead ?? 0) + (tokens.cacheWrite ?? 0);
  const measured = single && prompt > 0 && single.stopReason !== "error" && single.stopReason !== "aborted";
  return {
    model: single?.model,
    contextUsage: measured ? { tokens: prompt, contextWindow, percent: contextWindow > 0 ? 100 * prompt / contextWindow : null } : null,
    tokens, cost,
    durationMs: Number.isFinite(duration) && duration > 0 ? duration : null,
    tokensPerSecond: duration > 0 && tokens.output > 0 ? tokens.output * 1000 / duration : null,
    cacheHitRate: prompt > 0 && tokens.cacheRead != null ? tokens.cacheRead / prompt : null,
  };
}

/** 字段 → 弹层行标签键（`statsUsageRows` 把统一字段表映射成 [标签, 值]）。 */
const USAGE_STAT_LABEL_KEY = {
  context: "modelFormat.rowContext",
  model: "modelFormat.rowModel",
  tokensInput: "modelFormat.rowTokensInput",
  tokensCacheRead: "modelFormat.rowTokensCacheRead",
  tokensOutput: "modelFormat.rowTokensOutput",
  tokensTotal: "modelFormat.rowTokensTotal",
  messages: "modelFormat.rowMessageCount",
  toolThinking: "modelFormat.rowToolThinking",
  userMessages: "modelFormat.rowUserMessages",
  assistantMessages: "modelFormat.rowPiTurns",
  cost: "modelFormat.rowCost",
  speed: "modelFormat.rowRate",
  cacheHit: "modelFormat.rowCacheHit",
};

/**
 * 顶栏 ⋯「用量统计」弹层（W4）的行：
 * `usageStatRows`（统一字段表）→ `[本地化标签, 值]`，渲染层只负责画。
 * @returns {Array<[string, string]>} `[标签, 值]`
 */
export function statsUsageRows(stats) {
  return usageStatRows(stats).map((row) => [t(USAGE_STAT_LABEL_KEY[row.field] ?? row.field), row.value]);
}

/** 本轮与单次明细复用同一字段表，仅替换累计标签；缓存写非零时也列出，便于核账。 */
export function turnStatsUsageRows(stats, aggregate) {
  const labels = {
    ...USAGE_STAT_LABEL_KEY,
    cost: aggregate ? "usageStats.turnCost" : "usageStats.callCost",
    tokensTotal: aggregate ? "usageStats.turnTokensTotal" : "usageStats.callTokensTotal",
    tokensCacheWrite: "usageStats.cacheWrite",
  };
  const rows = usageStatRows(stats);
  if (stats?.tokens?.cacheWrite > 0) {
    const at = rows.findIndex(({ field }) => field === "tokensOutput" || field === "tokensTotal");
    rows.splice(at < 0 ? rows.length : at, 0, { field: "tokensCacheWrite", value: formatTokens(stats.tokens.cacheWrite) });
  }
  return rows.map(({ field, value }) => [t(labels[field]), value]);
}

/** 用量统计的统一动作去向（B-33/R-6）：点每轮用量 = 打开统计弹层并定位本轮。 */
export function usageActionTarget() {
  return { open: "usage-dialog", focus: "current-turn" };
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
