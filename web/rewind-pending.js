// 「回滚到此处编辑」的 pending 态（web-fix-r2 lane L-REWIND，RESEARCH §5.2 方案 A = 写时生效）。
//
// 用户诉求（2026-12-15）：点「回滚到此处编辑」**不该立刻回滚**。旧实现是「点击即 fork」：
// `dialogs.js#rewindTo` 直接 `await forkSession(...)` ⇒ 点一下就已经 `POST /fork` + 切走当前会话
// （原会话数据没丢，但视图跳走 = 用户体感「误操作丢进度」）。新口径把回滚从「点击时」
// 挪到「发送时」：点一下只记录「要回到哪条提问之前重问」的意图（pending）+ 把原文填进输入框，
// 用户改完点发送时 `composer.send()` 才在同会话执行 `/tree <entryId>`（原地换叶），
// 然后刷新历史、仍在**当前会话**发编辑后的文本。旧分支内容保留在会话树里，不新建会话。
//
// 这一层是**叶子**：只 import `state.js`（`$` / `state` / `store` / `unstore`），不 import 任何兄弟模块；
// 反向的 `dialogs.js`（arm / 取消 / chip）、`composer.js`（发送前落地）调这里。纯函数与
// DOM 渲染都住在这一层，node 可以直接单测（`test/web-rewind.mjs`，含阴性控制）。
//
// 状态真源两层（与草稿 `composer.js#saveDraft` 同口径）：
//   1. 内存 `state.pendingRewind = {sessionId, entryId, text, droppedCount, droppedTurns}` —— 唯一真源；
//   2. localStorage 镜像 `pihub.pendingRewind.<sessionId>` —— 只服务于「刷新后读回」。
// 按会话键存：切走会话内存那份丢掉（chip 消失，不跨会话回滚），切回来 / 刷新按存储键读回。

import { $, state, store, unstore } from "./state.js";

/** 刷新后读回 pending 的键前缀（一会话一份，见 [pendingKey]）。 */
export const PENDING_REWIND_PREFIX = "pihub.pendingRewind.";

/**
 * 流式中拒绝 arm 的文案：与旧 `rewindTo` 的守卫一字不差（`test/web-ui.mjs` 也钉着这句）。
 * 生成中 fork 会和一个正在跑的 turn 抢同一会话，所以只提示不动手。
 */
export const REWIND_BUSY_HINT = "正在生成，先停止或等这一轮结束再回滚";

/** chip 的 DOM id（`#rewind-chip`；样式用内联 style，不加 CSS 规则）。 */
export const REWIND_CHIP_ID = "rewind-chip";

/** 会话 → 刷新级 pending 的存储键。 */
export function pendingKey(sessionId) {
  return `${PENDING_REWIND_PREFIX}${sessionId ?? ""}`;
}

/**
 * chip 文案：「将回到这里重问 · 之后 N 条（含 M 轮提问）保留在旧分支（不发送） · 取消」。
 * 「会从视图移走多少条 / 几轮」是旧 `window.confirm` 说清的那件事，改成 chip 以后**一个字不能丢**
 * （用户 2026-12-13：「撤回本轮的逻辑需要优化，现在会跳太多」）；N=0 时省略那一段。
 * 回滚是同会话原地换叶：旧分支保留在会话树里，不会发送出去。
 * @param {object|null} pending
 * @param {number} [droppedCount] 被移出活动分支的条数（缺省取 pending.droppedCount）
 * @param {number|string|null} [droppedTurns] 被移出活动分支的**提问轮数**（缺省取 pending.droppedTurns）
 */
export function rewindChipLabel(pending, droppedCount = pending?.droppedCount ?? 0, droppedTurns = pending?.droppedTurns ?? null) {
  const dropped = Math.max(0, Math.trunc(Number(droppedCount) || 0));
  const turns = Math.max(0, Math.trunc(Number(droppedTurns) || 0));
  const scope = dropped > 0 ? ` · 之后 ${dropped} 条${turns > 0 ? `（含 ${turns} 轮提问）` : ""}保留在旧分支（不发送）` : "";
  return `将回到这里重问${scope} · 取消`;
}

