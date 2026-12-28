// cli-control.mjs —— `pi-hub status|start|restart|stop` 的进程控制面（与 bin 解耦，好单测）。
//
// 设计口径（2026-12-06 用户实测反馈）：
//   1) 控制类命令一律「确认到结果再返回」：start/restart 结尾必须打印实测的 health 与耗时，
//      不许只把 systemctl 的退出码当成成功（以前 `systemctl restart` 停旧进程要等 30 s，用户不知道好没好）。
//   2) 两种运行模式，判定顺序固定：
//        有 systemd 用户单元（LoadState=loaded）→ 交给 systemd（restart/stop 才能一次停干净 cgroup）
//        否则 → 自己 detach 一个 serve 进程，pid 落 CONFIG_DIR/hub-<port>.json
//      显式给了 `--port` 或 `--host` = 一定是「临时实例」模式（调用方传 forceDetach；不碰 systemd 单元）。
//      pidfile 按端口分文件，多端口实例互不覆盖；旧的单份 hub.json 只在端口匹配时被读（不迁移、不删）。
//   3) 所有外部命令都带 timeout（系统级硬规则）：systemctl/health 探测都不许无限等。
import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { FROZEN_REASON, frozenEnabled } from "./frozen.mjs";
import { logMaxBytesFromEnv, rotateLogFile } from "./log-rotate.mjs";

export const UNIT = "pi-hub";
/**
 * 单元基本名（不带 `.service`）：`PI_HUB_UNIT_NAME` 覆盖，默认 `UNIT`。
 * 冒烟脚本（scripts/systemd-smoke.sh）靠它用一个临时 unit 名跑真 systemd，绝不碰用户的 `pi-hub`。
 * 末尾的 `.service`/`.timer` 后缀接受但在名字里去掉：`--unit pi-hub.service` 不该生成 `pi-hub.service.service`。
 */
export function unitNameOf(env = process.env) {
  const raw = String(env.PI_HUB_UNIT_NAME ?? "").trim();
  if (!raw) return UNIT;
  return raw.replace(/\.(service|timer)$/, "");
}
/** systemd 单次操作的上限：正常 stop/start 都在 1 s 级，卡住就是真有东西拖着，早点报出来。 */
export const SYSTEMCTL_TIMEOUT_MS = 20000;
/** 起进程之后等 health 的上限（慢机器 + pi 版本探测在后台跑，不需要它）。 */
export const HEALTH_TIMEOUT_MS = 15000;

/** execFile 的 promise 化；**永远**带 timeout + killSignal，绝不裸调。 */
export function run(cmd, args, { timeout = 5000, env = process.env } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, killSignal: "SIGKILL", env, encoding: "utf8" }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err ? (err.code ?? 1) : 0,
        timedOut: Boolean(err?.killed),
        stdout: String(stdout ?? ""),
        stderr: String(stderr ?? ""),
      });
    });
  });
}

function parseShow(text) {
  const out = {};
  for (const line of String(text).split("\n")) {
    const i = line.indexOf("=");
    if (i <= 0) continue;
    out[line.slice(0, i)] = line.slice(i + 1);
  }
  return out;
}

/**
 * 本机 systemd 用户单元是否可用（只读判定，不改任何状态）。
 * 返回 `{usable, loaded, active, sub, mainPid, since, reason}`。
 * 非 Linux / systemctl 不在 PATH / 单元没装 —— 都只是 `usable:false`，调用方退回 detach 模式。
 */
export async function systemdState({ env = process.env, unit = unitNameOf(env), timeout = 4000 } = {}) {
  if (process.platform !== "linux") return { usable: false, reason: "非 Linux，没有 systemd 用户单元" };
  if (env.PI_HUB_NO_SYSTEMD === "1") return { usable: false, reason: "PI_HUB_NO_SYSTEMD=1" };
  const res = await run(
    "systemctl",
    ["--user", "show", unit, "-p", "LoadState", "-p", "ActiveState", "-p", "SubState", "-p", "MainPID", "-p", "ExecMainStartTimestamp", "-p", "NRestarts"],
    { timeout, env },
  );
  if (!res.ok) return { usable: false, reason: `systemctl 不可用（${(res.stderr || res.stdout).trim().split("\n")[0] || `exit ${res.code}`}）` };
  const props = parseShow(res.stdout);
  const loaded = props.LoadState === "loaded";
  return {
    usable: loaded,
    loaded,
    unit,
    reason: loaded ? null : `单元 ${unit}.service 未安装（LoadState=${props.LoadState ?? "?"}）`,
    active: props.ActiveState ?? "unknown",
    sub: props.SubState ?? "unknown",
    mainPid: Number(props.MainPID ?? 0) || null,
    since: props.ExecMainStartTimestamp || null,
    nRestarts: Number(props.NRestarts ?? 0) || 0,
  };
}

