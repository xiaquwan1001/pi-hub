/**
 * Owner-side live relay client (HUB-CONTRACT.md §1.2–§1.4).
 *
 * - Connects to the local hub relay Unix socket only (same uid, dir 0700 / socket 0600 checked
 *   before every connect attempt).
 * - Reads the relay token on every connect attempt (token rotation takes effect on reconnect;
 *   no TUI restart). Tokens are never logged or kept in exposed state.
 * - Handshake: hello on connect within 5s; ready{epoch,maxFrameBytes,replayWindow}; error frames
 *   are recorded and close the connection.
 * - relaySeq starts at 0 on every connection and increases monotonically; reconnect gets a new
 *   epoch from hub. No local queue: events while disconnected/not-ready are dropped.
 * - Backpressure / write failure disconnects immediately (never buffers frames).
 * - Failure backoff: 1s -> 2s -> 5s (non-blocking, unref'd timers); reset to 1s after ready.
 * - Heartbeat: sends ping periodically; accepts ack; 60s without any inbound frame/ack disconnects.
 */
import net from "node:net";

import { checkSocketPath, resolveRelaySocket, resolveRelayToken } from "./discovery.mjs";
import {
	CONTROL_ERROR_CODES,
	MAX_FRAME_BYTES,
	RELAY_PROTOCOL_VERSION,
	RELAY_VERSION,
	REPLAY_WINDOW,
	buildControlResultFrame,
	buildEventFrame,
	buildHello,
	buildLeafChangedFrame,
	buildPingFrame,
	encodeFrame,
	frameByteLength,
	normalizeOps,
	parseFrame,
	validateRelayFrame,
} from "./protocol.mjs";

export const DEFAULT_BACKOFF_MS = Object.freeze([1000, 2000, 5000]);
export const PING_INTERVAL_MS = 15_000;
export const READ_TIMEOUT_MS = 60_000;
export const HELLO_TIMEOUT_MS = 5_000;
/** Inbound frame buffer hard guard (a broken peer must not grow memory unboundedly). */
const MAX_INBOUND_BUFFER_BYTES = MAX_FRAME_BYTES * 4;
/** Idempotency cache size for control requestIds (hub serializes per session; cache guards retries). */
const CONTROL_CACHE_MAX = 32;

const defaultScheduler = {
	setTimeout(fn, ms) {
		const timer = globalThis.setTimeout(fn, ms);
		timer.unref?.();
		return timer;
	},
	clearTimeout(timer) {
		if (timer !== null && timer !== undefined) globalThis.clearTimeout(timer);
	},
	setInterval(fn, ms) {
		const timer = globalThis.setInterval(fn, ms);
		timer.unref?.();
		return timer;
	},
	clearInterval(timer) {
		if (timer !== null && timer !== undefined) globalThis.clearInterval(timer);
	},
};

function positiveDelayList(value) {
	if (!Array.isArray(value) || value.length === 0) return DEFAULT_BACKOFF_MS;
	const out = value.filter((n) => typeof n === "number" && Number.isFinite(n) && n > 0);
	return out.length > 0 ? out : DEFAULT_BACKOFF_MS;
}

