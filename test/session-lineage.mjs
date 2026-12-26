#!/usr/bin/env node
/**
 * 会话血缘（`lineage`）与 `session_added` 广播（r6-compat lane C2）。
 *
 * 四段，都不 spawn 真 pi：
 *   1) `parentSessionIdOf`：pi 会话头 `parentSession`（父会话文件绝对路径）→ 父 id 的解析口径（正常/坏/无）；
 *   2) `sessionLineage`（纯函数）：仅 pi / 仅 hub / 两者 / 混合链 / 环 / depth 上限 / kind / goal 截断+缺省；
 *   3) 索引 + 路由：夹具 JSONL 里的 `parentSession` 出现在 `/v1/sessions` 行的 `lineage`，平铺字段仍在；
 *   4) 广播：`POST /v1/sessions`、`POST /v1/handoff` 201 发 `session_added`；200 幂等重放不发。
 *
 * 隔离：`PI_HUB_CONFIG_DIR` / 会话库都指到 tmp（同 `test/handoff.mjs` 的口径），不碰 6768 主实例。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-lineage-"));
const SESSIONS = path.join(tmp, "sessions");
const PROJECT = path.join(SESSIONS, "--tmp-lineage--");
fs.mkdirSync(PROJECT, { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
process.env.PI_HUB_MAX_LIVE = "8";
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;
for (const k of ["PI_HUB_CONFIG_DIR", "PI_HUB_UPLOAD_DIR"]) fs.mkdirSync(process.env[k], { recursive: true });

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const CWD = path.join(tmp, "proj");
fs.mkdirSync(CWD, { recursive: true });

/** 造一个 pi 会话 JSONL；`parentSession` 原样放进头行（可以是坏值）。 */
function writeSession(id, { parentSession, text = `会话 ${id}` } = {}) {
  const ts = new Date().toISOString();
  const head = { type: "session", id, cwd: CWD, timestamp: ts };
  if (parentSession !== undefined) head.parentSession = parentSession;
  const file = path.join(PROJECT, `${ts.replace(/[:.]/g, "-")}_${id}.jsonl`);
  const lines = [
    head,
    { type: "message", id: `m-${id}`, timestamp: ts, message: { role: "user", content: [{ type: "text", text }] } },
  ];
  fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  return file;
}

const { parentSessionIdOf, piChildIds, piParentOf, listSessions } = await import("../src/sessions-index.mjs");
const { GOAL_MAX, hubParentOf, linkFork, linkHandoff, resetHandoffLineage, sessionLineage } = await import("../src/handoff-lineage.mjs");

// ============================================================
// 1. parentSession → 父 id
// ============================================================
{
  const good = "/home/u/.pi/agent/sessions/--tmp-handoff-test--/2026-11-25T06-56-14-813Z_01a2117d-8a1e-4c2f-9d3a-123456789abc.jsonl";
  check("parentSession 正常路径 ⇒ 取 uuid 段", parentSessionIdOf(good) === "01a2117d-8a1e-4c2f-9d3a-123456789abc", String(parentSessionIdOf(good)));
  const bad = [
    null,
    undefined,
    42,
    "",
    "relative/path_01a2117d-8a1e-4c2f-9d3a-123456789abc.jsonl",
    "/abs/no-underscore.jsonl",
    "/abs/file_not-a-uuid.jsonl",
    "/abs/file_01a2117d-8a1e-4c2f-9d3a-123456789abc.txt",
  ];
  check("parentSession 坏值/无值 ⇒ null（不猜、不抛）", bad.every((v) => parentSessionIdOf(v) === null), JSON.stringify(bad.map(parentSessionIdOf)));
}

// ============================================================
// 2. 聚合纯函数（purely injected context）
// ============================================================
const mapCtx = ({ hub = new Map(), pi = new Map() } = {}) => ({
  hubParentOf: (id) => hub.get(id) ?? null,
  hubChildIdsOf: (id) => [...hub.entries()].filter(([, rec]) => rec.parentId === id).map(([child]) => child),
  piParentOf: (id) => pi.get(id) ?? null,
  piChildIdsOf: (id) => [...pi.entries()].filter(([, parent]) => parent === id).map(([child]) => child),
});

