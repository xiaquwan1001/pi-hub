/**
 * 生成/工具执行（active）与后台工作租约（parked）分离：前者决定运行 UI，两者都阻止空闲回收。
 * 旧 pi-auto 判活仍退役，waiting/expectWakeCount 保持 false/0。
 */

/** 协议 v1 判活词表。 */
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

/** 无血缘信息时与 SessionView 同序：前台活跃优先于后台待唤醒。 */
export function livenessOf({ active = false, parked = false } = {}) {
  return active === true ? LIVENESS.active : parked === true ? LIVENESS.parked : LIVENESS.inactive;
}
