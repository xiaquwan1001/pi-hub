// 用户消息里的附件：正文尾部的 `[附件] <path>` / `📎 <name>` 行 → 气泡**之上**的卡片 + 点击预览。
//
// 口径与安卓 `Api.kt#attachmentBodyKey` 一致：只剥**尾部**连续的尾注行（连同它们前面的空行），
// 正文中间出现同样文案一律不动（防止误吃）。服务端零改动：发送链路仍拼 `[附件] <path>`
// （`web/composer.js`），这里只负责**展示**时把那个纯文本尾注变成附件。
//
// 纯函数（node 可测）：`splitAttachments` / `attachmentKind` / `formatFileSize`。
// DOM 部分只在本模块内建：卡片列表、右侧预览面板（`#attach-preview`）、全屏图片查看器（`#image-viewer`）。

import { $ } from "./state.js";
import { endpointPath } from "./protocol-path.js";
import { getLocale, t } from "./i18n.js";
import { formatFileSize as formatFileSizeOf } from "./locale-format.js";
// B-5：点击去向的唯一判据在模型层纯函数里（本文件是 DOM 渲染层，只按返回值分派）。
import { attachmentTapAction, ATTACHMENT_TAP_ACTIONS } from "./model-attachments.js";
import { copyText } from "./clipboard.js";

