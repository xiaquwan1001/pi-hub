#!/usr/bin/env node
/**
 * 判活回收（新口径：活跃不杀 / 正文汇报完成即释放）× handoff 联动。
 *
 * 覆盖：
 *   ① 配置：IDLE_MS（兜底空闲回收，env 可注入）与 EVICT_IDLE_MS；插件侧阈值常量已移除；
 *   ② registry：active（running/thinking/compacting/流式/压缩/activeTools/activeToolEvents）
 *      永不按 idle 回收/淘汰（含 lastActivity 极旧）；idle 可回收；lease touch 续活；显式 stop 照常；
 *   ③ 周期 reaper：没有 settled 的空闲会话按 IDLE_MS 自动回收并广播 session_live live:false
 *      reason=reap；active 即便超阈值也不被周期器杀（无 stale active 强制停止）；
 *   ④ settled（本轮最终正文汇报完成）立即释放（同一 stop("idle") 通道，不等 IDLE_MS）；
 *   ⑤ handoff 联动：handedOffTo 旧会话非 active 强制 liveness=inactive；relation=spawn 不写
 *      handedOffTo；stopOld:true 在 kickoff 后真正 stop 旧 live 并移出 live。
 *
 * `--selftest`（阴性控制）：active 忽略 / settled 不释放 / handoff 不 stop / 周期器不跑 ⇒ 必红。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SELF), "..");
const SELFTEST = process.argv.includes("--selftest");
const SRC_DIR = process.env.PI_HUB_LIVENESS_RECLAIM_SRC ? path.resolve(process.env.PI_HUB_LIVENESS_RECLAIM_SRC) : path.join(REPO, "src");
delete process.env.PI_SUBAGENT_CHILD;

function replaceOnce(src, find, replace, label) {
  if (src.split(find).length !== 2) throw new Error(`坏样本锚点不唯一/不存在：${label} ← ${JSON.stringify(find)}`);
  return src.replace(find, replace);
}

if (SELFTEST) {
  const base = fs.mkdtempSync(path.join(REPO, ".tmp-tests-liveness-reclaim-selftest-"));
  const MUTANTS = [
    {
      name: "active-reaped",
      expect: "active 永不回收",
      file: "registry.mjs",
      apply: (t) =>
        replaceOnce(
          t,
          `  #isEvictableIdle(session) {
    const st = session.state ?? session;
    if (workingStateOf(session) || workingStateOf(st)) return false;
    if (typeof session.snapshot === "function" && workingStateOf(session.snapshot())) return false;
    return true;
  }`,
          `  #isEvictableIdle() {
    return true; /* mutated */
  }`,
          "registry active guard",
        ),
    },
    {
      name: "settled-not-released",
      expect: "settled 释放",
      file: "registry.mjs",
      apply: (t) => replaceOnce(t, `      if (ev?.type === "settled") this.#releaseOnSettled(session);`, `      /* mutated: settled release disabled */`, "registry settled release"),
    },
    {
      name: "handoff-not-stop",
      expect: "handoff stopOld",
      file: "handoff.mjs",
      apply: (t) => replaceOnce(t, '      live.stop("stopped");\n      return true;', "      return aborted; /* mutated */", "handoff stopOldSession stop"),
    },
    {
      name: "reaper-not-running",
      expect: "周期 reaper",
      file: "server.mjs",
      apply: (t) => replaceOnce(t, "      registry.reap(idleMs);", "      /* mutated: reaper disabled */", "server periodic reaper"),
    },
  ];
  let bad = 0;
  try {
    for (const [index, mutant] of MUTANTS.entries()) {
      const runDir = path.join(base, `mutant-${index}`);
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
        env: { ...process.env, PI_HUB_LIVENESS_RECLAIM_SRC: copy },
        encoding: "utf8",
        timeout: 300_000,
      });
      const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
      const red = res.status !== 0 && out.includes(mutant.expect);
      if (!red) bad++;
      console.log(`${red ? "PASS" : "FAIL"} selftest:${mutant.name}（坏实现必须判红并命中「${mutant.expect}」） rc=${res.status}`);
      if (!red) console.log(out.split("\n").slice(-12).join("\n"));
    }
  } finally {
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch {}
  }
  process.exit(bad ? 1 : 0);
}