/**
 * pidfile：detach 起来的 hub 自己写（serve 监听成功后写一次），stop 靠它精确定位。
 * 按端口分文件（`hub-<port>.json`）：同机跑多个端口的临时实例时不会互相覆盖。
 */
export function pidFile(configDir, port) {
  return path.join(configDir, `hub-${port}.json`);
}

/** cli-r1 及更早的单份 pidfile（不分端口）；只在端口匹配时兼容读，不迁移、不删。 */
export function legacyPidFile(configDir) {
  return path.join(configDir, "hub.json");
}

function readPidFileAt(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return Number.isInteger(data?.pid) && data.pid > 0 ? data : null;
  } catch {
    return null;
  }
}

/**
 * 读目标端口的 pidfile：先 `hub-<port>.json`，再回落旧 `hub.json`（**仅当**它的 port 就是这个端口）。
 * 回落只为兼容升级前留下的老实例；旧文件保持原样（在跑的老实例还要靠它被 stop 认出来）。
 */
export function readPidFile(configDir, port) {
  const own = readPidFileAt(pidFile(configDir, port));
  if (own) return own;
  const legacy = readPidFileAt(legacyPidFile(configDir));
  if (legacy && Number(legacy.port) === Number(port)) return legacy;
  return null;
}

/**
 * procfs 根目录：正常就是 `/proc`；`PI_HUB_PROC_ROOT` 只给测试指到假的 procfs 目录用
 * （真机没法把随便一个进程塞进 pi-hub.service 的 cgroup 去验归属兜底）。
 */
export function procRootOf(env = process.env) {
  return env.PI_HUB_PROC_ROOT || "/proc";
}

/**
 * `/proc/<pid>/stat` 第 22 字段 `starttime`（开机以来的 jiffies）= 进程身份，pid 复用时必变。
 * comm（第 2 字段）里可以有空格和括号，所以从**最后一个** `)` 之后切：切出来第 1 个是第 3 字段 state，
 * 于是第 22 字段 = 下标 19。进程不在/不是 Linux ⇒ `null`（身份核查走保守分支）。
 */
export function procPidStart(pid, { procRoot = "/proc" } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  let stat;
  try {
    stat = fs.readFileSync(path.join(procRoot, String(pid), "stat"), "utf8");
  } catch {
    return null;
  }
  const cut = stat.lastIndexOf(")");
  if (cut < 0) return null;
  const fields = stat.slice(cut + 1).trim().split(/\s+/);
  const starttime = Number(fields[19]);
  return Number.isInteger(starttime) && starttime >= 0 ? starttime : null;
}

/** Linux 的 USER_HZ 恒为 100（starttime 的 jiffies 单位）；120 s 的容差远超它带来的误差。 */
const PROC_HZ = 100;
/** 老 pidfile 只有 `startedAt` 时的容差：进程启动时间与 startedAt 差多少算「不是同一个进程」。 */
export const PIDFILE_START_SKEW_MS = 120_000;

/** 进程启动的墙钟时间（`/proc/stat` 的 btime + starttime jiffies）。拿不到 ⇒ `null`。 */
export function procStartEpochMs(pid, { procRoot = "/proc" } = {}) {
  const ticks = procPidStart(pid, { procRoot });
  if (ticks === null) return null;
  let btime = null;
  try {
    const m = /^btime (\d+)$/m.exec(fs.readFileSync(path.join(procRoot, "stat"), "utf8"));
    if (m) btime = Number(m[1]);
  } catch {
    return null;
  }
  if (!Number.isFinite(btime)) return null;
  return btime * 1000 + Math.round((ticks * 1000) / PROC_HZ);
}

/**
 * pidfile 里的 pid 还是当初写它的那个进程吗？
 * 先比 `pidStart`（精确）；老 pidfile 没有 `pidStart` 但有 `startedAt` 时比进程启动时间（±120 s）。
 * **拿不到证据一律不算复用**（宁可走旧行为，也不阻塞一次合法的停服）。
 * 返回 `{reused, why}`。
 */
