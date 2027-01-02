// src/hotupdate.mjs —— 可部署热更新：候选验证 → 切新连接 → 失败回退 → 排空/守护口径。
//
// D32 / HU-2：默认单实例与已有 blue/green 前门都由这一处编排（不各造一份）。
// 约束：
//   · 只交事实（phase/versions/rollback/errorCode/mode/drain/restartId），不把主机路径/命令/日志给客户端；
//   · 单实例先以隔离配置在临时回环端口验证；蓝绿先验实际新色，再翻 ACTIVE；
//   · 切换前必须候选健康且 /v1/health 的 version/installedVersion/webAssetsVersion 与目标一致；缺 web 构建证不成功；
//   · 先持更新锁 + 切换锁，再取 HU-1 写入栅栏，再作最后 canSwitch 判定；决议后到同步翻 ACTIVE/发信号之间无 await；
//     两次采样不排除新请求，没有栅栏/栅栏拒绝一律非终态 busy 延后（旧服务保留）；
//   · canSwitch() 在首次变更前与提交切换前各查一次；缺失、异常、false 或 generation 变化都不得切换；
//   · 排空超时/探活未知/连接数未知不得杀旧任务或把未知当空闲：旧色继续服务并保留，只回报 deferred；
//   · 候选启动失败/探活超时/切后异常都保留或恢复上一可用版本（磁盘备份 + ACTIVE/进程回退）；恢复失败报 rollback_failed；
//   · 显式 PI_HUB_ENABLE_FROZEN_HOTUPDATE=0/false/off 不安装、不切换；
//   · 锁主仍活不得因时间或暂时空文件被抢；死 pid 清理走 breaker 串行；self-reexec 锁 handed off 给 worker 不放开重抢；
//   · 服务模式只由显式 serviceMode 指定（不凭 INVOCATION_ID）；单元操作一律走可注入 runner；
//   · 探针仅回环、保留 TLS 校验；plan 不复制凭据（token 由 worker 从 configDir 读）。
// 本文件仅依赖 node 内建与 ./frozen.mjs（运行期会一起复制到 configDir/hotupdate/runtime/）。
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import https from "node:https";
import { execFile, spawn as spawnDefault } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

import { frozenEnabled } from "./frozen.mjs";

export const PHASES = Object.freeze(["accepted", "installing", "installed", "switching", "succeeded", "failed", "rolled_back", "unconfirmed"]);
export const ERROR_CODES = Object.freeze(["install_failed", "version_mismatch", "switch_failed", "rollback_failed", "busy", "timeout", "unconfirmed", "disabled"]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SAFE_ID = /^[A-Za-z0-9._-]{1,128}$/;

// ---------- 路径口径（与 lib.sh / install.mjs 同一组 env） ----------
export function hotupdatePaths({ configDir, env = process.env } = {}) {
  const home = env.HOME || process.env.HOME || "";
  const bgDir = env.PI_HUB_BG_DIR ? path.resolve(env.PI_HUB_BG_DIR) : path.join(home, ".pi-hub", "bluegreen");
  const activeFile = env.PI_HUB_ACTIVE_FILE ? path.resolve(env.PI_HUB_ACTIVE_FILE) : path.join(bgDir, "ACTIVE");
  const int = (name, fallback) => {
    const value = Number.parseInt(env[name] ?? "", 10);
    return Number.isInteger(value) && value > 0 && value < 65536 ? value : fallback;
  };
  return {
    configDir,
    bgDir,
    activeFile,
    stateDir: path.join(configDir, "hotupdate"),
    lockFile: path.join(configDir, "update.lock"),
    switchLockFile: path.join(bgDir, ".switch.lock"),
    ports: {
      front: int("PI_HUB_FRONT_PORT", 6768),
      blue: int("PI_HUB_BLUE_PORT", 6770),
      green: int("PI_HUB_GREEN_PORT", 6771),
    },
  };
}

function readColourEnvPort(bgDir, colour) {
  try {
    const text = fs.readFileSync(path.join(bgDir, `${colour}.env`), "utf8");
    const m = /^\s*PI_HUB_PORT\s*=\s*(\d+)\s*$/m.exec(text);
    const port = m ? Number(m[1]) : null;
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
  } catch {
    return null;
  }
}

export function colourPort(paths, colour) {
  return readColourEnvPort(paths.bgDir, colour) ?? paths.ports[colour];
}

export function readActiveColour(file) {
  try {
    const value = String(fs.readFileSync(file, "utf8")).trim().toLowerCase();
    return value === "blue" || value === "green" ? value : null;
  } catch {
    return null;
  }
}

function atomicWrite(file, text, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${randomBytes(3).toString("hex")}`;
  fs.writeFileSync(tmp, text, { mode });
  fs.renameSync(tmp, file);
}

function writeActive(file, colour) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${colour}\n`);
  fs.renameSync(tmp, file);
}

const readRaw = (file) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

/** 原子「带内容独占创建」：先写同目录临时文件再 link(2)，别人不会看到空锁文件。 */
function tryCreateExclusiveContent(file, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, content, { mode });
  try {
    fs.linkSync(tmp, file);
    return { ok: true };
  } catch (err) {
    if (err?.code === "EEXIST") return { ok: false, exists: true };
    return { ok: false, exists: false, error: String(err?.message ?? err) };
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
  }
}

// ---------- 进程身份 ----------
function readProcStat(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    const fields = stat.slice(close + 2).split(" ");
    // field 22 (1-based) = starttime → after comm) index 19
    return { starttime: fields[19] ?? null, state: fields[0] ?? null };
  } catch {
    return null;
  }
}

function pidCmdline(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim();
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function killPidVerified(pid, { starttime = null, signal = "SIGTERM", group = false } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (starttime === null || starttime === undefined) return false;
  const stat = readProcStat(pid);
  if (!stat || stat.starttime !== starttime) return false;
  try {
    if (group) process.kill(-pid, signal);
    else process.kill(pid, signal);
    return true;
  } catch {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}

// ---------- 更新互斥锁（CLI / 自动 / 客户端 / 切换共享一份真源） ----------
export function readUpdateLock(configDir) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(configDir, "update.lock"), "utf8"));
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

/**
 * 取得更新互斥锁（0600 文件，原子带内容独占创建）。已被活进程持有 ⇒ 返回 {ok:false, holder}；
 * 持有者死亡（或 pid 已被复用：starttime 不符）才清掉重试一次。**活锁主不因时间被抢**；
 * 空/坏 JSON 文件视为暂时/未知持有，不抢占。清死锁走 breaker 串行，避免两个清理者互删新锁。
 */
export function acquireUpdateLock(configDir, { owner = "update", updateId = null, env = process.env, now = Date.now } = {}) {
  const dir = env?.PI_HUB_CONFIG_DIR || configDir || path.join(env.HOME || "", ".config", "pi-hub");
  const file = path.join(dir, "update.lock");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const token = randomBytes(12).toString("hex");
  const at = now();
  const payload = JSON.stringify({
    owner: String(owner).slice(0, 64),
    pid: process.pid,
    token,
    startedAt: new Date(at).toISOString(),
    at,
    starttime: readProcStat(process.pid)?.starttime ?? null,
    updateId: SAFE_ID.test(String(updateId ?? "")) ? String(updateId) : null,
  });
  const create = () => {
    const r = tryCreateExclusiveContent(file, `${payload}\n`);
    if (r.ok) return { ok: true, handle: { configDir: dir, token, owner: payload.owner } };
    if (r.exists) return { exists: true };
    return { ok: false, error: r.error };
  };
  const first = create();
  if (first.ok) return first;
  if (!first.exists) return first;

  const inspect = () => {
    const raw = readRaw(file);
    if (raw === null) return { missing: true };
    let data = null;
    try {
      data = JSON.parse(raw);
    } catch {
      // fallthrough
    }
    const pid = Number(data?.pid);
    if (!data || typeof data !== "object" || !Number.isInteger(pid) || pid <= 0) {
      return { heldUnknown: true, holder: { owner: "unknown", pid: null } };
    }
    if (!pidAlive(pid)) return { staleDead: true };
    const rec = data.starttime ?? null;
    if (rec) {
      const cur = readProcStat(pid)?.starttime ?? null;
      if (cur && cur !== rec) return { staleDead: true }; // pid 复用：原持有者已死
    }
    return { heldAlive: true, holder: { owner: typeof data.owner === "string" ? data.owner : "unknown", pid } };
  };

  let st = inspect();
  if (st.missing) {
    const r = create();
    if (r.ok) return r;
    if (!r.exists) return r;
    st = inspect();
  }
  if (st.heldAlive) return { ok: false, holder: st.holder };
  if (st.heldUnknown || !st.staleDead) return { ok: false, holder: { owner: "unknown", pid: null } };

  const breaker = `${file}.break`;
  for (let i = 0; i < 2; i += 1) {
    const b = tryCreateExclusiveContent(
      breaker,
      `${JSON.stringify({ pid: process.pid, at: Date.now(), starttime: readProcStat(process.pid)?.starttime ?? null })}\n`,
    );
    if (b.ok) {
      try {
        const cur = inspect();
        if (!cur.staleDead) {
          return { ok: false, holder: cur.holder ?? { owner: "unknown", pid: null } };
        }
        try {
          fs.unlinkSync(file);
        } catch {
          // 已被别人清掉
        }
        const r = create();
        if (r.ok) return r;
        if (r.exists) {
          const h = inspect();
          return { ok: false, holder: h.holder ?? { owner: "unknown", pid: null } };
        }
        return r;
      } finally {
        try {
          fs.unlinkSync(breaker);
        } catch {
          // ignore
        }
      }
    }
    const braw = readRaw(breaker);
    let bd = null;
    try {
      bd = JSON.parse(braw ?? "");
    } catch {
      // ignore
    }
    const bpid = Number(bd?.pid);
    if (Number.isInteger(bpid) && bpid > 0) {
      if (pidAlive(bpid)) return { ok: false, holder: { owner: "lock-recovery", pid: bpid } };
      try {
        fs.unlinkSync(breaker);
      } catch {
        // ignore
      }
      continue;
    }
    return { ok: false, holder: { owner: "lock-recovery", pid: null } };
  }
  return { ok: false, holder: { owner: "lock-recovery", pid: null } };
}

