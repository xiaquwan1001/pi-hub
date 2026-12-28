// Optional live integration: PI_HUB_PI_BIN=<pi cli> PI_HUB_TEST_PROVIDER=<path to pi-subagents index.ts>
// Uses a private agent dir and a loopback-only scripted model. No real credentials or model calls.
// --long: hold the child past the first real lease deadline to verify heartbeat renewal.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

const provider = process.env.PI_HUB_TEST_PROVIDER;
if (!provider || !fs.existsSync(provider)) throw new Error("set PI_HUB_TEST_PROVIDER to the installed provider entrypoint");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "hub-host-rpc-"));
const agent = path.join(root, "agent");
fs.mkdirSync(agent);
for (const key of Object.keys(process.env)) {
  if (!/^(PATH|Path|SystemRoot|LANG|PI_HUB_PI_BIN)$/.test(key)) delete process.env[key];
}
Object.assign(process.env, {
  HOME: root, TMPDIR: root, PI_CODING_AGENT_DIR: agent, PI_HUB_CONFIG_DIR: path.join(root, "hub"),
  PI_HUB_EXTENSIONS: path.resolve(provider), PI_SKIP_VERSION_CHECK: "1", PI_OFFLINE: "1",
});
const { Registry } = await import("../src/registry.mjs");
const registry = new Registry({ log: (event, ...args) => console.log(event, ...args) });
const task = "CHILD_ONLY_987: perform the fixture task";
let childStarted = false;
let parentNotified = false;
let allowChild;
const barrier = new Promise((resolve) => { allowChild = resolve; });
const mock = http.createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const { messages, tools } = JSON.parse(body);
  const last = messages.at(-1);
  const launch = messages.some((m) => JSON.stringify(m.content).includes("LAUNCH_987"));
  let delta;
  if (!launch) {
    assert.ok(body.includes("CHILD_ONLY_987"));
    childStarted = true;
    await barrier;
    delta = { content: "CHILD_FINISHED_987" };
  } else if (last.role === "tool") {
    delta = { content: "Parent yielded." };
  } else if (messages.some((m) => JSON.stringify(m.content).includes("CHILD_FINISHED_987"))) {
    parentNotified = true;
    delta = { content: "Parent acknowledged." };
  } else {
    assert.ok(tools.some((t) => t.function.name === "subagent"));
    delta = { tool_calls: [{ index: 0, type: "function", id: "call_test1", function: { name: "subagent", arguments: JSON.stringify({ agent: "delegate", task, async: true }) } }] };
  }
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const [fragment, finish_reason] of [[{ role: "assistant", ...delta }, null], [{}, delta.tool_calls ? "tool_calls" : "stop"]]) {
    const chunk = { id: "local", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta: fragment, finish_reason }] };
    res.write("data: " + JSON.stringify(chunk) + "\n\n");
  }
  res.end("data: [DONE]\n\n");
});
async function until(check, label) {
  const start = Date.now();
  while (!check()) {
    assert.ok(Date.now() - start < 20_000, label);
    await delay(50);
  }
}
try {
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  fs.writeFileSync(path.join(agent, "settings.json"), JSON.stringify({ defaultProjectTrust: "never", defaultProvider: "loopback", defaultModel: "fixture" }));
  fs.writeFileSync(path.join(agent, "models.json"), JSON.stringify({ providers: { loopback: {
    baseUrl: "http://127.0.0.1:" + mock.address().port + "/v1", api: "openai-completions", apiKey: "local-test-only", models: [{ id: "fixture" }],
  } } }));
  const id = randomUUID();
  const session = await registry.open({ id, cwd: root, model: "loopback/fixture" });
  let settled = 0;
  let privateFrames = 0;
  let widgets = 0;
  session.subscribe((event) => {
    if (event.statusKey?.includes("session-liveness")) privateFrames++;
    if (event.type === "ui_notify" && event.method === "setWidget") widgets++;
    if (event.type === "settled") settled++;
    if (["status", "tool_end", "settled", "closed", "error"].includes(event.type)) console.log(event.type, event.status ?? "", event.isError ? event.preview?.slice(0, 200) : "", "held", session.hasBackgroundWork);
  });
  await session.command("prompt", { message: "LAUNCH_987" });
  await until(() => settled === 1 || session.closed, "first settle");
  assert.ok(session.hasBackgroundWork && !session.closed, "parent must survive first settle");
  await until(() => childStarted, "child began");
  session.lastActivity = 0;
  if (process.argv.includes("--long")) {
    const deadline = session.backgroundUntil;
    // pi-subagents may refresh its own widget. Only the lease is private.
    const contentAt = session.lastContentAt;
    while (performance.now() <= deadline) {
      await delay(5_000);
      assert.ok(session.hasBackgroundWork && !session.closed, "renewal must keep the parent parked");
      assert.equal(registry.reap(0), 0);
      assert.equal(registry.evictIdle(0), null);
    }
    assert.ok(session.backgroundUntil > deadline, "original lease expired without renewal");
    assert.equal(session.lastContentAt, contentAt, "lease must not advance the unread clock");
    assert.equal(privateFrames, 0);
    console.log("HOST-LIVENESS-RPC: renewed beyond initial deadline; widget events", widgets);
  }
  assert.equal(registry.reap(0), 0);
  assert.equal(registry.evictIdle(0), null);
  allowChild();
  await until(() => session.closed, "automatic wake then release");
  assert.equal(parentNotified, true);
  assert.equal(session.hasBackgroundWork, false);
  assert.equal(settled, 2);
  assert.equal(registry.get(id), null);
  assert.equal(privateFrames, 0, "private status leaked to subscribers");
  assert.ok(!session.ring.some((e) => e.statusKey?.includes("session-liveness")));
  console.log("HOST-LIVENESS-RPC: PASS");
} finally {
  allowChild();
  registry.closeAll();
  mock.close();
  mock.closeAllConnections();
  fs.rmSync(root, { recursive: true, force: true });
}
