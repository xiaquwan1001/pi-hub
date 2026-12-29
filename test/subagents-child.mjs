#!/usr/bin/env node
/**
 * 子代理会话（`<父会话>.jsonl/<childRunId>/run-0/session.jsonl`）的服务端契约：
 * `src/subagent-runs.mjs#childSessionOf` + `/v1/subagents?...&agents=1` 的 `childSessionId`
 * + `/v1/sessions/:id/{detail,history,marks}` 的只读 fallback + 写路径 409。
 *
 * 夹子全在 `REPO/.tmp-tests/` 下（`PI_SUBAGENT_RUNS_DIR` + `PI_CODING_AGENT_SESSION_DIR` 指过去），
 * **绝不读真实 run 目录**；服务端用 `_isolate.mjs` 的隔离配置根起，不碰生产 hub。
 *
 * 判据来源：`docs/archive/subagent-visibility-r1/PLAN.md` §2（身份从真源取、越界视同没有、只读）。
 * 四条主线：① 正常子会话可解析 + history 可读 ② sessionFile 越出 sessionRoot ⇒ 拒绝（404/不泄漏）
 * ③ status.json 缺失/无 sessionFile ⇒ `childSessionId: null` 且不瞎猜 ④ 子会话 `readOnly` 且写路径 409。
 */
import "./_isolate.mjs";
import fs from "node:fs";
import path from "node:path";

