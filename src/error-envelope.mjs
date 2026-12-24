// 通用错误封装重试语义（client-audit 04 E8）：把 Q8 曾只在 `/v1/handoff` 注入的
// `retryable` / `retryAfterMs` 提升为所有 JSON 错误响应的公共入口，并配 `Retry-After` 响应头。
//
// 口径（契约顶层 `errorEnvelope.retry`，`scripts/check-protocol.mjs` 对齐）：
//   - 429 与 5xx ⇒ `{retryable:true, retryAfterMs}`（缺省 `ERROR_ENVELOPE.defaultRetryAfterMs`）+
//     `Retry-After: ceil(retryAfterMs/1000)`（秒）；
//   - 其余 4xx 业务拒收 ⇒ `{retryable:false}`，不带 `retryAfterMs`、不下发 `Retry-After`；
//   - 既有 `{error:{code,message,hint?,data?}}` 形状逐键保留（只增 retryable/retryAfterMs）。
import { ERROR_ENVELOPE } from "./protocol.mjs";

/** 可重试错误的默认建议等待（ms）；= 契约 `errorEnvelope.retry.defaultRetryAfterMs`。 */
export const DEFAULT_RETRY_AFTER_MS = ERROR_ENVELOPE.defaultRetryAfterMs;

/**
 * 错误体 additive 重试字段。
 * @param {number} status HTTP 状态码
 * @param {{retryAfterMs?: number}} [options]
 * @returns {{retryable: boolean, retryAfterMs?: number}}
 */
export function errorEnvelopeExtra(status, { retryAfterMs } = {}) {
  const retryable = status === 429 || status >= 500;
  if (!retryable) return { retryable: false };
  const ms = Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? retryAfterMs : DEFAULT_RETRY_AFTER_MS;
  return { retryable: true, retryAfterMs: ms };
}

/**
 * 可重试错误的 `Retry-After` 响应头（秒，向上取整、至少 1 秒）；不可重试返回空对象。
 * @param {{retryAfterMs?: number}} extra
 * @returns {Record<string, string>}
 */
export function retryAfterHeaders(extra) {
  if (!Number.isFinite(extra?.retryAfterMs)) return {};
  return { [ERROR_ENVELOPE.header]: String(Math.max(1, Math.ceil(extra.retryAfterMs / 1000))) };
}
