// No sudo binary, plugin or credentials. Exercise the real kernel peer check.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { liveSessionEnv, openApprovalChannel, stripBridgeEnv } from "../src/plugin-boundary/index.mjs";

const env = { PI_HUB_REMOTE_SUDO: "1", PI_HUB_APPROVAL_SOCKET: "inherited", PI_HUB_REMOTE_SUDO_COMMANDS: '["/usr/bin/id -u"]' };
assert.deepEqual(stripBridgeEnv(env), {});
assert.deepEqual(liveSessionEnv({}, env), { PI_HUB: "1" });
const session = { child: { pid: process.pid }, extensionsPlan: { mode: "all" } };
assert.equal(await openApprovalChannel({ session, env: {} }), null);
assert.equal(await openApprovalChannel({ session, env: { ...env, PI_HUB_NO_AUTH: "1" } }), null);
assert.equal(await openApprovalChannel({ session: { extensionsPlan: { mode: "none" } }, env }), null);
if (process.platform !== "linux" || !fs.existsSync("/usr/bin/python3")) {
  await assert.rejects(openApprovalChannel({ session, env }));
  console.log("approval-channel: unsupported platform fails closed; peer tests SKIP");
  process.exit(77);
}
await assert.rejects(openApprovalChannel({ session, env: { ...env, PI_HUB_REMOTE_SUDO_COMMANDS: '[null]' } }));
const cards = [];
const dialog = (rec, answer, signal, actor) => cards.push({ ...rec, answer, signal, actor });
const channel = await openApprovalChannel({ session, dialog, env });
const params = { command: "/usr/bin/id -u", reason: "fixture only" };
const start = { type: "tool_start", name: "sudo_exec", id: "first", args: params };
const confirm = { type: "request", v: 1, method: "confirm", source: "main", id: "c", params };
const password = { ...confirm, method: "password", id: "p" };
const send = (frame) => {
  const socket = net.createConnection(channel.path);
  let data = "";
  socket.on("data", chunk => { data += chunk; });
  socket.on("error", err => assert.equal(err.code, "ECONNRESET"));
  const response = new Promise(resolve => socket.once("close", () => resolve(data && JSON.parse(data).result)));
  socket.setTimeout(3000, () => socket.destroy());
  socket.write(JSON.stringify(frame) + "\n");
  return { socket, response };
};
async function blocked(frame) {
  const before = cards.length;
  assert.equal(await send(frame).response, "");
  assert.equal(cards.length, before);
}
async function until(check) {
  const deadline = Date.now() + 2000;
  while (!check()) {
    assert(Date.now() < deadline, "timeout waiting for channel");
    await delay(10);
  }
}
try {
  assert.equal(liveSessionEnv({ approval: channel }, env).PI_HUB_APPROVAL_SOCKET, channel.path);
  assert.equal(fs.statSync(path.dirname(channel.path)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(channel.path).mode & 0o777, 0o600);
  await blocked(confirm);
  channel.observe(start);
  // Same uid, but a descendant of the authorized process is not that process.
  await promisify(execFile)(process.execPath, ["-e", [
    'const s = require("net").createConnection(process.argv[1]);',
    's.on("error", () => {}).on("data", () => process.exitCode = 1);',
    's.setTimeout(2000, () => process.exit(2)); s.write(process.argv[2]);',
  ].join("\n"), channel.path, JSON.stringify(confirm) + "\n"], { env: {} });
  assert.equal(cards.length, 0);
  await blocked(password);
  for (const patch of [{ v: 2 }, { source: "child" }, { method: "ask" }, { toolCallId: "other" },
    { params: { ...params, command: "/usr/bin/id" } }, { params: { ...params, reason: "different" } },
    { params: { ...params, reason: "" } }, { id: "" }, { id: "x".repeat(65536) }]) await blocked({ ...confirm, ...patch });
  const pending = send(confirm);
  await until(() => cards.length === 1);
  await blocked(confirm);
  channel.observe({ ...start, id: "second" });
  assert(cards[0].signal.aborted);
  assert.equal(await pending.response, "");
  channel.observe({ ...start, id: "third" });
  await blocked(confirm);
  channel.observe({ type: "settled" });
  channel.observe(start);
  channel.abort();
  channel.observe(start);
  await blocked(confirm);
  channel.observe({ type: "settled" });
  for (const args of [{ ...params, command: "" }, { ...params, command: "/usr/bin/id" },
    { ...params, reason: " \t" }, { ...params, reason: "x\u202Ey" }]) {
    channel.observe({ ...start, args });
    await blocked({ ...confirm, params: args });
    channel.reset();
  }
  session.pendingUserMessage = {};
  const delayed = send(confirm);
  await once(delayed.socket, "connect");
  await delay(80);
  assert.equal(cards.length, 1);
  session.pendingUserMessage = null;
  channel.observe(start);
  await until(() => cards.length === 2);
  cards[1].answer({ confirmed: true }, "fixture-actor");
  assert.deepEqual(await delayed.response, { confirmed: true });
  await blocked(confirm);
  await blocked({ ...password, id: "c" });
  const second = send(password);
  await until(() => cards.length === 3);
  assert.equal(cards[2].actor, "fixture-actor");
  assert(cards[2].sensitive && cards[2].masked);
  second.socket.destroy();
  await until(() => cards[2].signal.aborted);
  await blocked(password);
  channel.observe({ type: "tool_end", id: start.id });
  await blocked(confirm);
  channel.observe(start);
  const closing = send(confirm);
  await until(() => cards.length === 4);
  channel.close();
  assert.equal(await closing.response, "");
  assert(cards[3].signal.aborted);
  assert(!fs.existsSync(path.dirname(channel.path)));
  console.log("approval-channel PASS env, peer, order, overlap, invalid frames, delayed start, EOF, close");
} finally {
  channel.close();
}
