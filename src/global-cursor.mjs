// 全局 SSE 的轻量游标（client-audit 04 E4）：`/v1/events` 没有 replay/seq，断线期间丢的全局帧
// 只能靠客户端整表重拉对账。这里给全局流 `live` 边界帧一个「live 会话摘要 sha256」：
// 客户端收到后与本地 live 集合摘要比对，不一致就重拉 `/v1/sessions?live=1` 或列表页。
//
// 契约：`connection.globalStream = { endpointId:"global-events", replay:false, seq:false,
// boundaryFrame:"live", snapshotFrame:"live_sessions", cursorField:"sessionsDigest" }`。
import { createHash } from "node:crypto";

/**
 * live 会话摘要的规范文本：按 id 排序后拼每行的身份/状态字段（不含易变时间戳之外的无关键）。
 * @param {Array<{id?: string, live?: boolean, status?: string|null, lastStatus?: string, updatedAt?: string|null, inactive?: boolean}>} rows
 * @returns {string}
 */
export function sessionsDigestText(rows) {
  return (Array.isArray(rows) ? rows : [])
    .map((r) =>
      [
        String(r?.id ?? ""),
        r?.live ? 1 : 0,
        String(r?.status ?? ""),
        String(r?.lastStatus ?? ""),
        String(r?.updatedAt ?? ""),
        r?.inactive ? 1 : 0,
      ].join("\u0000"),
    )
    .sort()
    .join("\n");
}

/**
 * 全局流 `live` 边界帧的 `sessionsDigest`：`sha256(sessionsDigestText(rows))` 十六进制。
 * @param {Array<object>} rows `live_sessions` 快照行（与连接后立刻发的快照同一份）
 * @returns {string}
 */
export function sessionsDigest(rows) {
  return createHash("sha256").update(sessionsDigestText(rows), "utf8").digest("hex");
}
