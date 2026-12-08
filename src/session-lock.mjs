/**
 * 会话锁 —— hub 的**唯一实现**（内置）。
 *
 * 为什么必须有它：pi-hub 的唯一硬要求是「同一个 session .jsonl 只有一个写者」。pi 1.8 没有
 * 原生会话锁，所以 hub 自己按一份**落盘协议**（`lock-protocol.mjs`）抢锁，多端/多进程互斥全靠它。
 * 三条不变量（删任何一条都会让两个写者同时写一个文件）：
 *   1. mkdir 的 O_EXCL 语义给出原子认领（并发抢锁只有一个成功）
 *   2. owner.json 记录**实际写盘进程**的 pid / starttime / boot_id（hub 代管时是 pi 子进程）
 *   3. 只有能证明 owner 已死（pid 没了 / pid 被复用 / 关机重启）才回收，其余一律 fail-open
 *
 * 落盘协议（目录命名 / owner.json 字段 / 判定取值）不在本文件里定义：常量与路径计算统一来自
 * `lock-protocol.mjs`，所以锁目录对外是稳定契约（运维删锁、跨版本判活都读它）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { IDENTITY_KEY, canonicalSessionPath, lockDirFor as protocolLockDirFor, ownerPath } from "./lock-protocol.mjs";
import { readOwner as readSessionOwner } from "./session-owner.mjs";

const HOST = os.hostname();

/** 同进程身份复用键（同一份 `Symbol.for`，多次 import / 扩展 reload 不改 instanceId）。 */
const IDENTITY = IDENTITY_KEY;

// ---------------------------------------------------------------------------
// 上报面（`/v1/health.sessionLockInfo`、`serve` banner、`doctor`、`status`）
// ---------------------------------------------------------------------------
// 内置实现是唯一实现：`source` 固定 "builtin"，其余「用了哪份外部实现（路径/版本/原因/提示）」
// 的字段保留键名、值固定 null —— 老客户端读 `sessionLockInfo.*` 不会崩。

/** 锁来源：恒为 "builtin"。 */
export const lockSource = "builtin";
/** 外部实现的 core 路径：内置实现没有这一层，恒 null。 */
export const corePath = null;
/** 外部实现的版本：恒 null。 */
export const pluginVersion = null;
/** 外部实现声明的 core API 版本：恒 null。 */
export const coreApiVersion = null;
/** hub 能消费的 core API 版本：已无消费方，恒 null。 */
export const supportedCoreApi = null;
/** 「没用上外部实现」的原因：内置实现就是唯一实现，恒 null。 */
export const lockReason = null;
/** 「要不要装」的可操作提示：已无对象，恒 null。 */
export const lockHint = null;
/** 配置错误（指到坏路径）：已无指针可配，恒 null。 */
export const explicitPointerError = null;

/** 逃生阀：`PI_HUB_NO_SESSION_LOCK=1` 关锁（锁操作退化 state:"off"，不做互斥）。 */
function enabled() {
  if (process.env.PI_HUB_NO_SESSION_LOCK === "1") return false;
  return true;
}

/**
 * 本平台的判活能力（doctor 打印；不影响互斥强度）。
 *
 * Linux 有 /proc：能拿到 boot_id 与 starttime，可以识别「pid 被复用」和「重启过」。
 * 其他平台（Windows/macOS）没有等价节点：boot_id 读不到就留空（跳过重启判定），
 * starttime 留空（跳过 pid 复用判定），只剩 pid 存活这一条 —— 仍能证明「已死」，
 * 但判错方向永远是 fail-open（宁可判 unknown 也不误判 dead），互斥不受影响。
 */
export function capabilities() {
  const linux = process.platform === "linux";
  return {
    platform: process.platform,
    bootId: linux,
    startTicks: linux,
    note: linux
      ? null
      : `${process.platform} 没有 /proc：只按 pid 存活判死，pid 复用与重启检测不可用（互斥口径不变）`,
  };
}

function readBootId() {
  try {
    return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return "";
  }
}

