#!/usr/bin/env node
/**
 * Q10 / H-4 只读等待观测字段（additive）：会话行 + `session_live` 帧 + `/v1/admin/status.liveSessions`
 * 增 `waiting:boolean` + `expectWakeCount:number`；`/v1/health` 增 `waitingLive:number`（不改
 * `liveByLiveness` 键集合）。
 *
 * 判据（真 HTTP + 真 SSE，不 spawn pi；auto contract 用假 describeSession 注入）：
 *   ① 会话行（`/v1/sessions?live=1` 与合并列表）、`live_sessions` 快照、`session_live` delta、
 *      `/v1/admin/status.liveSessions` 都带 `waiting` 布尔 + `expectWakeCount` 数字；
 *   ② 数值 = 有效 `expectWake` 条目数（走过期 helper）：混合条目只数有效项；
 *      stale waiting（全逾期 / null-deadline 超 30min）⇒ `waiting:false` / `expectWakeCount:0`，
 *      且与 h1 展示同口径（`parked:false` / `liveness:"inactive"`）；
 *   ③ 输出（行/帧/admin/health）**不含** `ref`/`deadline` 字段名与原文；
 *   ④ `/v1/health.waitingLive` 计数 + `liveByLiveness` 仍仅 `{active,parked,inactive}`；
 *   ⑤ `live:false` 帧归 `waiting:false` / `expectWakeCount:0`。
 *
 * `--selftest`（阴性控制）：改 src 副本里的坏实现再跑本脚本，必须红：
 *   ① 把 `ref`/`deadline` 塞进 `session_live` 帧；② waiting 不走过期 helper（stale 仍 true）；
 *   ③ `liveByLiveness` 多出键（键集合被改）；④ 帧里缺 `waiting`/`expectWakeCount`。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SELF), "..");
const SELFTEST = process.argv.includes("--selftest");
const SRC_DIR = process.env.PI_HUB_OBS_SRC ? path.resolve(process.env.PI_HUB_OBS_SRC) : path.join(REPO, "src");
delete process.env.PI_SUBAGENT_CHILD;

if (SELFTEST) {
  const base = fs.mkdtempSync(path.join(REPO, ".tmp-tests-observability-selftest-"));
  // 副本的父目录也要有 package.json（update-check.mjs 从 src 的上一级读包版本）。
  fs.copyFileSync(path.join(REPO, "package.json"), path.join(base, "package.json"));
  const expectMutated = (name, mutate, needle) => {
    const copy = path.join(base, name);
    fs.mkdirSync(copy, { recursive: true });
    for (const f of fs.readdirSync(SRC_DIR)) {
      if (!f.endsWith(".mjs")) continue;
      let text = fs.readFileSync(path.join(SRC_DIR, f), "utf8");
      if (f === "server.mjs") {
        const next = mutate(text);
        if (next === text) {
          console.log(`FAIL selftest:${name}（变异没有命中 server.mjs，样本失效）`);
          return 1;
        }
        text = next;
      }
      fs.writeFileSync(path.join(copy, f), text);
    }
    fs.cpSync(path.join(SRC_DIR, "plugin-boundary"), path.join(copy, "plugin-boundary"), { recursive: true });
    const res = spawnSync(process.execPath, [SELF], { env: { ...process.env, PI_HUB_OBS_SRC: copy }, encoding: "utf8" });
    const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
    const red = res.status !== 0;
    const hit = typeof needle === "string" ? out.includes(needle) : true;
    console.log(`${red && hit ? "PASS" : "FAIL"} selftest:${name}（坏实现必须判红） rc=${res.status}${needle ? `，命中「${needle}」=${hit}` : ""}`);
    if (!red || !hit) {
      console.log(out.split("\n").slice(-10).join("\n"));
      return 1;
    }
    return 0;
  };
  const DELTA_ANCHOR = "expectWakeCount: waiting.expectWakeCount,\n      // 只增字段（dispatch-r13 §1.4）";
  let bad = 0;
  bad += expectMutated(
    "leak-ref-deadline",
    (t) => {
      if (!t.includes(DELTA_ANCHOR)) return t;
      return t.replace(DELTA_ANCHOR, 'expectWakeCount: waiting.expectWakeCount,\n      ref: "mutation-leak-ref",\n      deadline: "2099-01-01T00:00:00.000Z",\n      // 只增字段（dispatch-r13 §1.4）');
    },
    "不含 ref/deadline 字段名或原文",
  );
  bad += expectMutated(
    "stale-still-waiting",
    (t) => t.replace("const active = detail ? activeExpectWakeOf(detail, now, waitingGraceMsArg) : [];", "const active = detail && Array.isArray(detail.expectWake) ? detail.expectWake : [];"),
    "stale waiting 不得 waiting:true",
  );
  bad += expectMutated(
    "livebyliveness-extra-key",
    (t) => t.replace("const liveByLiveness = { active: 0, parked: 0, inactive: 0 };", "const liveByLiveness = { active: 0, parked: 0, inactive: 0, waiting: 0 };"),
    "liveByLiveness 键集合仍是",
  );
  bad += expectMutated(
    "delta-missing-waiting",
    (t) => {
      if (!t.includes(DELTA_ANCHOR)) return t;
      return t.replace(DELTA_ANCHOR, "// removed waiting fields\n      // 只增字段（dispatch-r13 §1.4）");
    },
    "session_live delta 带 waiting:boolean",
  );
  try {
    fs.rmSync(base, { recursive: true, force: true });
  } catch {}
  process.exit(bad ? 1 : 0);
}

const TMP_BASE = path.join(REPO, ".tmp-tests");
fs.mkdirSync(TMP_BASE, { recursive: true });
const tmp = fs.mkdtempSync(path.join(TMP_BASE, "observability-waiting-"));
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
      pid: 4242,
      startedAt: new Date().toISOString(),
      lastActivity: new Date(this.lastActivity).toISOString(),
    };
  }
}

// 假 auto contract：按 sessionId 返回 contract 形状（含 ref/deadline 原文，验证输出不泄漏）。
const REF_SENTINEL = "secret-ref-sentinel-9f3c";
const FUTURE_DEADLINE = "2099-01-01T00:00:00.000Z";
const PAST_DEADLINE = "2020-01-02T03:04:05.000Z";
const NULL_DEADLINE_SINCE = new Date(Date.now() - 10 * 60_000).toISOString();
const STALE_NULL_SINCE = new Date(Date.now() - 60 * 60_000).toISOString();
const autoState = {
  "s-wait": {
    found: true,
    keepAlive: false,
    pendingTimers: 0,
    pendingBg: 0,
    pendingWork: false,
    waiting: true,
    inactive: false,
    idleDueAt: null,
    nextWakeAt: null,
    expectWake: [
      { source: "mailbox", since: "2020-01-01T00:00:00.000Z", deadline: PAST_DEADLINE, ref: `${REF_SENTINEL}-expired` },
      { source: "taskboard", since: "2020-01-01T00:00:00.000Z", deadline: FUTURE_DEADLINE, ref: `${REF_SENTINEL}-valid` },
    ],
    timerDueAts: [],
    bgDeadlines: [],
    reasons: [],
  },
  "s-stale": {
    found: true,
    keepAlive: false,
    pendingTimers: 0,
    pendingBg: 0,
    pendingWork: false,
    waiting: true, // 坏/过期 waiting：展示与观测都必须按条目算 → false
    inactive: true,
    idleDueAt: null,
    nextWakeAt: null,
    expectWake: [
      { source: "mailbox", since: "2020-01-01T00:00:00.000Z", deadline: PAST_DEADLINE, ref: `${REF_SENTINEL}-stale` },
      { source: "taskboard", since: STALE_NULL_SINCE, deadline: null, ref: `${REF_SENTINEL}-stale-null` },
    ],
    timerDueAts: [],
    bgDeadlines: [],
    reasons: [],
  },
  "s-plain": {
    found: true,
    keepAlive: false,
    pendingTimers: 0,
    pendingBg: 0,
    pendingWork: false,
    waiting: false,
    inactive: true,
    idleDueAt: null,
    nextWakeAt: null,
    expectWake: [],
    timerDueAts: [],
    bgDeadlines: [],
    reasons: [],
  },
  "s-frame": {
    found: true,
    keepAlive: false,
    pendingTimers: 0,
    pendingBg: 0,
    pendingWork: false,
    waiting: true,
    inactive: false,
    idleDueAt: null,
    nextWakeAt: null,
    expectWake: [
      { source: "mailbox", since: NULL_DEADLINE_SINCE, deadline: null, ref: `${REF_SENTINEL}-frame` },
    ],
    timerDueAts: [],
    bgDeadlines: [],
    reasons: [],
  },
};
const fakeAuto = {
  status: "ok",
  describeSession: (input) => autoState[input?.sessionId] ?? autoState["s-plain"],
  // 旧布尔口径给 false，确保展示/观测只走 detail 口径
  parked: () => false,
};
const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }), autoStatusImpl: fakeAuto, livenessScanMs: 0 });
hub.registry.createSession = (opts) => new FakeSession({ id: opts.id, cwd: opts.cwd, name: opts.name });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };

const sWait = await hub.registry.open({ id: "s-wait", cwd: "/w/wait" });
const sStale = await hub.registry.open({ id: "s-stale", cwd: "/w/stale" });
const sPlain = await hub.registry.open({ id: "s-plain", cwd: "/w/plain" });

/** 读 SSE：保留 raw block 与解析后 event。 */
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
  const next = async (pred, timeoutMs = 2500) => {
    const t0 = Date.now();
    for (;;) {
      const idx = queue.findIndex((f) => pred?.(f.event) ?? true);
      if (idx >= 0) return queue.splice(idx, 1)[0];
      if (Date.now() - t0 > timeoutMs) return null;
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const close = () => {
    ac.abort();
    pump.catch(() => {});
  };
  return { next, close };
}

const leaks = (payload, label) => {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload ?? {});
  const hits = [];
  if (/"ref"\s*:/.test(text)) hits.push('"ref" 字段名');
  if (/"deadline"\s*:/.test(text)) hits.push('"deadline" 字段名');
  if (text.includes(REF_SENTINEL)) hits.push("ref 原文");
  if (text.includes(FUTURE_DEADLINE) || text.includes(PAST_DEADLINE)) hits.push("deadline 原文");
  check(`${label} 不含 ref/deadline 字段名或原文`, hits.length === 0, hits.join("、"));
};

