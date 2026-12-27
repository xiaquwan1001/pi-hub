// 过程块 / 系统通知的「回到此处」入口纯判据（user-todo-20261221-r3，DOM-free）。
// 落点语义 1:1 对齐 pi 原生 `resolveTreeNavigationTarget`（server `treeLandingOf`）：
//   user / 系统通知（【pi:…】注入 user）/ custom_message ⇒ before（leaf=parentId）；
//   assistant / 中断（stopReason=aborted）/ toolResult ⇒ at（leaf=entry.id）。
// 思考块 / 工具调用卡在会话树里没有独立 entry：entryId 取所属 assistant message 的 entryId
// （messages.js#patchBlock 写到块元素 dataset.rewindOwner；跨 message 过程组搬运后仍指向原属消息）。
// 缺 entryId（旧会话 / 流式未落盘）如实返回 null，由 rewindConfirmPlan 给 rewind.confirmNoEntry，不编造。
"use strict";

import { REWIND_KINDS, REWIND_LANDING, isInjectedSystemText, rewindConfirmPlan, rewindLandingOfKind } from "./rewind-points.js";

/** 过程块种类（与 messages.js / model-blocks.js 的 block.kind 同值）。 */
export const REWIND_BLOCK_KINDS = Object.freeze({ THINKING: "thinking", TOOL_CALL: "toolCall" });

/**
 * 渲染项 → 可回退目标 `{entryId, kind, landing}`；不认识的项返回 null。
 * 缺 entryId 时 `entryId:null`（不伪造锚点）。
 * @param {any} item
 */
export function rewindTargetOfItem(item) {
  if (!item || typeof item !== "object") return null;
  const entryId = String(item.entryId ?? "").trim() || null;
  if (item.role === "user" || item.role === "custom") {
    const kind =
      item.messageType === "custom_message" || item.role === "custom"
        ? REWIND_KINDS.CUSTOM_MESSAGE
        : isInjectedSystemText(item.text)
          ? REWIND_KINDS.SYSTEM
          : REWIND_KINDS.USER;
    return { entryId, kind, landing: rewindLandingOfKind(kind) };
  }
  if (item.role === "assistant") {
    const kind = item.stopReason === "aborted" ? REWIND_KINDS.INTERRUPTED : REWIND_KINDS.ASSISTANT;
    return { entryId, kind, landing: rewindLandingOfKind(kind) };
  }
  if (item.role === "toolResult" || item.role === "tool") {
    return { entryId, kind: REWIND_KINDS.TOOL_RESULT, landing: REWIND_LANDING.AT };
  }
  return null;
}

/**
 * 思考 / 工具调用块 → 其所属 message 的可回退目标（landing 恒 `at`；块本身无独立 entry）。
 * @param {string} blockKind "thinking" | "toolCall"
 * @param {string|null|undefined} entryId 所属 message 的 entryId（缺则 null）
 */
export function rewindTargetOfBlock(blockKind, entryId) {
  if (blockKind !== REWIND_BLOCK_KINDS.THINKING && blockKind !== REWIND_BLOCK_KINDS.TOOL_CALL) return null;
  return {
    entryId: String(entryId ?? "").trim() || null,
    kind: REWIND_KINDS.ASSISTANT,
    landing: REWIND_LANDING.AT,
  };
}

/**
 * 该目标是否提供「回退到此处」菜单入口：assistant / 中断 / 系统通知 / custom_message / toolResult，
 * 以及 user（mobile-menu-r1：messageMenu 提供纯回退到该条之前，与「回滚并编辑/编辑并发送」行内编辑分开）。
 * @param {{kind?: string}|null} target
 */
export function rewindHereMenuTarget(target) {
  if (!target) return null;
  const kind = target.kind;
  return kind === REWIND_KINDS.USER || kind === REWIND_KINDS.ASSISTANT || kind === REWIND_KINDS.INTERRUPTED ||
    kind === REWIND_KINDS.SYSTEM || kind === REWIND_KINDS.CUSTOM_MESSAGE || kind === REWIND_KINDS.TOOL_RESULT
    ? target
    : null;
}

/**
 * 目标 → 确认/提示计划（复用 rewindConfirmPlan：流式 blocked / 只读 disabled / 缺 entryId disabled；
 * attach relay rewind 可用时流式不预拦，由 owner handler 自己 abort+waitIdle）。
 * @param {{target?: any, streaming?: boolean, readOnly?: boolean, attachRewind?: boolean}} [input]
 */
export function rewindHerePlan({ target = null, streaming = false, readOnly = false, attachRewind = false } = {}) {
  return rewindConfirmPlan({
    streaming,
    readOnly,
    hasEntry: Boolean(target?.entryId),
    landing: target?.landing ?? null,
    warning: null,
    kind: target?.kind ?? null,
    attachRewind,
  });
}
