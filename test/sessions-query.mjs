#!/usr/bin/env node
/**
 * `GET /v1/sessions?q=`（会话搜索，只增参数）的验收：命中 / 未命中 / 与 `limit`+`before` 叠加 /
 * 无 `q` 时响应逐字段不变 / 命中走 3 s 扫描缓存（不重扫）/ 1200 条量级的耗时读数 /
 * 阴性控制（匹配只查会话名 ⇒ 工作区命中用例必红）。
 *
 * 契约（`docs/PROTOCOL.md` 端点表下方那段）：
 *   - 匹配字段 = 会话名 + 首条用户消息摘要（`preview`）+ 工作区路径（`cwd`），大小写不敏感子串；
 *   - 只返回命中的行，`total` 只数命中行、`truncated` = 还有命中未返回；
 *   - 过滤位置：空会话过滤（`hide_empty`）之后、`before` 游标之前 ⇒ 翻页翻的是命中集；
 *   - `q` 空/纯空白/缺省 ⇒ 与改动前**逐字段相同**（本测试用「把过滤整行去掉」的坏样本当旧代码代理比对）；
 *   - `?live=1` 分支不认 `q`（逐字不变）。
 *
 * 环境：临时 `PI_HUB_CONFIG_DIR` + 临时 `PI_CODING_AGENT_SESSION_DIR` + 随机端口临时 hub，
 * 不 spawn pi、不联网、不碰生产 hub（用完自己关）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-sessions-query-"));
const SESSIONS = path.join(tmp, "sessions");
const PROJECT = path.join(SESSIONS, "--tmp-sessions-query--");
const WORK = path.join(tmp, "work");
fs.mkdirSync(PROJECT, { recursive: true });
fs.mkdirSync(WORK, { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;

/** 批量夹具条数：`total`/耗时读数按这个量级（会话库真实的 1200 会话规模）。 */
const BULK = 1200;
/** `refactor` 只出现在前 `REFACTOR_HITS` 条批量会话的摘要里（多命中 + 分页用例）。 */
const REFACTOR_HITS = 300;
const BASE = 1_800_300_000_000;
const iso = (n) => new Date(BASE + n * 1000).toISOString();

