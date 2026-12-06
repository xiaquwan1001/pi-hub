import { spawn } from "node:child_process";
import { PI_BIN } from "./config.mjs";
import { piArgs } from "./pi-args.mjs";
import { killChildTree, piSpawnSpec } from "./pi-spawn.mjs";
import { claim, peek, release } from "./session-lock.mjs";
import { PREVIEW_MAX, readFilePreview } from "./sessions-index.mjs";

const RING_MAX = 2000;
/** 需要用户回答的扩展 UI 方法；其余按 fire-and-forget 处理。 */
const UI_DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);
/** 扩展没给 timeout 时，pending 表保留多久（超时后回答判 409）。 */
const UI_PENDING_TTL_MS = 15 * 60 * 1000;
const CMD_TIMEOUT_MS = 30000;
/**
 * 只读命令：不碰会话文件，**不需要**持锁。
 * 其余命令一律「写前确保持锁」（见 `#ensureLock`）—— 手机端轮询状态/历史不应该因为桌面开着会话而 409。
 */
const READ_ONLY_COMMANDS = new Set([
  "get_state",
  "get_messages",
  "get_session_stats",
  "get_entries",
  "get_available_thinking_levels",
  "export_html",
]);
/** message_update 顶层 usage 的最小发送间隔。 */
export const USAGE_THROTTLE_MS = 500;
/** entry_appended 的 entry 序列化上限，超过则降级为 {type,id,truncated:true}。 */
export const ENTRY_APPENDED_MAX_BYTES = 8192;

/**
 * 未知 pi 事件计数（进程级）。
 * pi 升级改名/新增事件时，hub 的 switch 会落到 default 分支：不静默丢弃，计数后由
 * Registry 聚合到 `/v1/health.unknownEvents` —— 漂移的第一眼证据。
 * 进程级（而不是按会话）是因为会话会被回收，而「这个 hub 见过多少不认识的事件」不该被回收掉。
 */
const unknownEvents = { total: 0, byType: new Map() };

/** 记一条不认识的事件类型（type 可能缺失，统一记成 "(missing type)"）。 */
export function noteUnknownEvent(type) {
  unknownEvents.total += 1;
  const key = typeof type === "string" && type ? type : "(missing type)";
  unknownEvents.byType.set(key, (unknownEvents.byType.get(key) ?? 0) + 1);
}

/** 只读快照：`total` 进 /v1/health，`byType` 供日志/排查。 */
export function unknownEventStats() {
  return { total: unknownEvents.total, byType: Object.fromEntries(unknownEvents.byType) };
}

/** 把一个 pi RPC 子进程包装成「一写」会话：命令相关 + 事件规整 + 环形缓冲。 */
export class LiveSession {
  /**
   * @param {{id:string, cwd:string, name?:string|null, model?:string|null, sessionFile?:string|null, log?:(...a:any[])=>void}} opts
   */
  constructor(opts) {
    this.id = opts.id;
    this.cwd = opts.cwd;
    this.name = opts.name ?? null;
    this.model = opts.model ?? null;
    /**
     * 会话首条用户消息（截断 `PREVIEW_MAX`）。会话列表里「未命名会话」的标题来源：
     * 没落盘 / 刚落盘还没写用户消息的 live 行拿不到文件里的 `preview`，只能靠这里。
     */
    this.firstUserText = null;
    this.sessionFile = opts.sessionFile ?? null;
    this.lockDir = null;
    /** 锁对应的会话文件（回合结束让锁后还留着，下次写前按它重抢）。 */
    this.lockSessionFile = opts.sessionFile ?? null;
    this.log = opts.log ?? (() => {});
    this.startedAt = Date.now();
    this.lastActivity = Date.now();
    this.seq = 0;
    /** @type {any[]} */
    this.ring = [];
    /** @type {Set<(ev:any)=>void>} */
    this.subscribers = new Set();
    this.pending = new Map();
    this.cmdSeq = 0;
    /** 扩展 UI 对话框请求：uiId -> {method, at, timer}。回答后删除，超时后判 409。 */
    this.uiPending = new Map();
    /** 正在执行的工具：toolCallId -> {name, args, startedAt, preview}。用于重连补状态。 */
    this.activeTools = new Map();
    this.child = null;
    /** 子进程是否已经退出（exit/error 已到）：关闭时不再按 pid 发信号，避免 Windows pid 复用误杀。 */
    this.childExited = false;
    this.stdoutBuf = "";
    /** @type {string[]} */
    this.stderrTail = [];
    this.closed = false;
    /** 上次发出 usage 的时间戳，null 表示本回复内还没发过（节流状态挂在实例上）。 */
    this.lastUsageAt = null;
    /** readiness 是否已完成（get_state 返回）。 */
    this.ready = false;
    /** @type {Promise<boolean>|null} */
    this.readiness = null;
    this.state = { status: "starting", isStreaming: false, isCompacting: false, sessionFile: null, sessionName: this.name, model: null, messageCount: 0 };
    this.onClose = null;
  }

