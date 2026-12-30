#!/usr/bin/env node
// 纯单测：只 import normalizeEvent，喂假 pi RPC 事件。不 spawn pi、不联网、不读磁盘。
import assert from "node:assert/strict";
import { normalizeEvent, noteUnknownEvent, unknownEventStats, uiRequestEvent, LiveSession, USAGE_THROTTLE_MS, ENTRY_APPENDED_MAX_BYTES } from "../src/pi-session.mjs";

let pass = 0;
let fail = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    pass++;
    console.log(`PASS ${name}`);
  } catch (err) {
    fail++;
    failures.push(`${name}: ${err.message}`);
    console.log(`FAIL ${name}\n     ${err.message}`);
  }
}

const TEXT = (t) => ({ type: "text", text: t });
// 注意 tsIso 对 falsy timestamp 会退回「现在」，所以假事件统一用非零时间戳。
const TS = 1_700_000_000_000;
const TS_ISO = new Date(TS).toISOString();

// ---------- 一、原有事件不回归（ready 由 LiveSession.start 直接 emit，不在此列） ----------
test("agent_start → status running + streaming", () => {
  const out = normalizeEvent({ type: "agent_start" });
  assert.deepEqual(out.emit, { type: "status", status: "running" });
  assert.equal(out.status, "running");
  assert.equal(out.streaming, true);
});

test("turn_start → status thinking", () => {
  const out = normalizeEvent({ type: "turn_start" });
  assert.deepEqual(out.emit, { type: "status", status: "thinking" });
  assert.equal(out.status, "thinking");
});

test("message_start(user) → 只推进 turnIndex、不发事件（对外 user_message 移到 message_end(user)）", () => {
  const out = normalizeEvent({ type: "message_start", message: { role: "user", content: [TEXT("hi")], timestamp: TS } });
  assert.deepEqual(out.emit, null);
  assert.equal(out.turnIndex, 1);
});

test("message_end(user) → user_message（正式发点；附件的 additive 形状同源）", () => {
  const out = normalizeEvent({ type: "message_end", message: { role: "user", content: [TEXT("hi")], timestamp: TS } });
  assert.deepEqual(out.emit, { type: "user_message", text: "hi", ts: TS_ISO });
});

test("message_start(assistant) → assistant_start", () => {
  const out = normalizeEvent({ type: "message_start", message: { role: "assistant", timestamp: TS } });
  assert.deepEqual(out.emit, { type: "assistant_start", ts: TS_ISO, turnIndex: 0, messageIndex: 1, blockIndex: null });
  assert.equal(out.messageIndex, 1);
});

test("message_start(其他角色) → 不发事件", () => {
  assert.deepEqual(normalizeEvent({ type: "message_start", message: { role: "system" } }), { emit: null });
});

test("message_update text_delta → text_delta", () => {
  const out = normalizeEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "ab" } });
  assert.deepEqual(out.emit, { type: "text_delta", index: 1, delta: "ab", turnIndex: 0, messageIndex: 0, blockIndex: 1 });
  assert.equal(out.usageEmit, undefined);
});

test("message_update thinking_delta → thinking_delta", () => {
  const out = normalizeEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "t" } });
  assert.deepEqual(out.emit, { type: "thinking_delta", index: 0, delta: "t", turnIndex: 0, messageIndex: 0, blockIndex: 0 });
});

test("message_update text_end → text_end", () => {
  const out = normalizeEvent({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "full" } });
  assert.deepEqual(out.emit, { type: "text_end", index: 0, text: "full", turnIndex: 0, messageIndex: 0, blockIndex: 0 });
});

test("message_update thinking_end → thinking_end", () => {
  const out = normalizeEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: "think" } });
  assert.deepEqual(out.emit, { type: "thinking_end", index: 0, text: "think", turnIndex: 0, messageIndex: 0, blockIndex: 0 });
});

test("message_update toolcall_end → tool_call", () => {
  const out = normalizeEvent({
    type: "message_update",
    assistantMessageEvent: { type: "toolcall_end", toolCall: { id: "c1", name: "bash", args: { command: "ls" } } },
  });
  assert.deepEqual(out.emit, { type: "tool_call", id: "c1", name: "bash", args: { command: "ls" }, turnIndex: 0, messageIndex: 0, blockIndex: null });
});