import "./_isolate.mjs";
const tmp = fs.mkdtempSync(path.join(REPO, ".tmp-tests-liveness-reclaim-"));
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = path.join(tmp, "sessions");
process.env.PI_HUB_WEB = "off";
process.env.PI_HUB_MAX_LIVE = "8";
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;
for (const d of [process.env.PI_HUB_CONFIG_DIR, process.env.PI_HUB_UPLOAD_DIR, process.env.PI_CODING_AGENT_SESSION_DIR]) fs.mkdirSync(d, { recursive: true });

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const config = await import(pathToFileURL(path.join(SRC_DIR, "config.mjs")).href);
const { Registry } = await import(pathToFileURL(path.join(SRC_DIR, "registry.mjs")).href);
const { createHubServer } = await import(pathToFileURL(path.join(SRC_DIR, "server.mjs")).href);
const { resetHandoffLineage } = await import(pathToFileURL(path.join(SRC_DIR, "handoff-lineage.mjs")).href);
const { writeSessionFixture } = await import("./_isolate.mjs");
resetHandoffLineage();

// ---------- ① 配置：兜底空闲阈值 env 可注入；插件侧阈值常量已移除 ----------
{
  check(
    "config：IDLE_MS=10min / EVICT_IDLE_MS=30s；插件侧阈值常量已清理",
    config.IDLE_MS === 10 * 60 * 1000 &&
      config.EVICT_IDLE_MS === 30000 &&
      config.OFF_IDLE_MS === undefined &&
      config.PARKED_GRACE_MS === undefined &&
      config.WAITING_GRACE_MS === undefined &&
      config.STALE_ACTIVE_MS === undefined,
    JSON.stringify({ idle: config.IDLE_MS, evict: config.EVICT_IDLE_MS }),
  );
  const probe = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `const c = await import(${JSON.stringify(pathToFileURL(path.join(SRC_DIR, "config.mjs")).href)}); console.log(JSON.stringify({idle:c.IDLE_MS}));`],
    { env: { ...process.env, PI_HUB_IDLE_MS: "1234" }, encoding: "utf8", timeout: 30_000 },
  );
  check("env 覆盖兜底空闲阈值：PI_HUB_IDLE_MS=1234", probe.status === 0 && JSON.parse(probe.stdout.trim()).idle === 1234, probe.stdout.trim() || probe.stderr.trim());
}

// ---------- ② registry 回收判据（可注入阈值） ----------
const IDLE_MS = 10 * 60_000;

function makeStub({ id, pid = 8100, cwd = "/w", idleMsAgo = 0, status = "idle", isStreaming = false, isCompacting = false, activeTools = null, activeToolEvents = null } = {}) {
  return {
    id,
    pid,
    cwd,
    state: { status, isStreaming, isCompacting },
    activeTools: activeTools ?? new Map(),
    activeToolEvents: activeToolEvents ?? undefined,
    lastActivity: Date.now() - idleMsAgo,
    closed: false,
    stops: [],
    touch() {
      this.lastActivity = Date.now();
    },
    snapshot() {
      return { id: this.id, pid: this.pid, cwd: this.cwd, status: this.state.status, isStreaming: this.state.isStreaming, isCompacting: this.state.isCompacting };
    },
    stop(reason = "stop") {
      this.stops.push(reason);
      this.closed = true;
      this.onClose?.();
    },
  };
}
function makeRegistry(opts = {}) {
  const registry = new Registry({ log: () => {}, ...opts });
  const add = (stub) => {
    registry.live.set(stub.id, stub);
    stub.onClose = () => registry.live.delete(stub.id);
    return stub;
  };
  return { registry, add };
}