const REPO = path.resolve(import.meta.dirname, "..");
/** 夹具根必须在本包根的 `.tmp-tests/`（已 gitignore）：`/tmp` 是写保护豁免根，放那儿会假绿。 */
const TMP_BASE = path.join(REPO, ".tmp-tests");
fs.mkdirSync(TMP_BASE, { recursive: true });
const tmp = fs.mkdtempSync(path.join(TMP_BASE, "subagents-child-"));
const RUNS = path.join(tmp, "runs");
const SESSIONS = path.join(tmp, "sessions");
const PROJECT = path.join(SESSIONS, "--tmp-proj--");
const OUTSIDE = path.join(tmp, "outside");
for (const dir of [PROJECT, OUTSIDE]) fs.mkdirSync(dir, { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
// 硬约束：默认 run 根必须被这条 env 顶掉——否则会去读本机真实 run 目录（2700+ 目录 / 71 MB）。
process.env.PI_SUBAGENT_RUNS_DIR = RUNS;
delete process.env.PI_HUB_NO_AUTH;

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const checkWithBadSample = (name, assertion, good, bad, detail = "") => {
  const goodOk = assertion(good) === true;
  const badOk = assertion(bad) === false;
  check(`${name}（坏样本自证：${badOk ? "红" : "恒真 ✗"}）`, goodOk && badOk, detail);
};

const uuid = (n) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
const P1 = uuid(1); // 父会话（hub 会话 id）
const CHILD = uuid(2); // 子会话自己的 hub 会话 id（子会话文件头行的 id）
const CHILD_MULTI = uuid(3);
const CHILD_BADHEAD = uuid(4);
const ESCAPE = uuid(5); // 越界文件头行 id：绝不能出现在 agents[]/索引里
const RUN_OK = uuid(11);
const RUN_MULTI = uuid(12);
const RUN_ESCAPE = uuid(13);
const RUN_NOSTEP = uuid(14);
const RUN_MISSING = uuid(15); // 整个 run 目录都不存在
const RUN_BADHEAD = uuid(16);

const NOW = Date.UTC(2026, 11, 13, 4, 0, 0);
const parentFile = path.join(PROJECT, `${new Date(NOW).toISOString().replace(/[:.]/g, "-")}_${P1}.jsonl`);
/** 子会话真机布局：父会话 sessionRoot（`<父会话文件名去掉 .jsonl>`）与父会话文件同级共存。
 *  实测：`…_<id>.jsonl` 与 `…_<id>/<childRunId>/run-0/session.jsonl` 两个条目同在一个项目目录里。 */
const childRoot = parentFile.replace(/\.jsonl$/, "");
const childFile = (runId) => path.join(childRoot, runId, "run-0", "session.jsonl");

/** 一份子会话 jsonl：头行 `session`（id/cwd/parentSession）+ 一轮问答。 */
function writeChildSession(file, { id, cwd = "/tmp/proj", head = null, parent = parentFile } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = head ?? [{ type: "session", id, cwd, parentSession: parent, timestamp: new Date(NOW).toISOString() }];
  if (!head) {
    lines.push(
      { type: "message", id: "m1", timestamp: new Date(NOW + 1000).toISOString(), message: { role: "user", content: [{ type: "text", text: "查一下 lane S" }] } },
      { type: "message", id: "m2", timestamp: new Date(NOW + 2000).toISOString(), message: { role: "assistant", stopReason: "end_turn", content: [{ type: "text", text: "lane S 已改完" }] } },
    );
  }
  fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  return file;
}

/** 父会话 jsonl：头行 + `subagent` toolResult（正文提到 runId，与真实回执同形状）。 */
function writeParentSession(file, runIds, sessionId = P1) {
  const records = [
    { type: "session", id: sessionId, cwd: "/tmp/proj", timestamp: new Date(NOW).toISOString() },
    {
      type: "message",
      id: "p1",
      timestamp: new Date(NOW + 1000).toISOString(),
      message: {
        role: "toolResult",
        toolCallId: "call_0",
        toolName: "subagent",
        isError: false,
        content: [{ type: "text", text: `Status target: active runs\n\n${runIds.map((id) => `- ${id}\n complete`).join("\n")}` }],
      },
    },
  ];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
  return file;
}

/** 写一份 run 目录（status.json）。`steps` 按传参走：`undefined` ⇒ 不写 status.json。 */
function writeRun(runId, steps, { state = "complete", sessionFile: owner = parentFile } = {}) {
  const dir = path.join(RUNS, runId);
  fs.mkdirSync(dir, { recursive: true });
  if (steps === undefined) return dir;
  const status = { lifecycleArtifactVersion: 3, runId, sessionId: owner, mode: "single", state, cwd: "/tmp/proj", startedAt: NOW, lastUpdate: NOW };
  if (steps !== null) status.steps = steps;
  fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify(status, null, 1));
  return dir;
}

// ---------- 夹具 ----------
writeParentSession(parentFile, [RUN_OK, RUN_MULTI, RUN_ESCAPE, RUN_NOSTEP, RUN_MISSING, RUN_BADHEAD]);
writeChildSession(childFile(RUN_OK), { id: CHILD });
writeChildSession(childFile(RUN_MULTI), { id: CHILD_MULTI });
// 越界样本：头行 id 是 ESCAPE，文件在父会话 sessionRoot 之外（`tmp/outside/`）
const escapeFile = writeChildSession(path.join(OUTSIDE, "session.jsonl"), { id: ESCAPE });
// 头行坏掉（不是 JSON）但路径在 sessionRoot 之内：解析不到 ⇒ null，不许拿路径当身份。
const badHeadFile = childFile(RUN_BADHEAD);
fs.mkdirSync(path.dirname(badHeadFile), { recursive: true });
fs.writeFileSync(badHeadFile, "{not json at all\n");

writeRun(RUN_OK, [{ agent: "worker", label: "lane S", status: "complete", sessionFile: childFile(RUN_OK) }]);
// 多 step：第一个越界（不猜），第二个可解析 ⇒ 取第二个
writeRun(RUN_MULTI, [
  { agent: "worker", status: "complete", sessionFile: escapeFile },
  { agent: "reviewer", status: "complete", sessionFile: childFile(RUN_MULTI) },
]);
writeRun(RUN_ESCAPE, [{ agent: "worker", status: "complete", sessionFile: escapeFile }]);
writeRun(RUN_NOSTEP, [{ agent: "worker", status: "complete" }]); // steps 有、但没有 sessionFile
writeRun(RUN_BADHEAD, [{ agent: "worker", status: "complete", sessionFile: badHeadFile }]);
// RUN_MISSING：run 目录在（jsonl 提到过），但 status.json 缺失 ⇒ 进 agents[] 但 childSessionId=null
writeRun(RUN_MISSING, undefined);

// 第二组夹具（P2）：24 个带子会话的 run，用于「多端不同 limit（1/20/50/100）」回归。
const P2 = uuid(20);
const P2_COUNT = 24;
const p2ParentFile = path.join(PROJECT, `${new Date(NOW + 60_000).toISOString().replace(/[:.]/g, "-")}_${P2}.jsonl`);
const p2ChildRoot = p2ParentFile.replace(/\.jsonl$/, "");
const p2RunIds = Array.from({ length: P2_COUNT }, (_, i) => uuid(2000 + i));
const p2ChildIds = new Map(p2RunIds.map((runId, i) => [runId, uuid(3000 + i)]));
writeParentSession(p2ParentFile, p2RunIds, P2);
for (const runId of p2RunIds) {
  const file = path.join(p2ChildRoot, runId, "run-0", "session.jsonl");
  writeChildSession(file, { id: p2ChildIds.get(runId), parent: p2ParentFile });
  writeRun(runId, [{ agent: "worker", label: `p2-${runId}`, status: "complete", sessionFile: file }], { sessionFile: p2ParentFile });
}

const { childSessionOf, clearSubagentCaches, subagentSummary } = await import("../src/subagent-runs.mjs");

// ---------- fs 计数：证明 V1 计数路径不读子会话头行 ----------
const real = { openSync: fs.openSync, readFileSync: fs.readFileSync };
const counters = { opens: [], reads: [] };
const track = () => {
  fs.openSync = function trackedOpen(file, ...rest) {
    counters.opens.push(String(file));
    return real.openSync.call(fs, file, ...rest);
  };
  fs.readFileSync = function trackedRead(file, ...rest) {
    counters.reads.push(String(file));
    return real.readFileSync.call(fs, file, ...rest);
  };
};
const untrack = () => Object.assign(fs, real);
const resetCounters = () => {
  counters.opens = [];
  counters.reads = [];
};
const headHits = () => [...counters.opens, ...counters.reads].filter((p) => p.startsWith(`${childRoot}${path.sep}`));

// ---------- 1. childSessionOf：真源解析 ----------
const ok = childSessionOf(parentFile, RUN_OK);
check(
  "① 正常子会话：从 status.json.steps[].sessionFile 解析出 childSessionId/file/cwd",
  ok?.childSessionId === CHILD && ok?.file === childFile(RUN_OK) && ok?.cwd === "/tmp/proj" && ok?.name === null,
  JSON.stringify(ok),
);
checkWithBadSample(
  "① childSessionId 断言不是恒真：换成别的 id 就红",
  (v) => v?.childSessionId === CHILD,
  ok,
  { ...ok, childSessionId: ESCAPE },
);
check("① 头行没有 name ⇒ name=null（不编造）", ok?.name === null, String(ok?.name));
check(
  "② 越界：sessionFile 落在父会话 sessionRoot 之外 ⇒ null（不猜、不读越界文件）",
  childSessionOf(parentFile, RUN_ESCAPE) === null,
  String(childSessionOf(parentFile, RUN_ESCAPE)),
);
check(
  "② 多 step：第一个越界、第二个合法 ⇒ 取第一个能解析的（第二个），不因首个候选越界就放弃",
  childSessionOf(parentFile, RUN_MULTI)?.childSessionId === CHILD_MULTI,
  JSON.stringify(childSessionOf(parentFile, RUN_MULTI)),
);
checkWithBadSample(
  "② 越界断言不是恒真：把越界样本当成可解析就红",
  (v) => v === null,
  null,
  childSessionOf(parentFile, RUN_OK),
);
check(
  "③ status.json 缺失 ⇒ null（RUN_MISSING 目录在但没 status.json）",
  childSessionOf(parentFile, RUN_MISSING) === null,
  String(childSessionOf(parentFile, RUN_MISSING)),
);
check(
  "③ run 目录根本不存在 ⇒ null（不拿 runId 拼个路径去试）",
  childSessionOf(parentFile, uuid(17)) === null,
  String(childSessionOf(parentFile, uuid(17))),
);
check(
  "③ steps 无 sessionFile ⇒ null（别拿 runId/agent 名冒充会话 id）",
  childSessionOf(parentFile, RUN_NOSTEP) === null,
  String(childSessionOf(parentFile, RUN_NOSTEP)),
);
check(
  "③ 头行坏掉 ⇒ null（文件在 sessionRoot 内也不冒充）",
  childSessionOf(parentFile, RUN_BADHEAD) === null,
  String(childSessionOf(parentFile, RUN_BADHEAD)),
);
check(
  "runId 不是 UUID（`../` 之类）⇒ 直接 null，不拼路径",
  childSessionOf(parentFile, "../outside") === null && childSessionOf(parentFile, "session.jsonl") === null,
  "路径段注入防线",
);

// ---------- 2. subagentSummary：只在 opts.agents 分支解析 ----------
track();
resetCounters();
const v1 = subagentSummary(parentFile, { force: true });
const v1HeadHits = headHits();
untrack();
check(
  "V1 计数路径（不带 agents）一次都不读子会话文件",
  v1HeadHits.length === 0,
  JSON.stringify(v1HeadHits),
);
check("V1 形状不变：没有 agents 字段（6 个 run 全部只计数）", v1.agents === undefined && v1.total === 6, JSON.stringify(v1));

clearSubagentCaches(); // 前面直接调 childSessionOf 已经把头行缓存捂热，这里从冷态重来
track();
resetCounters();
const v2 = subagentSummary(parentFile, { force: true, agents: true });
const v2FirstHits = headHits().length;
untrack();
const byRun = Object.fromEntries(v2.agents.map((entry) => [entry.runId, entry]));
check(
  "agents[] 新增 childSessionId：解析到的给 id，解析不到的一律 null",
  byRun[RUN_OK].childSessionId === CHILD &&
    byRun[RUN_MULTI].childSessionId === CHILD_MULTI &&
    byRun[RUN_ESCAPE].childSessionId === null &&
    byRun[RUN_NOSTEP].childSessionId === null &&
    byRun[RUN_MISSING].childSessionId === null &&
    byRun[RUN_BADHEAD].childSessionId === null,
  JSON.stringify(v2.agents.map((e) => [e.runId, e.childSessionId])),
);
checkWithBadSample(
  "越界子会话不进 agents[]：ESCAPE 出现在任何条目里就红",
  (agents) => agents.every((entry) => entry.childSessionId !== ESCAPE),
  v2.agents,
  [...v2.agents, { runId: RUN_ESCAPE, childSessionId: ESCAPE }],
);
check(
  "agents[] 新增 stepCount = steps.length（缺 status.json 的 run ⇒ 0）",
  byRun[RUN_MULTI].stepCount === 2 && byRun[RUN_OK].stepCount === 1 && byRun[RUN_MISSING].stepCount === 0,
  JSON.stringify(v2.agents.map((e) => [e.runId, e.stepCount])),
);
check(
  "老字段一个都没改名（runId/label/agent/state/… 仍在，只增字段）",
  v2.agents.every((entry) =>
    ["runId", "label", "agent", "state", "toolCount", "turnCount", "durationMs", "startedAt", "lastActivityAt", "failureReason", "alive"].every((k) => k in entry),
  ),
  JSON.stringify(Object.keys(v2.agents[0] ?? {})),
);
track();
resetCounters();
subagentSummary(parentFile, { agents: true });
const secondHits = headHits().length;
untrack();
check(
  "同一 runId 在 1 s 快照窗口内不重复读头行（第二次调用 0 次头行读）",
  v2FirstHits > 0 && secondHits === 0,
  `first=${v2FirstHits} second=${secondHits}`,
);

// ---------- 3. HTTP：登记 → 只读读路径 → 写路径 409 ----------
const { createHubServer } = await import("../src/server.mjs");
const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };
const call = async (method, url, body) => {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: body === undefined ? auth : { ...auth, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text.slice(0, 200) };
  }
  return { status: res.status, body: parsed };
};