/** 服务端回显里文档附件的尾注前缀（= 安卓 `ATTACHMENT_PATH_PREFIX`，线上协议标记不翻译）。 */
const PATH_PREFIX = t("attachment.tag");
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
    return { name: name || t("attachment.defaultName"), path: null };
  }
  if (t === PATH_PREFIX || t.startsWith(`${PATH_PREFIX} `)) {
    const path = t.slice(PATH_PREFIX.length).trim();
    return { name: basenameOf(path) || t("attachment.defaultName"), path: path || null };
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

/** 附件分类：`image`（能直显缩略图）/ `text` / `code` / `other`。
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

/**
 * 一张附件算不算图片：结构化 `type==="image"`（服务端 image 块材料化，扩展名可能是 `.bin`）
 * 或路径扩展名判图（attachment-cross-client-visibility-r1 方案 A Lane W）。
 * @param {{type?: string, path?: string|null}} att
 */
export function isImageAttachment(att) {
  return att?.type === "image" || attachmentKind(att?.path) === "image";
}

/** `类型` 段：扩展名大写（无扩展名 → 「文件」）。 */
export function attachmentTypeLabel(path) {
  const ext = extOf(path);
  return ext ? ext.toUpperCase() : t("attachment.typeFile");
}

/** `大小` 段：B / KB / MB / GB，保留一位小数（1 KB 以下按整数 B）；排版走 `locale-format.js`。 */
export function formatFileSize(bytes) {
  return formatFileSizeOf(bytes, getLocale());
}

const KIND_GLYPH = { image: "🖼", text: "📄", code: "⌨", other: "📦" };

/** `/v1/files` 的 URL（`download=1` = 明确要附件而不是内联）。 */
function fileUrl(path, { download = false } = {}) {
  return `${endpointPath("files")}?path=${encodeURIComponent(String(path ?? ""))}${download ? "&download=1" : ""}`;
}

// ---------- DOM：输入区 / 行内编辑共用的附件卡片 ----------

/** 按 `attachmentTapAction` 的分派结果打开全屏查看器 / 右侧预览面板（输入区与已发送卡片共用）。 */
function openAttachmentByAction(att, action) {
  if (action === ATTACHMENT_TAP_ACTIONS.PREVIEW_IMAGE || action === ATTACHMENT_TAP_ACTIONS.OPEN_LOCAL) openImageViewer(att);
  else void openAttachmentPreview(att);
}

/**
 * 点一张输入区/编辑框里的附件卡片：图片（本地 data URL 或已上传路径）→ 全屏查看器；
 * 文档/其它 → 右侧预览面板（不可预览时面板内给明确文案/下载入口）。
 * 与已发送消息卡片（`createCard` 的 click）同一套入口，不另开第二套交互。
 * @param {{name: string, path?: string|null, src?: string}} att
 */
export function openDraftAttachment(att) {
  const action = attachmentTapAction({ isImage: attachmentKind(att?.path) === "image", src: att?.src, path: att?.path });
  openAttachmentByAction(att, action);
}

/**
 * 渲染输入区附件卡片（`composer.js#renderAttachments` 与 `inline-edit.js` 共用）：
 * 每颗 = 可点主体（缩略图/文件名，点开走 `openDraftAttachment`）+ 右侧 ✕ 移除（回调 `onRemove(index)`）。
 * @param {HTMLElement} host 卡片容器（空行/全空时 `hidden=true`）
 * @param {Array<{name: string, path?: string|null, src?: string}>} list
 * @param {{ onRemove: (index: number) => void }} handlers
 */
export function renderDraftAttachments(host, list, { onRemove }) {
  host.textContent = "";
  list.forEach((att, index) => {
    const name = att?.name || basenameOf(att?.path) || t("attachment.defaultName");
    const chip = document.createElement("span");
    chip.className = "chip attach-chip";
    chip.dataset.index = String(index);
    const open = document.createElement("button");
    open.type = "button";
    open.className = "chip-open";
    open.title = att?.path ?? name;
    open.setAttribute("aria-label", t("attachment.viewAria", { name }));
    if (att?.src) {
      const thumb = document.createElement("img");
      thumb.src = att.src;
      thumb.alt = "";
      open.append(thumb);
    }
    const label = document.createElement("span");
    label.className = "chip-name";
    label.textContent = name;
    open.append(label);
    open.addEventListener("click", () => openDraftAttachment(att));
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "chip-remove";
    remove.textContent = "✕";
    remove.title = t("attachment.removeTitle");
    remove.setAttribute("aria-label", t("attachment.removeAria", { name }));
    remove.addEventListener("click", () => onRemove(index));
    chip.append(open, remove);
    host.append(chip);
  });
  host.hidden = !list.length;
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
  const kind = isImageAttachment(att) ? "image" : attachmentKind(att.path);
  const card = document.createElement("button");
  card.type = "button";
  card.className = `attachment-card is-${kind}`;
  card.title = att.path ?? att.name;
  if (kind === "image") {
    const img = document.createElement("img");
    img.className = "attachment-thumb";
    img.loading = "lazy";
    img.alt = att.name;
    // 乐观气泡的本地图片只有 data URL（还没有服务端路径）：先看 src，刷新后由服务端 path 接管
    img.src = att.src || fileUrl(att.path);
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
    openAttachmentByAction(att, attachmentTapAction({ isImage: kind === "image", src: att.src, path: att.path }));
  });
  if (att.path) fillCardSize(meta, att.path);
  return card;
}

/**
 * 用户渲染项的附件清单（唯一合并口径）：
 * - `item.attachments`（服务端结构化附件，方案 A 权威清单：image 块材料化 + 文档尾注，按 path 去重）；
 * - `splitAttachments(item.text)`（旧服务端/旧消息兼容的 `[附件] <path>` / `📎 <name>` 尾注）。
 * 两个来源按 `path` 去重（结构化优先）；`📎 name` 无 path 的老条目原样保留、不参与 path 去重。
 * @param {{text?: string, attachments?: Array<any>}} item
 * @returns {{text: string, attachments: Array<{name: string, path: string|null, type?: string, src?: string}>}}
 */
export function mergeUserAttachments(item) {
  const split = splitAttachments(item?.text);
  const out = [];
  const seen = new Set();
  const add = (att) => {
    const path = att?.path ? String(att.path) : null;
    if (path) {
      if (seen.has(path)) return;
      seen.add(path);
    }
    const name = att?.name || basenameOf(path) || t("attachment.defaultName");
    out.push({ ...att, name, path });
  };
  for (const att of Array.isArray(item?.attachments) ? item.attachments : []) add(att);
  for (const att of split.attachments) add(att);
  return { text: split.text, attachments: out };
}

