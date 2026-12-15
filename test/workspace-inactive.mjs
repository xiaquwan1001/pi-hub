#!/usr/bin/env node
/**
 * 工作区「不活跃」标记（mobile-ux-r1 契约 A）单测：
 *   1) `src/workspace-inactive.mjs`：坏 JSON/坏版本/缺文件/读失败 → 空表不抛；归一化 `/w/` == `/w`；
 *      0600 原子写（tmp+rename，目录自动建）；
 *   2) `POST /v1/workspaces/inactive` + `GET /v1/workspaces.inactive`：校验 400 invalid_path/invalid_inactive、
 *      鉴权 401；true 停掉该归一化 cwd 的全部 live 会话（与 DELETE stop 同一路径：只 stop 不删文件、
 *      不发 session_deleted），回 `{ok,path,inactive,stopped,failed}`；false 幂等删除；单条 stop 失败计入 failed；
 *   3) `planBootSessions` 判定链 `skip reason=inactive`（在 disabled 之后、existsDir 之前）；
 *   4) `executeBoot` prompt 重试全失败后调 `stopSession(id)`（只停本次刚开的会话）。
 *
 * `--selftest`（阴性控制）：把 `src/` 副本改成坏实现，同一套断言必须判红：
 *   ① 坏 store JSON 当异常抛出；② POST 不写 state；③ prompt 失败后不 stop。
 *
 * 内部参数：`PI_HUB_INACTIVE_SRC=<dir>`（selftest 的 src 副本）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SELF), "..");
const SELFTEST = process.argv.includes("--selftest");
const SRC_DIR = process.env.PI_HUB_INACTIVE_SRC ? path.resolve(process.env.PI_HUB_INACTIVE_SRC) : path.join(REPO, "src");

delete process.env.PI_SUBAGENT_CHILD;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-ws-inactive-"));
const SESSIONS = path.join(tmp, "sessions");
fs.mkdirSync(SESSIONS, { recursive: true });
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
  await import(pathToFileURL(path.join(SRC_DIR, "workspace-inactive.mjs")).href);
const { createHubServer } = await import(pathToFileURL(path.join(SRC_DIR, "server.mjs")).href);
const boot = await import(pathToFileURL(path.join(SRC_DIR, "boot.mjs")).href);

// ============================================================
// 1. 纯函数 + store 读写
// ============================================================
check("常量：INACTIVE_FILE=workspaces-inactive.json / INACTIVE_VERSION=1", INACTIVE_FILE === "workspaces-inactive.json" && INACTIVE_VERSION === 1, `${INACTIVE_FILE}@${INACTIVE_VERSION}`);

for (const [label, raw] of [
  ["坏 JSON", "{坏"],
  ["顶层数组", "[]"],
  ["顶层 null", "null"],
  ["坏版本", JSON.stringify({ version: 99, inactive: { "/w": new Date().toISOString() } })],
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

let readThrew = false;
let badFileState = null;
try {
  const badFile = path.join(tmp, "bad.json");
  fs.writeFileSync(badFile, "{坏");
  badFileState = readInactiveState(badFile);
} catch {
  readThrew = true;
}
check("readInactiveState(坏 JSON 文件) → 空表且不抛", !readThrew && badFileState.inactive.size === 0, readThrew ? "threw" : "ok");

{
  let missing = null;
  let threw = false;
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
  const marked = setInactive(empty, "/w/", true, 1_700_000_000_000);
  check("setInactive 归一化：/w/ 落账成 /w，且不改入参 state", empty.inactive.size === 0 && marked.inactive.get("/w") === 1_700_000_000_000, JSON.stringify([...marked.inactive]));
  check("isInactive 归一化：/w/ 与 /w 同组；无关路径 false", isInactive(marked, "/w") === true && isInactive(marked, "/w/") === true && isInactive(marked, "/w/./") === true && isInactive(marked, "/x") === false);
  const cleared = setInactive(marked, "/w", false, 1);
  check("setInactive(false) 幂等删除（/w/ 也能删掉 /w）", cleared.inactive.size === 0 && isInactive(marked, "/w") === true, JSON.stringify([...cleared.inactive]));
  const untouched = setInactive(marked, "", true, 1);
  check("空路径不落账（无法定位工作区）", untouched.inactive.size === 1 && untouched.inactive.has("/w"));
}

{
  const dir = path.join(tmp, "store", "nested");
  const file = path.join(dir, INACTIVE_FILE);
  const state = setInactive(parseInactiveState(""), "/w/", true, 1_700_000_000_000);
  writeInactiveState(file, state);
  const mode = fs.statSync(file).mode & 0o777;
  check("writeInactiveState：目录自动建 + 文件 0600", fs.existsSync(file) && mode === 0o600, `mode=${mode.toString(8)}`);
  check("writeInactiveState：原子写后不留 tmp 文件", fs.readdirSync(dir).join(",") === INACTIVE_FILE, fs.readdirSync(dir).join(","));
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  check("store 形状 {version:1, inactive:{<norm>:<ISO8601>}}", raw.version === 1 && raw.inactive["/w"] === new Date(1_700_000_000_000).toISOString(), JSON.stringify(raw));
  const back = readInactiveState(file);
  check("store 往返：路径归一化 + 毫秒还原", back.inactive.size === 1 && back.inactive.get("/w") === 1_700_000_000_000, JSON.stringify([...back.inactive]));
}

// ============================================================
// 2. HTTP 路由
// ============================================================
class FakeSession {
  constructor({ id, cwd, name = null, failStop = false }) {
    this.id = id;
    this.cwd = cwd;
    this.name = name;
    this.mode = "spawn";
    this.ready = true;
    this.closed = false;
    this.failStop = failStop;
    this.lastActivity = Date.now();
    this.firstUserText = null;
    this.state = { status: "idle", isStreaming: false, isCompacting: false, model: null, sessionFile: null };
    this.ring = [];
    this.seq = 0;
    this.subscribers = new Set();
    this.stopReason = null;
  }
  async start() {}
  stop(reason = "stop") {
    if (this.failStop) throw new Error("stop boom");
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
      pid: null,
      startedAt: new Date().toISOString(),
      lastActivity: new Date().toISOString(),
    };
  }
}

const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
const createdSessions = new Map();
hub.registry.createSession = (opts) => {
  const s = new FakeSession({ id: opts.id, cwd: opts.cwd, name: opts.name ?? null, failStop: opts.failStop === true });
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

/** 读 SSE 一小段（用于断言没发 session_deleted）。 */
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
    const anon = await fetch(`${base}/v1/workspaces/inactive`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/tmp/x", inactive: true }),
    });
    const anonBody = await anon.json();
    check("未登录 POST → 401 unauthorized", anon.status === 401 && anonBody.error?.code === "unauthorized", `status=${anon.status}`);

    for (const [name, body] of [
      ["path 相对路径", { path: "rel/x", inactive: true }],
      ["path 缺省", { inactive: true }],
      ["path 空串", { path: "", inactive: true }],
      ["path 非字符串", { path: 123, inactive: true }],
    ]) {
      const r = await api("POST", "/v1/workspaces/inactive", body);
      check(`${name} → 400 invalid_path`, r.status === 400 && r.body?.error?.code === "invalid_path", `${r.status} ${JSON.stringify(r.body)}`);
    }
    for (const [name, body] of [
      ["inactive 字符串", { path: "/tmp/x", inactive: "yes" }],
      ["inactive 缺省", { path: "/tmp/x" }],
      ["inactive 数字", { path: "/tmp/x", inactive: 1 }],
    ]) {
      const r = await api("POST", "/v1/workspaces/inactive", body);
      check(`${name} → 400 invalid_inactive`, r.status === 400 && r.body?.error?.code === "invalid_inactive", `${r.status} ${JSON.stringify(r.body)}`);
    }
    check("校验失败不写 store（无副作用）", !fs.existsSync(inactiveFile));
  }

  // ---- 建 live 会话（同一归一化 cwd 两种写法 + 一个无关 cwd） ----
  let liveSeq = 0;
  // 直接放进 registry.live：要保留 `/tmp/ws-inact/` 这种**原始 cwd 写法**（走 POST /v1/sessions 会被
  // path.resolve 削成同一串，就测不到「按 POSIX 归一 cwd 匹配」了）。
  const mkLive = (cwd, name, failStop = false) => {
    const id = `sid-${++liveSeq}`;
    const session = new FakeSession({ id, cwd, name, failStop });
    createdSessions.set(id, session);
    hub.registry.live.set(id, session);
    return id;
  };
  const sidA = mkLive("/tmp/ws-inact", "a");
  const sidB = mkLive("/tmp/ws-inact/", "b");
  const sidOther = mkLive("/tmp/ws-other", "other");

  {
    const r = await api("GET", "/v1/workspaces");
    const ws = r.body.workspaces;
    check("GET /v1/workspaces 每行带 inactive 布尔（缺省 false）",
      r.status === 200 && ws.every((w) => typeof w.inactive === "boolean") && ws.find((w) => w.path === "/tmp/ws-inact")?.inactive === false,
      JSON.stringify(ws));
  }

  // ---- POST true：写标记 + 停掉全部 live 会话 ----
  const ssePromise = collectSse(sidA, 800).catch(() => "");
  await new Promise((r) => setTimeout(r, 150));
  {
    const r = await api("POST", "/v1/workspaces/inactive", { path: "/tmp/ws-inact/", inactive: true });
    check("POST true（/tmp/ws-inact/）→ 200 {ok,path:/tmp/ws-inact,inactive:true,stopped:2,failed:0}",
      r.status === 200 && JSON.stringify(r.body) === JSON.stringify({ ok: true, path: "/tmp/ws-inact", inactive: true, stopped: 2, failed: 0 }),
      `${r.status} ${JSON.stringify(r.body)}`);
    check("POST true 写入 store（归一化 /tmp/ws-inact + markedAt，0600）",
      fs.existsSync(inactiveFile) && readInactiveState(inactiveFile).inactive.has("/tmp/ws-inact")
        && (fs.statSync(inactiveFile).mode & 0o777) === 0o600,
      JSON.stringify(readInactiveState(inactiveFile).inactive));
    check("同归一 cwd 的两条 live 会话都被 stop（reason=stopped，与 DELETE stop 同一路径）",
      createdSessions.get(sidA).closed && createdSessions.get(sidA).stopReason === "stopped"
        && createdSessions.get(sidB).closed && createdSessions.get(sidB).stopReason === "stopped",
      `${createdSessions.get(sidA).stopReason}/${createdSessions.get(sidB).stopReason}`);
    check("无关 cwd 的 live 会话不受影响", !createdSessions.get(sidOther).closed);
  }
  {
    const sseText = await ssePromise;
    check("POST true 不发 session_deleted（只 stop 不算删除）", !sseText.includes("session_deleted"), sseText.slice(0, 200));
    check("POST true 停会话的 SSE closed 帧 reason=stopped", sseText.includes('"type":"closed"') && sseText.includes('"reason":"stopped"'), sseText.slice(0, 300));

    const r = await api("GET", "/v1/workspaces");
    const row = r.body.workspaces.find((w) => w.path === "/tmp/ws-inact");
    check("POST 后 GET /v1/workspaces 行仍在且 inactive=true（服务端不隐藏）", Boolean(row) && row.inactive === true, JSON.stringify(r.body.workspaces));
    check("排序/其它行不受影响：/tmp/ws-other 仍是 inactive=false", r.body.workspaces.find((w) => w.path === "/tmp/ws-other")?.inactive === false);
  }

  // ---- 重复 true 幂等（markedAt 更新、不报错） ----
  {
    const before = readInactiveState(inactiveFile).inactive.get("/tmp/ws-inact");
    await new Promise((r) => setTimeout(r, 5));
    const r = await api("POST", "/v1/workspaces/inactive", { path: "/tmp/ws-inact", inactive: true });
    const after = readInactiveState(inactiveFile).inactive.get("/tmp/ws-inact");
    check("重复标记 true 幂等：200 + markedAt 更新", r.status === 200 && r.body?.ok === true && after >= before, `${before} → ${after}`);
  }

  // ---- POST false：删除标记（幂等），不停会话 ----
  {
    const sidD = mkLive("/tmp/ws-inact", "d");
    const r = await api("POST", "/v1/workspaces/inactive", { path: "/tmp/ws-inact/", inactive: false });
    check("POST false → 200 {ok,path,inactive:false,stopped:0,failed:0} 且不停会话",
      r.status === 200 && JSON.stringify(r.body) === JSON.stringify({ ok: true, path: "/tmp/ws-inact", inactive: false, stopped: 0, failed: 0 })
        && !createdSessions.get(sidD).closed,
      `${r.status} ${JSON.stringify(r.body)}`);
    check("POST false 后 store 里标记已删", !readInactiveState(inactiveFile).inactive.has("/tmp/ws-inact"));
    const again = await api("POST", "/v1/workspaces/inactive", { path: "/tmp/ws-inact", inactive: false });
    check("重复 false 幂等 200", again.status === 200 && again.body?.inactive === false);
    const g = await api("GET", "/v1/workspaces");
    check("POST false 后 GET 行 inactive=false", g.body.workspaces.find((w) => w.path === "/tmp/ws-inact")?.inactive === false);
  }

  // ---- 单条 stop 失败计入 failed，不让整单 500 ----
  {
    const sidOk = mkLive("/tmp/ws-fail", "ok");
    const sidBad = mkLive("/tmp/ws-fail", "bad", true);
    const r = await api("POST", "/v1/workspaces/inactive", { path: "/tmp/ws-fail", inactive: true });
    check("单条 stop 抛错 → 仍 200 {stopped:1,failed:1}",
      r.status === 200 && r.body?.ok === true && r.body?.stopped === 1 && r.body?.failed === 1,
      `${r.status} ${JSON.stringify(r.body)}`);
    check("其余会话仍被停掉（失败不中断后续）", createdSessions.get(sidOk).closed && !createdSessions.get(sidBad).closed);
    // 清理：让坏会话别再挂着
    createdSessions.get(sidBad).failStop = false;
    await api("DELETE", `/v1/sessions/${sidBad}`);
  }
} finally {
  await hub.close?.();
}

