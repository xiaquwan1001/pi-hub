// 用户消息里的附件：正文尾部的 `[附件] <path>` / `📎 <name>` 行 → 气泡**之上**的卡片 + 点击预览。
//
// 口径与安卓 `Api.kt#attachmentBodyKey` 一致：只剥**尾部**连续的尾注行（连同它们前面的空行），
// 正文中间出现同样文案一律不动（防止误吃）。服务端零改动：发送链路仍拼 `[附件] <path>`
// （`web/composer.js`），这里只负责**展示**时把那个纯文本尾注变成附件。
//
// 纯函数（node 可测）：`splitAttachments` / `attachmentKind` / `formatFileSize`。
// DOM 部分只在本模块内建：卡片列表、右侧预览面板（`#attach-preview`）、全屏图片查看器（`#image-viewer`）。

import { $ } from "./state.js";

/** 服务端回显里文档附件的尾注前缀（= 安卓 `ATTACHMENT_PATH_PREFIX`）。 */
const PATH_PREFIX = "[附件]";
/** 早期客户端乐观气泡拼的 `📎 name` 尾注前缀（现在只用于剥，不再拼）。 */
const THUMB_PREFIX = "📎";
/** 文本预览上限：超过就只给下载（面板里一次塞几 MB 文本会卡住主线程）。 */
export const PREVIEW_TEXT_MAX_BYTES = 512 * 1024;

