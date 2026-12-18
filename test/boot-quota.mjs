#!/usr/bin/env node
/**
 * test/boot-quota.mjs —— `pi-hub boot` 的**统计与配额**层（2026-12-12 新增）。
 *
 * 判据三层，全部纯函数 + 注入时间/注入文件，不碰真会话库、不碰网络、不 spawn 会话：
 *   1. `quotaDecision()`：日 kickoff 次数 / 日成本两个维度的允许/拒绝与 reason；
 *   2. `boot-state.json` v2 的日计数账（`readBootLedger` / `recordKickoff` / `pruneDays` / `kickoffsToday`）
 *      以及 v1 兼容（升级不丢 runs）；
 *   3. `planBootSessions()` 里的挂点：配额在 `expired` 之后、`too_many_live` 之前，且条目 `quota` 覆盖全局 `limits`；
 *   4. `costTodayByCwd()`：只算「本地零点之后」的 assistant 消息成本，坏文件只计数不炸。
 *
 * 阴性控制（证明这些判据会红，不是恒绿）：
 *   - 把 `>=` 写成 `>`，第 5 次 kickoff 仍会放行 ⇒ 「累计到上限就停」必红；
 *   - 成本读数缺失（`null`）若被当成「超了」，第 4 组「量不到不拦」用例必红；
 *   - 日计数若跨天不复位（不看 `localDateKey`），「昨天 5 次不影响今天」必红。
 */
import assert from "node:assert/strict";

