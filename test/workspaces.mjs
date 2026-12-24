#!/usr/bin/env node
/**
 * `GET /v1/workspaces` 工作区汇总（PLAN workspace-search-r1 §2.1）。
 *
 * 两层覆盖：
 *   1) 纯函数 `normalizeWorkspacePath` / `aggregateWorkspaces`：坏样本自证（`/w/` 与 `/w` 同组、
 *      `../` 折叠、空 cwd 不入表、limit 截断 `truncated=true`）、排序（`lastUsedAt` 降序 → path 升序）、
 *      live 合并（计数 + live 内容 `updatedAt` 并入 `lastUsedAt`，不读 `lastActivity`）；
 *   2) 真 http server（127.0.0.1:0）：路由形状、鉴权（未登录 401）、`limit` 校验与截断。
 *
 * 不 spawn pi、不联网：会话库用 `PI_CODING_AGENT_SESSION_DIR` 指到 tmp 现造的 jsonl。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-workspaces-"));
const SESSIONS = path.join(tmp, "sessions");
fs.mkdirSync(SESSIONS, { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
/** 坏样本自证：同一条断言在坏样本上必须为红，否则这条断言是恒真的。 */
const checkWithBadSample = (name, assertion, good, bad, detail = "") => {
  const green = assertion(good) === true;
  const red = assertion(bad) === false;
  check(`${name}（坏样本自证：${red ? "红" : "恒真 ✗"}）`, green && red, detail);
};

const { aggregateWorkspaces, normalizeWorkspacePath } = await import("../src/workspaces.mjs");

// ============================================================
// 1. 归一化（纯字符串，不碰文件系统）
// ============================================================
const normCases = [
  ["/w/", "/w", "去尾 /"],
  ["/w//x", "/w/x", "合并重复 //"],
  ["/w/./a/../b", "/w/b", "消 . 与 .."],
  ["/w/a/b/../..", "/w", ".. 回退到祖先"],
  ["/", "/", "根 / 特例"],
  ["///", "/", "重复 / 只剩根本身"],
  ["/../w", "/w", "绝对路径 .. 越过根停在 /"],
  ["", "", "空串 → 空串（调用方丢弃）"],
  ["plain/dir/", "plain/dir", "相对路径只折叠不补 /"],
];
for (const [input, want, why] of normCases) {
  check(`normalize ${JSON.stringify(input)} → ${JSON.stringify(want)}：${why}`,
    normalizeWorkspacePath(input) === want, `got=${JSON.stringify(normalizeWorkspacePath(input))}`);
}
check("normalize 非字符串（null/undefined/数字）→ 空串",
  normalizeWorkspacePath(null) === "" && normalizeWorkspacePath(undefined) === "" && normalizeWorkspacePath(42) === "");
check("normalize 不做 realpath：不存在的目录原样保留（纯字符串，不碰文件系统）",
  normalizeWorkspacePath("/definitely-not-a-real-dir-xyz/w/") === "/definitely-not-a-real-dir-xyz/w");

// ============================================================
// 2. 聚合（纯函数）
// ============================================================
const BASE = Date.parse("2026-12-01T00:00:00.000Z");
const iso = (min) => new Date(BASE + min * 60_000).toISOString();
let rowSeq = 0;
const row = (cwd, updatedAt) => ({ id: `s-${++rowSeq}`, cwd, updatedAt });

// ---- 坏样本 1：`/w/` 与 `/w` 必须同组 ----
{
  const rows = [row("/w/", iso(10)), row("/w", iso(5))];
  const out = aggregateWorkspaces(rows, []);
  check("聚合：`/w/` 与 `/w` 同一组（sessions=2，只出一行）",
    out.workspaces.length === 1 && out.workspaces[0].sessions === 2 && out.workspaces[0].path === "/w",
    JSON.stringify(out));
  // 坏样本：不归一化就分组 —— 必须出两组（证明「归一化」这个步骤真的在起作用）
  const naive = new Set(rows.map((r) => r.cwd));
  checkWithBadSample("聚合：不归一化会分成两组（归一化不是空操作）",
    (n) => n === 1, out.workspaces.length, naive.size);
}

// ---- 坏样本 2：`../` 折叠 ----
{
  const out = aggregateWorkspaces([row("/w/./a/../b", iso(1)), row("/w/b", iso(2))], []);
  check("聚合：`/w/./a/../b` 与 `/w/b` 同组", out.workspaces.length === 1 && out.workspaces[0].path === "/w/b",
    JSON.stringify(out.workspaces));
}

