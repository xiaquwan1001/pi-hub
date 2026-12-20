#!/usr/bin/env node
/**
 * 待唤醒 waiting × contract v2/v3 双读 × `WAITING_GRACE_MS`（plugin-state-sync-r2 LANE-h2 Q4/Q7）。
 *
 * 覆盖：
 *   ① `WAITING_GRACE_MS=30min` 默认值 + env 可配，且**不复用** `PARKED_GRACE_MS=5min`；
 *   ② contract v2/v3 双读：v3 additive `waiting`/`expectWake[]` 归一；v2/缺字段/坏件 fail-open
 *      `waiting:false`/`expectWake:[]`，v2 字段语义逐字段不变；`parked` 并入 waiting；`reasons` 含 `waiting`；
 *      `nextWakeAt` 并入最早 `expectWake[].deadline`；
 *   ③ 统一判据（展示与回收共用 auto-status 归一 detail）：有效 waiting ⇒ `parkedExemptOf` 豁免；
 *      deadline 过期或 `deadline=null` 超 `WAITING_GRACE_MS` ⇒ `isStaleWaiting` 可回收；
 *      与 timer/bg 的 5min stale 分档（不混算）；
 *   ④ registry：有效 waiting 免回收（reap/evictIdle 同一口径）；全部逾期立即 stale 可回收；
 *      阴控：无 waiting 的 `keepAlive=false` 会话仍按 `OFF_IDLE_MS=30s` 回收。
 *
 * `--selftest`（阴性控制，4 类）：waiting 不豁免 / waiting 永不 stale / deadline=null 用 5min 兜底 /
 * v3 不被接受 ⇒ 必红并命中对应断言。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SELF), "..");
const SELFTEST = process.argv.includes("--selftest");
const SRC_DIR = process.env.PI_HUB_AUTO_WAITING_SRC ? path.resolve(process.env.PI_HUB_AUTO_WAITING_SRC) : path.join(REPO, "src");
delete process.env.PI_SUBAGENT_CHILD;

function replaceOnce(src, find, replace, label) {
  if (src.split(find).length !== 2) throw new Error(`坏样本锚点不唯一/不存在：${label} ← ${JSON.stringify(find)}`);
  return src.replace(find, replace);
}

if (SELFTEST) {
  const base = fs.mkdtempSync(path.join(REPO, ".tmp-tests-auto-waiting-selftest-"));
  const MUTANTS = [
    {
      name: "waiting-not-exempt",
      expect: "有效 waiting 免回收",
      file: "auto-status.mjs",
      apply: (t) => replaceOnce(t, "  if (activeExpectWakeOf(detail, now, waitingGraceMs).length > 0) return true;", "  /* mutated */", "auto-status waiting exempt"),
    },
    {
      name: "waiting-never-stale",
      expect: "等待全部逾期",
      file: "auto-status.mjs",
      apply: (t) => replaceOnce(t, "  return activeExpectWakeOf(detail, now, waitingGraceMs).length === 0;", "  return false; /* mutated */", "auto-status stale waiting"),
    },
    {
      name: "deadline-null-uses-5min",
      expect: "deadline=null 兜底 30min",
      file: "auto-status.mjs",
      apply: (t) =>
        replaceOnce(
          t,
          "    if (Number.isFinite(sinceMs) && now - sinceMs <= waitingGraceMs) alive.push(entry);",
          "    if (Number.isFinite(sinceMs) && now - sinceMs <= 5 * 60 * 1000) alive.push(entry); /* mutated */",
          "auto-status waiting grace",
        ),
    },
    {
      name: "v3-not-accepted",
      expect: "v3 contract 双读",
      file: "auto-status.mjs",
      apply: (t) => replaceOnce(t, "export const SUPPORTED_AUTO_CONTRACT_VERSIONS = Object.freeze([1, 2, 3]);", "export const SUPPORTED_AUTO_CONTRACT_VERSIONS = Object.freeze([1, 2]);", "auto contract supported versions"),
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
      const res = spawnSync(process.execPath, [SELF], {
        env: { ...process.env, PI_HUB_AUTO_WAITING_SRC: copy },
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

const config = await import(pathToFileURL(path.join(SRC_DIR, "config.mjs")).href);
const {
  normalizeAutoDetail,
  createAutoStatus,
  parkedExemptOf,
  activeExpectWakeOf,
  isStaleWaiting,
  isStaleParked,
  isRowParked,
  SUPPORTED_AUTO_CONTRACT_VERSIONS,
} = await import(pathToFileURL(path.join(SRC_DIR, "auto-status.mjs")).href);
const { Registry } = await import(pathToFileURL(path.join(SRC_DIR, "registry.mjs")).href);

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const MIN = 60_000;
const OFF_MS = 30_000;
const GRACE_MS = 5 * MIN;
const WAIT_MS = 30 * MIN;
const IDLE_MS = 10 * MIN;
const iso = (msFromNow) => new Date(Date.now() + msFromNow).toISOString();

// ---------- ① 阈值：WAITING_GRACE_MS 默认 30min 可配且独立于 PARKED_GRACE_MS ----------
{
  check(
    "config：WAITING_GRACE_MS 默认 30min，且不等于 PARKED_GRACE_MS(5min)",
    config.WAITING_GRACE_MS === 30 * MIN && config.PARKED_GRACE_MS === 5 * MIN && config.WAITING_GRACE_MS !== config.PARKED_GRACE_MS,
    JSON.stringify({ waiting: config.WAITING_GRACE_MS, parked: config.PARKED_GRACE_MS }),
  );
  const probe = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `const c = await import(${JSON.stringify(pathToFileURL(path.join(SRC_DIR, "config.mjs")).href)}); console.log(JSON.stringify({ waiting: c.WAITING_GRACE_MS }));`],
    { env: { ...process.env, PI_HUB_WAITING_GRACE_MS: "4321" }, encoding: "utf8", timeout: 30_000 },
  );
  check("env 覆盖：PI_HUB_WAITING_GRACE_MS=4321", probe.status === 0 && JSON.parse(probe.stdout.trim()).waiting === 4321, probe.stdout.trim() || probe.stderr.trim());
}

// ---------- ② contract v2/v3 双读 ----------
{
  check(
    "contract 支持表含 v1/v2/v3（v2 消费方兼 v3）",
    SUPPORTED_AUTO_CONTRACT_VERSIONS.includes(1) && SUPPORTED_AUTO_CONTRACT_VERSIONS.includes(2) && SUPPORTED_AUTO_CONTRACT_VERSIONS.includes(3),
    JSON.stringify(SUPPORTED_AUTO_CONTRACT_VERSIONS),
  );

  // v2：无 waiting/expectWake 字段 ⇒ 归一是 false/[]，其余字段逐字段同旧行为
  const v2Next = iso(10 * MIN);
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
        nextWakeAt: v2Next,
      }),
    }),
  });
  const d2 = v2.detail({ pid: 1, sessionId: "s", cwd: "/w" });
  check(
    "v2 行为不变：无 waiting 字段 ⇒ waiting=false / expectWake=[] / reasons 无 waiting，parked 与 nextWakeAt 同旧值",
    v2.status === "ok" &&
      v2.available === true &&
      d2.waiting === false &&
      d2.expectWake.length === 0 &&
      !d2.reasons.includes("waiting") &&
      d2.parked === true &&
      d2.pendingWork === true &&
      d2.inactive === false &&
      d2.nextWakeAt === v2Next &&
      d2.baseNextWakeAt === v2Next,
    JSON.stringify(d2),
  );

  // v3：waiting + expectWake（deadline 早于 contract nextWakeAt）⇒ parked 并入 waiting、reasons 含 waiting、nextWakeAt 取最早
  const v3Deadline = iso(2 * MIN);
  const v3Next = iso(20 * MIN);
  const v3 = createAutoStatus({
    requireImpl: () => ({
      AUTO_API_VERSION: 3,
      describeSession: () => ({
        found: true,
        parked: false, // 故意不给 parked：归一并入 waiting
        keepAlive: false,
        pendingTimers: 0,
        pendingBg: 0,
        pendingWork: false,
        waiting: true,
        inactive: false,
        nextWakeAt: v3Next,
        expectWake: [{ source: "taskboard", since: iso(-MIN), deadline: v3Deadline, ref: "task-9" }],
      }),
    }),
  });
  const d3 = v3.detail({ pid: 1, sessionId: "s", cwd: "/w" });
  check(
    "v3 contract 双读：waiting/expectWake 归一，parked 并入 waiting，reasons 含 waiting，nextWakeAt 取最早 deadline",
    v3.status === "ok" && v3.available === true && d3.waiting === true && d3.parked === true && d3.reasons.includes("waiting") && d3.expectWake.length === 1 && d3.expectWake[0].ref === "task-9" && d3.nextWakeAt === v3Deadline && d3.baseNextWakeAt === v3Next,
    JSON.stringify(d3),
  );
  // 展示口径（isRowParked → impl.parked）与回收共用同一份归一 detail
  check(
    "v3 展示同一口径：isRowParked 用归一 detail（parked=false + waiting=true ⇒ true）",
    isRowParked({ id: "s", pid: 7, cwd: "/w", live: true }, Date.now(), v3) === true && v3.parked({ pid: 7, sessionId: "s", cwd: "/w" }) === true,
  );

  // v3 契约但缺 waiting/expectWake（v2 形状）⇒ fail-open；坏条目丢弃
  const v3NoFields = createAutoStatus({ requireImpl: () => ({ AUTO_API_VERSION: 3, describeSession: () => ({ found: true, parked: false, keepAlive: false, pendingTimers: 0, pendingBg: 0 }) }) });
  const d3NoFields = v3NoFields.detail({ pid: 1, sessionId: "s", cwd: "/w" });
  check(
    "v3 缺 waiting/expectWake（fail-open）：waiting=false / expectWake=[] / parked=false",
    v3NoFields.status === "ok" && d3NoFields.waiting === false && d3NoFields.expectWake.length === 0 && d3NoFields.parked === false,
    JSON.stringify(d3NoFields),
  );
  const v3Bad = createAutoStatus({
    requireImpl: () => ({
      AUTO_API_VERSION: 3,
      describeSession: () => ({
        found: true,
        waiting: true,
        expectWake: [null, "bad", { source: "" }, { source: "mailbox", since: iso(-MIN), deadline: null }, { source: "subagent", since: iso(-MIN), deadline: 42 }],
      }),
    }),
  });
  const d3Bad = v3Bad.detail({ pid: 1, sessionId: "s", cwd: "/w" });
  check(
    "v3 坏条目丢弃：只留合法 source 条目（无 deadline 的归一为 null）",
    d3Bad.expectWake.length === 2 && d3Bad.expectWake.every((e) => typeof e.source === "string" && e.source) && d3Bad.expectWake.find((e) => e.source === "mailbox").deadline === null && d3Bad.expectWake.find((e) => e.source === "subagent").deadline === null,
    JSON.stringify(d3Bad.expectWake),
  );
  // 契约不可用 ⇒ fail-open waiting=false
  const missing = createAutoStatus({ requireImpl: () => { const e = new Error("not found"); e.code = "MODULE_NOT_FOUND"; throw e; } });
  const dMissing = missing.detail({ pid: 1, sessionId: "s", cwd: "/w" });
  check(
    "契约解析不到 ⇒ fail-open waiting=false / expectWake=[] / parked=false",
    missing.available === false && dMissing.waiting === false && dMissing.expectWake.length === 0 && dMissing.parked === false,
    JSON.stringify(dMissing),
  );
}