// active 永不回收（即便 lastActivity 极旧），idle 可回收
{
  const { registry, add } = makeRegistry();
  const actives = [
    add(makeStub({ id: "active-running", idleMsAgo: IDLE_MS * 10, status: "running", isStreaming: true })),
    add(makeStub({ id: "active-thinking", idleMsAgo: IDLE_MS * 10, status: "thinking" })),
    add(makeStub({ id: "active-compacting", idleMsAgo: IDLE_MS * 10, status: "compacting", isCompacting: true })),
    add(makeStub({ id: "active-tools", idleMsAgo: IDLE_MS * 10, activeTools: new Map([["t1", {}]]) })),
    add(makeStub({ id: "active-events", idleMsAgo: IDLE_MS * 10, activeToolEvents: [{ type: "tool_start" }] })),
  ];
  const idleFresh = add(makeStub({ id: "idle-fresh", idleMsAgo: 1000 }));
  const idleOld = add(makeStub({ id: "idle-old", idleMsAgo: IDLE_MS + 60_000 }));
  const reaped = registry.reap(IDLE_MS);
  check(
    "active 永不回收（running/thinking/compacting/工具在跑/工具事件），陈旧 idle 被 reap",
    reaped === 1 && !registry.live.has("idle-old") && idleOld.stops.includes("idle") && registry.live.has("idle-fresh") && actives.every((s) => !s.closed && registry.live.has(s.id)),
    `reaped=${reaped} live=[${[...registry.live.keys()]}]`,
  );
  check("无 stale active 强制停止：reapStaleActive 已移除、active 无 stop", typeof registry.reapStaleActive === "undefined" && actives.every((s) => s.stops.length === 0));
  check("evictIdle：只有 active ⇒ 不淘汰", registry.evictIdle(IDLE_MS) === null && actives.every((s) => registry.live.has(s.id)));
}

// evictIdle + dryRun + 显式 stop + lease touch 续活
{
  const { registry, add } = makeRegistry();
  const victim = add(makeStub({ id: "evict-me", idleMsAgo: IDLE_MS * 2 }));
  const keepFresh = add(makeStub({ id: "fresh", idleMsAgo: 1000 }));
  const planned = registry.evictIdle(IDLE_MS, { dryRun: true });
  check("evictIdle dryRun 只探测不停不删", planned === "evict-me" && registry.live.has("evict-me") && victim.stops.length === 0);
  const evicted = registry.evictIdle(IDLE_MS);
  check("evictIdle 淘汰陈旧 idle（stop evicted），fresh 不动", evicted === "evict-me" && victim.stops.includes("evicted") && !registry.live.has("evict-me") && registry.live.has("fresh") && keepFresh.stops.length === 0);
  const leased = add(makeStub({ id: "leased", idleMsAgo: IDLE_MS * 2 }));
  leased.touch();
  check("lease touch 续活：touch 后 reap/evictIdle 不回收", registry.reap(IDLE_MS) === 0 && registry.evictIdle(IDLE_MS) === null && registry.live.has("leased"));
  leased.stop("stopped");
  check("显式 stop 照常（不依赖回收判据）", leased.closed === true && leased.stops.includes("stopped") && !registry.live.has("leased"));
}