// 登记是「响应同一拍」的副作用：先打一次 agents=1
const agentsRes = await call("GET", `/v1/subagents?session=${P1}&agents=1`);
check(
  "GET /v1/subagents?agents=1 → 200，agents[] 带 childSessionId/stepCount",
  agentsRes.status === 200 && agentsRes.body.agents?.some((e) => e.runId === RUN_OK && e.childSessionId === CHILD),
  `${agentsRes.status} ${JSON.stringify(agentsRes.body.agents?.map((e) => [e.runId, e.childSessionId]))}`,
);

const childHistory = await call("GET", `/v1/sessions/${CHILD}/history`);
check(
  "① 子会话 history 可读：200 + iso:file + 真实消息（不 spawn）",
  childHistory.status === 200 &&
    childHistory.body.source === "file" &&
    childHistory.body.messages?.length === 2 &&
    childHistory.body.messages[0]?.text === "查一下 lane S",
  `${childHistory.status} ${JSON.stringify(childHistory.body).slice(0, 200)}`,
);
const childMarks = await call("GET", `/v1/sessions/${CHILD}/marks`);
check(
  "① 子会话 marks 可读：200 且刻度来自子会话文件",
  childMarks.status === 200 && childMarks.body.sessionId === CHILD && childMarks.body.total === 2,
  `${childMarks.status} ${JSON.stringify(childMarks.body).slice(0, 200)}`,
);
const childDetail = await call("GET", `/v1/sessions/${CHILD}`);
check(
  "④ 子会话 detail：200 + readOnly=true + 不冒充 live",
  childDetail.status === 200 && childDetail.body.readOnly === true && childDetail.body.live === false && childDetail.body.session === null,
  `${childDetail.status} ${JSON.stringify(childDetail.body).slice(0, 200)}`,
);
const parentDetail = await call("GET", `/v1/sessions/${P1}`);
check(
  "④ 普通会话 detail 不带 readOnly=true（只增字段，不误伤）",
  parentDetail.status === 200 && parentDetail.body.readOnly !== true,
  `${parentDetail.status} readOnly=${JSON.stringify(parentDetail.body.readOnly)}`,
);
const escapeHistory = await call("GET", `/v1/sessions/${ESCAPE}/history`);
check(
  "② 越界子会话没被登记：history 404 unknown_session（不泄漏父目录外的文件）",
  escapeHistory.status === 404 && escapeHistory.body?.error?.code === "unknown_session",
  `${escapeHistory.status} ${JSON.stringify(escapeHistory.body)}`,
);
const escapeDetail = await call("GET", `/v1/sessions/${ESCAPE}`);
check(
  "② 越界子会话 detail 也 404（不从索引里编一条只读会话）",
  escapeDetail.status === 404,
  `${escapeDetail.status}`,
);

