#!/usr/bin/env node
// 真实 HTTP / LiveSession RPC，假 stdin：工具收到 HTTP 回包后才会退出，pi 才能确认 abort。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "./_isolate.mjs";

const cwd = tempDir("workspace");
process.env.PI_HUB_AGENT_DIR = tempDir("agent");
process.env.PI_HUB_CONFIG_DIR = tempDir("config");
process.env.PI_HUB_PI_BIN = path.join(cwd, "unused-pi");
process.env.PI_HUB_WEB = "off";
delete process.env.PI_HUB_NO_AUTH;
const { createHubServer } = await import("../src/server.mjs");
const { LiveSession } = await import("../src/pi-session.mjs");
const { verifySessionToken, revokeSessionToken } = await import("../src/session-token.mjs");
const { COMMAND_AUDIT_FILE } = await import("../src/command-audit.mjs");
const hub = createHubServer({ livenessScanMs: 0, autoUpdateIntervalMs: 0 });
const writes = [];
hub.registry.createSession = (opts) => {
  const s = new LiveSession(opts);
  s.start = async () => {
    s.child = { stdin: { writable: true, write: (line) => writes.push(JSON.parse(line)) } };
    s.ready = true;
  };
  return s;
};
const { port } = await hub.listen({ host: "127.0.0.1", port: 0 });
const send = (s, frame) => s.onStdout(JSON.stringify(frame) + "\n");
const abort = (s, token) => fetch(`http://127.0.0.1:${port}/v1/sessions/${s.id}/abort`, {
  method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{}", signal: AbortSignal.timeout(2000),
});
const audit = () => fs.readFileSync(path.join(process.env.PI_HUB_CONFIG_DIR, COMMAND_AUDIT_FILE), "utf8");
const results = () => audit().trim().split("\n").map((line) => JSON.parse(line).resultCode);
const sentinel = "must-not-log-rpc-detail";
try {
  const old = await hub.registry.open({ id: "old", cwd });
  const peer = await hub.registry.open({ id: "peer", cwd });
  send(old, { type: "agent_start" });
  send(old, { type: "tool_execution_start", toolCallId: "t", toolName: "example" });
  const accepted = await abort(old, old.hubToken);
  assert.equal(accepted.status, 202);
  assert.deepEqual(await accepted.json(), { ok: true });
  assert.deepEqual(writes, [{ id: "c1", type: "abort" }]);
  assert.equal(old.pending.size, 1);
  assert.equal(old.state.isStreaming, true, "受理不能伪造 idle");
  assert.deepEqual(results(), ["accepted"]);
  send(old, { type: "tool_execution_end", toolCallId: "t", toolName: "example" });
  send(old, { type: "agent_settled", aborted: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(old.closed, true, "settled 先于 RPC 回包时仍由 registry 正常回收");
  assert.deepEqual(results(), ["accepted", "settled"]);
  assert.equal(hub.registry.get(peer.id), peer);

  const s = await hub.registry.open({ id: "current", cwd });
  const reply = (success) => send(s, { type: "response", command: "abort", id: writes.at(-1).id, success, error: sentinel });
  const subscribers = s.subscribers.size;
  for (const success of [true, false]) {
    assert.equal((await abort(s, s.hubToken)).status, 202);
    reply(success);
    await Promise.resolve();
    assert.deepEqual(results().slice(-2), ["accepted", success ? "confirmed" : "failed"]);
    assert.equal(s.pending.size, 0);
    assert.equal(s.subscribers.size, subscribers);
  }
  // 缩短真 RPC 的测试超时，不改全局时钟；无回包也不能悬挂、静默或重试。
  const command = s.command.bind(s);
  s.command = (type, payload) => command(type, payload, { timeoutMs: 10 });
  assert.equal((await abort(s, s.hubToken)).status, 202);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(results().slice(-2), ["accepted", "timeout"]);
  assert.equal(s.pending.size, 0);
  assert.equal(s.subscribers.size, subscribers);
  assert.equal(writes.length, 4);
  s.command = command;
  s.child.stdin.writable = false;
  const failed = await abort(s, s.hubToken);
  assert.equal(failed.status, 503, "写入前失败不能报受理");
  assert.equal((await failed.json()).error.code, "pi_stdin_closed");
  assert.equal(results().at(-1), "dispatch_failed");
  s.child.stdin.writable = true;

  // 跨会话窄令牌、主令牌仍等真实 RPC 结果，不能一律异步成功。
  const before = audit();
  for (const token of [peer.hubToken, hub.token]) {
    s.child.stdin.write = (line) => {
      writes.push(JSON.parse(line));
      setImmediate(() => reply(true));
    };
    assert.equal((await abort(s, token)).status, 200);
    assert.equal(s.pending.size, 0);
  }
  assert.equal(audit(), before);
  for (const value of [sentinel, old.hubToken, s.hubToken, peer.hubToken]) assert.ok(!before.includes(value));
  for (const row of before.trim().split("\n").map((line) => JSON.parse(line))) {
    assert.equal(row.source, "self-abort");
    assert.equal(row.command, "abort");
    assert.ok(["old", "current"].includes(row.sessionId));
  }
  // fork 后仍是同一子进程；旧 ID 的回收不能撤销它，已撤销的凭据也不能随 rekey 复活。
  const move = (id) => hub.registry.rekey(s.rekey({ id, cwd }), id, s);
  move("forked");
  revokeSessionToken("current");
  assert.deepEqual(verifySessionToken(s.hubToken), { ok: true, sessionId: "forked" });
  assert.equal((await abort(s, s.hubToken)).status, 202);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(results().slice(-2), ["accepted", "confirmed"]);
  revokeSessionToken("forked");
  move("moved-again");
  assert.equal(verifySessionToken(s.hubToken).ok, false);
  assert.equal(verifySessionToken(peer.hubToken).sessionId, "peer");
  console.log("SESSION-SELF-ABORT: OK");
} finally {
  await hub.close();
}
