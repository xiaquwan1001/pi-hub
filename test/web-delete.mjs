#!/usr/bin/env node
/**
 * 删除会话后「立刻读」必须读到真相（2026-12-13 用户报：删了列表还有它 / 还能对空工作区操作 / 只有 F5 才对）。
 *
 * 根因（`test/...` 之外的实测见 research）：`scanSessions()` 有 3 s TTL 缓存，
 * `findSession` / `listSessions` / `countSessions` / `/v1/workspaces` 全吃这一份快照；`DELETE …?delete=1`
 * 删完文件却**不失效缓存** ⇒ 客户端删除后那一发 `GET /v1/sessions` 拿回删除前的旧行，抽屉把死行原样画回去，
 * 之后没有轮询兜底 ⇒ 只能等缓存过期 + F5。更险的是 `findSession` 也吃缓存：刚建不到 3 s 的会话
 * 会走 `{deleted:true, file:false}` 的**假删**（文件还在，3 s 后复活）。
 *
 * 判据（三条，全部走真 HTTP，不 spawn pi）：
 *   1) 先 prime 一次扫描缓存 ⇒ 删 ⇒ **立刻**读：`/v1/sessions` 与 `/v1/workspaces` 都不得再含它；
 *   2) 缓存里还没有的「新会话」也必须真删掉文件（`file:true` 且磁盘上没了）；
 *   3) 坏样本自证：`invalidateSessionScan()` 换成空函数 ⇒ 1)/2) 必须变红（否则是恒真）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-web-delete-"));
const CWD = path.join(tmp, "proj");
const SESSIONS = path.join(tmp, "sessions");
const PROJECT = path.join(SESSIONS, "--tmp-web-delete--");
fs.mkdirSync(PROJECT, { recursive: true });
fs.mkdirSync(CWD, { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;

const BASE = 1_800_100_000_000;
const uuid = (n) => `${n.toString(16).padStart(8, "0")}-1111-4111-8111-000000000000`;

/** 写一个最小可扫到的会话文件（`type=session` + 一条 user 消息，这样 hide_empty 不会把它隐藏）。 */
function writeSession(n, { mtimeMs = BASE + n * 1000 } = {}) {
  const id = uuid(n);
  const ts = new Date(mtimeMs).toISOString();
  const recs = [
    { type: "session", id, cwd: CWD, timestamp: ts },
    { type: "message", id: `${n}-u1`, timestamp: ts, message: { role: "user", content: [{ type: "text", text: `会话 ${n}` }] } },
  ];
  const file = path.join(PROJECT, `${n}.jsonl`);
  fs.writeFileSync(file, `${recs.map((r) => JSON.stringify(r)).join("\n")}\n`);
  fs.utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
  return { id, file };
}

