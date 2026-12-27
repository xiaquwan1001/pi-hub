/**
 * Real Unix-socket fake hub implementing the minimal relay ingress contract from
 * HUB-CONTRACT.md §1.2–§1.3. Used by integration tests (positive + negative controls).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export const MAX_FRAME_BYTES = 65536;

export function waitFor(predicate, { timeoutMs = 3000, intervalMs = 5, label = "condition" } = {}) {
	return new Promise((resolve, reject) => {
		const started = Date.now();
		const tick = () => {
			let value;
			try {
				value = predicate();
			} catch (error) {
				reject(error);
				return;
			}
			if (value) {
				resolve(value);
				return;
			}
			if (Date.now() - started >= timeoutMs) {
				reject(new Error(`timeout waiting for ${label} after ${timeoutMs}ms`));
				return;
			}
			setTimeout(tick, intervalMs).unref?.();
		};
		tick();
	});
}

function tokensEqual(got, want) {
	if (typeof got !== "string" || typeof want !== "string") return false;
	const a = Buffer.from(got, "utf8");
	const b = Buffer.from(want, "utf8");
	if (a.length !== b.length) return false;
	return crypto.timingSafeEqual(a, b);
}

/**
 * Start a fake hub relay ingress.
 * @param {{
 *   dir?: string,
 *   token?: string,
 *   tokenFile?: string,
 *   sessionIds?: string[],
 *   helloTimeoutMs?: number,
 *   maxFrameBytes?: number,
 *   ackOnPing?: boolean,
 *   autoAckIntervalMs?: number,
 * }} options
 */
