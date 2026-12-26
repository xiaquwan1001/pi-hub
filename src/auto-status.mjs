/**
 * pi-auto 状态只读客户端（判活联动，唯一真源 = `pi-auto-unattended/contract`）。
 *
 * 为什么单独一个文件：hub 的「可回收空闲」判定（registry 的 reap/evictIdle）与 /v1/sessions 行、
 * SSE 帧的 `parked` 都只读这一个口径；pi-auto 的状态文件形状（session-<pid>.json / timers / bg）
 * 由插件侧 contract 解释，hub **不复制**任何字段表（与 `pi-mailbox/contract`、`pi-session-integrity/core` 同先例）。
 *
 * 降级（fail-open，方向 = 现状）：contract 解析不到 / 版本不符 / 坏 JSON / pid 复用或会话身份不符
 * ⇒ `parked=false`（照旧允许空闲回收），绝不因插件没装或读坏而误免回收；`AUTO_STATUS` 暴露诊断。
 * 依赖注入面只给测试（假 contract）；真实路径走边界 `contracts.mjs` 的 `loadAutoContract`。
 *
 * v3 additive（plugin-state-sync-r2 Q7）：`waiting` + `expectWake[]`（待唤醒条目，deadline 可为 null）。
 * T9 迁移（maintenance-slim-r2）：contract v4 起，归一/阈值/回收策略（normalizeAutoDetail /
 * activeExpectWakeOf / isStaleWaiting / parkedStateOf / isStaleParked / parkedExemptOf / wakeTimesOf）
 * 的唯一真源已迁到插件侧 `pi-auto-unattended/contract`，hub 这里只做薄调用（阈值仍以 hub 配置 env 覆盖为准）；
 * 缺包 / 版本 < 4 / 导出不全一律 fail-open（策略函数返回 fail-open 形状），退回旧布尔 `parked()` 口径。
 * 插件包在 `package.json#devDependencies`（不随 hub 发布安装）。
 */
import { OFF_IDLE_MS, PARKED_GRACE_MS, WAITING_GRACE_MS } from "./config.mjs";
import { AUTO_CONTRACT_SPEC, loadAutoContract } from "./plugin-boundary/contracts.mjs";

/** 契约子路径（纯 Node 可 require 的 .mjs）；唯一解析入口在 contracts.mjs。 */
export { AUTO_CONTRACT_SPEC };
/** 兼容旧引用的最小契约版本（`plugin-core-api` 仍按它核对装上的依赖）。 */
export const REQUIRED_AUTO_CONTRACT_VERSION = 1;
/**
 * 本文件认识的 contract 版本：
 *   - v1：`parked/keepAlive/pendingTimers/pendingBg/idleDueAt`（旧字段）；
 *   - v2：additive 只增 `pendingWork/inactive/nextWakeAt`，旧字段全保留（dispatch-r12 §1.2）；
 *   - v3：additive 只增 `waiting` + `expectWake[]`，v2 字段语义不变（plugin-state-sync-r2 Q7）；
 *   - v4：additive 迁入判活/回收策略层（7 个策略函数 + 3 个 grace/off 常量），v1-v3 全保留（T9）。
 * 不在表里的版本（或坏 contract）一律 fail-open，而不是按旧字段误判。
 */
export const SUPPORTED_AUTO_CONTRACT_VERSIONS = Object.freeze([1, 2, 3, 4]);

/** 判活细粒度枚举（dispatch-r12 §1.2，只增字段）。 */
export const LIVENESS = Object.freeze({ active: "active", parked: "parked", inactive: "inactive" });

// ---------- T9：策略层薄调用插件 contract v4（缺失/版本不符 fail-open） ----------
const STRATEGY_FNS = [
  "normalizeAutoDetail",
  "activeExpectWakeOf",
  "isStaleWaiting",
  "parkedStateOf",
  "isStaleParked",
  "parkedExemptOf",
  "wakeTimesOf",
];

function loadAutoStrategy() {
  try {
    const mod = loadAutoContract();
    const version = Number(mod?.AUTO_API_VERSION ?? mod?.AUTO_CONTRACT_VERSION ?? mod?.CONTRACT_VERSION ?? NaN);
    if (!mod || typeof mod !== "object") return { strategy: null, status: "resolve-failed" };
    if (!Number.isFinite(version) || version < 4) return { strategy: null, status: `strategy-unavailable(v${Number.isFinite(version) ? version : "none"})` };
    const missing = STRATEGY_FNS.filter((name) => typeof mod[name] !== "function");
    if (missing.length) return { strategy: null, status: `strategy-incomplete(${missing.join(",")})` };
    return { strategy: mod, status: "ok" };
  } catch (err) {
    return { strategy: null, status: `resolve-failed(${err?.code ?? err?.message ?? "error"})` };
  }
}