const promptRes = await call("POST", `/v1/sessions/${CHILD}/prompt`, { text: "在吗" });
check(
  "④ POST /prompt → 409 read_only_session（不 spawn 子会话）",
  promptRes.status === 409 && promptRes.body?.error?.code === "read_only_session",
  `${promptRes.status} ${JSON.stringify(promptRes.body)}`,
);
for (const [name, method, url, body] of [
  ["steer", "POST", `/v1/sessions/${CHILD}/steer`, { text: "打断" }],
  ["follow-up", "POST", `/v1/sessions/${CHILD}/follow-up`, { text: "继续" }],
  ["abort（stop）", "POST", `/v1/sessions/${CHILD}/abort`, {}],
  ["queue/clear", "POST", `/v1/sessions/${CHILD}/queue/clear`, {}],
  ["compact", "POST", `/v1/sessions/${CHILD}/compact`, {}],
  ["rename", "POST", `/v1/sessions/${CHILD}/name`, { name: "read-only" }],
  ["DELETE（stop/delete）", "DELETE", `/v1/sessions/${CHILD}?delete=1`, undefined],
  ["resume（POST /v1/sessions {id}）", "POST", "/v1/sessions", { id: CHILD, cwd: PROJECT }],
]) {
  const res = await call(method, url, body);
  check(
    `④ 写路径 ${name} → 409 read_only_session`,
    res.status === 409 && res.body?.error?.code === "read_only_session",
    `${res.status} ${JSON.stringify(res.body)}`,
  );
}
const unknownPrompt = await call("POST", `/v1/sessions/${uuid(999)}/prompt`, { text: "在吗" });
check(
  "④ 闸门不误伤：非子会话的未知 id 仍是 404 unknown_session（不是 409）",
  unknownPrompt.status === 404 && unknownPrompt.body?.error?.code === "unknown_session",
  `${unknownPrompt.status} ${JSON.stringify(unknownPrompt.body)}`,
);

