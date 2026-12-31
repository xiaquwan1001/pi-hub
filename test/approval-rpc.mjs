// Optional offline integration. Real Pi + @pi-archimedes/sudo and core. The
// provider's test seam sends *only* a synthetic value to a non-privileged stub.
// No real provider calls, sudo binary, user config, credentials or session data.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

const mods = path.resolve(process.env.PI_HUB_TEST_MODULES || path.join(os.homedir(), ".pi/agent/npm/node_modules"));
for (const name of ["sudo", "core"]) fs.accessSync(path.join(mods, "@pi-archimedes", name, "package.json"));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "approval-"));
const agent = path.join(root, "agent");
const entryDir = path.join(root, "remote-approval");
const receipt = path.join(root, "receipt");
const stub = path.join(root, "stub.cjs");
const entry = path.join(entryDir, "index.ts");
for (const key of Object.keys(process.env)) if (!["PATH", "LANG", "PI_HUB_PI_BIN"].includes(key)) delete process.env[key];
Object.assign(process.env, {
  HOME: root, TMPDIR: root, PI_CODING_AGENT_DIR: agent, PI_HUB_CONFIG_DIR: path.join(root, "hub"),
  PI_HUB_REMOTE_SUDO: "1", PI_SKIP_VERSION_CHECK: "1", PI_OFFLINE: "1",
  PI_HUB_ALLOW_PLAINTEXT_SUDO_PASSWORD: "1", // must NOT override the approval gate
});
fs.mkdirSync(agent);
fs.mkdirSync(entryDir);
fs.copyFileSync(new URL("../packages/remote-approval/package.json", import.meta.url), path.join(entryDir, "package.json"));
fs.symlinkSync(mods, path.join(entryDir, "node_modules"), "dir");
fs.copyFileSync(new URL("../packages/remote-approval/index.ts", import.meta.url), path.join(entryDir, "adapter.ts"));
fs.writeFileSync(entry, 'import {registerRemoteSudo} from "./adapter.ts"; import {spawn} from "node:child_process";\n' +
  'export default pi => registerRemoteSudo(pi, { spawner: (bin, args, opts) => spawn(process.execPath, [' +
  JSON.stringify(stub) + ', bin, ...args], opts) });\n');
const sentinel = "TESTONLY" + randomUUID().replaceAll("-", "");
let command;
const reason = "Hub approval fixture";
const digest = createHash("sha256").update(sentinel + "\n").digest("hex");
fs.writeFileSync(stub, 'const fs=require("node:fs");const input=fs.readFileSync(0,"utf8");\n'+
  'if(JSON.stringify(process.argv.slice(2))!==JSON.stringify(["sudo","-S","-p","","/usr/bin/id","-u"]))process.exit(9);\n'+
  'fs.appendFileSync(' + JSON.stringify(receipt) + ', "stub-called\\n");\n'+
  'if(require("node:crypto").createHash("sha256").update(input).digest("hex")!==' + JSON.stringify(digest) +
  ') process.exit(8); console.log("STUB_OK");');
