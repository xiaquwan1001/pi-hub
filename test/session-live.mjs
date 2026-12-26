#!/usr/bin/env node
/**
 * 活跃工作区细粒度增量（additive SSE：session_live / live_sessions）。
 *
 * 判据（真 HTTP + 真 SSE，不 spawn pi：registry.createSession 换成假会话）：
 *   ① /events 连上后、live 边界之后收到一帧 live_sessions 全量快照（含当前 live 会话）；
 *   ② status 变化 ⇒ 所有已连接 SSE 收到全局 session_live delta（无 id: 行、不占会话 seq），
 *      字段 id/cwd/live/status/lastStatus/isStreaming/isCompacting 齐；重复同状态不重复发；
 *   ③ stop / idle reap / evict ⇒ live:false 帧，cwd 保留，reason 分别是 stop / reap / evict；
 *   ④ 老客户端未知类型忽略：帧无 id: 行、不进会话 seq 环形缓冲（seq 不因它推进）。
 *
 * `--selftest`（阴性控制）：把坏实现写进 src 副本 ——
 *   ① 关掉 delta 广播 ⇒ ② 必红；② 去掉 live_sessions 快照 ⇒ ① 必红。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SELF), "..");
const SELFTEST = process.argv.includes("--selftest");
const SRC_DIR = process.env.PI_HUB_SESSION_LIVE_SRC ? path.resolve(process.env.PI_HUB_SESSION_LIVE_SRC) : path.join(REPO, "src");
delete process.env.PI_SUBAGENT_CHILD;

if (SELFTEST) {
  const base = fs.mkdtempSync(path.join(REPO, ".tmp-tests-session-live-selftest-"));
  const run = (name, mutate) => {
    const copy = path.join(base, name);
    fs.mkdirSync(copy, { recursive: true });
    for (const f of fs.readdirSync(SRC_DIR)) {
      if (!f.endsWith(".mjs")) continue;
      let text = fs.readFileSync(path.join(SRC_DIR, f), "utf8");
      if (f === "server.mjs") text = mutate(text);
      fs.writeFileSync(path.join(copy, f), text);
    }
    fs.cpSync(path.join(SRC_DIR, "plugin-boundary"), path.join(copy, "plugin-boundary"), { recursive: true });
    const res = spawnSync(process.execPath, [SELF], { env: { ...process.env, PI_HUB_SESSION_LIVE_SRC: copy }, encoding: "utf8" });
    const red = res.status !== 0;
    console.log(`${red ? "PASS" : "FAIL"} selftest:${name}（坏实现必须判红） rc=${res.status}`);
    if (!red) {
      console.log(res.stdout.split("\n").slice(-6).join("\n"));
      return 1;
    }
    return 0;
  };
  let bad = 0;
  bad += run("no-delta-broadcast", (t) => t.replace("const onRegistryLiveEvent = (ev) => {", "const onRegistryLiveEvent = (ev) => { if (ev) return;"));
  bad += run("no-snapshot", (t) => t.replace('{ type: "live_sessions", sessions: liveSnapshot() }', '{ type: "__mutated__" }'));
  // dispatch-r13 §1.4：live_sessions / session_live 的只增字段 inactive 缺任一 ⇒ 必红
  bad += run("no-snapshot-inactive", (t) => t.replace("inactive: inactiveIds instanceof Set ? inactiveIds.has(snap.id) : false,", ""));
  bad += run("no-delta-inactive", (t) => t.replace("inactive: readSessionInactiveIds().has(ev.id),", ""));
  try {
    fs.rmSync(base, { recursive: true, force: true });
  } catch {}
  process.exit(bad ? 1 : 0);
}

const TMP_BASE = path.join(REPO, ".tmp-tests");
fs.mkdirSync(TMP_BASE, { recursive: true });
const tmp = fs.mkdtempSync(path.join(TMP_BASE, "session-live-"));
const SESSIONS = path.join(tmp, "sessions");
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
process.env.PI_HUB_WEB = "off";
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
      pid: 4242,
      startedAt: new Date().toISOString(),
      lastActivity: new Date(this.lastActivity).toISOString(),
    };
  }
}

// 假 auto contract：只把 s1 判 parked（独立于真实 pi-auto 状态，测 hub 接线与 fail-open 无关）。
const fakeAuto = {
  status: "ok",
  parked: (input) => input.sessionId === "s1",
};
const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }), autoStatusImpl: fakeAuto });
hub.registry.createSession = (opts) => new FakeSession({ id: opts.id, cwd: opts.cwd, name: opts.name });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };

const s1 = await hub.registry.open({ id: "s1", cwd: "/w/proj" });
const s2 = await hub.registry.open({ id: "s2", cwd: "/w/other" });

/** 读 SSE：保留 raw block 与解析后 event；等帧/排空窗口。 */
async function openSse(sessionId) {
  const ac = new AbortController();
  const res = await fetch(`${base}/v1/sessions/${sessionId}/events`, { headers: auth, signal: ac.signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const queue = [];
  let buf = "";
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
            queue.push({ raw: block, event: JSON.parse(line.slice(6)) });
          } catch {}
        }
      }
    } catch {}
  })();
  const next = async (pred, timeoutMs = 2000) => {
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
  return { next, collect, close };
}