// ---- 坏样本 3：空 cwd 不入表 ----
{
  const out = aggregateWorkspaces([row("", iso(1)), row(null, iso(2)), row(undefined, iso(3)), row("/only", iso(4))], []);
  check("聚合：空/缺失 cwd 不入表（只留 /only）",
    out.workspaces.length === 1 && out.workspaces[0].path === "/only" && out.total === 1, JSON.stringify(out));
}

// ---- 坏样本 4：limit 截断 → truncated=true ----
{
  const rows = [row("/a", iso(30)), row("/b", iso(20)), row("/c", iso(10))];
  const out = aggregateWorkspaces(rows, [], { limit: 1 });
  check("聚合：limit=1 → 1 行 + truncated=true + total=3（total 是全量组数）",
    out.workspaces.length === 1 && out.truncated === true && out.total === 3, JSON.stringify(out));
  checkWithBadSample("聚合：truncated ≠ 「returns.length>0」恒真（坏样本 limit=3 必须 false）",
    (o) => o.truncated === false, aggregateWorkspaces(rows, [], { limit: 3 }), out);
}

// ---- limit 夹 1..2000 ----
{
  const many = [];
  for (let i = 0; i < 2001; i++) many.push(row(`/g/${String(i).padStart(4, "0")}`, iso(i)));
  const huge = aggregateWorkspaces(many, [], { limit: 99_999 });
  check("聚合：limit 上限夹到 2000（99 999 → 2000）",
    huge.workspaces.length === 2000 && huge.total === 2001 && huge.truncated === true, `got=${huge.workspaces.length}`);
  const zero = aggregateWorkspaces(many.slice(0, 3), [], { limit: 0 });
  check("聚合：limit 下限夹到 1（0 → 1）", zero.workspaces.length === 1 && zero.truncated === true, JSON.stringify(zero.workspaces.length));
  const defaults = aggregateWorkspaces([row("/a", iso(1))], []);
  check("聚合：limit 缺省 500（不传 opts 也能跑）", defaults.workspaces.length === 1 && defaults.truncated === false);
}

// ---- 排序：lastUsedAt 降序（缺失排最后）→ path 升序 ----
{
  const rows = [row("/old", iso(1)), row("/new", iso(60))];
  const live = [{ cwd: "/live-newest", updatedAt: iso(90) }, { cwd: "/live-no-activity" }];
  const out = aggregateWorkspaces(rows, live);
  const order = out.workspaces.map((w) => w.path);
  check("排序：lastUsedAt 降序，无时间（live 无内容 updatedAt）排最后",
    JSON.stringify(order) === JSON.stringify(["/live-newest", "/new", "/old", "/live-no-activity"]), order.join(","));
  check("聚合：无时间信息的工作区 lastUsedAt=null（不编造 1970）",
    out.workspaces.find((w) => w.path === "/live-no-activity").lastUsedAt === null,
    String(out.workspaces.find((w) => w.path === "/live-no-activity").lastUsedAt));

  const tie = aggregateWorkspaces([row("/tie-b", iso(5)), row("/tie-a", iso(5))], []);
  check("排序：同 lastUsedAt 按 path 升序",
    JSON.stringify(tie.workspaces.map((w) => w.path)) === JSON.stringify(["/tie-a", "/tie-b"]),
    tie.workspaces.map((w) => w.path).join(","));
}

// ---- live 合并：计数 + 内容 updatedAt 并入 lastUsedAt（旧形状才回落 lastActivity） ----
{
  const rows = [row("/proj", iso(10)), row("/proj", iso(20))];
  const live = [{ cwd: "/proj/", updatedAt: iso(50), lastActivity: iso(90) }];
  const [w] = aggregateWorkspaces(rows, live).workspaces;
  check("live 合并：live=1 且 sessions=2（两个计数不互相污染）", w.live === 1 && w.sessions === 2, JSON.stringify(w));
  check("live 合并：lastUsedAt 取 max(会话 updatedAt, live 内容 updatedAt)，不用 lastActivity",
    w.lastUsedAt === iso(50), `${w.lastUsedAt} vs ${iso(50)}`);
  // 阴控坏样本：旧实现会把 live.lastActivity（iso(90)）并进 lastUsedAt —— 同一输入下旧值必须判红。
  checkWithBadSample("live 合并：lastActivity 更新不得盖过内容 updatedAt（只读 RPC/lease 不推工作区）",
    (x) => x === iso(50), w.lastUsedAt, iso(90),
    `got=${w.lastUsedAt}`);
  const legacy = aggregateWorkspaces([], [{ cwd: "/legacy", lastActivity: iso(70) }]).workspaces[0];
  check("live 合并：旧形状缺 updatedAt 时回落 lastActivity",
    legacy.lastUsedAt === iso(70), String(legacy.lastUsedAt));
  const onlyLive = aggregateWorkspaces([], [{ cwd: "/brand-new", updatedAt: iso(70) }]).workspaces[0];
  check("live 合并：未落盘的 live 工作区也进表（sessions=0, live=1）",
    onlyLive.path === "/brand-new" && onlyLive.sessions === 0 && onlyLive.live === 1, JSON.stringify(onlyLive));
  const twoLive = aggregateWorkspaces([], [{ cwd: "/x", updatedAt: iso(1) }, { cwd: "/x/", updatedAt: iso(2) }]).workspaces[0];
  check("live 合并：同 cwd 的两条 live 归一组（live=2）", twoLive.live === 2, JSON.stringify(twoLive));
}

