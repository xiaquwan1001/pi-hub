#!/usr/bin/env node
/**
 * `GET /v1/sessions` 的分页/截断契约（suite-hardening lane A）。
 *
 * 旧行为（向后兼容，只增字段）：
 *   { sessions: [...] }                       —— 200 默认 / limit / before 语义不变
 * 新增：
 *   total     = 去重后的全局会话数（含未落盘 live 行，不受 limit/before 影响）
 *   truncated = total > 本次返回条数
 *
 * 覆盖：
 *   1) limit=1 时 total 仍是全量（证明 total 来自全量扫描，不是切片长度）；
 *   2) truncated 随 limit 变化：limit<total ⇒ true，limit≥total ⇒ false；
 *   3) before 游标能一路翻到最旧一条（夹具 1200 条 > 旧的 MAX_SESSIONS_LIMIT=1000，
 *      证明 before 路径不再被 1000 硬顶卡住）；
 *   4) before 是严格小于：下一页首行必须早于游标；
 *   5) 坏样本自证：把 total 当成返回长度 ⇒ 断言必红。
 *
 * 不 spawn pi、不联网：会话库用 `PI_CODING_AGENT_SESSION_DIR` 指到 tmp 现造 1200 个 jsonl。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-paging-"));
const SESSIONS = path.join(tmp, "sessions");
const PROJECT = path.join(SESSIONS, "--tmp-paging--");
fs.mkdirSync(PROJECT, { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;

const N = process.argv.includes("--small") ? 3 : 1200;
const SMALL = N < 1200;
const BASE = 1_800_000_000_000; // 固定基准，避免依赖当前时间
const uuid = (n) =>
  `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
const iso = (n) => new Date(BASE + n * 1000).toISOString();

/**
 * 第 n 个会话：mtime 越大越新；id 与 n 一一对应。
 * `turns` > 1 只给最新那个会话用（`RICH`）：`/history?around=` 需要一个多轮会话当锚点语料，
 * 但文件个数不能变（上面那些 total/truncated 断言按「会话数 = N」写的）。
 * 每轮两条记录，`rec.id` = `${n}-u<t>` / `${n}-a<t>`。
 */
function writeSession(n, turns = 1) {
  const id = uuid(n);
  const ts = iso(n);
  const recs = [{ type: "session", id, cwd: "/tmp/paging", timestamp: ts }];
  for (let t = 1; t <= turns; t++) {
    recs.push({ type: "message", id: `${n}-u${t}`, timestamp: ts, message: { role: "user", content: [{ type: "text", text: `会话 ${n} 第 ${t} 轮` }] } });
    recs.push({ type: "message", id: `${n}-a${t}`, timestamp: ts, message: { role: "assistant", content: [{ type: "text", text: `回答 ${t}` }], stopReason: "stop" } });
  }
  const file = path.join(PROJECT, `${n}.jsonl`);
  fs.writeFileSync(file, `${recs.map((r) => JSON.stringify(r)).join("\n")}\n`);
  fs.utimesSync(file, new Date(BASE + n * 1000), new Date(BASE + n * 1000));
}

/** 多轮语料会话（最新一条）：6 轮 / 12 条消息，给 `around` 用。 */
const RICH = N - 1;
const RICH_ID = uuid(RICH);
for (let n = 0; n < N; n++) writeSession(n, n === RICH ? 6 : 1);

