/**
 * 内置的最小会话锁 —— 没装 `pi-session-lock` 插件时的降级实现。
 *
 * 为什么要有它：pi-hub 的唯一硬要求是「同一个 session .jsonl 只有一个写者」，
 * 而插件只是这个判定的*首选*实现（它还带让锁/fork 策略）。全新机器上没装插件时
 * 不能因此让 `pi-hub doctor` / `pi-hub serve` 崩掉，所以这里保留最小的一份。
 *
 * 与插件**共用同一个命名空间**：`<agentDir>/session-locks/<sha256(realpath(session))>.lock/owner.json`，
 * 装了插件之后两边看到的是同一把锁，可以互相判活。判定口径也只保留插件文档里的那几条：
 *   1. mkdir 的 O_EXCL 语义给出原子认领（并发抢锁只有一个成功）
 *   2. owner.json 记录**实际写盘进程**的 pid / starttime / boot_id（hub 代管时是 pi 子进程）
 *   3. 只有能证明 owner 已死（pid 没了 / pid 被复用 / 关机重启）才回收，其余一律 fail-open
 * 降级不放宽互斥：抢到手的锁靠 mkdir 原子性保证，不依赖任何进程内状态。
 * 删掉的是插件的额外策略（yield 请求、paseo 轮次、follow 转发），那些不影响互斥。
 *
 * 落盘协议（目录命名 / owner.json 字段 / 判定取值）**不在本文件里定义**：
 * 常量与路径计算统一来自 `lock-protocol.mjs`，与插件的差异由
 * `test/lock-conformance.mjs` 用同一批夹具逐条比对（漂了就红）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
  IDENTITY_KEY,
  canonicalSessionPath,
  lockDirFor as protocolLockDirFor,
  ownerPath,
  resolveAgentDir,
} from "./lock-protocol.mjs";

const HOST = os.hostname();

/** 与插件同一个 globalThis 键：真插件与 fallback 同进程加载时不会互相判成「别人」。 */
const IDENTITY = IDENTITY_KEY;

/** 锁根目录的解析口径与协议同源（生产代码在本文件内不再自带一份）。 */
export { resolveAgentDir };

/** 逃生阀：`PI_SESSION_LOCK=off`（插件口径）/ `PI_HUB_NO_SESSION_LOCK=1` 都关锁。 */
export function enabled() {
  if ((process.env.PI_SESSION_LOCK ?? "").toLowerCase() === "off") return false;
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

/** 与插件逐字一致的锁目录（协议实现只有 `lock-protocol.mjs` 一份）。 */
export const lockDirFor = protocolLockDirFor;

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
 * @param {{agentDir?:string, writerPid?:number, source?:string}} [opts]
 *   writerPid = 实际写盘进程（hub 传 pi 子进程 pid；不传则记自身）
 * @returns {{ok:boolean, state:"owned"|"conflict"|"unknown"|"off", dir:string|null, reason:string, owner?:any}}
 */
export function claim(sessionFile, opts = {}) {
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
        source: opts.source ?? "pi-hub-fallback",
        // 与插件同口径：`idleYield` 是给桌面扩展看的「空闲就会让锁」标记（漏了它，桌面只能看到
        // 「被占着」而不知道对面会松手，冲突提示就退化成硬拦）。
        ...(opts.idleYield ? { idleYield: true } : {}),
        // 与插件同口径：记规范绝对路径（相对路径在这里就消掉，读方不必知道调用者的 cwd）。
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
export function peek(sessionFile, opts = {}) {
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
