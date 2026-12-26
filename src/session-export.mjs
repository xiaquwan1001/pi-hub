// 会话导出的文本格式（md / txt）：纯函数，无 IO；server.mjs 的 exportSessionFile 调用。
// md 保留用户/助手正文 + 工具调用摘要行（与 web 端分享 markdown 同口径）；txt 只保留用户/助手正文，不含工具/思考。
// HTML 导出仍走 pi 内置 export_html；这里只负责新增的两种轻量格式。

export const EXPORT_FORMATS = Object.freeze(["html", "md", "txt"]);

/** 归一导出格式（缺省 html；非法值返回 null）。 */
export function normalizeExportFormat(raw) {
  if (raw === undefined || raw === null || raw === "") return "html";
  const value = String(raw).trim().toLowerCase();
  return EXPORT_FORMATS.includes(value) ? value : null;
}

/** 导出文件扩展名（与 normalizeExportFormat 同表）。 */
export function exportExtension(format) {
  return format === "md" ? "md" : format === "txt" ? "txt" : "html";
}

/** 分享标题清洗（与 web selection-model.js#shareHeadingTitle 同口径）：trim → 首行 → 去前导 # 及空白。 */
export function exportTitle(raw) {
  const first = String(raw ?? "").trim().split(/\r?\n/)[0] ?? "";
  return first.replace(/^[#\s]+/, "").trim();
}

/** 工具调用参数 → 单行摘要（与 web selection-model.js#shareToolSummary 同口径）。 */
export function toolSummary(args, maxChars = 80) {
  let raw = "";
  if (typeof args === "string") raw = args;
  else if (args && typeof args === "object") {
    if (typeof args.command === "string") raw = args.command;
    else {
      try {
        raw = JSON.stringify(args) ?? "";
      } catch {
        return null;
      }
    }
  } else return null;
  const first = String(raw).split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0);
  if (!first) return null;
  const collapsed = first.replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 80;
  return collapsed.length > limit ? `${collapsed.slice(0, limit)}…` : collapsed;
}

/** 会话标题：名称 → 首条 user 文本首行（≤40 字）→ 会话 id。 */
export function sessionTitleFor(snap, messages, sessionId = "") {
  const named = exportTitle(snap?.name);
  if (named) return named;
  const first = (messages ?? []).find((m) => m?.role === "user" && String(m?.text ?? "").trim());
  const line = exportTitle(first?.text);
  if (line) return line.length > 40 ? `${line.slice(0, 40)}…` : line;
  return String(sessionId || "会话");
}

function roleLabel(role) {
  return role === "user" ? "你" : "pi";
}

function markdownLinesForMessage(msg) {
  const role = msg?.role;
  if (role === "user") {
    const text = String(msg?.text ?? "").trim();
    return text ? [`**你**: ${text}`] : [];
  }
  if (role !== "assistant") return [];
  const out = [];
  const parts = [];
  const flush = () => {
    const text = parts.join("\n").trim();
    if (text) out.push(`**pi**: ${text}`);
    parts.length = 0;
  };
  const blocks = Array.isArray(msg?.blocks) && msg.blocks.length
    ? msg.blocks
    : [
        ...(msg?.text ? [{ type: "text", text: msg.text }] : []),
        ...(msg?.toolCalls ?? []).map((call) => ({ type: "toolCall", name: call?.name, args: call?.args })),
      ];
  for (const block of blocks) {
    if (block?.type === "text") {
      const text = String(block.text ?? "").trim();
      if (text) parts.push(text);
    } else if (block?.type === "toolCall") {
      flush();
      const name = String(block.name ?? "").trim() || "tool";
      const summary = toolSummary(block.args);
      out.push(summary ? `- 工具: ${name} — ${summary}` : `- 工具: ${name}`);
    }
  }
  flush();
  return out;
}

/** 完整会话 → Markdown 导出正文（标题 + 元信息 + 用户/助手正文 + 工具行）。 */
export function buildSessionMarkdown({ snap = {}, sessionId = "", messages = [] } = {}) {
  const title = sessionTitleFor(snap, messages, sessionId);
  const cwd = String(snap?.cwd ?? "").trim();
  const updatedAt = String(snap?.lastActivity ?? "").trim();
  const lines = [`# ${title}`, ""];
  lines.push(`- 工作区: ${cwd || "（未记录）"}`);
  lines.push(`- 会话ID: ${sessionId}`);
  lines.push(`- 最近更新: ${updatedAt || "（未记录）"}`);
  lines.push("");
  for (const msg of messages ?? []) {
    for (const line of markdownLinesForMessage(msg)) lines.push(line, "");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

/** 完整会话 → 纯文本导出正文（标题 + 用户/助手正文；不含工具/思考/元信息）。 */
export function buildSessionPlainText({ snap = {}, sessionId = "", messages = [] } = {}) {
  const title = sessionTitleFor(snap, messages, sessionId);
  const blocks = [title];
  for (const msg of messages ?? []) {
    const role = msg?.role;
    if (role !== "user" && role !== "assistant") continue;
    const text = String(msg?.text ?? "").trim();
    if (!text) continue;
    blocks.push(`${roleLabel(role)}:\n${text}`);
  }
  return `${blocks.join("\n\n")}\n`;
}

/** 按格式生成文本正文（html 不走这里，返回 null）。 */
export function buildSessionExportText(format, input) {
  if (format === "md") return buildSessionMarkdown(input);
  if (format === "txt") return buildSessionPlainText(input);
  return null;
}
