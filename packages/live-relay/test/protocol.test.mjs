// 协议帧 schema / 序列化对拍（正控 + 负控）；pi-hub fixture 未到时先锁本地协议面。
import assert from "node:assert/strict";
import test from "node:test";

import {
	ERROR_CODES,
	FRAME_TYPES,
	MAX_FRAME_BYTES,
	RELAY_EVENT_TYPES,
	RELAY_PROTOCOL_VERSION,
	RELAY_VERSION,
	REPLAY_WINDOW,
	CONTROL_ERROR_CODES,
	RELAY_OPS,
	buildAckFrame,
	buildControlFrame,
	buildControlResultFrame,
	buildErrorFrame,
	buildEventFrame,
	buildHello,
	buildLeafChangedFrame,
	buildPingFrame,
	encodeFrame,
	frameByteLength,
	parseFrame,
	validateRelayEvent,
	validateRelayFrame,
} from "../src/protocol.mjs";

const TS = "2026-12-24T10:00:00.000Z";
const validEvent = (overrides = {}) => ({
	type: "text_delta",
	turnIndex: 1,
	messageIndex: 1,
	blockIndex: 0,
	index: 0,
	delta: "hi",
	...overrides,
});

test("冻结常量与契约一致", () => {
	assert.equal(RELAY_PROTOCOL_VERSION, 1);
	assert.equal(RELAY_VERSION, 1);
	assert.equal(MAX_FRAME_BYTES, 65536);
	assert.equal(REPLAY_WINDOW, 0);
	assert.deepEqual([...ERROR_CODES], ["bad_version", "bad_token", "unknown_session", "relay_busy", "frame_too_large"]);
	assert.deepEqual([...RELAY_EVENT_TYPES].sort(), [
		"assistant_start",
		"text_delta",
		"text_end",
		"thinking_delta",
		"thinking_end",
		"tool_end",
		"tool_start",
		"turn_end",
	]);
	assert.equal(RELAY_EVENT_TYPES.includes("assistant_message"), false);
	assert.equal(RELAY_EVENT_TYPES.includes("user_message"), false);
	assert.ok(FRAME_TYPES.includes("hello") && FRAME_TYPES.includes("ready") && FRAME_TYPES.includes("error"));
});

test("hello/ready/ping/ack/error 帧形状与 JSONL 序列化往返", () => {
	const hello = buildHello({ token: "t".repeat(64), sessionId: "sid-1", pid: 1234, cwd: "/tmp/p" });
	assert.deepEqual(validateRelayFrame(hello), []);
	assert.deepEqual(parseFrame(encodeFrame(hello)).frame, hello);
	assert.equal(encodeFrame(hello).endsWith("\n"), true);
	assert.equal(encodeFrame(hello).split("\n").length, 2, "单行 JSONL");

	const ready = { v: 1, type: "ready", sessionId: "sid-1", epoch: 1, maxFrameBytes: 65536, replayWindow: 0 };
	assert.deepEqual(validateRelayFrame(ready), []);
	const ack = buildAckFrame(7);
	assert.deepEqual(validateRelayFrame(ack), []);
	const ping = buildPingFrame();
	assert.deepEqual(validateRelayFrame(ping), []);
	for (const code of ERROR_CODES) {
		const err = buildErrorFrame(code, `msg for ${code}`);
		assert.deepEqual(validateRelayFrame(err), [], code);
	}
});

test("全部 8 种事件子集正控：schema 合法", () => {
	const events = [
		{ type: "assistant_start", turnIndex: 1, messageIndex: 1, blockIndex: null },
		validEvent(),
		validEvent({ type: "thinking_delta", delta: "th" }),
		{ type: "text_end", turnIndex: 1, messageIndex: 1, blockIndex: 0, index: 0, text: "hi" },
		{ type: "thinking_end", turnIndex: 1, messageIndex: 1, blockIndex: 0, index: 0, text: "think" },
		{ type: "tool_start", turnIndex: 1, messageIndex: 1, blockIndex: 2, id: "call-1", name: "bash", args: { cmd: "ls" } },
		{
			type: "tool_end",
			turnIndex: 1,
			messageIndex: 1,
			blockIndex: 2,
			id: "call-1",
			name: "bash",
			isError: false,
			durationMs: 12,
			preview: "ok",
		},
		{ type: "turn_end", usage: { input: 1 }, durationMs: 42 },
	];
	for (const event of events) {
		assert.deepEqual(validateRelayEvent(event), [], event.type);
		const frame = buildEventFrame({ sessionId: "sid-1", relaySeq: 0, ts: TS, event });
		assert.deepEqual(validateRelayFrame(frame), [], event.type);
		const round = parseFrame(encodeFrame(frame));
		assert.equal(round.ok, true);
		assert.deepEqual(round.frame, frame);
	}
});

