export const RELAY_PROTOCOL_VERSION: 1;
export const RELAY_VERSION: 1;
export const MAX_FRAME_BYTES: 65536;
export const REPLAY_WINDOW: 0;
export const ERROR_CODES: readonly string[];
export const FRAME_TYPES: readonly string[];
export const RELAY_EVENT_TYPES: readonly string[];
export const RELAY_OPS: readonly string[];
export const CONTROL_ERROR_CODES: readonly string[];

export type RelayEvent = Record<string, unknown> & { type: string };
export type RelayFrame = Record<string, unknown> & { v: number; type: string };

export interface HelloInput {
	token: string;
	sessionId: string;
	pid?: number;
	cwd?: string;
	relayVersion?: number;
	ops?: string[];
}
export function buildHello(input: HelloInput): RelayFrame;
export function normalizeOps(ops: unknown): string[];
export function buildControlFrame(input: { requestId: string; op?: string; entryId: string }): RelayFrame;
export function buildControlResultFrame(input: {
	requestId: string;
	ok: boolean;
	op?: string;
	entryId?: string;
	leafId?: string | null;
	text?: string | null;
	unchanged?: boolean;
	pin?: boolean;
	error?: { code?: string; message?: string };
}): RelayFrame;
export function buildLeafChangedFrame(input: { entryId: string; leafId?: string | null }): RelayFrame;
export function buildEventFrame(input: { sessionId: string; relaySeq: number; ts: string; event: RelayEvent }): RelayFrame;
export function buildPingFrame(): RelayFrame;
export function buildAckFrame(relaySeq?: number): RelayFrame;
export function buildErrorFrame(code: string, message?: string): RelayFrame;
export function encodeFrame(frame: unknown): string;
export function frameByteLength(frame: unknown): number;
export function parseFrame(line: string): { ok: true; frame: RelayFrame } | { ok: false; error: string };
export function validateRelayEvent(event: unknown): string[];
export function validateRelayFrame(frame: unknown): string[];