// ① SSE 快照（live_sessions）：每行带 waiting/expectWakeCount；stale 不 waiting
const sse = await openSse("s-plain");
const liveFrame = await sse.next((e) => e.type === "live");
check("SSE 边界帧 live 仍在", Boolean(liveFrame));
const snap = await sse.next((e) => e.type === "live_sessions");
const snapRows = snap?.event?.sessions ?? [];
const snapWait = snapRows.find((r) => r.id === "s-wait");
const snapStale = snapRows.find((r) => r.id === "s-stale");
const snapPlain = snapRows.find((r) => r.id === "s-plain");
check(
  "live_sessions 快照每行带 waiting:boolean + expectWakeCount:number",
  snapRows.length >= 3 && snapRows.every((r) => typeof r.waiting === "boolean" && typeof r.expectWakeCount === "number"),
  JSON.stringify(snapRows.map((r) => ({ id: r.id, waiting: r.waiting, expectWakeCount: r.expectWakeCount }))),
);
check(
  "live_sessions：混合条目只数有效项（s-wait waiting=true / expectWakeCount=1）",
  snapWait?.waiting === true && snapWait?.expectWakeCount === 1,
  JSON.stringify(snapWait ?? null),
);
check(
  "live_sessions：stale waiting 不得 waiting:true（s-stale waiting=false / expectWakeCount=0）+ 与展示同口径 parked=false/liveness=inactive",
  snapStale?.waiting === false && snapStale?.expectWakeCount === 0 && snapStale?.parked === false && snapStale?.liveness === "inactive",
  JSON.stringify(snapStale ?? null),
);
check(
  "live_sessions：无 waiting（s-plain waiting=false / expectWakeCount=0）",
  snapPlain?.waiting === false && snapPlain?.expectWakeCount === 0,
  JSON.stringify(snapPlain ?? null),
);
check(
  "live_sessions：s-wait 仍与 h1 展示同口径（parked=true / liveness=parked）",
  snapWait?.parked === true && snapWait?.liveness === "parked",
  JSON.stringify({ parked: snapWait?.parked, liveness: snapWait?.liveness }),
);
leaks(JSON.stringify(snap?.event ?? {}), "live_sessions 快照");

