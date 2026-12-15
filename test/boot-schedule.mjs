#!/usr/bin/env node
/**
 * src/boot.mjs 的**预约层**单测（R11 契约 A：`at` / `every` / `windowMinutes` / 去重状态 / tick 分流）。
 *
 * 为什么全是纯函数 + 注入时间：判定真源就是 `scheduleDecision(item, nowMs, lastRunMs)`，
 * 它不碰磁盘/网络/`Date.now()`；这里用绝对毫秒摆出每一条边界，不睡觉、不依赖真的 timer。
 *
 * 阴性控制（证明判据会红，不是恒绿）：
 *   - 窗口按「绝对毫秒」比，不是「同日同分」：23:59 + 10min 的跨零点用例，把比较改成同日同分必红；
 *   - 补跑上界是 23h（不是 24h）：23h+1min 必须 expired_at；
 *   - `at` 与 `every` 并存、`windowMinutes` 0/121 必须在 parse 阶段就 BootConfigError。
 */
const {
  AT_CATCH_UP_MS,
  BOOT_STATE_VERSION,
  BootConfigError,
  MAX_WINDOW_MINUTES,
  MIN_WINDOW_MINUTES,
  DEFAULT_WINDOW_MINUTES,
  bootStateContent,
  bootTickOf,
  cronMatches,
  parseAtLocal,
  parseBootConfig,
  parseCronSchedule,
  planBootSessions,
  readBootState,
  scheduleDecision,
  writeBootState,
} = await import("../src/boot.mjs");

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
    check(name, err instanceof BootConfigError, `${err?.name}: ${err?.message}`);
  }
};
const decide = (item, nowMs, lastRunMs = null) => scheduleDecision(item, nowMs, lastRunMs);

// ---------- 0. 常量 ----------
checkEq("常量：默认 window=10 / 范围 1-120 / 补跑上界 23h", [DEFAULT_WINDOW_MINUTES, MIN_WINDOW_MINUTES, MAX_WINDOW_MINUTES, AT_CATCH_UP_MS], [
  10,
  1,
  120,
  23 * 3_600_000,
]);

// ---------- 1. 无字段 = ok（R10 语义不变） ----------
{
  const now = new Date(2026, 11, 11, 9, 0).getTime();
  checkEq("① 无 at/every ⇒ {run:true, reason:ok}", decide({ cwd: "/a" }, now), { run: true, reason: "ok" });
  checkEq("① 无字段时 lastRun 也不影响（不参与去重）", decide({ cwd: "/a", windowMinutes: 10 }, now, now - 60_000), {
    run: true,
    reason: "ok",
  });
}

// ---------- 2. at：未到 / 窗口内 / 窗口内已跑 / 补跑 / 过期 ----------
{
  const at = "2026-12-11T09:00";
  const atMs = new Date(2026, 11, 11, 9, 0).getTime();
  checkEq("② at 未到（早 1 min）⇒ not_due", decide({ cwd: "/a", at }, atMs - 60_000), { run: false, reason: "not_due" });
  checkEq("③ at 到点那一分钟 ⇒ ok", decide({ cwd: "/a", at }, atMs), { run: true, reason: "ok" });
  checkEq("③ at 窗口末（+9min，window=10）⇒ ok", decide({ cwd: "/a", at }, atMs + 9 * 60_000), { run: true, reason: "ok" });
  checkEq("③ at 窗口边界（+10min）⇒ 出窗口但仍在补跑期 ⇒ ok", decide({ cwd: "/a", at }, atMs + 10 * 60_000), { run: true, reason: "ok" });
  checkEq(
    "④ at 窗口内且 state 已记录（timer 第二次触发）⇒ ran_recently",
    decide({ cwd: "/a", at }, atMs + 5 * 60_000, atMs + 2 * 60_000),
    { run: false, reason: "ran_recently" },
  );
  checkEq(
    "④ at 已过窗口但本次已跑过（lastRun>=at，且远超 window）⇒ 不再补跑",
    decide({ cwd: "/a", at }, atMs + 3 * 3_600_000, atMs + 2 * 60_000),
    { run: false, reason: "ran_recently" },
  );
  checkEq(
    "④ at 已过窗口 + 上次跑的是**上一个** at（lastRun<at）⇒ 补跑一次 ok",
    decide({ cwd: "/a", at }, atMs + 3 * 3_600_000, atMs - 20 * 3_600_000),
    { run: true, reason: "ok" },
  );
  checkEq("⑤ at 过窗口 +22h59m ⇒ 仍补跑（ok）", decide({ cwd: "/a", at }, atMs + AT_CATCH_UP_MS - 60_000), { run: true, reason: "ok" });
  checkEq("⑤ at 过窗口 23h 整 ⇒ 仍补跑（上界闭区间）", decide({ cwd: "/a", at }, atMs + AT_CATCH_UP_MS), { run: true, reason: "ok" });
  checkEq("⑤ at 过窗口 23h+1min ⇒ expired_at", decide({ cwd: "/a", at }, atMs + AT_CATCH_UP_MS + 60_000), {
    run: false,
    reason: "expired_at",
  });
  checkEq("⑤ at 过窗口 24h ⇒ expired_at（不是 24h 才过期）", decide({ cwd: "/a", at }, atMs + 24 * 3_600_000), {
    run: false,
    reason: "expired_at",
  });
}