/**
 * 用户渲染项的附件卡片同步：返回**剥掉尾注后的正文**（调用方拿它渲染 markdown）。
 * 卡片只按「附件清单签名」重建：同一批附件在流式/重贴帧里复用同一批节点（不闪、不重复联网）。
 * @param {any} item 渲染项（`refs.bubble` 已就绪）
 * @returns {string} 正文
 */
export function syncUserAttachments(item) {
  const { text, attachments } = mergeUserAttachments(item);
  const refs = item.refs;
  if (!refs?.bubble || !item.el) return text;
  const host = cardsHost(item);
  // 签名纳入两个来源的字段：path/name/type 与本地预览 src（回显确认后 data URL → 服务端路径会触发重建）
  const signature = attachments
    .map((att) => `${att.path ?? ""}\u0000${att.name}\u0000${att.type ?? ""}\u0000${att.src ?? ""}`)
    .join("\u0001");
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
let previewToken = 0;
let previewPath = null;
let previewText = null;

async function copyWithFeedback(btn, text, { okKey, failKey, baseKey }) {
  btn.textContent = t((await copyText(text)) ? okKey : failKey);
  setTimeout(() => {
    btn.textContent = t(baseKey);
  }, 1600);
}

/** 预览面板头部的路径/保存动作与路径行：无路径时全部收起（老 📎 只有文件名）。 */
function syncPreviewActions(path, name, { canDownload = true } = {}) {
  const pathEl = $("attach-preview-path");
  if (pathEl) {
    pathEl.hidden = !path;
    pathEl.textContent = path || "";
    pathEl.title = path || "";
    pathEl.setAttribute("aria-label", t("attachment.pathLabel"));
  }
  const copyPath = $("attach-preview-copy-path");
  if (copyPath) {
    copyPath.hidden = !path;
    copyPath.disabled = !path;
    copyPath.textContent = t("attachment.copyPath");
  }
  const copyContent = $("attach-preview-copy-content");
  if (copyContent) {
    copyContent.hidden = true;
    copyContent.disabled = true;
    copyContent.textContent = t("attachment.copyContent");
  }
  const download = $("attach-preview-download");
  if (download) {
    download.hidden = !path || !canDownload;
    const href = path ? fileUrl(path, { download: true }) : "#";
    download.href = href;
    download.setAttribute("href", href);
    if (path) download.setAttribute("download", name || basenameOf(path));
    else download.removeAttribute("download");
    download.textContent = t("attachment.saveLocal");
  }
}

/** 关闭按钮 / 背景 / Esc / 面板内 Ctrl+A 只接一次（第一次打开预览时懒接，避免模块级碰 DOM）。 */
function bindUiOnce() {
  if (uiBound) return;
  uiBound = true;
  $("attach-preview-close").addEventListener("click", closeAttachmentPreview);
  const copyPath = $("attach-preview-copy-path");
  if (copyPath) {
    copyPath.addEventListener("click", async () => {
      if (!previewPath) return;
      await copyWithFeedback(copyPath, previewPath, {
        okKey: "attachment.copyPathDone",
        failKey: "attachment.copyPathFailed",
        baseKey: "attachment.copyPath",
      });
    });
  }
  const copyContent = $("attach-preview-copy-content");
  if (copyContent) {
    copyContent.addEventListener("click", async () => {
      if (previewText == null) return;
      await copyWithFeedback(copyContent, previewText, {
        okKey: "attachment.copyContentDone",
        failKey: "attachment.copyContentFailed",
        baseKey: "attachment.copyContent",
      });
    });
  }
  $("image-viewer-close").addEventListener("click", closeImageViewer);
  $("image-viewer").addEventListener("click", (event) => {
    if (event.target === $("image-viewer")) closeImageViewer();
  });
  document.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && String(event.key ?? "").toLowerCase() === "a") {
      const panel = $("attach-preview");
      if (!panel || panel.hidden || typeof panel.contains !== "function") return;
      const active = document.activeElement;
      const selection = typeof window !== "undefined" && typeof window.getSelection === "function" ? window.getSelection() : null;
      const inPanel =
        panel.contains(event.target) ||
        Boolean(active && panel.contains(active)) ||
        Boolean(selection?.anchorNode && panel.contains(selection.anchorNode));
      if (!inPanel) return;
      event.preventDefault();
      const body = $("attach-preview-body");
      if (!body || !selection || typeof document.createRange !== "function") return;
      const range = document.createRange();
      range.selectNodeContents(body);
      selection.removeAllRanges();
      selection.addRange(range);
      return;
    }
    if (event.key !== "Escape") return;
    if (!$("image-viewer").hidden) closeImageViewer();
    else if (!$("attach-preview").hidden) closeAttachmentPreview();
  });
}

