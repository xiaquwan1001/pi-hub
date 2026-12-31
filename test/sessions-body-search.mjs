#!/usr/bin/env node
/**
 * `GET /v1/sessions/search`（会话正文搜索，只增端点）的验收：
 *   - 纯函数（输入卫生 / 片段偏移 / 去重 / 预算 / 游标 / 全局单飞）；
 *   - 端到端（隔离 hub + 真 HTTP，不 spawn pi、不联网）：
 *       阳性（正文深段 >160 字、user/assistant 正文、scope=thinking/tool/title）、
 *       阴性控制（默认 scope 不含 thinking/tool、`【pi:…】` 系统通知、附件尾注、`cwdExists:false`、
 *       空会话、旁支、subagent 嵌套目录、scope=title 不读正文）、
 *       三层去重与 hitCount、maxSnippets 截断、排序（bestRole→updatedAt→id）、
 *       游标翻页不重不漏、limit 夹到上限、
 *       预算（200 文件触顶 ⇒ truncated:true + nextCursor，total 是下界）、
 *       >64MB 文件跳过并计入 budget.skippedLarge、
 *       输入卫生（invalid_q / invalid_before / invalid_limit）、
 *       鉴权（无凭据 401；cookie 可读、GET 不需 CSRF）、限流（第 31 次 429 + Retry-After）、
 *       旧 `/v1/sessions?q=` 不回归（不搜正文、响应逐字段不变）、冷/热/预算三组耗时读数；
 *   - 阴性控制探针（坏样本必须红）：整段正文搜索被关掉 ⇒ 正文命中用例红；默认 scope 偷带 thinking ⇒ 阴性用例红。
 *
 * 环境：临时 `PI_HUB_CONFIG_DIR` + 临时 `PI_CODING_AGENT_SESSION_DIR` + 随机端口临时 hub。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-body-search-"));
const SESSIONS = path.join(tmp, "sessions");
const PROJECT = path.join(SESSIONS, "--body-search--");
const WORK = path.join(tmp, "work");
fs.mkdirSync(PROJECT, { recursive: true });
for (const dir of ["ws1", "ws2", "empty-token-dir"]) fs.mkdirSync(path.join(WORK, dir), { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;

const { SESSION_SEARCH, SEARCH_CACHE_MAX_BYTES, buildSnippet, collectSessionHit, decodeSearchCursor, encodeSearchCursor, normalizeSearchQuery, parseSearchScope, resetSessionSearchCache, runSessionSearchSingleFlight, searchSessions, sessionSearchCacheStats } =
  await import("../src/session-search.mjs");
const { invalidateSessionScan } = await import("../src/sessions-index.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

// ---------- 纯函数 ----------
console.log("--- pure unit ---");
{
  check("normalizeSearchQuery：trim+小写、2..200 码点、禁控制字符/换行", normalizeSearchQuery("  DeEp ") === "deep" && normalizeSearchQuery("a") === null && normalizeSearchQuery(" a ") === null && normalizeSearchQuery("a\nb") === null && normalizeSearchQuery("a\u0000b") === null && normalizeSearchQuery("a".repeat(200)) !== null && normalizeSearchQuery("a".repeat(201)) === null, String(normalizeSearchQuery("  DeEp ")));
  check("normalizeSearchQuery：中文两字合法", normalizeSearchQuery(" 搜索 ") === "搜索");
  check("parseSearchScope：缺省 title,text；合法白名单归一排序；空/重复/未知非法", JSON.stringify(parseSearchScope(null)) === JSON.stringify(["title", "text"]) && JSON.stringify(parseSearchScope("text,title")) === JSON.stringify(["title", "text"]) && parseSearchScope("") === null && parseSearchScope(" , ") === null && parseSearchScope("text,text") === null && parseSearchScope("text,bogus") === null && parseSearchScope("title,") === null);
  check("parseSearchScope：id 可单独、组合，拒绝重复", parseSearchScope("id")?.join() === "id" &&
    parseSearchScope("tool,id,title")?.join() === "title,id,tool" && parseSearchScope("id,id") === null);
  const encoded = encodeSearchCursor({ u: 123, i: "abc" });
  check("search cursor 编解码往返；坏游标 null", JSON.stringify(decodeSearchCursor(encoded)) === JSON.stringify({ u: 123, i: "abc" }) && decodeSearchCursor("not-base64-json") === null && decodeSearchCursor(Buffer.from("{}").toString("base64url")) === null && decodeSearchCursor(Buffer.from(JSON.stringify({ u: "x", i: "y" })).toString("base64url")) === null);
  check("常量与契约默认口径：64MB/256 LRU、2..200、limit 20/50、片段 40/140/3、200 文件/32MB/64MB/30 每分钟", SESSION_SEARCH.minQuery === 2 && SESSION_SEARCH.maxQuery === 200 && SESSION_SEARCH.limit === 20 && SESSION_SEARCH.limitMax === 50 && SESSION_SEARCH.snippetRadius === 40 && SESSION_SEARCH.snippetMax === 140 && SESSION_SEARCH.maxSnippets === 3 && SESSION_SEARCH.maxFilesPerRequest === 200 && SESSION_SEARCH.maxBytesPerRequest === 32 * 1024 * 1024 && SESSION_SEARCH.maxFileBytes === 64 * 1024 * 1024 && SESSION_SEARCH.ratePerMinute === 30 && SEARCH_CACHE_MAX_BYTES === 64 * 1024 * 1024);

  // 片段：空白折叠 + 两侧省略号 + 偏移在最终 snippet 上重新计算
  const longLine = `${"前".repeat(120)}\n\n  中间    正文   NEEDLE-Target 后面${"尾".repeat(80)}`;
  const snip = buildSnippet(longLine, "needle-target");
  check("buildSnippet：折叠空白成单行、含省略号、长度 ≤140", snip && !snip.snippet.includes("\n") && !/\s{2}/.test(snip.snippet) && snip.snippet.length <= SESSION_SEARCH.snippetMax && snip.snippet.startsWith("…") && snip.snippet.endsWith("…"), JSON.stringify(snip));
  check("buildSnippet：matchStart/matchLen 精确指向命中（大小写保留原文）", snip && snip.snippet.slice(snip.matchStart, snip.matchStart + snip.matchLen).toLowerCase() === "needle-target" && snip.matchStart > 0, JSON.stringify(snip && { start: snip.matchStart, len: snip.matchLen }));
  const tailSnip = buildSnippet("短正文 tailneedle", "tailneedle");
  check("buildSnippet：短文本不加省略号且偏移正确", tailSnip && tailSnip.snippet === "短正文 tailneedle" && tailSnip.snippet.slice(tailSnip.matchStart, tailSnip.matchStart + tailSnip.matchLen) === "tailneedle");
  check("buildSnippet：未命中返回 null", buildSnippet("nothing here", "zzz") === null);

  // collectSessionHit：entry 级/文本级去重 + hitCount 累加 + title 兜底
  const fakeRow = { id: "s1", name: "TitleToken", preview: "preview body", cwd: "/w", cwdExists: true, updatedAt: "2026-01-01T00:00:00.000Z" };
  const fakeSegs = [
    { entryId: "e1", role: "user", blockType: "text", turnIndex: 1, messageIndex: 0, text: "dup token" },
    { entryId: "e1", role: "assistant", blockType: "text", turnIndex: 1, messageIndex: 1, text: "dup token" },
    { entryId: "e2", role: "user", blockType: "text", turnIndex: 2, messageIndex: 0, text: "dup token" },
    { entryId: "e3", role: "user", blockType: "text", turnIndex: 3, messageIndex: 0, text: "dup token second" },
  ];
  const hit = collectSessionHit(fakeRow, fakeSegs, "dup token", ["title", "text"], 3);
  check("collectSessionHit：同 entry/同文本只留最早一条 snippet，hitCount 累加", hit && hit.hitCount === 4 && hit.matches.length === 2 && hit.matches[0].entryId === "e1" && hit.matches[1].entryId === "e3" && hit.bestRole === "user", JSON.stringify(hit));
  const titleOnlyHit = collectSessionHit(fakeRow, [], "titletoken", ["title", "text"], 3);
  check("collectSessionHit：无正文命中时退回 title 片段（blockType/role=title，entryId=null）", titleOnlyHit && titleOnlyHit.bestRole === "title" && titleOnlyHit.matches.length === 1 && titleOnlyHit.matches[0].blockType === "title" && titleOnlyHit.matches[0].role === "title" && titleOnlyHit.matches[0].entryId === null && titleOnlyHit.matches[0].turnIndex === null);

  // searchSessions：注入预算/字节/游标（纯内存，不读盘）
  const mkRow = (id, n) => ({ id, name: null, preview: null, cwd: "/w", cwdExists: true, updatedAt: new Date(1_800_000_000_000 + n * 1000).toISOString(), live: false, lastStatus: "done", empty: false });
  const fakeRows = [mkRow("a", 5), mkRow("b", 4), mkRow("c", 3), mkRow("d", 2), mkRow("e", 1)];
  const fakeFiles = new Map(fakeRows.map((r) => [r.id, { file: `/fake/${r.id}.jsonl`, size: 5, updatedAtMs: Date.parse(r.updatedAt) }]));
  const fakeLoader = async () => [{ entryId: "x1", role: "user", blockType: "text", turnIndex: 1, messageIndex: 0, text: "bytebudget token" }];
  const p1 = await searchSessions({ rows: fakeRows, filesById: fakeFiles, needle: "bytebudget", scope: ["title", "text"], limit: 20, budget: { maxBytesPerRequest: 10 }, loadSegments: fakeLoader });
  check("searchSessions：字节预算触顶（10B / 每文件 5B）⇒ 扫 2 个文件后停，truncated + nextCursor", p1.budget.filesScanned === 2 && p1.budget.bytesRead === 10 && p1.truncated === true && typeof p1.nextCursor === "string" && p1.hits.length === 2, JSON.stringify({ b: p1.budget, t: p1.truncated, h: p1.hits.length }));
  const p2 = await searchSessions({ rows: fakeRows, filesById: fakeFiles, needle: "bytebudget", scope: ["title", "text"], limit: 20, cursor: decodeSearchCursor(p1.nextCursor), budget: { maxBytesPerRequest: 15 }, loadSegments: fakeLoader });
  check("searchSessions：游标续翻跳过已扫行（不重不漏）", p2.hits.map((h) => h.sessionId).join(",") === "c,d,e" && p2.truncated === false && p2.nextCursor === null, JSON.stringify(p2.hits.map((h) => h.sessionId)));
  const p3 = await searchSessions({ rows: fakeRows, filesById: fakeFiles, needle: "bytebudget", scope: ["title", "text"], limit: 2, loadSegments: fakeLoader });
  check("searchSessions：limit 截断返回 truncated + nextCursor，total=本页命中数", p3.hits.length === 2 && p3.truncated === true && p3.total === 2 && p3.nextCursor !== null, JSON.stringify({ n: p3.hits.length, t: p3.truncated, total: p3.total }));
  const pTitle = await searchSessions({ rows: fakeRows, filesById: fakeFiles, needle: "token", scope: ["title"], limit: 20, loadSegments: async () => { throw new Error("title-only 不该读正文"); } });
  check("searchSessions：scope=title 不读文件（filesScanned=0、不调 loader）", pTitle.budget.filesScanned === 0 && pTitle.budget.bytesRead === 0);

  const byId = await searchSessions({
    rows: [mkRow("bb-11", 1), mkRow("aa-22", 2)], needle: "bb", scope: ["id", "text"],
    filesById: { "bb-11": { file: "first" }, "aa-22": { file: "second" } },
    loadSegments: async () => [{ entryId: "e1", role: "user", blockType: "text", text: "bb" }],
  });
  check("混合范围：ID 优先于正文引用，同一会话不重复、不产生跳转锚点",
    byId.hits.map((h) => h.bestRole).join() === "id,user" && byId.hits[0].matches.length === 1 &&
    byId.hits[0].matches[0].entryId === null);

  // 全局单飞：同 key 复用同一 Promise；不同 key 429；完成后解除
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const sf1 = runSessionSearchSingleFlight("same-key", async () => { calls += 1; return gate; });
  const sf2 = runSessionSearchSingleFlight("same-key", async () => { calls += 1; return "duplicate"; });
  let differentError = null;
  try {
    await runSessionSearchSingleFlight("other-key", async () => "other");
  } catch (err) {
    differentError = err;
  }
  release("first");
  const [a1, a2] = await Promise.all([sf1, sf2]);
  const after = await runSessionSearchSingleFlight("other-key", async () => "other-ok");
  check("全局单飞：同 key 并发复用（只执行一次、同结果）", calls === 1 && a1 === "first" && a2 === "first", `calls=${calls}`);
  check("全局单飞：不同 key 在飞时抛 429 rate_limited；完成后可再发起", differentError?.code === "rate_limited" && differentError?.status === 429 && after === "other-ok", `${differentError?.code}/${differentError?.status}`);
}

// ---------- 夹具 ----------
const BASE = 1_800_400_000_000;
const iso = (ms) => new Date(ms).toISOString();
const msg = (id, role, content, extra = {}) => ({
  type: "message",
  id,
  timestamp: iso(BASE),
  message: { role, content },
  ...extra,
});
const writeSession = ({ file, id, name = null, cwd, records = [], mtimeMs }) => {
  const head = [{ type: "session", id, cwd, timestamp: iso(mtimeMs) }];
  if (name) head.push({ type: "session_info", name });
  const lines = [...head, ...records].map((r) => JSON.stringify(r)).join("\n");
  fs.writeFileSync(file, `${lines}\n`);
  fs.utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
};
const addSession = (name, def) => writeSession({ file: path.join(PROJECT, `${name}.jsonl`), ...def });

// 特殊夹具（mtime 落在 BASE+10000.. 区间；budget-target 故意最旧；large 故意最新）
const S_META = [];
const meta = (id, mtimeMs, extra = {}) => S_META.push({ id, mtimeMs, ...extra });
const fileOf = {};
const add = (key, def) => {
  const file = path.join(PROJECT, `${key}.jsonl`);
  writeSession({ file, ...def });
  fileOf[def.id] = file;
  meta(def.id, def.mtimeMs);
};

const lookupId = "e01122aa-78a5-4079-b545-112233445566";
add(lookupId, {
  id: lookupId, name: "Lookup fixture", cwd: path.join(WORK, "ws1"), mtimeMs: BASE + 2,
  records: [msg("id1", "user", [{ type: "text", text: "ordinary message" }])],
});
add("s-title-only", {
  id: "s-title-only",
  name: "Alpha Project",
  cwd: path.join(WORK, "ws1"),
  mtimeMs: BASE + 10_001,
  records: [msg("su1", "user", [{ type: "text", text: "hello world body" }])],
});
add("s-body-deep", {
  id: "s-body-deep",
  cwd: path.join(WORK, "ws1"),
  mtimeMs: BASE + 10_002,
  records: [
    msg("bu1", "user", [{ type: "text", text: `${"x".repeat(200)} deepneedle tail` }]),
    msg("ba1", "assistant", [{ type: "text", text: "plain answer" }]),
  ],
});
add("s-assistant", {
  id: "s-assistant",
  cwd: path.join(WORK, "ws2"),
  mtimeMs: BASE + 10_003,
  records: [
    msg("au1", "user", [{ type: "text", text: "question body" }]),
    msg("aa1", "assistant", [{ type: "text", text: "magicanswer here" }]),
  ],
});
add("s-thinking", {
  id: "s-thinking",
  cwd: path.join(WORK, "ws2"),
  mtimeMs: BASE + 10_004,
  records: [
    msg("thu1", "user", [{ type: "text", text: "plan this" }]),
    msg("tha1", "assistant", [{ type: "thinking", thinking: "secretthought process" }, { type: "text", text: "final answer" }]),
  ],
});
add("s-tool", {
  id: "s-tool",
  cwd: path.join(WORK, "ws1"),
  mtimeMs: BASE + 10_005,
  records: [
    msg("tru1", "user", [{ type: "text", text: "run tool please" }]),
    msg("tra1", "assistant", [
      { type: "thinking", thinking: "planning" },
      { type: "text", text: "calling tool" },
      { type: "toolCall", id: "tc1", name: "argstool", arguments: { cmd: "argstoken" } },
    ]),
    { type: "message", id: "tr1", timestamp: iso(BASE), message: { role: "toolResult", toolCallId: "tc1", toolName: "argstool", content: [{ type: "text", text: "toolouttoken output" }] } },
  ],
});
add("s-notify", {
  id: "s-notify",
  cwd: path.join(WORK, "ws1"),
  mtimeMs: BASE + 10_006,
  records: [
    msg("nu1", "user", [{ type: "text", text: "【pi:restart:resume】notifytoken hidden" }]),
    msg("na1", "assistant", [{ type: "text", text: "ok reply" }]),
  ],
});
add("s-attach", {
  id: "s-attach",
  cwd: path.join(WORK, "ws1"),
  mtimeMs: BASE + 10_007,
  records: [msg("atu1", "user", [{ type: "text", text: "看图\n\n[附件] /tmp/uploads/attachtoken.png" }])],
});
add("s-stale", {
  id: "s-stale",
  name: "staletoken title",
  cwd: path.join(WORK, "moved-staletoken"),
  mtimeMs: BASE + 10_008,
  records: [msg("stu1", "user", [{ type: "text", text: "staletoken body" }])],
});
add("s-empty", {
  id: "s-empty",
  cwd: path.join(WORK, "empty-token-dir"),
  mtimeMs: BASE + 10_009,
  records: [],
});
add("s-sidebranch", {
  id: "s-sidebranch",
  cwd: path.join(WORK, "ws2"),
  mtimeMs: BASE + 10_010,
  records: [
    msg("sbu1", "user", [{ type: "text", text: "mainline start" }], { parentId: null }),
    msg("sba1", "assistant", [{ type: "text", text: "mainline reply" }], { parentId: "sbu1" }),
    msg("sba2", "assistant", [{ type: "text", text: "sidebranchtoken hidden" }], { parentId: "sbu1" }),
    msg("sba3", "assistant", [{ type: "text", text: "activecontinuation done" }], { parentId: "sba1" }),
  ],
});
add("s-dedupe", {
  id: "s-dedupe",
  cwd: path.join(WORK, "ws2"),
  mtimeMs: BASE + 10_011,
  records: [
    msg("du1", "user", [{ type: "text", text: "repeatme one" }]),
    msg("du2", "user", [{ type: "text", text: "repeatme one" }]),
    msg("da1", "assistant", [{ type: "text", text: "repeatme two" }, { type: "text", text: "repeatme two" }]),
  ],
});
add("s-many", {
  id: "s-many",
  cwd: path.join(WORK, "ws2"),
  mtimeMs: BASE + 10_012,
  records: [
    msg("mu1", "user", [{ type: "text", text: "manytoken one" }]),
    msg("mu2", "user", [{ type: "text", text: "manytoken two" }]),
    msg("mu3", "user", [{ type: "text", text: "manytoken three" }]),
    msg("mu4", "user", [{ type: "text", text: "manytoken four" }]),
  ],
});
// subagent 嵌套目录（扫描根不追；不得被搜到）
const SUBAGENT_DIR = path.join(PROJECT, "sub");
fs.mkdirSync(SUBAGENT_DIR, { recursive: true });
writeSession({
  file: path.join(SUBAGENT_DIR, "nested.jsonl"),
  id: "s-nested",
  cwd: path.join(WORK, "ws1"),
  mtimeMs: BASE + 10_013,
  records: [msg("ntu1", "user", [{ type: "text", text: "nestedonlytoken content" }])],
});

// 排序夹具（mtime 落在 BASE+30000..）
add("sort-user-new", { id: "sort-user-new", cwd: path.join(WORK, "ws1"), mtimeMs: BASE + 33_000, records: [msg("s1u1", "user", [{ type: "text", text: "sorttoken new" }])] });
add("sort-user-a", { id: "sort-user-a", cwd: path.join(WORK, "ws1"), mtimeMs: BASE + 32_000, records: [msg("s2u1", "user", [{ type: "text", text: "sorttoken a" }])] });
add("sort-user-b", { id: "sort-user-b", cwd: path.join(WORK, "ws1"), mtimeMs: BASE + 32_000, records: [msg("s3u1", "user", [{ type: "text", text: "sorttoken b" }])] });
add("sort-assistant", { id: "sort-assistant", cwd: path.join(WORK, "ws2"), mtimeMs: BASE + 34_000, records: [msg("s4a1", "assistant", [{ type: "text", text: "sorttoken assistant" }])] });
add("sort-title", { id: "sort-title", name: "sorttoken title", cwd: path.join(WORK, "ws2"), mtimeMs: BASE + 35_000, records: [] });

// 游标夹具（25 条，mtime 落在 BASE+50000+n）
for (let n = 0; n < 25; n++) {
  add(`cursor-${String(n).padStart(2, "0")}`, {
    id: `cursor-${String(n).padStart(2, "0")}`,
    cwd: path.join(WORK, "ws1"),
    mtimeMs: BASE + 50_000 + n,
    records: [msg(`cu${n}`, "user", [{ type: "text", text: `cursorneedle item ${n}` }])],
  });
}

// 超大文件夹具（>64MB 稀疏文件：头两行有效 + NUL 填充；mtime 最新）
{
  const file = path.join(PROJECT, "s-large.jsonl");
  const head = [
    { type: "session", id: "s-large", cwd: path.join(WORK, "ws1"), timestamp: iso(BASE + 90_000) },
    { type: "session_info", name: "Big Session" },
    msg("lgu1", "user", [{ type: "text", text: "hello big session" }]),
    msg("lga1", "assistant", [{ type: "text", text: "largefileneedle deep inside" }]),
  ]
    .map((r) => JSON.stringify(r))
    .join("\n");
  const fd = fs.openSync(file, "w");
  fs.writeSync(fd, `${head}\n`);
  fs.ftruncateSync(fd, 65 * 1024 * 1024 + 1024);
  fs.closeSync(fd);
  fs.utimesSync(file, new Date(BASE + 90_000), new Date(BASE + 90_000));
  fileOf["s-large"] = file;
  meta("s-large", BASE + 90_000, { large: true });
}
// 预算目标（故意最旧；前面有 ~45 个夹具，后面再加 210 个 filler 让深度 >200）
add("budget-target", {
  id: "budget-target",
  cwd: path.join(WORK, "ws2"),
  mtimeMs: BASE + 1,
  records: [msg("btu1", "user", [{ type: "text", text: "budgetneedle only here" }])],
});

// ---------- 临时 hub ----------
const { createHubServer } = await import("../src/server.mjs");
const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const BASE_URL = `http://127.0.0.1:${address.port}`;

/** 登录换一个独立的网页会话 cookie（每个 cookie 是独立限速桶，避免测试自己撞 30/min）。 */
const loginCookie = async () => {
  const res = await fetch(`${BASE_URL}/v1/web/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: hub.token }),
  });
  assert.equal(res.status, 200);
  const setCookie = res.headers.get("set-cookie") ?? "";
  const m = /pihub_session=([^;]+)/.exec(setCookie);
  assert.ok(m, `login 没拿到 cookie：${setCookie}`);
  return `pihub_session=${m[1]}`;
};
const cookies = [];
for (let i = 0; i < 6; i++) cookies.push(await loginCookie());
let cookieSeq = 0;
const nextCookie = () => cookies[cookieSeq++ % 5];

/** @returns {Promise<{status:number, body:any, ms:number, headers:Headers}>} */
const get = async (p, { auth = "rotate", headers = {}, raw = false } = {}) => {
  const started = process.hrtime.bigint();
  const h = { ...headers };
  if (auth === "rotate") h.cookie = nextCookie();
  else if (auth === "primary") h.authorization = `Bearer ${hub.token}`;
  else if (auth === "cookie") h.cookie = cookies[4];
  else if (auth === null) {
    /* 无凭据 */
  }
  const res = await fetch(`${BASE_URL}${p}`, { headers: h });
  const body = await res.json();
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  return { status: res.status, body, ms, headers: res.headers, raw };
};
const search = (qs, opts) => get(`/v1/sessions/search?${qs}`, opts);
const hitIds = (body) => (body.hits ?? []).map((h) => h.sessionId);
const qs = (params) => new URLSearchParams(params).toString();

try {
  // ID 来自会话行，而非消息 entryId、正文或首条摘要。
  {
    const result = await search(qs({ q: "AA-78A5", scope: "id" }));
    const hit = result.body.hits?.[0];
    const match = hit?.matches?.[0];
    check("scope=id：大小写不敏感子串、高亮原 ID、不伪造消息锚点", result.status === 200 &&
      result.body.total === 1 && hit?.sessionId === lookupId && hit.bestRole === "id" && hit.hitCount === 1 &&
      match?.role === "id" && match.blockType === "id" && match.snippet === lookupId &&
      match.matchStart === 6 && match.matchLen === 7 && match.entryId === null &&
      match.turnIndex === null && match.messageIndex === null, JSON.stringify(hit));
    const large = await search(qs({ q: "s-large", scope: "id,title" }));
    check("id,title 可命中超大文件，不计入正文扫描或跳过预算", hitIds(large.body).join() === "s-large" &&
      Object.values(large.body.budget).every((n) => n === 0));
    for (const q of ["s-empty", "s-stale", "s-nested", "id1", "deepneedle"]) {
      const absent = await search(qs({ q, scope: "id" }));
      check("ID 搜索排除无效、嵌套会话与非会话 ID：" + q, absent.status === 200 && absent.body.total === 0);
    }
    const other = await search(qs({ q: lookupId, scope: "id", cwd: path.join(WORK, "ws2") }));
    const normal = await search(qs({ q: lookupId }));
    const list = await get("/v1/sessions?" + qs({ q: lookupId }));
    check("ID 搜索尊重 cwd；默认范围和列表搜索不扩大", other.body.total === 0 && normal.body.total === 0 && list.body.sessions.length === 0);
    const first = await search(qs({ q: "sort-user-", scope: "id", limit: 2 }));
    const second = await search(qs({ q: "sort-user-", scope: "id", limit: 2, cursor: first.body.nextCursor }));
    check("ID 分页同时间按 ID 续翻不重不漏", [first.body, second.body].flatMap(hitIds).join() === "sort-user-new,sort-user-a,sort-user-b");
  }
  // ---------- 1) 阳性：正文深段、user/assistant、scope=thinking/tool/title ----------
  console.log("--- positive ---");
  {
    const deep = await search(qs({ q: "deepneedle" }));
    check("阳性：正文中段（preview 160 字之外）命中", deep.status === 200 && JSON.stringify(hitIds(deep.body)) === JSON.stringify(["s-body-deep"]), JSON.stringify(hitIds(deep.body)));
    const pos = deep.body.hits?.[0];
    const m0 = pos?.matches?.[0];
    check("阳性：命中结构（hitCount/bestRole/matches/片段与高亮偏移）", pos?.hitCount === 1 && pos?.bestRole === "user" && pos?.cwdExists === true && m0?.entryId === "bu1" && m0?.role === "user" && m0?.blockType === "text" && m0?.snippet.length <= SESSION_SEARCH.snippetMax && m0?.snippet.startsWith("…") && m0?.snippet.slice(m0.matchStart, m0.matchStart + m0.matchLen) === "deepneedle", JSON.stringify({ pos, m0 }));
    check("阳性：预算计数（filesScanned>0、bytesRead>0、skippedLarge=1 见超大文件用例）", deep.body.budget?.filesScanned > 0 && deep.body.budget?.bytesRead > 0 && typeof deep.body.truncated === "boolean");

    const assistant = await search(qs({ q: "magicanswer" }));
    check("阳性：assistant 正文命中（bestRole=assistant）", JSON.stringify(hitIds(assistant.body)) === JSON.stringify(["s-assistant"]) && assistant.body.hits[0].bestRole === "assistant" && assistant.body.hits[0].matches[0].role === "assistant", JSON.stringify(hitIds(assistant.body)));

    const thinkingDefault = await search(qs({ q: "secretthought" }));
    check("阴性：默认 scope（title,text）不搜 thinking", thinkingDefault.status === 200 && thinkingDefault.body.total === 0 && thinkingDefault.body.hits.length === 0, JSON.stringify(thinkingDefault.body.hits));
    const thinkingScope = await search(qs({ q: "secretthought", scope: "text,thinking" }));
    check("阳性：scope 显式含 thinking ⇒ 命中 thinking 块（blockType=thinking）", JSON.stringify(hitIds(thinkingScope.body)) === JSON.stringify(["s-thinking"]) && thinkingScope.body.hits[0].matches[0].blockType === "thinking", JSON.stringify(thinkingScope.body.hits[0]?.matches));

    const toolOutDefault = await search(qs({ q: "toolouttoken" }));
    check("阴性：默认 scope 不搜 toolResult", toolOutDefault.body.total === 0, JSON.stringify(toolOutDefault.body.hits));
    const toolOutScope = await search(qs({ q: "toolouttoken", scope: "text,tool" }));
    check("阳性：scope 含 tool ⇒ 命中 toolResult（blockType=toolResult）", JSON.stringify(hitIds(toolOutScope.body)) === JSON.stringify(["s-tool"]) && toolOutScope.body.hits[0].matches[0].blockType === "toolResult", JSON.stringify(toolOutScope.body.hits[0]?.matches));
    const toolArgsDefault = await search(qs({ q: "argstoken" }));
    check("阴性：默认 scope 不搜 toolCall 参数", toolArgsDefault.body.total === 0, JSON.stringify(toolArgsDefault.body.hits));
    const toolArgsScope = await search(qs({ q: "argstoken", scope: "text,tool" }));
    check("阳性：scope 含 tool ⇒ 命中 toolCall 参数（blockType=toolCall）", JSON.stringify(hitIds(toolArgsScope.body)) === JSON.stringify(["s-tool"]) && toolArgsScope.body.hits[0].matches[0].blockType === "toolCall", JSON.stringify(toolArgsScope.body.hits[0]?.matches));
    const toolNameScope = await search(qs({ q: "argstool", scope: "text,tool" }));
    check("阳性：scope 含 tool ⇒ 命中 toolCall 工具名", JSON.stringify(hitIds(toolNameScope.body)) === JSON.stringify(["s-tool"]) && toolNameScope.body.hits[0].matches.some((m) => m.blockType === "toolCall" && m.snippet.includes("argstool")), JSON.stringify(toolNameScope.body.hits[0]?.matches));

    const titleDefault = await search(qs({ q: "alpha" }));
    check("阳性：默认 scope 含 title（name 命中 ⇒ blockType=title）", JSON.stringify(hitIds(titleDefault.body)) === JSON.stringify(["s-title-only"]) && titleDefault.body.hits[0].bestRole === "title" && titleDefault.body.hits[0].matches[0].blockType === "title" && titleDefault.body.hits[0].matches[0].entryId === null && titleDefault.body.hits[0].matches[0].turnIndex === null, JSON.stringify(titleDefault.body.hits[0]));
    const titleOnly = await search(qs({ q: "alpha", scope: "title" }));
    check("阳性：scope=title 命中且不读正文文件（budget.filesScanned=0）", JSON.stringify(hitIds(titleOnly.body)) === JSON.stringify(["s-title-only"]) && titleOnly.body.budget.filesScanned === 0 && titleOnly.body.budget.bytesRead === 0, JSON.stringify(titleOnly.body.budget));
    const titleOnlyNoBody = await search(qs({ q: "magicanswer", scope: "title" }));
    check("阴性：scope=title 不搜正文", titleOnlyNoBody.body.total === 0 && titleOnlyNoBody.body.hits.length === 0);
  }

  // ---------- 2) 阴性控制（内容边界） ----------
  console.log("--- negative controls (content boundaries) ---");
  {
    const notify = await search(qs({ q: "notifytoken", scope: "title,text,thinking,tool" }));
    check("通知作为首条 user 仅命中标题", hitIds(notify.body).join() === "s-notify" && notify.body.hits[0].bestRole === "title", JSON.stringify(notify.body.hits));
    const notifyBody = await search(qs({ q: "notifytoken", scope: "text,thinking,tool" }));
    check("阴性：`【pi:…】` 系统通知仍不算正文", notifyBody.body.total === 0 && notifyBody.body.hits.length === 0, JSON.stringify(notifyBody.body.hits));
    const attachTail = await search(qs({ q: "attachtoken" }));
    check("阴性：附件尾注路径不参与匹配", attachTail.body.total === 0, JSON.stringify(attachTail.body.hits));
    const attachBody = await search(qs({ q: "看图" }));
    check("阳性：剥附件尾注后正文仍命中", JSON.stringify(hitIds(attachBody.body)) === JSON.stringify(["s-attach"]), JSON.stringify(hitIds(attachBody.body)));
    const stale = await search(qs({ q: "staletoken" }));
    check("阴性：cwdExists:false 的已移动工作区会话不命中", stale.body.total === 0 && stale.body.hits.length === 0, JSON.stringify(stale.body.hits));
    const empty = await search(qs({ q: "emptytoken" }));
    check("阴性：空会话（即使 cwd 含关键词）不命中", empty.body.total === 0 && empty.body.hits.length === 0, JSON.stringify(empty.body.hits));
    const side = await search(qs({ q: "sidebranchtoken" }));
    check("阴性：旁支（非活动路径）记录不命中", side.body.total === 0 && side.body.hits.length === 0, JSON.stringify(side.body.hits));
    const active = await search(qs({ q: "activecontinuation" }));
    check("阳性：活动路径上的记录命中", JSON.stringify(hitIds(active.body)) === JSON.stringify(["s-sidebranch"]), JSON.stringify(hitIds(active.body)));
    const nested = await search(qs({ q: "nestedonlytoken", scope: "title,text,thinking,tool" }));
    check("阴性：subagent 嵌套目录不搜", nested.body.total === 0 && nested.body.hits.length === 0, JSON.stringify(nested.body.hits));
  }

  // ---------- 3) 去重 / maxSnippets ----------
  console.log("--- dedupe / maxSnippets ---");
  {
    const dedupe = await search(qs({ q: "repeatme" }));
    const hit = dedupe.body.hits.find((h) => h.sessionId === "s-dedupe");
    check("去重：重复文本只留最早一条片段、hitCount 累加（entry/文本两层）", Boolean(hit) && hit.hitCount === 4 && hit.matches.length === 2 && hit.matches[0].entryId === "du1" && hit.matches[1].entryId === "da1", JSON.stringify(hit));
    const many = await search(qs({ q: "manytoken" }));
    const mhit = many.body.hits.find((h) => h.sessionId === "s-many");
    check("maxSnippets：每会话最多 3 条片段，超出置 truncated:true（total 仍按会话计）", Boolean(mhit) && mhit.matches.length === SESSION_SEARCH.maxSnippets && mhit.hitCount === 4 && many.body.truncated === true && many.body.total === 1, JSON.stringify({ m: mhit?.matches?.length, hc: mhit?.hitCount, t: many.body.truncated, total: many.body.total }));
  }

  // ---------- 4) 排序 ----------
  console.log("--- sorting ---");
  {
    const sorted = await search(qs({ q: "sorttoken" }));
    const ids = hitIds(sorted.body);
    const want = ["sort-user-new", "sort-user-a", "sort-user-b", "sort-assistant", "sort-title"];
    check("排序：bestRole（user>assistant>toolResult>title）→ updatedAt 倒序 → sessionId 升序", JSON.stringify(ids) === JSON.stringify(want), JSON.stringify(ids));
  }

  // ---------- 5) 游标分页 / limit 夹紧 ----------
  console.log("--- cursor paging / limit clamp ---");
  {
    const seen = [];
    let cursor = null;
    let pages = 0;
    let lastTruncated = true;
    for (; pages < 10; pages++) {
      const page = await search(qs({ q: "cursorneedle", limit: "10", ...(cursor ? { cursor } : {}) }));
      if (page.status !== 200) break;
      seen.push(...hitIds(page.body));
      lastTruncated = page.body.truncated;
      cursor = page.body.nextCursor;
      if (!cursor) break;
    }
    check("游标翻页：25 条全部覆盖、不重不漏（每页 bestRole→updatedAt→id）", seen.length === 25 && new Set(seen).size === 25 && pages === 2 && lastTruncated === false && cursor === null && seen[0] === "cursor-24" && seen[24] === "cursor-00", `pages=${pages + 1} seen=${seen.length} uniq=${new Set(seen).size} first=${seen[0]} last=${seen[24]}`);
    const clamped = await search(qs({ q: "cursorneedle", limit: "999" }));
    check("limit=999 ⇒ 夹到上限 50（不报错，返回全部 25 条）", clamped.status === 200 && clamped.body.hits.length === 25 && clamped.body.truncated === false, `status=${clamped.status} rows=${clamped.body.hits?.length}`);
    const emptyCursorPage = await search(qs({ q: "cursorneedle", cursor: encodeSearchCursor({ u: 1, i: "zzz" }) }));
    check("游标在最早处之后仍返回空页（200，不 500）", emptyCursorPage.status === 200 && emptyCursorPage.body.hits.length === 0 && emptyCursorPage.body.nextCursor === null && emptyCursorPage.body.truncated === false, JSON.stringify(emptyCursorPage.body));
  }

  // ---------- 6) 超大文件（>64MB 跳过 + skippedLarge 诚实计数） ----------
  console.log("--- large file ---");
  {
    const large = await search(qs({ q: "largefileneedle" }));
    check(">64MB 会话文件被跳过（不命中标题/正文）并在 budget.skippedLarge 计数", large.status === 200 && large.body.total === 0 && large.body.hits.length === 0 && large.body.budget.skippedLarge === 1 && large.body.budget.filesScanned >= 1, JSON.stringify({ budget: large.body.budget, hits: large.body.hits }));
  }

  // ---------- 7) 输入卫生 ----------
  console.log("--- input hygiene ---");
  {
    const badQ = [
      ["缺 q", ""],
      ["q 空串", "q="],
      ["q 纯空白", "q=%20%20"],
      ["q 1 字", "q=a"],
      ["q 201 字", `q=${"a".repeat(201)}`],
      ["q 含换行", "q=ab%0Acd"],
      ["q 含控制字符", "q=ab%09cd"],
    ];
    for (const [label, qstr] of badQ) {
      const r = await search(qstr);
      check(`输入卫生：${label} ⇒ 400 invalid_q`, r.status === 400 && r.body?.error?.code === "invalid_q", `${r.status} ${JSON.stringify(r.body?.error ?? null)}`);
    }
    const badScope = [
      ["scope 空", "scope="],
      ["scope 纯空白", "scope=%20"],
      ["scope 空 token", "scope=text,,title"],
      ["scope 重复 token", "scope=title,title"],
      ["scope 未知 token", "scope=title,bogus"],
      ["scope 尾逗号", "scope=title,"],
    ];
    for (const [label, qstr] of badScope) {
      const r = await search(`q=alpha&${qstr}`);
      check(`输入卫生：${label} ⇒ 400 invalid_q`, r.status === 400 && r.body?.error?.code === "invalid_q", `${r.status} ${JSON.stringify(r.body?.error ?? null)}`);
    }
    for (const [label, cursor] of [["非 base64url/JSON", "not-a-cursor"], ["缺字段", Buffer.from("{}").toString("base64url")], ["字段类型坏", Buffer.from(JSON.stringify({ u: "x", i: "y" })).toString("base64url")]]) {
      const r = await search(qs({ q: "alpha", cursor }));
      check(`输入卫生：坏 cursor（${label}）⇒ 400 invalid_before`, r.status === 400 && r.body?.error?.code === "invalid_before", `${r.status} ${JSON.stringify(r.body?.error ?? null)}`);
    }
    for (const bad of ["0", "-1", "abc", "1.5"]) {
      const r = await search(qs({ q: "alpha", limit: bad }));
      check(`输入卫生：limit=${bad} ⇒ 400 invalid_limit`, r.status === 400 && r.body?.error?.code === "invalid_limit", `${r.status} ${JSON.stringify(r.body?.error ?? null)}`);
    }
  }

  // ---------- 8) 鉴权 ----------
  console.log("--- auth ---");
  {
    const none = await get(`/v1/sessions/search?q=alpha`, { auth: null });
    check("鉴权：无凭据 ⇒ 401", none.status === 401, `status=${none.status} ${JSON.stringify(none.body?.error ?? null)}`);
    const primary = await search(qs({ q: "alpha" }), { auth: "primary" });
    check("鉴权：主令牌 Bearer 可读", primary.status === 200 && primary.body.hits.length === 1, `status=${primary.status}`);
    const cookie = await search(qs({ q: "alpha" }), { auth: "cookie" });
    check("鉴权：网页会话 cookie GET 可读且不需要 CSRF（与 sessions-list 同档）", cookie.status === 200 && cookie.body.hits.length === 1, `status=${cookie.status}`);
  }

  // ---------- 9) 旧 `?q=` 不回归 ----------
  console.log("--- old /v1/sessions?q= unchanged ---");
  {
    const oldDeep = await get(`/v1/sessions?q=deepneedle`);
    check("旧 ?q= 不搜正文（正文深段命中词在旧端点 total=0）", oldDeep.status === 200 && oldDeep.body.total === 0 && oldDeep.body.sessions.length === 0, `total=${oldDeep.body.total}`);
    check("旧 ?q= 响应逐字段面不变（只有 sessions/total/truncated）", JSON.stringify(Object.keys(oldDeep.body)) === JSON.stringify(["sessions", "total", "truncated"]), Object.keys(oldDeep.body).join(","));
    const oldAlpha = await get(`/v1/sessions?q=alpha`);
    check("旧 ?q= 仍按标题/摘要/cwd 命中（alpha ⇒ s-title-only）", JSON.stringify((oldAlpha.body.sessions ?? []).map((s) => s.id)) === JSON.stringify(["s-title-only"]), JSON.stringify((oldAlpha.body.sessions ?? []).map((s) => s.id)));
    const oldStale = await get(`/v1/sessions?q=staletoken`);
    check("旧 ?q= 仍排除 cwdExists:false", oldStale.body.total === 0, `total=${oldStale.body.total}`);
  }

  // ---------- 10) 限流（专用 cookie 桶，31 次/分） ----------
  console.log("--- rate limit ---");
  {
    const rateCookie = cookies[5];
    const statuses = [];
    let last = null;
    for (let i = 0; i < 31; i++) {
      const r = await get(`/v1/sessions/search?q=zz&scope=title`, { auth: null, headers: { cookie: rateCookie } });
      statuses.push(r.status);
      last = r;
    }
    check("限流：每身份 30 次/分，前 30 次放行、第 31 次 429 rate_limited + Retry-After", statuses.slice(0, 30).every((s) => s === 200) && last.status === 429 && last.body?.error?.code === "rate_limited" && last.body?.error?.retryable === true && last.body?.error?.retryAfterMs === 5000 && last.headers.get("retry-after") === "5", `statuses=${statuses.slice(27).join(",")} retry-after=${last.headers.get("retry-after")}`);
  }

  // ---------- 11) 冷/热/预算触顶耗时读数 ----------
  console.log("--- timings ---");
  {
    resetSessionSearchCache();
    const cold = [];
    for (let i = 0; i < 3; i++) {
      resetSessionSearchCache();
      cold.push((await search(qs({ q: "cursorneedle", limit: "10" }))).ms);
    }
    const statsAfterCold = sessionSearchCacheStats();
    const warm = [];
    for (let i = 0; i < 8; i++) warm.push((await search(qs({ q: "cursorneedle", limit: "10" }))).ms);
    const statsAfterWarm = sessionSearchCacheStats();
    check("缓存读数：冷查询产生 miss，热查询命中段缓存（hit 增长）", statsAfterWarm.hits > statsAfterCold.hits && statsAfterWarm.misses >= 1, JSON.stringify({ cold: statsAfterCold, warm: statsAfterWarm }));
    const p50 = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    const ms = (x) => `${x.toFixed(2)}ms`;
    console.log(`[timings] ${S_META.length} 会话夹具：冷(清空段缓存) p50=${ms(p50(cold))} max=${ms(Math.max(...cold))} · 热(段缓存命中) p50=${ms(p50(warm))} max=${ms(Math.max(...warm))}`);
    check("耗时读数非空（冷/热两组都有数）", cold.length === 3 && warm.length === 8 && cold.every((x) => x > 0) && warm.every((x) => x > 0));
  }

  // ---------- 12) 阴性控制探针（坏样本必须红） ----------
  console.log("--- negative control probes ---");
  {
    const probeSrc = path.join(tmp, "probe");
    fs.cpSync(path.join(ROOT, "src"), path.join(probeSrc, "src"), { recursive: true });
    fs.copyFileSync(path.join(ROOT, "package.json"), path.join(probeSrc, "package.json"));
    const hubModules = path.join(ROOT, "node_modules");
    if (fs.existsSync(hubModules)) fs.symlinkSync(hubModules, path.join(probeSrc, "node_modules"), "dir");
    const runner = path.join(probeSrc, "probe-runner.mjs");
    fs.writeFileSync(
      runner,
      `import { createHubServer } from "./src/server.mjs";
const kind = process.env.PROBE_KIND;
const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
const addr = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = "http://127.0.0.1:" + addr.port;
let problem = "";
try {
  const cookieRes = await fetch(base + "/v1/web/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: hub.token }) });
  const cookie = (/pihub_session=([^;]+)/.exec(cookieRes.headers.get("set-cookie") ?? "") ?? [])[0] ?? "";
  const res = await fetch(base + "/v1/sessions/search?q=" + (kind === "body" ? "deepneedle" : "secretthought"), { headers: { cookie } });
  const body = await res.json();
  const ids = (body.hits ?? []).map((h) => h.sessionId);
  if (kind === "body") {
    if (res.status !== 200) problem = "status=" + res.status;
    else if (JSON.stringify(ids) !== JSON.stringify(["s-body-deep"])) problem = "ids=" + JSON.stringify(ids);
  } else if (kind === "default-thinking") {
    if (res.status !== 200) problem = "status=" + res.status;
    else if (ids.length !== 0) problem = "默认 scope 不该命中 thinking，实际 ids=" + JSON.stringify(ids);
  } else problem = "unknown PROBE_KIND=" + kind;
} finally {
  await hub.close?.();
}
if (problem) { console.log("PROBE-FAIL " + kind + ": " + problem); process.exit(1); }
console.log("PROBE-OK " + kind);
`,
    );
    const probeEnv = { ...process.env, PI_HUB_CONFIG_DIR: path.join(tmp, "probe-config"), PI_CODING_AGENT_SESSION_DIR: SESSIONS };
    const runProbe = (kind) => {
      const res = spawnSync(process.execPath, [runner], { cwd: probeSrc, env: { ...probeEnv, PROBE_KIND: kind }, encoding: "utf8", timeout: 120_000 });
      return { ok: res.status === 0, status: res.status, out: `${res.stdout ?? ""}${res.stderr ?? ""}`.trim() };
    };
    const baseBody = runProbe("body");
    const baseThinking = runProbe("default-thinking");
    check("基线探针：正文命中用例成立", baseBody.ok, baseBody.out);
    check("基线探针：默认 scope 不命中 thinking 成立", baseThinking.ok, baseThinking.out);

    const searchFile = path.join(probeSrc, "src", "session-search.mjs");
    const originalSearch = fs.readFileSync(searchFile, "utf8");
    // 坏样本 A：正文段永远为空（等价于「正文搜索被关掉」）⇒ 正文命中用例必红。
    const brokenBody = originalSearch.replace("segments = await loadSegments(fileEntry);", "segments = [];");
    assert.notEqual(brokenBody, originalSearch, "坏样本 A 锚点漂了");
    fs.writeFileSync(searchFile, brokenBody);
    const mutantA = runProbe("body");
    fs.writeFileSync(searchFile, originalSearch);
    check("阴性控制 A：正文段被关掉 ⇒ 正文命中探针必红", !mutantA.ok, `status=${mutantA.status} ${mutantA.out}`);
    // 坏样本 B：默认 scope 偷带 thinking ⇒ 默认不搜 thinking 的阴性用例必红。
    const leakedThinking = originalSearch.replace('const DEFAULT_SCOPE = Object.freeze(["title", "text"]);', 'const DEFAULT_SCOPE = Object.freeze(["title", "text", "thinking"]);');
    assert.notEqual(leakedThinking, originalSearch, "坏样本 B 锚点漂了");
    fs.writeFileSync(searchFile, leakedThinking);
    const mutantB = runProbe("default-thinking");
    const mutantBbody = runProbe("body");
    fs.writeFileSync(searchFile, originalSearch);
    check("阴性控制 B：默认 scope 偷带 thinking ⇒ 阴性探针必红", !mutantB.ok, `status=${mutantB.status} ${mutantB.out}`);
    check("阴性控制 B：正文命中探针仍绿（红的是被改坏的那一维）", mutantBbody.ok, mutantBbody.out);
  }

  // ---------- 13) 预算触顶（最后做：临时加 210 个 filler，让目标深度 >200 文件） ----------
  console.log("--- budget (files) ---");
  {
    for (let n = 0; n < 210; n++) {
      const id = `filler-${String(n).padStart(3, "0")}`;
      writeSession({
        file: path.join(PROJECT, `${id}.jsonl`),
        id,
        cwd: path.join(WORK, "ws1"),
        mtimeMs: BASE + 100_000 + n,
        records: [msg(`fu${n}`, "user", [{ type: "text", text: `generic filler body ${n}` }])],
      });
    }
    invalidateSessionScan();
    const exact = await search(qs({ q: lookupId, scope: "id" }));
    check("完整 ID 直达 200 文件窗口之外的旧会话，正文预算为零", hitIds(exact.body).join() === lookupId &&
      exact.body.truncated === false && exact.body.nextCursor === null && exact.body.budget.filesScanned === 0);
    const page1 = await search(qs({ q: "budgetneedle" }), { auth: "primary" });
    check("预算：200 文件触顶 ⇒ truncated:true + nextCursor；budget.filesScanned=200", page1.status === 200 && page1.body.truncated === true && typeof page1.body.nextCursor === "string" && page1.body.budget.filesScanned === 200 && page1.body.hits.length === 0, JSON.stringify({ budget: page1.body.budget, truncated: page1.body.truncated, hits: page1.body.hits.length }));
    check("预算：truncated 时 total 是下界（0 ≤ 真实命中数 1，不得谎报全量）", page1.body.total === 0, `total=${page1.body.total}`);
    const page2 = await search(qs({ q: "budgetneedle", cursor: page1.body.nextCursor }), { auth: "primary" });
    const target = page2.body.hits.find((h) => h.sessionId === "budget-target");
    check("预算：用 nextCursor 续翻最终找到目标（不丢命中）", page2.status === 200 && Boolean(target) && page2.body.total === 1 && page2.body.truncated === false && page2.body.nextCursor === null, JSON.stringify({ hits: hitIds(page2.body), truncated: page2.body.truncated, budget: page2.body.budget }));
    const p50 = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    const budgetMs = [];
    for (let i = 0; i < 3; i++) budgetMs.push((await search(qs({ q: "budgetneedle" }), { auth: "primary" })).ms);
    console.log(`[timings] 预算触顶(200 文件) p50=${p50(budgetMs).toFixed(2)}ms max=${Math.max(...budgetMs).toFixed(2)}ms`);
    check("耗时读数非空（预算触顶组有数）", budgetMs.length === 3 && budgetMs.every((x) => x > 0));
  }
} finally {
  try {
    await hub.close?.();
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响结论 */
  }
}

console.log(failures === 0 ? "SESSIONS-BODY-SEARCH: OK" : `SESSIONS-BODY-SEARCH: ${failures} FAILURE(S)`);
assert.equal(failures, 0);