test("message_update error → error", () => {
  const out = normalizeEvent({ type: "message_update", assistantMessageEvent: { type: "error", error: { message: "boom" } } });
  assert.deepEqual(out.emit, { type: "error", message: "boom" });
});

test("message_end(assistant) → assistant_message", () => {
  const message = {
    role: "assistant",
    content: [TEXT("answer"), { type: "thinking", thinking: "why" }],
    timestamp: TS,
    stopReason: "stop",
    usage: { totalTokens: 5 },
    model: "m",
    provider: "p",
    durationMs: 12,
  };
  const out = normalizeEvent({ type: "message_end", message });
  assert.equal(out.emit.type, "assistant_message");
  assert.equal(out.emit.text, "answer");
  assert.equal(out.emit.thinking, "why");
  assert.equal(out.emit.stopReason, "stop");
  assert.equal(out.emit.model, "m");
  assert.equal(out.emit.provider, "p");
  assert.equal(out.emit.durationMs, 12);
  assert.deepEqual(out.emit.usage, { totalTokens: 5 });
});

test("tool_execution_start → tool_start", () => {
  const out = normalizeEvent({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "ls" } });
  assert.deepEqual(out.emit, { type: "tool_start", id: "c1", name: "bash", args: { command: "ls" }, turnIndex: 0, messageIndex: 0, blockIndex: null });
});

test("tool_execution_end → tool_end（预览截断 2000）", () => {
  const out = normalizeEvent({
    type: "tool_execution_end",
    toolCallId: "c1",
    toolName: "bash",
    isError: true,
    durationMs: 7,
    result: { content: [TEXT("x".repeat(3000))] },
  });
  assert.equal(out.emit.type, "tool_end");
  assert.equal(out.emit.id, "c1");
  assert.equal(out.emit.isError, true);
  assert.equal(out.emit.durationMs, 7);
  assert.equal(out.emit.preview.length, 2000);
});

test("turn_end → turn_end", () => {
  const out = normalizeEvent({ type: "turn_end", message: { usage: { totalTokens: 9 } } });
  assert.deepEqual(out.emit, { type: "turn_end", usage: { totalTokens: 9 }, durationMs: null });
});

test("turn_end 透传本轮 durationMs（网页「本轮速率」需要）", () => {
  const out = normalizeEvent({ type: "turn_end", message: { usage: { totalTokens: 9 }, durationMs: 2600 } });
  assert.equal(out.emit.durationMs, 2600);
  assert.deepEqual(out.emit.usage, { totalTokens: 9 });
});

test("agent_end → agent_end", () => {
  assert.deepEqual(normalizeEvent({ type: "agent_end", willRetry: true }).emit, { type: "agent_end", willRetry: true });
});

test("agent_settled → settled + idle 状态", () => {
  const out = normalizeEvent({ type: "agent_settled", aborted: true });
  assert.deepEqual(out.emit, { type: "settled", aborted: true, status: "idle" });
  assert.equal(out.status, "idle");
  assert.equal(out.streaming, false);
});

test("compaction_start → status compacting + compacting 状态", () => {
  const out = normalizeEvent({ type: "compaction_start", reason: "threshold" });
  assert.deepEqual(out.emit, { type: "status", status: "compacting", reason: "threshold" });
  assert.equal(out.compacting, true);
});

test("auto_retry_start → retry", () => {
  const out = normalizeEvent({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "529" });
  assert.deepEqual(out.emit, { type: "retry", attempt: 1, maxAttempts: 3, delayMs: 2000, error: "529" });
});

test("auto_retry_end → retry_end", () => {
  assert.deepEqual(normalizeEvent({ type: "auto_retry_end", success: false, finalError: "give up" }).emit, {
    type: "retry_end",
    success: false,
    error: "give up",
  });
});

test("session_info_changed → session_renamed", () => {
  assert.deepEqual(normalizeEvent({ type: "session_info_changed", name: "new" }).emit, { type: "session_renamed", name: "new" });
  assert.deepEqual(normalizeEvent({ type: "session_info_changed" }).emit, { type: "session_renamed", name: null });
});