export function releaseUpdateLock(handle) {
  if (!handle?.configDir || !handle?.token) return false;
  const file = path.join(handle.configDir, "update.lock");
  try {
    const existing = JSON.parse(fs.readFileSync(file, "utf8"));
    if (existing?.token !== handle.token) return false;
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

/** 切换锁（与 scripts/hotupdate/switch.sh 的 flock / watchdog 的跳过判断同一份文件）。 */
export function acquireSwitchLock(paths, { execFileImpl = execFileAsync } = {}) {
  fs.mkdirSync(paths.bgDir, { recursive: true });
  const file = paths.switchLockFile;
  const content = `${process.pid}\n`;
  const create = () => tryCreateExclusiveContent(file, content);
  const first = create();
  if (first.ok) return Promise.resolve({ ok: true, file, pid: process.pid });
  if (!first.exists) return Promise.resolve({ ok: false });

  return (async () => {
    let raw = readRaw(file);
    if (raw === null) {
      const r = create();
      if (r.ok) return { ok: true, file, pid: process.pid };
      return { ok: false };
    }
    let trimmed = raw.trim();
    let pid = Number.parseInt(trimmed, 10);
    if (trimmed === "") {
      // 空文件可能是 switch.sh 刚创建/正在交接（或 flock 持有）：一律不抢，返回 busy 让调用方延后。
      return { ok: false, holder: "unknown" };
    } else if (!Number.isInteger(pid) || pid <= 0) {
      return { ok: false, holder: "unknown" };
    } else if (pidAlive(pid)) {
      return { ok: false, holderPid: pid }; // 活 pid 不因时间被抢
    }

    const breaker = `${file}.break`;
    const b = tryCreateExclusiveContent(breaker, `${process.pid}\n`);
    if (!b.ok) return { ok: false, holder: "lock-recovery" };
    try {
      raw = readRaw(file);
      if (raw !== null) {
        trimmed = raw.trim();
        pid = Number.parseInt(trimmed, 10);
        const stillStale = trimmed !== "" && Number.isInteger(pid) && pid > 0 && !pidAlive(pid);
        if (!stillStale) return { ok: false, holderPid: Number.isInteger(pid) ? pid : null };
        try {
          fs.unlinkSync(file);
        } catch {
          // ignore
        }
      }
      const r = create();
      if (r.ok) return { ok: true, file, pid: process.pid };
      return { ok: false };
    } finally {
      try {
        fs.unlinkSync(breaker);
      } catch {
        // ignore
      }
    }
  })();
}

export function releaseSwitchLock(lock) {
  if (!lock?.file) return false;
  try {
    if (fs.readFileSync(lock.file, "utf8").trim() !== String(process.pid)) return false;
    fs.unlinkSync(lock.file);
    return true;
  } catch {
    return false;
  }
}

// ---------- journal（持久化的事实，不落路径/命令/日志） ----------
export function journalPath(configDir, updateId) {
  const id = SAFE_ID.test(String(updateId ?? "")) ? String(updateId) : "latest";
  return path.join(configDir, "hotupdate", `journal-${id}.json`);
}

export function readHotUpdateJournal(configDir, updateId) {
  try {
    return JSON.parse(fs.readFileSync(journalPath(configDir, updateId), "utf8"));
  } catch {
    return null;
  }
}

function sanitizeFacts(facts) {
  const out = {};
  if (facts?.phase && PHASES.includes(facts.phase)) out.phase = facts.phase;
  if (typeof facts?.terminal === "boolean") out.terminal = facts.terminal;
  if (facts?.errorCode === null || ERROR_CODES.includes(facts?.errorCode)) out.errorCode = facts.errorCode ?? null;
  if (facts?.mode === "bluegreen" || facts?.mode === "reexec") out.mode = facts.mode;
  if (facts?.versions && typeof facts.versions === "object") {
    out.versions = {
      target: facts.versions.target ?? null,
      installed: facts.versions.installed ?? null,
      running: facts.versions.running ?? null,
      webAssetsVersion: facts.versions.webAssetsVersion ?? null,
    };
  }
  if (facts?.rollback && typeof facts.rollback === "object") {
    out.rollback = {
      attempted: facts.rollback.attempted === true,
      restoredVersion: facts.rollback.restoredVersion ?? null,
      reasonCode: facts.rollback.reasonCode ?? null,
    };
  }
  if (facts?.drain && typeof facts.drain === "object") {
    out.drain = {
      drained: facts.drain.drained === true,
      deferred: facts.drain.deferred === true,
    };
  }
  if (typeof facts?.restartId === "string" && SAFE_ID.test(facts.restartId)) out.restartId = facts.restartId;
  return out;
}

/** 只给续办使用的内部事实（旧色归属/上一运行版本）；不进入客户端返回值/脱敏字段。 */
function sanitizeInternal(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out = {};
  if (value.oldColour === "blue" || value.oldColour === "green") out.oldColour = value.oldColour;
  if (value.newColour === "blue" || value.newColour === "green") out.newColour = value.newColour;
  if (typeof value.previousVersion === "string" && /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/.test(value.previousVersion)) {
    out.previousVersion = value.previousVersion;
  }
  if (typeof value.switchedAt === "string" && Number.isFinite(Date.parse(value.switchedAt))) out.switchedAt = value.switchedAt;
  return out;
}

function writeJournal(configDir, updateId, facts, internal = null) {
  try {
    const extra = internal && typeof internal === "object" ? sanitizeInternal(internal) : {};
    const body = {
      updateId: SAFE_ID.test(String(updateId ?? "")) ? String(updateId) : null,
      ...sanitizeFacts(facts),
      ...(Object.keys(extra).length ? { internal: extra } : {}),
      at: new Date().toISOString(),
    };
    atomicWrite(journalPath(configDir, updateId), `${JSON.stringify(body, null, 2)}\n`);
  } catch {
    // journal 写失败不毁业务，但调用方仍拿到内存结果
  }
}

// ---------- 版本 / 健康 ----------
export function packageVersionAt(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).version ?? null;
  } catch {
    return null;
  }
}

export function webAssetsVersionAt(dir) {
  for (const rel of ["packages/web/dist/.build.json", "packages/web/.build.json"]) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, rel), "utf8"));
      if (typeof data.version === "string" && data.version) return data.version;
    } catch {
      // next
    }
  }
  return null;
}

export function readConfigToken(configDir) {
  try {
    return String(fs.readFileSync(path.join(configDir, "token"), "utf8")).trim() || null;
  } catch {
    return null;
  }
}

function isLoopbackHost(hostname) {
  const h = String(hostname ?? "").toLowerCase().replace(/^\[|\]$/g, "");
  return h === "127.0.0.1" || h === "::1" || h === "localhost";
}

function loopbackHost(host) {
  const h = String(host ?? "").trim();
  if (!h || h === "0.0.0.0" || h === "::" || h === "[::]") return "127.0.0.1";
  if (isLoopbackHost(h)) return h.includes(":") && !h.startsWith("[") ? `[${h}]` : h;
  return null;
}

/** 支持保留的监听范围：回环与通配（通配经回环探活，但新进程必须按原 host 监听）；其余具名外网卡延后。 */
function bindingSupport(host) {
  const h = String(host ?? "").trim().replace(/^\[|\]$/g, "");
  if (!h || h === "127.0.0.1" || h === "localhost" || h === "::1") return { ok: true, host: h || "127.0.0.1" };
  if (h === "0.0.0.0") return { ok: true, host: "0.0.0.0" };
  if (h === "::") return { ok: true, host: "::" };
  return { ok: false, host: h };
}

function tlsConfigured(configDir, env = {}) {
  if (String(env.PI_HUB_TLS_CERT ?? "").trim() || String(env.PI_HUB_TLS_KEY ?? "").trim()) return true;
  try {
    return (
      fs.existsSync(path.join(configDir, "tls", "cert.pem")) && fs.existsSync(path.join(configDir, "tls", "key.pem"))
    );
  } catch {
    return false;
  }
}

function loopbackBase(host, port) {
  const h = loopbackHost(host);
  if (!h) return null;
  return `http://${h}:${port}`;
}

async function fetchHealth(url, token, timeoutMs = 1500) {
  // 探针仅回环 + 强制新建 TCP 连接（agent:false）；保留 TLS 校验（默认 rejectUnauthorized）。
  let target;
  try {
    target = new URL(`${url}/v1/health`);
  } catch {
    return { ok: false, status: 0, body: null };
  }
  if (!isLoopbackHost(target.hostname)) return { ok: false, status: 0, body: null };
  const lib = target.protocol === "https:" ? https : http;
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const req = lib.request(
      {
        hostname: target.hostname,
        port: target.port || (target.protocol === "https:" ? 443 : 80),
        path: target.pathname + target.search,
        method: "GET",
        agent: false,
        headers: token ? { authorization: `Bearer ${token}` } : {},
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (d) => (text += d));
        res.on("end", () => {
          let body = null;
          try {
            body = JSON.parse(text);
          } catch {
            /* ignore */
          }
          if (res.statusCode !== 200 || !body?.ok) done({ ok: false, status: res.statusCode ?? 0, body });
          else done({ ok: true, status: 200, body });
        });
      },
    );
    req.on("error", () => done({ ok: false, status: 0, body: null }));
    req.setTimeout(Math.max(100, timeoutMs), () => req.destroy(new Error("timeout")));
    req.end();
  });
}

function healthMatches(health, { targetVersion, expectedWebAssets }) {
  if (!health || health.ok !== true) return { ok: false, reasonCode: "switch_failed" };
  const b = health.body ?? {};
  if (b.version !== targetVersion || b.installedVersion !== targetVersion) return { ok: false, reasonCode: "version_mismatch" };
  if (b.versionSkew === true) return { ok: false, reasonCode: "version_mismatch" };
  // Web 构建缺证不得成功：目标构建版本必须是已知字符串，健康回报必须一致且无 skew。
  if (typeof expectedWebAssets !== "string" || !expectedWebAssets) return { ok: false, reasonCode: "version_mismatch" };
  if (b.webAssetsVersion !== expectedWebAssets || b.webAssetsSkew === true) return { ok: false, reasonCode: "version_mismatch" };
  return { ok: true };
}

function oldHealthMatches(health, expectedVersion) {
  if (!health || health.ok !== true) return false;
  const b = health.body ?? {};
  if (typeof expectedVersion === "string" && expectedVersion) {
    if (b.version !== expectedVersion || b.installedVersion !== expectedVersion) return false;
    if (b.versionSkew === true) return false;
    if (typeof b.webAssetsVersion !== "string" || !b.webAssetsVersion) return false;
    if (b.webAssetsSkew === true) return false;
    return true;
  }
  return typeof b.version === "string" && b.version.length > 0;
}

async function waitForHealth(url, token, predicate, { timeoutMs = 15000, pollMs = 200, isCancelled = null } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = { ok: false, status: 0, body: null };
  let lastReason = "timeout";
  for (;;) {
    last = await fetchHealth(url, token, Math.min(1500, Math.max(100, deadline - Date.now())));
    if (last.ok) {
      const check = predicate(last);
      const pass = check === true || (check && typeof check === "object" && check.ok === true);
      if (pass) return { ok: true, health: last, reasonCode: null };
      lastReason = (check && typeof check === "object" && check.reasonCode) || "version_mismatch";
    } else if (last.status && last.status !== 0) {
      lastReason = "switch_failed";
    }
    if (typeof isCancelled === "function" && isCancelled()) return { ok: false, health: last, reasonCode: "busy" };
    if (Date.now() >= deadline) return { ok: false, health: last, reasonCode: lastReason };
    await sleep(Math.min(pollMs, Math.max(10, deadline - Date.now())));
  }
}

// ---------- 端口 / 连接 / 共用配置恢复态 ----------
// 回环端口的独立内核证据（Linux /proc/net/tcp + tcp6）：监听态(0A)与 established(01)分列。
// 两张表缺任一张都不能排除占用（包括双栈监听）。
export function procPortSnapshot(port, { readFile = (file) => fs.readFileSync(file, "utf8") } = {}) {
  const num = Number(port);
  if (!Number.isInteger(num) || num <= 0 || num > 65535) return { known: false, listening: null, established: null };
  const hexPort = num.toString(16).toUpperCase().padStart(4, "0");
  const unknown = { known: false, listening: null, established: null };
  let listening = 0;
  let established = 0;
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text;
    try {
      text = readFile(file);
    } catch {
      return unknown;
    }
    const [header, ...rows] = String(text).trim().split("\n");
    if (!/^sl\s+local_address\s+(?:rem|remote)_address\s+st\s/.test(header)) return unknown;
    for (const line of rows) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 4 || !/^[a-f0-9]+:[a-f0-9]{4}$/i.test(cols[1]) || !/^[a-f0-9]{2}$/i.test(cols[3])) return unknown;
      const local = cols[1].toUpperCase();
      if (!local.endsWith(`:${hexPort}`)) continue;
      const state = String(cols[3] ?? "").toUpperCase();
      if (state === "0A") listening += 1;
      else if (state === "01") established += 1;
    }
  }
  return { known: true, listening, established };
}

function procConnections(port, opts) {
  const snap = procPortSnapshot(port, opts);
  // 读不到 /proc 连接表 ⇒ 未知（null），不得当成 0。
  return snap.known ? snap.established : null;
}

function autoUpdateBootEnabled(configDir, env = {}) {
  const raw = String(env.PI_HUB_AUTO_UPDATE_BOOT ?? "").trim().toLowerCase();
  if (raw === "on" || raw === "1" || raw === "true") return true;
  if (raw === "off" || raw === "0" || raw === "false") return false;
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(configDir, "settings.json"), "utf8"));
    if (settings?.autoUpdate?.boot === true) return true;
  } catch {
    // ignore
  }
  return false;
}

function pendingRecoveryState(configDir) {
  const read = (file) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(configDir, file), "utf8"));
    } catch {
      return null;
    }
  };
  const pending = new Set(["scheduled", "starting", "running"]);
  const restart = read("restart.json");
  if (restart && pending.has(restart.state)) return true;
  const update = read("update.json");
  if (update && pending.has(update.state)) return true;
  try {
    if (fs.existsSync(path.join(configDir, "restart-intent.json"))) return true;
  } catch {
    // ignore
  }
  const interrupted = read("interrupted.json");
  if (interrupted) {
    const rows = Array.isArray(interrupted) ? interrupted : (interrupted.sessions ?? []);
    const at = Date.parse(interrupted.at ?? "");
    const recent = Number.isFinite(at) && Date.now() - at <= 10 * 60 * 1000 && Date.now() >= at - 60_000;
    if (interrupted.intent === "restart" && rows.length && recent) return true;
  }
  return false;
}

