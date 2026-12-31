// 复制、标题展示与高级搜索共用。单行搜索框粘贴时可能删掉换行；只认完整命令和 UUID。
export const SESSION_UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const TITLE_FIRST = /^title: ([^\r\n]+)(?:\r?\n)?pi +--session +(\S{36})/i;
const COMMAND_FIRST = /^pi +--session +(\S{36})(?:[ \r\n]*title: *([^\r\n]*))?/i;

/** 高级搜索须整段匹配；只有首条消息取标题时，才允许在完整 UUID 后接追问。 */
export function parseSessionResumeInfo(text, { prefix = false } = {}) {
  const current = TITLE_FIRST.exec(text);
  const legacy = current ? null : COMMAND_FIRST.exec(text);
  const id = current?.[2] ?? legacy?.[1];
  if (!id || !SESSION_UUID.test(id)) return null;
  const end = (current ?? legacy)[0].length;
  // 汉字、标点或空白可紧跟 UUID；不能把更长的标识符截成合法 ID。
  if (end < text.length && (!prefix || /[\w-]/.test(text[end]))) return null;
  const title = current?.[1] ?? legacy?.[2] ?? "";
  const prompt = text.slice(end).trim();
  return { id, title: stripIndexLabels(title.trim()), prompt };
}

// 旧索引的多层前缀不占新摘要的额度。只有解析成功或写出索引时才处理，不能拿它改用户标题。
function stripIndexLabels(title) {
  return title.replace(/^(?:title: +)+/i, "");
}

// 旧版可能把命令拼进已经带省略号的标题再截断。只修复两次截断之间明确的命令片段。
function stripClippedCommand(title) {
  const split = title.lastIndexOf("… pi --");
  if (split < 0 || !title.endsWith("…")) return title;
  const tail = title.slice(split + 2, -1);
  return "pi --session".startsWith(tail) || /^pi --session [0-9a-f]{1,8}$/i.test(tail)
    ? title.slice(0, split + 1) : title;
}

/** 单独的命令没有标题，显示时保留原文，复制时不带旧命令。 */
export function sessionIndexPreview(raw, { forCopy = false } = {}) {
  const text = String(raw ?? "").trim();
  const index = parseSessionResumeInfo(text, { prefix: true });
  if (index) {
    // 粘贴“旧索引 + 新追问”开新会话时，标题取本轮追问；旧索引标题可能已被截短，不能当新会话标题。
    if (index.prompt) return index.prompt;
    return stripClippedCommand(index.title) || (forCopy ? "" : text);
  }
  return forCopy ? stripIndexLabels(text) : text;
}