/**
 * 点「回滚到此处编辑」该干什么（纯函数，无副作用）。
 * @param {{pending?: object|null, sessionId?: string|null, entryId?: string|null, text?: string, streaming?: boolean}} input
 * @returns {{kind: "arm"|"cancel"|"drop", pending: object|null, reason?: string}}
 *   `arm` = 记下这份 pending；`cancel` = 同锚点再点一次（toggle）⇒ 清 pending；
 *   `drop` = 这次点击什么也不做（`pending` 原样回传，别把已有的那份误清掉），`reason` 说明理由：
 *   `streaming`（生成中）/ `no_session`（还没有会话）/ `no_entry`（这条提问没有 entryId，锚点不可精确定位）。
 */
export function planRewind(input = {}) {
  const { pending = null, sessionId = null, entryId = null, text = "", streaming = false } = input ?? {};
  const current = pending ?? null;
  if (streaming) return { kind: "drop", pending: current, reason: "streaming" };
  if (!sessionId) return { kind: "drop", pending: current, reason: "no_session" };
  const anchor = String(entryId ?? "");
  if (!anchor) return { kind: "drop", pending: current, reason: "no_entry" };
  const sameAnchor = current?.sessionId === sessionId && current?.entryId === anchor;
  if (sameAnchor) return { kind: "cancel", pending: null };
  return { kind: "arm", pending: { sessionId, entryId: anchor, text: String(text ?? "") } };
}

/**
 * 发送前要不要先同会话回滚（纯函数）。
 * - 没有 pending ⇒ `sendOnly`（普通发送，一条都不多）；
 * - pending 属于**别的**会话（用户中途切了会话）⇒ `sendOnly` + `dropped:true`：绝不能跨会话回滚；
 * - pending 属于当前会话**且正在生成** ⇒ `blocked`（与点击侧的守卫同口径：回滚会抢同一会话；
 *   arm 之后别端/本端又开了流式也算，复核 P2-1：原来只挡点击侧，发送侧没落点）；
 * - pending 属于当前会话 ⇒ `rewindThenSend`，锚点用它自己记的 `entryId`（不是 `userIndex`，也不重算）。
 * @param {{pending?: object|null, sessionId?: string|null, streaming?: boolean}} input
 * @returns {{action: "sendOnly"|"rewindThenSend"|"blocked", entryId: string|null, dropped: boolean}}
 */
export function planRewindSend(input = {}) {
  const { pending = null, sessionId = null, streaming = false } = input ?? {};
  if (!pending?.entryId) return { action: "sendOnly", entryId: null, dropped: false };
  if (!sessionId || pending.sessionId !== sessionId) return { action: "sendOnly", entryId: null, dropped: true };
  if (streaming) return { action: "blocked", entryId: pending.entryId, dropped: false };
  return { action: "rewindThenSend", entryId: pending.entryId, dropped: false };
}

/**
 * 在渲染项里按 `entryId` 找回那条 user 提问（发送时回滚的锚点来源）。
 * pending 只持久化 `entryId`（item 是活的 DOM 渲染项，不能落盘）；发送时用它找回 item，
 * 确认这条提问还在当前视图里，再交给 `actions.js#rewindSessionAt`（`/tree <entryId>` 同会话原地换叶）。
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

/** 当前 pending（内存真源；`state.pendingRewind` 见本文件头注释）。 */
export function pendingRewind() {
  return state.pendingRewind ?? null;
}

/** 读某个会话的 pending 镜像（刷新后 / 切回该会话时用）；坏数据一律当没有。 */
export function readPendingRewind(sessionId) {
  if (!sessionId) return null;
  const raw = store(pendingKey(sessionId));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    const entryId = String(parsed?.entryId ?? "");
    if (!entryId || parsed?.sessionId !== sessionId) return null;
    return {
      sessionId,
      entryId,
      text: typeof parsed.text === "string" ? parsed.text : "",
      droppedCount: Math.max(0, Math.trunc(Number(parsed.droppedCount) || 0)),
      droppedTurns: Math.max(0, Math.trunc(Number(parsed.droppedTurns) || 0)),
    };
  } catch {
    return null;
  }
}

