#!/usr/bin/env node
/**
 * hub 判活 × pi-auto 状态联动（parked ≠ 可回收空闲）。
 *
 * 判据（纯单测，不 spawn pi、不联网、不读真实 auto 状态）：
 *   ① auto-status 契约适配层：版本匹配才启用；解析失败/版本不符/契约抛错/pid 缺失 一律 fail-open ⇒ parked=false；
 *   ② registry：parked 的空闲会话 reap 与 evictIdle 都不回收（同一 #isEvictableIdle 口径）；
 *      未 parked 的 stale idle 照旧回收；parked 撤掉后立刻可回收；显式 stop 照停；
 *      撞 maxLive 的 429 文案带 parked 计数；
 *   ③ 身份：sessionId / pid 不匹配由 contract 判；hub 不把「无 pid」当 parked。
 *
 * `--selftest`（阴性控制）：把 registry 的 parked 闸去掉（#isEvictableIdle 恒 true） ⇒ ② 必红。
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
      name: "parked-ignored-in-evictable",
      expect: "parked 留着",
      file: "registry.mjs",
      apply: (t) => replaceOnce(t, "return !this.#sessionParked(session);", "return true; /* mutated */", "registry parked gate"),
    },
    {
      name: "keepalive-stale-priority-dropped",
      expect: "D1 keepAlive",
      file: "registry.mjs",
      apply: (t) =>
        replaceOnce(
          t,
          "      if (!state.failOpen) return state.exempt === true;",
          "      if (!state.failOpen) return state.parked === true && state.staleWaiting !== true; /* mutated */",
          "registry keepAlive priority dropped",
        ),
    },
    {
      name: "active-still-parked",
      expect: "active 干活中永不为 parked",
      file: "server.mjs",
      apply: (t) => replaceOnce(t, "      working: active,\n", "      working: false,\n", "server active priority"),
    },
    {
      name: "no-reconcile-scan",
      expect: "对账扫描：auto 状态变化",
      file: "server.mjs",
      apply: (t) => replaceOnce(t, "            scanLiveness();\n", "            /* mutated */\n", "server liveness timer scan"),
    },
    {
      name: "v2-not-accepted",
      expect: "v2 contract 兼容",
      file: "auto-status.mjs",
      apply: (t) => replaceOnce(t, "export const SUPPORTED_AUTO_CONTRACT_VERSIONS = Object.freeze([1, 2, 3, 4]);", "export const SUPPORTED_AUTO_CONTRACT_VERSIONS = Object.freeze([1]);", "auto contract supported versions"),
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

const {
  createAutoStatus,
  isRowParked,
  autoInputFromRow,
  REQUIRED_AUTO_CONTRACT_VERSION,
  SUPPORTED_AUTO_CONTRACT_VERSIONS,
  workingStateOf,
  livenessOf,
} = await import(pathToFileURL(path.join(SRC_DIR, "auto-status.mjs")).href);
const { Registry, HttpError } = await import(pathToFileURL(path.join(SRC_DIR, "registry.mjs")).href);
const { createHubServer } = await import(pathToFileURL(path.join(SRC_DIR, "server.mjs")).href);

// ---------- ① contract 适配层 fail-open ----------
{
  const goodMod = {
    AUTO_CONTRACT_VERSION: REQUIRED_AUTO_CONTRACT_VERSION,
    describeSession: (input) => ({ parked: input.pid === 4242 && input.sessionId === "sess-parked", pendingTimers: input.pid === 4242 ? 1 : 0 }),
  };
  const ok = createAutoStatus({ requireImpl: () => goodMod });
  check("contract 版本匹配 ⇒ status ok + available", ok.status === "ok" && ok.available === true, ok.status);
  check("describeSession 透传 parked", ok.parked({ pid: 4242, sessionId: "sess-parked", cwd: "/w" }) === true && ok.parked({ pid: 4242, sessionId: "other", cwd: "/w" }) === false);

  const mismatch = createAutoStatus({ requireImpl: () => ({ ...goodMod, AUTO_CONTRACT_VERSION: 999 }) });
  check("版本不符 ⇒ fail-open parked=false + 诊断 api-mismatch", mismatch.available === false && mismatch.status.startsWith("api-mismatch") && mismatch.parked({ pid: 4242, sessionId: "sess-parked" }) === false, mismatch.status);

  const missing = createAutoStatus({ requireImpl: () => { const e = new Error("not found"); e.code = "MODULE_NOT_FOUND"; throw e; } });
  check("解析不到 ⇒ fail-open parked=false + 诊断 resolve-failed", missing.available === false && missing.status.startsWith("resolve-failed") && missing.parked({ pid: 4242, sessionId: "sess-parked" }) === false, missing.status);

  const throwing = createAutoStatus({ requireImpl: () => ({ AUTO_CONTRACT_VERSION: REQUIRED_AUTO_CONTRACT_VERSION, describeSession: () => { throw new Error("bad json"); } }) });
  check("契约抛错 ⇒ fail-open parked=false（不抛）", throwing.parked({ pid: 4242, sessionId: "sess-parked" }) === false);

  const badResult = createAutoStatus({ requireImpl: () => ({ AUTO_CONTRACT_VERSION: REQUIRED_AUTO_CONTRACT_VERSION, describeSession: () => null }) });
  check("契约返回空 ⇒ parked=false", badResult.parked({ pid: 4242, sessionId: "sess-parked" }) === false);

  check("isRowParked：live=false / 无 pid / 无 id 一律 false（不调用契约）", isRowParked({ id: "x", pid: 4242, cwd: "/w", live: false }, Date.now(), ok) === false && isRowParked({ id: "x", pid: null, cwd: "/w", live: true }, Date.now(), ok) === false && isRowParked({ id: "", pid: 4242, live: true }, Date.now(), ok) === false);
  check("autoInputFromRow 组装 {pid,sessionId,cwd,now}", JSON.stringify(Object.keys(autoInputFromRow({ id: "x", pid: 4242, cwd: "/w" }, 123))) === JSON.stringify(["pid", "sessionId", "cwd", "now"]));
}

// ---------- ② registry 判活联动 ----------
function makeStub({ id, pid, cwd = "/w", idleMsAgo = 0 }) {
  return {
    id,
    pid,
    cwd,
    state: { status: "idle", isStreaming: false, isCompacting: false },
    lastActivity: Date.now() - idleMsAgo,
    closed: false,
    stops: [],
    snapshot() {
      return { id: this.id, pid: this.pid, cwd: this.cwd, status: this.state.status, isStreaming: this.state.isStreaming, isCompacting: this.state.isCompacting };
    },
    stop(reason) {
      this.stops.push(reason);
      this.closed = true;
      this.onClose?.();
    },
  };
}

let parkedIds = new Set();
const registry = new Registry({ log: () => {}, isParked: (row) => parkedIds.has(row.id) });

const STALE = 10 * 60_000 + 60_000;
const mkStale = (id) => {
  const s = makeStub({ id, pid: 1000 + id.length, idleMsAgo: STALE });
  registry.live.set(id, s);
  s.onClose = () => registry.live.delete(id);
  return s;
};

const p1 = mkStale("parked-keepalive");
const u1 = mkStale("unparked-idle");
parkedIds = new Set(["parked-keepalive"]);
const reaped = registry.reap(60_000);
check("reap：只回收 unparked idle，parked 留着", reaped === 1 && registry.live.has("parked-keepalive") && !registry.live.has("unparked-idle"), `reaped=${reaped} live=[${[...registry.live.keys()]}]`);
check("reap：parked 会话没被 stop", p1.stops.length === 0);

// evictIdle 同一口径：只剩 parked stale ⇒ 无可淘汰；有 unparked stale ⇒ 只淘汰 unparked
const p2 = mkStale("parked-evict");
parkedIds = new Set(["parked-keepalive", "parked-evict"]);
const none = registry.evictIdle(1000);
check("evictIdle：只有 parked ⇒ 返回 null（不淘汰 parked）", none === null && registry.live.has("parked-evict") && registry.live.has("parked-keepalive"));
const u2 = mkStale("unparked-evict");
const evicted = registry.evictIdle(1000);
check("evictIdle：有 unparked ⇒ 淘汰 unparked，parked 不动", evicted === "unparked-evict" && registry.live.has("parked-evict") && !registry.live.has("unparked-evict"));

// 动态撤销 park ⇒ 立刻可回收
parkedIds = new Set();
const evictedAfter = registry.evictIdle(1000);
check("park 撤销后同一会话立刻可 evict", evictedAfter === "parked-keepalive" || evictedAfter === "parked-evict", `evicted=${evictedAfter}`);

// 显式 stop 对 parked 照停（parked 不免显式操作）
const p3 = mkStale("parked-explicit");
parkedIds = new Set(["parked-explicit"]);
p3.stop("stopped");
check("显式 stop 照停 parked 会话", p3.closed === true && p3.stops.includes("stopped") && !registry.live.has("parked-explicit"));

// 撞 maxLive 的 429 文案报告 parked 数
{
  const prevMaxLiveEnv = process.env.PI_HUB_MAX_LIVE;
  process.env.PI_HUB_MAX_LIVE = "2";
  const { resolveMaxLive } = await import(pathToFileURL(path.join(SRC_DIR, "settings.mjs")).href);
  const cap = resolveMaxLive().value;
  const r2 = new Registry({ log: () => {}, isParked: (row) => row.id === "p" });
  for (let i = 0; i < cap; i++) {
    const id = i === 0 ? "p" : `a${i}`;
    const s = makeStub({ id, pid: 2000 + i, idleMsAgo: 0 });
    r2.live.set(id, s);
  }
  let err = null;
  try {
    await r2.open({ id: "new-one", cwd: "/w" });
  } catch (e) {
    err = e;
  }
  check("429 文案包含 parked 计数", err instanceof HttpError && err.code === "too_many_live" && /parked 1/.test(err.message), err?.message ?? "");
  if (prevMaxLiveEnv === undefined) delete process.env.PI_HUB_MAX_LIVE;
  else process.env.PI_HUB_MAX_LIVE = prevMaxLiveEnv;
}

// 注入回调抛错 ⇒ fail-open（按未 parked 处理）
{
  const r3 = new Registry({ log: () => {}, isParked: () => { throw new Error("boom"); } });
  const s = makeStub({ id: "s", pid: 1, idleMsAgo: STALE });
  r3.live.set("s", s);
  check("isParked 回调抛错 fail-open（照常可回收）", r3.reap(60_000) === 1);
}


// ---------- ③ v1/v2/v3 contract 兼容 + 判活纯函数 ----------
{
  check(
    "contract 支持表含 v1/v2/v3/v4（旧 REQUIRED 仍是 1 供旧引用核对）",
    SUPPORTED_AUTO_CONTRACT_VERSIONS.includes(1) && SUPPORTED_AUTO_CONTRACT_VERSIONS.includes(2) && SUPPORTED_AUTO_CONTRACT_VERSIONS.includes(3) && SUPPORTED_AUTO_CONTRACT_VERSIONS.includes(4) && REQUIRED_AUTO_CONTRACT_VERSION === 1,
    JSON.stringify(SUPPORTED_AUTO_CONTRACT_VERSIONS),
  );
  const v2 = createAutoStatus({
    requireImpl: () => ({
      AUTO_API_VERSION: 2,
      describeSession: () => ({
        found: true,
        parked: true,
        keepAlive: false,
        pendingTimers: 0,
        pendingBg: 1,
        pendingWork: true,
        inactive: false,
        nextWakeAt: "2026-12-16T00:00:00.000Z",
      }),
    }),
  });
  const d2 = v2.detail({ pid: 1, sessionId: "s", cwd: "/w" });
  check(
    "v2 contract 兼容：AUTO_API_VERSION=2 可用且 pendingWork/inactive/nextWakeAt 透传",
    v2.status === "ok" && v2.available === true && d2.parked === true && d2.pendingWork === true && d2.inactive === false && d2.nextWakeAt === "2026-12-16T00:00:00.000Z",
    JSON.stringify({ status: v2.status, d2 }),
  );
  const v1 = createAutoStatus({
    requireImpl: () => ({
      AUTO_API_VERSION: 1,
      describeSession: () => ({ found: true, parked: true, keepAlive: false, pendingTimers: 0, pendingBg: 1, idleDueAt: "2026-12-16T00:00:00.000Z" }),
    }),
  });
  const d1 = v1.detail({ pid: 1, sessionId: "s", cwd: "/w" });
  check(
    "v1 contract 兼容：缺新字段时按旧字段派生 pendingWork/inactive/nextWakeAt",
    v1.status === "ok" && d1.parked === true && d1.pendingWork === true && d1.inactive === false && d1.nextWakeAt === "2026-12-16T00:00:00.000Z",
    JSON.stringify({ status: v1.status, d1 }),
  );
  const idleV1 = createAutoStatus({
    requireImpl: () => ({ AUTO_API_VERSION: 1, describeSession: () => ({ found: true, parked: false, keepAlive: false, pendingTimers: 0, pendingBg: 0 }) }),
  });
  const dIdle = idleV1.detail({ pid: 1, sessionId: "s", cwd: "/w" });
  check("auto off idle ⇒ detail.parked=false / pendingWork=false / inactive=true", dIdle.parked === false && dIdle.pendingWork === false && dIdle.inactive === true, JSON.stringify(dIdle));
  const v3 = createAutoStatus({
    requireImpl: () => ({
      AUTO_API_VERSION: 3,
      describeSession: () => ({ found: true, parked: true, waiting: true, expectWake: [{ source: "mailbox", since: "2026-12-16T00:00:00.000Z", deadline: null }] }),
    }),
  });
  const d3 = v3.detail({ pid: 1, sessionId: "s", cwd: "/w" });
  check(
    "v3 contract 兼容：AUTO_API_VERSION=3 可用且 waiting/expectWake 归一（parked 并入 waiting）",
    v3.status === "ok" && v3.available === true && d3.waiting === true && d3.expectWake.length === 1 && d3.parked === true && d3.reasons.includes("waiting"),
    JSON.stringify({ status: v3.status, d3 }),
  );
  const v4 = createAutoStatus({ requireImpl: () => ({ AUTO_API_VERSION: 4, describeSession: () => ({ found: true, parked: true, waiting: true, expectWake: [{ source: "mailbox", since: "2026-12-16T00:00:00.000Z", deadline: null }] }) }) });
  const d4 = v4.detail({ pid: 1, sessionId: "s", cwd: "/w" });
  check(
    "v4 contract 支持：AUTO_API_VERSION=4 入支持表且薄调用策略归一可用（expectWake 生效）",
    v4.status === "ok" && v4.available === true && d4.waiting === true && d4.expectWake.length === 1 && d4.parked === true,
    JSON.stringify({ status: v4.status, waiting: d4.waiting, expectWake: d4.expectWake.length }),
  );
  const v5 = createAutoStatus({ requireImpl: () => ({ AUTO_API_VERSION: 5, describeSession: () => ({ parked: true }) }) });
  check("v5（不在支持表）⇒ fail-open api-mismatch", v5.available === false && v5.status.startsWith("api-mismatch") && v5.parked({ pid: 1, sessionId: "s" }) === false, v5.status);
  check(
    "workingStateOf：running/thinking/compacting/isStreaming/isCompacting/activeTools 非空 ⇒ active",
    workingStateOf({ status: "running" }) &&
      workingStateOf({ status: "thinking" }) &&
      workingStateOf({ status: "compacting" }) &&
      workingStateOf({ isStreaming: true }) &&
      workingStateOf({ isCompacting: true }) &&
      workingStateOf({ status: "idle", activeTools: new Map([["t", {}]]) }) &&
      workingStateOf({ status: "idle", activeTools: [{ id: "t" }] }) &&
      !workingStateOf({ status: "idle", isStreaming: false, isCompacting: false }),
  );
  check(
    "livenessOf：active 优先于 parked；否则 parked；否则 inactive",
    livenessOf({ active: true, parked: true }) === "active" && livenessOf({ active: false, parked: true }) === "parked" && livenessOf({ active: false, parked: false }) === "inactive",
  );
}

// ---------- ④ 真 HTTP/SSE：细粒度 liveness + 可回收判定 + 对账广播 ----------
{
  class FakeLive {
    constructor({ id, cwd }) {
      this.id = id;
      this.cwd = cwd;
      this.name = null;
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
    }
    async start() {}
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

  const autoBySession = new Map();
  const autoImpl = {
    status: "ok",
    available: true,
    parked: (input) => autoBySession.get(input.sessionId)?.parked === true,
    describeSession: (input) => autoBySession.get(input.sessionId) ?? { found: false, parked: false, keepAlive: false, pendingTimers: 0, pendingBg: 0 },
  };
  const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }), autoStatusImpl: autoImpl, livenessScanMs: 30 });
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
    const next = async (pred, timeoutMs = 2000) => {
      const t0 = Date.now();
      for (;;) {
        const idx = queue.findIndex((f) => pred?.(f.event) ?? true);
        if (idx >= 0) return queue.splice(idx, 1)[0];
        if (Date.now() - t0 > timeoutMs) return null;
        await new Promise((r) => setTimeout(r, 15));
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
  };

  try {
    autoBySession.set("s-active", { parked: true, pendingWork: true, keepAlive: false, pendingTimers: 1, pendingBg: 0 });
    autoBySession.set("s-tools", { parked: false, pendingWork: false, keepAlive: false, pendingTimers: 0, pendingBg: 0 });
    autoBySession.set("s-parked", { parked: true, pendingWork: true, keepAlive: false, pendingTimers: 0, pendingBg: 1 });
    autoBySession.set("s-inactive", { parked: false, pendingWork: false, keepAlive: false, pendingTimers: 0, pendingBg: 0 });
    const sActive = await hub.registry.open({ id: "s-active", cwd: "/w/active" });
    sActive.state.status = "thinking";
    sActive.state.isStreaming = true;
    const sTools = await hub.registry.open({ id: "s-tools", cwd: "/w/tools" });
    sTools.activeTools.set("tool-1", { id: "tool-1" });
    await hub.registry.open({ id: "s-parked", cwd: "/w/parked" });
    await hub.registry.open({ id: "s-inactive", cwd: "/w/inactive" });

    const liveRes = await api("GET", "/v1/sessions?live=1");
    const liveRows = liveRes.body.sessions;
    const rowOf = (id) => liveRows.find((r) => r.id === id);
    check(
      "active 干活中永不为 parked（status thinking/isStreaming + activeTools 非空 ⇒ liveness=active）",
      rowOf("s-active")?.liveness === "active" && rowOf("s-active")?.parked === false &&
        rowOf("s-tools")?.liveness === "active" && rowOf("s-tools")?.parked === false,
      JSON.stringify([rowOf("s-active")?.liveness, rowOf("s-active")?.parked, rowOf("s-tools")?.liveness, rowOf("s-tools")?.parked]),
    );
    check("bg/timer idle ⇒ parked（liveness=parked）", rowOf("s-parked")?.liveness === "parked" && rowOf("s-parked")?.parked === true, JSON.stringify(rowOf("s-parked")));
    check("auto off idle ⇒ inactive（liveness=inactive）", rowOf("s-inactive")?.liveness === "inactive" && rowOf("s-inactive")?.parked === false, JSON.stringify(rowOf("s-inactive")));

    const mergedRes = await api("GET", "/v1/sessions?limit=200");
    const mergedRows = mergedRes.body.sessions;
    check(
      "GET /v1/sessions live 行带 liveness（active/parked/inactive）",
      mergedRows.find((r) => r.id === "s-active")?.liveness === "active" &&
        mergedRows.find((r) => r.id === "s-parked")?.liveness === "parked" &&
        mergedRows.find((r) => r.id === "s-inactive")?.liveness === "inactive",
      JSON.stringify(mergedRows.map((r) => [r.id, r.liveness])),
    );

    const health = await api("GET", "/v1/health");
    check(
      "/v1/health 增 liveByLiveness:{active,parked,inactive} 且 parkedLive 与 parked 一致",
      health.status === 200 &&
        health.body.liveByLiveness?.active === 2 &&
        health.body.liveByLiveness?.parked === 1 &&
        health.body.liveByLiveness?.inactive === 1 &&
        health.body.parkedLive === 1,
      JSON.stringify({ liveByLiveness: health.body.liveByLiveness, parkedLive: health.body.parkedLive }),
    );

    // 可回收口径：auto off idle ⇒ 可回收；parked / active（含 activeTools）不回收
    for (const id of ["s-active", "s-tools", "s-parked", "s-inactive"]) {
      const s = hub.registry.live.get(id);
      if (s) s.lastActivity = Date.now() - STALE;
    }
    const reaped = hub.registry.reap(60_000);
    check(
      "reap：auto off idle（inactive）被回收；parked 与 active（含 activeTools）留着",
      reaped === 1 && !hub.registry.live.has("s-inactive") && hub.registry.live.has("s-parked") && hub.registry.live.has("s-active") && hub.registry.live.has("s-tools"),
      `reaped=${reaped} live=[${[...hub.registry.live.keys()]}]`,
    );

    // D2/H3：stale waiting 展示与回收同口径（row + health 计数），valid waiting 保留
    // 本块会同时开多于 5 个 live 会话（外部环境可能注入 PI_HUB_MAX_LIVE=5）；关掉上限避免 open 触发 evict。
    process.env.PI_HUB_MAX_LIVE = "0";
    autoBySession.set("s-wait-stale", {
      found: true,
      parked: true,
      keepAlive: false,
      pendingTimers: 0,
      pendingBg: 0,
      pendingWork: false,
      waiting: true,
      expectWake: [{ source: "mailbox", since: new Date(Date.now() - 31 * 60_000).toISOString(), deadline: null }],
    });
    autoBySession.set("s-wait-valid", {
      found: true,
      parked: true,
      keepAlive: false,
      pendingTimers: 0,
      pendingBg: 0,
      pendingWork: false,
      waiting: true,
      expectWake: [{ source: "mailbox", since: new Date(Date.now() - 10 * 60_000).toISOString(), deadline: null }],
    });
    autoBySession.set("s-wait-bad", {
      found: true,
      parked: true,
      keepAlive: false,
      pendingTimers: 0,
      pendingBg: 0,
      pendingWork: false,
      waiting: true,
      expectWake: [],
    });
    autoBySession.set("s-keep-stale", {
      found: true,
      parked: true,
      keepAlive: true,
      pendingTimers: 0,
      pendingBg: 0,
      pendingWork: false,
      waiting: true,
      expectWake: [{ source: "mailbox", since: new Date(Date.now() - 31 * 60_000).toISOString(), deadline: null }],
    });
    for (const id of ["s-wait-stale", "s-wait-valid", "s-wait-bad", "s-keep-stale"]) await hub.registry.open({ id, cwd: `/w/${id}` });
    const waitRows = (await api("GET", "/v1/sessions?live=1")).body.sessions;
    const waitRow = (id) => waitRows.find((r) => r.id === id);
    check(
      "D2 展示：stale waiting（null-deadline 31min）⇒ liveness=inactive/parked=false；10min 有效 ⇒ parked",
      waitRow("s-wait-stale")?.liveness === "inactive" && waitRow("s-wait-stale")?.parked === false &&
        waitRow("s-wait-valid")?.liveness === "parked" && waitRow("s-wait-valid")?.parked === true,
      JSON.stringify([waitRow("s-wait-stale")?.liveness, waitRow("s-wait-stale")?.parked, waitRow("s-wait-valid")?.liveness, waitRow("s-wait-valid")?.parked]),
    );
    check(
      "H3 展示：坏输入 waiting:true+expectWake:[] ⇒ parked=false/liveness=inactive（fail-open）",
      waitRow("s-wait-bad")?.liveness === "inactive" && waitRow("s-wait-bad")?.parked === false,
      JSON.stringify({ liveness: waitRow("s-wait-bad")?.liveness, parked: waitRow("s-wait-bad")?.parked }),
    );
    check(
      "D1 keepAlive=true + stale waiting 展示 liveness=parked/parked=true（stale 不覆盖 keepAlive）",
      waitRow("s-keep-stale")?.liveness === "parked" && waitRow("s-keep-stale")?.parked === true,
      JSON.stringify({ liveness: waitRow("s-keep-stale")?.liveness, parked: waitRow("s-keep-stale")?.parked }),
    );
    const waitHealth = await api("GET", "/v1/health");
    const parkedInRows = waitRows.filter((r) => r.parked === true).length;
    check(
      "/v1/health：stale waiting / 坏输入不计入 parkedLive（与行同口径）",
      waitHealth.body.parkedLive === parkedInRows && waitRow("s-wait-stale")?.parked !== true && waitRow("s-wait-bad")?.parked !== true,
      JSON.stringify({ parkedLive: waitHealth.body.parkedLive, parkedInRows, liveByLiveness: waitHealth.body.liveByLiveness }),
    );
    for (const id of ["s-wait-stale", "s-wait-bad", "s-keep-stale"]) {
      const s = hub.registry.live.get(id);
      if (s) s.lastActivity = Date.now() - STALE;
    }
    const waitReaped = hub.registry.reap(60_000);
    check(
      "D1 keepAlive=true + stale waiting reap 不回收；回收同口径：stale waiting / 坏输入（off 阈值）可回收，有效 waiting 保留",
      waitReaped === 2 && !hub.registry.live.has("s-wait-stale") && !hub.registry.live.has("s-wait-bad") && hub.registry.live.has("s-wait-valid") && hub.registry.live.has("s-keep-stale"),
      `reaped=${waitReaped} live=[${[...hub.registry.live.keys()]}]`,
    );

    // D2：stale 瞬间由 scanLiveness 广播 session_live(parked:false,liveness:"inactive")
    const expiresAt = new Date(Date.now() + 700).toISOString();
    autoBySession.set("s-wait-expire", {
      found: true,
      parked: true,
      keepAlive: false,
      pendingTimers: 0,
      pendingBg: 0,
      pendingWork: false,
      waiting: true,
      expectWake: [{ source: "mailbox", since: new Date().toISOString(), deadline: expiresAt }],
    });
    await hub.registry.open({ id: "s-wait-expire", cwd: "/w/wait-expire" });
    const sseExpire = await openSse("s-wait-expire");
    await sseExpire.next((e) => e.type === "live");
    const snapExpire = await sseExpire.next((e) => e.type === "live_sessions");
    const rowExpire = snapExpire?.event?.sessions?.find((r) => r.id === "s-wait-expire");
    check("D2 展示：future deadline 的 waiting 初始 parked", rowExpire?.liveness === "parked" && rowExpire?.parked === true, JSON.stringify(rowExpire ?? null));
    const expireFrame = await sseExpire.next((e) => e.type === "session_live" && e.id === "s-wait-expire" && e.liveness === "inactive", 2500);
    check(
      "D2 广播：waiting 到期瞬间 scanLiveness 发 session_live(parked:false,liveness:inactive)",
      Boolean(expireFrame) && expireFrame.event.parked === false && expireFrame.event.live === true && expireFrame.event.liveness === "inactive",
      JSON.stringify(expireFrame?.event ?? null),
    );
    sseExpire.close();

    // SSE live_sessions 快照带 liveness + 对账广播（auto 状态变化无 RPC status 事件）
    autoBySession.set("s-recon", { parked: true, pendingWork: true, keepAlive: false, pendingTimers: 1, pendingBg: 0 });
    await hub.registry.open({ id: "s-recon", cwd: "/w/recon" });
    const sse = await openSse("s-recon");
    await sse.next((e) => e.type === "live");
    const snap = await sse.next((e) => e.type === "live_sessions");
    const snapRow = snap?.event?.sessions?.find((r) => r.id === "s-recon");
    check("live_sessions 快照行带 liveness/parked", snapRow?.liveness === "parked" && snapRow?.parked === true, JSON.stringify(snapRow));

    autoBySession.set("s-recon", { parked: false, pendingWork: false, keepAlive: false, pendingTimers: 0, pendingBg: 0 });
    const recon = await sse.next((e) => e.type === "session_live" && e.id === "s-recon" && e.liveness === "inactive", 1500);
    check(
      "对账扫描：auto 状态变化（无 RPC status 事件）广播 session_live liveness/parked 更新",
      Boolean(recon) && recon.event.parked === false && recon.event.live === true && recon.event.liveness === "inactive",
      JSON.stringify(recon?.event ?? null),
    );
    autoBySession.set("s-recon", { parked: true, pendingWork: true, keepAlive: false, pendingTimers: 1, pendingBg: 0 });
    const reconBack = await sse.next((e) => e.type === "session_live" && e.id === "s-recon" && e.liveness === "parked", 1500);
    check("对账扫描：parked 恢复也广播 session_live", Boolean(reconBack) && reconBack.event.parked === true, JSON.stringify(reconBack?.event ?? null));
    sse.close();

    // 可注入关闭 + 手动对账（livenessScanMs:0 不起定时器）
    const hub2 = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }), autoStatusImpl: autoImpl, livenessScanMs: 0 });
    hub2.registry.createSession = (opts) => new FakeLive({ id: opts.id, cwd: opts.cwd });
    const addr2 = await hub2.listen({ port: 0, host: "127.0.0.1" });
    const base2 = `http://127.0.0.1:${addr2.port}`;
    const auth2 = { authorization: `Bearer ${hub2.token}` };
    autoBySession.set("s-off", { parked: true, pendingWork: true, keepAlive: false, pendingTimers: 1, pendingBg: 0 });
    await hub2.registry.open({ id: "s-off", cwd: "/w/off" });
    const ac2 = new AbortController();
    const res2 = await fetch(`${base2}/v1/sessions/s-off/events`, { headers: auth2, signal: ac2.signal });
    const reader2 = res2.body.getReader();
    const decoder2 = new TextDecoder();
    let buf2 = "";
    const frames2 = [];
    const pump2 = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader2.read();
          if (done) return;
          buf2 += decoder2.decode(value, { stream: true });
          let idx;
          while ((idx = buf2.indexOf("\n\n")) >= 0) {
            const block = buf2.slice(0, idx);
            buf2 = buf2.slice(idx + 2);
            const line = block.split("\n").find((l) => l.startsWith("data: "));
            if (!line) continue;
            try {
              frames2.push(JSON.parse(line.slice(6)));
            } catch {}
          }
        }
      } catch {}
    })();
    await new Promise((r) => setTimeout(r, 80));
    autoBySession.set("s-off", { parked: false, pendingWork: false, keepAlive: false, pendingTimers: 0, pendingBg: 0 });
    await new Promise((r) => setTimeout(r, 120));
    const autoFrames = frames2.filter((f) => f.type === "session_live" && f.id === "s-off" && f.liveness === "inactive");
    check("livenessScanMs:0 关掉定时器：auto 状态变化不自动广播", autoFrames.length === 0, `got=${autoFrames.length}`);
    const changed = hub2.scanLiveness();
    await new Promise((r) => setTimeout(r, 80));
    const manualFrame = frames2.find((f) => f.type === "session_live" && f.id === "s-off" && f.liveness === "inactive");
    check("scanLiveness() 可手动注入对账并广播", changed.includes("s-off") && Boolean(manualFrame) && manualFrame.parked === false, JSON.stringify(changed));
    ac2.abort();
    pump2.catch(() => {});
    await hub2.close?.();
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