const { createHubServer } = await import("../src/server.mjs");
const { listSessions, countSessions, sliceHistoryAround } = await import("../src/sessions-index.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
/** 坏样本自证：同一条断言在坏样本上必须为红，否则算恒真。 */
const checkWithBadSample = (name, assertion, good, bad, detail = "") => {
  const green = assertion(good) === true;
  const red = assertion(bad) === false;
  check(`${name}（坏样本自证：${red ? "红" : "恒真 ✗"}）`, green && red, detail);
};

// ---------- 索引层：countSessions 不受 limit 影响 ----------
check("countSessions 返回全量", countSessions({ force: true }) === N, `got=${countSessions()}`);
check("listSessions limit 只切片", listSessions({ limit: 1, force: true }).length === 1);
checkWithBadSample(
  "countSessions ≠ 切片长度",
  (count) => count === N,
  countSessions({ force: true }),
  1,
);

// ---------- 索引层：sliceHistoryAround（`/history?around=` 的纯函数） ----------
{
  // 5 轮 / 10 条：0 su1,1 sa1,2 su2,3 sa2,4 su3,5 sa3,6 su4,7 sa4,8 su5,9 sa5
  const flat = [];
  for (let t = 1; t <= 5; t++) {
    flat.push({ role: "user", entryId: `su${t}` });
    flat.push({ role: "assistant", entryId: `sa${t}` });
  }
  const ids = (page) => page.messages.map((m) => m.entryId).join(",");

  const first = sliceHistoryAround(flat, "su1", 4);
  check("around 首条：锚点下标 0 / hasOlder=false / hasNewer=true",
    first.anchorIndex === 0 && first.hasOlder === false && first.hasNewer === true,
    `anchor=${first.anchorIndex} older=${first.hasOlder} newer=${first.hasNewer}`);
  check("around 首条：窗口夹在页首（4 条，nextBefore=null）",
    ids(first) === "su1,sa1,su2,sa2" && first.nextBefore === null && first.hasMore === false, ids(first));

  const mid = sliceHistoryAround(flat, "su3", 4);
  check("around 中间条：锚点下标 4 / 前后都有",
    mid.anchorIndex === 4 && mid.hasOlder === true && mid.hasNewer === true,
    `anchor=${mid.anchorIndex} older=${mid.hasOlder} newer=${mid.hasNewer}`);
  check("around 中间条：页头对齐到 user 且包住锚点",
    ids(mid) === "su2,sa2,su3,sa3,su4" && mid.nextBefore === "su2", `${ids(mid)} nextBefore=${mid.nextBefore}`);

  const last = sliceHistoryAround(flat, "sa5", 4);
  check("around 末条：锚点下标 9 / hasOlder=true / hasNewer=false",
    last.anchorIndex === 9 && last.hasOlder === true && last.hasNewer === false,
    `anchor=${last.anchorIndex} older=${last.hasOlder} newer=${last.hasNewer}`);
  check("around 末条：窗口夹在页尾（4 条）", ids(last) === "su4,sa4,su5,sa5", ids(last));

  const dflt = sliceHistoryAround(flat, "su3");
  check("around 缺省 limit：用 HISTORY_PAGE_DEFAULT（此处 ≥ 全量 ⇒ 全 10 条）",
    dflt.messages.length === 10 && dflt.total === 10, `n=${dflt.messages.length}`);
  checkWithBadSample("around 页码不等于全量", (n) => n === 10, dflt.messages.length, first.messages.length);

  let code = null;
  try { sliceHistoryAround(flat, "nope", 4); } catch (err) { code = err.code; }
  check("around 未知 entryId：抛 unknown_anchor（路由据此 404 unknown_entry）", code === "unknown_anchor", `code=${code}`);
}

const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };

async function page(query = "") {
  const res = await fetch(`${base}/v1/sessions${query}`, { headers: auth });
  const body = await res.json();
  return { status: res.status, body };
}

async function history(id, query = "") {
  const res = await fetch(`${base}/v1/sessions/${encodeURIComponent(id)}/history${query}`, { headers: auth });
  const body = await res.json();
  return { status: res.status, body };
}

