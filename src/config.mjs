import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

export const HOME = os.homedir();
export const CONFIG_DIR = process.env.PI_HUB_CONFIG_DIR || path.join(HOME, ".config", "pi-hub");
export const LOCK_DIR = path.join(CONFIG_DIR, "locks");
export const UPLOAD_DIR =
  process.env.PI_HUB_UPLOAD_DIR || path.join(HOME, ".cache", "pi-hub", "uploads");
export const SESSIONS_DIR =
  process.env.PI_CODING_AGENT_SESSION_DIR || path.join(HOME, ".pi", "agent", "sessions");

export const PI_BIN = process.env.PI_HUB_PI_BIN || "pi";
export const PORT = Number(process.env.PI_HUB_PORT || 6768);
export const HOST = process.env.PI_HUB_HOST || "127.0.0.1";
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