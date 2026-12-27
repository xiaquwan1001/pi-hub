/**
 * attach live-relay Unix socket 服务端（2026-12-27 起随客户端扩展一并吸收进 hub）。
 *
 * 归属：owner 侧扩展在 `packages/live-relay/`，hub 侧 ingress 在本边界模块；生产入口
 * `src/cli/serve.mjs` 默认启用（POSIX only），`PI_HUB_ATTACH_RELAY=0/off/false` 可关闭。
 * 协议/夹具单一真源仍在这个仓（`packages/protocol/fixtures/attach-relay/`）。
 */
/**
 * attach live-relay ingress 服务端（本机 Unix socket JSONL 服务端，供桌面 pi 的 relay 插件连回环）。
 * 配置/目录/帧解析口径在 `attach-relay-config.mjs`；本文件只管连接生命周期与 control 平面。
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  ATTACH_RELAY_CONTROL_ERROR_CODES,
  ATTACH_RELAY_HELLO_TIMEOUT_MS,
  ATTACH_RELAY_MAX_FRAME_BYTES,
  ATTACH_RELAY_OPS,
  ATTACH_RELAY_REPLAY_WINDOW,
  ATTACH_RELAY_REWIND_TIMEOUT_MS,
  ATTACH_RELAY_VERSION,
  WIRE_FRAME,
  ERR_BUSY,
  ERR_BAD_REQUEST,
  ERR_RELAY_UNAVAILABLE,
  ERR_RELAY_TIMEOUT,
  ERR_RELAY_DISCONNECTED,
  cleanPath,
  codedError,
  currentUid,
  ensureRelayDir,
  ensureRelayTokenFile,
  prepareSocketPath,
  resolveAttachRelayConfig,
  acceptOps,
  parseLine,
  tokensEqual,
} from "./attach-relay-config.mjs";
export * from "./attach-relay-config.mjs";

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