  /** 复用已有会话前的只读冲突检查（能在桌面 TUI 正开着时提前 409，而不是写坏文件）。 */
  #precheckLock() {
    if (!this.sessionFile) return;
    const probe = peek(this.sessionFile);
    if (probe.state === "live") {
      const err = new Error(
        `session ${this.id} is open in another pi process (${probe.reason}); close it there or use /clone`,
      );
      err.statusCode = 409;
      err.code = "session_locked";
      throw err;
    }
    if (probe.state === "unknown") this.log("session lock unknown, proceeding:", probe.reason);
  }

  #claimLock(sessionFile) {
    // idleYield：声明「回合结束就会让锁」——桌面扩展看到这个标记就知道对方不会一直占着（只是这一轮在写）。
    const result = claim(sessionFile, { writerPid: this.child?.pid, source: "pi-hub", idleYield: true });
    if (!result.ok) {
      const err = new Error(
        `cannot own session ${this.id}: ${result.reason}${result.owner ? ` (pid ${result.owner.pid})` : ""}`,
      );
      err.statusCode = 409;
      err.code = "session_locked";
      throw err;
    }
    this.lockDir = result.dir;
    this.lockSessionFile = sessionFile;
  }

  /**
   * 让出锁（回合结束 / 停机）。hub 的会话是常驻的（手机随时可能接着聊），但**空闲时不该占着**会话：
   * 否则桌面 TUI 一打开就看到「正被 pi-hub 使用（在线但空闲）」，用户只能 fork 或只读跟随。
   * 让出之后 hub 仍持有这个已启动的 pi 子进程，下一次写会话（prompt/steer/改模型…）会重新认领。
   */
  #releaseLock() {
    if (!this.lockDir) return;
    const dir = this.lockDir;
    this.lockDir = null;
    try {
      release(dir);
    } catch {
      /* 锁目录已经坏了也不该阻塞关会话 */
    }
  }

  /** 写会话前确保自己是持锁者：锁不在手上就重抢，抢不到抛 409（另一个活进程在写）。 */
  #ensureLock() {
    if (this.lockDir) return;
    const file = this.sessionFile ?? this.lockSessionFile;
    if (!file) return;
    this.#claimLock(file);
  }

  async start() {
    this.#precheckLock();
    const args = piArgs({ sessionId: this.id, name: this.name, model: this.model });
    // Windows 上 pi 是 npm 的 pi.cmd（spawn 不能直接执行 .cmd），交给 pi-spawn 决定走不走 cmd.exe。
    const spec = piSpawnSpec(PI_BIN, args);
    this.log("spawn", spec.file, [...spec.args].join(" "), "cwd=", this.cwd);
    this.child = spawn(spec.file, spec.args, {
      ...spec.options,
      cwd: this.cwd,
      // hub 自己就是进程外的锁管理者（#claimLock）：子进程若也加载 host 的 session-lock 扩展，
      // 它会在 session_start 先认领会话锁，hub 再认领就得到 conflict（默认加载全部扩展后实测）。
      // `PI_SESSION_LOCK=off` 是**社区插件自己的开关**（`pi-session-lock` 扩展读它），不是 hub 对它的依赖：
      // 没装插件时这个变量没人看，hub 的 claim/peek 照走内置实现，行为不变。
      env: { ...process.env, PI_HUB: "1", PI_SESSION_LOCK: "off" },
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child.on("error", (err) => {
      this.childExited = true;
      this.emit({ type: "error", message: `spawn failed: ${err.message}` });
      this.#shutdown("spawn_error");
    });
    this.child.on("exit", (code, signal) => {
      this.childExited = true;
      this.log("exit", this.id, code, signal);
      this.#shutdown(`exit:${code ?? signal}`);
    });
    this.child.stderr.on("data", (buf) => {
      for (const raw of buf.toString().split("\n")) {
        const line = raw.trim();
        if (!line) continue;
        this.stderrTail.push(line);
        if (this.stderrTail.length > 20) this.stderrTail.shift();
        this.log("pi.stderr", line.slice(0, 400));
      }
    });
    this.child.stdout.on("data", (chunk) => this.onStdout(chunk));
    // 子进程早退后往 stdin 写会 EPIPE：没有 error 监听时那是未捕获异常，会把 hub 一起带走。
    // 真正的「只回 5xx」由 #write 的 writable 检查负责，这里只负责不让事件逃出去。
    this.child.stdin.on("error", (err) => this.log("pi.stdin error", this.id, err.message));

    // 续会话时文件路径已经知道，先把锁抢下来（spawn→get_state 的窗口里 pi 会写元数据）。
    if (this.sessionFile) this.#claimLock(this.sessionFile);

    let state = null;
    try {
      state = await this.command("get_state");
    } catch (err) {
      const detail = this.stderrTail.slice(-3).join(" | ");
      this.#shutdown("start_failed");
      const failure = new Error(`pi failed to start: ${err.message}${detail ? ` — ${detail}` : ""}`);
      failure.statusCode = 400;
      throw failure;
    }
    this.sessionFile = state.sessionFile ?? this.sessionFile;
    // 续会话：pi 不会重放首条用户消息，从会话文件头部补一份（列表标题用，只读不写）。
    this.adoptFirstUserText();
    try {
      if (this.sessionFile && !this.lockDir) this.#claimLock(this.sessionFile);
    } catch (err) {
      this.#shutdown("lock_conflict");
      throw err;
    }
    this.state = {
      ...this.state,
      status: "idle",
      sessionFile: state.sessionFile ?? null,
      sessionName: state.sessionName ?? this.name,
      model: state.model ?? null,
      messageCount: state.messageCount ?? 0,
      isStreaming: Boolean(state.isStreaming),
    };
    this.name = this.state.sessionName;
    this.ready = true;
    this.emit({ type: "ready", session: this.snapshot() });
    return this;
  }

  /**
   * 吃一段 stdout（按行拆 JSON + 交给 #route）。
   * 公开只为可测：单测用假 child 直接喂 RPC 行（test/lock-per-turn.mjs），不必真的 spawn pi。
   */
  onStdout(chunk) {
    this.stdoutBuf += chunk.toString("utf8");
    let idx;
    while ((idx = this.stdoutBuf.indexOf("\n")) >= 0) {
      const line = this.stdoutBuf.slice(0, idx).replace(/\r$/, "");
      this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        this.log("bad json line", line.slice(0, 200));
        continue;
      }
      this.#route(rec);
    }
    if (this.stdoutBuf.length > 8 * 1024 * 1024) {
      this.stdoutBuf = "";
      this.emit({ type: "error", message: "stdout buffer overflow, dropped" });
    }
  }

  #route(rec) {
    this.touch();
    if (rec.type === "response") {
      const key = rec.id;
      const waiter = key ? this.pending.get(key) : null;
      if (!waiter) return;
      this.pending.delete(key);
      clearTimeout(waiter.timer);
      if (rec.success === false) {
        const err = new Error(rec.error ?? `${rec.command} failed`);
        err.command = rec.command;
        waiter.reject(err);
      } else {
        waiter.resolve(rec.data ?? null);
      }
      return;
    }
    if (rec.type === "extension_ui_request") {
      this.#handleUiRequest(rec);
      return;
    }
    const out = normalizeEvent(rec, { lastUsageAt: this.lastUsageAt, now: Date.now() });
    if (out.unknown) noteUnknownEvent(out.unknown);
    if (out.status !== undefined) this.state.status = out.status;
    if (out.streaming !== undefined) this.state.isStreaming = out.streaming;
    if (out.compacting !== undefined) this.state.isCompacting = out.compacting;
    if (out.emit) {
      // normalizeEvent 是纯函数，改名这类实例副作用只能在这里落地。
      if (out.emit.type === "session_renamed") {
        this.name = out.emit.name ?? null;
        this.state.sessionName = this.name;
      }
      // 回合结束（agent_settled = pi 不会再自动干活）⇒ 立即让锁：空闲的 hub 不该占着会话。
      if (out.emit.type === "settled") this.#releaseLock();
      this.#trackTools(out.emit);
      this.emit(out.emit);
    }
    if (out.usageAt != null) this.lastUsageAt = out.usageAt;
    if (out.usageEmit) this.emit(out.usageEmit);
  }

  /**
   * 扩展 UI 子协议：对话框（select/confirm/input/editor）转发给客户端并等回答；
   * 其余（notify/setStatus/setWidget/...）是 fire-and-forget，只当事件转发。
   * 不再一律回 cancelled —— 那会让带确认的扩展在手机上等于「全部默认拒绝」。
   */
  #handleUiRequest(rec) {
    const { event, dialog, ttlMs } = uiRequestEvent(rec);
    if (!dialog) {
      this.emit(event);
      return;
    }
    const timer = setTimeout(() => {
      this.uiPending.delete(rec.id);
      this.log("ui request expired", rec.id, rec.method);
    }, ttlMs);
    timer.unref?.();
    this.uiPending.set(rec.id, { method: rec.method, at: Date.now(), timer });
    this.emit(event);
  }

  /** 客户端回答一个 ui_request。返回 true；未知/过期 id 抛 409 语义的错误。 */
  answerUi(uiId, payload = {}) {
    const entry = this.uiPending.get(uiId);
    if (!entry) {
      const err = new Error(`unknown or expired ui request: ${uiId}`);
      err.statusCode = 409;
      err.code = "unknown_ui_request";
      throw err;
    }
    clearTimeout(entry.timer);
    this.uiPending.delete(uiId);
    /** @type {Record<string, unknown>} */
    const res = { type: "extension_ui_response", id: uiId };
    if (payload.cancelled === true) res.cancelled = true;
    else {
      if (payload.value !== undefined) res.value = payload.value;
      if (payload.confirmed !== undefined) res.confirmed = Boolean(payload.confirmed);
    }
    this.#write(res);
    return true;
  }

  #trackTools(ev) {
    if (ev.type === "tool_start") {
      this.activeTools.set(ev.id, { name: ev.name, args: ev.args ?? null, startedAt: Date.now(), preview: null });
      return;
    }
    if (ev.type === "tool_progress") {
      const tool = this.activeTools.get(ev.id);
      if (tool) tool.preview = ev.preview ?? null;
      return;
    }
    if (ev.type === "tool_end") this.activeTools.delete(ev.id);
  }

  /**
   * 重连补状态：仍在跑的工具 → 合成 tool_start / tool_progress（带 replay:true、elapsedMs）。
   * 这些帧**不进环形缓冲、不占 seq**，只发给新订阅者，避免污染 since 回放。
   */
  activeToolEvents() {
    const out = [];
    for (const [id, tool] of this.activeTools) {
      const elapsedMs = Date.now() - tool.startedAt;
      out.push({ type: "tool_start", id, name: tool.name, args: tool.args, replay: true, elapsedMs });
      if (tool.preview) out.push({ type: "tool_progress", id, name: tool.name, args: tool.args, preview: tool.preview, replay: true, elapsedMs });
    }
    return out;
  }

  #write(rec) {
    if (!this.child || this.closed) throw new Error("session closed");
    const stdin = this.child.stdin;
    // spawn 失败（ENOENT / 坏 PI_HUB_PI_BIN）或子进程早退时 stdin 已不可写：
    // 裸 write 只会得到 EPIPE，而 stdin 上没有 error 监听就是未捕获异常 ⇒ 带走整个 hub。
    // 这里改成「只让这一次请求失败」，由上层回 5xx。
    if (!stdin || stdin.destroyed || !stdin.writable) {
      const err = new Error(`pi stdin is not writable (${this.id})`);
      err.statusCode = 503;
      err.code = "pi_stdin_closed";
      throw err;
    }
    try {
      stdin.write(`${JSON.stringify(rec)}\n`);
    } catch (error) {
      const err = new Error(`pi stdin write failed (${this.id}): ${error.message}`);
      err.statusCode = 503;
      err.code = "pi_stdin_closed";
      throw err;
    }
  }

  /** 发命令并等对应 response（写会话的命令先确保持锁，抢不到抛 409 session_locked）。 */
  command(type, payload = {}, { timeoutMs = CMD_TIMEOUT_MS } = {}) {
    if (!READ_ONLY_COMMANDS.has(type)) this.#ensureLock();
    const id = `c${++this.cmdSeq}`;
    this.#write({ id, type, ...payload });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout waiting for ${type}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
  }

  send(type, payload = {}) {
    this.#write({ type, ...payload });
  }

  /**
   * 记录首条用户消息文本（prompt / follow-up 的入参文本）。
   * 只认第一条：会话列表的标题是「这个会话第一句话在说什么」，后续消息不覆盖。
   * @param {string} text
   * @returns {boolean} 是否真的写入了（空文本 / 已有首条 → false）
   */
  noteUserText(text) {
    if (this.firstUserText) return false;
    const trimmed = typeof text === "string" ? text.trim() : "";
    if (!trimmed) return false;
    this.firstUserText = trimmed.slice(0, PREVIEW_MAX);
    return true;
  }

  /**
   * 续会话时从会话文件补 `firstUserText`（首条用户消息）。只读头部，不 spawn、不写文件。
   * @returns {boolean} 是否真的写入了（已有首条 / 不知道文件 / 文件里还没有用户消息 → false）
   */
  adoptFirstUserText() {
    if (this.firstUserText || !this.sessionFile) return false;
    const preview = readFilePreview(this.sessionFile);
    if (!preview) return false;
    this.firstUserText = preview;
    return true;
  }

  touch() {
    this.lastActivity = Date.now();
  }

  snapshot() {
    return {
      id: this.id,
      cwd: this.cwd,
      name: this.name,
      // 列表标题的实时来源（未落盘/刚建会话拿不到文件 preview 时用）。
      firstUserText: this.firstUserText,
      model: this.state.model,
      status: this.state.status,
      ready: this.ready,
      isStreaming: this.state.isStreaming,
      isCompacting: this.state.isCompacting,
      sessionFile: this.state.sessionFile,
      pid: this.child?.pid ?? null,
      startedAt: new Date(this.startedAt).toISOString(),
      lastActivity: new Date(this.lastActivity).toISOString(),
    };
  }

  emit(event) {
    const ev = { seq: ++this.seq, ...event };
    this.ring.push(ev);
    if (this.ring.length > RING_MAX) this.ring.splice(0, this.ring.length - RING_MAX);
    for (const sub of this.subscribers) {
      try {
        sub(ev);
      } catch (err) {
        this.log("subscriber error", err.message);
      }
    }
    return ev;
  }

  /** @param {(ev:any)=>void} fn @param {number} [since] @returns {()=>void} */
  subscribe(fn, since = 0) {
    for (const ev of this.ring) if (ev.seq > since) fn(ev);
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  /** fork/clone 后把进程改挂到新会话（保留同一子进程与事件流）。 */
  rekey({ id, sessionFile, name, cwd, model }) {
    const oldId = this.id;
    this.#releaseLock();
    this.id = id;
    this.sessionFile = sessionFile ?? this.sessionFile;
    this.name = name ?? this.name;
    this.cwd = cwd ?? this.cwd;
    this.state.sessionFile = this.sessionFile;
    this.state.sessionName = this.name;
    if (model) this.state.model = model;
    if (this.sessionFile) this.#claimLock(this.sessionFile);
    return oldId;
  }

  stop(reason = "stop") {
    this.#shutdown(reason);
  }

  #shutdown(reason) {
    if (this.closed) return;
    this.closed = true;
    this.state.status = "closed";
    try {
      // 子进程已经自己退了就不要再按 pid 发信号（Windows 上 pid 复用会误杀无关进程）。
      if (!this.childExited && this.child) {
        killChildTree(this.child);
        setTimeout(() => {
          killChildTree(this.child, { force: true });
        }, 3000).unref();
      }
    } catch {
      // ignore
    }
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`session closed: ${reason}`));
    }
    this.pending.clear();
    for (const [, entry] of this.uiPending) clearTimeout(entry.timer);
    this.uiPending.clear();
    this.activeTools.clear();
    this.#releaseLock();
    this.emit({ type: "closed", reason });
    this.onClose?.(reason);
  }
}

