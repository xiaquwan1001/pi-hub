// src/hotupdate.mjs —— 可部署热更新：候选验证 → 切新连接 → 失败回退 → 排空/守护口径。
//
// D32 / HU-2：默认单实例与已有 blue/green 前门都由这一处编排（不各造一份）。
// 约束：
//   · 只交事实（phase/versions/rollback/errorCode/mode/drain/restartId），不把主机路径/命令/日志给客户端；
//   · 切换前必须候选健康且 /v1/health 的 version/installedVersion/webAssetsVersion 与目标一致；
//   · canSwitch() 在首次变更（安装/起候选）前与提交切换前各查一次；缺失、异常、false 或 generation
//     变化都不得切换（保留旧服务，非终态 busy）；
//   · 排空超时不得杀旧任务：旧色继续服务并保留，只回报 deferred；
//   · 候选启动失败/探活超时/切后异常都保留或恢复上一可用版本（磁盘备份 + ACTIVE/进程回退）。
// 本文件自包含（只用 node 内建），以便在安装覆盖磁盘前复制到 configDir/hotupdate/runtime/ 作为
// 脱离旧进程存活的切换器（reexec 替换调用者自身时）。
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import https from "node:https";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

export const PHASES = Object.freeze(["accepted", "installing", "installed", "switching", "succeeded", "failed", "rolled_back", "unconfirmed"]);
export const ERROR_CODES = Object.freeze(["install_failed", "version_mismatch", "switch_failed", "rollback_failed", "busy", "timeout", "unconfirmed"]);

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
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, text, { mode });
  fs.renameSync(tmp, file);
}

