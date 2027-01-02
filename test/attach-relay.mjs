#!/usr/bin/env node
/**
 * attach live-relay ingress + control 平面 + attach 读侧（server lane）单测。
 *
 * 覆盖（全部隔离临时目录，不碰真实 XDG/configDir/会话库，不 spawn pi）：
 *  - 配置解析纯函数：socket/tokenFile 优先级、listen.json relay 坏字段忽略、默认路径、token 生成 0600/目录 0700/拒符号链接；
 *  - relay Unix socket 协议：bad_version/bad_token/unknown_session/relay_busy/frame_too_large、hello ops 交集与旧插件缺省、
 *    ping→ack{relaySeq}、event 只记 seq、leaf_changed 回调、control_result resolve/重复忽略、5s(可缩短) 超时与掉线拒绝；
 *  - hub 端到端（AttachedSession + 真 HTTP + 假桌面 relay 客户端）：/tree 转发 control、200 形状、GET /entries 文件读
 *    + pi-undo-pin/overlay、GET /history 回退分支、snapshot relay 字段；
 *  - 错误映射：busy/not_found/cancelled/no_host_api/bad_request/未知码/超时未确认/in-flight 掉线/无 relay/ops 无 rewind/坏 leafId；
 *  - 阴控：ops:[] 与误报 leafId 必红（套件内直接断言）；新消息 + 多次 rewind 回归。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-ar-"));
const AGENT_DIR = path.join(TMP, "agent");
const CONFIG_DIR = path.join(TMP, "config");
const UPLOAD_DIR = path.join(TMP, "uploads");
const SESSIONS_DIR = path.join(TMP, "sessions");
const MAILBOX_DIR = path.join(TMP, "mailbox");
const XDG_DIR = path.join(TMP, "xdg");
for (const d of [AGENT_DIR, CONFIG_DIR, UPLOAD_DIR, SESSIONS_DIR, MAILBOX_DIR, XDG_DIR]) fs.mkdirSync(d, { recursive: true });
fs.chmodSync(CONFIG_DIR, 0o700);

process.env.PI_HUB_AGENT_DIR = AGENT_DIR;
process.env.PI_HUB_CONFIG_DIR = CONFIG_DIR;
process.env.PI_HUB_UPLOAD_DIR = UPLOAD_DIR;
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS_DIR;
process.env.PI_MAILBOX_DIR = MAILBOX_DIR;
process.env.XDG_RUNTIME_DIR = XDG_DIR;
delete process.env.PI_HUB_RELAY_SOCKET;
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;
delete process.env.PI_HUB_ATTACH;
process.env.PI_HUB_WEB = "off";

let pass = 0;
let fail = 0;
const failures = [];
async function testCase(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`PASS ${name}`);
  } catch (err) {
    fail++;
    failures.push({ name, err });
    console.log(`FAIL ${name}\n     ${err?.stack ?? err}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(fn, { timeoutMs = 3000, stepMs = 25, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (fn()) return true;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(stepMs);
  }
}

/** 极简 Unix socket JSONL 客户端（测试用，模拟 pi-hub-live-relay / hub）。 */
function connectUnix(socketPath) {
  const sock = net.createConnection({ path: socketPath });
  let buffer = "";
  const frames = [];
  const waiters = [];
  let closed = false;
  let closeErr = null;
  const closeWaiters = [];
  sock.setEncoding("utf8");
  const settleWaiters = () => {
    while (waiters.length && frames.length) {
      const w = waiters.shift();
      w.resolve(frames.shift());
    }
  };
  sock.on("data", (chunk) => {
    buffer += chunk;
    for (;;) {
      const nl = buffer.indexOf("\n");
      if (nl < 0) break;
      const line = buffer.slice(0, nl).replace(/\r$/, "");
      buffer = buffer.slice(nl + 1);
      if (!line.trim()) continue;
      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        frame = { raw: line };
      }
      frames.push(frame);
    }
    settleWaiters();
  });
  const onClosed = (err) => {
    if (closed) return;
    closed = true;
    closeErr = err ?? null;
    for (const w of waiters.splice(0)) w.reject(closeErr ?? new Error("connection closed"));
    for (const fn of closeWaiters.splice(0)) fn();
  };
  sock.on("error", (err) => onClosed(err));
  sock.on("close", () => onClosed(null));
  sock.on("end", () => onClosed(null));
  return {
    socket: sock,
    sendRaw(text) {
      sock.write(text);
    },
    send(frame) {
      sock.write(`${JSON.stringify(frame)}\n`);
    },
    nextFrame(timeoutMs = 1500) {
      if (frames.length) return Promise.resolve(frames.shift());
      if (closed) return Promise.reject(closeErr ?? new Error("connection closed"));
      return new Promise((resolve, reject) => {
        const waiter = {
          resolve: (frame) => {
            clearTimeout(timer);
            resolve(frame);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        };
        const timer = setTimeout(() => {
          const i = waiters.indexOf(waiter);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error("timeout waiting for frame"));
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
    waitClosed(timeoutMs = 1500) {
      if (closed) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timeout waiting for close")), timeoutMs);
        closeWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
    close() {
      try {
        sock.destroy();
      } catch {
        /* ignore */
      }
    },
  };
}

const {
  createAttachRelayServer,
  resolveAttachRelayConfig,
  readRelayListenInfo,
  ensureRelayTokenFile,
  ensureRelayDir,
  ATTACH_RELAY_MAX_FRAME_BYTES,
} = await import("../src/plugin-boundary/attach-relay.mjs");
const { AttachedSession, effectiveLeafIdFromRecords } = await import("../src/attached-session.mjs");
const { createHubServer } = await import("../src/server.mjs");
const { HttpError } = await import("../src/registry.mjs");
const core = await import("pi-session-integrity/core");

try {
  // ============================================================ 1) 纯配置解析
  await testCase("config: socket 优先级 PI_HUB_RELAY_SOCKET > listen.json.relay.socket > XDG > /tmp", () => {
    const dir = fs.mkdtempSync(path.join(TMP, "cfg-"));
    fs.writeFileSync(
      path.join(dir, "listen.json"),
      JSON.stringify({ host: "127.0.0.1", port: 6768, relay: { socket: "/tmp/listen-relay.sock", tokenFile: "/tmp/listen-token" } }),
    );
    let c = resolveAttachRelayConfig({ configDir: dir, env: { PI_HUB_RELAY_SOCKET: " /tmp/env-relay.sock ", XDG_RUNTIME_DIR: "/tmp/xdg" }, uid: 1000 });
    assert.equal(c.socketPath, "/tmp/env-relay.sock");
    assert.equal(c.tokenFile, "/tmp/listen-token");
    c = resolveAttachRelayConfig({ configDir: dir, env: { XDG_RUNTIME_DIR: "/tmp/xdg" }, uid: 1000 });
    assert.equal(c.socketPath, "/tmp/listen-relay.sock");
    assert.equal(c.dir, "/tmp");
    c = resolveAttachRelayConfig({ configDir: dir, env: { XDG_RUNTIME_DIR: "/tmp/xdg" }, listenInfo: null, uid: 1000 });
    assert.equal(c.socketPath, "/tmp/xdg/pi-hub-relay/relay.sock");
    c = resolveAttachRelayConfig({ configDir: dir, env: {}, listenInfo: null, uid: 4242 });
    // 兜底目录走 os.tmpdir()（受 TMPDIR 影响），断言同口径而不是硬编码 /tmp。
    assert.equal(c.socketPath, path.join(os.tmpdir(), "pi-hub-relay-4242", "relay.sock"));
  });

  await testCase("config: listen.json relay 坏字段/坏 JSON 忽略（不影响 host/port 读取）", () => {
    const dir = fs.mkdtempSync(path.join(TMP, "cfg-bad-"));
    fs.writeFileSync(path.join(dir, "listen.json"), '{"host":"127.0.0.1","port":1,"relay":{"socket":123,"tokenFile":["x"]}}');
    let info = readRelayListenInfo(dir);
    assert.deepEqual(info, { socket: null, tokenFile: null });
    let c = resolveAttachRelayConfig({ configDir: dir, env: { XDG_RUNTIME_DIR: "/tmp/xdg" }, uid: 1000 });
    assert.equal(c.socketPath, "/tmp/xdg/pi-hub-relay/relay.sock");
    fs.writeFileSync(path.join(dir, "listen.json"), "{not json");
    info = readRelayListenInfo(dir);
    assert.deepEqual(info, { socket: null, tokenFile: null });
    fs.writeFileSync(path.join(dir, "listen.json"), '{"relay":"nope"}');
    assert.deepEqual(readRelayListenInfo(dir), { socket: null, tokenFile: null });
  });

  await testCase("config: tokenFile 优先级 listen.json.relay.tokenFile > relay-token > token", () => {
    const dir = fs.mkdtempSync(path.join(TMP, "cfg-tok-"));
    const env = { XDG_RUNTIME_DIR: "/tmp/xdg" };
    // 无任何 token 文件 ⇒ 默认 relay-token（稍后首次生成）
    assert.equal(resolveAttachRelayConfig({ configDir: dir, env, listenInfo: null, uid: 1 }).tokenFile, path.join(dir, "relay-token"));
    // 只有旧 token ⇒ 回退 token
    fs.writeFileSync(path.join(dir, "token"), "legacy\n", { mode: 0o600 });
    assert.equal(resolveAttachRelayConfig({ configDir: dir, env, listenInfo: null, uid: 1 }).tokenFile, path.join(dir, "token"));
    // relay-token 存在 ⇒ 优先 relay-token
    fs.writeFileSync(path.join(dir, "relay-token"), "relay\n", { mode: 0o600 });
    assert.equal(resolveAttachRelayConfig({ configDir: dir, env, listenInfo: null, uid: 1 }).tokenFile, path.join(dir, "relay-token"));
    // listen.json relay.tokenFile 显式 ⇒ 最高
    const explicit = path.join(dir, "explicit-token");
    assert.equal(
      resolveAttachRelayConfig({ configDir: dir, env, listenInfo: { relay: { tokenFile: explicit } }, uid: 1 }).tokenFile,
      explicit,
    );
  });

  await testCase("token/目录安全：首次生成 32 字节 hex（0600 原子写）、目录 0700、拒绝符号链接/过宽权限", () => {
    const dir = path.join(TMP, "token-sec");
    const tokenFile = path.join(dir, "relay-token");
    const first = ensureRelayTokenFile(tokenFile, { uid: process.getuid?.() });
    assert.equal(first.created, true);
    assert.match(first.token, /^[0-9a-f]{64}$/);
    assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.deepEqual(fs.readdirSync(dir), ["relay-token"], "不得残留 tmp 文件");
    const second = ensureRelayTokenFile(tokenFile, { uid: process.getuid?.() });
    assert.equal(second.created, false);
    assert.equal(second.token, first.token);

    const loose = path.join(TMP, "token-loose");
    fs.mkdirSync(loose, { mode: 0o700 });
    const looseFile = path.join(loose, "tok");
    fs.writeFileSync(looseFile, "secret\n", { mode: 0o644 });
    fs.chmodSync(looseFile, 0o644);
    assert.throws(() => ensureRelayTokenFile(looseFile), (e) => e.code === "relay_token_mode");

    const linkDir = path.join(TMP, "token-link");
    fs.mkdirSync(linkDir, { mode: 0o700 });
    const realTok = path.join(linkDir, "real");
    fs.writeFileSync(realTok, "secret\n", { mode: 0o600 });
    const symTok = path.join(linkDir, "tok");
    fs.symlinkSync(realTok, symTok);
    assert.throws(() => ensureRelayTokenFile(symTok), (e) => e.code === "relay_token_unsafe");

    const goodDir = path.join(TMP, "relay-dir-ok");
    ensureRelayDir(goodDir);
    assert.equal(fs.statSync(goodDir).mode & 0o777, 0o700);
    const badMode = path.join(TMP, "relay-dir-bad-mode");
    fs.mkdirSync(badMode, { mode: 0o755 });
    fs.chmodSync(badMode, 0o755);
    assert.throws(() => ensureRelayDir(badMode), (e) => e.code === "relay_dir_mode");
    const symDir = path.join(TMP, "relay-dir-link");
    fs.mkdirSync(symDir, { mode: 0o700 });
    fs.symlinkSync(goodDir, path.join(TMP, "relay-dir-sym"));
    assert.throws(() => ensureRelayDir(path.join(TMP, "relay-dir-sym")), (e) => e.code === "relay_dir_unsafe");
  });

  // ============================================================ 2) relay 协议（独立 server，注入 isAttachEligible）
  const relayDir = path.join(TMP, "relay-sock");
  fs.mkdirSync(relayDir, { mode: 0o700 });
  fs.chmodSync(relayDir, 0o700);
  const relaySocket = path.join(relayDir, "relay.sock");
  const relayTokenFile = path.join(TMP, "relay-token-standalone");
  const eligible = new Set(["s-eligible-1", "s-eligible-2", "s-eligible-3"]);
  const leafEvents = [];
  const relayServer = createAttachRelayServer({
    configDir: TMP,
    socketPath: relaySocket,
    tokenFile: relayTokenFile,
    env: { XDG_RUNTIME_DIR: XDG_DIR },
    isAttachEligible: (id) => eligible.has(id),
    onLeafChanged: (sid, entryId, leafId) => leafEvents.push({ sid, entryId, leafId }),
    log: () => {},
  });
  await relayServer.listen();
  const RELAY_TOKEN = fs.readFileSync(relayTokenFile, "utf8").trim();
  assert.match(RELAY_TOKEN, /^[0-9a-f]{64}$/);
  assert.equal(fs.statSync(relaySocket).mode & 0o777, 0o600);

  await testCase("relay: bad_version → error{bad_version} 关闭", async () => {
    const c = connectUnix(relaySocket);
    c.send({ v: 2, type: "hello", token: RELAY_TOKEN, sessionId: "s-eligible-1", pid: 1, cwd: "/", relayVersion: 1 });
    const frame = await c.nextFrame();
    assert.equal(frame.type, "error");
    assert.equal(frame.code, "bad_version");
    await c.waitClosed();
    c.close();
  });

  await testCase("relay: bad_token → error{bad_token} 关闭（定时比较长度安全）", async () => {
    const c = connectUnix(relaySocket);
    c.send({ v: 1, type: "hello", token: "wrong", sessionId: "s-eligible-1", pid: 1, cwd: "/", relayVersion: 1 });
    const frame = await c.nextFrame();
    assert.equal(frame.type, "error");
    assert.equal(frame.code, "bad_token");
    await c.waitClosed();
    c.close();
  });

  await testCase("relay: unknown_session（未知 / hub live 不可 attach）→ error{unknown_session}", async () => {
    const c = connectUnix(relaySocket);
    c.send({ v: 1, type: "hello", token: RELAY_TOKEN, sessionId: "not-a-session", pid: 1, cwd: "/", relayVersion: 1 });
    const frame = await c.nextFrame();
    assert.equal(frame.type, "error");
    assert.equal(frame.code, "unknown_session");
    await c.waitClosed();
    c.close();
  });

  let c1;
  await testCase("relay: hello ops 交集（未知 op 丢弃）+ ready 形状 + event 记 relaySeq + ping→ack + 坏 JSON/未知帧不崩", async () => {
    c1 = connectUnix(relaySocket);
    c1.send({ v: 1, type: "hello", token: RELAY_TOKEN, sessionId: "s-eligible-1", pid: 4321, cwd: "/tmp", relayVersion: 1, ops: ["rewind", "future-op"] });
    const ready = await c1.nextFrame();
    assert.deepEqual(ready, {
      v: 1,
      type: "ready",
      sessionId: "s-eligible-1",
      epoch: 1,
      maxFrameBytes: ATTACH_RELAY_MAX_FRAME_BYTES,
      replayWindow: 0,
      ops: ["rewind"],
    });
    assert.deepEqual(relayServer.status("s-eligible-1"), { connected: true, ops: ["rewind"], epoch: 1 });
    c1.sendRaw("not-json\n");
    c1.send({ v: 1, type: "future_type", whatever: true });
    c1.send({ v: 1, type: "event", sessionId: "s-eligible-1", relaySeq: 7, ts: new Date().toISOString(), event: { type: "turn_end" } });
    c1.send({ v: 1, type: "ping" });
    const ack = await c1.nextFrame();
    assert.deepEqual(ack, { v: 1, type: "ack", relaySeq: 7 });
    c1.send({ v: 1, type: "leaf_changed", entryId: "u2", leafId: "a1" });
    await waitUntil(() => leafEvents.length === 1, { label: "leaf_changed callback" });
    assert.deepEqual(leafEvents[0], { sid: "s-eligible-1", entryId: "u2", leafId: "a1" });
  });

  await testCase("relay: 已有活跃连接 ⇒ 新连接 relay_busy 拒绝不顶替（旧连接仍活）", async () => {
    const c2 = connectUnix(relaySocket);
    c2.send({ v: 1, type: "hello", token: RELAY_TOKEN, sessionId: "s-eligible-1", pid: 9999, cwd: "/tmp", relayVersion: 1, ops: ["rewind"] });
    const frame = await c2.nextFrame();
    assert.equal(frame.type, "error");
    assert.equal(frame.code, "relay_busy");
    assert.match(frame.message, /pid=4321/);
    await c2.waitClosed();
    c2.close();
    // 旧连接仍可用：ping 有 ack
    c1.send({ v: 1, type: "ping" });
    const ack = await c1.nextFrame();
    assert.equal(ack.type, "ack");
    assert.equal(relayServer.status("s-eligible-1").connected, true);
  });

  await testCase("relay: 旧插件 hello 缺省 ops ⇒ ready.ops=[] 且 rewind 抛 relay_unavailable", async () => {
    const c = connectUnix(relaySocket);
    c.send({ v: 1, type: "hello", token: RELAY_TOKEN, sessionId: "s-eligible-2", pid: 7, cwd: "/tmp", relayVersion: 1 });
    const ready = await c.nextFrame();
    assert.equal(ready.type, "ready");
    assert.deepEqual(ready.ops, []);
    assert.deepEqual(relayServer.status("s-eligible-2"), { connected: true, ops: [], epoch: 1 });
    await assert.rejects(relayServer.rewind("s-eligible-2", "u1"), (e) => e.code === "relay_unavailable");
    c.close();
    await waitUntil(() => relayServer.status("s-eligible-2").connected === false, { label: "s2 disconnected" });
  });

  await testCase("relay: frame_too_large（>64KiB 行）→ error{frame_too_large} 后断连", async () => {
    const c = connectUnix(relaySocket);
    c.send({ v: 1, type: "hello", token: RELAY_TOKEN, sessionId: "s-eligible-3", pid: 8, cwd: "/tmp", relayVersion: 1, ops: [] });
    assert.equal((await c.nextFrame()).type, "ready");
    c.sendRaw(`${"x".repeat(ATTACH_RELAY_MAX_FRAME_BYTES + 1)}\n`);
    const frame = await c.nextFrame();
    assert.equal(frame.type, "error");
    assert.equal(frame.code, "frame_too_large");
    await c.waitClosed();
    c.close();
  });

  await testCase("relay: control 转发（单飞 busy / 结果 resolve / 重复忽略）+ 超时 relay_timeout + 掉线 relay_disconnected + epoch 递增", async () => {
    const p1 = relayServer.rewind("s-eligible-1", "u2", { timeoutMs: 800 });
    const control = await c1.nextFrame();
    assert.equal(control.v, 1);
    assert.equal(control.type, "control");
    assert.equal(control.op, "rewind");
    assert.equal(control.entryId, "u2");
    assert.ok(typeof control.requestId === "string" && control.requestId.length > 0);
    await assert.rejects(relayServer.rewind("s-eligible-1", "u2"), (e) => e.code === "busy");
    c1.send({
      v: 1,
      type: "control_result",
      requestId: control.requestId,
      ok: true,
      op: "rewind",
      entryId: "u2",
      leafId: "a1",
      text: "第二问",
      unchanged: false,
      pin: true,
    });
    const result = await p1;
    assert.equal(result.ok, true);
    assert.equal(result.leafId, "a1");
    assert.equal(result.text, "第二问");
    assert.equal(result.unchanged, false);
    assert.equal(result.pin, true);
    // 重复 control_result（同 requestId）被忽略，不崩溃
    c1.send({ v: 1, type: "control_result", requestId: control.requestId, ok: true, op: "rewind", entryId: "u2", leafId: "a1", text: null, unchanged: true, pin: false });
    // 超时
    const pTimeout = relayServer.rewind("s-eligible-1", "u1", { timeoutMs: 60 });
    const control2 = await c1.nextFrame();
    assert.equal(control2.type, "control");
    await assert.rejects(pTimeout, (e) => e.code === "relay_timeout");
    c1.send({ v: 1, type: "ping" });
    assert.equal((await c1.nextFrame()).type, "ack");
    // 超时后 in-flight 已清，可再发；等待中掉线 ⇒ relay_disconnected
    const pDrop = relayServer.rewind("s-eligible-1", "u1", { timeoutMs: 1000 });
    const control3 = await c1.nextFrame();
    assert.equal(control3.type, "control");
    c1.close();
    await assert.rejects(pDrop, (e) => e.code === "relay_disconnected");
    await waitUntil(() => relayServer.status("s-eligible-1").connected === false, { label: "s1 disconnected" });
    const cRe = connectUnix(relaySocket);
    cRe.send({ v: 1, type: "hello", token: RELAY_TOKEN, sessionId: "s-eligible-1", pid: 55, cwd: "/tmp", relayVersion: 1, ops: ["rewind"] });
    const ready = await cRe.nextFrame();
    assert.equal(ready.type, "ready");
    assert.equal(ready.epoch, 2, "重连成功后 epoch 必须递增");
    cRe.close();
    await waitUntil(() => relayServer.status("s-eligible-1").connected === false, { label: "s1 re disconnected" });
  });

  await testCase("relay: hello 超时（5s 可缩短）无 hello 自动关闭；close 清理 socket", async () => {
    const dir = path.join(TMP, "relay-timeout");
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    const sockPath = path.join(dir, "relay.sock");
    const srv = createAttachRelayServer({
      configDir: TMP,
      socketPath: sockPath,
      tokenFile: path.join(TMP, "relay-token-timeout"),
      isAttachEligible: () => true,
      helloTimeoutMs: 60,
      log: () => {},
    });
    await srv.listen();
    const c = connectUnix(sockPath);
    await c.waitClosed(1000);
    c.close();
    srv.close();
    assert.equal(fs.existsSync(sockPath), false, "close 后 socket 文件必须清理");
  });

  await testCase("relay: win32 不启动（platform=win32 抛 relay_unsupported）", async () => {
    const srv = createAttachRelayServer({ configDir: TMP, socketPath: path.join(TMP, "win.sock"), tokenFile: path.join(TMP, "win-token"), platform: "win32" });
    await assert.rejects(srv.listen(), (e) => e.code === "relay_unsupported");
  });
  relayServer.close();

  // ============================================================ 3) AttachedSession 读侧单测（pin/overlay/since/relay 字段）
  await testCase("attached get_entries：文件 entries + pi-undo-pin 有效 leaf（含坏 pin 忽略/null pin）+ since stale_cursor + overlay 优先", async () => {
    const ts = "2026-01-01T00:00:00.000Z";
    const rec = (id, parentId, role, text) => ({
      type: "message",
      id,
      parentId,
      timestamp: ts,
      message: { role, content: [{ type: "text", text }], ...(role === "assistant" ? { stopReason: "stop" } : {}) },
    });
    const file = path.join(TMP, "unit-pin.jsonl");
    const lines = [
      { type: "session", id: "s-unit-pin", cwd: TMP, timestamp: ts },
      rec("u1", null, "user", "第一问"),
      rec("a1", "u1", "assistant", "答一"),
      rec("u2", "a1", "user", "第二问"),
      rec("a2", "u2", "assistant", "答二"),
    ];
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const session = new AttachedSession({ id: "s-unit-pin", cwd: TMP, sessionFile: file, owner: { pid: 1 }, log: () => {} });
    let data = await session.command("get_entries");
    assert.deepEqual(data.entries.map((e) => e.id), ["u1", "a1", "u2", "a2"]);
    assert.equal(data.leafId, "a2");
    assert.equal(data.nextSince, "a2");

    // 追加有效 pin（at=a1）⇒ leaf=a1；since=a2 ⇒ []，nextSince=a1（leafId ?? since）
    fs.appendFileSync(file, `${JSON.stringify({ type: "custom", id: "pin-ok", parentId: "a2", customType: "pi-undo-pin", data: { v: 1, at: "a1" }, timestamp: ts })}\n`);
    data = await session.command("get_entries");
    assert.equal(data.leafId, "a1");
    const afterA2 = await session.command("get_entries", { since: "a2" });
    assert.deepEqual(afterA2.entries.map((e) => e.id), ["pin-ok"], "since=a2 返回其后追加的记录（含 pin entry）");
    assert.equal(afterA2.nextSince, "a1");
    const afterPin = await session.command("get_entries", { since: "pin-ok" });
    assert.deepEqual(afterPin.entries, [], "since=末条 ⇒ 空增量");
    assert.equal(afterPin.nextSince, "a1");
    await assert.rejects(session.command("get_entries", { since: "no-such-id" }), (e) => e instanceof HttpError && e.code === "stale_cursor" && e.status === 409);

    // 坏 pin（at 不在 entries）忽略，退上一有效 leaf（a1）
    fs.appendFileSync(file, `${JSON.stringify({ type: "custom", id: "pin-bad", parentId: "a1", customType: "pi-undo-pin", data: { v: 1, at: "ghost" }, timestamp: ts })}\n`);
    assert.equal((await session.command("get_entries")).leafId, "a1");
    // 坏 v 的 pin 也忽略
    fs.appendFileSync(file, `${JSON.stringify({ type: "custom", id: "pin-bad2", parentId: "a1", customType: "pi-undo-pin", data: { v: 2, at: "u1" }, timestamp: ts })}\n`);
    assert.equal((await session.command("get_entries")).leafId, "a1");

    // overlay 优先（pin 还没落盘时先给 leaf）；非法 overlay 忽略
    assert.equal(session.applyLeafOverlay("u2", "u1"), true);
    assert.equal((await session.command("get_entries")).leafId, "u1");
    assert.equal(session.applyLeafOverlay("u2", "ghost"), true);
    assert.equal((await session.command("get_entries")).leafId, "a1", "不在 entries 的 overlay 忽略，回落文件权威 pin(a1)");
    session.applyLeafOverlay("u2", null);
    assert.equal((await session.command("get_entries")).leafId, null);

    // pin at=null（根回退）
    fs.appendFileSync(file, `${JSON.stringify({ type: "custom", id: "pin-root", parentId: null, customType: "pi-undo-pin", data: { v: 1, at: null }, timestamp: ts })}\n`);
    session.leafOverlay = null;
    assert.equal((await session.command("get_entries")).leafId, null);

    // snapshot additive relay 字段：缺省未连接；有 attachRelay 时如实转述 connected/ops
    assert.deepEqual(session.snapshot().relay, { connected: false, ops: [] });
    session.attachRelay = { status: () => ({ connected: true, ops: ["rewind"], epoch: 3 }) };
    assert.deepEqual(session.snapshot().relay, { connected: true, ops: ["rewind"] });
    assert.equal("fully" in session.snapshot(), false);
  });

  await testCase("effectiveLeafIdFromRecords 纯函数：普通末条 / 有效 pin / root pin / null pin / 坏 pin 忽略 / pin 后新记录覆盖", () => {
    const rec = (id) => ({ type: "message", id });
    const pin = (id, data) => ({ type: "custom", id, customType: "pi-undo-pin", data });
    assert.equal(effectiveLeafIdFromRecords([]), null);
    assert.equal(effectiveLeafIdFromRecords([rec("u1"), rec("a1")]), "a1");
    assert.equal(effectiveLeafIdFromRecords([rec("u1"), rec("a1"), pin("p1", { v: 1, at: "u1" })]), "u1");
    assert.equal(effectiveLeafIdFromRecords([rec("u1"), rec("a1"), pin("p1", { v: 1, at: null })]), null, "root pin at=null");
    assert.equal(effectiveLeafIdFromRecords([rec("u1"), rec("a1"), pin("p1", { v: 1, at: "ghost" })]), "a1", "坏 pin（at 不存在）忽略");
    assert.equal(effectiveLeafIdFromRecords([rec("u1"), rec("a1"), pin("p1", { v: 2, at: "u1" })]), "a1", "坏 v 忽略");
    assert.equal(effectiveLeafIdFromRecords([rec("u1"), rec("a1"), pin("p1", { v: 1, at: "u1" }), rec("u2")]), "u2", "pin 后新记录覆盖 leaf");
    assert.equal(effectiveLeafIdFromRecords([rec("u1"), rec("a1"), pin("p1", { v: 1, at: null }), rec("u2")]), "u2", "root pin 后新记录覆盖 leaf");
  });

  // ============================================================ 4) hub 端到端（attach fixture + 假桌面 relay）
  const TS = "2026-01-01T00:00:00.000Z";
  const HUB_SESSION_ID = "s-attach-relay-hub";
  const CWD = path.join(TMP, "cwd");
  fs.mkdirSync(CWD, { recursive: true });
  const msgRec = (id, parentId, role, text) => ({
    type: "message",
    id,
    parentId,
    timestamp: TS,
    message: { role, content: [{ type: "text", text }], ...(role === "assistant" ? { stopReason: "stop" } : {}) },
  });
  const sessionFile = path.join(SESSIONS_DIR, "attach-relay-hub.jsonl");
  const writeSession = (records) => fs.writeFileSync(sessionFile, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const appendRecord = (rec) => fs.appendFileSync(sessionFile, `${JSON.stringify(rec)}\n`);
  const baseRecords = [
    { type: "session", id: HUB_SESSION_ID, cwd: CWD, timestamp: TS },
    msgRec("u1", null, "user", "第一问"),
    msgRec("a1", "u1", "assistant", "答一"),
    msgRec("u2", "a1", "user", "第二问"),
    msgRec("a2", "u2", "assistant", "答二"),
  ];
  writeSession(baseRecords);
  // 非 live /entries 夹具（未注册、无 owner 指针）：文件末尾带有效 pi-undo-pin(at=a1)。
  const NONLIVE_PIN_ID = "s-nonlive-pin";
  const nonlivePinFile = path.join(SESSIONS_DIR, "nonlive-pin.jsonl");
  fs.writeFileSync(
    nonlivePinFile,
    [
      { type: "session", id: NONLIVE_PIN_ID, cwd: CWD, timestamp: TS },
      msgRec("u1", null, "user", "第一问"),
      msgRec("a1", "u1", "assistant", "答一"),
      msgRec("u2", "a1", "user", "第二问"),
      msgRec("a2", "u2", "assistant", "答二"),
      { type: "custom", id: "pin-nonlive", parentId: "a2", customType: "pi-undo-pin", data: { v: 1, at: "a1" }, timestamp: TS },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n") + "\n",
  );
  const claim = core.tryClaimOwner(sessionFile, { pid: process.ppid, cwd: CWD, token: "fixture-token" }, { agentDir: AGENT_DIR });
  assert.equal(claim.ok, true, `tryClaimOwner failed: ${claim.reason ?? "?"}`);

  const hub = createHubServer({
    fetchJson: async () => ({ tag_name: "v0.0.0" }),
    livenessScanMs: 0,
    autoUpdateIntervalMs: 0,
    attachRelay: { enabled: true, timeoutMs: 300 },
  });
  assert.ok(hub.attachRelay, "attachRelay 启用时 hub 暴露 relay server");
  const address = await hub.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${address.port}`;
  const authHeaders = { authorization: `Bearer ${hub.token}`, "content-type": "application/json" };
  const api = async (method, p, body) => {
    const res = await fetch(base + p, {
      method,
      headers: authHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    return { status: res.status, body: parsed };
  };
  const command = (text) => api("POST", `/v1/sessions/${encodeURIComponent(HUB_SESSION_ID)}/command`, { text });
  const getJson = (p) => api("GET", p);

  const hubSocketPath = hub.attachRelay.socketPath;
  const hubToken = fs.readFileSync(hub.attachRelay.tokenFile, "utf8").trim();
  const client = connectUnix(hubSocketPath);
  client.send({ v: 1, type: "hello", token: hubToken, sessionId: HUB_SESSION_ID, pid: 2468, cwd: CWD, relayVersion: 1, ops: ["rewind"] });
  const readyFrame = await client.nextFrame();
  assert.equal(readyFrame.type, "ready");
  assert.deepEqual(readyFrame.ops, ["rewind"]);
  assert.equal(readyFrame.epoch, 1);
  assert.equal(hub.attachRelay.socketPath, path.join(XDG_DIR, "pi-hub-relay", "relay.sock"), "默认 socket 走 XDG_RUNTIME_DIR/pi-hub-relay/relay.sock");
  assert.equal(hub.attachRelay.tokenFile, path.join(CONFIG_DIR, "relay-token"), "默认 token 走 configDir/relay-token");
  assert.equal(fs.existsSync(path.join(CONFIG_DIR, "relay-token")), true);

  let sessionObj = null;
  try {
    await testCase("P1-1 冷 hub（registry 无该会话）+ relay 已连接 ⇒ GET detail 只增顶层 relay（只 connected/ops，无 epoch），不 open/spawn", async () => {
      assert.equal(hub.registry.get(HUB_SESSION_ID) ?? null, null, "前置：registry 尚未 open");
      const detail = await getJson(`/v1/sessions/${encodeURIComponent(HUB_SESSION_ID)}`);
      assert.equal(detail.status, 200, JSON.stringify(detail.body));
      assert.equal(detail.body.session, null);
      assert.equal(detail.body.live, false);
      assert.deepEqual(detail.body.relay, { connected: true, ops: ["rewind"] });
      assert.equal(Object.keys(detail.body.relay).sort().join(","), "connected,ops", "顶层 relay 只允许 connected/ops（不透出 epoch）");
      assert.equal(detail.body.viewer?.alive, true);
      assert.equal(detail.body.viewer?.mode, "owner");
      assert.equal(detail.body.ownerUnavailable, undefined, "活 owner + 判据可用时不得标 ownerUnavailable");
      assert.equal(hub.registry.get(HUB_SESSION_ID) ?? null, null, "冷读 GET detail 不得 open/spawn AttachedSession");
      // 客户端同口径确认（web model.js#peekState）：真实冷 hub detail 直接判 attachRewind=true；去掉顶层 relay 则判只读。
      const { peekState } = await import("../packages/web/model.js");
      const peek = peekState(detail.body);
      assert.equal(peek.attachRewind, true, "冷 hub detail 必须直接让客户端判 attachRewind");
      assert.equal(peek.attachReadOnly, false);
      const withoutRelay = peekState({ ...detail.body, relay: undefined });
      assert.equal(withoutRelay.attachRewind, false, "阴控：无顶层 relay 时客户端仍判只读");
      assert.equal(withoutRelay.attachReadOnly, true);
    });

    await testCase("P2-1 非 live GET /entries 认 pi-undo-pin（pin 自身 id 不冒充 leafId；root pin/null；pin 后新记录覆盖）", async () => {
      assert.equal(hub.registry.get(NONLIVE_PIN_ID) ?? null, null, "前置：registry 无该会话");
      const first = await getJson(`/v1/sessions/${encodeURIComponent(NONLIVE_PIN_ID)}/entries`);
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.deepEqual(first.body.entries.map((e) => e.id), ["u1", "a1", "u2", "a2", "pin-nonlive"]);
      assert.equal(first.body.leafId, "a1", "有效 pin at=a1 ⇒ leafId=a1（不是 pin-nonlive）");
      assert.equal(first.body.nextSince, "a1");

      fs.appendFileSync(
        nonlivePinFile,
        `${JSON.stringify({ type: "custom", id: "pin-nonlive-root", parentId: null, customType: "pi-undo-pin", data: { v: 1, at: null }, timestamp: TS })}\n`,
      );
      const rooted = await getJson(`/v1/sessions/${encodeURIComponent(NONLIVE_PIN_ID)}/entries`);
      assert.equal(rooted.status, 200);
      assert.equal(rooted.body.leafId, null, "root pin at=null ⇒ leafId=null");
      assert.equal(rooted.body.nextSince, null);

      fs.appendFileSync(nonlivePinFile, `${JSON.stringify(msgRec("u3", "pin-nonlive-root", "user", "第三问"))}\n`);
      const afterNew = await getJson(`/v1/sessions/${encodeURIComponent(NONLIVE_PIN_ID)}/entries`);
      assert.equal(afterNew.status, 200);
      assert.equal(afterNew.body.leafId, "u3", "pin 之后的新普通记录覆盖 leaf");
      assert.equal(afterNew.body.nextSince, "u3");

      const detail = await getJson(`/v1/sessions/${encodeURIComponent(NONLIVE_PIN_ID)}`);
      assert.equal(detail.status, 200);
      assert.equal("relay" in detail.body, false, "非 attach-eligible 会话不给顶层 relay");
    });

    await testCase("hub e2e：/tree u2 → control 帧 → control_result+leaf_changed+pin → 200 形状 / entries / history / snapshot relay", async () => {
      const httpPromise = command("/tree u2");
      const control = await client.nextFrame(2000);
      assert.equal(control.type, "control");
      assert.equal(control.op, "rewind");
      assert.equal(control.entryId, "u2");
      assert.ok(control.requestId);
      client.send({
        v: 1,
        type: "control_result",
        requestId: control.requestId,
        ok: true,
        op: "rewind",
        entryId: "u2",
        leafId: "a1",
        text: "第二问",
        unchanged: false,
        pin: true,
      });
      client.send({ v: 1, type: "leaf_changed", entryId: "u2", leafId: "a1" });
      appendRecord({ type: "custom", id: "pin-1", parentId: "a1", customType: "pi-undo-pin", data: { v: 1, at: "a1" }, timestamp: TS });
      const res = await httpPromise;
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.ok, true);
      assert.equal(res.body.command, "tree");
      assert.equal(res.body.entryId, "u2");
      assert.equal(res.body.text, "第二问");
      assert.equal(res.body.leafId, "a1");
      assert.equal(res.body.landing, "before");
      assert.notEqual(res.body.unchanged, true);
      assert.equal(res.body.warnings, undefined);

      sessionObj = hub.registry.get(HUB_SESSION_ID);
      assert.ok(sessionObj, "POST /command 应打开 AttachedSession");
      assert.equal(sessionObj.mode, "attached");
      assert.equal(sessionObj.attachRelay, hub.attachRelay, "onSession 必须给 AttachedSession 挂 attachRelay");

      // 立即 GET /entries：attach 读文件 entries，leafId 来自 overlay（pin 落盘前后都应是 a1）
      const entriesNow = await getJson(`/v1/sessions/${encodeURIComponent(HUB_SESSION_ID)}/entries`);
      assert.equal(entriesNow.status, 200);
      assert.equal(entriesNow.body.leafId, "a1");
      assert.equal(entriesNow.body.nextSince, "a1");
      assert.deepEqual(entriesNow.body.entries.slice(0, 4).map((e) => e.id), ["u1", "a1", "u2", "a2"]);

      // 等 tail 读到 pin 并清 overlay：文件权威 (pi-undo-pin at=a1) 得到同一 leaf
      await waitUntil(() => sessionObj.leafOverlay === null, { label: "tail clears leafOverlay on pin" });
      const entriesAfterTail = await getJson(`/v1/sessions/${encodeURIComponent(HUB_SESSION_ID)}/entries`);
      assert.equal(entriesAfterTail.body.leafId, "a1");
      assert.equal(entriesAfterTail.body.nextSince, "a1");
      assert.ok(entriesAfterTail.body.entries.some((e) => e.id === "pin-1" && e.type === "custom"));

      // GET /history 显示回退后的分支（a1 活动路径 = u1 → a1，不含 u2/a2）
      const hist = await getJson(`/v1/sessions/${encodeURIComponent(HUB_SESSION_ID)}/history`);
      assert.equal(hist.status, 200, JSON.stringify(hist.body));
      assert.equal(hist.body.source, "live");
      assert.deepEqual(hist.body.messages.map((m) => m.text), ["第一问", "答一"]);
      assert.equal(hist.body.total, 2);

      // snapshot additive relay 字段
      const detail = await getJson(`/v1/sessions/${encodeURIComponent(HUB_SESSION_ID)}`);
      assert.equal(detail.status, 200);
      assert.equal(detail.body.session.mode, "attached");
      assert.deepEqual(detail.body.session.relay, { connected: true, ops: ["rewind"] });
    });

    await testCase("hub e2e：pin 后新消息（u3）落盘 + 再次 rewind（多次 rewind）", async () => {
      // 追加新消息到 pin 之后（parentId = pin-1）⇒ 活动路径 u1→a1→pin-1→u3
      appendRecord(msgRec("u3", "pin-1", "user", "第三问"));
      await waitUntil(() => sessionObj.treeLeafId === "u3", { timeoutMs: 3000, label: "tail sees u3" });
      let entries = await getJson(`/v1/sessions/${encodeURIComponent(HUB_SESSION_ID)}/entries`);
      assert.equal(entries.body.leafId, "u3");
      let hist = await getJson(`/v1/sessions/${encodeURIComponent(HUB_SESSION_ID)}/history`);
      assert.deepEqual(hist.body.messages.map((m) => m.text), ["第一问", "答一", "第三问"]);

      // 再次 rewind 到 a1（landing at，expectedLeaf=a1；当前 leaf=u3）
      const httpPromise = command("/tree a1");
      const control = await client.nextFrame(2000);
      assert.equal(control.type, "control");
      assert.equal(control.entryId, "a1");
      client.send({ v: 1, type: "control_result", requestId: control.requestId, ok: true, op: "rewind", entryId: "a1", leafId: "a1", text: null, unchanged: false, pin: true });
      client.send({ v: 1, type: "leaf_changed", entryId: "a1", leafId: "a1" });
      appendRecord({ type: "custom", id: "pin-2", parentId: "a1", customType: "pi-undo-pin", data: { v: 1, at: "a1" }, timestamp: TS });
      const res = await httpPromise;
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.leafId, "a1");
      assert.equal(res.body.landing, "at");
      assert.equal(res.body.text, null);
      await waitUntil(() => sessionObj.leafOverlay === null, { label: "tail clears overlay after second rewind" });
      entries = await getJson(`/v1/sessions/${encodeURIComponent(HUB_SESSION_ID)}/entries`);
      assert.equal(entries.body.leafId, "a1");
      hist = await getJson(`/v1/sessions/${encodeURIComponent(HUB_SESSION_ID)}/history`);
      assert.deepEqual(hist.body.messages.map((m) => m.text), ["第一问", "答一"]);

      // 幂等：leaf 已在 a1 ⇒ 200 unchanged:true，不发 control
      const again = await command("/tree a1");
      assert.equal(again.status, 200);
      assert.equal(again.body.unchanged, true);
      assert.equal(again.body.leafId, "a1");
      assert.equal(again.body.message, "已在该点位");
      await assert.rejects(client.nextFrame(120), /timeout waiting for frame/);
    });

    await testCase("错误映射：busy/not_found/cancelled/no_host_api/bad_request/未知码 → HTTP 状态+code+hint（control_result busy/cancelled 保持 §6.4 文案）", async () => {
      const cases = [
        ["busy", 409, "busy", "桌面会话正忙：等当前轮次结束、清空编辑器草稿或排队消息后重试"],
        ["not_found", 400, "invalid_command_args", "entryId 必须是该会话树里存在的条目（可用 /v1/sessions/:id/entries 或 /history 返回的 entryId）"],
        ["cancelled", 409, "busy", "桌面端取消了这次换叶（session_before_tree hook 取消）；可稍后重试"],
        ["no_host_api", 409, "attached_read_only", "桌面 pi 版本缺 navigateTree/sessionManager API；只能在桌面升级 pi 后回退"],
        ["bad_request", 400, "invalid_command_args", "entryId 必须是该会话树里存在的条目（可用 /v1/sessions/:id/entries 或 /history 返回的 entryId）"],
        ["not_a_frozen_code", 400, "invalid_command_args", "entryId 必须是该会话树里存在的条目（可用 /v1/sessions/:id/entries 或 /history 返回的 entryId）"],
      ];
      for (const [code, expectedStatus, expectedCode, expectedHint] of cases) {
        const call = command("/tree u1");
        const control = await client.nextFrame(2000);
        assert.equal(control.type, "control");
        assert.equal(control.entryId, "u1");
        client.send({ v: 1, type: "control_result", requestId: control.requestId, ok: false, op: "rewind", error: { code, message: `fixture-${code}` } });
        const res = await call;
        assert.equal(res.status, expectedStatus, `${code} status=${res.status} body=${JSON.stringify(res.body)}`);
        assert.equal(res.body?.error?.code, expectedCode, `${code} code`);
        assert.equal(res.body?.error?.hint, expectedHint, `${code} hint 保持 §6.4 文案`);
      }
      // 全部失败后 leaf 未被覆盖：仍是 a1
      const entries = await getJson(`/v1/sessions/${encodeURIComponent(HUB_SESSION_ID)}/entries`);
      assert.equal(entries.body.leafId, "a1");
    });

    await testCase("错误映射：300ms（可缩短）无 control_result ⇒ 409 busy + 未确认 hint（不谎报成功、不自动重试）", async () => {
      const started = Date.now();
      const call = command("/tree u1");
      const control = await client.nextFrame(2000);
      assert.equal(control.type, "control");
      const res = await call;
      const elapsed = Date.now() - started;
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.equal(res.body?.error?.code, "busy");
      assert.equal(res.body?.error?.hint, "桌面尚未确认回退，结果可能已生效，请刷新历史确认");
      assert.ok(elapsed >= 250 && elapsed < 2000, `timeout elapsed=${elapsed}ms`);
      // 超时后连接仍可用：ping 有 ack
      client.send({ v: 1, type: "ping" });
      assert.equal((await client.nextFrame()).type, "ack");
      const entries = await getJson(`/v1/sessions/${encodeURIComponent(HUB_SESSION_ID)}/entries`);
      assert.equal(entries.body.leafId, "a1");
    });

    await testCase("P2-6 relay 单飞 in-flight busy ⇒ 409 busy + 「上一条回退仍在进行，请稍后重试」（不谎称未确认）", async () => {
      const savedRelay = sessionObj.attachRelay;
      try {
        sessionObj.attachRelay = {
          status: () => ({ connected: true, ops: ["rewind"], epoch: 7 }),
          rewind: async () => {
            throw Object.assign(new Error("another rewind control request is already in flight"), { code: "busy" });
          },
        };
        const res = await command("/tree a2");
        assert.equal(res.status, 409, JSON.stringify(res.body));
        assert.equal(res.body?.error?.code, "busy");
        assert.equal(res.body?.error?.hint, "上一条回退仍在进行，请稍后重试");
        assert.notEqual(res.body?.error?.hint, "桌面尚未确认回退，结果可能已生效，请刷新历史确认", "in-flight busy 不得复用 timeout 未确认 hint");
      } finally {
        sessionObj.attachRelay = savedRelay;
      }
      const entries = await getJson(`/v1/sessions/${encodeURIComponent(HUB_SESSION_ID)}/entries`);
      assert.equal(entries.body.leafId, "a1", "busy 不改变 leaf");
    });

    await testCase("阴控：control_result 误报 leafId ⇒ 409 busy（不应用 overlay/不谎报成功）；随后正确重试成功", async () => {
      const call = command("/tree u1");
      const control = await client.nextFrame(2000);
      assert.equal(control.type, "control");
      // 目标 u1 是 user ⇒ expectedLeaf = parentId ?? null = null；误报 a2
      client.send({ v: 1, type: "control_result", requestId: control.requestId, ok: true, op: "rewind", entryId: "u1", leafId: "a2", text: "第一问", unchanged: false, pin: true });
      const res = await call;
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.equal(res.body?.error?.code, "busy");
      assert.match(res.body?.error?.message ?? "", /不一致/);
      assert.equal(sessionObj.leafOverlay?.leafId ?? "a1", "a1", "误报 leafId 不得写入 overlay");
      let entries = await getJson(`/v1/sessions/${encodeURIComponent(HUB_SESSION_ID)}/entries`);
      assert.equal(entries.body.leafId, "a1");

      // 正确结果（根回退 leafId=null + pin at=null）
      const retry = command("/tree u1");
      const control2 = await client.nextFrame(2000);
      client.send({ v: 1, type: "control_result", requestId: control2.requestId, ok: true, op: "rewind", entryId: "u1", leafId: null, text: "第一问", unchanged: false, pin: true });
      client.send({ v: 1, type: "leaf_changed", entryId: "u1", leafId: null });
      appendRecord({ type: "custom", id: "pin-3", parentId: null, customType: "pi-undo-pin", data: { v: 1, at: null }, timestamp: TS });
      const ok = await retry;
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.equal(ok.body.leafId, null);
      assert.equal(ok.body.landing, "before");
      assert.equal(ok.body.text, "第一问");
      entries = await getJson(`/v1/sessions/${encodeURIComponent(HUB_SESSION_ID)}/entries`);
      assert.equal(entries.body.leafId, null);
      await waitUntil(() => sessionObj.leafOverlay === null, { label: "tail clears overlay on root pin" });
      entries = await getJson(`/v1/sessions/${encodeURIComponent(HUB_SESSION_ID)}/entries`);
      assert.equal(entries.body.leafId, null, "root pin at=null 文件权威 leaf=null");
      const hist = await getJson(`/v1/sessions/${encodeURIComponent(HUB_SESSION_ID)}/history`);
      assert.equal(hist.status, 200);
      assert.deepEqual(hist.body.messages, []);
      assert.equal(hist.body.total, 0);
      // 根回退 also idempotent:
      const again = await command("/tree u1");
      assert.equal(again.status, 200);
      assert.equal(again.body.unchanged, true);
      assert.equal(again.body.leafId, null);
    });

    await testCase("错误映射：等待中连接断开 ⇒ 409 attached_read_only（不重试不 fork）；无 relay ⇒ 409 attached_read_only + 原 hint", async () => {
      // 当前 leaf=null（根 pin）；目标 a2 expectedLeaf=a2 ≠ null ⇒ 会发 control
      const call = command("/tree a2");
      const control = await client.nextFrame(2000);
      assert.equal(control.type, "control");
      assert.equal(control.entryId, "a2");
      client.close();
      const res = await call;
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.equal(res.body?.error?.code, "attached_read_only");
      await waitUntil(() => hub.attachRelay.status(HUB_SESSION_ID).connected === false, { label: "relay disconnect reflected" });
      const noRelay = await command("/tree a2");
      assert.equal(noRelay.status, 409, JSON.stringify(noRelay.body));
      assert.equal(noRelay.body?.error?.code, "attached_read_only");
      assert.equal(noRelay.body?.error?.hint, "attach 只读跟随：回滚请在桌面端做");
    });

    await testCase("阴控：重连 ops:[]（旧插件/不支持 rewind）⇒ /tree 409 attached_read_only，snapshot relay ops=[]；再重连恢复", async () => {
      const client2 = connectUnix(hubSocketPath);
      client2.send({ v: 1, type: "hello", token: hubToken, sessionId: HUB_SESSION_ID, pid: 2469, cwd: CWD, relayVersion: 1, ops: [] });
      const ready2 = await client2.nextFrame();
      assert.equal(ready2.type, "ready");
      assert.deepEqual(ready2.ops, []);
      assert.equal(ready2.epoch, 2, "重连 epoch 递增");
      const detail = await getJson(`/v1/sessions/${encodeURIComponent(HUB_SESSION_ID)}`);
      assert.deepEqual(detail.body.session.relay, { connected: true, ops: [] });
      const res = await command("/tree u1");
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.equal(res.body?.error?.code, "attached_read_only");
      assert.equal(res.body?.error?.hint, "attach 只读跟随：回滚请在桌面端做");
      client2.close();
      await waitUntil(() => hub.attachRelay.status(HUB_SESSION_ID).connected === false, { label: "client2 disconnect" });

      const client3 = connectUnix(hubSocketPath);
      client3.send({ v: 1, type: "hello", token: hubToken, sessionId: HUB_SESSION_ID, pid: 2470, cwd: CWD, relayVersion: 1, ops: ["rewind"] });
      const ready3 = await client3.nextFrame();
      assert.equal(ready3.type, "ready");
      assert.equal(ready3.epoch, 3);
      assert.deepEqual(ready3.ops, ["rewind"]);
      client3.close();
    });
  } finally {
    try {
      client.close();
    } catch {
      /* ignore */
    }
    await hub.close();
  }

  // ============================================================ 5) 门控：默认不自动启动 relay（createHubServer 无 attachRelay）
  await testCase("默认关闭：createHubServer 不传 attachRelay ⇒ hub.attachRelay=null，不 bind relay socket", async () => {
    const relaySock = path.join(XDG_DIR, "pi-hub-relay", "relay.sock");
    assert.equal(fs.existsSync(relaySock), false, "前置：上一个 hub.close() 已清理 socket");
    const hub2 = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }), livenessScanMs: 0, autoUpdateIntervalMs: 0 });
    assert.equal(hub2.attachRelay, null);
    const addr2 = await hub2.listen({ port: 0, host: "127.0.0.1" });
    assert.ok(addr2.port > 0);
    assert.equal(fs.existsSync(relaySock), false, "默认不得自动启动 relay（不创建 socket）");
    await hub2.close();
  });
} finally {
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

console.log(`\nATTACH-RELAY: ${fail === 0 ? "OK" : "FAIL"} (${pass} passed, ${fail} failed)`);
if (fail > 0) {
  for (const { name, err } of failures) console.log(`\n--- ${name}\n${err?.stack ?? err}`);
  process.exit(1);
}