// ---------- 安装目录备份 / 恢复 ----------
export function backupInstallDir(installDir, backupDir) {
  fs.rmSync(backupDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(backupDir), { recursive: true, mode: 0o700 });
  fs.cpSync(installDir, backupDir, { recursive: true, dereference: false, errorOnExist: false });
}

export function restoreInstallDir(backupDir, installDir) {
  if (!fs.existsSync(path.join(backupDir, "package.json"))) return false;
  const tmp = `${installDir}.restore-${process.pid}-${Date.now()}`;
  fs.cpSync(backupDir, tmp, { recursive: true, dereference: false });
  fs.rmSync(installDir, { recursive: true, force: true });
  fs.renameSync(tmp, installDir);
  return true;
}

// ---------- 服务适配（serviceMode 只由显式参数指定，不凭 INVOCATION_ID） ----------
function serviceModeOf(options, hooks) {
  const explicit = options?.serviceMode ?? hooks?.serviceMode ?? "process";
  return explicit === "systemd" ? "systemd" : "process";
}

function makeSystemctlRunner(hooks, options) {
  const impl = hooks?.systemctlImpl ?? options?.systemctlImpl;
  if (typeof impl === "function") return impl;
  // 服务管理只允许调用方显式注入的受信 runner；缺失时失败关闭，不偷偷调用真实 systemctl。
  return null;
}

async function runSystemctl(runner, args) {
  try {
    const res = await runner(args);
    const code = res?.code ?? null;
    return { ok: code === 0 && res?.ok !== false, code, stdout: res?.stdout ?? "", stderr: res?.stderr ?? "" };
  } catch (err) {
    return { ok: false, code: 1, stdout: "", stderr: String(err?.message ?? err) };
  }
}

function baseEnvForChild(env, configDir, port, host = "127.0.0.1") {
  const out = { ...env };
  for (const key of ["PI_HUB_WAIT_PORT_FREE", "PI_HUB_RESTART_ID", "INVOCATION_ID", "JOURNAL_STREAM"]) delete out[key];
  out.PI_HUB_CONFIG_DIR = configDir;
  out.PI_HUB_HOST = host || "127.0.0.1";
  out.PI_HUB_PORT = String(port);
  return out;
}

/** 候选/探针隔离 env：不共享 config/会话目录/restart 状态，不带 auto-boot / 代管触发。 */
function candidateEnv({ env, candidateDir, port }) {
  const out = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    if (key.startsWith("PI_HUB_") || key === "INVOCATION_ID" || key === "JOURNAL_STREAM") continue;
    out[key] = value;
  }
  Object.assign(out, {
    PI_HUB_CONFIG_DIR: candidateDir,
    PI_HUB_HOST: "127.0.0.1",
    PI_HUB_PORT: String(port),
    PI_HUB_NO_SYSTEMD: "1",
    PI_HUB_NO_UPDATE_CHECK: "1",
    PI_HUB_ATTACH_RELAY: "0",
    PI_HUB_ALLOW_SELF_UPDATE: "0",
    PI_HUB_RESUME_AFTER_RESTART: "0",
    PI_CODING_AGENT_SESSION_DIR: path.join(candidateDir, "sessions"),
    PI_HUB_UPLOAD_DIR: path.join(candidateDir, "uploads"),
    PI_HUB_AGENT_DIR: path.join(candidateDir, "agent"),
    PI_MAILBOX_DIR: path.join(candidateDir, "mailbox"),
    PI_HUB_BG_DIR: path.join(candidateDir, "bluegreen"),
    PI_HUB_ACTIVE_FILE: path.join(candidateDir, "bluegreen", "ACTIVE"),
    PI_HUB_FRONT_PORT: String(port),
    PI_HUB_BLUE_PORT: String(port),
    PI_HUB_GREEN_PORT: String(port),
  });
  if (env?.PI_HUB_PLUGINS_ROOT) out.PI_HUB_PLUGINS_ROOT = env.PI_HUB_PLUGINS_ROOT;
  if (env?.PI_HUB_WEB) out.PI_HUB_WEB = env.PI_HUB_WEB;
  return out;
}

function spyVerifyPid(pid, { starttime, entry, port, cmdline }) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const stat = readProcStat(pid);
  if (!stat) return false;
  if (!starttime || stat.starttime !== starttime) return false;
  const line = cmdline ?? pidCmdline(pid) ?? "";
  if (!line) return false;
  if (port != null && !line.includes(String(port))) return false;
  if (entry && line.includes(entry)) return true;
  if (line.includes("pi-hub") && line.includes("serve")) return true;
  return false;
}

function readColourPid(paths, colour) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(paths.bgDir, `${colour}.pid`), "utf8"));
    return Number.isInteger(data?.pid) && data.pid > 0 ? data : null;
  } catch {
    return null;
  }
}

