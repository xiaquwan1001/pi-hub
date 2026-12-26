#!/usr/bin/env node
/**
 * 会话「不活跃」标记（dispatch-r12 §1.1，契约端点 `session-inactive`）单测：
 *   1) `src/session-inactive.mjs`：坏 JSON/坏版本/缺文件/读失败 → 空表不抛；0600 原子写；
 *   2) `POST /v1/sessions/:id/inactive`：鉴权 401；非布尔 → 400 invalid_inactive；未知会话 →
 *      404 session_not_found；inactive:true 写标记并停 live（只 stop 不删文件、不发 session_deleted，
 *      回 `{ok,id,inactive,stopped}`）；重复 true 幂等（stopped=0）；inactive:false 删标记（幂等、不 spawn）；
 *   3) `GET /v1/sessions` 普通行与 live 行只增 `inactive:boolean`（缺省 false）、`?live=1` 同口径；
 *   4) `POST /v1/sessions` 带 id 打开/续会话成功清标记；`DELETE ?delete=1` 成功后清标记（只 stop 不清）；
 *   5) `admin.mjs#planResume` 跳过已标记会话（reason=inactive）。
 *
 * `--selftest`（阴性控制，规则 30）：把 `src/` 副本改成坏实现，同一套断言必须判红 ——
 *   ① 坏文件当异常抛出；② 无效 body 被接受；③ 普通行不再输出 inactive（旧形状）；④ inactive:true 不停会话。
 *
 * 内部参数：`PI_HUB_SESSION_INACTIVE_SRC=<dir>`（selftest 的 src 副本）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SELF), "..");
const SELFTEST = process.argv.includes("--selftest");
const SRC_DIR = process.env.PI_HUB_SESSION_INACTIVE_SRC ? path.resolve(process.env.PI_HUB_SESSION_INACTIVE_SRC) : path.join(REPO, "src");

delete process.env.PI_SUBAGENT_CHILD;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-session-inactive-"));
const SESSIONS = path.join(tmp, "sessions");
const CWD = path.join(tmp, "proj");
for (const d of [SESSIONS, CWD]) fs.mkdirSync(d, { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
process.env.PI_HUB_WEB = "off";
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;
for (const k of ["PI_HUB_CONFIG_DIR", "PI_HUB_UPLOAD_DIR"]) fs.mkdirSync(process.env[k], { recursive: true });

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const { INACTIVE_FILE, INACTIVE_VERSION, parseInactiveState, readInactiveState, writeInactiveState, setInactive, isInactive } =
  await import(pathToFileURL(path.join(SRC_DIR, "session-inactive.mjs")).href);
const { createHubServer } = await import(pathToFileURL(path.join(SRC_DIR, "server.mjs")).href);
const { planResume } = await import(pathToFileURL(path.join(SRC_DIR, "admin.mjs")).href);

// ============================================================
// 1. 纯函数 + store 读写
// ============================================================
check("常量：INACTIVE_FILE=sessions-inactive.json / INACTIVE_VERSION=1", INACTIVE_FILE === "sessions-inactive.json" && INACTIVE_VERSION === 1, `${INACTIVE_FILE}@${INACTIVE_VERSION}`);

for (const [label, raw] of [
  ["坏 JSON", "{坏"],
  ["顶层数组", "[]"],
  ["顶层 null", "null"],
  ["坏版本", JSON.stringify({ version: 99, inactive: { s1: new Date().toISOString() } })],
  ["inactive 非对象", JSON.stringify({ version: 1, inactive: [] })],
  ["空串", ""],
]) {
  let threw = false;
  let state = null;
  try {
    state = parseInactiveState(raw);
  } catch {
    threw = true;
  }
  check(`parseInactiveState(${label}) → 空表且不抛`, !threw && state.inactive.size === 0, threw ? "threw" : JSON.stringify([...state.inactive]));
}

{
  const badFile = path.join(tmp, "bad.json");
  fs.writeFileSync(badFile, "{坏");
  let threw = false;
  let state = null;
  try {
    state = readInactiveState(badFile);
  } catch {
    threw = true;
  }
  check("readInactiveState(坏 JSON 文件) → 空表且不抛", !threw && state.inactive.size === 0, threw ? "threw" : "ok");
}
{
  let threw = false;
  let missing = null;
  try {
    missing = readInactiveState(path.join(tmp, "no-such-file.json"));
  } catch {
    threw = true;
  }
  check("readInactiveState(缺文件) → 空表且不抛", !threw && missing.inactive.size === 0);
  let denied = null;
  threw = false;
  try {
    denied = readInactiveState("/x", {
      readFile: () => {
        const err = new Error("denied");
        err.code = "EACCES";
        throw err;
      },
    });
  } catch {
    threw = true;
  }
  check("readInactiveState(读失败 EACCES) → 空表且不抛", !threw && denied.inactive.size === 0);
}

{
  const empty = parseInactiveState("");
  const marked = setInactive(empty, " sess-1 ", true, 1_700_000_000_000);
  check("setInactive 归一化（trim）+ 不改入参", empty.inactive.size === 0 && marked.inactive.get("sess-1") === 1_700_000_000_000, JSON.stringify([...marked.inactive]));
  check("isInactive 同口径：sess-1 / ' sess-1 ' 命中；无关 id false", isInactive(marked, "sess-1") === true && isInactive(marked, " sess-1 ") === true && isInactive(marked, "sess-2") === false);
  const cleared = setInactive(marked, "sess-1", false, 1);
  check("setInactive(false) 幂等删除", cleared.inactive.size === 0 && isInactive(marked, "sess-1") === true, JSON.stringify([...cleared.inactive]));
  const untouched = setInactive(marked, "", true, 1);
  check("空 id 不落账", untouched.inactive.size === 1 && untouched.inactive.has("sess-1"));
}

{
  const dir = path.join(tmp, "store", "nested");
  const file = path.join(dir, INACTIVE_FILE);
  const state = setInactive(parseInactiveState(""), "sess-1", true, 1_700_000_000_000);
  writeInactiveState(file, state);
  const mode = fs.statSync(file).mode & 0o777;
  check("writeInactiveState：目录自动建 + 文件 0600", fs.existsSync(file) && mode === 0o600, `mode=${mode.toString(8)}`);
  check("writeInactiveState：原子写后不留 tmp 文件", fs.readdirSync(dir).join(",") === INACTIVE_FILE, fs.readdirSync(dir).join(","));
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  check("store 形状 {version:1, inactive:{<id>:<ISO8601>}}", raw.version === 1 && raw.inactive["sess-1"] === new Date(1_700_000_000_000).toISOString(), JSON.stringify(raw));
  const back = readInactiveState(file);
  check("store 往返：毫秒还原", back.inactive.size === 1 && back.inactive.get("sess-1") === 1_700_000_000_000, JSON.stringify([...back.inactive]));
}

// ============================================================
// 2. HTTP 路由 + 列表行 + 打开/删除清标记
// ============================================================
class FakeSession {
  constructor({ id, cwd, name = null }) {
    this.id = id;
    this.cwd = cwd;
    this.name = name;
    this.mode = "spawn";
    this.ready = true;
    this.closed = false;
    this.lastActivity = Date.now();
    this.firstUserText = null;
    this.activeTools = new Map();
    this.state = { status: "idle", isStreaming: false, isCompacting: false, model: null, sessionFile: null };
    this.ring = [];
    this.seq = 0;
    this.subscribers = new Set();
    this.stopReason = null;
  }
  async start() {}
  stop(reason = "stop") {
    if (this.closed) return;
    this.closed = true;
    this.stopReason = reason;
    this.emit({ type: "closed", reason });
    this.onClose?.();
  }
  touch() {
    this.lastActivity = Date.now();
  }
  emit(event) {
    const ev = { seq: ++this.seq, ...event };
    this.ring.push(ev);
    for (const sub of this.subscribers) {
      try {
        sub(ev);
      } catch {
        /* 死连接 */
      }
    }
    return ev;
  }
  subscribe(fn, since = 0) {
    for (const ev of this.ring) if (ev.seq > since) fn(ev);
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }
  activeToolEvents() {
    return [];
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
      pid: 5000,
      startedAt: new Date().toISOString(),
      lastActivity: new Date(this.lastActivity).toISOString(),
    };
  }
}

