#!/usr/bin/env node
/**
 * GET /v1/usage + src/usage.mjs 单测（插件侧 boot 调度的成本配额薄读数）。
 */
import "./_isolate.mjs";
import fs from "node:fs";
import path from "node:path";

delete process.env.PI_HUB_EXTRA_SESSION_DIRS;

const { TEST_ROOT, sessionDirName } = await import("./_isolate.mjs");
const { usageToday, localDayStartMs, localDateKey } = await import("../src/usage.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const checkEq = (name, actual, expected) =>
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`);

// ---------- 1. 纯函数 ----------
{
  const now = new Date(2026, 11, 18, 12, 0).getTime();
  checkEq("localDateKey 本地日期", localDateKey(now), "2026-12-18");
  checkEq("localDayStartMs 是本地零点", new Date(localDayStartMs(now)).getHours(), 0);

  const since = Date.parse("2026-12-18T00:00:00+08:00");
  const lines = [
    { type: "session", id: "s1", cwd: "/w/a", timestamp: "2026-12-18T00:00:00+08:00" },
    { type: "message", timestamp: "2026-12-18T01:00:00+08:00", message: { role: "assistant", usage: { cost: { total: 0.25 } } } },
    { type: "message", timestamp: "2026-12-17T23:00:00+08:00", message: { role: "assistant", usage: { cost: { total: 9 } } } },
    { type: "message", timestamp: "2026-12-18T02:00:00+08:00", message: { role: "user", content: "x" } },
  ];
  const readFile = (file) => {
    if (file === "bad") throw new Error("EACCES");
    if (file === "a-file") return lines.map((l) => JSON.stringify(l)).join("\n");
    if (file === "b-file") return JSON.stringify({ type: "message", timestamp: "2026-12-18T03:00:00+08:00", message: { role: "assistant", usage: { cost: { total: 0.5 } } } });
    throw new Error("unexpected");
  };
  const rows = [
    { cwd: "/w/a", file: "a-file", updatedAtMs: Date.parse("2026-12-18T02:30:00+08:00") },
    { cwd: "/w/b", file: "b-file", updatedAtMs: Date.parse("2026-12-18T03:00:00+08:00") },
    { cwd: "/w/bad", file: "bad", updatedAtMs: Date.parse("2026-12-18T04:00:00+08:00") },
    { cwd: "/w/old", file: "old", updatedAtMs: Date.parse("2026-12-17T04:00:00+08:00") },
  ];
  const realpath = (p) => p;
  const out = usageToday({ rows, sinceMs: since, realpath, readFile });
  check("只算 since 后的 assistant 成本（a+b=0.75，昨天 9 不计）", Math.abs(out.costUsd - 0.75) < 1e-9 && out.byCwd["/w/a"] === 0.25, JSON.stringify(out));
  check("两个工作区分别汇总", out.byCwd["/w/b"] === 0.5, JSON.stringify(out.byCwd));
  check("坏文件只计 unreadable，不抛", out.unreadable === 1 && out.sessions === 2, JSON.stringify(out));
  check("旧会话不扫（mtime < since）", !("/w/old" in out.byCwd));

  const only = usageToday({ rows, sinceMs: since, only: new Set(["/w/b"]), realpath, readFile });
  check("only 过滤只扫指定工作区", JSON.stringify(only.byCwd) === JSON.stringify({ "/w/b": 0.5 }), JSON.stringify(only.byCwd));
  const badOnly = usageToday({ rows, sinceMs: since, realpath, readFile });
  check("only 过滤阴控：不过滤时多出 /w/a", Object.keys(badOnly.byCwd).length === 2 && Object.keys(only.byCwd).length === 1);
  check("since 字段回 ISO", out.since === new Date(since).toISOString(), out.since);
}

// ---------- 2. HTTP 路由 ----------
{
  const root = process.env.PI_CODING_AGENT_SESSION_DIR;
  const cwdA = path.join(TEST_ROOT, "ws-usage-a");
  const cwdB = path.join(TEST_ROOT, "ws-usage-b");
  fs.mkdirSync(cwdA, { recursive: true });
  fs.mkdirSync(cwdB, { recursive: true });
  const writeFixture = (id, cwd, cost) => {
    const dir = path.join(root, sessionDirName(cwd));
    fs.mkdirSync(dir, { recursive: true });
    const ts = new Date().toISOString();
    const recs = [
      { type: "session", id, cwd, timestamp: ts },
      { type: "message", timestamp: ts, message: { role: "user", content: [{ type: "text", text: "hi" }] } },
      { type: "message", timestamp: ts, message: { role: "assistant", usage: { cost: { total: cost } } } },
    ];
    fs.writeFileSync(path.join(dir, `${ts.replace(/[:.]/g, "-")}_${id}.jsonl`), recs.map((r) => JSON.stringify(r)).join("\n") + "\n");
  };
  writeFixture("11111111-1111-4111-8111-111111111111", cwdA, 0.4);
  writeFixture("11111111-1111-4111-8111-111111111112", cwdB, 0.6);

  const { createHubServer } = await import("../src/server.mjs");
  const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
  const address = await hub.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${address.port}`;
  const get = (p, auth = true) => fetch(base + p, { headers: auth ? { authorization: `Bearer ${hub.token}` } : {} });
  try {
    const res = await get("/v1/usage");
    const body = await res.json();
    check("GET /v1/usage 200", res.status === 200, JSON.stringify(body));
    check("响应形状", ["since", "date", "costUsd", "sessions", "unreadable", "byCwd"].every((k) => k in body) && typeof body.costUsd === "number", JSON.stringify(Object.keys(body)));
    check("costUsd 含两个工作区", Math.abs(body.costUsd - 1) < 1e-6, String(body.costUsd));
    const realA = fs.realpathSync(cwdA);
    const realB = fs.realpathSync(cwdB);
    check("byCwd 按 realpath 有读数", Math.abs((body.byCwd[realA] ?? -1) - 0.4) < 1e-6, JSON.stringify(body.byCwd));
    const filtered = await (await get(`/v1/usage?cwd=${encodeURIComponent(cwdB)}`)).json();
    check("cwd 过滤只扫该工作区", Object.keys(filtered.byCwd).length === 1 && Math.abs((filtered.byCwd[realB] ?? -1) - 0.6) < 1e-6, JSON.stringify(filtered.byCwd));
    const bad = await get("/v1/usage?since=not-a-date");
    check("since 非法 → 400 invalid_since", bad.status === 400 && (await bad.json()).error?.code === "invalid_since");
    const anon = await get("/v1/usage", false);
    check("未登录 401", anon.status === 401);
  } finally {
    await hub.close?.();
  }
}

console.log(`\nUSAGE: ${failures === 0 ? "OK" : `${failures} FAIL`}`);
process.exit(failures === 0 ? 0 : 1);
