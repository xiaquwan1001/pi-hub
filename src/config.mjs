import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { resolveListen } from "./listen.mjs";

export const HOME = os.homedir();
export const CONFIG_DIR = process.env.PI_HUB_CONFIG_DIR || path.join(HOME, ".config", "pi-hub");
export const LOCK_DIR = path.join(CONFIG_DIR, "locks");
export const UPLOAD_DIR =
  process.env.PI_HUB_UPLOAD_DIR || path.join(HOME, ".cache", "pi-hub", "uploads");
export const SESSIONS_DIR =
  process.env.PI_CODING_AGENT_SESSION_DIR || path.join(HOME, ".pi", "agent", "sessions");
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
/** 生效来源：flag（模块层不参与）/ env / file / default，broadcast 到 banner 与 `pi-hub listen`。 */
export const LISTEN_SOURCE = LISTEN.source;
export const IDLE_MS = Number(process.env.PI_HUB_IDLE_MS || 10 * 60 * 1000);
export const MAX_LIVE = Number(process.env.PI_HUB_MAX_LIVE || 3);
/** SSE 心跳间隔（注释帧 + data 帧各一条）。 */
export const HEARTBEAT_MS = Number(process.env.PI_HUB_HEARTBEAT_MS || 15000);
export const EVICT_IDLE_MS = Number(process.env.PI_HUB_EVICT_IDLE_MS || 30000);
export const AUTH_DISABLED = process.env.PI_HUB_NO_AUTH === "1";

export function ensureDirs() {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.mkdirSync(LOCK_DIR, { recursive: true, mode: 0o700 });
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

export function lockFile(sessionId) {
  return path.join(LOCK_DIR, `${sessionId}.lock`);
}