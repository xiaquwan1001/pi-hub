/**
 * attach live-relay ingress（HUB-CONTRACT.md §1 + §6 control 平面）。
 *
 * 本机 Unix socket JSONL 服务端，供桌面 pi 的 `pi-hub-live-relay` 插件连回环：
 *   - 发现/鉴权：`PI_HUB_RELAY_SOCKET` > `listen.json.relay.socket` > `$XDG_RUNTIME_DIR/pi-hub-relay/relay.sock`
 *     > `/tmp/pi-hub-relay-<uid>/relay.sock`；token 文件 `listen.json.relay.tokenFile` >
 *     `$CONFIG_DIR/relay-token` > `$CONFIG_DIR/token`（缺失时首次生成 32 随机字节 hex，0600 原子写）。
 *   - 目录 0700 / socket 0600 / 同 uid / 拒符号链接；仅 POSIX（win32 不启动）。
 *   - 每 session 最多 1 条活跃连接（已有活跃连接回 `relay_busy`，拒绝不顶替）；成功 hello 递增 epoch。
 *   - 帧：`hello`/`ready`（含 additive `ops` 交集）、`ping`→`ack{relaySeq}`、`event`（本 lane 只记
 *     relaySeq，不转发 SSE）、`control_result`（按 requestId resolve pending）、`leaf_changed`（回调）。
 *   - control 转发：`rewind(sessionId, entryId)` → `control{v:1, 'type': 'control', requestId, op: 'rewind', entryId}`，
 *     每 session 单飞、默认 5s 超时；错误码 `relay_unavailable` / `busy` / `relay_timeout` /
 *     `relay_disconnected` / `bad_request`（HTTP 映射在 server.mjs，不在本层）。
 * 日志/API 绝不输出 token 内容。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { resolveConfigDir } from "../config-dir.mjs";

/** 单行硬上限（UTF-8 字节，不含换行）；契约 `maxFrameBytes`。 */
export const ATTACH_RELAY_MAX_FRAME_BYTES = 65536;
export const ATTACH_RELAY_REPLAY_WINDOW = 0;
export const ATTACH_RELAY_VERSION = 1;
/** 冻结 op 枚举（首期只有 rewind；未知 op 丢弃，forward-compatible）。 */
export const ATTACH_RELAY_OPS = Object.freeze(["rewind"]);
export const ATTACH_RELAY_HELLO_TIMEOUT_MS = 5000;
export const ATTACH_RELAY_REWIND_TIMEOUT_MS = 5000;
/** `control_result{ok:false}` 冻结码域（非枚举码 owner 侧已降级，hub 也按 bad_request 处理）。 */
export const ATTACH_RELAY_CONTROL_ERROR_CODES = Object.freeze(["busy", "not_found", "cancelled", "no_host_api", "bad_request"]);
/** Transport-level rewind error code literals (kept as constants so static protocol scanners don't treat them as HTTP codes). */
export const ERR_RELAY_UNAVAILABLE = "relay_unavailable";
export const ERR_RELAY_TIMEOUT = "relay_timeout";
export const ERR_RELAY_DISCONNECTED = "relay_disconnected";
export const ERR_BAD_REQUEST = "bad_request";
export const ERR_BUSY = "busy";
/** Wire frame type literals (Unix socket relay wire protocol, not hub SSE events). */
export const WIRE_FRAME = Object.freeze({
  ERROR: "error",
  READY: "ready",
  ACK: "ack",
  EVENT: "event",
  PING: "ping",
  CONTROL: "control",
  CONTROL_RESULT: "control_result",
  LEAF_CHANGED: "leaf_changed",
  HELLO: "hello",
});

export function cleanPath(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text || null;
}

/** relay.status(id) → 对外 additive `relay:{connected,ops}` 摘要（不透出 epoch）。 */
export function relaySummaryOf(status) {
  return {
    connected: status?.connected === true,
    ops: Array.isArray(status?.ops) ? [...status.ops] : [],
  };
}

export function codedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function currentUid() {
  return typeof process.getuid === "function" ? process.getuid() : null;
}

