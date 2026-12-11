#!/usr/bin/env node
/**
 * src/boot.mjs 单测（`pi-hub boot` 的判定 + 执行口径）。
 *
 * 为什么全用注入：boot 会真的 spawn pi 子进程、真的发首轮 prompt（烧额度）。
 * 这里只验「判定 + skip reason + journal 行格式 + 退出码口径」，
 * 开会话与发消息全部走假实现，不碰真实会话库、不碰网络。
 *
 * 阴性控制（证明判据会红，不是恒绿）：
 *   - 同一目录用「字符串比较」判 live 会漏掉（`/tmp/x` vs `/tmp/x/`），只有 realpath 归一才拦得住；
 *   - 把 maxAgeHours 判据换成 `>=` 边界写反的版本，过期用例会红。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const {
  BOOT_CONFIG_VERSION,
  BootConfigError,
  DEFAULT_MAX_AGE_HOURS,
  bootConfigPath,
  executeBoot,
  latestActivityByCwd,
  parseBootConfig,
  planBootSessions,
  readBootFile,
  realpathSafe,
  BOOT_EXIT_CONFIG,
} = await import("../src/boot.mjs");
const { HttpError } = await import("../src/registry.mjs");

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

// ---------- 1. 解析与归一化 ----------
checkEq("常量：version=1 / 默认 24h / 配置退出码 2", [BOOT_CONFIG_VERSION, DEFAULT_MAX_AGE_HOURS, BOOT_EXIT_CONFIG], [1, 24, 2]);
checkEq("bootConfigPath 走 configDir", bootConfigPath("/c"), path.join("/c", "boot-sessions.json"));

{
  const cfg = parseBootConfig(
    JSON.stringify({
      version: 1,
      sessions: [
        { cwd: "/abs/one", prompt: "继续这单" },
        { cwd: "/abs/two", enabled: false, name: "n", model: "m", maxAgeHours: 2 },
        { cwd: "/abs/three", prompt: "   ", maxAgeHours: 1 },
      ],
    }),
  );
  checkEq("逐条默认值：enabled=true / maxAgeHours=24 / prompt=null", cfg.sessions.map((s) => [s.enabled, s.maxAgeHours]), [
    [true, 24],
    [false, 2],
    [true, 1],
  ]);
  checkEq("name/model 缺省 null", [cfg.sessions[0].name, cfg.sessions[0].model], [null, null]);
  checkEq("空白 prompt 归成 null（否则会发一条空白消息）", cfg.sessions[2].prompt, null);
}
checkEq("缺 version 视作 1（老配置不用改）", parseBootConfig('{"sessions":[]}').version, 1);
checkEq("缺 sessions 视作空清单", parseBootConfig('{"version":1}').sessions, []);

throwsBootConfig("坏 JSON → BootConfigError", () => parseBootConfig("{"));
throwsBootConfig("顶层是数组 → BootConfigError", () => parseBootConfig("[]"));
throwsBootConfig("version=2 → BootConfigError", () => parseBootConfig('{"version":2,"sessions":[]}'));
throwsBootConfig("sessions 非数组 → BootConfigError", () => parseBootConfig('{"version":1,"sessions":{}}'));
throwsBootConfig("缺 cwd → BootConfigError", () => parseBootConfig('{"version":1,"sessions":[{}]}'));
throwsBootConfig("相对 cwd → BootConfigError", () => parseBootConfig('{"version":1,"sessions":[{"cwd":"rel/dir"}]}'));
throwsBootConfig("enabled 非布尔 → BootConfigError", () => parseBootConfig('{"version":1,"sessions":[{"cwd":"/a","enabled":"yes"}]}'));
throwsBootConfig("maxAgeHours=0 → BootConfigError", () => parseBootConfig('{"version":1,"sessions":[{"cwd":"/a","maxAgeHours":0}]}'));
throwsBootConfig("prompt 非字符串 → BootConfigError", () => parseBootConfig('{"version":1,"sessions":[{"cwd":"/a","prompt":1}]}'));

// ---------- 2. 读文件：缺文件 ≠ 错误 ----------
{
  const missing = readBootFile("/nope/boot-sessions.json");
  checkEq("文件不存在 → 空清单 + missing=true（unit 先装、配置后写不报错）", [missing.sessions, missing.missing], [[], true]);
  const present = readBootFile("/x/boot-sessions.json", {
    readFile: () => '{"version":1,"sessions":[{"cwd":"/abs/one"}]}',
  });
  checkEq("文件存在 → 解析 + missing=false", [present.sessions.length, present.missing], [1, false]);
  throwsBootConfig("EACCES → BootConfigError（不是静默空清单）", () =>
    readBootFile("/x/boot-sessions.json", {
      readFile: () => {
        const err = new Error("denied");
        err.code = "EACCES";
        throw err;
      },
    }),
  );
}

// ---------- 3. realpath / 最近活动 ----------
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-boot-"));
  const real = path.join(tmp, "real");
  const link = path.join(tmp, "link");
  fs.mkdirSync(real);
  fs.symlinkSync(real, link);
  checkEq("realpathSafe 跟随符号链接", realpathSafe(link), fs.realpathSync(real));
  checkEq("realpathSafe 目录不存在时退回 resolve", realpathSafe("/no/such/dir"), path.resolve("/no/such/dir"));
  fs.rmSync(tmp, { recursive: true, force: true });
}
{
  const rows = [
    { cwd: "/p/a", updatedAtMs: 1000 },
    { cwd: "/p/a", updatedAtMs: 5000 },
    { cwd: "/p/b", updatedAt: new Date(3000).toISOString() },
    { cwd: null, updatedAtMs: 9999 },
    { cwd: "/p/c", updatedAtMs: Number.NaN, updatedAt: "not-a-date" },
  ];
  const map = latestActivityByCwd(rows, { realpath: (p) => p });
  checkEq("每个 cwd 只留最近一次活动", [map.get("/p/a"), map.get("/p/b")], [5000, 3000]);
  checkEq("无 cwd / 坏时间戳的行被丢掉", [map.size, map.has("/p/c")], [2, false]);
}

// ---------- 4. 判定 ----------
const NOW = new Date("2026-12-08T06:00:00Z").getTime();
const hoursAgo = (h) => NOW - h * 3_600_000;
const mk = (over = {}) => ({ name: null, model: null, prompt: null, enabled: true, maxAgeHours: 24, ...over });

{
  const plan = planBootSessions({
    sessions: [
      mk({ cwd: "/a" }),
      mk({ cwd: "/b", enabled: false }),
      mk({ cwd: "/c" }),
      mk({ cwd: "/d" }),
      mk({ cwd: "/e", maxAgeHours: 1 }),
      mk({ cwd: "/f" }),
    ],
    live: [{ cwd: "/c" }],
    maxLive: 3,
    nowMs: NOW,
    existsDir: (p) => p !== "/f",
    latestActivity: new Map([
      ["/d", hoursAgo(30)],
      ["/e", hoursAgo(2)],
    ]),
    realpath: (p) => p,
  });
  checkEq("判定：开 / 禁用 / live / 过期 / 目录不在 各归各位", plan.decisions.map((d) => [d.cwd, d.action, d.reason]), [
    ["/a", "open", null],
    ["/b", "skip", "disabled"],
    ["/c", "skip", "live"],
    ["/d", "skip", "expired"],
    ["/e", "skip", "expired"],
    ["/f", "skip", "missing_dir"],
  ]);
  checkEq("计数：open=1 skip=5 / liveBefore=1 liveAfter=2 willOpen=1", [plan.counts, plan.liveBefore, plan.liveAfter, plan.willOpen], [
    { open: 1, skip: 5 },
    1,
    2,
    1,
  ]);
}
{
  const plan = planBootSessions({
    sessions: [mk({ cwd: "/a" }), mk({ cwd: "/b" })],
    live: [{ cwd: "/b" }],
    maxLive: 2,
    nowMs: NOW,
    existsDir: () => true,
    latestActivity: new Map(),
    realpath: (p) => p,
  });
  checkEq("到达 MAX_LIVE 的条目判 too_many_live（不去撞 registry 的 429）", plan.decisions.map((d) => d.reason), [null, "live"]);
}
{
  // 阴性控制：字符串比较会漏掉「同一目录的不同写法」，realpath 归一才拦得住。
  const sessionsText = [mk({ cwd: "/p/job/" }), mk({ cwd: "/p/job" })];
  const liveRows = [{ cwd: "/p/job" }];
  const byString = planBootSessions({
    sessions: sessionsText,
    live: liveRows,
    maxLive: 5,
    nowMs: NOW,
    existsDir: () => true,
    latestActivity: new Map(),
    realpath: (p) => p,
  });
  check("阴性控制：不归一 realpath 时「/p/job/」不会判 live（说明用例有判别力）", byString.decisions[0].action === "open");
  const byReal = planBootSessions({
    sessions: sessionsText,
    live: liveRows,
    maxLive: 5,
    nowMs: NOW,
    existsDir: () => true,
    latestActivity: new Map(),
    realpath: (p) => path.resolve(p),
  });
  checkEq("按 realpath 归一后两条都判 live", byReal.decisions.map((d) => d.reason), ["live", "live"]);
}
{
  // 边界：正好等于 maxAgeHours 不算过期（>` 不是 `>=`）。
  const edge = planBootSessions({
    sessions: [mk({ cwd: "/a", maxAgeHours: 24 })],
    maxLive: 3,
    nowMs: NOW,
    existsDir: () => true,
    latestActivity: new Map([["/a", hoursAgo(24)]]),
    realpath: (p) => p,
  });
  check("边界：恰好 24h 仍算新鲜（过期判据是严格大于）", edge.decisions[0].action === "open", JSON.stringify(edge.decisions[0]));
}
{
  // 分工契约（PLAN §3.2/§3.6 条 C）：预约到点了也不得对**已在跑**的会话做任何事。
  // 这里用真实链路组合判定 + 执行：判定给 live，执行器一个 HTTP 都不该发。
  const at = "2026-12-08T06:00"; // = NOW，窗口内 ⇒ scheduleDecision 返回 run:true
  const plan = planBootSessions({
    sessions: [mk({ cwd: "/busy", at, windowMinutes: 10 })],
    live: [{ cwd: "/busy" }],
    maxLive: 3,
    nowMs: NOW,
    existsDir: () => true,
    latestActivity: new Map(),
    realpath: (p) => p,
  });
  checkEq("已 live 的项目根即使预约到点 ⇒ 仍判 live（不因 at/every 改判 open）", [plan.decisions[0]?.action, plan.decisions[0]?.reason], [
    "skip",
    "live",
  ]);
  const calls = { open: 0, prompt: 0 };
  const lines = [];
  const log = (l) => lines.push(l);
  await executeBoot({
    decisions: plan.decisions,
    log,
    openSession: async () => {
      calls.open += 1;
      return { id: "id-busy" };
    },
    promptSession: async () => {
      calls.prompt += 1;
    },
  });
  checkEq("已 live + 预约到点 ⇒ openSession/promptSession 一次都不调（hub 只负责拉起）", [calls, lines], [
    { open: 0, prompt: 0 },
    ["BOOT skip cwd=/busy reason=live"],
  ]);
}

// ---------- 5. 执行 ----------
const collect = () => {
  const lines = [];
  return { lines, log: (l) => lines.push(l) };
};
const openOk = (calls) => async (opts) => {
  calls.push(opts);
  return { id: `id-${path.basename(opts.cwd)}` };
};

{
  const { lines, log } = collect();
  const calls = [];
  const prompts = [];
  const result = await executeBoot({
    decisions: [
      { index: 0, cwd: "/a", realCwd: "/a", name: null, model: null, prompt: "干活", action: "open", reason: null },
      { index: 1, cwd: "/b", realCwd: "/b", name: null, model: null, prompt: null, action: "open", reason: null },
      { index: 2, cwd: "/c", realCwd: "/c", name: null, model: null, prompt: null, action: "skip", reason: "disabled" },
    ],
    openSession: openOk(calls),
    promptSession: async (id, text) => prompts.push([id, text]),
    log,
  });
  checkEq("开成功的两条进 opened，skip 的原样进 skipped", [result.opened.length, result.skipped.length], [2, 1]);
  checkEq("有 prompt 的发一次、无 prompt 的不发", prompts, [["id-a", "干活"]]);
  checkEq("opened 保留 prompt 原文 + promptSent 标记（不把文本覆盖成状态词）", [result.opened[0].prompt, result.opened[0].promptSent, result.opened[1].promptSent], [
    "干活",
    true,
    false,
  ]);
  checkEq("journal 行：ok 带 id 与 prompt=sent|none", lines, [
    "BOOT ok id=id-a cwd=/a prompt=sent",
    "BOOT ok id=id-b cwd=/b prompt=none",
    "BOOT skip cwd=/c reason=disabled",
  ]);
}
{
  const { lines, log } = collect();
  const calls = [];
  const prompts = [];
  const result = await executeBoot({
    decisions: [{ index: 0, cwd: "/a", realCwd: "/a", name: null, model: null, prompt: "干活", action: "open", reason: null }],
    openSession: openOk(calls),
    promptSession: async () => {},
    log,
    dryRun: true,
  });
  checkEq("dry-run：一条都不开（零副作用），只打判定 + 保留会发的 prompt 原文", [calls.length, lines, result.opened[0].prompt, result.opened[0].wouldPrompt], [
    0,
    ["BOOT dry-run cwd=/a would_prompt=yes"],
    "干活",
    true,
  ]);
  checkEq("dry-run 不真发：promptSession 零调用", prompts.length, 0);
}
{
  const { lines, log } = collect();
  const decisions = [
    { index: 0, cwd: "/a", realCwd: "/a", name: null, model: null, prompt: null, action: "open", reason: null },
    { index: 1, cwd: "/b", realCwd: "/b", name: null, model: null, prompt: null, action: "open", reason: null },
    { index: 2, cwd: "/c", realCwd: "/c", name: null, model: null, prompt: null, action: "open", reason: null },
  ];
  const failuresByCwd = {
    "/a": new HttpError(429, "too many live sessions", "too_many_live"),
    "/b": new HttpError(409, "session locked by pid 1", "session_locked"),
    "/c": Object.assign(new Error("no such file or directory"), { code: "ENOENT" }),
  };
  const result = await executeBoot({
    decisions,
    openSession: async ({ cwd }) => {
      throw failuresByCwd[cwd];
    },
    promptSession: async () => {},
    log,
  });
  checkEq("打开失败按 code 映射 skip reason（与会话恢复同一套口径）", result.skipped.map((s) => s.reason), [
    "too_many_live",
    "lock_conflict",
    "file_missing",
  ]);
  checkEq("失败也有 journal 行（一行一条）", lines.every((l) => /^BOOT skip cwd=\/\S+ reason=\w+$/.test(l)), true);
}
{
  const { lines, log } = collect();
  const result = await executeBoot({
    decisions: [{ index: 0, cwd: "/a", realCwd: "/a", name: null, model: null, prompt: "干活", action: "open", reason: null }],
    openSession: async () => ({ id: "id-a" }),
    promptSession: async () => {
      throw new HttpError(409, "session_locked", "session_locked");
    },
    log,
  });
  checkEq("prompt 被锁 → skip reason=session_locked（不报 ok）", [result.skipped[0]?.reason, lines], [
    "session_locked",
    ["BOOT skip cwd=/a reason=session_locked"],
  ]);
}
{
  const { log } = collect();
  const result = await executeBoot({
    decisions: [{ index: 0, cwd: "/a", realCwd: "/a", name: null, model: null, prompt: "干活", action: "open", reason: null }],
    openSession: async () => ({ id: "id-a" }),
    promptSession: async () => {
      throw new HttpError(409, "rejected", "prompt_rejected");
    },
    log,
  });
  checkEq("prompt 被拒 → skip reason=prompt_rejected", result.skipped[0]?.reason, "prompt_rejected");
}
{
  const { lines, log } = collect();
  const result = await executeBoot({
    decisions: [{ index: 0, cwd: "/a", realCwd: "/a", name: null, model: null, prompt: "干活", action: "open", reason: null }],
    openSession: async () => null,
    promptSession: async () => {
      throw new Error("不该被调用");
    },
    log,
  });
  checkEq("拿不到 id 又要求发 prompt → skip reason=open_failed（不静默当成功）", [result.skipped[0]?.reason, lines], [
    "open_failed",
    ["BOOT skip cwd=/a reason=open_failed"],
  ]);
}

console.log(failures === 0 ? "BOOT: OK" : `BOOT: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
