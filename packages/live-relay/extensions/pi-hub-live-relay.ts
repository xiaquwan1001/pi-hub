/**
 * pi-hub-live-relay extension entry (thin host adapter).
 *
 * On a desktop TUI session it starts a local Unix-socket relay client and forwards the frozen
 * attach-relay event subset generated from pi extension events. All logic lives in `../src/*.mjs`
 * (protocol, discovery, index mapping, client). Fail-open: no relay socket / no token / errors
 * never throw into the TUI; events are silently dropped and the client backs off asynchronously.
 *
 * Only TUI sessions relay: hub-spawned live sessions (`PI_HUB=1`) and non-TUI modes are skipped.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { countersFromEntries, createIndexTracker, type IndexTracker } from "../src/relay-events.mjs";
import { createRelayClient, type RelayClient } from "../src/relay-client.mjs";
import { executeRewind } from "../src/rewind.mjs";

interface ActiveRelay {
	client: RelayClient;
	tracker: IndexTracker;
	sessionId: string;
}

let active: ActiveRelay | null = null;
/** Latest event ctx (for host session-control calls from the async control callback). */
let latestCtx: ExtensionContext | null = null;

function stopActive(): void {
	const current = active;
	active = null;
	latestCtx = null;
	if (!current) return;
	try {
		current.client.stop();
	} catch {
		/* fail-open */
	}
}

function sessionIdOf(ctx: ExtensionContext): string {
	try {
		const value = ctx.sessionManager?.getSessionId?.();
		return typeof value === "string" ? value : "";
	} catch {
		return "";
	}
}

function sessionCwdOf(ctx: ExtensionContext): string {
	try {
		const fromManager = ctx.sessionManager?.getCwd?.();
		if (typeof fromManager === "string" && fromManager) return fromManager;
	} catch {
		/* fall through */
	}
	try {
		if (typeof ctx.cwd === "string" && ctx.cwd) return ctx.cwd;
	} catch {
		/* fall through */
	}
	return process.cwd();
}

/**
 * History entries on the active branch (host `getBranch()`, falling back to `getEntries()`).
 * Hub attach seeds its counters from the active path (`activeHistoryRecords` + `countersFromMessages`).
 */
function sessionEntriesOf(ctx: ExtensionContext): unknown[] {
	try {
		const manager = ctx.sessionManager;
		if (typeof manager?.getBranch === "function") {
			const branch = manager.getBranch();
			if (Array.isArray(branch)) return branch;
		}
		if (typeof manager?.getEntries === "function") {
			const entries = manager.getEntries();
			if (Array.isArray(entries)) return entries;
		}
	} catch {
		/* fail-open: seeding falls back to 0/0 */
	}
	return [];
}

function shouldRelay(ctx: ExtensionContext | undefined): boolean {
	if (!ctx) return false;
	try {
		if (ctx.mode !== "tui") return false;
	} catch {
		return false;
	}
	// Hub-spawned live sessions are rejected by hub as unknown_session; don't churn reconnects.
	const hubFlag = String(process.env.PI_HUB ?? "").trim();
	return hubFlag !== "1";
}

export default function piHubLiveRelay(pi: ExtensionAPI): void {
	const forward = (event: unknown, ctx?: ExtensionContext): void => {
		if (ctx) latestCtx = ctx;
		const current = active;
		if (!current) return;
		try {
			const payload = current.tracker.handle(event);
			if (payload) current.client.sendEvent(payload);
		} catch {
			/* fail-open: a mapping/send error must never reach the TUI */
		}
	};

	pi.on("session_start", (_event, ctx) => {
		stopActive();
		if (!shouldRelay(ctx)) return;
		const sessionId = sessionIdOf(ctx);
		if (!sessionId) return;
		latestCtx = ctx;
		const canRewind = typeof (ctx as { navigateTree?: unknown })?.navigateTree === "function";
		const client = createRelayClient({
			sessionId,
			cwd: sessionCwdOf(ctx),
			pid: process.pid,
			env: process.env,
			ops: canRewind ? ["rewind"] : [],
			onControl: async (frame: { requestId: string; op: string; entryId: string }) => {
				const current = active;
				if (!current) return;
				if (frame.op !== "rewind") {
					current.client.sendControlResult({
						requestId: frame.requestId,
						ok: false,
						op: frame.op,
						error: { code: "bad_request", message: `unsupported control op: ${frame.op}` },
					});
					return;
				}
				let result;
				try {
					result = await executeRewind({ ctx: latestCtx, entryId: frame.entryId, pi });
				} catch (error) {
					result = {
						ok: false as const,
						error: { code: "busy", message: `owner rewind failed: ${error instanceof Error ? error.message : String(error)}` },
					};
				}
				if (active !== current) return; // session changed while navigating: never answer a stale session
				if (result.ok) {
					current.client.sendControlResult({
						requestId: frame.requestId,
						ok: true,
						op: "rewind",
						entryId: result.entryId,
						leafId: result.leafId,
						text: result.text,
						unchanged: result.unchanged,
						pin: result.pin,
					});
					if (!result.unchanged) {
						current.client.sendLeafChanged({ entryId: result.entryId, leafId: result.leafId });
						// Active branch changed: reseed turn/message counters from the new branch path.
						try {
							current.tracker = createIndexTracker(countersFromEntries(sessionEntriesOf(latestCtx as ExtensionContext)));
						} catch {
							/* fail-open: counters keep previous seed */
						}
					}
				} else {
					current.client.sendControlResult({
						requestId: frame.requestId,
						ok: false,
						op: "rewind",
						error: result.error,
					});
				}
			},
		});
		const tracker = createIndexTracker(countersFromEntries(sessionEntriesOf(ctx)));
		active = { client, tracker, sessionId };
		try {
			client.start();
		} catch {
			stopActive();
		}
	});

	pi.on("session_shutdown", () => {
		stopActive();
	});

	pi.on("message_start", (event, ctx) => forward(event, ctx));
	pi.on("message_update", (event, ctx) => forward(event, ctx));
	pi.on("message_end", (event, ctx) => forward(event, ctx));
	pi.on("tool_execution_start", (event, ctx) => forward(event, ctx));
	pi.on("tool_execution_end", (event, ctx) => forward(event, ctx));
	pi.on("turn_end", (event, ctx) => forward(event, ctx));
}
