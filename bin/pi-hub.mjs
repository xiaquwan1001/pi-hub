#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const argv = process.argv.slice(2);
/**
 * 对外命令面（-h 只列这些；用户 2026-12-06 收敛到 8 条：只留日常真会用到的）。
 * 顺序即帮助里的顺序：先「看一眼」，再「起停」，最后「怎么连」。
 */
const PUBLIC_COMMANDS = ["status", "start", "restart", "stop", "web", "auth"];
/**
 * 隐藏命令：功能保留（systemd ExecStart 用 serve、测试/脚本用 doctor/token/…），
 * 但**不进 -h**。老用户按 `pi-hub --help <command>` 仍查得到单条说明。
 */
const HIDDEN_COMMANDS = ["serve", "tutorial", "token", "sessions", "boot", "doctor", "pair", "pair-code", "devices", "listen", "settings", "web-sessions", "totp", "changelog"];
const COMMANDS = [...PUBLIC_COMMANDS, ...HIDDEN_COMMANDS];
/**
 * 口语别名。从零安装实测的第一脚就是 `pi-hub server`（README 写的是 `serve`）：
 * 这种一眼能认的写法直接接受，不要让人先去查文档。
 * `server/service` 仍是 serve 的别名；**`start` 现在是自己的一等命令**（后台起 + 确认结果），
 * 不再等于「前台 serve」——前台 serve 只剩 systemd 用，或显式 `pi-hub serve`。
 */
const COMMAND_ALIASES = new Map([
  ["server", "serve"],
  ["service", "serve"],
  ["sessions-index", "sessions"],
  ["version", "-v"],
  // 2026-12-06：`web-login` 已并入 `web`（它本来就是 web 的「只发码、不开浏览器」形态）。
  // 保留成别名，老脚本/文档不用改；等价行为 = `pi-hub web --no-open`。
  ["web-login", "web"],
]);
/** 不加参数 = status（用户实测：`pi-hub` 什么都没带就起服务，端口被占时只看到一段报错）。 */
const rawCommand = argv.find((a) => !a.startsWith("-")) ?? "status";
/** 老命令名（web-login）走 web 的代码路径，但强制 --no-open：保持「只打印码」的旧行为。 */
const legacyWebLogin = rawCommand === "web-login";
const command = COMMAND_ALIASES.get(rawCommand) ?? rawCommand;
const flag = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : fallback;
};
const has = (name) => argv.includes(name);

/**
 * `-h` / `--help` 必须在命令解析之前拦截：`rawCommand` 的兜底值是 "serve"，
 * 所以 `pi-hub -h` 原本会被当成 serve 直接起一个服务（用户只是想看说明）。
 * 目标命令取「第一个不是 flag 的词」，再按 COMMAND_ALIASES 归一（server → serve）。
 */
const { generalHelp, commandHelp } = await import("../src/help-text.mjs");
const HUB_VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8").trim()).version;
/**
 * `-v` / `--version` 在**任何**配置/端口解析之前拦截：
 * 版本号只读 package.json，跟 hub 是否在跑、端口被谁占着毫无关系。
 * 以前没有这个分支，`pi-hub -v` 会被当成 serve 直接撞端口，用户只拿到一段「已被占用」。
 */
if (argv.some((a) => a === "-v" || a === "--version") && !argv.some((a) => a === "-h" || a === "--help")) {
  console.log(`pi-hub ${HUB_VERSION}`);
  process.exit(0);
}
if (argv.some((a) => a === "-h" || a === "--help")) {
  const rawTarget = argv.find((a) => !a.startsWith("-") && a !== "-h" && a !== "--help") ?? null;
  const target = rawTarget === null ? null : (COMMAND_ALIASES.get(rawTarget) ?? rawTarget);
  const text = target === null ? generalHelp(HUB_VERSION) : commandHelp(target);
  if (text === null) {
    console.error(`没有这个命令的帮助：${rawTarget} —— 用 pi-hub -h 看全部命令。`);
    console.log(generalHelp(HUB_VERSION));
    process.exit(2);
  }
  console.log(text);
  process.exit(0);
}

/**
 * `--no-auth` 必须在 config.mjs 求值之前落到 env。
 * ESM 静态 import 先于模块体执行，旧写法（import 之后再 `process.env.PI_HUB_NO_AUTH = "1"`）
 * 永远晚一步 —— `AUTH_DISABLED` 在 config.mjs 里已经定死，flag 等于空转。
 * 所以这里先扫 argv，再动态 import 全部依赖；只有 serve 读这个 flag（其余子命令走 HTTP
 * 主令牌，行为不变）。
 */
if (command === "serve" && has("--no-auth")) process.env.PI_HUB_NO_AUTH = "1";

const { AUTH_DISABLED, CONFIG_DIR, PI_BIN, PORT, HOST, SESSIONS_DIR, ensureToken, readToken, tokenFile } = await import("../src/config.mjs");
const { createHubServer } = await import("../src/server.mjs");
const { SOURCE_LABELS, formatListenUrl, listenFile, parsePort, removeListenFile, resolveListen, writeListenFile } = await import("../src/listen.mjs");
const { openerFor, openerArgs } = await import("../src/open-browser.mjs");
const { listSessions } = await import("../src/sessions-index.mjs");
const { PairingStore, isTrustedApprovalChannel } = await import("../src/pairing.mjs");
const { base32Decode, base32Encode, otpauthUri, verifyTotp } = await import("../src/totp.mjs");
// 写保护来源：唯一真源是 `pi-session-integrity` 的 owner 指针（`core` 能不能解析由 doctor 报）。
const { CORE_STATUS } = await import("../src/session-owner.mjs");
const { probePiVersion } = await import("../src/pi-version.mjs");
const { listModels } = await import("../src/rpc-once.mjs");
const { logMaxBytesFromEnv, rotateLogFile } = await import("../src/log-rotate.mjs");
// 「手机该填哪个地址」的唯一真源：banner / auth / status / 网页向导都读它。
const { formatFirstRunLines, formatReachLines, probeInterfaces, reachPlan, reachableHost: reachableHostFrom } = await import("../src/reach.mjs");
const { createPublicEntryCache } = await import("../src/public-url.mjs");
const { compareVersions, getUpdateInfo, localChangelogEntries, updateNotice } = await import("../src/update-check.mjs");
// 「这一版改了什么」的唯一解析层：status / changelog / 启动提示 / 重启提示共用。
const { formatChangelogLines, notesForVersion } = await import("../src/changelog.mjs");

/**
 * 同步读一行（serve 首次启动的 listen.json 交互）。空输入 = 取默认。
 *
 * `fs.readSync(0, ...)` 只在 POSIX TTY 上可靠：Windows 的控制台句柄不支持同步读
 * （ENXIO/EINVAL/EOF），旧实现在那里会把「第一次 serve」直接抛崩。读不了就当空输入
 * （= 取默认值），交互只是便利功能，不该挡住启动。
 */
function readPromptSync(prompt) {
  process.stdout.write(prompt);
  const buf = Buffer.alloc(256);
  let text = "";
  while (!text.includes("\n")) {
    let n;
    try {
      n = fs.readSync(0, buf, 0, buf.length, null);
    } catch (err) {
      if (err.code === "EAGAIN") continue;
      if (err.code === "EOF") break;
      process.stdout.write(
        `\n（当前终端不支持同步读入：${err.code ?? err.message}，已取默认值；` +
          "可用 --host/--port 或 PI_HUB_HOST/PI_HUB_PORT 指定）\n",
      );
      return "";
    }
    if (n === 0) break;
    text += buf.toString("utf8", 0, n);
  }
  return text.split("\n")[0];
}

/** `--ttl` 的会话有效期上下界（与 server.mjs 的 sessionTtlMs 校验一致）。 */
const SESSION_TTL_MIN_MS = 60 * 1000;
const SESSION_TTL_MAX_MS = 90 * 24 * 60 * 60 * 1000;

/** `60s` / `30m` / `2h` / `90d` → 毫秒；无法解析返回 null。 */
function parseDurationMs(text) {
  const match = /^(\d+)(s|m|h|d)$/i.exec(String(text ?? "").trim());
  if (!match) return null;
  const unit = { s: 1000, m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 }[match[2].toLowerCase()];
  const value = Number(match[1]) * unit;
  return Number.isSafeInteger(value) ? value : null;
}

function describeDuration(ms) {
  if (ms % 86400000 === 0) return `${ms / 86400000}d`;
  if (ms % 3600000 === 0) return `${ms / 3600000}h`;
  if (ms % 60000 === 0) return `${ms / 60000}m`;
  return `${Math.round(ms / 1000)}s`;
}