{
  const onlyPi = sessionLineage("child", mapCtx({ pi: new Map([["child", "parent"]]) }));
  check("仅 pi：relation=fork/source=pi，平铺父 id", onlyPi.parentId === "parent" && onlyPi.relation === "fork" && onlyPi.source === "pi", JSON.stringify(onlyPi));
  check("仅 pi：depth=1、at=null、kind=null", onlyPi.depth === 1 && onlyPi.at === null && onlyPi.kind === null, JSON.stringify(onlyPi));

  const onlyHub = sessionLineage("child", mapCtx({ hub: new Map([["child", { parentId: "parent", relation: "handoff", kind: "auto", goal: "接手", at: "2026-12-10T00:00:00.000Z" }]]) }));
  check("仅 hub：relation=handoff/source=hub/带 at+kind+goal", onlyHub.relation === "handoff" && onlyHub.source === "hub" && onlyHub.kind === "auto" && onlyHub.goal === "接手" && onlyHub.at === "2026-12-10T00:00:00.000Z", JSON.stringify(onlyHub));

  // 两者都有：hub 优先（同一条边不重复）
  const both = sessionLineage("child", mapCtx({
    hub: new Map([["child", { parentId: "parent", relation: "handoff", at: "2026-12-10T00:00:00.000Z" }]]),
    pi: new Map([["child", "parent"]]),
  }));
  check("两者都有：hub 优先（source=hub）", both.source === "hub" && both.relation === "handoff" && both.parentId === "parent", JSON.stringify(both));

  // 混合链：祖边只有 hub（grand -> parent），父边只有会话头（parent -> child）
  const mixed = sessionLineage("child", mapCtx({
    hub: new Map([["parent", { parentId: "grand", relation: "handoff", at: "2026-12-10T00:00:00.000Z" }]]),
    pi: new Map([["child", "parent"]]),
  }));
  check("混合链：child 的父边来自 pi，depth=2（再往上走 hub）", mixed.source === "pi" && mixed.depth === 2, JSON.stringify(mixed));
  const mixedGrand = sessionLineage("parent", mapCtx({
    hub: new Map([["parent", { parentId: "grand", relation: "handoff", at: "2026-12-10T00:00:00.000Z" }]]),
    pi: new Map([["child", "parent"]]),
  }));
  check("混合链：祖节点走 hub，childIds 含 pi 子会话", mixedGrand.source === "hub" && mixedGrand.childIds.includes("child"), JSON.stringify(mixedGrand));

  // childIds：hub 与 pi 去重
  const kids = sessionLineage("p", mapCtx({
    hub: new Map([["c1", { parentId: "p", relation: "fork" }], ["c2", { parentId: "p", relation: "fork" }]]),
    pi: new Map([["c2", "p"], ["c3", "p"]]),
  }));
  check("childIds = hub ∪ pi（去重）", kids.childIds.length === 3 && ["c1", "c2", "c3"].every((id) => kids.childIds.includes(id)), JSON.stringify(kids.childIds));

  // 环：A<->B 不能死循环
  const cycle = sessionLineage("a", mapCtx({ pi: new Map([["a", "b"], ["b", "a"]]) }));
  check("环：depth 有界（不挂死）", cycle.depth === 1, JSON.stringify(cycle));
  const selfCycle = sessionLineage("a", mapCtx({ pi: new Map([["a", "a"]]) }));
  check("自环：depth=0", selfCycle.depth === 0, JSON.stringify(selfCycle));

  // depth 上限：25 层父链只数到 20
  const chain = new Map();
  let cur = "n0";
  for (let i = 1; i < 25; i++) {
    chain.set(cur, `n${i}`);
    cur = `n${i}`;
  }
  const deep = sessionLineage("n0", mapCtx({ pi: chain }));
  check("depth 上限 20（25 层父链）", deep.depth === 20, String(deep.depth));
}

// goal 截断 / 缺省（真正走 linkHandoff + hubParentOf 的记录归一化）
{
  resetHandoffLineage();
  linkHandoff("goal-p", "goal-c", { kind: "tool", goal: `  ${"x".repeat(GOAL_MAX + 50)}  ` });
  const hubOnly = mapCtx({ hub: new Map([["goal-c", hubParentOf("goal-c")]]) });
  const long = sessionLineage("goal-c", hubOnly);
  check(`goal 截断到 ${GOAL_MAX} 字`, typeof long.goal === "string" && long.goal.length === GOAL_MAX, `len=${long.goal?.length}`);
  check("kind=tool 原样保留（不压成 renew）", long.kind === "tool", JSON.stringify(long.kind));

  linkFork("fork-p", "fork-c");
  const forkRec = hubParentOf("fork-c");
  const fork = sessionLineage("fork-c", mapCtx({ hub: new Map([["fork-c", forkRec]]) }));
  check("hub fork：relation=fork/source=hub", fork.relation === "fork" && fork.source === "hub", JSON.stringify(fork));
  check("无 goal ⇒ lineage 不出现 goal 键（不是空串）", !("goal" in fork), JSON.stringify(fork));

  resetHandoffLineage();
  try {
    fs.rmSync(path.join(process.env.PI_HUB_CONFIG_DIR, "handoffs.json"), { force: true });
  } catch {
    /* 文件不存在也无所谓 */
  }
}

