/**
 * pi-auto 状态只读客户端（判活联动，唯一真源 = `pi-auto-unattended/contract`）。
 *
 * 为什么单独一个文件：hub 的「可回收空闲」判定（registry 的 reap/evictIdle）与 /v1/sessions 行、
 * SSE 帧的 `parked` 都只读这一个口径；pi-auto 的状态文件形状（session-<pid>.json / timers / bg）
 * 由插件侧 contract 解释，hub **不复制**任何字段表（与 `pi-mailbox/contract`、`pi-session-integrity/core` 同先例）。
 *
 * 降级（fail-open，方向 = 现状）：contract 解析不到 / 版本不符 / 坏 JSON / pid 复用或会话身份不符
 * ⇒ `parked=false`（照旧允许空闲回收），绝不因插件没装或读坏而误免回收；`AUTO_STATUS` 暴露诊断。
 * 依赖注入面只给测试（假 contract）；真实路径是 require("pi-auto-unattended/contract")。
 */
import { createRequire } from "node:module";

/** 契约子路径（与 pi-mailbox/contract 同类：纯 Node 可 require 的 .mjs）。 */
export const AUTO_CONTRACT_SPEC = "pi-auto-unattended/contract";
/** 兼容旧引用的最小契约版本（`plugin-core-api` 仍按它核对装上的依赖）。 */
export const REQUIRED_AUTO_CONTRACT_VERSION = 1;
/**
 * 本文件认识的 contract 版本（dispatch-r12 §1.2）：
 *   - v1：`parked/keepAlive/pendingTimers/pendingBg/idleDueAt`（旧字段）；
 *   - v2：additive 只增 `pendingWork/inactive/nextWakeAt`，旧字段全保留。
 * 不在表里的版本（或坏 contract）一律 fail-open，而不是按旧字段误判。
 */
export const SUPPORTED_AUTO_CONTRACT_VERSIONS = Object.freeze([1, 2]);

/** 判活细粒度枚举（dispatch-r12 §1.2，只增字段）。 */
export const LIVENESS = Object.freeze({ active: "active", parked: "parked", inactive: "inactive" });

/**
 * 把 contract 返回的 v1/v2 形状归一成消费方要的派生字段（缺字段按 v1 旧字段派生）。
 * `parked` 仍以 contract 自己的 `parked===true` 为准（旧字段不可推导时 fail-open false）。
 */
export function normalizeAutoDetail(res) {
  if (!res || typeof res !== "object") {
    return {
      available: false,
      parked: false,
      keepAlive: false,
      pendingTimers: 0,
      pendingBg: 0,
      pendingWork: false,
      inactive: true,
      idleDueAt: null,
      nextWakeAt: null,
      timerDueAts: [],
      bgDeadlines: [],
    };
  }
  const keepAlive = res.keepAlive === true;
  const pendingTimers = Number.isFinite(res.pendingTimers) ? res.pendingTimers : 0;
  const pendingBg = Number.isFinite(res.pendingBg) ? res.pendingBg : 0;
  const pendingWork = typeof res.pendingWork === "boolean" ? res.pendingWork : pendingTimers > 0 || pendingBg > 0;
  const parked = res.parked === true;
  const inactive = typeof res.inactive === "boolean" ? res.inactive : !keepAlive && !pendingWork;
  const idleDueAt = typeof res.idleDueAt === "string" && res.idleDueAt ? res.idleDueAt : null;
  const nextWakeAt = typeof res.nextWakeAt === "string" && res.nextWakeAt ? res.nextWakeAt : idleDueAt;
  const problem = typeof res.problem === "string" ? res.problem : "";
  // contract 不可用/身份不符（found:false 或 problem 非空）≠「用户显式 off」：回收按普通 IDLE_MS fail-open。
  const available = res.found !== false && !problem;
  const times = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" || typeof x === "number") : []);
  return {
    available,
    parked,
    keepAlive,
    pendingTimers,
    pendingBg,
    pendingWork,
    inactive,
    idleDueAt,
    nextWakeAt,
    timerDueAts: times(res.timerDueAts),
    bgDeadlines: times(res.bgDeadlines),
  };
}

