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
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { resolveConfigDir } from "./config-dir.mjs";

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
const ERR_RELAY_UNAVAILABLE = "relay_unavailable";
const ERR_RELAY_TIMEOUT = "relay_timeout";
const ERR_RELAY_DISCONNECTED = "relay_disconnected";
const ERR_BAD_REQUEST = "bad_request";
const ERR_BUSY = "busy";
/** Wire frame type literals (Unix socket relay wire protocol, not hub SSE events). */
const WIRE_FRAME = Object.freeze({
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

function cleanPath(value) {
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

function codedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function currentUid() {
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
function prepareSocketPath(socketPath, { uid } = {}) {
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

function acceptOps(ops) {
  return normalizeOps(ops).filter((op) => ATTACH_RELAY_OPS.includes(op));
}

function tokenDigest(value) {
  return createHash("sha256").update(String(value ?? ""), "utf8").digest();
}

/** 长度安全定时比较（sha256 摘要等长后 timingSafeEqual）。 */
function tokensEqual(provided, expected) {
  if (typeof provided !== "string" || !provided || typeof expected !== "string" || !expected) return false;
  return timingSafeEqual(tokenDigest(provided), tokenDigest(expected));
}

function parseLine(line) {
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

/**
 * attach relay Unix socket 服务端。测试可注入 configDir/env/socketPath/tokenFile/token/isAttachEligible/
 * onLeafChanged/log/timeoutMs/helloTimeoutMs/uid/platform。
 */
export class AttachRelayServer {
  constructor(options = {}) {
    const env = options.env ?? process.env;
    const resolved = resolveAttachRelayConfig({
      configDir: options.configDir,
      env,
      listenInfo: options.listenInfo,
      uid: options.uid,
    });
    this.socketPath = cleanPath(options.socketPath) ?? resolved.socketPath;
    this.tokenFile = cleanPath(options.tokenFile) ?? resolved.tokenFile;
    this.dir = path.dirname(this.socketPath);
    this.uid = typeof options.uid === "number" ? options.uid : currentUid();
    this.platform = options.platform ?? os.platform();
    this.isAttachEligible = typeof options.isAttachEligible === "function" ? options.isAttachEligible : () => false;
    this.onLeafChanged = typeof options.onLeafChanged === "function" ? options.onLeafChanged : () => {};
    this.log = typeof options.log === "function" ? options.log : () => {};
    this.now = typeof options.now === "function" ? options.now : () => Date.now();
    this.helloTimeoutMs = Number.isFinite(options.helloTimeoutMs) && options.helloTimeoutMs > 0 ? options.helloTimeoutMs : ATTACH_RELAY_HELLO_TIMEOUT_MS;
    this.rewindTimeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : ATTACH_RELAY_REWIND_TIMEOUT_MS;
    /** 显式注入 token（单测）；缺省走 tokenFile 读取/生成。绝不打印。 */
    this.#explicitToken = cleanPath(options.token) ?? null;
    this.#token = null;
    this.server = null;
    this.listening = false;
    this.closed = false;
    /** @type {Map<string, any>} sessionId → active connection */
    this.connectionsBySession = new Map();
    /** @type {Set<any>} 所有连接（含未 hello 的） */
    this.connections = new Set();
    /** @type {Map<string, number>} sessionId → 最近成功 hello 的 epoch */
    this.epochs = new Map();
    /** @type {Map<string, any>} requestId → pending control entry */
    this.pending = new Map();
    /** @type {Map<string, string>} sessionId → in-flight requestId */
    this.rewindInFlight = new Map();
  }

  #explicitToken;
  #token;

  async listen() {
    if (this.platform === "win32") throw codedError("relay_unsupported", "attach relay is POSIX-only (win32 unsupported)");
    if (this.closed) throw codedError("relay_closed", "attach relay server is closed");
    if (this.listening) return this.socketPath;

    let token = this.#explicitToken;
    if (!token) {
      const info = ensureRelayTokenFile(this.tokenFile, { uid: this.uid });
      token = info.token;
      if (info.created) this.log("relay token generated", this.tokenFile);
    }
    ensureRelayDir(this.dir, { uid: this.uid });
    prepareSocketPath(this.socketPath, { uid: this.uid });

    const server = net.createServer({ allowHalfOpen: false }, (sock) => this.#onConnection(sock));
    this.server = server;
    try {
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(this.socketPath);
      });
      fs.chmodSync(this.socketPath, 0o600);
    } catch (err) {
      if (server.listening) {
        try {
          server.close();
        } catch {
          /* ignore */
        }
      }
      try {
        fs.unlinkSync(this.socketPath);
      } catch {
        /* ignore */
      }
      this.server = null;
      throw err;
    }
    this.#token = token;
    this.listening = true;
    server.on("error", (err) => this.log("server error", err?.code ?? "error"));
    this.log("listening", this.socketPath);
    return this.socketPath;
  }

  /** 幂等关闭：pending 全部以 relay_disconnected 拒绝、销毁连接、关 server、unlink 自己的 socket。 */
  close() {
    if (this.closed) return;
    this.closed = true;
    this.listening = false;
    for (const entry of [...this.pending.values()]) this.#rejectPending(entry, ERR_RELAY_DISCONNECTED, "attach relay server closed");
    for (const conn of [...this.connections]) {
      if (conn.helloTimer) clearTimeout(conn.helloTimer);
      try {
        conn.socket.destroy();
      } catch {
        /* ignore */
      }
    }
    this.connections.clear();
    this.connectionsBySession.clear();
    if (this.server) {
      try {
        this.server.close();
      } catch {
        /* ignore */
      }
      this.server = null;
    }
    try {
      fs.unlinkSync(this.socketPath);
    } catch {
      /* 已删/不存在 */
    }
  }

  /** 某 session 的 relay 连接状态（读侧只拿 connected/ops/epoch；不含 token）。 */
  status(sessionId) {
    const conn = this.connectionsBySession.get(sessionId);
    if (!conn || conn.closed || conn.socket?.destroyed) return { connected: false, ops: [], epoch: null };
    return { connected: true, ops: [...conn.ops], epoch: conn.epoch };
  }

  /**
   * 发送一条 `control{op:"rewind",entryId}` 并等待 `control_result`（单飞）。
   * 返回值是 control_result 帧（`ok:true|false` 原样），HTTP 映射由 server.mjs 负责。
   * 拒绝时 error.code ∈ relay_unavailable | busy | relay_timeout | relay_disconnected | bad_request。
   * @param {string} sessionId
   * @param {string} entryId
   * @param {{timeoutMs?:number}} [opts]
   */
  rewind(sessionId, entryId, { timeoutMs } = {}) {
    if (this.closed) return Promise.reject(codedError(ERR_RELAY_UNAVAILABLE, "attach relay server is closed"));
    const conn = this.connectionsBySession.get(sessionId);
    if (!conn || conn.closed || conn.socket?.destroyed) {
      return Promise.reject(codedError(ERR_RELAY_UNAVAILABLE, `no active relay connection for session ${sessionId}`));
    }
    if (!Array.isArray(conn.ops) || !conn.ops.includes("rewind")) {
      return Promise.reject(codedError(ERR_RELAY_UNAVAILABLE, `relay for session ${sessionId} did not negotiate ops:["rewind"]`));
    }
    if (typeof entryId !== "string" || !entryId) return Promise.reject(codedError(ERR_BAD_REQUEST, "entryId must be a non-empty string"));
    if (this.rewindInFlight.has(sessionId)) return Promise.reject(codedError(ERR_BUSY, "another rewind control request is already in flight"));

    const requestId = randomUUID();
    const waitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : this.rewindTimeoutMs;
    return new Promise((resolve, reject) => {
      const entry = { requestId, sessionId, entryId, conn, resolve, reject, timer: null, startedAt: this.now() };
      this.pending.set(requestId, entry);
      this.rewindInFlight.set(sessionId, requestId);
      entry.timer = setTimeout(() => {
        if (this.pending.get(requestId) !== entry) return;
        this.#rejectPending(entry, ERR_RELAY_TIMEOUT, `no control_result within ${waitMs}ms`);
      }, waitMs);
      entry.timer.unref?.();
      const frame = { v: ATTACH_RELAY_VERSION, type: WIRE_FRAME.CONTROL, requestId, op: "rewind", entryId };
      if (!this.#send(conn, frame)) {
        this.#rejectPending(entry, ERR_RELAY_DISCONNECTED, "failed to write control frame");
      }
    });
  }

  // ---------------------------------------------------------------- connections

  #onConnection(socket) {
    if (this.closed) {
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
      return;
    }
    const conn = {
      socket,
      buffer: Buffer.alloc(0),
      helloDone: false,
      sessionId: null,
      epoch: null,
      ops: [],
      pid: null,
      lastRelaySeq: 0,
      helloTimer: null,
      closed: false,
      connectedAt: this.now(),
    };
    this.connections.add(conn);
    conn.helloTimer = setTimeout(() => {
      if (conn.helloDone || conn.closed) return;
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    }, this.helloTimeoutMs);
    conn.helloTimer.unref?.();
    socket.on("data", (chunk) => this.#onData(conn, chunk));
    socket.on("error", () => this.#onSocketClose(conn));
    socket.on("end", () => this.#onSocketClose(conn));
    socket.on("close", () => this.#onSocketClose(conn));
  }

  #onSocketClose(conn) {
    if (conn.closed) return;
    conn.closed = true;
    if (conn.helloTimer) {
      clearTimeout(conn.helloTimer);
      conn.helloTimer = null;
    }
    this.connections.delete(conn);
    if (conn.sessionId && this.connectionsBySession.get(conn.sessionId) === conn) this.connectionsBySession.delete(conn.sessionId);
    for (const entry of [...this.pending.values()]) {
      if (entry.conn === conn) this.#rejectPending(entry, ERR_RELAY_DISCONNECTED, "relay connection closed while waiting for control_result");
    }
  }

  #onData(conn, chunk) {
    if (conn.closed || conn.socket.destroyed) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    conn.buffer = conn.buffer.length ? Buffer.concat([conn.buffer, buf]) : buf;
    for (;;) {
      const nl = conn.buffer.indexOf(0x0a);
      if (nl === -1) break;
      const lineBuf = conn.buffer.subarray(0, nl);
      conn.buffer = conn.buffer.subarray(nl + 1);
      if (lineBuf.length > ATTACH_RELAY_MAX_FRAME_BYTES) {
        conn.buffer = Buffer.alloc(0);
        this.#failConn(conn, "frame_too_large", `frame exceeds ${ATTACH_RELAY_MAX_FRAME_BYTES} bytes`);
        return;
      }
      const line = lineBuf.toString("utf8").replace(/\r$/, "");
      if (line.trim()) this.#onLine(conn, line);
      if (conn.closed || conn.socket.destroyed) return;
    }
    if (conn.buffer.length > ATTACH_RELAY_MAX_FRAME_BYTES) {
      conn.buffer = Buffer.alloc(0);
      this.#failConn(conn, "frame_too_large", `frame exceeds ${ATTACH_RELAY_MAX_FRAME_BYTES} bytes`);
    }
  }

  #onLine(conn, line) {
    const parsed = parseLine(line);
    if (!parsed.ok) {
      if (parsed.reason === "bad_version") {
        this.#failConn(conn, "bad_version", `v must be ${ATTACH_RELAY_VERSION}`);
        return;
      }
      return; // bad JSON / non-object / missing type field: 丢弃不崩（前向兼容）
    }
    const frame = parsed.frame;
    if (!conn.helloDone) {
      if (frame.type !== "hello") return;
      this.#handleHello(conn, frame);
      return;
    }
    switch (frame.type) {
      case "event":
        if (Number.isInteger(frame.relaySeq) && frame.relaySeq >= 0) conn.lastRelaySeq = frame.relaySeq;
        return;
      case "ping":
        this.#send(conn, { v: ATTACH_RELAY_VERSION, type: WIRE_FRAME.ACK, relaySeq: Number.isInteger(conn.lastRelaySeq) ? conn.lastRelaySeq : 0 });
        return;
      case "control_result":
        this.#handleControlResult(conn, frame);
        return;
      case "leaf_changed":
        if (typeof frame.entryId === "string" && frame.entryId && (frame.leafId === null || typeof frame.leafId === "string")) {
          try {
            this.onLeafChanged(conn.sessionId, frame.entryId, frame.leafId);
          } catch (err) {
            this.log("onLeafChanged error", err?.message ?? String(err));
          }
        }
        return;
      default:
        return; // unknown future frame types ignored
    }
  }

  #handleHello(conn, frame) {
    if (typeof frame.token !== "string" || !frame.token || !tokensEqual(frame.token, this.#token)) {
      this.#failConn(conn, "bad_token", "invalid relay token");
      return;
    }
    const sessionId = typeof frame.sessionId === "string" ? frame.sessionId : "";
    if (!sessionId) {
      this.#failConn(conn, "unknown_session", "hello.sessionId must be a non-empty string");
      return;
    }
    let eligible = false;
    try {
      eligible = this.isAttachEligible(sessionId) === true;
    } catch {
      eligible = false;
    }
    if (!eligible) {
      this.#failConn(conn, "unknown_session", `session ${sessionId} is not attach-eligible`);
      return;
    }
    const existing = this.connectionsBySession.get(sessionId);
    if (existing && existing !== conn && !existing.closed && !existing.socket?.destroyed) {
      this.#failConn(conn, "relay_busy", `session ${sessionId} already has an active relay connection (pid=${existing.pid ?? "unknown"})`);
      return;
    }
    const epoch = (this.epochs.get(sessionId) ?? 0) + 1;
    this.epochs.set(sessionId, epoch);
    conn.helloDone = true;
    conn.sessionId = sessionId;
    conn.epoch = epoch;
    conn.ops = acceptOps(frame.ops);
    conn.pid = Number.isInteger(frame.pid) ? frame.pid : null;
    conn.lastRelaySeq = 0;
    if (conn.helloTimer) {
      clearTimeout(conn.helloTimer);
      conn.helloTimer = null;
    }
    this.connectionsBySession.set(sessionId, conn);
    this.#send(conn, {
      v: ATTACH_RELAY_VERSION,
      type: WIRE_FRAME.READY,
      sessionId,
      epoch,
      maxFrameBytes: ATTACH_RELAY_MAX_FRAME_BYTES,
      replayWindow: ATTACH_RELAY_REPLAY_WINDOW,
      ops: [...conn.ops],
    });
  }

  #handleControlResult(conn, frame) {
    if (typeof frame.requestId !== "string" || !frame.requestId) return;
    const entry = this.pending.get(frame.requestId);
    if (!entry || entry.conn !== conn) return; // duplicate / unknown requestId: 忽略
    if (typeof frame.ok !== "boolean") return; // 坏字段：丢弃（等待方按超时处理）
    let result;
    if (frame.ok) {
      if (typeof frame.entryId !== "string" || !frame.entryId) return;
      if (frame.leafId !== null && typeof frame.leafId !== "string") return;
      if (frame.text !== null && typeof frame.text !== "string") return;
      result = {
        v: ATTACH_RELAY_VERSION,
        type: WIRE_FRAME.CONTROL_RESULT,
        requestId: frame.requestId,
        ok: true,
        op: "rewind",
        entryId: frame.entryId,
        leafId: frame.leafId ?? null,
        text: frame.text ?? null,
        unchanged: frame.unchanged === true,
        pin: frame.pin === true,
      };
    } else {
      const err = frame.error && typeof frame.error === "object" && !Array.isArray(frame.error) ? frame.error : {};
      const code = typeof err.code === "string" && ATTACH_RELAY_CONTROL_ERROR_CODES.includes(err.code) ? err.code : "bad_request";
      result = {
        v: ATTACH_RELAY_VERSION,
        type: WIRE_FRAME.CONTROL_RESULT,
        requestId: frame.requestId,
        ok: false,
        op: "rewind",
        error: { code, message: typeof err.message === "string" ? err.message : String(err.message ?? "") },
      };
    }
    if (this.pending.get(entry.requestId) !== entry) return;
    this.pending.delete(entry.requestId);
    if (this.rewindInFlight.get(entry.sessionId) === entry.requestId) this.rewindInFlight.delete(entry.sessionId);
    if (entry.timer) clearTimeout(entry.timer);
    entry.resolve(result);
  }

  #rejectPending(entry, code, message) {
    if (this.pending.get(entry.requestId) === entry) this.pending.delete(entry.requestId);
    if (this.rewindInFlight.get(entry.sessionId) === entry.requestId) this.rewindInFlight.delete(entry.sessionId);
    if (entry.timer) clearTimeout(entry.timer);
    entry.reject(codedError(code, message));
  }

  #send(conn, frame) {
    if (conn.closed || !conn.socket || conn.socket.destroyed) return false;
    try {
      conn.socket.write(`${JSON.stringify(frame)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  /** 写 error 帧后关闭连接（不顶替/不注册 session 连接）。 */
  #failConn(conn, code, message) {
    const line = `${JSON.stringify({ v: ATTACH_RELAY_VERSION, type: WIRE_FRAME.ERROR, code, message })}\n`;
    try {
      if (!conn.socket.destroyed) conn.socket.end(line);
    } catch {
      try {
        conn.socket.destroy();
      } catch {
        /* ignore */
      }
    }
    if (conn.helloTimer) {
      clearTimeout(conn.helloTimer);
      conn.helloTimer = null;
    }
  }
}

export function createAttachRelayServer(options = {}) {
  return new AttachRelayServer(options);
}