/** 写内存 + 存储镜像（内存是唯一真源，存储只给刷新用；存储不可用时静默降级）。 */
export function writePendingRewind(pending) {
  state.pendingRewind = pending ?? null;
  if (!pending?.sessionId) return null;
  try {
    store(
      pendingKey(pending.sessionId),
      JSON.stringify({
        sessionId: pending.sessionId,
        entryId: pending.entryId,
        text: pending.text ?? "",
        droppedCount: pending.droppedCount ?? 0,
        droppedTurns: pending.droppedTurns ?? 0,
      }),
    );
  } catch {
    // 隐私模式：刷新后读不回来，当轮仍然有效（与草稿同一处理）
  }
  return state.pendingRewind;
}

/** 清一份 pending（内存 + 该会话的存储镜像）。文本不动：取消只取消「同会话回滚」这个意图。 */
export function clearPendingRewind(sessionId = state.pendingRewind?.sessionId ?? null) {
  const armed = state.pendingRewind ?? null;
  if (!armed || !sessionId || armed.sessionId === sessionId) state.pendingRewind = null;
  if (sessionId) unstore(pendingKey(sessionId));
  renderRewindChip();
  return state.pendingRewind ?? null;
}

/** 记一份 pending（armed 态）：输入框回填原文、chip 出现，都**不发请求、不切会话**。 */
export function armPendingRewind(pending) {
  writePendingRewind(pending);
  renderRewindChip();
  return state.pendingRewind ?? null;
}

/** 取消（chip 的「取消」/「✕」/ Esc）：只清 pending，输入框里的文字原样保留。 */
export function cancelPendingRewind() {
  return clearPendingRewind();
}

/** chip 的取消入口是否有东西可取消（Esc 分支用它决定要不要吃掉这次按键）。 */
export function cancelPendingRewindIfAny() {
  if (!pendingRewind()) return false;
  cancelPendingRewind();
  return true;
}

/**
 * 会话/草稿切换时对齐 pending（`composer.js#switchDraft` 调它）：
 * - 切到的键不是当前会话（`n:<cwd>` 新窗口）或属于别的会话 ⇒ 内存里那份丢掉，chip 消失；
 * - 切到当前会话且没有内存那份 ⇒ 用存储镜像读回来（刷新后的「回滚」还在）；
 * - 无论如何重画一次 chip（`show` 与否由会话是否一致决定）。
 * @param {string} draftKey 切过去的草稿键（会话键 = 会话 id）
 * @param {string|null} sessionId
 */
export function syncPendingRewind(draftKey = state.draftKey, sessionId = state.sessionId) {
  const target = draftKey && sessionId && draftKey === sessionId ? sessionId : null;
  const armed = pendingRewind();
  if (armed && armed.sessionId !== target) state.pendingRewind = null;
  if (!pendingRewind() && target) {
    const restored = readPendingRewind(target);
    if (restored) state.pendingRewind = restored;
  }
  renderRewindChip();
  return pendingRewind();
}

/** 回滚的实现（`actions.js#rewindSessionAt` 住在上层，静态 import 会成环）：`dialogs.js#bindDialogs` 注入。 */
let rewindAction = null;

/** 由 dialogs.js 装配：`entryId → 成功返回原会话 id，失败 null`。 */
export function linkRewindAction(action) {
  rewindAction = typeof action === "function" ? action : null;
}

/**
 * 发送前的落地（`composer.js#send` 在 `POST /prompt` 之前调一次）。
 * - `sendOnly`：没有 pending / pending 属于别的会话（顺手丢掉那份）⇒ 照常发送；
 * - `rewound`：pending 属于本会话 ⇒ 先同会话回滚（`/tree <entryId>`），成功后清 pending，
 *   **sessionId 仍为原值**——调用方继续在当前会话上发编辑后的文本（历史已刷新，旧分支从视图消失）；
 * - `failed`：回滚失败/被拒 ⇒ 文本与 pending **都保留**、不发这条（对齐安卓 `editResendPlan` 的失败回填）。
 * @param {{pending?: object|null, sessionId?: string|null, streaming?: boolean, rewind?: ((entryId: string) => Promise<string|null>)|null}} [input]
 * @returns {Promise<{ok: boolean, action: "sendOnly"|"rewound"|"failed", sessionId: string|null, error?: Error, pending?: object|null}>}
 */
