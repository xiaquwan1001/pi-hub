#!/usr/bin/env node
/**
 * hub 会话判活（宿主保活可 parked，旧 pi-auto 保持退役）。
 *
 * 新口径（用户拍板）：
 *   1) 会话在活跃（isStreaming/isCompacting/status running|thinking|compacting/activeTools 非空）
 *      就保持不杀 —— reap/evictIdle/任何阈值/任何插件等待件都不能杀（显式 stop 照常）；
 *   2) 本轮最终正文汇报完成（`settled` 且进入 idle 无进行中工具/流式/后台工作）⇒ 立即释放
 *      （stop("idle") 移出 live，SSE 沿用既有 reason=`reap`）。
 *
 * 判据（纯单测 + 真 HTTP/SSE，不 spawn pi、不联网、不读真实 auto 状态、不加载 pi-auto 契约）：
 *   ① auto-status：hub 本地判活，AUTO_STATUS=retired，无插件契约解析面；
 *   ② registry：active 永不 reap/evict（含 activeTools/activeToolEvents），idle 可回收；显式 stop 照常；
 *   ③ 协议只增字段形状兼容：无保活时 parked=false / waiting 恒 false / expectWakeCount 恒 0 /
 *      liveByLiveness 键集合 {active,parked,inactive} / autoStatus=retired；
 *   ④ settled 即时释放 + 活跃（工具仍在跑）时 settled 不杀。
 *
 * `--selftest`（阴性控制）：把坏实现写进 src 副本后重跑，必须判红并命中对应断言。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SELF), "..");
const SELFTEST = process.argv.includes("--selftest");
const SRC_DIR = process.env.PI_HUB_AUTO_LIVENESS_SRC ? path.resolve(process.env.PI_HUB_AUTO_LIVENESS_SRC) : path.join(REPO, "src");
delete process.env.PI_SUBAGENT_CHILD;

function replaceOnce(src, find, replace, label) {
  if (src.split(find).length !== 2) throw new Error(`坏样本锚点不唯一/不存在：${label} ← ${JSON.stringify(find)}`);
  return src.replace(find, replace);
}

if (SELFTEST) {
  const base = fs.mkdtempSync(path.join(REPO, ".tmp-tests-auto-liveness-selftest-"));
  const MUTANTS = [
    {
      name: "active-ignored-in-evictable",
      expect: "reap：active 不被回收",
      file: "registry.mjs",
      apply: (t) =>
        replaceOnce(
          t,
          `  #isEvictableIdle(session) {
    if (session.hasBackgroundWork === true) return false;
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
      name: "ignore-host-lease",
      expect: "后台保活：settled 不释放",
      file: "registry.mjs",
      apply: (t) => replaceOnce(t, "    if (session.hasBackgroundWork === true) return false;", "    /* mutated: ignore host lease */", "host lease guard"),
    },
    {
      name: "settled-not-released",
      expect: "settled 立即释放",
      file: "registry.mjs",
      apply: (t) => replaceOnce(t, `      if (ev?.type === "settled") this.#releaseOnSettled(session);`, `      /* mutated: settled release disabled */`, "registry settled release"),
    },
    {
      name: "waiting-not-constant",
      expect: "waiting 恒 false",
      file: "server.mjs",
      apply: (t) =>
        replaceOnce(
          t,
          "const WAITING_NONE = Object.freeze({ waiting: false, expectWakeCount: 0 });",
          "const WAITING_NONE = Object.freeze({ waiting: true, expectWakeCount: 1 }); /* mutated */",
          "server waiting constant",
        ),
    },
    {
      name: "parked-true",
      expect: "live 行：active 干活中 liveness=active/parked=false",
      file: "server.mjs",
      apply: (t) => replaceOnce(t, "      parked: sessionObj?.hasBackgroundWork === true,", "      parked: true, /* mutated */", "server parked projection"),
    },
    {
      name: "autostatus-not-retired",
      expect: "autoStatus 退役",
      file: "auto-status.mjs",
      apply: (t) => replaceOnce(t, 'export const AUTO_STATUS = "retired";', 'export const AUTO_STATUS = "ok"; /* mutated */', "auto-status retired constant"),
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
        env: { ...process.env, PI_HUB_AUTO_LIVENESS_SRC: copy },
        encoding: "utf8",
        timeout: 300_000,
      });
      const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
      const red = res.status !== 0 && out.includes(mutant.expect);
      if (!red) bad++;
      console.log(`${red ? "PASS" : "FAIL"} selftest:${mutant.name}（坏实现必须判红并命中「${mutant.expect}」） rc=${res.status}`);
      if (!red) console.log(out.split("\n").slice(-10).join("\n"));
    }
  } finally {
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch {}
  }
  process.exit(bad ? 1 : 0);
}