test("queue_update → queue", () => {
  assert.deepEqual(normalizeEvent({ type: "queue_update", steering: ["a"], followUp: [] }).emit, {
    type: "queue",
    steering: ["a"],
    followUp: [],
  });
});

test("thinking_level_changed → thinking_level", () => {
  assert.deepEqual(normalizeEvent({ type: "thinking_level_changed", level: "high" }).emit, {
    type: "thinking_level",
    level: "high",
  });
});

test("未知/畸形事件不发事件", () => {
  // 未知 type 不静默丢弃：返回值里带 unknown，由 #route 计数 → /v1/health.unknownEvents。
  assert.deepEqual(normalizeEvent({ type: "nope" }), { emit: null, unknown: "nope" });
  assert.deepEqual(normalizeEvent(null), { emit: null });
  assert.deepEqual(normalizeEvent({ type: "message_end" }), { emit: null });
});

test("noteUnknownEvent：未知 type 累计（type 缺失也记）", () => {
  const before = unknownEventStats();
  noteUnknownEvent("nope");
  noteUnknownEvent(undefined);
  const after = unknownEventStats();
  assert.equal(after.total, before.total + 2);
  assert.equal(after.byType.nope, (before.byType.nope ?? 0) + 1);
  assert.equal(after.byType["(missing type)"], 1);
});

// ---------- 二、新增映射 ----------
test("tool_execution_update → tool_progress，partialResult 截断 2000", () => {
  const args = { command: "ls -la" };
  const out = normalizeEvent({
    type: "tool_execution_update",
    toolCallId: "call_abc",
    toolName: "bash",
    args,
    partialResult: { content: [TEXT("y".repeat(5000))], details: {} },
  });
  assert.equal(out.emit.type, "tool_progress");
  assert.equal(out.emit.id, "call_abc");
  assert.equal(out.emit.name, "bash");
  assert.deepEqual(out.emit.args, args);
  assert.equal(out.emit.preview.length, 2000);
  assert.equal(out.emit.preview, "y".repeat(2000));
});

test("tool_execution_update 短 partialResult 不截断", () => {
  const out = normalizeEvent({
    type: "tool_execution_update",
    toolCallId: "c1",
    toolName: "bash",
    args: {},
    partialResult: { content: [TEXT("partial output")] },
  });
  assert.equal(out.emit.preview, "partial output");
});

test("entry_appended 只透传安全摘要（不泄露 data/details/原始 entry）", () => {
  const entry = { type: "custom", id: "e1", data: { n: 1 } };
  const out = normalizeEvent({ type: "entry_appended", entry });
  assert.deepEqual(out.emit, { type: "entry_appended", entry: { type: "custom", id: "e1" } });
});

test("entry_appended 超 8192 字节降级为 {type,id,truncated:true}", () => {
  const big = { type: "custom", id: "e2", data: "z".repeat(ENTRY_APPENDED_MAX_BYTES + 100) };
  assert.ok(Buffer.byteLength(JSON.stringify(big), "utf8") > ENTRY_APPENDED_MAX_BYTES);
  const out = normalizeEvent({ type: "entry_appended", entry: big });
  assert.deepEqual(out.emit, { type: "entry_appended", entry: { type: "custom", id: "e2", truncated: true } });
});

test("extension_error → extension_error 三字段", () => {
  const out = normalizeEvent({
    type: "extension_error",
    extensionPath: "/path/to/extension.ts",
    event: "tool_call",
    error: "Error message",
  });
  assert.deepEqual(out.emit, {
    type: "extension_error",
    extensionPath: "/path/to/extension.ts",
    event: "tool_call",
    error: "Error message",
  });
});

test("compaction_end 扩展字段且保留 aborted/tokensBefore", () => {
  const out = normalizeEvent({
    type: "compaction_end",
    reason: "threshold",
    result: { firstKeptEntryId: "abc123", tokensBefore: 150000, estimatedTokensAfter: 32000 },
    aborted: false,
    willRetry: true,
    errorMessage: null,
  });
  assert.equal(out.compacting, false);
  assert.equal(out.emit.type, "compaction_end");
  assert.equal(out.emit.aborted, false);
  assert.equal(out.emit.tokensBefore, 150000);
  assert.equal(out.emit.estimatedTokensAfter, 32000);
  assert.equal(out.emit.firstKeptEntryId, "abc123");
  assert.equal(out.emit.willRetry, true);
  assert.equal(out.emit.errorMessage, null);
});