export function pidfileIdentity(info, { procRoot = "/proc" } = {}) {
  const pidStart = procPidStart(info?.pid, { procRoot });
  if (pidStart === null) return { reused: false, why: null };
  if (Number.isInteger(info?.pidStart)) {
    return pidStart === info.pidStart
      ? { reused: false, why: null }
      : { reused: true, why: `starttime ${info.pidStart} ≠ 当前 ${pidStart}` };
  }
  const startedAt = Date.parse(info?.startedAt ?? "");
  if (!Number.isFinite(startedAt)) return { reused: false, why: null };
  const startMs = procStartEpochMs(info.pid, { procRoot });
  if (startMs === null) return { reused: false, why: null };
  const skew = Math.abs(startMs - startedAt);
  return skew > PIDFILE_START_SKEW_MS ? { reused: true, why: `进程启动时间比 startedAt 晚/早 ${Math.round(skew / 1000)}s` } : { reused: false, why: null };
}

/**
 * pidfile 身份是否**可正面核实**（= 这条 pidfile 一定是本 hub 自己写的、不是 systemd 主进程的）。
 *
 * 为什么需要它：只用 cgroup 判不出「systemd 管的」——hub 拉起的 pi 会话、以及 `start --port` detach
 * 出来的临时实例**都在同一个 cgroup**，而且 detach 双 fork 后父进程同样被 user manager 收养
 * （2026-12-10 实测：临时实例 PPID=2170 = `systemd --user`，与真 systemd 主进程一模一样）。
 *
 * 真正的区分点是**pidfile 身份**：systemd 路径从不写 pidfile；带 `pidStart`（或带 `startedAt` 且能与
 * 进程启动时间对上）的 pidfile 只可能由 detach / `start --port` 写出。所以：
 * - 身份可核实 ⇒ 是本 hub 自己的实例，允许 `stop --port`；
 * - 身份不可核实（0.22.0 的旧 `hub.json`、无 pidStart/startedAt、或拿不到 /proc）⇒ 保留拒杀（保守）。
 */
export function pidfileIdentityVerified(info, { procRoot = "/proc" } = {}) {
  const pidStart = procPidStart(info?.pid, { procRoot });
  if (pidStart === null) return false;
  if (Number.isInteger(info?.pidStart)) return pidStart === info.pidStart;
  const startedAt = Date.parse(info?.startedAt ?? "");
  if (!Number.isFinite(startedAt)) return false;
  const startMs = procStartEpochMs(info.pid, { procRoot });
  if (startMs === null) return false;
  return Math.abs(startMs - startedAt) <= PIDFILE_START_SKEW_MS;
}

/**
 * systemd 归属的**事实**判定（不含决策）：这个 pid 在 `pi-hub*.service` 的 cgroup 里、cmdline 又是 serve。
 *
 * 它**不足以**判定「systemd 管着」（会话子进程 / detach 的临时实例都满足）。要不要拒杀由调用方结合
 * [pidfileIdentityVerified] 决定：身份可核实 ⇒ 本 hub 自己的实例，放行。
 */
export function systemdCgroupOwned(pid, { procRoot = "/proc" } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    const cgroup = fs.readFileSync(path.join(procRoot, String(pid), "cgroup"), "utf8");
    if (!/(^|\/)pi-hub[^/\n]*\.service(\/|$)/m.test(cgroup)) return false;
  } catch {
    return false;
  }
  try {
    const cmdline = fs.readFileSync(path.join(procRoot, String(pid), "cmdline"), "utf8");
    return cmdline.split("\0").includes("serve");
  } catch {
    return false;
  }
}