export async function startFakeHub(options = {}) {
	const dir = options.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-relay-fake-"));
	fs.chmodSync(dir, 0o700);
	const socketPath = path.join(dir, "relay.sock");
	const known = new Set(options.sessionIds ?? ["sid-1"]);
	const maxFrameBytes = options.maxFrameBytes ?? MAX_FRAME_BYTES;
	const helloTimeoutMs = options.helloTimeoutMs ?? 5000;
	const ackOnPing = options.ackOnPing !== false;
	const state = {
		dir,
		socketPath,
		hellos: [],
		events: [],
		pings: [],
		errors: [],
		controlResults: [],
		leafChanges: [],
		connections: [],
		active: new Map(),
		epochCounter: 0,
		ackOnPing,
		maxFrameBytes,
		closed: false,
		extraConnections: [],
	};

	function expectedToken() {
		if (options.tokenFile) {
			try {
				return fs.readFileSync(options.tokenFile, "utf8").trim();
			} catch {
				return null;
			}
		}
		return options.token ?? null;
	}

	function line(frame) {
		return `${JSON.stringify(frame)}\n`;
	}

	function recordError(code, message) {
		state.errors.push({ code, message });
	}

	function reject(conn, code, message) {
		recordError(code, message);
		const payload = line({ v: 1, type: "error", code, message });
		try {
			conn.sock.end(payload);
		} catch {
			/* ignore */
		}
	}

	function rejectTooLarge(conn) {
		if (conn.closed || conn.tooLarge) return;
		conn.tooLarge = true;
		recordError("frame_too_large", `frame exceeds ${maxFrameBytes} bytes`);
		try {
			conn.sock.end(line({ v: 1, type: "error", code: "frame_too_large", message: `frame exceeds ${maxFrameBytes} bytes` }));
		} catch {
			/* ignore */
		}
	}

	function handleHello(conn, msg) {
		state.hellos.push(msg);
		if (msg.v !== 1 || msg.relayVersion !== 1) {
			reject(conn, "bad_version", "hello must use v=1 and relayVersion=1");
			return;
		}
		const want = expectedToken();
		if (!tokensEqual(msg.token, want)) {
			reject(conn, "bad_token", "relay token mismatch");
			return;
		}
		if (typeof msg.sessionId !== "string" || !known.has(msg.sessionId)) {
			reject(conn, "unknown_session", `unknown or non-attachable session: ${msg.sessionId}`);
			return;
		}
		const existing = state.active.get(msg.sessionId);
		if (existing) {
			reject(conn, "relay_busy", `session ${msg.sessionId} already has an active relay connection (pid ${existing.hello?.pid ?? "?"})`);
			return;
		}
		conn.hello = msg;
		conn.helloDone = true;
		conn.sessionId = msg.sessionId;
		conn.ready = true;
		state.epochCounter += 1;
		conn.epoch = state.epochCounter;
		state.active.set(msg.sessionId, conn);
		if (conn.helloTimeout) {
			clearTimeout(conn.helloTimeout);
			conn.helloTimeout = null;
		}
		conn.sock.write(
			line({
				v: 1,
				type: "ready",
				sessionId: msg.sessionId,
				epoch: conn.epoch,
				maxFrameBytes,
				replayWindow: 0,
			}),
		);
	}

	function handleEvent(conn, msg) {
		state.events.push({ ...msg, _epoch: conn.epoch, _conn: conn.id });
		if (Number.isInteger(msg.relaySeq)) conn.lastSeq = msg.relaySeq;
	}

	function processLine(conn, text) {
		if (conn.closed) return;
		let msg;
		try {
			msg = JSON.parse(text);
		} catch {
			conn.sock.destroy();
			return;
		}
		if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
			conn.sock.destroy();
			return;
		}
		if (!conn.helloDone) {
			if (msg.type !== "hello") {
				reject(conn, "bad_version", "first frame must be hello");
				return;
			}
			handleHello(conn, msg);
			return;
		}
		if (msg.type === "event") {
			handleEvent(conn, msg);
			return;
		}
		if (msg.type === "ping") {
			state.pings.push({ ...msg, _conn: conn.id });
			if (state.ackOnPing) {
				conn.sock.write(line({ v: 1, type: "ack", relaySeq: conn.lastSeq ?? 0 }));
			}
			return;
		}
		if (msg.type === "control_result") {
			state.controlResults.push({ ...msg, _conn: conn.id });
			return;
		}
		if (msg.type === "leaf_changed") {
			state.leafChanges.push({ ...msg, _conn: conn.id });
			return;
		}
		// Unknown frame types: ignored for forward compatibility.
	}

	function onSocket(sock) {
		const conn = {
			id: state.connections.length + 1,
			sock,
			buffer: "",
			helloDone: false,
			ready: false,
			closed: false,
			tooLarge: false,
			hello: null,
			sessionId: null,
			epoch: null,
			lastSeq: null,
			helloTimeout: null,
		};
		state.connections.push(conn);
		conn.helloTimeout = setTimeout(() => {
			if (!conn.helloDone && !conn.closed) {
				conn.closed = true;
				try {
					sock.destroy();
				} catch {
					/* ignore */
				}
			}
		}, helloTimeoutMs);
		conn.helloTimeout.unref?.();

		const cleanup = () => {
			if (conn.closed) return;
			conn.closed = true;
			conn.ready = false;
			if (conn.helloTimeout) clearTimeout(conn.helloTimeout);
			if (conn.sessionId && state.active.get(conn.sessionId) === conn) state.active.delete(conn.sessionId);
		};
		sock.on("close", cleanup);
		sock.on("error", cleanup);
		sock.on("data", (chunk) => {
			if (conn.closed) return;
			conn.buffer += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
			for (;;) {
				const nl = conn.buffer.indexOf("\n");
				if (nl === -1) break;
				const raw = conn.buffer.slice(0, nl).replace(/\r$/, "");
				conn.buffer = conn.buffer.slice(nl + 1);
				if (!raw.trim()) continue;
				if (Buffer.byteLength(raw, "utf8") > maxFrameBytes) {
					rejectTooLarge(conn);
					return;
				}
				processLine(conn, raw);
				if (conn.closed || conn.tooLarge) return;
			}
			if (Buffer.byteLength(conn.buffer, "utf8") > maxFrameBytes) rejectTooLarge(conn);
		});
	}

	const server = net.createServer({ allowHalfOpen: false }, onSocket);
	await new Promise((resolve, reject) => {
		const onError = (error) => {
			server.off("listening", onListening);
			reject(error);
		};
		const onListening = () => {
			server.off("error", onError);
			resolve();
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(socketPath);
	});
	fs.chmodSync(socketPath, 0o600);

	return {
		...state,
		get activeConnections() {
			return state.active;
		},
		/** Current active socket for a session (or undefined). */
		activeSocket(sessionId = "sid-1") {
			return state.active.get(sessionId)?.sock;
		},
		/** Send one frame from hub to the active owner connection (simulates hub → owner control). */
		sendFrame(frame, sessionId = "sid-1") {
			const conn = state.active.get(sessionId);
			if (!conn || conn.closed) return false;
			try {
				conn.sock.write(line(frame));
				return true;
			} catch {
				return false;
			}
		},
		/** Force-close the active connection for a session (simulates hub recycle / disconnect). */
		dropActive(sessionId = "sid-1") {
			const conn = state.active.get(sessionId);
			if (!conn) return false;
			state.active.delete(sessionId);
			try {
				conn.sock.destroy();
			} catch {
				/* ignore */
			}
			return true;
		},
		/** Close the listening server and destroy all sockets (idempotent). */
		async close() {
			if (state.closed) return;
			state.closed = true;
			for (const conn of state.connections) {
				try {
					conn.sock.destroy();
				} catch {
					/* ignore */
				}
			}
			state.active.clear();
			await new Promise((resolve) => server.close(() => resolve()));
			try {
				fs.unlinkSync(socketPath);
			} catch {
				/* ignore */
			}
		},
	};
}

