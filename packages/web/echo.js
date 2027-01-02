// 用户消息回显的去重纯逻辑（无 DOM / 无状态 / 无 localStorage）：node 直接单测，见 test/web-echo.mjs。
//
// 为什么需要（attach-echo-r1）：attach 模式（桌面 TUI 是写者、hub 只读跟随）下服务端现在也会发
// `user_message`（带 `source:"attach"`），这样桌面自己敲的话、插件队列的 `【pi:auto:idle】` 不刷新就能看见。
// 代价是「本机刚发的那句」会被服务端回显一次 —— 客户端必须把回显**收**进已有的乐观气泡，绝不能出两个气泡。
// 判据（`docs/archive/attach-echo-r1/PLAN.md` §3，安卓端同一套）：
//   1. 只认**本机发送**的乐观气泡（`pending === true`）：历史/刷新进来的用户消息一律 `pending` 缺省，
//      所以它们永远不会被回显「认领」，也不会互相吞掉；
//   2. 文本按 `trim()` 比较（服务端回显同一段正文）；
//   3. 只看 `USER_ECHO_WINDOW_MS`（120 s）内的最近 `USER_ECHO_SCAN_MAX` 条：很久以前说过同一句话不能被误确认。
// 不按 ts 对齐：乐观气泡的 ts 是本地时钟，桌面可能另一台机器（跨设备时区/时钟不可赌）。
"use strict";

/** 回显匹配的时间窗：本机发出后 120 s 内到达的回显才认领乐观气泡。 */
export const USER_ECHO_WINDOW_MS = 120_000;
/** 回显匹配的反向扫描上限（条）：只看最近这么多条，避免长会话里整表回溯。 */
export const USER_ECHO_SCAN_MAX = 200;
/**
 * attach 转送的信箱投递层（pi-mailbox → pi-plugin-kit#tagMessage）给正文加的唯一前缀：
 * `【pi:mailbox】 ` + 原文（一个半角空格；原文已在投递前 trim）。只在回显对账时比较用：
 * 不用于渲染、不改写用户正文，也不剥用户手打的其它前缀或连续多个前缀。
 */
export const MAILBOX_ECHO_PREFIX = "【pi:mailbox】 ";

/** 时间戳归一成毫秒（服务端 ts 是 ISO 串，乐观气泡也写 ISO；数字照收）。解析不了 → NaN。 */
function tsMs(ts) {
  if (typeof ts === "number") return Number.isFinite(ts) ? ts : NaN;
  if (typeof ts === "string" && ts) return Date.parse(ts);
  return NaN;
}

const normText = (value) => String(value ?? "").trim();

/** 只用于回显对账：剥掉一层信箱投递前缀后的原文；不是信箱前缀返回 null（不无条件裁前缀）。 */
export function mailboxRelayBody(text) {
  const raw = normText(text);
  return raw.startsWith(MAILBOX_ECHO_PREFIX) ? normText(raw.slice(MAILBOX_ECHO_PREFIX.length)) : null;
}

/** attach 模式 `user_message` 的信箱投递原文（source 非 attach 或缺前缀返回 null）。 */
export function echoRelayBodyOf(ev) {
  if (ev?.source !== "attach") return null;
  return mailboxRelayBody(ev?.text);
}

/** 回显正文与乐观气泡原文是否同一句：精确相等，或 attach 信箱投递只包了一层 `【pi:mailbox】 `。 */
export function echoTextMatches(itemText, evText, source = null) {
  const want = normText(itemText);
  const got = normText(evText);
  if (want === got) return true;
  return source === "attach" && mailboxRelayBody(got) === want;
}

let liveUserSeq = 0;

/**
 * live user 项的**稳定身份**（轮 key 用，`process-group.js#turnKeyOf`）：历史项有 `entryId`，
 * 而 live 项没有 —— 以前退回「它在 items 里的下标（`idx:<start>`）」，一旦 prepend 更早历史，
 * 下标整体平移 ⇒ 正在流式那一轮的组 key 变了 ⇒ 用户收起的组被 auto 重新展开、折叠记忆也失配
 * （复核 P2-3 登记债）。给一个创建时就定死、重画/平移都不变的 key。
 */
