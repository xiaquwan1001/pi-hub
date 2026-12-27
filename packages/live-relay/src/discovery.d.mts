export const DEFAULT_RELAY_DIR_NAME: string;
export const DEFAULT_RELAY_SOCKET_NAME: string;
export const MAX_TOKEN_CHARS: number;
export function currentUid(): number | null;
export function hubConfigDir(env?: Record<string, string | undefined>): string;
export function defaultRelaySocket(env?: Record<string, string | undefined>, uid?: number | null): string;
export function resolveRelaySocket(env?: Record<string, string | undefined>, uid?: number | null): string;
export function relayTokenCandidates(env?: Record<string, string | undefined>): Array<{ path: string; source: string }>;
export function readTokenFile(file: string, options?: { uid?: number | null }): { ok: true; token: string } | { ok: false; reason: string };
export function resolveRelayToken(
	env?: Record<string, string | undefined>,
	options?: { uid?: number | null },
): { token: string; path: string; source: string } | null;
export function checkSocketPath(socketPath: string, options?: { uid?: number | null }): { ok: true } | { ok: false; reason: string };
