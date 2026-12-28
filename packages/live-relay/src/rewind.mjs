/**
 * Owner-side rewind handler (hub control op `rewind`): navigate the owner TUI session tree to an
 * entry in-place (same session file/id; no fork/clone) and pin the resulting leaf to disk.
 *
 * Semantics match pi's builtin `/tree <entryId>` / hub `treeLandingOf`:
 * - user message / custom_message target => landing "before" (leaf moves to its parentId);
 * - any other entry => landing "at" (leaf moves to that entry itself).
 *
 * Guards are aligned with pi-undo-stack: never overwrite a non-empty editor draft, never touch
 * queued pending messages, abort + waitForIdle when streaming, and confirm the leaf actually moved.
 * Metadata: pi keeps the active leaf only in memory; after a successful move we append a
 * `pi-undo-pin` custom entry `{v:1, at:<actual leafId or null>}` so resume / attach readers can
 * recover the branch endpoint from the JSONL file.
 */

import { REWIND_PIN_ENTRY, encodeRewindPinData } from "../../../src/plugin-boundary/rewind-pin.mjs";

/** Custom entry type shared with pi-undo-stack (not part of LLM context, not rendered); single source in hub boundary. */
export { REWIND_PIN_ENTRY };

function contentText(content) {
	if (content == null) return "";
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	let out = "";
	for (const part of content) {
		if (part && part.type === "text" && typeof part.text === "string") out += part.text;
	}
	return out;
}

/** Landing rule for one tree entry ("before" = user / custom_message, else "at"). */
export function landingOfEntry(entry) {
	if (!entry || typeof entry !== "object") return "at";
	if (entry.type === "message" && entry.message?.role === "user") return "before";
	if (entry.type === "custom_message") return "before";
	return "at";
}

/** Expected leaf id after navigating to `entry` (mirrors hub sessions-index `treeLandingOf`). */
export function expectedLeafFor(entry) {
	if (!entry) return null;
	return landingOfEntry(entry) === "before" ? entry.parentId ?? null : entry.id;
}

/** Plain text of the entry when landing is "before" (the user prompt text to put back in the editor). */
export function entryTextFor(entry) {
	if (!entry) return null;
	if (landingOfEntry(entry) !== "before") return null;
	const text =
		entry.type === "custom_message"
			? contentText(entry.content)
			: contentText(entry.message?.content);
	return text || null;
}

function errorResult(code, message) {
	return { ok: false, error: { code, message } };
}

function readEntries(ctx) {
	const manager = ctx?.sessionManager;
	if (!manager) return [];
	try {
		if (typeof manager.getEntries === "function") {
			const entries = manager.getEntries();
			if (Array.isArray(entries)) return entries;
		}
	} catch {
		/* fall through */
	}
	try {
		if (typeof manager.getBranch === "function") {
			const branch = manager.getBranch();
			if (Array.isArray(branch)) return branch;
		}
	} catch {
		/* ignore */
	}
	return [];
}

function readLeafId(ctx) {
	const manager = ctx?.sessionManager;
	try {
		if (typeof manager?.getLeafId === "function") {
			const leafId = manager.getLeafId();
			return typeof leafId === "string" && leafId ? leafId : null;
		}
	} catch {
		/* ignore */
	}
	return null;
}

/**
 * Execute one owner-side rewind. Pure host interaction (no socket / no timers).
 *
 * @param {{ ctx: any, entryId: string, pi?: any }} input
 * @returns {Promise<
 *   { ok: true, entryId: string, leafId: string | null, text: string | null, unchanged: boolean, pin: boolean }
 *   | { ok: false, error: { code: string, message: string } }
 * >}
 */
export async function executeRewind({ ctx, entryId, pi } = {}) {
	const manager = ctx?.sessionManager;
	if (typeof ctx?.navigateTree !== "function" || !manager || typeof manager.getLeafId !== "function") {
		return errorResult("no_host_api", "owner pi host lacks navigateTree/sessionManager API (upgrade pi)");
	}
	if (typeof entryId !== "string" || !entryId) {
		return errorResult("bad_request", "entryId must be a non-empty string");
	}
	const entries = readEntries(ctx);
	const target = entries.find((entry) => entry?.id === entryId) ?? null;
	if (!target) return errorResult("not_found", `entryId=${JSON.stringify(entryId)} is not in the session tree`);

	const expectedLeaf = expectedLeafFor(target);
	const text = entryTextFor(target);
	const leafBefore = readLeafId(ctx);
	if (leafBefore === expectedLeaf) {
		return { ok: true, entryId, leafId: leafBefore, text, unchanged: true, pin: false };
	}

	// 1) Streaming/compacting: abort and wait for idle (same as pi-undo-stack).
	let idle = true;
	try {
		idle = typeof ctx.isIdle === "function" ? ctx.isIdle() !== false : true;
	} catch {
		idle = true;
	}
	if (!idle) {
		try {
			ctx.abort?.();
		} catch {
			/* ignore */
		}
		try {
			await ctx.waitForIdle?.();
		} catch {
			/* ignore */
		}
		try {
			idle = typeof ctx.isIdle === "function" ? ctx.isIdle() !== false : true;
		} catch {
			idle = true;
		}
		if (!idle) return errorResult("busy", "session is still running after abort; retry when idle");
	}

	// 2) Queued pending messages: refuse (recall with alt+up first, same as pi-undo-stack).
	let pending = false;
	try {
		pending = typeof ctx.hasPendingMessages === "function" ? ctx.hasPendingMessages() === true : false;
	} catch {
		pending = false;
	}
	if (pending) return errorResult("busy", "queued messages pending; recall them before rewinding");

	// 3) Editor draft guard: never overwrite user-authored text.
	let draft = "";
	try {
		draft = typeof ctx.ui?.getEditorText === "function" ? ctx.ui.getEditorText() ?? "" : "";
	} catch {
		draft = "";
	}
	if (String(draft).trim() !== "") {
		return errorResult("busy", "editor has unsent draft; clear it before rewinding");
	}

	// 4) Native navigation (in-place leaf move; no fork/clone, no new file).
	let navResult;
	try {
		navResult = await ctx.navigateTree(entryId, { summarize: false });
	} catch (error) {
		return errorResult("busy", `navigateTree failed: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (navResult && navResult.cancelled) {
		return errorResult("cancelled", "tree navigation was cancelled by a session_before_tree hook");
	}
	const leafAfter = readLeafId(ctx);
	if (leafAfter !== expectedLeaf) {
		return errorResult(
			"busy",
			`tree navigation did not land where expected: leafId=${JSON.stringify(leafAfter)} expected=${JSON.stringify(expectedLeaf)}`,
		);
	}

	// 5) Pin the branch endpoint to disk so resume / attach tail see the rewound leaf.
	let pin = false;
	try {
		if (typeof pi?.appendEntry === "function") {
			pi.appendEntry(REWIND_PIN_ENTRY, encodeRewindPinData(leafAfter));
			pin = true;
		}
	} catch {
		pin = false;
	}

	return { ok: true, entryId, leafId: leafAfter, text, unchanged: false, pin };
}