/** `--ttl` 缺省返回 null（让 hub 用 PI_HUB_WEB_TTL_MS 默认值）；越界/格式错直接退出 1。 */
function readTtlFlag() {
  const raw = flag("--ttl", null);
  if (raw === null) return null;
  const value = parseDurationMs(raw);
  if (value === null) {
    console.error("--ttl 格式：60s / 30m / 2h / 90d");
    process.exit(1);
  }
  if (value < SESSION_TTL_MIN_MS || value > SESSION_TTL_MAX_MS) {
    console.error(`--ttl 超出范围：60s .. ${describeDuration(SESSION_TTL_MAX_MS)}`);
    process.exit(1);
  }
  return value;
}

/** 配对/设备命令打本机 hub：pending 只活在 hub 进程里，CLI 是另一进程必须走 HTTP。 */
async function hubApi(method, apiPath, body) {
  const token = readToken();
  if (!token) throw new Error("token 不存在：先运行一次 pi-hub serve 生成 ~/.config/pi-hub/token");
  const port = Number(flag("--port", PORT));
  const res = await fetch(`http://127.0.0.1:${port}${apiPath}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { ok: res.ok, status: res.status, data };
}

function reportHubError(status, data, fallback) {
  const code = data?.error?.code ? ` ${data.error.code}` : "";
  console.error(`${fallback}（HTTP ${status}${code}）：${data?.error?.message ?? ""}`.trim());
  process.exit(1);
}

/**
 * 控制面（status / start / restart / stop / auth）共用的取值。
 * `--port` 显式给了就是「临时实例」模式：所有操作只针对这个端口，不碰 systemd 单元。
 */
const {
  clearPidFile,
  formatDuration,
  probeHealth,
  restartHub,
  startHub,
  statusSnapshot,
  stopHub,
  systemdState,
  writePidFile,
  UNIT,
} = await import("../src/cli-control.mjs");
const SELF_ENTRY = fileURLToPath(import.meta.url);
/** 手机该填哪个地址：监听通配时取本机第一个非回环 IPv4，否则用监听地址。 */
/** 对端能用的字面地址（多网卡时排除 docker0/veth 这类连不上的虚拟网桥，见 src/reach.mjs）。 */
function reachableHost(host) {
  return reachableHostFrom(host, probeInterfaces());
}

/** 公网入口（Funnel / 反代）：env 优先，其次 `tailscale serve status`；60 s 缓存，失败即「没有」。 */
const publicEntryFor = createPublicEntryCache({});

function listenSourceText() {
  const current = resolveListen({ env: process.env, configDir: CONFIG_DIR, interactive: false });
  return `来源 ${SOURCE_LABELS[current.source] ?? current.source}（${current.sources.host}/${current.sources.port}）`;
}

/** 本机 CHANGELOG 里某一版的段（离线可用；`/v1/update` 的 `currentNotes` 是同一份解析）。 */
function localNotesFor(version) {
  return notesForVersion(localChangelogEntries(), version);
}

/**
 * 打印一段「改了什么」：标题 + 最多 N 条（内容全部来自 CHANGELOG 解析，这里不写死文案）。
 * 默认按终端宽度截断（一眼扫过）；`maxChars: 0` = 完整条目不截断（`pi-hub changelog` 用）。
 */
function printNotes(heading, notes, { maxItems = 3, maxChars = 110 } = {}) {
  const lines = formatChangelogLines(notes, { maxItems, maxChars });
  if (!lines.length) return false;
  console.log(heading);
  for (const line of lines) console.log(line);
  return true;
}

/**
 * `status` 的更新内容：本版段直接读本机 CHANGELOG（离线、零网络）；
 * 「有新版」需要远端版本号，优先问**本机 hub**（它自己 1 h 缓存，通常是毫秒级回环请求）。
 * hub 没跑就只给本版段 —— 不在 status 里现发两个 GitHub 请求（断网时会白等 8 s）。
 */
async function statusUpdateInfo({ port, token }) {
  const fallback = { latest: null, currentNotes: localNotesFor(HUB_VERSION), newer: [], error: null };
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/update`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return fallback;
    const data = await res.json();
    return {
      latest: data?.server?.latest ?? null,
      currentNotes: data?.server?.currentNotes ?? fallback.currentNotes,
      newer: Array.isArray(data?.server?.newer) ? data.server.newer : [],
      error: data?.error ?? null,
    };
  } catch {
    return fallback;
  }
}

/** `status` 的一屏输出；返回是否在跑（调用方拿去定退出码）。 */
function printStatus({ port, host, snap, updateInfo = null }) {
  const svc = snap.svc;
  const health = snap.health;
  const running = health.up;
  // 服务真的绑在哪个地址上以 /v1/health.listen 为准：systemd 的 PI_HUB_HOST 会覆盖
  // listen.json，以前 status 打的是「配置里写的」，可能根本没人在监听（新手照着填就错）。
  if (running && health.listen && typeof health.listen.host === "string") {
    host = health.listen.host;
    port = Number(health.listen.port) || port;
  }
  const svcText = svc.usable
    ? `systemd ${svc.unit}.service ${svc.active}/${svc.sub}${svc.mainPid ? `，pid ${svc.mainPid}` : ""}`
    : `${svc.reason ?? "无 systemd 单元"}${snap.pidfile?.pid ? `；pidfile pid ${snap.pidfile.pid}${snap.pidAlive ? "（进程在）" : "（进程已退，残留）"}` : ""}`;
  console.log(`pi-hub ${HUB_VERSION}`);
  console.log(`状态  ${running ? "运行中" : "未运行"}  —  ${svcText}`);
  const reach = reachPlan({ host, port, interfaces: probeInterfaces(), publicEntry: publicEntryFor(port) });
  const phoneUrls = reach.candidates.filter((c) => c.usable && c.mode !== "loopback").map((c) => c.url);
  console.log(`地址  ${formatListenUrl(host, port)}${phoneUrls.length ? `（手机填 ${phoneUrls.join(" 或 ")}）` : "（只在回环：手机要连见 pi-hub tutorial）"}`);
  if (!svc.usable) console.log(`监听  ${listenSourceText()}`);
  if (health.ok) {
    console.log(`会话  ${health.liveSessions ?? "?"} live${health.piVersion ? `  —  pi ${health.piVersion}` : ""}  —  write guard: ${health.sessionLock === "owner" ? "owner pointer" : health.sessionLock ?? "?"}`);
    console.log(`令牌  ${tokenFile()}`);
  } else if (health.unauthorized) {
    console.log(`端口  ${port} 上有 hub，但不认本机主令牌（HTTP 401）—— 令牌文件 ${tokenFile()}`);
  } else if (health.forbidden) {
    console.log(`端口  ${port} 上有 hub，但拒绝本机来源（HTTP 403，看 PI_HUB_ALLOW_CIDRS）`);
  } else if (snap.pidfile?.pid && !snap.pidAlive) {
    console.log("提示  残留的 pidfile：下次 start 会覆盖（也可 `pi-hub stop` 清掉）");
  }
  // 「改了什么」：本版段（离线）+ 有新版时的版本行。内容来自 CHANGELOG.mjs，和 /v1/update 同源。
  const currentNotes = updateInfo?.currentNotes ?? localNotesFor(HUB_VERSION);
  const currentVersion = currentNotes?.version ?? HUB_VERSION;
  if (currentNotes?.items?.length) {
    const heading = `\n本版更新（v${currentVersion}${currentNotes.date ? ` — ${currentNotes.date}` : ""}）`;
    printNotes(heading, currentNotes, { maxItems: 3 });
  }
  const latest = updateInfo?.latest ?? null;
  if (latest && compareVersions(latest, currentVersion) > 0) {
    console.log(`有新版 v${currentVersion} → v${latest}`);
    const newerNotes = updateInfo?.newer?.[0] ?? null;
    printNotes(`  新版本改了什么（v${newerNotes?.version ?? latest}）`, newerNotes ?? currentNotes, { maxItems: 3 });
    console.log("  完整改动：pi-hub changelog    升级：npm i -g pi-hub-server@latest");
  }
  console.log(running ? `
启停  pi-hub restart / pi-hub stop；手机连：pi-hub auth` : `\n启动  pi-hub start（或 pi-hub web 直接开浏览器）`);
  return running;
}