// ---------- ③ 真 HTTP/SSE：周期 reaper + settled 即时释放 + active 永不被周期器杀 ----------
class FakeLive {
  constructor({ id, cwd, pid = 7000 }) {
    this.id = id;
    this.cwd = cwd;
    this.pid = pid;
    this.name = null;
    this.mode = "spawn";
    this.ready = true;
    this.closed = false;
    this.stops = [];
    this.lastActivity = Date.now();
    this.firstUserText = null;
    this.activeTools = new Map();
    this.state = { status: "idle", isStreaming: false, isCompacting: false, model: null, sessionFile: null };
    this.ring = [];
    this.seq = 0;
    this.subscribers = new Set();
  }
  async start() {}
  async command(name, payload = {}) {
    this.sent = this.sent ?? [];
    this.sent.push({ name, payload });
    if (name === "prompt") {
      this.prompts = (this.prompts ?? []).concat(payload.message ?? "");
      return { disposition: "started" };
    }
    if (name === "abort") {
      this.state.status = "idle";
      this.state.isStreaming = false;
      this.aborts = (this.aborts ?? 0) + 1;
      return {};
    }
    throw new Error(`unsupported command ${name}`);
  }
  stop(reason = "stop") {
    if (this.closed) return;
    this.stops.push(reason);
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
      firstUserText: this.firstUserText,
      model: null,
      status: this.state.status,
      ready: this.ready,
      isStreaming: this.state.isStreaming,
      isCompacting: this.state.isCompacting,
      sessionFile: null,
      pid: this.pid,
      startedAt: new Date().toISOString(),
      lastActivity: new Date(this.lastActivity).toISOString(),
    };
  }
}

async function openSse(base, auth, sessionId) {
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
            queue.push(JSON.parse(line.slice(6)));
          } catch {}
        }
      }
    } catch {}
  })();
  const next = async (pred, timeoutMs = 3000) => {
    const t0 = Date.now();
    for (;;) {
      const idx = queue.findIndex((ev) => (pred ? pred(ev) : true));
      if (idx >= 0) return queue.splice(idx, 1)[0];
      if (Date.now() - t0 > timeoutMs) return null;
      await new Promise((r) => setTimeout(r, 15));
    }
  };
  const close = () => {
    ac.abort();
    pump.catch(() => {});
  };
  return { next, close };
}

