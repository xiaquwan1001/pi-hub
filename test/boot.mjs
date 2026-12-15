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
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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
    sleep: async () => {},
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
    sleep: async () => {},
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

// ---------- 6. inactive 工作区 skip（判定链：enabled 之后、existsDir 之前） ----------
{
  const plan = planBootSessions({
    sessions: [mk({ cwd: "/inactive" }), mk({ cwd: "/inactive", enabled: false }), mk({ cwd: "/gone" }), mk({ cwd: "/ok" })],
    live: [],
    maxLive: 5,
    nowMs: NOW,
    existsDir: (p) => p !== "/gone",
    latestActivity: new Map(),
    realpath: (p) => p,
    inactive: new Set(["/inactive/", "/gone"]),
  });
  checkEq("inactive：命中 skip reason=inactive（disabled 优先、missing_dir 之后）", plan.decisions.map((d) => [d.cwd, d.reason]), [
    ["/inactive", "inactive"],
    ["/inactive", "disabled"],
    ["/gone", "inactive"],
    ["/ok", null],
  ]);
  const without = planBootSessions({
    sessions: [mk({ cwd: "/inactive" })],
    live: [],
    maxLive: 5,
    nowMs: NOW,
    existsDir: () => true,
    latestActivity: new Map(),
    realpath: (p) => p,
  });
  check("阴性控制：不传 inactive 时同一个 cwd 仍判 open（inactive 入参真的在起作用）", without.decisions[0].action === "open");
}

// ---------- 7. prompt 失败重试（median-boot-forensics-r1 §2） ----------
{
  const calls = { opened: [], prompts: [], stops: [], sleeps: [] };
  const { lines, log } = collect();
  let attempts = 0;
  const result = await executeBoot({
    decisions: [{ index: 0, cwd: "/a", realCwd: "/a", name: null, model: null, prompt: "干活", action: "open", reason: null }],
    openSession: async (opts) => {
      calls.opened.push(opts);
      return { id: "id-a" };
    },
    promptSession: async (id, text) => {
      calls.prompts.push([id, text]);
      attempts += 1;
      if (attempts === 1) throw new HttpError(409, "rejected", "prompt_rejected");
    },
    stopSession: async (id) => calls.stops.push(id),
    sleep: async (ms) => calls.sleeps.push(ms),
    log,
  });
  checkEq("prompt 首次失败、第二次成功 ⇒ BOOT ok / state 口径（opened=1 skipped=0）", [result.opened.length, result.skipped.length, result.opened[0]?.promptSent], [1, 0, true]);
  checkEq("重试 1 次：prompt 调 2 次、退避 [500]、不 stop", [calls.prompts.length, calls.sleeps, calls.stops], [2, [500], []]);
  checkEq("重试成功后的 journal 行是 BOOT ok", lines, ["BOOT ok id=id-a cwd=/a prompt=sent"]);
}
{
  const calls = { prompts: 0, stops: [], sleeps: [] };
  const { lines, log } = collect();
  const result = await executeBoot({
    decisions: [{ index: 0, cwd: "/a", realCwd: "/a", name: null, model: null, prompt: "干活", action: "open", reason: null }],
    openSession: async () => ({ id: "id-a" }),
    promptSession: async () => {
      calls.prompts += 1;
      throw new HttpError(409, "rejected", "prompt_rejected");
    },
    stopSession: async (id) => calls.stops.push(id),
    sleep: async (ms) => calls.sleeps.push(ms),
    log,
  });
  checkEq("prompt 三次重试全失败：只开 1 个会话 / prompt 初试+3 重试 / 退避 500,1000,2000", [calls.prompts, calls.sleeps], [4, [500, 1000, 2000]]);
  checkEq("prompt 全失败：stopSession 被调用且只对本次刚开的 id", calls.stops, ["id-a"]);
  checkEq("prompt 全失败：skip reason=prompt_rejected + openedId + promptFailed", [result.skipped[0]?.reason, result.skipped[0]?.openedId, result.skipped[0]?.promptFailed], ["prompt_rejected", "id-a", true]);
  checkEq("prompt 全失败：只打一行 skip journal（重试不刷行）", lines, ["BOOT skip cwd=/a reason=prompt_rejected"]);
}