/** 关掉预览面板（也清掉面板里的内容，图片/长文本不留在 DOM 里）。 */
export function closeAttachmentPreview() {
  previewToken += 1;
  previewPath = null;
  previewText = null;
  const panel = $("attach-preview");
  panel.hidden = true;
  $("attach-preview-body").textContent = "";
  $("attach-preview-title").textContent = "";
  syncPreviewActions(null, "", { canDownload: false });
}

/** 关掉全屏图片查看器。 */
export function closeImageViewer() {
  $("image-viewer").hidden = true;
  $("image-viewer-img").removeAttribute("src");
  $("image-viewer-download").hidden = true;
}

/**
 * 点图片卡：全屏查看器（缩略图之外的原图；`Esc` / × / 点背景关闭）。
 * 查看器左上角带「下载」入口：已上传路径走 `/v1/files?path=…&download=1`，
 * 输入区本地图片（`att.src` = data URL）直接存下这张缩略图（尚无服务端路径）。
 * 既没路径也没 `src`（老客户端 `📎 name`）⇒ 退回预览面板的「只有文件名」文案。
 */
export function openImageViewer(att) {
  bindUiOnce();
  const viewer = $("image-viewer");
  const img = $("image-viewer-img");
  const link = $("image-viewer-download");
  if (!att?.src && !att?.path) {
    void openAttachmentPreview(att);
    return;
  }
  img.src = att.src || fileUrl(att.path);
  img.alt = att.name;
  link.href = att.src || fileUrl(att.path, { download: true });
  link.setAttribute("download", att.name || basenameOf(att.path));
  link.hidden = false;
  viewer.hidden = false;
}

function noteEl(text, className = "attach-preview-note") {
  const p = document.createElement("p");
  p.className = className;
  p.textContent = text;
  return p;
}

/**
 * 403 响应读服务端 `error.code`（HEAD 没有 body：再发一次同源 GET 读 JSON；失败/无 code 返回空串）。
 * 只发生在前端已收到 403 时，不改变鉴权方式也不拼令牌进 URL。
 */
async function forbiddenErrorCode(url) {
  try {
    const res = await fetch(url, { credentials: "same-origin" });
    if (!res.ok) {
      const data = await res.json();
      const errCode = data?.error?.code;
      return typeof errCode === "string" ? errCode : "";
    }
  } catch {
    /* 老 mock / 网络错误：按空 code 回退 needToken */
  }
  return "";
}

function downloadLink(path, name) {
  const a = document.createElement("a");
  a.className = "attach-preview-download";
  a.href = fileUrl(path, { download: true });
  a.setAttribute("download", name || basenameOf(path));
  a.textContent = t("attachment.download");
  return a;
}