const sse = await openSse("s1");
const live = await sse.next((e) => e.type === "live");
check("SSE 边界帧 live 仍在", Boolean(live));
const snap = await sse.next((e) => e.type === "live_sessions");
check("连上后收到 live_sessions 快照", Boolean(snap));
check("快照不是带 id: 帧（全局帧不占 seq）", Boolean(snap) && !/^id:/m.test(snap.raw), snap?.raw?.slice(0, 80) ?? "");
check(
  "快照含 s1/s2 且字段齐",
  Boolean(snap) && snap.event.sessions.some((r) => r.id === "s1" && r.cwd === "/w/proj" && r.live === true && r.isStreaming === false && r.isCompacting === false && r.parked === true) && snap.event.sessions.some((r) => r.id === "s2" && r.parked === false),
  JSON.stringify(snap?.event?.sessions ?? null).slice(0, 200),
);

// ② status 变化：所有 SSE 收到全局 delta
s1.state.status = "thinking";
s1.state.isStreaming = true;
s1.emit({ type: "status", status: "thinking" });
const delta = await sse.next((e) => e.type === "session_live" && e.id === "s1");
check("status 变化广播 session_live delta", Boolean(delta));
check(
  "delta 字段齐（thinking / lastStatus=running / isStreaming=true；active 干活中 parked=false + liveness=active）",
  delta?.event?.status === "thinking" && delta?.event?.lastStatus === "running" && delta?.event?.isStreaming === true && delta?.event?.cwd === "/w/proj" && delta?.event?.live === true && delta?.event?.parked === false && delta?.event?.liveness === "active",
  JSON.stringify(delta?.event ?? null),
);
check("delta 无 id: 行（不占会话 seq）", Boolean(delta) && !/^id:/m.test(delta.raw));

// 重复同状态：不应再广播
s1.emit({ type: "status", status: "thinking" });
const dup = await sse.collect((e) => e.type === "session_live" && e.id === "s1", 120);
check("同状态重复事件被去重（不再广播）", dup.length === 0, `got=${dup.length}`);

// compacting 字段一并带
s1.state.status = "compacting";
s1.state.isStreaming = false;
s1.state.isCompacting = true;
s1.emit({ type: "status", status: "compacting" });
const comp = await sse.next((e) => e.type === "session_live" && e.id === "s1" && e.status === "compacting");
check("compacting 状态帧带 isCompacting=true", Boolean(comp) && comp.event.isCompacting === true && comp.event.lastStatus === "running");

// settled → idle, lastStatus=done
s1.state.status = "idle";
s1.state.isStreaming = false;
s1.state.isCompacting = false;
s1.emit({ type: "settled", aborted: false, status: "idle" });
const settled = await sse.next((e) => e.type === "session_live" && e.id === "s1" && e.status === "idle");
check("settled → status=idle / lastStatus=done / isStreaming=false", Boolean(settled) && settled.event.lastStatus === "done" && settled.event.isStreaming === false);

// ③ stop/reap/evict reason + cwd 保留
s2.lastActivity = Date.now() - 10 * 60_000;
s2.state.status = "idle";
hub.registry.reap(1000);
const reapFrame = await sse.next((e) => e.type === "session_live" && e.id === "s2" && e.live === false);
check("idle reap 广播 live:false reason=reap 且 cwd 保留", Boolean(reapFrame) && reapFrame.event.reason === "reap" && reapFrame.event.cwd === "/w/other" && reapFrame.event.lastStatus === "done", JSON.stringify(reapFrame?.event ?? null));

const s3 = await hub.registry.open({ id: "s3", cwd: "/w/evict" });
s3.state.status = "idle";
s3.lastActivity = Date.now() - 60 * 60_000;
const evicted = hub.registry.evictIdle(1000);
const evictFrame = await sse.next((e) => e.type === "session_live" && e.id === "s3" && e.live === false);
check("evict 广播 live:false reason=evict 且 cwd 保留", evicted === "s3" && Boolean(evictFrame) && evictFrame.event.reason === "evict" && evictFrame.event.cwd === "/w/evict");

