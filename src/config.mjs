import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { resolveListen } from "./listen.mjs";
import { resolveConfigDir } from "./config-dir.mjs";
import { CONNECTION } from "./protocol.mjs";

export const HOME = os.homedir();
export const CONFIG_DIR = resolveConfigDir(process.env);
export const UPLOAD_DIR =
  process.env.PI_HUB_UPLOAD_DIR || path.join(HOME, ".cache", "pi-hub", "uploads");
/**
 * pi 的 agent 目录（单一真源）。优先级：
 *   1) `PI_HUB_AGENT_DIR` —— hub 自己的测试隔离/多实例覆盖（显式、最具体）；
 *   2) `PI_CODING_AGENT_DIR` —— pi 的标准变量（用户按 pi 方式配置时必须被尊重）；
 *   3) `~/.pi/agent`。
 * 以前锁协议、/v1/plugins、扩展路径各算一套，用户设了 `PI_CODING_AGENT_DIR` 而会话库
 * 仍指 `~/.pi/agent/sessions` ⇒ 列表静默变空（审计 E2）。
 */
export const AGENT_DIR =
  process.env.PI_HUB_AGENT_DIR ||
  process.env.PI_CODING_AGENT_DIR ||
  path.join(HOME, ".pi", "agent");
/** 会话库：显式 `PI_CODING_AGENT_SESSION_DIR` 最优先，否则跟 `AGENT_DIR/sessions`（pi 同式）。 */
export const SESSIONS_DIR =
  process.env.PI_CODING_AGENT_SESSION_DIR || path.join(AGENT_DIR, "sessions");
/**
 * 额外的会话库根（冒号分隔）。用于把「项目级 `.pi/settings.json` 的 `sessionDir`」接进来：
 * pi 会把这类项目的会话写到项目目录下（如 `<proj>/.pi/sessions`），而 hub 默认只扫
 * `SESSIONS_DIR`，于是这些项目在任何客户端都不可见。显式声明最可靠；
 * `sessions-index.mjs` 另外会对**已知 cwd** 自动尝试它的 `.pi/settings.json`。
 */
export const EXTRA_SESSION_DIRS = (process.env.PI_HUB_EXTRA_SESSION_DIRS || "")
  .split(path.delimiter)
  .map((s) => s.trim())
  .filter(Boolean);

export const PI_BIN = process.env.PI_HUB_PI_BIN || "pi";
// HOST/PORT 走与 CLI 同一套解析（env > listen.json > 默认；--host/--port 由 bin 覆盖）。
// 导出名与类型保持不变：仍然是 string / number，旧调用方无需改动。
const LISTEN = resolveListen({ env: process.env, configDir: CONFIG_DIR, interactive: false });
export const PORT = LISTEN.port;
export const HOST = LISTEN.host;
/** 生效来源：flag（模块层不参与）/ env / file / default，broadcast 到 banner 与 `pi-hub install`（写 unit 的 host/port）。 */
export const LISTEN_SOURCE = LISTEN.source;
export const IDLE_MS = Number(process.env.PI_HUB_IDLE_MS || 10 * 60 * 1000);
/**
 * 存活会话上限的**默认种子**（env > 0 = 不限）。真正判定在 `settings.mjs#resolveMaxLive()`：
 * 用户设置（`~/.config/pi-hub/settings.json`）优先，且运行时现读。这个常量只为
 * 老调用方（测试、banner）保留，**不要再拿它当唯一真源**。
 */
export const MAX_LIVE = Number(process.env.PI_HUB_MAX_LIVE || 0);
/** SSE 心跳间隔（注释帧 + data 帧各一条）：默认值 = 契约 `connection.stream.heartbeat.intervalMs`。 */
export const HEARTBEAT_MS = Number(process.env.PI_HUB_HEARTBEAT_MS || CONNECTION.heartbeatMs);
export const EVICT_IDLE_MS = Number(process.env.PI_HUB_EVICT_IDLE_MS || 30000);
/**
 * 显式 off（pi-auto `keepAlive=false && !pendingWork`）的空闲回收阈值（dispatch-r12 §1.2c）：
 * 比普通过期短（默认 30s），用户主动关掉 auto 后槽位不必等满 `IDLE_MS`。
 */
export const OFF_IDLE_MS = Number(process.env.PI_HUB_OFF_IDLE_MS || 30000);
/**
 * 待唤醒超时宽限（dispatch-r12 §1.2c）：timer / bg deadline / idleDueAt 已逾期超过它、
 * 且没有任何未来唤醒时刻 ⇒ 视为 stale parked，可回收（默认 5 min）。
 */
export const PARKED_GRACE_MS = Number(process.env.PI_HUB_PARKED_GRACE_MS || 5 * 60 * 1000);
/**
 * 等待态宽限（plugin-state-sync-r2 Q4）：contract v3 `expectWake[]` 的 `deadline` 未知（null）时，
 * 从条目 `since` 起超过它才算 stale waiting 可回收（默认 30 min，可配）。
 * **不复用** `PARKED_GRACE_MS`（5 min 只属 timer/bg）。
 */
export const WAITING_GRACE_MS = Number(process.env.PI_HUB_WAITING_GRACE_MS || 30 * 60 * 1000);
/**
 * 生成中超时（dispatch-r12 §1.2c）：runtime 仍 active（running/thinking/compacting/流式/压缩/工具在跑）
 * 但 `lastActivity` 超过它 ⇒ 强制 stop（reason=`stale`）并移出 live（默认 2 h）。
 */
export const STALE_ACTIVE_MS = Number(process.env.PI_HUB_STALE_ACTIVE_MS || 2 * 60 * 60 * 1000);
export const AUTH_DISABLED = process.env.PI_HUB_NO_AUTH === "1";

export function ensureDirs() {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
}

export function tokenFile() {
  return path.join(CONFIG_DIR, "token");
}

export function readToken() {
  try {
    const token = fs.readFileSync(tokenFile(), "utf8").trim();
    return token || null;
  } catch {
    return null;
  }
}

/** 首次启动生成 token 并落盘（0600）。返回当前有效 token。 */
export function ensureToken() {
  const existing = readToken();
  if (existing) return existing;
  ensureDirs();
  const token = randomBytes(24).toString("base64url");
  fs.writeFileSync(tokenFile(), `${token}\n`, { mode: 0o600 });
  return token;
}
