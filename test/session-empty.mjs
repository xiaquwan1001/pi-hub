#!/usr/bin/env node
/**
 * 空会话隐藏（`GET /v1/sessions?hide_empty=1` / `GET /v1/workspaces?hide_empty=1`）。
 *
 * 用户诉求：网页每个工作区「建了会话但一句话都没发」时，左栏会多出一行空会话——没真的聊过就不该显示。
 *
 * 口径（只增字段，向后兼容）：
 *   - 磁盘行多一个 `empty`：文件里没有任何 `type=message` 记录，也没有 `session_info.name`；
 *   - 不带 `hide_empty` ⇒ 行为一字不变（老客户端/老测试不受影响）；
 *   - 带 `hide_empty=1` ⇒ 列表与 `total`/`truncated`、工作区 `sessions` 计数同一口径，都不含空会话。
 *
 * 覆盖：索引层的 `empty` 判定 / 路由的两种口径 / 重命名后的空会话仍显示（用户确实建过）/
 * `total` 与列表一致（翻页计数不会永远差几条）/ 坏样本自证（把 empty 恒 false 时断言必红）。
 *
 * 不 spawn pi、不联网：会话库用 `PI_CODING_AGENT_SESSION_DIR` 指到 tmp 现造的 jsonl。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-empty-"));
const SESSIONS = path.join(tmp, "sessions");
const PROJECT = path.join(SESSIONS, "--tmp-empty--");
fs.mkdirSync(PROJECT, { recursive: true });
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
/** 坏样本自证：同一条断言在坏样本上必须为红，否则这条断言恒真。 */
const checkWithBadSample = (name, assertion, good, bad, detail = "") => {
  const green = assertion(good) === true;
  const red = assertion(bad) === false;
  check(`${name}（坏样本自证：${red ? "红" : "恒真 ✗"}）`, green && red, detail);
};

const uuid = (n) => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
const BASE = 1_800_000_000_000;
const iso = (n) => new Date(BASE + n * 1000).toISOString();

/** 写一个会话文件：`messages` 为空数组 = 刚建还没聊过（真实 pi 只写 session 头 + model_change）。 */
function writeSession(n, { cwd = "/tmp/empty-a", name = null, messages = [] } = {}) {
  const id = uuid(n);
  const ts = iso(n);
  const recs = [
    { type: "session", id, cwd, timestamp: ts },
    { type: "model_change", model: { id: "claude-sonnet-4" }, timestamp: ts },
  ];
  if (name) recs.push({ type: "session_info", name });
  for (const m of messages) recs.push({ type: "message", timestamp: ts, message: m });
  const file = path.join(PROJECT, `${String(n).padStart(2, "0")}.jsonl`);
  fs.writeFileSync(file, `${recs.map((r) => JSON.stringify(r)).join("\n")}\n`);
  fs.utimesSync(file, new Date(BASE + n * 1000), new Date(BASE + n * 1000));
  return id;
}

