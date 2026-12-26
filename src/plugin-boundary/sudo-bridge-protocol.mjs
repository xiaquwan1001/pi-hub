/**
 * sudo-bridge 协议面（`@pi-archimedes/core/bridge` Client 端协议）：常量、回答形态校验、
 * 目录/socket 卫生。服务端 `BridgeServer` 在 `sudo-bridge.mjs`。
 *
 * 协议对齐 `core/src/bridge/channel.ts`：
 *   - push：收到后立刻 ack（`{}\n`）并 end；`session` push 校验 `payload.bridgeSession === token`。
 *   - request：仅 `confirm` / `password`；响应帧（v/type=response/id/result|error）只写回发起连接。
 * 安全红线：日志/onResolved/错误文案绝不包含 password 答案。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

export const BRIDGE_MAX_LINE_BYTES = 1024 * 1024;
export const BRIDGE_MAX_PARAM_BYTES = 8 * 1024;
export const BRIDGE_READ_IDLE_MS = 10_000;
export const BRIDGE_STALE_SOCKET_MS = 24 * 60 * 60 * 1000;
export const BRIDGE_DEFAULT_TTL_MS = 120_000;
export const BRIDGE_MAX_TTL_MS = 300_000;
export const BRIDGE_SUDO_METHODS = new Set(["confirm", "password"]);
export const BRIDGE_FRAME_RESPONSE = "response";
// 契约错误码（Lane 2 已进 endpoints.json）：未知/已答、形态不符与传输门拒收。
const UNKNOWN_BRIDGE_REQUEST = "unknown_bridge_request";
const INVALID_BRIDGE_ANSWER = "invalid_bridge_answer";
export const BRIDGE_UNSUPPORTED = "bridge_unsupported";
export const BRIDGE_CLOSED = "bridge_closed";
export const BRIDGE_UNKNOWN_REQUEST_CODE = UNKNOWN_BRIDGE_REQUEST;
export const BRIDGE_INVALID_ANSWER_CODE = INVALID_BRIDGE_ANSWER;

/**
 * 严格三选一校验 bridge 回答（DESIGN §3.4）：`{confirmed:boolean}` | `{password:string(1..1024)}` | `{cancelled:true}`。
 * 多余键/空串/超长/错类型一律抛 `code="invalid_bridge_answer"`（statusCode 400）；kind 匹配由 answer() 判。
 * @param {any} payload
 * @returns {{mode:"confirm", confirmed:boolean}|{mode:"password", password:string}|{mode:"cancelled"}}
 */
export function normalizeBridgeAnswer(payload) {
  const bad = (message) => {
    const err = new Error(message);
    err.code = INVALID_BRIDGE_ANSWER;
    err.statusCode = 400;
    return err;
  };
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw bad("bridge answer must be a JSON object");
  const keys = Object.keys(payload);
  if (keys.length !== 1) throw bad("bridge answer must be exactly one of {confirmed} | {password} | {cancelled}");
  const key = keys[0];
  if (key === "confirmed") {
    if (typeof payload.confirmed !== "boolean") throw bad("confirmed must be a boolean");
    return { mode: "confirm", confirmed: payload.confirmed };
  }
  if (key === "password") {
    if (typeof payload.password !== "string") throw bad("password must be a string");
    if (payload.password.length < 1 || payload.password.length > 1024) throw bad("password length must be 1..1024");
    return { mode: "password", password: payload.password };
  }
  if (key === "cancelled") {
    if (payload.cancelled !== true) throw bad("cancelled must be true");
    return { mode: "cancelled" };
  }
  throw bad("bridge answer must be exactly one of {confirmed} | {password} | {cancelled}");
}

/** 默认 bridge 目录：`$XDG_RUNTIME_DIR/pi-hub-bridge`，回退 `os.tmpdir()/pi-hub-bridge-<uid>`。 */
export function defaultBridgeDir(env = process.env) {
  const xdg = env?.XDG_RUNTIME_DIR;
  if (typeof xdg === "string" && xdg) return path.join(xdg, "pi-hub-bridge");
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return path.join(os.tmpdir(), `pi-hub-bridge-${uid}`);
}

export function clampBridgeTtl(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  // 必须 < 插件 5 分钟（300000ms）超时，留余量。
  return Math.max(1, Math.min(Math.floor(n), BRIDGE_MAX_TTL_MS - 1));
}

/** 目录必须是本人所有、真实目录、mode 恰好 0700；否则 fail-closed（不静默复用）。 */
export function ensureBridgeDir(dir) {
  const unsafe = (code, message) => {
    const err = new Error(message);
    err.code = code;
    return err;
  };
  let st = null;
  try {
    st = fs.lstatSync(dir);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  if (!st) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    st = fs.lstatSync(dir);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw unsafe("bridge_dir_unsafe", "bridge dir is not a real directory");
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (uid !== null && st.uid !== uid) throw unsafe("bridge_dir_owner", "bridge dir owner mismatch");
  if ((st.mode & 0o777) !== 0o700) throw unsafe("bridge_dir_mode", "bridge dir permissions must be 0700");
}

/** 剪除同目录下 mtime >24h 的陈旧 `.sock`（只删常规文件/socket，不删目录/符号链接）。 */
export function pruneStaleSockets(dir, nowMs, keepPath = null) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith(".sock")) continue;
    const full = path.join(dir, name);
    if (keepPath && full === keepPath) continue;
    let st;
    try {
      st = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || st.isDirectory()) continue;
    if (!st.isFile() && !st.isSocket()) continue;
    if (nowMs - st.mtimeMs <= BRIDGE_STALE_SOCKET_MS) continue;
    try {
      fs.unlinkSync(full);
    } catch {
      // 已被别人删/权限变化：忽略
    }
  }
}

/** hub 进程 exit 兜底 unlink：用一条全局 exit 钩子管理全部活跃 socket 路径。 */
const liveSocketPaths = new Set();
let exitHookInstalled = false;
export function trackBridgeSocketPath(sockPath) {
  liveSocketPaths.add(sockPath);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => {
    for (const p of liveSocketPaths) {
      try {
        fs.unlinkSync(p);
      } catch {
        // ignore
      }
    }
  });
}

export function untrackBridgeSocketPath(sockPath) {
  liveSocketPaths.delete(sockPath);
}

/** 新 socket 文件名（8 字节随机 hex）。 */
export function newBridgeSocketPath(dir) {
  return path.join(dir, `${randomBytes(8).toString("hex")}.sock`);
}