if (command === "status") {
  const port = Number(flag("--port", PORT));
  const host = flag("--host", HOST);
  const token = readToken();
  const snap = await statusSnapshot({ port, host, configDir: CONFIG_DIR, token });
  const updateInfo = await statusUpdateInfo({ port, token });
  const running = printStatus({ port, host, snap, updateInfo });
  process.exit(running ? 0 : 1);
}

/**
 * `changelog`（隐藏命令）——「改了什么」，默认本版段 + 比它新的段。
 *   `--since <ver>`  只要该版本之后的段（升级完想知道「多了哪些」）
 *   `--json`         原样输出 `/v1/update` 的解析结构（脚本用）
 */
if (command === "changelog") {
  const since = flag("--since", null);
  const wanted = since === null ? null : String(since).trim().replace(/^[vV]/, "");
  const info = await getUpdateInfo().catch((err) => ({
    error: String(err?.message ?? err).slice(0, 200),
    server: { current: HUB_VERSION, latest: null, currentNotes: localNotesFor(HUB_VERSION), newer: [] },
  }));
  if (has("--json")) {
    console.log(JSON.stringify(info, null, 2));
    process.exit(0);
  }
  const server = info?.server ?? {};
  const currentNotes = server.currentNotes ?? localNotesFor(HUB_VERSION);
  const isNewer = (version) => wanted === null || compareVersions(version, wanted) > 0;
  let printed = 0;
  if (currentNotes?.items?.length && isNewer(currentNotes.version)) {
    printNotes(`本版更新（v${currentNotes.version}${currentNotes.date ? ` — ${currentNotes.date}` : ""}）`, currentNotes, { maxItems: 12, maxChars: 0 });
    printed += 1;
  }
  for (const note of (server.newer ?? []).filter((n) => isNewer(n.version))) {
    printNotes(`v${note.version}${note.date ? ` — ${note.date}` : ""}${note.title ? `：${note.title}` : ""}`, note, { maxItems: 12, maxChars: 0 });
    printed += 1;
  }
  if (!printed) {
    console.log(wanted ? `没有比 v${wanted} 更新的记录（本机 CHANGELOG.md 里查不到）` : "本机 CHANGELOG.md 里没有这一版的记录");
  }
  if (server.latest && currentNotes?.version && compareVersions(server.latest, currentNotes.version) > 0) {
    console.log(`\n有新版：v${currentNotes.version} → v${server.latest}（升级：npm i -g pi-hub-server@latest && pi-hub restart）`);
  }
  if (info?.error) console.log(`（远端版本没取到：${info.error}）`);
  process.exit(0);
}

if (command === "start") {
  const port = Number(flag("--port", PORT));
  const host = flag("--host", HOST);
  // 先落 token：detach/serve 的子进程从同一个文件读它，否则 CLI 拿着 null 探测会一直 401。
  const token = readToken() ?? ensureToken();
  const already = await probeHealth({ port, token });
  if (already.ok) {
    console.log(`已经在跑：${formatListenUrl(host, port)}（v${already.version}，${already.liveSessions} live）—— 要重启用 pi-hub restart`);
    process.exit(0);
  }
  const res = await startHub({ entry: SELF_ENTRY, port, host, configDir: CONFIG_DIR, token });
  if (!res.ok) {
    console.error(`启动失败（${res.mode}）：${res.error ?? "未知原因"}`);
    if (res.health?.error) console.error(`  /v1/health：${res.health.error}（等了 ${formatDuration(res.health.waitedMs ?? 0)}）`);
    if (res.logFile) {
      console.error(`  日志尾巴 ${res.logFile}：`);
      try {
        console.error(fs.readFileSync(res.logFile, "utf8").trim().split("\n").slice(-15).join("\n"));
      } catch {
        console.error("（日志读不到）");
      }
    }
    if (res.mode === "systemd") console.error("  看 systemd 怎么说：journalctl --user -u pi-hub -n 30 --no-pager");
    process.exit(1);
  }
  console.log(
    `已启动（${res.mode === "systemd" ? `systemd ${UNIT}.service` : `后台 pid ${res.pid ?? "?"}`}，` +
      `确认 /v1/health 应答用了 ${formatDuration(res.waitedMs ?? 0)}）`,
  );
  console.log(`  ${formatListenUrl(reachableHost(host), port)}  —  v${res.health.version}，${res.health.liveSessions ?? "?"} live`);
  if (res.logFile) console.log(`  日志：${res.logFile}`);
  process.exit(0);
}

if (command === "restart") {
  const port = Number(flag("--port", PORT));
  const host = flag("--host", HOST);
  const token = readToken() ?? ensureToken();
  // 重启前的版本：升级后重启要知道「这是新版本」，才能提示改了什么。
  const beforeVersion = (await probeHealth({ port, token })).version ?? null;
  const svc = await systemdState({ unit: UNIT });
  console.log(`重启中…（${svc.usable ? `systemd ${UNIT}.service` : "后台进程"}，端口 ${port}）`);
  const res = await restartHub({ entry: SELF_ENTRY, port, host, configDir: CONFIG_DIR, token });
  for (const step of res.steps) {
    console.log(`  ${step.ok ? "ok  " : "FAIL"}  ${step.name.padEnd(18)} ${formatDuration(step.ms).padStart(5)}${step.detail ? `  ${step.detail}` : ""}`);
  }
  if (!res.ok) {
    console.error(`重启失败（${res.mode}，共 ${formatDuration(res.totalMs)}）`);
    console.error("  看 systemd 日志：journalctl --user -u pi-hub -n 40 --no-pager");
    process.exit(1);
  }
  console.log(
    `✓ 已重启并确认应答：${formatListenUrl(reachableHost(host), port)}  v${res.health.version}，` +
      `${res.health.liveSessions ?? "?"} live（共 ${formatDuration(res.totalMs)}）`,
  );
  // 版本变了 = 这次重启顺带升了级：把新版本改了什么说清楚（内容来自本机 CHANGELOG.md）。
  if (res.health.version && res.health.version !== beforeVersion) {
    const notes = localNotesFor(res.health.version);
    if (notes?.items?.length) {
      printNotes(`\n新版本更新（v${notes.version}${notes.date ? ` — ${notes.date}` : ""}）`, notes, { maxItems: 3 });
      console.log("  完整清单：pi-hub changelog");
    }
  }
  process.exit(0);
}

if (command === "stop") {
  const port = Number(flag("--port", PORT));
  const res = await stopHub({ port, configDir: CONFIG_DIR, token: readToken() });
  if (!res.ok) {
    console.error(`停止失败（${res.mode}）：${res.error ?? "进程仍在应答 /v1/health"}`);
    console.error("  看 systemd 日志：journalctl --user -u pi-hub -n 40 --no-pager");
    process.exit(1);
  }
  if (!res.wasRunning) {
    console.log(`本来就没在跑（端口 ${port}）：已确认 /v1/health 无应答`);
    process.exit(0);
  }
  console.log(`已停止（${res.mode === "systemd" ? `systemd ${UNIT}.service` : `pid ${res.how === "sigkill" ? "被 SIGKILL（5 s 没退）" : "已 SIGTERM"}`}，确认端口 ${port} 无应答）`);
  process.exit(0);
}

/**
 * `auth` —— 给手机 App 配对用的 6 位码（用户口径里就是「给手机配对 token」）。
 * hub 没在跑就先起一个：配对码只活在 hub 进程内存里，CLI 另开进程只能走 HTTP。
 * `--token` 才打印主令牌（curl/CI 用；不主动往屏幕上糊凭据）。
 */