/**
 * 回收豁免判据（dispatch-r12 §1.2b/§1.2c；P4 #6 裁定修订）：只要**真的还有等待件/用户要求保活**就免回收：
 * `pendingTimers > 0 || pendingBg > 0 || keepAlive`。
 * `keepAlive=true` 即豁免，不再要求 `idleDueAt != null`：pi-auto 6.0.0 起 idle 轻推默认关，`idleDueAt`
 * 通常为空，旧条件会把 keepAlive 且无 timer/bg 的会话按 dead-idle 在 `IDLE_MS` 后回收（违背保活语义）。
 * 显式 off（`keepAlive=false` 且无等待件）仍不豁免。
 * `detail` 为空（contract 不可用/无身份）返回 null，让调用方走 fail-open 的旧布尔口径。
 */
export function parkedExemptOf(detail) {
  if (!detail || typeof detail !== "object") return null;
  const pendingTimers = Number.isFinite(detail.pendingTimers) ? detail.pendingTimers : 0;
  const pendingBg = Number.isFinite(detail.pendingBg) ? detail.pendingBg : 0;
  const keepAlive = detail.keepAlive === true;
  if (pendingTimers > 0 || pendingBg > 0) return true;
  return keepAlive;
}

/** detail 里所有已知唤醒时刻（ms）：idleDueAt / nextWakeAt / 可选 timerDueAts / bgDeadlines。 */
export function wakeTimesOf(detail) {
  const out = [];
  const push = (v) => {
    if (v === null || v === undefined || v === "") return;
    const ms = typeof v === "number" ? v : Date.parse(String(v));
    if (Number.isFinite(ms)) out.push(ms);
  };
  if (!detail || typeof detail !== "object") return out;
  push(detail.idleDueAt);
  push(detail.nextWakeAt);
  if (Array.isArray(detail.timerDueAts)) for (const v of detail.timerDueAts) push(v);
  if (Array.isArray(detail.bgDeadlines)) for (const v of detail.bgDeadlines) push(v);
  return out;
}

/**
 * stale parked（dispatch-r12 §1.2c）：本应被豁免，但所有已知唤醒时刻都已逾期超过 `graceMs`
 * 且没有任何未来唤醒 ⇒ 视为死等（timer/bg 丢了），允许回收。
 * 没有任何时间信息（旧 v1 contract 只有计数）⇒ 证不出 stale，保守返回 false（继续豁免）。
 */
export function isStaleParked(detail, now = Date.now(), graceMs = 5 * 60 * 1000) {
  if (parkedExemptOf(detail) !== true) return false;
  const times = wakeTimesOf(detail);
  if (!times.length) return false;
  if (times.some((t) => t > now)) return false;
  return times.every((t) => now - t > graceMs);
}

/**
 * 会话运行时是否「正在干活」（active 判定优先于 parked）：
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

/** 细粒度判活状态：active 优先；否则 parked=true ⇒ parked，否则 inactive。 */
export function livenessOf({ active = false, parked = false } = {}) {
  if (active === true) return LIVENESS.active;
  return parked === true ? LIVENESS.parked : LIVENESS.inactive;
}

function contractVersionOf(mod) {
  if (!mod || typeof mod !== "object") return null;
  for (const key of ["AUTO_CONTRACT_VERSION", "AUTO_API_VERSION", "CONTRACT_VERSION"]) {
    if (mod[key] !== undefined) return mod[key];
  }
  return null;
}

/**
 * 建一个 auto-status 解析器（测试可注入 requireImpl / spec / expectedVersion / supportedVersions）。
 * 默认接受 contract v1 与 v2；显式 `expectedVersion` 时只认那一版（单测旧样本用）。
 * @param {{requireImpl?:Function, spec?:string, expectedVersion?:number|null, supportedVersions?:number[]}} [opts]
 */
