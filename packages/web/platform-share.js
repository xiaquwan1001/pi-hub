// web 端 L3 平台分享适配（client-audit 20261224 03-platform-adapt L-W5；T7 切换前置补薄壳桥出口）：
// Web Share 能力探测与调用只在这里写一份；渲染层只问语义（能不能分享 / 分享文件 / 分享 markdown）。
// `share-card.js` 与 `actions.js`（会话导出分享）都走本模块，无渲染层直调 `navigator.share`。
//
// 双通道：薄壳 WebView（检测到 `PiHubNative`）没有 Web Share / 证书固定能力，分享走桥
// （`shareFile` / `shareMarkdown` / `shareText`，见 platform-shell.js）；普通浏览器保持 Web Share，
// 不支持时由调用方回退下载（行为与本轮之前一致）。本模块不 import i18n（i18n.js ← platform.js ⇒ 会成环），
// 失败只回 false/抛错，可见提示由调用方给。
"use strict";

import { shellHasMethod, shellShareFile, shellShareMarkdown, shellShareText } from "./platform-shell.js";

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
 * 返回是否真的交出去了：`false` = 薄壳桥拒绝（MIME 不在白名单/超限/落盘失败）或浏览器不可用。
 * 用户取消（AbortError）照旧抛出，调用方按既有口径忽略。
 */
export async function shareFile(file, title) {
  if (shellHasMethod("shareFile")) {
    const base64 = await blobToBase64(file);
    if (!base64) return false;
    return shellShareFile(file?.name ?? "", file?.type ?? "", base64);
  }
  await navigator.share({ files: [file], ...(title ? { title } : {}) });
  return true;
}

/** 纯文本系统分享（薄壳桥 `shareText`）；无返回能力的桥或空文本返回 false。 */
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
