// src/attachments.mjs —— user 消息附件投影（协议 additive `attachments[]` 的唯一真源）。
//
// 为什么要有它（attachment-cross-client-visibility-r1，RESEARCH §三 方案 A）：
//   1) 文档附件走 `[附件] <path>` 纯文本尾注，路径落在 `UPLOAD_DIR`，两端本来就能取；
//   2) 内联图片只以 base64 `content[].type="image"` 存在会话 jsonl 里，历史/SSE 投影只抽 text，
//      另一端永远看不到。这里把 image 块内容寻址落到 `UPLOAD_DIR`（`att-<sha256前16>.<ext>`），
//      再把「文档尾注 + 图片」合并成协议字段 `attachments[]`（`type/name/path/mimeType?`）。
// 口径：
//   - 不改 `text`（正文逐字不变），不重写 jsonl；不把 base64 回传客户端（输出白名单字段）；
//   - 落盘：目录 0700、文件 0600、临时文件 + rename、同内容复用（幂等）；
//   - 单张失败（非法 mime / 超 32MB / 写盘错误）只跳过该张，不 500、不改正文；
//   - 纯函数可注入 `uploadDir` / `materialize`，单测不碰真实 `UPLOAD_DIR`。
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { UPLOAD_DIR } from "./config.mjs";

/** 服务端回显里文档附件的尾注前缀（= web `attachments.js` / 安卓 `Api.kt` 同一口径）。 */
export const ATTACHMENT_PATH_PREFIX = "[附件]";
/** 老客户端的只带文件名尾注前缀（与 web `splitAttachments` / 安卓 `attachmentBodyKey` 同口径）。 */
const ATTACHMENT_THUMB_PREFIX = "📎";
/** 协议 `attachments[].type` 的两个取值（具名常量：避免被静态事件扫描误认成 SSE 事件字面量）。 */
export const ATTACHMENT_TYPE_IMAGE = "image";
export const ATTACHMENT_TYPE_DOC = "doc";
/** 单张内联图片的字节闸：与 `POST /v1/upload` 的 32MB 上限同口径。 */
export const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024;
/** mime → 扩展名（与 `attached-session.mjs` 的 MIME_EXT 同口径）。 */
export const MIME_EXT = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/bmp": ".bmp",
  "image/heic": ".heic",
  "image/avif": ".avif",
  "image/svg+xml": ".svg",
};
/** 图片扩展名（尾注路径按扩展名判 image，与 web `attachments.js` 的 IMAGE_EXT 一致）。 */
const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif", "svg", "heic"]);

function basenameOf(file) {
  const raw = String(file ?? "");
  const base = raw.split(/[\\/]/).filter(Boolean).pop();
  return base || raw;
}

function extOf(file) {
  const base = basenameOf(file);
  const at = base.lastIndexOf(".");
  return at > 0 ? base.slice(at + 1).toLowerCase() : "";
}

/** 路径是否图片（按扩展名判；用于 `[附件] path` 尾注的 type 分类）。 */
export function isImageAttachmentPath(file) {
  return IMAGE_EXT.has(extOf(file));
}

/**
 * 取 message 里的内联 image 块（`content[].type === "image"`）。
 * @param {any} message
 * @returns {any[]}
 */
export function imageBlocksOf(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  return content.filter((b) => b && typeof b === "object" && b.type === "image");
}

/**
 * 一张内联图片 `{data(base64), mimeType}` → `UPLOAD_DIR` 下的内容寻址路径。
 * 文件名 `att-<sha256前16>.<ext>`（同字节复用、幂等）；目录 0700、文件 0600、临时文件 + rename。
 * 非法输入（空 data / 非 `image/*` mime / 超大小闸 / 写盘失败）返回 `null`（调用方跳过该张）。
 * @param {{data?:string, mimeType?:string}} image
 * @param {{uploadDir?:string, maxBytes?:number}} [opts]
 * @returns {string|null}
 */
export function materializeImage(image, opts = {}) {
  const uploadDir = opts.uploadDir ?? UPLOAD_DIR;
  const maxBytes = opts.maxBytes ?? MAX_ATTACHMENT_BYTES;
  const data = typeof image?.data === "string" ? image.data : "";
  const mimeType = typeof image?.mimeType === "string" ? image.mimeType.trim().toLowerCase() : "";
  if (!data || !mimeType) return null;
  // 只接受的图片 mime（`attachments[].type` 才能诚实标 image）；未知/非图片 mime 跳过。
  if (!mimeType.startsWith("image/")) return null;
  const buf = Buffer.from(data, "base64");
  if (!buf.length || buf.length > maxBytes) return null;
  const hash = createHash("sha256").update(buf).digest("hex").slice(0, 16);
  const name = `att-${hash}${MIME_EXT[mimeType] ?? ".bin"}`;
  const file = path.join(uploadDir, name);
  try {
    fs.mkdirSync(uploadDir, { recursive: true, mode: 0o700 });
    if (fs.existsSync(file)) return file;
    const tmp = path.join(uploadDir, `.${name}.tmp-${process.pid}-${randomBytes(3).toString("hex")}`);
    fs.writeFileSync(tmp, buf, { mode: 0o600 });
    try {
      fs.renameSync(tmp, file);
    } catch {
      // 并发写同一内容：rename 失败时若目标已存在则复用，否则放弃该张。
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* ignore */
      }
      if (!fs.existsSync(file)) return null;
    }
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* ignore */
    }
    return file;
  } catch {
    return null;
  }
}

