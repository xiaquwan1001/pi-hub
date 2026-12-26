// web 端 L3 平台分享适配（client-audit 20261224 03-platform-adapt L-W5；T7 切换前置补薄壳桥出口）：
// Web Share 能力探测与调用只在这里写一份；渲染层只问语义（能不能分享 / 分享文件 / 分享 markdown）。
// `share-card.js` 与 `actions.js`（会话导出分享）都走本模块，无渲染层直调 `navigator.share`。
//
// 双通道：薄壳 WebView（检测到 `PiHubNative`）没有 Web Share / 证书固定能力，分享走桥
// （`shareFile` / `shareMarkdown` / `shareText`，见 platform-shell.js）；普通浏览器保持 Web Share，
// 不支持时由调用方回退下载（行为与本轮之前一致）。本模块不 import i18n（i18n.js ← platform.js ⇒ 会成环），
// 失败只回带 reason 的结果，可见提示由调用方给（`shareFailureKey` 给 i18n 键）。
"use strict";

import { shellHasMethod, shellShareFile, shellShareMarkdown, shellShareText } from "./platform-shell.js";

/** 单文件分享上限：与壳侧 `ShareOut.kt#MAX_SHARE_FILE_BYTES` 对齐（一致性由 test/web-shell-bridge.mjs 锚定）。 */
export const MAX_SHARE_FILE_BYTES = 8 * 1024 * 1024;

/** 分享桥允许的 MIME 白名单：与壳侧 `ShareOut.kt#ALLOWED_SHARE_MIMES` 对齐（同上测试锚定）。 */
export const ALLOWED_SHARE_MIMES = [
  "text/plain",
  "text/markdown",
  "text/html",
  "image/png",
  "image/jpeg",
  "image/webp",
  "application/pdf",
];

/** 归一 MIME（去 `;charset=…` 参数、trim、小写）；与壳侧 `normalizeShareMime` 同口径。 */
function normalizeShareMime(raw) {
  return String(raw ?? "").split(";")[0].trim().toLowerCase();
}

/** 薄壳桥是否提供 `shareFile`（“能不能把 blob 交给壳分享”，与 `canShareFiles` 的浏览器语义分开）。 */
export function hasShellShareFile() {
  return shellHasMethod("shareFile");
}

/** `shareFile` 失败 reason → i18n 键（本模块不 import i18n，调用方拿键查表）。 */
export function shareFailureKey(reason) {
  if (reason === "too_large") return "shell.shareTooLarge";
  if (reason === "unsupported_type") return "shell.shareUnsupportedType";
  return "shell.shareBridgeFailed";
}

/** 能否用系统分享文件：薄壳桥有 `shareFile` 时可为（单文件）；否则看 `navigator.canShare({ files })`。 */
export function canShareFiles(files) {
  const list = Array.isArray(files) ? files : [];
  if (list.length === 1 && shellHasMethod("shareFile")) return true;
  if (typeof navigator === "undefined") return false;
  if (typeof navigator.canShare !== "function" || typeof navigator.share !== "function") return false;
  try {
    return navigator.canShare({ files: list }) === true;
  } catch {
    return false;
  }
}

/** Blob/File → base64（无 data: 前缀）；读不出返回空串。 */
async function blobToBase64(blob) {
  try {
    if (!blob || typeof blob.arrayBuffer !== "function") return "";
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  } catch {
    return "";
  }
}

/**
 * 调系统分享面板分享单个文件；调用方需先用 `canShareFiles([file])` 守卫。
 * 返回 `{ ok: true }` 或 `{ ok: false, reason }`：
 *   - `too_large`（> MAX_SHARE_FILE_BYTES，先拦下不做 base64）/ `unsupported_type`（MIME 不在白名单）
 *     是桥分支的前置预检（E-T7-3：`canShareFiles` 语义仍只判“能否走桥”，预检放这里避免回退到
 *     薄壳会被 DownloadListener 拒掉的 blob: 下载）；
 *   - `read_failed`（blob 读不出）/ `bridge_rejected`（壳拒绝：落盘失败等）。
 * 用户取消（AbortError）照旧抛出，调用方按既有口径忽略。
 */
export async function shareFile(file, title) {
  if (shellHasMethod("shareFile")) {
    const mime = normalizeShareMime(file?.type ?? "");
    if (!ALLOWED_SHARE_MIMES.includes(mime)) return { ok: false, reason: "unsupported_type" };
    if (Number(file?.size ?? 0) > MAX_SHARE_FILE_BYTES) return { ok: false, reason: "too_large" };
    const base64 = await blobToBase64(file);
    if (!base64) return { ok: false, reason: "read_failed" };
    return shellShareFile(file?.name ?? "", mime, base64) ? { ok: true } : { ok: false, reason: "bridge_rejected" };
  }
  await navigator.share({ files: [file], ...(title ? { title } : {}) });
  return { ok: true };
}

/**
 * 纯文本系统分享（薄壳桥 `shareText`）；无返回能力的桥或空文本返回 false。
 * 暂无业务调用方：保留为 L3 出口映射（变桥面/加 UI 需另批，见 EVAL-2026-12-26 §E-T7-4），不新增 web 入口。
 */
export function shareText(text, title = "") {
  const body = String(text ?? "");
  if (!body.trim() || !shellHasMethod("shareText")) return false;
  return shellShareText(body, title);
}

/**
 * 分享 markdown 文件（薄壳桥 `shareMarkdown`：壳落盘 + FileProvider chooser）。
 * 返回 `null` = 没有桥（调用方走原下载路径）；`true`/`false` = 桥分享成功/失败。
 */
export function shareMarkdownText(filename, text) {
  if (!shellHasMethod("shareMarkdown")) return null;
  return shellShareMarkdown(filename, text);
}