// ============================================================
// 3. boot 判定链 skip inactive
// ============================================================
{
  const NOW = new Date("2026-12-15T09:00:00Z").getTime();
  const mk = (over = {}) => ({ name: null, model: null, prompt: null, enabled: true, maxAgeHours: 24, ...over });
  const sessions = [
    mk({ cwd: "/inactive/ws" }),
    mk({ cwd: "/inactive/ws", enabled: false }),
    mk({ cwd: "/inactive/missing" }),
    mk({ cwd: "/active" }),
  ];
  const plan = boot.planBootSessions({
    sessions,
    live: [],
    maxLive: 5,
    nowMs: NOW,
    existsDir: (p) => p !== "/inactive/missing",
    latestActivity: new Map(),
    realpath: (p) => p,
    inactive: new Set(["/inactive/ws/", "/inactive/missing"]),
  });
  check("planBootSessions：inactive 命中 → skip reason=inactive（在 disabled 之后：disabled 优先）",
    JSON.stringify(plan.decisions.map((d) => [d.cwd, d.action, d.reason])) === JSON.stringify([
      ["/inactive/ws", "skip", "inactive"],
      ["/inactive/ws", "skip", "disabled"],
      ["/inactive/missing", "skip", "inactive"],
      ["/active", "open", null],
    ]),
    JSON.stringify(plan.decisions.map((d) => [d.cwd, d.reason])));
  check("inactive 在 existsDir 之前：不存在的目录也报 inactive（不是 missing_dir）", plan.decisions[2].reason === "inactive");
  // 阴性控制：不传 inactive 时同一条目按原判定链走（证明 inactive 这个入参真的在起作用）
  const without = boot.planBootSessions({
    sessions,
    live: [],
    maxLive: 5,
    nowMs: NOW,
    existsDir: (p) => p !== "/inactive/missing",
    latestActivity: new Map(),
    realpath: (p) => p,
  });
  check("阴性控制：不传 inactive 时 /inactive/ws 仍是 open、/inactive/missing 报 missing_dir",
    without.decisions[0].action === "open" && without.decisions[2].reason === "missing_dir",
    without.decisions.map((d) => d.reason).join(","));
  // readInactiveWorkspaces：坏文件 → 空集合
  const bad = path.join(tmp, "boot-bad.json");
  fs.writeFileSync(bad, "{坏");
  check("readInactiveWorkspaces(坏文件) → 空集合（读坏不阻断 boot）", boot.readInactiveWorkspaces(bad).size === 0);
  const good = path.join(tmp, "boot-good.json");
  writeInactiveState(good, setInactive(parseInactiveState(""), "/w/", true, Date.now()));
  check("readInactiveWorkspaces(好文件) → 归一化路径集合", boot.readInactiveWorkspaces(good).has("/w"));
}

