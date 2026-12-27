import type { Socket } from "node:net";

export const DEFAULT_BACKOFF_MS: readonly number[];
export const PING_INTERVAL_MS: number;
export const READ_TIMEOUT_MS: number;
export const HELLO_TIMEOUT_MS: number;

export interface RelayTimerScheduler {
	setTimeout(fn: () => void, ms: number): unknown;
	clearTimeout(timer: unknown): void;
	setInterval(fn: () => void, ms: number): unknown;
	clearInterval(timer: unknown): void;
}

export interface RelayClientOptions {
	sessionId: string;
	cwd?: string;
	pid?: number;
	relayVersion?: number;
	env?: Record<string, string | undefined>;
	backoffMs?: number[];
	pingIntervalMs?: number;
	readTimeoutMs?: number;
	helloTimeoutMs?: number;
	connect?: (socketPath: string) => Socket;
	scheduler?: Partial<RelayTimerScheduler>;
	now?: () => number;
	ops?: string[];
	onReady?: (info: { epoch: number; maxFrameBytes: number; replayWindow: number; ops: string[] }) => void;
	onError?: (error: { code: string; message: string }) => void;
	onAck?: (relaySeq: number) => void;
	onControl?: (frame: { requestId: string; op: string; entryId: string }) => void | Promise<void>;
}

export interface RelayClientState {
	stopped: boolean;
	socketPath: string | null;
	connected: boolean;
	ready: boolean;
	epoch: number | null;
	maxFrameBytes: number;
	replayWindow: number;
	ops: string[];
	relaySeq: number;
	attempt: number;
	lastError: { code: string; message: string } | null;
	lastAckSeq: number | null;
}

export interface RelayClient {
	start(): void;
	stop(): void;
	sendEvent(event: Record<string, unknown>): boolean;
	sendControlResult(result: {
		requestId: string;
		ok: boolean;
		op?: string;
		entryId?: string;
		leafId?: string | null;
		text?: string | null;
		unchanged?: boolean;
		pin?: boolean;
		error?: { code?: string; message?: string };
	}): boolean;
	sendLeafChanged(input: { entryId: string; leafId?: string | null }): boolean;
	state(): RelayClientState;
}

export function createRelayClient(options: RelayClientOptions): RelayClient;