const s4 = await hub.registry.open({ id: "s4", cwd: "/w/stop" });
s4.stop("stopped");
const stopFrame = await sse.next((e) => e.type === "session_live" && e.id === "s4" && e.live === false);
check("stop 广播 live:false reason=stop 且 cwd 保留", Boolean(stopFrame) && stopFrame.event.reason === "stop" && stopFrame.event.cwd === "/w/stop");

// 帧不占会话 seq：s1 的 seq 只由它自己的会话事件推进
const beforeSeq = s1.seq;
s2.lastActivity = Date.now() - 60_000;
await hub.registry.open({ id: "s5", cwd: "/w/seqtest" });
await sse.collect((e) => e.type === "session_live", 100);
check("全局 live 帧不推进当前会话 seq", s1.seq === beforeSeq, `before=${beforeSeq} after=${s1.seq}`);

// parked 字段：/v1/sessions?live=1、/v1/health.parkedLive、live:false 帧归 false
const liveRes = await (await fetch(`${base}/v1/sessions?live=1`, { headers: auth })).json();
const s1LiveRow = (liveRes.sessions ?? []).find((r) => r.id === "s1");
check("/v1/sessions?live=1 live 行带 parked", Boolean(s1LiveRow) && s1LiveRow.parked === true, JSON.stringify(s1LiveRow ?? null).slice(0, 120));
const health = await (await fetch(`${base}/v1/health`, { headers: auth })).json();
check("/v1/health 只增 parkedLive 与 autoStatus", health.parkedLive === 1 && health.autoStatus === "ok", `parkedLive=${health.parkedLive} autoStatus=${health.autoStatus}`);

// dispatch-r13 §1.4：只增字段 —— `live=1` 行带 name（string|null），live_sessions/session_live 行带 inactive（缺省 false）
const s6 = await hub.registry.open({ id: "s6", cwd: "/w/named", name: "Debug 会话" });
const liveRes2 = await (await fetch(`${base}/v1/sessions?live=1`, { headers: auth })).json();
const s6LiveRow = (liveRes2.sessions ?? []).find((r) => r.id === "s6");
check("/v1/sessions?live=1 live 行带 name（可为空）", Boolean(s6LiveRow) && s6LiveRow.name === "Debug 会话", JSON.stringify(s6LiveRow ?? null).slice(0, 160));
const s1LiveRow2 = (liveRes2.sessions ?? []).find((r) => r.id === "s1");
check("/v1/sessions?live=1 live 行 inactive 布尔（缺省 false）", Boolean(s1LiveRow2) && s1LiveRow2.inactive === false, JSON.stringify(s1LiveRow2 ?? null).slice(0, 160));

const sse2 = await openSse("s6");
await sse2.next((e) => e.type === "live");
const snap2 = await sse2.next((e) => e.type === "live_sessions");
const snapRows = snap2?.event?.sessions ?? [];
check(
  "live_sessions 快照每行带 inactive 布尔且 s6=false",
  snapRows.length > 0 && snapRows.every((r) => typeof r.inactive === "boolean") && snapRows.some((r) => r.id === "s6" && r.inactive === false),
  JSON.stringify(snapRows).slice(0, 240),
);

// 标记会话不活跃：先写标记再 stop ⇒ live:false delta 必须带真实 inactive=true
const inactiveRes = await fetch(`${base}/v1/sessions/s6/inactive`, {
  method: "POST",
  headers: { ...auth, "content-type": "application/json" },
  body: JSON.stringify({ inactive: true }),
});
check("POST /v1/sessions/s6/inactive {inactive:true} → 200", inactiveRes.status === 200, `status=${inactiveRes.status}`);
const inactiveFrame = await sse.next((e) => e.type === "session_live" && e.id === "s6" && e.live === false);
check(
  "session_live live:false 帧带 inactive=true 且 reason=stop",
  Boolean(inactiveFrame) && inactiveFrame.event.inactive === true && inactiveFrame.event.reason === "stop",
  JSON.stringify(inactiveFrame?.event ?? null),
);
const liveAfterInactive = await (await fetch(`${base}/v1/sessions?live=1`, { headers: auth })).json();
check("回收槽位后 /v1/sessions?live=1 不再含 s6", !(liveAfterInactive.sessions ?? []).some((r) => r.id === "s6"));
check("s6 已停（registry 不再 live）", !hub.registry.get("s6") && s6.closed === true);
sse2.close();

sse.close();
await hub.close?.();
try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {}
if (failures) {
  console.log(`\nSESSION-LIVE: FAIL (${failures})`);
  process.exit(1);
}
console.log("\nSESSION-LIVE: PASS");
process.exit(0);
