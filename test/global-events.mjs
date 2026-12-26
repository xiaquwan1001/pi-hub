#!/usr/bin/env node
/**
 * 全局 SSE 端点 `GET /v1/events`（dispatch-r13 lane S-LIVE，U4 根因修复）。
 *
 * 为什么要有：U4 根因是 `session_live` / `live_sessions` / `session_added` / `session_deleted`
 * 只广播给 `newSessionClients`（只在某条 `/v1/sessions/:id/events` SSE 建立时才填充）；
 * 客户端没有当前会话或只读打开历史会话时不连会话 SSE ⇒ 全局帧永远收不到。
 * `GET /v1/events` 是不依附任何会话的全局流：连接即发 `live` 边界 + `live_sessions` 快照，
 * 之后只推全局帧，与服务端 per-session SSE 的旧客户端兼容并行广播。
 *
 * 判据（真 HTTP + 真 SSE；`PI_HUB_NO_AUTH=1`；临时 `PI_HUB_CONFIG_DIR`；随机端口；不 spawn pi）：
 *   ① 没有任何全局/会话 SSE 订阅时触发 live 变化：broadcast 不报错；
 *   ② 只连 `GET /v1/events`（**不连任何会话 SSE**）：先收 `live` 边界帧（无 id: / 无 since）
 *      再收 `live_sessions` 全量快照（行含 inactive 布尔 + liveness）；
 *   ③ 随后触发 registry status running ⇒ 收到 `session_live` delta（id/cwd/live/status/lastStatus/
 *      liveness=active/inactive），且在快照之后到达、无 `id:` 行；
 *   ④ 全局流也收 `session_added`（POST /v1/sessions）与 `session_deleted`（DELETE ?delete=1）；
 *   ⑤ per-session SSE 仍兼容：`live` 边界 + `live_sessions` 快照仍在，会话自身事件仍带 `id: <seq>`
 *      且不串到全局流（replay/seq 口径不被全局流破坏）；status 变化同时广播到两个集合。
 *
 * `--selftest`（阴性控制，规则 30）：把坏实现写进 `src/` 副本，同一套断言必须判红 ——
 *   ① 广播集合改回只发 `newSessionClients`；② 去掉全局快照的 `live_sessions` 帧；
 *   ③ 全局连接不登记进 `globalEventClients`。
 *
 * 用法：`env -u PI_SUBAGENT_CHILD node test/global-events.mjs [--selftest]`
 * 内部参数：`PI_HUB_GLOBAL_EVENTS_SRC=<dir>`（selftest 的 src 副本）。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SELF), "..");
const SELFTEST = process.argv.includes("--selftest");
const SRC_DIR = process.env.PI_HUB_GLOBAL_EVENTS_SRC ? path.resolve(process.env.PI_HUB_GLOBAL_EVENTS_SRC) : path.join(REPO, "src");
delete process.env.PI_SUBAGENT_CHILD;

if (SELFTEST) {
  const base = fs.mkdtempSync(path.join(REPO, ".tmp-tests-global-events-selftest-"));
  const run = (name, mutate) => {
    const copy = path.join(base, name);
    fs.mkdirSync(copy, { recursive: true });
    let applied = true;
    for (const f of fs.readdirSync(SRC_DIR)) {
      if (!f.endsWith(".mjs")) continue;
      const orig = fs.readFileSync(path.join(SRC_DIR, f), "utf8");
      let text = orig;
      if (f === "server.mjs") {
        text = mutate(orig);
        if (text === orig) applied = false;
      }
      fs.writeFileSync(path.join(copy, f), text);
    }
    fs.cpSync(path.join(SRC_DIR, "plugin-boundary"), path.join(copy, "plugin-boundary"), { recursive: true });
    if (!applied) {
      console.log(`FAIL selftest:${name}（坏实现改动没命中，锚点失效）`);
      return 1;
    }
    const res = spawnSync(process.execPath, [SELF], {
      env: { ...process.env, PI_HUB_GLOBAL_EVENTS_SRC: copy, PI_HUB_NO_AUTH: "1" },
      encoding: "utf8",
    });
    const red = res.status !== 0;
    console.log(`${red ? "PASS" : "FAIL"} selftest:${name}（坏实现必须判红） rc=${res.status}`);
    if (!red) {
      console.log(res.stdout.split("\n").filter((l) => l.startsWith("FAIL")).slice(0, 4).join("\n"));
      return 1;
    }
    return 0;
  };
  let bad = 0;
  // ① 改回只发给 per-session SSE 的 newSessionClients（U4 原缺陷）⇒ 全局流收不到 delta / added / deleted
  bad += run("only-session-clients", (t) => t.replace("[...newSessionClients, ...globalEventClients]", "newSessionClients"));
  // ② 全局流连接时不再发 live_sessions 快照
  bad += run("no-global-snapshot", (t) =>
    t.replace(
      '    const snapFrame = `data: ${JSON.stringify({ type: "live_sessions", sessions: snapRows })}\\n\\n`;',
      '    const snapFrame = `data: ${JSON.stringify({ type: "__mutated__" })}\\n\\n`;',
    ),
  );
  // ③ 全局流连接不登记进 globalEventClients（只写了首帧快照，之后收不到任何增量）
  bad += run("no-global-register", (t) => t.replace("  globalClients.add(write);\n", "  /* mutated: no global register */\n"));
  // ④ 全局 live 边界帧不带 sessionsDigest 轻量游标（E4）⇒ 必须判红
  bad += run("no-sessions-digest", (t) =>
    t.replace(
      "...(digest ? { sessionsDigest: digest } : {})",
      "",
    ),
  );
  try {
    fs.rmSync(base, { recursive: true, force: true });
  } catch {}
  process.exit(bad ? 1 : 0);
}