/** 写 pidfile：用 info.port 决定文件名（serve 传的是真正绑定的端口）。 */
export function writePidFile(configDir, info) {
  try {
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    // `pidStart` = 写文件那一瞬间的进程身份：stop 靠它认得出「pid 已被别的进程复用」。
    // 只读**真实** /proc：`PI_HUB_PROC_ROOT` 只是测试探针的钩子，写进 pidfile 会留下假身份（之后 stop 判「pid 已被复用」）。
    const record = { ...info };
    const pidStart = procPidStart(info?.pid);
    if (pidStart !== null) record.pidStart = pidStart;
    fs.writeFileSync(pidFile(configDir, info.port), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** 按端口清 pidfile（旧 `hub.json` 不动：那是别的端口/老实例的凭据）。 */
export function clearPidFile(configDir, port) {
  try {
    fs.unlinkSync(pidFile(configDir, port));
    return true;
  } catch {
    return false;
  }
}

/**
 * 清掉「刚被判定为过期」的那份 pidfile，返回清掉的路径：按端口的 `hub-<port>.json` 一定清；
 * 身份是从旧 `hub.json` 读来的、且它确实指向同一个 pid 时也清（否则下一次 stop --port 还是撞它）。
 */
function clearStalePidFile(configDir, port, info) {
  const cleared = [];
  if (clearPidFile(configDir, port)) cleared.push(pidFile(configDir, port));
  const legacy = readPidFileAt(legacyPidFile(configDir));
  if (legacy && info && legacy.pid === info.pid && Number(legacy.port) === Number(port)) {
    try {
      fs.unlinkSync(legacyPidFile(configDir));
      cleared.push(legacyPidFile(configDir));
    } catch {
      /* 清不掉就留在报告里 */
    }
  }
  return cleared;
}

/** 进程还活着吗（`kill(pid,0)`；EPERM 也算活着）。 */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

/**
 * 探一次 /v1/health。`{up, ok, version, liveSessions, sessionLock, piVersion, ms}`。
 * 200 + ok / 401 unauthorized（形状对得上但不认令牌）都算 `up`——端口上确实有 hub。
 *
 * TLS：hub 可能是 https（`pi-hub install --tls-init`），而 CLI 不一定带着那对 env（值藏在 hub.env 里、
 * systemd 才读）。所以这里先试 http，连不上（握手失败）再试 https——只用于本地探活，证书校验关掉：
 * 这一步回答的是「端口上有没有东西应」，不是「对面是不是可信 hub」（后者靠令牌与指纹）。
 */
export async function probeHealth({ port, host = "127.0.0.1", token = null, timeout = 1500 } = {}) {
  try {
    return await probeHealthOnce({ port, host, token, timeout, scheme: "http" });
  } catch (err) {
    // 明文探活失败时，唯一值得再试一次的可能就是「它其实是 https」。
    try {
      return await probeHealthOnce({ port, host, token, timeout, scheme: "https" });
    } catch {
      return { up: false, ok: false, ms: err.__probe?.ms ?? 0, error: err.name === "TimeoutError" ? "timeout" : err.code ?? err.message };
    }
  }
}

/** 用 node:https 发一次 GET（自签证书要能连，所以 rejectUnauthorized:false）。
 * `fetch()` 没有这个开关（undici 的 dispatcher 不是公开 API），所以这里只给 https 探活用。 */
function httpsJson(url, { token = null, timeout = 1500 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const hostname = u.hostname.replace(/^\[|\]$/g, ""); // URL 会给 IPv6 套方括号，https.request 不认
    const req = https.request(
      {
        hostname,
        port: u.port || 443,
        path: `${u.pathname}${u.search}`,
        method: "GET",
        headers: token ? { authorization: `Bearer ${token}` } : {},
        rejectUnauthorized: false,
        timeout,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
            json: () => {
              try {
                return JSON.parse(body);
              } catch {
                return null;
              }
            },
          });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("health probe timeout")));
    req.on("error", reject);
    req.end();
  });
}

async function probeHealthOnce({ port, host, token, timeout, scheme }) {
  const started = Date.now();
  const target = `${scheme}://${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}/v1/health`;
  try {
    const res =
      scheme === "https"
        ? await httpsJson(target, { token, timeout })
        : await fetch(target, {
            headers: token ? { authorization: `Bearer ${token}` } : {},
            signal: AbortSignal.timeout(timeout),
          });
    // fetch 的 json() 返 promise，httpsJson 的返普通值 —— 统一包一层（两种都吃）。
    const body = await Promise.resolve()
      .then(() => res.json())
      .catch(() => null);
    if (res.ok && body?.ok) {
      return {
        up: true,
        ok: true,
        ms: Date.now() - started,
        version: body.version ?? null,
        liveSessions: body.liveSessions ?? null,
        sessionLock: body.sessionLock ?? null,
        piVersion: body.piVersion ?? null,
        // K1（ops-stability-r1）：版本错配可见性只读取字段，老 hub 没有就是 undefined/null。
        installedVersion: body.installedVersion ?? null,
        versionSkew: body.versionSkew === true,
        webAssetsVersion: body.webAssetsVersion ?? null,
        webAssetsSkew: body.webAssetsSkew === true,
        // 真实绑定地址（`pi-hub status` 用它纠正 listen.json 与实际监听不一致的情形）
        listen: body.listen && typeof body.listen === "object" ? body.listen : null,
        // 本进程是 http 还是 https（CLI 据此拼地址、决定要不要打指纹）
        tls: body.tls && typeof body.tls === "object" ? body.tls : null,
        scheme,
      };
    }
    if (res.status === 401) return { up: true, ok: false, unauthorized: true, status: 401, ms: Date.now() - started, scheme };
    if (res.status === 403) return { up: true, ok: false, forbidden: true, status: 403, ms: Date.now() - started, scheme };
    return { up: true, ok: false, status: res.status, ms: Date.now() - started, scheme };
  } catch (err) {
    // 网络层失败必须**招上去**：外层要靠这个异常判断「是不是该换 https 再试」。
    err.__probe = { ms: Date.now() - started, scheme };
    throw err;
  }
}