// ② /v1/sessions?live=1 与合并列表的行
const liveRes = await (await fetch(`${base}/v1/sessions?live=1`, { headers: auth })).json();
const liveWait = (liveRes.sessions ?? []).find((r) => r.id === "s-wait");
const liveStale = (liveRes.sessions ?? []).find((r) => r.id === "s-stale");
check(
  "/v1/sessions?live=1 live 行带 waiting:boolean + expectWakeCount:number（s-wait=1 / s-stale=0）",
  liveWait?.waiting === true && liveWait?.expectWakeCount === 1 && liveStale?.waiting === false && liveStale?.expectWakeCount === 0,
  JSON.stringify({ wait: liveWait, stale: liveStale }),
);
leaks(JSON.stringify(liveRes), "/v1/sessions?live=1");

const mergedRes = await (await fetch(`${base}/v1/sessions?limit=50`, { headers: auth })).json();
const mergedWait = (mergedRes.sessions ?? []).find((r) => r.id === "s-wait");
const mergedStale = (mergedRes.sessions ?? []).find((r) => r.id === "s-stale");
check(
  "/v1/sessions 合并列表 live 行带 waiting + expectWakeCount（s-wait=true/1，s-stale=false/0）",
  mergedWait?.waiting === true && mergedWait?.expectWakeCount === 1 && mergedStale?.waiting === false && mergedStale?.expectWakeCount === 0,
  JSON.stringify({ wait: mergedWait, stale: mergedStale }),
);
leaks(JSON.stringify(mergedRes), "/v1/sessions 合并列表");

