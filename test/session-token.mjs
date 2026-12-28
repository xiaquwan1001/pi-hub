#!/usr/bin/env node
// 会话窄令牌（`PI_HUB_TOKEN`）通用会话面覆盖：
//   - 白名单正/阴控：GET/POST /v1/sessions + prompt/abort/lease 放行；handoff（已退场）、
//     settings/files/export/commands/plugins/pair/会话 command 等宽面一律不放行；
//   - 端到端（隔离 hub + 假会话工厂，不 spawn 真 pi）：窄令牌走插件实际需要的通用流程
//     `GET /v1/sessions?limit=1|live=1`（受限探活形状，不泄漏会话行）→
//     `POST /v1/sessions {cwd,clientRequestId}`（201）→ `POST /v1/sessions/:id/prompt`（200）→
//     `POST /v1/sessions/:id/abort`（200）→ `POST /v1/sessions/:id/lease`（200）；
//   - 契约对拍：写清单 = 契约 `sessionToken` 布尔（lease:true；commands / session-command / plugins:false）；
//   - 阴控：宽面端点实网 403 `session_token_forbidden`；`GET /v1/sessions` 对窄令牌只回最小探活形状
//     （不扫描会话库、不泄漏其它会话的 name/preview/cwd）；`/v1/handoff` 不再被窄令牌放行
//     （403 session_token_forbidden，且主令牌仍是 404 no_route —— 未恢复 legacy 路由）；令牌撤销后 401。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-session-token-"));
process.env.PI_HUB_PI_BIN = path.join(TMP, "fake-pi.mjs"); // 不会真 spawn：registry.createSession 被替换
process.env.PI_HUB_CONFIG_DIR = path.join(TMP, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(TMP, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = path.join(TMP, "sessions");
process.env.PI_HUB_AGENT_DIR = path.join(TMP, "agent");
process.env.XDG_RUNTIME_DIR = path.join(TMP, "xdg");
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;

await import("./_isolate.mjs");

const SECRET = `S3NTINEL-NARROW-${Date.now()}-p@ss`;
const CWD = path.join(TMP, "cwd");
fs.mkdirSync(CWD, { recursive: true });
const OTHER_ID = "s-other-secret";
const OTHER_CWD = path.join(TMP, "secret-cwd");
fs.mkdirSync(OTHER_CWD, { recursive: true });

let failures = 0;
function check(name, ok, detail = "") {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${String(detail).replaceAll(SECRET, "<redacted>")}` : ""}`);
}

const { writeSessionFixture } = await import("./_isolate.mjs");
const { createHubServer } = await import("../src/server.mjs");
const { mintSessionToken, revokeSessionToken, sessionTokenAllows } = await import("../src/session-token.mjs");

/** 假会话：只实现路由用到的极小面（不 spawn pi）。 */
class FakeSession {
  constructor({ id, cwd, name = null, boot = false }) {
    this.id = id;
    this.cwd = cwd;
    this.name = name;
    this.boot = boot === true;
    this.mode = "spawn";
    this.ready = true;
    this.closed = false;
    this.lastActivity = Date.now();
    this.firstUserText = null;
    this.calls = [];
    this.state = { status: "idle", isStreaming: false, isCompacting: false, model: null, sessionFile: null };
  }
  async start() {}
  async stop() {
    this.closed = true;
    this.onClose?.();
  }
  touch() {
    this.lastActivity = Date.now();
  }
  subscribe() {
    return () => {};
  }
  activeToolEvents() {
    return [];
  }
  noteUserText(text) {
    if (this.firstUserText) return false;
    const trimmed = typeof text === "string" ? text.trim() : "";
    if (!trimmed) return false;
    this.firstUserText = trimmed;
    return true;
  }
  async command(name, payload) {
    this.calls.push({ name, payload });
    if (name === "prompt") return { disposition: "handled" };
    return {};
  }
  snapshot() {
    return {
      id: this.id,
      cwd: this.cwd,
      name: this.name,
      firstUserText: this.firstUserText,
      model: null,
      status: this.state.status,
      ready: this.ready,
      isStreaming: this.state.isStreaming,
      isCompacting: this.state.isCompacting,
      sessionFile: null,
      pid: null,
      boot: this.boot,
      startedAt: new Date().toISOString(),
      lastActivity: new Date().toISOString(),
    };
  }
}

// 磁盘上放一条带哨兵的会话夹具：窄令牌的 GET /v1/sessions 受限形状不得读到/泄漏它。
writeSessionFixture(OTHER_ID, OTHER_CWD, SECRET);

const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }), livenessScanMs: 0 });
const createdSessions = [];
hub.registry.createSession = (opts) => {
  const session = new FakeSession(opts);
  createdSessions.push(session);
  return session;
};
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const primary = { authorization: `Bearer ${hub.token}`, "content-type": "application/json" };

