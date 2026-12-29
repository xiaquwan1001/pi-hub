#!/usr/bin/env node
/**
 * ui_request 回答端点 `POST /v1/sessions/:id/ui/:uiId` 的 HTTP 面安全断言（T9 第二阶段：
 * 把 sudo bridge 的端点安全断言迁到 ui_request 路径）：
 * - 鉴权：无凭据 / 错 Bearer → 401 unauthorized，且不消费 pending；
 * - CSRF：cookie 登录态写缺/错 `x-pi-csrf` → 403 csrf，且不消费 pending；
 * - 非法体：空对象 / 非布尔 confirmed / 非字符串 value / cancelled:false → 400 invalid_ui_answer，
 *   非 JSON → 400 invalid_json，且不消费 pending；
 * - 未知 id → 409 unknown_ui_request；非 live 会话 → 404 not_live；
 * - 掩码答案（input masked/sensitive）只写回 pi stdin，不进 ring / snapshot / 事件回放 / 日志；
 * - post-answer 不可重放：同一 id 再答 → 409 unknown_ui_request（首个答案胜出）。
 *
 * 全夹具在 os.tmpdir() 下（`_isolate.mjs`），fake pi 不 spawn 真 pi、不联网；日志捕获覆盖哨兵红线。
 */
import "./_isolate.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-ui-answer-"));
const TMP_CWD = path.join(TMP, "cwd");
const IN_LOG = path.join(TMP, "pi-stdin.jsonl");
fs.mkdirSync(TMP_CWD, { recursive: true });
fs.writeFileSync(IN_LOG, "");

const FAKE_PI = path.join(TMP, "fake-pi.cjs");
fs.writeFileSync(
  FAKE_PI,
  `#!/usr/bin/env node
const fs = require("node:fs");
let buf = "";
let caps = false;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    fs.appendFileSync(process.env.FAKE_PI_IN_LOG, line + "\\n");
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec.type === "extension_ui_response") continue;
    if (rec.type === "client_capabilities") {
      const input = rec.capabilities && rec.capabilities.extensionUI && rec.capabilities.extensionUI.input;
      caps = Boolean(input && input.masked === true && input.sensitive === true);
      if (process.env.FAKE_PI_REJECT_CAPS === "1") {
        process.stdout.write(JSON.stringify({ id: rec.id, type: "response", command: rec.type, success: false, error: "Unknown command: client_capabilities" }) + "\\n");
      } else {
        process.stdout.write(JSON.stringify({ id: rec.id, type: "response", command: rec.type, success: true, data: {} }) + "\\n");
      }
      continue;
    }
    if (rec.type === "prompt" && rec.message === "ASK_MASKED") {
      // 模拟上游 RPC 模式：只有客户端显式声明 masked+sensitive 能力才下发敏感输入；否则 fail-closed 直接不弹。
      if (caps) {
        process.stdout.write(JSON.stringify({ type: "extension_ui_request", id: "ui-ask-masked", method: "input", title: "占位标题", placeholder: "占位", masked: true, sensitive: true }) + "\\n");
      }
      process.stdout.write(JSON.stringify({ id: rec.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");
      continue;
    }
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
process.env.FAKE_PI_IN_LOG = IN_LOG;
delete process.env.PI_HUB_NO_AUTH;

const SENTINEL = `S3NTINEL-UI-ANSWER-pw-${Date.now()}`;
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
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${redact(detail)}` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { createHubServer } = await import("../src/server.mjs");
const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }), livenessScanMs: 0 });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };

async function call(method, p, { headers = auth, body, rawBody } = {}) {
  const res = await fetch(base + p, {
    method,
    headers: { ...(body !== undefined || rawBody !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    body: rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined,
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

const readPiFrames = () =>
  fs
    .readFileSync(IN_LOG, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));

let sessionId = null;
let session = null;
try {
  // ---------- 0) 夹具：live 会话 + 一个 masked input 对话框（模拟 pi 发来 extension_ui_request）----------
  const created = await call("POST", "/v1/sessions", { body: { cwd: TMP_CWD } });
  sessionId = created.body?.session?.id;
  session = hub.registry.get(sessionId);
  check("夹具：live 会话建立", created.status === 201 && Boolean(session), `status=${created.status}`);
  // A3：Hub 作为 Pi RPC 客户端在 spawn 时显式声明 masked/sensitive 能力（不声明则上游 fail-closed 不下发敏感输入）
  const capFrame = readPiFrames().find((f) => f.type === "client_capabilities");
  check(
    "A3 RPC 能力声明：Hub spawn 时向 Pi 发送 client_capabilities{extensionUI.input.masked/sensitive:true}",
    capFrame?.capabilities?.extensionUI?.input?.masked === true && capFrame?.capabilities?.extensionUI?.input?.sensitive === true,
    JSON.stringify(capFrame ?? null),
  );
  const healthCaps = await call("GET", "/v1/health");
  check(
    "A3 服务端能力声明：GET /v1/health.capabilities 含 masked-ui-input",
    healthCaps.status === 200 && Array.isArray(healthCaps.body?.capabilities) && healthCaps.body.capabilities.includes("masked-ui-input"),
    JSON.stringify(healthCaps.body?.capabilities ?? null),
  );
  const UI_ID = "u-mask-endpoint";
  session.onStdout(`${JSON.stringify({ type: "extension_ui_request", id: UI_ID, method: "input", title: "sudo 密码", masked: true, sensitive: true })}\n`);
  const uiEvent = session.ring.find((e) => e.type === "ui_request" && e.uiId === UI_ID);
  check(
    "ui_request 事件带 masked/sensitive=true 且负载不含答案字段",
    Boolean(uiEvent) && uiEvent.masked === true && uiEvent.sensitive === true &&
      !("value" in uiEvent) && !("password" in uiEvent) && !("secret" in uiEvent),
    JSON.stringify(uiEvent),
  );
  check("对话框进 pending", session.uiPending.has(UI_ID) === true);
  const uiPath = `/v1/sessions/${sessionId}/ui/${UI_ID}`;
  const pendingAlive = () => session.uiPending.has(UI_ID) === true;

  // ---------- 1) 鉴权：无凭据 / 错 Bearer → 401，且不消费 pending ----------
  const noAuth = await call("POST", uiPath, { headers: {}, body: { confirmed: true } });
  check("无凭据 POST → 401 unauthorized", noAuth.status === 401 && noAuth.body?.error?.code === "unauthorized", `${noAuth.status}/${noAuth.body?.error?.code}`);
  const wrongBearer = await call("POST", uiPath, { headers: { authorization: "Bearer wrong-token" }, body: { confirmed: true } });
  check("错 Bearer POST → 401 unauthorized", wrongBearer.status === 401 && wrongBearer.body?.error?.code === "unauthorized", `${wrongBearer.status}/${wrongBearer.body?.error?.code}`);
  check("鉴权（401）不消费 pending", pendingAlive());
  check("鉴权失败未写回 pi", readPiFrames().every((f) => f.type !== "extension_ui_response"));

  // ---------- 2) CSRF：cookie 登录态写缺/错 x-pi-csrf → 403 csrf，不消费 pending ----------
  const login = await fetch(`${base}/v1/web/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: hub.token }),
  });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
  const csrfRes = await call("GET", "/v1/web/csrf", { headers: { cookie } });
  const csrf = csrfRes.body?.csrf ?? "";
  check("夹具：cookie 登录 + CSRF 下发", cookie.startsWith("pihub_session=") && typeof csrf === "string" && csrf.length > 0);
  const noCsrf = await call("POST", uiPath, { headers: { cookie }, body: { confirmed: true } });
  check("cookie POST 缺 CSRF → 403 csrf", noCsrf.status === 403 && noCsrf.body?.error?.code === "csrf", `${noCsrf.status}/${noCsrf.body?.error?.code}`);
  const wrongCsrf = await call("POST", uiPath, { headers: { cookie, "x-pi-csrf": "wrong" }, body: { confirmed: true } });
  check("cookie POST 错 CSRF → 403 csrf", wrongCsrf.status === 403 && wrongCsrf.body?.error?.code === "csrf", `${wrongCsrf.status}/${wrongCsrf.body?.error?.code}`);
  check("CSRF（403）不消费 pending", pendingAlive());
  check("CSRF 失败未写回 pi", readPiFrames().every((f) => f.type !== "extension_ui_response"));

  // ---------- 3) 非法体：400 invalid_ui_answer / invalid_json，且不消费 pending ----------
  const badBodies = [
    ["空对象", {}],
    ["confirmed 非布尔", { confirmed: "yes" }],
    ["confirmed 数字", { confirmed: 1 }],
    ["value 非字符串", { value: 123 }],
    ["value null", { value: null }],
    ["cancelled:false", { cancelled: false }],
    ["cancelled 非布尔", { cancelled: "true" }],
  ];
  let allBad400 = true;
  const badStatuses = [];
  for (const [label, body] of badBodies) {
    const r = await call("POST", uiPath, { body });
    const ok = r.status === 400 && r.body?.error?.code === "invalid_ui_answer";
    if (!ok) allBad400 = false;
    badStatuses.push(`${label}:${r.status}/${r.body?.error?.code}`);
  }
  check("非法体一律 400 invalid_ui_answer", allBad400, badStatuses.join("; "));
  const invalidJson = await call("POST", uiPath, { rawBody: "{" });
  check("非 JSON 体 → 400 invalid_json", invalidJson.status === 400 && invalidJson.body?.error?.code === "invalid_json", `${invalidJson.status}/${invalidJson.body?.error?.code}`);
  check("非法体（400）不消费 pending", pendingAlive());

  // ---------- 4) 未知 id → 409 unknown_ui_request；非 live 会话 → 404 not_live ----------
  const unknown = await call("POST", `/v1/sessions/${sessionId}/ui/no-such-ui`, { body: { confirmed: true } });
  check("未知 uiId → 409 unknown_ui_request", unknown.status === 409 && unknown.body?.error?.code === "unknown_ui_request", `${unknown.status}/${unknown.body?.error?.code}`);
  const notLive = await call("POST", "/v1/sessions/00000000-0000-4000-8000-000000000000/ui/no-such-ui", { body: { confirmed: true } });
  check("非 live 会话 → 404 not_live", notLive.status === 404 && notLive.body?.error?.code === "not_live", `${notLive.status}/${notLive.body?.error?.code}`);

  // ---------- 5) 掩码答案经 cookie+CSRF 提交 → 200；只写回 pi stdin；哨兵红线 ----------
  const answered = await call("POST", uiPath, {
    headers: { cookie, "x-pi-csrf": csrf },
    body: { value: SENTINEL },
  });
  check("cookie+CSRF 合法回答 → 200 {ok:true}", answered.status === 200 && answered.body?.ok === true, `${answered.status} ${JSON.stringify(answered.body)}`);
  check("回答后从 pending 删除", !session.uiPending.has(UI_ID));
  await sleep(120); // 让 fake pi 把 stdin 行落盘
  const frames = readPiFrames().filter((f) => f.type === "extension_ui_response");
  check(
    "pi stdin 收到 extension_ui_response{value:哨兵}（只此一帧）",
    frames.length === 1 && frames[0].id === UI_ID && frames[0].value === SENTINEL,
    JSON.stringify(frames.map((f) => ({ ...f, value: f.value === SENTINEL ? "<sentinel>" : f.value }))),
  );
  check("SSE/ring 事件不含密码哨兵", !JSON.stringify(session.ring).includes(SENTINEL));
  check("snapshot 不含密码哨兵", !JSON.stringify(session.snapshot()).includes(SENTINEL));
  check("服务器/会话日志不含密码哨兵", capturedLogs.every((l) => !l.includes(SENTINEL)), `logs=${capturedLogs.length}`);

  // ---------- 6) post-answer 不可重放：同一 id 再答 → 409 unknown_ui_request ----------
  const replay = await call("POST", uiPath, { body: { value: SENTINEL } });
  check("已回答 id 再答 → 409 unknown_ui_request（首个答案胜出）", replay.status === 409 && replay.body?.error?.code === "unknown_ui_request", `${replay.status}/${replay.body?.error?.code}`);
  await sleep(80);
  check("重放不产生第二帧 extension_ui_response", readPiFrames().filter((f) => f.type === "extension_ui_response").length === 1);

  // ---------- 7) 掩码答案传输门：非本机明文（带代理头）→ 403 insecure_bridge_transport 且 fail-closed cancelled ----------
  const UI_ID_2 = "u-mask-transport";
  session.onStdout(`${JSON.stringify({ type: "extension_ui_request", id: UI_ID_2, method: "input", title: "远端 sudo 密码", masked: true })}\n`);
  const SENTINEL2 = `${SENTINEL}-remote`;
  const denied = await call("POST", `/v1/sessions/${sessionId}/ui/${UI_ID_2}`, {
    headers: { ...auth, "x-forwarded-for": "203.0.113.9" },
    body: { value: SENTINEL2 },
  });
  check(
    "非本机明文 masked 答案 → 403 insecure_bridge_transport",
    denied.status === 403 && denied.body?.error?.code === "insecure_bridge_transport",
    `${denied.status}/${denied.body?.error?.code}`,
  );
  check("传输门拒绝后 pending 已结算（失败即取消，不保留待答）", !session.uiPending.has(UI_ID_2));
  await sleep(100);
  const deniedReply = readPiFrames().filter((f) => f.type === "extension_ui_response" && f.id === UI_ID_2);
  check(
    "传输门拒绝只回 cancelled:true，不把答案写回 pi",
    deniedReply.length === 1 && deniedReply[0].cancelled === true && !("value" in deniedReply[0]),
    JSON.stringify(deniedReply),
  );
  check("传输门拒绝答案哨兵不进 ring/snapshot/日志", !JSON.stringify(session.ring).includes(SENTINEL2) && !JSON.stringify(session.snapshot()).includes(SENTINEL2) && capturedLogs.every((l) => !l.includes(SENTINEL2)));

  // 逃生阀 PI_HUB_ALLOW_PLAINTEXT_SUDO_PASSWORD=1 放行同一非本机明文请求
  const UI_ID_3 = "u-mask-transport-allow";
  session.onStdout(`${JSON.stringify({ type: "extension_ui_request", id: UI_ID_3, method: "input", title: "逃生阀", sensitive: true })}\n`);
  const SENTINEL3 = `${SENTINEL}-escape`;
  process.env.PI_HUB_ALLOW_PLAINTEXT_SUDO_PASSWORD = "1";
  let allowed;
  try {
    allowed = await call("POST", `/v1/sessions/${sessionId}/ui/${UI_ID_3}`, {
      headers: { ...auth, "x-forwarded-for": "203.0.113.9" },
      body: { value: SENTINEL3 },
    });
  } finally {
    delete process.env.PI_HUB_ALLOW_PLAINTEXT_SUDO_PASSWORD;
  }
  check("逃生阀开启后非本机明文 masked 答案 → 200", allowed.status === 200 && allowed.body?.ok === true, `${allowed.status}`);
  await sleep(100);
  const allowedReply = readPiFrames().filter((f) => f.type === "extension_ui_response" && f.id === UI_ID_3);
  check("逃生阀放行后答案只写回 pi stdin", allowedReply.length === 1 && allowedReply[0].value === SENTINEL3);
  check("逃生阀放行后哨兵仍不进 ring/snapshot/日志", !JSON.stringify(session.ring).includes(SENTINEL3) && !JSON.stringify(session.snapshot()).includes(SENTINEL3) && capturedLogs.every((l) => !l.includes(SENTINEL3)));

  // ---------- 9) A3 真实子进程 RPC→Hub 链路：能力声明后才有 masked ui_request；旧 Pi 拒绝能力命令仍能建会话 ----------
  {
    // 9a) 已声明能力 ⇒ prompt 触发上游仅在有声明时下发 masked/sensitive ui_request
    const RPC_UI_ID = "ui-ask-masked";
    const ask = await call("POST", `/v1/sessions/${sessionId}/prompt`, { body: { text: "ASK_MASKED" } });
    let rpcUi = null;
    for (let i = 0; i < 40 && !rpcUi; i++) {
      rpcUi = session.ring.find((e) => e.type === "ui_request" && e.uiId === RPC_UI_ID) ?? null;
      if (!rpcUi) await sleep(25);
    }
    check(
      "A3 RPC→Hub：声明能力后子进程发 extension_ui_request(masked/sensitive) → Hub ui_request 事件两标志 true",
      ask.status === 200 && Boolean(rpcUi) && rpcUi.masked === true && rpcUi.sensitive === true && session.uiPending.has(RPC_UI_ID),
      JSON.stringify({ ask: ask.status, rpcUi: rpcUi && { masked: rpcUi.masked, sensitive: rpcUi.sensitive } }),
    );
    if (rpcUi) await call("POST", `/v1/sessions/${sessionId}/ui/${RPC_UI_ID}`, { body: { cancelled: true } });

    // 9b) 旧 Pi 不认 client_capabilities（回 error）⇒ Hub 启动/建会话不受阻
    process.env.FAKE_PI_REJECT_CAPS = "1";
    const oldCreate = await call("POST", "/v1/sessions", { body: { cwd: TMP_CWD } });
    delete process.env.FAKE_PI_REJECT_CAPS;
    check(
      "A3 旧 Pi 兼容：client_capabilities 被拒（success:false）时 POST /v1/sessions 仍 201 且会话 ready",
      oldCreate.status === 201 && Boolean(oldCreate.body?.session?.id) && hub.registry.get(oldCreate.body.session.id)?.ready === true,
      JSON.stringify({ status: oldCreate.status, id: oldCreate.body?.session?.id ?? null }),
    );
    const oldSessionId = oldCreate.body?.session?.id;
    if (oldSessionId) await call("DELETE", `/v1/sessions/${oldSessionId}`, { body: { delete: true } }).catch(() => {});
  }

  // ---------- 10) A3 无能力负例（直接驱动假 RPC 子进程，不经 Hub 声明）：敏感输入 fail-closed 不弹 UI ----------
await (async () => {
  const child = spawn(process.execPath, [FAKE_PI], { env: { ...process.env, FAKE_PI_IN_LOG: IN_LOG }, stdio: ["pipe", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stdin.write(JSON.stringify({ id: "p1", type: "prompt", message: "ASK_MASKED" }) + "\n");
  child.stdin.end();
  await new Promise((resolve) => child.on("exit", resolve));
  const lines = out.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const hasUi = lines.some((l) => l.type === "extension_ui_request");
  check(
    "A3 无能力负例：未声明 client_capabilities 时上游不向客户端索要敏感输入（无 masked ui_request）",
    !hasUi && lines.some((l) => l.type === "response" && l.command === "prompt" && l.success === true),
    JSON.stringify(lines.map((l) => l.type + ":" + (l.command ?? l.method ?? ""))),
  );
})();
  await call("DELETE", `/v1/sessions/${sessionId}`);
} catch (err) {
  failures++;
  origLog(`FAIL exception: ${redact(String(err?.stack ?? err))}`);
} finally {
  await hub.close().catch(() => {});
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log = origLog;
}

console.log(failures === 0 ? "UI-ANSWER-ENDPOINT: OK" : `UI-ANSWER-ENDPOINT: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
