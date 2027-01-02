// 「回滚编辑」的行内编辑态纯判据（dispatch-r12 §1.2e，取代旧 pending + #rewind-chip + 底部草稿回填）。
//
// 用户诉求（2026-12-16 23:00 截图）：用户消息旁 ✎（title「修改」）与回答尾部「回滚」/「撤回本轮」统一进入
// **行内编辑**——点后原地把该条用户气泡变成编辑框（预填原文），点「发送」才同会话 `/tree <entryId>` 回滚并
// 发送编辑后的文本；底部 composer 不再被回填（不再依赖 `#rewind-chip`），普通发送/草稿不受影响。
//
// 这一层是叶子：只放纯函数与文案（`test/web-rewind.mjs` 可直接 node 单测）；DOM 与网络在 `inline-edit.js`。
"use strict";

import { onLocaleChange, t } from "./i18n.js";
import { mailboxRelayBody } from "./echo.js";

/**
 * 流式 abort 失败/等待超时的降级提示文案（D1 后正常路径会先 abort→等 settled→再 /tree，不再直接拒绝；
 * 仅 abort 没成功或等不到非流式时提示这句；web-ui / web-rewind 仍钉着这句）。
 * 导出的 `let` 是活绑定：语言切换时由 `onLocaleChange` 刷新（引用方读到当前 locale）。
 */
export let REWIND_BUSY_HINT = t("inline.busyHint");
onLocaleChange(() => {
  REWIND_BUSY_HINT = t("inline.busyHint");
});

/**
 * 在渲染项里按 `entryId` 找回那条 user 提问（发送时回滚的锚点来源）。
 * @param {any[]} items
 * @param {string|null} entryId
 * @returns {any|null}
 */
export function resolveRewindItem(items, entryId) {
  const anchor = String(entryId ?? "");
  if (!anchor || !Array.isArray(items)) return null;
  for (const item of items) {
    if (item?.role === "user" && item.entryId === anchor) return item;
  }
  return null;
}

/**
 * 点 ✎ / 回滚时该干什么（纯函数，无副作用）：
 * - 没有当前会话 ⇒ drop/no_session；
 * - 不是带 entryId 的 user 提问 ⇒ drop/no_entry（老会话/系统消息不可精确定位）；
 * - 同一条已在编辑 ⇒ cancel（再点一次收起，恢复原气泡）；
 * - 否则 start（原地进编辑框）；流式中额外标 `needsAbort:true`（调用方先 POST abort → 等 settled → 再继续，
 *   D1 对齐 pi 原版，不再用 busy 提示拒绝）；attach 且 relay rewind 可用时不标 `needsAbort`：
 *   `/tree` 由 owner handler 自己 abort+waitIdle，客户端不得先打会 409 的 `/abort`。
 * @param {{item?: any, sessionId?: string|null, streaming?: boolean, editingEntryId?: string|null, attachRewind?: boolean}} input
 * @returns {{action: "start"|"cancel"|"drop", entryId: string|null, item: any, reason?: string, needsAbort?: boolean}}
 */
export function planInlineEdit(input = {}) {
  const { item = null, sessionId = null, streaming = false, editingEntryId = null, attachRewind = false } = input ?? {};
  const anchor = String(item?.entryId ?? "");
  if (!sessionId) return { action: "drop", entryId: anchor || null, item, reason: "no_session" };
  if (!item || item.role !== "user" || !anchor) return { action: "drop", entryId: anchor || null, item, reason: "no_entry" };
  if (editingEntryId && editingEntryId === anchor) return { action: "cancel", entryId: anchor, item };
  return streaming && !attachRewind
    ? { action: "start", entryId: anchor, item, needsAbort: true }
    : { action: "start", entryId: anchor, item };
}

/**
 * 把 live 用户项（本机乐观气泡 / SSE 追加）与服务端历史里的 user 消息配回 entryId。
 * 为什么需要（2026-12-19 N1）：实时 `user_message` 帧的契约字段只有 text/ts/source —— 不带 entryId，
 * 于是「发出去立刻 abort」后的用户气泡没有回滚锚点，✎/撤回本轮必报 no_entry，只能刷新页面重拉
 * `/history`（那里的 user 消息才带 rec.id）。这里按「从后往前 + 同文本」把历史里尚未被占用的
 * entryId 配回 `item.live === true` 的无 id user 项（纯函数，不碰网络/DOM）。
 * - 已有 entryId 的项/历史消息不参与（不覆盖既有锚点）；
 * - 非 live 项（历史加载来的老会话）不补 —— 缺 id 是会话文件本身没有，不伪造；
 * - 同文本多条按「新配新」倒序消费，相对顺序不乱。
 * @param {Array<any>} items 渲染项（`state.items`）
 * @param {Array<any>} historyMessages `/history` 的 messages
 * @returns {Array<{item: any, entryId: string}>}
 */
export function planLiveEntryIds(items, historyMessages) {
  const list = Array.isArray(items) ? items : [];
  const history = Array.isArray(historyMessages) ? historyMessages : [];
  const used = new Set();
  for (const item of list) {
    const id = String(item?.entryId ?? "");
    if (id) used.add(id);
  }
  const matches = [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const item = list[i];
    if (!item || item.role !== "user" || item.live !== true) continue;
    if (String(item.entryId ?? "")) continue;
    const text = String(item.text ?? "").trim();
    for (let j = history.length - 1; j >= 0; j -= 1) {
      const msg = history[j];
      if (!msg || msg.role !== "user") continue;
      const id = String(msg.entryId ?? "");
      if (!id || used.has(id)) continue;
      const msgText = String(msg.text ?? "").trim();
      if (msgText !== text && mailboxRelayBody(msgText) !== text) continue;
      used.add(id);
      matches.push({ item, entryId: id });
      break;
    }
  }
  return matches;
}

/**
 * 行内编辑点「发送」时该走哪条路（纯函数，无副作用）：
 * - 没有会话 / 编辑态不属于当前会话 ⇒ stale（不跨会话回滚）；
 * - 没有 entryId ⇒ no_entry；
 * - 文本为空且没有附件 ⇒ empty（不发送）；
 * - 否则 rewindThenSend（先同会话 `/tree <entryId>`，再在原会话发编辑后文本）；流式中额外标
 *   `needsAbort:true`（D1：先 POST abort → 等 settled/非 streaming → 立即 `/tree`）；attach 且
 *   relay rewind 可用时不标 `needsAbort`（owner handler 负责 abort+waitIdle，直接 `/tree`）。
 * @param {{edit?: object|null, sessionId?: string|null, streaming?: boolean, text?: string, hasAttachments?: boolean, attachRewind?: boolean}} input
 * @returns {{action: "rewindThenSend"|"stale"|"no_entry"|"empty", entryId: string|null, needsAbort?: boolean}}
 */
export function planInlineSubmit(input = {}) {
  const { edit = null, sessionId = null, streaming = false, text = "", hasAttachments = false, attachRewind = false } = input ?? {};
  const anchor = String(edit?.entryId ?? "");
  if (!sessionId || !edit || (edit.sessionId && edit.sessionId !== sessionId)) {
    return { action: "stale", entryId: anchor || null };
  }
  if (!anchor) return { action: "no_entry", entryId: null };
  if (!String(text ?? "").trim() && !hasAttachments) return { action: "empty", entryId: anchor };
  return streaming && !attachRewind
    ? { action: "rewindThenSend", entryId: anchor, needsAbort: true }
    : { action: "rewindThenSend", entryId: anchor };
}
