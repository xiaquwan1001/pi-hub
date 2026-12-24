// `POST /v1/sessions/:id/prompt` 的短窗口幂等（客户端 `clientMessageId`，client-audit 04 E9）。
//
// 口径参照 `POST /v1/handoff` 的 `(from, sha256(brief))` 10 min 幂等表（`src/handoff.mjs`）：
//   - 键 = `(鉴权主体, sessionId, sha256(clientMessageId))`，TTL 10 min（只放内存，重启即失效）；
//   - 同键顺序/并发重复只真正投递一次，重复请求返回首次的同一响应（同 status/body），
//     不重复投递 pi、不重复入队、不重复记首条标题；并发共享同一 in-flight Promise；
//   - 不同 clientMessageId 各自生效（用户连发多条消息不受影响）；
//   - 失败不缓存（`finally` 清 in-flight，同键可重试）；
//   - 不带/空白 `clientMessageId` 行为与旧版逐字一致（不去重）。
import { createHash } from "node:crypto";
import { createSessionCreateIdempotency } from "./session-create-idem.mjs";

/** 幂等窗口：同一 `(auth, sessionId, sha256(clientMessageId))` 在 10 min 内重复提交只投递一次。 */
export const PROMPT_IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;

/** `clientMessageId` 归一成固定长度摘要（与 handoff 的 briefHash 同口径；日志/表键不落原文）。 */
export function promptMessageDigest(clientMessageId) {
  return createHash("sha256").update(String(clientMessageId), "utf8").digest("hex");
}

/**
 * 建 prompt 幂等器；复用 `session-create-idem.mjs` 的短路窗口表实现（TTL / 并发共享 / 失败不缓存）。
 * @param {{ttlMs?: number, now?: () => number}} [options]
 */
export function createPromptIdempotency({ ttlMs = PROMPT_IDEMPOTENCY_TTL_MS, now = Date.now } = {}) {
  const inner = createSessionCreateIdempotency({ ttlMs, now });
  return {
    /**
     * @template T
     * @param {string} authKey 与 `authIdempotencyKey(req, auth)` 同口径
     * @param {string} sessionId 目标会话 id
     * @param {string} clientMessageId 客户端幂等键（空白/非字符串 = 不去重）
     * @param {() => Promise<T>} send 真正投递并返回 `{status, body}`
     * @returns {Promise<{dedupe: boolean, value: T}>}
     */
    async run(authKey, sessionId, clientMessageId, send) {
      const raw = typeof clientMessageId === "string" ? clientMessageId.trim() : "";
      if (!raw) return { dedupe: false, value: await send() };
      return inner.run(`${authKey ?? ""}\u0000${sessionId ?? ""}`, promptMessageDigest(raw), send);
    },
    clear() {
      inner.clear();
    },
    get size() {
      return inner.size;
    },
  };
}