const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }), livenessScanMs: 0 });
const createdSessions = new Map();
hub.registry.createSession = (opts) => {
  const s = new FakeSession({ id: opts.id, cwd: opts.cwd, name: opts.name ?? null });
  createdSessions.set(opts.id, s);
  return s;
};
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };
const api = async (method, p, body) => {
  const res = await fetch(base + p, {
    method,
    headers: { ...auth, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};
const inactiveFile = path.join(process.env.PI_HUB_CONFIG_DIR, INACTIVE_FILE);
const markedIds = () => new Set(readInactiveState(inactiveFile).inactive.keys());

/** 在隔离会话库里造一个磁盘会话夹具（非 live）。 */
function writeFixture(id, text = "fixture") {
  const projDir = path.join(SESSIONS, `--${CWD.replace(/^\//, "").replace(/\//g, "-")}--`);
  fs.mkdirSync(projDir, { recursive: true });
  const ts = new Date().toISOString();
  const lines = [
    { type: "session", id, cwd: CWD, timestamp: ts },
    { type: "message", id: `m-${id}`, parentId: null, timestamp: ts, message: { role: "user", content: [{ type: "text", text }] } },
  ];
  const file = path.join(projDir, `${ts.replace(/[:.]/g, "-")}_${id}.jsonl`);
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return file;
}
const DISK_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";
const DEL_ID = "33333333-3333-4333-8333-333333333333";
const KEEP_ID = "44444444-4444-4444-8444-444444444444";
writeFixture(DISK_ID);
writeFixture(OTHER_ID);
const delFile = writeFixture(DEL_ID);
writeFixture(KEEP_ID);

/** 读 SSE 一小段（断言没发 session_deleted）。 */
async function collectSse(sessionId, ms) {
  const ac = new AbortController();
  const res = await fetch(`${base}/v1/sessions/${encodeURIComponent(sessionId)}/events`, { headers: auth, signal: ac.signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const pumping = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        text += decoder.decode(value, { stream: true });
      }
    } catch {
      /* abort */
    }
  })();
  await new Promise((r) => setTimeout(r, ms));
  ac.abort();
  await pumping;
  return text;
}

try {
  // ---- 鉴权 + 校验 ----
  {
    const anon = await fetch(`${base}/v1/sessions/${DISK_ID}/inactive`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ inactive: true }),
    });
    const anonBody = await anon.json();
    check("未登录 POST → 401 unauthorized", anon.status === 401 && anonBody.error?.code === "unauthorized", `status=${anon.status}`);

    for (const [name, body] of [
      ["inactive 字符串", { inactive: "yes" }],
      ["inactive 缺省", {}],
      ["inactive 数字", { inactive: 1 }],
      ["inactive null", { inactive: null }],
      ["body 顶层数组", []],
    ]) {
      const r = await api("POST", `/v1/sessions/${DISK_ID}/inactive`, body);
      check(`${name} → 400 invalid_inactive`, r.status === 400 && r.body?.error?.code === "invalid_inactive", `${r.status} ${JSON.stringify(r.body)}`);
    }
    check("校验失败不写 store（无副作用）", !fs.existsSync(inactiveFile));

    const unknown = await api("POST", "/v1/sessions/99999999-9999-4999-8999-999999999999/inactive", { inactive: true });
    check("未知会话 → 404 session_not_found", unknown.status === 404 && unknown.body?.error?.code === "session_not_found", `${unknown.status} ${JSON.stringify(unknown.body)}`);
  }

  // ---- inactive:true 停 live 会话（只 stop 不删文件、不发 session_deleted） ----
  {
    const s1 = await hub.registry.open({ id: "live-1", cwd: CWD });
    hub.registry.live.set("observer", new FakeSession({ id: "observer", cwd: CWD }));
    const ssePromise = collectSse("observer", 500).catch(() => "");
    await new Promise((r) => setTimeout(r, 100));
    const r = await api("POST", "/v1/sessions/live-1/inactive", { inactive: true });
    check(
      "POST inactive:true → 200 {ok,id,inactive:true,stopped:1}",
      r.status === 200 && JSON.stringify(r.body) === JSON.stringify({ ok: true, id: "live-1", inactive: true, stopped: 1 }),
      `${r.status} ${JSON.stringify(r.body)}`,
    );
    check("live 进程被 stop（reason=stopped，与 DELETE 不带 delete=1 同一路径）", s1.closed === true && s1.stopReason === "stopped", String(s1.stopReason));
    check("registry 里已移除 live-1（槽位回收）", !hub.registry.live.has("live-1"));
    check("写入持久化标记（文件存在、inactive 含 live-1）", fs.existsSync(inactiveFile) && markedIds().has("live-1"), JSON.stringify([...markedIds()]));

    const sseText = await ssePromise;
    check("不发 session_deleted（只 stop 不算删除）", !sseText.includes("session_deleted"), sseText.slice(0, 200));

    const again = await api("POST", "/v1/sessions/live-1/inactive", { inactive: true });
    check(
      "重复 inactive:true 幂等（stopped=0）",
      again.status === 200 && again.body?.ok === true && again.body?.inactive === true && again.body?.stopped === 0,
      `${again.status} ${JSON.stringify(again.body)}`,
    );
  }

  // ---- inactive:false 删标记（幂等、不 spawn） ----
  {
    const before = hub.registry.live.size;
    const live2 = await hub.registry.open({ id: "live-2", cwd: CWD });
    const beforeCreated = createdSessions.size;
    // 直接写标记模拟「会话还 live 但有标记」的状态（用于验证 live 行 inactive 字段）
    const markedFile = path.join(process.env.PI_HUB_CONFIG_DIR, "live-2-mark.json");
    writeInactiveState(markedFile, setInactive(readInactiveState(inactiveFile), "live-2", true, Date.now()));
    fs.copyFileSync(markedFile, inactiveFile);
    fs.rmSync(markedFile, { force: true });
    const liveList = await api("GET", "/v1/sessions?live=1");
    const liveRow2 = liveList.body.sessions.find((row) => row.id === "live-2");
    check("GET /v1/sessions?live=1 live 行带 inactive 布尔（true）", liveRow2?.inactive === true, JSON.stringify(liveRow2));
    const merged = await api("GET", "/v1/sessions?limit=200");
    const mergedRow2 = merged.body.sessions.find((row) => row.id === "live-2");
    check("GET /v1/sessions live 行带 inactive 布尔（true）", mergedRow2?.inactive === true, JSON.stringify(mergedRow2));

    const r = await api("POST", "/v1/sessions/live-2/inactive", { inactive: false });
    check(
      "POST inactive:false → 200 {ok,id,inactive:false,stopped:0} 且不 spawn/不停会话",
      r.status === 200 &&
        JSON.stringify(r.body) === JSON.stringify({ ok: true, id: "live-2", inactive: false, stopped: 0 }) &&
        !live2.closed &&
        hub.registry.live.size === before + 1 &&
        createdSessions.size === beforeCreated,
      `${r.status} ${JSON.stringify(r.body)}`,
    );
    check("inactive:false 后 store 里标记已删", !markedIds().has("live-2"));
    const again = await api("POST", "/v1/sessions/live-2/inactive", { inactive: false });
    check("重复 inactive:false 幂等 200", again.status === 200 && again.body?.inactive === false);
  }

  // ---- GET /v1/sessions 普通行与 live 行 inactive 字段 ----
  {
    const r = await api("POST", `/v1/sessions/${DISK_ID}/inactive`, { inactive: true });
    check("非 live 已知会话 inactive:true → 200 stopped=0", r.status === 200 && r.body?.inactive === true && r.body?.stopped === 0, `${r.status} ${JSON.stringify(r.body)}`);
    const all = await api("GET", "/v1/sessions?limit=200");
    const rows = all.body.sessions;
    const diskRow = rows.find((x) => x.id === DISK_ID);
    const otherRow = rows.find((x) => x.id === OTHER_ID);
    check("GET /v1/sessions 普通行带 inactive:boolean（缺省 false / 标记 true）", diskRow?.inactive === true && otherRow?.inactive === false && rows.every((x) => typeof x.inactive === "boolean"), JSON.stringify([diskRow?.inactive, otherRow?.inactive]));
    check("普通行不出现 liveness/parked（只有 live 行才带）", !("liveness" in diskRow) && !("parked" in diskRow));
  }

  // ---- POST /v1/sessions 带 id 打开/续会话清标记 ----
  {
    check("前置：DISK_ID 当前已标记", markedIds().has(DISK_ID));
    const r = await api("POST", "/v1/sessions", { id: DISK_ID, cwd: CWD });
    check("POST /v1/sessions 带 id 续会话 → 201", r.status === 201 && r.body?.session?.id === DISK_ID, `${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
    check("显式打开/续会话成功后清标记", !markedIds().has(DISK_ID), JSON.stringify([...markedIds()]));
    const all = await api("GET", "/v1/sessions?limit=200");
    const row = all.body.sessions.find((x) => x.id === DISK_ID);
    check("清标记后 GET 行 inactive=false（still live）", row?.inactive === false && row?.live === true, JSON.stringify({ inactive: row?.inactive, live: row?.live }));
  }

  // ---- DELETE ?delete=1 成功清标记；只 stop 不清 ----
  {
    const marked = await api("POST", `/v1/sessions/${DEL_ID}/inactive`, { inactive: true });
    check("前置：DEL_ID 标记成功", marked.status === 200 && marked.body?.inactive === true && markedIds().has(DEL_ID));
    const del = await api("DELETE", `/v1/sessions/${DEL_ID}?delete=1`);
    check("DELETE ?delete=1 → 200 {deleted:true,file:true}", del.status === 200 && del.body?.deleted === true && del.body?.file === true, JSON.stringify(del.body));
    check("DELETE ?delete=1 成功后清标记", !markedIds().has(DEL_ID), JSON.stringify([...markedIds()]));
    check("DELETE ?delete=1 确实删了会话文件", !fs.existsSync(delFile));

    const markKeep = await api("POST", `/v1/sessions/${KEEP_ID}/inactive`, { inactive: true });
    check("前置：KEEP_ID 标记成功", markKeep.status === 200 && markedIds().has(KEEP_ID));
    const stopOnly = await api("DELETE", `/v1/sessions/${KEEP_ID}`);
    check("DELETE 不带 delete=1 → {stopped:false} 且不清标记", stopOnly.status === 200 && stopOnly.body?.stopped === false && markedIds().has(KEEP_ID), JSON.stringify(stopOnly.body));
  }

  // ---- GET /v1/sessions?live=1 普通 live 行 inactive=false ----
  {
    const liveList = await api("GET", "/v1/sessions?live=1");
    const rows = liveList.body.sessions;
    check("?live=1 每行带 inactive 布尔", rows.length > 0 && rows.every((row) => typeof row.inactive === "boolean"), JSON.stringify(rows.map((r) => [r.id, r.inactive])));
  }
} finally {
  await hub.close?.();
}

// ============================================================
// 3. admin.mjs#planResume 跳过 inactive（reason=inactive）
// ============================================================
{
  const cfgDir = path.join(tmp, "resume-config");
  fs.mkdirSync(cfgDir, { recursive: true });
  const file = path.join(cfgDir, INACTIVE_FILE);
  writeInactiveState(file, setInactive(parseInactiveState(""), "sess-marked", true, Date.now()));
  const rows = [
    { sessionId: "sess-marked", cwd: "/w", sessionFile: "/w/a.jsonl", title: "A" },
    { sessionId: "sess-live", cwd: "/w", sessionFile: "/w/b.jsonl", title: "B" },
    { sessionId: "sess-nofile", cwd: "/w", sessionFile: null, title: "C" },
  ];
  const plan = planResume({ interrupted: rows, enabled: true, configDir: cfgDir });
  check(
    "planResume 跳过已标记会话（skipped reason=inactive，不成为候选）",
    plan.enabled === true &&
      plan.candidates.length === 1 &&
      plan.candidates[0].id === "sess-live" &&
      plan.skipped.some((x) => x.sessionId === "sess-marked" && x.reason === "inactive") &&
      plan.skipped.some((x) => x.sessionId === "sess-nofile" && x.reason === "no_session_file"),
    JSON.stringify(plan),
  );
  check("planResume 只标记 inactive 不影响其它候选", plan.candidates.some((c) => c.id === "sess-marked") === false && plan.candidates.some((c) => c.id === "sess-live"));
  const withoutFile = planResume({ interrupted: rows, enabled: true, configDir: path.join(tmp, "no-such-config") });
  check("阴性控制：没有标记文件时 marked 会话仍是候选", withoutFile.candidates.some((c) => c.id === "sess-marked"), JSON.stringify(withoutFile.candidates.map((c) => c.id)));
  const explicit = planResume({ interrupted: rows, enabled: true, inactiveIds: new Set(["sess-live"]) });
  check("显式 inactiveIds 入参优先", explicit.skipped.some((x) => x.sessionId === "sess-live" && x.reason === "inactive") && explicit.candidates.some((c) => c.id === "sess-marked"));
}

console.log(failures === 0 ? "SESSION-INACTIVE: OK" : `SESSION-INACTIVE: ${failures} FAILURE(S)`);
if (!SELFTEST) {
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failures === 0 ? 0 : 1);
}

// ============================================================
// 阴性控制：把 src/ 副本改成坏实现，同一套断言必须判红
// ============================================================
function replaceOnce(src, find, replace, label) {
  if (src.split(find).length !== 2) throw new Error(`坏样本锚点不唯一/不存在：${label} ← ${JSON.stringify(find)}`);
  return src.replace(find, replace);
}

const MUTANTS = [
  {
    name: "坏 store JSON 当异常抛出",
    expect: "readInactiveState(坏 JSON 文件)",
    file: "session-inactive.mjs",
    apply(src) {
      return replaceOnce(
        src,
        "  let data;\n  try {\n    data = JSON.parse(raw);\n  } catch {\n    return empty;\n  }",
        "  let data;\n  try {\n    data = JSON.parse(raw);\n  } catch (err) {\n    throw err;\n  }",
        "parseInactiveState JSON catch",
      );
    },
  },
  {
    name: "无效 body 被接受（inactive 非布尔不报 400）",
    expect: "inactive 字符串",
    file: "server.mjs",
    apply(src) {
      return replaceOnce(
        src,
        '          if (typeof body.inactive !== "boolean") {\n            throw new HttpError(400, "inactive must be a boolean", "invalid_inactive");\n          }',
        "          if (false) {\n            throw new HttpError(400, \"inactive must be a boolean\", \"invalid_inactive\");\n          }",
        "session inactive body validation",
      );
    },
  },
  {
    name: "普通行改回旧形状（不输出 inactive）",
    expect: "GET /v1/sessions 普通行带 inactive",
    file: "server.mjs",
    apply(src) {
      return replaceOnce(
        src,
        "      inactive: inactiveIds instanceof Set ? inactiveIds.has(entry.id) : false,",
        "      inactive: false,",
        "mergedSessions disk row inactive",
      );
    },
  },
  {
    name: "inactive:true 不停 live 会话（槽位不回收）",
    expect: "POST inactive:true → 200",
    file: "server.mjs",
    apply(src) {
      return replaceOnce(
        src,
        "          if (body.inactive && live) {\n            try {\n              live.stop(\"stopped\");",
        "          if (false && live) {\n            try {\n              live.stop(\"stopped\");",
        "session inactive stop live",
      );
    },
  },
];

const baseDir = fs.mkdtempSync(path.join(REPO, ".tmp-tests-session-inactive-selftest-"));
let mutantFailures = 0;
try {
  for (const [index, mutant] of MUTANTS.entries()) {
    const runDir = path.join(baseDir, `mutant-${index}`);
    const copy = path.join(runDir, "src");
    fs.mkdirSync(copy, { recursive: true });
    fs.copyFileSync(path.join(REPO, "package.json"), path.join(runDir, "package.json"));
    for (const f of fs.readdirSync(SRC_DIR)) {
      if (!f.endsWith(".mjs")) continue;
      let text = fs.readFileSync(path.join(SRC_DIR, f), "utf8");
      if (f === mutant.file) text = mutant.apply(text);
      fs.writeFileSync(path.join(copy, f), text);
    }
    fs.cpSync(path.join(SRC_DIR, "plugin-boundary"), path.join(copy, "plugin-boundary"), { recursive: true });
    const res = spawnSync(process.execPath, [SELF], {
      env: { ...process.env, PI_HUB_SESSION_INACTIVE_SRC: copy },
      encoding: "utf8",
      timeout: 300_000,
    });
    const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
    const red = res.status !== 0;
    const hitExpected = out.includes(mutant.expect);
    const ok = red && hitExpected;
    if (!ok) mutantFailures++;
    console.log(`${ok ? "PASS" : "FAIL"} selftest:${mutant.name}（坏实现必须判红并命中「${mutant.expect}」） rc=${res.status}`);
    if (!ok) console.log(out.split("\n").slice(-12).join("\n"));
  }
} finally {
  try {
    fs.rmSync(baseDir, { recursive: true, force: true });
  } catch {}
}
process.exit(mutantFailures ? 1 : 0);