export function createAutoStatus({
  requireImpl = createRequire(import.meta.url),
  spec = AUTO_CONTRACT_SPEC,
  expectedVersion = null,
  supportedVersions = SUPPORTED_AUTO_CONTRACT_VERSIONS,
} = {}) {
  const accepted = (expectedVersion === null || expectedVersion === undefined ? Array.from(supportedVersions) : [expectedVersion]).map(Number);
  let mod = null;
  let status = "";
  try {
    mod = requireImpl(spec);
  } catch (err) {
    status = `resolve-failed(${err?.code ?? err?.message ?? "error"})`;
  }
  if (mod) {
    const got = contractVersionOf(mod);
    if (!accepted.includes(Number(got))) {
      status = `api-mismatch(${got ?? "none"}, want ${accepted.join("|")})`;
      mod = null;
    } else if (typeof mod.describeSession !== "function" && typeof mod.sessionParked !== "function") {
      status = "invalid-contract";
      mod = null;
    } else {
      status = "ok";
    }
  }
  const available = Boolean(mod);
  return {
    status,
    available,
    /** 透传 contract 的 describeSession（不可用/坏结果一律 {parked:false}）；只读，不抛。 */
    describeSession(input) {
      if (!mod) return { parked: false, problem: status || "unavailable" };
      try {
        const res = typeof mod.describeSession === "function" ? mod.describeSession(input) : null;
        if (res && typeof res === "object") return res;
        if (typeof mod.sessionParked === "function") return { parked: mod.sessionParked(input) === true };
        return { parked: false, problem: "bad-result" };
      } catch (err) {
        return { parked: false, problem: `error(${err?.message ?? String(err)})` };
      }
    },
    /** 归一后的判活明细（v1/v2 字段兼容；不可用/异常 fail-open inactive）。 */
    detail(input) {
      return normalizeAutoDetail(this.describeSession(input));
    },
    /** `parked` 布尔（任何异常/身份不符 fail-open false）。 */
    parked(input) {
      const res = this.describeSession(input);
      return res?.parked === true;
    },
  };
}

/** 进程级默认解析器（模块加载时解析一次，同 session-owner/core）。 */
export const autoStatus = createAutoStatus();
export const AUTO_STATUS = autoStatus.status;

/**
 * 把 hub 会话行/快照转换成 contract 的输入（身份 = pid + sessionId + cwd）。
 * pid 缺失/非法 ⇒ 不调用 contract（直接 false，避免把「不知道是谁」当成 parked）。
 */
export function autoInputFromRow(row, now = Date.now()) {
  const sessionId = typeof row?.id === "string" ? row.id : typeof row?.sessionId === "string" ? row.sessionId : "";
  const pidNum = Number(row?.pid);
  const pid = Number.isFinite(pidNum) && pidNum > 0 ? pidNum : null;
  const cwd = typeof row?.cwd === "string" ? row.cwd : "";
  return { pid, sessionId, cwd, now };
}

/** 行是否 parked（仅 live 行；contract 不可用/pid 缺失/身份不符 ⇒ false）。 */
export function isRowParked(row, now = Date.now(), impl = autoStatus) {
  if (!row || row.live === false) return false;
  const input = autoInputFromRow(row, now);
  if (!input.pid || !input.sessionId) return false;
  return impl.parked(input) === true;
}

/**
 * 行级判活明细（registry 回收判据用；fail-open：无 pid/id/不可用 ⇒ null 让调用方走旧布尔口径）。
 * 测试注入的 `impl` 可能只有 describeSession 没有 detail：两者都接受，并统一归一。
 */
export function rowAutoDetail(row, now = Date.now(), impl = autoStatus) {
  if (!row || row.live === false) return null;
  const input = autoInputFromRow(row, now);
  if (!input.pid || !input.sessionId) return null;
  if (typeof impl?.detail === "function") {
    const d = impl.detail(input);
    return d && typeof d === "object" ? d : null;
  }
  if (typeof impl?.describeSession === "function") return normalizeAutoDetail(impl.describeSession(input));
  // 只有旧布尔 `parked()` 的 impl：没有明细可判 keepAlive/pending 与 stale parked，返回 null 走 isParked 布尔口径。
  return null;
}
