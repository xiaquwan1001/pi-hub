import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { HOME } from "./config.mjs";

/**
 * 与 `~/.pi/agent/extensions/session-lock.ts` 同一个锁命名空间：
 * `<agentDir>/session-locks/<sha256(realpath(session))>.lock/{owner.json}`
 *
 * 目的：hub 占住会话时，桌面 TUI 的 session-lock 扩展会把输入拦下；反过来，
 * 桌面 TUI 开着某会话时，hub 拒绝 attach（否则两个写者会各按旧 leafId 追加，
 * 长出一棵两叉树；compaction 的整文件重写还会抹掉对方条目）。
 *
 * 语义照抄扩展：只在**能证明**另一个活进程持锁时才判冲突，其余一律 fail-open
 * （跨主机/owner.json 残缺/boot_id 不同 → 自行判断为可回收或放行）。
 */
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(HOME, ".pi", "agent");
const HOST = os.hostname();
const ENABLED = process.env.PI_HUB_NO_SESSION_LOCK !== "1";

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

let cachedIdentity = null;

/** hub 进程自身的身份；锁里记录的 pid 是**实际写者**（pi 子进程），见 claim()。 */
export function identity() {
  if (!cachedIdentity) {
    cachedIdentity = {
      v: 1,
      pid: process.pid,
      host: HOST,
      bootId: readBootId(),
      startTicks: readStartTicks(process.pid),
      instanceId: crypto.randomUUID(),
    };
  }
  return cachedIdentity;
}

export function lockDirFor(sessionFile) {
  const canonical = (() => {
    try {
      return fs.realpathSync(sessionFile);
    } catch {
      return path.resolve(sessionFile);
    }
  })();
  const hash = crypto.createHash("sha256").update(canonical).digest("hex");
  return path.join(AGENT_DIR, "session-locks", `${hash}.lock`);
}

function readOwner(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "owner.json"), "utf8"));
  } catch {
    return null;
  }
}

function classify(owner) {
  const me = identity();
  if (owner.instanceId === me.instanceId) return { kind: "self", reason: "held by this hub process" };
  if (owner.host !== HOST) return { kind: "unknown", reason: `owner on another host (${owner.host})` };
  if (owner.bootId && owner.bootId === me.bootId && !isAlive(owner.pid)) return { kind: "dead", reason: `pid ${owner.pid} is gone` };
  if (owner.bootId !== me.bootId) return { kind: "dead", reason: "host rebooted since lock was taken" };
  if (!isAlive(owner.pid)) return { kind: "dead", reason: `pid ${owner.pid} is gone` };
  if (owner.startTicks && owner.startTicks !== readStartTicks(owner.pid)) return { kind: "dead", reason: `pid ${owner.pid} was reused` };
  return { kind: "live", reason: `pid ${owner.pid} is alive` };
}

/** 只读探测：不创建、不回收。 */
export function peek(sessionFile) {
  if (!ENABLED) return { state: "disabled", dir: null, owner: null, reason: "PI_HUB_NO_SESSION_LOCK=1" };
  const dir = lockDirFor(sessionFile);
  if (!fs.existsSync(dir)) return { state: "none", dir, owner: null, reason: "no lock" };
  const owner = readOwner(dir);
  if (!owner || typeof owner.pid !== "number") return { state: "unknown", dir, owner: null, reason: "owner.json missing or malformed" };
  const verdict = classify(owner);
  return { state: verdict.kind, dir, owner, reason: verdict.reason };
}

/**
 * 认领锁（mkdir 原子抢占）。返回 {ok, dir, reason}。
 *
 * `writerPid` 必传实际写盘进程（pi 子进程）的 pid：锁的存活判定必须反映"谁在写"，
 * 否则 hub 被 SIGKILL 后锁会被判死回收，而孤儿 pi 子进程还在写 —— 正是要防的串台。
 */
export function claim(sessionFile, { writerPid } = {}) {
  if (!ENABLED) return { ok: true, dir: null, reason: "disabled" };
  const dir = lockDirFor(sessionFile);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
      fs.mkdirSync(dir, { mode: 0o700 });
      const writer = writerPid ?? process.pid;
      const owner = {
        ...identity(),
        pid: writer,
        startTicks: readStartTicks(writer),
        hubPid: process.pid,
        source: "pi-hub",
        sessionFile,
        acquiredAt: new Date().toISOString(),
      };
      fs.writeFileSync(path.join(dir, "owner.json"), `${JSON.stringify(owner, null, 2)}\n`, { mode: 0o600 });
      return { ok: true, dir, reason: "claimed" };
    } catch (error) {
      if (error.code !== "EEXIST") return { ok: false, dir, reason: String(error) };
    }
    const owner = readOwner(dir);
    if (!owner || typeof owner.pid !== "number") return { ok: false, dir, reason: "owner.json missing or malformed" };
    const verdict = classify(owner);
    if (verdict.kind === "self") return { ok: true, dir, reason: "already ours" };
    if (verdict.kind === "live") return { ok: false, dir, reason: verdict.reason, owner };
    if (verdict.kind === "unknown") return { ok: false, dir, reason: verdict.reason, owner };
    // dead → 回收后重试
    try {
      fs.rmSync(path.join(dir, "owner.json"), { force: true });
      fs.rmdirSync(dir);
    } catch {
      // 别人抢先回收，下一轮再判
    }
  }
  return { ok: false, dir, reason: "gave up after 3 attempts" };
}

export function release(dir) {
  if (!dir) return;
  try {
    const owner = readOwner(dir);
    if (owner && owner.instanceId === identity().instanceId) {
      fs.rmSync(path.join(dir, "owner.json"), { force: true });
      fs.rmdirSync(dir);
    }
  } catch {
    // ignore
  }
}