const tmp = fs.mkdtempSync(path.join(REPO, ".tmp-tests-auto-liveness-"));
const SESSIONS_DIR = path.join(tmp, "sessions");
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS_DIR;
process.env.PI_HUB_WEB = "off";
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;
for (const d of [process.env.PI_HUB_CONFIG_DIR, process.env.PI_HUB_UPLOAD_DIR, SESSIONS_DIR]) fs.mkdirSync(d, { recursive: true });

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const autoStatusMod = await import(pathToFileURL(path.join(SRC_DIR, "auto-status.mjs")).href);
const { Registry } = await import(pathToFileURL(path.join(SRC_DIR, "registry.mjs")).href);
const { createHubServer } = await import(pathToFileURL(path.join(SRC_DIR, "server.mjs")).href);
const { workingStateOf, livenessOf, AUTO_STATUS, LIVENESS } = autoStatusMod;

// ---------- ① auto-status：hub 本地判活，插件契约面已移除 ----------
{
  check("autoStatus 退役：AUTO_STATUS=retired 且无插件契约解析面", AUTO_STATUS === "retired" && typeof autoStatusMod.createAutoStatus === "undefined" && typeof autoStatusMod.isRowParked === "undefined", AUTO_STATUS);
  check(
    "workingStateOf：running/thinking/compacting/isStreaming/isCompacting/activeTools 非空 ⇒ active",
    workingStateOf({ status: "running" }) &&
      workingStateOf({ status: "thinking" }) &&
      workingStateOf({ status: "compacting" }) &&
      workingStateOf({ isStreaming: true }) &&
      workingStateOf({ isCompacting: true }) &&
      workingStateOf({ status: "idle", activeTools: new Map([["t", {}]]) }) &&
      workingStateOf({ status: "idle", activeTools: [{ id: "t" }] }) &&
      workingStateOf({ status: "idle", activeToolEvents: [{ type: "tool_start" }] }) &&
      !workingStateOf({ status: "idle", isStreaming: false, isCompacting: false }),
  );
  check(
    "livenessOf：active 优先，后台工作单独显示 parked",
    livenessOf({ active: true }) === "active" && livenessOf({ active: false }) === "inactive" && livenessOf({ active: false, parked: true }) === LIVENESS.parked && livenessOf({ active: true, parked: true }) === "active",
  );
}

