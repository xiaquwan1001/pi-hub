// 索引口径（turnIndex/messageIndex/blockIndex/index）与事件子集过滤；含坏字段/未知事件与阴性控制。
import assert from "node:assert/strict";
import test from "node:test";

import { countersFromEntries, createIndexTracker } from "../src/relay-events.mjs";

function collect(tracker, events) {
	const out = [];
	for (const event of events) {
		const payload = tracker.handle(event);
		if (payload) out.push(payload);
	}
	return out;
}

test("多轮 user/assistant/block/tool 事件序列：索引严格同 normalizeEvent 口径", () => {
	const tracker = createIndexTracker();
	const user1 = { role: "user", content: "q1", timestamp: 1 };
	const assistant1 = { role: "assistant", content: [] };
	const user2 = { role: "user", content: "q2", timestamp: 2 };
	const assistant2 = { role: "assistant", content: [] };

	assert.deepEqual(tracker.state(), { turnIndex: 0, messageIndex: 0, toolBlocks: [] });

	// turn 1：user message_start 推进 turnIndex=1（不发 user_message）
	assert.equal(tracker.handle({ type: "message_start", message: user1 }), null);
	assert.equal(tracker.state().turnIndex, 1);
	assert.equal(tracker.state().messageIndex, 0, "user 不推进 messageIndex");

	// 同一条 user message 重复 deliver 只推进一次
	assert.equal(tracker.handle({ type: "message_start", message: user1 }), null);
	assert.equal(tracker.state().turnIndex, 1, "同一条 user 消息不得重复推进");

	// assistant message_start 先 +messageIndex 再发 assistant_start
	assert.deepEqual(tracker.handle({ type: "message_start", message: assistant1 }), {
		type: "assistant_start",
		turnIndex: 1,
		messageIndex: 1,
		blockIndex: null,
	});
	assert.equal(tracker.state().messageIndex, 1);

	const events = [];
	const push = (ev) => {
		const out = tracker.handle(ev);
		if (out) events.push(out);
	};

	// 内容块：thinking(0) / text(1) / toolCall(2)
	push({ type: "message_update", message: assistant1, assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "th" } });
	push({ type: "message_update", message: assistant1, assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "ink" } });
	push({ type: "message_update", message: assistant1, assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: "think" } });
	push({ type: "message_update", message: assistant1, assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "hel" } });
	push({ type: "message_update", message: assistant1, assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "lo" } });
	push({
		type: "message_update",
		message: assistant1,
		assistantMessageEvent: { type: "toolcall_end", contentIndex: 2, toolCall: { id: "call-1", name: "bash", arguments: { cmd: "ls" } } },
	});
	push({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { cmd: "ls" } });
	push({
		type: "tool_execution_end",
		toolCallId: "call-1",
		toolName: "bash",
		result: { content: [{ type: "text", text: "ok" }] },
		isError: false,
		durationMs: 12,
	});
	push({ type: "message_update", message: assistant1, assistantMessageEvent: { type: "text_end", contentIndex: 1, content: "hello" } });
	push({ type: "message_end", message: assistant1 });
	push({ type: "turn_end", message: { usage: { input: 1, output: 2 }, durationMs: 42 } });

	assert.deepEqual(
		events.map((e) => e.type),
		["thinking_delta", "thinking_delta", "thinking_end", "text_delta", "text_delta", "tool_start", "tool_end", "text_end", "turn_end"],
	);
	assert.deepEqual(events[0], { type: "thinking_delta", index: 0, delta: "th", turnIndex: 1, messageIndex: 1, blockIndex: 0 });
	assert.deepEqual(events[2], { type: "thinking_end", index: 0, text: "think", turnIndex: 1, messageIndex: 1, blockIndex: 0 });
	assert.deepEqual(events[3], { type: "text_delta", index: 1, delta: "hel", turnIndex: 1, messageIndex: 1, blockIndex: 1 });
	assert.deepEqual(events[5], {
		type: "tool_start",
		id: "call-1",
		name: "bash",
		args: { cmd: "ls" },
		turnIndex: 1,
		messageIndex: 1,
		blockIndex: 2,
	});
	assert.deepEqual(events[6], {
		type: "tool_end",
		id: "call-1",
		name: "bash",
		isError: false,
		durationMs: 12,
		preview: "ok",
		turnIndex: 1,
		messageIndex: 1,
		blockIndex: 2,
	});
	assert.deepEqual(events[7], { type: "text_end", index: 1, text: "hello", turnIndex: 1, messageIndex: 1, blockIndex: 1 });
	assert.deepEqual(events[8], { type: "turn_end", usage: { input: 1, output: 2 }, durationMs: 42 });

	// turn 2：messageIndex 不按 turn 重置（第二条 assistant => 2）
	assert.equal(tracker.handle({ type: "message_start", message: user2 }), null);
	assert.equal(tracker.state().turnIndex, 2);
	const turn2 = collect(tracker, [
		{ type: "message_start", message: assistant2 },
		{ type: "message_update", message: assistant2, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "a" } },
		{ type: "tool_execution_start", toolCallId: "call-unknown", toolName: "read", args: { path: "x" } },
		{ type: "tool_execution_end", toolCallId: "call-unknown", toolName: "read", result: { content: [] }, isError: true },
	]);
	assert.deepEqual(turn2, [
		{ type: "assistant_start", turnIndex: 2, messageIndex: 2, blockIndex: null },
		{ type: "text_delta", index: 0, delta: "a", turnIndex: 2, messageIndex: 2, blockIndex: 0 },
		{
			type: "tool_start",
			id: "call-unknown",
			name: "read",
			args: { path: "x" },
			turnIndex: 2,
			messageIndex: 2,
			blockIndex: null,
		},
		{
			type: "tool_end",
			id: "call-unknown",
			name: "read",
			isError: true,
			preview: "",
			turnIndex: 2,
			messageIndex: 2,
			blockIndex: null,
		},
	]);
	assert.equal(events.some((e) => e.type === "assistant_message" || e.type === "user_message"), false);
});