/**
 * 把一条 pi RPC 事件规整成 hub 事件 + 状态增量。纯函数：不碰 session 实例，
 * 所以 usage 节流状态由调用方以参数传入（`ctx.lastUsageAt`），发出决定回传（`usageAt`）。
 *
 * @param {any} ev pi RPC 事件记录（`type` 为事件名）
 * @param {{lastUsageAt?: number|null, now?: number}} [ctx] usage 节流上下文
 * @returns {{emit: object|null, status?: string, streaming?: boolean, compacting?: boolean,
 *            usageEmit?: object|null, usageAt?: number|null}}
 *   `emit` 是主事件（null = 不对外发）；`status`/`streaming`/`compacting` 是状态增量；
 *   `usageEmit`/`usageAt` 是需要额外发出的 usage 事件与更新后的节流时间戳。
 */
export function normalizeEvent(ev, ctx = {}) {
  if (!ev || typeof ev !== "object") return { emit: null };
  switch (ev.type) {
    case "agent_start":
      return { emit: { type: "status", status: "running" }, status: "running", streaming: true };
    case "turn_start":
      return { emit: { type: "status", status: "thinking" }, status: "thinking" };
    case "message_start": {
      const m = ev.message;
      if (m?.role === "user") return { emit: { type: "user_message", text: extractText(m), ts: tsIso(m) } };
      if (m?.role === "assistant") return { emit: { type: "assistant_start", ts: tsIso(m) } };
      return { emit: null };
    }
    case "message_update":
      return normalizeMessageUpdate(ev, ctx);
    case "message_end": {
      const m = ev.message;
      if (!m) return { emit: null };
      if (m.role !== "assistant") return { emit: null };
      const emit = {
        type: "assistant_message",
        text: extractText(m),
        thinking: extractThinking(m),
        ts: tsIso(m),
        stopReason: m.stopReason,
        usage: m.usage ?? null,
        model: m.model ?? null,
        provider: m.provider ?? null,
        durationMs: m.durationMs ?? null,
      };
      // message_end 强制发最后一次 usage，不受节流影响。
      return { emit, ...usageUpdate(m.usage, ctx, true) };
    }
    case "tool_execution_start":
      return { emit: { type: "tool_start", id: ev.toolCallId, name: ev.toolName, args: ev.args } };
    case "tool_execution_update":
      return {
        emit: { type: "tool_progress", id: ev.toolCallId, name: ev.toolName, args: ev.args, preview: previewText(ev.partialResult) },
      };
    case "tool_execution_end":
      return {
        emit: {
          type: "tool_end",
          id: ev.toolCallId,
          name: ev.toolName,
          isError: Boolean(ev.isError),
          durationMs: ev.durationMs,
          preview: previewText(ev.result),
        },
      };
    case "turn_end":
      return { emit: { type: "turn_end", usage: ev.message?.usage ?? null } };
    case "agent_end":
      return { emit: { type: "agent_end", willRetry: Boolean(ev.willRetry) } };
    case "agent_settled":
      return { emit: { type: "settled", aborted: Boolean(ev.aborted), status: "idle" }, status: "idle", streaming: false };
    case "compaction_start":
      return { emit: { type: "status", status: "compacting", reason: ev.reason }, compacting: true };
    case "compaction_end":
      return {
        emit: {
          type: "compaction_end",
          aborted: Boolean(ev.aborted),
          tokensBefore: ev.result?.tokensBefore ?? null,
          estimatedTokensAfter: ev.result?.estimatedTokensAfter ?? null,
          firstKeptEntryId: ev.result?.firstKeptEntryId ?? null,
          willRetry: Boolean(ev.willRetry),
          errorMessage: ev.errorMessage ?? null,
        },
        compacting: false,
      };
    case "auto_retry_start":
      return {
        emit: { type: "retry", attempt: ev.attempt, maxAttempts: ev.maxAttempts, delayMs: ev.delayMs, error: ev.errorMessage },
      };
    case "auto_retry_end":
      return { emit: { type: "retry_end", success: Boolean(ev.success), error: ev.finalError ?? null } };
    case "summarization_retry_scheduled":
      return { emit: summarizeRetry("scheduled", ev) };
    case "summarization_retry_attempt_start":
      return { emit: summarizeRetry("attempt_start", ev) };
    case "summarization_retry_finished":
      return { emit: summarizeRetry("finished", ev) };
    case "entry_appended":
      return { emit: { type: "entry_appended", entry: entryForWire(ev.entry) } };
    case "extension_error":
      return {
        emit: { type: "extension_error", extensionPath: ev.extensionPath ?? null, event: ev.event ?? null, error: ev.error ?? null },
      };
    case "session_info_changed":
      return { emit: { type: "session_renamed", name: ev.name ?? null } };
    case "queue_update":
      return { emit: { type: "queue", steering: ev.steering ?? [], followUp: ev.followUp ?? [] } };
    case "thinking_level_changed":
      return { emit: { type: "thinking_level", level: ev.level } };
    default:
      // 不认识的事件类型：不静默丢弃，交回调用方计数（→ /v1/health.unknownEvents）。
      return { emit: null, unknown: ev.type ?? "(missing type)" };
  }
}