const requests = [];
const mock = http.createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  requests.push(body);
  const { messages, tools } = JSON.parse(body);
  const last = messages.at(-1);
  const delta = last.role === "tool" || !tools?.some(t => t.function.name === "sudo_exec") ? { content: "done" } : {
    tool_calls: [{ index: 0, type: "function", id: "call_" + requests.length,
      function: { name: "sudo_exec", arguments: JSON.stringify({ command, reason }) } }],
  };
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const [part, finish_reason] of [[{ role: "assistant", ...delta }, null], [{}, delta.tool_calls ? "tool_calls" : "stop"]]) {
    const frame = { id: "local", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta: part, finish_reason }] };
    res.write("data: " + JSON.stringify(frame) + "\n\n");
  }
  res.end("data: [DONE]\n\n");
});
const { createHubServer } = await import("../src/server.mjs");
const logs = [];
const report = console.log;
console.log = (...args) => logs.push(args);
const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }), livenessScanMs: 0 });
const { port } = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = "http://127.0.0.1:" + port;
const primary = { authorization: "Bearer " + hub.token };
const auth = { ...primary };
async function post(p, body, status = 200, extra = {}) {
  const res = await fetch(base + p, { method: "POST", headers: { ...auth, ...extra, "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json();
  assert.equal(res.status, status, p + " " + (data.error?.message ?? res.status));
  assert(!JSON.stringify(data).includes(sentinel));
  return data;
}
async function until(check, label) {
  const end = Date.now() + 15_000;
  while (!check()) {
    assert(Date.now() < end, label);
    await delay(30);
  }
}
try {
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  async function pair() {
    const { code } = await post("/v1/pair/code", {}, 201, primary);
    const token = randomBytes(32).toString("base64url");
    await post("/v1/pair/claim", { code, token, name: "fixture", platform: "test" });
    return { authorization: "Bearer " + token };
  }
  const other = await pair();
  Object.assign(auth, await pair());
  async function webLogin(token) {
    const login = await fetch(base + "/v1/web/login", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const { csrf } = await (await fetch(base + "/v1/web/csrf", { headers: { cookie } })).json();
    assert.ok(csrf);
    return { authorization: "", cookie, "x-pi-csrf": csrf };
  }
  const viewer = await webLogin(hub.token);
  const pairedWeb = await webLogin(auth.authorization.slice(7));
  const settings = { packages: [entryDir], defaultProjectTrust: "never", defaultProvider: "loopback", defaultModel: "fixture" };
  fs.writeFileSync(path.join(agent, "models.json"), JSON.stringify({ providers: { loopback: {
    baseUrl: "http://127.0.0.1:" + mock.address().port + "/v1", api: "openai-completions", apiKey: "fixture", models: [{ id: "fixture" }],
  } } }));
  for (const scenario of ["disabled", "none", "default-command", "reject", "cancel", "insecure", "abort", "cached-off", "not-listed", "confirm-insecure", "expired", "success"]) {
    fs.writeFileSync(path.join(agent, "settings.json"), JSON.stringify({ ...settings,
      "archimedes.sudo": { confirmWhenCached: scenario !== "cached-off" },
    }));
    process.env.PI_HUB_REMOTE_SUDO = scenario === "disabled" ? "0" : "1";
    command = scenario === "default-command" ? "id -g" : "/usr/bin/id -u";
    delete process.env.PI_HUB_REMOTE_SUDO_COMMANDS;
    if (scenario === "not-listed") process.env.PI_HUB_REMOTE_SUDO_COMMANDS = '["/usr/bin/id"]';
    if (scenario === "success") process.env.PI_HUB_REMOTE_SUDO_COMMANDS = JSON.stringify([command]);
    const created = await post("/v1/sessions", {
      cwd: root, model: "loopback/fixture", ...(scenario === "none" ? { extensions: "none" } : {}),
    }, 201);
    const id = created.session.id;
    const session = hub.registry.get(id);
    const disabled = ["disabled", "none"].includes(scenario);
    assert.equal(Boolean(session.approval), !disabled);
    const prefix = "/v1/sessions/" + id;
    const events = [];
    session.subscribe(e => events.push(e));
    const ui = () => events.filter(e => e.type === "ui_request");
    const end = () => events.find(e => e.type === "tool_end");
    const client = ({ success: pairedWeb, cancel: viewer, "default-command": viewer, reject: primary })[scenario] ?? auth;
    const answer = (n, body, status = 200, headers = client) => post(prefix + "/ui/" + ui()[n].uiId, body, status, headers);
    await post(prefix + "/prompt", { text: "APPROVAL_FIXTURE" });
    await until(() => ui().length || end() || session.closed, "confirm or tool result");
    if (disabled) {
      assert(!JSON.parse(requests.at(-1)).tools?.some(t => t.function.name === "sudo_exec"));
      assert(session.closed && !ui().length && !fs.existsSync(receipt));
      report("approval-rpc PASS", scenario);
      continue;
    }
    if (["cached-off", "not-listed"].includes(scenario)) {
      await until(() => session.closed, "blocked session");
      assert.match(end().preview, scenario === "cached-off" ? /confirmWhenCached/ : /not confirmed/);
      assert(!ui().length && !fs.existsSync(receipt));
      report("approval-rpc PASS", scenario);
      continue;
    }
    assert.equal(ui()[0]?.method, "confirm", end()?.preview?.slice(0, 180) ?? "no confirm");
    assert.ok(ui()[0].message.includes(command) && ui()[0].message.includes(reason));
    assert.equal(JSON.parse(requests.at(-1)).tools.filter(t => t.function.name === "sudo_exec").length, 1);
    await answer(0, { confirmed: true }, 401, { authorization: "" });
    await answer(0, { confirmed: true }, 403, { ...pairedWeb, "x-pi-csrf": "" });
    await answer(0, { confirmed: true }, 403, { authorization: "Bearer " + session.hubToken });
    await answer(0, { value: "bad" }, 400);
    await answer(0, { confirmed: true, value: "bad" }, 400);
    await post(prefix + "/ui/unknown", { confirmed: true }, 409);
    if (scenario === "abort") await post(prefix + "/abort", {});
    else if (scenario === "expired") {
      session.uiPending.get(ui()[0].uiId).at -= 121_000;
      await answer(0, { confirmed: true }, 409);
    } else if (scenario === "confirm-insecure") {
      await answer(0, { confirmed: true }, 403, { "x-forwarded-for": "127.0.0.1" });
    } else await answer(0, { confirmed: !["reject", "default-command"].includes(scenario) });
    const needsInput = ["cancel", "insecure", "success"].includes(scenario);
    if (needsInput) {
      await until(() => ui().length > 1 || end(), "password");
      assert.equal(ui()[1]?.method, "input");
      assert(ui()[1].masked && ui()[1].sensitive);
      await answer(0, { confirmed: true }, 409);
      await answer(1, { value: "" }, 400);
      await answer(1, { value: "invalid\nline" }, 400);
      await answer(1, { value: sentinel }, 403, other);
      const sse = await fetch(base + prefix + "/events", { headers: client, signal: AbortSignal.timeout(3000) });
      let replay = "";
      for await (const buf of sse.body) {
        replay += Buffer.from(buf).toString();
        if (replay.split(": live\n\n").at(1)?.includes(ui()[1].uiId)) break;
      }
      assert(!replay.split(": live\n\n").at(1).includes(ui()[0].uiId));
      if (scenario === "cancel") await answer(1, { cancelled: true });
      if (scenario === "insecure") await answer(1, { value: sentinel }, 403, { "x-forwarded-for": "127.0.0.1" });
      if (scenario === "success") await answer(1, { value: sentinel });
    }
    await until(() => session.closed, "session settlement");
    assert.equal(session.uiPending.size, 0);
    assert(!fs.existsSync(session.approval.path));
    assert.equal(ui().length, needsInput ? 2 : 1);
    assert.equal(events.filter(e => e.type === "ui_notify" && e.method === "dismiss").length, ui().length);
    assert.equal(fs.existsSync(receipt), scenario === "success");
    if (scenario === "success") {
      assert.equal(fs.readFileSync(receipt, "utf8"), "stub-called\n");
      assert.match(end().preview, /STUB_OK/);
      assert.ok(requests.at(-1).includes("STUB_OK"));
    }
    assert(!JSON.stringify([session.snapshot(), session.ring, events, requests, logs]).includes(sentinel));
    if (scenario === "success") assert(session.sessionFile && fs.existsSync(session.sessionFile));
    if (session.sessionFile && fs.existsSync(session.sessionFile)) assert(!fs.readFileSync(session.sessionFile, "utf8").includes(sentinel));
    report("approval-rpc PASS", scenario);
  }
} finally {
  await hub.close();
  mock.close();
  mock.closeAllConnections();
  console.log = report;
  fs.rmSync(root, { recursive: true, force: true });
}
