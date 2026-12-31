// 「回退到此处」（mobile-menu-r1）二次确认：消息右键/长按菜单点击后走统一 confirmDialog，
// 确认才调 `actions.js#rewindSessionAt`（`POST /command {text:"/tree <entryId>"}`，不 /fork）。
// 「会话树」在面板内展示预览和确认键；与直达确认共用同一条提交路径。
// 纯判据（landing before/at、streaming/readOnly/缺 entryId 拦截）仍走 `rewind-points.js`，
// 本模块只做确认框与网络接线（可 node/假 DOM 单测）。
// 保留 `session-entries.js` 纯契约模块（跨端夹具 entries-delete 仍消费）于 import 图内，无 UI 弹层。
"use strict";

import "./session-entries.js";
import { state } from "./state.js";
import { t } from "./i18n.js";
import { toast } from "./net.js";
import { confirmDialog } from "./confirm-dialog.js";
import { REWIND_LANDING, rewindConfirmPlan, rewindLandingOfKind } from "./rewind-points.js";
import { REWIND_BUSY_HINT } from "./rewind-pending.js";
import { abortRunAndWait, lastRewindOutcome, rewindSessionAt } from "./actions.js";
import { listDraftEdits } from "./draft-edits.js";
import { startRewindEdit } from "./inline-edit.js";

// 只读预拦只看「桌面 owner attach」；idle/viewer 允许发 /tree（服务端 spawn/接管）。
const isReadOnly = () => state.attachReadOnly === true;

/**
 * 直达「回退到此处」（长按/右键菜单）：不拉全量 entries；判据通过后弹 confirmDialog 二次确认，
 * 确认才发 `/tree <entryId>`（不进入行内编辑、不自动发送）。流式中与 pi TUI 等价：确认后先
 * abort + 等 settled 再 /tree（attach relay rewind 可用时跳过前置 abort，owner handler 自己 abort+waitIdle）；
 * abort 失败/等待超时给 busy hint 不谎报成功。
 * @param {string} entryId
 * @param {{itemKind?:string|null, landing?:string|null, warning?:string|null}} [opts]
 * @returns {{action:"disabled"|"confirm", message?:string, needsAbort?:boolean}}
 */
export function confirmRewindEntry(entryId, { itemKind = null, landing = null, warning = null } = {}) {
  const anchor = String(entryId ?? "").trim();
  // 落点语义 1:1 对照 pi resolveTreeNavigationTarget：user/系统通知/custom_message ⇒ before；其余 ⇒ at。
  const resolvedLanding = landing === REWIND_LANDING.BEFORE || landing === REWIND_LANDING.AT ? landing : rewindLandingOfKind(itemKind);
  const plan = rewindConfirmPlan({
    streaming: state.streaming === true,
    readOnly: isReadOnly(),
    hasEntry: Boolean(anchor),
    landing: resolvedLanding,
    warning,
    kind: itemKind,
    attachRewind: state.attachRewind === true,
  });
  if (plan.action !== "confirm") {
    const message = t(plan.messageKey);
    toast(message);
    return { action: plan.action, message };
  }
  const warn = plan.warn === true;
  const body = warn
    ? t("rewind.confirmWarnBody", { warning: t("rewind.pickerWarnDangling") })
    : t("rewind.confirmBody");
  const sessionId = state.sessionId;
  confirmDialog({
    message: `${t("rewind.confirmTitle")}\n\n${body}`,
    confirmLabel: t("rewind.confirmOk"),
    cancelLabel: t("rewind.confirmCancel"),
  }).then(async (ok) => {
    if (!ok) return;
    const outcome = await commitRewind(sessionId, anchor);
    if (!outcome || outcome.refreshFailed) return;
    toast(outcome?.unchanged === true ? t("rewind.alreadyAt") : t("rewind.done"));
  });
  return plan.needsAbort === true ? { action: "confirm", needsAbort: true } : { action: "confirm" };
}

/** 仅供明确确认后的操作。等待停止期间关闭面板或切会话，不再换叶。 */
const submitting = new Set();
export async function commitRewind(sessionId, anchor, { stillOpen = () => true, fillEditor = true } = {}) {
  const allowed = () => sessionId && state.sessionId === sessionId && !isReadOnly() && stillOpen();
  if (submitting.has(sessionId) || !allowed()) return;
  submitting.add(sessionId);
  try {
    if (state.streaming === true && state.attachRewind !== true) {
      const idle = await abortRunAndWait({ id: sessionId });
      if (!idle) { toast(REWIND_BUSY_HINT); return; }
    }
    if (!allowed()) return;
    const id = await rewindSessionAt({ id: sessionId, entryId: anchor, fillEditor, canSubmit: allowed });
    if (id) return lastRewindOutcome();
  } finally {
    submitting.delete(sessionId);
  }
}

/**
 * 恢复未完成的 rewind-edit 草稿列表（mobile-menu-r1 起无独立点位选择器，列表由调用方按需消费；
 * 原「回退到任意点位」面板中的草稿恢复入口退化为纯查询/接回两个薄函数）。
 * @param {string} [sessionId]
 * @returns {Array<{recordKey:string, entryId:string, text:string}>}
 */
export function listRewindEditDrafts(sessionId = state.sessionId) {
  return listDraftEdits(sessionId, "rewind-edit").map(({ recordKey, record }) => ({
    recordKey,
    entryId: String(record?.targetId ?? ""),
    text: String(record?.text ?? ""),
  }));
}

/** 接回某条消息的 rewind-edit 草稿（进入行内编辑，recordKey kind=rewind-edit）。 */
export function resumeRewindEditDraft(item) {
  return startRewindEdit(item);
}
