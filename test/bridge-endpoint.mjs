#!/usr/bin/env node
/**
 * sudo-bridge-r1 Lane2 端到端（HTTP 端点 + SSE 转发 + 传输门 + codemode 放宽）：
 * - 端点 `POST /v1/sessions/:id/bridge/:reqId`：confirm/password/cancelled 三类正常 200；
 *   unknown/expired/已答 → 409 unknown_bridge_request（首个答案胜出）；非法 body/kind 不符 → 400 invalid_bridge_answer；
 *   fork/rekey 旧 session id → 404 not_live；响应体/SSE/ring/log 不含密码哨兵；
 * - 传输门：默认严格（`req.socket.encrypted === true` 或 `isLocalRequest(req)`，且 `x-forwarded-for` 回环必 403），
 *   逃生阀 `PI_HUB_ALLOW_PLAINTEXT_SUDO_PASSWORD=1` 才放行（默认 off）；403 时 pending fail-closed（pi 收到 error 帧）；
 * - codemode 放宽：匹配的 codemode 父调用 + 嵌套 sudo_exec 放行；bash/subagent/其它工具仍拒；
 * - SSE 从 since=0 回放含 bridge_request（无密码）/bridge_resolved 且顺序正确；客户端未答时刷新仍收到待答框。
 *
 * 全夹具在 os.tmpdir() 下（XDG_RUNTIME_DIR 覆盖），fake pi 不调模型；日志捕获覆盖服务器/会话日志的哨兵红线。
 */
import "./_isolate.mjs";
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-bridge-endpoint-"));
const TMP_XDG = path.join(TMP, "xdg");
fs.mkdirSync(TMP_XDG, { recursive: true, mode: 0o700 });
fs.chmodSync(TMP_XDG, 0o700);
const TMP_CWD = path.join(TMP, "cwd");
fs.mkdirSync(TMP_CWD, { recursive: true });

const FAKE_PI = path.join(TMP, "fake-pi.cjs");
fs.writeFileSync(
  FAKE_PI,
  `#!/usr/bin/env node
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
fs.chmodSync(FAKE_PI, 0o700);

process.env.PI_HUB_PI_BIN = FAKE_PI;
process.env.XDG_RUNTIME_DIR = TMP_XDG;
delete process.env.PI_HUB_SUDO_BRIDGE;
delete process.env.PI_HUB_BRIDGE_TTL_MS;
delete process.env.PI_HUB_ALLOW_PLAINTEXT_SUDO_PASSWORD;

const { createHubServer, bridgePasswordTransportAllowed } = await import("../src/server.mjs");
const { initSelfSigned, opensslAvailable } = await import("../src/tls.mjs");

const SENTINEL = `S3NTINEL-PW-endpoint-${Date.now()}`;
const redact = (text) => String(text ?? "").replaceAll(SENTINEL, "<redacted>");

// 全量日志捕获：服务器/会话日志一旦落哨兵这里必抓。
const capturedLogs = [];
const origLog = console.log;
console.log = (...args) => {
  const line = args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");
  capturedLogs.push(line);
  origLog(...args);
};

let failures = 0;
function check(name, ok, detail = "") {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${redact(detail)}` : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }), livenessScanMs: 0 });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };

async function api(method, p, body, extraHeaders = {}) {
  const res = await fetch(base + p, {
    method,
    headers: { ...auth, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...extraHeaders },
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
  return state;
}

async function waitFor(streamState, predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = streamState.events.find(predicate);
    if (hit) return hit;
    await sleep(20);
  }
  return null;
}

function connect(sockPath) {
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
        const line = raw.slice(0, i);
        try {
          finish({ frame: JSON.parse(line), raw });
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

function sendBridgeRequest(sock, frame) {
  sock.write(`${JSON.stringify({ v: 1, type: "request", source: "main", ...frame })}\n`);
}

function setSudoTool(session, id, command, reason, extra = {}) {
  session.activeTools = new Map([[id, { name: "sudo_exec", args: { command, reason }, ...extra }]]);
}

const seenReqIds = new Set();
async function waitNewBridgeRequest(streamState, kind, timeoutMs = 10000) {
  const ev = await waitFor(
    streamState,
    (e) => e.type === "bridge_request" && e.kind === kind && !seenReqIds.has(e.reqId),
    timeoutMs,
  );
  if (ev) seenReqIds.add(ev.reqId);
  return ev;
}

let stream = null;
let stream2 = null;
let session = null;
let sessionId = null;
const openSockets = new Set();
const track = (sock) => {
  openSockets.add(sock);
  return sock;
};

try {
  // ---------- A. 建会话 + 桥就绪 + 旧客户端忽略新事件（静态/字段） ----------
  const created = await api("POST", "/v1/sessions", { cwd: TMP_CWD });
  check("session created", created.status === 201, `status=${created.status} body=${created.text.slice(0, 120)}`);
  sessionId = created.body?.session?.id;
  session = hub.registry.get(sessionId);
  check("live 会话有会话级 bridge socket", Boolean(session?.bridge?.path) && fs.existsSync(session.bridge.path));
  stream = openStream(sessionId, 0);
  await sleep(100);

  // 旧客户端（未升级 web）对未知 SSE 事件走 default: break，不渲染任何输入框。
  const webAppPath = path.resolve(here, "../packages/web/app.js");
  const webDir = path.resolve(here, "../packages/web");
  if (fs.existsSync(webAppPath)) {
    // Lane3 落地必改（sudo-bridge REVIEW-lane2 P2）：扫描范围扩到 packages/web/*.js（repo-slim-r1 G1 并入后），判据改为
    // 「桥分支内不得创建 input/ui-request 作答框，或必须 type=password」并同步 web 门。
    // 扫描面已按此扩到 packages/web/*.js；Lane3 尚未落地时仍走旧客户端断言（无桥分支 = legacy client shape），
    // 不把「尚未落地」写成永久断言。
    const webSources = fs.readdirSync(webDir)
      .filter((f) => f.endsWith(".js") && !f.startsWith(".") && f !== "protocol.generated.js")
      .map((f) => ({ file: f, text: fs.readFileSync(path.join(webDir, f), "utf8") }));
    const webApp = webSources.find((s) => s.file === "app.js")?.text ?? fs.readFileSync(webAppPath, "utf8");
    const branch = webSources.find((s) => /bridge_request|bridge_resolved/.test(s.text)) ?? null;
    const ignoresUnknown = /default:\s*\n\s*break;/.test(webApp);
    const unmaskedBridgeInput = branch
      ? /(?:bridge_request|bridge_resolved)[\s\S]{0,3000}(?:document\.createElement\(\s*["']input["']\s*\)|type\s*=\s*["']?text["']?)/.test(branch.text)
      : false;
    check(
      "旧 web 客户端无 bridge_request 处理分支且 default 忽略未知事件（或已升级：分支不渲染明文 input）",
      ignoresUnknown && (!branch || !unmaskedBridgeInput),
      branch ? `bridge branch present (${branch.file})` : "legacy client shape",
    );
  } else {
    check("旧 web 客户端静态检查（web 仓缺席按说明跳过）", true, "pi-hub-web 不在场");
  }

  // ---------- B. confirm 正常流程（无代理头回环 200）+ SSE 字段 + 首个胜出 + 400/409 ----------
  setSudoTool(session, "t-conf", "id", "check user");
  const sConf = track(await connect(session.bridge.path));
  sendBridgeRequest(sConf, { id: "pi-conf-1", method: "confirm", params: { command: "id", reason: "check user" } });
  const evConf = await waitNewBridgeRequest(stream, "confirm");
  check("bridge_request 事件到达（kind=confirm）", Boolean(evConf), JSON.stringify(evConf));
  check(
    "bridge_request 字段安全（含 reqId/command/reason/timeout/toolCallId，无 password/secret）",
    Boolean(evConf) &&
      evConf.command === "id" &&
      evConf.reason === "check user" &&
      evConf.timeout === session.bridge.ttlMs &&
      evConf.toolCallId === "t-conf" &&
      !("password" in evConf) &&
      !("secret" in evConf) &&
      !/password/i.test(Object.keys(evConf).join(",")),
  );
  const reqConf = evConf.reqId;

  // 非法 body 形态（在 pending 存在时也先 400，不消费 pending）
  const badBodies = [
    ["空对象", {}],
    ["confirmed 非布尔", { confirmed: "yes" }],
    ["confirmed+cancelled 同时给", { confirmed: true, cancelled: true }],
    ["password 空串", { password: "" }],
    ["password 超长(1025)", { password: "a".repeat(1025) }],
    ["password 非字符串", { password: 123 }],
    ["cancelled:false", { cancelled: false }],
    ["未知键", { allow: true }],
  ];
  let allBad400 = true;
  const badStatuses = [];
  for (const [name, body] of badBodies) {
    const r = await api("POST", `/v1/sessions/${sessionId}/bridge/${reqConf}`, body);
    const ok = r.status === 400 && r.body?.error?.code === "invalid_bridge_answer";
    if (!ok) allBad400 = false;
    badStatuses.push(`${name}:${r.status}/${r.body?.error?.code}`);
  }
  check("非法 body 一律 400 invalid_bridge_answer", allBad400, badStatuses.join("; "));

  // kind 不符：password 答 confirm 请求 → 400 invalid_bridge_answer（pending 不消费）
  const mismatch = await api("POST", `/v1/sessions/${sessionId}/bridge/${reqConf}`, { password: "mismatch-pw" });
  check(
    "kind 不符（password 答 confirm）→ 400 invalid_bridge_answer",
    mismatch.status === 400 && mismatch.body?.error?.code === "invalid_bridge_answer",
    `status=${mismatch.status} code=${mismatch.body?.error?.code}`,
  );
  check("kind 不符不消费 pending", session.bridge.pending.has(reqConf));

  // 客户端未答时刷新（新 SSE since=0）仍能收到待答框
  stream2 = openStream(sessionId, 0);
  const refreshed = await waitFor(stream2, (e) => e.type === "bridge_request" && e.reqId === reqConf);
  check("客户端未答时刷新 SSE(since=0) 仍收到待答 bridge_request", Boolean(refreshed));

  const confFrameP = nextFrame(sConf);
  const confirmed = await api("POST", `/v1/sessions/${sessionId}/bridge/${reqConf}`, { confirmed: true });
  check("confirm 回答 200 {ok:true}", confirmed.status === 200 && confirmed.body?.ok === true, `status=${confirmed.status}`);
  const confFrame = await confFrameP;
  check(
    "pi 侧收到 response{confirmed:true}",
    confFrame.frame?.type === "response" &&
      confFrame.frame?.id === "pi-conf-1" &&
      confFrame.frame?.result?.confirmed === true,
    JSON.stringify(confFrame),
  );
  sConf.destroy();
  const evConfResolved = await waitFor(stream, (e) => e.type === "bridge_resolved" && e.reqId === reqConf);
  check("SSE bridge_resolved outcome=confirmed", evConfResolved?.outcome === "confirmed", JSON.stringify(evConfResolved));

  const dup = await api("POST", `/v1/sessions/${sessionId}/bridge/${reqConf}`, { confirmed: true });
  check(
    "重复答同 reqId → 409 unknown_bridge_request（首个胜出）",
    dup.status === 409 && dup.body?.error?.code === "unknown_bridge_request",
    `status=${dup.status} code=${dup.body?.error?.code}`,
  );
  const unknown = await api("POST", `/v1/sessions/${sessionId}/bridge/no-such-req`, { confirmed: true });
  check(
    "未知 reqId → 409 unknown_bridge_request",
    unknown.status === 409 && unknown.body?.error?.code === "unknown_bridge_request",
    `status=${unknown.status} code=${unknown.body?.error?.code}`,
  );

  // ---------- C. cancelled + declined + confirm 不受传输门限制 ----------
  setSudoTool(session, "t-cancel", "uptime", "取消测试");
  const sCancel = track(await connect(session.bridge.path));
  sendBridgeRequest(sCancel, { id: "pi-cancel-1", method: "confirm", params: { command: "uptime", reason: "取消测试" } });
  const evCancel = await waitNewBridgeRequest(stream, "confirm");
  const cancelFrameP = nextFrame(sCancel);
  const cancelled = await api(
    "POST",
    `/v1/sessions/${sessionId}/bridge/${evCancel.reqId}`,
    { cancelled: true },
    { "x-forwarded-for": "203.0.113.9" },
  );
  const cancelFrame = await cancelFrameP;
  check(
    "cancelled 不受传输门限制（带 x-forwarded-for 仍 200）",
    cancelled.status === 200 && cancelled.body?.ok === true && cancelFrame.frame?.error === "cancelled by user",
    `status=${cancelled.status} frame=${JSON.stringify(cancelFrame.frame)}`,
  );
  sCancel.destroy();
  const evCancelResolved = await waitFor(stream, (e) => e.type === "bridge_resolved" && e.reqId === evCancel.reqId);
  check("SSE bridge_resolved outcome=cancelled", evCancelResolved?.outcome === "cancelled", JSON.stringify(evCancelResolved));

  setSudoTool(session, "t-decline", "uptime", "拒绝测试");
  const sDecline = track(await connect(session.bridge.path));
  sendBridgeRequest(sDecline, { id: "pi-decline-1", method: "confirm", params: { command: "uptime", reason: "拒绝测试" } });
  const evDecline = await waitNewBridgeRequest(stream, "confirm");
  const declineFrameP = nextFrame(sDecline);
  // confirm 带代理头仍可答（传输门只限 password）
  const declined = await api(
    "POST",
    `/v1/sessions/${sessionId}/bridge/${evDecline.reqId}`,
    { confirmed: false },
    { "x-forwarded-for": "203.0.113.9" },
  );
  const declineFrame = await declineFrameP;
  check(
    "confirm 不受传输门限制（带 x-forwarded-for 仍 200）+ declined 写回 false",
    declined.status === 200 && declineFrame.frame?.result?.confirmed === false,
    `status=${declined.status} frame=${JSON.stringify(declineFrame.frame)}`,
  );
  sDecline.destroy();
  const evDeclineResolved = await waitFor(stream, (e) => e.type === "bridge_resolved" && e.reqId === evDecline.reqId);
  check("SSE bridge_resolved outcome=declined", evDeclineResolved?.outcome === "declined");

  // ---------- D. codemode 放宽（正控 + 阴控） ----------
  const evCountBefore = stream.events.filter((e) => e.type === "bridge_request").length;
  // 正控：codemode 父调用 + 嵌套 sudo_exec（id = 父 id + "/n"）放行
  session.activeTools = new Map([
    ["caller-1", { name: "codemode", args: {} }],
    ["caller-1/2", { name: "sudo_exec", args: { command: "echo hi", reason: "nested" }, parentToolCallId: "caller-1" }],
  ]);
  const sNested = track(await connect(session.bridge.path));
  sendBridgeRequest(sNested, { id: "pi-nested-1", method: "confirm", params: { command: "echo hi", reason: "nested" } });
  const evNested = await waitFor(
    stream,
    (e) => e.type === "bridge_request" && e.kind === "confirm" && !seenReqIds.has(e.reqId),
  );
  if (evNested) seenReqIds.add(evNested.reqId);
  check("codemode 嵌套 sudo_exec 放行（toolCallId 取嵌套 id）", evNested?.toolCallId === "caller-1/2", JSON.stringify(evNested));
  if (evNested) {
    const nestedFrameP = nextFrame(sNested);
    const rNested = await api("POST", `/v1/sessions/${sessionId}/bridge/${evNested.reqId}`, { confirmed: false });
    await nestedFrameP;
    check("codemode 嵌套请求可正常回答 200", rNested.status === 200);
  }
  sNested.destroy();

  // 阴控：bash / subagent / 非父 codemode / 前缀不匹配 / 两个匹配 sudo_exec 一律拒，且不产生 bridge_request
  const negatives = [
    {
      name: "bash 与 sudo_exec 同时活跃",
      map: new Map([
        ["t-neg", { name: "sudo_exec", args: { command: "id", reason: "r" } }],
        ["b-1", { name: "bash", args: { command: "ls" } }],
      ]),
      params: { command: "id", reason: "r" },
    },
    {
      name: "subagent 与 sudo_exec 同时活跃",
      map: new Map([
        ["t-neg", { name: "sudo_exec", args: { command: "id", reason: "r" } }],
        ["sa-1", { name: "subagent", args: {} }],
      ]),
      params: { command: "id", reason: "r" },
    },
    {
      name: "codemode 父 id 不是子 id 前缀",
      map: new Map([
        ["other-1", { name: "codemode", args: {} }],
        ["caller-9/2", { name: "sudo_exec", args: { command: "id", reason: "r" } }],
      ]),
      params: { command: "id", reason: "r" },
    },
    {
      name: "父 id 不是精确前缀（call 不是 caller/2 的 <caller>/ 前缀）",
      map: new Map([
        ["call", { name: "codemode", args: {} }],
        ["caller/2", { name: "sudo_exec", args: { command: "id", reason: "r" } }],
      ]),
      params: { command: "id", reason: "r" },
    },
    {
      name: "两个匹配 sudo_exec（歧义）",
      map: new Map([
        ["t-a", { name: "sudo_exec", args: { command: "id", reason: "r" } }],
        ["t-b", { name: "sudo_exec", args: { command: "id", reason: "r" } }],
      ]),
      params: { command: "id", reason: "r" },
    },
  ];
  for (const neg of negatives) {
    session.activeTools = neg.map;
    const sn = track(await connect(session.bridge.path));
    sendBridgeRequest(sn, {
      id: `pi-neg-${neg.name}`,
      method: "confirm",
      params: neg.params,
    });
    const frame = await nextFrame(sn, 2000);
    sn.destroy();
    await sleep(60);
    const evCountAfter = stream.events.filter((e) => e.type === "bridge_request").length;
    check(
      `阴控：${neg.name} → pi 收到 error 且不 emit bridge_request`,
      Boolean(frame.frame?.error) && evCountAfter === evCountBefore + (evNested ? 1 : 0),
      JSON.stringify({ error: frame.frame?.error, before: evCountBefore, after: evCountAfter }),
    );
  }

  // ---------- E. password + 传输门阴控/正控 + 哨兵红线 ----------
  // E1: x-forwarded-for 回环请求 → 403 且 pi 侧 fail-closed（pending 以 error 结算，不写回密码）
  setSudoTool(session, "t-pw", "whoami", "密码测试");
  const sPw = track(await connect(session.bridge.path));
  sendBridgeRequest(sPw, { id: "pi-pw-conf", method: "confirm", params: { command: "whoami", reason: "密码测试" } });
  const evPwConf = await waitNewBridgeRequest(stream, "confirm");
  const pwConfFrameP = nextFrame(sPw);
  const pwConfAnswer = await api("POST", `/v1/sessions/${sessionId}/bridge/${evPwConf.reqId}`, { confirmed: true });
  await pwConfFrameP;
  check("password 前置 confirm 已 true", pwConfAnswer.status === 200);
  sPw.destroy();

  // 插件侧每条请求新建一条 socket（单连接单帧）；confirm 结算后连接已 end，password 必须新连接。
  const sPwReq = track(await connect(session.bridge.path));
  sendBridgeRequest(sPwReq, { id: "pi-pw-1", method: "password", params: { command: "whoami", reason: "密码测试" } });
  const evPw1 = await waitNewBridgeRequest(stream, "password");
  check("password bridge_request 到达（kind=password，无密码字段）", Boolean(evPw1) && !("password" in evPw1));
  if (!evPw1) throw new Error("password bridge_request 未到达");
  const pw1FrameP = nextFrame(sPwReq);
  const deniedXff = await api(
    "POST",
    `/v1/sessions/${sessionId}/bridge/${evPw1.reqId}`,
    { password: SENTINEL },
    { "x-forwarded-for": "203.0.113.9" },
  );
  const pw1Frame = await pw1FrameP;
  check(
    "阴控：带 x-forwarded-for 的回环 password 答案 → 403 insecure_bridge_transport",
    deniedXff.status === 403 && deniedXff.body?.error?.code === "insecure_bridge_transport",
    `status=${deniedXff.status} code=${deniedXff.body?.error?.code}`,
  );
  check("403 响应体不回显密码哨兵", !deniedXff.text.includes(SENTINEL));
  check(
    "403 后 pi 侧 fail-closed（收到 error 帧、不含密码、pending 清空）",
    Boolean(pw1Frame.frame?.error) &&
      !pw1Frame.raw.includes(SENTINEL) &&
      !session.bridge.pending.has(evPw1.reqId) &&
      (await waitFor(stream, (e) => e.type === "bridge_resolved" && e.reqId === evPw1.reqId))?.outcome === "error",
    JSON.stringify({ frame: pw1Frame.frame }),
  );
  sPwReq.destroy();

  // E2: 无代理头回环 → 200，pi 收到哨兵，SSE/ring 不含哨兵
  setSudoTool(session, "t-pw-ok", "whoami", "密码测试2");
  const sPwOk = track(await connect(session.bridge.path));
  sendBridgeRequest(sPwOk, { id: "pi-pw2-conf", method: "confirm", params: { command: "whoami", reason: "密码测试2" } });
  const evPw2Conf = await waitNewBridgeRequest(stream, "confirm");
  const pw2ConfFrameP = nextFrame(sPwOk);
  await api("POST", `/v1/sessions/${sessionId}/bridge/${evPw2Conf.reqId}`, { confirmed: true });
  await pw2ConfFrameP;
  sPwOk.destroy();
  const sPwOkReq = track(await connect(session.bridge.path));
  sendBridgeRequest(sPwOkReq, { id: "pi-pw-2", method: "password", params: { command: "whoami", reason: "密码测试2" } });
  const evPw2 = await waitNewBridgeRequest(stream, "password");
  if (!evPw2) throw new Error("第二个 password bridge_request 未到达");
  const pw2FrameP = nextFrame(sPwOkReq);
  const okPw = await api("POST", `/v1/sessions/${sessionId}/bridge/${evPw2.reqId}`, { password: SENTINEL });
  const pw2Frame = await pw2FrameP;
  check(
    "无代理头回环 password 答案 200 {ok:true} 且响应体无哨兵",
    okPw.status === 200 && okPw.body?.ok === true && !okPw.text.includes(SENTINEL),
    `status=${okPw.status}`,
  );
  check("pi 侧收到哨兵密码（只写回发起连接）", pw2Frame.frame?.result?.password === SENTINEL, `frame=${redact(pw2Frame.raw)}`);
  check(
    "SSE bridge_resolved outcome=password_provided",
    (await waitFor(stream, (e) => e.type === "bridge_resolved" && e.reqId === evPw2.reqId))?.outcome === "password_provided",
  );
  sPwOkReq.destroy();

  // E3: 逃生阀 env=1 才放行（默认 off）—— 用回环 + x-forwarded-for 证明是 env 生效，不是 local 判据
  check("逃生阀默认 off（非回环非 TLS 被拒判据）", process.env.PI_HUB_ALLOW_PLAINTEXT_SUDO_PASSWORD !== "1");
  setSudoTool(session, "t-pw-esc", "whoami", "逃生阀测试");
  const sEsc = track(await connect(session.bridge.path));
  sendBridgeRequest(sEsc, { id: "pi-esc-conf", method: "confirm", params: { command: "whoami", reason: "逃生阀测试" } });
  const evEscConf = await waitNewBridgeRequest(stream, "confirm");
  const escConfP = nextFrame(sEsc);
  await api("POST", `/v1/sessions/${sessionId}/bridge/${evEscConf.reqId}`, { confirmed: true });
  await escConfP;
  sEsc.destroy();
  const sEscReq = track(await connect(session.bridge.path));
  sendBridgeRequest(sEscReq, { id: "pi-esc-pw", method: "password", params: { command: "whoami", reason: "逃生阀测试" } });
  const evEsc = await waitNewBridgeRequest(stream, "password");
  if (!evEsc) throw new Error("逃生阀 password bridge_request 未到达");
  const escFrameP = nextFrame(sEscReq);
  process.env.PI_HUB_ALLOW_PLAINTEXT_SUDO_PASSWORD = "1";
  const escPw = await api(
    "POST",
    `/v1/sessions/${sessionId}/bridge/${evEsc.reqId}`,
    { password: SENTINEL },
    { "x-forwarded-for": "203.0.113.9" },
  );
  delete process.env.PI_HUB_ALLOW_PLAINTEXT_SUDO_PASSWORD;
  const escFrame = await escFrameP;
  check(
    "逃生阀 env=1 放行带 x-forwarded-for 的 password 答案（200）",
    escPw.status === 200 && escPw.body?.ok === true && escFrame.frame?.result?.password === SENTINEL,
    `status=${escPw.status}`,
  );
  sEscReq.destroy();

  // E4: 传输门纯函数判据（TLS 分支 / 非回环分支 / 代理头 / 逃生阀）
  check(
    "传输门判据：TLS encrypted=true 放行（即使非回环 + 代理头）",
    bridgePasswordTransportAllowed({
      socket: { encrypted: true, remoteAddress: "10.0.0.7" },
      headers: { "x-forwarded-for": "203.0.113.9" },
    }) === true,
  );
  check(
    "传输门判据：非 TLS 非回环 → 拒",
    bridgePasswordTransportAllowed({ socket: { encrypted: false, remoteAddress: "10.0.0.7" }, headers: {} }) === false,
  );
  check(
    "传输门判据：回环带 x-forwarded-for → 拒（不信代理头）",
    bridgePasswordTransportAllowed({
      socket: { encrypted: false, remoteAddress: "127.0.0.1" },
      headers: { "x-forwarded-for": "203.0.113.9" },
    }) === false,
  );
  check(
    "传输门判据：无代理头回环 → 放行",
    bridgePasswordTransportAllowed({ socket: { encrypted: false, remoteAddress: "127.0.0.1" }, headers: {} }) === true,
  );
  process.env.PI_HUB_ALLOW_PLAINTEXT_SUDO_PASSWORD = "1";
  const escapeAllows = bridgePasswordTransportAllowed({
    socket: { encrypted: false, remoteAddress: "10.0.0.7" },
    headers: {},
  });
  delete process.env.PI_HUB_ALLOW_PLAINTEXT_SUDO_PASSWORD;
  check("传输门判据：逃生阀 env=1 才放行非回环明文（默认 off 见上）", escapeAllows === true);

  // E5: TLS 连接（真自签 https）→ 200，证明 req.socket.encrypted 分支
  if (opensslAvailable()) {
    const tlsDir = path.join(TMP, "tls");
    initSelfSigned({ dir: tlsDir });
    process.env.PI_HUB_TLS_CERT = path.join(tlsDir, "cert.pem");
    process.env.PI_HUB_TLS_KEY = path.join(tlsDir, "key.pem");
    const hubTls = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }), livenessScanMs: 0 });
    delete process.env.PI_HUB_TLS_CERT;
    delete process.env.PI_HUB_TLS_KEY;
    try {
      const addrTls = await hubTls.listen({ port: 0, host: "127.0.0.1" });
      hubTls.registry.live.set(sessionId, session);
      setSudoTool(session, "t-pw-tls", "whoami", "TLS 测试");
      const sTls = track(await connect(session.bridge.path));
      sendBridgeRequest(sTls, { id: "pi-tls-conf", method: "confirm", params: { command: "whoami", reason: "TLS 测试" } });
      const evTlsConf = await waitNewBridgeRequest(stream, "confirm");
      const tlsConfP = nextFrame(sTls);
      await api("POST", `/v1/sessions/${sessionId}/bridge/${evTlsConf.reqId}`, { confirmed: true });
      await tlsConfP;
      sTls.destroy();
      const sTlsReq = track(await connect(session.bridge.path));
      sendBridgeRequest(sTlsReq, { id: "pi-tls-pw", method: "password", params: { command: "whoami", reason: "TLS 测试" } });
      const evTls = await waitNewBridgeRequest(stream, "password");
      if (!evTls) throw new Error("TLS password bridge_request 未到达");
      const tlsFrameP = nextFrame(sTlsReq);
      const tlsRes = await httpsPost(addrTls.port, `/v1/sessions/${sessionId}/bridge/${evTls.reqId}`, hubTls.token, {
        password: SENTINEL,
      });
      const tlsFrame = await tlsFrameP;
      check(
        "TLS 连接（req.socket.encrypted）password 答案 200（带代理头也放行）",
        tlsRes.status === 200 && tlsRes.body?.ok === true && tlsFrame.frame?.result?.password === SENTINEL,
        `status=${tlsRes.status} body=${redact(tlsRes.text)}`,
      );
      sTlsReq.destroy();
    } finally {
      hubTls.registry.live.delete(sessionId);
      await hubTls.close();
    }
  } else {
    check("TLS 真连接验证（openssl 缺席时仅保留上述 encrypted 判据）", true, "openssl not available");
  }

  // ---------- F. 并发首答胜出 ----------
  setSudoTool(session, "t-conc", "date", "并发测试");
  const sConc = track(await connect(session.bridge.path));
  sendBridgeRequest(sConc, { id: "pi-conc", method: "confirm", params: { command: "date", reason: "并发测试" } });
  const evConc = await waitNewBridgeRequest(stream, "confirm");
  const concFrameP = nextFrame(sConc);
  const [a1, a2] = await Promise.all([
    api("POST", `/v1/sessions/${sessionId}/bridge/${evConc.reqId}`, { confirmed: true }),
    api("POST", `/v1/sessions/${sessionId}/bridge/${evConc.reqId}`, { confirmed: false }),
  ]);
  const concFrame = await concFrameP;
  const statuses = [a1.status, a2.status].sort((x, y) => x - y);
  const codes = [a1.body?.error?.code, a2.body?.error?.code].filter(Boolean);
  check(
    "并发双答：恰好一个 200、一个 409 unknown_bridge_request",
    JSON.stringify(statuses) === JSON.stringify([200, 409]) && codes.includes("unknown_bridge_request"),
    `statuses=${statuses.join("/")} codes=${codes.join("/")}`,
  );
  check("pi 侧只收到一帧答案", concFrame.frame?.type === "response" && typeof concFrame.frame?.result?.confirmed === "boolean");
  sConc.destroy();

  // ---------- G. 哨兵红线 + SSE 回放顺序 ----------
  const ringJson = JSON.stringify(session.ring);
  check("ring 不含密码哨兵", !ringJson.includes(SENTINEL));
  check("snapshot 不含密码哨兵", !JSON.stringify(session.snapshot()).includes(SENTINEL));
  check("服务器/会话捕获日志不含密码哨兵", capturedLogs.every((l) => !l.includes(SENTINEL)), `logs=${capturedLogs.length}`);

  const replay = openStream(sessionId, 0);
  const lastResolved = await waitFor(
    replay,
    (e) => e.type === "bridge_resolved" && e.reqId === evConc.reqId,
    10000,
  );
  check("SSE since=0 回放含最后一条 bridge_resolved", Boolean(lastResolved));
  const replayJson = JSON.stringify(replay.events);
  check("SSE 全量回放不含密码哨兵", !replayJson.includes(SENTINEL));
  const reqSeqs = replay.events.filter((e) => e.type === "bridge_request").map((e) => e.seq);
  const resSeqs = replay.events.filter((e) => e.type === "bridge_resolved").map((e) => e.seq);
  check(
    "回放含 bridge_request + bridge_resolved 且 seq 递增",
    reqSeqs.length > 0 &&
      resSeqs.length > 0 &&
      reqSeqs.every((s, i) => i === 0 || s > reqSeqs[i - 1]) &&
      resSeqs.every((s, i) => i === 0 || s > resSeqs[i - 1]),
    `req=${reqSeqs.length} resolved=${resSeqs.length}`,
  );
  const firstPwReq = replay.events.find((e) => e.type === "bridge_request" && e.reqId === evPw2.reqId);
  const firstPwRes = replay.events.find((e) => e.type === "bridge_resolved" && e.reqId === evPw2.reqId);
  check(
    "同一 reqId 的 bridge_request 先于 bridge_resolved 回放",
    firstPwReq && firstPwRes && firstPwReq.seq < firstPwRes.seq,
    JSON.stringify({ req: firstPwReq?.seq, res: firstPwRes?.seq }),
  );
  replay.stop();

  // ---------- H. fork/rekey 后答旧 id → 404 not_live ----------
  const created2 = await api("POST", "/v1/sessions", { cwd: TMP_CWD });
  const id2 = created2.body?.session?.id;
  const session2 = hub.registry.get(id2);
  check("第二个 live 会话建桥成功", Boolean(id2) && Boolean(session2?.bridge?.path));
  setSudoTool(session2, "t-rekey", "id", "rekey 测试");
  const sRekey = track(await connect(session2.bridge.path));
  sendBridgeRequest(sRekey, { id: "pi-rekey", method: "confirm", params: { command: "id", reason: "rekey 测试" } });
  const waitPending = async () => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (session2.bridge.pending.size > 0) return [...session2.bridge.pending.keys()][0];
      await sleep(20);
    }
    return null;
  };
  const rekeyReqId = await waitPending();
  const newId = `forked-${Date.now()}`;
  hub.registry.rekey(id2, newId, session2);
  session2.rekey({ id: newId, sessionFile: null, name: "forked" });
  const oldAnswer = await api("POST", `/v1/sessions/${id2}/bridge/${rekeyReqId}`, { confirmed: true });
  check(
    "fork/rekey 后答旧 session id → 404 not_live",
    oldAnswer.status === 404 && oldAnswer.body?.error?.code === "not_live",
    `status=${oldAnswer.status} code=${oldAnswer.body?.error?.code}`,
  );
  const rekeyFrameP = nextFrame(sRekey);
  const newAnswer = await api("POST", `/v1/sessions/${newId}/bridge/${rekeyReqId}`, { confirmed: true });
  const rekeyFrame = await rekeyFrameP;
  check(
    "rekey 后新 session id 仍可答同一 pending（200 + pi 收到 true）",
    newAnswer.status === 200 && rekeyFrame.frame?.result?.confirmed === true,
    `status=${newAnswer.status}`,
  );
  sRekey.destroy();

  // ---------- I. 会话关闭后端点 404 ----------
  session2.stop("test-stop");
  const afterStop = await api("POST", `/v1/sessions/${newId}/bridge/any-req`, { confirmed: true });
  check(
    "会话关闭（非 live）答 bridge → 404 not_live",
    afterStop.status === 404 && afterStop.body?.error?.code === "not_live",
    `status=${afterStop.status} code=${afterStop.body?.error?.code}`,
  );
} catch (err) {
  failures++;
  console.log(`FAIL exception: ${String(err?.stack ?? err).replaceAll(SENTINEL, "<redacted>")}`);
} finally {
  for (const s of openSockets) {
    try {
      s.destroy();
    } catch {
      /* ignore */
    }
  }
  try {
    stream?.stop();
    stream2?.stop();
  } catch {
    /* ignore */
  }
  try {
    await hub.close();
  } catch {
    /* ignore */
  }
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(failures ? `BRIDGE-ENDPOINT TESTS FAIL (${failures})` : "BRIDGE-ENDPOINT TESTS PASS");
process.exit(failures ? 1 : 0);

/** 向 TLS hub 发 POST（自签证书，测试内 rejectUnauthorized:false）。 */
function httpsPost(port, p, token, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = https.request(
      {
        host: "127.0.0.1",
        port,
        path: p,
        method: "POST",
        rejectUnauthorized: false,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
          "x-forwarded-for": "203.0.113.9",
        },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (text += c));
        res.on("end", () => {
          let parsed = null;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {
            parsed = null;
          }
          resolve({ status: res.statusCode, body: parsed, text });
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}