function fakeApi(base, auth) {
  return async (method, p, body) => {
    const res = await fetch(base + p, {
      method,
      headers: { ...auth, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
}

// 周期/即时释放 hub：idleMs=300ms、周期 40ms（短阈值测定时器与即时释放）
{
  const hub = createHubServer({
    fetchJson: async () => ({ tag_name: "v0.0.0" }),
    livenessScanMs: 0,
    idleMs: 300,
    reaperIntervalMs: 40,
  });
  let pidSeq = 9000;
  hub.registry.createSession = (opts) => new FakeLive({ id: opts.id, cwd: opts.cwd, pid: ++pidSeq });
  const address = await hub.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${address.port}`;
  const auth = { authorization: `Bearer ${hub.token}` };
  try {
    // 观察者：active ⇒ 永不被周期器杀，用它挂 SSE 收全局帧
    const obs = await hub.registry.open({ id: "obs", cwd: "/w/obs" });
    obs.state.status = "running";
    obs.state.isStreaming = true;
    const sse = await openSse(base, auth, "obs");
    await sse.next((e) => e.type === "live");

    // 周期 reaper：没有 settled 的空闲会话按 IDLE_MS 自动回收并广播 reason=reap
    const pIdle = await hub.registry.open({ id: "periodic-idle", cwd: "/w/idle" });
    pIdle.lastActivity = Date.now() - 1000;
    const idleFrame = await sse.next((e) => e.type === "session_live" && e.id === "periodic-idle" && e.live === false, 2500);
    check(
      "周期 reaper：空闲超 IDLE_MS 自动回收并广播 session_live live:false reason=reap",
      Boolean(idleFrame) && idleFrame.reason === "reap" && !hub.registry.live.has("periodic-idle") && pIdle.stops.includes("idle"),
      JSON.stringify(idleFrame ?? null),
    );

    // settled 即时释放：把 lastActivity 放到未来，确保周期 reaper 不可能选中；只有 settled 释放通道能移除它
    const pSettled = await hub.registry.open({ id: "settled-live", cwd: "/w/settled" });
    pSettled.lastActivity = Date.now() + 60_000;
    pSettled.state.status = "idle";
    pSettled.emit({ type: "settled", aborted: false, status: "idle" });
    const settledFrame = await sse.next((e) => e.type === "session_live" && e.id === "settled-live" && e.live === false, 2500);
    check(
      "settled 释放：最终正文完成即 stop(\"idle\") 并广播 reason=reap（不等阈值）",
      Boolean(settledFrame) && settledFrame.reason === "reap" && pSettled.closed === true && pSettled.stops.includes("idle") && !hub.registry.live.has("settled-live"),
      JSON.stringify(settledFrame ?? null),
    );

    // active 会话超阈值也不会被周期器杀（无 stale active 强制停止）
    const pActive = await hub.registry.open({ id: "periodic-active", cwd: "/w/active" });
    pActive.state.status = "running";
    pActive.state.isStreaming = true;
    pActive.lastActivity = Date.now() - 10_000;
    await new Promise((r) => setTimeout(r, 500));
    check(
      "active 永不杀：超 IDLE_MS 多个周期仍 live 且无 stop（无 stale 强制停止）",
      pActive.closed === false && pActive.stops.length === 0 && hub.registry.live.has("periodic-active") && hub.registry.live.has("obs"),
      JSON.stringify({ closed: pActive.closed, stops: pActive.stops, live: [...hub.registry.live.keys()] }),
    );
    pActive.stop("stopped");
    const stopFrame = await sse.next((e) => e.type === "session_live" && e.id === "periodic-active" && e.live === false, 2500);
    check("显式 stop 照常并广播 reason=stop", Boolean(stopFrame) && stopFrame.reason === "stop" && !hub.registry.live.has("periodic-active"));
    sse.close();
  } finally {
    await hub.close?.();
  }
}

// ---------- ④ handoff 联动 ----------
{
  const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }), livenessScanMs: 0, idleMs: IDLE_MS, reaperIntervalMs: 0 });
  let pidSeq = 9100;
  hub.registry.createSession = (opts) => new FakeLive({ id: opts.id, cwd: opts.cwd, pid: ++pidSeq });
  const address = await hub.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${address.port}`;
  const auth = { authorization: `Bearer ${hub.token}` };
  const api = fakeApi(base, auth);
  try {
    const CWD_H = path.join(tmp, "w-handoff");
    const CWD_H2 = path.join(tmp, "w-handoff2");
    fs.mkdirSync(CWD_H, { recursive: true });
    fs.mkdirSync(CWD_H2, { recursive: true });
    writeSessionFixture("ho-stop", CWD_H2);

    await hub.registry.open({ id: "ho-old", cwd: CWD_H });
    const beforeRes = await api("GET", "/v1/sessions?live=1");
    const beforeRow = beforeRes.body.sessions.find((r) => r.id === "ho-old");
    check(
      "handoff 前：空闲旧会话 liveness=inactive/parked=false（插件保活已退役）",
      beforeRow?.liveness === "inactive" && beforeRow?.parked === false && beforeRow?.waiting === false,
      JSON.stringify(beforeRow ?? null),
    );
    const BRIEF_A = "交接联动判活测试：缺 relation 且 stopOld:false 时默认推断为 spawn，不写 handedOffTo，旧会话仍按 inactive 展示（插件保活已退役）。这段简报必须超过四十个字符以便通过 least 校验。";
    const spawnHo = await api("POST", "/v1/handoff", { from: "ho-old", brief: BRIEF_A, goal: "spawn 联动", stopOld: false });
    const afterSpawnRes = await api("GET", "/v1/sessions?live=1");
    const oldAfterSpawn = afterSpawnRes.body.sessions.find((r) => r.id === "ho-old");
    check(
      "缺 relation + stopOld:false ⇒ relation=spawn：不写 handedOffTo，旧会话仍在 live（非 active 即 inactive）",
      spawnHo.status === 201 && spawnHo.body?.relation === "spawn" && hub.registry.live.has("ho-old") && oldAfterSpawn?.liveness === "inactive" && oldAfterSpawn?.parked === false && !oldAfterSpawn?.handedOffTo,
      JSON.stringify({ status: spawnHo.status, relation: spawnHo.body?.relation, oldAfter: oldAfterSpawn ? { live: oldAfterSpawn.live, liveness: oldAfterSpawn.liveness, handedOffTo: oldAfterSpawn.handedOffTo ?? null } : null }),
    );
    const BRIEF_A2 = "交接联动判活测试：显式 relation=handoff 时旧会话已交棒出去之后，liveness 必须强制为 inactive（不得显示为活跃/待唤醒），并记录 handedOffTo 血缘。这段简报必须超过四十个字符以便通过校验。";
    const ho = await api("POST", "/v1/handoff", { from: "ho-old", brief: BRIEF_A2, goal: "handoff 联动", relation: "handoff" });
    const afterRes = await api("GET", "/v1/sessions?live=1");
    const oldAfter = afterRes.body.sessions.find((r) => r.id === "ho-old");
    const oldDetail = await api("GET", "/v1/sessions/ho-old");
    check(
      "relation=handoff：写 handedOffTo 且旧会话非 active ⇒ liveness 强制 inactive",
      ho.status === 201 && ho.body?.relation === "handoff" && oldAfter?.liveness === "inactive" && oldAfter?.parked === false && oldDetail.body?.handedOffTo === ho.body?.id,
      JSON.stringify({ status: ho.status, relation: ho.body?.relation, oldAfter: oldAfter ? { live: oldAfter.live, liveness: oldAfter.liveness, parked: oldAfter.parked } : null, handedOffTo: oldDetail.body?.handedOffTo ?? null }),
    );

    const oldStop = await hub.registry.open({ id: "ho-stop", cwd: CWD_H2 });
    const BRIEF_B = "交接停机测试：stopOld:true 必须在 kickoff 投递成功之后真正停掉旧 live 会话并把它移出 live（不只 abort），旧行保留 live:false 与 handedOffTo 血缘。这段简报必须超过四十个字符以便通过校验。";
    const hoStop = await api("POST", "/v1/handoff", { from: "ho-stop", brief: BRIEF_B, kind: "tool", stopOld: true });
    const liveAfterStop = await api("GET", "/v1/sessions?live=1");
    check(
      "handoff stopOld:true 真正 stop 旧 live 并移出 live（不只 abort）",
      hoStop.status === 201 &&
        hoStop.body?.stoppedOld === true &&
        oldStop.closed === true &&
        oldStop.stops.includes("stopped") &&
        hub.registry.get("ho-stop") === null &&
        !liveAfterStop.body.sessions.some((r) => r.id === "ho-stop"),
      JSON.stringify({ status: hoStop.status, stoppedOld: hoStop.body?.stoppedOld, closed: oldStop.closed, stops: oldStop.stops, live: Boolean(hub.registry.get("ho-stop")) }),
    );
    const oldRowAfter = (await api("GET", "/v1/sessions?limit=50")).body?.sessions?.find((r) => r.id === "ho-stop");
    check(
      "handoff stopOld:true ⇒ 旧行保持 live:false + handedOffTo 血缘",
      oldRowAfter?.live === false && oldRowAfter?.handedOffTo === hoStop.body?.id && (await api("GET", "/v1/sessions/ho-stop")).body?.handedOffTo === hoStop.body?.id,
      JSON.stringify({ live: oldRowAfter?.live, handedOffTo: oldRowAfter?.handedOffTo ?? null }),
    );
  } finally {
    await hub.close?.();
  }
}

try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {}
if (failures) {
  console.log(`\nLIVENESS-RECLAIM: FAIL (${failures})`);
  process.exit(1);
}
console.log("\nLIVENESS-RECLAIM: PASS");
process.exit(0);
