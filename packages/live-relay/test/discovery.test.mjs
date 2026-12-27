// discovery：socket/token 优先级、token 轮换重读、目录/socket/token 权限与符号链接拒绝。
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
	checkSocketPath,
	currentUid,
	defaultRelaySocket,
	hubConfigDir,
	readTokenFile,
	relayTokenCandidates,
	resolveRelaySocket,
	resolveRelayToken,
} from "../src/discovery.mjs";

function tmpDir(prefix = "pi-relay-disc-", mode = 0o700) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	fs.chmodSync(dir, mode);
	return dir;
}

function writeToken(file, token, mode = 0o600) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${token}\n`, { mode });
	fs.chmodSync(file, mode);
}

async function listenSocket(socketPath) {
	const server = net.createServer((sock) => sock.on("error", () => {}));
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, () => resolve());
	});
	fs.chmodSync(socketPath, 0o600);
	return server;
}

test("socket 优先级：PI_HUB_RELAY_SOCKET > listen.json.relay.socket > XDG_RUNTIME_DIR > /tmp 回退", () => {
	const dir = tmpDir();
	try {
		assert.equal(
			resolveRelaySocket({ XDG_RUNTIME_DIR: "/run/user/1000" }, 1000),
			"/run/user/1000/pi-hub-relay/relay.sock",
		);
		assert.equal(resolveRelaySocket({}, 1000), "/tmp/pi-hub-relay-1000/relay.sock");
		assert.equal(defaultRelaySocket({ XDG_RUNTIME_DIR: " /run/user/7 " }, 7), "/run/user/7/pi-hub-relay/relay.sock");

		fs.writeFileSync(path.join(dir, "listen.json"), JSON.stringify({ host: "127.0.0.1", relay: { socket: "/run/listen.sock" } }));
		assert.equal(resolveRelaySocket({ PI_HUB_CONFIG_DIR: dir }), "/run/listen.sock");
		assert.equal(
			resolveRelaySocket({ PI_HUB_CONFIG_DIR: dir, PI_HUB_RELAY_SOCKET: "/run/env.sock" }),
			"/run/env.sock",
			"env 覆盖 listen.json",
		);

		// 坏 relay 字段按缺省层忽略
		fs.writeFileSync(path.join(dir, "listen.json"), JSON.stringify({ relay: { socket: 123, tokenFile: [] } }));
		assert.equal(resolveRelaySocket({ PI_HUB_CONFIG_DIR: dir, XDG_RUNTIME_DIR: "/x" }, 1), "/x/pi-hub-relay/relay.sock");
		fs.writeFileSync(path.join(dir, "listen.json"), "{bad json");
		assert.equal(resolveRelaySocket({ PI_HUB_CONFIG_DIR: dir }, 1), "/tmp/pi-hub-relay-1/relay.sock");

		fs.rmSync(path.join(dir, "listen.json"));
		assert.equal(resolveRelaySocket({ PI_HUB_CONFIG_DIR: dir }, 1), "/tmp/pi-hub-relay-1/relay.sock", "无 listen.json 走默认");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("token 优先级：listen.json.relay.tokenFile > relay-token > token；轮换后重读；缺/坏一律 null", () => {
	const dir = tmpDir();
	try {
		const env = { PI_HUB_CONFIG_DIR: dir };
		assert.equal(resolveRelayToken(env), null, "全缺 ⇒ null");
		const tokenFile = path.join(dir, "narrow-token");
		writeToken(tokenFile, "explicit-token");
		writeToken(path.join(dir, "relay-token"), "relay-token-value");
		writeToken(path.join(dir, "token"), "primary-token");
		fs.writeFileSync(path.join(dir, "listen.json"), JSON.stringify({ relay: { tokenFile } }));
		assert.deepEqual(relayTokenCandidates(env).map((c) => c.source), ["listen.relay.tokenFile", "relay-token", "token"]);
		assert.equal(resolveRelayToken(env).token, "explicit-token");
		assert.equal(resolveRelayToken(env).source, "listen.relay.tokenFile");

		fs.rmSync(tokenFile);
		assert.equal(resolveRelayToken(env).token, "relay-token-value", "显式文件缺失 ⇒ 回退 relay-token");
		fs.rmSync(path.join(dir, "relay-token"));
		assert.equal(resolveRelayToken(env).token, "primary-token", "relay-token 缺失 ⇒ 回退 token");

		// 轮换：重写 relay-token 后再读，不缓存旧值
		writeToken(path.join(dir, "relay-token"), "rotated-token");
		fs.rmSync(path.join(dir, "listen.json"));
		assert.equal(resolveRelayToken(env).token, "rotated-token", "轮换后重读新 token");
		writeToken(path.join(dir, "relay-token"), "rotated-again");
		assert.equal(resolveRelayToken(env).token, "rotated-again");

		// 坏权限/符号链接/异主：不读
		writeToken(path.join(dir, "relay-token"), "bad-mode", 0o644);
		assert.equal(readTokenFile(path.join(dir, "relay-token")).ok, false);
		assert.equal(readTokenFile(path.join(dir, "relay-token")).reason, "mode_not_0600");
		fs.rmSync(path.join(dir, "relay-token"));
		writeToken(path.join(dir, "real-token"), "real-token");
		fs.symlinkSync(path.join(dir, "real-token"), path.join(dir, "relay-token"));
		assert.equal(readTokenFile(path.join(dir, "relay-token")).reason, "symlink");
		assert.equal(resolveRelayToken(env).token, "primary-token", "不安全候选跳过（不回退泄漏？安全候选仍按序）");
		assert.equal(readTokenFile(path.join(dir, "token"), { uid: (currentUid() ?? 0) + 1 }).reason, "owner_mismatch");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("hubConfigDir：PI_HUB_CONFIG_DIR > HOME/.config/pi-hub", () => {
	assert.equal(hubConfigDir({ PI_HUB_CONFIG_DIR: " /tmp/cfg " }), "/tmp/cfg");
	assert.equal(hubConfigDir({ HOME: "/home/u" }), path.join("/home/u", ".config", "pi-hub"));
});

test("checkSocketPath：0700/0600/同 uid/非符号链接；坏目录/坏 socket/缺 socket 都拒绝", async () => {
	const dir = tmpDir();
	const realDir = tmpDir("pi-relay-disc-real-");
	const socketPath = path.join(dir, "relay.sock");
	const server = await listenSocket(socketPath);
	try {
		assert.deepEqual(checkSocketPath(socketPath), { ok: true });

		fs.chmodSync(dir, 0o755);
		assert.equal(checkSocketPath(socketPath).reason, "dir_mode_not_0700");
		fs.chmodSync(dir, 0o700);

		assert.equal(checkSocketPath(socketPath, { uid: (currentUid() ?? 0) + 1 }).reason, "dir_owner_mismatch");

		fs.chmodSync(socketPath, 0o644);
		assert.equal(checkSocketPath(socketPath).reason, "socket_mode_not_0600");
		fs.chmodSync(socketPath, 0o600);

		const linkSocket = path.join(realDir, "relay.sock");
		fs.symlinkSync(socketPath, linkSocket);
		assert.equal(checkSocketPath(linkSocket).reason, "socket_symlink", "符号链接 socket 必须拒绝");

		const linkDir = path.join(tmpDir(), "link-dir");
		fs.symlinkSync(dir, linkDir);
		assert.equal(checkSocketPath(path.join(linkDir, "relay.sock")).reason, "dir_symlink", "符号链接目录必须拒绝");

		assert.equal(checkSocketPath(path.join(dir, "missing.sock")).reason, "socket_missing");

		const notSocket = path.join(dir, "not.sock");
		fs.writeFileSync(notSocket, "x", { mode: 0o600 });
		assert.equal(checkSocketPath(notSocket).reason, "not_socket");
	} finally {
		await new Promise((resolve) => server.close(() => resolve()));
		try {
			fs.rmSync(socketPath, { force: true });
		} catch {
			/* ignore */
		}
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(realDir, { recursive: true, force: true });
	}
});
