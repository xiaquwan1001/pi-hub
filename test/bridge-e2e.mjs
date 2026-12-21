#!/usr/bin/env node
/**
 * sudo-bridge-r1 Lane4：真 pi 端到端 + 降级口径实测。
 *
 * 用真 pi RPC 子进程（不调真实模型：测试内置一个本地 OpenAI 兼容 mock provider，由 fixture 扩展注册）
 * 走完整链路：模型请求工具 → pi 发 tool_execution_start（hub activeTools）→ 扩展/已装
 * `@pi-archimedes/sudo` 调 `getBridge().confirm/password` → Unix socket → hub `bridge_request` SSE →
 * 测试客户端 POST bridge 答案 → pi 侧收到 true / 哨兵密码。
 *
 * 覆盖（DESIGN §5 Lane4）：
 * - 正控：confirm=true + 哨兵密码写回 pi；哨兵绝不出现在 hub console 日志、session ring/snapshot、
 *   SSE 全量事件、POST 响应体；已装 @pi-archimedes/sudo 在 bridge 下发出真实 confirm 请求（拒绝即停，不跑 sudo）。
 * - 阴控：无 bridge env（bridge-off）时 getBridge().active=false，且 hub-sudo-gate 自动加载使 sudo_exec 不执行（hide+block；原插件 headless 错误由直接 spawn 路径覆盖）；
 *   有 PI_SUBAGENT_SOCKET 时 active=false；非 sudo_exec 活跃工具 / 同 uid 伪 socket 请求被 bridge 拒；
 *   无客户端答复时 TTL 超时 fail-closed（password → ""，再答 409 unknown_bridge_request）；
 *   hub 进程 env 被 PI_ARCHIMEDES_BRIDGE=1 + 假 socket 污染时 rpcOnce/bridge-off 子进程 env 一个 bridge env 都没有。
 */
import "./_isolate.mjs";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-bridge-e2e-"));
const XDG = path.join(TMP, "xdg");
fs.mkdirSync(XDG, { recursive: true, mode: 0o700 });
fs.chmodSync(XDG, 0o700);
const CWD = path.join(TMP, "cwd");
fs.mkdirSync(CWD, { recursive: true });

// 测试隔离：bridge socket 与 hub 配置/会话都落 tmp（_isolate 已在 import 期填过默认，这里显式覆盖成本测试自己的根）。
process.env.XDG_RUNTIME_DIR = XDG;
delete process.env.PI_HUB_SUDO_BRIDGE;
delete process.env.PI_HUB_BRIDGE_TTL_MS;
delete process.env.PI_HUB_ALLOW_PLAINTEXT_SUDO_PASSWORD;
process.env.PI_HUB_ACCESS_LOG = "0";

const SENTINEL = `S3NTINEL-PW-e2e-${Date.now()}`;
const redact = (text) => String(text ?? "").replaceAll(SENTINEL, "<redacted>");

const AGENT_NPM = path.join(os.homedir(), ".pi", "agent", "npm", "node_modules");
const REAL_SUDO = path.join(AGENT_NPM, "@pi-archimedes", "sudo", "src", "index.ts");
const REAL_CORE = path.join(AGENT_NPM, "@pi-archimedes", "core", "src", "index.ts");
const CORE_BRIDGE_DIR = path.join(AGENT_NPM, "@pi-archimedes", "core");
const CORE_BRIDGE_INDEX = path.join(CORE_BRIDGE_DIR, "src", "bridge", "index.ts");
// fixture 在 tmp 里，靠 TMP/node_modules 软链解析裸 `@pi-archimedes/core/bridge`（与 pi 已装包同版本）。
if (fs.existsSync(AGENT_NPM)) fs.symlinkSync(AGENT_NPM, path.join(TMP, "node_modules"), "dir");

const FIXTURE_HEADER = `
import fs from "node:fs";
import { getBridge, registerBridge } from "@pi-archimedes/core/bridge";
const BRIDGE_ENV_KEYS = [
  "PI_ARCHIMEDES_BRIDGE",
  "PI_ARCHIMEDES_BRIDGE_SOCKET",
  "PI_ARCHIMEDES_BRIDGE_SESSION",
  "PI_ARCHIMEDES_BRIDGE_SERVER_PID",
];
const envView = () => {
  const env = {};
  for (const k of [...BRIDGE_ENV_KEYS, "PI_SUBAGENT_SOCKET", "PI_HUB_SUDO_BRIDGE"]) env[k] = process.env[k] ?? null;
  return env;
};
const record = (obj) => {
  try {
    const out = process.env.BRIDGE_E2E_OUT;
    if (out) fs.appendFileSync(out, JSON.stringify(obj) + "\\n");
  } catch {}
};
const providerConfig = () => ({
  name: "hubtest",
  baseUrl: process.env.HUBTEST_BASE_URL,
  apiKey: "test-key",
  api: "openai-completions",
  models: [{
    id: "fake",
    name: "Fake",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 8000,
    maxTokens: 1024,
  }],
});
`;

