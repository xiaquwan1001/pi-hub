// 真实 Unix socket fake hub 的集成测 + 时钟/调度注入的退避测 + 扩展装配测（正控 + 阴控）。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { MAX_FRAME_BYTES, frameByteLength } from "../src/protocol.mjs";
import { createRelayClient, DEFAULT_BACKOFF_MS } from "../src/relay-client.mjs";
import { connectRaw, startFakeHub, waitFor } from "./helpers/fake-hub.mjs";

const TEXT_DELTA = (delta = "x") => ({
	type: "text_delta",
	index: 0,
	delta,
	turnIndex: 1,
	messageIndex: 1,
	blockIndex: 0,
});

function tmpDir(prefix = "pi-relay-test-") {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	fs.chmodSync(dir, 0o700);
	return dir;
}

function writeToken(file, token, mode = 0o600) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${token}\n`, { mode });
	fs.chmodSync(file, mode);
}

function rewriteTokenAtomic(file, token) {
	const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
	fs.writeFileSync(tmp, `${token}\n`, { mode: 0o600 });
	fs.chmodSync(tmp, 0o600);
	fs.renameSync(tmp, file);
}

async function setup(options = {}) {
	const configDir = tmpDir("pi-relay-config-");
	const token = options.token ?? crypto.randomBytes(32).toString("hex");
	const tokenFile = path.join(configDir, options.tokenName ?? "relay-token");
	writeToken(tokenFile, token);
	const hub = await startFakeHub({
		tokenFile,
		sessionIds: options.sessionIds ?? ["sid-1"],
		maxFrameBytes: options.maxFrameBytes,
		ackOnPing: options.ackOnPing,
		helloTimeoutMs: options.helloTimeoutMs,
	});
	const env = {
		PI_HUB_CONFIG_DIR: configDir,
		PI_HUB_RELAY_SOCKET: hub.socketPath,
		...(options.env ?? {}),
	};
	return {
		configDir,
		token,
		tokenFile,
		hub,
		env,
		async cleanup() {
			try {
				await hub.close();
			} catch {
				/* ignore */
			}
			fs.rmSync(configDir, { recursive: true, force: true });
			fs.rmSync(hub.dir, { recursive: true, force: true });
		},
	};
}

test("hello/ready 握手 + relaySeq 0 起递增 + 重连 epoch+1 且新连接 seq 从 0 重新开始", async () => {
	const s = await setup();
	const client = createRelayClient({
		sessionId: "sid-1",
		cwd: "/tmp/work",
		pid: 12345,
		env: s.env,
		backoffMs: [30, 60, 120],
		pingIntervalMs: 60_000,
		readTimeoutMs: 60_000,
	});
	try {
		client.start();
		await waitFor(() => client.state().ready, { label: "ready epoch 1" });
		assert.equal(client.state().epoch, 1);
		assert.equal(client.state().maxFrameBytes, 65536);
		assert.equal(client.state().replayWindow, 0);
		assert.equal(s.hub.hellos.length, 1);
		const hello = s.hub.hellos[0];
		assert.equal(hello.v, 1);
		assert.equal(hello.type, "hello");
		assert.equal(hello.token, s.token);
		assert.equal(hello.sessionId, "sid-1");
		assert.equal(hello.pid, 12345);
		assert.equal(hello.cwd, "/tmp/work");
		assert.equal(hello.relayVersion, 1);
		assert.equal(JSON.stringify(client.state()).includes(s.token), false, "state 不得泄漏 token");

		assert.equal(client.sendEvent(TEXT_DELTA("a")), true);
		assert.equal(client.sendEvent(TEXT_DELTA("b")), true);
		assert.equal(client.sendEvent(TEXT_DELTA("c")), true);
		await waitFor(() => s.hub.events.length === 3, { label: "3 events" });
		assert.deepEqual(
			s.hub.events.map((e) => e.relaySeq),
			[0, 1, 2],
			"relaySeq 每连接从 0 单调递增",
		);
		for (const frame of s.hub.events) {
			assert.equal(frame.v, 1);
			assert.equal(frame.type, "event");
			assert.equal(frame.sessionId, "sid-1");
			assert.ok(Number.isFinite(Date.parse(frame.ts)));
			assert.equal(frame._epoch, 1);
		}
		assert.equal(client.state().relaySeq, 3);

		// 断连重连：新 epoch，seq 从 0 重新开始，不回放/不缓存
		assert.equal(s.hub.dropActive("sid-1"), true);
		await waitFor(() => client.state().ready && client.state().epoch === 2, { label: "ready epoch 2" });
		assert.equal(s.hub.hellos.length, 2);
		assert.equal(client.state().relaySeq, 0);

		assert.equal(client.sendEvent(TEXT_DELTA("d")), true);
		await waitFor(() => s.hub.events.length === 4, { label: "event after reconnect" });
		assert.equal(s.hub.events[3].relaySeq, 0);
		assert.equal(s.hub.events[3]._epoch, 2);
		assert.equal(s.hub.events.filter((e) => e.event.delta === "a").length, 1, "重连不回放旧帧");
	} finally {
		client.stop();
		await s.cleanup();
	}
});

test("单连接拒绝：第二个 hello 收 relay_busy 且不影响首连接；旧连接断开后允许重连并 epoch+1", async () => {
	const s = await setup();
	let first;
	let second;
	let third;
	try {
		first = await connectRaw(s.hub.socketPath);
		first.send({ v: 1, type: "hello", token: s.token, sessionId: "sid-1", pid: 111, cwd: "/p", relayVersion: 1 });
		const ready1 = await first.nextLine();
		assert.equal(ready1.type, "ready");
		assert.equal(ready1.epoch, 1);

		second = await connectRaw(s.hub.socketPath);
		second.send({ v: 1, type: "hello", token: s.token, sessionId: "sid-1", pid: 222, cwd: "/p", relayVersion: 1 });
		const err = await second.nextLine();
		assert.equal(err.type, "error");
		assert.equal(err.code, "relay_busy");
		assert.equal(typeof err.message, "string");
		await second.waitClosed();
		assert.ok(s.hub.errors.some((e) => e.code === "relay_busy"));

		// 首连接不受影响：仍可发事件，socket 未关闭
		assert.equal(first.closed, false);
		first.send({
			v: 1,
			type: "event",
			sessionId: "sid-1",
			relaySeq: 0,
			ts: new Date().toISOString(),
			event: TEXT_DELTA("still-alive"),
		});
		await waitFor(() => s.hub.events.length === 1, { label: "first connection event" });
		assert.equal(s.hub.events[0].event.delta, "still-alive");
		assert.equal(second.closed, true);

		// 旧连接断开后允许新连接，epoch 递增
		first.close();
		await waitFor(() => !s.hub.activeConnections.has("sid-1"), { label: "active released" });
		third = await connectRaw(s.hub.socketPath);
		third.send({ v: 1, type: "hello", token: s.token, sessionId: "sid-1", pid: 333, cwd: "/p", relayVersion: 1 });
		const ready2 = await third.nextLine();
		assert.equal(ready2.type, "ready");
		assert.equal(ready2.epoch, 2, "旧连接断开后重连 epoch+1");
	} finally {
		first?.close();
		second?.close();
		third?.close();
		await s.cleanup();
	}
});

test("token 轮换：重写 tokenFile 后重连用新 token 成功，旧 token 被 bad_token 拒绝", async () => {
	const s = await setup();
	const client = createRelayClient({
		sessionId: "sid-1",
		cwd: "/tmp/work",
		env: s.env,
		backoffMs: [25, 50, 100],
		pingIntervalMs: 60_000,
		readTimeoutMs: 60_000,
	});
	let raw;
	try {
		client.start();
		await waitFor(() => client.state().ready, { label: "ready old token" });
		assert.equal(s.hub.hellos[0].token, s.token);

		const newToken = crypto.randomBytes(32).toString("hex");
		rewriteTokenAtomic(s.tokenFile, newToken);

		// 旧 token 在 hub 侧被拒（写死旧值直连）
		raw = await connectRaw(s.hub.socketPath);
		raw.send({ v: 1, type: "hello", token: s.token, sessionId: "sid-1", pid: 999, cwd: "/p", relayVersion: 1 });
		const denied = await raw.nextLine();
		assert.equal(denied.type, "error");
		assert.equal(denied.code, "bad_token");
		await raw.waitClosed();
		assert.ok(s.hub.errors.some((e) => e.code === "bad_token"));

		// 触发断连：插件重连时重读 tokenFile（不重启 TUI）
		s.hub.dropActive("sid-1");
		await waitFor(() => client.state().ready && client.state().epoch === 2, { label: "ready rotated token" });
		// hellos 也记录了被 bad_token 拒绝的 raw hello；最后一条必是重连的新 token。
		assert.equal(s.hub.hellos.length, 3);
		assert.equal(s.hub.hellos.at(-1).token, newToken, "重连必须重读轮换后的 token");
		assert.equal(client.sendEvent(TEXT_DELTA("after-rotation")), true);
		await waitFor(() => s.hub.events.length === 1, { label: "event with rotated token" });
		assert.equal(s.hub.events[0].event.delta, "after-rotation");
	} finally {
		raw?.close();
		client.stop();
		await s.cleanup();
	}
});

test("frame_too_large：raw >64KiB 行 hub 回 error 再断连；插件发帧前自检丢弃超限帧且不断连/不发超限行", async () => {
	const s = await setup();
	let raw;
	const client = createRelayClient({
		sessionId: "sid-1",
		cwd: "/tmp/work",
		env: s.env,
		backoffMs: [25, 50, 100],
		pingIntervalMs: 60_000,
		readTimeoutMs: 60_000,
		onError: (err) => clientErrors.push(err),
	});
	const clientErrors = [];
	try {
		// 1) raw 协议层：超限行 → error 帧后 close
		raw = await connectRaw(s.hub.socketPath);
		raw.send({ v: 1, type: "hello", token: s.token, sessionId: "sid-1", pid: 1, cwd: "/p", relayVersion: 1 });
		assert.equal((await raw.nextLine()).type, "ready");
		const huge = { v: 1, type: "event", sessionId: "sid-1", relaySeq: 0, ts: new Date().toISOString(), event: TEXT_DELTA("x".repeat(65536 + 100)) };
		raw.send(huge);
		const err = await raw.nextLine();
		assert.equal(err.type, "error");
		assert.equal(err.code, "frame_too_large");
		await raw.waitClosed();
		assert.ok(s.hub.errors.some((e) => e.code === "frame_too_large"));
		assert.equal(s.hub.events.length, 0, "超限帧不进入 hub 事件");
		raw.close();
		raw = null;
		await waitFor(() => !s.hub.activeConnections.has("sid-1"), { label: "raw connection released" });

		// 2) 插件侧：发超限事件 → 本地 64KiB 自检丢弃（不发超限行、不断连、不影响后续流）
		client.start();
		await waitFor(() => client.state().ready, { label: "client ready" });
		const readyEpoch = client.state().epoch;
		const hubErrorsBefore = s.hub.errors.length;
		assert.equal(client.sendEvent(TEXT_DELTA("y".repeat(65536 + 100))), false, "超限帧本地丢弃");
		await new Promise((resolve) => setTimeout(resolve, 80));
		assert.equal(client.state().ready, true, "丢弃超限帧不得触发断连");
		assert.equal(client.state().epoch, readyEpoch, "连接不重建（无 frame_too_large 抖动）");
		assert.equal(s.hub.errors.length, hubErrorsBefore, "hub 未收到超限帧");
		assert.equal(clientErrors.length, 0, "客户端未收到 hub error");
		assert.equal(s.hub.events.length, 0, "超限事件未落盘/未重发");
		assert.equal(client.sendEvent(TEXT_DELTA("small")), true);
		await waitFor(() => s.hub.events.length === 1, { label: "small event delivered" });
		assert.equal(s.hub.events[0].relaySeq, 0, "丢弃帧不消耗 relaySeq");
		assert.equal(s.hub.events[0]._epoch, readyEpoch);
		assert.equal(s.hub.events[0].event.delta, "small");
	} finally {
		raw?.close();
		client.stop();
		await s.cleanup();
	}
});

test("P2-1 大 tool_start.args 本地降级：写出行 ≤64KiB、连接保持、后续帧正常；正常 args 不被改坏", async () => {
	const s = await setup();
	const client = createRelayClient({
		sessionId: "sid-1",
		cwd: "/tmp/work",
		env: s.env,
		backoffMs: [25, 50],
		pingIntervalMs: 60_000,
		readTimeoutMs: 60_000,
	});
	try {
		client.start();
		await waitFor(() => client.state().ready, { label: "ready for degrade test" });
		const epoch = client.state().epoch;
		const oversized = {
			type: "tool_start",
			id: "call-big",
			name: "write",
			args: {
				cmd: "x".repeat(200_000),
				nested: { body: "y".repeat(120_000), list: ["z".repeat(90_000), 42] },
			},
			turnIndex: 1,
			messageIndex: 1,
			blockIndex: 0,
		};
		assert.equal(client.sendEvent(oversized), true, "超大 tool_start 本地降级后仍发送");
		await waitFor(() => s.hub.events.length === 1, { label: "degraded tool_start delivered" });
		const { _epoch, _conn, ...rawFrame } = s.hub.events[0];
		assert.ok(frameByteLength(rawFrame) <= MAX_FRAME_BYTES, `写出帧必须 ≤ ${MAX_FRAME_BYTES} 字节`);
		const event = s.hub.events[0].event;
		assert.equal(event.type, "tool_start");
		assert.equal(event.id, "call-big");
		assert.equal(typeof event.args, "object", "降级保留 args 合法形状");
		assert.ok(Buffer.byteLength(event.args.cmd, "utf8") <= 1024, "超长字符串被截断");
		assert.ok(Buffer.byteLength(event.args.nested.body, "utf8") <= 1024);
		assert.ok(Buffer.byteLength(event.args.nested.list[0], "utf8") <= 1024);
		assert.equal(event.args.nested.list[1], 42, "非字符串叶子保持原值");
		assert.equal(s.hub.errors.some((e) => e.code === "frame_too_large"), false, "不得以 frame_too_large 断连");
		assert.equal(client.state().ready, true);
		assert.equal(client.state().epoch, epoch, "连接不重建");

		// 正常 args 原样转发，不被降级改坏
		const normalArgs = { cmd: "ls", nested: { list: [1, 2], flag: true } };
		assert.equal(
			client.sendEvent({
				type: "tool_start",
				id: "call-small",
				name: "bash",
				args: normalArgs,
				turnIndex: 1,
				messageIndex: 1,
				blockIndex: 1,
			}),
			true,
		);
		assert.equal(client.sendEvent(TEXT_DELTA("after-big")), true);
		await waitFor(() => s.hub.events.length === 3, { label: "normal events after degrade" });
		assert.deepEqual(s.hub.events[1].event.args, normalArgs);
		assert.equal(s.hub.events[2].event.delta, "after-big");
		assert.deepEqual(
			s.hub.events.map((e) => e.relaySeq),
			[0, 1, 2],
		);
	} finally {
		client.stop();
		await s.cleanup();
	}
});

test("handshake 错误码：bad_version / bad_token / unknown_session 各自拒绝并关闭", async () => {
	const s = await setup();
	const cases = [
		["bad_version", { v: 2, type: "hello", token: s.token, sessionId: "sid-1", pid: 1, cwd: "/p", relayVersion: 1 }],
		["bad_version", { v: 1, type: "hello", token: s.token, sessionId: "sid-1", pid: 1, cwd: "/p", relayVersion: 2 }],
		["bad_token", { v: 1, type: "hello", token: `${s.token}-wrong`, sessionId: "sid-1", pid: 1, cwd: "/p", relayVersion: 1 }],
		["unknown_session", { v: 1, type: "hello", token: s.token, sessionId: "sid-unknown", pid: 1, cwd: "/p", relayVersion: 1 }],
	];
	try {
		for (const [wantCode, hello] of cases) {
			const raw = await connectRaw(s.hub.socketPath);
			try {
				raw.send(hello);
				const frame = await raw.nextLine();
				assert.equal(frame.type, "error", wantCode);
				assert.equal(frame.code, wantCode);
				assert.equal(typeof frame.message, "string");
				await raw.waitClosed();
			} finally {
				raw.close();
			}
		}
		assert.equal(s.hub.activeConnections.size, 0);
	} finally {
		await s.cleanup();
	}
});

test("退避节奏 1s→2s→5s（默认常量 + 调度语义：异步非阻塞、封顶 5s、ready 后重置）", async () => {
	assert.deepEqual([...DEFAULT_BACKOFF_MS], [1000, 2000, 5000]);
	const s = await setup();
	const delays = [];
	const queue = new Map();
	let nextId = 1;
	const scheduler = {
		setTimeout(fn, ms) {
			const id = nextId++;
			delays.push(ms);
			queue.set(id, fn);
			return id;
		},
		clearTimeout(id) {
			queue.delete(id);
		},
		setInterval() {
			return -1;
		},
		clearInterval() {},
	};
	let connections = 0;
	const client = createRelayClient({
		sessionId: "sid-1",
		cwd: "/tmp/work",
		env: s.env,
		connect: () => {
			connections += 1;
			const error = new Error("simulated refused");
			error.code = "ECONNREFUSED";
			throw error;
		},
		scheduler,
		pingIntervalMs: 100_000,
		readTimeoutMs: 100_000,
	});
	try {
		client.start();
		assert.equal(connections, 1, "start 同步只尝试一次（不阻塞事件循环）");
		assert.deepEqual(delays, [1000], "第一次失败调度 1s 后重连，不立即同步重试");
		const runNext = () => {
			const entry = queue.entries().next().value;
			assert.ok(entry, "expected a scheduled reconnect timer");
			queue.delete(entry[0]);
			entry[1]();
		};
		runNext();
		assert.deepEqual(delays, [1000, 2000]);
		runNext();
		assert.deepEqual(delays, [1000, 2000, 5000]);
		runNext();
		assert.deepEqual(delays, [1000, 2000, 5000, 5000], "5s 封顶");
		assert.equal(client.state().attempt, 4);
		client.stop();
		assert.equal(queue.size, 0, "stop 清掉未触发的重连定时器");
	} finally {
		client.stop();
		await s.cleanup();
	}
});

class FakeSocket extends EventEmitter {
	constructor(onWrite) {
		super();
		this.writes = [];
		this.destroyed = false;
		this.failWrites = false;
		this.onWrite = onWrite;
	}
	write(line) {
		if (this.destroyed) return false;
		this.writes.push(line);
		if (this.failWrites) return false;
		if (this.onWrite) this.onWrite(this, line);
		return true;
	}
	destroy() {
		if (this.destroyed) return;
		this.destroyed = true;
		this.emit("close");
	}
}

test("退避在 ready 后重置为 1s；背压/写失败直接断连且不缓存（新连接 seq 从 0）", async () => {
	const s = await setup();
	const sockets = [];
	const client = createRelayClient({
		sessionId: "sid-1",
		cwd: "/tmp/work",
		env: s.env,
		connect: () => {
			let sock;
			let epoch = sockets.length + 1;
			sock = new FakeSocket((self, line) => {
				const frame = JSON.parse(line);
				if (frame.type === "hello") {
					setImmediate(() => {
						if (self.destroyed) return;
						self.emit(
							"data",
							`${JSON.stringify({ v: 1, type: "ready", sessionId: "sid-1", epoch, maxFrameBytes: 65536, replayWindow: 0 })}\n`,
						);
					});
				}
			});
			sockets.push(sock);
			setImmediate(() => {
				if (!sock.destroyed) sock.emit("connect");
			});
			return sock;
		},
		backoffMs: [1, 2, 5],
		pingIntervalMs: 100_000,
		readTimeoutMs: 100_000,
	});
	try {
		client.start();
		await waitFor(() => client.state().ready, { label: "fake ready" });
		assert.equal(client.state().epoch, 1);

		// 模拟背压：write 返回 false ⇒ 立刻断连，不缓存该帧
		sockets[0].failWrites = true;
		assert.equal(client.sendEvent(TEXT_DELTA("dropped-on-backpressure")), false);
		assert.equal(sockets[0].destroyed, true, "背压必须直接断连");
		assert.equal(client.state().ready, false);
		assert.equal(client.state().attempt, 1);

		// 退避后重连；即便 ready 后重置 attempt=0，这里先验证重连成功
		await waitFor(() => client.state().ready && sockets.length >= 2, { label: "fake reconnect", timeoutMs: 2000 });
		assert.equal(client.state().attempt, 0, "ready 后退避计数重置");
		assert.equal(client.state().relaySeq, 0, "新连接 relaySeq 从 0 开始");
		assert.equal(client.sendEvent(TEXT_DELTA("after-backpressure")), true);
		const sent = sockets[1].writes.map((line) => JSON.parse(line)).find((f) => f.type === "event");
		assert.equal(sent.relaySeq, 0);
		assert.equal(sent.event.delta, "after-backpressure");
		assert.equal(
			sockets[1].writes.some((line) => line.includes("dropped-on-backpressure")),
			false,
			"被断连的帧不得在新连接重发",
		);
	} finally {
		client.stop();
		await s.cleanup();
	}
});

test("无 socket / 无 token 时不抛（fail-open），并在就绪前 drop 事件不排队；hub 起来后只发新帧 seq=0", async () => {
	const configDir = tmpDir("pi-relay-failopen-");
	const token = crypto.randomBytes(32).toString("hex");
	writeToken(path.join(configDir, "relay-token"), token);
	const relayDir = tmpDir("pi-relay-late-");
	const socketPath = path.join(relayDir, "relay.sock");
	const env = { PI_HUB_CONFIG_DIR: configDir, PI_HUB_RELAY_SOCKET: socketPath };
	const client = createRelayClient({
		sessionId: "sid-1",
		cwd: "/tmp/work",
		env,
		backoffMs: [25, 50],
		pingIntervalMs: 60_000,
		readTimeoutMs: 60_000,
	});
	let hub;
	try {
		client.start();
		await waitFor(() => client.state().lastError?.code === "socket_unsafe" || client.state().attempt >= 1, {
			label: "first failed attempt",
		});
		assert.equal(client.state().connected, false);
		assert.equal(client.sendEvent(TEXT_DELTA("while-down")), false, "未连接直接丢弃，不排队");
		assert.equal(client.state().relaySeq, 0, "丢弃帧不消耗 relaySeq");

		// hub 稍后启动（同一个 socket 路径），客户端按退避重连
		hub = await startFakeHub({ dir: relayDir, tokenFile: path.join(configDir, "relay-token"), sessionIds: ["sid-1"] });
		await waitFor(() => client.state().ready, { label: "late hub ready", timeoutMs: 3000 });
		assert.equal(client.sendEvent(TEXT_DELTA("fresh")), true);
		await waitFor(() => hub.events.length === 1, { label: "fresh event only" });
		assert.equal(hub.events[0].event.delta, "fresh");
		assert.equal(hub.events[0].relaySeq, 0);

		// 无 token：不连接且不抛
		const noTokenDir = tmpDir("pi-relay-notoken-");
		const noTokenClient = createRelayClient({
			sessionId: "sid-1",
			cwd: "/tmp/work",
			env: { PI_HUB_CONFIG_DIR: noTokenDir, PI_HUB_RELAY_SOCKET: hub.socketPath },
			backoffMs: [10],
			pingIntervalMs: 60_000,
			readTimeoutMs: 60_000,
		});
		try {
			noTokenClient.start();
			await waitFor(() => noTokenClient.state().lastError?.code === "no_token", { label: "no_token" });
			assert.equal(noTokenClient.state().connected, false);
			assert.equal(noTokenClient.sendEvent(TEXT_DELTA("nope")), false);
		} finally {
			noTokenClient.stop();
			fs.rmSync(noTokenDir, { recursive: true, force: true });
		}
	} finally {
		client.stop();
		if (hub) await hub.close();
		fs.rmSync(configDir, { recursive: true, force: true });
		fs.rmSync(relayDir, { recursive: true, force: true });
	}
});

test("心跳：ping/ack 保活；60s 无帧/ack 的读超时断连重连（缩短注入验证）", async () => {
	const s = await setup({ ackOnPing: true });
	const client = createRelayClient({
		sessionId: "sid-1",
		cwd: "/tmp/work",
		env: s.env,
		backoffMs: [25],
		pingIntervalMs: 40,
		readTimeoutMs: 400,
	});
	try {
		client.start();
		await waitFor(() => client.state().ready, { label: "ready heartbeat" });
		await waitFor(() => s.hub.pings.length >= 2, { label: "pings sent", timeoutMs: 2000 });
		await new Promise((resolve) => setTimeout(resolve, 180));
		assert.equal(client.state().ready, true, "ack 持续刷新读超时，连接保持");
		assert.equal(client.state().lastAckSeq, 0);
	} finally {
		client.stop();
		await s.cleanup();
	}

	const s2 = await setup({ ackOnPing: false });
	const client2 = createRelayClient({
		sessionId: "sid-1",
		cwd: "/tmp/work",
		env: s2.env,
		backoffMs: [25],
		pingIntervalMs: 30,
		readTimeoutMs: 80,
	});
	try {
		client2.start();
		await waitFor(() => client2.state().ready, { label: "ready timeout test" });
		// hub 不回 ack ⇒ 读超时断开并按退避重连（hellos 出现第二次）
		await waitFor(() => s2.hub.hellos.length >= 2, { label: "read-timeout reconnect", timeoutMs: 3000 });
		assert.ok(s2.hub.pings.length >= 1, "插件周期发 ping");
		assert.equal(client2.state().lastAckSeq, null);
	} finally {
		client2.stop();
		await s2.cleanup();
	}
});

test("扩展装配：TUI 会话转发事件子集（indices/envelope）；非 TUI 与 PI_HUB=1 不连；shutdown 断开", async () => {
	const s = await setup({ sessionIds: ["sid-1", "sid-2"] });
	const prevEnv = {
		PI_HUB_CONFIG_DIR: process.env.PI_HUB_CONFIG_DIR,
		PI_HUB_RELAY_SOCKET: process.env.PI_HUB_RELAY_SOCKET,
		PI_HUB: process.env.PI_HUB,
	};
	process.env.PI_HUB_CONFIG_DIR = s.env.PI_HUB_CONFIG_DIR;
	process.env.PI_HUB_RELAY_SOCKET = s.env.PI_HUB_RELAY_SOCKET;
	delete process.env.PI_HUB;
	try {
		const mod = await import(`../extensions/pi-hub-live-relay.ts?t=${Math.random()}`);
		const handlers = {};
		const unexpected = [];
		const pi = {
			on(event, cb) {
				handlers[event] = cb;
				return undefined;
			},
			registerTool: () => unexpected.push("registerTool"),
			registerCommand: () => unexpected.push("registerCommand"),
			sendUserMessage: () => unexpected.push("sendUserMessage"),
			sendMessage: () => unexpected.push("sendMessage"),
		};
		mod.default(pi);
		assert.deepEqual(unexpected, [], "扩展只监听事件，不注册 tool/command、不发消息");
		for (const name of ["session_start", "session_shutdown", "message_start", "message_update", "message_end", "tool_execution_start", "tool_execution_end", "turn_end"]) {
			assert.equal(typeof handlers[name], "function", `缺少钩子 ${name}`);
		}

		const makeCtx = (sessionId, mode = "tui") => {
			const state = { sessionId, cwd: "/tmp/work", mode };
			return {
				mode,
				cwd: "/tmp/work",
				sessionManager: {
					getSessionId: () => state.sessionId,
					getCwd: () => state.cwd,
					getEntries: () => [],
				},
			};
		};

		// 非 TUI（rpc）不连
		handlers.session_start({ reason: "startup" }, makeCtx("sid-2", "rpc"));
		await new Promise((resolve) => setTimeout(resolve, 60));
		assert.equal(s.hub.hellos.length, 0, "rpc 模式不连 relay");
		handlers.session_shutdown({ reason: "test" });

		// PI_HUB=1（hub-spawned live）不连
		process.env.PI_HUB = "1";
		handlers.session_start({ reason: "startup" }, makeCtx("sid-2", "tui"));
		await new Promise((resolve) => setTimeout(resolve, 60));
		assert.equal(s.hub.hellos.length, 0, "PI_HUB=1 不连 relay");
		handlers.session_shutdown({ reason: "test" });
		delete process.env.PI_HUB;

		// TUI 会话：转发冻结事件子集
		handlers.session_start({ reason: "startup" }, makeCtx("sid-1", "tui"));
		await waitFor(() => s.hub.hellos.length === 1, { label: "extension hello" });
		await waitFor(() => s.hub.activeConnections.has("sid-1"), { label: "extension ready" });
		// 等 ready 到达客户端
		await new Promise((resolve) => setTimeout(resolve, 60));

		const user = { role: "user", content: "q", timestamp: 1 };
		const assistant = { role: "assistant", content: [] };
		handlers.message_start({ type: "message_start", message: user }, makeCtx("sid-1"));
		handlers.message_start({ type: "message_start", message: assistant }, makeCtx("sid-1"));
		handlers.message_update(
			{ type: "message_update", message: assistant, assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "th" } },
			makeCtx("sid-1"),
		);
		handlers.message_update(
			{ type: "message_update", message: assistant, assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "hi" } },
			makeCtx("sid-1"),
		);
		handlers.message_update(
			{
				type: "message_update",
				message: assistant,
				assistantMessageEvent: { type: "toolcall_end", contentIndex: 2, toolCall: { id: "c1", name: "bash", arguments: {} } },
			},
			makeCtx("sid-1"),
		);
		handlers.tool_execution_start({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { cmd: "ls" } }, makeCtx("sid-1"));
		handlers.tool_execution_end(
			{ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: { content: [{ type: "text", text: "ok" }] }, isError: false },
			makeCtx("sid-1"),
		);
		handlers.message_end({ type: "message_end", message: assistant }, makeCtx("sid-1"));
		handlers.message_end({ type: "message_end", message: user }, makeCtx("sid-1"));
		handlers.turn_end({ type: "turn_end", message: { usage: { input: 1 }, durationMs: 9 } }, makeCtx("sid-1"));
		// 坏字段事件：不得崩溃、不得额外发帧
		handlers.message_update({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: 123 } }, makeCtx("sid-1"));

		await waitFor(() => s.hub.events.length === 6, { label: "extension events" });
		assert.deepEqual(
			s.hub.events.map((e) => e.event.type),
			["assistant_start", "thinking_delta", "text_delta", "tool_start", "tool_end", "turn_end"],
		);
		assert.deepEqual(
			s.hub.events.map((e) => e.relaySeq),
			[0, 1, 2, 3, 4, 5],
		);
		assert.equal(s.hub.events[0].sessionId, "sid-1");
		assert.equal(s.hub.events[0].event.turnIndex, 1);
		assert.equal(s.hub.events[0].event.messageIndex, 1);
		assert.equal(s.hub.events[0].event.blockIndex, null);
		assert.equal(s.hub.events[2].event.blockIndex, 1);
		assert.equal(s.hub.events[2].event.index, 1);
		assert.equal(s.hub.events[3].event.blockIndex, 2, "tool 块位置来自 toolcall_end");
		assert.equal(s.hub.events[4].event.blockIndex, 2);
		assert.equal("turnIndex" in s.hub.events[5].event, false, "turn_end 不带索引");
		assert.equal(
			s.hub.events.some((e) => e.event.type === "assistant_message" || e.event.type === "user_message"),
			false,
		);

		// shutdown 后断开且不再发帧
		handlers.session_shutdown({ reason: "quit" });
		await waitFor(() => !s.hub.activeConnections.has("sid-1"), { label: "extension stopped" });
		const countAfterStop = s.hub.events.length;
		handlers.turn_end({ type: "turn_end", message: { usage: null } }, makeCtx("sid-1"));
		await new Promise((resolve) => setTimeout(resolve, 60));
		assert.equal(s.hub.events.length, countAfterStop, "shutdown 后不再发送");
	} finally {
		for (const [key, value] of Object.entries(prevEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await s.cleanup();
	}
});

test("扩展 resume：带历史 user/assistant 条目按 hub 同口径种入计数器（活动路径优先）；空历史仍 0/0", async () => {
	const s = await setup({ sessionIds: ["sid-resume", "sid-resume-entries"] });
	const prevEnv = {
		PI_HUB_CONFIG_DIR: process.env.PI_HUB_CONFIG_DIR,
		PI_HUB_RELAY_SOCKET: process.env.PI_HUB_RELAY_SOCKET,
		PI_HUB: process.env.PI_HUB,
	};
	process.env.PI_HUB_CONFIG_DIR = s.env.PI_HUB_CONFIG_DIR;
	process.env.PI_HUB_RELAY_SOCKET = s.env.PI_HUB_RELAY_SOCKET;
	delete process.env.PI_HUB;
	try {
		const mod = await import(`../extensions/pi-hub-live-relay.ts?t=${Math.random()}`);
		const handlers = {};
		mod.default({ on: (event, cb) => (handlers[event] = cb) });
		const msgEntry = (role) => ({ type: "message", id: `${role}-${Math.random()}`, message: { role, content: [] } });
		const history = [
			{ type: "model_change", id: "m1" },
			msgEntry("user"),
			msgEntry("assistant"),
			{ type: "message", id: "tr1", message: { role: "toolResult", content: [] } },
			msgEntry("user"),
			msgEntry("assistant"),
		]; // 2 user + 2 assistant => seed (2,2)
		const otherBranch = [...history, msgEntry("user"), msgEntry("assistant"), msgEntry("user"), msgEntry("assistant")]; // (4,4)

		// ① 宿主有 getBranch：取活动路径（2,2），忽略其它分支条目
		const branchCtx = {
			mode: "tui",
			cwd: "/tmp/work",
			sessionManager: {
				getSessionId: () => "sid-resume",
				getCwd: () => "/tmp/work",
				getBranch: () => history,
				getEntries: () => otherBranch,
			},
		};
		handlers.session_start({ reason: "resume" }, branchCtx);
		await waitFor(() => s.hub.activeConnections.has("sid-resume"), { label: "resume active" });
		await new Promise((resolve) => setTimeout(resolve, 60));
		handlers.message_start({ type: "message_start", message: { role: "user", content: "q3" } }, branchCtx);
		handlers.message_start({ type: "message_start", message: { role: "assistant", content: [] } }, branchCtx);
		await waitFor(() => s.hub.events.length === 1, { label: "resumed assistant_start" });
		assert.equal(s.hub.events[0].event.type, "assistant_start");
		assert.equal(s.hub.events[0].event.turnIndex, 3, "历史 2 条 user 种入后新 turn=3");
		assert.equal(s.hub.events[0].event.messageIndex, 3, "历史 2 条 assistant 种入后新 message=3");
		assert.equal(s.hub.events[0].event.messageIndex > 3, false, "未把 user 计入 messageIndex（阴控）");
		handlers.session_shutdown({ reason: "test" });
		await waitFor(() => !s.hub.activeConnections.has("sid-resume"), { label: "resume stopped" });

		// ② 宿主只有 getEntries：同样按消息条目 seed（2,2）
		const entriesCtx = {
			mode: "tui",
			cwd: "/tmp/work",
			sessionManager: {
				getSessionId: () => "sid-resume-entries",
				getCwd: () => "/tmp/work",
				getEntries: () => history,
			},
		};
		handlers.session_start({ reason: "resume" }, entriesCtx);
		await waitFor(() => s.hub.activeConnections.has("sid-resume-entries"), { label: "resume entries active" });
		await new Promise((resolve) => setTimeout(resolve, 60));
		handlers.message_start({ type: "message_start", message: { role: "user", content: "q3" } }, entriesCtx);
		handlers.message_start({ type: "message_start", message: { role: "assistant", content: [] } }, entriesCtx);
		await waitFor(() => s.hub.events.length === 2, { label: "resumed entries assistant_start" });
		assert.equal(s.hub.events[1].event.turnIndex, 3);
		assert.equal(s.hub.events[1].event.messageIndex, 3);
		handlers.session_shutdown({ reason: "test" });
		await waitFor(() => !s.hub.activeConnections.has("sid-resume-entries"), { label: "resume entries stopped" });

		// ③ 空历史：仍从 0/0 起，首帧 (1,1)
		const emptyCtx = {
			mode: "tui",
			cwd: "/tmp/work",
			sessionManager: {
				getSessionId: () => "sid-resume",
				getCwd: () => "/tmp/work",
				getEntries: () => [],
			},
		};
		handlers.session_start({ reason: "startup" }, emptyCtx);
		await waitFor(() => s.hub.activeConnections.has("sid-resume"), { label: "empty resume active" });
		await new Promise((resolve) => setTimeout(resolve, 60));
		handlers.message_start({ type: "message_start", message: { role: "user" } }, emptyCtx);
		handlers.message_start({ type: "message_start", message: { role: "assistant", content: [] } }, emptyCtx);
		await waitFor(() => s.hub.events.length === 3, { label: "empty history assistant_start" });
		assert.equal(s.hub.events[2].event.turnIndex, 1);
		assert.equal(s.hub.events[2].event.messageIndex, 1);
		handlers.session_shutdown({ reason: "test" });
	} finally {
		for (const [key, value] of Object.entries(prevEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await s.cleanup();
	}
});

test("扩展 fail-open：无 listen.json / 无 hub socket 时启动和事件转发不抛、不阻断 TUI", async () => {
	const configDir = tmpDir("pi-relay-ext-failopen-");
	const emptyRuntime = tmpDir("pi-relay-ext-runtime-");
	const prevEnv = {
		PI_HUB_CONFIG_DIR: process.env.PI_HUB_CONFIG_DIR,
		PI_HUB_RELAY_SOCKET: process.env.PI_HUB_RELAY_SOCKET,
		XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
		PI_HUB: process.env.PI_HUB,
	};
	process.env.PI_HUB_CONFIG_DIR = configDir;
	delete process.env.PI_HUB_RELAY_SOCKET;
	process.env.XDG_RUNTIME_DIR = emptyRuntime;
	delete process.env.PI_HUB;
	try {
		const mod = await import(`../extensions/pi-hub-live-relay.ts?t=${Math.random()}`);
		const handlers = {};
		mod.default({ on: (event, cb) => (handlers[event] = cb) });
		const ctx = { mode: "tui", cwd: "/tmp/work", sessionManager: { getSessionId: () => "sid-none", getCwd: () => "/tmp/work" } };
		handlers.session_start({ reason: "startup" }, ctx);
		// 不抛、同步返回
		const assistant = { role: "assistant", content: [] };
		handlers.message_start({ type: "message_start", message: { role: "user" } }, ctx);
		handlers.message_start({ type: "message_start", message: assistant }, ctx);
		handlers.message_update({ type: "message_update", message: assistant, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" } }, ctx);
		handlers.turn_end({ type: "turn_end", message: {} }, ctx);
		await new Promise((resolve) => setTimeout(resolve, 50));
		handlers.session_shutdown({ reason: "quit" });
	} finally {
		for (const [key, value] of Object.entries(prevEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		fs.rmSync(configDir, { recursive: true, force: true });
		fs.rmSync(emptyRuntime, { recursive: true, force: true });
	}
});

test("control 平面：ops 协商 + control 幂等 + control_result/leaf_changed 上行 + 超长 text 截断", async () => {
	const s = await setup();
	const handled = [];
	let client;
	client = createRelayClient({
		sessionId: "sid-1",
		cwd: "/tmp/work",
		pid: 999,
		env: s.env,
		ops: ["rewind"],
		backoffMs: [30, 60, 120],
		pingIntervalMs: 60_000,
		readTimeoutMs: 60_000,
		onControl: async (frame) => {
			handled.push(frame);
			client.sendControlResult({
				requestId: frame.requestId,
				ok: true,
				entryId: frame.entryId,
				leafId: "leaf-after",
				text: "被撒的用户消息",
				unchanged: false,
				pin: true,
			});
			client.sendLeafChanged({ entryId: frame.entryId, leafId: "leaf-after" });
		},
	});
	try {
		assert.equal(client.sendControlResult({ requestId: "early", ok: true, entryId: "e", leafId: null, text: null }), false, "未连上时不上行");
		client.start();
		await waitFor(() => client.state().ready, { label: "ready ops" });
		assert.deepEqual(s.hub.hellos[0].ops, ["rewind"], "hello 声明 owner 支持的 ops");
		assert.deepEqual(client.state().ops, ["rewind"], "旧 hub 不回 ops 时沿用请求的 ops");

		assert.equal(s.hub.sendFrame({ v: 1, type: "control", requestId: "r1", op: "rewind", entryId: "u1" }), true);
		await waitFor(() => s.hub.controlResults.length === 1 && s.hub.leafChanges.length === 1, { label: "control r1" });
		assert.equal(handled.length, 1);
		assert.deepEqual(handled[0], { requestId: "r1", op: "rewind", entryId: "u1" });
		assert.equal(s.hub.controlResults[0].ok, true);
		assert.equal(s.hub.controlResults[0].leafId, "leaf-after");
		assert.equal(s.hub.controlResults[0].text, "被撒的用户消息");
		assert.equal(s.hub.controlResults[0].pin, true);
		assert.equal(s.hub.leafChanges[0].v, 1);
		assert.equal(s.hub.leafChanges[0].type, "leaf_changed");
		assert.equal(s.hub.leafChanges[0].entryId, "u1");
		assert.equal(s.hub.leafChanges[0].leafId, "leaf-after");

		// 同一 requestId 重发：不重跑 handler，回同一结果（幂等）
		s.hub.sendFrame({ v: 1, type: "control", requestId: "r1", op: "rewind", entryId: "u1" });
		await waitFor(() => s.hub.controlResults.length === 2, { label: "duplicate control r1" });
		assert.equal(handled.length, 1, "requestId 幂等：重复请求不重跑 owner handler");
		assert.equal(s.hub.controlResults[1].entryId, "u1");

		// 坏 control 帧（未知 op）忽略，不回调 handler
		s.hub.sendFrame({ v: 1, type: "control", requestId: "r-bad", op: "fork", entryId: "u1" });
		await new Promise((resolve) => setTimeout(resolve, 60));
		assert.equal(handled.length, 1, "非法 control 帧不触发 handler");

		// 超长 text：预发送截断到 ≤64KiB，不触发 frame_too_large 断连
		assert.equal(
			client.sendControlResult({
				requestId: "r-big",
				ok: true,
				entryId: "u1",
				leafId: null,
				text: "x".repeat(MAX_FRAME_BYTES + 2000),
			}),
			true,
		);
		await waitFor(() => s.hub.controlResults.some((r) => r.requestId === "r-big"), { label: "truncated control_result" });
		const big = s.hub.controlResults.find((r) => r.requestId === "r-big");
		assert.ok(big.text.length < MAX_FRAME_BYTES);
		assert.ok(big.text.endsWith("…[truncated]"), "超限 text 截断并带标记");
		const { _conn: _ignoredConn, ...bareBig } = big;
		assert.ok(frameByteLength(bareBig) <= MAX_FRAME_BYTES, "预发送截断保证线上帧 ≤64KiB");
		assert.equal(client.state().ready, true, "截断后连接保持 ready");
		assert.equal(s.hub.errors.length, 0, "没有触发 frame_too_large");
	} finally {
		client.stop();
		await s.cleanup();
	}
});

test("扩展 control 平面：hub rewind 控制帧 → owner navigateTree + 草稿守卫 + control_result/leaf_changed", async () => {
	const s = await setup({ sessionIds: ["sid-rewind"] });
	const prevEnv = {
		PI_HUB_CONFIG_DIR: process.env.PI_HUB_CONFIG_DIR,
		PI_HUB_RELAY_SOCKET: process.env.PI_HUB_RELAY_SOCKET,
		PI_HUB: process.env.PI_HUB,
	};
	process.env.PI_HUB_CONFIG_DIR = s.env.PI_HUB_CONFIG_DIR;
	process.env.PI_HUB_RELAY_SOCKET = s.env.PI_HUB_RELAY_SOCKET;
	delete process.env.PI_HUB;
	try {
		const mod = await import(`../extensions/pi-hub-live-relay.ts?t=${Math.random()}`);
		const handlers = {};
		const pins = [];
		const pi = {
			on(event, cb) {
				handlers[event] = cb;
				return undefined;
			},
			appendEntry: (type, data) => pins.push({ type, data }),
		};
		mod.default(pi);

		let leafId = "a1";
		const entries = [
			{ type: "message", id: "u1", parentId: null, message: { role: "user", content: "q1" } },
			{ type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: [] } },
		];
		let draft = "草稿";
		const navCalls = [];
		const makeCtx = () => ({
			mode: "tui",
			cwd: "/tmp/work",
			sessionManager: {
				getSessionId: () => "sid-rewind",
				getCwd: () => "/tmp/work",
				getEntries: () => entries,
				getBranch: () => entries,
				getLeafId: () => leafId,
			},
			navigateTree: async (entryId, opts) => {
				navCalls.push({ entryId, opts });
				leafId = entryId === "u1" ? null : entryId;
				return { cancelled: false };
			},
			isIdle: () => true,
			abort: () => {},
			waitForIdle: async () => {},
			hasPendingMessages: () => false,
			ui: { getEditorText: () => draft, setEditorText: () => {} },
		});

		handlers.session_start({ reason: "startup" }, makeCtx());
		await waitFor(() => s.hub.hellos.length === 1, { label: "rewind ext hello" });
		await waitFor(() => s.hub.activeConnections.has("sid-rewind"), { label: "rewind ext ready" });
		await new Promise((resolve) => setTimeout(resolve, 60));
		assert.deepEqual(s.hub.hellos[0].ops, ["rewind"], "宿主有 navigateTree ⇒ hello 声明 rewind");

		// 1) 非空草稿 → busy，零导航（不覆盖用户草稿）
		s.hub.sendFrame({ v: 1, type: "control", requestId: "rw-1", op: "rewind", entryId: "u1" }, "sid-rewind");
		await waitFor(() => s.hub.controlResults.length === 1, { label: "draft busy" });
		assert.equal(s.hub.controlResults[0].ok, false);
		assert.equal(s.hub.controlResults[0].error.code, "busy");
		assert.equal(navCalls.length, 0);
		assert.equal(pins.length, 0);

		// 2) 清空草稿 → 成功：原地换叶 + pin(at=实际 leafId) + control_result + leaf_changed
		draft = "";
		s.hub.sendFrame({ v: 1, type: "control", requestId: "rw-2", op: "rewind", entryId: "u1" }, "sid-rewind");
		await waitFor(() => s.hub.controlResults.length === 2, { label: "rewind ok" });
		const res = s.hub.controlResults[1];
		assert.equal(res.ok, true);
		assert.equal(res.requestId, "rw-2");
		assert.equal(res.leafId, null);
		assert.equal(res.text, "q1");
		assert.equal(res.pin, true);
		assert.deepEqual(navCalls, [{ entryId: "u1", opts: { summarize: false } }]);
		assert.deepEqual(pins, [{ type: "pi-undo-pin", data: { v: 1, at: null } }]);
		await waitFor(() => s.hub.leafChanges.length === 1, { label: "leaf_changed" });
		assert.equal(s.hub.leafChanges[0].entryId, "u1");
		assert.equal(s.hub.leafChanges[0].leafId, null);

		// 3) 目标不存在 → not_found
		s.hub.sendFrame({ v: 1, type: "control", requestId: "rw-3", op: "rewind", entryId: "ghost" }, "sid-rewind");
		await waitFor(() => s.hub.controlResults.length === 3, { label: "not_found" });
		assert.equal(s.hub.controlResults[2].ok, false);
		assert.equal(s.hub.controlResults[2].error.code, "not_found");
	} finally {
		for (const [key, value] of Object.entries(prevEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await s.cleanup();
	}
});
