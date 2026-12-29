/**
 * 协议版本（`protocol-r2`）。
 *
 * 唯一真源是 `protocol/endpoints.json` 顶层的 `protocolVersion`；这里是服务端在
 * `GET /v1/health` 里回给客户端的副本，供 `scripts/check-protocol.mjs` 对齐（不一致即红）。
 *
 * 为什么在源码里再写一次而不在启动时读契约文件：npm 包里的 `protocol/` 是给使用方/工具看的，
 * 服务端运行时不依赖它存在（源码直跑、单文件复制、ncc 打包都能活）。所以这里是常量，
 * 契约是事实，两者由门禁钉死。
 *
 * 递增规则见 `docs/PROTOCOL.md`「版本与弃用策略」：只在**破坏性**变更时 +1；只增字段不算。
 */
export const PROTOCOL_VERSION = 1;

/**
 * SSE 连接语义常量（`decouple-r2` C-CONN）：心跳/静默阈值、环形回放窗口、重连退避。
 *
 * 唯一真源是契约 `connection.stream`（`protocol/endpoints.json`）；这里是服务端副本，由
 * `scripts/check-protocol.mjs`（server ↔ 契约）与 suite 级 `docs/archive/decouple-r2/check-conn.mjs`
 * （三端 ↔ 契约）钉死。客户端不从这里取：断网时它要能独立决定重连与判死，不能先拉一次契约。
 */
export const CONNECTION = {
  heartbeatMs: 15000,
  silenceMs: 75000,
  ringMax: 2000,
  reconnect: { baseMs: 2000, factor: 2, maxMs: 10000, giveUpOn: [401, 403, 404] },
};

/**
 * 能力协商清单（`GET /v1/health.capabilities`）：唯一真源是契约 `connection.negotiation.capabilities`，
 * 这里是服务端副本，由 `scripts/check-protocol.mjs` 对齐（不一致即红）。每个条目都是本构建真实提供的能力：
 *   queue-rewrite（队列改写端点）/ bridge-answer（sudo bridge 回答端点）/ session-inactive（会话不活跃标记）/
 *   global-sse（全局 /v1/events 流）/ handoff（交接端点）/ session-create-idempotency（clientRequestId 幂等）/
 *   prompt-idempotency（clientMessageId 幂等）/ error-retry（统一 errorEnvelope retryable/retryAfterMs + Retry-After）/
 *   attach-relay（attach 实时流 Unix socket ingress）/ attach-rewind（attach control 平面 rewind 转发）/
 *   masked-ui-input（A3：ui_request input 的 masked/sensitive 透传 + 掩码答案传输门 + 向 Pi RPC 声明客户端能力）。
 */
export const PROTOCOL_CAPABILITIES = Object.freeze([
  "queue-rewrite",
  "bridge-answer",
  "session-inactive",
  "global-sse",
  "handoff",
  "session-create-idempotency",
  "prompt-idempotency",
  "error-retry",
  "attach-relay",
  "attach-rewind",
  "masked-ui-input",
]);

/**
 * 错误封装重试语义（`protocol/endpoints.json` 顶层 `errorEnvelope.retry`）：429/5xx 可重试 + 默认等待 5000ms，
 * 并在 HTTP 响应头带 `Retry-After`（秒，向上取整）。服务端副本，由 `scripts/check-protocol.mjs` 对齐。
 */
export const ERROR_ENVELOPE = Object.freeze({
  wrapper: "error",
  retryableStatuses: Object.freeze([429, "5xx"]),
  defaultRetryAfterMs: 5000,
  header: "retry-after",
});