const PROBE_FIXTURE = path.join(TMP, "bridge-e2e-probe.ts");
fs.writeFileSync(
  PROBE_FIXTURE,
  `${FIXTURE_HEADER}
export default function (pi) {
  registerBridge(pi);
  pi.registerProvider("hubtest", providerConfig());
  pi.on("session_start", () => record({ kind: "session_start", active: getBridge().active, env: envView() }));
  pi.registerCommand("probe-bridge-active", {
    description: "record bridge active",
    handler: async () => record({ kind: "bridge_active", active: getBridge().active }),
  });
  pi.registerTool({
    name: "sudo_exec",
    label: "sudo_exec",
    description: "bridge-e2e probe sudo_exec",
    parameters: { type: "object", properties: { command: { type: "string" }, reason: { type: "string" } } },
    async execute(_id, params) {
      record({ kind: "sudo_tool_start", active: getBridge().active, command: params.command, reason: params.reason });
      const confirmed = await getBridge().confirm({ command: params.command, reason: params.reason });
      record({ kind: "confirm", confirmed });
      let pw = null;
      if (confirmed) {
        pw = await getBridge().password({ command: params.command, reason: params.reason });
        record({ kind: "password", pw });
      }
      return { content: [{ type: "text", text: "e2e:" + String(confirmed) + ":" + (pw ? "pw" : "no_pw") }] };
    },
  });
  pi.registerTool({
    name: "probe_other",
    label: "probe_other",
    description: "bridge-e2e probe non-sudo active tool",
    parameters: { type: "object", properties: { command: { type: "string" }, reason: { type: "string" } } },
    async execute() {
      record({ kind: "other_tool_start" });
      const barrier = process.env.BRIDGE_E2E_BARRIER;
      if (barrier) {
        for (let i = 0; i < 200; i++) {
          if (fs.existsSync(barrier)) break;
          await new Promise((r) => setTimeout(r, 25));
        }
      }
      const confirmed = await getBridge().confirm({ command: "id", reason: "e2e 中文理由" });
      record({ kind: "other_confirm", confirmed });
      return { content: [{ type: "text", text: "other:" + String(confirmed) }] };
    },
  });
}
`,
);

// 已装 @pi-archimedes/{core,sudo} 的宿主夹具：pi 的扩展加载器对每个扩展文件 `moduleCache: false`，
// 分文件加载会让 core 的 registerBridge 与 sudo 的 getBridge 拿到不同模块实例（active 恒 false）。
// 用一个 wrapper 入口在同一模块图里 import 两者，才是真实插件依赖图（package 加载语义）。
const REAL_WRAPPER = path.join(TMP, "bridge-e2e-real-wrapper.ts");
fs.writeFileSync(
  REAL_WRAPPER,
  `import fs from "node:fs";
import { registerBridge, getBridge } from ${JSON.stringify(CORE_BRIDGE_INDEX)};
import { registerSudo } from ${JSON.stringify(REAL_SUDO)};
const BRIDGE_ENV_KEYS = ["PI_ARCHIMEDES_BRIDGE", "PI_ARCHIMEDES_BRIDGE_SOCKET", "PI_ARCHIMEDES_BRIDGE_SESSION", "PI_ARCHIMEDES_BRIDGE_SERVER_PID"];
const envView = () => {
  const env = {};
  for (const k of [...BRIDGE_ENV_KEYS, "PI_SUBAGENT_SOCKET", "PI_HUB_SUDO_BRIDGE"]) env[k] = process.env[k] ?? null;
  return env;
};
const record = (obj) => {
  try {
    const out = process.env.BRIDGE_E2E_OUT;
    if (out) fs.appendFileSync(out, JSON.stringify(obj) + "\\n");
  } catch {}
};
export default function (pi) {
  registerBridge(pi);
  registerSudo(pi);
  pi.registerProvider("hubtest", {
    name: "hubtest",
    baseUrl: process.env.HUBTEST_BASE_URL,
    apiKey: "test-key",
    api: "openai-completions",
    models: [{ id: "fake", name: "Fake", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000, maxTokens: 1024 }],
  });
  pi.on("session_start", () => record({ kind: "session_start", active: getBridge().active, env: envView() }));
  pi.on("tool_result", (ev) => {
    const text = ev && ev.content && ev.content[0] ? String(ev.content[0].text ?? "") : "";
    record({ kind: "tool_result", tool: ev && ev.toolName ? ev.toolName : null, text, isError: ev ? ev.isError === true : false });
  });
}
`,
);