// ---- name = 末段 ----
{
  const out = aggregateWorkspaces([row("/home/u/proj", iso(1)), row("/", iso(2))], []).workspaces;
  const byPath = Object.fromEntries(out.map((w) => [w.path, w.name]));
  check("name 取末段（/home/u/proj → proj），根 / → /", byPath["/home/u/proj"] === "proj" && byPath["/"] === "/",
    JSON.stringify(byPath));
}

// ---- inactive 标记：只增字段，inactive 行仍留在列表里 ----
{
  const rows = [row("/w", iso(1)), row("/x", iso(2))];
  const out = aggregateWorkspaces(rows, [], { inactive: new Set(["/w/"]) });
  const byPath = Object.fromEntries(out.workspaces.map((w) => [w.path, w]));
  check("inactive 入参同样归一化：/w/ 命中 /w（仍是两行、total 不变）",
    out.workspaces.length === 2 && byPath["/w"].inactive === true && byPath["/x"].inactive === false, JSON.stringify(out.workspaces));
  const none = aggregateWorkspaces(rows, []);
  check("不传 inactive 时所有行 inactive=false", none.workspaces.every((w) => w.inactive === false), JSON.stringify(none.workspaces));
}

// ---- exists（只增字段）：目录存在性来自行上的 cwdExists，缺字段 = true ----
{
  const alive = aggregateWorkspaces([{ ...row("/real", iso(1)), cwdExists: true }], [{ cwd: "/live", updatedAt: iso(2), cwdExists: true }]);
  check("exists：cwdExists=true 的磁盘/live 工作区 exists=true", alive.workspaces.every((w) => w.exists === true), JSON.stringify(alive.workspaces));
  const gone = aggregateWorkspaces([{ ...row("/gone", iso(1)), cwdExists: false }], []);
  check("exists：cwdExists=false 的工作区 exists=false（仍留在表里，只增字段不删行）", gone.workspaces.length === 1 && gone.workspaces[0].exists === false, JSON.stringify(gone.workspaces));
  const legacy = aggregateWorkspaces([row("/legacy", iso(1))], []);
  check("exists：调用方不带 cwdExists 时默认 true（旧调用/纯函数口径不变）", legacy.workspaces[0].exists === true, JSON.stringify(legacy.workspaces));
}

// ============================================================
// 3. HTTP 层（真 server，127.0.0.1:0）
// ============================================================
const TS = Date.parse("2026-12-05T00:00:00.000Z");
/** 现造一个会话 JSONL：`cwd` 原样写进 session 记录（`/w/` 这种坏样本才不会被归一化掉）。 */
let n = 0;
function writeSession(cwd, minutes) {
  n += 1;
  const id = `0000000${n}-0000-4000-8000-000000000000`;
  const ts = new Date(TS + minutes * 60_000).toISOString();
  const recs = [
    { type: "session", id, cwd, timestamp: ts },
    { type: "message", id: "u1", timestamp: ts, message: { role: "user", content: [{ type: "text", text: `会话 ${n}` }] } },
  ];
  const file = path.join(SESSIONS, `${String(n).padStart(2, "0")}.jsonl`);
  fs.writeFileSync(file, `${recs.map((r) => JSON.stringify(r)).join("\n")}\n`);
  fs.utimesSync(file, new Date(TS + minutes * 60_000), new Date(TS + minutes * 60_000));
}
const WS_A = path.join(tmp, "ws-a");
const WS_B = path.join(tmp, "ws-b");
const WS_C = path.join(tmp, "ws-c-gone"); // 故意不建：已移动/已删除工作区（exists=false）
fs.mkdirSync(WS_A, { recursive: true });
fs.mkdirSync(WS_B, { recursive: true });
writeSession(WS_A, 10);
writeSession(`${WS_A}/`, 11); // 与 WS_A 同组（坏样本）
writeSession(WS_B, 20);
writeSession(WS_C, 5);
writeSession(null, 30); // 没有 cwd 的会话：不入表