function writeColourPid(paths, colour, info) {
  try {
    fs.mkdirSync(paths.bgDir, { recursive: true });
    fs.writeFileSync(path.join(paths.bgDir, `${colour}.pid`), `${JSON.stringify(info)}\n`, { mode: 0o600 });
  } catch {
    // 记账失败不阻断切换
  }
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** 显式受信的服务管理 runner：只供调用方显式传给 runHotUpdate({systemctlImpl})；内部不隐式调用。 */
export function systemctlRunner(args) {
  return new Promise((resolve) => {
    execFile("systemctl", ["--user", ...args], { timeout: 8000 }, (error, stdout, stderr) => {
      resolve({ ok: !error, code: error?.code ?? 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

function execFileAsync(file, args, { timeout = 8000, env = process.env } = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout, env }, (error, stdout, stderr) => {
      resolve({ ok: !error, code: error?.code ?? 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

function openLog(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(file, "a", 0o600);
  return fd;
}

function spawnDetached({ spawnImpl, entry, port, host = "127.0.0.1", childEnv, logFile, args }) {
  const spawn = spawnImpl ?? spawnDefault;
  if (!args) args = ["serve", "--port", String(port), "--host", host];
  const out = openLog(logFile);
  let child;
  try {
    child = spawn(process.execPath, [entry, ...args], { env: childEnv, detached: true, stdio: ["ignore", out, out] });
    child.unref?.();
  } finally {
    fs.closeSync(out);
  }
  const starttime = readProcStat(child.pid)?.starttime ?? null;
  return { pid: child.pid, starttime, port };
}

async function stopVerifiedPid(pid, starttime, { graceMs = 4000, group = true } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return { ok: true, stopped: false };
  if (starttime === null || starttime === undefined) return { ok: false, stopped: false, reason: "unverified" };
  if (!readProcStat(pid)) return { ok: true, stopped: false };
  killPidVerified(pid, { starttime, signal: "SIGTERM", group });
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!readProcStat(pid)) return { ok: true, stopped: true };
    await sleep(100);
  }
  killPidVerified(pid, { starttime, signal: "SIGKILL", group });
  await sleep(100);
  return { ok: !readProcStat(pid), stopped: true };
}

async function stopColour({ paths, colour, serviceMode, runner, entry, processInfo }) {
  if (serviceMode === "systemd") {
    const res = await runSystemctl(runner, ["stop", `pi-hub@${colour}`]);
    return { ok: res.ok !== false, stopped: res.ok !== false };
  }
  const info = processInfo ?? readColourPid(paths, colour);
  if (!info) return { ok: true, stopped: false, reason: "no_verified_pid" };
  const verified = spyVerifyPid(info.pid, { starttime: info.starttime ?? null, entry, port: info.port ?? null });
  if (!verified) return { ok: false, stopped: false, reason: "unverified_pid" };
  const res = await stopVerifiedPid(info.pid, info.starttime, { group: true });
  return res;
}

async function probeCandidate({ paths, configDir, entry, env, token, targetVersion, expectedWebAssets, healthTimeoutMs, pollMs, probePort, hooks }) {
  const port = probePort ?? (await freePort());
  const candidateDir = path.join(paths.stateDir, `probe-cfg-${process.pid}-${randomBytes(4).toString("hex")}`);
  fs.mkdirSync(candidateDir, { recursive: true, mode: 0o700 });
  let result;
  let info = null;
  try {
    const tokenSrc = path.join(configDir, "token");
    if (fs.existsSync(tokenSrc)) {
      try {
        fs.symlinkSync(tokenSrc, path.join(candidateDir, "token"));
      } catch {
        // 没 symlink 也能验明版本（health 可能 401）；不复制凭据内容
      }
    }
    const logFile = path.join(paths.stateDir, `probe-${targetVersion ?? "x"}.log`);
    info = spawnDetached({
      spawnImpl: hooks?.spawnImpl,
      entry,
      port,
      childEnv: candidateEnv({ env, candidateDir, port }),
      logFile,
    });
    result = await waitForHealth(loopbackBase("127.0.0.1", port), token, (h) => healthMatches(h, { targetVersion, expectedWebAssets }), {
      timeoutMs: healthTimeoutMs,
      pollMs,
    });
  } finally {
    if (info) await stopVerifiedPid(info.pid, info.starttime, { group: true });
    try {
      fs.rmSync(candidateDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  return result;
}

// ---------- canSwitch / 写入栅栏 契约 ----------
function safeReason(value, fallback = "busy") {
  return typeof value === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : fallback;
}

async function checkCanSwitch(canSwitch, previousGeneration) {
  if (typeof canSwitch !== "function") return { ok: false, reasonCode: "busy", unavailable: true };
  let res;
  try {
    res = await canSwitch();
  } catch {
    return { ok: false, reasonCode: "busy", unavailable: true };
  }
  if (!res || typeof res !== "object" || res.ok !== true) {
    return { ok: false, reasonCode: safeReason(res?.reasonCode, "busy") };
  }
  const generation = res.generation ?? null;
  if (previousGeneration !== undefined && previousGeneration !== null && generation !== previousGeneration) {
    return { ok: false, reasonCode: "busy", generationChanged: true };
  }
  return { ok: true, generation };
}

async function acquireWriteFence(acquireFenceHook, ctx) {
  if (typeof acquireFenceHook !== "function") return { ok: false, reasonCode: "busy", fenceRequired: true };
  let res;
  try {
    res = await acquireFenceHook({ updateId: ctx.updateId, mode: ctx.mode, targetVersion: ctx.targetVersion, configDir: ctx.configDir });
  } catch {
    return { ok: false, reasonCode: "busy" };
  }
  if (!res || typeof res !== "object" || res.ok !== true || typeof res.release !== "function") {
    return { ok: false, reasonCode: safeReason(res?.reasonCode, "busy") };
  }
  return { ok: true, fence: res };
}

// ---------- 主流程 ----------
export async function runHotUpdateCore(options = {}, hooks = {}) {
  const env = options.env ?? process.env;
  const configDir = options.configDir || hooks.configDir || hooks.defaultConfigDir?.() || path.join(process.env.HOME || "", ".config", "pi-hub");
  const paths = hotupdatePaths({ configDir, env });
  const updateId = options.updateId ?? null;
  const targetVersion = typeof options.targetVersion === "string" && options.targetVersion.trim() ? options.targetVersion.trim() : null;
  const onPhase = typeof options.onPhase === "function" ? options.onPhase : () => {};
  const entry = options.entry ?? hooks.entry;
  const installDir = options.installDir ?? hooks.installDir ?? (entry ? path.resolve(path.dirname(entry), "..") : null);
  const healthTimeoutMs = options.healthTimeoutMs ?? hooks.healthTimeoutMs ?? 15000;
  const drainTimeoutMs = options.drainTimeoutMs ?? hooks.drainTimeoutMs ?? 30000;
  const pollMs = options.pollMs ?? hooks.pollMs ?? 150;
  const serviceMode = serviceModeOf(options, hooks);
  const runner = makeSystemctlRunner(hooks, options);
  const token = options.token ?? readConfigToken(configDir);
  const versions = { target: targetVersion, installed: null, running: null, webAssetsVersion: null };
  const rollback = { attempted: false, restoredVersion: null, reasonCode: null };
  const drain = { drained: false, deferred: false };
  let mode = null;
  let restartId = null;
  let phase = "accepted";
  let terminal = false;
  let errorCode = null;
  const resuming = options.resume === true;
  const priorJournal = resuming ? readHotUpdateJournal(configDir, updateId) : null;
  const internal = sanitizeInternal(priorJournal?.internal);
  const refuseResume = () => {
    const prior = sanitizeFacts(priorJournal ?? {});
    return {
      ok: false,
      updateId,
      phase: prior.phase ?? "unconfirmed",
      terminal: false,
      errorCode: "unconfirmed",
      mode: prior.mode ?? null,
      versions: prior.versions ?? { target: targetVersion, installed: null, running: null, webAssetsVersion: null },
      rollback: prior.rollback ?? { attempted: false, restoredVersion: null, reasonCode: null },
      drain: prior.drain ?? { drained: false, deferred: false },
      restartId: prior.restartId ?? null,
    };
  };
  if (resuming) {
    const priorPhaseOk = priorJournal && priorJournal.updateId === updateId && PHASES.includes(priorJournal.phase);
    const terminalBad = priorJournal?.terminal === true || ["succeeded", "failed", "rolled_back"].includes(priorJournal?.phase);
    const targetBad = !targetVersion || (priorJournal?.versions?.target && priorJournal.versions.target !== targetVersion);
    const errorBad = Boolean(priorJournal?.errorCode && priorJournal.errorCode !== "busy");
    const modeUnsupported = priorJournal?.mode === "reexec" && priorJournal?.phase === "switching";
    const rollbackBad = priorJournal?.rollback?.attempted === true;
    const installedBad =
      priorJournal?.phase === "installed" &&
      priorJournal?.versions?.installed &&
      priorJournal.versions.installed !== targetVersion;
    const switchInternal = sanitizeInternal(priorJournal?.internal);
    const switchBad =
      priorJournal?.phase === "switching" &&
      (priorJournal?.mode !== "bluegreen" ||
        (priorJournal?.versions?.running && priorJournal.versions.running !== targetVersion) ||
        (priorJournal?.versions?.installed && priorJournal.versions.installed !== targetVersion) ||
        priorJournal?.drain?.deferred !== true ||
        priorJournal?.drain?.drained === true ||
        !switchInternal.oldColour ||
        !switchInternal.newColour ||
        switchInternal.oldColour === switchInternal.newColour ||
        !switchInternal.previousVersion);
    if (
      !priorPhaseOk ||
      terminalBad ||
      targetBad ||
      errorBad ||
      modeUnsupported ||
      rollbackBad ||
      installedBad ||
      switchBad ||
      !["accepted", "installed", "switching"].includes(priorJournal.phase) ||
      priorJournal.errorCode !== "busy"
    ) {
      return refuseResume();
    }
    const priorFacts = sanitizeFacts(priorJournal);
    Object.assign(versions, priorFacts.versions ?? {});
    versions.target = targetVersion;
    Object.assign(rollback, priorFacts.rollback ?? {});
    Object.assign(drain, priorFacts.drain ?? {});
    mode = priorFacts.mode ?? null;
    restartId = priorFacts.restartId ?? null;
    phase = priorFacts.phase ?? "accepted";
    terminal = false;
    errorCode = "busy";
  }

  const facts = () => ({ phase, terminal, errorCode, mode, versions, rollback, drain, restartId });
  const writeFacts = () => writeJournal(configDir, updateId, facts(), internal);
  const emit = (nextPhase, extra = {}) => {
    phase = nextPhase;
    if ("errorCode" in extra) errorCode = extra.errorCode ?? null;
    if ("mode" in extra && extra.mode) mode = extra.mode;
    if ("restartId" in extra && extra.restartId) restartId = extra.restartId;
    if (extra.drain) Object.assign(drain, extra.drain);
    if ("terminal" in extra) terminal = extra.terminal === true;
    writeFacts();
    try {
      onPhase(phase, sanitizeFacts(facts()));
    } catch {
      // 回调异常不能截断切换/回退
    }
  };
  let pendingTerminal = null;
  const applyTerminal = (nextPhase, extra = {}) => {
    phase = nextPhase;
    terminal = "terminal" in extra ? extra.terminal === true : ["succeeded", "failed", "rolled_back"].includes(nextPhase);
    errorCode = extra.errorCode ?? null;
    if (extra.mode) mode = extra.mode;
    if (extra.restartId) restartId = extra.restartId;
    if (extra.drain) Object.assign(drain, extra.drain);
    writeFacts();
    try {
      onPhase(phase, sanitizeFacts(facts()));
    } catch {
      // ignore
    }
    return { ok: phase === "succeeded", updateId, ...sanitizeFacts(facts()) };
  };
  // 终态先暂存：必须等写入栅栏真正释放成功后才能对外报成功；释放失败只报非终态 unconfirmed。
  const finish = (nextPhase, extra = {}) => {
    pendingTerminal = { nextPhase, extra };
    const provisionalTerminal =
      "terminal" in extra ? extra.terminal === true : ["succeeded", "failed", "rolled_back"].includes(nextPhase);
    const snapshot = sanitizeFacts({
      phase: nextPhase,
      terminal: provisionalTerminal,
      errorCode: extra.errorCode ?? null,
      mode: extra.mode ?? mode,
      versions,
      rollback,
      drain: extra.drain ? { ...drain, ...extra.drain } : drain,
      restartId: extra.restartId ?? restartId,
    });
    return { ok: nextPhase === "succeeded", updateId, ...snapshot };
  };
  const defer = (phaseName, reason = "busy") => {
    // 再检查遇忙时保留已完成的阶段；切后清退不得退回安装/候选启动。
    if (priorJournal?.phase === "switching") phaseName = "switching";
    else if (priorJournal?.phase === "installed" && phaseName === "accepted") phaseName = "installed";
    phase = phaseName;
    terminal = false;
    errorCode = safeReason(reason, "busy");
    writeFacts();
    try {
      onPhase(phase, sanitizeFacts(facts()));
    } catch {
      // ignore
    }
    return { ok: false, updateId, ...sanitizeFacts(facts()), terminal: false };
  };

  let lockState = null; // {handle, owned}
  let swLock = null;
  let swLockHeld = false;
  let fence = null;
  let fenceHeld = false;
  const runtime = { fenceTransferred: false, restartId: null };
  let postFenceSuccessCleanup = null;

  const releaseFence = async () => {
    if (!fenceHeld || runtime.fenceTransferred || !fence) return true;
    fenceHeld = false;
    const f = fence;
    fence = null;
    try {
      // HU-1 结束本次互斥时仍须拒绝旧色写入，不能把释放临界区等同于两色恢复写权限。
      await f.release({ activeColour: mode === "bluegreen" ? readActiveColour(paths.activeFile) : null, drain: { ...drain } });
      return true;
    } catch {
      return false;
    }
  };
  const releaseLocks = () => {
    if (swLockHeld && swLock) {
      swLockHeld = false;
      releaseSwitchLock(swLock);
      swLock = null;
    }
    if (lockState?.owned && lockState.handle) {
      releaseUpdateLock(lockState.handle);
      lockState.owned = false;
    }
  };

  if (!resuming) emit("accepted", {});
  let outcome = null;
  const runPipeline = async () => {
    if (!frozenEnabled("hotupdate", env)) return finish("failed", { errorCode: "disabled" });
    if (!targetVersion) return finish("failed", { errorCode: "version_mismatch" });
    if (!entry || !installDir) return finish("failed", { errorCode: "switch_failed" });

    // 1) 互斥锁：CLI 可传入已持有的锁（安装后不放开重抢）；否则这里取得并贯穿整个流程。
    if (options.skipLock !== true) {
      if (options.heldLock?.handle) {
        lockState = { handle: options.heldLock.handle, owned: false };
      } else {
        const acquired = acquireUpdateLock(configDir, { owner: updateId ?? "hotupdate", updateId, env });
        if (!acquired.ok) return (defer("accepted", "busy"));
        lockState = { handle: acquired.handle, owned: true };
      }
    }
    // 2) 切换锁（与 switch.sh/watchdog 同一 .switch.lock）：先持切换权再判忙/安装/切。
    if (options.skipSwitchLock !== true) {
      const sw = await acquireSwitchLock(paths);
      if (!sw.ok) return (defer("accepted", "busy"));
      swLock = sw;
      swLockHeld = true;
    }
    // 3) 首次变更前查 canSwitch（锁已持有，避免预检与安装间被抢）。
    const pre = await checkCanSwitch(options.canSwitch);
    if (!pre.ok) return (defer("accepted", pre.reasonCode ?? "busy"));
    if (tlsConfigured(configDir, env)) return defer("accepted", "busy");
    let generation = pre.generation ?? null;

    // 自替换运行时脚本：安装覆盖前先复制 hotupdate + frozen 到 configDir 运行时目录。
    try {
      const runtimeDir = path.join(paths.stateDir, "runtime");
      fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
      fs.copyFileSync(fileURLToPath(import.meta.url), path.join(runtimeDir, "hotupdate.mjs"));
      const frozenSrc = fileURLToPath(new URL("./frozen.mjs", import.meta.url));
      fs.copyFileSync(frozenSrc, path.join(runtimeDir, "frozen.mjs"));
    } catch {
      // 复制失败只影响 self-reexec 分支；普通路径仍可执行
    }

    // 4) 安装（磁盘已是目标版本时跳过），失败/版本不符恢复备份。
    let didInstall = false;
    let oldInstalledVersion = null;
    const backupDir = path.join(paths.stateDir, "backup");
    const rollbackDisk = (reason) => {
      const backupHas = fs.existsSync(path.join(backupDir, "package.json"));
      if (!didInstall && !backupHas) return { ok: true, restored: false };
      rollback.attempted = true;
      const expectedPrev = oldInstalledVersion ?? packageVersionAt(backupDir);
      try {
        const ok = restoreInstallDir(backupDir, installDir);
        versions.installed = packageVersionAt(installDir);
        if (ok && (expectedPrev === null || versions.installed === expectedPrev)) {
          versions.webAssetsVersion = webAssetsVersionAt(installDir) ?? versions.webAssetsVersion;
          rollback.restoredVersion = versions.installed;
          rollback.reasonCode = reason;
          return { ok: true, restored: true };
        }
        rollback.restoredVersion = null;
        rollback.reasonCode = "rollback_failed";
        return { ok: false, restored: false };
      } catch {
        rollback.restoredVersion = null;
        rollback.reasonCode = "rollback_failed";
        try {
          versions.installed = packageVersionAt(installDir);
        } catch {
          // ignore
        }
        return { ok: false, restored: false };
      }
    };

    const currentInstalled = packageVersionAt(installDir);
    const retireOnly = priorJournal?.phase === "switching";
    if (retireOnly || priorJournal?.phase === "installed") {
      // 已完成安装的原单只能沿用那次安装；磁盘事实变化时不得覆盖备份、重新安装或翻色。
      if (currentInstalled !== targetVersion || !versions.webAssetsVersion ||
          webAssetsVersionAt(installDir) !== versions.webAssetsVersion) return refuseResume();
      if (retireOnly && readActiveColour(paths.activeFile) !== internal.newColour) return refuseResume();
    }
    versions.installed = currentInstalled;
    if (currentInstalled !== targetVersion) {
      emit("installing", { errorCode: null });
      oldInstalledVersion = currentInstalled;
      try {
        backupInstallDir(installDir, backupDir);
      } catch {
        return (finish("failed", { errorCode: "install_failed" }));
      }
      didInstall = true;
      let installRes;
      try {
        installRes =
          typeof hooks.runInstall === "function"
            ? await hooks.runInstall({ targetVersion, configDir, env, entry, timeoutMs: options.installTimeoutMs ?? hooks.installTimeoutMs })
            : typeof options.install === "function"
              ? await options.install({ targetVersion, configDir, env, entry })
              : { ok: true };
      } catch (err) {
        installRes = { ok: false, error: String(err?.message ?? err) };
      }
      versions.installed = packageVersionAt(installDir);
      if (!installRes?.ok) {
        const rb = rollbackDisk("install_failed");
        return (finish("failed", { errorCode: rb.ok ? "install_failed" : "rollback_failed" }));
      }
      if (versions.installed !== targetVersion) {
        const rb = rollbackDisk("version_mismatch");
        return (finish("failed", { errorCode: rb.ok ? "version_mismatch" : "rollback_failed" }));
      }
    }
    if (currentInstalled === targetVersion && oldInstalledVersion === null) {
      // 已装未切后的重试：沿用上一次安装前留下的备份，失败时仍能恢复上一版。
      const backupVersion = packageVersionAt(backupDir);
      if (backupVersion && backupVersion !== targetVersion) oldInstalledVersion = backupVersion;
    }
    const expectedWebAssets = webAssetsVersionAt(installDir);
    versions.webAssetsVersion = expectedWebAssets ?? null;
    if (!expectedWebAssets) {
      // 目标包缺 web 构建证：不得成功；已安装过头则恢复备份。
      const rb = rollbackDisk("version_mismatch");
      return (finish("failed", { errorCode: rb.ok ? "version_mismatch" : "rollback_failed" }));
    }
    if (!retireOnly) emit("installed", { errorCode: null });

    // 5) 模式/旧服务健康（在安装后判定；未知不让后续动作发生，延后保留旧服务）。
    const oldColour = readActiveColour(paths.activeFile);
    const inferredListen =
      options.fixedPort != null
        ? await inferFixedPort({ configDir, env, fallback: Number(options.fixedPort) })
        : await inferFixedPort({ configDir, env, fallback: paths.ports.front });
    const fixed =
      options.fixedPort != null
        ? { port: Number(options.fixedPort), host: options.fixedHost ?? inferredListen.host }
        : inferredListen;
    const frontBase = loopbackBase("127.0.0.1", paths.ports.front);
    const fixedBase = loopbackBase(fixed.host, fixed.port);
    if (!fixedBase) return (defer("installed", "busy"));
    const oldFixedBase = oldColour ? frontBase : fixedBase;
    if (!oldFixedBase) return (defer("installed", "busy"));
    const oldFixed = await fetchHealth(oldFixedBase, token);
    if (retireOnly && (oldColour !== internal.newColour || !healthMatches(oldFixed, { targetVersion, expectedWebAssets }).ok)) {
      return defer("switching", "busy");
    }
    if (!oldColour) {
      // 默认单实例：探活失败/status=0/旧实例归属不明时禁止替换（不能当成空闲连起两次）。
      if (!oldFixed.ok) return defer("installed", "busy");
      mode = "reexec";
      versions.running = oldFixed.body?.version ?? null;
      if (!versions.running) return defer("installed", "busy");
    } else {
      if (!oldFixed.ok || typeof oldFixed.body?.version !== "string" || !oldFixed.body.version) {
        return defer("installed", "busy");
      }
      mode = "bluegreen";
      versions.running = oldFixed.body.version;
    }

    // 已在运行目标版本（含 web 构建证）⇒ 幂等成功，不重复起色/翻转。
    // 续办蓝绿切换后延后：只认原 journal 记录且能证明归属的旧色，由 runBlueGreen 持锁排空清退。
    let resumeRetire = null;
    if (oldFixed.ok && healthMatches(oldFixed, { targetVersion, expectedWebAssets }).ok) {
      if (retireOnly) {
        const active = readActiveColour(paths.activeFile);
        const prev = internal.oldColour;
        const switchedTo = internal.newColour;
        const prevOk = (prev === "blue" || prev === "green") && prev !== active;
        const proofOk =
          Boolean(active) &&
          switchedTo === active &&
          prevOk &&
          typeof internal.previousVersion === "string" &&
          internal.previousVersion.length > 0;
        if (!proofOk) return defer("switching", "busy");
        resumeRetire = { oldColour: prev, previousVersion: internal.previousVersion };
      }
      if (!resumeRetire) {
        // 前门已经是目标版不代表上一轮清退已完成。只查备用色，不凭同版本认领/停掉它。
        if (oldColour && await standbyOccupied({ paths, hooks, serviceMode, runner }, oldColour === "blue" ? "green" : "blue")) {
          drain.deferred = true;
          return defer("switching", "busy");
        }
        versions.running = oldFixed.body?.version ?? targetVersion;
        versions.installed = oldFixed.body?.installedVersion ?? targetVersion;
        versions.webAssetsVersion = oldFixed.body?.webAssetsVersion ?? expectedWebAssets;
        return (finish("succeeded", { errorCode: null, mode, drain: { drained: true, deferred: false } }));
      }
    }

    // 不支持的具名外网卡绑定：可靠延后，不降级成仅 127.0.0.1。
    if (mode === "reexec" && !bindingSupport(fixed.host).ok) return defer("installed", "busy");
    if (serviceMode === "systemd" && typeof runner !== "function") return defer("installed", "busy");

    // 共享 config 有未完成重启/更新恢复态时，不在这里起新色触发恢复/代管。
    if (pendingRecoveryState(configDir)) return defer("installed", "busy");
    if (serviceMode === "systemd" && autoUpdateBootEnabled(configDir, env)) {
      // 单元 ExecStartPre 会跑 --auto-boot：主机显式开启时不用共享单元起候选，延后。
      return defer("installed", "busy");
    }

    const ctx = {
      options,
      hooks,
      runtime,
      didInstall,
      transferToWorker: () => {
        runtime.fenceTransferred = true;
        if (lockState?.owned) lockState.owned = false;
        if (swLockHeld) swLockHeld = false;
      },
      configDir,
      env,
      paths,
      entry,
      installDir,
      updateId,
      targetVersion,
      expectedWebAssets,
      healthTimeoutMs,
      drainTimeoutMs,
      pollMs,
      mode,
      serviceMode,
      runner,
      token,
      versions,
      rollback,
      drain,
      emit,
      finish,
      defer,
      rollbackDisk,
      backupDir,
      fixed,
      fixedBase,
      oldColour,
      oldFixed,
      oldRunningVersion: versions.running,
      resumeRetire,
      internal,
      writeFacts,
      getGeneration: () => generation,
      setGeneration: (g) => {
        generation = g;
      },
      snapshot: () => sanitizeFacts(facts()),
      setPostFenceSuccessCleanup: (fn) => {
        postFenceSuccessCleanup = fn;
      },
      acquireFence: async () => {
        const r = await acquireWriteFence(options.acquireWriteFence ?? hooks.acquireWriteFence, ctx);
        if (r.ok) {
          fence = r.fence;
          fenceHeld = true;
        }
        return r;
      },
    };
    if (mode === "bluegreen") return (await runBlueGreen(ctx));
    return (await runReexec(ctx));
  };
  try {
    outcome = await runPipeline();
  } catch {
    outcome = finish("failed", { errorCode: "switch_failed", terminal: true });
  } finally {
    // 事务时序：排空检查与必要清退（停旧色）已在 runPipeline 内、仍持更新/切换锁与写入栅栏时完成；
    // 栅栏成功释放后才做成功路径的备份清理（仍持锁，避免与下一单互相删备份），再释放锁并发布终态。
    // 栅栏释放失败 ⇒ 不删备份（保留可恢复版本）、终态降级为非终态 unconfirmed，绝不出现瞬时 succeeded。
    const releasedOk = await releaseFence();
    if (releasedOk && pendingTerminal?.nextPhase === "succeeded" && typeof postFenceSuccessCleanup === "function") {
      try {
        await postFenceSuccessCleanup();
      } catch {
        // 备份清理失败保留文件，不抹掉已验证的切换结果
      }
    }
    // 普通退出/失败统一在这里释放锁：失败后同进程可再取得；self-reexec 交棒后 owned=false 不放开重抢。
    releaseLocks();
    if (!releasedOk) {
      outcome = applyTerminal("unconfirmed", { terminal: false, errorCode: "unconfirmed" });
    } else if (pendingTerminal) {
      outcome = applyTerminal(pendingTerminal.nextPhase, pendingTerminal.extra);
    }
  }
  return outcome;
}

async function inferFixedPort({ configDir, env, fallback }) {
  const envPort = Number.parseInt(env.PI_HUB_PORT ?? "", 10);
  const envHost = typeof env.PI_HUB_HOST === "string" ? env.PI_HUB_HOST.trim() : "";
  let listen = null;
  try {
    listen = JSON.parse(fs.readFileSync(path.join(configDir, "listen.json"), "utf8"));
  } catch {
    listen = null;
  }
  let port = Number.isInteger(envPort) && envPort > 0 && envPort < 65536 ? envPort : null;
  let host = envHost || (typeof listen?.host === "string" && listen.host.trim() ? listen.host.trim() : "");
  if (!port && Number.isInteger(listen?.port) && listen.port > 0) port = listen.port;
  if (!port) {
    try {
      for (const name of fs.readdirSync(configDir).filter((f) => /^hub-\d+\.json$/.test(f))) {
        const candidate = Number(name.match(/^hub-(\d+)\.json$/)[1]);
        if (candidate > 0) {
          port = candidate;
          if (!host) {
            try {
              const pidfile = JSON.parse(fs.readFileSync(path.join(configDir, name), "utf8"));
              if (typeof pidfile?.host === "string" && pidfile.host.trim()) host = pidfile.host.trim();
            } catch {
              // ignore
            }
          }
          break;
        }
      }
    } catch {
      // ignore
    }
  }
  if (!port) port = fallback;
  if (!host) {
    try {
      const pidfile = JSON.parse(fs.readFileSync(path.join(configDir, `hub-${port}.json`), "utf8"));
      if (typeof pidfile?.host === "string" && pidfile.host.trim()) host = pidfile.host.trim();
    } catch {
      // ignore
    }
  }
  return { port, host: host || "127.0.0.1" };
}

function findVerifiedPidFile({ configDir, entry, port, selfPid = null }) {
  for (const file of [path.join(configDir, `hub-${port}.json`), path.join(configDir, "hub.json")]) {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    const pid = Number(data?.pid);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (file.endsWith("hub.json") && Number(data.port) !== Number(port)) continue;
    if (pid === selfPid) {
      return { pid, port: Number(data.port ?? port), starttime: readProcStat(pid)?.starttime ?? null, verified: true };
    }
    const stat = readProcStat(pid);
    if (!stat) continue;
    const line = pidCmdline(pid) ?? "";
    if (!line) continue;
    const owns = (entry && line.includes(entry)) || (line.includes("pi-hub") && line.includes("serve") && line.includes(String(port)));
    if (!owns) continue;
    return { pid, port: Number(data.port ?? port), starttime: stat.starttime, verified: true };
  }
  return null;
}

async function drainOldColour(ctx, oldPort, oldBase) {
  const { paths, options, hooks, token, drainTimeoutMs, pollMs, getGeneration } = ctx;
  const deadline = Date.now() + drainTimeoutMs;
  let drained = false;
  let evidence = { liveKnown: false, connsKnown: false };
  for (;;) {
    const oldHealth = await fetchHealth(oldBase, token);
    const liveKnown = oldHealth.ok === true && Number.isInteger(oldHealth.body?.liveSessions) && oldHealth.body.liveSessions >= 0;
    const liveOld = liveKnown ? oldHealth.body.liveSessions : null;
    let connsKnown = false;
    let connsOld = null;
    try {
      const raw =
        typeof hooks.countConnections === "function"
          ? hooks.countConnections(oldPort)
          : procConnections(oldPort, { readFile: hooks?.procNetReader });
      if (Number.isInteger(raw) && raw >= 0) {
        connsKnown = true;
        connsOld = raw;
      }
    } catch {
      connsKnown = false;
    }
    let canNow = false;
    if (typeof options.canSwitch === "function") {
      canNow = (await checkCanSwitch(options.canSwitch, getGeneration())).ok;
    }
    evidence = { liveKnown, connsKnown };
    if (liveKnown && liveOld === 0 && connsKnown && connsOld === 0 && canNow) {
      drained = true;
      break;
    }
    if (typeof options.isCancelled === "function" && options.isCancelled()) break;
    if (Date.now() >= deadline) break;
    await sleep(Math.min(pollMs, Math.max(10, deadline - Date.now())));
  }
  void paths;
  return { drained, deferred: !drained, evidence };
}

async function standbyOccupied({ paths, hooks, serviceMode, runner }, colour) {
  const port = colourPort(paths, colour);
  const snap = procPortSnapshot(port, { readFile: hooks.procNetReader });
  if (!snap.known || snap.listening || snap.established) return true;
  if (typeof hooks.countConnections === "function") {
    try {
      if (hooks.countConnections(port) !== 0) return true;
    } catch {
      return true;
    }
  }
  const info = readColourPid(paths, colour);
  if (info && pidAlive(info.pid)) return true;
  if (serviceMode !== "systemd") return false;
  if (typeof runner !== "function") return true;
  const state = await runSystemctl(runner, ["is-active", `pi-hub@${colour}`]);
  return state.code !== 3 || String(state.stdout).trim() !== "inactive";
}

async function retireDrainedColour(ctx, colourOverride = null) {
  const { paths, oldColour, serviceMode, runner, entry } = ctx;
  const colour = colourOverride ?? oldColour;
  const port = colourPort(paths, colour);
  const info = readColourPid(paths, colour);
  if (serviceMode === "systemd") {
    const state = await runSystemctl(runner, ["is-active", `pi-hub@${colour}`]);
    if (!state.ok || String(state.stdout).trim() !== "active") return false;
  } else if (!info || info.pid === process.pid || info.port !== port || !spyVerifyPid(info.pid, { starttime: info.starttime, entry, port })) {
    return false;
  }
  const stopped = await stopColour({ paths, colour, serviceMode, runner, entry, processInfo: info });
  return stopped.ok && stopped.stopped;
}

/**
 * 续办「已切到目标色、但旧色未排空/未清退」的原单：
 * - 只认原 journal 内部记录的旧色 + 上一运行版本；ACTIVE 必须已是目标色；
 * - 旧色归属不明/探活未知/连接数未知/仍活会话/当前进程就是旧色 ⇒ 不停止、不报成功，延后保留备份；
 * - 只有证明属于原单且已排空，才持更新锁/切换锁/写入栅栏清退旧色并收原单。
 */
async function runResumeRetire(ctx, claim) {
  const {
    paths,
    serviceMode,
    runner,
    entry,
    token,
    versions,
    drain,
    finish,
    defer,
    backupDir,
    hooks,
    options,
  } = ctx;
  const oldColour = claim.oldColour;
  const previousVersion = claim.previousVersion;
  const activeColour = readActiveColour(paths.activeFile);
  const oldPort = colourPort(paths, oldColour);
  const oldBase = loopbackBase("127.0.0.1", oldPort);
  const frontBase = loopbackBase("127.0.0.1", paths.ports.front);
  if (!oldBase || !frontBase || !activeColour || activeColour === oldColour) return defer("switching", "busy");
  if (typeof previousVersion !== "string" || !previousVersion) return defer("switching", "busy");

  const frontCheck = await waitForHealth(
    frontBase,
    token,
    (h) => healthMatches(h, { targetVersion: ctx.targetVersion, expectedWebAssets: ctx.expectedWebAssets }),
    { timeoutMs: Math.min(ctx.healthTimeoutMs, 2000), pollMs: ctx.pollMs, isCancelled: options.isCancelled },
  );
  if (!frontCheck.ok) return defer("switching", "busy");

  const snap = procPortSnapshot(oldPort, { readFile: hooks?.procNetReader });
  if (!snap.known) return defer("switching", "busy");
  const pidInfo = readColourPid(paths, oldColour);
  let oldAlive = false;
  if (serviceMode === "systemd") {
    if (typeof runner !== "function") return defer("switching", "busy");
    const state = await runSystemctl(runner, ["is-active", `pi-hub@${oldColour}`]);
    const text = String(state.stdout ?? "").trim();
    if (state.ok && text === "active") oldAlive = true;
    else if (!(state.code === 3 && text === "inactive")) return defer("switching", "busy");
  } else if (pidInfo) {
    if (pidInfo.pid === process.pid) return defer("switching", "busy");
    const verified = spyVerifyPid(pidInfo.pid, { starttime: pidInfo.starttime ?? null, entry, port: oldPort });
    if (verified) oldAlive = true;
    else if (pidAlive(pidInfo.pid) || snap.listening || snap.established) return defer("switching", "busy");
  } else if (snap.listening || snap.established) {
    // 旧色端口有人但没有可核实归属的 pidfile：只延后，不猜 pid、不发信号。
    return defer("switching", "busy");
  }

  if (oldAlive) {
    const oldHealth = await fetchHealth(oldBase, token);
    if (!oldHealth.ok) return defer("switching", "busy");
    if (oldHealth.body?.version !== previousVersion) return defer("switching", "busy");
    const drainRes = await drainOldColour(ctx, oldPort, oldBase);
    if (!drainRes.drained) {
      drain.deferred = true;
      return defer("switching", "busy");
    }
    if (!(await retireDrainedColour(ctx, oldColour))) {
      drain.deferred = true;
      return defer("switching", "busy");
    }
  } else {
    let countOk = false;
    try {
      const raw =
        typeof hooks.countConnections === "function"
          ? hooks.countConnections(oldPort)
          : procConnections(oldPort, { readFile: hooks?.procNetReader });
      if (Number.isInteger(raw) && raw === 0) countOk = true;
    } catch {
      countOk = false;
    }
    if (!countOk) return defer("switching", "busy");
    const can = await checkCanSwitch(options.canSwitch, ctx.getGeneration());
    if (!can.ok) return defer("switching", can.reasonCode ?? "busy");
    ctx.setGeneration(can.generation ?? null);
  }

  const still = await waitForHealth(
    frontBase,
    token,
    (h) => healthMatches(h, { targetVersion: ctx.targetVersion, expectedWebAssets: ctx.expectedWebAssets }),
    { timeoutMs: ctx.healthTimeoutMs, pollMs: ctx.pollMs, isCancelled: options.isCancelled },
  );
  if (!still.ok) {
    drain.deferred = true;
    return defer("switching", "busy");
  }
  versions.running = still.health.body?.version ?? versions.running;
  versions.installed = still.health.body?.installedVersion ?? versions.installed;
  versions.webAssetsVersion = still.health.body?.webAssetsVersion ?? versions.webAssetsVersion;
  drain.drained = true;
  drain.deferred = false;
  ctx.setPostFenceSuccessCleanup(() => fs.rmSync(backupDir, { recursive: true, force: true }));
  return finish("succeeded", { errorCode: null, mode: "bluegreen" });
}

async function runBlueGreen(ctx) {
  const {
    options,
    hooks,
    configDir,
    env,
    paths,
    entry,
    targetVersion,
    expectedWebAssets,
    healthTimeoutMs,
    pollMs,
    serviceMode,
    runner,
    token,
    versions,
    rollback,
    drain,
    emit,
    finish,
    defer,
    rollbackDisk,
    backupDir,
    acquireFence,
    oldColour,
    oldRunningVersion,
  } = ctx;
  const newColour = oldColour === "blue" ? "green" : "blue";
  const oldPort = colourPort(paths, oldColour);
  const newPort = colourPort(paths, newColour);
  const oldBase = loopbackBase("127.0.0.1", oldPort);
  const newBase = loopbackBase("127.0.0.1", newPort);
  const frontBase = loopbackBase("127.0.0.1", paths.ports.front);
  if (!oldBase || !newBase || !frontBase) return defer("installed", "busy");
  // 蓝绿内部子端口只走回环：前门/单实例可保留原绑定，端口跨主机地址不得扩散给内部色。
  const colourBindHost = "127.0.0.1";

  // A) 写入栅栏（HU-1 契约）先拿到；缺栅栏/拒绝一律延后旧服务，不动备用色。
  const fence = await acquireFence();
  if (!fence.ok) return defer("installed", fence.reasonCode ?? "busy");

  if (ctx.resumeRetire) return await runResumeRetire(ctx, ctx.resumeRetire);

  // B) 验证备用色确实可用且未被占用；已有未排空/未知归属的备用色一律不碰（不发任何单元/进程操作）。
  if (await standbyOccupied(ctx, newColour)) return defer("installed", "busy");

  // C) 起实际候选色（不翻 ACTIVE，不用临时探针冒充）；核验直连端口健康 + 目标 + Web 构建证。
  emit("switching", { errorCode: null, mode: "bluegreen" });
  let createdNew = null;
  let spawnError = null;
  if (serviceMode === "systemd") {
    await runSystemctl(runner, ["reset-failed", `pi-hub@${newColour}`]);
    const started = await runSystemctl(runner, ["start", `pi-hub@${newColour}`]);
    if (!started.ok) spawnError = "start_failed";
    else createdNew = { kind: "systemd" };
  } else {
    try {
      const info = spawnDetached({
        spawnImpl: hooks.spawnImpl,
        entry,
        port: newPort,
        host: colourBindHost,
        childEnv: { ...baseEnvForChild(env, configDir, newPort, colourBindHost), PI_HUB_RESUME_AFTER_RESTART: "0" },
        logFile: path.join(paths.stateDir, `colour-${newColour}.log`),
      });
      writeColourPid(paths, newColour, {
        pid: info.pid,
        port: newPort,
        colour: newColour,
        starttime: info.starttime,
        startedAt: new Date().toISOString(),
      });
      createdNew = { kind: "process", info };
    } catch (err) {
      spawnError = String(err?.message ?? err);
    }
  }

  const stopCreatedNew = async () => {
    if (!createdNew) return;
    const created = createdNew;
    createdNew = null;
    if (created.kind === "process" && created.info) {
      const verified = spyVerifyPid(created.info.pid, {
        starttime: created.info.starttime ?? null,
        entry,
        port: newPort,
      });
      if (verified) await stopVerifiedPid(created.info.pid, created.info.starttime, { group: true });
      try {
        const cur = readColourPid(paths, newColour);
        if (cur && cur.pid === created.info.pid) fs.unlinkSync(path.join(paths.bgDir, `${newColour}.pid`));
      } catch {
        // ignore
      }
    } else if (created.kind === "systemd" && serviceMode === "systemd") {
      // 只回收本次经显式受信 runner 启动的单元。
      await runSystemctl(runner, ["stop", `pi-hub@${newColour}`]);
    }
  };

  const direct = spawnError
    ? { ok: false, reasonCode: "switch_failed" }
    : await waitForHealth(newBase, token, (h) => healthMatches(h, { targetVersion, expectedWebAssets }), {
        timeoutMs: healthTimeoutMs,
        pollMs,
      });
  if (!direct.ok) {
    const code =
      direct.reasonCode === "version_mismatch" ? "version_mismatch" : direct.reasonCode === "timeout" ? "timeout" : "switch_failed";
    await stopCreatedNew();
    const rb = rollbackDisk(code);
    return finish("failed", { errorCode: rb.ok ? code : "rollback_failed", mode: "bluegreen" });
  }
  versions.webAssetsVersion = direct.health?.body?.webAssetsVersion ?? expectedWebAssets;

  // D) 持栅栏做最后判忙；拒绝/异常则回收本次已起候选并延后（磁盘保留已装版本，备份留给重试）。
  const finalCheck = await checkCanSwitch(options.canSwitch, ctx.getGeneration());
  if (!finalCheck.ok) {
    await stopCreatedNew();
    return defer("installed", finalCheck.reasonCode ?? "busy");
  }
  ctx.setGeneration(finalCheck.generation ?? null);

  // E) 同步翻 ACTIVE（判忙后到写文件之间无 await）；旧色保持不动。
  writeActive(paths.activeFile, newColour);
  // 记录可供原单续办证明归属的旧色/上一运行版本；只存 journal 内部，不进客户端字段。
  Object.assign(ctx.internal, {
    oldColour,
    newColour,
    previousVersion: typeof oldRunningVersion === "string" && oldRunningVersion ? oldRunningVersion : undefined,
    switchedAt: new Date().toISOString(),
  });
  ctx.writeFacts();

  // F) 原入口仍要复查：经固定前门的新连接确实到达目标版本 + Web 构建证。
  const switched = await waitForHealth(frontBase, token, (h) => healthMatches(h, { targetVersion, expectedWebAssets }), {
    timeoutMs: healthTimeoutMs,
    pollMs,
  });

  const rollbackColour = async (code) => {
    rollback.attempted = true;
    rollback.reasonCode = code;
    let ok = true;
    try {
      writeActive(paths.activeFile, oldColour);
    } catch {
      ok = false;
    }
    const rb = rollbackDisk(code);
    if (!rb.ok) ok = false;
    await stopCreatedNew();
    // 旧色健康 + 固定入口回旧版本
    let oldHealth = await fetchHealth(oldBase, token);
    if (!oldColourServing(oldHealth, oldRunningVersion)) {
      if (serviceMode === "systemd") await runSystemctl(runner, ["start", `pi-hub@${oldColour}`]);
      else if (serviceMode === "process" && readVerifiedOldPid(paths, oldColour, entry) === null) {
        if (oldRunningVersion && packageVersionAt(ctx.installDir) === oldRunningVersion) {
          try {
            const info = spawnDetached({
              spawnImpl: hooks.spawnImpl,
              entry,
              port: oldPort,
              host: colourBindHost,
              childEnv: { ...baseEnvForChild(env, configDir, oldPort, colourBindHost), PI_HUB_RESUME_AFTER_RESTART: "0" },
              logFile: path.join(paths.stateDir, `colour-${oldColour}.log`),
            });
            writeColourPid(paths, oldColour, {
              pid: info.pid,
              port: oldPort,
              colour: oldColour,
              starttime: info.starttime,
              startedAt: new Date().toISOString(),
            });
          } catch {
            ok = false;
          }
        } else if (oldRunningVersion) {
          ok = false;
        }
      }
      oldHealth = await waitForHealth(oldBase, token, (h) => oldColourServing(h, oldRunningVersion), {
        timeoutMs: healthTimeoutMs,
        pollMs,
      });
    }
    const restored = await waitForHealth(frontBase, token, (h) => oldColourServing(h, oldRunningVersion), {
      timeoutMs: healthTimeoutMs,
      pollMs,
    });
    if (!ok || !restored.ok) {
      rollback.restoredVersion = null;
      rollback.reasonCode = "rollback_failed";
      return finish("failed", { errorCode: "rollback_failed", mode: "bluegreen" });
    }
    rollback.restoredVersion = oldRunningVersion ?? restored.health.body?.version ?? null;
    versions.running = oldRunningVersion ?? restored.health.body?.version ?? null;
    versions.webAssetsVersion = restored.health.body?.webAssetsVersion ?? versions.webAssetsVersion;
    if (versions.installed !== oldRunningVersion) versions.installed = packageVersionAt(ctx.installDir);
    return finish("rolled_back", { errorCode: code, mode: "bluegreen" });
  };

  if (!switched.ok) {
    const code =
      switched.reasonCode === "version_mismatch" ? "version_mismatch" : switched.reasonCode === "timeout" ? "timeout" : "switch_failed";
    return rollbackColour(code);
  }
  versions.running = switched.health.body?.version ?? targetVersion;
  versions.installed = switched.health.body?.installedVersion ?? versions.installed;
  versions.webAssetsVersion = switched.health.body?.webAssetsVersion ?? versions.webAssetsVersion;

  // G) 排空旧色：未知探活/未知连接数/未知任务都不当空闲，不杀旧任务；到点保留旧色并 deferred。
  const drainRes = await drainOldColour(ctx, oldPort, oldBase);

  // 等待排空期间入口仍可能失效：收尾前按实际前门版本/Web 构建证复核，坏入口不得报成功。
  const stillServing = await waitForHealth(frontBase, token, (h) => healthMatches(h, { targetVersion, expectedWebAssets }), {
    timeoutMs: healthTimeoutMs,
    pollMs,
  });
  if (!stillServing.ok) {
    const code =
      stillServing.reasonCode === "version_mismatch" ? "version_mismatch" : stillServing.reasonCode === "timeout" ? "timeout" : "switch_failed";
    return rollbackColour(code);
  }
  versions.running = stillServing.health.body?.version ?? versions.running;
  versions.installed = stillServing.health.body?.installedVersion ?? versions.installed;
  versions.webAssetsVersion = stillServing.health.body?.webAssetsVersion ?? versions.webAssetsVersion;

  // 排空和清退都需确认。停止失败、身份不明或仍有长连接时，保留备份，不能发布成功。
  if (!drainRes.drained || !(await retireDrainedColour(ctx))) {
    drain.deferred = true;
    return defer("switching", "busy");
  }
  drain.drained = true;
  ctx.setPostFenceSuccessCleanup(() => fs.rmSync(backupDir, { recursive: true, force: true }));
  return finish("succeeded", { errorCode: null, mode: "bluegreen" });
}

function didInstallOrBackup(backupDir) {
  try {
    return fs.existsSync(path.join(backupDir, "package.json"));
  } catch {
    return false;
  }
}


function oldColourServing(health, expectedVersion) {
  return oldHealthMatches(health, expectedVersion);
}

function readVerifiedOldPid(paths, colour, entry) {
  const info = readColourPid(paths, colour);
  if (!info) return null;
  if (!spyVerifyPid(info.pid, { starttime: info.starttime ?? null, entry, port: info.port ?? null })) return null;
  return info.pid;
}

async function runReexec(ctx) {
  const {
    options,
    hooks,
    configDir,
    env,
    paths,
    entry,
    installDir,
    updateId,
    targetVersion,
    expectedWebAssets,
    healthTimeoutMs,
    pollMs,
    token,
    versions,
    rollback,
    drain,
    emit,
    finish,
    defer,
    rollbackDisk,
    backupDir,
    fixed,
    fixedBase,
    oldFixed,
    oldRunningVersion,
    acquireFence,
  } = ctx;

  // A) 写入栅栏先取得（缺栅栏/拒绝不启动任何候选）
  const fence = await acquireFence();
  if (!fence.ok) return defer("installed", fence.reasonCode ?? "busy");

  // B) 隔离候选预检（临时回环端口，不碰共享 config/会话）；随后实际固定入口仍要复查。
  const probe = await probeCandidate({
    paths,
    configDir,
    entry,
    env,
    token,
    targetVersion,
    expectedWebAssets,
    healthTimeoutMs,
    pollMs,
    probePort: options.probePort,
    hooks,
  });
  if (!probe.ok) {
    const code = probe.reasonCode === "version_mismatch" ? "version_mismatch" : probe.reasonCode === "timeout" ? "timeout" : "switch_failed";
    const rb = rollbackDisk(code);
    return finish("failed", { errorCode: rb.ok ? code : "rollback_failed", mode: "reexec" });
  }
  versions.webAssetsVersion = probe.health?.body?.webAssetsVersion ?? expectedWebAssets;

  // C) 持栅栏做最后判忙
  const finalCheck = await checkCanSwitch(options.canSwitch, ctx.getGeneration());
  if (!finalCheck.ok) return defer("installed", finalCheck.reasonCode ?? "busy");
  ctx.setGeneration(finalCheck.generation ?? null);

  const oldPidInfo = options.oldPid
    ? { pid: Number(options.oldPid), starttime: options.oldStarttime ?? readProcStat(Number(options.oldPid))?.starttime ?? null }
    : findVerifiedPidFile({ configDir, entry, port: fixed.port, selfPid: process.pid });
  if (oldFixed.ok && !oldPidInfo) {
    // 旧服务在跑但 pidfile 不可核实：不凭未知 pid 发信号，延后。
    return defer("installed", "busy");
  }
  const backupExists = didInstallOrBackup(backupDir);
  const restartId = updateId && SAFE_ID.test(updateId) ? updateId : randomBytes(8).toString("hex");
  const logFile = path.join(paths.stateDir, `reexec-${targetVersion}.log`);

  const spawnServer = (expectedVersionForEnv = targetVersion) => {
    const childEnv = {
      ...baseEnvForChild(env, configDir, fixed.port, fixed.host),
      PI_HUB_WAIT_PORT_FREE: "1",
      PI_HUB_RESTART_ID: restartId,
    };
    if (fixed.host) childEnv.PI_HUB_HOST = fixed.host;
    if (expectedVersionForEnv === oldRunningVersion) childEnv.PI_HUB_RESUME_AFTER_RESTART = "0";
    return spawnDetached({ spawnImpl: hooks.spawnImpl, entry, port: fixed.port, host: fixed.host, childEnv, logFile });
  };

  // self-reexec：调用者就是旧 hub 进程，交棒给脱离进程组的 worker（锁/切换权转移，不放开重抢）。
  if (oldPidInfo && oldPidInfo.pid === process.pid) {
    const idPart = updateId && SAFE_ID.test(updateId) ? updateId : "latest";
    const planFile = path.join(paths.stateDir, `plan-${idPart}.json`);
    const goFile = path.join(paths.stateDir, `go-${idPart}.txt`);
    const runtimeModule = path.join(paths.stateDir, "runtime", "hotupdate.mjs");
    const plan = {
      configDir,
      updateId,
      targetVersion,
      expectedWebAssets,
      healthTimeoutMs,
      pollMs,
      fixedPort: fixed.port,
      fixedHost: fixed.host,
      entry,
      installDir,
      backupDir,
      oldPid: oldPidInfo.pid,
      oldStarttime: oldPidInfo.starttime,
      previousVersion: oldRunningVersion,
      restartId,
      goFile,
      hadBackup: backupExists,
      serviceMode: ctx.serviceMode,
      versions: { ...versions },
      rollback: { ...rollback },
      drain: { ...drain },
    };
    let worker = null;
    try {
      try {
        fs.rmSync(goFile, { force: true });
      } catch {
        // ignore
      }
      fs.writeFileSync(planFile, `${JSON.stringify(plan)}\n`, { mode: 0o600 });
      emit("switching", { errorCode: null, mode: "reexec", restartId });
      const spawn = hooks.spawnImpl ?? spawnDefault;
      const workerLog = path.join(paths.stateDir, `worker-${idPart}.log`);
      const workerFd = openLog(workerLog);
      try {
        worker = spawn(process.execPath, [runtimeModule, "--run-plan", planFile], {
          env: { ...env, PI_HUB_CONFIG_DIR: configDir },
          detached: true,
          stdio: ["ignore", workerFd, workerFd],
        });
        worker.unref?.();
      } finally {
        fs.closeSync(workerFd);
      }
      const workerPid = worker.pid;
      const workerStart = readProcStat(workerPid)?.starttime ?? null;
      const adopted = await waitForLockAdoption({ configDir, paths, workerPid, timeoutMs: 8000 });
      if (!adopted) {
        await stopVerifiedPid(workerPid, workerStart, { group: true });
        cleanupWorkerLocks({ configDir, paths, workerPid });
        return finish("failed", { errorCode: "switch_failed", mode: "reexec" });
      }
      // 写 go 信号：worker 收到后再起新色/停旧进程，调用者有机会先返回 switching。
      // 写失败/交棒失败必须回收 worker 与它接手的锁，再按失败收尾（不能让 worker 缺 go 继续跑）。
      try {
        fs.writeFileSync(goFile, `${Date.now()}\n`, { mode: 0o600 });
      } catch {
        await stopVerifiedPid(workerPid, workerStart, { group: true });
        cleanupWorkerLocks({ configDir, paths, workerPid });
        return finish("failed", { errorCode: "switch_failed", mode: "reexec" });
      }
      // 锁已交给 worker：本进程不释放、不重抢；栅栏也由旧进程存活期持有（旧进程被停即释放）。
      ctx.transferToWorker();
      const snap = ctx.snapshot();
      return { ok: false, updateId, ...snap, phase: "switching", terminal: false };
    } catch {
      if (worker?.pid) {
        await stopVerifiedPid(worker.pid, readProcStat(worker.pid)?.starttime ?? null, { group: true });
        cleanupWorkerLocks({ configDir, paths, workerPid: worker.pid });
      }
      return finish("failed", { errorCode: "switch_failed", mode: "reexec" });
    }
  }

  // 普通 reexec（调用者不是旧 hub，例如 CLI 或测试）：同进程完成换新/验证/回退。
  emit("switching", { errorCode: null, mode: "reexec", restartId });
  let newInfo;
  try {
    newInfo = spawnServer();
  } catch {
    return finish("failed", { errorCode: "switch_failed", mode: "reexec" });
  }
  if (oldPidInfo) {
    const verified = spyVerifyPid(oldPidInfo.pid, { starttime: oldPidInfo.starttime, entry, port: fixed.port });
    if (!verified) {
      await stopVerifiedPid(newInfo.pid, newInfo.starttime, { group: true });
      return finish("failed", { errorCode: "switch_failed", mode: "reexec" });
    }
    killPidVerified(oldPidInfo.pid, { starttime: oldPidInfo.starttime, signal: "SIGTERM" });
  }
  const sw = await waitForHealth(fixedBase, token, (h) => healthMatches(h, { targetVersion, expectedWebAssets }), { timeoutMs: healthTimeoutMs, pollMs });
  if (sw.ok) {
    versions.running = sw.health.body?.version ?? targetVersion;
    versions.installed = sw.health.body?.installedVersion ?? versions.installed;
    versions.webAssetsVersion = sw.health.body?.webAssetsVersion ?? versions.webAssetsVersion;
    ctx.setPostFenceSuccessCleanup(() => {
      try {
        fs.rmSync(backupDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    });
    return finish("succeeded", { errorCode: null, mode: "reexec", restartId, drain: { drained: true, deferred: false } });
  }
  const code = sw.reasonCode === "version_mismatch" ? "version_mismatch" : sw.reasonCode === "timeout" ? "timeout" : "switch_failed";
  rollback.attempted = true;
  rollback.reasonCode = code;
  await stopVerifiedPid(newInfo.pid, newInfo.starttime, { group: true });
  const rb = rollbackDisk(code);
  const expectedOld =
    oldRunningVersion ??
    (rb.ok ? packageVersionAt(installDir) : null);
  if (!rb.ok || !expectedOld) {
    rollback.restoredVersion = null;
    rollback.reasonCode = "rollback_failed";
    return finish("failed", { errorCode: "rollback_failed", mode: "reexec" });
  }
  try {
    const oldInfo = spawnServer(expectedOld);
    const restored = await waitForHealth(fixedBase, token, (h) => oldColourServing(h, expectedOld), { timeoutMs: healthTimeoutMs, pollMs });
    if (restored.ok) {
      rollback.restoredVersion = expectedOld;
      versions.running = restored.health.body?.version ?? expectedOld;
      versions.installed = packageVersionAt(installDir) ?? versions.installed;
      versions.webAssetsVersion = restored.health.body?.webAssetsVersion ?? versions.webAssetsVersion;
      return finish("rolled_back", { errorCode: code, mode: "reexec" });
    }
    await stopVerifiedPid(oldInfo.pid, oldInfo.starttime, { group: true });
  } catch {
    // fallthrough
  }
  rollback.restoredVersion = null;
  rollback.reasonCode = "rollback_failed";
  return finish("failed", { errorCode: "rollback_failed", mode: "reexec" });
}

async function waitForLockAdoption({ configDir, paths, workerPid, timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const lock = readUpdateLock(configDir);
    const swRaw = readRaw(paths.switchLockFile);
    const swPid = Number.parseInt((swRaw ?? "").trim(), 10);
    if (lock && Number(lock.pid) === workerPid && swPid === workerPid) return true;
    if (workerPid && !readProcStat(workerPid)) return false;
    if (Date.now() >= deadline) return false;
    await sleep(25);
  }
}

function cleanupWorkerLocks({ configDir, paths, workerPid }) {
  try {
    const lock = readUpdateLock(configDir);
    if (lock && Number(lock.pid) === workerPid) fs.unlinkSync(path.join(configDir, "update.lock"));
  } catch {
    // ignore
  }
  try {
    const raw = readRaw(paths.switchLockFile);
    if (raw !== null && Number.parseInt(raw.trim(), 10) === workerPid) fs.unlinkSync(paths.switchLockFile);
  } catch {
    // ignore
  }
}

function adoptUpdateLock(configDir, plan) {
  const file = path.join(configDir, "update.lock");
  const raw = readRaw(file);
  if (raw === null) return { ok: false };
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false };
  }
  if (!data || Number(data.pid) !== Number(plan.oldPid)) return { ok: false };
  if (plan.updateId && data.updateId && data.updateId !== plan.updateId) return { ok: false };
  const token = randomBytes(12).toString("hex");
  const payload = {
    ...data,
    owner: "hotupdate-worker",
    pid: process.pid,
    token,
    starttime: readProcStat(process.pid)?.starttime ?? null,
    at: Date.now(),
  };
  try {
    const tmp = `${file}.adopt-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    return { ok: false };
  }
  return { ok: true, handle: { configDir, token, owner: "hotupdate-worker" } };
}

function adoptSwitchLock(paths, plan) {
  const file = paths.switchLockFile;
  const raw = readRaw(file);
  if (raw === null) return { ok: false };
  if (Number.parseInt(raw.trim(), 10) !== Number(plan.oldPid)) return { ok: false };
  try {
    const tmp = `${file}.adopt-${process.pid}`;
    fs.writeFileSync(tmp, `${process.pid}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    return { ok: false };
  }
  return { ok: true, file };
}

/** 脱离旧进程的 reexec 切换 worker：换新/验证/回退/写 journal，不依赖调用者存活。 */
async function runReexecWorkerPlan(plan) {
  const env = process.env;
  const configDir = plan.configDir;
  const paths = hotupdatePaths({ configDir, env });
  const lock = adoptUpdateLock(configDir, plan);
  const swLock = lock.ok ? adoptSwitchLock(paths, plan) : { ok: false };
  if (!lock.ok || !swLock.ok) {
    console.error(`worker adopt failed: updateLock=${lock.ok} switchLock=${swLock.ok}`);
    if (lock.ok) releaseUpdateLock(lock.handle);
    writeJournal(configDir, plan.updateId, {
      phase: "installed",
      terminal: false,
      errorCode: "busy",
      mode: "reexec",
      versions: plan.versions,
      rollback: plan.rollback,
      drain: plan.drain,
      restartId: plan.restartId,
    });
    return 1;
  }
  const state = {
    phase: "switching",
    terminal: false,
    errorCode: null,
    mode: "reexec",
    versions: { ...plan.versions },
    rollback: { ...plan.rollback },
    drain: { ...plan.drain },
    restartId: plan.restartId,
  };
  const save = (phaseName, extra = {}) => {
    Object.assign(state, extra);
    state.phase = phaseName;
    writeJournal(configDir, plan.updateId, state);
  };
  const cleanup = () => {
    releaseSwitchLock(swLock);
    releaseUpdateLock(lock.handle);
    try {
      fs.rmSync(plan.goFile, { force: true });
    } catch {
      // ignore
    }
  };
  const token = readConfigToken(configDir);
  const fixed = { port: plan.fixedPort, host: plan.fixedHost ?? "127.0.0.1" };
  const fixedBase = loopbackBase(fixed.host, fixed.port);
  if (!fixedBase || !bindingSupport(fixed.host).ok || tlsConfigured(configDir, env)) {
    save("installed", { terminal: false, errorCode: "busy" });
    cleanup();
    return 1;
  }
  const logFile = path.join(paths.stateDir, `reexec-${plan.targetVersion}.log`);
  const spawnServer = () => {
    const childEnv = {
      ...baseEnvForChild(env, configDir, fixed.port, fixed.host),
      PI_HUB_WAIT_PORT_FREE: "1",
      PI_HUB_RESTART_ID: plan.restartId ?? "",
    };
    if (fixed.host) childEnv.PI_HUB_HOST = fixed.host;
    return spawnDetached({ spawnImpl: undefined, entry: plan.entry, port: fixed.port, host: fixed.host, childEnv, logFile });
  };
  // 等调用者收到 switching 结果并把响应/输出发出去，再停旧进程/换新；缺 go 不得继续。
  let gotGo = false;
  for (let i = 0; i < 150; i += 1) {
    if (readRaw(plan.goFile) !== null) {
      gotGo = true;
      break;
    }
    await sleep(20);
  }
  if (!gotGo) {
    save("installed", { terminal: false, errorCode: "busy" });
    cleanup();
    return 1;
  }
  await sleep(200);

  let newInfo;
  try {
    newInfo = spawnServer();
  } catch {
    save("failed", { terminal: true, errorCode: "switch_failed" });
    cleanup();
    return 1;
  }
  if (plan.oldPid) {
    // self-reexec：oldPid 是交出 plan 的调用者自身；核对 pid/端口归属 + /proc starttime（pid 复用即拒）后发信号。
    const stat = readProcStat(plan.oldPid);
    let owned = false;
    if (stat && plan.oldStarttime && stat.starttime === plan.oldStarttime) {
      try {
        const pf = JSON.parse(fs.readFileSync(path.join(configDir, `hub-${fixed.port}.json`), "utf8"));
        if (Number(pf?.pid) === Number(plan.oldPid) && Number(pf?.port) === Number(fixed.port)) owned = true;
      } catch {
        // try cmdline below
      }
      if (!owned) owned = spyVerifyPid(plan.oldPid, { starttime: plan.oldStarttime, entry: plan.entry, port: fixed.port });
    }
    if (!owned) {
      await stopVerifiedPid(newInfo.pid, newInfo.starttime, { group: true });
      save("failed", { terminal: true, errorCode: "switch_failed" });
      cleanup();
      return 1;
    }
    killPidVerified(plan.oldPid, { starttime: plan.oldStarttime, signal: "SIGTERM" });
  }
  const sw = await waitForHealth(fixedBase, token, (h) => healthMatches(h, { targetVersion: plan.targetVersion, expectedWebAssets: plan.expectedWebAssets }), {
    timeoutMs: plan.healthTimeoutMs,
    pollMs: plan.pollMs,
  });
  if (sw.ok) {
    state.versions.running = sw.health.body?.version ?? plan.targetVersion;
    state.versions.installed = sw.health.body?.installedVersion ?? state.versions.installed;
    state.versions.webAssetsVersion = sw.health.body?.webAssetsVersion ?? state.versions.webAssetsVersion;
    try {
      fs.rmSync(plan.backupDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    save("succeeded", { terminal: true, errorCode: null, drain: { drained: true, deferred: false } });
    cleanup();
    return 0;
  }
  const code = sw.reasonCode === "version_mismatch" ? "version_mismatch" : sw.reasonCode === "timeout" ? "timeout" : "switch_failed";
  state.rollback.attempted = true;
  state.rollback.reasonCode = code;
  await stopVerifiedPid(newInfo.pid, newInfo.starttime, { group: true });
  let restoredDisk = false;
  try {
    restoredDisk = restoreInstallDir(plan.backupDir, plan.installDir);
    state.versions.installed = packageVersionAt(plan.installDir);
  } catch {
    restoredDisk = false;
  }
  if (restoredDisk && state.versions.installed !== plan.previousVersion && plan.previousVersion) restoredDisk = false;
  if (!restoredDisk) {
    state.rollback.restoredVersion = null;
    state.rollback.reasonCode = "rollback_failed";
    save("failed", { terminal: true, errorCode: "rollback_failed" });
    cleanup();
    return 1;
  }
  const expectedOld = plan.previousVersion ?? state.versions.installed;
  if (!expectedOld) {
    state.rollback.restoredVersion = null;
    state.rollback.reasonCode = "rollback_failed";
    save("failed", { terminal: true, errorCode: "rollback_failed" });
    cleanup();
    return 1;
  }
  try {
    const oldInfo = spawnServer();
    const restored = await waitForHealth(fixedBase, token, (h) => oldColourServing(h, expectedOld), { timeoutMs: plan.healthTimeoutMs, pollMs: plan.pollMs });
    if (restored.ok) {
      state.rollback.restoredVersion = expectedOld;
      state.versions.running = restored.health.body?.version ?? expectedOld;
      state.versions.webAssetsVersion = restored.health.body?.webAssetsVersion ?? state.versions.webAssetsVersion;
      save("rolled_back", { terminal: true, errorCode: code });
    } else {
      await stopVerifiedPid(oldInfo.pid, oldInfo.starttime, { group: true });
      state.rollback.restoredVersion = null;
      state.rollback.reasonCode = "rollback_failed";
      save("failed", { terminal: true, errorCode: "rollback_failed" });
    }
  } catch {
    state.rollback.restoredVersion = null;
    state.rollback.reasonCode = "rollback_failed";
    save("failed", { terminal: true, errorCode: "rollback_failed" });
  }
  cleanup();
  return 0;
}

// 仅作为复制到 configDir 的运行时 worker 被直接执行时入口。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const idx = process.argv.indexOf("--run-plan");
  if (idx >= 0 && process.argv[idx + 1]) {
    try {
      const plan = JSON.parse(fs.readFileSync(process.argv[idx + 1], "utf8"));
      runReexecWorkerPlan(plan).then(
        (code) => process.exit(code),
        (err) => {
          console.error(err?.stack ?? err);
          process.exit(1);
        },
      );
    } catch (err) {
      console.error(err?.stack ?? err);
      process.exit(1);
    }
  }
}