test("compaction_end 失败态带 errorMessage，result 缺省降级 null", () => {
  const out = normalizeEvent({ type: "compaction_end", aborted: false, willRetry: false, errorMessage: "context overflow" });
  assert.equal(out.emit.tokensBefore, null);
  assert.equal(out.emit.estimatedTokensAfter, null);
  assert.equal(out.emit.firstKeptEntryId, null);
  assert.equal(out.emit.errorMessage, "context overflow");
});

test("summarization_retry 三事件归一为同一事件名 + phase", () => {
  const scheduled = normalizeEvent({
    type: "summarization_retry_scheduled",
    attempt: 1,
    maxAttempts: 3,
    delayMs: 2000,
    errorMessage: "terminated",
  });
  assert.deepEqual(scheduled.emit, {
    type: "summarization_retry",
    phase: "scheduled",
    attempt: 1,
    maxAttempts: 3,
    delayMs: 2000,
    error: "terminated",
    source: null,
    reason: null,
  });

  const start = normalizeEvent({ type: "summarization_retry_attempt_start", source: "compaction", reason: "threshold" });
  assert.deepEqual(start.emit, {
    type: "summarization_retry",
    phase: "attempt_start",
    attempt: null,
    maxAttempts: null,
    delayMs: null,
    error: null,
    source: "compaction",
    reason: "threshold",
  });

  const finished = normalizeEvent({ type: "summarization_retry_finished" });
  assert.equal(finished.emit.type, "summarization_retry");
  assert.equal(finished.emit.phase, "finished");
});

// ---------- 三、usage 节流 ----------
const usageAt = (n) => ({ input: n, totalTokens: n });

test("usage：首个 message_update 立即发", () => {
  const out = normalizeEvent({ type: "message_update", usage: usageAt(1), assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "a" } });
  assert.deepEqual(out.usageEmit, { type: "usage", usage: usageAt(1) });
  assert.ok(typeof out.usageAt === "number");
});

test("usage：500ms 内连发 3 个 delta 只出 1 次", () => {
  let lastUsageAt = null;
  let emitted = 0;
  const now = 1_000_000;
  for (let i = 0; i < 3; i++) {
    const out = normalizeEvent(
      { type: "message_update", usage: usageAt(i), assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "d" } },
      { lastUsageAt, now: now + i * 10 },
    );
    if (out.usageEmit) {
      emitted++;
      assert.equal(out.usageEmit.type, "usage");
      assert.deepEqual(out.usageEmit.usage, usageAt(i));
      lastUsageAt = out.usageAt;
    }
  }
  assert.equal(emitted, 1, "连发 3 个 delta 应只出 1 次 usage");
});

test("usage：超过 500ms 后再次发出", () => {
  const first = normalizeEvent({ type: "message_update", usage: usageAt(1), assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "a" } }, { lastUsageAt: null, now: 1000 });
  const throttled = normalizeEvent({ type: "message_update", usage: usageAt(2), assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "b" } }, { lastUsageAt: first.usageAt, now: 1000 + USAGE_THROTTLE_MS - 1 });
  assert.equal(throttled.usageEmit, undefined);
  const allowed = normalizeEvent({ type: "message_update", usage: usageAt(3), assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "c" } }, { lastUsageAt: first.usageAt, now: 1000 + USAGE_THROTTLE_MS });
  assert.deepEqual(allowed.usageEmit, { type: "usage", usage: usageAt(3) });
});

test("usage：text_end 强制发最后一次（无视节流）", () => {
  const out = normalizeEvent(
    { type: "message_update", usage: usageAt(42), assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "done" } },
    { lastUsageAt: 1000, now: 1010 },
  );
  assert.deepEqual(out.emit, { type: "text_end", index: 0, text: "done", turnIndex: 0, messageIndex: 0, blockIndex: 0 });
  assert.deepEqual(out.usageEmit, { type: "usage", usage: usageAt(42) });
  assert.equal(out.usageAt, 1010);
});