// ============================================================
// 3. 索引 + 路由层的 lineage（pi 头 + hub 记录同一条边去重）
// ============================================================
const P = randomUUID();
const C = randomUUID();
const G = randomUUID();
const pFile = writeSession(P, { text: "父会话" });
writeSession(C, { parentSession: pFile, text: "子会话（TUI fork）" });
const gFile = writeSession(G, { text: "祖会话" });
// 混合链：G --hub--> P（hub 交接记录），P --header--> C（C 的头指向 P）⇒ C 的父边是 pi、祖边是 hub。
linkHandoff(G, P, { kind: "auto", goal: "祖边只有 hub 记录" });

{
  const rows = listSessions({ limit: 50 });
  const row = rows.find((r) => r.id === C);
  check("索引：会话头 parentSession 解析成 parentSessionId", row?.parentSessionId === P, JSON.stringify(row?.parentSessionId ?? null));
  check("索引：坏 parentSession ⇒ null（坏值会话不伪造父）", (() => {
    const badId = randomUUID();
    writeSession(badId, { parentSession: "not-an-absolute-path" });
    return listSessions({ limit: 50, force: true }).find((r) => r.id === badId)?.parentSessionId === null;
  })());
  check("索引反查：piParentOf/piChildIds", piParentOf(C) === P && piChildIds(P).includes(C), `${piParentOf(C)} / ${JSON.stringify(piChildIds(P))}`);
}

const { createHubServer } = await import("../src/server.mjs");
/** 假会话：只实现 registry/路由用到的面（不 spawn pi）。 */
class FakeSession {
  constructor({ id, cwd, name = null }) {
    this.id = id;
    this.cwd = cwd;
    this.name = name;
    this.mode = "spawn";
    this.ready = true;
    this.closed = false;
    this.lastActivity = Date.now();
    this.firstUserText = null;
    this.prompts = [];
    this.sent = [];
    this.state = { status: "idle", isStreaming: false, isCompacting: false, model: null, sessionFile: null };
  }
  async start() {
    this.started = true;
  }
  async stop() {
    this.closed = true;
    this.onClose?.();
  }
  touch() {
    this.lastActivity = Date.now();
  }
  subscribe() {
    return () => {};
  }
  activeToolEvents() {
    return [];
  }
  noteUserText(text) {
    if (this.firstUserText) return false;
    const trimmed = typeof text === "string" ? text.trim() : "";
    if (!trimmed) return false;
    this.firstUserText = trimmed;
    return true;
  }
  snapshot() {
    return {
      id: this.id, cwd: this.cwd, name: this.name, firstUserText: this.firstUserText, model: null,
      status: this.state.status, ready: this.ready, isStreaming: this.state.isStreaming,
      isCompacting: this.state.isCompacting, sessionFile: null, pid: null,
      startedAt: new Date().toISOString(), lastActivity: new Date().toISOString(),
    };
  }
  async command(name, payload = {}) {
    this.sent.push({ name, payload });
    if (name === "prompt") {
      this.prompts.push(payload.message);
      this.state.status = "running";
      this.state.isStreaming = true;
      return { disposition: "started" };
    }
    if (name === "abort") {
      this.state.status = "idle";
      this.state.isStreaming = false;
      return {};
    }
    throw new Error(`unsupported command ${name}`);
  }
}