if (command === "auth") {
  const port = Number(flag("--port", PORT));
  const host = flag("--host", HOST);
  if (has("--token")) {
    console.log(readToken() ?? ensureToken());
    process.exit(0);
  }
  const token = readToken() ?? ensureToken();
  let health = await probeHealth({ port, token });
  if (!health.up) {
    const started = await startHub({ entry: SELF_ENTRY, port, host, configDir: CONFIG_DIR, token });
    if (!started.ok) {
      console.error(`hub 没起来（${started.mode}）：${started.error ?? "未知原因"}；先把 hub 起好再配对`);
      if (started.logFile) console.error(`  日志：${started.logFile}`);
      process.exit(1);
    }
    health = started.health;
    console.log(`（hub 没在跑，已顺便启动：${formatListenUrl(reachableHost(host), port)}）`);
  } else if (!health.ok) {
    console.error(`端口 ${port} 上有服务，但不认本机主令牌（HTTP ${health.status ?? "?"}）；令牌文件 ${tokenFile()}`);
    process.exit(1);
  }
  let result;
  try {
    result = await hubApi("POST", "/v1/pair/code");
  } catch (err) {
    console.error(`无法连接 hub（127.0.0.1:${port}）：${err.message}`);
    process.exit(1);
  }
  if (!result.ok) reportHubError(result.status, result.data, "生成配对码失败");
  const code = result.data?.code ?? "";
  const expiresAt = Date.parse(result.data?.expiresAt ?? "");
  const seconds = Number.isFinite(expiresAt) ? Math.max(0, Math.round((expiresAt - Date.now()) / 1000)) : 0;
  console.log(`配对码 ${code}（${seconds}s 内有效，一次性）`);
  const reach = reachPlan({ host, port, interfaces: probeInterfaces(), publicEntry: publicEntryFor(port) });
  const phoneUrls = reach.candidates.filter((c) => c.usable && c.mode !== "loopback").map((c) => c.url);
  console.log(`  App 里填地址：${phoneUrls.length ? phoneUrls.join(" 或 ") : `${formatListenUrl("127.0.0.1", port)}（仅回环；手机要用请先看 pi-hub tutorial 的 USB/Tailscale 两种接法）`}`);
  console.log(`  设置页「设备配对」输入上面这 6 位数字`);
  console.log(`  主令牌（curl/CI 用）：pi-hub auth --token`);
  process.exit(0);
}

if (command === "token") {
  const token = readToken() ?? ensureToken();
  console.log(token);
  process.exit(0);
}

if (command === "pair") {
  const approve = flag("--approve", null);
  const deny = flag("--deny", null);
  const force = has("--force");
  if (approve !== null || deny !== null) {
    if (!isTrustedApprovalChannel(process.env, process.stdin, { force })) {
      console.error("拒绝：批准/拒绝配对必须在 SSH 会话或主机 TTY 里执行（SSH_CONNECTION / SSH_TTY / 终端）。");
      console.error("      无终端的主机侧通道（agent/无头会话）可显式加 --force 跳过这条判定；其余防线不变。");
      process.exit(1);
    }
    if (force && !(process.env.SSH_CONNECTION || process.env.SSH_TTY || process.stdin?.isTTY === true)) {
      console.error("注意：--force 跳过了「有终端」判定（无 SSH/TTY 会话）。其余防线不变：loopback + 主令牌 + 6 位码 + 5 min TTL。");
    }
    if (approve !== null && !approve) {
      console.error("用法: pi-hub pair --approve <code>");
      process.exit(2);
    }
    if (deny !== null && !deny) {
      console.error("用法: pi-hub pair --deny <code>");
      process.exit(2);
    }
    let result;
    try {
      result = approve !== null
        ? await hubApi("POST", "/v1/pair/approve", { code: approve })
        : await hubApi("POST", "/v1/pair/deny", { code: deny });
    } catch (err) {
      console.error(`无法连接 hub（127.0.0.1:${Number(flag("--port", PORT))}）：${err.message}；serve 是否在跑？`);
      process.exit(1);
    }
    if (!result.ok) reportHubError(result.status, result.data, "配对操作失败");
    if (approve !== null) {
      const d = result.data;
      console.log(`已批准：${d.name}（${d.platform}）`);
      console.log(`  device id:   ${d.deviceId}`);
      console.log(`  fingerprint: ${d.fingerprintShort}`);
      console.log(`  token:       ${d.token}`);
      console.log("（token 只显示这一次；手机端会自动通过 /v1/pair/status 收到）");
    } else {
      console.log(`已拒绝配对码 ${deny}`);
    }
    process.exit(0);
  }

  let pending;
  try {
    const result = await hubApi("GET", "/v1/pair/pending");
    if (!result.ok) reportHubError(result.status, result.data, "读取待批准列表失败");
    pending = result.data?.pending ?? [];
  } catch (err) {
    console.error(`无法连接 hub（127.0.0.1:${Number(flag("--port", PORT))}）：${err.message}；serve 是否在跑？`);
    process.exit(1);
  }
  if (!pending.length) {
    console.log("没有待批准的配对请求");
    process.exit(0);
  }
  console.log("code    pair      name                 platform         created                  剩余");
  for (const p of pending) {
    const left = Math.max(0, Math.round((Date.parse(p.expiresAt) - Date.now()) / 1000));
    console.log(
      `${p.code}  ${String(p.pairId).slice(0, 8)}  ${String(p.name).slice(0, 20).padEnd(20)} ${String(p.platform).slice(0, 16).padEnd(16)} ${p.createdAt}  ${left}s`,
    );
  }
  process.exit(0);
}

if (command === "pair-code") {
  let result;
  try {
    result = await hubApi("POST", "/v1/pair/code");
  } catch (err) {
    console.error(`无法连接 hub（127.0.0.1:${Number(flag("--port", PORT))}）：${err.message}；serve 是否在跑？`);
    process.exit(1);
  }
  if (!result.ok) reportHubError(result.status, result.data, "生成配对码失败");
  const code = result.data?.code ?? "";
  const expiresAt = Date.parse(result.data?.expiresAt ?? "");
  const seconds = Number.isFinite(expiresAt) ? Math.max(0, Math.round((expiresAt - Date.now()) / 1000)) : 0;
  console.log(`配对码 ${code}（${seconds}s 内有效，一次性）`);
  console.log(`  手机 App 设置页输入这 6 位数字`);
  process.exit(0);
}

if (command === "listen") {
  if (has("--reset")) {
    const removed = removeListenFile(CONFIG_DIR);
    console.log(removed ? `已删除 ${listenFile(CONFIG_DIR)}` : `${listenFile(CONFIG_DIR)} 不存在，无需重置`);
    process.exit(0);
  }
  const argvHost = flag("--host", null);
  const argvPort = flag("--port", null);
  if (argvHost !== null || argvPort !== null) {
    const current = resolveListen({ env: process.env, configDir: CONFIG_DIR, interactive: false });
    const host = argvHost ?? current.host;
    const port = argvPort ?? current.port;
    let file;
    try {
      file = writeListenFile({ host, port }, CONFIG_DIR);
    } catch (err) {
      console.error(`写 ${listenFile(CONFIG_DIR)} 失败：${err.message}`);
      process.exit(1);
    }
    console.log(`已保存 ${file}`);
    console.log(`  ${host}:${port}（下次 \`pi-hub serve\` 生效；运行中的 hub 需重启）`);
    process.exit(0);
  }
  const current = resolveListen({ env: process.env, configDir: CONFIG_DIR, interactive: false });
  console.log(`监听地址：${formatListenUrl(current.host, current.port)}`);
  console.log(`  来源：${SOURCE_LABELS[current.source] ?? current.source}（host=${current.sources.host}, port=${current.sources.port}）`);
  console.log(`  配置文件：${current.file}${current.fileExists ? "" : "（不存在）"}`);
  process.exit(0);
}

if (command === "settings") {
  /**
   * 运行时设置（目前只有「同时存活会话上限」maxLive）。写 ~/.config/pi-hub/settings.json，
   * 运行中的 hub 下次 open 会话时现读生效（不用重启）；env PI_HUB_MAX_LIVE 只是部署默认种子。
   */
  const { MIN_MAX_LIVE, MAX_MAX_LIVE, readSettings, resolveMaxLive, saveSettings } = await import("../src/settings.mjs");
  const rawMax = flag("--max-live", null);
  const reset = has("--reset");
  if (reset || rawMax !== null) {
    let saved;
    try {
      saved = saveSettings({ maxLive: reset ? null : rawMax });
    } catch (err) {
      console.error(`写设置失败：${err.message}`);
      process.exit(1);
    }
    console.log(`已保存 ${saved.file}`);
    console.log(`  maxLive：${saved.maxLive === null ? "（未设置，回落 env/默认）" : saved.maxLive}`);
    console.log(`  生效值：${saved.effective.value}（来源：${saved.effective.source}；运行中的 hub 无需重启）`);
    process.exit(0);
  }
  const effective = resolveMaxLive();
  const file = readSettings();
  console.log(`同时存活会话上限：${effective.value}（来源：${effective.source}）`);
  console.log(`  配置文件：${file.file}${file.maxLive === null ? "（未设置这一项）" : `（maxLive=${file.maxLive}）`}`);
  console.log(`  环境变量：PI_HUB_MAX_LIVE=${process.env.PI_HUB_MAX_LIVE ?? "（未设置）"}`);
  console.log(`  合法范围：${MIN_MAX_LIVE}–${MAX_MAX_LIVE}（整数）`);
  if (file.error) console.log(`  WARN ${file.error}`);
  console.log(`\n改上限：pi-hub settings --max-live 8   清除：pi-hub settings --reset`);
  process.exit(0);
}

