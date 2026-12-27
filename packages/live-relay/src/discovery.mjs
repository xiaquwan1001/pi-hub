/**
 * Relay ingress discovery and local-only safety checks (HUB-CONTRACT.md §1.1).
 *
 * Order (plugin side):
 *   socket: PI_HUB_RELAY_SOCKET > listen.json.relay.socket > $XDG_RUNTIME_DIR/pi-hub-relay/relay.sock
 *           > /tmp/pi-hub-relay-<uid>/relay.sock
 *   token:  listen.json.relay.tokenFile > $CONFIG_DIR/relay-token > $CONFIG_DIR/token
 *
 * Config dir: PI_HUB_CONFIG_DIR > $HOME/.config/pi-hub (same precedence as pi-hub-client).
 * All reads are fail-open: missing/bad listen.json or missing/unsafe token yields `undefined`/`null`
 * and the relay simply retries later. Tokens are never logged or embedded in errors.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Local HOME fallback (same口径 as host/agent dirs; zero external dependencies). */
function homeDir(env = process.env) {
	const fromEnv = typeof env?.HOME === "string" ? env.HOME.trim() : "";
	return fromEnv || os.homedir();
}

/** Read JSON fail-open: missing/bad JSON returns null (discovery ignores broken listen.json). */
function readJson(file) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return null;
	}
}

export const DEFAULT_RELAY_DIR_NAME = "pi-hub-relay";
export const DEFAULT_RELAY_SOCKET_NAME = "relay.sock";
export const MAX_TOKEN_CHARS = 4096;

export function currentUid() {
	return typeof process.getuid === "function" ? process.getuid() : null;
}

/** Hub config dir: PI_HUB_CONFIG_DIR (trimmed non-empty) > $HOME/.config/pi-hub. */
export function hubConfigDir(env = process.env) {
	const explicit = typeof env?.PI_HUB_CONFIG_DIR === "string" ? env.PI_HUB_CONFIG_DIR.trim() : "";
	if (explicit) return explicit;
	return path.join(homeDir(env), ".config", "pi-hub");
}

function listenConfig(env = process.env) {
	return readJson(path.join(hubConfigDir(env), "listen.json"));
}

function relaySection(env = process.env) {
	const listen = listenConfig(env);
	const relay = listen && typeof listen === "object" && !Array.isArray(listen) ? listen.relay : undefined;
	return relay && typeof relay === "object" && !Array.isArray(relay) ? relay : undefined;
}

export function defaultRelaySocket(env = process.env, uid = currentUid()) {
	const runtimeDir = typeof env?.XDG_RUNTIME_DIR === "string" ? env.XDG_RUNTIME_DIR.trim() : "";
	if (runtimeDir) return path.join(runtimeDir, DEFAULT_RELAY_DIR_NAME, DEFAULT_RELAY_SOCKET_NAME);
	return path.join("/tmp", `${DEFAULT_RELAY_DIR_NAME}-${uid ?? 0}`, DEFAULT_RELAY_SOCKET_NAME);
}

export function resolveRelaySocket(env = process.env, uid = currentUid()) {
	const explicit = typeof env?.PI_HUB_RELAY_SOCKET === "string" ? env.PI_HUB_RELAY_SOCKET.trim() : "";
	if (explicit) return explicit;
	const relay = relaySection(env);
	const fromListen = typeof relay?.socket === "string" ? relay.socket.trim() : "";
	if (fromListen) return fromListen;
	return defaultRelaySocket(env, uid);
}

/** Ordered token-file candidates (may contain duplicates removed). */
export function relayTokenCandidates(env = process.env) {
	const configDir = hubConfigDir(env);
	const relay = relaySection(env);
	const out = [];
	const push = (file, source) => {
		if (typeof file !== "string") return;
		const trimmed = file.trim();
		if (!trimmed) return;
		if (out.some((entry) => entry.path === trimmed)) return;
		out.push({ path: trimmed, source });
	};
	push(relay?.tokenFile, "listen.relay.tokenFile");
	push(path.join(configDir, "relay-token"), "relay-token");
	push(path.join(configDir, "token"), "token");
	return out;
}

/**
 * Read one token file with local safety checks: regular file (not symlink), owner == uid,
 * mode 0600. Returns `{ok:true, token}` or `{ok:false, reason}`; never throws.
 */
export function readTokenFile(file, { uid = currentUid() } = {}) {
	let st;
	try {
		st = fs.lstatSync(file);
	} catch {
		return { ok: false, reason: "missing" };
	}
	if (st.isSymbolicLink()) return { ok: false, reason: "symlink" };
	if (!st.isFile()) return { ok: false, reason: "not_file" };
	if (uid !== null && st.uid !== uid) return { ok: false, reason: "owner_mismatch" };
	if ((st.mode & 0o777) !== 0o600) return { ok: false, reason: "mode_not_0600" };
	let raw;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch {
		return { ok: false, reason: "unreadable" };
	}
	const token = raw.trim();
	if (!token) return { ok: false, reason: "empty" };
	if (token.length > MAX_TOKEN_CHARS) return { ok: false, reason: "too_long" };
	return { ok: true, token };
}

/**
 * Resolve the relay token by reading candidates in contract order. Re-read on every call, so
 * rotating the token file takes effect on the next reconnect without restarting the TUI.
 * @returns {{token: string, path: string, source: string} | null}
 */
export function resolveRelayToken(env = process.env, { uid = currentUid() } = {}) {
	for (const candidate of relayTokenCandidates(env)) {
		const result = readTokenFile(candidate.path, { uid });
		if (result.ok) return { token: result.token, path: candidate.path, source: candidate.source };
	}
	return null;
}

/**
 * Local-only socket path check (mirrors bridge-server#ensureBridgeDir): parent dir must be a real
 * directory (not symlink), owned by current uid, mode 0700; socket itself must be a real socket
 * (not symlink), owned by uid, mode 0600.
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
export function checkSocketPath(socketPath, { uid = currentUid() } = {}) {
	const text = typeof socketPath === "string" ? socketPath : "";
	if (!text) return { ok: false, reason: "socket_path_missing" };
	const dir = path.dirname(text);
	let dirStat;
	try {
		dirStat = fs.lstatSync(dir);
	} catch {
		return { ok: false, reason: "dir_missing" };
	}
	if (dirStat.isSymbolicLink()) return { ok: false, reason: "dir_symlink" };
	if (!dirStat.isDirectory()) return { ok: false, reason: "dir_not_directory" };
	if (uid !== null && dirStat.uid !== uid) return { ok: false, reason: "dir_owner_mismatch" };
	if ((dirStat.mode & 0o777) !== 0o700) return { ok: false, reason: "dir_mode_not_0700" };
	let sockStat;
	try {
		sockStat = fs.lstatSync(text);
	} catch {
		return { ok: false, reason: "socket_missing" };
	}
	if (sockStat.isSymbolicLink()) return { ok: false, reason: "socket_symlink" };
	if (!sockStat.isSocket()) return { ok: false, reason: "not_socket" };
	if (uid !== null && sockStat.uid !== uid) return { ok: false, reason: "socket_owner_mismatch" };
	if ((sockStat.mode & 0o777) !== 0o600) return { ok: false, reason: "socket_mode_not_0600" };
	return { ok: true };
}
