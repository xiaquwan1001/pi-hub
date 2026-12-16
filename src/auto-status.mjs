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
/** 本文件认识的 contract 版本；插件侧语义变了就 fail-open，而不是按旧字段误判。 */
export const REQUIRED_AUTO_CONTRACT_VERSION = 1;

function contractVersionOf(mod) {
  if (!mod || typeof mod !== "object") return null;
  for (const key of ["AUTO_CONTRACT_VERSION", "AUTO_API_VERSION", "CONTRACT_VERSION"]) {
    if (mod[key] !== undefined) return mod[key];
  }
  return null;
}

/**
 * 建一个 auto-status 解析器（测试可注入 requireImpl / spec / expectedVersion）。
 * @param {{requireImpl?:Function, spec?:string, expectedVersion?:number}} [opts]
 */
export function createAutoStatus({
  requireImpl = createRequire(import.meta.url),
  spec = AUTO_CONTRACT_SPEC,
  expectedVersion = REQUIRED_AUTO_CONTRACT_VERSION,
} = {}) {
  let mod = null;
  let status = "";
  try {
    mod = requireImpl(spec);
  } catch (err) {
    status = `resolve-failed(${err?.code ?? err?.message ?? "error"})`;
  }
  if (mod) {
    const got = contractVersionOf(mod);
    if (Number(got) !== Number(expectedVersion)) {
      status = `api-mismatch(${got ?? "none"}, want ${expectedVersion})`;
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