function readStartTicks(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    // 字段从 "pid (comm) " 之后从 #3(state) 开始；starttime 是 #22 → 下标 19。
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return rest[19] ?? "";
  } catch {
    return "";
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/** 本进程的稳定身份（Symbol 复用：同进程多次 import / 扩展 reload 不改 instanceId）。 */
export function identity() {
  const g = globalThis;
  if (!g[IDENTITY]) {
    g[IDENTITY] = {
      v: 1,
      pid: process.pid,
      host: HOST,
      bootId: readBootId(),
      startTicks: readStartTicks(process.pid),
      instanceId: crypto.randomUUID(),
    };
  }
  return g[IDENTITY];
}

/** 锁目录（协议实现只有 `lock-protocol.mjs` 一份）。 */
export const lockDirFor = protocolLockDirFor;

/** 读锁协议 `owner.json`（`<dir>/owner.json`）；坏文件返回 null。 */
export function readOwner(dir) {
  try {
    return JSON.parse(fs.readFileSync(ownerPath(dir), "utf8"));
  } catch {
    return null;
  }
}

/** live = 证明有另一个活进程；dead = 证明所有者已消失；unknown = 说不清（→ fail-open）。 */
export function classify(owner) {
  const me = identity();
  if (owner?.instanceId === me.instanceId) return { kind: "self", reason: "owned by this process" };
  if (owner?.host !== HOST) return { kind: "unknown", reason: `owner on another host (${owner?.host})` };
  if (owner?.bootId !== me.bootId) return { kind: "dead", reason: "host rebooted since lock was taken" };
  if (typeof owner?.pid !== "number") return { kind: "unknown", reason: "owner has no pid" };
  if (!isAlive(owner.pid)) return { kind: "dead", reason: `pid ${owner.pid} is gone` };
  if (owner.startTicks && owner.startTicks !== readStartTicks(owner.pid))
    return { kind: "dead", reason: `pid ${owner.pid} was reused (starttime mismatch)` };
  return { kind: "live", reason: `pid ${owner.pid} is alive` };
}

/**
 * 认领锁：mkdir 的 O_EXCL 语义是唯一原子点；死锁回收后重试（最多 3 次）。
 *
 * @param {string} sessionFile
 * @param {{agentDir?:string, writerPid?:number, source?:string, idleYield?:boolean}} [opts]
 *   writerPid = 实际写盘进程（hub 传 pi 子进程 pid；不传则记自身）
 * @returns {{ok:boolean, state:"owned"|"conflict"|"unknown"|"off", dir:string|null, reason:string, owner?:any}}
 */
function claimLock(sessionFile, opts = {}) {
  if (!enabled()) return { ok: true, state: "off", dir: null, reason: "disabled" };
  const dir = lockDirFor(sessionFile, opts);
  const me = identity();
  const writer = opts.writerPid ?? me.pid;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    let taken = false;
    try {
      fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
      fs.mkdirSync(dir, { mode: 0o700 });
      taken = true;
    } catch (error) {
      if (error.code !== "EEXIST") return { ok: false, state: "unknown", dir, reason: String(error) };
    }
    if (taken) {
      const owner = {
        ...me,
        pid: writer,
        startTicks: readStartTicks(writer),
        source: opts.source ?? "pi-hub",
        // `idleYield` 是「空闲就会让锁」标记：读方看到它就知道对面只是这一轮在写，冲突提示才不至于退化成硬拦。
        ...(opts.idleYield ? { idleYield: true } : {}),
        // 记规范绝对路径（相对路径在这里就消掉，读方不必知道调用者的 cwd）。
        sessionFile: canonicalSessionPath(sessionFile),
        acquiredAt: new Date().toISOString(),
      };
      // hub 代管时 pid 是 pi 子进程：hub 被 SIGKILL 后子进程也走了，锁随之判死；
      // ownerPid 只为排查「谁认领的」。
      if (me.pid !== writer) owner.ownerPid = me.pid;
      try {
        fs.writeFileSync(ownerPath(dir), `${JSON.stringify(owner, null, 2)}\n`, { mode: 0o600 });
      } catch (error) {
        // 目录建了但 owner.json 写不进去：清掉，别留一把谁也认不出的锁。
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          /* best effort */
        }
        return { ok: false, state: "unknown", dir, reason: `owner.json write failed: ${error.message}` };
      }
      return { ok: true, state: "owned", dir, reason: "claimed", owner };
    }
    const owner = readOwner(dir);
    if (!owner || typeof owner.pid !== "number") {
      return { ok: false, state: "unknown", dir, reason: "owner.json missing or malformed" };
    }
    const verdict = classify(owner);
    if (verdict.kind === "self") return { ok: true, state: "owned", dir, reason: "already ours", owner };
    if (verdict.kind === "unknown") return { ok: false, state: "unknown", dir, reason: verdict.reason, owner };
    if (verdict.kind === "live") return { ok: false, state: "conflict", dir, reason: verdict.reason, owner };
    // dead → 回收后重试
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      return { ok: false, state: "unknown", dir, reason: "stale lock could not be removed" };
    }
  }
  return { ok: false, state: "unknown", dir, reason: "lock reclaim retried 3x" };
}