/**
 * Raw Unix-socket JSONL client for handshake/negative-control tests.
 */
export async function connectRaw(socketPath) {
	const socket = net.createConnection({ path: socketPath });
	const lines = [];
	const waiters = [];
	let buffer = "";
	let closed = false;
	const closeWaiters = [];
	socket.on("data", (chunk) => {
		buffer += chunk.toString("utf8");
		for (;;) {
			const nl = buffer.indexOf("\n");
			if (nl === -1) break;
			const text = buffer.slice(0, nl).replace(/\r$/, "");
			buffer = buffer.slice(nl + 1);
			if (!text.trim()) continue;
			let parsed;
			try {
				parsed = JSON.parse(text);
			} catch {
				parsed = { _raw: text };
			}
			lines.push(parsed);
			const pending = waiters.splice(0);
			for (const resolve of pending) resolve(parsed);
		}
	});
	socket.on("error", () => {});
	socket.on("close", () => {
		closed = true;
		for (const resolve of closeWaiters.splice(0)) resolve();
	});
	await new Promise((resolve, reject) => {
		socket.once("connect", resolve);
		socket.once("error", reject);
	});
	const api = {
		socket,
		lines,
		send(objOrString) {
			const text = typeof objOrString === "string" ? objOrString : JSON.stringify(objOrString);
			socket.write(`${text}\n`);
		},
		nextLine({ timeoutMs = 2000 } = {}) {
			const existing = lines.shift();
			if (existing !== undefined) return Promise.resolve(existing);
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("timeout waiting for line")), timeoutMs);
				waiters.push((value) => {
					clearTimeout(timer);
					const index = lines.indexOf(value);
					if (index >= 0) lines.splice(index, 1);
					resolve(value);
				});
			});
		},
		waitClosed({ timeoutMs = 2000 } = {}) {
			if (closed) return Promise.resolve();
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("timeout waiting for close")), timeoutMs);
				closeWaiters.push(() => {
					clearTimeout(timer);
					resolve();
				});
			});
		},
		get closed() {
			return closed;
		},
		close() {
			try {
				socket.destroy();
			} catch {
				/* ignore */
			}
		},
	};
	return api;
}