const { createHubServer } = await import("../src/server.mjs");
const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;

try {
  const loginRes = await fetch(`${base}/v1/web/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: hub.token }),
  });
  const raw = loginRes.headers.getSetCookie?.()[0] ?? loginRes.headers.get("set-cookie") ?? "";
  const cookie = raw.split(";")[0];
  const get = (p) => fetch(base + p, { headers: { cookie } });

  // ---- 形状 + 归一化分组 ----
  {
    const res = await get("/v1/workspaces");
    const body = await res.json();
    check("GET /v1/workspaces → 200", res.status === 200, JSON.stringify(body).slice(0, 160));
    check("响应形状 {workspaces,total,truncated}", Array.isArray(body.workspaces) && typeof body.total === "number" && body.truncated === false,
      JSON.stringify(Object.keys(body)));
    check("行字段恰好 {path,name,sessions,live,lastUsedAt,inactive,exists}（不多不少）",
      body.workspaces.every((w) => Object.keys(w).sort().join(",") === "exists,inactive,lastUsedAt,live,name,path,sessions"),
      JSON.stringify(body.workspaces[0]));
    check("未标记时每行 inactive=false（缺省布尔，不是 undefined）",
      body.workspaces.every((w) => w.inactive === false), JSON.stringify(body.workspaces.map((w) => w.inactive)));
    check("HTTP 层也把 `WS_A/` 与 `WS_A` 合成一组（sessions=2）",
      body.workspaces.filter((w) => w.path === WS_A).length === 1
        && body.workspaces.find((w) => w.path === WS_A)?.sessions === 2,
      JSON.stringify(body.workspaces));
    check("没有 cwd 的会话不入表（total=3，不是 4）", body.total === 3 && body.workspaces.length === 3, `total=${body.total}`);
    check("排序 lastUsedAt 降序：WS_B(20min) → WS_A(11min) → WS_C(5min)",
      JSON.stringify(body.workspaces.map((w) => w.path)) === JSON.stringify([WS_B, WS_A, WS_C]),
      body.workspaces.map((w) => `${w.path}@${w.lastUsedAt}`).join(","));
    check("没有 live 会话时 live=0（不用磁盘行冒充活跃）", body.workspaces.every((w) => w.live === 0));
    check("name 是末段（WS_A → ws-a）", body.workspaces.find((w) => w.path === WS_A)?.name === "ws-a");
    check("exists：真实目录 WS_A/WS_B 为 true，已删目录 WS_C 为 false",
      body.workspaces.find((w) => w.path === WS_A)?.exists === true
        && body.workspaces.find((w) => w.path === WS_B)?.exists === true
        && body.workspaces.find((w) => w.path === WS_C)?.exists === false,
      JSON.stringify(body.workspaces.map((w) => [w.path, w.exists])));
  }

  // ---- limit 截断 ----
  {
    const res = await get("/v1/workspaces?limit=1");
    const body = await res.json();
    check("?limit=1 → 1 行 + truncated=true + total 仍是 3",
      res.status === 200 && body.workspaces.length === 1 && body.truncated === true && body.total === 3, JSON.stringify(body).slice(0, 200));
    const big = await (await get("/v1/workspaces?limit=2000")).json();
    check("?limit=2000 → 全部返回、truncated=false", big.workspaces.length === 3 && big.truncated === false, `n=${big.workspaces.length}`);
  }

  // ---- 参数/鉴权 ----
  {
    const zero = await get("/v1/workspaces?limit=0");
    const zeroBody = await zero.json();
    check("?limit=0 → 400 invalid_limit", zero.status === 400 && zeroBody.error?.code === "invalid_limit", JSON.stringify(zeroBody));
    const bad = await get("/v1/workspaces?limit=abc");
    check("?limit=abc → 400 invalid_limit", bad.status === 400 && (await bad.json()).error?.code === "invalid_limit");
    const anon = await fetch(`${base}/v1/workspaces`);
    const anonBody = await anon.json();
    check("未登录 → 401 unauthorized（工作区表不裸奔）",
      anon.status === 401 && anonBody.error?.code === "unauthorized", `status=${anon.status}`);
  }
} finally {
  await hub.close?.();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nWORKSPACES: ${failures === 0 ? "OK" : `${failures} FAIL`}`);
process.exit(failures === 0 ? 0 : 1);
