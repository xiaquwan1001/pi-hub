#!/usr/bin/env node
// D22 Phase 3（D23 Q7/Q4）：命令调用审计元数据 + 窄令牌 sessionToken:false 回归。
//
// 覆盖 POST /v1/sessions/:id/command 的 builtin 与 extension 两条调用路径：
// - 正控：成功调用写入最小元数据（command/source/sessionId/resultCode/durationMs）；
// - 失败/拒绝路径：unknown / unsupported / invalid_args / prompt_rejected / unknown_session /
//   invalid_text 都有 resultCode，且不落参数原文；
// - 阴控：请求参数里的哨兵秘密不出现在审计文件、日志、HTTP 响应、会话 ring / snapshot；
// - Q4：契约 session-command.sessionToken===false、白名单 sessionTokenAllows 为 false、实网 403。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-command-audit-"));
const FAKE_PI = path.join(TMP, "fake-pi.mjs");
fs.writeFileSync(
  FAKE_PI,
  `#!/usr/bin/env node
if (process.argv.includes("--version")) { process.stdout.write("9.9.9\\n"); process.exit(0); }
const readline = await import("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let rec;
  try { rec = JSON.parse(line); } catch { return; }
  let data = {};
  if (rec.type === "get_commands") data = { commands: [{ name: "auto", description: "pi-auto", source: "extension" }] };
  else if (rec.type === "get_state") data = { sessionFile: null, sessionName: "fake", model: null, messageCount: 0, isStreaming: false };
  else if (rec.type === "prompt") data = { disposition: "handled" };
  process.stdout.write(JSON.stringify({ type: "response", id: rec.id, command: rec.type, success: true, data }) + "\\n");
});
rl.on("close", () => process.exit(0));
`,
  { mode: 0o700 },
);
fs.chmodSync(FAKE_PI, 0o700);

