/**
 * Map pi extension events from a desktop TUI session to the frozen attach-relay event subset.
 *
 * Index rules mirror pi-hub-server/src/pi-session.mjs#normalizeEvent exactly:
 *   - turnIndex starts at 0 and advances once on a user `message_start` (one user message = one turn).
 *   - messageIndex starts at 0 and advances before emitting `assistant_start` on an assistant
 *     `message_start` (it is session-wide, NOT reset per turn).
 *   - blockIndex = assistantMessageEvent.contentIndex (0-based); `index` equals blockIndex.
 *   - tool_start/tool_end inherit (turnIndex,messageIndex,blockIndex) from the assistant content
 *     block that declared the toolCall id (registered from toolcall_end / assistant message_end);
 *     if unknown, blockIndex is null rather than invented.
 *   - turn_end carries no index fields.
 *   - assistant_message / user_message / history are never emitted here.
 *
 * Unknown pi event types and malformed fields are ignored (return null) without throwing.
 */

const MAX_PREVIEW_CHARS = 2000;

function isPlainObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toolPreview(result) {
	if (!isPlainObject(result)) return "";
	const content = result.content;
	if (typeof content === "string") return content.slice(0, MAX_PREVIEW_CHARS);
	if (!Array.isArray(content)) return "";
	const text = content
		.filter((block) => isPlainObject(block) && block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
	return text.slice(0, MAX_PREVIEW_CHARS);
}

function finiteNonNeg(value) {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function initialCounter(value) {
	return Number.isInteger(value) && value >= 0 ? value : 0;
}

/**
 * Resume seed counters from session history entries, mirroring hub
 * `sessions-index.mjs#countersFromMessages` / `advanceCounters`: only `type:"message"` entries
 * with role user/assistant advance; user -> turnIndex+1, assistant -> messageIndex+1
 * (toolResult / other roles and non-message entries are ignored).
 */
export function countersFromEntries(entries) {
	let turnIndex = 0;
	let messageIndex = 0;
	for (const entry of Array.isArray(entries) ? entries : []) {
		if (!isPlainObject(entry) || entry.type !== "message") continue;
		const role = entry.message?.role;
		if (role === "user") turnIndex += 1;
		else if (role === "assistant") messageIndex += 1;
	}
	return { turnIndex, messageIndex };
}

/**
 * Create a per-session index tracker. `handle(event)` returns the relay event payload to send,
 * or null when the pi event is outside the relay subset (or malformed).
 * `options.turnIndex` / `options.messageIndex` seed the counters for resumed sessions.
 */
export function createIndexTracker(options = {}) {
	let turnIndex = initialCounter(options?.turnIndex);
	let messageIndex = initialCounter(options?.messageIndex);
	/** toolCallId -> {turnIndex, messageIndex, blockIndex} */
	const toolBlocks = new Map();
	const seenUserStarts = new WeakSet();
	const seenAssistantStarts = new WeakSet();

	function registerAssistantToolBlocks(message) {
		if (!isPlainObject(message) || !Array.isArray(message.content)) return;
		for (let i = 0; i < message.content.length; i += 1) {
			const block = message.content[i];
			if (!isPlainObject(block) || block.type !== "toolCall") continue;
			if (typeof block.id !== "string" || !block.id) continue;
			toolBlocks.set(block.id, { turnIndex, messageIndex, blockIndex: i });
		}
	}

	function whereForTool(toolCallId, fallbackBlock = null) {
		const where = toolBlocks.get(toolCallId);
		if (where) return where;
		return { turnIndex, messageIndex, blockIndex: fallbackBlock };
	}

	function handleMessageStart(event) {
		const message = event?.message;
		const role = message?.role;
		if (role === "user") {
			if (isPlainObject(message)) {
				if (seenUserStarts.has(message)) return null;
				seenUserStarts.add(message);
			}
			turnIndex += 1;
			return null;
		}
		if (role === "assistant") {
			if (isPlainObject(message)) {
				if (seenAssistantStarts.has(message)) return null;
				seenAssistantStarts.add(message);
			}
			messageIndex += 1;
			return { type: "assistant_start", turnIndex, messageIndex, blockIndex: null };
		}
		return null;
	}

	function handleMessageUpdate(event) {
		const assistantEvent = event?.assistantMessageEvent;
		if (!isPlainObject(assistantEvent)) return null;
		const blockIndex = Number.isFinite(assistantEvent.contentIndex) && assistantEvent.contentIndex >= 0 ? assistantEvent.contentIndex : null;
		const type = assistantEvent.type;
		const where = { turnIndex, messageIndex, blockIndex };
		if (type === "thinking_delta" || type === "text_delta") {
			if (typeof assistantEvent.delta !== "string") return null;
			return { type, index: blockIndex, delta: assistantEvent.delta, ...where };
		}
		if (type === "thinking_end" || type === "text_end") {
			if (typeof assistantEvent.content !== "string") return null;
			return { type, index: blockIndex, text: assistantEvent.content, ...where };
		}
		if (type === "toolcall_end") {
			const toolCall = assistantEvent.toolCall;
			if (isPlainObject(toolCall) && typeof toolCall.id === "string" && toolCall.id) {
				toolBlocks.set(toolCall.id, { turnIndex, messageIndex, blockIndex });
			}
			// tool_call itself is not part of the attach-relay subset.
			return null;
		}
		return null;
	}

	function handleMessageEnd(event) {
		const message = event?.message;
		if (!isPlainObject(message)) return null;
		if (message.role === "assistant") registerAssistantToolBlocks(message);
		return null;
	}

	function handleToolStart(event) {
		const id = event?.toolCallId;
		const name = event?.toolName;
		if (typeof id !== "string" || !id) return null;
		if (typeof name !== "string" || !name) return null;
		const where = whereForTool(id, null);
		return {
			type: "tool_start",
			id,
			name,
			args: event.args ?? null,
			turnIndex: where.turnIndex,
			messageIndex: where.messageIndex,
			blockIndex: where.blockIndex,
		};
	}

	function handleToolEnd(event) {
		const id = event?.toolCallId;
		const name = event?.toolName;
		if (typeof id !== "string" || !id) return null;
		if (typeof name !== "string" || !name) return null;
		const where = whereForTool(id, null);
		const durationMs = finiteNonNeg(event?.durationMs);
		const payload = {
			type: "tool_end",
			id,
			name,
			isError: Boolean(event?.isError),
			...(durationMs !== null ? { durationMs } : {}),
			preview: toolPreview(event?.result),
			turnIndex: where.turnIndex,
			messageIndex: where.messageIndex,
			blockIndex: where.blockIndex,
		};
		toolBlocks.delete(id);
		return payload;
	}

	function handleTurnEnd(event) {
		const message = event?.message;
		const usage = isPlainObject(message?.usage) ? message.usage : null;
		const durationMs = finiteNonNeg(message?.durationMs);
		return { type: "turn_end", usage, durationMs };
	}

	return {
		/** Current counters (tests/inspection only). */
		state() {
			return {
				turnIndex,
				messageIndex,
				toolBlocks: [...toolBlocks.entries()].map(([id, where]) => ({ id, ...where })),
			};
		},
		/**
		 * Feed one raw pi extension event. Never throws.
		 * @returns {Record<string, unknown> | null}
		 */
		handle(event) {
			try {
				if (!isPlainObject(event)) return null;
				switch (event.type) {
					case "message_start":
						return handleMessageStart(event);
					case "message_update":
						return handleMessageUpdate(event);
					case "message_end":
						return handleMessageEnd(event);
					case "tool_execution_start":
						return handleToolStart(event);
					case "tool_execution_end":
						return handleToolEnd(event);
					case "turn_end":
						return handleTurnEnd(event);
					default:
						return null;
				}
			} catch {
				return null;
			}
		},
	};
}