const TMP_BASE = path.join(REPO, ".tmp-tests");
fs.mkdirSync(TMP_BASE, { recursive: true });
const tmp = fs.mkdtempSync(path.join(TMP_BASE, "global-events-"));
const SESSIONS = path.join(tmp, "sessions");
const CWD = path.join(tmp, "proj");
fs.mkdirSync(CWD, { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
process.env.PI_HUB_WEB = "off";
process.env.PI_HUB_NO_AUTH = "1";
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;
for (const k of ["PI_HUB_CONFIG_DIR", "PI_HUB_UPLOAD_DIR", SESSIONS]) fs.mkdirSync(k, { recursive: true });

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const { createHubServer } = await import(pathToFileURL(path.join(SRC_DIR, "server.mjs")).href);

class FakeSession {
  constructor({ id, cwd, name }) {
    this.id = id;
    this.cwd = cwd;
    this.name = name ?? null;
    this.mode = "spawn";
    this.ready = true;
    this.closed = false;
    this.lastActivity = Date.now();
    this.firstUserText = null;
    this.state = { status: "idle", isStreaming: false, isCompacting: false, model: null, sessionFile: null };
    this.ring = [];
    this.seq = 0;
    this.subscribers = new Set();
  }
  async start() {
    this.emit({ type: "ready", session: this.snapshot() });
  }
  stop(reason = "stop") {
    if (this.closed) return;
    this.closed = true;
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
      } catch {}
    }
    return ev;
  }
  subscribe(fn, since = 0) {
    for (const ev of this.ring) if (ev.seq > since) fn(ev);
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }
  replayWindow() {
    return { oldestSeq: this.ring.length ? this.ring[0].seq : this.seq + 1, latestSeq: this.seq, epoch: "test-epoch" };
  }
  activeToolEvents() {
    return [];
  }
  snapshot() {
    return {
      id: this.id,
      cwd: this.cwd,
      name: this.name,
      firstUserText: null,
      model: null,
      status: this.state.status,
      ready: this.ready,
      isStreaming: this.state.isStreaming,
      isCompacting: this.state.isCompacting,
      sessionFile: null,
      pid: null,
      startedAt: new Date().toISOString(),
      lastActivity: new Date(this.lastActivity).toISOString(),
    };
  }
}

// 假 auto contract：恒不 parked（idle ⇒ liveness=inactive；跑起来 ⇒ active），不依赖本机 pi-auto 文件。
const fakeAuto = {
  status: "ok",
  parked: () => false,
};
const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }), autoStatusImpl: fakeAuto, livenessScanMs: 0 });
hub.registry.createSession = (opts) => new FakeSession({ id: opts.id, cwd: opts.cwd, name: opts.name });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;