function writeActive(file, colour) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${colour}\n`);
  fs.renameSync(tmp, file);
}

// ---------- 更新互斥锁（CLI / 自动 / 客户端共用一份） ----------
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function readUpdateLock(configDir) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(configDir, "update.lock"), "utf8"));
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

/**
 * 取得更新互斥锁（0600 文件，独占创建）。已被其它活进程持有 ⇒ 返回 {ok:false, holder}；
 * 持有者已死或超过 staleMs 视为过期锁，清掉后重试一次。releaseUpdateLock 只在 token 匹配时删除。
 */
export function acquireUpdateLock(configDir, { owner = "update", env = process.env, staleMs = 15 * 60 * 1000, now = Date.now } = {}) {
  const dir = env?.PI_HUB_CONFIG_DIR || configDir || path.join(env.HOME || "", ".config", "pi-hub");
  const file = path.join(dir, "update.lock");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const token = randomBytes(12).toString("hex");
  const payload = JSON.stringify({ owner: String(owner).slice(0, 64), pid: process.pid, token, startedAt: new Date(now()).toISOString(), at: now() });
  const tryCreate = () => {
    const fd = fs.openSync(file, "wx", 0o600);
    try {
      fs.writeSync(fd, `${payload}\n`);
    } finally {
      fs.closeSync(fd);
    }
    return { ok: true, handle: { configDir: dir, token, owner: payload.owner } };
  };
  try {
    return tryCreate();
  } catch (err) {
    if (err?.code !== "EEXIST") return { ok: false, error: String(err?.message ?? err) };
  }
  const existing = readUpdateLock(dir);
  const stale = !existing || !pidAlive(existing.pid) || now() - Number(existing.at ?? 0) > staleMs;
  if (!stale) return { ok: false, holder: { owner: existing.owner ?? "unknown", pid: existing.pid ?? null } };
  try {
    fs.unlinkSync(file);
  } catch {
    // 别人刚清掉：下面重试会再判一次
  }
  try {
    return tryCreate();
  } catch {
    const holder = readUpdateLock(dir);
    return { ok: false, holder: { owner: holder?.owner ?? "unknown", pid: holder?.pid ?? null } };
  }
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
export async function acquireSwitchLock(paths) {
  fs.mkdirSync(paths.bgDir, { recursive: true });
  const file = paths.switchLockFile;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(file, "wx", 0o600);
      try {
        fs.writeSync(fd, `${process.pid}\n`);
      } finally {
        fs.closeSync(fd);
      }
      return { ok: true, file };
    } catch (err) {
      if (err?.code !== "EEXIST") return { ok: false };
    }
    let content = "";
    try {
      content = fs.readFileSync(file, "utf8").trim();
    } catch {
      continue;
    }
    const pid = Number.parseInt(content, 10);
    if (Number.isInteger(pid) && pid > 0) {
      if (pidAlive(pid)) return { ok: false, holderPid: pid };
    } else if (content === "") {
      // shell switch.sh 用 flock 锁这个空文件：flock -n 探测占用，空闲则当过期锁清掉
      const probe = await execFileAsync("flock", ["-n", file, "-c", "true"]);
      if (!probe.ok) return { ok: false };
    }
    try {
      fs.unlinkSync(file);
    } catch {
      // 别人刚清掉：重试
    }
  }
  return { ok: false };
}

export function releaseSwitchLock(lock) {
  if (!lock?.file) return;
  try {
    if (fs.readFileSync(lock.file, "utf8").trim() !== String(process.pid)) return;
    fs.unlinkSync(lock.file);
  } catch {
    // 已经不存在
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

function writeJournal(configDir, updateId, facts) {
  try {
    const body = { updateId: SAFE_ID.test(String(updateId ?? "")) ? String(updateId) : null, ...sanitizeFacts(facts), at: new Date().toISOString() };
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

async function fetchHealth(url, token, timeoutMs = 1500) {
  // 强制新建 TCP 连接（agent:false）：前门按连接级绑定，复用连接池的旧连接会永远落到旧色。
  let target;
  try {
    target = new URL(`${url}/v1/health`);
  } catch {
    return { ok: false, status: 0, body: null };
  }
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
        rejectUnauthorized: false,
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

function healthMatches(health, { targetVersion, expectedWebAssets = undefined }) {
  if (!health?.ok && health.ok !== true) return { ok: false, reasonCode: "switch_failed" };
  const b = health.body ?? {};
  if (b.version !== targetVersion || b.installedVersion !== targetVersion) return { ok: false, reasonCode: "version_mismatch" };
  if (b.versionSkew === true) return { ok: false, reasonCode: "version_mismatch" };
  if (expectedWebAssets !== undefined && expectedWebAssets !== null) {
    if (b.webAssetsVersion !== expectedWebAssets || b.webAssetsSkew === true) return { ok: false, reasonCode: "version_mismatch" };
  }
  return { ok: true };
}

async function waitForHealth(url, token, predicate, { timeoutMs = 15000, pollMs = 200 } = {}) {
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
    if (Date.now() >= deadline) return { ok: false, health: last, reasonCode: lastReason };
    await sleep(Math.min(pollMs, Math.max(10, deadline - Date.now())));
  }
}

// ---------- 进程与端口 ----------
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
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ");
  } catch {
    return null;
  }
}

function killPidVerified(pid, { starttime = null, signal = "SIGTERM", group = false } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const stat = readProcStat(pid);
  if (!stat) return false;
  if (starttime && stat.starttime !== starttime) return false;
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

function findPidFile(configDir, port) {
  for (const file of [path.join(configDir, `hub-${port}.json`), path.join(configDir, "hub.json")]) {
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      if (Number.isInteger(data?.pid) && data.pid > 0 && (file.endsWith("hub.json") ? Number(data.port) === Number(port) : true)) {
        return { pid: data.pid, port: Number(data.port ?? port), starttime: readProcStat(data.pid)?.starttime ?? null };
      }
    } catch {
      // next
    }
  }
  return null;
}

function writeColourPid(paths, colour, info) {
  try {
    fs.mkdirSync(paths.bgDir, { recursive: true });
    fs.writeFileSync(path.join(paths.bgDir, `${colour}.pid`), `${JSON.stringify(info)}\n`, { mode: 0o600 });
  } catch {
    // 记账失败不阻断切换
  }
}

function readColourPid(paths, colour) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(paths.bgDir, `${colour}.pid`), "utf8"));
    return Number.isInteger(data?.pid) && data.pid > 0 ? data : null;
  } catch {
    return null;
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

function execFileAsync(file, args, { timeout = 8000, env = process.env } = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout, env }, (error, stdout, stderr) => {
      resolve({ ok: !error, code: error?.code ?? 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

/** 端口上的在途 TCP 连接数（Linux 用 /proc/net/tcp{,6} 统计，不依赖外部 ss）。 */
function procConnections(port) {
  let count = 0;
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let lines = [];
    try {
      lines = fs.readFileSync(file, "utf8").split("\n").slice(1);
    } catch {
      continue;
    }
    const hexPort = Number(port).toString(16).toUpperCase().padStart(4, "0");
    for (const line of lines) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 4) continue;
      const local = cols[1] ?? "";
      if (!local.endsWith(`:${hexPort}`)) continue;
      if (cols[3] === "01") count += 1; // ESTABLISHED
    }
  }
  return count;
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

// ---------- 服务适配（systemd 只在真实 systemd 宿主；隔离/测试用直连进程） ----------
function serviceModeOf(env, override) {
  if (override === "systemd" || override === "process") return override;
  return env.INVOCATION_ID ? "systemd" : "process";
}

function colourChildEnv({ env, configDir, port }) {
  const out = { ...env };
  for (const key of ["PI_HUB_WAIT_PORT_FREE", "PI_HUB_RESTART_ID", "INVOCATION_ID", "JOURNAL_STREAM"]) delete out[key];
  out.PI_HUB_CONFIG_DIR = configDir;
  out.PI_HUB_HOST = "127.0.0.1";
  out.PI_HUB_PORT = String(port);
  return out;
}

async function startColourProcess({ paths, colour, entry, port, env, configDir, spawnImpl, logFile }) {
  const childEnv = colourChildEnv({ env, configDir, port });
  fs.mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  const out = fs.openSync(logFile, "a", 0o600);
  let child;
  try {
    const spawn = spawnImpl ?? (await import("node:child_process")).spawn;
    child = spawn(process.execPath, [entry, "serve", "--port", String(port), "--host", "127.0.0.1"], {
      env: childEnv,
      detached: true,
      stdio: ["ignore", out, out],
    });
    child.unref?.();
  } finally {
    fs.closeSync(out);
  }
  const info = { pid: child.pid, port, colour, starttime: readProcStat(child.pid)?.starttime ?? null, startedAt: new Date().toISOString() };
  writeColourPid(paths, colour, info);
  return info;
}

async function startColourSystemd(colour) {
  await execFileAsync("systemctl", ["--user", "reset-failed", `pi-hub@${colour}`]);
  return execFileAsync("systemctl", ["--user", "start", `pi-hub@${colour}`]);
}

async function stopColour({ paths, colour, configDir, entry, port, env, serviceMode, spawnImpl, systemctlImpl }) {
  if (serviceMode === "systemd") {
    if (systemctlImpl) return systemctlImpl("stop", colour);
    return execFileAsync("systemctl", ["--user", "stop", `pi-hub@${colour}`]);
  }
  const info = readColourPid(paths, colour);
  if (info) {
    killPidVerified(info.pid, { starttime: info.starttime, signal: "SIGTERM", group: true });
    // 等它真的退（最多 4s），仍活着再 SIGKILL 自己的进程组
    for (let i = 0; i < 20; i += 1) {
      if (!readProcStat(info.pid)) return { ok: true };
      await sleep(200);
    }
    killPidVerified(info.pid, { starttime: info.starttime, signal: "SIGKILL", group: true });
    return { ok: true };
  }
  return { ok: true };
}

async function probeCandidate({ plan, hooks }) {
  const probePort = plan.probePort ?? (await freePort());
  const logFile = path.join(plan.paths.stateDir, `probe-${plan.targetVersion ?? "x"}.log`);
  const spawn = hooks.spawnImpl ?? (await import("node:child_process")).spawn;
  fs.mkdirSync(plan.paths.stateDir, { recursive: true, mode: 0o700 });
  const out = fs.openSync(logFile, "a", 0o600);
  let child;
  try {
    child = spawn(process.execPath, [plan.entry, "serve", "--port", String(probePort), "--host", "127.0.0.1"], {
      env: colourChildEnv({ env: plan.env, configDir: plan.configDir, port: probePort }),
      detached: true,
      stdio: ["ignore", out, out],
    });
    child.unref?.();
  } finally {
    fs.closeSync(out);
  }
  const info = { pid: child.pid, starttime: readProcStat(child.pid)?.starttime ?? null };
  const result = await waitForHealth(
    `http://127.0.0.1:${probePort}`,
    plan.token,
    (h) => healthMatches(h, { targetVersion: plan.targetVersion, expectedWebAssets: plan.expectedWebAssets }),
    { timeoutMs: plan.healthTimeoutMs, pollMs: plan.pollMs },
  );
  // 探测进程只用于验证候选，验证完必停（不碰旧服务）。
  killPidVerified(info.pid, { starttime: info.starttime, signal: "SIGTERM", group: true });
  for (let i = 0; i < 10 && readProcStat(info.pid); i += 1) await sleep(100);
  if (readProcStat(info.pid)) killPidVerified(info.pid, { starttime: info.starttime, signal: "SIGKILL", group: true });
  return result;
}