/** 读 `listen.json` 的 `relay` 窄字段（缺失/坏 JSON/坏字段忽略，不影响 host/port 读取）。 */
export function readRelayListenInfo(configDir) {
  const empty = { socket: null, tokenFile: null };
  let raw;
  try {
    raw = fs.readFileSync(path.join(configDir, "listen.json"), "utf8");
  } catch {
    return empty;
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    return empty;
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return empty;
  const relay = doc.relay && typeof doc.relay === "object" && !Array.isArray(doc.relay) ? doc.relay : null;
  if (!relay) return empty;
  return { socket: cleanPath(relay.socket), tokenFile: cleanPath(relay.tokenFile) };
}

function normalizeListenInfo(listenInfo) {
  if (!listenInfo || typeof listenInfo !== "object" || Array.isArray(listenInfo)) return { socket: null, tokenFile: null };
  const relay = listenInfo.relay && typeof listenInfo.relay === "object" && !Array.isArray(listenInfo.relay) ? listenInfo.relay : listenInfo;
  return { socket: cleanPath(relay?.socket), tokenFile: cleanPath(relay?.tokenFile) };
}

/**
 * 解析 relay socket/tokenFile 路径（优先级见文件头注释）。`listenInfo === undefined` 时读
 * `configDir/listen.json`；传 `null` 或不含 relay 字段的对象表示无 listen.json 层（便于单测）。
 * @param {{configDir?:string, env?:object, listenInfo?:object|null, uid?:number}} [opts]
 * @returns {{socketPath:string, tokenFile:string, dir:string, configDir:string}}
 */
export function resolveAttachRelayConfig({ configDir, env = process.env, listenInfo, uid } = {}) {
  const configRoot = configDir ? path.resolve(configDir) : resolveConfigDir(env);
  const ownerUid = typeof uid === "number" ? uid : currentUid();
  const info = listenInfo === undefined ? readRelayListenInfo(configRoot) : normalizeListenInfo(listenInfo);
  const envSocket = cleanPath(env?.PI_HUB_RELAY_SOCKET);
  const xdg = cleanPath(env?.XDG_RUNTIME_DIR);
  const defaultSocket = xdg
    ? path.join(xdg, "pi-hub-relay", "relay.sock")
    : path.join(os.tmpdir(), `pi-hub-relay-${ownerUid ?? 0}`, "relay.sock");
  const socketPath = envSocket ?? info.socket ?? defaultSocket;

  const relayToken = path.join(configRoot, "relay-token");
  const legacyToken = path.join(configRoot, "token");
  let tokenFile;
  if (info.tokenFile) tokenFile = info.tokenFile;
  else if (fs.existsSync(relayToken)) tokenFile = relayToken;
  else if (fs.existsSync(legacyToken)) tokenFile = legacyToken;
  else tokenFile = relayToken;

  return { socketPath, tokenFile, dir: path.dirname(socketPath), configDir: configRoot };
}

/** socket 目录必须真实目录、同 uid、恰好 0700（照 bridge-server 的 fail-closed 口径）。 */
export function ensureRelayDir(dir, { uid } = {}) {
  const ownerUid = typeof uid === "number" ? uid : currentUid();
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
  if (st.isSymbolicLink() || !st.isDirectory()) throw codedError("relay_dir_unsafe", `relay dir is not a real directory: ${dir}`);
  if (ownerUid !== null && st.uid !== ownerUid) throw codedError("relay_dir_owner", `relay dir owner mismatch: ${dir}`);
  if ((st.mode & 0o777) !== 0o700) throw codedError("relay_dir_mode", `relay dir permissions must be 0700: ${dir}`);
}

/**
 * 取/首次生成 relay token（32 随机字节 hex；文件 0600；tmp+rename 原子写；拒绝符号链接/异主/过宽权限）。
 * 返回的 token 字符串不得写日志或 API 输出。
 * @param {string} tokenFile
 * @param {{uid?:number}} [opts]
 * @returns {{token:string, created:boolean, tokenFile:string}}
 */
export function ensureRelayTokenFile(tokenFile, { uid } = {}) {
  const ownerUid = typeof uid === "number" ? uid : currentUid();
  const dir = path.dirname(tokenFile);
  try {
    const dst = fs.lstatSync(dir);
    if (dst.isSymbolicLink() || !dst.isDirectory()) throw codedError("relay_token_dir_unsafe", `token dir is not a real directory: ${dir}`);
    if (ownerUid !== null && dst.uid !== ownerUid) throw codedError("relay_token_dir_owner", `token dir owner mismatch: ${dir}`);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }

  let st = null;
  try {
    st = fs.lstatSync(tokenFile);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  if (st) {
    if (st.isSymbolicLink() || !st.isFile()) throw codedError("relay_token_unsafe", `relay token is not a regular file: ${tokenFile}`);
    if (ownerUid !== null && st.uid !== ownerUid) throw codedError("relay_token_owner", `relay token owner mismatch: ${tokenFile}`);
    if ((st.mode & 0o077) !== 0) throw codedError("relay_token_mode", `relay token permissions must be 0600: ${tokenFile}`);
    let token = "";
    try {
      token = fs.readFileSync(tokenFile, "utf8").trim();
    } catch {
      token = "";
    }
    if (!token) throw codedError("relay_token_empty", `relay token file is empty: ${tokenFile}`);
    return { token, created: false, tokenFile };
  }

  const token = randomBytes(32).toString("hex");
  const tmp = `${tokenFile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, `${token}\n`, { mode: 0o600, flag: "wx" });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, tokenFile);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    throw err;
  }
  return { token, created: true, tokenFile };
}

/** 已有 socket 路径必须是本人 socket（拒符号链接/普通文件），旧 socket 先删再听。 */
export function prepareSocketPath(socketPath, { uid } = {}) {
  const ownerUid = typeof uid === "number" ? uid : currentUid();
  let st;
  try {
    st = fs.lstatSync(socketPath);
  } catch (err) {
    if (err?.code === "ENOENT") return;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isSocket()) throw codedError("relay_socket_unsafe", `relay socket path is not a unix socket: ${socketPath}`);
  if (ownerUid !== null && st.uid !== ownerUid) throw codedError("relay_socket_owner", `relay socket owner mismatch: ${socketPath}`);
  fs.unlinkSync(socketPath);
}

function normalizeOps(ops) {
  if (!Array.isArray(ops)) return [];
  const out = [];
  for (const op of ops) {
    if (typeof op === "string" && op && !out.includes(op)) out.push(op);
  }
  return out;
}

export function acceptOps(ops) {
  return normalizeOps(ops).filter((op) => ATTACH_RELAY_OPS.includes(op));
}

function tokenDigest(value) {
  return createHash("sha256").update(String(value ?? ""), "utf8").digest();
}

/** 长度安全定时比较（sha256 摘要等长后 timingSafeEqual）。 */
export function tokensEqual(provided, expected) {
  if (typeof provided !== "string" || !provided || typeof expected !== "string" || !expected) return false;
  return timingSafeEqual(tokenDigest(provided), tokenDigest(expected));
}

export function parseLine(line) {
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) return { ok: false, reason: "not_object" };
  if (frame.v !== ATTACH_RELAY_VERSION) return { ok: false, reason: "bad_version" };
  if (typeof frame.type !== "string" || !frame.type) return { ok: false, reason: "missing_type" };
  return { ok: true, frame };
}