// ---------- 3. 跨零点：23:59 + 10min，次日 00:05 必须仍 ok ----------
{
  const atMs = new Date(2026, 11, 11, 23, 59).getTime();
  const next005 = new Date(2026, 11, 12, 0, 5).getTime();
  checkEq("⑥ 跨零点（at=23:59 window=10，次日 00:05）⇒ ok", decide({ cwd: "/a", at: "2026-12-11T23:59" }, next005), {
    run: true,
    reason: "ok",
  });
  const next009 = new Date(2026, 11, 12, 0, 9).getTime();
  checkEq("⑥ 跨零点窗口末（次日 00:09）⇒ 仍 ok", decide({ cwd: "/a", at: "2026-12-11T23:59" }, next009), { run: true, reason: "ok" });
  checkEq("⑥ 跨零点前一刻（23:58）⇒ not_due", decide({ cwd: "/a", at: "2026-12-11T23:59" }, atMs - 60_000), {
    run: false,
    reason: "not_due",
  });
}

// ---------- 4. every：命中 / 不命中 / 同窗口重复 ----------
{
  const monday9 = new Date(2026, 11, 14, 9, 0).getTime(); // 2026-12-14 是周一
  const item = { cwd: "/a", every: "0 9 * * 1-5" };
  check("前置：2026-12-14 09:00 是周一 9 点", new Date(monday9).getDay() === 1);
  checkEq("⑦ every 命中 ⇒ ok", decide(item, monday9), { run: true, reason: "ok" });
  checkEq("⑦ every 命中但 state 在 window 内跑过 ⇒ ran_recently", decide(item, monday9, monday9 - 4 * 60_000), {
    run: false,
    reason: "ran_recently",
  });
  checkEq("⑦ every 命中且距上次刚好 window（10min）⇒ ok（窗口外）", decide(item, monday9, monday9 - 10 * 60_000), {
    run: true,
    reason: "ok",
  });
  checkEq("⑦ every 不命中（09:05）⇒ not_due", decide(item, monday9 + 5 * 60_000), { run: false, reason: "not_due" });
  checkEq("⑦ every 不命中（周六 9 点）⇒ not_due", decide(item, new Date(2026, 11, 19, 9, 0).getTime()), {
    run: false,
    reason: "not_due",
  });
  // 周日 0 与 7 两种写法等价
  const sunday9 = new Date(2026, 11, 13, 9, 0).getTime();
  check("前置：2026-12-13 是周日", new Date(sunday9).getDay() === 0);
  checkEq("⑦ 周字段 0 与 7 都命中周日", [decide({ cwd: "/a", every: "0 9 * * 0" }, sunday9).run, decide({ cwd: "/a", every: "0 9 * * 7" }, sunday9).run], [
    true,
    true,
  ]);
}