// ---------- 本地 mock OpenAI 兼容 provider（pi 用 openai-completions SSE 解析） ----------
const mockRequests = [];
const mockServer = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    let body = null;
    try {
      body = JSON.parse(raw);
    } catch {
      body = { messages: [] };
    }
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    const lastUserText = typeof lastUser?.content === "string"
      ? lastUser.content
      : Array.isArray(lastUser?.content)
        ? lastUser.content.map((p) => (typeof p?.text === "string" ? p.text : "")).join(" ")
        : "";
    mockRequests.push({ url: req.url, lastUserText, hasToolResult: messages.some((m) => m.role === "tool") });
    res.writeHead(200, { "content-type": "text/event-stream" });
    const withToolResult = messages.some((m) => m.role === "tool");
    if (withToolResult) {
      res.write(`data: ${JSON.stringify({ id: "c2", object: "chat.completion.chunk", created: 1, model: "fake", choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: "c2", object: "chat.completion.chunk", created: 1, model: "fake", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    } else {
      const toolName = /e2e-case:other/.test(lastUserText) ? "probe_other" : "sudo_exec";
      const args = toolName === "probe_other"
        ? { command: "id", reason: "e2e other 工具" }
        : { command: "id", reason: "e2e 中文理由" };
      const callId = `call_${mockRequests.length}`;
      res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "fake", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: callId, type: "function", function: { name: toolName, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "fake", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
    }
    res.write("data: [DONE]\n\n");
    res.end();
  });
});
await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
const mockBase = `http://127.0.0.1:${mockServer.address().port}/v1`;
process.env.HUBTEST_BASE_URL = mockBase;

// ---------- 日志捕获（哨兵红线）：server/session 日志都经 console.log ----------
const capturedLogs = [];
const origLog = console.log;
console.log = (...args) => {
  const line = args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");
  capturedLogs.push(line);
  origLog(...args);
};

let failures = 0;
let passes = 0;
function check(name, ok, detail = "") {
  if (ok) passes++;
  else failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${redact(detail)}` : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

process.env.PI_HUB_EXTENSIONS = PROBE_FIXTURE;
const { createHubServer } = await import("../src/server.mjs");
const { PI_BIN } = await import("../src/config.mjs");

const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }), livenessScanMs: 0 });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };

async function api(method, p, body) {
  const res = await fetch(base + p, {
    method,
    headers: { ...auth, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed, text };
}

const streams = [];
function openStream(sessionId, since = 0) {
  const state = { events: [], error: null };
  const ac = new AbortController();
  state.stop = () => ac.abort();
  (async () => {
    try {
      const res = await fetch(`${base}/v1/sessions/${sessionId}/events?since=${since}`, {
        headers: auth,
        signal: ac.signal,
      });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of frame.split("\n")) {
            if (!line.startsWith("data: ")) continue;
            try {
              state.events.push(JSON.parse(line.slice(6)));
            } catch {
              // 坏帧忽略
            }
          }
        }
      }
    } catch (err) {
      if (err?.name !== "AbortError") state.error = err;
    }
  })();
  streams.push(state);
  return state;
}

async function waitFor(streamState, predicate, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = streamState.events.find(predicate);
    if (hit) return hit;
    await sleep(40);
  }
  return null;
}

const seenReqIds = new Set();
async function waitNewBridgeRequest(streamState, kind, timeoutMs = 20000) {
  const ev = await waitFor(
    streamState,
    (e) => e.type === "bridge_request" && e.kind === kind && !seenReqIds.has(e.reqId),
    timeoutMs,
  );
  if (ev) seenReqIds.add(ev.reqId);
  return ev;
}

function readProbe(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

async function waitProbe(file, predicate, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rec = readProbe(file).find(predicate);
    if (rec) return rec;
    await sleep(50);
  }
  return null;
}

function connectUnix(sockPath) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(sockPath);
    sock.once("connect", () => resolve(sock));
    sock.once("error", reject);
  });
}

function nextFrame(sock, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let raw = "";
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.off("data", onData);
      sock.off("end", onEnd);
      sock.off("close", onEnd);
      resolve(value);
    };
    const timer = setTimeout(() => finish({ timeout: true, raw }), timeoutMs);
    const onData = (chunk) => {
      raw += chunk.toString("utf8");
      const i = raw.indexOf("\n");
      if (i >= 0) {
        try {
          finish({ frame: JSON.parse(raw.slice(0, i)), raw });
        } catch {
          finish({ bad: true, raw });
        }
      }
    };
    const onEnd = () => finish({ end: true, raw });
    sock.on("data", onData);
    sock.once("end", onEnd);
    sock.once("close", onEnd);
  });
}

async function createHubSession({ out, extensions, envOverrides = {}, barrier }) {
  const saved = {
    PI_HUB_EXTENSIONS: process.env.PI_HUB_EXTENSIONS,
    BRIDGE_E2E_OUT: process.env.BRIDGE_E2E_OUT,
    BRIDGE_E2E_BARRIER: process.env.BRIDGE_E2E_BARRIER,
    HUBTEST_BASE_URL: process.env.HUBTEST_BASE_URL,
  };
  if (extensions) process.env.PI_HUB_EXTENSIONS = extensions;
  if (out) {
    fs.writeFileSync(out, "");
    process.env.BRIDGE_E2E_OUT = out;
  }
  if (barrier) process.env.BRIDGE_E2E_BARRIER = barrier;
  process.env.HUBTEST_BASE_URL = mockBase;
  const savedOther = {};
  for (const [k, v] of Object.entries(envOverrides)) {
    savedOther[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await api("POST", "/v1/sessions", { cwd: CWD, model: "hubtest/fake" });
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const [k, v] of Object.entries(savedOther)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function deleteSession(id) {
  try {
    await api("DELETE", `/v1/sessions/${id}`);
  } catch {
    // ignore
  }
}

try {
  check("前置：已装 @pi-archimedes/core 与 sudo 插件可用", fs.existsSync(CORE_BRIDGE_DIR) && fs.existsSync(REAL_SUDO) && fs.existsSync(REAL_CORE), `core=${fs.existsSync(CORE_BRIDGE_DIR)} sudo=${fs.existsSync(REAL_SUDO)} coreEntry=${fs.existsSync(REAL_CORE)}`);

  // ================= A. 正控：真 pi + fixture 扩展 → confirm/password → 哨兵 =================
  {
    const outA = path.join(TMP, "probe-a.jsonl");
    const created = await createHubSession({ out: outA });
    check("A: 会话创建成功", created.status === 201, `status=${created.status} body=${created.text.slice(0, 160)}`);
    const idA = created.body?.session?.id;
    const liveA = hub.registry.get(idA);
    check("A: hub 为该会话建立了 bridge socket", Boolean(liveA?.bridge?.path) && fs.existsSync(liveA.bridge.path));
    const streamA = openStream(idA, 0);

    const promptA = await api("POST", `/v1/sessions/${idA}/prompt`, { text: "e2e-case:sudo 请用 sudo_exec 执行 id" });
    check("A: prompt accepted", promptA.status === 200, `status=${promptA.status}`);

    const evConf = await waitNewBridgeRequest(streamA, "confirm");
    check(
      "A: hub bridge_request(confirm) 到达（command/reason 来自真 pi 工具参数）",
      Boolean(evConf) && evConf.command === "id" && evConf.reason === "e2e 中文理由" && typeof evConf.toolCallId === "string",
      JSON.stringify(evConf),
    );
    check("A: bridge_request 字段不含 password/secret", Boolean(evConf) && !/password|secret/i.test(Object.keys(evConf).join(",")));
    if (!evConf) throw new Error(`A: confirm bridge_request 未到达 (events=${streamA.events.length} probe=${readProbe(outA).length})`);

    const answerConf = await api("POST", `/v1/sessions/${idA}/bridge/${evConf.reqId}`, { confirmed: true });
    check("A: 客户端 POST confirm=true 200 {ok:true}", answerConf.status === 200 && answerConf.body?.ok === true, `status=${answerConf.status}`);

    const evPw = await waitNewBridgeRequest(streamA, "password");
    check("A: hub bridge_request(password) 到达且无密码字段", Boolean(evPw) && !("password" in evPw), JSON.stringify(evPw ? Object.keys(evPw) : null));
    if (!evPw) throw new Error("A: password bridge_request 未到达");

    const answerPw = await api("POST", `/v1/sessions/${idA}/bridge/${evPw.reqId}`, { password: SENTINEL });
    check(
      "A: 客户端 POST password 200 {ok:true} 且响应体不含哨兵",
      answerPw.status === 200 && answerPw.body?.ok === true && !answerPw.text.includes(SENTINEL),
      `status=${answerPw.status}`,
    );

    const recConf = await waitProbe(outA, (r) => r.kind === "confirm");
    check("A: pi 侧 confirm 收到 true", recConf?.confirmed === true, JSON.stringify(recConf));
    const recPw = await waitProbe(outA, (r) => r.kind === "password");
    check("A: pi 侧 password 收到哨兵密码（写回正确）", recPw?.pw === SENTINEL, recPw ? `pwLen=${String(recPw.pw ?? "").length}` : "timeout");
    const recResult = readProbe(outA).find((r) => r.kind === "session_start");
    check(
      "A: pi 进程 session_start 时 bridge 激活且 env 正确（4 env + active，无 PI_SUBAGENT_SOCKET）",
      recResult?.active === true &&
        recResult.env?.PI_ARCHIMEDES_BRIDGE === "1" &&
        recResult.env?.PI_ARCHIMEDES_BRIDGE_SOCKET === liveA.bridge.path &&
        recResult.env?.PI_ARCHIMEDES_BRIDGE_SESSION === liveA.bridge.token &&
        recResult.env?.PI_ARCHIMEDES_BRIDGE_SERVER_PID === String(process.pid) &&
        recResult.env?.PI_SUBAGENT_SOCKET === null &&
        recResult.env?.PI_HUB_SUDO_BRIDGE === "active",
      JSON.stringify(recResult?.env),
    );

    const resConf = await waitFor(streamA, (e) => e.type === "bridge_resolved" && e.reqId === evConf.reqId);
    const resPw = await waitFor(streamA, (e) => e.type === "bridge_resolved" && e.reqId === evPw.reqId);
    check("A: SSE bridge_resolved outcome confirmed/password_provided", resConf?.outcome === "confirmed" && resPw?.outcome === "password_provided", JSON.stringify({ c: resConf?.outcome, p: resPw?.outcome }));

    // 哨兵红线：console/日志、ring、snapshot、SSE 全量事件、POST 响应
    const ringJson = JSON.stringify(liveA.ring);
    const replayStream = openStream(idA, 0);
    await sleep(250);
    const replayJson = JSON.stringify(replayStream.events);
    check("A: session ring 不含哨兵", !ringJson.includes(SENTINEL), `ringLen=${liveA.ring.length}`);
    check("A: snapshot 不含哨兵", !JSON.stringify(liveA.snapshot()).includes(SENTINEL));
    check("A: SSE 全量事件（含回放）不含哨兵", !JSON.stringify(streamA.events).includes(SENTINEL) && !replayJson.includes(SENTINEL));
    check("A: hub 捕获日志（console/pi.stderr 等）不含哨兵", capturedLogs.every((l) => !l.includes(SENTINEL)), `logs=${capturedLogs.length}`);
    await deleteSession(idA);
  }

  // ================= B. 阴控：非 sudo_exec 活跃工具 + 同 uid 伪 socket 请求被拒 =================
  {
    const outB = path.join(TMP, "probe-b.jsonl");
    const barrier = path.join(TMP, "b-barrier");
    const created = await createHubSession({ out: outB, barrier });
    const idB = created.body?.session?.id;
    const liveB = hub.registry.get(idB);
    const streamB = openStream(idB, 0);
    await api("POST", `/v1/sessions/${idB}/prompt`, { text: "e2e-case:other 用 probe_other" });
    const started = await waitProbe(outB, (r) => r.kind === "other_tool_start");
    check("B: 非 sudo_exec 工具（probe_other）真的开始执行", Boolean(started));

    // 同 uid 伪 socket（模拟子代理/同用户子进程）：此时活跃工具不是 sudo_exec → 必拒
    const forged = await connectUnix(liveB.bridge.path);
    forged.write(`${JSON.stringify({ v: 1, type: "request", id: "forged-1", method: "confirm", params: { command: "id", reason: "e2e 中文理由" } })}\n`);
    const forgedFrame = await nextFrame(forged, 3000);
    forged.destroy();
    check(
      "B: 同 uid 伪 socket 请求被拒（活跃工具不是 sudo_exec）",
      Boolean(forgedFrame.frame?.error) && forgedFrame.frame?.result === undefined,
      JSON.stringify(forgedFrame.frame),
    );

    fs.writeFileSync(barrier, "go");
    const otherConf = await waitProbe(outB, (r) => r.kind === "other_confirm");
    check("B: 非 sudo_exec 工具调 bridge confirm 被拒（pi 侧收到 false）", otherConf?.confirmed === false, JSON.stringify(otherConf));
    await sleep(150);
    const reqEventsB = streamB.events.filter((e) => e.type === "bridge_request");
    check("B: 被拒请求不产生任何 bridge_request SSE 事件", reqEventsB.length === 0, `count=${reqEventsB.length}`);
    await deleteSession(idB);
  }

  // ================= C. 阴控：无客户端答复 → TTL 超时 fail-closed =================
  {
    const outC = path.join(TMP, "probe-c.jsonl");
    const created = await createHubSession({ out: outC, envOverrides: { PI_HUB_BRIDGE_TTL_MS: "800" } });
    const idC = created.body?.session?.id;
    const liveC = hub.registry.get(idC);
    check("C: 短 TTL 会话建桥成功（ttlMs=800）", liveC?.bridge?.ttlMs === 800, `ttlMs=${liveC?.bridge?.ttlMs}`);
    const streamC = openStream(idC, 0);
    await api("POST", `/v1/sessions/${idC}/prompt`, { text: "e2e-case:sudo 超时测试" });
    const evCConf = await waitNewBridgeRequest(streamC, "confirm");
    if (!evCConf) throw new Error("C: confirm bridge_request 未到达");
    const ansC = await api("POST", `/v1/sessions/${idC}/bridge/${evCConf.reqId}`, { confirmed: true });
    check("C: confirm 及时回答 200", ansC.status === 200);
    const evCPw = await waitNewBridgeRequest(streamC, "password");
    check("C: password bridge_request 到达（客户端不答）", Boolean(evCPw));
    if (!evCPw) throw new Error("C: password bridge_request 未到达");
    const resolvedC = await waitFor(streamC, (e) => e.type === "bridge_resolved" && e.reqId === evCPw.reqId, 5000);
    check("C: 无客户端答复 → TTL 到期 bridge_resolved outcome=timeout", resolvedC?.outcome === "timeout", JSON.stringify(resolvedC));
    const recCPw = await waitProbe(outC, (r) => r.kind === "password", 5000);
    check("C: pi 侧 fail-closed（password 得到空串，不是猜测值）", recCPw?.pw === "", JSON.stringify(recCPw));
    const late = await api("POST", `/v1/sessions/${idC}/bridge/${evCPw.reqId}`, { password: SENTINEL });
    check(
      "C: 超时后再答 → 409 unknown_bridge_request，pending 已清",
      late.status === 409 && late.body?.error?.code === "unknown_bridge_request" && liveC.bridge.pending.size === 0,
      `status=${late.status} code=${late.body?.error?.code} pending=${liveC.bridge.pending.size}`,
    );
    await deleteSession(idC);
  }

  // ================= D. 阴控：bridge-off（无 bridge env）+ 已装 @pi-archimedes/sudo → 不执行 sudo_exec =================
  {
    const outD = path.join(TMP, "probe-d.jsonl");
    const created = await createHubSession({
      out: outD,
      extensions: `${REAL_WRAPPER}`,
      envOverrides: { PI_HUB_SUDO_BRIDGE: "off" },
    });
    const idD = created.body?.session?.id;
    const liveD = hub.registry.get(idD);
    check("D: PI_HUB_SUDO_BRIDGE=off 时不起 bridge（会话仍启动）", created.status === 201 && liveD?.bridge === null && created.body?.session?.ready === true);
    const streamD = openStream(idD, 0);
    await api("POST", `/v1/sessions/${idD}/prompt`, { text: "e2e-case:sudo bridge off" });
    await sleep(1500);
    const probeD = readProbe(outD);
    check(
      "D: gate 模式不执行 sudo_exec（hub-sudo-gate hide+block 生效，无 sudo_tool_start / tool_result）",
      !probeD.some((r) => r.kind === "sudo_tool_start" || (r.kind === "tool_result" && r.tool === "sudo_exec")),
      JSON.stringify(probeD.filter((r) => r.kind === "sudo_tool_start" || r.kind === "tool_result").slice(-2)),
    );
    const startD = probeD.find((r) => r.kind === "session_start");
    check(
      "D: bridge-off 子进程 env 一个 bridge env 都没有（active=false，PI_HUB_SUDO_BRIDGE=gate）",
      startD?.active === false &&
        startD.env?.PI_ARCHIMEDES_BRIDGE === null &&
        startD.env?.PI_ARCHIMEDES_BRIDGE_SOCKET === null &&
        startD.env?.PI_ARCHIMEDES_BRIDGE_SESSION === null &&
        startD.env?.PI_ARCHIMEDES_BRIDGE_SERVER_PID === null &&
        startD.env?.PI_SUBAGENT_SOCKET === null &&
        startD.env?.PI_HUB_SUDO_BRIDGE === "gate",
      JSON.stringify(startD?.env),
    );
    await sleep(150);
    check("D: bridge-off 不产生 bridge_request 事件", streamD.events.filter((e) => e.type === "bridge_request").length === 0);
    await deleteSession(idD);
  }

  // ================= E. 正控（已装 @pi-archimedes/sudo）：bridge 下真实 confirm → 拒绝即停（不跑 sudo） =================
  {
    const outE = path.join(TMP, "probe-e.jsonl");
    const created = await createHubSession({ out: outE, extensions: `${REAL_WRAPPER}` });
    const idE = created.body?.session?.id;
    const liveE = hub.registry.get(idE);
    const streamE = openStream(idE, 0);
    // 等 session_start 记录落盘再发 prompt（避免 prompt 先于 session_start 处理器）
    const startE = await waitProbe(outE, (r) => r.kind === "session_start", 15000);
    check("E: 已装 sudo 插件会话在 bridge 下 active=true", startE?.active === true, JSON.stringify(startE?.env));
    await api("POST", `/v1/sessions/${idE}/prompt`, { text: "e2e-case:sudo 真插件拒绝路径" });
    const evE = await waitNewBridgeRequest(streamE, "confirm");
    check(
      "E: 已装 sudo 插件经 hub bridge 发出 confirm 请求（不再直接报 interactive session）",
      Boolean(evE) && evE.command === "id" && evE.reason === "e2e 中文理由" && evE.kind === "confirm",
      JSON.stringify(evE),
    );
    if (!evE) throw new Error(`E: confirm bridge_request 未到达 (events=${streamE.events.length} probe=${readProbe(outE).length})`);
    const declined = await api("POST", `/v1/sessions/${idE}/bridge/${evE.reqId}`, { confirmed: false });
    check("E: 客户端拒绝 confirm 200", declined.status === 200 && declined.body?.ok === true);
    const recE = await waitProbe(outE, (r) => r.kind === "tool_result" && r.tool === "sudo_exec", 10000);
    check(
      "E: 拒绝后真插件返回未确认错误且未请求密码/未执行 sudo",
      Boolean(recE) && recE.isError === true && recE.text.includes("not confirmed"),
      recE ? recE.text.slice(0, 120) : "timeout",
    );
    await sleep(200);
    check("E: 拒绝后没有 password bridge_request", streamE.events.filter((e) => e.type === "bridge_request" && e.kind === "password").length === 0);
    const resE = await waitFor(streamE, (e) => e.type === "bridge_resolved" && e.reqId === evE.reqId, 5000);
    check("E: SSE bridge_resolved outcome=declined", resE?.outcome === "declined", JSON.stringify(resE));
    await deleteSession(idE);
  }

  // ================= F. 阴控：bridge env 齐全但 PI_SUBAGENT_SOCKET 存在 → active=false =================
  {
    const outF = path.join(TMP, "probe-f.jsonl");
    fs.writeFileSync(outF, "");
    const childEnv = {
      ...process.env,
      HUBTEST_BASE_URL: mockBase,
      BRIDGE_E2E_OUT: outF,
      PI_ARCHIMEDES_BRIDGE: "1",
      PI_ARCHIMEDES_BRIDGE_SOCKET: path.join(TMP, "unused.sock"),
      PI_ARCHIMEDES_BRIDGE_SESSION: "subagent-session-token",
      PI_ARCHIMEDES_BRIDGE_SERVER_PID: String(process.pid),
      PI_SUBAGENT_SOCKET: path.join(TMP, "subagent.sock"),
    };
    delete childEnv.PI_HUB_SUDO_BRIDGE;
    delete childEnv.PI_HUB_EXTENSIONS;
    const child = spawn(PI_BIN, ["--mode", "rpc", "--no-extensions", "--no-session", "-e", PROBE_FIXTURE, "--model", "hubtest/fake"], {
      cwd: CWD,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buf = "";
    let stderr = "";
    child.stdout.on("data", (c) => (buf += c.toString("utf8")));
    child.stderr.on("data", (c) => (stderr += c.toString("utf8")));
    try {
      child.stdin.write(`${JSON.stringify({ id: "f1", type: "get_state" })}\n`);
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline && !buf.includes('"command":"get_state"')) await sleep(50);
      child.stdin.write(`${JSON.stringify({ id: "f2", type: "prompt", message: "e2e-case:sudo 子代理标记" })}\n`);
      const startF = await waitProbe(outF, (r) => r.kind === "session_start", 20000);
      const confF = await waitProbe(outF, (r) => r.kind === "confirm", 20000);
      check(
        "F: 注入 bridge env 但 PI_SUBAGENT_SOCKET 存在 → getBridge().active === false",
        startF?.active === false && confF?.confirmed === false,
        JSON.stringify({ active: startF?.active, conf: confF?.confirmed, stderr: stderr.slice(0, 120) }),
      );
      check("F: 不请求 password（active=false 时 password 提前返回空串）", !readProbe(outF).some((r) => r.kind === "password"));
    } finally {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }

  // ================= G. 阴控（P1-2）：hub 进程 env 污染 → bridge-off / rpcOnce 子进程一个 bridge env 都没有 =================
  {
    const fakePi = path.join(TMP, "fake-pi-env.cjs");
    fs.writeFileSync(
      fakePi,
      `#!/usr/bin/env node
const fs = require("fs");
if (process.env.FAKE_ENV_OUT) fs.writeFileSync(process.env.FAKE_ENV_OUT, JSON.stringify(process.env));
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    const data = rec.type === "get_state"
      ? { sessionFile: null, sessionName: "fake", model: null, messageCount: 0, isStreaming: false }
      : { ok: true };
    process.stdout.write(JSON.stringify({ id: rec.id, type: "response", command: rec.type, success: true, data }) + "\\n");
  }
});
process.stdin.on("end", () => process.exit(0));
`,
      { mode: 0o700 },
    );
    fs.chmodSync(fakePi, 0o700);
    const srcDir = path.resolve(here, "..", "src");
    const outDir = path.join(TMP, "poll");
    fs.mkdirSync(outDir, { recursive: true });
    const xdgPoll = path.join(TMP, "xdg-poll");
    fs.mkdirSync(xdgPoll, { recursive: true, mode: 0o700 });
    fs.chmodSync(xdgPoll, 0o700);
    const envOut = path.join(TMP, "fake-env.json");
    const childScript = path.join(TMP, "env-pollution-child.mjs");
    fs.writeFileSync(
      childScript,
      `import fs from "node:fs";