test("message_end(assistant) 登记 toolCall 块位置（toolcall_end 缺失时兜底）", () => {
	const tracker = createIndexTracker();
	tracker.handle({ type: "message_start", message: { role: "user" } });
	tracker.handle({ type: "message_start", message: { role: "assistant" } });
	tracker.handle({
		type: "message_end",
		message: {
			role: "assistant",
			content: [
				{ type: "text", text: "x" },
				{ type: "toolCall", id: "call-2", name: "bash", arguments: {} },
			],
		},
	});
	assert.deepEqual(tracker.handle({ type: "tool_execution_start", toolCallId: "call-2", toolName: "bash", args: {} }), {
		type: "tool_start",
		id: "call-2",
		name: "bash",
		args: {},
		turnIndex: 1,
		messageIndex: 1,
		blockIndex: 1,
	});
});

test("未知事件类型/坏字段：忽略且不抛；不编造 null 之外的索引", () => {
	const tracker = createIndexTracker();
	const unknowns = [
		null,
		undefined,
		"x",
		[],
		{},
		{ type: "agent_start" },
		{ type: "queue_update", steering: [], followUp: [] },
		{ type: "message_start" },
		{ type: "message_start", message: { role: "toolResult" } },
		{ type: "message_update", message: { role: "assistant" } },
		{ type: "message_update", assistantMessageEvent: null },
		{ type: "message_update", assistantMessageEvent: { type: "unknown_event", contentIndex: 0 } },
		{ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: 123 } },
		{ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0, content: null } },
		{ type: "tool_execution_start", toolName: "bash", args: {} },
		{ type: "tool_execution_start", toolCallId: "c" },
		{ type: "tool_execution_end", toolCallId: "", toolName: "bash" },
	];
	for (const ev of unknowns) {
		assert.equal(tracker.handle(ev), null, `应忽略：${JSON.stringify(ev)}`);
	}
	// 缺 contentIndex：允许 blockIndex=null，index 同值 null（不编造 0）
	const noIndex = tracker.handle({
		type: "message_update",
		assistantMessageEvent: { type: "text_delta", delta: "x" },
	});
	assert.deepEqual(noIndex, { type: "text_delta", index: null, delta: "x", turnIndex: 0, messageIndex: 0, blockIndex: null });
	// turn_end 缺 message：usage/durationMs 给 null，不带索引
	assert.deepEqual(tracker.handle({ type: "turn_end" }), { type: "turn_end", usage: null, durationMs: null });
});

