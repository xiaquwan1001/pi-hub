// 文本文件引用 chip 的识别（dual-client-align-r2 B-29 / R2-32；web 补 + 修 X16 假绿）。
// 口径逐字照安卓 `FileLinks.kt#findFileRefs`（真值端=安卓）：只认绝对路径 `/abs/x.ext` 与 `file:///abs/x.ext`；
// **不认 `~/x.ext`**（服务端 `resolveDownloadRoot` 不展开 `~`）、不认 URL（`http://`）；去尾标点、
// 按出现顺序去重、扩展名白名单。纯叶：不碰 DOM，node 可直接 import。
"use strict";

/** 认得出的扩展名白名单（同安卓 FILE_EXTENSIONS）。 */
export const FILE_REF_EXTENSIONS = Object.freeze([
  "png", "jpg", "jpeg", "webp", "gif", "pdf", "md", "txt", "json", "csv", "log", "zip", "tar", "gz",
  "apk", "html", "css", "js", "ts", "py", "kt", "kts", "sh", "mp3", "mp4", "docx", "xlsx", "pptx",
]);

/** 路径 / 文件名长度上限（超了基本都是把整段代码/正则当成路径）。 */
const MAX_REF_LENGTH = 256;
const MAX_NAME_LENGTH = 128;

/**
 * 候选 token：`/abs/path.ext` 或 `file:///abs/path.ext`（字符类只收路径真会出现的字符 + 非 ASCII 字母）。
 * `~/` 故意不在字符类里（`/a.png` 会被前缀 `~` 的 `before` 判据挡掉）。
 */
const FILE_TOKEN = /(?:file:\/\/)?\/[\w./+~%@\p{L}\p{N}-]+/gu;

/** token 末尾可能粘着的 ASCII 标点（句子标点、逗号、括号）。 */
const TRAILING_JUNK = ".,;:!?=#";
/** 紧贴在前面的字符说明这个词属于更长的 token（URL 的 `:`、相对路径的 `.`、`~/` 的 `~`、正则的 `\`）。 */
const BEFORE_BLOCKER = "_-./:%+~\\";

/**
 * 从一段文本里找出可下载的文件引用（纯函数，跨端夹具 `file-refs-*`）。
 * 判据：去尾标点 → 非 `//` 开头 → 不含 `://` → 末段有白名单扩展名 → 按出现顺序去重。
 * @param {string} text
 * @param {string|null} [cwd] 契约形状（不参与判定；相对路径解析在服务端）
 * @returns {Array<{raw:string, path:string, name:string}>}
 */
export function findFileRefs(text, cwd = null) {
  const src = String(text ?? "");
  if (!src.trim()) return [];
  const out = [];
  const seen = new Set();
  for (const match of src.matchAll(FILE_TOKEN)) {
    const start = match.index ?? 0;
    const before = start > 0 ? src[start - 1] : null;
    if (before !== null && (/\p{L}|\p{N}/u.test(before) || BEFORE_BLOCKER.includes(before))) continue;
    let raw = match[0];
    while (raw.length && TRAILING_JUNK.includes(raw[raw.length - 1])) raw = raw.slice(0, -1);
    const path = raw.startsWith("file://") ? raw.slice("file://".length) : raw;
    if (!path || path.startsWith("//") || path.includes("://")) continue;
    if (path.length > MAX_REF_LENGTH) continue;
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (!name || name.length > MAX_NAME_LENGTH) continue;
    const dot = name.lastIndexOf(".");
    const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
    if (!FILE_REF_EXTENSIONS.includes(ext)) continue;
    if (seen.has(path)) continue;
    seen.add(path);
    out.push({ raw, path, name });
  }
  return out;
}

/** 文件类型 → UI 图标档位（同安卓 `fileKindOf`）：`image` / `text` / `archive` / `media` / `other`。 */
export function fileKindOf(name) {
  const dot = String(name ?? "").lastIndexOf(".");
  const ext = dot >= 0 ? String(name).slice(dot + 1).toLowerCase() : "";
  if (["png", "jpg", "jpeg", "webp", "gif"].includes(ext)) return "image";
  if (["md", "txt", "json", "csv", "log", "html", "css", "js", "ts", "py", "kt", "kts", "sh"].includes(ext)) return "text";
  if (["zip", "tar", "gz"].includes(ext)) return "archive";
  if (["mp3", "mp4"].includes(ext)) return "media";
  return "other";
}