// ---------- ③ 统一判据（纯函数，展示/回收共用） ----------
{
  const now = Date.now();
  const detailOf = (o = {}) => normalizeAutoDetail({ found: true, ...o });
  const wake = (o) => detailOf({ waiting: true, expectWake: [o] });

  check(
    "activeExpectWakeOf：deadline 未到有效；过期失效；since 不可解析 ⇒ 失效（fail-open）",
    activeExpectWakeOf(wake({ source: "taskboard", since: iso(-MIN), deadline: iso(MIN) }), now, WAIT_MS).length === 1 &&
      activeExpectWakeOf(wake({ source: "taskboard", since: iso(-MIN), deadline: iso(-1) }), now, WAIT_MS).length === 0 &&
      activeExpectWakeOf(wake({ source: "mailbox", since: "", deadline: null }), now, WAIT_MS).length === 0,
  );

  check(
    "deadline=null 兜底 30min：since 10min 仍豁免，31min 才 stale（不是 PARKED_GRACE_MS 5min）",
    activeExpectWakeOf(wake({ source: "mailbox", since: iso(-10 * MIN), deadline: null }), now, WAIT_MS).length === 1 &&
      activeExpectWakeOf(wake({ source: "mailbox", since: iso(-31 * MIN), deadline: null }), now, WAIT_MS).length === 0 &&
      parkedExemptOf(detailOf({ keepAlive: false, waiting: true, expectWake: [{ source: "mailbox", since: iso(-6 * MIN), deadline: null }] }), now, WAIT_MS) === true &&
      isStaleWaiting(detailOf({ keepAlive: false, waiting: true, expectWake: [{ source: "mailbox", since: iso(-6 * MIN), deadline: null }] }), now, WAIT_MS) === false,
  );

  check(
    "parkedExemptOf：有效 waiting 即豁免（keepAlive=false 也算）；stale waiting 不豁免；无条目 v2 沿旧口径",
    parkedExemptOf(detailOf({ keepAlive: false, waiting: true, expectWake: [{ source: "taskboard", since: iso(-MIN), deadline: iso(MIN) }] }), now, WAIT_MS) === true &&
      parkedExemptOf(detailOf({ keepAlive: false, waiting: true, expectWake: [{ source: "taskboard", since: iso(-MIN), deadline: iso(-MIN) }] }), now, WAIT_MS) === false &&
      parkedExemptOf(detailOf({ keepAlive: true, waiting: true, expectWake: [{ source: "taskboard", since: iso(-MIN), deadline: iso(-MIN) }] }), now, WAIT_MS) === true &&
      parkedExemptOf(detailOf({ keepAlive: false, pendingTimers: 0, pendingBg: 0 }), now, WAIT_MS) === false,
  );

  check(
    "isStaleWaiting：全部逾期 ⇒ true；有一条有效 ⇒ false；无条目（v2/数据缺）⇒ false（保守豁免）",
    isStaleWaiting(wake({ source: "mailbox", since: iso(-40 * MIN), deadline: null }), now, WAIT_MS) === true &&
      isStaleWaiting(detailOf({ waiting: true, expectWake: [{ source: "mailbox", since: iso(-40 * MIN), deadline: null }, { source: "taskboard", since: iso(-MIN), deadline: iso(MIN) }] }), now, WAIT_MS) === false &&
      isStaleWaiting(detailOf({ keepAlive: false, pendingTimers: 0 }), now, WAIT_MS) === false,
  );

  // 分档：timer/bg 用 5min（PARKED_GRACE_MS），waiting 用自己的档位，互不混算
  const staleTimerLiveWaiting = detailOf({
    keepAlive: false,
    pendingTimers: 1,
    timerDueAts: [iso(-10 * MIN)],
    waiting: true,
    expectWake: [{ source: "mailbox", since: iso(-MIN), deadline: iso(2 * MIN) }],
  });
  check(
    "分档：timer 逾期 10min 但 waiting 有效 ⇒ isStaleParked=false（有未来唤醒，不误判 stale）",
    isStaleParked(staleTimerLiveWaiting, now, GRACE_MS, WAIT_MS) === false && activeExpectWakeOf(staleTimerLiveWaiting, now, WAIT_MS).length === 1,
  );
  const expiredWaitingFresh = detailOf({
    keepAlive: false,
    waiting: true,
    expectWake: [{ source: "taskboard", since: iso(-MIN), deadline: iso(-MIN) }],
  });
  check(
    "分档：waiting deadline 刚过期 1min ⇒ isStaleWaiting=true（立即 stale），不被 timer/bg 5min 宽限掩盖",
    isStaleWaiting(expiredWaitingFresh, now, WAIT_MS) === true && isStaleParked(expiredWaitingFresh, now, GRACE_MS, WAIT_MS) === false,
  );
}