/**
 * 扩展 UI 请求 → hub 事件（纯函数，便于单测）。
 * 对话框方法（select/confirm/input/editor）要用户回答；其余是 fire-and-forget 通知。
 * @returns {{event:object, dialog:boolean, ttlMs:number}}
 */
export function uiRequestEvent(rec) {
  const dialog = UI_DIALOG_METHODS.has(rec.method);
  if (!dialog) {
    return {
      dialog: false,
      ttlMs: 0,
      event: {
        type: "ui_notify",
        uiId: rec.id,
        method: rec.method ?? null,
        // 按 pi 的真实字段名透传（notify→notifyType、setStatus→statusKey/statusText、
        // setWidget→widgetKey/widgetLines、setTitle→title、set_editor_text→text）
        title: rec.title ?? null,
        message: rec.message ?? null,
        level: rec.level ?? rec.notifyType ?? null,
        notifyType: rec.notifyType ?? null,
        statusKey: rec.statusKey ?? null,
        statusText: rec.statusText ?? null,
        widgetKey: rec.widgetKey ?? null,
        widgetLines: Array.isArray(rec.widgetLines) ? rec.widgetLines : null,
        widgetPlacement: rec.widgetPlacement ?? null,
        text: rec.text ?? null,
      },
    };
  }
  const ttlMs = Number.isFinite(rec.timeout) && rec.timeout > 0 ? rec.timeout + 5000 : UI_PENDING_TTL_MS;
  return {
    dialog: true,
    ttlMs,
    event: {
      type: "ui_request",
      uiId: rec.id,
      method: rec.method,
      title: rec.title ?? null,
      message: rec.message ?? null,
      options: Array.isArray(rec.options) ? rec.options : null,
      placeholder: rec.placeholder ?? null,
      // editor 的预填文本（漏了它手机会把原文本清空）
      prefill: typeof rec.prefill === "string" ? rec.prefill : null,
      timeout: Number.isFinite(rec.timeout) ? rec.timeout : null,
    },
  };
}

