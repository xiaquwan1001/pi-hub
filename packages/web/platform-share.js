// web 端 L3 平台分享适配（client-audit 20261224 03-platform-adapt L-W5）：
// Web Share 能力探测与调用只在这里写一份；渲染层只问语义（能不能分享 / 分享文件）。
// 本轮 `share-card.js` 与 `actions.js`（会话导出分享）都走本模块，无渲染层直调 navigator.share。
"use strict";

/** 能否用系统分享文件：必须有 `navigator.canShare({ files })` 通过且 `navigator.share` 可用。 */
export function canShareFiles(files) {
  const list = Array.isArray(files) ? files : [];
  if (typeof navigator === "undefined") return false;
  if (typeof navigator.canShare !== "function" || typeof navigator.share !== "function") return false;
  try {
    return navigator.canShare({ files: list }) === true;
  } catch {
    return false;
  }
}

/** 调系统分享面板分享单个文件；调用方需先用 `canShareFiles([file])` 守卫。 */
export async function shareFile(file, title) {
  await navigator.share({ files: [file], ...(title ? { title } : {}) });
}