process.env.PI_HUB_PI_BIN = FAKE_PI;
process.env.PI_HUB_CONFIG_DIR = path.join(TMP, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(TMP, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = path.join(TMP, "sessions");
process.env.PI_HUB_AGENT_DIR = path.join(TMP, "agent");
process.env.XDG_RUNTIME_DIR = path.join(TMP, "xdg");
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;

await import("./_isolate.mjs");

const SECRET = `S3NTINEL-CMD-${Date.now()}-p@ss`;
const redact = (text) => String(text ?? "").replaceAll(SECRET, "<redacted>");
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

const { createHubServer } = await import("../src/server.mjs");
const { mintSessionToken, revokeSessionToken, sessionTokenAllows } = await import("../src/session-token.mjs");

/** 假 live 会话：只提供 /command 需要的极小面，ring/snapshot 用于哨兵红线。 */
function makeSession(id, opts = {}) {
  const { promptError = null } = opts;
  const calls = [];
  const listeners = [];
  const session = {
    id,
    closed: false,
    cwd: TMP,
    name: "audit-test",
    model: null,
    status: "idle",
    isStreaming: false,
    isCompacting: false,
    firstUserText: "hi",
    startedAt: Date.now(),
    lastActivity: Date.now(),
    seq: 0,
    ring: [],
    calls,
    snapshot() {
      return {
        id: session.id,
        cwd: session.cwd,
        name: session.name,
        model: null,
        status: session.status,
        ready: true,
        isStreaming: false,
        isCompacting: false,
        sessionFile: null,
        pid: null,
        startedAt: new Date(session.startedAt).toISOString(),
        lastActivity: new Date(session.lastActivity).toISOString(),
      };
    },
    async command(name, payload) {
      calls.push({ name, payload });
      if (name === "get_state") {
        return { sessionName: "audit-test", model: { provider: "p", id: "m" }, thinkingLevel: "medium" };
      }
      if (name === "get_available_models") return { models: [{ provider: "p", id: "m" }] };
      if (name === "get_available_thinking_levels") return { levels: ["off", "low", "medium", "high"] };
      if (name === "compact") return { tokensBefore: 100, estimatedTokensAfter: 20 };
      if (name === "prompt") {
        if (promptError) throw promptError;
        return { disposition: "handled" };
      }
      return {};
    },
    emit(ev) {
      session.seq += 1;
      session.ring.push({ seq: session.seq, ...ev });
    },
    subscribe(write) {
      listeners.push(write);
      return () => {
        const i = listeners.indexOf(write);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
    stop() {},
  };
  return session;
}

const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }), livenessScanMs: 0 });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}`, "content-type": "application/json" };

async function commandApi(id, body, headers = auth) {
  const res = await fetch(`${base}/v1/sessions/${encodeURIComponent(id)}/command`, {
    method: "POST",
    headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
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

const AUDIT_FILE = path.join(process.env.PI_HUB_CONFIG_DIR, "command-audit.log");
const readAudits = () => {
  try {
    return fs
      .readFileSync(AUDIT_FILE, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((row) => row?.kind === "command_audit");
  } catch {
    return [];
  }
};

let seq = 0;
const liveIds = [];
function withSession(opts, fn) {
  const id = `s-audit-${(seq += 1)}`;
  const session = makeSession(id, opts);
  hub.registry.live.set(id, session);
  liveIds.push({ id, session });
  return fn(id, session);
}

try {
  // ---------- 正控 1：builtin 成功（/compact 带参数，响应不回显参数） ----------
  await withSession({}, async (id, session) => {
    const r = await commandApi(id, { text: `/compact ${SECRET}` });
    const audits = readAudits();
    const row = audits[audits.length - 1];
    check("builtin 正控：/compact 200", r.status === 200 && r.body?.ok === true, `${r.status} ${r.text}`);
    check(
      "builtin 正控：审计元数据字段齐全（command/source/sessionId/resultCode/durationMs）",
      row &&
        row.command === "compact" &&
        row.source === "builtin" &&
        row.sessionId === id &&
        row.resultCode === "ok" &&
        Number.isFinite(row.durationMs) &&
        row.durationMs >= 0,
      JSON.stringify(row),
    );
    check("builtin 正控：参数原文不进响应/审计/会话 ring/snapshot", !r.text.includes(SECRET) && !JSON.stringify(row).includes(SECRET) && !JSON.stringify(session.ring).includes(SECRET) && !JSON.stringify(session.snapshot()).includes(SECRET));
  });

  // ---------- 正控 2：extension 成功，参数原样透传给 pi ----------
  await withSession({}, async (id, session) => {
    const text = `/auto ${SECRET}  --flag "x y"`;
    const r = await commandApi(id, { text });
    const row = readAudits().at(-1);
    check(
      "extension 正控：200 且参数原文只透传给 pi（不改写）",
      r.status === 200 && r.body?.ok === true && r.body?.command === "auto" && r.body?.source === "extension" && r.body?.disposition === "handled" && session.calls.find((c) => c.name === "prompt")?.payload?.message === text,
      `${r.status} ${r.text}`,
    );
    check(
      "extension 正控：审计元数据字段齐全（command/source/sessionId/resultCode/durationMs）",
      row &&
        row.command === "auto" &&
        row.source === "extension" &&
        row.sessionId === id &&
        row.resultCode === "ok" &&
        Number.isFinite(row.durationMs) &&
        row.durationMs >= 0,
      JSON.stringify(row),
    );
    check("extension 正控：参数原文不进响应/审计/ring/snapshot", !r.text.includes(SECRET) && !JSON.stringify(row).includes(SECRET) && !JSON.stringify(session.ring).includes(SECRET) && !JSON.stringify(session.snapshot()).includes(SECRET));
  });

  // ---------- 失败/拒绝路径：有结果码，无参数原文 ----------
  const failureCases = [
    { label: "unknown_native_command", id: "s-audit-unknown", text: `/nope ${SECRET}`, wantStatus: 400, wantCode: "unknown_native_command", wantCommand: null, wantSource: "unknown" },
    { label: "unsupported_native_command", id: "s-audit-unsupported", text: `/quit ${SECRET}`, wantStatus: 400, wantCode: "unsupported_native_command", wantCommand: "quit", wantSource: "builtin" },
    { label: "invalid_command_args", id: "s-audit-args", text: `/model ${SECRET}`, wantStatus: 400, wantCode: "invalid_command_args", wantCommand: "model", wantSource: "builtin" },
    { label: "invalid_command_text", id: "s-audit-text", text: `hello ${SECRET}`, wantStatus: 400, wantCode: "invalid_command_text", wantCommand: null, wantSource: "unknown" },
  ];
  for (const row of failureCases) {
    await withSession({}, async (id) => {
      const r = await commandApi(id, { text: row.text });
      const audit = readAudits().at(-1);
      check(
        `失败路径 ${row.label}：${row.wantStatus} ${row.wantCode} + 结果码落审计且无参数原文`,
        r.status === row.wantStatus &&
          r.body?.error?.code === row.wantCode &&
          !r.text.includes(SECRET) &&
          audit &&
          audit.sessionId === id &&
          audit.command === row.wantCommand &&
          audit.source === row.wantSource &&
          audit.resultCode === row.wantCode &&
          Number.isFinite(audit.durationMs) &&
          !JSON.stringify(audit).includes(SECRET),
        `${r.status} ${r.text} audit=${JSON.stringify(audit)}`,
      );
    });
  }

  // extension 转发失败 ⇒ 409 prompt_rejected，仍有结果码且无参数原文
  await withSession({ promptError: new Error(`prompt exploded ${SECRET}`) }, async (id) => {
    const r = await commandApi(id, { text: `/auto ${SECRET}` });
    const audit = readAudits().at(-1);
    check(
      "失败路径 prompt_rejected：409 + 结果码落审计且错误消息/响应不含参数原文",
      r.status === 409 &&
        r.body?.error?.code === "prompt_rejected" &&
        !r.text.includes(SECRET) &&
        audit?.command === "auto" &&
        audit?.source === "extension" &&
        audit?.resultCode === "prompt_rejected" &&
        !JSON.stringify(audit).includes(SECRET),
      `${r.status} ${r.text} audit=${JSON.stringify(audit)}`,
    );
  });

  // 不存在的会话 ⇒ 404 unknown_session，有结果码
  {
    const r = await commandApi("s-missing-audit", { text: `/compact ${SECRET}` });
    const audit = readAudits().at(-1);
    check(
      "拒绝路径 unknown_session：404 + 结果码落审计且无参数原文",
      r.status === 404 &&
        r.body?.error?.code === "unknown_session" &&
        !r.text.includes(SECRET) &&
        audit?.sessionId === "s-missing-audit" &&
        audit?.command === "compact" &&
        audit?.source === "builtin" &&
        audit?.resultCode === "unknown_session" &&
        !JSON.stringify(audit).includes(SECRET),
      `${r.status} ${r.text} audit=${JSON.stringify(audit)}`,
    );
  }

  // ---------- 落盘形态：JSONL 权限 0600 + 仅白名单字段 ----------
  {
    const mode = fs.statSync(AUDIT_FILE).mode & 0o777;
    const rows = readAudits();
    const allowed = new Set(["kind", "at", "command", "source", "sessionId", "resultCode", "durationMs"]);
    check("审计文件权限 0600", mode === 0o600, mode.toString(8));
    check(
      "审计记录只含白名单元数据字段（无 args/text/prompt/secret 键）",
      rows.length >= 8 && rows.every((row) => Object.keys(row).every((k) => allowed.has(k))),
      JSON.stringify(rows.at(-1)),
    );
  }

  // ---------- Q4：POST /v1/sessions/:id/command 维持 sessionToken:false ----------
  {
    const contract = JSON.parse(fs.readFileSync(path.join(ROOT, "packages/protocol/endpoints.json"), "utf8"));
    const ep = contract.endpoints.find((e) => e.id === "session-command");
    check("Q4 回归：契约 session-command.sessionToken === false", ep?.sessionToken === false, JSON.stringify(ep?.sessionToken));
    check("Q4 回归：白名单不放行 POST /v1/sessions/:id/command", sessionTokenAllows("POST", "/v1/sessions/any/command") === false);
    const narrow = mintSessionToken("s-q4-audit");
    try {
      const res = await commandApi("s-q4-audit", { text: `/help ${SECRET}` }, { authorization: `Bearer ${narrow}`, "content-type": "application/json" });
      check(
        "Q4 回归：会话窄令牌调 /command ⇒ 403 session_token_forbidden（不放宽）",
        res.status === 403 && res.body?.error?.code === "session_token_forbidden" && !res.text.includes(SECRET),
        `${res.status} ${res.text}`,
      );
    } finally {
      revokeSessionToken("s-q4-audit");
    }
  }

  // ---------- 阴控：哨兵秘密不出现在全部日志/SSE 回放/快照/ring ----------
  {
    // 打开一条真实 SSE，请求结束/中止后确认回放帧不含哨兵（虽然命令不会 emit，红线仍钉住）
    let sseText = "";
    {
      const id = liveIds[0]?.id;
      const ctl = new AbortController();
      try {
        const res = await fetch(`${base}/v1/sessions/${encodeURIComponent(id)}/events?since=0`, {
          headers: { authorization: auth.authorization },
          signal: ctl.signal,
        });
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        const timer = setTimeout(() => ctl.abort(), 150);
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            sseText += decoder.decode(value, { stream: true });
            if (sseText.includes("\n\n")) break;
          }
        } catch {
          /* abort */
        } finally {
          clearTimeout(timer);
        }
      } catch {
        /* abort */
      } finally {
        ctl.abort();
      }
    }
    const auditText = fs.readFileSync(AUDIT_FILE, "utf8");
    check("阴控：审计落盘文件不含哨兵秘密/参数原文", !auditText.includes(SECRET));
    check("阴控：服务器捕获日志不含哨兵秘密/参数原文", capturedLogs.every((line) => !line.includes(SECRET)), `lines=${capturedLogs.length}`);
    check("阴控：SSE 回放不含哨兵秘密/参数原文", !sseText.includes(SECRET));
    check(
      "阴控：所有假会话 ring/snapshot 不含哨兵秘密/参数原文",
      liveIds.every(({ session }) => !JSON.stringify(session.ring).includes(SECRET) && !JSON.stringify(session.snapshot()).includes(SECRET)),
    );
  }
} finally {
  await hub.close();
}

console.log(failures === 0 ? "所有 command-audit 用例通过" : `${failures} 条 FAIL`);
process.exit(failures === 0 ? 0 : 1);
