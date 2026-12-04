import { spawn } from "node:child_process";
import { PI_BIN } from "./config.mjs";
import { piArgs } from "./pi-args.mjs";
import { claim, peek, release } from "./session-lock.mjs";

const RING_MAX = 2000;
const CMD_TIMEOUT_MS = 30000;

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
    this.sessionFile = opts.sessionFile ?? null;
    this.lockDir = null;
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
    this.child = null;
    this.stdoutBuf = "";
    /** @type {string[]} */
    this.stderrTail = [];
    this.closed = false;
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
    const result = claim(sessionFile, { writerPid: this.child?.pid, source: "pi-hub" });
    if (!result.ok) {
      const err = new Error(
        `cannot own session ${this.id}: ${result.reason}${result.owner ? ` (pid ${result.owner.pid})` : ""}`,
      );
      err.statusCode = 409;
      err.code = "session_locked";
      throw err;
    }
    this.lockDir = result.dir;
  }

  async start() {
    this.#precheckLock();
    const args = piArgs({ sessionId: this.id, name: this.name, model: this.model });
    this.log("spawn", PI_BIN, args.join(" "), "cwd=", this.cwd);
    this.child = spawn(PI_BIN, args, {
      cwd: this.cwd,
      env: { ...process.env, PI_HUB: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child.on("error", (err) => {
      this.emit({ type: "error", message: `spawn failed: ${err.message}` });
      this.#shutdown("spawn_error");
    });
    this.child.on("exit", (code, signal) => {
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
    this.child.stdout.on("data", (chunk) => this.#onStdout(chunk));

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
    try {
      if (this.sessionFile) this.#claimLock(this.sessionFile);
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
    this.emit({ type: "ready", session: this.snapshot() });
    return this;
  }

  #onStdout(chunk) {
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
      // --no-extensions 下不应出现；防御性回绝，避免确认框把会话挂住。
      this.#write({ type: "extension_ui_response", id: rec.id, cancelled: true });
      return;
    }
    this.#normalize(rec);
  }

  #normalize(ev) {
    switch (ev.type) {
      case "agent_start":
        this.state.status = "running";
        this.state.isStreaming = true;
        return this.emit({ type: "status", status: "running" });
      case "turn_start":
        this.state.status = "thinking";
        return this.emit({ type: "status", status: "thinking" });
      case "message_start": {
        const m = ev.message;
        if (m?.role === "user") {
          const text = extractText(m);
          return this.emit({ type: "user_message", text, ts: tsIso(m) });
        }
        if (m?.role === "assistant") return this.emit({ type: "assistant_start", ts: tsIso(m) });
        return;
      }
      case "message_update": {
        const e = ev.assistantMessageEvent;
        if (!e) return;
        if (e.type === "text_delta") return this.emit({ type: "text_delta", index: e.contentIndex, delta: e.delta });
        if (e.type === "thinking_delta") return this.emit({ type: "thinking_delta", index: e.contentIndex, delta: e.delta });
        if (e.type === "text_end") return this.emit({ type: "text_end", index: e.contentIndex, text: e.content });
        if (e.type === "thinking_end") return this.emit({ type: "thinking_end", index: e.contentIndex, text: e.content });
        if (e.type === "toolcall_end" && e.toolCall) {
          return this.emit({ type: "tool_call", id: e.toolCall.id, name: e.toolCall.name, args: e.toolCall.args });
        }
        if (e.type === "error") return this.emit({ type: "error", message: e.error?.message ?? String(e.error ?? e.reason ?? "stream error") });
        return;
      }
      case "message_end": {
        const m = ev.message;
        if (!m) return;
        if (m.role === "assistant") {
          return this.emit({
            type: "assistant_message",
            text: extractText(m),
            thinking: extractThinking(m),
            ts: tsIso(m),
            stopReason: m.stopReason,
            usage: m.usage ?? null,
            model: m.model ?? null,
            provider: m.provider ?? null,
            durationMs: m.durationMs ?? null,
          });
        }
        return;
      }
      case "tool_execution_start":
        return this.emit({ type: "tool_start", id: ev.toolCallId, name: ev.toolName, args: ev.args });
      case "tool_execution_end":
        return this.emit({ type: "tool_end", id: ev.toolCallId, name: ev.toolName, isError: Boolean(ev.isError), durationMs: ev.durationMs, preview: previewText(ev.result) });
      case "turn_end":
        return this.emit({ type: "turn_end", usage: ev.message?.usage ?? null });
      case "agent_end":
        return this.emit({ type: "agent_end", willRetry: Boolean(ev.willRetry) });
      case "agent_settled":
        this.state.status = "idle";
        this.state.isStreaming = false;
        return this.emit({ type: "settled", aborted: Boolean(ev.aborted), status: "idle" });
      case "compaction_start":
        this.state.isCompacting = true;
        return this.emit({ type: "status", status: "compacting", reason: ev.reason });
      case "compaction_end":
        this.state.isCompacting = false;
        return this.emit({ type: "compaction_end", aborted: Boolean(ev.aborted), tokensBefore: ev.result?.tokensBefore ?? null });
      case "auto_retry_start":
        return this.emit({ type: "retry", attempt: ev.attempt, maxAttempts: ev.maxAttempts, delayMs: ev.delayMs, error: ev.errorMessage });
      case "auto_retry_end":
        return this.emit({ type: "retry_end", success: Boolean(ev.success), error: ev.finalError ?? null });
      case "session_info_changed":
        this.name = ev.name ?? null;
        this.state.sessionName = this.name;
        return this.emit({ type: "session_renamed", name: this.name });
      case "queue_update":
        return this.emit({ type: "queue", steering: ev.steering ?? [], followUp: ev.followUp ?? [] });
      case "thinking_level_changed":
        return this.emit({ type: "thinking_level", level: ev.level });
      default:
        return;
    }
  }

  #write(rec) {
    if (!this.child || this.closed) throw new Error("session closed");
    this.child.stdin.write(`${JSON.stringify(rec)}\n`);
  }

  /** 发命令并等对应 response。 */
  command(type, payload = {}, { timeoutMs = CMD_TIMEOUT_MS } = {}) {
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

  touch() {
    this.lastActivity = Date.now();
  }

  snapshot() {
    return {
      id: this.id,
      cwd: this.cwd,
      name: this.name,
      model: this.state.model,
      status: this.state.status,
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
    if (this.lockDir) {
      release(this.lockDir);
      this.lockDir = null;
    }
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
      this.child?.kill("SIGTERM");
      setTimeout(() => {
        try {
          this.child?.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 3000).unref();
    } catch {
      // ignore
    }
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`session closed: ${reason}`));
    }
    this.pending.clear();
    release(this.lockDir);
    this.lockDir = null;
    this.emit({ type: "closed", reason });
    this.onClose?.(reason);
  }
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