test("usage：message_end 强制发最后一次（无视节流）", () => {
  const out = normalizeEvent(
    { type: "message_end", message: { role: "assistant", content: [TEXT("done")], usage: usageAt(99) } },
    { lastUsageAt: 1000, now: 1010 },
  );
  assert.equal(out.emit.type, "assistant_message");
  assert.deepEqual(out.usageEmit, { type: "usage", usage: usageAt(99) });
});

test("usage：无 usage 的 delta 不产生 usage 事件", () => {
  const out = normalizeEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" } }, { lastUsageAt: null, now: 5 });
  assert.equal(out.usageEmit, undefined);
  assert.equal(out.usageAt, undefined);
});

// ---------- 四、纯函数性 ----------
test("normalizeEvent 不改传入事件（纯函数）", () => {
  const ev = { type: "entry_appended", entry: { type: "custom", id: "e1" } };
  const snapshot = JSON.stringify(ev);
  normalizeEvent(ev);
  assert.equal(JSON.stringify(ev), snapshot);
});

// ---------- 五、扩展 UI 子协议（P1） ----------
test("uiRequestEvent：confirm 是对话框，带 ttl = timeout+5s，字段齐全", () => {
  const out = uiRequestEvent({ type: "extension_ui_request", id: "u1", method: "confirm", title: "允许危险命令?", message: "rm -rf", timeout: 10000 });
  assert.equal(out.dialog, true);
  assert.equal(out.ttlMs, 15000);
  assert.equal(out.event.type, "ui_request");
  assert.equal(out.event.uiId, "u1");
  assert.equal(out.event.method, "confirm");
  assert.equal(out.event.title, "允许危险命令?");
  assert.equal(out.event.message, "rm -rf");
  assert.equal(out.event.timeout, 10000);
});

test("uiRequestEvent：select 的 options 原样转发，非数组降级 null", () => {
  const ok = uiRequestEvent({ id: "u2", method: "select", options: ["Allow", "Block"] });
  assert.deepEqual(ok.event.options, ["Allow", "Block"]);
  const bad = uiRequestEvent({ id: "u3", method: "select", options: "nope" });
  assert.equal(bad.event.options, null);
});

test("uiRequestEvent：无 timeout 时用默认 TTL（15min）", () => {
  const out = uiRequestEvent({ id: "u4", method: "input", placeholder: "type..." });
  assert.equal(out.dialog, true);
  assert.equal(out.ttlMs, 15 * 60 * 1000);
  assert.equal(out.event.placeholder, "type...");
  assert.equal(out.event.timeout, null);
});

test("uiRequestEvent：notify 是 fire-and-forget，不算对话框、无 TTL", () => {
  const out = uiRequestEvent({ id: "u5", method: "notify", message: "构建完成", level: "info" });
  assert.equal(out.dialog, false);
  assert.equal(out.ttlMs, 0);
  assert.equal(out.event.type, "ui_notify");
  assert.equal(out.event.method, "notify");
  assert.equal(out.event.message, "构建完成");
  assert.equal(out.event.level, "info");
});

test("uiRequestEvent：不是对话框的方法都不进 pending（含 setStatus/setWidget）", () => {
  for (const method of ["setStatus", "setWidget", "setTitle", "set_editor_text", "notify"]) {
    assert.equal(uiRequestEvent({ id: "x", method }).dialog, false, method);
  }
});

test("uiRequestEvent：editor 的 prefill 原样透传（漏了会清空用户原文）", () => {
  const out = uiRequestEvent({ id: "u7", method: "editor", title: "编辑", prefill: "第一行\n第二行" });
  assert.equal(out.dialog, true);
  assert.equal(out.event.prefill, "第一行\n第二行");
  const noPrefill = uiRequestEvent({ id: "u8", method: "editor" });
  assert.equal(noPrefill.event.prefill, null);
});

test("uiRequestEvent：editor 也是对话框", () => {
  const out = uiRequestEvent({ id: "u6", method: "editor", title: "编辑", timeout: 1000 });
  assert.equal(out.dialog, true);
  assert.equal(out.ttlMs, 6000);
});