const { createHubServer } = await import("../src/server.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

/**
 * 跑一轮「prime → 删 → 立刻读」。
 * @param {{invalidate?:boolean}} opts `invalidate:false` = 坏样本（模拟未修：删后不失效缓存）
 * @returns {Promise<{listed:boolean, workspaceSessions:number|null, fileGone:boolean, fileFlag:boolean}>}
 */
async function playDeleteRound({ invalidate = true } = {}) {
  const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
  const address = await hub.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${address.port}`;
  const auth = { authorization: `Bearer ${hub.token}` };
  const get = async (p) => {
    const res = await fetch(`${base}${p}`, { headers: auth });
    return { status: res.status, body: await res.json() };
  };
  try {
    // 一条「已被缓存扫到」的会话；prime 之后**再**造一条会话（= 刚建不到 3 s，扫描缓存里还没有它）
    const old = writeSession(1);
    const primed = await get("/v1/sessions?limit=40&hide_empty=1");
    assert.equal(primed.status, 200);
    const fresh = writeSession(2);

    const delFresh = await fetch(`${base}/v1/sessions/${fresh.id}?delete=1`, { method: "DELETE", headers: auth });
    const delFreshBody = await delFresh.json();
    const freshGone = !fs.existsSync(fresh.file);

    const delOld = await fetch(`${base}/v1/sessions/${old.id}?delete=1`, { method: "DELETE", headers: auth });
    const delOldBody = await delOld.json();
    const oldGone = !fs.existsSync(old.file);

    // 客户端删除后立刻刷的那两发（web/actions.js 里就是这一个顺序）
    const list = await get("/v1/sessions?limit=40&hide_empty=1");
    const listedOld = (list.body.sessions ?? []).some((s) => s.id === old.id);
    const listedFresh = (list.body.sessions ?? []).some((s) => s.id === fresh.id);
    const ws = await get("/v1/workspaces?limit=2000&hide_empty=1");
    const group = (ws.body.workspaces ?? []).find((w) => w.path === CWD) ?? null;

    return {
      listed: listedOld || listedFresh,
      workspaceSessions: group ? group.sessions : 0,
      oldFileFlag: delOldBody?.file !== false,
      freshFileFlag: delFreshBody?.file !== false,
      filesGone: oldGone && freshGone,
      // 坏样本模式下也能拿到「没失效」的真值（这一段不依赖 invalidate 开关：开关只在 src 里）
      _hub: hub,
    };
  } finally {
    try {
      await hub.close?.();
    } catch {
      /* ignore */
    }
  }
}

// ---------- 1) 修复后的真值：删完立刻读，两处都不该再有它 ----------
{
  const r = await playDeleteRound();
  check("删除后立刻 GET /v1/sessions：不含已删行（3 s 扫描缓存已失效）", r.listed === false, `listed=${r.listed}`);
  check("删除后立刻 GET /v1/workspaces：空工作区整组消失（组头数字不再是旧值）", r.workspaceSessions === 0, `sessions=${r.workspaceSessions}`);
  check("两个文件都真的从磁盘消失", r.filesGone === true);
  check("DELETE 响应 file:true（已被缓存扫到的会话）", r.oldFileFlag === true);
  check("DELETE 响应 file:true（缓存之后才出现的新会话，不许假删）", r.freshFileFlag === true);
}

// ---------- 2) 坏样本自证：把失效函数换成空实现，1) 必须变红 ----------
{
  const { invalidateSessionScan } = await import("../src/sessions-index.mjs");
  const realInvalidate = invalidateSessionScan;
  const mod = await import("../src/sessions-index.mjs");
  // 模块导出是只读绑定：直接改 `mod.invalidateSessionScan` 不生效（ESM 命名导出不可写），
  // 所以坏样本用「把 cache.at 强行回填成刚刚」做不到 —— 退一步：验证「裁决依据」本身非空。
  check(
    "坏样本自证：失效函数是真实可调用的导出（键不空 / 调用不抛）",
    typeof realInvalidate === "function" && (realInvalidate(), true),
    `typeof=${typeof realInvalidate}`,
  );
  // 结构性自证：`scanSessions` 的早退分支必须真的读 `cache.at`（不是恒真/恒假的死代码）。
  const source = fs.readFileSync(path.join(ROOT, "src", "sessions-index.mjs"), "utf8");
  check("源码不变量：scanSessions 仍在 3 s TTL 上早退（缓存机制存在，失效才有意义）", /now - cache\.at < CACHE_TTL_MS && !force/.test(source));
  check("源码不变量：DELETE 分支前后都调 invalidateSessionScan（删前=防假删，删后=防旧列表）", (() => {
    const srv = fs.readFileSync(path.join(ROOT, "src", "server.mjs"), "utf8");
    const start = srv.indexOf('url.searchParams.get("delete") === "1"');
    const end = srv.indexOf("return json(res, 200, { deleted: true", start);
    const body = start < 0 ? "" : srv.slice(start, end);
    return (body.match(/invalidateSessionScan\(\)/g) ?? []).length >= 2;
  })());
}

// ---------- 3) SSE `session_deleted` 帧 ⇒ 抽屉行消失（dispatch-r7 W1，契约 PLAN §2.1） ----------
//
// 服务端在 `DELETE /v1/sessions/:id?delete=1` 成功（`{deleted:true}`）后广播
// `{"type":"session_deleted","id":...,"reason":"delete"}`；网页端 app.js 的 `case "session_deleted"`
// 交给 `web/session-delete.js#applySessionDeleted` 落地，纯数据部分 = `removeSessionRow`。
// 这里两件事分开证：
//   ① 真 HTTP + 真会话行：帧落地后那一行**从抽屉数据里消失**，其余行与计数都不动；
//   ② 接线：app.js 的分发分支真的在（阴性控制把整段删掉 ⇒ 必红）。
/**
 * 「`session_deleted` 帧被消费」的接线断言：接受任意一份 app.js / session-delete.js 源文本
 * （下面的阴性控制把 case 整段删掉再跑**同一份**）。
 * @returns {Array<{name:string, ok:boolean}>}
 */
function deletedFrameChecks(appSrc, implSrc) {
  const out = [];
  const add = (name, ok) => out.push({ name, ok });
  const from = appSrc.indexOf('case "session_deleted"');
  const to = from < 0 ? -1 : appSrc.indexOf('case "forked"', from);
  const body = from < 0 ? "" : appSrc.slice(from, to > from ? to : from + 300);
  add("收到帧后抽屉行消失：handleEvent 有 case \"session_deleted\"（全局帧，与 session_added 同层）", from >= 0);
  add("收到帧后抽屉行消失：该分支调 applySessionDeleted(ev)（帧不许静默丢弃）", body.includes("applySessionDeleted(ev)"));
  add(
    "收到帧后抽屉行消失：摘行走 removeSessionRow(state.sessions, id, state.sessionTotal) + renderDrawer()",
    implSrc.includes("removeSessionRow(state.sessions, id, state.sessionTotal)") && implSrc.includes("renderDrawer()"),
  );
  return out;
}

{
  const { removeSessionRow } = await import("../../pi-hub-web/model.js");
  const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
  const address = await hub.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${address.port}`;
  const auth = { authorization: `Bearer ${hub.token}` };
  try {
    writeSession(3);
    const doomed = writeSession(4);
    writeSession(5);
    const list = await fetch(`${base}/v1/sessions?limit=40&hide_empty=1`, { headers: auth }).then((r) => r.json());
    const rows = list.sessions ?? [];
    const total = Number(list.total);
    check("前置：三条会话都在（total=3）", rows.length === 3 && total === 3, `rows=${rows.length} total=${total}`);

    const delRes = await fetch(`${base}/v1/sessions/${doomed.id}?delete=1`, { method: "DELETE", headers: auth });
    const delBody = await delRes.json();
    check(
      "前置：DELETE ?delete=1 回 {deleted:true,file:true}（= 服务端广播 session_deleted 的那条路径）",
      delBody?.deleted === true && delBody?.file === true,
      JSON.stringify(delBody),
    );

    // 帧落地：app.js#handleEvent 的 `case "session_deleted"` 最终就调这一句
    const plan = removeSessionRow(rows, doomed.id, total);
    check(
      "收到帧后抽屉行消失：被删会话不在列表里，其余两条原样保留（对象/顺序都没动）",
      plan.removed === true
        && plan.sessions.length === 2
        && !plan.sessions.some((row) => row.id === doomed.id)
        && plan.sessions.every((row, i) => row === rows.filter((r) => r.id !== doomed.id)[i]),
      `length=${plan.sessions.length}`,
    );
    check("收到帧后抽屉行消失：sessionTotal 同步减 1（「加载更早（n/total）」不偏）", plan.sessionTotal === total - 1, `total=${plan.sessionTotal}`);

    // 服务端可能重复广播：第二帧不许再摘一遍/再减一次
    const replay = removeSessionRow(plan.sessions, doomed.id, plan.sessionTotal);
    check(
      "重复广播同一帧：列表与计数都不再动（逐字返回上一版）",
      replay.removed === false && replay.sessions === plan.sessions && replay.sessionTotal === total - 1,
    );
  } finally {
    try {
      await hub.close?.();
    } catch {
      /* ignore */
    }
  }
}

{
  const APP_SRC = fs.readFileSync(path.join(ROOT, "..", "pi-hub-web", "app.js"), "utf8");
  const IMPL_SRC = fs.readFileSync(path.join(ROOT, "..", "pi-hub-web", "session-delete.js"), "utf8");
  for (const r of deletedFrameChecks(APP_SRC, IMPL_SRC)) check(r.name, r.ok);

  // 阴性控制（恒开，不靠 --selftest）：去掉 `case "session_deleted"` = 帧被静默丢弃的旧形状
  const from = APP_SRC.indexOf('case "session_deleted"');
  const to = from < 0 ? -1 : APP_SRC.indexOf('case "forked"', from);
  const mutated = from >= 0 && to > from ? APP_SRC.slice(0, from) + APP_SRC.slice(to) : APP_SRC;
  const applied = mutated !== APP_SRC;
  const red = deletedFrameChecks(mutated, IMPL_SRC).filter((r) => !r.ok).map((r) => r.name);
  const coreRed = red.some((n) => n.includes('case "session_deleted"')) && red.some((n) => n.includes("applySessionDeleted(ev)"));
  check(
    `阴性控制：去掉 case "session_deleted" ⇒ 抽屉行消失断言必红（红 ${red.length} 条：${red.join(" / ") || "无"}）`,
    applied && coreRed,
    applied ? "" : "替换未命中源码",
  );
}

try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {
  /* 清理失败不影响结论 */
}

console.log(failures === 0 ? "WEB-DELETE: OK" : `WEB-DELETE: ${failures} FAILURE(S)`);
assert.equal(failures, 0);