// ---------- canSwitch 契约 ----------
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

// ---------- 主流程 ----------
/**
 * 可调用热更新入口（由 src/update-install.mjs 导出 runHotUpdate）。
 * options:
 *   updateId, targetVersion, configDir, onPhase, canSwitch,
 *   entry (running bin entry), installDir, env, log,
 *   hooks: { runInstall, spawnImpl, healthTimeoutMs, drainTimeoutMs, pollMs, systemctlImpl }
 * 返回只含事实的结果；同时把每阶段事实写 configDir/hotupdate/journal-<id>.json。
 */
export async function runHotUpdateCore(options = {}, hooks = {}) {
  const configDir = options.configDir || hooks.configDir || hooks.defaultConfigDir?.() || path.join(process.env.HOME || "", ".config", "pi-hub");
  const env = options.env ?? process.env;
  const paths = hotupdatePaths({ configDir, env });
  const updateId = options.updateId ?? null;
  const targetVersion = typeof options.targetVersion === "string" && options.targetVersion.trim() ? options.targetVersion.trim() : null;
  const onPhase = typeof options.onPhase === "function" ? options.onPhase : () => {};
  const entry = options.entry ?? hooks.entry;
  const installDir = options.installDir ?? hooks.installDir ?? (entry ? path.resolve(path.dirname(entry), "..") : null);
  const healthTimeoutMs = options.healthTimeoutMs ?? hooks.healthTimeoutMs ?? 15000;
  const drainTimeoutMs = options.drainTimeoutMs ?? hooks.drainTimeoutMs ?? 30000;
  const pollMs = options.pollMs ?? hooks.pollMs ?? 150;
  const serviceMode = serviceModeOf(env, options.serviceMode ?? hooks.serviceMode);
  const token = options.token ?? readConfigToken(configDir);
  const versions = { target: targetVersion, installed: null, running: null, webAssetsVersion: null };
  const rollback = { attempted: false, restoredVersion: null, reasonCode: null };
  const drain = { drained: false, deferred: false };
  let mode = null;
  let restartId = null;
  let phase = "accepted";
  let terminal = false;
  let errorCode = null;
  const facts = () => ({ phase, terminal, errorCode, mode, versions, rollback, drain, restartId });
  const emit = (nextPhase, extra = {}) => {
    phase = nextPhase;
    if ("terminal" in extra) terminal = extra.terminal;
    if ("errorCode" in extra) errorCode = extra.errorCode ?? null;
    if ("mode" in extra && extra.mode) mode = extra.mode;
    if ("restartId" in extra && extra.restartId) restartId = extra.restartId;
    if (extra.drain) Object.assign(drain, extra.drain);
    const snap = sanitizeFacts(facts());
    writeJournal(configDir, updateId, facts());
    try {
      onPhase(phase, snap);
    } catch {
      // 回调异常不能截断切换/回退
    }
    return facts();
  };
  const finish = (nextPhase, extra = {}) => {
    emit(nextPhase, { terminal: true, ...extra });
    return { ok: nextPhase === "succeeded", updateId, ...sanitizeFacts(facts()) };
  };
  const result = (extra = {}) => ({ ok: false, updateId, ...sanitizeFacts(facts()), ...extra });

  emit("accepted", {});
  if (!targetVersion) return finish("failed", { errorCode: "version_mismatch" });
  if (!entry || !installDir) return finish("failed", { errorCode: "switch_failed" });
  const token0 = readConfigToken(configDir);

  // 1) 首次变更前查 canSwitch：缺失/异常/不允许都不得安装或切换。
  const pre = await checkCanSwitch(options.canSwitch);
  if (!pre.ok) {
    return result({ errorCode: pre.reasonCode ?? "busy", terminal: false });
  }
  let generation = pre.generation ?? null;

  // 2) 互斥锁（CLI / 自动 / 客户端一次只允许一个更新）
  let lock = null;
  if (options.skipLock !== true) {
    const acquired = acquireUpdateLock(configDir, { owner: updateId ?? "hotupdate", env });
    if (!acquired.ok) return result({ errorCode: "busy", terminal: false });
    lock = acquired.handle;
  }
  const releaseLock = () => {
    if (lock) releaseUpdateLock(lock);
    lock = null;
  };
  // 自替换（reexec 且调用者就是旧进程）需要脱离进程组的 worker：安装覆盖前先复制一份运行时脚本。
  try {
    const runtimeDir = path.join(paths.stateDir, "runtime");
    fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    fs.copyFileSync(fileURLToPath(import.meta.url), path.join(runtimeDir, "hotupdate.mjs"));
  } catch {
    // 复制失败只影响 self-reexec 分支；普通路径仍可执行
  }
  try {
    // 3) 安装（磁盘已是目标版本时跳过）
    const currentInstalled = packageVersionAt(installDir);
    versions.installed = currentInstalled;
    if (currentInstalled === targetVersion) {
      // 已装好
    } else {
      emit("installing", { errorCode: null });
      const oldVersion = currentInstalled;
      const backupDir = path.join(paths.stateDir, "backup");
      try {
        backupInstallDir(installDir, backupDir);
      } catch {
        return finish("failed", { errorCode: "install_failed" });
      }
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
        try {
          restoreInstallDir(backupDir, installDir);
          versions.installed = packageVersionAt(installDir);
          rollback.attempted = true;
          rollback.restoredVersion = oldVersion;
          rollback.reasonCode = "install_failed";
        } catch {
          rollback.reasonCode = "rollback_failed";
        }
        return finish("failed", { errorCode: "install_failed" });
      }
      if (versions.installed !== targetVersion) {
        try {
          restoreInstallDir(backupDir, installDir);
          versions.installed = packageVersionAt(installDir);
          rollback.attempted = true;
          rollback.restoredVersion = oldVersion;
          rollback.reasonCode = "version_mismatch";
        } catch {
          rollback.reasonCode = "rollback_failed";
        }
        return finish("failed", { errorCode: "version_mismatch" });
      }
    }
    const expectedWebAssets = webAssetsVersionAt(installDir);
    emit("installed", { errorCode: null });

    // 4) 部署模式判定
    const oldColour = readActiveColour(paths.activeFile);
    const fixedInfo = options.fixedPort ? { port: options.fixedPort, host: options.fixedHost ?? "127.0.0.1" } : await inferFixedPort({ configDir, env, fallback: paths.ports.front });
    const oldFixed = oldColour ? await fetchHealth(`http://127.0.0.1:${paths.ports.front}`, token0) : await fetchHealth(`http://127.0.0.1:${fixedInfo.port}`, token0);
    mode = oldColour && oldFixed.ok ? "bluegreen" : "reexec";
    versions.running = oldFixed.ok ? oldFixed.body?.version ?? null : null;
    versions.webAssetsVersion = expectedWebAssets ?? null;
    // 已经在运行目标版本（且 web assets 相符）⇒ 幂等成功，不重复起色/翻转。
    if (oldFixed.ok && healthMatches(oldFixed, { targetVersion, expectedWebAssets }).ok) {
      versions.webAssetsVersion = oldFixed.body?.webAssetsVersion ?? expectedWebAssets ?? null;
      emit("succeeded", { terminal: true, errorCode: null, mode, drain: { drained: true, deferred: false } });
      releaseLock();
      return { ok: true, updateId, ...sanitizeFacts(facts()) };
    }

    const shared = { options, hooks, configDir, env, paths, entry, installDir, updateId, targetVersion, expectedWebAssets, healthTimeoutMs, drainTimeoutMs, pollMs, serviceMode, token: token0, versions, rollback, drain, emit, finish, result, facts, getGeneration: () => generation, setGeneration: (g) => { generation = g; }, releaseLock };
    if (mode === "bluegreen") return await runBlueGreen({ ...shared, oldColour });
    return await runReexec(shared);
  } catch (err) {
    releaseLock();
    return finish("failed", { errorCode: "switch_failed" });
  }
}

