/**
 * 会话判活口径（hub 自己判，插件侧保活策略已退役）。
 *
 * 为什么简化：业务收缩后不再依赖 `pi-auto-unattended/contract` 决定 parked/keepAlive/
 * pendingWork/timer/bg/waiting/expectWake；保活/回收只看两条——
 *   1) 会话在活跃（`workingStateOf`）就保持不杀；
 *   2) 本轮最终正文汇报完成（settled）即释放（`registry.mjs` 的 settled 释放钩子）。
 *
 * 协议形状兼容（`protocolVersion=1` 只增不删）：`liveness` 保留 `active|parked|inactive` 词表
 * 供现有客户端解析，但 hub 只产出 `active`/`inactive`（`parked` 恒 false）；`waiting`/
 * `expectWakeCount` 恒 false/0；`autoStatus` 诊断值固定 `AUTO_STATUS`（插件判活已退役）。
 */

/** 判活词表（只增兼容；hub 不再产出 `parked`）。 */
export const LIVENESS = Object.freeze({ active: "active", parked: "parked", inactive: "inactive" });

/** `/v1/health.autoStatus` 与 `/v1/admin/diagnostics.autoStatus` 的退役诊断值。 */
export const AUTO_STATUS = "retired";

/**
 * 会话运行时是否「正在干活」（活跃判定，优先于任何空闲回收）：
 * status ∈ {running,thinking,compacting} 或 isStreaming 或 isCompacting 或 activeTools 非空。
 * 接受快照或真会话对象（activeTools 是 Map；测试假对象也认 array/size）。
 */
export function workingStateOf(row) {
  if (!row || typeof row !== "object") return false;
  const state = row.state && typeof row.state === "object" ? row.state : null;
  for (const status of [row.status, state?.status]) {
    if (status === "running" || status === "thinking" || status === "compacting") return true;
  }
  if (row.isStreaming === true || row.isCompacting === true) return true;
  if (state?.isStreaming === true || state?.isCompacting === true) return true;
  const tools = row.activeTools;
  if (tools && typeof tools.size === "number" && tools.size > 0) return true;
  if (Array.isArray(tools) && tools.length > 0) return true;
  const events = row.activeToolEvents;
  if (Array.isArray(events) && events.length > 0) return true;
  return false;
}

/** 细粒度判活状态（只反映 active/inactive；`parked` 字段仅为旧签名兼容，恒不产出）。 */
export function livenessOf({ active = false } = {}) {
  return active === true ? LIVENESS.active : LIVENESS.inactive;
}
