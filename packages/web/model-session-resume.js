// 复制、标题展示与高级搜索共用。单行搜索框粘贴时可能删掉换行；只认完整命令和 UUID。
export const SESSION_UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const TITLE_FIRST = /^title: ([^\r\n]+)(?:\r?\n)?pi +--session +(\S{36})$/i;
const COMMAND_FIRST = /^pi +--session +(\S{36})(?:[ \r\n]*title: *([^\r\n]*))?$/i;

/** 当前格式、命令在前的旧格式或单独的恢复命令；普通正文返回 null。 */
export function parseSessionResumeInfo(text) {
  const current = TITLE_FIRST.exec(text);
  const legacy = current ? null : COMMAND_FIRST.exec(text);
  const id = current?.[2] ?? legacy?.[1];
  if (!id || !SESSION_UUID.test(id)) return null;
  const title = current?.[1] ?? legacy?.[2] ?? "";
  return { id, title: stripIndexLabels(title.trim()) };
}

// 旧索引的多层前缀不占新摘要的额度。只有解析成功或写出索引时才处理，不能拿它改用户标题。
function stripIndexLabels(title) {
  return title.replace(/^(?:title: +)+/i, "");
}

/** 索引下可另起一行提问；单独的命令没有标题，显示时保留原文，复制时不带旧命令。 */
export function sessionIndexPreview(raw, { forCopy = false } = {}) {
  const text = String(raw ?? "").trim();
  const [first, second] = text.split(/\r?\n/, 2);
  // 优先两行（兼容命令在前），再试被输入框压成一行、下接提问的索引。
  const pair = second === undefined ? null : parseSessionResumeInfo(first + "\n" + second);
  const index = pair ?? parseSessionResumeInfo(first);
  if (index) return index.title || (forCopy ? "" : text);
  return forCopy ? stripIndexLabels(text) : text;
}