// ---------- ④ registry 回收（与显示同一口径） ----------
function makeStub({ id, idleMsAgo = 0 }) {
  return {
    id,
    pid: 8100,
    cwd: "/w",
    state: { status: "idle", isStreaming: false, isCompacting: false },
    activeTools: new Map(),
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
    waitingGraceMs: WAIT_MS,
    ...opts,
  });
  const add = (stub) => {
    registry.live.set(stub.id, stub);
    stub.onClose = () => registry.live.delete(stub.id);
    return stub;
  };
  return { registry, add, details };
}

const detailOf = (o = {}) => normalizeAutoDetail({ found: true, ...o });

// 有效 waiting 免回收（reap 与 evictIdle 同一口径）
{
  const details = new Map([
    ["wait-deadline", detailOf({ keepAlive: false, waiting: true, expectWake: [{ source: "taskboard", since: iso(-MIN), deadline: iso(5 * MIN), ref: "t-1" }] })],
    ["wait-null-deadline", detailOf({ keepAlive: false, waiting: true, expectWake: [{ source: "mailbox", since: iso(-10 * MIN), deadline: null }] })],
  ]);
  const { registry, add } = makeRegistry(details);
  for (const id of details.keys()) add(makeStub({ id, idleMsAgo: IDLE_MS * 3 }));
  const reaped = registry.reap(IDLE_MS);
  check(
    "有效 waiting 免回收：reap 不回收（deadline 未到 / deadline=null 未超 30min），evictIdle 也不淘汰",
    reaped === 0 && registry.live.size === 2 && registry.evictIdle(IDLE_MS) === null && registry.live.size === 2,
    `reaped=${reaped} live=[${[...registry.live.keys()]}]`,
  );
}