/** message 的正文（与 `messagesFromRecords` / `extractText` 同口径：text 块按 `\n` 拼接）。 */
function textOfMessage(message) {
  if (Array.isArray(message?.content)) {
    return message.content
      .filter((b) => b?.type === "text" && b.text)
      .map((b) => b.text)
      .join("\n");
  }
  if (typeof message?.content === "string") return message.content;
  return typeof message?.text === "string" ? message.text : "";
}

/**
 * 正文尾部的 `[附件] <path>` 尾注路径（只剥**尾部连续**尾注行，与 web `splitAttachments` /
 * 安卓 `attachmentBodyKey` 同一口径：正文中间的同样文案不动；尾注前的拼接空行一起跳过）。
 * @param {string} text
 * @returns {string[]}
 */
export function tailAttachmentPaths(text) {
  const lines = String(text ?? "").split("\n");
  const paths = [];
  let end = lines.length;
  let stripped = false;
  while (end > 0) {
    const line = lines[end - 1].trim();
    if (line === ATTACHMENT_PATH_PREFIX || line.startsWith(`${ATTACHMENT_PATH_PREFIX} `)) {
      const p = line.slice(ATTACHMENT_PATH_PREFIX.length).trim();
      if (p) paths.unshift(p);
      end -= 1;
      stripped = true;
      continue;
    }
    if (stripped && line === "") {
      end -= 1;
      continue;
    }
    break;
  }
  return paths;
}

/**
 * 删除一批上传目录内的附件文件（只删 UPLOAD_DIR 子树内普通文件/符号链接，目录外路径忽略）。
 * 供队列撤回/编辑清理使用；调用方负责先排除仍被其它队列项引用的路径。
 * @param {string[]} paths
 * @param {string} [uploadDir]
 * @returns {number} 实际删除数量
 */
export function removeUploadFiles(paths, uploadDir = UPLOAD_DIR) {
  const root = path.resolve(uploadDir);
  let removed = 0;
  for (const p of paths ?? []) {
    if (typeof p !== "string" || !p) continue;
    const resolved = path.resolve(p);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) continue;
    try {
      const st = fs.lstatSync(resolved);
      if (!st.isFile() && !st.isSymbolicLink()) continue;
      fs.unlinkSync(resolved);
      removed++;
    } catch {
      /* 不存在/已删/无权限均忽略 */
    }
  }
  return removed;
}

/**
 * 正文去掉**尾部**附件尾注行（`[附件] <path>` / `📎 <name>` 及其前空行）后的文本。
 * 只剥尾部连续尾注行，正文中间同样文案不动。搜索匹配用：尾注路径是 hub 落盘的
 * `UPLOAD_DIR` 元数据（如 `~/.cache/pi-hub/uploads/...`），不是用户聊过的内容，不能当搜索命中。
 * @param {string} text
 * @returns {string}
 */
export function stripAttachmentTail(text) {
  const lines = String(text ?? "").split("\n");
  let end = lines.length;
  let stripped = false;
  while (end > 0) {
    const line = lines[end - 1].trim();
    const isAttachment =
      line === ATTACHMENT_PATH_PREFIX ||
      line.startsWith(`${ATTACHMENT_PATH_PREFIX} `) ||
      line === ATTACHMENT_THUMB_PREFIX ||
      line.startsWith(`${ATTACHMENT_THUMB_PREFIX} `);
    if (isAttachment) {
      end -= 1;
      stripped = true;
      continue;
    }
    if (stripped && line === "") {
      end -= 1;
      continue;
    }
    break;
  }
  return lines.slice(0, end).join("\n");
}

/**
 * 一条消息 → 协议 `attachments[]`（只对 `role === "user"` 产出；其他角色返回空数组）。
 * 合并：(a) 正文尾注 `[附件] path`（图片扩展名 → type=image，否则 doc）
 *       (b) 内联 image 块经 materializer 落盘 → type=image（带 mimeType）；
 * 按 path 去重；输出只含白名单字段（不含 data/base64）；单张失败只跳过该张。
 * @param {any} message
 * @param {{uploadDir?:string, maxBytes?:number, materialize?:(image:any, opts:any)=>string|null|null}} [opts]
 * @returns {Array<{type:("image"|"doc"), name:string, path:string, mimeType?:string}>}
 */
export function attachmentsOf(message, opts = {}) {
  if (!message || message.role !== "user") return [];
  const uploadDir = opts.uploadDir ?? UPLOAD_DIR;
  const maxBytes = opts.maxBytes ?? MAX_ATTACHMENT_BYTES;
  const materialize =
    opts.materialize === undefined
      ? (image) => materializeImage(image, { uploadDir, maxBytes })
      : opts.materialize;
  const out = [];
  const seen = new Set();
  const add = (att) => {
    if (!att || typeof att.path !== "string" || !att.path) return;
    if (seen.has(att.path)) return;
    seen.add(att.path);
    out.push(att);
  };
  for (const p of tailAttachmentPaths(textOfMessage(message))) {
    add({ type: isImageAttachmentPath(p) ? ATTACHMENT_TYPE_IMAGE : ATTACHMENT_TYPE_DOC, name: basenameOf(p) || p, path: p });
  }
  for (const block of imageBlocksOf(message)) {
    let file = null;
    try {
      file = typeof materialize === "function" ? materialize(block, { uploadDir, maxBytes }) : null;
    } catch {
      file = null;
    }
    if (typeof file !== "string" || !file) continue;
    const mimeType = typeof block?.mimeType === "string" ? block.mimeType.trim().toLowerCase() : "";
    const att = { type: ATTACHMENT_TYPE_IMAGE, name: basenameOf(file) || file, path: file };
    if (/^image\/[\w.+-]+$/.test(mimeType)) att.mimeType = mimeType;
    add(att);
  }
  return out;
}