/** 读 SSE：保留 raw block、解析后 event 与到达序号（order 用来断言帧顺序）。 */
async function openSse(pathname) {
  const ac = new AbortController();
  const res = await fetch(`${base}${pathname}`, { signal: ac.signal });
  const status = res.status;
  const contentType = res.headers.get("content-type") ?? "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const queue = [];
  let buf = "";
  let order = 0;
  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const line = block.split("\n").find((l) => l.startsWith("data: "));
          if (!line) continue;
          try {
            queue.push({ raw: block, event: JSON.parse(line.slice(6)), order: order++ });
          } catch {}
        }
      }
    } catch {}
  })();
  const next = async (pred, timeoutMs = 2500) => {
    const t0 = Date.now();
    for (;;) {
      const idx = queue.findIndex((f) => pred?.(f.event) ?? true);
      if (idx >= 0) return queue.splice(idx, 1)[0];
      if (Date.now() - t0 > timeoutMs) return null;
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const collect = async (pred, ms = 120) => {
    await new Promise((r) => setTimeout(r, ms));
    const out = queue.filter((f) => pred(f.event));
    for (const f of out) queue.splice(queue.indexOf(f), 1);
    return out;
  };
  const close = () => {
    ac.abort();
    pump.catch(() => {});
  };
  return { status, contentType, next, collect, close };
}

// ① 无任何 SSE 订阅时触发 live 变化（含 open / status / stop）：broadcast 必须不报错
let noSubError = null;
try {
  const s0 = await hub.registry.open({ id: "s0", cwd: "/w/zero" });
  s0.state.status = "running";
  s0.state.isStreaming = true;
  s0.emit({ type: "status", status: "running" });
  s0.stop("stop");
} catch (err) {
  noSubError = err;
}
check("无任何全局/会话 SSE 订阅时 broadcast 不报错", noSubError === null, String(noSubError?.stack ?? noSubError ?? ""));

// ② 只连全局 GET /v1/events（不连任何会话 SSE）
const s1 = await hub.registry.open({ id: "s1", cwd: "/w/proj" });
const g = await openSse("/v1/events");
check("GET /v1/events → 200 text/event-stream", g.status === 200 && g.contentType.includes("text/event-stream"), `status=${g.status} ct=${g.contentType}`);

const live = await g.next((e) => e.type === "live");
check("全局流连上先收到 live 边界帧（epoch=null、无 since）", Boolean(live) && live.event.epoch === null && live.event.since === undefined, JSON.stringify(live?.event ?? null));
check("边界帧无 id: 行（无 replay/seq）", Boolean(live) && !/^id:/m.test(live.raw));

const snap = await g.next((e) => e.type === "live_sessions");
check("边界之后收到 live_sessions 全量快照", Boolean(snap) && Boolean(live) && snap.order > live.order);
check("live_sessions 快照无 id: 行（不占 seq）", Boolean(snap) && !/^id:/m.test(snap.raw));
const snapRows = snap?.event?.sessions ?? [];
const { sessionsDigest } = await import(pathToFileURL(path.join(SRC_DIR, "global-cursor.mjs")).href);
check(
  "全局 live 边界帧带 sessionsDigest 轻量游标且等于紧随快照的摘要（E4）",
  typeof live?.event?.sessionsDigest === "string" && live.event.sessionsDigest.length >= 16 && live.event.sessionsDigest === sessionsDigest(snapRows),
  JSON.stringify({ live: live?.event?.sessionsDigest ?? null, want: sessionsDigest(snapRows) }),
);
const s1Row = snapRows.find((r) => r.id === "s1");
check(
  "快照含 s1 且行带 inactive 布尔 + liveness",
  Boolean(s1Row) && s1Row.cwd === "/w/proj" && s1Row.live === true && typeof s1Row.inactive === "boolean" && ["active", "parked", "inactive"].includes(s1Row.liveness),
  JSON.stringify(s1Row ?? null),
);
// 复核 P2-3：SSE 快照行形状必须与契约 events.fields 一致（不静默吐出未声明字段；SessionView 权威字段只进 /v1/sessions 与 admin/status）。
check(
  "live_sessions 快照行不含契约未声明字段（presence/owner/revivable/handedOffTo）",
  Boolean(s1Row) && !("presence" in s1Row) && !("owner" in s1Row) && !("revivable" in s1Row) && !("handedOffTo" in s1Row) && !("work" in s1Row),
  JSON.stringify(s1Row ?? null),
);

// ③ 触发 registry status running：只连全局流也必须收到 session_live delta
s1.state.status = "running";
s1.state.isStreaming = true;
s1.emit({ type: "status", status: "running" });
const delta = await g.next((e) => e.type === "session_live" && e.id === "s1");
check("只连全局 /v1/events 就收到 session_live delta（无当前会话 SSE）", Boolean(delta));
check(
  "delta 字段齐（running / lastStatus=running / liveness=active / inactive 布尔）",
  delta?.event?.status === "running" && delta?.event?.lastStatus === "running" && delta?.event?.isStreaming === true && delta?.event?.live === true && delta?.event?.liveness === "active" && delta?.event?.inactive === false,
  JSON.stringify(delta?.event ?? null),
);
check("delta 在快照之后到达（先快照后增量）", Boolean(delta) && Boolean(snap) && delta.order > snap.order);
check("delta 无 id: 行（不占会话 seq）", Boolean(delta) && !/^id:/m.test(delta.raw));

// ④ 全局流也收 session_added / session_deleted
const createRes = await fetch(`${base}/v1/sessions`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ cwd: CWD }),
});
const created = await createRes.json().catch(() => null);
check("POST /v1/sessions → 201", createRes.status === 201 && Boolean(created?.session?.id), `status=${createRes.status}`);
const added = await g.next((e) => e.type === "session_added");
check("全局流收到 session_added（新会话）", Boolean(added) && added.event.session?.id === created?.session?.id && !/^id:/m.test(added.raw), JSON.stringify(added?.event?.session?.id ?? null));