// ============================================================
// 4. executeBoot：prompt 重试全失败后 stopSession(id)
// ============================================================
{
  const calls = { opened: [], prompts: [], stops: [], sleeps: [], lines: [] };
  const result = await boot.executeBoot({
    decisions: [{ index: 0, cwd: "/p/fail", realCwd: "/p/fail", name: null, model: null, prompt: "干活", action: "open", reason: null }],
    openSession: async (opts) => {
      calls.opened.push(opts);
      return { id: "sid-fail" };
    },
    promptSession: async (id, text) => {
      calls.prompts.push([id, text]);
      throw Object.assign(new Error("rejected"), { code: "prompt_rejected" });
    },
    stopSession: async (id) => {
      calls.stops.push(id);
    },
    sleep: async (ms) => {
      calls.sleeps.push(ms);
    },
    log: (l) => calls.lines.push(l),
  });
  check("prompt 全失败：只打开 1 个会话 / prompt 初试+3 重试 / 退避 500,1000,2000",
    calls.opened.length === 1 && calls.prompts.length === 4 && JSON.stringify(calls.sleeps) === JSON.stringify([500, 1000, 2000]),
    `open=${calls.opened.length} prompt=${calls.prompts.length} sleep=${JSON.stringify(calls.sleeps)}`);
  check("prompt 全失败：stopSession 被调用且只对本次刚开的 id",
    calls.stops.length === 1 && calls.stops[0] === "sid-fail", JSON.stringify(calls.stops));
  check("prompt 全失败：返回 skip reason=prompt_rejected + openedId + promptFailed",
    result.skipped.length === 1 && result.skipped[0].reason === "prompt_rejected" && result.skipped[0].openedId === "sid-fail" && result.skipped[0].promptFailed === true,
    JSON.stringify(result.skipped[0]));
  check("prompt 全失败：openSession 收到 prompt 原文（供 CLI 条件化 boot 位）",
    calls.opened[0].prompt === "干活", JSON.stringify(calls.opened[0]));
}

