// 附件卡片点击去向的唯一判据（platform-intent-r1 B-5，纯函数）：与安卓
// `Attachments.kt#attachmentTapAction` 同一张真值表（图片 / hub 路径 / 本地 uri / 失效四态）。
// 为什么单独一个模型层叶子：`attachments.js` 是 DOM 渲染层（A6 要求模型层 DOM-free），
// 渲染层只按这里的返回值分派查看器 / 预览面板，不各写一份分支。
"use strict";

import { SHARED } from "./protocol.generated.js";

/** 点击去向动作枚举（值即返回值；字符串常量便于单测与跨端对账）。 */
export const ATTACHMENT_TAP_ACTIONS = Object.freeze({
  /** 图片且有可看的源（本地 data URL 或 hub 路径）⇒ 全屏图片查看器。 */
  PREVIEW_IMAGE: "preview-image",
  /** 有 hub 路径的非图文档 ⇒ 右侧预览面板（面板内给下载入口）。 */
  PREVIEW_PANEL: "preview-panel",
  /** 只有本地 src（输入区新选图片的 data URL，尚无 hub 路径）⇒ 全屏图片查看器。 */
  OPEN_LOCAL: "open-local",
  /** 既无 hub 路径也无本地 src（老客户端只有文件名的失效附件）⇒ 预览面板给明确提示，绝不无反应。 */
  EXPIRED: "expired",
});

/**
 * @param {{isImage?: boolean, src?: string|null, path?: string|null}} att
 * @returns {"preview-image"|"preview-panel"|"open-local"|"expired"}
 */
export function attachmentTapAction(att) {
  const isImage = Boolean(att?.isImage);
  const src = String(att?.src ?? "").trim();
  const path = String(att?.path ?? "").trim();
  if (isImage && (src || path)) return ATTACHMENT_TAP_ACTIONS.PREVIEW_IMAGE;
  if (path) return ATTACHMENT_TAP_ACTIONS.PREVIEW_PANEL;
  if (src) return ATTACHMENT_TAP_ACTIONS.OPEN_LOCAL;
  return ATTACHMENT_TAP_ACTIONS.EXPIRED;
}

// ---------- 附件配额预检（B-31 / R2-34，web 补；与安卓 Attachments.kt 同参同键）----------

/** 一次最多 5 个附件、其中图片最多 4 张、文档单文件 ≤32 MB（同安卓 MAX_*；单一真源 SHARED.attachments）。 */
export const MAX_ATTACHMENTS = SHARED.attachments.max;
export const MAX_IMAGE_ATTACHMENTS = SHARED.attachments.maxImages;
export const MAX_ATTACHMENT_BYTES = SHARED.attachments.maxBytes;

/**
 * 单条附件配额判定（纯函数，返回拒绝文案键；`null` = 可以收）：与安卓 `attachmentReject` 同参同序
 * （先图片数、再文档体积、最后总件数）。边界 `size === 32*1024*1024` 放行；第 5 件拒。
 * @param {number} imageCount 现有图片数
 * @param {number} totalCount 现有总件数
 * @param {boolean} isImage 本条是否图片
 * @param {number} size 本条字节数
 * @returns {"attach.reject.imageLimit"|"attach.reject.fileTooLarge"|"attach.reject.totalLimit"|null}
 */
export function attachmentQuota(imageCount, totalCount, isImage, size) {
  const images = Number(imageCount) || 0;
  const total = Number(totalCount) || 0;
  const bytes = Number(size) || 0;
  if (isImage === true && images >= MAX_IMAGE_ATTACHMENTS) return "attach.reject.imageLimit";
  if (isImage !== true && bytes > MAX_ATTACHMENT_BYTES) return "attach.reject.fileTooLarge";
  if (total >= MAX_ATTACHMENTS) return "attach.reject.totalLimit";
  return null;
}

// ---------- 附件多选入列计划（B-36；与安卓 AttachmentIntent.kt 同名同参同返回）----------

/**
 * 批量附件入列计划（B-36 冻结契约，纯函数）：按选择顺序对每个候选跑 B-31 `attachmentQuota`，
 * 被拒项只跳过自身并记录首个拒绝 key（i18n key，不本地化、不中断批次），接受项按序推进计数。
 * 分类由入口决定（图片入口 isImage=true / 文档入口 false），不按扩展名猜；不自动去重/不覆盖。
 * @param {number} existingImageCount 现有图片数
 * @param {number} existingTotalCount 现有总件数
 * @param {Array<{isImage?: boolean, size?: number, name?: string}>} candidates 候选文件（选择顺序）
 * @returns {{accepted: number[], rejected: Array<{index: number, key: string}>, error: string|null}}
 */
export function planAttachmentAdds(existingImageCount, existingTotalCount, candidates) {
  let imageCount = Number(existingImageCount) || 0;
  let totalCount = Number(existingTotalCount) || 0;
  const list = Array.isArray(candidates) ? candidates : [];
  const accepted = [];
  const rejected = [];
  for (let index = 0; index < list.length; index += 1) {
    const candidate = list[index] ?? {};
    const isImage = candidate.isImage === true;
    const key = attachmentQuota(imageCount, totalCount, isImage, candidate?.size);
    if (key) {
      rejected.push({ index, key });
      continue;
    }
    accepted.push(index);
    totalCount += 1;
    if (isImage) imageCount += 1;
  }
  return { accepted, rejected, error: rejected.length ? rejected[0].key : null };
}