test("阴性控制：把 messageIndex 错写成每轮重置 / 把 turnIndex 错记到 turn_start 都与实际口径不符", () => {
	const tracker = createIndexTracker();
	const actual = collect(tracker, [
		{ type: "message_start", message: { role: "user" } },
		{ type: "message_start", message: { role: "assistant" } },
		{ type: "message_start", message: { role: "user" } },
		{ type: "message_start", message: { role: "assistant" } },
	]);
	assert.deepEqual(
		actual.map((e) => [e.turnIndex, e.messageIndex]),
		[
			[1, 1],
			[2, 2],
		],
	);
	// 错误模型 a：每轮 messageIndex 重置 ⇒ 第二个 assistant_start 会是 1
	const wrongReset = actual.map((e) => [e.turnIndex, 1]);
	assert.notDeepEqual(
		actual.map((e) => [e.turnIndex, e.messageIndex]),
		wrongReset,
		"若 messageIndex 每轮重置，这条断言必红",
	);
	// 错误模型 b：turnIndex 在第二个 turn 没推进（漏 user message_start）⇒ 仍是 1
	const wrongTurn = [
		[1, 1],
		[1, 2],
	];
	assert.notDeepEqual(
		actual.map((e) => [e.turnIndex, e.messageIndex]),
		wrongTurn,
		"若忽略 user message_start 推进，这条断言必红",
	);
});

test("resume 种子：countersFromEntries 同 hub 口径，createIndexTracker 支持初值且首帧索引一致", () => {
	// 正控：只统计 type=message 的 user/assistant；toolResult / model_change / compaction 不计
	const entries = [
		{ type: "session_info", id: "s1" },
		{ type: "message", id: "e1", message: { role: "user" } },
		{ type: "message", id: "e2", message: { role: "assistant" } },
		{ type: "message", id: "e3", message: { role: "toolResult" } },
		{ type: "model_change", id: "e4" },
		{ type: "message", id: "e5", message: { role: "user" } },
		{ type: "message", id: "e6", message: { role: "assistant" } },
		{ type: "message", id: "e7", message: { role: "assistant" } },
	];
	const seeded = countersFromEntries(entries);
	assert.deepEqual(seeded, { turnIndex: 2, messageIndex: 3 });

	// 带种子 resume：新 user => turnIndex 3；新 assistant => messageIndex 4
	const tracker = createIndexTracker(seeded);
	assert.deepEqual(tracker.state(), { turnIndex: 2, messageIndex: 3, toolBlocks: [] });
	assert.equal(tracker.handle({ type: "message_start", message: { role: "user" } }), null);
	assert.equal(tracker.state().turnIndex, 3);
	assert.deepEqual(tracker.handle({ type: "message_start", message: { role: "assistant", content: [] } }), {
		type: "assistant_start",
		turnIndex: 3,
		messageIndex: 4,
		blockIndex: null,
	});

	// 空/坏历史：仍 0/0
	assert.deepEqual(countersFromEntries([]), { turnIndex: 0, messageIndex: 0 });
	assert.deepEqual(countersFromEntries(null), { turnIndex: 0, messageIndex: 0 });
	assert.deepEqual(countersFromEntries([{ type: "message" }, { role: "user" }]), { turnIndex: 0, messageIndex: 0 });
	const empty = createIndexTracker(countersFromEntries([]));
	empty.handle({ type: "message_start", message: { role: "user" } });
	assert.deepEqual(empty.handle({ type: "message_start", message: { role: "assistant", content: [] } }), {
		type: "assistant_start",
		turnIndex: 1,
		messageIndex: 1,
		blockIndex: null,
	});

	// 阴控：把 user 也计进 messageIndex（错误种子）会得到 (2,5)，与 hub 口径必不相等
	const wrongSeed = { turnIndex: 2, messageIndex: 5 };
	assert.notDeepEqual(seeded, wrongSeed, "若把 user 计入 messageIndex，这条断言必红");
	const wrongTracker = createIndexTracker(wrongSeed);
	wrongTracker.handle({ type: "message_start", message: { role: "user" } });
	const wrongFirst = wrongTracker.handle({ type: "message_start", message: { role: "assistant", content: [] } });
	assert.notDeepEqual(
		[wrongFirst.turnIndex, wrongFirst.messageIndex],
		[3, 4],
		"错种子 resume 首帧必与 hub 预期不一致（阴性控制）",
	);
});