// 全部逾期 ⇒ stale waiting 可回收（即便 lastActivity 很新）；还有一条有效就保留
{
  const details = new Map([
    ["wait-expired", detailOf({ keepAlive: false, waiting: true, expectWake: [{ source: "taskboard", since: iso(-10 * MIN), deadline: iso(-1000) }] })],
    ["wait-null-expired", detailOf({ keepAlive: false, waiting: true, expectWake: [{ source: "mailbox", since: iso(-31 * MIN), deadline: null }] })],
    ["wait-half-expired", detailOf({ keepAlive: false, waiting: true, expectWake: [{ source: "mailbox", since: iso(-40 * MIN), deadline: null }, { source: "taskboard", since: iso(-MIN), deadline: iso(MIN) }] })],
  ]);
  const { registry, add } = makeRegistry(details);
  for (const id of details.keys()) add(makeStub({ id, idleMsAgo: 1000 }));
  const reaped = registry.reap(IDLE_MS);
  check(
    "等待全部逾期（deadline 过期 / deadline=null 超 WAITING_GRACE_MS）⇒ stale 可回收；只要还有一条有效就保留",
    reaped === 2 && !registry.live.has("wait-expired") && !registry.live.has("wait-null-expired") && registry.live.has("wait-half-expired"),
    `reaped=${reaped} live=[${[...registry.live.keys()]}]`,
  );
}

