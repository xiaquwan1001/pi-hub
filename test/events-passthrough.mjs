#!/usr/bin/env node
// 纯单测：只 import normalizeEvent，喂假 pi RPC 事件。不 spawn pi、不联网、不读磁盘。
import assert from "node:assert/strict";
import { normalizeEvent, USAGE_THROTTLE_MS, ENTRY_APPENDED_MAX_BYTES } from "../src/pi-session.mjs";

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

test("message_start(user) → user_message", () => {
  const out = normalizeEvent({ type: "message_start", message: { role: "user", content: [TEXT("hi")], timestamp: TS } });
  assert.deepEqual(out.emit, { type: "user_message", text: "hi", ts: TS_ISO });
});

test("message_start(assistant) → assistant_start", () => {
  const out = normalizeEvent({ type: "message_start", message: { role: "assistant", timestamp: TS } });
  assert.deepEqual(out.emit, { type: "assistant_start", ts: TS_ISO });
});

test("message_start(其他角色) → 不发事件", () => {
  assert.deepEqual(normalizeEvent({ type: "message_start", message: { role: "system" } }), { emit: null });
});

test("message_update text_delta → text_delta", () => {
  const out = normalizeEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "ab" } });
  assert.deepEqual(out.emit, { type: "text_delta", index: 1, delta: "ab" });
  assert.equal(out.usageEmit, undefined);
});

test("message_update thinking_delta → thinking_delta", () => {
  const out = normalizeEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "t" } });
  assert.deepEqual(out.emit, { type: "thinking_delta", index: 0, delta: "t" });
});

test("message_update text_end → text_end", () => {
  const out = normalizeEvent({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "full" } });
  assert.deepEqual(out.emit, { type: "text_end", index: 0, text: "full" });
});

test("message_update thinking_end → thinking_end", () => {
  const out = normalizeEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: "think" } });
  assert.deepEqual(out.emit, { type: "thinking_end", index: 0, text: "think" });
});

test("message_update toolcall_end → tool_call", () => {
  const out = normalizeEvent({
    type: "message_update",
    assistantMessageEvent: { type: "toolcall_end", toolCall: { id: "c1", name: "bash", args: { command: "ls" } } },
  });
  assert.deepEqual(out.emit, { type: "tool_call", id: "c1", name: "bash", args: { command: "ls" } });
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
  assert.deepEqual(out.emit, { type: "tool_start", id: "c1", name: "bash", args: { command: "ls" } });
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
  assert.deepEqual(out.emit, { type: "turn_end", usage: { totalTokens: 9 } });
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
  assert.deepEqual(normalizeEvent({ type: "nope" }), { emit: null });
  assert.deepEqual(normalizeEvent(null), { emit: null });
  assert.deepEqual(normalizeEvent({ type: "message_end" }), { emit: null });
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

test("entry_appended 小 entry 原样透传", () => {
  const entry = { type: "custom", id: "e1", data: { n: 1 } };
  const out = normalizeEvent({ type: "entry_appended", entry });
  assert.deepEqual(out.emit, { type: "entry_appended", entry });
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
  assert.deepEqual(out.emit, { type: "text_end", index: 0, text: "done" });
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

console.log(`\nEVENTS-PASSTHROUGH: pass=${pass} fail=${fail}`);
if (fail > 0) {
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
console.log("EVENTS-PASSTHROUGH: OK");