async function api(method, apiPath, { token, body } = {}) {
  const headers = { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) };
  const res = await fetch(base + apiPath, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed, text };
}

const narrow = mintSessionToken("s-source");
const narrowAuth = { token: narrow };

try {
  // ---------- 契约对拍：白名单 = 契约 sessionToken 布尔 ----------
  {
    const contract = JSON.parse(
      fs.readFileSync(path.join(path.resolve(import.meta.dirname, ".."), "packages/protocol/endpoints.json"), "utf8"),
    );
    const sessionTokenOf = (id) => contract.endpoints.find((e) => e.id === id)?.sessionToken;
    check("契约对拍：session-lease.sessionToken === true（通用会话续租放行）", sessionTokenOf("session-lease") === true, JSON.stringify(sessionTokenOf("session-lease")));
    for (const id of ["commands", "session-command", "plugins"]) {
      check(`契约对拍：${id}.sessionToken === false（Q4 宽面仍禁）`, sessionTokenOf(id) === false, JSON.stringify(sessionTokenOf(id)));
    }
  }

  // ---------- 白名单正/阴控 ----------
  check("白名单：GET /v1/sessions 放行", sessionTokenAllows("GET", "/v1/sessions") === true);
  check("白名单：POST /v1/sessions 放行", sessionTokenAllows("POST", "/v1/sessions") === true);
  for (const leaf of ["prompt", "abort", "lease"]) {
    check(
      `白名单：POST /v1/sessions/:id/${leaf} 放行`,
      sessionTokenAllows("POST", `/v1/sessions/any/${leaf}`) === true,
    );
  }
  const denied = [
    ["GET", "/v1/handoff"],
    ["POST", "/v1/handoff"],
    ["GET", "/v1/settings"],
    ["POST", "/v1/settings"],
    ["GET", "/v1/files"],
    ["GET", "/v1/files/list"],
    ["GET", "/v1/commands"],
    ["GET", "/v1/plugins"],
    ["GET", "/v1/sessions/search"],
    ["GET", "/v1/sessions/any"],
    ["DELETE", "/v1/sessions/any"],
    ["POST", "/v1/sessions/any/command"],
    ["POST", "/v1/sessions/any/export"],
    ["POST", "/v1/sessions/any/inactive"],
    ["GET", "/v1/sessions/any/prompt"],
    ["GET", "/v1/pair/pending"],
    ["POST", "/v1/pair/code"],
    ["POST", "/v1/pair/approve"],
    ["GET", "/v1/events"],
  ];
  for (const [method, p] of denied) {
    check(`白名单阴控：${method} ${p} 不放行`, sessionTokenAllows(method, p) === false);
  }

  // ---------- 正控：插件实际需要的通用会话流程 ----------
  const probeLimit = await api("GET", "/v1/sessions?limit=1", narrowAuth);
  check(
    "窄令牌探活 GET /v1/sessions?limit=1 ⇒ 200 受限最小形状",
    probeLimit.status === 200 &&
      Array.isArray(probeLimit.body?.sessions) &&
      probeLimit.body.sessions.length === 0 &&
      probeLimit.body.total === 0 &&
      probeLimit.body.truncated === false,
    `${probeLimit.status} ${probeLimit.text}`,
  );
  check(
    "窄令牌探活形状不泄漏其它会话（哨兵不在响应体里）",
    !probeLimit.text.includes(SECRET) && !probeLimit.text.includes(OTHER_ID),
  );

  const probeLive = await api("GET", "/v1/sessions?live=1", narrowAuth);
  check(
    "窄令牌探活 GET /v1/sessions?live=1 ⇒ 200 受限最小形状（live:true）",
    probeLive.status === 200 &&
      Array.isArray(probeLive.body?.sessions) &&
      probeLive.body.sessions.length === 0 &&
      probeLive.body.live === true &&
      !probeLive.text.includes(SECRET),
    `${probeLive.status} ${probeLive.text}`,
  );

  // 主令牌对照：GET /v1/sessions 看到磁盘夹具（证明上面的空形状是窄令牌专属限制）
  const primaryList = await api("GET", "/v1/sessions?limit=5", { token: hub.token });
  check(
    "主令牌 GET /v1/sessions 仍返回真实会话列表（对照）",
    primaryList.status === 200 && Array.isArray(primaryList.body?.sessions) && primaryList.body.sessions.some((r) => r.id === OTHER_ID),
    `${primaryList.status} ${String(primaryList.text).slice(0, 160)}`,
  );

  const created = await api("POST", "/v1/sessions", {
    token: narrow,
    body: { cwd: CWD, clientRequestId: `narrow-${Date.now()}` },
  });
  const newId = created.body?.session?.id ?? created.body?.id ?? null;
  check(
    "窄令牌 POST /v1/sessions {cwd,clientRequestId} ⇒ 201 且回 session.id",
    created.status === 201 && typeof newId === "string" && newId.length > 0,
    `${created.status} ${created.text}`,
  );
  const fake = createdSessions.find((s) => s.id === newId);

  const prompted = await api("POST", `/v1/sessions/${encodeURIComponent(newId)}/prompt`, {
    token: narrow,
    body: { text: `【pi:handoff:kickoff】 # goal\n\n${SECRET}`, clientMessageId: "narrow-msg-1" },
  });
  check(
    "窄令牌 POST /v1/sessions/:id/prompt ⇒ 200 且真投给会话",
    prompted.status === 200 && fake?.calls.some((c) => c.name === "prompt" && String(c.payload?.message).includes(SECRET)),
    `${prompted.status} ${prompted.text}`,
  );

  const aborted = await api("POST", `/v1/sessions/${encodeURIComponent(newId)}/abort`, { token: narrow, body: {} });
  check(
    "窄令牌 POST /v1/sessions/:id/abort ⇒ 200 且真发 abort",
    aborted.status === 200 && aborted.body?.ok === true && fake?.calls.some((c) => c.name === "abort"),
    `${aborted.status} ${aborted.text}`,
  );

  const leased = await api("POST", `/v1/sessions/${encodeURIComponent(newId)}/lease`, { token: narrow, body: {} });
  check(
    "窄令牌 POST /v1/sessions/:id/lease ⇒ 200 live:true",
    leased.status === 200 && leased.body?.ok === true && leased.body?.live === true,
    `${leased.status} ${leased.text}`,
  );

  // ---------- 阴控：宽面仍 403 session_token_forbidden ----------
  const forbidden = [
    ["GET", "/v1/settings"],
    ["POST", "/v1/settings", { theme: "dark" }],
    ["GET", "/v1/files?path=anything"],
    ["GET", "/v1/files/list"],
    ["GET", "/v1/commands"],
    ["GET", "/v1/plugins"],
    ["GET", "/v1/plugins/search?q=x"],
    ["GET", "/v1/pair/pending"],
    ["POST", "/v1/pair/code"],
    ["POST", "/v1/pair/approve", { code: "123456" }],
    ["POST", "/v1/pair/deny", { code: "123456" }],
    ["POST", `/v1/sessions/${encodeURIComponent(newId)}/command`, { text: "/help" }],
    ["POST", `/v1/sessions/${encodeURIComponent(newId)}/export`, { format: "md" }],
    ["POST", `/v1/sessions/${encodeURIComponent(newId)}/inactive`, { inactive: true }],
    ["POST", `/v1/sessions/${encodeURIComponent(newId)}/follow-up`, { text: "hi" }],
    ["GET", `/v1/sessions/${encodeURIComponent(newId)}`],
    ["GET", `/v1/sessions/${encodeURIComponent(newId)}/history`],
    ["GET", `/v1/sessions/${encodeURIComponent(newId)}/events`],
    ["DELETE", `/v1/sessions/${encodeURIComponent(newId)}`],
    ["GET", "/v1/handoff"],
    ["POST", "/v1/handoff", { from: "s-source", cwd: CWD, brief: "x".repeat(80) }],
    ["POST", "/v1/web/otp"],
  ];
  for (const [method, p, body] of forbidden) {
    const r = await api(method, p, { token: narrow, body });
    check(
      `阴控：窄令牌 ${method} ${p} ⇒ 403 session_token_forbidden`,
      r.status === 403 && r.body?.error?.code === "session_token_forbidden",
      `${r.status} ${r.text}`,
    );
  }

  // legacy /v1/handoff 未恢复：主令牌仍是 404 no_route
  const legacyPrimary = await api("GET", "/v1/handoff", { token: hub.token });
  check(
    "未恢复 legacy 路由：主令牌 GET /v1/handoff ⇒ 404 no_route",
    legacyPrimary.status === 404 && legacyPrimary.body?.error?.code === "no_route",
    `${legacyPrimary.status} ${legacyPrimary.text}`,
  );

  // 撤销后窄令牌失效 ⇒ 401
  revokeSessionToken("s-source");
  const revoked = await api("GET", "/v1/sessions?limit=1", narrowAuth);
  check(
    "窄令牌撤销后 GET /v1/sessions ⇒ 401 unauthorized",
    revoked.status === 401 && revoked.body?.error?.code === "unauthorized",
    `${revoked.status} ${revoked.text}`,
  );
} finally {
  try {
    hub.closeAll?.();
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

console.log(failures === 0 ? "SESSION-TOKEN: OK" : `SESSION-TOKEN: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