export function nextLiveUserKey() {
  liveUserSeq += 1;
  return `u:live:${liveUserSeq}:${Date.now()}`;
}

/**
 * 乐观用户气泡（本机发送时立刻上屏的那条）。`pending` 是**唯一**区分「我发的」与「别人/回显来的」标记。
 * @param {string} text 与 POST body 同一份正文（含 `[附件] <路径>` 行）
 * @param {string} [ts] 本地时钟的 ISO 串（只用于时间窗，不参与对齐）
 * @param {Array<{type:"image"|"doc", name:string, path:string|null, src?:string, mimeType?:string}>} [attachments]
 *        本地附件清单（attachment-cross-client-visibility-r1 方案 A）：图片带 data URL 缩略图（`path:null`）、
 *        文档带已上传路径；服务端回显确认时由 `app.js` 换成服务端清单（UPLOAD_DIR 路径）。
 */
export function optimisticUserItem(text, ts = new Date().toISOString(), attachments = [], sessionId = null) {
  const item = { role: "user", key: nextLiveUserKey(), text: text ?? "", ts, el: null, refs: null, live: true, pending: true };
  if (Array.isArray(attachments) && attachments.length) item.attachments = attachments;
  if (sessionId) item.sessionId = sessionId;
  return item;
}

/**
 * 一条服务端 `user_message` 该落到哪：认领乐观气泡（confirm）还是新增一条（append）。
 * @param {Array<{role?: string, text?: string, ts?: string|number, pending?: boolean}>} items 渲染项（`state.items`）
 * @param {{text?: string, ts?: string|number, source?: string, sessionId?: string}} ev 服务端事件
 * @param {{nowMs?: number, windowMs?: number, scanMax?: number, sessionId?: string|null}} [opts]
 * @returns {{action: "confirm", index: number} | {action: "append"}}
 */
export function planUserEcho(items, ev, { nowMs = Date.now(), windowMs = USER_ECHO_WINDOW_MS, scanMax = USER_ECHO_SCAN_MAX, sessionId = null } = {}) {
  const list = Array.isArray(items) ? items : [];
  const got = normText(ev?.text);
  const evSession = typeof ev?.sessionId === "string" && ev.sessionId ? ev.sessionId : null;
  if (sessionId && evSession && evSession !== sessionId) return { action: "append" };
  const start = Math.max(0, list.length - scanMax);
  const candidates = [];
  for (let index = list.length - 1; index >= start; index -= 1) {
    const item = list[index];
    if (item?.role !== "user" || item.pending !== true) continue;
    if (sessionId && item.sessionId && item.sessionId !== sessionId) continue;
    const at = tsMs(item.ts);
    // 时间戳不可解析的乐观气泡不认领（宁可多一条气泡，也不把早先那句吞掉）。
    if (!Number.isFinite(at) || Math.abs(nowMs - at) > windowMs) continue;
    if (normText(item.text) === got) return { action: "confirm", index };
    candidates.push(index);
  }
  // 第二轮只看 attach 信箱转送：只剥**一层** `【pi:mailbox】 ` 与仍待确认的一条对齐。
  // 精确匹配优先（用户手打的同形前缀不会被当成别人）；一次事件最多认领一条。
  const relayBody = echoRelayBodyOf(ev);
  if (relayBody !== null) {
    for (const index of candidates) {
      if (normText(list[index].text) === relayBody) return { action: "confirm", index };
    }
  }
  return { action: "append" };
}


/**
 * 撤回排队消息时找要摘掉的乐观气泡：`role==="user" && pending===true && queued===true && text 匹配`，
 * 从后往前找最近一条（同文本多条排队按后进先出摘一条；非 queued / 已确认气泡绝不动）。
 * @param {Array<any>} items
 * @param {string} text
 * @returns {number} 下标，找不到 = -1
 */
export function queuedEchoIndex(items, text) {
  const list = Array.isArray(items) ? items : [];
  const target = normText(text);
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const item = list[index];
    if (item?.role !== "user" || item.pending !== true || item.queued !== true) continue;
    if (normText(item.text) === target) return index;
  }
  return -1;
}