test("uiRequestEvent：masked/sensitive additive（协议 1.22.0）缺省 false，传 true 原样透传", () => {
  const plain = uiRequestEvent({ id: "u-m0", method: "input", placeholder: "pw?" });
  assert.equal(plain.event.masked, false);
  assert.equal(plain.event.sensitive, false);
  const flags = uiRequestEvent({ id: "u-m1", method: "input", masked: true, sensitive: true });
  assert.equal(flags.event.masked, true);
  assert.equal(flags.event.sensitive, true);
  // 非布尔真值不冒充掩码（避免 "false"/1 这类上游脏值被当 true）
  const weird = uiRequestEvent({ id: "u-m2", method: "input", masked: "true", sensitive: 1 });
  assert.equal(weird.event.masked, false);
  assert.equal(weird.event.sensitive, false);
  // 事件负载只带标志，绝不带答案字段
  for (const key of ["value", "password", "secret"]) assert.equal(key in flags.event, false, key);
});

// ---------- 六、answerUi 真的把 extension_ui_response 写进子进程 ----------
test("answerUi：未知 id 抛 409 unknown_ui_request", () => {
  const session = new LiveSession({ id: "s", cwd: "/tmp" });
  session.child = { pid: 1, stdin: { writable: true, destroyed: false, write() {} } };
  assert.throws(() => session.answerUi("nope", { confirmed: true }), (err) => err.statusCode === 409 && err.code === "unknown_ui_request");
});

test("answerUi：confirmed 写入 extension_ui_response 并从 pending 删除", () => {
  const session = new LiveSession({ id: "s", cwd: "/tmp" });
  let written = "";
  session.child = { pid: 1, stdin: { writable: true, destroyed: false, write: (chunk) => { written += chunk; } } };
  session.uiPending.set("u9", { method: "confirm", at: Date.now(), timer: setTimeout(() => {}, 1e6) });
  session.answerUi("u9", { confirmed: true });
  const rec = JSON.parse(written.trim());
  assert.deepEqual(rec, { type: "extension_ui_response", id: "u9", confirmed: true });
  assert.equal(session.uiPending.has("u9"), false);
  assert.throws(() => session.answerUi("u9", { confirmed: true }), (err) => err.code === "unknown_ui_request");
});

test("answerUi：cancelled 优先，且不会同时带 value", () => {
  const session = new LiveSession({ id: "s", cwd: "/tmp" });
  let written = "";
  session.child = { pid: 1, stdin: { writable: true, destroyed: false, write: (chunk) => { written += chunk; } } };
  session.uiPending.set("u10", { method: "input", at: Date.now(), timer: setTimeout(() => {}, 1e6) });
  session.answerUi("u10", { cancelled: true, value: "ignored" });
  assert.deepEqual(JSON.parse(written.trim()), { type: "extension_ui_response", id: "u10", cancelled: true });
});

test("#write：stdin 已不可写（子进程早退/ spawn 失败）时只抛 503，不写死管道", () => {
  const session = new LiveSession({ id: "s", cwd: "/tmp" });
  let attempted = false;
  session.child = {
    pid: 1,
    stdin: {
      writable: false,
      destroyed: true,
      write() {
        attempted = true;
      },
    },
  };
  session.uiPending.set("u11", { method: "input", at: Date.now(), timer: setTimeout(() => {}, 1e6) });
  assert.throws(
    () => session.answerUi("u11", { cancelled: true }),
    (err) => err.statusCode === 503 && err.code === "pi_stdin_closed",
  );
  assert.equal(attempted, false, "不可写时不该真的去写");
});

