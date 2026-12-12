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
 * `scripts/check-protocol.mjs`（server ↔ 契约）与 suite 级 `.pi/plans/decouple-r2/check-conn.mjs`
 * （三端 ↔ 契约）钉死。客户端不从这里取：断网时它要能独立决定重连与判死，不能先拉一次契约。
 */
export const CONNECTION = {
  heartbeatMs: 15000,
  silenceMs: 75000,
  ringMax: 2000,
  reconnect: { baseMs: 2000, factor: 2, maxMs: 10000, giveUpOn: [401, 403, 404] },
};