test("负控：坏帧/坏字段必红（版本/类型/错误码/索引/超限/顺序）", () => {
	const badFrames = [
		{ v: 2, type: "ping" },
		{ v: 1, type: "future" },
		{ v: 1, type: "hello", token: "", sessionId: "s", pid: 1, cwd: "/", relayVersion: 1 },
		{ v: 1, type: "hello", token: "t", sessionId: "s", pid: 1, cwd: "/", relayVersion: 2 },
		{ v: 1, type: "ready", sessionId: "s", epoch: 0, maxFrameBytes: 65536, replayWindow: 0 },
		{ v: 1, type: "ready", sessionId: "s", epoch: 1, maxFrameBytes: 1024, replayWindow: 0 },
		{ v: 1, type: "ready", sessionId: "s", epoch: 1, maxFrameBytes: 65536, replayWindow: 5 },
		{ v: 1, type: "error", code: "nope", message: "x" },
		{ v: 1, type: "error", code: "bad_token" },
		{ v: 1, type: "ack", relaySeq: -1 },
		{ v: 1, type: "event", sessionId: "s", relaySeq: -1, ts: TS, event: validEvent() },
		{ v: 1, type: "event", sessionId: "s", relaySeq: 0, ts: "not-a-date", event: validEvent() },
		{ v: 1, type: "event", sessionId: "", relaySeq: 0, ts: TS, event: validEvent() },
	];
	for (const frame of badFrames) {
		assert.ok(validateRelayFrame(frame).length > 0, `坏帧必须被拒：${JSON.stringify(frame).slice(0, 80)}`);
	}
	const badEvents = [
		{ type: "assistant_message", text: "x" },
		{ type: "user_message", text: "x" },
		{ type: "text_delta", turnIndex: 1, messageIndex: 1, blockIndex: 0, index: 1, delta: "x" }, // index != blockIndex
		{ type: "text_delta", turnIndex: 1, messageIndex: 1, blockIndex: 0, index: 0, delta: 42 },
		{ type: "text_end", turnIndex: 1, messageIndex: 1, blockIndex: 0, index: 0, text: null },
		{ type: "assistant_start", turnIndex: 1, messageIndex: 0, blockIndex: null },
		{ type: "assistant_start", turnIndex: 1, messageIndex: 1, blockIndex: 0 },
		{ type: "assistant_start", turnIndex: 1, messageIndex: 1, blockIndex: null, index: 0 },
		{ type: "tool_start", turnIndex: 1, messageIndex: 1, blockIndex: 0, id: "", name: "bash", args: {} },
		{ type: "tool_end", turnIndex: 1, messageIndex: 1, blockIndex: 0, id: "c", name: "bash", isError: "yes" },
		{ type: "turn_end", usage: {}, durationMs: 1, turnIndex: 1 },
		{ type: "turn_end", usage: "bad" },
	];
	for (const event of badEvents) {
		assert.ok(validateRelayEvent(event).length > 0, `坏事件必须被拒：${JSON.stringify(event).slice(0, 80)}`);
	}
});

test("parseFrame：坏 JSON/非对象/版本不符/缺 type 诚实报错；空行拒绝", () => {
	assert.equal(parseFrame("").ok, false);
	assert.equal(parseFrame("{not json").ok, false);
	assert.equal(parseFrame("[]").ok, false);
	assert.equal(parseFrame(JSON.stringify({ v: 2, type: "ping" })).ok, false);
	assert.equal(parseFrame(JSON.stringify({ v: 1 })).ok, false);
	assert.equal(parseFrame(JSON.stringify({ v: 1, type: "unknown-future" })).ok, true, "未知 type 结构解析放行，由调用方忽略");
});