/**
 * 点非图片卡：右侧面板里预览。
 *  - 文本/代码且 ≤ `PREVIEW_TEXT_MAX_BYTES` ⇒ 纯文本（`textContent`，**不渲染 HTML**）；
 *  - 超限 / 二进制 ⇒ 「无法预览」+ 下载链接（`?download=1`）；
 *  - 401/403（cookie 读不到）⇒ 按服务端 `error.code` 区分文案：`session_files_require_token` /
 *    `session_files_disabled`（或 HEAD 无 body 的老 mock）写「需要运维授权」并给出主机
 *    `pi-hub web` 授权指引；`path_not_allowed`（受保护配置/凭据目录或越界）写受保护路径 + 授权指引。不静默失败。
 * 所有失败都在面板内表达，不往上抛（`window.__errs` 必须保持为空）。
 * @param {{name: string, path: string|null}} att
 */
export async function openAttachmentPreview(att) {
  bindUiOnce();
  const token = ++previewToken;
  const panel = $("attach-preview");
  const body = $("attach-preview-body");
  const title = $("attach-preview-title");
  const pathName = att.name || basenameOf(att.path) || t("attachment.defaultName");
  previewPath = att.path ?? null;
  previewText = null;
  title.textContent = pathName;
  title.title = att.path ?? att.name ?? "";
  body.textContent = "";
  panel.hidden = false;
  syncPreviewActions(previewPath, pathName);
  if (typeof panel.focus === "function") {
    try {
      panel.focus({ preventScroll: true });
    } catch {
      panel.focus();
    }
  }
  const stale = () => token !== previewToken || panel.hidden;
  if (!att.path) {
    body.append(noteEl(t("attachment.noPath")));
    return;
  }
  body.append(noteEl(t("common.reading")));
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
  if (stale()) return;
  body.textContent = "";
  if (status === 401 || status === 403) {
    // 服务端边界：operator（含本机回环默认）可读受控普通文件；非 operator cookie 只可用 `UPLOAD_DIR`
    // 与 handoff briefs 窄口；CONFIG_DIR 整棵 / AGENT_DIR 除 `state/**` 与根 `AGENTS.md` 外整棵恒受保护（src/files.mjs）。
    // 下载走同一条路由、同一道身份边界 ⇒ 401/403 不仅不能预览，**也下载不了**。
    // 文案按 error.code 分：`path_not_allowed` = 服务端敏感清单（重跑 `pi-hub web` 也没用，不给授权指引）；
    // 其余（`session_files_require_token` 等）才是「需要运维授权」并给 `pi-hub web` 指引。
    syncPreviewActions(previewPath, pathName, { canDownload: false });
    const code = status === 403 ? await forbiddenErrorCode(url) : "";
    if (stale()) return;
    body.append(noteEl(t(code === "path_not_allowed" ? "attachment.protectedPath" : "attachment.needToken")));
    return;
  }
  if (!ok) {
    body.append(noteEl(t("attachment.readFailedHttp", { status: status || t("attachment.networkError") })));
    return;
  }
  const kind = attachmentKind(att.path);
  if (kind !== "text" && kind !== "code") {
    body.append(noteEl(t("attachment.binary")));
    body.append(downloadLink(att.path, att.name));
    return;
  }
  if (size !== null && size > PREVIEW_TEXT_MAX_BYTES) {
    body.append(
      noteEl(
        t("attachment.tooLarge", { size: formatFileSize(size), limit: formatFileSize(PREVIEW_TEXT_MAX_BYTES) }),
      ),
    );
    body.append(downloadLink(att.path, att.name));
    return;
  }
  try {
    const res = await fetch(url, { credentials: "same-origin" });
    if (stale()) return;
    if (!res.ok) {
      body.append(noteEl(t("attachment.readFailedHttp", { status: res.status })));
      return;
    }
    const text = await res.text();
    if (stale()) return;
    previewText = text;
    const copyContent = $("attach-preview-copy-content");
    if (copyContent) {
      copyContent.hidden = false;
      copyContent.disabled = false;
      copyContent.textContent = t("attachment.copyContent");
    }
    const pre = document.createElement("pre");
    pre.className = "attach-preview-text";
    pre.textContent = text;
    body.append(pre);
  } catch {
    if (stale()) return;
    body.append(noteEl(t("attachment.readFailedNetwork")));
  }
}