/**
 * 轮询直到 health 通（或超时）。返回最后一次探测结果 + 从调用起的耗时。
 * `onProgress` 在开始及每隔 `progressMs`（默认 1s）报一次阶段/耗时，`probe` 供测试注入；
 * 超时返回 `{timedOut:true, waitedMs, error/status}`，调用方据此给明确失败诊断而不是静默等。
 */
export async function waitHealthy({
  port,
  token = null,
  timeoutMs = HEALTH_TIMEOUT_MS,
  intervalMs = 120,
  progressMs = 1000,
  probe = probeHealth,
  onProgress = null,
} = {}) {
  const started = Date.now();
  let last = { up: false, ok: false, error: "not_started" };
  let nextReportAt = 0;
  const report = (force = false) => {
    if (typeof onProgress !== "function") return;
    const elapsedMs = Date.now() - started;
    if (!force && elapsedMs < nextReportAt) return;
    nextReportAt = elapsedMs + progressMs;
    try {
      onProgress({ elapsedMs, timeoutMs, last });
    } catch {
      // 进度回调失败不影响探活
    }
  };
  report(true);
  while (Date.now() - started < timeoutMs) {
    last = await probe({ port, token, timeout: Math.min(1500, timeoutMs) });
    if (last.ok) return { ...last, waitedMs: Date.now() - started };
    report();
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return { ...last, waitedMs: Date.now() - started, timedOut: true };
}

/** detach 一个 serve：日志追加到 CONFIG_DIR/hub.log（0600），父进程立刻返回 pid。 */
export function spawnDetachedHub({ entry, port, host, configDir, env = process.env }) {
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const logFile = path.join(configDir, "hub.log");
  // 后台常驻进程的日志无限追加会吃满盘（审计 E3）：超过上限先轮转成 hub.log.1。
  rotateLogFile(logFile, logMaxBytesFromEnv(env));
  const out = fs.openSync(logFile, "a", 0o600);
  const child = spawn(process.execPath, [entry, "serve", "--host", host, "--port", String(port)], {
    detached: true,
    stdio: ["ignore", out, out],
    env,
  });
  child.unref();
  fs.closeSync(out);
  return { pid: child.pid, logFile };
}

/** SIGTERM → 等它自己退（最多 timeoutMs）→ 还在就 SIGKILL。返回真正用的手段。 */
export async function terminatePid(pid, { timeoutMs = 5000 } = {}) {
  if (!pidAlive(pid)) return "already_gone";
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return "gone";
  }
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (!pidAlive(pid)) return "sigterm";
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* 已经退了 */
  }
  return "sigkill";
}

/**
 * `start` 的实现（只保证「起来且能应答」这一点，不做 auth/配对）。
 * `forceDetach`：显式 --port/--host 的临时实例——即使装了 systemd 单元也一律 detach，连探测都不打。
 * 返回 `{ok, mode, pid, health, waitedMs, logFile, error}`。
 */