console.log(failures === 0 ? "WORKSPACE-INACTIVE: OK" : `WORKSPACE-INACTIVE: ${failures} FAILURE(S)`);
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
    name: "坏 store JSON 当异常（parseInactiveState 不让坏 JSON 降级空表）",
    expect: "parseInactiveState(坏 JSON)",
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
    name: "POST /v1/workspaces/inactive 不写 state",
    expect: "POST true 写入 store",
    apply(src) {
      return replaceOnce(
        src,
        "        writeInactiveState(inactiveStateFile, nextState);\n",
        "",
        "POST route writeInactiveState",
      );
    },
  },
  {
    name: "prompt 失败后不 stop（刚开的会话留着占 live 位）",
    expect: "stopSession 被调用",
    apply(src) {
      return replaceOnce(
        src,
        "        try {\n          await stopSession(id);\n        } catch (err) {\n          log(`BOOT warn stop_failed id=${id} err=${err?.message ?? err}`);\n        }",
        "        try {\n          /* mutant */\n        } catch (err) {\n          log(`BOOT warn stop_failed id=${id} err=${err?.message ?? err}`);\n        }",
        "executeBoot stopSession call",
      );
    },
  },
];

function runSelf(src) {
  const env = { ...process.env, PI_HUB_INACTIVE_SRC: src };
  const r = spawnSync(process.execPath, [SELF], { encoding: "utf8", env, timeout: 300_000 });
  return { status: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

let bad = 0;
const realSrc = path.join(REPO, "src");
// 副本必须落在仓内（不在 os.tmpdir）：server.mjs 会 import 仓根的 node_modules（pi-mailbox/contract 等），
// 在 /tmp 下解析不到会直接 import 失败（rc=1 但不是断言红，阴性控制会变成假红）。
const mutantBase = path.join(REPO, ".tmp-tests");
fs.mkdirSync(mutantBase, { recursive: true });
for (const [index, mutant] of MUTANTS.entries()) {
  const dir = fs.mkdtempSync(path.join(mutantBase, `ws-inactive-mutant-${index}-`));
  try {
    const copySrc = path.join(dir, "src");
    fs.cpSync(realSrc, copySrc, { recursive: true });
    fs.copyFileSync(path.join(REPO, "package.json"), path.join(dir, "package.json"));
    const file = path.join(copySrc, mutant.expect.startsWith("parseInactiveState") ? "workspace-inactive.mjs" : mutant.expect.startsWith("POST true") ? "server.mjs" : "boot.mjs");
    let mutated;
    try {
      mutated = mutant.apply(fs.readFileSync(file, "utf8"));
    } catch (err) {
      console.error(`[selftest] FAIL ${mutant.name}：${err.message}`);
      bad++;
      continue;
    }
    fs.writeFileSync(file, mutated);
    const run = runSelf(copySrc);
    const failed = run.out.split("\n").filter((line) => line.startsWith("FAIL "));
    if (run.status !== 0 && run.out.includes(mutant.expect)) {
      console.log(`[selftest] OK ${mutant.name} → 红（${failed.length} 条失败，含「${mutant.expect}」）`);
    } else {
      console.error(`[selftest] FAIL ${mutant.name} → 未判红（rc=${run.status}）`);
      for (const line of failed) console.error(`       ${line}`);
      console.error(`       tail: ${run.out.slice(-400).replace(/\n/g, " / ")}`);
      bad++;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
fs.rmSync(tmp, { recursive: true, force: true });
if (bad) process.exit(1);
console.log(`[selftest] OK ${MUTANTS.length} 类坏实现全部必红`);
process.exit(0);