// waitingGraceMs 可注入（默认 30min，测试覆盖成 1s）
{
  const details = new Map([
    ["wait-inj-fresh", detailOf({ keepAlive: false, waiting: true, expectWake: [{ source: "mailbox", since: new Date(Date.now() - 500).toISOString(), deadline: null }] })],
    ["wait-inj-stale", detailOf({ keepAlive: false, waiting: true, expectWake: [{ source: "mailbox", since: new Date(Date.now() - 2000).toISOString(), deadline: null }] })],
  ]);
  const { registry, add } = makeRegistry(details, { waitingGraceMs: 1000 });
  for (const id of details.keys()) add(makeStub({ id, idleMsAgo: 1000 }));
  const reaped = registry.reap(IDLE_MS);
  check(
    "waitingGraceMs 可注入：waitingGraceMs=1000 时 2s 前 since 算 stale 可回收，0.5s 前保留",
    reaped === 1 && !registry.live.has("wait-inj-stale") && registry.live.has("wait-inj-fresh"),
    `reaped=${reaped} live=[${[...registry.live.keys()]}]`,
  );
}

// 阴控：无 waiting 的 keepAlive=false 会话仍按 OFF_IDLE_MS(30s) 回收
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
    "阴控：无 waiting 的 keepAlive=false 会话仍按 OFF_IDLE_MS(30s) 回收（10s 保留 / 31s 回收），不被 waiting 逻辑误豁免",
    reaped === 1 && !registry.live.has("off-stale") && registry.live.has("off-fresh") && stale.stops.includes("idle") && fresh.stops.length === 0,
    `reaped=${reaped} live=[${[...registry.live.keys()]}]`,
  );
}

// 阴控 2：v2 形状（无 waiting）的 keepAlive=false 不被 stale waiting 误伤；keepAlive 无时间信息仍永久豁免
{
  const details = new Map([
    ["v2-off", detailOf({ keepAlive: false, pendingTimers: 0, pendingBg: 0, nextWakeAt: null })],
    ["v2-keep", detailOf({ keepAlive: true, idleDueAt: null, pendingTimers: 0, pendingBg: 0 })],
  ]);
  const { registry, add } = makeRegistry(details);
  for (const id of details.keys()) add(makeStub({ id, idleMsAgo: IDLE_MS * 5 }));
  const reaped = registry.reap(IDLE_MS);
  check(
    "v2 回归：无 expectWake ⇒ 无 stale waiting 误判（off 会话回收，keepAlive 无时间信息仍永久豁免）",
    reaped === 1 && !registry.live.has("v2-off") && registry.live.has("v2-keep") && isStaleWaiting(details.get("v2-keep"), Date.now(), WAIT_MS) === false,
    `reaped=${reaped} live=[${[...registry.live.keys()]}]`,
  );
}

if (failures) {
  console.log(`\nAUTO-WAITING: FAIL (${failures})`);
  process.exit(1);
}
console.log("\nAUTO-WAITING: PASS");
process.exit(0);