const delRes = await fetch(`${base}/v1/sessions/${encodeURIComponent(created?.session?.id ?? "missing")}?delete=1`, { method: "DELETE" });
const delBody = await delRes.json().catch(() => null);
check("DELETE /v1/sessions/:id?delete=1 → 200 deleted", delRes.status === 200 && delBody?.deleted === true, `status=${delRes.status}`);
const deleted = await g.next((e) => e.type === "session_deleted" && e.id === created?.session?.id);
check("全局流收到 session_deleted（真删除）", Boolean(deleted) && deleted.event.reason === "delete" && !/^id:/m.test(deleted.raw), JSON.stringify(deleted?.event ?? null));

// ⑤ per-session SSE 仍兼容 + 会话事件不串到全局流
const per = await openSse("/v1/sessions/s1/events");
const pLive = await per.next((e) => e.type === "live");
check("per-session SSE 仍有 live 边界帧（兼容）", Boolean(pLive) && typeof pLive.event.since === "number");
const pSnap = await per.next((e) => e.type === "live_sessions");
check("per-session SSE 仍有 live_sessions 快照（兼容）", Boolean(pSnap) && Array.isArray(pSnap.event.sessions));

const beforeSeq = s1.seq;
s1.emit({ type: "user_message", text: "只在会话 SSE" });
const pEv = await per.next((e) => e.type === "user_message");
check(
  "会话 SSE 仍带 id: <seq>（replay/seq 口径不被全局流破坏）",
  Boolean(pEv) && pEv.raw.startsWith(`id: ${beforeSeq + 1}`) && pEv.event.seq === beforeSeq + 1,
  pEv?.raw?.slice(0, 80) ?? "",
);
const leaked = await g.collect((e) => e.type === "user_message", 120);
check("会话自身事件不串到全局流（全局流只收全局帧）", leaked.length === 0, `got=${leaked.length}`);

s1.state.status = "thinking";
s1.state.isStreaming = true;
s1.emit({ type: "status", status: "thinking" });
const gDelta2 = await g.next((e) => e.type === "session_live" && e.id === "s1" && e.status === "thinking");
const pDelta2 = await per.next((e) => e.type === "session_live" && e.id === "s1" && e.status === "thinking");
check("status 变化同时广播到全局流与 per-session SSE（旧客户端兼容）", Boolean(gDelta2) && Boolean(pDelta2));

per.close();
g.close();
await hub.close?.();
try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {}
if (failures) {
  console.log(`\nGLOBAL-EVENTS: FAIL (${failures})`);
  process.exit(1);
}
console.log("\nGLOBAL-EVENTS: PASS");
process.exit(0);