async function inferFixedPort({ configDir, env, fallback }) {
  const envPort = Number.parseInt(env.PI_HUB_PORT ?? "", 10);
  if (Number.isInteger(envPort) && envPort > 0 && envPort < 65536) return { port: envPort, host: env.PI_HUB_HOST || "127.0.0.1" };
  try {
    const listen = JSON.parse(fs.readFileSync(path.join(configDir, "listen.json"), "utf8"));
    if (Number.isInteger(listen?.port) && listen.port > 0) return { port: listen.port, host: listen.host || "127.0.0.1" };
  } catch {
    // fall through
  }
  for (const name of fs.readdirSync(configDir).filter((f) => /^hub-\d+\.json$/.test(f))) {
    const port = Number(name.match(/^hub-(\d+)\.json$/)[1]);
    if (port > 0) return { port, host: "127.0.0.1" };
  }
  return { port: fallback, host: "127.0.0.1" };
}

async function runBlueGreen(ctx) {
  const { options, hooks, configDir, env, paths, entry, installDir, targetVersion, expectedWebAssets, healthTimeoutMs, drainTimeoutMs, pollMs, serviceMode, token, versions, rollback, drain, emit, finish, result, oldColour, getGeneration, setGeneration, releaseLock } = ctx;
  const newColour = oldColour === "blue" ? "green" : "blue";
  const oldPort = colourPort(paths, oldColour);
  const newPort = colourPort(paths, newColour);
  const frontBase = `http://127.0.0.1:${paths.ports.front}`;
  const newBase = `http://127.0.0.1:${newPort}`;
  const backupDir = path.join(paths.stateDir, "backup");

  // A) 起候选色并验证健康/版本（旧色继续服务，ACTIVE 尚未翻转）
  let candidatePid = null;
  try {
    if (serviceMode === "systemd") {
      await startColourSystemd(newColour);
    } else {
      candidatePid = await startColourProcess({
        paths,
        colour: newColour,
        entry,
        port: newPort,
        env,
        configDir,
        spawnImpl: hooks.spawnImpl,
        logFile: path.join(paths.stateDir, `colour-${newColour}.log`),
      });
    }
  } catch {
    return finish("failed", { errorCode: "switch_failed", mode: "bluegreen" });
  }
  const candHealth = await waitForHealth(newBase, token, (h) => healthMatches(h, { targetVersion, expectedWebAssets }), { timeoutMs: healthTimeoutMs, pollMs });
  if (!candHealth.ok) {
    const code = candHealth.reasonCode === "version_mismatch" ? "version_mismatch" : candHealth.reasonCode === "timeout" ? "timeout" : "switch_failed";
    // 候选未就绪：保留旧色，停掉候选，恢复磁盘旧版本
    await stopColour({ paths, colour: newColour, configDir, entry, port: newPort, env, serviceMode, spawnImpl: hooks.spawnImpl, systemctlImpl: hooks.systemctlImpl });
    if (candidatePid) killPidVerified(candidatePid.pid, { starttime: candidatePid.starttime, signal: "SIGKILL", group: true });
    try {
      if (restoreInstallDir(backupDir, installDir)) {
        versions.installed = packageVersionAt(installDir);
        rollback.attempted = true;
        rollback.restoredVersion = versions.installed;
        rollback.reasonCode = code;
      }
    } catch {
      rollback.reasonCode = "rollback_failed";
    }
    const fixed = await fetchHealth(frontBase, token);
    versions.running = fixed.ok ? fixed.body?.version ?? null : versions.running;
    releaseLock();
    return finish("failed", { errorCode: code, mode: "bluegreen" });
  }
  versions.webAssetsVersion = candHealth.health?.body?.webAssetsVersion ?? expectedWebAssets ?? null;

  // B) 提交切换前重查 canSwitch（含 generation 竞态检查）
  const finalCheck = await checkCanSwitch(options.canSwitch, getGeneration());
  if (!finalCheck.ok) {
    await stopColour({ paths, colour: newColour, configDir, entry, port: newPort, env, serviceMode, spawnImpl: hooks.spawnImpl, systemctlImpl: hooks.systemctlImpl });
    if (candidatePid) killPidVerified(candidatePid.pid, { starttime: candidatePid.starttime, signal: "SIGKILL", group: true });
    releaseLock();
    return result({ errorCode: finalCheck.reasonCode ?? "busy", mode: "bluegreen", terminal: false, phase: "installed" });
  }
  setGeneration(finalCheck.generation ?? null);
  const swLock = await acquireSwitchLock(paths);
  if (!swLock.ok) {
    await stopColour({ paths, colour: newColour, configDir, entry, port: newPort, env, serviceMode, spawnImpl: hooks.spawnImpl, systemctlImpl: hooks.systemctlImpl });
    if (candidatePid) killPidVerified(candidatePid.pid, { starttime: candidatePid.starttime, signal: "SIGKILL", group: true });
    releaseLock();
    return result({ errorCode: "busy", mode: "bluegreen", terminal: false, phase: "installed" });
  }

  // C) 同步翻转 ACTIVE（紧接 canSwitch 决议，无 await，避免新写者插入）
  emit("switching", { errorCode: null, mode: "bluegreen" });
  writeActive(paths.activeFile, newColour);

  // D) 经固定前门验证新连接真的到目标版本
  const switched = await waitForHealth(frontBase, token, (h) => healthMatches(h, { targetVersion, expectedWebAssets }), { timeoutMs: healthTimeoutMs, pollMs });
  if (!switched.ok) {
    // 切后异常：恢复上一 ACTIVE，必要时重启旧色（从备份恢复磁盘后）
    rollback.attempted = true;
    rollback.reasonCode = switched.reasonCode === "version_mismatch" ? "version_mismatch" : "switch_failed";
    try {
      writeActive(paths.activeFile, oldColour);
      const restoredDisk = restoreInstallDir(backupDir, installDir);
      if (restoredDisk) versions.installed = packageVersionAt(installDir);
      let oldHealth = await fetchHealth(`http://127.0.0.1:${oldPort}`, token);
      if (!oldHealth.ok) {
        if (!restoredDisk && restoreInstallDir(backupDir, installDir)) versions.installed = packageVersionAt(installDir);
        if (serviceMode === "systemd") await startColourSystemd(oldColour);
        else {
          await startColourProcess({ paths, colour: oldColour, entry, port: oldPort, env, configDir, spawnImpl: hooks.spawnImpl, logFile: path.join(paths.stateDir, `colour-${oldColour}.log`) });
        }
        await waitForHealth(`http://127.0.0.1:${oldPort}`, token, (h) => h.ok, { timeoutMs: healthTimeoutMs, pollMs });
      }
      const restored = await waitForHealth(frontBase, token, (h) => h.ok && h.body?.version === versions.running, { timeoutMs: healthTimeoutMs, pollMs });
      if (restored.ok) {
        rollback.restoredVersion = versions.running ?? restored.health.body?.version ?? null;
        await stopColour({ paths, colour: newColour, configDir, entry, port: newPort, env, serviceMode, spawnImpl: hooks.spawnImpl, systemctlImpl: hooks.systemctlImpl });
        if (candidatePid) killPidVerified(candidatePid.pid, { starttime: candidatePid.starttime, signal: "SIGKILL", group: true });
        releaseSwitchLock(swLock);
        releaseLock();
        return finish("rolled_back", { errorCode: rollback.reasonCode, mode: "bluegreen" });
      }
      rollback.reasonCode = "rollback_failed";
      releaseSwitchLock(swLock);
      releaseLock();
      return finish("failed", { errorCode: "rollback_failed", mode: "bluegreen" });
    } catch {
      rollback.reasonCode = "rollback_failed";
      releaseSwitchLock(swLock);
      releaseLock();
      return finish("failed", { errorCode: "rollback_failed", mode: "bluegreen" });
    }
  }
  versions.running = switched.health.body?.version ?? null;
  versions.installed = switched.health.body?.installedVersion ?? versions.installed;
  versions.webAssetsVersion = switched.health.body?.webAssetsVersion ?? versions.webAssetsVersion;

  // E) 排空旧色：有在途连接/会话或 canSwitch 不允许时**不杀旧任务**；到点保留旧色并 deferred
  const drainStarted = Date.now();
  let drained = false;
  const drainDeadline = drainStarted + drainTimeoutMs;
  for (;;) {
    const oldHealth = await fetchHealth(`http://127.0.0.1:${oldPort}`, token);
    const liveOld = Number(oldHealth.body?.liveSessions ?? 0);
    const connsOld = typeof hooks.countConnections === "function" ? hooks.countConnections(oldPort) : procConnections(oldPort);
    let canNow = true;
    if (typeof options.canSwitch === "function") canNow = (await checkCanSwitch(options.canSwitch, getGeneration())).ok;
    if (liveOld === 0 && connsOld === 0 && canNow) {
      drained = true;
      break;
    }
    if (Date.now() >= drainDeadline) break;
    await sleep(Math.min(pollMs, Math.max(10, drainDeadline - Date.now())));
  }
  Object.assign(drain, { drained, deferred: !drained });

  // 先落终态事实再停旧色（旧色若是调用者自身，进程会在停它时退出；journal 已保存）
  const finalExtra = { mode: "bluegreen", drain: { drained, deferred: !drained } };
  finish("succeeded", finalExtra);
  releaseSwitchLock(swLock);
  releaseLock();
  if (drained) {
    await stopColour({ paths, colour: oldColour, configDir, entry, port: oldPort, env, serviceMode, spawnImpl: hooks.spawnImpl, systemctlImpl: hooks.systemctlImpl });
    try {
      fs.rmSync(backupDir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响成功结论
    }
  }
  return { ok: true, updateId: ctx.updateId, ...sanitizeFacts(ctx.facts()) };
}

async function runReexec(ctx) {
  const { options, hooks, configDir, env, paths, entry, installDir, updateId, targetVersion, expectedWebAssets, healthTimeoutMs, pollMs, token, versions, rollback, drain, emit, finish, result, facts, getGeneration, setGeneration, releaseLock } = ctx;
  let restartId = null;
  const fixed = options.fixedPort
    ? { port: options.fixedPort, host: options.fixedHost ?? "127.0.0.1" }
    : await inferFixedPort({ configDir, env, fallback: paths.ports.front });
  const fixedBase = `http://${fixed.host === "0.0.0.0" ? "127.0.0.1" : fixed.host}:${fixed.port}`;
  const before = await fetchHealth(fixedBase, token);
  const oldVersion = versions.running ?? before.body?.version ?? null;
  versions.running = oldVersion;

  // A) 候选探测（独立临时端口，不动旧服务）
  const probe = await probeCandidate({ plan: { paths, stateDir: paths.stateDir, entry, env, configDir, token, targetVersion, expectedWebAssets, healthTimeoutMs, pollMs, probePort: options.probePort }, hooks });
  if (!probe.ok) {
    const code = probe.reasonCode === "version_mismatch" ? "version_mismatch" : probe.reasonCode === "timeout" ? "timeout" : "switch_failed";
    const backupDir = path.join(paths.stateDir, "backup");
    try {
      if (restoreInstallDir(backupDir, installDir)) {
        versions.installed = packageVersionAt(installDir);
        rollback.attempted = true;
        rollback.restoredVersion = versions.installed;
        rollback.reasonCode = code;
      }
    } catch {
      rollback.reasonCode = "rollback_failed";
    }
    releaseLock();
    return finish("failed", { errorCode: code, mode: "reexec" });
  }
  versions.webAssetsVersion = probe.health?.body?.webAssetsVersion ?? expectedWebAssets ?? null;

  // B) 提交前重查 canSwitch
  const finalCheck = await checkCanSwitch(options.canSwitch, getGeneration());
  if (!finalCheck.ok) {
    releaseLock();
    return result({ errorCode: finalCheck.reasonCode ?? "busy", mode: "reexec", terminal: false, phase: "installed" });
  }
  setGeneration(finalCheck.generation ?? null);

  const oldPidInfo = options.oldPid
    ? { pid: options.oldPid, starttime: options.oldStarttime ?? readProcStat(options.oldPid)?.starttime ?? null }
    : findPidFile(configDir, fixed.port);
  const backupDir = path.join(paths.stateDir, "backup");
  restartId = updateId && SAFE_ID.test(updateId) ? updateId : randomBytes(8).toString("hex");
  const spawn = hooks.spawnImpl ?? (await import("node:child_process")).spawn;
  const logFile = path.join(paths.stateDir, `reexec-${targetVersion}.log`);
  fs.mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  const swLock = await acquireSwitchLock(paths);
  if (!swLock.ok) {
    releaseLock();
    return result({ errorCode: "busy", mode: "reexec", terminal: false, phase: "installed" });
  }

  // 调用者就是旧 hub 进程：交给脱离进程组的 worker 完成换新/验证/回退（旧进程退出不能中断编排）。
  if (oldPidInfo && oldPidInfo.pid === process.pid) {
    const planFile = path.join(paths.stateDir, `plan-${updateId && SAFE_ID.test(updateId) ? updateId : "latest"}.json`);
    const runtimeModule = path.join(paths.stateDir, "runtime", "hotupdate.mjs");
    const plan = {
      configDir,
      updateId,
      targetVersion,
      expectedWebAssets,
      healthTimeoutMs,
      pollMs,
      token,
      fixedPort: fixed.port,
      fixedHost: fixed.host,
      entry,
      installDir,
      backupDir,
      oldPid: oldPidInfo.pid,
      oldStarttime: oldPidInfo.starttime,
      previousVersion: oldVersion,
      restartId,
      versions: { ...versions },
      rollback: { ...rollback },
      drain: { ...drain },
    };
    try {
      fs.writeFileSync(planFile, `${JSON.stringify(plan)}\n`, { mode: 0o600 });
      emit("switching", { errorCode: null, mode: "reexec", restartId, terminal: false });
      releaseSwitchLock(swLock);
      releaseLock();
      const worker = spawn(process.execPath, [runtimeModule, "--run-plan", planFile], {
        env: { ...env, PI_HUB_CONFIG_DIR: configDir },
        detached: true,
        stdio: "ignore",
      });
      worker.unref?.();
      return { ok: true, updateId, ...sanitizeFacts(facts()), phase: "switching", terminal: false, mode: "reexec", restartId };
    } catch {
      releaseSwitchLock(swLock);
      releaseLock();
      return finish("failed", { errorCode: "switch_failed", mode: "reexec" });
    }
  }

  const spawnServer = () => {
    const childEnv = colourChildEnv({ env, configDir, port: fixed.port });
    childEnv.PI_HUB_WAIT_PORT_FREE = "1";
    childEnv.PI_HUB_RESTART_ID = restartId;
    if (fixed.host) childEnv.PI_HUB_HOST = fixed.host;
    const out = fs.openSync(logFile, "a", 0o600);
    let child;
    try {
      child = spawn(process.execPath, [entry, "serve", "--port", String(fixed.port), "--host", fixed.host ?? "127.0.0.1"], {
        env: childEnv,
        detached: true,
        stdio: ["ignore", out, out],
      });
      child.unref?.();
    } finally {
      fs.closeSync(out);
    }
    return { pid: child.pid, starttime: readProcStat(child.pid)?.starttime ?? null };
  };

  emit("switching", { errorCode: null, mode: "reexec", restartId });
  let newInfo;
  try {
    newInfo = spawnServer();
  } catch {
    releaseSwitchLock(swLock);
    releaseLock();
    return finish("failed", { errorCode: "switch_failed", mode: "reexec" });
  }
  // 旧进程退出让出端口（先 spawn 新进程，它带 WAIT_PORT_FREE 重试）；验证 pid 身份后再发信号。
  if (oldPidInfo) killPidVerified(oldPidInfo.pid, { starttime: oldPidInfo.starttime, signal: "SIGTERM" });

  const sw = await waitForHealth(fixedBase, token, (h) => healthMatches(h, { targetVersion, expectedWebAssets }), { timeoutMs: healthTimeoutMs, pollMs });
  if (!sw.ok) {
    rollback.attempted = true;
    rollback.reasonCode = sw.reasonCode === "version_mismatch" ? "version_mismatch" : sw.reasonCode === "timeout" ? "timeout" : "switch_failed";
    killPidVerified(newInfo.pid, { starttime: newInfo.starttime, signal: "SIGKILL", group: true });
    try {
      restoreInstallDir(backupDir, installDir);
      versions.installed = packageVersionAt(installDir);
      const oldInfo = spawnServer();
      const restored = await waitForHealth(fixedBase, token, (h) => h.ok && h.body?.version === oldVersion, { timeoutMs: healthTimeoutMs, pollMs });
      if (restored.ok) {
        rollback.restoredVersion = oldVersion ?? restored.health.body?.version ?? null;
        versions.running = restored.health.body?.version ?? oldVersion;
        releaseSwitchLock(swLock);
        releaseLock();
        return finish("rolled_back", { errorCode: rollback.reasonCode, mode: "reexec" });
      }
      void oldInfo;
      rollback.reasonCode = "rollback_failed";
      releaseSwitchLock(swLock);
      releaseLock();
      return finish("failed", { errorCode: "rollback_failed", mode: "reexec" });
    } catch {
      rollback.reasonCode = "rollback_failed";
      releaseSwitchLock(swLock);
      releaseLock();
      return finish("failed", { errorCode: "rollback_failed", mode: "reexec" });
    }
  }
  versions.running = sw.health.body?.version ?? null;
  versions.installed = sw.health.body?.installedVersion ?? versions.installed;
  versions.webAssetsVersion = sw.health.body?.webAssetsVersion ?? versions.webAssetsVersion;
  emit("succeeded", { terminal: true, errorCode: null, mode: "reexec", restartId, drain: { drained: true, deferred: false } });
  try {
    fs.rmSync(backupDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
  releaseSwitchLock(swLock);
  releaseLock();
  return { ok: true, updateId, ...sanitizeFacts(facts()) };
}

/** 脱离旧进程的 reexec 切换 worker：换新/验证/回退/写 journal，不依赖调用者存活。 */
async function runReexecWorkerPlan(plan) {
  const env = process.env;
  const configDir = plan.configDir;
  const paths = hotupdatePaths({ configDir, env });
  const lock = acquireUpdateLock(configDir, { owner: "hotupdate-worker", env });
  if (!lock.ok) {
    writeJournal(configDir, plan.updateId, { phase: "installed", terminal: false, errorCode: "busy", mode: "reexec", versions: plan.versions, rollback: plan.rollback, drain: plan.drain, restartId: plan.restartId });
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
  const save = (phase, extra = {}) => {
    Object.assign(state, extra);
    state.phase = phase;
    writeJournal(configDir, plan.updateId, state);
  };
  const token = plan.token ?? readConfigToken(configDir);
  const fixed = { port: plan.fixedPort, host: plan.fixedHost ?? "127.0.0.1" };
  const fixedBase = `http://${fixed.host === "0.0.0.0" ? "127.0.0.1" : fixed.host}:${fixed.port}`;
  const spawn = (await import("node:child_process")).spawn;
  const logFile = path.join(paths.stateDir, `reexec-${plan.targetVersion}.log`);
  fs.mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  const spawnServer = () => {
    const childEnv = colourChildEnv({ env, configDir, port: fixed.port });
    childEnv.PI_HUB_WAIT_PORT_FREE = "1";
    childEnv.PI_HUB_RESTART_ID = plan.restartId ?? "";
    if (fixed.host) childEnv.PI_HUB_HOST = fixed.host;
    const out = fs.openSync(logFile, "a", 0o600);
    let child;
    try {
      child = spawn(process.execPath, [plan.entry, "serve", "--port", String(fixed.port), "--host", fixed.host ?? "127.0.0.1"], {
        env: childEnv,
        detached: true,
        stdio: ["ignore", out, out],
      });
      child.unref?.();
    } finally {
      fs.closeSync(out);
    }
    return { pid: child.pid, starttime: readProcStat(child.pid)?.starttime ?? null };
  };
  let newInfo;
  try {
    newInfo = spawnServer();
  } catch {
    save("failed", { terminal: true, errorCode: "switch_failed" });
    releaseUpdateLock(lock.handle);
    return 1;
  }
  if (plan.oldPid) killPidVerified(plan.oldPid, { starttime: plan.oldStarttime, signal: "SIGTERM" });
  const sw = await waitForHealth(fixedBase, token, (h) => healthMatches(h, { targetVersion: plan.targetVersion, expectedWebAssets: plan.expectedWebAssets }), { timeoutMs: plan.healthTimeoutMs, pollMs: plan.pollMs });
  if (sw.ok) {
    state.versions.running = sw.health.body?.version ?? null;
    state.versions.installed = sw.health.body?.installedVersion ?? state.versions.installed;
    state.versions.webAssetsVersion = sw.health.body?.webAssetsVersion ?? state.versions.webAssetsVersion;
    try {
      fs.rmSync(plan.backupDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    save("succeeded", { terminal: true, errorCode: null, drain: { drained: true, deferred: false } });
    releaseUpdateLock(lock.handle);
    return 0;
  }
  state.rollback.attempted = true;
  const code = sw.reasonCode === "version_mismatch" ? "version_mismatch" : sw.reasonCode === "timeout" ? "timeout" : "switch_failed";
  state.rollback.reasonCode = code;
  killPidVerified(newInfo.pid, { starttime: newInfo.starttime, signal: "SIGKILL", group: true });
  try {
    restoreInstallDir(plan.backupDir, plan.installDir);
    state.versions.installed = packageVersionAt(plan.installDir);
    spawnServer();
    const restored = await waitForHealth(fixedBase, token, (h) => h.ok && h.body?.version === plan.previousVersion, { timeoutMs: plan.healthTimeoutMs, pollMs: plan.pollMs });
    if (restored.ok) {
      state.rollback.restoredVersion = plan.previousVersion ?? restored.health.body?.version ?? null;
      state.versions.running = restored.health.body?.version ?? plan.previousVersion;
      save("rolled_back", { terminal: true, errorCode: code });
    } else {
      state.rollback.reasonCode = "rollback_failed";
      save("failed", { terminal: true, errorCode: "rollback_failed" });
    }
  } catch {
    state.rollback.reasonCode = "rollback_failed";
    save("failed", { terminal: true, errorCode: "rollback_failed" });
  }
  releaseUpdateLock(lock.handle);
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
        () => process.exit(1),
      );
    } catch {
      process.exit(1);
    }
  }
}