// ---------- 5. cron 解析器自身的边界 ----------
{
  const every15 = parseCronSchedule("*/15 * * * *");
  checkEq("cron */15 命中 :00/:15/:30/:45", [0, 15, 30, 45, 60].map((m) => every15.minutes.has(m)), [true, true, true, true, false]);
  const range = parseCronSchedule("0 9-11 * * *");
  checkEq("cron 9-11 命中 9/10/11", [8, 9, 10, 11, 12].map((h) => range.hours.has(h)), [false, true, true, true, false]);
  const workdays = parseCronSchedule("0 9 * * 1-5");
  checkEq("cron 周一..周五匹配", [0, 1, 2, 3, 4, 5, 6].map((d) => cronMatches(workdays, new Date(2026, 11, 13 + d, 9, 0))), [
    false,
    true,
    true,
    true,
    true,
    true,
    false,
  ]);
  // 日与周同时受限 ⇒ cron 惯例取「或」（`0 9 1 * 1`：每月 1 号 **或** 每周一）
  const both = parseCronSchedule("0 9 1 * 1");
  checkEq("cron 日+周同时受限 ⇒ 或语义（1 号 或 周一）", [cronMatches(both, new Date(2026, 11, 1, 9, 0)), cronMatches(both, new Date(2026, 11, 7, 9, 0)), cronMatches(both, new Date(2026, 11, 8, 9, 0))], [true, true, false]);
  throwsBootConfig("cron 段数不对（4 段）⇒ BootConfigError", () => parseCronSchedule("0 9 * *"));
  throwsBootConfig("cron 越界（60 分）⇒ BootConfigError", () => parseCronSchedule("60 9 * * *"));
  throwsBootConfig("cron 步长 0 ⇒ BootConfigError", () => parseCronSchedule("*/0 * * * *"));
  throwsBootConfig("cron 非数字 ⇒ BootConfigError", () => parseCronSchedule("a 9 * * *"));
}

// ---------- 6. at 解析 ----------
{
  checkEq("at 解析按本地时区（无偏移）", parseAtLocal("2026-12-11T09:00"), new Date(2026, 11, 11, 9, 0).getTime());
  throwsBootConfig("at 缺秒与否都必须严格 YYYY-MM-DDTHH:MM（带秒 ⇒ 错）", () => parseAtLocal("2026-12-11T09:00:00"));
  throwsBootConfig("at 不存在的日期（02-31）⇒ BootConfigError", () => parseAtLocal("2026-02-31T09:00"));
  throwsBootConfig("at 小时越界（24:00）⇒ BootConfigError", () => parseAtLocal("2026-12-11T24:00"));
}

// ---------- 7. parse 阶段就必须拦的配置错误 ----------
{
  throwsBootConfig(
    "⑧ at 与 every 并存 ⇒ BootConfigError",
    () => parseBootConfig(JSON.stringify({ version: 1, sessions: [{ cwd: "/abs/a", at: "2026-12-11T09:00", every: "0 9 * * *" }] })),
  );
  throwsBootConfig(
    "⑨ windowMinutes=0 ⇒ BootConfigError",
    () => parseBootConfig(JSON.stringify({ version: 1, sessions: [{ cwd: "/abs/a", at: "2026-12-11T09:00", windowMinutes: 0 }] })),
  );
  throwsBootConfig(
    "⑨ windowMinutes=121 ⇒ BootConfigError",
    () => parseBootConfig(JSON.stringify({ version: 1, sessions: [{ cwd: "/abs/a", at: "2026-12-11T09:00", windowMinutes: 121 }] })),
  );
  throwsBootConfig(
    "⑨ windowMinutes 非整数 ⇒ BootConfigError",
    () => parseBootConfig(JSON.stringify({ version: 1, sessions: [{ cwd: "/abs/a", at: "2026-12-11T09:00", windowMinutes: 5.5 }] })),
  );
  throwsBootConfig(
    "at 格式坏 ⇒ BootConfigError（parse 阶段，不留到运行时）",
    () => parseBootConfig(JSON.stringify({ version: 1, sessions: [{ cwd: "/abs/a", at: "明天九点" }] })),
  );
  // 合法配置的归一化结果
  const cfg = parseBootConfig(
    JSON.stringify({
      version: 1,
      sessions: [
        { cwd: "/abs/a", at: "2026-12-11T09:00", windowMinutes: 30 },
        { cwd: "/abs/b", every: "0 9 * * 1-5" },
        { cwd: "/abs/c" },
      ],
    }),
  );
  checkEq(
    "合法配置归一化：at/every/windowMinutes 三项显式落地",
    [cfg.sessions[0].at, cfg.sessions[0].windowMinutes, cfg.sessions[1].every, cfg.sessions[1].windowMinutes, cfg.sessions[2].at, cfg.sessions[2].every],
    ["2026-12-11T09:00", 30, "0 9 * * 1-5", DEFAULT_WINDOW_MINUTES, null, null],
  );
  checkEq("bootTickOf：有 at ⇒ schedule / 无字段 ⇒ boot", [bootTickOf(cfg.sessions[0]), bootTickOf(cfg.sessions[2])], ["schedule", "boot"]);
}