// ---------- 六点五、stdout 字节流跨 chunk 解码（中文不被撕成 U+FFFD） ----------
test("onStdout：多字节 UTF-8 字符跨 chunk 边界仍完整解码（不产生方块问号 U+FFFD）", () => {
  const session = new LiveSession({ id: "s", cwd: "/tmp" });
  const events = [];
  session.emit = (ev) => events.push(ev);
  const delta = "phosh 进程 `1`，divert `0`，hold=中文";
  const rec = {
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta },
  };
  const buf = Buffer.from(JSON.stringify(rec) + "\n", "utf8");
  // 阴控：在中文逗号（3 字节）中间切一刀，旧写法逐 chunk toString 必坏。
  const commaAt = buf.indexOf(Buffer.from("，", "utf8"));
  assert.ok(commaAt > 0 && buf[commaAt] >= 0xc2, "样本应含多字节中文逗号");
  const legacy = buf.subarray(0, commaAt + 1).toString("utf8") + buf.subarray(commaAt + 1).toString("utf8");
  assert.ok(legacy.includes("\uFFFD"), "阴控：旧逐 chunk toString 拼接在此分片下必含 U+FFFD");
  // 正控：多段分片（同一行跨多个 chunk，边界都落在多字节字符中间）
  const cut1 = commaAt + 1;
  const cut2 = buf.indexOf(Buffer.from("中", "utf8")) + 2;
  session.onStdout(buf.subarray(0, cut1));
  session.onStdout(buf.subarray(cut1, cut2));
  session.onStdout(buf.subarray(cut2));
  const deltaEv = events.find((e) => e.type === "text_delta");
  assert.ok(deltaEv, "应解出 text_delta 事件");
  assert.equal(deltaEv.delta, delta);
  assert.equal(deltaEv.delta.includes("\uFFFD"), false);
  // 字符串 chunk 仍兼容（既有单测喂字符串）
  const session2 = new LiveSession({ id: "s2", cwd: "/tmp" });
  const events2 = [];
  session2.emit = (ev) => events2.push(ev);
  session2.onStdout(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "中文" } }) + "\n");
  assert.equal(events2.find((e) => e.type === "text_delta")?.delta, "中文");
});

// ---------- 七、重连补工具状态 ----------
test("activeToolEvents：只有仍在跑的工具，带 replay 与 elapsedMs", () => {
  const session = new LiveSession({ id: "s", cwd: "/tmp" });
  session.activeTools.set("t1", { name: "bash", args: { command: "sleep 30" }, startedAt: Date.now() - 5000, preview: "started\n" });
  session.activeTools.set("t2", { name: "read", args: { path: "/x" }, startedAt: Date.now() - 1000, preview: null });
  const events = session.activeToolEvents();
  assert.equal(events.length, 3, "t1 两条（start+progress）、t2 一条（start）");
  assert.deepEqual(Object.keys(events[0]).sort(), ["args", "elapsedMs", "id", "name", "replay", "type"]);
  assert.equal(events[0].type, "tool_start");
  assert.equal(events[0].replay, true);
  assert.ok(events[0].elapsedMs >= 4000, `elapsedMs=${events[0].elapsedMs}`);
  assert.equal(events[1].type, "tool_progress");
  assert.equal(events[1].preview, "started\n");
  assert.ok(events.every((e) => e.seq === undefined), "补状态帧不许带 seq");
});

test("activeToolEvents：空表返回空数组", () => {
  assert.deepEqual(new LiveSession({ id: "s", cwd: "/tmp" }).activeToolEvents(), []);
});

// ---------- 八、顺序三元组（mobile-r15 #3）：(turnIndex, messageIndex, blockIndex) ----------
// 网页靠这三个字段把「思考/正文/工具卡」按数据结构排，而不是按到达顺序塞固定槽位。
test("turn_start 不推进 turnIndex（pi 每个循环都发，一轮多条的 key 才能与历史同口径）", () => {
  const out = normalizeEvent({ type: "turn_start" }, { turnIndex: 2, messageIndex: 5 });
  assert.equal(out.turnIndex, undefined);
  assert.equal(out.emit.status, "thinking");
});

test("message_start(user) → 推进 turnIndex（一条 user 一轮，与历史/attach 同口径；user_message 在 message_end 发）", () => {
  const out = normalizeEvent(
    { type: "message_start", message: { role: "user", content: [TEXT("hi")], timestamp: TS } },
    { turnIndex: 2, messageIndex: 5 },
  );
  assert.equal(out.turnIndex, 3);
  assert.deepEqual(out.emit, null);
  const end = normalizeEvent({ type: "message_end", message: { role: "user", content: [TEXT("hi")], timestamp: TS } }, { turnIndex: 3, messageIndex: 5 });
  assert.deepEqual(end.emit, { type: "user_message", text: "hi", ts: TS_ISO });
});

