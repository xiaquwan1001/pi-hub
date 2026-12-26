// 附件入口的纯逻辑（DOM-free）：拖拽分拣（图片 / 文档 / 目录 / 忽略）与批量选择的结果汇总。
// 为什么单独一个叶子模块：`drop-zone.js`（DOM 接线）与 `composer.js` 都需要「选择顺序 / 部分失败不吞其余 /
// 配额预检」同一套判据；放纯函数里 node 可直接 import 单测，也便于后续跨端「附件多选意图」对齐。
// 配额口径只调用 `model-attachments.js#attachmentQuota`（与安卓同参同序），这里不另写一份配额数。
import { attachmentQuota } from "./model-attachments.js";
// B-36 批量入列计划唯一纯函数（同一模块再 import；保留上一行兼容既有接线断言）
import { planAttachmentAdds } from "./model-attachments.js";

/** 图片扩展名兜底（与 `attachments.js#IMAGE_EXT` 同表；MIME 为空/被浏览器抹掉时按文件名判图）。 */
export const IMAGE_FILE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif", "svg"]);

/** 文件名末段扩展名（小写、不含点）；没有扩展名返回空串。 */
function extOfName(name) {
  const base = String(name ?? "").split(/[\\/]/).pop() ?? "";
  const at = base.lastIndexOf(".");
  return at > 0 ? base.slice(at + 1).toLowerCase() : "";
}

/**
 * 一个拖入/选择的文件算不算图片：优先 MIME `image/*`，其次看文件名扩展名。
 * @param {{type?: string, name?: string}} file
 */
export function isImageFile(file) {
  const type = String(file?.type ?? "").toLowerCase();
  if (type.startsWith("image/")) return true;
  return IMAGE_FILE_EXTS.has(extOfName(file?.name));
}

/**
 * FileList / 数组 / null → 新的数组（保持原有选择顺序，过滤 null/非对象）。
 * 为什么不直接迭代 FileList：`input.value = ""` 之后 FileList 会立刻清空，必须先把文件抄成数组。
 * @param {Iterable<any>|ArrayLike<any>|null|undefined} input
 * @returns {Array<any>}
 */
export function normalizeFileList(input) {
  if (!input || typeof input === "string") return [];
  const out = [];
  if (typeof input[Symbol.iterator] === "function") {
    for (const item of input) if (item && typeof item === "object") out.push(item);
    return out;
  }
  if (typeof input.length === "number") {
    for (let i = 0; i < input.length; i += 1) if (input[i] && typeof input[i] === "object") out.push(input[i]);
  }
  return out;
}

/**
 * 拖拽条目描述 → 收编计划（保持各自桶内的拖入顺序）：
 * - `entries[]` 每项是 `{ kind?: "file"|"directory"|"unknown", file? }`（DOM 层从 DataTransfer 现读出来）；
 * - 目录进 `dirCount`（忽略并提示），无文件对象进 `ignoredCount`；
 * - 有文件的按图片/文档分桶（图片走既有 addImages，其余走 addDoc 批量）。
 * @param {Array<{kind?: string, file?: any}|null|undefined>|null|undefined} entries
 * @returns {{images: Array<any>, docs: Array<any>, dirCount: number, ignoredCount: number}}
 */
export function planDroppedEntries(entries) {
  const images = [];
  const docs = [];
  let dirCount = 0;
  let ignoredCount = 0;
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry) {
      ignoredCount += 1;
      continue;
    }
    if (entry.kind === "directory" || entry.isDirectory === true) {
      dirCount += 1;
      continue;
    }
    const file = entry.file ?? null;
    if (!file || typeof file !== "object") {
      ignoredCount += 1;
      continue;
    }
    if (isImageFile(file)) images.push(file);
    else docs.push(file);
  }
  return { images, docs, dirCount, ignoredCount };
}

/**
 * 多选/拖拽批次的配额预演（乐观口径：未拒的每件都假设上传/压缩成功），按**选择顺序**逐件给出拒绝键。
 * 这是纯判据：真正入队时 `addDoc` 仍按当时 `state.images/docs` 现算（上传失败不占额度），
 * 这里给单测与后续跨端「多选意图」一份同口径的可对照结果。
 * @param {Iterable<any>|ArrayLike<any>|null|undefined} files
 * @param {{imageCount?: number, totalCount?: number}} [counts]
 * @returns {Array<{name: string, isImage: boolean, reject: string|null}>}
 */
export function planAttachmentBatch(files, counts = {}) {
  const list = normalizeFileList(files);
  const candidates = list.map((file) => ({
    isImage: isImageFile(file),
    size: file?.size,
    name: String(file?.name ?? ""),
  }));
  // 唯一判据走 B-36 planAttachmentAdds（不在这里另写一份配额/顺序逻辑）
  const plan = planAttachmentAdds(Number(counts.imageCount) || 0, Number(counts.totalCount) || 0, candidates);
  const rejectedByIndex = new Map(plan.rejected.map((item) => [item.index, item.key]));
  return candidates.map((candidate, index) => ({
    name: candidate.name,
    isImage: candidate.isImage,
    reject: rejectedByIndex.get(index) ?? null,
  }));
}

/**
 * 批量收编结果汇总（部分失败不吞其余）：`addDoc` 每件返回 `{ ok, name, reason?, message? }`。
 * @param {Array<{ok?: boolean, name?: string, reason?: string, message?: string}|null|undefined>|null|undefined} outcomes
 * @returns {{total: number, added: number, failed: number, first: object|null, more: number}}
 */
export function summarizeAttachmentBatch(outcomes) {
  const list = (Array.isArray(outcomes) ? outcomes : []).filter((item) => item && typeof item === "object");
  const failures = list.filter((item) => item.ok !== true);
  const first = failures.length ? failures[0] : null;
  return {
    total: list.length,
    added: list.length - failures.length,
    failed: failures.length,
    first,
    more: Math.max(0, failures.length - 1),
  };
}

/**
 * 汇总失败提示：第一条失败用既有键逐字（`attach.reject.*` / `composer.uploadFailed`），
 * 还有更多失败时追加「另有 N 个文件未添加」，只弹一条 toast（toast 单实例会被后一条覆盖）。
 * @param {{first: {name?: string, reason?: string, message?: string}|null, more?: number}} summary
 * @param {(key: string, params?: Record<string, any>) => string} translate
 * @returns {string} 空串 = 没有失败
 */
export function attachmentFailureMessage(summary, translate) {
  const first = summary?.first;
  if (!first || !first.reason) return "";
  const params = first.message !== undefined && first.message !== null
    ? { name: first.name ?? "", message: first.message }
    : { name: first.name ?? "" };
  const head = translate(first.reason, params);
  const more = Number(summary?.more) || 0;
  return more > 0 ? `${head} · ${translate("composer.batchMoreFailed", { count: more })}` : head;
}
