import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";

/**
 * sudo-bridge-r1 Lane 1：pi 侧 `@pi-archimedes/core/bridge` 的 Client 端（hub 是 Unix socket server）。
 * 零依赖；不 spawn pi，便于纯单测。协议对齐 `core/src/bridge/channel.ts`：
 *   - push：收到后立刻 ack（`{}\n`）并 end；`session` push 校验 `payload.bridgeSession === token`。
 *   - request：仅 `confirm` / `password`；响应帧（v/type=response/id/result|error）只写回发起连接。
 *   - 绑定：当前会话必须**恰有 1 个**活跃 `sudo_exec` 工具调用且 command/reason 匹配请求 params；
 *     `password` 还需同 toolCallId 的 confirm 已答 `true`。
 * 安全红线：日志/onResolved/错误文案绝不包含 password 答案。
 */

/** 必须从子进程 env 无条件剥离的 bridge/子代理标记（env 卫生 P1-2）。 */
const BRIDGE_ENV_KEYS = [
  "PI_ARCHIMEDES_BRIDGE",
  "PI_ARCHIMEDES_BRIDGE_SOCKET",
  "PI_ARCHIMEDES_BRIDGE_SESSION",
  "PI_ARCHIMEDES_BRIDGE_SERVER_PID",
  "PI_SUBAGENT_SOCKET",
];
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_PARAM_BYTES = 8 * 1024;
const READ_IDLE_MS = 10_000;
const STALE_SOCKET_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TTL_MS = 120_000;
const MAX_TTL_MS = 300_000;
const BRIDGE_SUDO_METHODS = new Set(["confirm", "password"]);
// 契约错误码（Lane 2 已进 endpoints.json）：未知/已答、形态不符与传输门拒收。
const UNKNOWN_BRIDGE_REQUEST = "unknown_bridge_request";
const INVALID_BRIDGE_ANSWER = "invalid_bridge_answer";
const BRIDGE_UNSUPPORTED = "bridge_unsupported";
const BRIDGE_CLOSED = "bridge_closed";
const FRAME_RESPONSE = "response";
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

/** 返回新对象：删除 4 个 `PI_ARCHIMEDES_BRIDGE*` 与 `PI_SUBAGENT_SOCKET`，不改入参。 */
export function stripBridgeEnv(env) {
  const out = { ...(env ?? {}) };
  for (const key of BRIDGE_ENV_KEYS) delete out[key];
  return out;
}

/** 本会话的 4 个 bridge env（仅 active 时叠加到子进程 env）。 */
export function bridgeEnvFor({ socketPath, token, pid } = {}) {
  return {
    PI_ARCHIMEDES_BRIDGE: "1",
    PI_ARCHIMEDES_BRIDGE_SOCKET: String(socketPath),
    PI_ARCHIMEDES_BRIDGE_SESSION: String(token),
    PI_ARCHIMEDES_BRIDGE_SERVER_PID: String(pid ?? process.pid),
  };
}

/** 默认 bridge 目录：`$XDG_RUNTIME_DIR/pi-hub-bridge`，回退 `os.tmpdir()/pi-hub-bridge-<uid>`。 */
export function defaultBridgeDir(env = process.env) {
  const xdg = env?.XDG_RUNTIME_DIR;
  if (typeof xdg === "string" && xdg) return path.join(xdg, "pi-hub-bridge");
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return path.join(os.tmpdir(), `pi-hub-bridge-${uid}`);
}

function clampTtl(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  // 必须 < 插件 5 分钟（300000ms）超时，留余量。
  return Math.max(1, Math.min(Math.floor(n), MAX_TTL_MS - 1));
}