const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif", "svg"]);
const TEXT_EXT = new Set(["txt", "md", "markdown", "log", "csv", "tsv", "json", "yaml", "yml", "toml", "ini", "conf", "cfg", "env", "xml", "html", "htm"]);
const CODE_EXT = new Set(["js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "rb", "go", "rs", "java", "kt", "kts", "c", "h", "cc", "cpp", "hpp", "cs", "swift", "php", "sh", "bash", "zsh", "fish", "sql", "css", "scss", "less", "lua", "pl", "r", "gradle", "patch", "diff"]);

/** 路径末段的扩展名（小写、不含点）；没有扩展名返回空串。 */
function extOf(path) {
  const base = String(path ?? "").split(/[\\/]/).pop() ?? "";
  const at = base.lastIndexOf(".");
  return at > 0 ? base.slice(at + 1).toLowerCase() : "";
}

/** 文件名的展示形态（路径末段；末端为空就退回整串）。 */
export function basenameOf(path) {
  const raw = String(path ?? "");
  const base = raw.split(/[\\/]/).filter(Boolean).pop();
  return base || raw;
}

/**
 * 一个尾注行 → 附件描述；不是尾注行返回 `null`。
 * `path` 为 `null` 表示这条只有文件名（老客户端的 `📎 name`），网页上无法读取文件。
 */
function tailAttachmentOf(line) {
  const t = String(line ?? "").trim();
  if (t === THUMB_PREFIX || t.startsWith(`${THUMB_PREFIX} `)) {
    const name = t.slice(THUMB_PREFIX.length).trim();
    return { name: name || "附件", path: null };
  }
  if (t === PATH_PREFIX || t.startsWith(`${PATH_PREFIX} `)) {
    const path = t.slice(PATH_PREFIX.length).trim();
    return { name: basenameOf(path) || "附件", path: path || null };
  }
  return null;
}

/**
 * 正文 → `{ text, attachments }`：剥掉**尾部**连续的尾注行（`[附件] <path>` / `📎 <name>`）与
 * 它们前面的空行；`attachments` 按原行序。正文中间的同样文案不动。
 * @param {string} text
 * @returns {{text: string, attachments: Array<{name: string, path: string|null}>}}
 */
export function splitAttachments(text) {
  const lines = String(text ?? "").split("\n");
  const attachments = [];
  let end = lines.length;
  let stripped = false;
  while (end > 0) {
    const att = tailAttachmentOf(lines[end - 1]);
    if (att) {
      end -= 1;
      stripped = true;
      attachments.unshift(att);
      continue;
    }
    // 尾注前面的空行是拼接产物，一起剥；正文自己的行尾空行（还没剥到任何尾注）立刻停手
    if (stripped && lines[end - 1].trim() === "") {
      end -= 1;
      continue;
    }
    break;
  }
  return { text: lines.slice(0, end).join("\n"), attachments };
}

/**
 * 附件分类：`image`（能直显缩略图）/ `text` / `code` / `other`。
 * `null` 路径（只有文件名）一律 `other`：没有路径就没法读，更不能当图片去加载。
 */
export function attachmentKind(path) {
  if (!path) return "other";
  const ext = extOf(path);
  if (IMAGE_EXT.has(ext)) return "image";
  if (TEXT_EXT.has(ext)) return "text";
  if (CODE_EXT.has(ext)) return "code";
  return "other";
}

/** `类型` 段：扩展名大写（无扩展名 → 「文件」）。 */
export function attachmentTypeLabel(path) {
  const ext = extOf(path);
  return ext ? ext.toUpperCase() : "文件";
}

/** `大小` 段：B / KB / MB / GB，保留一位小数（1 KB 以下按整数 B）。 */
export function formatFileSize(bytes) {
  if (bytes === null || bytes === undefined) return "";
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = n / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[i]}`;
}

const KIND_GLYPH = { image: "🖼", text: "📄", code: "⌨", other: "📦" };

/** `/v1/files` 的 URL（`download=1` = 明确要附件而不是内联）。 */
function fileUrl(path, { download = false } = {}) {
  return `/v1/files?path=${encodeURIComponent(String(path ?? ""))}${download ? "&download=1" : ""}`;
}

// ---------- DOM：卡片列表 ----------

/** 卡片容器（懒建，**一定插在正文气泡之前** = 用户口径「卡片在气泡之上」）。 */
function cardsHost(item) {
  if (item.refs.attachCards) return item.refs.attachCards;
  const host = document.createElement("div");
  host.className = "attach-cards";
  item.el.insertBefore(host, item.refs.bubble);
  item.refs.attachCards = host;
  return host;
}

/** 取 `content-length`（只读 HEAD；403/404/网络错误都静默 → 卡片只显类型）。 */
async function headSize(path) {
  try {
    const res = await fetch(fileUrl(path), { method: "HEAD", credentials: "same-origin" });
    if (!res.ok) return null;
    const n = Number(res.headers.get("content-length"));
    return Number.isFinite(n) && n >= 0 ? n : null;
  } catch {
    return null;
  }
}

/** 卡片右侧的 `类型 · 大小`：先写类型，HEAD 回来后再补大小。 */
function fillCardSize(meta, path) {
  void headSize(path).then((size) => {
    const text = formatFileSize(size);
    if (text && meta.isConnected) meta.textContent = `${attachmentTypeLabel(path)} · ${text}`;
  });
}

function createCard(att) {
  const kind = attachmentKind(att.path);
  const card = document.createElement("button");
  card.type = "button";
  card.className = `attachment-card is-${kind}`;
  card.title = att.path ?? att.name;
  if (kind === "image") {
    const img = document.createElement("img");
    img.className = "attachment-thumb";
    img.loading = "lazy";
    img.alt = att.name;
    img.src = fileUrl(att.path);
    card.append(img);
  }
  const line = document.createElement("span");
  line.className = "attachment-line";
  const icon = document.createElement("span");
  icon.className = "attachment-icon";
  icon.textContent = KIND_GLYPH[kind];
  const name = document.createElement("span");
  name.className = "attachment-name";
  name.textContent = att.name;
  const meta = document.createElement("span");
  meta.className = "attachment-meta";
  meta.textContent = attachmentTypeLabel(att.path);
  line.append(icon, name, meta);
  card.append(line);
  card.addEventListener("click", () => {
    if (kind === "image") openImageViewer(att);
    else void openAttachmentPreview(att);
  });
  if (att.path) fillCardSize(meta, att.path);
  return card;
}

/**
 * 用户渲染项的附件卡片同步：返回**剥掉尾注后的正文**（调用方拿它渲染 markdown）。
 * 卡片只按「附件清单签名」重建：同一批附件在流式/重贴帧里复用同一批节点（不闪、不重复联网）。
 * @param {any} item 渲染项（`refs.bubble` 已就绪）
 * @returns {string} 正文
 */
export function syncUserAttachments(item) {
  const { text, attachments } = splitAttachments(item.text);
  const refs = item.refs;
  if (!refs?.bubble || !item.el) return text;
  const host = cardsHost(item);
  const signature = attachments.map((att) => `${att.path ?? ""}\u0000${att.name}`).join("\u0001");
  if (host.dataset.sig !== signature) {
    host.dataset.sig = signature;
    host.textContent = "";
    for (const att of attachments) host.append(createCard(att));
  }
  host.hidden = !attachments.length;
  return text;
}

// ---------- DOM：右侧预览面板 / 全屏图片查看器 ----------

let uiBound = false;

/** 关闭按钮 / 背景 / Esc 只接一次（第一次打开预览时懒接，避免模块级碰 DOM）。 */
function bindUiOnce() {
  if (uiBound) return;
  uiBound = true;
  $("attach-preview-close").addEventListener("click", closeAttachmentPreview);
  $("image-viewer-close").addEventListener("click", closeImageViewer);
  $("image-viewer").addEventListener("click", (event) => {
    if (event.target === $("image-viewer")) closeImageViewer();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (!$("image-viewer").hidden) closeImageViewer();
    else if (!$("attach-preview").hidden) closeAttachmentPreview();
  });
}

/** 关掉预览面板（也清掉面板里的内容，图片/长文本不留在 DOM 里）。 */
export function closeAttachmentPreview() {
  const panel = $("attach-preview");
  panel.hidden = true;
  $("attach-preview-body").textContent = "";
  $("attach-preview-title").textContent = "";
}

/** 关掉全屏图片查看器。 */
export function closeImageViewer() {
  $("image-viewer").hidden = true;
  $("image-viewer-img").removeAttribute("src");
}

/** 点图片卡：全屏查看器（缩略图之外的原图；`Esc` / × / 点背景关闭）。 */
export function openImageViewer(att) {
  bindUiOnce();
  const viewer = $("image-viewer");
  const img = $("image-viewer-img");
  if (!att.path) {
    void openAttachmentPreview(att);
    return;
  }
  img.src = fileUrl(att.path);
  img.alt = att.name;
  viewer.hidden = false;
}

function noteEl(text, className = "attach-preview-note") {
  const p = document.createElement("p");
  p.className = className;
  p.textContent = text;
  return p;
}

function downloadLink(path, name) {
  const a = document.createElement("a");
  a.className = "attach-preview-download";
  a.href = fileUrl(path, { download: true });
  a.setAttribute("download", name || basenameOf(path));
  a.textContent = "下载";
  return a;
}

/**
 * 点非图片卡：右侧面板里预览。
 *  - 文本/代码且 ≤ `PREVIEW_TEXT_MAX_BYTES` ⇒ 纯文本（`textContent`，**不渲染 HTML**）；
 *  - 超限 / 二进制 ⇒ 「无法预览」+ 下载链接（`?download=1`）；
 *  - 403（路径不在 `PI_HUB_UPLOAD_DIR` 子树，cookie 读不到）⇒ 明确写「需要设备令牌」，不静默失败。
 * 所有失败都在面板内表达，不往上抛（`window.__errs` 必须保持为空）。
 * @param {{name: string, path: string|null}} att
 */
export async function openAttachmentPreview(att) {
  bindUiOnce();
  const panel = $("attach-preview");
  const body = $("attach-preview-body");
  const title = $("attach-preview-title");
  title.textContent = att.name || "附件";
  title.title = att.path ?? att.name ?? "";
  body.textContent = "";
  panel.hidden = false;
  if (!att.path) {
    body.append(noteEl("这条附件只有文件名，没有可预览的路径。"));
    return;
  }
  body.append(noteEl("读取中…"));
  const url = fileUrl(att.path);
  let status = 0;
  let ok = false;
  let size = null;
  try {
    const res = await fetch(url, { method: "HEAD", credentials: "same-origin" });
    status = res.status;
    ok = res.ok;
    if (ok) {
      const n = Number(res.headers.get("content-length"));
      size = Number.isFinite(n) && n >= 0 ? n : null;
    }
  } catch {
    status = 0;
  }
  body.textContent = "";
  if (status === 403) {
    // 服务端边界：`UPLOAD_DIR` 子树对 cookie 可用，会话 cwd 根只认主令牌/设备令牌（src/files.mjs）
    body.append(noteEl("这类路径需要设备令牌，无法在网页预览。"));
    body.append(noteEl(att.path, "attach-preview-path"));
    return;
  }
  if (!ok) {
    body.append(noteEl(`无法读取这个文件（HTTP ${status || "网络错误"}）。`));
    return;
  }
  const kind = attachmentKind(att.path);
  if (kind !== "text" && kind !== "code") {
    body.append(noteEl("无法预览（二进制文件）。"));
    body.append(downloadLink(att.path, att.name));
    return;
  }
  if (size !== null && size > PREVIEW_TEXT_MAX_BYTES) {
    body.append(noteEl(`无法预览（文件 ${formatFileSize(size)}，超过 ${formatFileSize(PREVIEW_TEXT_MAX_BYTES)} 上限）。`));
    body.append(downloadLink(att.path, att.name));
    return;
  }
  try {
    const res = await fetch(url, { credentials: "same-origin" });
    if (!res.ok) {
      body.append(noteEl(`无法读取这个文件（HTTP ${res.status}）。`));
      return;
    }
    const text = await res.text();
    const pre = document.createElement("pre");
    pre.className = "attach-preview-text";
    pre.textContent = text;
    body.append(pre);
  } catch {
    body.append(noteEl("无法读取这个文件（网络错误）。"));
  }
}