export async function startHub({
  entry,
  port,
  host,
  configDir,
  token,
  env = process.env,
  unit = unitNameOf(env),
  forceDetach = false,
  healthTimeoutMs = HEALTH_TIMEOUT_MS,
  onHealthProgress = null,
}) {
  const svc = forceDetach ? { usable: false } : await systemdState({ unit, env });
  // T5 冻结：不再由 hub 调 systemctl 启/停/重启共享 user 服务；手工 unit 由用户自己 systemctl 管理。
  if (svc.usable && !frozenEnabled("systemdInstall", env)) {
    return {
      ok: false,
      mode: "frozen",
      error: `已装 systemd 用户单元（${unit}.service）：${FROZEN_REASON.systemdInstall}。请手工 systemctl --user start ${unit}，或用 --port/--host 起临时实例`,
    };
  }
  const mode = svc.usable ? "systemd" : "detached";
  let pid = null;
  let logFile = null;
  if (svc.usable) {
    const res = await run("systemctl", ["--user", "start", unit], { timeout: SYSTEMCTL_TIMEOUT_MS, env });
    if (!res.ok) return { ok: false, mode, error: `systemctl --user start 失败：${(res.stderr || res.stdout).trim() || `exit ${res.code}`}` };
  } else {
    const spawned = spawnDetachedHub({ entry, port, host, configDir, env });
    pid = spawned.pid;
    logFile = spawned.logFile;
  }
  const health = await waitHealthy({ port, token, timeoutMs: healthTimeoutMs, onProgress: onHealthProgress });
  if (!health.ok) {
    // 端口上确实是 hub、只是不认本机令牌（换了 PI_HUB_CONFIG_DIR / 令牌文件不一致）：
    // 进程起来了就得如实说「起来了但有令牌问题」，别报成「启动失败」让人重复拉起。
    if (health.unauthorized) return { ok: true, mode, pid, logFile, health, warn: `本机令牌与 hub 不一致（${health.status}）：检查 PI_HUB_CONFIG_DIR` };
    // detach 起来但没应答：把刚 spawn 的子进程回收，别在端口上留一个半死的 serve（best-effort）。
    let cleaned = false;
    if (pid) {
      try {
        await terminatePid(pid, { timeoutMs: 3000 });
      } catch {
        /* best-effort */
      }
      cleaned = !pidAlive(pid);
    }
    return { ok: false, mode, pid, logFile, health, cleaned, error: "hub 起来了但 /v1/health 没有应答" };
  }
  const after = pid || forceDetach ? null : await systemdState({ unit, env }); // detach 时 pid 已由 serve 写进 pidfile
  return { ok: true, mode, pid: pid ?? after?.mainPid ?? null, logFile, health, waitedMs: health.waitedMs };
}

/**
 * `stop`：有 systemd 就走 stop（一次停干净整个 cgroup），否则 pidfile → SIGTERM → SIGKILL。
 * `pidfileOnly`（显式 --port 的临时实例）：只认这个端口的 pidfile，绝不碰 systemd；
 * 没有 pidfile 就返回 `noInstance:true`（调用方据此 exit 1 并指路），不猜、不扫端口杀进程。
 * pidfile 身份对不上（pid 被复用）⇒ `stalePidfile:true`，绝不发信号，顺手清掉那份过期凭据。
 * 归属落 pi-hub*.service 的 cgroup 而 systemd 又探测不到 ⇒ `systemdOwned:true`（`systemdOwnedReason:"cgroup"`）。
 * `{ok, mode, how, wasRunning}`；本来就没跑 = `ok:true, wasRunning:false`（幂等，不算错）。
 */