export async function applyRewindBeforeSend({
  pending = pendingRewind(),
  sessionId = state.sessionId,
  streaming = state.streaming === true,
  rewind = rewindAction,
} = {}) {
  const plan = planRewindSend({ pending, sessionId, streaming });
  if (plan.action === "sendOnly") {
    if (plan.dropped) clearPendingRewind(pending.sessionId);
    return { ok: true, action: "sendOnly", sessionId, dropped: plan.dropped };
  }
  if (plan.action === "blocked") {
    return { ok: false, action: "blocked", sessionId, pending, error: new Error(REWIND_BUSY_HINT) };
  }
  if (typeof rewind !== "function") {
    return { ok: false, action: "failed", sessionId, pending, error: new Error("回滚落地未接线") };
  }
  let done = null;
  try {
    done = await rewind(plan.entryId);
  } catch (err) {
    return { ok: false, action: "failed", sessionId, pending, error: err };
  }
  if (!done) {
    return { ok: false, action: "failed", sessionId, pending, error: new Error("回滚未生效") };
  }
  // 同会话原地换叶完成：pending 的使命结束（当前会话那份存储镜像也清掉，刷新不许复活）。
  clearPendingRewind(pending.sessionId);
  return { ok: true, action: "rewound", sessionId, pending: null };
}

/** chip 的宿主：composer 底栏（`#attachments` 的父节点），插在它前面一行。 */
function chipHost() {
  const anchor = $("attachments");
  return anchor?.parentElement ? { host: anchor.parentElement, anchor } : null;
}

function findChip(host) {
  for (const el of host?.children ?? []) {
    if (el?.id === REWIND_CHIP_ID) return el;
  }
  return null;
}

/**
 * 画/清 pending chip（`#rewind-chip`）。只在「pending 存在且属于当前会话」时可见；
 * 两个取消入口（文案按钮 / ✕）都只清 pending，**不动**输入框文本。
 * 样式走内联（本 lane 不改 `style.css` / `index.html`）。
 * @returns {HTMLElement|null} 画出来的 chip（不可见 / 没有 composer 时为 null）
 */
export function renderRewindChip() {
  const pending = pendingRewind();
  const visible = Boolean(pending && state.sessionId && pending.sessionId === state.sessionId);
  const seat = chipHost();
  if (!seat) return null;
  const { host, anchor } = seat;
  const existing = findChip(host);
  if (!visible) {
    if (existing) existing.remove();
    return null;
  }
  const chip = existing ?? document.createElement("div");
  chip.id = REWIND_CHIP_ID;
  chip.className = "rewind-chip chip";
  chip.style.cssText = "display:flex;align-items:center;gap:6px;margin:0 0 6px;font-size:12px;line-height:1.4;opacity:.92";
  chip.textContent = "";
  const label = document.createElement("button");
  label.type = "button";
  label.className = "rewind-chip-cancel";
  label.style.cssText = "border:1px solid rgba(255,255,255,.28);border-radius:999px;background:transparent;color:inherit;font:inherit;padding:2px 10px;cursor:pointer";
  label.textContent = rewindChipLabel(pending);
  label.title = "取消同会话回滚（输入框里的文字保留）";
  label.addEventListener("click", () => cancelPendingRewind());
  const close = document.createElement("button");
  close.type = "button";
  close.className = "rewind-chip-close";
  close.style.cssText = "border:0;background:transparent;color:inherit;font:inherit;cursor:pointer;opacity:.7";
  close.textContent = "✕";
  close.setAttribute("aria-label", "取消回滚");
  close.title = "取消回滚（Esc）";
  close.addEventListener("click", () => cancelPendingRewind());
  chip.append(label, close);
  if (!existing) host.insertBefore(chip, anchor);
  return chip;
}