const STRATEGY_LOAD = loadAutoStrategy();
const STRATEGY = STRATEGY_LOAD.strategy;
/** 策略薄调用状态（诊断用；`ok` 或失败原因）。 */
export const AUTO_STRATEGY_STATUS = STRATEGY_LOAD.status;

function failOpenDetail() {
  return {
    available: false,
    parked: false,
    keepAlive: false,
    pendingTimers: 0,
    pendingBg: 0,
    pendingWork: false,
    waiting: false,
    inactive: true,
    idleDueAt: null,
    nextWakeAt: null,
    baseNextWakeAt: null,
    expectWake: [],
    reasons: [],
    timerDueAts: [],
    bgDeadlines: [],
  };
}

/** 归一 contract 输出为 hub 消费的派生字段（v4 策略来自插件 contract；缺策略 fail-open）。 */
export function normalizeAutoDetail(res) {
  if (!STRATEGY) return failOpenDetail();
  return STRATEGY.normalizeAutoDetail(res);
}

/** 有效 `expectWake` 条目（默认宽限取 hub 配置 `WAITING_GRACE_MS`，可被 env 覆盖）。 */
export function activeExpectWakeOf(detail, now = Date.now(), waitingGraceMs = WAITING_GRACE_MS) {
  if (!STRATEGY) return [];
  return STRATEGY.activeExpectWakeOf(detail, now, waitingGraceMs);
}

/** stale waiting：有 expectWake 条目且全部逾期（宽限默认取 hub 配置 `WAITING_GRACE_MS`）。 */
export function isStaleWaiting(detail, now = Date.now(), waitingGraceMs = WAITING_GRACE_MS) {
  if (!STRATEGY) return false;
  return STRATEGY.isStaleWaiting(detail, now, waitingGraceMs);
}

/** 展示与回收共用的唯一判据（策略来自插件 contract；阈值默认取 hub 配置 env）。 */
export function parkedStateOf(detail, now = Date.now(), opts = {}) {
  if (!STRATEGY) return { parked: false, exempt: false, thresholdOverride: null, staleWaiting: false, staleParked: false, failOpen: true };
  const args = {
    parkedGraceMs: opts?.parkedGraceMs ?? PARKED_GRACE_MS,
    waitingGraceMs: opts?.waitingGraceMs ?? WAITING_GRACE_MS,
    offIdleMs: opts?.offIdleMs ?? OFF_IDLE_MS,
  };
  return STRATEGY.parkedStateOf(detail, now, args);
}

/** 回收豁免判据（策略来自插件 contract）。 */
export function parkedExemptOf(detail, now = Date.now(), waitingGraceMs = WAITING_GRACE_MS) {
  if (!STRATEGY) return null;
  return STRATEGY.parkedExemptOf(detail, now, waitingGraceMs);
}

/** detail 里所有已知唤醒时刻（ms）（策略来自插件 contract）。 */
export function wakeTimesOf(detail) {
  if (!STRATEGY) return [];
  return STRATEGY.wakeTimesOf(detail);
}

/** stale parked（策略来自插件 contract；grace 默认取 hub 配置 env）。 */
export function isStaleParked(detail, now = Date.now(), graceMs = PARKED_GRACE_MS, waitingGraceMs = WAITING_GRACE_MS) {
  if (!STRATEGY) return false;
  return STRATEGY.isStaleParked(detail, now, graceMs, waitingGraceMs);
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
 * 默认接受 contract v1-v4；显式 `expectedVersion` 时只认那一版（单测旧样本用）。
 * @param {{requireImpl?:Function, spec?:string, expectedVersion?:number|null, supportedVersions?:number[]}} [opts]
 */
export function createAutoStatus({
  requireImpl = loadAutoContract,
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
    /** `parked` 布尔（与回收同一份归一 detail；任何异常/身份不符 fail-open false）。 */
    parked(input) {
      return normalizeAutoDetail(this.describeSession(input)).parked;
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

/**
 * 行是否 parked（仅 live 行；contract 不可用/pid 缺失/身份不符 ⇒ false）。
 * D2：展示与回收同一口径 —— 有归一 detail 时走 `parkedStateOf`（stale waiting ⇒ parked=false）；
 * 只有旧布尔 `parked()` 的 impl（legacy）行为不变，直接透传布尔。
 * `opts` 透传 `waitingGraceMs`/`parkedGraceMs`（createHubServer 注入）。
 */
export function isRowParked(row, now = Date.now(), impl = autoStatus, opts = {}) {
  if (!row || row.live === false) return false;
  const input = autoInputFromRow(row, now);
  if (!input.pid || !input.sessionId) return false;
  const detail = rowAutoDetail(row, now, impl);
  if (detail) {
    const state = parkedStateOf(detail, now, opts);
    if (!state.failOpen) return state.parked === true;
  }
  // legacy：只有旧布尔 parked() 的 impl（无 detail/describeSession）保持旧行为。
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
