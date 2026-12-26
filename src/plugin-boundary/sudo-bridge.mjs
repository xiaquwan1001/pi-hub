/**
 * sudo bridge Unix socket 服务端（**已冻结，待按 T4 迁回插件/独立入口**）。
 *
 * 归属：sudo 审批桥是平台层插件能力（`extensions/hub-sudo-gate.js` 退化为 gate 兜底）；
 * 目标形态是插件侧走通用扩展 UI 对话桥（`ui_request` → `POST /v1/sessions/:id/ui/:uiId`），
 * hub 只保留通用对话桥映射。本轮不扩展本模块、不新增 wire 字段；迁移需同步协议
 * （`bridge_request`/`bridge_resolved`/`session-bridge-answer` 的 legacy 标记）与 web/android 消费端。
 */
/**
 * sudo-bridge 服务端：本机 Unix socket JSONL 服务端（hub 是 server，pi 侧 bridge Client 连回环）。
 * 协议/目录/答案校验在 `sudo-bridge-protocol.mjs`；本文件只管连接/绑定/超时/结算生命周期。
 * 零依赖；不 spawn pi，便于纯单测。
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  BRIDGE_CLOSED,
  BRIDGE_DEFAULT_TTL_MS,
  BRIDGE_FRAME_RESPONSE,
  BRIDGE_INVALID_ANSWER_CODE,
  BRIDGE_MAX_LINE_BYTES,
  BRIDGE_MAX_PARAM_BYTES,
  BRIDGE_READ_IDLE_MS,
  BRIDGE_SUDO_METHODS,
  BRIDGE_UNKNOWN_REQUEST_CODE,
  BRIDGE_UNSUPPORTED,
  clampBridgeTtl,
  defaultBridgeDir,
  ensureBridgeDir,
  newBridgeSocketPath,
  normalizeBridgeAnswer,
  pruneStaleSockets,
  trackBridgeSocketPath,
  untrackBridgeSocketPath,
} from "./sudo-bridge-protocol.mjs";
export * from "./sudo-bridge-protocol.mjs";
import { validateBridgeRequest } from "./sudo-bridge-request.mjs";

export class BridgeServer {
  /**
   * @param {{
   *   token: string,
   *   sessionId?: string|null,
   *   getActiveTools: () => Map<string, {name:string, args?:any}>,
   *   onRequest?: (req:{reqId:string, method:string, kind:string, command:string, reason:string, timeout:number, toolCallId:string|null}) => void,
   *   onResolved?: (res:{reqId:string, method:string, kind:string, outcome:string, toolCallId:string|null, sessionId?:string}) => void,
   *   log?: (...args:any[]) => void,
   *   ttlMs?: number,
   *   dir?: string,
   *   now?: () => number,
   * }} opts
   */
  constructor({ token, sessionId = null, getActiveTools, onRequest, onResolved, log, ttlMs, dir, now } = {}) {
    if (typeof token !== "string" || !token) throw new TypeError("BridgeServer requires token");
    if (typeof getActiveTools !== "function") throw new TypeError("BridgeServer requires getActiveTools");
    this.token = token;
    this.sessionId = sessionId;
    this.getActiveTools = getActiveTools;
    this.onRequest = typeof onRequest === "function" ? onRequest : () => {};
    this.onResolved = typeof onResolved === "function" ? onResolved : () => {};
    this.log = typeof log === "function" ? log : () => {};
    this.now = typeof now === "function" ? now : () => Date.now();
    this.supported = os.platform() !== "win32";
    this.dir = dir ?? defaultBridgeDir();
    const rawTtl = ttlMs !== undefined ? ttlMs : process.env.PI_HUB_BRIDGE_TTL_MS;
    this.ttlMs = clampBridgeTtl(rawTtl) ?? BRIDGE_DEFAULT_TTL_MS;
    /** @type {string|null} */
    this.path = null;
    /** @type {Map<string, any>} reqId -> pending entry */
    this.pending = new Map();
    /** @type {Set<net.Socket>} */
    this.connections = new Set();
    /** toolCallId 集合：该调用对应的 confirm 已被用户答 `{confirmed:true}`（password 顺序约束）。 */
    this.confirmedToolCalls = new Set();
    /** toolCallId -> {confirm:boolean, password:boolean}：一个调用最多 1 confirm + 1 password。 */
    this.toolCallUsage = new Map();
    /** 同时最多 1 个 password pending。 */
    this.passwordPending = null;
    this.server = null;
    this.closed = false;
  }

  async listen() {
    if (!this.supported) {
      const err = new Error("bridge server is POSIX-only");
      err.code = BRIDGE_UNSUPPORTED;
      throw err;
    }
    if (this.closed) {
      const err = new Error("bridge server is closed");
      err.code = BRIDGE_CLOSED;
      throw err;
    }
    if (this.path) return this.path;
    // 硬顺序：先建好/校验 0700 目录，再 listen，最后 chmod 0600 socket。
    ensureBridgeDir(this.dir);
    pruneStaleSockets(this.dir, this.now());
    const sockPath = newBridgeSocketPath(this.dir);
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
        server.listen(sockPath);
      });
      fs.chmodSync(sockPath, 0o600);
    } catch (err) {
      if (server.listening) {
        try {
          server.close();
        } catch {
          // ignore
        }
      }
      try {
        fs.unlinkSync(sockPath);
      } catch {
        // 可能还没创建
      }
      this.server = null;
      throw err;
    }
    server.on("error", (err) => this.log("bridge server error", err?.code ?? "error"));
    this.path = sockPath;
    trackBridgeSocketPath(sockPath);
    return this.path;
  }

  /** 幂等关闭：pending 全回 error 帧并 end（插件 fail-closed）、关 server、unlink 自己的 socket。 */
  close() {
    if (this.closed) return;
    this.closed = true;
    const pendingSockets = new Set();
    for (const entry of [...this.pending.values()]) {
      pendingSockets.add(entry.socket);
      this.#resolvePending(entry, { error: "bridge server closed" }, "error");
    }
    for (const sock of [...this.connections]) {
      if (pendingSockets.has(sock)) continue;
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    this.connections.clear();
    if (this.server) {
      try {
        this.server.close();
      } catch {
        // ignore
      }
      this.server = null;
    }
    if (this.path) {
      untrackBridgeSocketPath(this.path);
      try {
        fs.unlinkSync(this.path);
      } catch {
        // 已删/不存在
      }
    }
  }

  /**
   * 服务端主动让一个挂起请求 fail-closed（如传输门拒收密码）：写 error 帧、删 pending、通知 onResolved。
   * 不把任何答案写回连接；未知 reqId 返回 false。
   * @param {string} reqId
   * @param {{error?:string, outcome?:string}} [opts]
   */
  fail(reqId, { error = "bridge request rejected", outcome = "error" } = {}) {
    const entry = this.pending.get(reqId);
    if (!entry) return false;
    this.#resolvePending(entry, { error }, outcome);
    return true;
  }

  /**
   * 回答一个挂起请求（首个答案胜出）。未知/已答/过期 reqId 抛 `code="unknown_bridge_request"`；
   * 回答形态不合法或与 pending kind 不匹配抛 `code="invalid_bridge_answer"`（statusCode 400）。
   * @param {string} reqId
   * @param {{confirmed?:boolean, password?:string, cancelled?:boolean}} payload
   */
  answer(reqId, payload = {}) {
    const entry = this.pending.get(reqId);
    if (!entry) {
      const err = new Error(`unknown or expired bridge request: ${reqId}`);
      err.code = BRIDGE_UNKNOWN_REQUEST_CODE;
      err.statusCode = 409;
      throw err;
    }
    const answer = normalizeBridgeAnswer(payload);
    if (answer.mode === "cancelled") {
      this.#resolvePending(entry, { error: "cancelled by user" }, "cancelled");
      return { ok: true };
    }
    if (answer.mode !== entry.kind) {
      const err = new Error(`bridge answer does not match request kind: ${entry.kind}`);
      err.code = BRIDGE_INVALID_ANSWER_CODE;
      err.statusCode = 400;
      throw err;
    }
    if (entry.method === "confirm") {
      const confirmed = answer.confirmed === true;
      if (confirmed && entry.toolCallId) this.confirmedToolCalls.add(entry.toolCallId);
      this.#resolvePending(entry, { result: { confirmed } }, confirmed ? "answered" : "declined");
      return { ok: true };
    }
    this.#resolvePending(entry, { result: { password: answer.password } }, "answered");
    return { ok: true };
  }

  #resolvePending(entry, answer, outcome) {
    if (this.pending.get(entry.reqId) === entry) this.pending.delete(entry.reqId);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (this.passwordPending === entry.reqId) this.passwordPending = null;
    const frame = { v: 1, type: BRIDGE_FRAME_RESPONSE, id: entry.requestId };
    if (answer && answer.error !== undefined) frame.error = answer.error;
    else frame.result = answer?.result ?? {};
    try {
      if (entry.socket && !entry.socket.destroyed) {
        entry.socket.write(`${JSON.stringify(frame)}\n`);
        entry.socket.end();
      }
    } catch {
      // 连接已断：仍按已结算处理
    }
    this.#notifyResolved(entry, outcome);
  }

  #dropPending(entry, outcome) {
    if (this.pending.get(entry.reqId) === entry) this.pending.delete(entry.reqId);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (this.passwordPending === entry.reqId) this.passwordPending = null;
    this.#notifyResolved(entry, outcome);
  }

  /** 只记元数据（绝不传 command/reason/answer/password 内容）。 */
  #notifyResolved(entry, outcome) {
    const info = {
      reqId: entry.reqId,
      method: entry.method,
      kind: entry.kind,
      outcome,
      toolCallId: entry.toolCallId,
    };
    if (this.sessionId) info.sessionId = this.sessionId;
    this.log(
      "bridge resolved",
      `session=${this.sessionId ?? "-"}`,
      `req=${entry.reqId}`,
      `method=${entry.method}`,
      `outcome=${outcome}`,
      `ms=${Math.max(0, this.now() - entry.startedAt)}`,
    );
    try {
      this.onResolved(info);
    } catch {
      // 回调异常不得影响 socket 结算
    }
  }

  #respondError(sock, id, message) {
    const frame = { v: 1, type: BRIDGE_FRAME_RESPONSE, id, error: message };
    try {
      sock.write(`${JSON.stringify(frame)}\n`);
      sock.end();
    } catch {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
  }

  #onConnection(sock) {
    this.connections.add(sock);
    // 按字节累积，直到整行完整再一次性解码：UTF-8 多字节序列不含 0x0A，跨 chunk 分片不会变 U+FFFD。
    let parts = [];
    let partBytes = 0;
    let handled = false;
    let idleTimer = setTimeout(() => sock.destroy(), BRIDGE_READ_IDLE_MS);
    idleTimer.unref?.();
    const clearIdle = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    sock.on("error", () => {});
    sock.on("close", () => {
      clearIdle();
      this.connections.delete(sock);
      this.#onPeerClose(sock);
    });
    sock.on("data", (chunk) => {
      if (this.closed) {
        clearIdle();
        sock.destroy();
        return;
      }
      // 单连接单帧：收到已处理帧后的额外数据 = 协议违例，直接销毁。
      if (handled) {
        clearIdle();
        sock.destroy();
        return;
      }
      const nl = chunk.indexOf(0x0a);
      if (nl < 0) {
        parts.push(chunk);
        partBytes += chunk.length;
        if (partBytes > BRIDGE_MAX_LINE_BYTES) {
          clearIdle();
          sock.destroy();
        }
        return;
      }
      const lineBytes = parts.length
        ? Buffer.concat([...parts, chunk.subarray(0, nl)])
        : chunk.subarray(0, nl);
      const rest = chunk.subarray(nl + 1);
      parts = [];
      partBytes = 0;
      clearIdle();
      handled = true;
      if (lineBytes.length > BRIDGE_MAX_LINE_BYTES) {
        sock.destroy();
        return;
      }
      const line = lineBytes.toString("utf8").replace(/\r$/, "");
      if (!line.trim()) {
        sock.destroy();
        return;
      }
      this.#handleFrame(sock, line);
      if (rest.length > 0 && rest.toString("utf8").trim()) sock.destroy();
    });
  }

  #onPeerClose(sock) {
    for (const entry of [...this.pending.values()]) {
      if (entry.socket !== sock) continue;
      this.#dropPending(entry, "peer_closed");
    }
  }

  #handleFrame(sock, line) {
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      sock.destroy();
      return;
    }
    if (!frame || typeof frame !== "object" || Array.isArray(frame)) {
      sock.destroy();
      return;
    }
    if (frame.type === "push") {
      this.#handlePush(sock, frame);
      return;
    }
    if (frame.type === "request") {
      this.#handleRequest(sock, frame);
      return;
    }
    sock.destroy();
  }

  #handlePush(sock, frame) {
    const event = typeof frame.event === "string" ? frame.event : "";
    if (!event) {
      sock.destroy();
      return;
    }
    if (event === "session") {
      const payload = frame.payload && typeof frame.payload === "object" ? frame.payload : null;
      if (!payload || payload.bridgeSession !== this.token) {
        sock.destroy();
        return;
      }
    }
    try {
      sock.write("{}\n");
      sock.end();
    } catch {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
  }

  #handleRequest(sock, frame) {
    const checked = validateBridgeRequest({
      frame,
      active: this.getActiveTools(),
      confirmedToolCalls: this.confirmedToolCalls,
      toolCallUsage: this.toolCallUsage,
      passwordPending: this.passwordPending,
    });
    if (checked.error) {
      this.#respondError(sock, checked.requestId ?? frame?.id, checked.error);
      return;
    }
    const { requestId, method, command, reason, toolCallId } = checked;
    const params = { command, reason };

    const reqId = randomUUID();
    const entry = {
      reqId,
      requestId,
      method,
      kind: method,
      command: params.command,
      reason: params.reason,
      toolCallId,
      socket: sock,
      startedAt: this.now(),
      timer: null,
    };
    this.pending.set(reqId, entry);
    if (method === "password") this.passwordPending = reqId;
    const timer = setTimeout(() => {
      if (this.pending.get(reqId) !== entry) return;
      this.#resolvePending(entry, { error: "bridge request expired" }, "timeout");
    }, this.ttlMs);
    timer.unref?.();
    entry.timer = timer;
    this.log(
      "bridge request",
      `session=${this.sessionId ?? "-"}`,
      `req=${reqId}`,
      `method=${method}`,
      `tool=${toolCallId}`,
    );
    try {
      this.onRequest({
        reqId,
        method,
        kind: method,
        command: params.command,
        reason: params.reason,
        timeout: this.ttlMs,
        toolCallId,
      });
    } catch {
      if (this.pending.get(reqId) === entry) {
        this.#resolvePending(entry, { error: "bridge request handler failed" }, "error");
      }
    }
  }
}