// ---------- 8. 去重状态文件（boot-state.json） ----------
{
  check("state 正文格式 {version:<当前>,runs:{<key>:ISO8601}}（v1 也能读）", (() => {
    const runs = new Map([
      ["/b", 1000],
      ["/a", 2000],
    ]);
    const text = bootStateContent(runs);
    const data = JSON.parse(text);
    return (
      data.version === BOOT_STATE_VERSION &&
      data.runs["/a"] === new Date(2000).toISOString() &&
      data.runs["/b"] === new Date(1000).toISOString() &&
      text.indexOf('"/a"') < text.indexOf('"/b"')
    );
  })());
  const missing = readBootState("/nonexistent/boot-state.json");
  checkEq("state 不存在 ⇒ 空表（不报错）", [missing.size], [0]);
  checkEq(
    "state 是坏 JSON ⇒ 空表（去重不能挡住开机拉起）",
    [readBootState("/x", { readFile: () => "{坏" }).size],
    [0],
  );
  checkEq(
    "state 版本不对 ⇒ 空表",
    [readBootState("/x", { readFile: () => JSON.stringify({ version: 99, runs: { "/a": new Date().toISOString() } }) }).size],
    [0],
  );
  const roundTrip = readBootState("/x", {
    readFile: () => bootStateContent(new Map([["/a", 1_700_000_000_000]])),
  });
  checkEq("state 读回：时间戳可还原成毫秒", [roundTrip.get("/a")], [1_700_000_000_000]);
  // 写失败要抛（CLI 只记一行 warn，不改退出码）
  let threw = false;
  try {
    writeBootState("/x/boot-state.json", new Map([["/a", 1]]), {
      mkdirSync: () => {},
      writeFile: () => {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      },
    });
  } catch {
    threw = true;
  }
  check("state 写失败 ⇒ 抛出去（CLI 记 BOOT warn state_write_failed）", threw);
}