export async function stopHub({ port, configDir, token, env = process.env, unit = unitNameOf(env), timeoutMs = 8000, pidfileOnly = false }) {
  const procRoot = procRootOf(env);
  const svc = pidfileOnly ? { usable: false } : await systemdState({ unit, env });
  if (svc.usable && !frozenEnabled("systemdInstall", env)) {
    return {
      ok: false,
      mode: "frozen",
      how: "none",
      wasRunning: (await probeHealth({ port, token })).up,
      error: `已装 systemd 用户单元（${unit}.service）：${FROZEN_REASON.systemdInstall}。请手工 systemctl --user stop ${unit}`,
    };
  }
  if (svc.usable) {
    const before = await probeHealth({ port, token });
    const res = await run("systemctl", ["--user", "stop", unit], { timeout: timeoutMs, env });
    if (!res.ok) return { ok: false, mode: "systemd", error: `systemctl --user stop 失败：${(res.stderr || res.stdout).trim() || `exit ${res.code}`}`, timedOut: res.timedOut };
    const after = await waitHealthDown({ port, token, timeoutMs: 5000 });
    return { ok: after.down, mode: "systemd", how: "systemd", wasRunning: before.up, health: after };
  }
  const info = readPidFile(configDir, port);
  if (pidfileOnly && !info) return { ok: false, mode: "detached", how: "none", wasRunning: false, noInstance: true };
  // 第一道守卫：pidfile 里的 pid 还是当初写它的那个进程吗？`kill(pid, 0)` 只看「有个进程占着这个号」，
  // pid 被复用（旧 hub 退了、号被别的进程拿走）时照旧发信号就是往无关进程上捅（P2 实测）。
  if (info) {
    const identity = pidfileIdentity(info, { procRoot });
    if (identity.reused) {
      const cleared = clearStalePidFile(configDir, port, info);
      return {
        ok: false,
        mode: "detached",
        how: "none",
        wasRunning: false,
        stalePidfile: true,
        stalePid: info.pid,
        cleared,
        error: `pidfile 过期（pid 已被复用）：pid ${info.pid} ${identity.why}`,
      };
    }
  }
  // pidfile 可能是旧 `hub.json` 里 systemd 实例的 MainPID（0.22.0 的 systemd hub 也写它）：
  // 只读探一次 systemd，MainPID 相同就拒绕 —— 绝不向 systemd 的 MainPID 发信号。
  if (pidfileOnly) {
    const sysd = await systemdState({ unit, env });
    if (sysd.usable && sysd.mainPid && sysd.mainPid === info.pid) {
      return {
        ok: false,
        mode: "systemd",
        how: "none",
        wasRunning: true,
        systemdOwned: true,
        systemdOwnedReason: "mainPid",
        error: `端口 ${port} 上是 systemd 管的实例（MainPID 相同）→ 用不带 --port 的 \`pi-hub stop\``,
      };
    }
    // 第二道守卫（systemd 探测不可用时的兜底归属）：cgroup 在 pi-hub*.service 里、cmdline 又是 serve，
    // **且 pidfile 身份不可核实** ⇒ 保守当成 systemd 拉的（只是 systemd 一时问不到），不发信号。
    // 身份可核实 = 本 hub 自己 detach 出来的实例（systemd 路径从不写 pidfile）⇒ 必须放行，
    // 否则会话内 `stop --port` 全被拒、测试临时实例跟着漏 serve（2026-12-10 的真 bug）。
    if (!sysd.usable && systemdCgroupOwned(info.pid, { procRoot }) && !pidfileIdentityVerified(info, { procRoot })) {
      return {
        ok: false,
        mode: "systemd",
        how: "none",
        wasRunning: pidAlive(info.pid),
        systemdOwned: true,
        systemdOwnedReason: "cgroup",
        error: `端口 ${port} 上的 pid ${info.pid} 在 pi-hub*.service 的 cgroup 里（systemd 探测不可用：${sysd.reason ?? "未知"}）→ 用不带 --port 的 \`pi-hub stop\``,
      };
    }
  }
  const before = await probeHealth({ port, token });
  if (!before.up && !pidAlive(info?.pid)) {
    clearPidFile(configDir, port);
    return { ok: true, mode: "detached", how: "none", wasRunning: false };
  }
  const how = info?.pid ? await terminatePid(info.pid, { timeoutMs }) : "no_pidfile";
  const after = await waitHealthDown({ port, token, timeoutMs: 5000 });
  if (after.down) clearPidFile(configDir, port);
  return { ok: after.down, mode: "detached", how, wasRunning: before.up || Boolean(info?.pid), health: after };
}

async function waitHealthDown({ port, token, timeoutMs = 5000 }) {
  const started = Date.now();
  let last = await probeHealth({ port, token });
  while (last.up && Date.now() - started < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 120));
    last = await probeHealth({ port, token });
  }
  return { ...last, down: !last.up, waitedMs: Date.now() - started };
}

/**
 * `restart` = stop + start，但**每一步都单独报**（哪一步慢了用户得看得见）。
 * 返回 `{ok, mode, steps:[{name, ok, ms, detail}], health, totalMs}`。
 */