try {
  // ---------- 1) limit=1：total 仍是全量，truncated=true ----------
  {
    const { status, body } = await page("?limit=1");
    check("limit=1 → 200 且只回 1 行", status === 200 && body.sessions.length === 1, `n=${body.sessions?.length}`);
    check("limit=1 → total 仍是全量（不是切片长度）", body.total === N, `total=${body.total}`);
    check("limit=1 → truncated=true", body.truncated === true, `truncated=${body.truncated}`);
    checkWithBadSample(
      "total 不是返回长度",
      (total) => total === N,
      body.total,
      body.sessions.length,
    );
  }

  // ---------- 2) truncated 随 limit 变化 ----------
  if (!SMALL) {
    const mid = await page("?limit=50");
    check("limit=50 → 50 行 / total=1200 / truncated=true",
      mid.body.sessions.length === 50 && mid.body.total === N && mid.body.truncated === true,
      `n=${mid.body.sessions.length} total=${mid.body.total} truncated=${mid.body.truncated}`);

    const big = await page(`?limit=${N}`);
    check(`limit=${N} → 仍按 MAX_SESSIONS_LIMIT=1000 截断 / total=1200 / truncated=true`,
      big.body.sessions.length === 1000 && big.body.total === N && big.body.truncated === true,
      `n=${big.body.sessions.length} total=${big.body.total} truncated=${big.body.truncated}`);

    const over = await page("?limit=5000");
    check("limit=5000 → 仍按 MAX_SESSIONS_LIMIT=1000 截断（旧硬顶不变）",
      over.body.sessions.length === 1000 && over.body.total === N && over.body.truncated === true,
      `n=${over.body.sessions.length} total=${over.body.total}`);
  } else {
    // 小块语料：truncated=false 分支（limit ≥ total 时必须为假，证明不是恒 true）
    const all = await page(`?limit=${N}`);
    check(`小语料 limit=${N} → ${N} 行 / total=${N} / truncated=false`,
      all.body.sessions.length === N && all.body.total === N && all.body.truncated === false,
      `n=${all.body.sessions.length} total=${all.body.total} truncated=${all.body.truncated}`);
    const over = await page("?limit=50");
    check("小语料 limit=50 → 全量 / truncated=false",
      over.body.sessions.length === N && over.body.truncated === false,
      `n=${over.body.sessions.length} truncated=${over.body.truncated}`);
  }

  // ---------- 3) before 游标翻到底（>1000 条） ----------
  if (!SMALL) {
    const seen = new Set();
    let before = null;
    let pages = 0;
    let lastRow = null;
    for (;;) {
      const q = before ? `?limit=200&before=${encodeURIComponent(before)}` : "?limit=200";
      const { status, body } = await page(q);
      if (status !== 200) { check(`翻页 ${pages} 状态 200`, false, `status=${status}`); break; }
      if (body.total !== N) check(`翻页 ${pages} total 恒为 1200`, false, `total=${body.total}`);
      if (body.sessions.length === 0) break;
      for (const row of body.sessions) {
        if (seen.has(row.id)) check("翻页无重复 id", false, `dup=${row.id}`);
        seen.add(row.id);
      }
      if (lastRow && Date.parse(body.sessions[0].updatedAt) >= Date.parse(before)) {
        check("before 是严格小于（下一页首行更旧）", false, `before=${before} first=${body.sessions[0].updatedAt}`);
      }
      lastRow = body.sessions[body.sessions.length - 1];
      before = lastRow.updatedAt;
      pages++;
      if (pages > 50) { check("翻页在 50 页内结束", false, `pages=${pages}`); break; }
    }
    check(`翻页覆盖全部 ${N} 条（含 >1000 的部分）`, seen.size === N, `seen=${seen.size} pages=${pages}`);
    check("能翻到最旧一条", seen.has(uuid(0)), `oldest=${uuid(0)}`);
    check("翻到最新一条", seen.has(uuid(N - 1)), `newest=${uuid(N - 1)}`);
    check("最旧 id 的 updatedAt 与夹具一致", lastRow?.id === uuid(0) && Date.parse(lastRow.updatedAt) === BASE, `last=${lastRow?.id}`);
  }

  // ---------- 4) before 非法 → 400（旧口径维护） ----------
  {
    const bad = await page("?before=not-a-timestamp");
    check("before 非法 → 400 invalid_before",
      bad.status === 400 && bad.body.error?.code === "invalid_before", JSON.stringify(bad.body));
  }

  // ---------- 5) 向后兼容：只增字段，sessions 数组形状不变 ----------
  {
    const { body } = await page("?limit=3");
    check("sessions 仍是数组且每行有 id/cwd/updatedAt",
      Array.isArray(body.sessions) && body.sessions.every((r) => r.id && "cwd" in r && r.updatedAt));
    check("新增字段只有 total/truncated（键集合可枚举）",
      Object.keys(body).sort().join(",") === "sessions,total,truncated",
      Object.keys(body).join(","));
  }

  // ---------- 5b) /history?around=<entryId>：以检查点为中心的一页 ----------
  // RICH_ID 有 6 轮 / 12 条：0 u1,1 a1,2 u2,3 a2,4 u3,5 a3,6 u4,7 a4,8 u5,9 a5,10 u6,11 a6
  {
    const eid = (t) => `${RICH}-${t}`;
    const ids = (body) => body.messages.map((m) => m.entryId).join(",");

    const first = await history(RICH_ID, `?around=${encodeURIComponent(eid("u1"))}&limit=4`);
    check("around 首条 → 200 / anchorIndex=0 / hasOlder=false / hasNewer=true",
      first.status === 200 && first.body.anchorIndex === 0 && first.body.hasOlder === false && first.body.hasNewer === true,
      `${first.status} ${JSON.stringify({ a: first.body.anchorIndex, o: first.body.hasOlder, n: first.body.hasNewer })}`);
    check("around 首条 → 窗口 u1,a1,u2,a2 / total=12 / nextBefore=null",
      ids(first.body) === [eid("u1"), eid("a1"), eid("u2"), eid("a2")].join(",") && first.body.total === 12 && first.body.nextBefore === null,
      `${ids(first.body)} total=${first.body.total}`);
    checkWithBadSample("around 首条 hasOlder 不是恒 true", (v) => v === false, first.body.hasOlder, first.body.hasNewer);

    const last = await history(RICH_ID, `?around=${encodeURIComponent(eid("a6"))}&limit=4`);
    check("around 末条 → anchorIndex=11 / hasOlder=true / hasNewer=false",
      last.status === 200 && last.body.anchorIndex === 11 && last.body.hasOlder === true && last.body.hasNewer === false,
      `${last.status} ${JSON.stringify({ a: last.body.anchorIndex, o: last.body.hasOlder, n: last.body.hasNewer })}`);
    check("around 末条 → 窗口夹在页尾 / nextBefore=u5",
      ids(last.body) === [eid("u5"), eid("a5"), eid("u6"), eid("a6")].join(",") && last.body.nextBefore === eid("u5"),
      `${ids(last.body)} nextBefore=${last.body.nextBefore}`);

    const mid = await history(RICH_ID, `?around=${encodeURIComponent(eid("u4"))}&limit=4`);
    check("around 中间条 → anchorIndex=6 / 前后都有",
      mid.status === 200 && mid.body.anchorIndex === 6 && mid.body.hasOlder === true && mid.body.hasNewer === true,
      `${mid.status} ${JSON.stringify({ a: mid.body.anchorIndex, o: mid.body.hasOlder, n: mid.body.hasNewer })}`);
    // 页头对齐到 user（a3 → 退到 u3），所以可能比 limit 多一条；页尾与 sliceHistoryPage 一样不拆轮，
    // 尾条 u5 的半轮由客户端下一次 around/before 补全。
    check("around 中间条 → 页头对齐 user（u3 起）且包住锚点",
      ids(mid.body) === [eid("u3"), eid("a3"), eid("u4"), eid("a4"), eid("u5")].join(","),
      ids(mid.body));

    const dflt = await history(RICH_ID, `?around=${encodeURIComponent(eid("u4"))}`);
    check("around 缺省 limit → 用默认页大小（此处 ≥ 全量 ⇒ 12 条、前后都到头）",
      dflt.status === 200 && dflt.body.messages.length === 12 && dflt.body.hasOlder === false && dflt.body.hasNewer === false,
      `n=${dflt.body.messages.length} older=${dflt.body.hasOlder} newer=${dflt.body.hasNewer}`);

    const unknown = await history(RICH_ID, "?around=not-an-entry&limit=4");
    check("around 未知 entryId → 404 unknown_entry",
      unknown.status === 404 && unknown.body.error?.code === "unknown_entry", `${unknown.status} ${JSON.stringify(unknown.body)}`);

    const unknownSession = await history(uuid(0).replace(/.$/, "f"), "?around=x&limit=4");
    check("around 未知会话 → 404 unknown_session",
      unknownSession.status === 404 && unknownSession.body.error?.code === "unknown_session",
      `${unknownSession.status} ${JSON.stringify(unknownSession.body)}`);

    // 旧行为不变：不带 around 时 `limit` 仍是「最新 limit 条」，且不多出 around 字段。
    const plain = await history(RICH_ID, "?limit=4");
    check("不带 around：仍是「最新 4 条」且不出现 anchorIndex/hasOlder/hasNewer",
      plain.status === 200 && ids(plain.body) === [eid("u5"), eid("a5"), eid("u6"), eid("a6")].join(",")
        && !("anchorIndex" in plain.body) && !("hasNewer" in plain.body),
      `${ids(plain.body)} keys=${Object.keys(plain.body).join(",")}`);
  }

  // ---------- 6) 小块语料单独跑一遍：覆盖 truncated=false 分支 ----------
  if (!SMALL) {
    const { spawnSync } = await import("node:child_process");
    const r = spawnSync(process.execPath, [path.resolve(process.argv[1]), "--small"], { encoding: "utf8" });
    const ok = r.status === 0 && /SESSION-PAGING: OK/.test(r.stdout || "");
    check("小语料（truncated=false 分支）子进程通过", ok, ok ? "" : (r.stdout || "") + (r.stderr || ""));
  }
} finally {
  try { await hub.close?.(); } catch { /* ignore */ }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(failures === 0 ? "SESSION-PAGING: OK" : `SESSION-PAGING: ${failures} FAILURE(S)`);
assert.equal(failures, 0);