const userMsg = (text) => ({ role: "user", content: [{ type: "text", text }] });
const asstMsg = (text) => ({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop" });

// 01 空会话（工作区 A）；02 空会话但是在同一个工作区 A；03 命名过的空会话（工作区 B，必须保留）；
// 04 真会话（工作区 A）；05 空会话单独占一个工作区 C（隐藏后 C 整组不该出现）。
const EMPTY_A1 = writeSession(1, { cwd: "/tmp/empty-a" });
const EMPTY_A2 = writeSession(2, { cwd: "/tmp/empty-a" });
const NAMED_B = writeSession(3, { cwd: "/tmp/empty-b", name: "空但我改过名" });
const REAL_A = writeSession(4, { cwd: "/tmp/empty-a", messages: [userMsg("真问题"), asstMsg("真回答")] });
const EMPTY_C = writeSession(5, { cwd: "/tmp/empty-c", messages: [userMsg("【pi:restart:resume】继续")] });

const { listSessions } = await import("../src/sessions-index.mjs");
const { createHubServer } = await import("../src/server.mjs");

// ---------- 1) 索引层：`empty` 的判定 ----------
{
  const rows = listSessions({ limit: 50, force: true });
  const byId = new Map(rows.map((row) => [row.id, row]));
  check("索引层：没有 message 记录的文件 ⇒ empty:true", byId.get(EMPTY_A1)?.empty === true);
  check("索引层：只有重启通知可有标题，但不算聊过", byId.get(EMPTY_C)?.preview === "【pi:restart:resume】继续" && byId.get(EMPTY_C)?.empty === true);
  check("索引层：真会话 ⇒ empty:false", byId.get(REAL_A)?.empty === false);
  checkWithBadSample(
    "索引层：命名过的空会话不算空（用户确实建过）",
    (row) => row?.empty === false,
    byId.get(NAMED_B),
    { ...byId.get(NAMED_B), empty: true },
    JSON.stringify(byId.get(NAMED_B)?.name),
  );
}

// ---------- 2) 路由层 ----------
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

  // ---- 向后兼容：不带 hide_empty 时一字不变 ----
  {
    const body = await (await get("/v1/sessions?limit=50")).json();
    const ids = body.sessions.map((row) => row.id);
    check("不带 hide_empty：空会话仍列出（老客户端行为不变）", ids.includes(EMPTY_A1) && ids.includes(EMPTY_C), `n=${ids.length}`);
    check("不带 hide_empty：total = 5", body.total === 5, `total=${body.total}`);
    check("每行都带 empty 字段（只增字段）", body.sessions.every((row) => typeof row.empty === "boolean"), JSON.stringify(Object.keys(body.sessions[0] ?? {})));
  }

  // ---- hide_empty=1：列表口径 ----
  {
    const body = await (await get("/v1/sessions?limit=50&hide_empty=1")).json();
    const ids = body.sessions.map((row) => row.id);
    check("hide_empty=1：两个空会话都不在列表里", !ids.includes(EMPTY_A1) && !ids.includes(EMPTY_A2), ids.join(","));
    check("hide_empty=1：真会话仍在", ids.includes(REAL_A));
    check("hide_empty=1：命名过的空会话仍显示（用户建过）", ids.includes(NAMED_B));
    check("hide_empty=1：total 与列表同一口径（2 而非 5）", body.total === 2 && body.truncated === false, `total=${body.total}`);
    checkWithBadSample(
      "total 与列表条数一致（翻页计数不会永远差几条）",
      (b) => b.total === b.sessions.length,
      body,
      { ...body, total: 5 },
      `total=${body.total} n=${body.sessions.length}`,
    );
    const page = await (await get("/v1/sessions?limit=1&hide_empty=1")).json();
    check("hide_empty=1：limit 截断后 truncated=true 且 total 不变", page.sessions.length === 1 && page.total === 2 && page.truncated === true, JSON.stringify(page).slice(0, 160));
    const cursor = page.sessions[0]?.updatedAt;
    const next = await (await get(`/v1/sessions?limit=1&hide_empty=1&before=${encodeURIComponent(cursor)}`)).json();
    check("hide_empty=1：before 游标能翻到下一条（不返回已隐藏的空会话）", next.sessions.length === 1 && next.sessions[0].id !== page.sessions[0].id && next.sessions[0].empty === false, JSON.stringify(next.sessions.map((r) => [r.id, r.empty])));
    const falsy = await (await get("/v1/sessions?limit=50&hide_empty=0")).json();
    check("hide_empty=0 与不带参数等价（老链接不受影响）", falsy.total === 5, `total=${falsy.total}`);
  }

  // ---- 工作区汇总：组头计数与列表同口径 ----
  {
    const all = await (await get("/v1/workspaces")).json();
    check("不带 hide_empty：工作区表含空会话（/tmp/empty-a sessions=3、/tmp/empty-c=1）",
      all.workspaces.find((w) => w.path === "/tmp/empty-a")?.sessions === 3
        && all.workspaces.find((w) => w.path === "/tmp/empty-c")?.sessions === 1,
      JSON.stringify(all.workspaces));
    const hidden = await (await get("/v1/workspaces?hide_empty=1")).json();
    check("hide_empty=1：/tmp/empty-a 只剩 1 个真会话（组头数字不把隐藏行算进去）",
      hidden.workspaces.find((w) => w.path === "/tmp/empty-a")?.sessions === 1,
      JSON.stringify(hidden.workspaces));
    check("hide_empty=1：只有空会话的工作区整组消失（不会出现「N 个会话」却列不出一行）",
      !hidden.workspaces.some((w) => w.path === "/tmp/empty-c")
        && hidden.workspaces.find((w) => w.path === "/tmp/empty-b")?.sessions === 1,
      JSON.stringify(hidden.workspaces.map((w) => w.path)));
  }
} finally {
  await hub.close?.();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nSESSION-EMPTY: ${failures === 0 ? "OK" : `${failures} FAIL`}`);
process.exit(failures === 0 ? 0 : 1);