test("带工具的一轮：多次 turn_start 不推进 turnIndex，同轮多条 assistant 共享一个 turnIndex（与历史一致）", () => {
  let turnIndex = 0;
  let messageIndex = 0;
  const apply = (ev) => {
    const out = normalizeEvent(ev, { turnIndex, messageIndex });
    if (out.turnIndex != null) turnIndex = out.turnIndex;
    if (out.messageIndex != null) messageIndex = out.messageIndex;
    return out;
  };
  // pi 的顺序：turn_start → user message_start → assistant_start → (工具) → turn_start → assistant_start
  assert.equal(apply({ type: "turn_start" }).turnIndex, undefined);
  assert.equal(apply({ type: "message_start", message: { role: "user", content: [TEXT("问题")] } }).turnIndex, 1);
  const a1 = apply({ type: "message_start", message: { role: "assistant", timestamp: TS } });
  assert.deepEqual([a1.emit.turnIndex, a1.emit.messageIndex], [1, 1]);
  assert.equal(apply({ type: "turn_start" }).turnIndex, undefined);
  const a2 = apply({ type: "message_start", message: { role: "assistant", timestamp: TS } });
  assert.deepEqual([a2.emit.turnIndex, a2.emit.messageIndex], [1, 2]);
});

test("message_start(assistant) 带 turnIndex/messageIndex（blockIndex=null：整条 message）", () => {
  const out = normalizeEvent(
    { type: "message_start", message: { role: "assistant", timestamp: TS } },
    { turnIndex: 3, messageIndex: 5 },
  );
  assert.equal(out.emit.turnIndex, 3);
  assert.equal(out.emit.messageIndex, 6);
  assert.equal(out.emit.blockIndex, null);
  assert.equal(out.messageIndex, 6, "调用方据此推进消息计数");
});

test("text_delta/thinking_delta/tool_call 都带 messageIndex + blockIndex(=contentIndex)", () => {
  const ctx = { turnIndex: 4, messageIndex: 6 };
  const text = normalizeEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 2, delta: "x" } }, ctx);
  assert.deepEqual([text.emit.messageIndex, text.emit.blockIndex, text.emit.turnIndex], [6, 2, 4]);
  const think = normalizeEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "t" } }, ctx);
  assert.deepEqual([think.emit.messageIndex, think.emit.blockIndex], [6, 0]);
  const call = normalizeEvent(
    { type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex: 1, toolCall: { id: "c9", name: "bash", args: {} } } },
    ctx,
  );
  assert.deepEqual([call.emit.messageIndex, call.emit.blockIndex, call.emit.turnIndex], [6, 1, 4]);
});

test("tool_start/tool_end 按 toolCallId 反查声明它的块位置（不靠到达顺序）", () => {
  const toolBlocks = new Map([["c1", { turnIndex: 3, messageIndex: 7, blockIndex: 1 }]]);
  const ctx = { turnIndex: 3, messageIndex: 8, toolBlocks };
  const start = normalizeEvent({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: {} }, ctx);
  assert.deepEqual([start.emit.turnIndex, start.emit.messageIndex, start.emit.blockIndex], [3, 7, 1]);
  const end = normalizeEvent({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: { content: [] } }, ctx);
  assert.deepEqual([end.emit.turnIndex, end.emit.messageIndex, end.emit.blockIndex], [3, 7, 1]);
});

test("message_end 用同一投影函数返回保序 blocks（history 与实时同源）", () => {
  const out = normalizeEvent(
    {
      type: "message_end",
      message: {
        role: "assistant",
        timestamp: TS,
        content: [{ type: "thinking", thinking: "想" }, { type: "toolCall", id: "c1", name: "bash", arguments: {} }, TEXT("答")],
      },
    },
    { turnIndex: 2, messageIndex: 3 },
  );
  assert.deepEqual(out.blocks.map((b) => [b.type, b.index]), [["thinking", 0], ["toolCall", 1], ["text", 2]]);
  assert.equal(out.emit.blockIndex, null);
  assert.equal(out.emit.messageIndex, 3);
});

console.log(`\nEVENTS-PASSTHROUGH: pass=${pass} fail=${fail}`);
if (fail > 0) {
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
console.log("EVENTS-PASSTHROUGH: OK");
