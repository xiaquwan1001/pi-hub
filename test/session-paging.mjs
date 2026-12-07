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

/** 第 n 个会话：mtime 越大越新；id 与 n 一一对应。 */
function writeSession(n) {
  const id = uuid(n);
  const ts = iso(n);
  const recs = [
    { type: "session", id, cwd: "/tmp/paging", timestamp: ts },
    { type: "message", id: "u1", timestamp: ts, message: { role: "user", content: [{ type: "text", text: `会话 ${n}` }] } },
    { type: "message", id: "a1", timestamp: ts, message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" } },
  ];
  const file = path.join(PROJECT, `${n}.jsonl`);
  fs.writeFileSync(file, `${recs.map((r) => JSON.stringify(r)).join("\n")}\n`);
  fs.utimesSync(file, new Date(BASE + n * 1000), new Date(BASE + n * 1000));
}

for (let n = 0; n < N; n++) writeSession(n);

const { createHubServer } = await import("../src/server.mjs");
const { listSessions, countSessions } = await import("../src/sessions-index.mjs");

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

const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };

async function page(query = "") {
  const res = await fetch(`${base}/v1/sessions${query}`, { headers: auth });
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