test("control 平面：hello/ready ops 协商 + control/control_result/leaf_changed 正控与负控", () => {
	assert.deepEqual([...RELAY_OPS], ["rewind"]);
	assert.deepEqual([...CONTROL_ERROR_CODES], ["busy", "not_found", "cancelled", "no_host_api", "bad_request"]);

	const hello = buildHello({ token: "t".repeat(64), sessionId: "sid-1", pid: 1, cwd: "/tmp", ops: ["rewind"] });
	assert.deepEqual(hello.ops, ["rewind"]);
	assert.deepEqual(validateRelayFrame(hello), []);
	const helloNoOps = buildHello({ token: "t", sessionId: "sid-1", pid: 1, cwd: "/tmp" });
	assert.equal("ops" in helloNoOps, false, "未声明 ops 时不带字段（旧 fixture 兼容）");
	assert.deepEqual(validateRelayFrame(helloNoOps), []);

	const ready = { v: 1, type: "ready", sessionId: "sid-1", epoch: 1, maxFrameBytes: 65536, replayWindow: 0, ops: ["rewind"] };
	assert.deepEqual(validateRelayFrame(ready), []);
	const readyNoOps = { v: 1, type: "ready", sessionId: "sid-1", epoch: 1, maxFrameBytes: 65536, replayWindow: 0 };
	assert.deepEqual(validateRelayFrame(readyNoOps), []);

	const control = buildControlFrame({ requestId: "req-1", entryId: "e-1" });
	assert.deepEqual(control, { v: 1, type: "control", requestId: "req-1", op: "rewind", entryId: "e-1" });
	assert.deepEqual(validateRelayFrame(control), []);

	const okResult = buildControlResultFrame({
		requestId: "req-1",
		ok: true,
		entryId: "e-1",
		leafId: "leaf-0",
		text: "hello",
		unchanged: false,
		pin: true,
	});
	assert.deepEqual(validateRelayFrame(okResult), []);
	assert.equal(okResult.leafId, "leaf-0");
	assert.equal(okResult.pin, true);
	const rootResult = buildControlResultFrame({ requestId: "req-2", ok: true, entryId: "e-1", leafId: null, text: null });
	assert.deepEqual(validateRelayFrame(rootResult), [], "根回退 leafId=null 合法");

	for (const code of CONTROL_ERROR_CODES) {
		const errResult = buildControlResultFrame({ requestId: "req-3", ok: false, error: { code, message: `m-${code}` } });
		assert.deepEqual(validateRelayFrame(errResult), [], code);
	}
	const unknownErr = buildControlResultFrame({ requestId: "req-3", ok: false, error: { code: "weird", message: "m" } });
	assert.equal(unknownErr.error.code, "bad_request", "未知错误码降级成 bad_request 不造新码域");

	const leafChanged = buildLeafChangedFrame({ entryId: "e-1", leafId: null });
	assert.deepEqual(validateRelayFrame(leafChanged), []);
	assert.deepEqual(parseFrame(encodeFrame(control)).frame, control);
	assert.deepEqual(parseFrame(encodeFrame(okResult)).frame, okResult);

	// 负控：坏 control 帧必红
	const badFrames = [
		{ v: 1, type: "control", requestId: "", op: "rewind", entryId: "e-1" },
		{ v: 1, type: "control", requestId: "r", op: "fork", entryId: "e-1" },
		{ v: 1, type: "control", requestId: "r", op: "rewind", entryId: "" },
		{ v: 1, type: "control_result", requestId: "r", ok: "yes", op: "rewind" },
		{ v: 1, type: "control_result", requestId: "r", ok: true, op: "rewind", entryId: "", leafId: null, text: null },
		{ v: 1, type: "control_result", requestId: "r", ok: true, op: "rewind", entryId: "e-1", leafId: 7, text: null },
		{ v: 1, type: "control_result", requestId: "r", ok: true, op: "rewind", entryId: "e-1", leafId: null, text: 7 },
		{ v: 1, type: "control_result", requestId: "r", ok: false, op: "rewind", error: { code: "weird", message: "x" } },
		{ v: 1, type: "control_result", requestId: "r", ok: false, op: "rewind", error: "nope" },
		{ v: 1, type: "leaf_changed", entryId: "", leafId: null },
		{ v: 1, type: "leaf_changed", entryId: "e-1", leafId: 9 },
		{ v: 1, type: "hello", token: "t", sessionId: "s", pid: 1, cwd: "/", relayVersion: 1, ops: "rewind" },
		{ v: 1, type: "ready", sessionId: "s", epoch: 1, maxFrameBytes: 65536, replayWindow: 0, ops: [""] },
	];
	for (const frame of badFrames) {
		assert.ok(validateRelayFrame(frame).length > 0, `坏 control 帧必须被拒：${JSON.stringify(frame)}`);
	}
});

test("64KiB 帧上限：合法帧计数按字节；超限事件帧被 validate 拒绝（负控）", () => {
	const okFrame = buildEventFrame({
		sessionId: "sid-1",
		relaySeq: 0,
		ts: TS,
		event: validEvent({ delta: "x".repeat(1000) }),
	});
	assert.ok(frameByteLength(okFrame) <= MAX_FRAME_BYTES);
	assert.deepEqual(validateRelayFrame(okFrame), []);

	const bigFrame = buildEventFrame({
		sessionId: "sid-1",
		relaySeq: 0,
		ts: TS,
		event: validEvent({ delta: "x".repeat(MAX_FRAME_BYTES + 10) }),
	});
	assert.ok(frameByteLength(bigFrame) > MAX_FRAME_BYTES);
	assert.ok(validateRelayFrame(bigFrame).some((p) => p.includes("exceeds")), "超限帧必须判红");
});