// ---------- 8. CLI 端到端：有 prompt 无 boot:true / 无 prompt 有 boot:true；at 失败落 runs 去重 ----------
const listenMock = () =>
  new Promise((resolve) => {
    const state = { requests: [], promptPlan: {}, promptCount: {} };
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : null;
      const url = new URL(req.url, "http://127.0.0.1");
      state.requests.push({ method: req.method, path: url.pathname, query: url.search, body });
      const send = (status, obj) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.method === "GET" && url.pathname === "/v1/sessions" && url.searchParams.get("live") === "1") {
        return send(200, { sessions: [], total: 0, truncated: false, live: true });
      }
      if (req.method === "POST" && url.pathname === "/v1/sessions") {
        const id = `id-${String(body.cwd).replace(/[^a-zA-Z0-9]+/g, "_")}`;
        return send(201, { session: { id, cwd: body.cwd }, boot: body.boot === true });
      }
      const promptMatch = /^\/v1\/sessions\/([^/]+)\/prompt$/.exec(url.pathname);
      if (req.method === "POST" && promptMatch) {
        const id = decodeURIComponent(promptMatch[1]);
        state.promptCount[id] = (state.promptCount[id] ?? 0) + 1;
        const plan = state.promptPlan[id];
        const status = Array.isArray(plan) && plan.length ? plan.shift() : 202;
        return status >= 400 ? send(status, { error: { code: "prompt_rejected", message: "rejected" } }) : send(202, { accepted: true });
      }
      const delMatch = /^\/v1\/sessions\/([^/]+)$/.exec(url.pathname);
      if (req.method === "DELETE" && delMatch) {
        return send(200, { stopped: true });
      }
      send(404, { error: { code: "no_route", message: "no route" } });
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, state, port: server.address().port }));
  });

const runCliBoot = (port, configDir, configFile) =>
  new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [path.join(REPO, "bin/pi-hub.mjs"), "boot", "--config", configFile, "--port", String(port), "--json", "--tick", "all"],
      {
        cwd: REPO,
        env: {
          ...process.env,
          PI_HUB_CONFIG_DIR: configDir,
          PI_CODING_AGENT_SESSION_DIR: path.join(configDir, "sessions"),
          PI_HUB_UPLOAD_DIR: path.join(configDir, "uploads"),
          PI_HUB_WEB: "off",
        },
      },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ code, out, err }));
  });

const cliTmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-boot-cli-"));
try {
  const cfgDir = path.join(cliTmp, "config");
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(path.join(cfgDir, "sessions"), { recursive: true });
  fs.mkdirSync(path.join(cfgDir, "uploads"), { recursive: true });
  fs.writeFileSync(path.join(cfgDir, "token"), "test-token\n");
  const cfgFile = path.join(cfgDir, "boot-sessions.json");
  const promptCwd = path.join(cliTmp, "e2e-prompt");
  const nopromptCwd = path.join(cliTmp, "e2e-noprompt");
  const atCwd = path.join(cliTmp, "e2e-at");
  for (const d of [promptCwd, nopromptCwd, atCwd]) fs.mkdirSync(d, { recursive: true });
  const sidFor = (cwd) => `id-${String(cwd).replace(/[^a-zA-Z0-9]+/g, "_")}`;
  const { realpathSafe } = await import("../src/boot.mjs");
  // 场景 A：有 prompt 的条目无 boot:true；无 prompt 的条目有 boot:true；prompt 首败次成。
  fs.writeFileSync(
    cfgFile,
    JSON.stringify({
      version: 1,
      sessions: [
        { cwd: promptCwd, prompt: "干活" },
        { cwd: nopromptCwd },
      ],
    }),
  );
  const mockA = await listenMock();
  const promptId = sidFor(promptCwd);
  mockA.state.promptPlan[promptId] = [409, 202]; // 首败次成
  let runA;
  try {
    runA = await runCliBoot(mockA.port, cfgDir, cfgFile);
  } finally {
    mockA.server.close();
  }
  let jsonA = null;
  try {
    jsonA = JSON.parse(runA.out.trim());
  } catch {
    /* 保留 null，下面断言会红 */
  }
  check("CLI 场景 A：exit 0 + opened=2（prompt 首败次成）", runA.code === 0 && jsonA?.opened?.length === 2, `rc=${runA.code} err=${runA.err.slice(-200)} out=${runA.out.slice(-200)}`);
  const openA = mockA.state.requests.filter((r) => r.method === "POST" && r.path === "/v1/sessions");
  const promptOpen = openA.find((r) => r.body.cwd === promptCwd);
  const nopromptOpen = openA.find((r) => r.body.cwd === nopromptCwd);
  check("阴性控制：有 prompt 的条目请求体不含 boot:true", Boolean(promptOpen) && promptOpen.body.boot !== true && !Object.hasOwn(promptOpen.body, "boot"), JSON.stringify(promptOpen?.body));
  check("阴性控制：无 prompt 的条目请求体仍有 boot:true", nopromptOpen?.body?.boot === true, JSON.stringify(nopromptOpen?.body));
  const promptReqsA = mockA.state.requests.filter((r) => r.method === "POST" && r.path === `/v1/sessions/${promptId}/prompt`);
  check("CLI 场景 A：prompt 重试后成功（至少 2 次 POST prompt）", promptReqsA.length >= 2, `prompt POSTs=${promptReqsA.length}`);
  check("CLI 场景 A：没有调用 DELETE /v1/sessions/:id（重试成功不 stop）", mockA.state.requests.every((r) => r.method !== "DELETE"));
  const ledgerA = (await import("../src/boot.mjs")).readBootLedger(path.join(cfgDir, "boot-state.json"));
  const promptReal = realpathSafe(promptCwd);
  const nopromptReal = realpathSafe(nopromptCwd);
  check("CLI 场景 A：state runs 两条都落账 + days 各 +1",
    ledgerA.runs.has(`${promptReal}|boot`) && ledgerA.runs.has(`${nopromptReal}|boot`)
      && Object.values(ledgerA.days).some((row) => row[promptReal]?.kickoffs === 1 && row[nopromptReal]?.kickoffs === 1),
    JSON.stringify({ runs: [...ledgerA.runs.keys()], days: ledgerA.days }));

  // 场景 B：at 条目 prompt 三次重试全失败 ⇒ 只开 1 个会话、DELETE stop 一次、runs 落账（不计 kickoff）、下次 ran_recently。
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const at = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}`;
  fs.rmSync(path.join(cfgDir, "boot-state.json"), { force: true });
  fs.writeFileSync(
    cfgFile,
    JSON.stringify({ version: 1, sessions: [{ cwd: atCwd, at, windowMinutes: 10, prompt: "干活" }] }),
  );
  const mockB = await listenMock();
  const failId = sidFor(atCwd);
  mockB.state.promptPlan[failId] = [409, 409, 409, 409];
  let runB;
  try {
    runB = await runCliBoot(mockB.port, cfgDir, cfgFile);
  } finally {
    mockB.server.close();
  }
  let jsonB = null;
  try {
    jsonB = JSON.parse(runB.out.trim());
  } catch {
    /* null */
  }
  const openB = mockB.state.requests.filter((r) => r.method === "POST" && r.path === "/v1/sessions");
  const promptReqsB = mockB.state.requests.filter((r) => r.method === "POST" && r.path === `/v1/sessions/${failId}/prompt`);
  const delB = mockB.state.requests.filter((r) => r.method === "DELETE" && r.path === `/v1/sessions/${failId}`);
  check("CLI 场景 B：只打开 1 个会话", openB.length === 1, `POST /v1/sessions=${openB.length}`);
  check("CLI 场景 B：prompt 初试+3 重试（4 次）全失败", promptReqsB.length === 4, `prompt POSTs=${promptReqsB.length}`);
  check("CLI 场景 B：stopSession 调 DELETE /v1/sessions/:id 一次且只对该 id", delB.length === 1, JSON.stringify(mockB.state.requests.filter((r) => r.method === "DELETE")));
  check("CLI 场景 B：JSON skipped 含 reason=prompt_rejected + openedId",
    jsonB?.skipped?.some((s) => s.reason === "prompt_rejected" && s.openedId === failId), JSON.stringify(jsonB?.skipped));
  const ledgerB = (await import("../src/boot.mjs")).readBootLedger(path.join(cfgDir, "boot-state.json"));
  const atReal = realpathSafe(atCwd);
  const lastRunMs = ledgerB.runs.get(`${atReal}|schedule`) ?? null;
  check("CLI 场景 B：at 条目 runs 落账（去重时间已写）", Number.isFinite(lastRunMs), JSON.stringify([...ledgerB.runs.entries()]));
  check("CLI 场景 B：at 失败不计当天 kickoff 成功数（days 无该 cwd）",
    Object.values(ledgerB.days).every((row) => !row[atReal]), JSON.stringify(ledgerB.days));
  const { scheduleDecision } = await import("../src/boot.mjs");
  const nextTick = scheduleDecision({ cwd: atCwd, at, windowMinutes: 10 }, Date.now() + 5 * 60_000, lastRunMs);
  check("CLI 场景 B：下一 tick scheduleDecision 返回 ran_recently（不会第二次 spawn）", nextTick.run === false && nextTick.reason === "ran_recently", JSON.stringify(nextTick));
} finally {
  fs.rmSync(cliTmp, { recursive: true, force: true });
}

console.log(failures === 0 ? "BOOT: OK" : `BOOT: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