/** 只读探测：不创建、不回收（DELETE ?delete=1 的 409 前置检查用）。 */
function peekLock(sessionFile, opts = {}) {
  if (!enabled()) return { state: "off", dir: null, owner: null, reason: "disabled" };
  const dir = lockDirFor(sessionFile, opts);
  if (!fs.existsSync(dir)) return { state: "none", dir, owner: null, reason: "no lock" };
  const owner = readOwner(dir);
  if (!owner || typeof owner.pid !== "number") {
    return { state: "unknown", dir, owner: null, reason: "owner.json missing or malformed" };
  }
  const verdict = classify(owner);
  return { state: verdict.kind, dir, owner, reason: verdict.reason };
}

/** 只释放自己持有的锁（按 instanceId 认），绝不误删别人的。 */
export function release(dir) {
  if (!dir) return;
  try {
    const owner = readOwner(dir);
    if (owner && owner.instanceId === identity().instanceId) fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

/**
 * 两套「owner」文件，不要混：
 *   - **主人指针**（`<agentDir>/session-integrity/owners/<key>.owner.json`）
 *     —— 桌面 pi / hub 的子 pi 都会写，是本模块判「有活主人」的第一真源；内部用 `readSessionOwner`
 *     （import 自 `session-owner.mjs`）读它，**本模块不写**。
 *   - **锁协议 owner.json**（`<agentDir>/session-locks/<key>.lock/owner.json`，`lock-protocol.mjs` 定义）
 *     —— 本文件 `claim` 写它、`peek` 读它；导出名 `readOwner` 指的是这一份。
 */
function ownerHolder(file, writerPid) {
  if (!file) return null;
  const state = readSessionOwner(file);
  if (!state.alive || !state.owner) return null;
  if (state.owner.pid === writerPid || state.owner.pid === process.pid) return null;
  return state.owner;
}

/** 只读探测：活主人优先报 live（`source: "integrity"`），否则走锁协议 peek。 */
export function peek(sessionFile, opts = {}) {
  const owner = ownerHolder(sessionFile, opts.writerPid);
  if (owner) {
    return {
      state: "live",
      dir: null,
      owner,
      source: "integrity",
      reason: `owned by live pi pid ${owner.pid} (session-integrity owner pointer)`,
    };
  }
  return peekLock(sessionFile, opts);
}

/** 认领：活主人优先判 conflict，否则走锁协议 claim。 */
export function claim(sessionFile, opts = {}) {
  const owner = ownerHolder(sessionFile, opts.writerPid);
  if (owner) {
    return {
      ok: false,
      state: "conflict",
      dir: null,
      owner,
      source: "integrity",
      reason: `owned by live pi pid ${owner.pid} (session-integrity owner pointer)`,
    };
  }
  return claimLock(sessionFile, opts);
}