/** message_update：内容块增量 + 顶层 usage（500ms 节流，text_end 强制发最后一次）。 */
function normalizeMessageUpdate(ev, ctx) {
  const e = ev.assistantMessageEvent;
  let emit = null;
  if (e) {
    if (e.type === "text_delta") emit = { type: "text_delta", index: e.contentIndex, delta: e.delta };
    else if (e.type === "thinking_delta") emit = { type: "thinking_delta", index: e.contentIndex, delta: e.delta };
    else if (e.type === "text_end") emit = { type: "text_end", index: e.contentIndex, text: e.content };
    else if (e.type === "thinking_end") emit = { type: "thinking_end", index: e.contentIndex, text: e.content };
    else if (e.type === "toolcall_end" && e.toolCall) {
      emit = { type: "tool_call", id: e.toolCall.id, name: e.toolCall.name, args: e.toolCall.args };
    } else if (e.type === "error") {
      emit = { type: "error", message: e.error?.message ?? String(e.error ?? e.reason ?? "stream error") };
    }
  }
  const force = e?.type === "text_end";
  return { emit, ...usageUpdate(ev.usage, ctx, force) };
}

/** 节流决定：`force` 或距上次发出已 ≥ USAGE_THROTTLE_MS 才发。 */
function usageUpdate(usage, { lastUsageAt = null, now = Date.now() } = {}, force = false) {
  if (!usage) return {};
  if (!force && lastUsageAt != null && now - lastUsageAt < USAGE_THROTTLE_MS) return {};
  return { usageEmit: { type: "usage", usage }, usageAt: now };
}

