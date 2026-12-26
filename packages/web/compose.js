// 网页端的纯逻辑（无 DOM、无 localStorage、无网络）：node 直接单测，见 test/web-compose.mjs。
// app.js 只负责把 DOM 量出来的数喂进来、把键写进 localStorage；判定与拼键都留在这里。
"use strict";

/** 「贴底」阈值（px）：与安卓端 `offset < 32px` 同一量级。差半屏不算贴底，否则上滑也会被拽回来。 */
export const PIN_BOTTOM_THRESHOLD = 32;

/**
 * 是否「贴底」——只有它为真时，流式/新消息才允许自动滚到底。
 * `metrics` 可以是 `{scrollHeight, scrollTop, clientHeight}`，也可以直接传滚动容器元素（同名字段）。
 * 量不到（null / 字段缺失）按 0 算 ⇒ 贴底，等价于「没有视口就谈不上偏离」。
 * @param {{scrollHeight?: number, scrollTop?: number, clientHeight?: number}|null} metrics
 * @returns {boolean}
 */
export function isPinned(metrics) {
  const { scrollHeight = 0, scrollTop = 0, clientHeight = 0 } = metrics ?? {};
  return scrollHeight - scrollTop - clientHeight < PIN_BOTTOM_THRESHOLD;
}

/** 草稿在 localStorage 里的键前缀：一条会话/一个窗口一条记录。 */
export const DRAFT_STORAGE_PREFIX = "pihub.draft.";

/**
 * 草稿键：会话里＝会话 id；还没建会话的新开窗口＝`n:<cwd>`。
 * 所以同一 cwd 的新窗口共用一份草稿、不同 cwd 各自独立；cwd 为空（空项目/空会话）也有
 * `n:` 这一份兜底草稿，不会因为「还没工作区」就不留字。
 * @param {string|null|undefined} sessionId
 * @param {string|null|undefined} cwd
 * @returns {string}
 */
export function draftKeyOf(sessionId, cwd) {
  if (sessionId) return String(sessionId);
  return `n:${cwd ?? ""}`;
}

/** 草稿键 → localStorage 键（集中在这里，测试可以直接断言不会串键）。 */
export function draftStorageKey(key) {
  return `${DRAFT_STORAGE_PREFIX}${key}`;
}

/**
 * 给草稿键套上主机作用域（与安卓 `Drafts.kt#draftKeyForHost` 同形，纯函数供夹具覆盖）：
 * 已有 `s@`/`n@` 前缀或没有 hostId 时原样返回；`s:<id>`/`n:<dir>` → `s@<hostId>:<id>`/`n@<hostId>:<dir>`。
 * web 单源缺省 hostId="" ⇒ 现有 composer 键形一字不改。
 * @param {string} key
 * @param {string|null|undefined} hostId
 * @returns {string}
 */
export function draftKeyForHost(key, hostId) {
  const h = String(hostId ?? "").trim();
  const raw = String(key ?? "");
  if (!h) return raw;
  if (raw.startsWith("s:")) return `s@${h}:${raw.slice(2)}`;
  if (raw.startsWith("n:")) return `n@${h}:${raw.slice(2)}`;
  return raw;
}

/**
 * 内容编辑草稿（draftEdits 表）→ localStorage 键：`pihub.draftedit.<recordKey>`。
 * 独立键空间，绝不写进 composer 的 `pihub.draft.*`（免得 20 条编辑草稿挤掉 40 条 composer 草稿）。
 * @param {string} recordKey
 * @returns {string}
 */
export function draftEditStorageKey(recordKey) {
  return `pihub.draftedit.${recordKey}`;
}

/**
 * 新会话窗口草稿键（`n:<cwd>`）里携带的工作区路径；会话键/空 cwd 返回 ""。
 * 发送建会话以它为准（内存态，随标签页走）：`pihub.cwd` 只是 localStorage 里的「上次工作区」偏好，
 * 配额满写失败或多标签页互相覆盖时它仍是旧工作区，会让预览是 B 的新会话真发到 A。
 * @param {string|null|undefined} key
 * @returns {string}
 */
export function draftCwdOfKey(key) {
  const raw = String(key ?? "");
  return raw.startsWith("n:") ? raw.slice(2) : "";
}

/**
 * 输入缓冲区里的附件（ui-r19 R1）：与安卓 `Attachments.kt#attachmentsByKey` 同口径，
 * 键 = 草稿键（[draftKeyOf]）⇒ 每个会话/新窗口各自一份「图片 + 文件」，切走再切回还在。
 *
 * 只存内存（安卓也一样：附件不落盘），刷新页面即丢——附件是上传后的路径/压缩后的位图，
 * 不是需要长期保留的用户资产。
 *
 * 表用 `Map`：空视图不占键（与草稿 `setDraft("")` 删键同口径）。
 * @typedef {{images: Array<object>, docs: Array<object>}} DraftAttachments
 */
export const EMPTY_ATTACHMENTS = Object.freeze({ images: Object.freeze([]), docs: Object.freeze([]) });

/** 这份缓冲区是否有内容（没有就到不了「要保留」的地步，表里不留空键）。 */
export function hasAttachments(entry) {
  return Boolean(entry && ((entry.images?.length ?? 0) || (entry.docs?.length ?? 0)));
}

/** 读一个键的附件视图：没有就是空的（返回共享的不可变空表，调用方要改必须自己 copy）。 */
export function attachmentsFor(map, key) {
  const found = map instanceof Map ? map.get(key) : map?.[key];
  return found ?? EMPTY_ATTACHMENTS;
}

/** 写一个键的附件视图：空视图 = 删键；不改入参（返回新 Map）。 */
export function withAttachments(map, key, entry) {
  const out = new Map(map instanceof Map ? map : []);
  if (!key) return out;
  if (hasAttachments(entry)) out.set(key, { images: [...(entry.images ?? [])], docs: [...(entry.docs ?? [])] });
  else out.delete(key);
  return out;
}

/** 删一个键的附件（删会话 / 清空该会话输入区）；别的键原样保留。 */
export function dropAttachmentsKey(map, key) {
  const out = new Map(map instanceof Map ? map : []);
  out.delete(key);
  return out;
}