/** 写一个会被扫描到的会话文件（`--<项目>--/*.jsonl`）。`records` 省略时只有 session 头（空会话）。 */
function writeSession({ file, id, name, preview, cwd, mtimeMs }) {
  const records = [{ type: "session", id, cwd, timestamp: new Date(mtimeMs).toISOString() }];
  if (name) records.push({ type: "session_info", name });
  if (preview) records.push({ type: "message", id: `${id}-u1`, timestamp: new Date(mtimeMs).toISOString(), message: { role: "user", content: [{ type: "text", text: preview }] } });
  fs.writeFileSync(file, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
  fs.utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
}

// ---------- 夹具 ----------
// 工作区目录真实建出来：扫描会给每行算 `cwdExists`，不存在的 cwd 不参与搜索（已移动/已删除工作区）。
for (let i = 0; i < 5; i++) fs.mkdirSync(path.join(WORK, `bulk-${i}`), { recursive: true });
for (const name of ["alpha", "beta", "PIPELINE-zone", "omega", "emptyq-ws"]) {
  fs.mkdirSync(path.join(WORK, name), { recursive: true });
}
for (let n = 0; n < BULK; n++) {
  writeSession({
    file: path.join(PROJECT, `bulk-${n}.jsonl`),
    id: `bulk-${n}`,
    name: null,
    preview: n < REFACTOR_HITS ? `第 ${n} 条批量提问 refactor` : `第 ${n} 条批量提问`,
    cwd: path.join(WORK, `bulk-${n % 5}`),
    mtimeMs: BASE + n * 1000,
  });
}
/** 特殊行：分别只让「名 / 摘要 / 工作区路径」命中，且三者的关键词互不串味。 */
const SPECIALS = [
  { id: "s-deploy", key: "deploy", name: "Deploy Fixes", preview: "首条问题正文：部署脚本坏了", cwd: path.join(WORK, "alpha") },
  { id: "s-netease", key: "netease", name: null, preview: "Investigate NETEASE rank 71", cwd: path.join(WORK, "beta") },
  // 工作区命中用例：名与摘要都**不含** pipeline，只有 cwd 含（且是大写）⇒ 匹配只查会话名时必红。
  { id: "s-pipeline", key: "pipeline", name: "Gamma", preview: "nothing to see here", cwd: path.join(WORK, "PIPELINE-zone") },
  { id: "s-omega", key: "omega", name: "Delta", preview: "unrelated", cwd: path.join(WORK, "omega") },
  // 空会话（没有 message、没命名）：`q=emptyq` 只靠 cwd 命中，`hide_empty=1` 时必须被丢掉。
  { id: "s-emptyq", key: "emptyq", name: null, preview: null, cwd: path.join(WORK, "emptyq-ws") },
  // 已移动/已删除的旧工作区（目录不存在）：cwd 含 staleq，名称/摘要也故意含 staleq，仍不得成为搜索命中。
  { id: "s-stale", key: "staleq", name: "staleq old title", preview: "staleq old preview", cwd: path.join(WORK, "moved-away-staleq") },
  // 摘要尾部的附件尾注路径（hub 元数据）含 attach-only-token;:不能当命中；正文“看下这张图”仍能命中。
  { id: "s-attach", key: "attach-only-token", name: null, preview: "看下这张图\n\n[附件] /tmp/pi-hub/uploads/attach-only-token.png", cwd: path.join(WORK, "alpha") },
];
SPECIALS.forEach((s, i) => {
  writeSession({ file: path.join(PROJECT, `special-${i}.jsonl`), ...s, mtimeMs: BASE + (BULK + i) * 1000 });
});
const TOTAL = BULK + SPECIALS.length;
const specialFile = (id) => {
  const i = SPECIALS.findIndex((s) => s.id === id);
  return path.join(PROJECT, `special-${i}.jsonl`);
};

// ---------- 临时 hub（随机端口） ----------
const { createHubServer } = await import("../src/server.mjs");
const { invalidateSessionScan } = await import("../src/sessions-index.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const BASE_URL = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };
/** @returns {Promise<{status:number, body:any, ms:number}>} */
const get = async (p) => {
  const started = process.hrtime.bigint();
  const res = await fetch(`${BASE_URL}${p}`, { headers: auth });
  const body = await res.json();
  return { status: res.status, body, ms: Number(process.hrtime.bigint() - started) / 1e6 };
};
const idsOf = (body) => (body.sessions ?? []).map((s) => s.id).sort();
const q = (needle) => `/v1/sessions?q=${encodeURIComponent(needle)}`;

try {
  // ---------- 1) 无 q：响应逐字段不变（字段面 + 三条空 q 写法 + 旧代码代理） ----------
  {
    const plain = await get("/v1/sessions");
    check("无 q：200", plain.status === 200, `status=${plain.status}`);
    check("无 q：响应顶层只有 sessions/total/truncated（没有新增字段）", JSON.stringify(Object.keys(plain.body)) === JSON.stringify(["sessions", "total", "truncated"]), Object.keys(plain.body).join(","));
    const rowKeys = Object.keys(plain.body.sessions[0] ?? {}).sort();
    // dispatch-r12：普通行只增 inactive（会话不活跃标记，缺省 false）——字段面仍无其它新增。
    // 2026-12-24：只增 `cwdExists`（会话头里的工作区目录是否仍存在，false = 已移动/已删除）。
    const wantRowKeys = ["createdAt", "cwd", "cwdExists", "empty", "id", "inactive", "lastStatus", "lineage", "live", "model", "name", "preview", "status", "updatedAt"].sort();
    check("无 q：行字段面与改动前一致（只增 cwdExists）", JSON.stringify(rowKeys) === JSON.stringify(wantRowKeys), rowKeys.join(","));
    check(`无 q：total=${TOTAL}（全量，不受 q 影响）`, plain.body.total === TOTAL, `total=${plain.body.total}`);
    check("无 q：默认窗口仍是 200 行 / truncated=true", plain.body.sessions.length === 200 && plain.body.truncated === true, `rows=${plain.body.sessions.length} truncated=${plain.body.truncated}`);

    const empty = await get("/v1/sessions?q=");
    const blank = await get("/v1/sessions?q=%20%20%20");
    check("q= 空串 ⇒ 与无 q 逐字段相同", JSON.stringify(empty.body) === JSON.stringify(plain.body));
    check("q= 纯空白 ⇒ 与无 q 逐字段相同", JSON.stringify(blank.body) === JSON.stringify(plain.body));
    // 原始响应摘要：三种写法的响应体逐字节相同（报告里的「逐字不变」证据就取这一行）。
    const digest = (body) => createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 16);
    console.log(`[no-q] 原始响应 sha256(前16位) 无q=${digest(plain.body)} q空串=${digest(empty.body)} q纯空白=${digest(blank.body)} · 行数=${plain.body.sessions.length} total=${plain.body.total}`);

    const live = await get("/v1/sessions?live=1");
    const liveQ = await get("/v1/sessions?live=1&q=pipeline");
    check("?live=1 分支不认 q（快照响应逐字段相同）", JSON.stringify(live.body) === JSON.stringify(liveQ.body), `live_total=${live.body.total}`);
  }

  // ---------- 2) 命中：名 / 摘要 / 工作区路径，大小写不敏感 ----------
  {
    const byName = await get(q("dEpLoY"));
    check("命中会话名（大小写不敏感）", JSON.stringify(idsOf(byName.body)) === JSON.stringify(["s-deploy"]), JSON.stringify(idsOf(byName.body)));
    const byPreview = await get(q("部署脚本"));
    check("命中首条用户消息摘要（中文子串）", JSON.stringify(idsOf(byPreview.body)) === JSON.stringify(["s-deploy"]), JSON.stringify(idsOf(byPreview.body)));
    const byPreviewUpper = await get(q("NETEASE"));
    check("命中摘要（大写查询 vs 混合大小写正文）", JSON.stringify(idsOf(byPreviewUpper.body)) === JSON.stringify(["s-netease"]), JSON.stringify(idsOf(byPreviewUpper.body)));
    const byCwd = await get(q("pipeline"));
    check("命中工作区路径（只有 cwd 含该词）", JSON.stringify(idsOf(byCwd.body)) === JSON.stringify(["s-pipeline"]), JSON.stringify(idsOf(byCwd.body)));
    check("命中时 total 只数命中行 / truncated=false", byCwd.body.total === 1 && byCwd.body.truncated === false, `total=${byCwd.body.total}`);
    const lower = await get(q("pipeline-zone"));
    check("cwd 匹配同样是大小写不敏感子串", JSON.stringify(idsOf(lower.body)) === JSON.stringify(["s-pipeline"]), JSON.stringify(idsOf(lower.body)));
    // 2026-12-24 Bug 1：已移动/已删除工作区的旧会话不算搜索命中（即使名称/摘要/cwd 都含查询词）。
    const stale = await get(q("staleq"));
    check("不存在工作区的旧会话不算搜索命中（cwdExists=false）", stale.body.total === 0 && stale.body.sessions.length === 0, JSON.stringify(idsOf(stale.body)));
    check("命中行 cwdExists=true（真实存在的目录）", byCwd.body.sessions[0]?.cwdExists === true, JSON.stringify(byCwd.body.sessions[0]?.cwdExists));
    // 2026-12-24 Bug 1：摘要尾部的 `[附件] <path>` 尾注（hub 元数据）不算命中；正文本身仍命中。
    const attachOnly = await get(q("attach-only-token"));
    check("摘要里的附件尾注路径不算搜索命中", attachOnly.body.total === 0 && attachOnly.body.sessions.length === 0, JSON.stringify(idsOf(attachOnly.body)));
    const attachBody = await get(q("看下这张图"));
    check("剥尾注后正文仍正常命中", JSON.stringify(idsOf(attachBody.body)) === JSON.stringify(["s-attach"]), JSON.stringify(idsOf(attachBody.body)));
  }

  // ---------- 3) 未命中 ----------
  {
    const miss = await get(q("zzz-nothing-here"));
    check("未命中：sessions=[] / total=0 / truncated=false", miss.status === 200 && miss.body.sessions.length === 0 && miss.body.total === 0 && miss.body.truncated === false, `status=${miss.status} total=${miss.body.total}`);
  }

  // ---------- 4) 与 limit / before / hide_empty 叠加 ----------
  {
    const all = await get(q("refactor"));
    check(`q=refactor ⇒ total=${REFACTOR_HITS}`, all.body.total === REFACTOR_HITS, `total=${all.body.total}`);

    const limited = await get(`/v1/sessions?q=refactor&limit=10`);
    check("q + limit=10 ⇒ 10 行 / total 仍是命中全量 / truncated=true", limited.body.sessions.length === 10 && limited.body.total === REFACTOR_HITS && limited.body.truncated === true, `rows=${limited.body.sessions.length} total=${limited.body.total}`);
    check("q + limit：每行都真的命中（无漏筛）", limited.body.sessions.every((s) => String(s.preview).toLowerCase().includes("refactor")));

    const big = await get(`/v1/sessions?q=refactor&limit=1000`);
    check("q + limit=1000 ⇒ 全部命中行 / truncated=false", big.body.sessions.length === REFACTOR_HITS && big.body.truncated === false, `rows=${big.body.sessions.length}`);

    // 分页：q 下用返回最后一行的 updatedAt 当 before 游标，10 条一页能翻完命中集。
    const seen = [];
    let cursor = null;
    let pages = 0;
    let okOrder = true;
    for (; pages < 40; pages++) {
      const page = await get(`/v1/sessions?q=refactor&limit=10${cursor ? `&before=${encodeURIComponent(cursor)}` : ""}`);
      const rows = page.body.sessions;
      if (!rows.length) break;
      if (cursor !== null && !(Date.parse(rows[0].updatedAt) < Date.parse(cursor))) okOrder = false;
      seen.push(...rows.map((r) => r.id));
      cursor = rows[rows.length - 1].updatedAt;
      if (page.body.truncated === false) break;
    }
    check("q 下 before 分页：一条不漏（300 个唯一 id）", new Set(seen).size === REFACTOR_HITS && seen.length === REFACTOR_HITS, `rows=${seen.length} unique=${new Set(seen).size} pages=${pages + 1}`);
    check("q 下 before 是严格小于游标", okOrder);

    const emptyQ = await get(q("emptyq"));
    check("空会话靠 cwd 命中（不带 hide_empty）", JSON.stringify(idsOf(emptyQ.body)) === JSON.stringify(["s-emptyq"]), JSON.stringify(idsOf(emptyQ.body)));
    const emptyHidden = await get(`/v1/sessions?q=emptyq&hide_empty=1`);
    check("q + hide_empty=1：空会话不算命中（q 在空会话过滤之后）", emptyHidden.body.total === 0 && emptyHidden.body.sessions.length === 0, `total=${emptyHidden.body.total}`);
  }

  // ---------- 5) 命中走 3 s 扫描缓存（不每次全库重扫） ----------
  {
    const victim = path.join(PROJECT, `bulk-${BULK - 1}.jsonl`);
    const victimText = fs.readFileSync(victim);
    const victimStat = fs.statSync(victim);
    const needle = `第 ${BULK - 1} 条批量提问`;
    await get(q(needle)); // prime：这一发把目录扫描结果放进缓存
    fs.rmSync(victim);
    const cached = await get(q(needle));
    check("缓存窗口内：删盘后搜索仍命中（吃的是扫描快照，没有重扫目录）", JSON.stringify(idsOf(cached.body)) === JSON.stringify([`bulk-${BULK - 1}`]), JSON.stringify(idsOf(cached.body)));
    invalidateSessionScan();
    const afterInvalidate = await get(q(needle));
    check("invalidateSessionScan 后：搜索读到真相（命中消失）", afterInvalidate.body.total === 0, `total=${afterInvalidate.body.total}`);
    fs.writeFileSync(victim, victimText);
    fs.utimesSync(victim, victimStat.atime, new Date(BASE + (BULK - 1) * 1000));
    invalidateSessionScan();
    const restored = await get(q(needle));
    check("夹具复原后再次命中", JSON.stringify(idsOf(restored.body)) === JSON.stringify([`bulk-${BULK - 1}`]), JSON.stringify(idsOf(restored.body)));
  }

  // ---------- 6) 1200 会话量级的耗时读数 ----------
  {
    const cold = [];
    for (let i = 0; i < 3; i++) {
      invalidateSessionScan();
      cold.push((await get(`/v1/sessions?q=refactor&limit=10`)).ms);
    }
    const warmHits = [];
    for (let i = 0; i < 15; i++) warmHits.push((await get(`/v1/sessions?q=refactor&limit=10`)).ms);
    const warmMiss = [];
    for (let i = 0; i < 15; i++) warmMiss.push((await get(q("zzz-nothing-here"))).ms);
    const p50 = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    const ms = (x) => `${x.toFixed(2)}ms`;
    console.log(`[timings] ${TOTAL} 会话夹具：冷扫描(全库重扫) min=${ms(Math.min(...cold))} p50=${ms(p50(cold))} · 缓存命中 q=refactor p50=${ms(p50(warmHits))} max=${ms(Math.max(...warmHits))} · 缓存未命中 p50=${ms(p50(warmMiss))} max=${ms(Math.max(...warmMiss))}`);
    check("耗时读数非空（冷/命中/未命中三组都有数）", cold.length === 3 && warmHits.length === 15 && warmMiss.length === 15 && cold.every((x) => x > 0));
  }

  // ---------- 7) 阴性控制：改坏样本后同一组断言必须红 ----------
  {
    // 期望文件 = 真 hub 无 q 的全量响应（夹具在此之前已复原并失效过缓存）。
    invalidateSessionScan();
    const expected = JSON.stringify((await get("/v1/sessions")).body);
    const expectedFile = path.join(tmp, "expected-noq.json");
    fs.writeFileSync(expectedFile, expected);

    const probeSrc = path.join(tmp, "probe");
    fs.cpSync(path.join(ROOT, "src"), path.join(probeSrc, "src"), { recursive: true });
    // `src/update-check.mjs` 在 import 时读 `../package.json`（版本唯一真源），副本也得有一份。
    fs.copyFileSync(path.join(ROOT, "package.json"), path.join(probeSrc, "package.json"));
    // 副本要能解析 hub 自己的依赖（`pi-session-integrity/core` 等），否则它退到别的解析路径。
    const hubModules = path.join(ROOT, "node_modules");
    if (fs.existsSync(hubModules)) fs.symlinkSync(hubModules, path.join(probeSrc, "node_modules"), "dir");

    // 探针：从**副本**起一个临时 hub，对 q 的三种命中面与「无 q 全量」各断言一次。
    const probeRunner = path.join(probeSrc, "probe-runner.mjs");
    fs.writeFileSync(
      probeRunner,
      `import fs from "node:fs";
import { createHubServer } from "./src/server.mjs";

const kind = process.env.PROBE_KIND;
const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = "http://127.0.0.1:" + address.port;
const auth = { authorization: "Bearer " + hub.token };
const get = async (p) => {
  const res = await fetch(base + p, { headers: auth });
  return { status: res.status, body: await res.json() };
};
const ids = (body) => (body.sessions ?? []).map((s) => s.id).sort();
let problem = "";
try {
  if (kind === "name" || kind === "preview" || kind === "cwd") {
    const needle = { name: "dEpLoY", preview: "部署脚本", cwd: "pipeline" }[kind];
    const want = { name: "s-deploy", preview: "s-deploy", cwd: "s-pipeline" }[kind];
    const res = await get("/v1/sessions?q=" + encodeURIComponent(needle));
    const got = ids(res.body);
    if (res.status !== 200) problem = "status=" + res.status;
    else if (JSON.stringify(got) !== JSON.stringify([want]))
      problem = "ids=" + JSON.stringify(got.slice(0, 4)) + (got.length > 4 ? " …(" + got.length + " 行)" : "") + " want " + JSON.stringify([want]);
  } else if (kind === "noq" || kind === "ignoreq") {
    const expected = fs.readFileSync(process.env.PROBE_EXPECT_FILE, "utf8");
    const res = await get(kind === "noq" ? "/v1/sessions" : "/v1/sessions?q=zzz-nothing-here");
    if (JSON.stringify(res.body) !== expected) problem = "响应与「无 q」的全量响应不逐字段相等";
  } else problem = "unknown PROBE_KIND=" + kind;
} finally {
  await hub.close?.();
}
if (problem) {
  console.log("PROBE-FAIL " + kind + ": " + problem);
  process.exit(1);
}
console.log("PROBE-OK " + kind);
`,
    );
    let probeSeq = 0;
    const probeEnv = {
      ...process.env,
      // 探针 hub 自己的配置目录（与主 hub 隔离，避免抢同一份 auth 文件）
      PI_HUB_CONFIG_DIR: path.join(tmp, "probe-config"),
      PROBE_EXPECT_FILE: expectedFile,
    };
    const runProbe = (kind) => {
      const env = { ...probeEnv, PROBE_KIND: kind };
      const run = spawnSync(process.execPath, [probeRunner], { cwd: probeSrc, env, encoding: "utf8", timeout: 120_000 });
      probeSeq++;
      const out = `${run.stdout ?? ""}${run.stderr ?? ""}`.trim();
      return { ok: run.status === 0, status: run.status, out };
    };

    // 基线：真源码副本上三种命中都必须成立，无 q 必须与真 hub 无 q 逐字段相等。
    const baseline = { name: runProbe("name"), preview: runProbe("preview"), cwd: runProbe("cwd"), noq: runProbe("noq"), ignoreq: runProbe("ignoreq") };
    check("基线探针：名命中", baseline.name.ok, baseline.name.out);
    check("基线探针：摘要命中", baseline.preview.ok, baseline.preview.out);
    check("基线探针：工作区命中", baseline.cwd.ok, baseline.cwd.out);
    check("基线探针：无 q 与真 hub 无 q 响应逐字段相等（旧代码代理）", baseline.noq.ok, baseline.noq.out);
    check("基线探针：非空 q 真的在过滤（q=未命中词 ≠ 无 q 全量）", !baseline.ignoreq.ok, baseline.ignoreq.out);

    // 坏样本 A：匹配字段只留会话名 ⇒ 工作区/摘要命中用例必红。
    const indexPath = path.join(probeSrc, "src", "sessions-index.mjs");
    const indexOriginal = fs.readFileSync(indexPath, "utf8");
    const nameOnly = indexOriginal.replace(
      "return [row?.name, searchablePreview(row?.preview), row?.cwd];",
      "return [row?.name];",
    );
    assert.notEqual(nameOnly, indexOriginal, "坏样本没改到任何一行（锚点漂了，阴性控制会变恒绿）");
    check("坏样本 A：锚点在（sessionQueryFields 只留会话名）", /return \[row\?\.name\];/.test(nameOnly));
    const anchorB = indexOriginal.includes("const needle = q.trim().toLowerCase();\n  return needle ? needle : null;");
    check("坏样本 B：锚点在（normalizeSessionQuery）", anchorB);
    fs.writeFileSync(indexPath, nameOnly);
    let mutantA;
    try {
      mutantA = { name: runProbe("name"), cwd: runProbe("cwd"), preview: runProbe("preview") };
    } finally {
      fs.writeFileSync(indexPath, indexOriginal);
    }
    check("阴性控制 A：只查会话名 ⇒ 工作区命中用例必红", !mutantA.cwd.ok, `status=${mutantA.cwd.status} ${mutantA.cwd.out}`);
    check("阴性控制 A：只查会话名 ⇒ 摘要命中用例必红", !mutantA.preview.ok, `status=${mutantA.preview.status} ${mutantA.preview.out}`);
    check("阴性控制 A：名命中用例仍绿（红的是被改掉的那一维）", mutantA.name.ok, mutantA.name.out);

    // 坏样本 B：把 q 归一恒 null（= 完全不过滤，等价于改动前的旧代码）⇒ 无 q 用例仍绿，命中用例必红。
    const ignoreQ = indexOriginal.replace(
      "  const needle = q.trim().toLowerCase();\n  return needle ? needle : null;",
      "  return null;",
    );
    assert.notEqual(ignoreQ, indexOriginal, "坏样本 B 没改到任何一行（锚点漂了）");
    fs.writeFileSync(indexPath, ignoreQ);
    let mutantB;
    try {
      mutantB = { ignoreq: runProbe("ignoreq"), cwd: runProbe("cwd") };
    } finally {
      fs.writeFileSync(indexPath, indexOriginal);
    }
    check("阴性控制 B：q 恒不过滤 ⇒ 「非空 q 在过滤」用例必红（探针本身绿了 = 那条断言不成立）", mutantB.ignoreq.ok, `status=${mutantB.ignoreq.status} ${mutantB.ignoreq.out}`);
    check("阴性控制 B：q 恒不过滤 ⇒ 工作区命中用例必红", !mutantB.cwd.ok, `status=${mutantB.cwd.status} ${mutantB.cwd.out}`);
    check("阴性控制 B：q 恒不过滤时，无 q 全量响应仍与真 hub 逐字段相等（旧代码代理成立）", runProbe("noq").ok);

    console.log(`[negative-control] 探针共 ${probeSeq} 次（基线 5 + 坏样本 A 3 + 坏样本 B 3）`);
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

console.log(failures === 0 ? "SESSIONS-QUERY: OK" : `SESSIONS-QUERY: ${failures} FAILURE(S)`);
assert.equal(failures, 0);