function summarizeRetry(phase, ev) {
  return {
    type: "summarization_retry",
    phase,
    attempt: ev.attempt ?? null,
    maxAttempts: ev.maxAttempts ?? null,
    delayMs: ev.delayMs ?? null,
    error: ev.errorMessage ?? null,
    source: ev.source ?? null,
    reason: ev.reason ?? null,
  };
}

/** entry_appended：序列化超 8 KB 时只保留 {type,id,truncated:true}，避免 SSE 被大 entry 撑爆。 */
function entryForWire(entry) {
  if (!entry || typeof entry !== "object") return entry ?? null;
  let size;
  try {
    size = Buffer.byteLength(JSON.stringify(entry), "utf8");
  } catch {
    return { type: entry.type ?? null, id: entry.id ?? null, truncated: true };
  }
  if (size <= ENTRY_APPENDED_MAX_BYTES) return entry;
  return { type: entry.type ?? null, id: entry.id ?? null, truncated: true };
}

function extractText(m) {
  if (typeof m.content === "string") return m.content;
  return (m.content ?? [])
    .filter((b) => b?.type === "text")
    .map((b) => b.text)
    .join("\n");
}

function extractThinking(m) {
  if (!Array.isArray(m.content)) return "";
  return m.content
    .filter((b) => b?.type === "thinking")
    .map((b) => b.thinking)
    .join("\n");
}

function previewText(result) {
  const blocks = result?.content ?? [];
  const text = blocks
    .filter((b) => b?.type === "text")
    .map((b) => b.text)
    .join("\n");
  return text.slice(0, 2000);
}

function tsIso(m) {
  return m?.timestamp ? new Date(m.timestamp).toISOString() : new Date().toISOString();
}