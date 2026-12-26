// 协议客户端语义纯函数（client-audit 04 E4/E7/E8/E9）：能力协商、错误重试、幂等键、全局流摘要对账。
// DOM-free / 无 state 依赖：node 可直接 import 单测（见 pi-hub-server/test/web-protocol-client.mjs）。
"use strict";

import { PROTOCOL_VERSION } from "./protocol.generated.js";

/** 契约 errorEnvelope.retry.defaultRetryAfterMs。 */
export const DEFAULT_RETRY_AFTER_MS = 5000;
/** 可重试的安全幂等方法：非幂等写（prompt / create 等）绝不因 retryable 重发。 */
export const SAFE_RETRY_METHODS = Object.freeze(["GET", "HEAD"]);

/**
 * `GET /v1/health` 的能力协商字段（契约 connection.negotiation.capabilitiesField = capabilities）：
 * - 字段缺失/非数组（旧服务端）⇒ `supported:false` + 空集，不把缺字段当「支持某能力」；
 * - 只收非空字符串，去首尾空白（坏元素忽略不崩）。
 * @returns {{supported: boolean, list: string[], set: Set<string>}}
 */
export function capabilitiesOf(health) {
  const raw = health && typeof health === "object" ? health.capabilities : undefined;
  if (!Array.isArray(raw)) return { supported: false, list: [], set: new Set() };
  const list = raw
    .filter((value) => typeof value === "string" && value.trim() !== "")
    .map((value) => value.trim());
  return { supported: true, list, set: new Set(list) };
}

/** 能力位是否被服务端声明（缺失/坏值 ⇒ false）。 */
export function hasCapability(health, name) {
  const key = typeof name === "string" ? name.trim() : "";
  return key !== "" && capabilitiesOf(health).set.has(key);
}

/**
 * 全局流能力门（E7 真消费）：服务端已声明 capabilities 且不含 `global-sse` ⇒ false（不连全局流，
 * 由既有 10s 快照轮询兜底）；含该能力或 capabilities 未知（旧服务端/health 失败）⇒ true（照旧连）。
 */
export function globalStreamCapabilityAllows(health) {
  return !capabilitiesOf(health).supported || hasCapability(health, "global-sse");
}

/**
 * `health.protocolVersion` ↔ 本端生成常量 `PROTOCOL_VERSION` 的版本门（契约 connection.negotiation）：
 * - 字段缺失/非法（旧服务端）⇒ `status:"unknown"`、`compatible:true`（不提示：只增字段不算破坏）；
 * - 相等 ⇒ `ok`；
 * - 服务端更新 ⇒ `newer`（对面契约比本端新，提示刷新/升级网页）；
 * - 服务端更旧 ⇒ `older`（本端契约较新，提示部分能力可能不可用）。
 */
export function negotiateProtocol(health, { appVersion = PROTOCOL_VERSION } = {}) {
  const raw = health && typeof health === "object" ? health.protocolVersion : undefined;
  const server =
    typeof raw === "number" && Number.isFinite(raw)
      ? raw
      : typeof raw === "string" && raw.trim() !== "" && Number.isFinite(Number(raw))
        ? Number(raw)
        : null;
  if (server === null) return { status: "unknown", compatible: true, serverVersion: null, appVersion };
  if (server === appVersion) return { status: "ok", compatible: true, serverVersion: server, appVersion };
  return {
    status: server > appVersion ? "newer" : "older",
    compatible: false,
    serverVersion: server,
    appVersion,
  };
}

/** `Retry-After` 响应头（秒，可带小数）→ 毫秒；缺失/非法/负数 ⇒ null（不编造等待）。 */
export function parseRetryAfterHeaderMs(value) {
  const raw =
    typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value.trim()) : NaN;
  if (!Number.isFinite(raw) || raw < 0) return null;
  return Math.ceil(raw * 1000);
}

/** errorEnvelope 统一字段抽取（契约 errorEnvelope.wrapper = error）：缺字段保持 null，不冒充 false/0。 */
export function errorEnvelopeOf(payload) {
  const err = payload && typeof payload === "object" && payload.error && typeof payload.error === "object" ? payload.error : null;
  const retryAfterMs = typeof err?.retryAfterMs === "number" ? err.retryAfterMs : NaN;
  const rawCode = err?.code;
  return {
    code: typeof rawCode === "string" ? rawCode : null,
    message: typeof err?.message === "string" ? err.message : null,
    hint: typeof err?.hint === "string" ? err.hint : null,
    data: err?.data ?? null,
    retryable: typeof err?.retryable === "boolean" ? err.retryable : null,
    retryAfterMs: Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? retryAfterMs : null,
  };
}

/**
 * 是否重试这一次请求（契约 errorEnvelope.retry）：
 * - 只在安全幂等方法（GET/HEAD）上重试；POST/PUT/DELETE 等一律不重试（prompt 等非幂等）；
 * - `retryable` 显式布尔优先；旧服务端缺字段时按 `retryableStatuses`（429 / 5xx）兜底；
 * - `attempt >= 1` 一律不再重试（最多重试一次）；
 * - 等待时间：body `retryAfterMs` → `Retry-After` 头 → `defaultRetryAfterMs`（5000）。
 * @returns {{retry: boolean, delayMs: number}}
 */