const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
hub.registry.createSession = (opts) => new FakeSession({ id: opts.id, cwd: opts.cwd, name: opts.name ?? null });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };
const api = async (method, p, body) => {
  const res = await fetch(base + p, { method, headers: { ...auth, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

/** 读 SSE 流：`next(predicate, timeoutMs)` 返回第一条匹配事件，超时返回 null。 */
async function openSse(sessionId) {
  const ac = new AbortController();
  const res = await fetch(`${base}/v1/sessions/${encodeURIComponent(sessionId)}/events`, { headers: auth, signal: ac.signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const queue = [];
  let buf = "";
  const pumping = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const line = block.split("\n").find((l) => l.startsWith("data: "));
          if (!line) continue;
          try {
            queue.push(JSON.parse(line.slice(6)));
          } catch {
            /* 非 JSON 帧忽略 */
          }
        }
      }
    } catch {
      /* abort 时正常退出 */
    }
  })();
  return {
    next: async (predicate = () => true, timeoutMs = 3000) => {
      const started = Date.now();
      for (;;) {
        const i = queue.findIndex(predicate);
        if (i >= 0) return queue.splice(i, 1)[0];
        if (Date.now() - started > timeoutMs) return null;
        await new Promise((r) => setTimeout(r, 20));
      }
    },
    close: async () => {
      ac.abort();
      await pumping;
    },
  };
}

try {
  // 路由层：pi 头 + hub 记录聚合到同一行的 lineage，平铺字段仍在
  {
    const res = await api("GET", "/v1/sessions?limit=50");
    const rows = res.body?.sessions ?? [];
    const c = rows.find((r) => r.id === C);
    check("路由：pi 头派生的行有 lineage（source=pi）", c?.lineage?.parentId === P && c.lineage.source === "pi" && c.lineage.relation === "fork" && c.lineage.depth === 2, JSON.stringify(c?.lineage ?? null));
    const p = rows.find((r) => r.id === P);
    check("路由：hub 后补的父边让 P 的 lineage 指 G（source=hub）+ pi 子会话入 childIds",
      p?.lineage?.parentId === G && p.lineage.source === "hub" && p.lineage.childIds.includes(C), JSON.stringify(p?.lineage ?? null));
    check("路由：平铺 parentId/handedOffTo 仍保留（老字段不删）", p?.parentId === G && p?.handedOffTo === undefined, JSON.stringify({ parentId: p?.parentId, handedOffTo: p?.handedOffTo }));
    // maintenance-slim-r2 T9：平铺 parentId 与嵌套 lineage 同一份只读派生（缺 hub 记录时按 pi 会话头）。
    check("路由：平铺 parentId 也按 pi 头派生（只读，无 handoffs.json 记录）", c?.parentId === P && c?.handedOffTo === undefined, JSON.stringify({ parentId: c?.parentId, handedOffTo: c?.handedOffTo }));
    check("路由：混合链 depth=2（C 的父边 pi、祖边 hub）", c?.lineage?.depth === 2, JSON.stringify(c?.lineage ?? null));
    const detail = await api("GET", `/v1/sessions/${C}`);
    check("GET /v1/sessions/:id 也带 lineage", detail.body?.lineage?.parentId === P && detail.body.lineage.source === "pi", JSON.stringify(detail.body?.lineage ?? null));
  }

  // 广播：POST /v1/sessions ⇒ session_added(create)；能被 hide_empty=1 列到
  const A = (await api("POST", "/v1/sessions", { cwd: CWD, name: "lineage-a" })).body?.session?.id;
  check("POST /v1/sessions 建出 live 会话", typeof A === "string" && Boolean(hub.registry.get(A)), String(A));
  const sse = await openSse(A);
  const live = await sse.next((e) => e.type === "live");
  check("SSE 已连上（live 边界帧）", Boolean(live));

  const created = await api("POST", "/v1/sessions", { cwd: CWD, name: "lineage-b" });
  const B = created.body?.session?.id;
  const addedCreate = await sse.next((e) => e.type === "session_added");
  check("POST /v1/sessions ⇒ session_added", addedCreate?.reason === "create" && addedCreate.session?.id === B, JSON.stringify(addedCreate ?? null));
  check("session_added 带 lineage + parentSessionId 字段", Boolean(addedCreate?.lineage) && "parentSessionId" in (addedCreate ?? {}), JSON.stringify(addedCreate?.lineage ?? null));
  const listed = await api("GET", "/v1/sessions?hide_empty=1&limit=50");
  check("GET /v1/sessions?hide_empty=1 能列到刚建的会话", (listed.body?.sessions ?? []).some((r) => r.id === B), String(B));

  // 广播：handoff 201 ⇒ session_added(handoff)，lineage 带 kind/goal
  const handoffBody = { from: A, brief: "把剩余 CRC 校验与重试上限接着做完，旧会话已改好 ranged request。", goal: "接手 CRC", kind: "tool" };
  const first = await api("POST", "/v1/handoff", handoffBody);
  check("POST /v1/handoff ⇒ 201", first.status === 201, `${first.status} ${JSON.stringify(first.body?.error ?? null)}`);
  const addedHandoff = await sse.next((e) => e.type === "session_added");
  check("handoff 201 ⇒ session_added(handoff)", addedHandoff?.reason === "handoff" && addedHandoff.session?.id === first.body?.id, JSON.stringify(addedHandoff ?? null));
  check("handoff 的 lineage：parentId/relation/source/kind/goal 齐全",
    addedHandoff?.lineage?.parentId === A && addedHandoff.lineage.relation === "handoff" && addedHandoff.lineage.source === "hub" &&
      addedHandoff.lineage.kind === "tool" && addedHandoff.lineage.goal === "接手 CRC",
    JSON.stringify(addedHandoff?.lineage ?? null));

  // 200 幂等重放：不重复广播
  const again = await api("POST", "/v1/handoff", handoffBody);
  check("同一 body 重放 ⇒ 200 dedupe", again.status === 200 && again.body?.dedupe === true, String(again.status));
  const noDup = await sse.next((e) => e.type === "session_added", 400);
  check("200 幂等重放不广播 session_added", noDup === null, JSON.stringify(noDup));

  await sse.close();
} finally {
  await hub.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures === 0 ? "所有 session-lineage 用例通过" : `${failures} 条 FAIL`);
process.exit(failures === 0 ? 0 : 1);