/** 目录必须是本人所有、真实目录、mode 恰好 0700；否则 fail-closed（不静默复用）。 */
function ensureBridgeDir(dir) {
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
function pruneStaleSockets(dir, nowMs, keepPath = null) {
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
    if (nowMs - st.mtimeMs <= STALE_SOCKET_MS) continue;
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
function trackSocketPath(sockPath) {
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
    this.ttlMs = clampTtl(rawTtl) ?? DEFAULT_TTL_MS;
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
    const sockPath = path.join(this.dir, `${randomBytes(8).toString("hex")}.sock`);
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
    trackSocketPath(sockPath);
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
      liveSocketPaths.delete(this.path);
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
      err.code = UNKNOWN_BRIDGE_REQUEST;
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
      err.code = INVALID_BRIDGE_ANSWER;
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
    const frame = { v: 1, type: FRAME_RESPONSE, id: entry.requestId };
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
    const frame = { v: 1, type: FRAME_RESPONSE, id, error: message };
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
    let idleTimer = setTimeout(() => sock.destroy(), READ_IDLE_MS);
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
        if (partBytes > MAX_LINE_BYTES) {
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
      if (lineBytes.length > MAX_LINE_BYTES) {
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
    const requestId = frame.id;
    const method = frame.method;
    if (typeof method !== "string" || !BRIDGE_SUDO_METHODS.has(method)) {
      this.#respondError(sock, requestId, `unsupported method: ${typeof method === "string" ? method : String(method)}`);
      return;
    }
    const params = frame.params && typeof frame.params === "object" && !Array.isArray(frame.params) ? frame.params : null;
    if (!params || typeof params.command !== "string" || typeof params.reason !== "string") {
      this.#respondError(sock, requestId, "invalid bridge request params");
      return;
    }
    const command = params.command.trim();
    const reason = params.reason.trim();
    if (!command) {
      this.#respondError(sock, requestId, "empty command is not allowed");
      return;
    }
    if (Buffer.byteLength(params.command, "utf8") > MAX_PARAM_BYTES || Buffer.byteLength(params.reason, "utf8") > MAX_PARAM_BYTES) {
      this.#respondError(sock, requestId, "bridge request params too large");
      return;
    }

    // 绑定校验（§3.3 + USER-DECISIONS codemode 放宽）：活跃工具里必须恰有 1 个匹配 command/reason 的
    // `sudo_exec`；其余活跃工具只允许是该 `sudo_exec` 的 `codemode` 父调用（父 id 是子 id 的前缀
    // `<caller>/<n>`，且 tool.name === "codemode"）。bash/subagent/其它任何工具存在即拒。
    const active = this.getActiveTools();
    if (!(active instanceof Map) || active.size === 0) {
      this.#respondError(sock, requestId, "no active sudo_exec tool call");
      return;
    }
    const entries = [...active.entries()];
    let matched = null;
    for (const [id, tool] of entries) {
      if (!tool || tool.name !== "sudo_exec") continue;
      const toolArgs = tool.args && typeof tool.args === "object" ? tool.args : {};
      const toolCommand = typeof toolArgs.command === "string" ? toolArgs.command.trim() : null;
      const toolReason = typeof toolArgs.reason === "string" ? toolArgs.reason.trim() : null;
      if (toolCommand !== command || toolReason !== reason) continue;
      if (matched) {
        this.#respondError(sock, requestId, "ambiguous active sudo_exec tool calls");
        return;
      }
      matched = { toolCallId: id };
    }
    if (!matched) {
      const hasSudo = entries.some(([, tool]) => tool?.name === "sudo_exec");
      this.#respondError(
        sock,
        requestId,
        hasSudo ? "bridge request does not match active sudo_exec tool call" : "active tool is not sudo_exec",
      );
      return;
    }
    const { toolCallId } = matched;
    for (const [id, tool] of entries) {
      if (id === toolCallId) continue;
      const isCodemodeParent = tool?.name === "codemode" && toolCallId.startsWith(`${id}/`);
      if (!isCodemodeParent) {
        this.#respondError(sock, requestId, "other active tool calls present");
        return;
      }
    }
    // 已结束工具的绑定状态清理（P2）：只保留仍在 activeTools 里的 toolCallId。
    for (const id of [...this.confirmedToolCalls]) if (!active.has(id)) this.confirmedToolCalls.delete(id);
    for (const id of [...this.toolCallUsage.keys()]) if (!active.has(id)) this.toolCallUsage.delete(id);

    const usage = this.toolCallUsage.get(toolCallId) ?? { confirm: false, password: false };
    if (method === "confirm") {
      if (usage.confirm) {
        this.#respondError(sock, requestId, "confirm already requested for this tool call");
        return;
      }
    } else {
      if (usage.password) {
        this.#respondError(sock, requestId, "password already requested for this tool call");
        return;
      }
      if (!this.confirmedToolCalls.has(toolCallId)) {
        this.#respondError(sock, requestId, "password requires a confirmed confirmation for this tool call");
        return;
      }
      if (this.passwordPending) {
        this.#respondError(sock, requestId, "another password request is already pending");
        return;
      }
    }
    usage[method] = true;
    this.toolCallUsage.set(toolCallId, usage);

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