export function planRetry({
  method = "GET",
  status = 0,
  retryable = null,
  retryAfterMs = null,
  retryAfterHeader = null,
  attempt = 0,
  safeMethods = SAFE_RETRY_METHODS,
} = {}) {
  if (attempt >= 1) return { retry: false, delayMs: 0 };
  const verb = String(method || "GET").toUpperCase();
  if (!safeMethods.includes(verb)) return { retry: false, delayMs: 0 };
  const codeStatus = Number(status);
  const canRetry =
    typeof retryable === "boolean" ? retryable : codeStatus === 429 || (Number.isFinite(codeStatus) && codeStatus >= 500);
  if (!canRetry) return { retry: false, delayMs: 0 };
  const rawBodyMs =
    typeof retryAfterMs === "number"
      ? retryAfterMs
      : typeof retryAfterMs === "string" && retryAfterMs.trim() !== ""
        ? Number(retryAfterMs)
        : NaN;
  const bodyMs = Number.isFinite(rawBodyMs) && rawBodyMs >= 0 ? rawBodyMs : null;
  const headerMs = parseRetryAfterHeaderMs(retryAfterHeader);
  return { retry: true, delayMs: bodyMs ?? headerMs ?? DEFAULT_RETRY_AFTER_MS };
}

/** 统一 429 提示里的等待秒数（向上取整，至少 1 秒）。 */
export function retryAfterSeconds(ms) {
  const raw = typeof ms === "number" ? ms : typeof ms === "string" && ms.trim() !== "" ? Number(ms) : NaN;
  const value = Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_RETRY_AFTER_MS;
  return Math.max(1, Math.ceil(value / 1000));
}

/** 一次消息/建会话尝试的幂等键（crypto.randomUUID 优先，缺则时间戳+随机兜底；非空字符串）。 */
export function newIdempotencyKey(prefix = "web") {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 幂等尝试键解析（E9）：同 signature 的重试复用旧 key（网络失败后重发同一条不重复投递）；
 * signature 变化（新消息/换会话/换发送方式）或成功后清除了旧 attempt 就生成新 key。
 * @returns {{attempt: {signature: string, key: string}, key: string, reused: boolean}}
 */
export function resolveIdempotencyAttempt(previous, signature, generate = () => newIdempotencyKey()) {
  if (previous && previous.signature === signature && typeof previous.key === "string" && previous.key) {
    return { attempt: previous, key: previous.key, reused: true };
  }
  const key = String(generate() ?? "");
  return { attempt: { signature, key }, key, reused: false };
}

/** 尝试成功收尾：只清匹配 key 的 attempt（迟到/并发回包不清掉后一次尝试的键）。 */
export function clearIdempotencyAttempt(previous, key) {
  if (!previous) return null;
  return previous.key === key ? null : previous;
}

/** 发送 prompt 前取幂等键（尝试槽 slot.attempt）；成功后调 clearPromptMessageId 清掉。 */
export function promptMessageId(slot, signature) {
  const resolved = resolveIdempotencyAttempt(slot.attempt, signature, () => newIdempotencyKey("web-msg"));
  slot.attempt = resolved.attempt;
  return resolved.key;
}

/** 发送成功后清 prompt 幂等尝试槽（只清匹配 key）。 */
export function clearPromptMessageId(slot, key) {
  slot.attempt = clearIdempotencyAttempt(slot.attempt, key);
}

/** 登出/换认证时重置协议协商相关状态（E4/E7 单一清理点）。 */
export function resetNegotiationState(state) {
  state.globalSessionsDigest = null;
  state.health = null;
  state.capabilities = [];
  state.capabilitiesKnown = false;
  state.protocolStatus = "unknown";
  state.serverProtocolVersion = null;
  state.protocolNotice = null;
}

/** 全局流 `live` 边界帧里的会话摘要（契约 connection.globalStream.cursorField = sessionsDigest）。 */
export function sessionsDigestOf(liveFrame) {
  return typeof liveFrame?.sessionsDigest === "string" && liveFrame.sessionsDigest.trim() !== ""
    ? liveFrame.sessionsDigest
    : null;
}

/**
 * 全局流摘要对账（E4）：全局流无 replay/seq，靠 `live.sessionsDigest` 判会话集合是否变过：
 * - 首次边界只记基线不重拉（start() 已经拉过列表）；
 * - 摘要变化（上次已知且不同）⇒ 重拉列表；
 * - 重连后的边界（reconnect=true）⇒ 重拉（外部 TUI 新建的非 live 会话不在摘要里也能补上）；
 * - 旧服务端无摘要（nextDigest=null）保留上次基线，不因缺字段丢基线。
 * @returns {{reload: boolean, nextDigest: string|null}}
 */
export function planGlobalLiveSync({ previousDigest = null, nextDigest = null, reconnect = false } = {}) {
  const prev = typeof previousDigest === "string" && previousDigest.trim() !== "" ? previousDigest : null;
  const next = typeof nextDigest === "string" && nextDigest.trim() !== "" ? nextDigest : null;
  const changed = prev !== null && next !== null && next !== prev;
  return { reload: Boolean(reconnect) || changed, nextDigest: next ?? prev };
}