if (command === "devices") {
  const revoke = flag("--revoke", null);
  if (revoke !== null) {
    if (!revoke) {
      console.error("用法: pi-hub devices --revoke <id|name>");
      process.exit(2);
    }
    let result;
    try {
      result = await hubApi("DELETE", `/v1/devices/${encodeURIComponent(revoke)}`);
    } catch {
      // hub 没跑：直接改 devices.json（hub 按 mtime 重载，外部 revoke 同样生效）
      let device;
      try {
        device = new PairingStore().revokeDevice(revoke);
      } catch (err) {
        console.error(`吊销失败：${err.message}`);
        process.exit(1);
      }
      console.log(`hub 未运行，已直接改 devices.json 吊销：${device.name}（${device.id}）`);
      process.exit(0);
    }
    if (!result.ok) reportHubError(result.status, result.data, "吊销失败");
    console.log(`已吊销：${result.data.device?.name ?? revoke}（${result.data.device?.id ?? ""}）`);
    process.exit(0);
  }

  let devices;
  let source = "hub";
  try {
    const result = await hubApi("GET", "/v1/devices");
    if (!result.ok) reportHubError(result.status, result.data, "读取设备列表失败");
    devices = result.data?.devices ?? [];
  } catch {
    devices = new PairingStore().listDevices();
    source = "devices.json";
  }
  if (!devices.length) {
    console.log(`没有已配对设备（来源：${source}）`);
    process.exit(0);
  }
  console.log(`设备列表（来源：${source}）`);
  for (const d of devices) {
    console.log(
      `${d.revoked ? "REVOKED" : "active "}  ${d.id}  ${String(d.name).slice(0, 20).padEnd(20)} ${String(d.platform).slice(0, 16).padEnd(16)} fp=${d.fingerprintShort}  created=${d.createdAt}  lastSeen=${d.lastSeenAt ?? "never"}`,
    );
  }
  process.exit(0);
}