// ---------- ② registry：active 永不回收 / idle 可回收 / 显式 stop 照常 ----------
function makeStub({ id, cwd = "/w", idleMsAgo = 0, status = "idle", isStreaming = false, isCompacting = false, activeTools = null, activeToolEvents = null } = {}) {
  return {
    id,
    pid: 1000,
    cwd,
    state: { status, isStreaming, isCompacting },
    activeTools: activeTools ?? new Map(),
    activeToolEvents: activeToolEvents ?? undefined,
    lastActivity: Date.now() - idleMsAgo,
    closed: false,
    stops: [],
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
const STALE = 10 * 60_000 + 60_000;
{
  const registry = new Registry({ log: () => {} });
  const add = (s) => {
    registry.live.set(s.id, s);
    s.onClose = () => registry.live.delete(s.id);
    return s;
  };
  const actives = [
    add(makeStub({ id: "active-running", idleMsAgo: STALE, status: "running" })),
    add(makeStub({ id: "active-thinking", idleMsAgo: STALE, status: "thinking" })),
    add(makeStub({ id: "active-compacting", idleMsAgo: STALE, status: "compacting", isCompacting: true })),
    add(makeStub({ id: "active-streaming", idleMsAgo: STALE, isStreaming: true })),
    add(makeStub({ id: "active-tools", idleMsAgo: STALE, activeTools: new Map([["t", {}]]) })),
    add(makeStub({ id: "active-events", idleMsAgo: STALE, activeToolEvents: [{ type: "tool_start" }] })),
  ];
  const idle = add(makeStub({ id: "idle-old", idleMsAgo: STALE }));
  const reaped = registry.reap(60_000);
  check(
    "reap：active 不被回收，陈旧 idle 仍可回收",
    reaped === 1 && !registry.live.has("idle-old") && idle.stops.includes("idle") && actives.every((s) => !s.closed && registry.live.has(s.id)),
    `reaped=${reaped} live=[${[...registry.live.keys()]}]`,
  );
  check("active 不因任何阈值/超时被 stop（reapStaleActive 已移除；无 stale 词）", typeof registry.reapStaleActive === "undefined" && actives.every((s) => s.stops.length === 0));
  check("evictIdle：只有 active ⇒ 返回 null（绝不淘汰）", registry.evictIdle(1) === null && actives.every((s) => registry.live.has(s.id)));
  const idle2 = add(makeStub({ id: "idle-evict", idleMsAgo: STALE }));
  const evicted = registry.evictIdle(1);
  check("evictIdle：陈旧 idle 可淘汰（stop evicted）", evicted === "idle-evict" && idle2.stops.includes("evicted") && !registry.live.has("idle-evict"));
  // 显式 stop 对 active 照常生效
  actives[0].stop("stopped");
  check("显式 stop 对 active 照常生效", actives[0].closed === true && actives[0].stops.includes("stopped") && !registry.live.has("active-running"));
}

// ---------- ③ 真 HTTP/SSE：协议只增字段形状 + 活跃保护 + settled 释放 ----------
class FakeLive {
  constructor({ id, cwd }) {
    this.id = id;
    this.cwd = cwd;
    this.name = null;
    this.mode = "spawn";
    this.ready = true;
    this.closed = false;
    this.stopReason = null;
    this.lastActivity = Date.now();
    this.firstUserText = null;
    this.activeTools = new Map();
    this.state = { status: "idle", isStreaming: false, isCompacting: false, model: null, sessionFile: null };
    this.ring = [];
    this.seq = 0;
    this.subscribers = new Set();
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
      pid: 7000,
      startedAt: new Date().toISOString(),
      lastActivity: new Date(this.lastActivity).toISOString(),
    };
  }
}

{
  const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }), livenessScanMs: 30 });
  hub.registry.createSession = (opts) => new FakeLive({ id: opts.id, cwd: opts.cwd });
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
  const openSse = async (sessionId) => {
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
        await new Promise((r) => setTimeout(r, 15));
      }
    };
    const close = () => {
      ac.abort();
      pump.catch(() => {});
    };
    return { next, close };
  };

  try {
    const sRunning = await hub.registry.open({ id: "s-running", cwd: "/w/running" });
    sRunning.state.status = "thinking";
    sRunning.state.isStreaming = true;
    const sTools = await hub.registry.open({ id: "s-tools", cwd: "/w/tools" });
    sTools.activeTools.set("tool-1", { id: "tool-1" });
    await hub.registry.open({ id: "s-idle", cwd: "/w/idle" });

    const liveRows = (await api("GET", "/v1/sessions?live=1")).body.sessions;
    const rowOf = (id) => liveRows.find((r) => r.id === id);
    check(
      "live 行：active 干活中 liveness=active/parked=false；idle → liveness=inactive/parked=false",
      rowOf("s-running")?.liveness === "active" &&
        rowOf("s-tools")?.liveness === "active" &&
        rowOf("s-idle")?.liveness === "inactive" &&
        rowOf("s-running")?.parked === false &&
        rowOf("s-idle")?.parked === false,
      JSON.stringify(["s-running", "s-tools", "s-idle"].map((id) => ({ id, l: rowOf(id)?.liveness, p: rowOf(id)?.parked }))),
    );
    check(
      "等待/保活旧字段形状保留但退役：waiting 恒 false / expectWakeCount 恒 0",
      ["s-running", "s-tools", "s-idle"].every((id) => rowOf(id)?.waiting === false && rowOf(id)?.expectWakeCount === 0),
      JSON.stringify(["s-running", "s-tools", "s-idle"].map((id) => ({ id, w: rowOf(id)?.waiting, c: rowOf(id)?.expectWakeCount }))),
    );
    const merged = (await api("GET", "/v1/sessions?limit=200")).body.sessions;
    check(
      "合并列表 live 行 liveness/parked/waiting/expectWakeCount 同口径",
      merged.find((r) => r.id === "s-running")?.liveness === "active" &&
        merged.find((r) => r.id === "s-idle")?.liveness === "inactive" &&
        merged.find((r) => r.id === "s-idle")?.parked === false &&
        merged.find((r) => r.id === "s-idle")?.waiting === false &&
        merged.find((r) => r.id === "s-idle")?.expectWakeCount === 0,
    );
    const health = await api("GET", "/v1/health");
    check(
      "health：liveByLiveness 键集合不变且 parked=0；parkedLive=0 / waitingLive=0 / autoStatus=retired",
      health.status === 200 &&
        JSON.stringify(health.body.liveByLiveness) === JSON.stringify({ active: 2, parked: 0, inactive: 1 }) &&
        health.body.parkedLive === 0 &&
        health.body.waitingLive === 0 &&
        health.body.autoStatus === "retired",
      JSON.stringify({ liveByLiveness: health.body.liveByLiveness, parkedLive: health.body.parkedLive, waitingLive: health.body.waitingLive, autoStatus: health.body.autoStatus }),
    );

    for (const id of ["s-running", "s-tools", "s-idle"]) {
      const s = hub.registry.live.get(id);
      if (s) s.lastActivity = Date.now() - STALE;
    }
    const sse = await openSse("s-running");
    await sse.next((e) => e.type === "live");
    const reaped = hub.registry.reap(60_000);
    check("HTTP 链路 reap：active（含 activeTools）不回收，陈旧 idle 被回收", reaped === 1 && !hub.registry.live.has("s-idle") && hub.registry.live.has("s-running") && hub.registry.live.has("s-tools"), `reaped=${reaped}`);

    // settled 即时释放：s-settled 进入 idle + settled ⇒ stop("idle") / 移出 live / 广播 reason=reap
    const sSettled = await hub.registry.open({ id: "s-settled", cwd: "/w/settled" });
    const sseSettled = await openSse("s-settled");
    await sseSettled.next((e) => e.type === "live");
    sSettled.state.status = "idle";
    sSettled.state.isStreaming = false;
    sSettled.emit({ type: "settled", aborted: false, status: "idle" });
    const rel = await sseSettled.next((e) => e.type === "session_live" && e.id === "s-settled" && e.live === false, 2500);
    check(
      "settled 立即释放：live:false reason=reap 且 stop(\"idle\")/移出 live",
      Boolean(rel) && rel.event.reason === "reap" && sSettled.closed === true && sSettled.stopReason === "idle" && !hub.registry.live.has("s-settled"),
      JSON.stringify({ frame: rel?.event ?? null, closed: sSettled.closed, stopReason: sSettled.stopReason }),
    );
    sseSettled.close();

    // 活跃时即使收到 settled（工具还在跑）也不杀
    const sBusy = await hub.registry.open({ id: "s-busy-settled", cwd: "/w/busy" });
    sBusy.activeTools.set("tool-still-running", { id: "tool-still-running" });
    sBusy.state.status = "idle";
    sBusy.emit({ type: "settled", aborted: false, status: "idle" });
    await new Promise((r) => setTimeout(r, 60));
    check("活跃保护：settled 时仍有 activeTools 不释放（active 永不杀）", sBusy.closed === false && hub.registry.live.has("s-busy-settled"));

    // 后台保活不等于生成中，且不复活已退役的等待件协议。
    const parent = await hub.registry.open({ id: "s-parent", cwd: "/w/parent" });
    parent.hasBackgroundWork = true;
    parent.emit({ type: "settled", status: "idle" });
    await Promise.resolve();
    check("后台保活：settled 不释放", hub.registry.get(parent.id) === parent);
    const parked = await sse.next((e) => e.type === "session_live" && e.id === parent.id && e.parked, 1000);
    check("后台保活：SSE 增量为 parked，不是 active", parked?.event.liveness === "parked" && !parked.event.isStreaming);
    for (const url of ["/v1/sessions?live=1", "/v1/sessions"]) {
      const row = (await api("GET", url)).body.sessions.find((s) => s.id === parent.id);
      check("后台保活：" + url, row?.live !== false && row?.liveness === "parked" && row.parked && !row.waiting && !row.expectWakeCount);
    }
    const summary = (await api("GET", "/v1/health")).body;
    check("后台保活：health 计数", summary.parkedLive === 1 && summary.liveByLiveness.parked === 1 && summary.waitingLive === 0);
    const ops = (await api("GET", "/v1/admin/status")).body;
    check("后台保活：管理面仍为 idle/parked", ops.counts?.parked === 1 && ops.liveSessions?.some((r) => r.id === parent.id && r.parked && r.work === "idle"));
    parent.lastActivity = Date.now() - STALE;
    check("后台保活：reap 与 evictIdle 均不可选中", hub.registry.reap(60_000) === 0 && hub.registry.evictIdle(60_000) === null);
    parent.stop();
    check("后台保活：显式停止有效", !hub.registry.get(parent.id));

    // 对账扫描：无 status 事件的状态漂移也能广播 liveness 变化
    sRunning.state.status = "idle";
    sRunning.state.isStreaming = false;
    const changed = hub.scanLiveness();
    const scanFrame = await sse.next((e) => e.type === "session_live" && e.id === "s-running" && e.liveness === "inactive", 1500);
    check("scanLiveness 对账：active→inactive 变化广播 session_live", changed.includes("s-running") && Boolean(scanFrame) && scanFrame.event.parked === false, JSON.stringify({ changed, frame: scanFrame?.event ?? null }));
    sse.close();
  } finally {
    await hub.close?.();
  }
}

try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {}
if (failures) {
  console.log(`\nHUB-AUTO-LIVENESS: FAIL (${failures})`);
  process.exit(1);
}
console.log("\nHUB-AUTO-LIVENESS: PASS");
process.exit(0);