function positiveMs(value, fallback) {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

const MAX_ARG_STRING_BYTES = 1024;

/** Recursively cap string values while keeping the args shape (object/array/primitive). */
function truncateArgStrings(value, maxBytes = MAX_ARG_STRING_BYTES) {
	if (typeof value === "string") {
		if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
		let out = value.slice(0, maxBytes);
		while (out.length > 0 && Buffer.byteLength(out, "utf8") > maxBytes) out = out.slice(0, -1);
		return out;
	}
	if (Array.isArray(value)) return value.map((item) => truncateArgStrings(item, maxBytes));
	if (value !== null && typeof value === "object") {
		const out = {};
		for (const [key, item] of Object.entries(value)) out[key] = truncateArgStrings(item, maxBytes);
		return out;
	}
	return value;
}

/**
 * Pre-send 64KiB self-check. A too-large `tool_start` degrades locally (truncated arg strings,
 * then `args:null`, keeping a valid event shape); if it still cannot fit, returns null so the
 * frame is dropped instead of tripping hub `frame_too_large` and disconnecting the stream.
 */
function fitFrameToLimit(frame, maxBytes) {
	if (frameByteLength(frame) <= maxBytes) return frame;
	const event = frame?.event;
	if (!event || event.type !== "tool_start") return null;
	const candidates = [];
	if (event.args !== null && event.args !== undefined) {
		candidates.push({ ...event, args: truncateArgStrings(event.args) });
	}
	candidates.push({ ...event, args: null });
	for (const candidate of candidates) {
		const next = { ...frame, event: candidate };
		if (frameByteLength(next) <= maxBytes) return next;
	}
	return null;
}

/**
 * Create a relay client. Throws only on a missing/invalid sessionId; all runtime failures are
 * swallowed and turned into fail-open retries.
 */
export function createRelayClient(options = {}) {
	const sessionId = options.sessionId;
	if (typeof sessionId !== "string" || !sessionId) throw new TypeError("relay client requires a non-empty sessionId");
	const env = options.env ?? process.env;
	const pid = Number.isInteger(options.pid) ? options.pid : process.pid;
	const cwd = typeof options.cwd === "string" ? options.cwd : process.cwd();
	const relayVersion = options.relayVersion ?? RELAY_VERSION;
	const backoffMs = positiveDelayList(options.backoffMs);
	const pingIntervalMs = positiveMs(options.pingIntervalMs, PING_INTERVAL_MS);
	const readTimeoutMs = positiveMs(options.readTimeoutMs, READ_TIMEOUT_MS);
	const hellotimeoutMs = positiveMs(options.helloTimeoutMs, HELLO_TIMEOUT_MS);
	const connectImpl = typeof options.connect === "function" ? options.connect : (socketPath) => net.createConnection({ path: socketPath });
	const timers = { ...defaultScheduler, ...(options.scheduler ?? {}) };
	const now = typeof options.now === "function" ? options.now : () => Date.now();
	const onReady = typeof options.onReady === "function" ? options.onReady : null;
	const onError = typeof options.onError === "function" ? options.onError : null;
	const onAck = typeof options.onAck === "function" ? options.onAck : null;
	const onControl = typeof options.onControl === "function" ? options.onControl : null;
	const requestedOps = normalizeOps(options.ops);
	const controlCache = new Map();
	const controlInFlight = new Set();

	const state = {
		stopped: true,
		socketPath: null,
		ready: false,
		epoch: null,
		maxFrameBytes: MAX_FRAME_BYTES,
		replayWindow: REPLAY_WINDOW,
		requestedOps,
		readyOps: null,
		relaySeq: 0,
		attempt: 0,
		lastError: null,
		lastAckSeq: null,
		socket: null,
		buffer: "",
		reconnectTimer: null,
		helloTimer: null,
		pingTimer: null,
		readTimer: null,
	};

	function clearSocketTimers() {
		timers.clearTimeout(state.helloTimer);
		timers.clearTimeout(state.readTimer);
		timers.clearInterval(state.pingTimer);
		state.helloTimer = null;
		state.pingTimer = null;
		state.readTimer = null;
	}

	function scheduleReconnect(reason) {
		if (state.stopped || state.reconnectTimer !== null) return;
		const delay = backoffMs[Math.min(state.attempt, backoffMs.length - 1)];
		state.attempt += 1;
		if (!state.lastError) state.lastError = { code: reason ?? "disconnected", message: reason ?? "disconnected" };
		state.reconnectTimer = timers.setTimeout(() => {
			state.reconnectTimer = null;
			if (!state.stopped) connectNow();
		}, delay);
	}

	/** Tear down the current socket (idempotent per socket) and schedule a backoff reconnect. */
	function dropSocket(sock, reason) {
		if (sock !== state.socket) return;
		state.socket = null;
		state.ready = false;
		state.buffer = "";
		clearSocketTimers();
		try {
			sock.destroy();
		} catch {
			/* ignore */
		}
		if (!state.stopped) scheduleReconnect(reason);
	}

	function rawWrite(sock, line) {
		if (sock !== state.socket) return false;
		try {
			const ok = sock.write(line);
			if (ok === false) {
				state.lastError = { code: "backpressure", message: "socket write buffer full" };
				dropSocket(sock, "backpressure");
				return false;
			}
			return true;
		} catch (error) {
			state.lastError = { code: "write_failed", message: String(error?.message ?? error) };
			dropSocket(sock, "write_failed");
			return false;
		}
	}

	/** Ops negotiated on the current ready connection (ready.ops when given, else requested). */
	function activeOps() {
		return state.readyOps ?? state.requestedOps;
	}

	/** Fit a control_result frame under the byte cap by truncating `text` (never drops the result). */
	function fitControlResult(resultFrame, maxBytes) {
		if (frameByteLength(resultFrame) <= maxBytes) return resultFrame;
		if (resultFrame?.ok !== true || typeof resultFrame.text !== "string") return null;
		const marker = "\n…[truncated]";
		let lo = 0;
		let hi = Buffer.byteLength(resultFrame.text, "utf8");
		let best = null;
		while (lo <= hi) {
			const mid = (lo + hi) >> 1;
			let cut = resultFrame.text;
			while (Buffer.byteLength(cut, "utf8") > mid) cut = cut.slice(0, -1);
			const candidate = { ...resultFrame, text: cut + marker };
			if (frameByteLength(candidate) <= maxBytes) {
				best = candidate;
				lo = mid + 1;
			} else {
				hi = mid - 1;
			}
		}
		return best;
	}

	function resetReadTimer(sock) {
		if (!state.ready || sock !== state.socket) return;
		timers.clearTimeout(state.readTimer);
		state.readTimer = null;
		state.readTimer = timers.setTimeout(() => {
			state.readTimer = null;
			if (sock !== state.socket || !state.ready) return;
			state.lastError = { code: "read_timeout", message: `${readTimeoutMs}ms without any frame or ack` };
			dropSocket(sock, "read_timeout");
		}, readTimeoutMs);
	}

	function startHeartbeat(sock) {
		timers.clearInterval(state.pingTimer);
		state.pingTimer = null;
		if (pingIntervalMs > 0) {
			state.pingTimer = timers.setInterval(() => {
				if (sock !== state.socket || !state.ready) return;
				rawWrite(sock, encodeFrame(buildPingFrame()));
			}, pingIntervalMs);
		}
		resetReadTimer(sock);
	}

	function handleFrame(sock, frame) {
		switch (frame.type) {
			case "ready": {
				if (frame.sessionId !== sessionId) {
					state.lastError = { code: "ready_session_mismatch", message: "ready.sessionId does not match hello.sessionId" };
					dropSocket(sock, "ready_session_mismatch");
					return;
				}
				if (
					!Number.isInteger(frame.epoch) ||
					frame.epoch < 1 ||
					!Number.isInteger(frame.maxFrameBytes) ||
					frame.maxFrameBytes <= 0 ||
					!Number.isInteger(frame.replayWindow) ||
					frame.replayWindow < 0
				) {
					state.lastError = { code: "bad_ready", message: "ready frame has invalid fields" };
					dropSocket(sock, "bad_ready");
					return;
				}
				state.epoch = frame.epoch;
				state.maxFrameBytes = frame.maxFrameBytes;
				state.replayWindow = frame.replayWindow;
				state.readyOps = Array.isArray(frame.ops) ? normalizeOps(frame.ops) : null;
				state.ready = true;
				state.attempt = 0;
				state.lastError = null;
				timers.clearTimeout(state.helloTimer);
				state.helloTimer = null;
				startHeartbeat(sock);
				if (onReady) {
					try {
						onReady({
							epoch: state.epoch,
							maxFrameBytes: state.maxFrameBytes,
							replayWindow: state.replayWindow,
							ops: activeOps(),
						});
					} catch {
						/* consumer callback failures must not kill the relay */
					}
				}
				return;
			}
			case "control": {
				// hub → owner request: requestId idempotency + at most one in-flight handler.
				if (validateRelayFrame(frame).length > 0) return;
				if (!onControl) {
					sendControlResult({
						requestId: frame.requestId,
						ok: false,
						op: frame.op,
						error: { code: "no_host_api", message: "owner has no control handler" },
					});
					return;
				}
				const cached = controlCache.get(frame.requestId);
				if (cached) {
					rawWrite(sock, cached);
					return;
				}
				if (controlInFlight.has(frame.requestId)) return;
				controlInFlight.add(frame.requestId);
				let handled;
				try {
					handled = onControl({ requestId: frame.requestId, op: frame.op, entryId: frame.entryId });
				} catch {
					handled = null;
				}
				Promise.resolve(handled).catch(() => {
					// A throwing handler must still answer hub (never leave the request unconfirmed).
					sendControlResult({
						requestId: frame.requestId,
						ok: false,
						op: frame.op,
						error: { code: "busy", message: "owner control handler failed" },
					});
				});
				return;
			}
			case "ack": {
				if (Number.isInteger(frame.relaySeq) && frame.relaySeq >= 0) {
					state.lastAckSeq = frame.relaySeq;
					resetReadTimer(sock);
					if (onAck) {
						try {
							onAck(frame.relaySeq);
						} catch {
							/* ignore */
						}
					}
				}
				return;
			}
			case "error": {
				const code = typeof frame.code === "string" && frame.code ? frame.code : "hub_error";
				const message = typeof frame.message === "string" ? frame.message : "";
				state.lastError = { code, message };
				if (onError) {
					try {
						onError({ code, message });
					} catch {
						/* ignore */
					}
				}
				dropSocket(sock, code);
				return;
			}
			default:
				// ping / unknown future frame types are ignored (forward compatible).
				return;
		}
	}

	function onData(sock, chunk) {
		if (sock !== state.socket) return;
		state.buffer += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
		resetReadTimer(sock);
		for (;;) {
			const nl = state.buffer.indexOf("\n");
			if (nl === -1) break;
			const line = state.buffer.slice(0, nl).replace(/\r$/, "");
			state.buffer = state.buffer.slice(nl + 1);
			if (!line.trim()) continue;
			const parsed = parseFrame(line);
			if (!parsed.ok) continue; // tolerate malformed/unknown inbound lines without crashing
			handleFrame(sock, parsed.frame);
			if (sock !== state.socket) return;
		}
		if (Buffer.byteLength(state.buffer, "utf8") > MAX_INBOUND_BUFFER_BYTES) {
			state.lastError = { code: "inbound_too_large", message: "inbound buffer exceeded guard" };
			dropSocket(sock, "inbound_too_large");
		}
	}

	function attachSocket(sock, tokenInfo) {
		sock.on("connect", () => {
			if (sock !== state.socket) return;
			const hello = buildHello({
			token: tokenInfo.token,
			sessionId,
			pid,
			cwd,
			relayVersion,
			...(requestedOps.length > 0 ? { ops: requestedOps } : {}),
		});
			if (!rawWrite(sock, encodeFrame(hello))) return;
			state.helloTimer = timers.setTimeout(() => {
				state.helloTimer = null;
				if (sock !== state.socket || state.ready) return;
				state.lastError = { code: "hello_timeout", message: `no ready within ${hellotimeoutMs}ms` };
				dropSocket(sock, "hello_timeout");
			}, hellotimeoutMs);
		});
		sock.on("data", (chunk) => onData(sock, chunk));
		sock.on("error", (error) => {
			if (sock !== state.socket) return;
			state.lastError = { code: String(error?.code ?? "socket_error"), message: String(error?.message ?? error) };
			dropSocket(sock, state.lastError.code);
		});
		sock.on("end", () => {
			if (sock === state.socket) dropSocket(sock, state.lastError?.code ?? "ended");
		});
		sock.on("close", () => {
			if (sock === state.socket) dropSocket(sock, state.lastError?.code ?? "closed");
		});
	}

	function connectNow() {
		if (state.stopped || state.socket) return;
		let socketPath;
		try {
			socketPath = resolveRelaySocket(env);
		} catch (error) {
			state.lastError = { code: "discovery_failed", message: String(error?.message ?? error) };
			scheduleReconnect("discovery_failed");
			return;
		}
		state.socketPath = socketPath;
		const safety = checkSocketPath(socketPath);
		if (!safety.ok) {
			state.lastError = { code: "socket_unsafe", message: safety.reason };
			scheduleReconnect("socket_unsafe");
			return;
		}
		const tokenInfo = resolveRelayToken(env);
		if (!tokenInfo) {
			state.lastError = { code: "no_token", message: "relay token file missing or unsafe" };
			scheduleReconnect("no_token");
			return;
		}
		let sock;
		try {
			sock = connectImpl(socketPath);
		} catch (error) {
			state.lastError = { code: "connect_failed", message: String(error?.message ?? error) };
			scheduleReconnect("connect_failed");
			return;
		}
		state.socket = sock;
		state.ready = false;
		state.relaySeq = 0;
		state.readyOps = null;
		state.buffer = "";
		attachSocket(sock, tokenInfo);
	}

	/**
	 * Answer a control request. The first call for a requestId is written and cached (duplicate
	 * requestId resends the same frame without re-running the handler).
	 */
	function sendControlResult(result = {}) {
		if (state.stopped || !state.socket) return false;
		const { requestId } = result;
		if (typeof requestId !== "string" || !requestId) return false;
		controlInFlight.delete(requestId);
		const error = result.ok
			? undefined
			: {
					code: CONTROL_ERROR_CODES.includes(result?.error?.code) ? result.error.code : "bad_request",
					message: String(result?.error?.message ?? ""),
				};
		let frame;
		try {
			frame = buildControlResultFrame({
				requestId,
				ok: Boolean(result.ok),
				op: result.op ?? "rewind",
				entryId: result.entryId,
				leafId: result.leafId,
				text: result.text,
				unchanged: result.unchanged,
				pin: result.pin,
				error,
			});
		} catch {
			return false;
		}
		if (validateRelayFrame(frame).length > 0) return false;
		const fitted = fitControlResult(frame, state.maxFrameBytes || MAX_FRAME_BYTES);
		if (!fitted) return false;
		let line;
		try {
			line = encodeFrame(fitted);
		} catch {
			return false;
		}
		controlCache.set(requestId, line);
		if (controlCache.size > CONTROL_CACHE_MAX) {
			const oldest = controlCache.keys().next().value;
			if (oldest !== undefined) controlCache.delete(oldest);
		}
		if (!state.ready) return false;
		return rawWrite(state.socket, line);
	}

	/** Notify hub that the owner process moved its active leaf (overlay for attach /history). */
	function sendLeafChanged({ entryId, leafId } = {}) {
		if (state.stopped || !state.ready || !state.socket) return false;
		if (typeof entryId !== "string" || !entryId) return false;
		let frame;
		try {
			frame = buildLeafChangedFrame({ entryId, leafId });
		} catch {
			return false;
		}
		if (validateRelayFrame(frame).length > 0) return false;
		try {
			return rawWrite(state.socket, encodeFrame(frame));
		} catch {
			return false;
		}
	}

	return {
		start() {
			if (!state.stopped) return;
			state.stopped = false;
			connectNow();
		},
		stop() {
			if (state.stopped) return;
			state.stopped = true;
			state.ready = false;
			const sock = state.socket;
			state.socket = null;
			state.buffer = "";
			timers.clearTimeout(state.reconnectTimer);
			state.reconnectTimer = null;
			clearSocketTimers();
			if (sock) {
				try {
					sock.destroy();
				} catch {
					/* ignore */
				}
			}
		},
		/**
		 * Send one relay event payload on the current ready connection. Dropped (return false, no
		 * queue) when disconnected/not ready; a failed/backpressured write disconnects immediately.
		 */
		sendControlResult,
		sendLeafChanged,
		sendEvent(event) {
			if (state.stopped || !state.ready || !state.socket) return false;
			const seq = state.relaySeq;
			let line;
			try {
				const ts = new Date(now()).toISOString();
				const frame = fitFrameToLimit(
					buildEventFrame({ sessionId, relaySeq: seq, ts, event }),
					MAX_FRAME_BYTES,
				);
				if (!frame) return false; // dropped locally: never emits a >64KiB line
				line = encodeFrame(frame);
			} catch {
				return false;
			}
			state.relaySeq += 1;
			return rawWrite(state.socket, line);
		},
		/** Snapshot for tests/diagnostics; never contains the token. */
		state() {
			return {
				stopped: state.stopped,
				socketPath: state.socketPath,
				connected: Boolean(state.socket),
				ready: state.ready,
				epoch: state.epoch,
				maxFrameBytes: state.maxFrameBytes,
				replayWindow: state.replayWindow,
				ops: activeOps(),
				relaySeq: state.relaySeq,
				attempt: state.attempt,
				lastError: state.lastError,
				lastAckSeq: state.lastAckSeq,
			};
		},
	};
}