// ---------- 4. 文件消失 ⇒ 索引删除（不报 500、不留幽灵） ----------
fs.rmSync(childFile(RUN_OK), { force: true });
const afterGone = await call("GET", `/v1/subagents?session=${P1}&agents=1`);
const goneEntry = afterGone.body.agents?.find((e) => e.runId === RUN_OK);
const goneHistory = await call("GET", `/v1/sessions/${CHILD}/history`);
check(
  "③ 子会话文件消失 ⇒ agents[].childSessionId=null，随后 history 404（索引里也删了）",
  afterGone.status === 200 && goneEntry?.childSessionId === null && goneHistory.status === 404,
  `${afterGone.status} childSessionId=${JSON.stringify(goneEntry?.childSessionId)} history=${goneHistory.status}`,
);

// ---------- 5. 多端不同 limit 并发：截断不得清掉截断线外的子会话登记 ----------
{
  const burst = await Promise.all([
    call("GET", `/v1/subagents?session=${P2}&agents=1&limit=1`),
    call("GET", `/v1/subagents?session=${P2}&agents=1&limit=20`),
    call("GET", `/v1/subagents?session=${P2}&agents=1&limit=50`),
    call("GET", `/v1/subagents?session=${P2}&agents=1&limit=100`),
  ]);
  check(
    "多端不同 limit 并发：HTTP 响应 agents[] 仍是截断后的 limit 形状（1/20 截断、50/100 全量 24）",
    burst[0].status === 200 &&
      burst[0].body.agents?.length === 1 &&
      burst[0].body.truncated === true &&
      burst[1].status === 200 &&
      burst[1].body.agents?.length === 20 &&
      burst[1].body.truncated === true &&
      burst[2].status === 200 &&
      burst[2].body.agents?.length === P2_COUNT &&
      burst[2].body.truncated === false &&
      burst[3].status === 200 &&
      burst[3].body.agents?.length === P2_COUNT &&
      burst[3].body.truncated === false,
    JSON.stringify(burst.map((r) => [r.status, r.body?.agents?.length, r.body?.truncated])),
  );
  // 再以小 limit=1 轮询一次（徽标/小面板会这么打），然后检查落在截断线外的子会话仍可只读读取。
  const small = await call("GET", `/v1/subagents?session=${P2}&agents=1&limit=1`);
  const firstRunId = small.body?.agents?.[0]?.runId ?? null;
  const beyondRun = p2RunIds.find((runId) => runId !== firstRunId) ?? null;
  const beyondChild = beyondRun ? p2ChildIds.get(beyondRun) : null;
  const beyondDetail = beyondChild ? await call("GET", `/v1/sessions/${beyondChild}`) : null;
  const beyondHistory = beyondChild ? await call("GET", `/v1/sessions/${beyondChild}/history`) : null;
  check(
    "小 limit(1) 请求后：截断线外的子会话 detail/history 仍 200（索引按未截断全量快照登记）",
    small.status === 200 &&
      beyondRun !== null &&
      beyondDetail?.status === 200 &&
      beyondDetail.body?.readOnly === true &&
      beyondHistory?.status === 200 &&
      beyondHistory.body?.messages?.length === 2,
    `small=${small.status} first=${firstRunId} beyond=${beyondRun} detail=${beyondDetail?.status} history=${beyondHistory?.status}`,
  );

  // status.json 缺失 ⇒ 该 run 逐条失效：旧登记删掉（无幽灵），detail/history 404。
  const missingRun = beyondRun;
  const missingChild = p2ChildIds.get(missingRun);
  fs.rmSync(path.join(RUNS, missingRun, "status.json"), { force: true });
  const afterMissing = await call("GET", `/v1/subagents?session=${P2}&agents=1`);
  const missingEntry = afterMissing.body?.agents?.find((entry) => entry.runId === missingRun);
  const missingDetail = await call("GET", `/v1/sessions/${missingChild}`);
  const missingHistory = await call("GET", `/v1/sessions/${missingChild}/history`);
  check(
    "status.json 缺失 ⇒ 该 run childSessionId=null 且旧登记失效（detail/history 404，无幽灵）",
    afterMissing.status === 200 &&
      missingEntry?.childSessionId === null &&
      missingDetail.status === 404 &&
      missingHistory.status === 404,
    `${afterMissing.status} entry=${JSON.stringify(missingEntry?.childSessionId)} detail=${missingDetail.status} history=${missingHistory.status}`,
  );

  // status.json 无效（坏 JSON）同样逐条失效。
  const invalidRun = p2RunIds.find((runId) => runId !== missingRun && runId !== firstRunId);
  const invalidChild = p2ChildIds.get(invalidRun);
  fs.writeFileSync(path.join(RUNS, invalidRun, "status.json"), "{not json at all\n");
  const afterInvalid = await call("GET", `/v1/subagents?session=${P2}&agents=1`);
  const invalidEntry = afterInvalid.body?.agents?.find((entry) => entry.runId === invalidRun);
  const invalidHistory = await call("GET", `/v1/sessions/${invalidChild}/history`);
  check(
    "status.json 无效 ⇒ 该 run childSessionId=null 且旧登记失效（history 404）",
    afterInvalid.status === 200 && invalidEntry?.childSessionId === null && invalidHistory.status === 404,
    `${afterInvalid.status} entry=${JSON.stringify(invalidEntry?.childSessionId)} history=${invalidHistory.status}`,
  );
}

// ---------- 清理 ----------
await hub.close?.();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAIL`);
process.exit(failures === 0 ? 0 : 1);