// ③ session_live delta：新开会话（null-deadline 未超 30min 宽限 ⇒ 有效 1 条）
const sFrame = await hub.registry.open({ id: "s-frame", cwd: "/w/frame" });
const delta = await sse.next((e) => e.type === "session_live" && e.id === "s-frame" && e.live === true);
check(
  "session_live delta 带 waiting:boolean + expectWakeCount:number（null-deadline 宽限内=有效）",
  delta?.event?.waiting === true && delta?.event?.expectWakeCount === 1,
  JSON.stringify(delta?.event ?? null),
);
leaks(delta?.event ?? {}, "session_live delta");

// ④ live:false 帧归 waiting:false / expectWakeCount:0
sFrame.stop("stopped");
const stopFrame = await sse.next((e) => e.type === "session_live" && e.id === "s-frame" && e.live === false);
check(
  "session_live live:false 帧 waiting=false / expectWakeCount=0",
  stopFrame?.event?.waiting === false && stopFrame?.event?.expectWakeCount === 0,
  JSON.stringify(stopFrame?.event ?? null),
);

// ⑤ /v1/health：waitingLive 计数 + liveByLiveness 键集合不变
const healthRes = await (await fetch(`${base}/v1/health`, { headers: auth })).json();
check(
  "/v1/health 只增 waitingLive:number（计 waiting:true 的 live 会话 = 1）",
  typeof healthRes.waitingLive === "number" && healthRes.waitingLive === 1,
  `waitingLive=${healthRes.waitingLive}`,
);
check(
  "/v1/health liveByLiveness 键集合仍是 {active,parked,inactive}（不许加 waiting 等新键）",
  JSON.stringify(Object.keys(healthRes.liveByLiveness ?? {}).sort()) === JSON.stringify(["active", "inactive", "parked"]),
  JSON.stringify(Object.keys(healthRes.liveByLiveness ?? {})),
);
leaks(JSON.stringify(healthRes), "/v1/health");

// ⑥ /v1/admin/status.liveSessions
const adminStatus = await (await fetch(`${base}/v1/admin/status`, { headers: auth })).json();
const adminWait = (adminStatus.liveSessions ?? []).find((r) => r.id === "s-wait");
const adminStale = (adminStatus.liveSessions ?? []).find((r) => r.id === "s-stale");
check(
  "/v1/admin/status.liveSessions 带 waiting:boolean + expectWakeCount:number（s-wait=true/1，s-stale=false/0）",
  adminWait?.waiting === true && adminWait?.expectWakeCount === 1 && adminStale?.waiting === false && adminStale?.expectWakeCount === 0,
  JSON.stringify({ wait: adminWait ?? null, stale: adminStale ?? null }).slice(0, 400),
);
leaks(JSON.stringify(adminStatus.liveSessions ?? []), "/v1/admin/status.liveSessions");

sse.close();
await hub.close?.();
try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {}
if (failures) {
  console.log(`\nOBSERVABILITY-WAITING: FAIL (${failures})`);
  process.exit(1);
}
console.log("\nOBSERVABILITY-WAITING: PASS");
process.exit(0);