if (command === "boot") {
  /**
   * 开机按白名单拉起会话（systemd user unit `pi-hub-boot.service` 调它）。
   * 判定逻辑全在 src/boot.mjs；这里只做三件事：读配置、问 hub「现在有哪些 live」、按判定发 HTTP。
   * 退出码：配置读不了 / JSON 坏 / 字段非法 = 2；其余（含全部 SKIP）= 0。
   */
  const boot = await import("../src/boot.mjs");
  // 上限以用户设置为准（settings.json > PI_HUB_MAX_LIVE > 3），与 registry.open 同一口径。
  const { resolveMaxLive } = await import("../src/settings.mjs");
  const jsonOut = has("--json");
  const dryRun = has("--dry-run");
  const cfgFlag = flag("--config", null);
  const waitRaw = flag("--wait-ready", null);
  const port = Number(flag("--port", PORT));
  const emit = (line) => {
    if (!jsonOut) console.log(line);
  };

  let config;
  try {
    config = boot.readBootFile(cfgFlag ? path.resolve(cfgFlag) : boot.bootConfigPath(CONFIG_DIR));
  } catch (err) {
    if (err instanceof boot.BootConfigError) {
      console.error(`pi-hub boot: ${err.message}`);
      process.exit(boot.BOOT_EXIT_CONFIG);
    }
    throw err;
  }

  // `After=` 只保证启动顺序，不保证 hub 已经能应答：自己轮询 /v1/health 到超时。
  if (waitRaw !== null) {
    const waitMs = parseDurationMs(waitRaw);
    if (waitMs === null) {
      console.error("--wait-ready 格式：60s / 2m");
      process.exit(1);
    }
    const deadline = Date.now() + waitMs;
    for (;;) {
      const health = await probeHealth({ port, token: readToken() });
      if (health.ok) break;
      if (Date.now() >= deadline) {
        console.error(`pi-hub boot: hub 在 ${describeDuration(waitMs)} 内没有就绪（端口 ${port}）`);
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  /** 把 HTTP 失败翻成带 `code` 的 Error：executeBoot 用 code 定 skip reason。 */
  const apiError = (data, status) => {
    const err = new Error(data?.error?.message ?? `HTTP ${status}`);
    err.code = data?.error?.code ?? null;
    return err;
  };

  // live 集合必须来自 `?live=1`（registry 快照）。老 hub 不认这个参数时返回的是合并列表，
  // 里面混着磁盘行——拿它判「已有活会话」会把所有目录误判成 live，所以宁可诚实跳过。
  let live = [];
  let skipAllReason = null;
  try {
    const res = await hubApi("GET", "/v1/sessions?live=1");
    if (!res.ok) skipAllReason = "hub_unreachable";
    else if (res.data?.live !== true) skipAllReason = "hub_too_old";
    else if (Array.isArray(res.data?.sessions)) live = res.data.sessions;
  } catch {
    skipAllReason = "hub_unreachable";
  }

  const latestActivity = boot.latestActivityByCwd(listSessions({ limit: Number.MAX_SAFE_INTEGER }));
  const plan = boot.planBootSessions({ sessions: config.sessions, live, maxLive: resolveMaxLive().value, latestActivity });

  let opened = [];
  let skipped = [];
  if (skipAllReason) {
    for (const decision of plan.decisions) {
      const entry = { ...decision, action: "skip", reason: skipAllReason };
      skipped.push(entry);
      emit(`BOOT skip cwd=${entry.realCwd} reason=${skipAllReason}`);
    }
  } else {
    // 配置里还留着 prompt ⇒ hub 会额外发一条 prompt，与插件首轮简报形成**双投**（插件无法检测）。
    // 用户口径（2026-12-08）：prompt 维持全空、临时写了只 warn，所以这里不拒绝、只提醒。
    const withPrompt = config.sessions.filter((s) => s.enabled && s.prompt);
    if (withPrompt.length) {
      emit(`BOOT warn prompt_and_boot_flag 条目=${withPrompt.length}（prompt 会与 boot-brief 简报双投；建议保持 prompt 为空）`);
    }
    const result = await boot.executeBoot({
      decisions: plan.decisions,
      dryRun,
      log: emit,
      openSession: async ({ cwd, name, model }) => {
        const res = await hubApi("POST", "/v1/sessions", {
          cwd,
          ...(name ? { name } : {}),
          ...(model ? { model } : {}),
          // 开机拉起：让 hub 给子进程加 `PI_HUB_BOOT=1`（会话内 boot-brief 插件据此注入首轮简报）。
          boot: true,
        });
        if (!res.ok) throw apiError(res.data, res.status);
        // 回显缺失 = 老 hub 把未知字段静默丢弃（不 skip，否则升级期每次开机全跳过）；
        // 回显 false = 该会话被别的 pi 持有，hub 走 attached 不 spawn，boot 位物理不可达。
        if (res.data?.boot === undefined) {
          emit("BOOT warn boot_env=unsupported（hub 未回显 boot；升级 hub 后开机简报才会注入）");
        } else if (res.data.boot !== true) {
          emit(`BOOT warn boot_env=attached cwd=${cwd}（会话被别的 pi 持有，不 spawn，简报不会注入）`);
        }
        return res.data?.session ?? null;
      },
      promptSession: async (id, text) => {
        const res = await hubApi("POST", `/v1/sessions/${encodeURIComponent(id)}/prompt`, { text });
        if (!res.ok) throw apiError(res.data, res.status);
      },
    });
    opened = result.opened;
    skipped = result.skipped;
  }

  if (jsonOut) {
    console.log(
      JSON.stringify(
        {
          file: config.file,
          missing: Boolean(config.missing),
          dryRun,
          liveBefore: plan.liveBefore,
          willOpen: plan.willOpen,
          liveAfter: plan.liveAfter,
          opened,
          skipped,
        },
        null,
        2,
      ),
    );
  }
  process.exit(0);
}

if (command === "sessions") {
  const rows = listSessions({ limit: Number(flag("--limit", 20)), force: true });
  console.log(`sessions dir: ${SESSIONS_DIR}`);
  for (const row of rows) {
    console.log(`${row.updatedAt}  ${row.id.slice(0, 8)}  ${row.name ?? row.preview ?? "(untitled)"}`.slice(0, 160));
  }
  process.exit(0);
}

/**
 * `pi-hub doctor` 的口径（PLAN 约束 2）：
 *   - pi 不可用 ⇒ 退出码非 0，并且输出里点名**那个坏路径**（假自检正是要治的病）
 *   - 会话目录缺失 / 没 token / `pi-session-integrity` core 不可解析 ⇒ 只是 WARN，退出码仍 0
 *     （全新机器第一次跑时这些都还没生成，报错退出等于把开箱即用又堵死）
 */
if (command === "doctor") {
  const pi = await probePiVersion(PI_BIN);
  console.log(`platform: ${process.platform} ${process.arch} node ${process.version}`);
  console.log(`pi binary: ${PI_BIN}`);
  if (pi.ok) console.log(`pi version: ${pi.version}`);
  console.log(`write guard: owner pointer`);
  console.log(`session-integrity core: ${CORE_STATUS}`);
  if (CORE_STATUS !== "ok") {
    console.log("WARN 读不到 `pi-session-integrity/core`：写保护退化为 fail-open（无指针 ⇒ 接管 spawn，与桌面可能双写）");
  }
  const sessionsPresent = fs.existsSync(SESSIONS_DIR);
  console.log(`sessions dir: ${SESSIONS_DIR} ${sessionsPresent ? "ok" : "MISSING"}`);
  const token = readToken();
  console.log(`token: ${token ? "present" : "will be created on first serve"}`);
  console.log(`devices: ${new PairingStore().listDevices().length} paired`);
  console.log(`sessions visible: ${listSessions({ limit: 5000, force: true }).length}`);
  // 模型可用性（审计 E1）：「pi 装了」不等于「第一句话能成功」。models 为空/读不到时显式 WARN，
  // 但不判失败——全新机器还没配 provider 是常态，fresh-install 依赖 doctor 退出码 0。
  try {
    const models = await listModels({ timeoutMs: 10_000 });
    const providers = [...new Set(models.map((m) => m.provider).filter(Boolean))];
    console.log(`models: ${models.length} available${providers.length ? ` (${providers.join(", ")})` : ""}`);
    if (!models.length) {
      console.log("WARN 没有可用模型：先跑一次 pi 完成登录/provider 配置，否则第一条消息会失败（不算 doctor 失败）");
    }
  } catch (err) {
    console.log(`WARN 模型探测失败：${err.message}（先确认 pi 能登录并列出模型，否则第一条消息会失败）`);
  }
  if (!sessionsPresent) console.log("WARN 会话目录还不存在：首次 serve / 第一次跑 pi 之后才会生成（不算失败）");
  if (!token) console.log(`WARN token 还没有：首次 serve 会自动生成 ${tokenFile()}（不算失败）`);
  if (!pi.ok) {
    console.log(`FAIL pi 不可用（${PI_BIN}）：${pi.error}`);
    console.log("     hub 只是 pi 的代理：先把 pi 装进 PATH（或改 PI_HUB_PI_BIN 指到可用的二进制）。");
    process.exit(1);
  }
  process.exit(0);
}

/**
 * 探活 `GET /v1/health`。返回 `{up, ok, version, status}`：
 * - `up=false`：连不上（没有进程在听这个端口）；
 * - `up=true, ok=false`：端口有人，但不认当前令牌（AUTH_DISABLED 的 hub 不带令牌也回 200，
 *   所以再打一次无凭据请求，用来区分「关了鉴权」与「令牌对不上」）。
 */
async function probeHub(apiBase, token) {
  const attempt = async (headers) => {
    const res = await fetch(`${apiBase}/v1/health`, { headers, signal: AbortSignal.timeout(1500) });
    if (!res.ok) return { up: true, ok: false, status: res.status };
    const data = await res.json().catch(() => null);
    return { up: true, ok: data?.ok === true, status: res.status, version: data?.version ?? null };
  };
  try {
    const first = await attempt(token ? { authorization: `Bearer ${token}` } : {});
    if (first.ok || first.status !== 401) return first;
    return await attempt({});
  } catch {
    return { up: false, ok: false, status: null };
  }
}

/**
 * `pi-hub tutorial`：打开网页教程（web/tutorial.html）。
 * 默认开本机文件（file://）：教程讲的正是「监听地址/端口怎么配、连不上怎么查」，
 * 这一刻 hub 往往没在跑，所以不能依赖 hub、也不该要求登录。
 * `--print` / `--no-open` 只打印；hub 在跑时同一页也在 http://<host>:<port>/tutorial.html
 * （静态白名单路由），发给手机看用那条。`pi-hub web --tutorial` 是它的别名。
 */
if (command === "tutorial" || (command === "web" && has("--tutorial"))) {
  const file = fileURLToPath(new URL("../web/tutorial.html", import.meta.url));
  const port = Number(flag("--port", PORT));
  const host = flag("--host", HOST);
  const urlHost = ["0.0.0.0", "::", "[::]"].includes(host) ? "127.0.0.1" : host;
  if (!fs.existsSync(file)) {
    console.error(`教程页缺失：${file}（安装不完整？重新 npm i -g pi-hub-server）`);
    process.exit(1);
  }
  const fileUrl = pathToFileURL(file).href;
  console.log(`教程：${fileUrl}`);
  console.log(`  同一页（hub 在跑时）：${formatListenUrl(urlHost, port)}/tutorial.html`);
  if (has("--print") || has("--no-open")) process.exit(0);
  const opener = openerFor(process.platform);
  try {
    const child = spawn(opener.command, openerArgs(fileUrl, process.platform), { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
    console.log(`  已在浏览器打开（${opener.command}）；没弹窗就手动开上面的地址`);
  } catch {
    console.log("  打开浏览器失败：手动开上面的地址（或用 --print 只打印）");
  }
  process.exit(0);
}

if (command === "web") {
  const ttlMs = readTtlFlag();
  const rawPort = flag("--port", null);
  const port = rawPort === null ? PORT : parsePort(rawPort);
  if (port === null) {
    console.error(`--port 无效：${rawPort}（应为 1..65535）`);
    process.exit(2);
  }
  const host = flag("--host", HOST);
  // 老命令 `web-login` 的语义就是「只发码、不开浏览器」：别名进来时按 --no-open 处理。
  if (legacyWebLogin) {
    console.log("提示：`pi-hub web-login` 已并入 `pi-hub web`（本次按 --no-open 执行，行为等价；以后直接用 pi-hub web）");
  }
  const noOpen = legacyWebLogin || has("--no-open") || has("--print");
  // 一次性码只能由主令牌换（`POST /v1/web/otp` 要求 loopback + primary）；
  // 令牌文件不存在时先生成一份——它本来就该在首次 serve 时生成，这里提前做不改变权限模型。
  const token = readToken() ?? ensureToken();
  const apiBase = `http://127.0.0.1:${port}`;

  let health = await probeHub(apiBase, token);
  let launched = null;
  let logFile = null;
  if (!health.up) {
    logFile = path.join(CONFIG_DIR, "hub.log");
    try {
      fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
      rotateLogFile(logFile, logMaxBytesFromEnv(process.env));
      const out = fs.openSync(logFile, "a", 0o600);
      const child = spawn(
        process.execPath,
        [fileURLToPath(import.meta.url), "serve", "--host", host, "--port", String(port)],
        { detached: true, stdio: ["ignore", out, out], env: process.env },
      );
      child.unref();
      fs.closeSync(out);
      launched = child.pid;
    } catch (err) {
      console.error(`后台启动 hub 失败：${err.message}`);
      process.exit(1);
    }
    // 等它开始 listen：pi 版本探测在后台跑，健康检查本身很快，15 s 足够慢机器起来。
    for (let i = 0; i < 75; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      health = await probeHub(apiBase, token);
      if (health.up) break;
    }
    if (!health.ok) {
      console.error(`后台 hub 没起来（127.0.0.1:${port}）。日志尾巴 ${logFile}：`);
      try {
        console.error(fs.readFileSync(logFile, "utf8").trim().split("\n").slice(-20).join("\n"));
      } catch {
        console.error("（日志读不到）");
      }
      console.error("提示：端口被别的进程占用时换 `--port`，或用 `pi-hub listen --port N` 固定下来。");
      process.exit(1);
    }
  } else if (!health.ok) {
    console.error(`127.0.0.1:${port} 上有服务在听，但不认当前主令牌（HTTP ${health.status ?? "?"}）。`);
    console.error(`  令牌文件：${tokenFile()}（同一个 PI_HUB_CONFIG_DIR 才能复用）`);
    console.error("  换端口/换配置目录，或先 `pi-hub web-sessions` 确认连的是哪个 hub。");
    process.exit(1);
  }

  let otp;
  try {
    const res = await fetch(`${apiBase}/v1/web/otp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(ttlMs === null ? {} : { sessionTtlMs: ttlMs }),
      signal: AbortSignal.timeout(5000),
    });
    otp = await res.json().catch(() => null);
    if (!res.ok) {
      const code = otp?.error?.code ?? `http_${res.status}`;
      console.error(`生成一次性登录码失败（${code}）：${otp?.error?.message ?? ""}`.trim());
      if (code === "rate_limited") console.error("  每 IP 10 次/分钟，等一分钟再试。");
      process.exit(1);
    }
  } catch (err) {
    console.error(`生成一次性登录码失败：${err.message}`);
    process.exit(1);
  }

  // 通配监听（0.0.0.0 / ::）时本机浏览器要连回环地址；具体 host 原样用。
  const urlHost = ["0.0.0.0", "::", "[::]"].includes(host) ? "127.0.0.1" : host;
  const url = `${formatListenUrl(urlHost, port)}/#code=${otp.code}`;

  console.log(`网页已就绪：${url}`);
  console.log(
    launched === null
      ? `  hub: 复用已在运行的进程（127.0.0.1:${port}${health.version ? `, v${health.version}` : ""}）`
      : `  hub: 已后台启动（pid ${launched}，日志 ${logFile}）`,
  );
  console.log("  一次性码 2 min 内有效、单次使用；码只显示这一次（链接里带的就是它）");
  console.log(
    ttlMs === null
      ? "  浏览器会话默认 30 天（--ttl 30m 可改成临时会话）"
      : `  浏览器会话有效期：${describeDuration(ttlMs)}（--ttl，不是码的有效期）`,
  );
  if (noOpen) {
    console.log("  未自动打开浏览器（--no-open）：请手动打开上面的链接");
    process.exit(0);
  }
  const opener = openerFor(process.platform);
  try {
    const child = spawn(opener.command, openerArgs(url, process.platform), { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
    console.log(`  已在浏览器打开（${opener.command}）；没弹窗就手动开上面的链接，或用 --no-open 只打印`);
  } catch {
    console.log(`  打开浏览器失败：手动打开上面的链接（或用 --no-open 只打印）`);
  }
  process.exit(0);
}

if (command === "web-sessions") {
  const revoke = flag("--revoke", null);
  let result;
  try {
    result = await hubApi("GET", "/v1/web/sessions");
  } catch (err) {
    console.error(`无法连接 hub（127.0.0.1:${Number(flag("--port", PORT))}）：${err.message}；serve 是否在跑？`);
    process.exit(1);
  }
  if (!result.ok) reportHubError(result.status, result.data, "读取网页会话失败");
  const sessions = result.data?.sessions ?? [];
  if (revoke !== null) {
    if (!revoke) {
      console.error("用法: pi-hub web-sessions --revoke <id|all>");
      process.exit(2);
    }
    const targets = revoke === "all" ? sessions.map((s) => s.id) : [revoke];
    let revoked = 0;
    for (const id of targets) {
      const res = await hubApi("DELETE", `/v1/web/sessions/${encodeURIComponent(id)}`);
      if (res.ok) revoked += 1;
      else if (res.status === 404) console.error(`会话不存在：${id}`);
      else reportHubError(res.status, res.data, "吊销网页会话失败");
    }
    console.log(`已吊销 ${revoked} 个网页会话`);
    process.exit(0);
  }
  if (!sessions.length) {
    console.log("没有网页会话");
    process.exit(0);
  }
  console.log("id        created                   lastSeen                  expires                   ip");
  for (const s of sessions) {
    console.log(`${s.id}  ${s.createdAt}  ${s.lastSeenAt}  ${s.expiresAt}  ${s.ip ?? "-"}`);
  }
  process.exit(0);
}

if (command === "totp") {
  const sub = argv[argv.indexOf("totp") + 1];
  if (sub === "setup") {
    const secret = base32Encode(randomBytes(20));
    const account = flag("--account", os.userInfo().username || "pi-hub");
    const issuer = flag("--issuer", "pi-hub");
    console.log("TOTP 密钥已生成（20 字节随机，只打印一次；本命令不写任何文件）");
    console.log(`  secret:      ${secret}`);
    console.log(`  otpauth URI: ${otpauthUri({ issuer, account, secret })}`);
    console.log("写进 hub 的启动环境（systemd 用户单元：systemctl --user edit pi-hub 加一行 Environment=）：");
    console.log(`  PI_HUB_TOTP_SECRET=${secret}`);
    process.exit(0);
  }
  if (sub === "verify") {
    const code = argv[argv.indexOf("totp") + 2];
    if (!code) {
      console.error("用法: pi-hub totp verify <code>");
      process.exit(2);
    }
    const raw = process.env.PI_HUB_TOTP_SECRET;
    if (!raw) {
      console.error("PI_HUB_TOTP_SECRET 未设置；先运行 pi-hub totp setup 并把 secret 写进 hub 的环境");
      process.exit(1);
    }
    let secret;
    try {
      secret = base32Decode(raw);
    } catch (err) {
      console.error(`PI_HUB_TOTP_SECRET 不是合法 base32：${err.message}`);
      process.exit(1);
    }
    const ok = verifyTotp(secret, code);
    console.log(ok ? "TOTP ok" : "TOTP bad");
    process.exit(ok ? 0 : 1);
  }
  console.error("用法: pi-hub totp setup | pi-hub totp verify <code>");
  process.exit(2);
}

/** 编辑距离（拿去猜命令笔误；命令表很短，O(n·m) 无所谓）。 */
function editDistance(a, b) {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length];
}

if (command !== "serve") {
  const guess = COMMANDS.map((name) => ({ name, d: editDistance(command, name) })).sort((x, y) => x.d - y.d)[0];
  const hint = guess && guess.d <= 2 ? `\n提示: 你可能是想 \`pi-hub ${guess.name}\`。` : "";
  console.error(
    `unknown command: ${command}${hint}\nusage: pi-hub [${COMMANDS.join("|")}] [--port N] [--host H] [--no-auth]\n` +
      "  pi-hub serve = 起 hub（最常用）；pi-hub doctor = 自检；pi-hub web = 起回环 hub 并打开带一次性码的网页\n" +
      "  看全部命令与常见场景：pi-hub -h（本机自用 / 局域网手机连 / 外网安全接入）",
  );
  process.exit(2);
}

// serve（--no-auth 已在文件顶部写进 env，晚于 import 会无效）
let listen;
try {
  listen = resolveListen({
    argvHost: flag("--host", null),
    argvPort: flag("--port", null),
    env: process.env,
    configDir: CONFIG_DIR,
    // 只有 stdin 是 TTY 且 listen.json 不存在时 resolveListen 才会真提问
    interactive: process.stdin?.isTTY === true,
    ask: readPromptSync,
  });
} catch (err) {
  console.error(err.message);
  process.exit(err.exitCode ?? 1);
}
const port = listen.port;
const host = listen.host;
/**
 * 端口占用时先判「占用者是不是另一个 pi-hub」：带主令牌打一次 /v1/health。
 * 200 + {ok:true} → 就是 hub，把版本/锁来源/live sessions 一并报出来；
 * 401 + {error:{code:"unauthorized"}} → 形状对得上，也是 hub（只是令牌不一致）。
 * 连不上/其它形状 → 不是 hub（或不是 HTTP），让用户自己去查进程。
 */
async function probeRunningHub({ host, port, token }) {
  const targets = host === "0.0.0.0" || host === "::" ? ["127.0.0.1"] : [host];
  for (const target of targets) {
    const url = formatListenUrl(target, port);
    try {
      const res = await fetch(`${url}/v1/health`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
        signal: AbortSignal.timeout(1500),
      });
      const body = await res.json().catch(() => null);
      if (res.ok && body?.ok) {
        return { url, version: body.version ?? null, sessionLock: body.sessionLock ?? null, liveSessions: body.liveSessions ?? null };
      }
      if (res.status === 401 && body?.error?.code === "unauthorized") return { url, unauthenticated: true };
    } catch {
      // 不是 HTTP / 没在监听：继续下一个候选
    }
  }
  return null;
}

/**
 * 绑定端口。`PI_HUB_WAIT_PORT_FREE=1`（`/v1/admin/restart` 的 reexec 新进程会带它）时
 * 对 EADDRINUSE 重试最多 15 s：旧进程收到退出指令到真的放开端口有几十毫秒窗口，
 * 不重试就会「新进程自己撞上还没退干净的旧进程」，一次良性重启变成起不来。
 */
async function listenWithPortWait(hubServer, { port, host, env = process.env, timeoutMs = 15000, intervalMs = 200 } = {}) {
  const started = Date.now();
  for (;;) {
    try {
      return await hubServer.listen({ port, host });
    } catch (err) {
      if (err.code !== "EADDRINUSE" || env.PI_HUB_WAIT_PORT_FREE !== "1") throw err;
      if (Date.now() - started >= timeoutMs) {
        const timeout = new Error(`端口 ${port} 等了 ${Math.round(timeoutMs / 1000)}s 仍被占用（旧进程没让出端口）`);
        timeout.code = "EADDRINUSE";
        throw timeout;
      }
      console.error(`端口 ${port} 还占着（旧进程正在退），${intervalMs} ms 后重试绑定…`);
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
}

const hub = createHubServer({ pruneUploads: true });

let address;
try {
  address = await listenWithPortWait(hub, { port, host });
} catch (err) {
  if (err.code !== "EADDRINUSE") {
    console.error(`启动失败：${err.code ? `${err.code} ` : ""}${err.message}`);
    process.exit(1);
  }
  const running = await probeRunningHub({ host, port, token: readToken() });
  console.error(`端口 ${port} 已被占用（${host}:${port}），本次没有启动。`);
  if (running?.version) {
    console.error(
      `  占用者就是另一个 pi-hub：${running.url}（v${running.version}，write guard: ${running.sessionLock ?? "?"}，live sessions: ${running.liveSessions}）`,
    );
    console.error("  直接用它就行（不用再起一个）；要重启：systemctl --user restart pi-hub，或先结束那个进程");
  } else if (running) {
    console.error(`  ${running.url}/v1/health 回答 unauthorized —— 占用者很可能是另一个 pi-hub（本机令牌与它不一致）`);
    console.error("  直接用它就行；要重启先结束占用进程");
  } else {
    console.error("  占用者不是 pi-hub（/v1/health 没有应答）。查是谁占着：");
    console.error(process.platform === "win32" ? `    netstat -ano | findstr :${port}` : `    ss -ltnp | grep ':${port}'`);
  }
  console.error(`  换端口：pi-hub serve --port ${port === 65535 ? 65534 : port + 1}（要长期生效：pi-hub listen --port <N>）`);
  process.exit(1);
}
const token = hub.token;
// pidfile：detach 模式（`pi-hub start` / `web` 后台拉起）与 systemd 都对得上号的唯一凭据，
// stop 靠它精确 SIGTERM，不用去扫端口猜 pid。写失败不影响服务。
writePidFile(CONFIG_DIR, { pid: process.pid, port: address.port, host: listen.host, startedAt: new Date().toISOString() });
// 重启后的收尾：把 restart.json 标 ready，并按开关重建被中断的会话（**绝不重发 prompt**）。
// 放在监听成功之后：新进程真的占住端口了才算「重启成功」，客户端轮询 restart 状态等这一笔。
try {
  const ready = await hub.admin.markReady({ startedAt: new Date().toISOString(), host: listen.host, port: address.port });
  if (ready.restartId) {
    console.log(`  restart ${ready.restartId}: ready（恢复会话 ${ready.resumed}，跳过 ${ready.skipped}）`);
  } else if (ready.resumed || ready.skipped) {
    console.log(`  上次中断的会话：已重建 ${ready.resumed}，跳过 ${ready.skipped}`);
  }
} catch (err) {
  console.error(`重启后恢复会话失败（不影响启动）：${err.message}`);
}
// listen.json 只在**监听真的成功之后**才落盘：以前先写后启动，端口被占时留下一个
// 占着旧端口的文件，下一次 serve 直接读它又崩一次，而且再也不提问（从零安装实测）。
if (listen.prompted) {
  try {
    console.log(`已保存 ${writeListenFile({ host: listen.host, port: listen.port }, CONFIG_DIR)}`);
  } catch (err) {
    console.error(`写 ${listenFile(CONFIG_DIR)} 失败：${err.message}`);
  }
}
console.log(`pi-hub listening on ${formatListenUrl(listen.host, address.port)}`);
console.log(`  auth: ${AUTH_DISABLED ? "DISABLED" : "bearer token"}`);
// 写保护 = owner 指针（`pi-session-integrity`）；banner 与 `/v1/health.sessionLock` 同一口径。
console.log(`  write guard: owner pointer`);
// 路径必须走 CONFIG_DIR：PI_HUB_CONFIG_DIR 换目录时写死 ~/.config 会误导（V1 验收实测）。
if (token) console.log(`  token: ${token.length} chars (file: ${tokenFile()}) — 查看用 \`pi-hub token\``);
console.log(`  sessions dir: ${SESSIONS_DIR}`);
// 启动即生成一次性 6 位配对码（C1.4）；生成失败不影响 serve。
let startupCode = null;
try {
  startupCode = hub.pairing.createCode();
} catch (err) {
  console.error(`生成配对码失败：${err.message}（可用 pi-hub pair-code 重试）`);
}
if (startupCode) {
  console.log(`配对码 ${startupCode.code}（5 分钟内有效，一次性）`);
}
// 「从易到难」的连接清单：只列现在真能用的地址，其余按难度给一句提示。
// 以前只打一行 127.0.0.1，手机怎么填、局域网地址是什么全靠用户自己猜（首次部署最大的坑）。
const reach = reachPlan({ host, port: address.port, interfaces: probeInterfaces(), publicEntry: publicEntryFor(address.port) });
for (const line of formatReachLines(reach)) console.log(line);
console.log(`  legacy 设备配对: ssh host 'pi-hub pair'  (见 README「设备配对」)`);
try {
  // 首次运行 = 还没配对过任何设备：多打一段「下一步」。
  if (hub.pairing.listDevices().length === 0) {
    for (const line of formatFirstRunLines({
      loopbackUrl: formatListenUrl("127.0.0.1", address.port),
      phoneUrls: reach.candidates.filter((c) => c.usable && c.mode !== "loopback").map((c) => c.url),
      code: startupCode?.code,
    })) console.log(line);
  }
} catch (err) {
  console.error(`读取已配对设备失败：${err.message}`);
}
console.log(
  `  try: curl -s -H "authorization: Bearer $(pi-hub token)" ${formatListenUrl("127.0.0.1", address.port)}/v1/sessions | head -c 400`,
);

// 自动检查更新（不阻塞启动、失败静默）：只打一行「有新版 + 升级命令」。
// 为什么放在 serve 而不是每次命令都查：serve 是长驻进程，一天查一次的成本比 CLI 每次启动都发请求低。
async function announceUpdate() {
  try {
    const info = await getUpdateInfo();
    const line = updateNotice({ current: info?.server?.current, latest: info?.server?.latest });
    if (!line) return;
    console.log(line);
    // 有新版时顺手说清「改了什么」：内容来自本机 CHANGELOG 里 current 之后的段（/v1/update 的 newer），
    // 取不到（远端没有对应段）就只说版本，不编造条目。
    const notes = info?.server?.newer?.[0] ?? null;
    printNotes("  改了什么：", notes, { maxItems: 3 });
    console.log("  完整清单：pi-hub changelog");
  } catch {
    // 断网/代理坏/上游 5xx 都不该影响服务启动
  }
}
announceUpdate();

let closing = false;
// SIGBREAK 是 Windows 上 Ctrl+Break / 任务管理器「关闭」的信号；POSIX 没有它，按平台挑。
const STOP_SIGNALS = process.platform === "win32" ? ["SIGINT", "SIGBREAK"] : ["SIGINT", "SIGTERM"];
for (const signal of STOP_SIGNALS) {
  process.on(signal, async () => {
    if (closing) return;
    closing = true;
    console.log(`\n${signal}: closing hub + child sessions`);
    // 被信号停掉也要留快照：下次启动才能告诉用户「上次中断了 N 个会话」（默认不恢复）。
    try {
      hub.admin.captureInterrupted({ reason: signal });
    } catch (err) {
      console.error(`写中断会话快照失败：${err.message}`);
    }
    // 硬闸：SSE/keep-alive 连接没断干净时 server.close() 会一直等（实测 systemd restart 要 30 s，
    // 用户不知道成没成功）。3 s 内收不完就自己走：进程已经收到停止信号，硬退不会漏掉写入。
    const hardExit = setTimeout(() => {
      console.error("关闭超时（3s）：强制退出（未断的 SSE 由客户端重连处理）");
      clearPidFile(CONFIG_DIR);
      process.exit(0);
    }, 3000);
    hardExit.unref();
    try {
      await hub.close();
    } catch (err) {
      console.error(`关闭出错：${err.message}`);
    }
    clearPidFile(CONFIG_DIR);
    process.exit(0);
  });
}