export async function restartHub({
  entry,
  port,
  host,
  configDir,
  token,
  env = process.env,
  unit = unitNameOf(env),
  forceDetach = false,
  afterUpgrade = false,
  healthTimeoutMs = HEALTH_TIMEOUT_MS,
  log = null,
}) {
  const started = Date.now();
  const steps = [];
  const emit = (line) => {
    if (typeof log !== "function") return;
    try {
      log(line);
    } catch {
      // 打印失败不阻断重启
    }
  };
  const progress = (p) => {
    const last = p.last ?? {};
    const status = last.ok ? `v${last.version}` : last.error ?? (last.status ? `HTTP ${last.status}` : "未应答");
    emit(`  … 等待 /v1/health（已 ${Math.round(p.elapsedMs / 1000)}s / 上限 ${Math.round(p.timeoutMs / 1000)}s）：${status}`);
  };
  const svc = forceDetach ? { usable: false } : await systemdState({ unit, env });
  // 仅显式 update 确认并装包成功后可重启已装 unit。不能解冻整个 env，尤其不能传给 detach 子进程。
  if (svc.usable && !afterUpgrade && !frozenEnabled("systemdInstall", env)) {
    const detail = `已装 systemd 用户单元（${unit}.service）：${FROZEN_REASON.systemdInstall}。请手工 systemctl --user restart ${unit}`;
    steps.push({ name: "systemd restart", ok: false, ms: 0, detail });
    emit(`  systemd restart FAIL（${detail}）`);
    return { ok: false, mode: "frozen", steps, error: detail, totalMs: Date.now() - started };
  }
  if (svc.usable) {
    emit(`systemctl --user restart ${unit}（上限 ${Math.round(SYSTEMCTL_TIMEOUT_MS / 1000)}s）…`);
    const res = await run("systemctl", ["--user", "restart", unit], { timeout: SYSTEMCTL_TIMEOUT_MS, env });
    const systemctlMs = Date.now() - started;
    steps.push({
      name: "systemctl restart",
      ok: res.ok,
      ms: systemctlMs,
      detail: res.ok ? null : (res.stderr || res.stdout).trim() || `exit ${res.code}`,
    });
    emit(`  systemctl restart ${res.ok ? "ok" : "FAIL"}（${systemctlMs}ms）${res.ok ? "" : `：${(res.stderr || res.stdout).trim() || `exit ${res.code}`}`}`);
    if (!res.ok) return { ok: false, mode: "systemd", steps, totalMs: Date.now() - started };
    emit(`等待 /v1/health（端口 ${port}，上限 ${Math.round(healthTimeoutMs / 1000)}s）…`);
    const health = await waitHealthy({ port, token, timeoutMs: healthTimeoutMs, onProgress: progress });
    steps.push({ name: "health", ok: health.ok, ms: health.waitedMs, detail: health.ok ? `v${health.version}` : health.error ?? `HTTP ${health.status}` });
    emit(`  health ${health.ok ? `ok v${health.version}` : `FAIL ${health.error ?? `HTTP ${health.status}`}`}（${health.waitedMs}ms）`);
    return { ok: health.ok, mode: "systemd", steps, health, totalMs: Date.now() - started };
  }

  emit(`停止旧实例（端口 ${port}）…`);
  const stopStarted = Date.now();
  const stopped = await stopHub({ port, configDir, token, env, unit, pidfileOnly: forceDetach });
  const stopMs = Date.now() - stopStarted;
  // 「本来就没在跑」（没有 pidfile）与「pidfile 已过期」（pid 被复用、过期凭据已被清）都不是失败：
  // 这两步本来就没有活实例要停，接着起新实例是安全的。
  const nothingToStop = Boolean(stopped.noInstance) || Boolean(stopped.stalePidfile);
  const stopDetail = stopped.error ?? (stopped.noInstance ? "没有临时实例（直接起）" : stopped.stalePidfile ? "pidfile 已过期（已清，直接起）" : stopped.wasRunning ? stopped.how : "本来就没跑");
  steps.push({
    name: "stop",
    ok: stopped.ok || nothingToStop,
    ms: stopMs,
    detail: stopDetail,
  });
  emit(`  stop ${stopped.ok || nothingToStop ? "ok" : "FAIL"}（${stopMs}ms）：${stopDetail}`);
  if (!stopped.ok && !nothingToStop) return { ok: false, mode: "detached", steps, error: stopped.error, totalMs: Date.now() - started };
  emit(`启动新实例并等待 /v1/health（端口 ${port}，上限 ${Math.round(healthTimeoutMs / 1000)}s）…`);
  const startedHub = await startHub({ entry, port, host, configDir, token, env, unit, forceDetach, healthTimeoutMs, onHealthProgress: progress });
  steps.push({ name: "start", ok: startedHub.ok, ms: startedHub.waitedMs ?? 0, detail: startedHub.ok ? `pid ${startedHub.pid ?? "?"}` : startedHub.error });
  emit(`  start ${startedHub.ok ? "ok" : "FAIL"}（${startedHub.waitedMs ?? 0}ms）${startedHub.ok ? `：pid ${startedHub.pid ?? "?"}` : `：${startedHub.error ?? "?"}`}`);
  return { ok: startedHub.ok, mode: "detached", steps, health: startedHub.health, pid: startedHub.pid, logFile: startedHub.logFile, totalMs: Date.now() - started };
}

/** `status` 的取数（不打 systemctl 改状态；只读 + 一次 health）。 */
export async function statusSnapshot({ port, host, configDir, token, env = process.env, unit = unitNameOf(env) }) {
  const [svc, health] = await Promise.all([
    systemdState({ unit, env }),
    // 漏传 host 时永远探 127.0.0.1：绑在具体网卡地址上的临时实例会永远报「未运行」（实测 2026-12-10）。
    probeHealth({ port, host, token }),
  ]);
  const info = readPidFile(configDir, port);
  return { port, host, svc, health, pidfile: info, pidAlive: pidAlive(info?.pid) };
}

export function formatDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h${m % 60 ? `${m % 60}m` : ""}`;
}