import path from "node:path";
const PICK = ["PI_ARCHIMEDES_BRIDGE", "PI_ARCHIMEDES_BRIDGE_SOCKET", "PI_ARCHIMEDES_BRIDGE_SESSION", "PI_ARCHIMEDES_BRIDGE_SERVER_PID", "PI_SUBAGENT_SOCKET", "PI_HUB_SUDO_BRIDGE"];
const pick = (env) => Object.fromEntries(PICK.map((k) => [k, env[k] ?? null]));
const envOut = ${JSON.stringify(envOut)};
const readEnv = () => pick(JSON.parse(fs.readFileSync(envOut, "utf8")));
const result = { childProcess: pick(process.env), childPid: process.pid };
const { rpcOnce } = await import(${JSON.stringify(path.join(srcDir, "rpc-once.mjs"))});
try {
  await rpcOnce("get_state", {}, { timeoutMs: 10000 });
} catch (e) {
  result.rpcOnceError = String(e && e.message ? e.message : e);
}
result.rpcOnce = readEnv();
const { LiveSession } = await import(${JSON.stringify(path.join(srcDir, "pi-session.mjs"))});
const logs = [];
delete process.env.PI_HUB_SUDO_BRIDGE;
const sActive = new LiveSession({ id: "poll-active", cwd: ${JSON.stringify(CWD)}, log: (...a) => logs.push(a.join(" ")) });
await sActive.start();
result.active = readEnv();
result.activeBridgePath = sActive.bridge ? sActive.bridge.path : null;
sActive.stop("poll-done");
await new Promise((r) => setTimeout(r, 100));
process.env.PI_HUB_SUDO_BRIDGE = "off";
const sOff = new LiveSession({ id: "poll-off", cwd: ${JSON.stringify(CWD)}, log: () => {} });
await sOff.start();
result.bridgeOff = readEnv();
result.bridgeOffHasBridge = Boolean(sOff.bridge);
sOff.stop("poll-done");
result.logs = logs;
fs.writeFileSync(${JSON.stringify(path.join(outDir, "result.json"))}, JSON.stringify(result));
`,
    );
    const pollutedEnv = {
      ...process.env,
      PI_HUB_PI_BIN: fakePi,
      FAKE_ENV_OUT: envOut,
      PI_ARCHIMEDES_BRIDGE: "1",
      PI_ARCHIMEDES_BRIDGE_SOCKET: "/evil/bridge.sock",
      PI_ARCHIMEDES_BRIDGE_SESSION: "evil-session",
      PI_ARCHIMEDES_BRIDGE_SERVER_PID: "999999",
      PI_SUBAGENT_SOCKET: "/evil/subagent.sock",
      XDG_RUNTIME_DIR: xdgPoll,
    };
    delete pollutedEnv.PI_HUB_SUDO_BRIDGE;
    delete pollutedEnv.PI_HUB_EXTENSIONS;
    const child = spawn(process.execPath, [childScript], { env: pollutedEnv, stdio: ["ignore", "pipe", "pipe"] });
    let childOut = "";
    let childErr = "";
    child.stdout.on("data", (c) => (childOut += c));
    child.stderr.on("data", (c) => (childErr += c));
    await new Promise((resolve) => child.on("close", resolve));
    const resultPath = path.join(outDir, "result.json");
    const resG = fs.existsSync(resultPath) ? JSON.parse(fs.readFileSync(resultPath, "utf8")) : null;
    check("G: 污染环境子进程跑完并产出结果", Boolean(resG), `out=${childOut.slice(0, 120)} err=${childErr.slice(0, 200)}`);
    check(
      "G: 子进程自身确实带着污染 env（PI_ARCHIMEDES_BRIDGE=1 + 假 socket + PI_SUBAGENT_SOCKET）",
      resG?.childProcess?.PI_ARCHIMEDES_BRIDGE === "1" && resG.childProcess.PI_ARCHIMEDES_BRIDGE_SOCKET === "/evil/bridge.sock" && resG.childProcess.PI_SUBAGENT_SOCKET === "/evil/subagent.sock",
      JSON.stringify(resG?.childProcess),
    );
    const noBridgeEnv = (e) =>
      e &&
      e.PI_ARCHIMEDES_BRIDGE === null &&
      e.PI_ARCHIMEDES_BRIDGE_SOCKET === null &&
      e.PI_ARCHIMEDES_BRIDGE_SESSION === null &&
      e.PI_ARCHIMEDES_BRIDGE_SERVER_PID === null &&
      e.PI_SUBAGENT_SOCKET === null;
    check("G: rpcOnce 子进程 env 无任何 bridge env / PI_SUBAGENT_SOCKET（继承污染被剥离）", noBridgeEnv(resG?.rpcOnce) && resG?.rpcOnceError === undefined, JSON.stringify({ env: resG?.rpcOnce, err: resG?.rpcOnceError }));
    check(
      "G: bridge-active 会话用本会话 4 env 覆盖污染（socket/session 不是假的，无 PI_SUBAGENT_SOCKET）",
      resG?.active?.PI_ARCHIMEDES_BRIDGE === "1" &&
        resG.active.PI_ARCHIMEDES_BRIDGE_SOCKET === resG.activeBridgePath &&
        resG.active.PI_ARCHIMEDES_BRIDGE_SOCKET !== "/evil/bridge.sock" &&
        resG.active.PI_ARCHIMEDES_BRIDGE_SOCKET.startsWith(path.join(xdgPoll, "pi-hub-bridge")) &&
        resG.active.PI_ARCHIMEDES_BRIDGE_SESSION !== "evil-session" &&
        resG.active.PI_ARCHIMEDES_BRIDGE_SERVER_PID === String(resG.childPid) &&
        resG.active.PI_ARCHIMEDES_BRIDGE_SERVER_PID !== "999999" &&
        resG.active.PI_SUBAGENT_SOCKET === null &&
        resG.active.PI_HUB_SUDO_BRIDGE === "active",
      JSON.stringify(resG?.active),
    );
    check(
      "G: bridge-off 会话 env 无任何 bridge env / PI_SUBAGENT_SOCKET，PI_HUB_SUDO_BRIDGE=gate 且不建桥",
      noBridgeEnv(resG?.bridgeOff) && resG.bridgeOff.PI_HUB_SUDO_BRIDGE === "gate" && resG.bridgeOffHasBridge === false,
      JSON.stringify({ env: resG?.bridgeOff, hasBridge: resG?.bridgeOffHasBridge }),
    );
  }
} catch (err) {
  failures += 1;
  console.log(`FAIL exception: ${redact(String(err?.stack ?? err))}`);
} finally {
  for (const s of streams) {
    try {
      s.stop();
    } catch {
      // ignore
    }
  }
  try {
    await hub.close();
  } catch {
    // ignore
  }
  try {
    await new Promise((resolve) => mockServer.close(resolve));
  } catch {
    // ignore
  }
  // 收尾前再断言一次全局哨兵红线（覆盖后续场景的日志）
  check("全局：全程 hub 捕获日志无密码哨兵", capturedLogs.every((l) => !l.includes(SENTINEL)), `logs=${capturedLogs.length}`);
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(failures === 0 ? `BRIDGE-E2E TESTS PASS (${passes} passed)` : `BRIDGE-E2E TESTS FAIL (${failures}, ${passes} passed)`);
process.exit(failures === 0 ? 0 : 1);