const {
  BootConfigError,
  BOOT_DAY_KEEP,
  bootStateContent,
  effectiveLimits,
  kickoffsToday,
  localDateKey,
  localDayStartMs,
  normalizeLimits,
  parseBootConfig,
  planBootSessions,
  pruneDays,
  quotaDecision,
  readBootLedger,
  recordKickoff,
} = await import("../src/boot.mjs");
const { costFromSessionFile, costTodayByCwd } = await import("../src/boot-cost.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const checkEq = (name, actual, expected) =>
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`);
const throwsBootConfig = (name, fn) => {
  try {
    fn();
    check(name, false, "没有抛 BootConfigError");
  } catch (err) {
    check(name, err instanceof BootConfigError, `抛的是 ${err?.name}`);
  }
};

// ---------- 1. 配额归一化 ----------
{
  checkEq("limits 缺省 ⇒ 两个维度都不限", normalizeLimits(undefined), { kickoffsPerDay: null, costPerDayUsd: null });
  checkEq("limits 空对象 ⇒ 不限", normalizeLimits({}), { kickoffsPerDay: null, costPerDayUsd: null });
  checkEq("limits 两个维度都收", normalizeLimits({ kickoffsPerDay: 5, costPerDayUsd: 1.5 }), {
    kickoffsPerDay: 5,
    costPerDayUsd: 1.5,
  });
  throwsBootConfig("kickoffsPerDay=0 是配置错误（要「不拉」请用 enabled:false）", () => normalizeLimits({ kickoffsPerDay: 0 }));
  throwsBootConfig("kickoffsPerDay=2.5 是配置错误", () => normalizeLimits({ kickoffsPerDay: 2.5 }));
  throwsBootConfig("costPerDayUsd 负数/NaN 是配置错误", () => normalizeLimits({ costPerDayUsd: -1 }));
  throwsBootConfig("limits 写成数组是配置错误", () => normalizeLimits([]));

  checkEq(
    "条目 quota 按字段覆盖全局 limits（没写的字段继续用全局）",
    effectiveLimits({ kickoffsPerDay: 5, costPerDayUsd: 3 }, { kickoffsPerDay: 2 }),
    { kickoffsPerDay: 2, costPerDayUsd: 3 },
  );
  checkEq("条目 quota 全空 ⇒ 全局原样", effectiveLimits({ kickoffsPerDay: 5 }, {}), { kickoffsPerDay: 5, costPerDayUsd: null });

  // 配置层：根 limits + 每条的 quota 都要经过同一套校验；坏值在 parse 阶段就 exit 2。
  const cfg = parseBootConfig(
    JSON.stringify({
      version: 1,
      limits: { kickoffsPerDay: 5 },
      sessions: [{ cwd: "/a" }, { cwd: "/b", quota: { kickoffsPerDay: 2 } }],
    }),
  );
  checkEq("parse：无 quota 的条目拿到全局上限", cfg.sessions[0].limits, { kickoffsPerDay: 5, costPerDayUsd: null });
  checkEq("parse：有 quota 的条目覆盖上限", cfg.sessions[1].limits, { kickoffsPerDay: 2, costPerDayUsd: null });
  throwsBootConfig("parse：条目 quota 坏值 ⇒ BootConfigError", () =>
    parseBootConfig(JSON.stringify({ sessions: [{ cwd: "/a", quota: { kickoffsPerDay: -3 } }] })),
  );
}

// ---------- 2. quotaDecision ----------
{
  const limits = { kickoffsPerDay: 5, costPerDayUsd: 2 };
  checkEq("没到上限 ⇒ ok", quotaDecision({ limits, kickoffsToday: 4 }).reason, "ok");
  checkEq("第 5 次就已经到线 ⇒ quota_kickoffs（累计到上限就停，不是还要再拉一次）", quotaDecision({ limits, kickoffsToday: 5 }).reason, "quota_kickoffs");
  checkEq("没配上限 ⇒ 永不拦", quotaDecision({ limits: {}, kickoffsToday: 99, costTodayUsd: 1e9 }).allowed, true);
  checkEq("成本到线 ⇒ quota_cost", quotaDecision({ limits, kickoffsToday: 0, costTodayUsd: 2 }).reason, "quota_cost");
  checkEq("成本没读数（null）⇒ 不拦（量不到 ≠ 超了）", quotaDecision({ limits, kickoffsToday: 0, costTodayUsd: null }).reason, "ok");
  checkEq("两个都超 ⇒ 先报 kickoff 次数（本地账必得，比 I/O 读数更可信）", quotaDecision({ limits, kickoffsToday: 5, costTodayUsd: 9 }).reason, "quota_kickoffs");
  const denied = quotaDecision({ limits, kickoffsToday: 5, costTodayUsd: 0.25 });
  checkEq("拒绝时把读数与上限一起带出来（journal 要对账）", [denied.kickoffsToday, denied.costTodayUsd, denied.limit], [5, 0.25, limits]);
}

// ---------- 3. 日计时账（boot-state.json v2） ----------
{
  const day = new Date(2026, 11, 12, 14, 30);
  checkEq("localDateKey 用本地时区", localDateKey(day), "2026-12-12");
  checkEq("localDayStartMs 是本地零点（不是 UTC 零点）", new Date(localDayStartMs(day)).getHours(), 0);
  checkEq("localDayStartMs 的日期就是当天", new Date(localDayStartMs(day)).getDate(), 12);

  let days = {};
  for (let i = 0; i < 5; i++) days = recordKickoff(days, "/proj", day);
  checkEq("recordKickoff：同一项目累加到 5", kickoffsToday({ days }, "/proj", day), 5);
  checkEq("recordKickoff 不改入参（纯函数）", days["/proj"], undefined);
  checkEq("昨天 5 次不影响今天（跨天按本地日期复位）", kickoffsToday({ days }, "/proj", new Date(2026, 11, 13, 9, 0)), 0);
  checkEq("不同项目各记各的", kickoffsToday({ days }, "/other", day), 0);

  // prune：只留最近 BOOT_DAY_KEEP 天
  let many = {};
  for (let i = 1; i <= BOOT_DAY_KEEP + 3; i++) many[`2026-11-${String(i).padStart(2, "0")}`] = { "/p": { kickoffs: 1 } };
  const pruned = pruneDays(many);
  checkEq(`pruneDays 只留最近 ${BOOT_DAY_KEEP} 天`, Object.keys(pruned).length, BOOT_DAY_KEEP);
  check("pruneDays 留的是最新的（最早的天被丢掉）", !("2026-11-01" in pruned) && "2026-11-10" in pruned);

  // v2 往返 + v1 兼容
  const text = bootStateContent(new Map([["/p|boot", 1_700_000_000_000]]), days);
  const data = JSON.parse(text);
  checkEq("v2 正文同时带 runs 与 days", [typeof data.runs, data.days?.["2026-12-12"]?.["/proj"]?.kickoffs], ["object", 5]);
  const back = readBootLedger("/x", { readFile: () => text });
  checkEq("v2 读回：runs 与 days 都在", [back.ok, back.runs.get("/p|boot"), back.days["2026-12-12"]["/proj"].kickoffs], [
    true,
    1_700_000_000_000,
    5,
  ]);
  const v1 = readBootLedger("/x", {
    readFile: () => JSON.stringify({ version: 1, runs: { "/p|boot": "2026-12-12T00:00:00.000Z" } }),
  });
  checkEq("v1 状态文件仍能读（升级不丢去重时间）", [v1.ok, v1.version, v1.runs.size, Object.keys(v1.days).length], [true, 1, 1, 0]);
  const broken = readBootLedger("/x", { readFile: () => "{坏" });
  checkEq("坏 JSON ⇒ ok=false 且空账（上层只 warn，不因此拒跑）", [broken.ok, broken.runs.size], [false, 0]);
  const future = readBootLedger("/x", { readFile: () => JSON.stringify({ version: 99, runs: { "/p": new Date().toISOString() } }) });
  checkEq("不认识的版本 ⇒ ok=false（不假装读到）", future.ok, false);
}

// ---------- 4. planBootSessions 的挂点 ----------
{
  const nowMs = new Date(2026, 11, 12, 10, 0).getTime();
  const item = (over = {}) => ({
    cwd: "/proj",
    name: null,
    model: null,
    prompt: null,
    enabled: true,
    maxAgeHours: 24,
    at: null,
    every: null,
    windowMinutes: 10,
    limits: { kickoffsPerDay: 5, costPerDayUsd: null },
    ...over,
  });
  const run = (opts = {}) =>
    planBootSessions({
      sessions: [item(opts.itemOver)],
      nowMs,
      latestActivity: new Map([["/proj", nowMs]]),
      existsDir: () => true,
      realpath: (p) => p,
      ...opts,
    }).decisions[0];

  checkEq("今日 4 次 ⇒ 还拉", run({ kickoffs: new Map([["/proj", 4]]) }).action, "open");
  checkEq("今日 5 次 ⇒ 停（quota_kickoffs）", run({ kickoffs: new Map([["/proj", 5]]) }).reason, "quota_kickoffs");
  checkEq("配额拒绝也把读数落进 decision（quota.kickoffsToday）", run({ kickoffs: new Map([["/proj", 7]]) }).quota.kickoffsToday, 7);
  checkEq(
    "条目没配成本上限 ⇒ 有成本读数也不拦",
    run({ kickoffs: new Map(), costByCwd: new Map([["/proj", 100]]) }).action,
    "open",
  );
  checkEq(
    "配了成本上限且到线 ⇒ quota_cost",
    run({ itemOver: { limits: { kickoffsPerDay: null, costPerDayUsd: 1 } }, costByCwd: new Map([["/proj", 1.2]]) }).reason,
    "quota_cost",
  );
  checkEq(
    "已 live 的会话报 live（配额不该改写「它本来就在跑」这个事实）",
    planBootSessions({
      sessions: [item()],
      live: [{ cwd: "/proj" }],
      nowMs,
      latestActivity: new Map([["/proj", nowMs]]),
      existsDir: () => true,
      realpath: (p) => p,
      kickoffs: new Map([["/proj", 9]]),
    }).decisions[0].reason,
    "live",
  );
  checkEq(
    "配额先于 too_many_live（本项目自己的硬上限比全局排队更该报）",
    planBootSessions({
      sessions: [item({ cwd: "/a" }), item({ cwd: "/b" })],
      live: [{ cwd: "/already-live" }],
      maxLive: 1,
      nowMs,
      latestActivity: new Map(),
      existsDir: () => true,
      realpath: (p) => p,
      kickoffs: new Map([["/a", 5]]),
    }).decisions.map((d) => d.reason),
    ["quota_kickoffs", "too_many_live"],
  );
  checkEq(
    "过期条目仍报 expired（配额不掩盖「这个项目 24h 没动」）",
    planBootSessions({
      sessions: [item()],
      nowMs,
      latestActivity: new Map([["/proj", nowMs - 48 * 3_600_000]]),
      existsDir: () => true,
      realpath: (p) => p,
      kickoffs: new Map([["/proj", 99]]),
    }).decisions[0].reason,
    "expired",
  );
}

// ---------- 5. 成本实测（costFromSessionFile / costTodayByCwd） ----------
{
  const dayStart = new Date(2026, 11, 12, 0, 0).getTime();
  const line = (ts, role, cost, extra = {}) =>
    JSON.stringify({
      type: "message",
      timestamp: ts,
      message: { role, ...(cost === null ? {} : { usage: { cost: { total: cost } } }), ...extra },
    });
  const jsonl = [
    JSON.stringify({ type: "session", version: 3, timestamp: new Date(dayStart - 3_600_000).toISOString(), cwd: "/proj" }),
    line(new Date(dayStart - 60_000).toISOString(), "assistant", 9.99), // 昨天的：不算
    line(new Date(dayStart + 60_000).toISOString(), "assistant", 0.25), // 今天的：算
    line(new Date(dayStart + 120_000).toISOString(), "user", 5), // 非 assistant：不算
    line(new Date(dayStart + 180_000).toISOString(), "assistant", null), // 没有 usage：不算
    line(new Date(dayStart + 240_000).toISOString(), "assistant", 0.5), // 今天的：算
    '{"type":"message","timestamp":', // 坏行：跳过，不炸
  ].join("\n");

  const one = costFromSessionFile("/x/s.jsonl", dayStart, { readFile: () => jsonl });
  checkEq("costFromSessionFile：只累加「零点之后 + assistant + 有 cost」", [one.costUsd, one.messages], [0.75, 2]);
  checkEq("costFromSessionFile：读不了 ⇒ null（调用方计数不炸）", costFromSessionFile("/x/nope", dayStart, {
    readFile: () => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    },
  }), null);

  const rows = [
    { cwd: "/proj", file: "/x/today-1.jsonl", updatedAtMs: dayStart + 300_000 },
    { cwd: "/proj", file: "/x/today-2.jsonl", updatedAtMs: dayStart + 400_000 },
    { cwd: "/proj", file: "/x/yesterday.jsonl", updatedAtMs: dayStart - 60_000 }, // 今天没动过：不扫
    { cwd: "/other", file: "/x/other.jsonl", updatedAtMs: dayStart + 300_000 },
  ];
  const files = {
    "/x/today-1.jsonl": jsonl,
    "/x/today-2.jsonl": line(new Date(dayStart + 400_000).toISOString(), "assistant", 0.25),
    "/x/other.jsonl": line(new Date(dayStart + 300_000).toISOString(), "assistant", 1),
  };
  const readFile = (file) => {
    if (!(file in files)) throw new Error("ENOENT");
    return files[file];
  };
  const all = costTodayByCwd({ sinceMs: dayStart, rows, readFile, realpath: (p) => p });
  checkEq("costTodayByCwd：按 realpath 汇总多个会话", [all.byCwd.get("/proj"), all.byCwd.get("/other")], [1, 1]);
  checkEq("costTodayByCwd：只扫今天动过的会话（yesterday 不进 sessions 计数）", all.sessions, 3);
  const onlyProj = costTodayByCwd({ sinceMs: dayStart, rows, readFile, realpath: (p) => p, only: new Set(["/proj"]) });
  checkEq("costTodayByCwd：only 集合过滤掉无配额的项目", [onlyProj.byCwd.has("/other"), onlyProj.byCwd.get("/proj")], [false, 1]);
  const withBad = costTodayByCwd({
    sinceMs: dayStart,
    rows: [{ cwd: "/proj", file: "/x/missing.jsonl", updatedAtMs: dayStart + 1 }],
    readFile,
    realpath: (p) => p,
  });
  checkEq("costTodayByCwd：读不了的文件只计数，不炸", [withBad.unreadable, withBad.byCwd.size], [1, 0]);
}

console.log(failures === 0 ? "BOOT-QUOTA: OK" : `BOOT-QUOTA: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
