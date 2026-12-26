#!/usr/bin/env node
/**
 * 判活回收细化 × handoff 联动（dispatch-r12 §1.2b/§1.2c，server lane S2）。
 *
 * 覆盖：
 *   ① 阈值 env 可注入 + 默认值；
 *   ② registry 回收判据（reap / evictIdle 同一口径）：
 *      - 显式 off（keepAlive=false && !pendingWork）⇒ OFF_IDLE_MS 短 grace 可回收；
 *      - keepAlive 永久豁免（P4 #6：keepAlive=true 即豁免，idleDueAt 空且无 timer/bg 也不按 dead-idle 回收）；
 *      - 真 parked（pendingTimers>0 / pendingBg>0 / keepAlive=true）⇒ 豁免；
 *      - stale parked（全部唤醒时刻逾期 > PARKED_GRACE_MS 且无未来唤醒）⇒ 可回收；
 *      - active（running/thinking/compacting/流式/压缩/activeTools）⇒ 永不按 idle 回收；
 *      - 生成中超 STALE_ACTIVE_MS ⇒ 强制 stop("stale") 并移出 live；
 *   ③ 周期 reaper（server setInterval）真的定时清理（非只手动调），SSE reason 稳定词只增（reap/stale）；
 *   ④ handoff 联动：handedOffTo 旧会话非 active ⇒ 强制 liveness=inactive；stopOld:true 在 kickoff 后真正 stop 旧 live 并移出 live。
 *
 * `--selftest`（阴性控制，5 类）：off 不回收 / keepAlive 仍要求 idleDueAt（旧口径）/ 永远 parked /
 * stale active 不清理 / handoff 不 stop ⇒ 必红。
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
      name: "off-not-reclaimed",
      expect: "显式 off",
      file: "auto-status.mjs",
      apply: (t) =>
        replaceOnce(
          t,
          "  return STRATEGY.parkedStateOf(detail, now, args);",
          "  const state = STRATEGY.parkedStateOf(detail, now, args); return state.thresholdOverride === args.offIdleMs ? { ...state, thresholdOverride: null } : state; /* mutated */",
          "auto-status explicit-off threshold",
        ),
    },
    {
      name: "keepalive-requires-idle",
      expect: "parkedExemptOf",
      file: "auto-status.mjs",
      apply: (t) =>
        replaceOnce(
          t,
          "  return STRATEGY.parkedExemptOf(detail, now, waitingGraceMs);",
          "  return STRATEGY.parkedExemptOf(detail && detail.keepAlive === true && detail.idleDueAt == null ? { ...detail, keepAlive: false } : detail, now, waitingGraceMs); /* mutated */",
          "auto-status keepAlive requires idleDueAt",
        ),
    },
    {
      name: "always-parked",
      expect: "显式 off",
      file: "auto-status.mjs",
      apply: (t) =>
        replaceOnce(
          t,
          "  return STRATEGY.parkedStateOf(detail, now, args);",
          "  const state = STRATEGY.parkedStateOf(detail, now, args); return state.thresholdOverride === args.offIdleMs ? { ...state, parked: true, exempt: true, thresholdOverride: null } : state; /* mutated */",
          "auto-status parkedStateOf off branch",
        ),
    },
    {
      name: "stale-active-not-cleaned",
      expect: "stale active",
      file: "registry.mjs",
      apply: (t) => replaceOnce(t, "      if (idle < staleActiveMs) continue;", "      if (idle < staleActiveMs) continue; /* mutated */ continue;", "registry stale-active threshold"),
    },
    {
      name: "handoff-not-stop",
      expect: "handoff stopOld",
      file: "handoff.mjs",
      apply: (t) => replaceOnce(t, "      live.stop(\"stopped\");\n      return true;", "      return aborted; /* mutated */", "handoff stopOldSession stop"),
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
      if (!red) console.log(out.split("\n").slice(-10).join("\n"));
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
const { normalizeAutoDetail, parkedExemptOf, isStaleParked, wakeTimesOf } = await import(pathToFileURL(path.join(SRC_DIR, "auto-status.mjs")).href);
const { Registry } = await import(pathToFileURL(path.join(SRC_DIR, "registry.mjs")).href);
const { createHubServer } = await import(pathToFileURL(path.join(SRC_DIR, "server.mjs")).href);
const { resetHandoffLineage } = await import(pathToFileURL(path.join(SRC_DIR, "handoff-lineage.mjs")).href);
const { writeSessionFixture } = await import("./_isolate.mjs");
resetHandoffLineage();

// ---------- ① 阈值 env 可注入 + 默认值 ----------
{
  check(
    "config 导出回收阈值且默认值合理（OFF_IDLE_MS=30s / PARKED_GRACE_MS=5min / WAITING_GRACE_MS=30min / STALE_ACTIVE_MS=2h）",
    config.OFF_IDLE_MS === 30000 && config.PARKED_GRACE_MS === 5 * 60 * 1000 && config.WAITING_GRACE_MS === 30 * 60 * 1000 && config.STALE_ACTIVE_MS === 2 * 60 * 60 * 1000,
    JSON.stringify({ off: config.OFF_IDLE_MS, grace: config.PARKED_GRACE_MS, waiting: config.WAITING_GRACE_MS, stale: config.STALE_ACTIVE_MS }),
  );
  const probe = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const c = await import(${JSON.stringify(pathToFileURL(path.join(SRC_DIR, "config.mjs")).href)}); console.log(JSON.stringify({off:c.OFF_IDLE_MS,grace:c.PARKED_GRACE_MS,waiting:c.WAITING_GRACE_MS,stale:c.STALE_ACTIVE_MS}));`,
    ],
    {
      env: { ...process.env, PI_HUB_OFF_IDLE_MS: "1234", PI_HUB_PARKED_GRACE_MS: "2345", PI_HUB_WAITING_GRACE_MS: "4567", PI_HUB_STALE_ACTIVE_MS: "3456" },
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  check(
    "env 覆盖阈值：PI_HUB_OFF_IDLE_MS / PI_HUB_PARKED_GRACE_MS / PI_HUB_WAITING_GRACE_MS / PI_HUB_STALE_ACTIVE_MS",
    probe.status === 0 && JSON.parse(probe.stdout.trim()).off === 1234 && JSON.parse(probe.stdout.trim()).grace === 2345 && JSON.parse(probe.stdout.trim()).waiting === 4567 && JSON.parse(probe.stdout.trim()).stale === 3456,
    probe.stdout.trim() || probe.stderr.trim(),
  );
}

// ---------- ② registry 回收判据（可注入阈值/明细） ----------
const OFF_MS = 30_000;
const GRACE_MS = 5 * 60_000;
const IDLE_MS = 10 * 60_000;
const STALE_ACTIVE_MS = 2 * 60 * 60_000;

/** 明细构造：走真实 normalizeAutoDetail，测试只写 contract 字段。 */
const detailOf = (o = {}) => normalizeAutoDetail({ found: true, ...o });

function makeStub({ id, pid = 8100, cwd = "/w", idleMsAgo = 0, status = "idle", isStreaming = false, isCompacting = false, activeTools = null } = {}) {
  return {
    id,
    pid,
    cwd,
    state: { status, isStreaming, isCompacting },
    activeTools: activeTools ?? new Map(),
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

function makeRegistry(details = new Map(), opts = {}) {
  const registry = new Registry({
    log: () => {},
    autoDetail: (row) => details.get(row.id) ?? null,
    offIdleMs: OFF_MS,
    parkedGraceMs: GRACE_MS,
    staleActiveMs: STALE_ACTIVE_MS,
    ...opts,
  });
  const add = (stub) => {
    registry.live.set(stub.id, stub);
    stub.onClose = () => registry.live.delete(stub.id);
    return stub;
  };
  return { registry, add, details };
}

// 纯函数口径
{
  check(
    "parkedExemptOf：keepAlive 即豁免（不再要求 idleDueAt）+ timer/bg 豁免；显式 off 不豁免；空 detail ⇒ null",
    parkedExemptOf(detailOf({ keepAlive: false, pendingTimers: 0, pendingBg: 0 })) === false &&
      parkedExemptOf(detailOf({ keepAlive: true, idleDueAt: null, pendingTimers: 0, pendingBg: 0 })) === true &&
      parkedExemptOf(detailOf({ keepAlive: true, idleDueAt: new Date(Date.now() + 60_000).toISOString() })) === true &&
      parkedExemptOf(detailOf({ keepAlive: false, pendingTimers: 1 })) === true &&
      parkedExemptOf(detailOf({ keepAlive: false, pendingBg: 1 })) === true &&
      parkedExemptOf(null) === null,
  );
  const now = Date.now();
  check(
    "isStaleParked：keepAlive=false 且全部唤醒逾期 > grace 无未来 ⇒ true；keepAlive=true 永久豁免（D1）；有未来/宽限内/无时间 ⇒ false",
    isStaleParked(detailOf({ keepAlive: true, idleDueAt: new Date(now - GRACE_MS - 1000).toISOString() }), now, GRACE_MS) === false &&
      isStaleParked(detailOf({ keepAlive: false, pendingTimers: 2, timerDueAts: [now - GRACE_MS - 2000, now - GRACE_MS - 1000] }), now, GRACE_MS) === true &&
      isStaleParked(detailOf({ keepAlive: false, pendingTimers: 2, timerDueAts: [now - GRACE_MS - 1000, now + 60_000] }), now, GRACE_MS) === false &&
      isStaleParked(detailOf({ keepAlive: false, pendingTimers: 1, timerDueAts: [now - 2 * 60_000] }), now, GRACE_MS) === false &&
      isStaleParked(detailOf({ keepAlive: false, pendingTimers: 1 }), now, GRACE_MS) === false,
  );
  check("wakeTimesOf 汇总 idleDueAt/nextWakeAt/timerDueAts/bgDeadlines", wakeTimesOf(detailOf({ idleDueAt: "2026-01-01T00:00:00.000Z", timerDueAts: ["2026-01-02T00:00:00.000Z"], bgDeadlines: ["2026-01-03T00:00:00.000Z"] })).length === 4);
}

// 显式 off：31s 回收、10s 保留（不等待 IDLE_MS=10min）
{
  const details = new Map([
    ["off-fresh", detailOf({ keepAlive: false, pendingTimers: 0, pendingBg: 0 })],
    ["off-stale", detailOf({ keepAlive: false, pendingTimers: 0, pendingBg: 0 })],
  ]);
  const { registry, add } = makeRegistry(details);
  const fresh = add(makeStub({ id: "off-fresh", idleMsAgo: 10_000 }));
  const stale = add(makeStub({ id: "off-stale", idleMsAgo: 31_000 }));
  const reaped = registry.reap(IDLE_MS);
  check(
    "显式 off：31s 空闲即回收（OFF_IDLE_MS），10s 保留，不等待 IDLE_MS=10min",
    reaped === 1 && !registry.live.has("off-stale") && registry.live.has("off-fresh") && stale.stops.includes("idle") && fresh.stops.length === 0,
    `reaped=${reaped} live=[${[...registry.live.keys()]}]`,
  );
}

// keepAlive 永久豁免（P4 #6）：idleDueAt 空且无 timer/bg 的 keepAlive 会话不被 reap（不再按 dead-idle 回收）
{
  const details = new Map([
    ["keepalive-fresh", detailOf({ parked: true, keepAlive: true, idleDueAt: null, pendingTimers: 0, pendingBg: 0 })],
    ["keepalive-old", detailOf({ parked: true, keepAlive: true, idleDueAt: null, pendingTimers: 0, pendingBg: 0 })],
  ]);
  const { registry, add } = makeRegistry(details);
  add(makeStub({ id: "keepalive-fresh", idleMsAgo: 31_000 }));
  add(makeStub({ id: "keepalive-old", idleMsAgo: IDLE_MS * 100 }));
  const reaped = registry.reap(IDLE_MS);
  check(
    "keepAlive 永久豁免：idleDueAt=null 且无等待件的 old keepAlive 会话不被 reap（evictIdle 也不淘汰）",
    reaped === 0 && registry.live.has("keepalive-old") && registry.live.has("keepalive-fresh") && registry.evictIdle(IDLE_MS) === null && registry.live.size === 2,
    `reaped=${reaped} live=[${[...registry.live.keys()]}]`,
  );
}

// 真 parked 豁免：timer / bg / keepAlive（含未来 idleDueAt 与旧 v1 无时间字段的保守豁免）
{
  const future = new Date(Date.now() + 60_000).toISOString();
  const details = new Map([
    ["parked-timer", detailOf({ keepAlive: false, pendingTimers: 1, nextWakeAt: future })],
    ["parked-bg", detailOf({ keepAlive: false, pendingBg: 1, nextWakeAt: future })],
    ["parked-keepalive", detailOf({ keepAlive: true, idleDueAt: future, nextWakeAt: future })],
    ["parked-v1-notime", detailOf({ keepAlive: false, pendingBg: 1 })],
  ]);
  const { registry, add } = makeRegistry(details);
  for (const id of details.keys()) add(makeStub({ id, idleMsAgo: IDLE_MS + 60_000 }));
  const reaped = registry.reap(IDLE_MS);
  check(
    "真 parked（pendingTimers / pendingBg / keepAlive+idleDueAt 未来 / 旧 v1 无时间）⇒ reap 不回收",
    reaped === 0 && registry.live.size === 4,
    `reaped=${reaped} live=[${[...registry.live.keys()]}]`,
  );
  const none = registry.evictIdle(OFF_MS);
  check("evictIdle：真 parked 同样不淘汰", none === null && registry.live.size === 4);
}

// stale parked：timer 全 overdue / bg deadline 过 / idleDueAt 过 + 无未来 ⇒ 可回收（即便 lastActivity 很新）
{
  const now = Date.now();
  const past = (ms) => new Date(now - ms).toISOString();
  const details = new Map([
    ["stale-timer", detailOf({ keepAlive: false, pendingTimers: 2, timerDueAts: [past(GRACE_MS + 20_000), past(GRACE_MS + 10_000)] })],
    ["stale-bg", detailOf({ keepAlive: false, pendingBg: 1, bgDeadlines: [past(GRACE_MS + 10_000)] })],
    ["keepalive-overdue", detailOf({ keepAlive: true, idleDueAt: past(GRACE_MS + 10_000) })],
    ["grace-inside", detailOf({ keepAlive: false, pendingTimers: 1, timerDueAts: [past(2 * 60_000)] })],
    ["has-future", detailOf({ keepAlive: false, pendingTimers: 2, timerDueAts: [past(GRACE_MS + 10_000), new Date(now + 60_000).toISOString()] })],
  ]);
  const { registry, add } = makeRegistry(details);
  for (const id of details.keys()) add(makeStub({ id, idleMsAgo: 1000 }));
  const reaped = registry.reap(IDLE_MS);
  check(
    "stale parked（D1）：keepAlive=false + timer/bg 全逾期超 PARKED_GRACE_MS 无未来 ⇒ 可回收；keepAlive=true 全逾期永久豁免；宽限内/有未来 ⇒ 保留",
    reaped === 2 && !registry.live.has("stale-timer") && !registry.live.has("stale-bg") && registry.live.has("keepalive-overdue") && registry.live.has("keepalive-overdue") && registry.live.has("grace-inside") && registry.live.has("has-future"),
    `reaped=${reaped} live=[${[...registry.live.keys()]}]`,
  );
}

// active 永不按 idle 回收；生成中超 STALE_ACTIVE_MS 强制 stop("stale")
{
  const { registry, add } = makeRegistry(new Map());
  const running = add(makeStub({ id: "active-running", idleMsAgo: IDLE_MS + 60_000, status: "running", isStreaming: true }));
  const tools = add(makeStub({ id: "active-tools", idleMsAgo: IDLE_MS + 60_000, status: "idle", activeTools: new Map([["t1", {}]]) }));
  const thinking = add(makeStub({ id: "active-thinking", idleMsAgo: IDLE_MS + 60_000, status: "thinking" }));
  check("active（running/工具在跑/thinking）⇒ reap 不回收（即便 lastActivity 超 IDLE_MS）", registry.reap(IDLE_MS) === 0 && registry.live.size === 3);
  check("active 未超 STALE_ACTIVE_MS（2h）⇒ reapStaleActive 不清理", registry.reapStaleActive() === 0 && !running.closed && !tools.closed);
  running.lastActivity = Date.now() - STALE_ACTIVE_MS - 1000;
  thinking.lastActivity = Date.now() - STALE_ACTIVE_MS - 1000;
  const stopped = registry.reapStaleActive();
  check(
    "stale active：生成中超 STALE_ACTIVE_MS 强制 stop(reason=stale) 并移出 live",
    stopped === 2 && running.closed === true && running.stops.includes("stale") && thinking.closed === true && thinking.stops.includes("stale") && !registry.live.has("active-running") && !registry.live.has("active-thinking") && registry.live.has("active-tools"),
    `stopped=${stopped} stops=${JSON.stringify({ running: running.stops, thinking: thinking.stops })} live=[${[...registry.live.keys()]}]`,
  );
}

// evictIdle 同一口径：显式 off / stale parked 可淘汰；keepAlive（idleDueAt 空）与真 parked 不淘汰
{
  const details = new Map([
    ["off-evict", detailOf({ keepAlive: false, pendingTimers: 0, pendingBg: 0 })],
    ["keep-evict", detailOf({ keepAlive: true, idleDueAt: null, pendingTimers: 0, pendingBg: 0 })],
    ["stale-evict", detailOf({ keepAlive: false, pendingBg: 1, bgDeadlines: [new Date(Date.now() - GRACE_MS - 1000).toISOString()] })],
    ["keep-overdue-evict", detailOf({ keepAlive: true, idleDueAt: new Date(Date.now() - GRACE_MS - 1000).toISOString() })],
    ["parked-evict", detailOf({ keepAlive: false, pendingBg: 1, nextWakeAt: new Date(Date.now() + 60_000).toISOString() })],
  ]);
  const { registry, add } = makeRegistry(details);
  for (const id of ["off-evict", "keep-evict", "stale-evict", "keep-overdue-evict", "parked-evict"]) add(makeStub({ id, idleMsAgo: 2 * IDLE_MS }));
  const evicted = [];
  for (let i = 0; i < 6; i++) {
    const id = registry.evictIdle(IDLE_MS);
    if (id) evicted.push(id);
  }
  check(
    "evictIdle 同一口径（D1）：显式 off / keepAlive=false stale parked 可淘汰，keepAlive（空或全逾期）与真 parked 不淘汰",
    evicted.length === 2 && !registry.live.has("off-evict") && !registry.live.has("stale-evict") && registry.live.has("keep-evict") && registry.live.has("keep-overdue-evict") && registry.live.has("parked-evict"),
    JSON.stringify({ evicted, live: [...registry.live.keys()] }),
  );
}

// 阈值可注入：options 覆盖默认（offIdleMs/parkedGraceMs/staleActiveMs）
{
  const details = new Map([["inj-off", detailOf({ keepAlive: false, pendingTimers: 0, pendingBg: 0 })]]);
  const { registry, add } = makeRegistry(details, { offIdleMs: 5_000 });
  add(makeStub({ id: "inj-off", idleMsAgo: 1_000 }));
  check("阈值注入：offIdleMs=5000 时 1s 空闲不回收", registry.reap(IDLE_MS) === 0 && registry.live.has("inj-off"));
  const { registry: r2, add: add2 } = makeRegistry(details, { offIdleMs: 500 });
  add2(makeStub({ id: "inj-off", idleMsAgo: 1_000 }));
  check("阈值注入：offIdleMs=500 时 1s 空闲即回收", r2.reap(IDLE_MS) === 1 && !r2.live.has("inj-off"));

  const graceDetails = new Map([["inj-grace", detailOf({ keepAlive: false, pendingTimers: 1, timerDueAts: [new Date(Date.now() - 2_000).toISOString()] })]]);
  const { registry: r3, add: add3 } = makeRegistry(graceDetails, { parkedGraceMs: 60_000 });
  add3(makeStub({ id: "inj-grace", idleMsAgo: 1000 }));
  check("阈值注入：parkedGraceMs=60000 时 2s 逾期不算 stale", r3.reap(IDLE_MS) === 0 && r3.live.has("inj-grace"));
  const { registry: r4, add: add4 } = makeRegistry(graceDetails, { parkedGraceMs: 1_000 });
  add4(makeStub({ id: "inj-grace", idleMsAgo: 1000 }));
  check("阈值注入：parkedGraceMs=1000 时 2s 逾期算 stale 可回收", r4.reap(IDLE_MS) === 1 && !r4.live.has("inj-grace"));

  const { registry: r5, add: add5 } = makeRegistry(new Map(), { staleActiveMs: 1_000 });
  const s = add5(makeStub({ id: "inj-active", idleMsAgo: 2_000, status: "running", isStreaming: true }));
  check("阈值注入：staleActiveMs=1000 时 2s 生成中即强制 stop(stale)", r5.reapStaleActive() === 1 && s.stops.includes("stale") && !r5.live.has("inj-active"));
}

// ---------- ③ 真 HTTP/SSE：周期 reaper 定时清理 + handoff 联动 ----------
class FakeLive {
  constructor({ id, cwd, pid = 7000 }) {
    this.id = id;
    this.cwd = cwd;
    this.pid = pid;
    this.name = null;
    this.mode = "spawn";
    this.ready = true;
    this.closed = false;
    this.lastActivity = Date.now();
    this.firstUserText = null;
    this.stops = [];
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

const autoBySession = new Map();
const autoImpl = {
  status: "ok",
  available: true,
  parked: (input) => autoBySession.get(input.sessionId)?.parked === true,
  describeSession: (input) => autoBySession.get(input.sessionId) ?? { found: false, parked: false, keepAlive: false, pendingTimers: 0, pendingBg: 0, problem: "no-state" },
};

// 周期 reaper：阈值缩小到 400ms、周期 40ms（测「可靠定时清理」不靠手动调）
const hub = createHubServer({
  fetchJson: async () => ({ tag_name: "v0.0.0" }),
  autoStatusImpl: autoImpl,
  livenessScanMs: 0,
  idleMs: IDLE_MS,
  offIdleMs: 400,
  parkedGraceMs: 400,
  staleActiveMs: 400,
  reaperIntervalMs: 40,
});
let pidSeq = 9000;
hub.registry.createSession = (opts) => new FakeLive({ id: opts.id, cwd: opts.cwd, pid: ++pidSeq });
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
};

try {
  // 观察者会话：真 parked（未来唤醒）永远不会被周期清理，用它挂 SSE 收全局帧
  autoBySession.set("obs", detailOf({ parked: true, keepAlive: true, idleDueAt: new Date(Date.now() + 3600_000).toISOString() }));
  await hub.registry.open({ id: "obs", cwd: "/w/obs" });
  const sse = await openSse("obs");
  await sse.next((e) => e.type === "live");

  // 周期清理 1：显式 off（400ms 阈值 < IDLE_MS），靠周期 reaper 自动回收并广播 reason=reap
  autoBySession.set("periodic-off", detailOf({ keepAlive: false, pendingTimers: 0, pendingBg: 0 }));
  const pOff = await hub.registry.open({ id: "periodic-off", cwd: "/w/off" });
  pOff.lastActivity = Date.now() - 1000;
  const offFrame = await sse.next((e) => e.type === "session_live" && e.id === "periodic-off" && e.live === false, 2500);
  check(
    "周期 reaper：显式 off 空闲超 OFF_IDLE_MS 自动回收并广播 session_live live:false reason=reap",
    Boolean(offFrame) && offFrame.reason === "reap" && !hub.registry.live.has("periodic-off"),
    JSON.stringify(offFrame ?? null),
  );

  // 周期清理 2：stale parked（bg deadline 逾期超宽限）自动回收
  autoBySession.set("periodic-stale-parked", detailOf({ parked: true, keepAlive: false, pendingBg: 1, bgDeadlines: [new Date(Date.now() - 1000).toISOString()] }));
  const pStale = await hub.registry.open({ id: "periodic-stale-parked", cwd: "/w/sp" });
  pStale.lastActivity = Date.now();
  const spFrame = await sse.next((e) => e.type === "session_live" && e.id === "periodic-stale-parked" && e.live === false, 2500);
  check(
    "周期 reaper：stale parked（bg deadline 超宽限且无未来唤醒）自动回收",
    Boolean(spFrame) && spFrame.reason === "reap" && !hub.registry.live.has("periodic-stale-parked"),
    JSON.stringify(spFrame ?? null),
  );

  // 周期清理 3：keepAlive 永久豁免（idleDueAt 空且无等待件）不被回收，即便超 OFF_IDLE_MS 阈值
  autoBySession.set("periodic-keepalive", detailOf({ parked: true, keepAlive: true, idleDueAt: null, pendingTimers: 0, pendingBg: 0 }));
  const pKeepAlive = await hub.registry.open({ id: "periodic-keepalive", cwd: "/w/keepalive" });
  pKeepAlive.lastActivity = Date.now() - 1000;

  // 周期清理 4：生成中超 STALE_ACTIVE_MS ⇒ 强制 stop(reason 稳定词 stale) 并广播
  autoBySession.set("periodic-active", detailOf({ keepAlive: false, pendingTimers: 0, pendingBg: 0 }));
  const pActive = await hub.registry.open({ id: "periodic-active", cwd: "/w/active" });
  pActive.state.status = "running";
  pActive.state.isStreaming = true;
  pActive.lastActivity = Date.now() - 1000;
  const activeFrame = await sse.next((e) => e.type === "session_live" && e.id === "periodic-active" && e.live === false, 2500);
  check(
    "周期 reaper：stale active 生成中超 STALE_ACTIVE_MS 强制 stop 并广播 session_live reason=stale（旧词 stop/reap/evict 不变）",
    Boolean(activeFrame) &&
      activeFrame.reason === "stale" &&
      pActive.closed === true &&
      pActive.stops.includes("stale") &&
      !hub.registry.live.has("periodic-active") &&
      hub.registry.live.has("periodic-keepalive"),
    JSON.stringify(activeFrame ?? null),
  );

  // ---------- ④ handoff 联动 ----------
  const CWD_H = path.join(tmp, "w-handoff");
  const CWD_H2 = path.join(tmp, "w-handoff2");
  fs.mkdirSync(CWD_H, { recursive: true });
  fs.mkdirSync(CWD_H2, { recursive: true });
  writeSessionFixture("ho-stop", CWD_H2);
  // 4a) Q2 relation 分流：仅 `relation=handoff` 写 handedOffTo 并强制旧会话 inactive；
  //     缺 relation + stopOld:false ⇒ `spawn`（保留纯血缘，旧会话仍按 contract 显示 parked）。
  autoBySession.set("ho-old", detailOf({ parked: true, keepAlive: false, pendingTimers: 1, nextWakeAt: new Date(Date.now() + 3600_000).toISOString() }));
  await hub.registry.open({ id: "ho-old", cwd: CWD_H });
  const beforeRes = await api("GET", "/v1/sessions?live=1");
  const beforeRow = beforeRes.body.sessions.find((r) => r.id === "ho-old");
  check("handoff 前：旧会话 auto parked ⇒ liveness=parked", beforeRow?.liveness === "parked" && beforeRow?.parked === true, JSON.stringify(beforeRow ?? null));
  const BRIEF_A = "交接联动判活测试：缺 relation 且 stopOld:false 时默认推断为 spawn，不写 handedOffTo，旧会话仍按 pi-auto contract 显示 parked。这段简报必须超过四十个字符以便通过 least 校验。";
  const spawnHo = await api("POST", "/v1/handoff", { from: "ho-old", brief: BRIEF_A, goal: "spawn 联动", stopOld: false });
  const afterSpawnRes = await api("GET", "/v1/sessions?live=1");
  const oldAfterSpawn = afterSpawnRes.body.sessions.find((r) => r.id === "ho-old");
  check(
    "缺 relation + stopOld:false ⇒ relation=spawn：不写 handedOffTo，旧会话不强制 inactive（仍 parked）",
    spawnHo.status === 201 && spawnHo.body?.relation === "spawn" && oldAfterSpawn?.liveness === "parked" && oldAfterSpawn?.parked === true && !oldAfterSpawn?.handedOffTo,
    JSON.stringify({ status: spawnHo.status, relation: spawnHo.body?.relation, oldAfter: oldAfterSpawn ? { live: oldAfterSpawn.live, liveness: oldAfterSpawn.liveness, parked: oldAfterSpawn.parked, handedOffTo: oldAfterSpawn.handedOffTo ?? null } : null }),
  );
  const BRIEF_A2 = "交接联动判活测试：显式 relation=handoff 时旧会话已交棒出去之后，liveness 必须强制为 inactive，不得继续显示为待唤醒（parked），哪怕 pi-auto contract 仍说它 parked。这段简报必须超过四十个字符以便通过校验。";
  const ho = await api("POST", "/v1/handoff", { from: "ho-old", brief: BRIEF_A2, goal: "handoff 联动", relation: "handoff" });
  const afterRes = await api("GET", "/v1/sessions?live=1");
  const oldAfter = afterRes.body.sessions.find((r) => r.id === "ho-old");
  const oldDetail = await api("GET", "/v1/sessions/ho-old");
  check(
    "relation=handoff：写 handedOffTo 且旧会话非 active ⇒ liveness 强制 inactive（不得显示待唤醒）",
    ho.status === 201 && ho.body?.relation === "handoff" && oldAfter?.liveness === "inactive" && oldAfter?.parked === false && oldDetail.body?.handedOffTo === ho.body?.id,
    JSON.stringify({ status: ho.status, relation: ho.body?.relation, oldAfter: oldAfter ? { live: oldAfter.live, liveness: oldAfter.liveness, parked: oldAfter.parked } : null, handedOffTo: oldDetail.body?.handedOffTo ?? null }),
  );

  // 4b) stopOld:true ⇒ kickoff 投递成功后真正 stop 旧 live 并移出 live（不只 abort）
  autoBySession.set("ho-stop", detailOf({ parked: false, keepAlive: false, pendingTimers: 0, pendingBg: 0 }));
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
  sse.close();
} finally {
  await hub.close?.();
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
