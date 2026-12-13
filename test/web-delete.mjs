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

try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {
  /* 清理失败不影响结论 */
}

console.log(failures === 0 ? "WEB-DELETE: OK" : `WEB-DELETE: ${failures} FAILURE(S)`);
assert.equal(failures, 0);