// ---------- 9. 判定链集成：预约层在 live 之前，tick 分流 ----------
{
  const now = new Date(2026, 11, 11, 9, 0).getTime();
  const atMs = now;
  const sessions = [
    { cwd: "/booty", name: null, model: null, prompt: null, enabled: true, maxAgeHours: 24, at: null, every: null, windowMinutes: 10 },
    {
      cwd: "/sched",
      name: null,
      model: null,
      prompt: null,
      enabled: true,
      maxAgeHours: 24,
      at: "2026-12-11T09:00",
      every: null,
      windowMinutes: 10,
    },
  ];
  const base = { sessions, nowMs: now, existsDir: () => true, realpath: (p) => p, latestActivity: new Map() };
  checkEq(
    "--tick boot 只判无字段条目（at 条目不出现在清单）",
    [planBootSessions({ ...base, tick: "boot" }).decisions.map((d) => d.cwd)],
    [["/booty"]],
  );
  checkEq(
    "--tick schedule 只判有 at/every 条目（无字段条目不出现在清单）",
    [planBootSessions({ ...base, tick: "schedule" }).decisions.map((d) => d.cwd)],
    [["/sched"]],
  );
  checkEq(
    "--tick all 两条都判",
    [planBootSessions({ ...base, tick: "all" }).decisions.map((d) => d.cwd)],
    [["/booty", "/sched"]],
  );
  checkEq(
    "at 未到 ⇒ skip reason=not_due（排在 disabled 之前）",
    planBootSessions({ ...base, tick: "schedule", nowMs: atMs - 3_600_000 }).decisions.map((d) => [d.action, d.reason]),
    [["skip", "not_due"]],
  );
  checkEq(
    "同一 realCwd 在 state 里刚跑过（lastRun>=at）⇒ ran_recently（幂等键 = realpath，不是字符串）",
    planBootSessions({ ...base, tick: "schedule", nowMs: atMs + 2 * 60_000, lastRun: new Map([["/sched|schedule", atMs + 60_000]]) }).decisions.map(
      (d) => d.reason,
    ),
    ["ran_recently"],
  );
  checkEq(
    "every 条目在 state 里刚跑过 ⇒ ran_recently（与 at 共用同一张表）",
    planBootSessions({
      ...base,
      tick: "schedule",
      sessions: [{ ...sessions[1], at: null, every: "0 9 * * *" }],
      lastRun: new Map([["/sched|schedule", atMs - 60_000]]),
    }).decisions.map((d) => d.reason),
    ["ran_recently"],
  );
  checkEq(
    "预约层最先判定：disabled 的条目若未到点，报 not_due 而不是 disabled",
    planBootSessions({
      ...base,
      tick: "schedule",
      nowMs: atMs - 3_600_000,
      sessions: [{ ...sessions[1], enabled: false }],
    }).decisions.map((d) => d.reason),
    ["not_due"],
  );

  // R-REVIEW P2-2 回归：同一 realCwd 的「无字段」条目写下的 lastRun 不得抑制其 at 条目。
  checkEq(
    "同一 realCwd：boot 条目的 lastRun 不抑制 schedule 条目的补跑",
    planBootSessions({
      ...base,
      tick: "schedule",
      nowMs: atMs + 30 * 60_000, // 窗口外但 <23h
      lastRun: new Map([["/sched|boot", atMs + 60_000]]),
    }).decisions.map((d) => d.action),
    ["open"],
  );

  // median-boot-forensics-r1：one-shot at 条目 open 成功但 prompt 被拒 ⇒ 调用方把去重时间写进 runs；
  // 下一 tick（+5 分钟）必须 ran_recently（不再 spawn 第二个同名会话）。
  checkEq(
    "at 条目 prompt_rejected 已落 runs ⇒ 下一 5 分钟 tick 判 ran_recently（阴性控制：不写 runs 会判 open）",
    [
      planBootSessions({ ...base, tick: "schedule", nowMs: atMs + 5 * 60_000, lastRun: new Map([["/sched|schedule", atMs + 2 * 60_000]]) }).decisions.map((d) => d.reason),
      planBootSessions({ ...base, tick: "schedule", nowMs: atMs + 5 * 60_000, lastRun: new Map() }).decisions.map((d) => d.action),
    ],
    [["ran_recently"], ["open"]],
  );
  // every 条目 prompt 被拒不写 runs ⇒ 下一次 cron 命中仍可再试
  checkEq(
    "every 条目 prompt 被拒后下次命中仍可再试（lastRun 空 ⇒ open）",
    planBootSessions({
      ...base,
      tick: "schedule",
      nowMs: atMs,
      sessions: [{ ...sessions[1], at: null, every: "0 9 * * *" }],
      lastRun: new Map(),
    }).decisions.map((d) => d.action),
    ["open"],
  );
  // 不活跃工作区：schedule 条目同样 skip reason=inactive
  checkEq(
    "inactive 工作区的 schedule 条目（at 到点）⇒ skip reason=inactive",
    planBootSessions({ ...base, tick: "schedule", nowMs: atMs, inactive: new Set(["/sched/"]) }).decisions.map((d) => [d.action, d.reason]),
    [["skip", "inactive"]],
  );
}

console.log(failures === 0 ? "BOOT-SCHEDULE: OK" : `BOOT-SCHEDULE: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
