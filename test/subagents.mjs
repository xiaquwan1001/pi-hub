#!/usr/bin/env node
/**
 * V1（子代理数量徽标）的服务端契约：`src/subagent-runs.mjs` + `GET /v1/subagents?session=`。
 *
 * 夹子全在 tmp 下（`PI_SUBAGENT_RUNS_DIR` + `PI_CODING_AGENT_SESSION_DIR` 指过去），
 * **绝不读真实 run 目录**（本机 2700+ 兄弟目录 / 71 MB status.json）。
 *
 * 口径（与 `src/subagent-runs.mjs` 头注释一致）：
 *   total  = 父会话 jsonl 里 `subagent` toolResult 提到的 runId ∪ 本会话的 `.active-runs` marker，
 *            按 `status.json.sessionId` 复核归属（相对路径按 `status.json.cwd` 拼绝对）；
 *   active = total 里仍有 marker 且**没有被判死**的（判死 = pid 已不在 / bootId 与当前内核不符）；
 *   states = 状态直方图；非终态只在线程核得上活着时报 running，否则 `unknown`（stale marker、
 *            pid 缺失、status.json 损坏、`lifecycleArtifactVersion !== 3` 全走这条降级）。
 *
 * 每条断言都带坏样本自证（`checkWithBadSample`）或显式反证，防止恒真。
 */
import fs from "node:fs";
import path from "node:path";

const REPO = path.resolve(import.meta.dirname, "..");
/**
 * 夹具根必须在本包根的 `.tmp-tests/`（已 gitignore），**不能**用 `/tmp`：
 * `/tmp` 是 pi-file-write-guard 的豁免根，把「文件没被打/没被写」类断言放那儿会假绿。
 */
const TMP_BASE = path.join(REPO, ".tmp-tests");
fs.mkdirSync(TMP_BASE, { recursive: true });
const tmp = fs.mkdtempSync(path.join(TMP_BASE, "subagents-"));
const RUNS = path.join(tmp, "runs");
const RUNS_NO_MARKERS = path.join(tmp, "runs-no-markers");
const RUNS_CROWDED = path.join(tmp, "runs-crowded");
const SESSIONS = path.join(tmp, "sessions");
const PROJECT = path.join(SESSIONS, "--tmp-proj--");
fs.mkdirSync(PROJECT, { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
// 硬约束：默认根必须被这条 env 顶掉——否则会去读本机真实 run 目录（2700+ 目录 / 71 MB）。
process.env.PI_SUBAGENT_RUNS_DIR = RUNS;
delete process.env.PI_HUB_NO_AUTH;

const BOOT_ID = (() => {
  try {
    return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
  } catch {
    return null;
  }
})();

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
/** 坏样本自证：`assertion` 在真实样本上必须绿、在 `bad` 上必须红（否则断言恒真，算失败）。 */
const checkWithBadSample = (name, assertion, good, bad, detail = "") => {
  const goodOk = assertion(good) === true;
  const badOk = assertion(bad) === false;
  check(`${name}（坏样本自证：${badOk ? "红" : "恒真 ✗"}）`, goodOk && badOk, detail);
};

const uuid = (n) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
const ID_S1 = uuid(1);
const ID_STALE = uuid(2); // 死 pid 的 running（stale marker）
const ID_OWNER = uuid(3); // 另一个会话的 run（串会话用例）
const ID_OTHER = uuid(4); // 引用别人的会话（串会话用例）
const ID_UNVERSIONED = uuid(5); // 未带 lifecycleArtifactVersion / 未来版本 / 值域外 state
const ID_NOBOOT = uuid(6); // bootId 缺失但 pid 活着

const RUN_HEALTHY = uuid(11);
const RUN_CORRUPT = uuid(12);
const RUN_NOPID = uuid(13);
const RUN_DONE1 = uuid(14);
const RUN_DONE2 = uuid(15);
const RUN_DEAD = uuid(21);
const RUN_FOREIGN = uuid(31);
const RUN_UNVERSIONED = uuid(51);
const RUN_FUTURE = uuid(52);
const RUN_BADSTATE = uuid(53);
const RUN_NOBOOT = uuid(61);

// V2 面板夹具（独立 run 根，不动 V1 主口径的期望值）
const ID_V2 = uuid(7);
const RUN_V2_HOT = uuid(71);
const RUN_V2_FAIL = uuid(72);
const RUN_V2_DONE = uuid(73);
const RUN_V2_UNK = uuid(74);

const NOW = Date.UTC(2026, 11, 10, 4, 0, 0);
const sessionFile = (id, at = NOW) =>
  path.join(PROJECT, `${new Date(at).toISOString().replace(/[:.]/g, "-")}_${id}.jsonl`);

/**
 * 写一份 run 目录。`status === null` ⇒ status.json 写成坏 JSON（模拟插件写了一半/损坏）；
 * `undefined` ⇒ 不写 status.json。`eventsBytes > 0` ⇒ 放一份假的大 `events.jsonl` 当诱饵。
 */
function writeRun(root, runId, status, { eventsBytes = 0 } = {}) {
  const dir = path.join(root, runId);
  fs.mkdirSync(dir, { recursive: true });
  if (status === null) fs.writeFileSync(path.join(dir, "status.json"), '{"lifecycleArtifactVersion":3,"runId":');
  else if (status !== undefined) fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify(status, null, 1));
  if (eventsBytes > 0) fs.writeFileSync(path.join(dir, "events.jsonl"), Buffer.alloc(eventsBytes, 0x7b));
  return dir;
}

/** `.active-runs` marker 的真格式（实测）：0 字节文件，文件名就是 runId；同目录另有 `tool-calls/` 子目录。 */
function marker(root, runId) {
  const dir = path.join(root, ".active-runs");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, runId), "");
  fs.mkdirSync(path.join(dir, "tool-calls"), { recursive: true });
}

const status = (runId, over = {}) => ({
  lifecycleArtifactVersion: 3,
  runId,
  sessionId: sessionFile(ID_S1),
  mode: "single",
  state: "running",
  pid: process.pid, // 夹具里唯一能核的活进程就是测试自己
  bootId: BOOT_ID ?? "unknown-boot",
  cwd: "/tmp/proj",
  startedAt: NOW,
  lastUpdate: NOW,
  toolCount: 3,
  turnCount: 2,
  steps: [{ agent: "worker", label: "fixture", status: "running" }],
  ...over,
});

/** 会话 jsonl：一条 header + 若干 `subagent` toolResult（正文里带 runId，与真实回执同形状）。 */
function writeSession(id, toolResultTexts) {
  const file = sessionFile(id);
  const records = [
    { type: "session", id, cwd: "/tmp/proj", timestamp: new Date(NOW).toISOString() },
    ...toolResultTexts.map((text, i) => ({
      type: "message",
      id: `t${i}`,
      timestamp: new Date(NOW + i * 1000).toISOString(),
      message: { role: "toolResult", toolCallId: `call_${i}`, toolName: "subagent", isError: false, content: [{ type: "text", text }] },
    })),
  ];
  fs.writeFileSync(file, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
  return file;
}

// ---------- 夹具 ----------
const BIG_EVENTS = 4 * 1024 * 1024; // 真机单条 events.jsonl 3.9–4.0 MB：谁读它，字节数立刻爆出来
writeRun(RUNS, RUN_HEALTHY, status(RUN_HEALTHY), { eventsBytes: BIG_EVENTS });
writeRun(RUNS, RUN_CORRUPT, null, { eventsBytes: BIG_EVENTS });
writeRun(RUNS, RUN_NOPID, status(RUN_NOPID, { pid: undefined }), { eventsBytes: BIG_EVENTS });
writeRun(RUNS, RUN_DONE1, status(RUN_DONE1, { state: "complete", pid: 1 }), { eventsBytes: BIG_EVENTS });
writeRun(RUNS, RUN_DONE2, status(RUN_DONE2, { state: "complete", pid: 1 }), { eventsBytes: BIG_EVENTS });
for (const runId of [RUN_HEALTHY, RUN_CORRUPT, RUN_NOPID]) marker(RUNS, runId);

// 死 pid 的 running（stale marker）：用 999999 这种一定不存在的 pid。
writeRun(RUNS, RUN_DEAD, status(RUN_DEAD, { sessionId: sessionFile(ID_STALE), pid: 999999 }));
marker(RUNS, RUN_DEAD);
// 另一个会话的 run（归属必须是它自己的会话，不许串到 ID_OTHER）。
writeRun(RUNS, RUN_FOREIGN, status(RUN_FOREIGN, { sessionId: sessionFile(ID_OWNER), state: "complete" }));
marker(RUNS, RUN_FOREIGN);
// 版本不认得的三类：旧形状（无字段，真实样例 b4f666f2）、未来版本、值域外的 state。
// 定稿口径：不解析版本相关字段，只信跨版本稳定的 state 值域；值域外 → unknown。
writeRun(RUNS, RUN_UNVERSIONED, status(RUN_UNVERSIONED, { sessionId: sessionFile(ID_UNVERSIONED), lifecycleArtifactVersion: undefined, state: "complete", pid: 1854431 }));
writeRun(RUNS, RUN_FUTURE, status(RUN_FUTURE, { sessionId: sessionFile(ID_UNVERSIONED), lifecycleArtifactVersion: 4, state: "running", pid: 999999 }));
marker(RUNS, RUN_FUTURE);
writeRun(RUNS, RUN_BADSTATE, status(RUN_BADSTATE, { sessionId: sessionFile(ID_UNVERSIONED), lifecycleArtifactVersion: undefined, state: "exploded" }));
writeRun(RUNS, RUN_NOBOOT, status(RUN_NOBOOT, { sessionId: sessionFile(ID_NOBOOT), bootId: undefined }));
marker(RUNS, RUN_NOBOOT);

const FILE_S1 = writeSession(ID_S1, [
  // 启动回执（`Async workflow [<runId>]`）：一个 runId
  `Run fan-out: 0/64 used, 64 remaining\nAsync workflow [${RUN_HEALTHY}]\n\nMission: ${uuid(90)} (active)`,
  // 状态清单（`- <runId> running`）：同一批 run 的另外两个
  `Status target: active runs\nActive async runs: 2\n\n- ${RUN_CORRUPT}\n running\n- ${RUN_NOPID}\n running`,
  // 收尾回执：两个 complete 的 runId
  `Async run '${RUN_DONE1}' is complete.\nAsync run '${RUN_DONE2}' is complete.`,
]);
const FILE_STALE = writeSession(ID_STALE, [`Async workflow [${RUN_DEAD}]`]);
const FILE_OWNER = writeSession(ID_OWNER, [`Async workflow [${RUN_FOREIGN}]`]);
const FILE_OTHER = writeSession(ID_OTHER, [
  // 别人的会话在状态清单里被列出来：jsonl 提到 ≠ 归属本会话
  `Status target: active runs\n- ${RUN_FOREIGN}\n complete`,
]);
const FILE_UNVERSIONED = writeSession(ID_UNVERSIONED, [
  `Async workflow [${RUN_UNVERSIONED}]\nAsync run '${RUN_FUTURE}' is running\nAsync run '${RUN_BADSTATE}' is running`,
]);
const FILE_NOBOOT = writeSession(ID_NOBOOT, [`Async workflow [${RUN_NOBOOT}]`]);

// ---------- V2 夹具：展开列表（label/agent/state/toolCount/turnCount/durationMs/failureReason） ----------
const RUNS_V2 = path.join(tmp, "runs-v2");
writeRun(
  RUNS_V2,
  RUN_V2_HOT,
  status(RUN_V2_HOT, {
    sessionId: sessionFile(ID_V2),
    state: "running",
    startedAt: NOW - 120_000,
    lastUpdate: NOW - 1_000,
    toolCount: 12,
    turnCount: 5,
    steps: [{ agent: "worker", label: "lane hot", status: "running", toolCount: 12 }],
  }),
);
marker(RUNS_V2, RUN_V2_HOT);
writeRun(
  RUNS_V2,
  RUN_V2_FAIL,
  status(RUN_V2_FAIL, {
    sessionId: sessionFile(ID_V2),
    state: "failed",
    pid: 1,
    startedAt: NOW - 60_000,
    lastUpdate: NOW - 2_000,
    toolCount: 9,
    turnCount: 4,
    failureReason: "boom\n  worker exit 2",
    steps: [{ agent: "reviewer", label: "复核 A", status: "failed", toolCount: 7 }],
  }),
);
writeRun(
  RUNS_V2,
  RUN_V2_DONE,
  status(RUN_V2_DONE, {
    sessionId: sessionFile(ID_V2),
    state: "complete",
    pid: 1,
    startedAt: NOW - 600_000,
    lastUpdate: NOW - 300_000,
    toolCount: undefined,
    turnCount: undefined,
    steps: [],
    // 真实残留：complete 的 run 也可能留着上一轮的 failureReason ⇒ 只在失败态才展示（判据的坏样本）
    failureReason: "earlier attempt failed",
  }),
);
// status.json 缺失但目录存在 + 本会话 jsonl 提到过 ⇒ unknown，各项读数为 null（不填 0）
writeRun(RUNS_V2, RUN_V2_UNK, undefined);
marker(RUNS_V2, RUN_V2_UNK);
const FILE_V2 = writeSession(ID_V2, [
  `Async workflow [${RUN_V2_HOT}]\nAsync workflow [${RUN_V2_FAIL}]`,
  `Async run '${RUN_V2_DONE}' is complete.\nAsync run '${RUN_V2_UNK}' is running`,
]);

// ---------- V3 夹具：workflow 容器去重（wrapper 是批处理壳，只计真实子 run） ----------
// 形状照真机样本（只读参考，绝不读真实目录）：wrapper = `mode:"workflow"` + 无
// lifecycleArtifactVersion/turnCount + pid 父进程；child = `mode:"single"` + v3 形状 + turnCount。
const ID_WF1 = uuid(201);
const ID_WF2 = uuid(202);
const ID_WF3 = uuid(203);
const ID_WF4 = uuid(204);
const RUN_WF1_WRAP = uuid(211);
const RUN_WF1_CHILD = uuid(212);
const RUN_WF2_WRAP = uuid(221);
const RUN_WF2_CHILD_A = uuid(222);
const RUN_WF2_CHILD_B = uuid(223);
const RUN_WF2_WRAP_B = uuid(224);
const RUN_WF3_WRAP = uuid(231);
const RUN_WF3_MISSING_CHILD = uuid(232);
const RUN_WF4_PLAIN = uuid(241);
const RUNS_WF = path.join(tmp, "runs-wf");

/** workflow 容器 status（无 version 字段、无 turnCount，与真机 wrapper 同形状）。 */
const workflowStatus = (runId, sessionId, over = {}) => ({
  runId,
  sessionId: sessionFile(sessionId),
  mode: "workflow",
  state: "complete",
  pid: 1,
  bootId: BOOT_ID ?? "unknown-boot",
  cwd: "/tmp/proj",
  startedAt: NOW - 300_000,
  lastUpdate: NOW - 10_000,
  steps: [],
  workflowChildren: { children: [] },
  ...over,
});

// 用例 1：wrapper + child 同会话（同 running 状态，两边都有 marker）
writeRun(
  RUNS_WF,
  RUN_WF1_WRAP,
  workflowStatus(RUN_WF1_WRAP, ID_WF1, {
    state: "running",
    pid: process.pid,
    steps: [
      {
        agent: "researcher",
        label: "wf-child-1",
        workflowKey: "task-1",
        parentWorkflowRunId: RUN_WF1_WRAP,
        status: "running",
        runId: RUN_WF1_CHILD,
      },
    ],
    workflowChildren: { children: [{ childId: "task-1", state: "running", runId: RUN_WF1_CHILD, agent: "researcher" }] },
  }),
);
writeRun(
  RUNS_WF,
  RUN_WF1_CHILD,
  status(RUN_WF1_CHILD, {
    sessionId: sessionFile(ID_WF1),
    state: "running",
    startedAt: NOW - 120_000,
    lastUpdate: NOW - 1_000,
    turnCount: 5,
    toolCount: 9,
    steps: [{ agent: "worker", label: "wf-child-1", status: "running", toolCount: 9 }],
  }),
);
marker(RUNS_WF, RUN_WF1_WRAP);
marker(RUNS_WF, RUN_WF1_CHILD);
const FILE_WF1 = writeSession(ID_WF1, [
  `Async workflow [${RUN_WF1_WRAP}]`,
  `Status target: active runs\n- ${RUN_WF1_CHILD}\n running`,
]);

// 用例 2：一 wrapper 两 child（jsonl 只提 wrapper）+ 第二个容器重复引用第一子 run
writeRun(
  RUNS_WF,
  RUN_WF2_WRAP,
  workflowStatus(RUN_WF2_WRAP, ID_WF2, {
    steps: [
      { agent: "worker", label: "wf2-a", runId: RUN_WF2_CHILD_A },
      { agent: "worker", label: "wf2-b", runId: RUN_WF2_CHILD_B },
    ],
    workflowChildren: { children: [{ runId: RUN_WF2_CHILD_A }, { runId: RUN_WF2_CHILD_B }] },
  }),
);
writeRun(
  RUNS_WF,
  RUN_WF2_WRAP_B,
  workflowStatus(RUN_WF2_WRAP_B, ID_WF2, {
    steps: [{ agent: "worker", label: "wf2-a", runId: RUN_WF2_CHILD_A }],
    workflowChildren: { children: [{ runId: RUN_WF2_CHILD_A }] },
  }),
);
writeRun(
  RUNS_WF,
  RUN_WF2_CHILD_A,
  status(RUN_WF2_CHILD_A, {
    sessionId: sessionFile(ID_WF2),
    state: "complete",
    startedAt: NOW - 200_000,
    lastUpdate: NOW - 50_000,
    turnCount: 11,
    toolCount: 4,
    steps: [{ agent: "worker", label: "wf2-a", status: "complete" }],
  }),
);
writeRun(
  RUNS_WF,
  RUN_WF2_CHILD_B,
  status(RUN_WF2_CHILD_B, {
    sessionId: sessionFile(ID_WF2),
    state: "complete",
    startedAt: NOW - 190_000,
    lastUpdate: NOW - 40_000,
    turnCount: 22,
    toolCount: 6,
    steps: [{ agent: "worker", label: "wf2-b", status: "complete" }],
  }),
);
const FILE_WF2 = writeSession(ID_WF2, [`Async workflow [${RUN_WF2_WRAP}]\nAsync workflow [${RUN_WF2_WRAP_B}]`]);

// 用例 3：wrapper-only（子 run 无 status.json 也无 run 目录）⇒ 保留容器 1 条降级条目
writeRun(
  RUNS_WF,
  RUN_WF3_WRAP,
  workflowStatus(RUN_WF3_WRAP, ID_WF3, {
    steps: [{ agent: "worker", label: "wf3-child", runId: RUN_WF3_MISSING_CHILD }],
    workflowChildren: { children: [{ runId: RUN_WF3_MISSING_CHILD }] },
  }),
);
const FILE_WF3 = writeSession(ID_WF3, [`Async workflow [${RUN_WF3_WRAP}]`]);

// 用例 4：普通单 run（无 wrapper）行为不变
writeRun(
  RUNS_WF,
  RUN_WF4_PLAIN,
  status(RUN_WF4_PLAIN, {
    sessionId: sessionFile(ID_WF4),
    state: "complete",
    startedAt: NOW - 80_000,
    lastUpdate: NOW - 20_000,
    turnCount: 3,
    toolCount: 2,
    steps: [{ agent: "worker", label: "plain-run", status: "complete" }],
  }),
);
const FILE_WF4 = writeSession(ID_WF4, [`Async workflow [${RUN_WF4_PLAIN}]`]);

// 「没有 .active-runs 目录」版本（插件没起活跃索引 / 没有活跃 run 时）：active=0 且不报错
fs.mkdirSync(RUNS_NO_MARKERS, { recursive: true });
for (const runId of [RUN_HEALTHY, RUN_CORRUPT, RUN_NOPID, RUN_DONE1, RUN_DONE2]) {
  fs.cpSync(path.join(RUNS, runId), path.join(RUNS_NO_MARKERS, runId), { recursive: true });
}

const { subagentSummary, subagentChildIndex, runsRoot, clearSubagentCaches } = await import("../src/subagent-runs.mjs");

// ---------- 双读对拍：基线旧核心解码参考实现 vs 新边界模块（同夹具逐字段等价） ----------
// 旧实现按 HEAD 基线（批次 A 后、批次 B 前）原样保留在这里作为参考；新实现走
// `src/plugin-boundary/subagent-runs-compat.mjs`。任何字段漂移测试立刻红。
const compat = await import("../src/plugin-boundary/subagent-runs-compat.mjs");
const LEGACY = (() => {
  const STATUS_FILE = "status.json";
  const ACTIVE_DIR = ".active-runs";
  const LIFECYCLE_VERSION = 3;
  const TERMINAL = new Set(["complete", "completed", "done", "failed", "error", "stopped", "cancelled", "canceled", "partial", "rejected"]);
  const KNOWN = new Set(["running", "complete", "failed", "partial", "paused", "stopped", "rejected"]);
  const FAILURE = new Set(["failed", "error", "rejected"]);
  const UUID_BODY = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
  const UUID_ANY = new RegExp(UUID_BODY, "gi");
  const UUID_NAME = new RegExp(`^${UUID_BODY}$`, "i");
  const FILE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const boot = { id: BOOT_ID, hasProc: fs.existsSync("/proc") };
  const statOrNull = (file) => {
    try {
      return fs.statSync(file);
    } catch {
      return null;
    }
  };
  const readStatus = (file) => {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  };
  const parentIdOf = (value) => {
    if (typeof value !== "string" || !path.isAbsolute(value) || !value.endsWith(".jsonl")) return null;
    const base = path.basename(value, ".jsonl");
    const idx = base.lastIndexOf("_");
    if (idx <= 0) return null;
    const id = base.slice(idx + 1);
    return FILE_ID_RE.test(id) ? id : null;
  };
  const sessionRunIds = (file) => {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      return [];
    }
    const ids = new Set();
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (rec?.type !== "message") continue;
      const message = rec.message;
      if (message?.role !== "toolResult" || message.toolName !== "subagent") continue;
      const body = Array.isArray(message.content)
        ? message.content.map((block) => (block?.type === "text" ? block.text : "")).join("\n")
        : String(message.content ?? "");
      for (const found of body.match(new RegExp(UUID_ANY.source, "gi")) ?? []) ids.add(found.toLowerCase());
    }
    return [...ids];
  };
  const activeMarkerRunIds = (root) => {
    const dir = path.join(root, ACTIVE_DIR);
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }
    const out = [];
    for (const name of names) {
      if (!UUID_NAME.test(name)) continue;
      const stat = statOrNull(path.join(dir, name));
      if (stat?.isFile()) out.push(name.toLowerCase());
    }
    return out;
  };
  const pidAlive = (pid, b) => {
    if (!Number.isInteger(pid) || pid <= 0) return null;
    if (b.hasProc) return fs.existsSync(`/proc/${pid}`);
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err?.code === "EPERM";
    }
  };
  const isTerminalStatus = (st) => {
    const raw = typeof st?.state === "string" ? st.state.toLowerCase() : "";
    return raw ? TERMINAL.has(raw) : false;
  };
  const isVersioned = (st) => st?.lifecycleArtifactVersion === LIFECYCLE_VERSION;
  const provablyDead = (st, b) => {
    if (!st || isTerminalStatus(st)) return false;
    if (!isVersioned(st)) return false;
    if (pidAlive(st.pid, b) === false) return true;
    if (st.bootId && b.id && st.bootId !== b.id) return true;
    return false;
  };
  const bootMatches = (st, b) => (!st.bootId || !b.id ? true : st.bootId === b.id);
  const runState = (st, b) => {
    if (!st) return "unknown";
    const raw = typeof st.state === "string" && st.state ? st.state : null;
    if (!raw) return "unknown";
    const state = raw.toLowerCase();
    if (!isVersioned(st)) return KNOWN.has(state) ? raw : "unknown";
    if (TERMINAL.has(state)) return raw;
    return pidAlive(st.pid, b) === true && bootMatches(st, b) ? raw : "unknown";
  };
  const sessionIdFromStatus = (st) => {
    const raw = st?.sessionId;
    if (typeof raw !== "string" || !raw) return null;
    if (path.isAbsolute(raw)) return parentIdOf(raw);
    const cwd = typeof st.cwd === "string" && st.cwd ? st.cwd : null;
    if (!cwd) return null;
    return parentIdOf(path.resolve(cwd, raw));
  };
  const isWorkflowContainer = (st) => st?.mode === "workflow";
  const workflowChildRunIds = (st, containerRunId) => {
    const ids = new Set();
    const collect = (value) => {
      if (typeof value !== "string") return;
      const id = value.toLowerCase();
      if (id === containerRunId || !UUID_NAME.test(id)) return;
      ids.add(id);
    };
    const children = st?.workflowChildren?.children;
    if (Array.isArray(children)) for (const child of children) collect(child?.runId);
    const steps = Array.isArray(st?.steps) ? st.steps : [];
    for (const step of steps) collect(step?.runId);
    return [...ids];
  };
  const oneLine = (value) => {
    if (typeof value !== "string") return null;
    const text = value.replace(/\s+/g, " ").trim();
    if (!text) return null;
    return text.length > 200 ? `${text.slice(0, 199)}…` : text;
  };
  const firstStep = (st) => {
    const steps = Array.isArray(st?.steps) ? st.steps : [];
    return steps.find((step) => step && typeof step === "object") ?? null;
  };
  const failureReasonOf = (st, state) => {
    if (!FAILURE.has(String(state).toLowerCase())) return null;
    const step = firstStep(st);
    const candidates = [
      st?.failureReason,
      st?.failure?.reason,
      st?.failure?.message,
      st?.error?.message,
      typeof st?.error === "string" ? st.error : null,
      step?.failureReason,
      step?.error?.message,
      typeof step?.error === "string" ? step.error : null,
    ];
    for (const candidate of candidates) {
      const text = oneLine(candidate);
      if (text) return text;
    }
    return null;
  };
  const stepSessionFileCandidates = (st) => {
    const steps = Array.isArray(st?.steps) ? st.steps : [];
    const out = [];
    for (const step of steps) if (typeof step?.sessionFile === "string" && step.sessionFile) out.push(step.sessionFile);
    return out;
  };
  const runDirExists = (root, runId) => Boolean(statOrNull(path.join(root, runId))?.isDirectory());
  const compareAgents = (a, b) => {
    if (a.alive !== b.alive) return a.alive ? -1 : 1;
    const at = a.lastActivityAt ? Date.parse(a.lastActivityAt) : Number.NEGATIVE_INFINITY;
    const bt = b.lastActivityAt ? Date.parse(b.lastActivityAt) : Number.NEGATIVE_INFINITY;
    if (at !== bt) return bt - at;
    return a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0;
  };
  const msOrNull = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);
  const summary = (sessionFile, root) => {
    const session = parentIdOf(sessionFile);
    const ancestryIds = new Set(session ? [session] : []);
    const owns = (owner) => owner === null || ancestryIds.has(owner);
    const markerIds = activeMarkerRunIds(root);
    const runs = new Map();
    const claimed = new Set();
    const queue = [];
    const claim = (runId) => {
      if (claimed.has(runId)) return;
      claimed.add(runId);
      queue.push(runId);
    };
    for (const runId of sessionRunIds(sessionFile)) claim(runId);
    const containerChildren = new Map();
    const expand = () => {
      while (queue.length > 0) {
        const runId = queue.shift();
        const st = readStatus(path.join(root, runId, STATUS_FILE));
        if (!st || !isWorkflowContainer(st)) continue;
        if (!owns(sessionIdFromStatus(st))) continue;
        const childIds = workflowChildRunIds(st, runId);
        containerChildren.set(runId, childIds);
        for (const id of childIds) claim(id);
      }
    };
    expand();
    for (const runId of markerIds) {
      if (containerChildren.has(runId)) continue;
      const st = readStatus(path.join(root, runId, STATUS_FILE));
      if (!st || !isWorkflowContainer(st)) continue;
      const owner = sessionIdFromStatus(st);
      if (owner === null || !owns(owner)) continue;
      const childIds = workflowChildRunIds(st, runId);
      containerChildren.set(runId, childIds);
      for (const id of childIds) claim(id);
    }
    expand();
    const degradedContainers = new Set();
    for (const [runId, childIds] of containerChildren) {
      if (!childIds.some((childId) => runDirExists(root, childId))) degradedContainers.add(runId);
    }
    const skipsContainer = (runId, st) => isWorkflowContainer(st) && containerChildren.has(runId) && !degradedContainers.has(runId);
    for (const runId of claimed) {
      const st = readStatus(path.join(root, runId, STATUS_FILE));
      if (st) {
        const owner = sessionIdFromStatus(st);
        if (!owns(owner)) continue;
        if (skipsContainer(runId, st)) continue;
        runs.set(runId, { status: st, marker: false, owner });
        continue;
      }
      if (runDirExists(root, runId)) runs.set(runId, { status: null, marker: false, owner: null });
    }
    for (const runId of markerIds) {
      const st = readStatus(path.join(root, runId, STATUS_FILE));
      if (st) {
        const owner = sessionIdFromStatus(st);
        if (owner === null) {
          const known = runs.get(runId);
          if (!known) continue;
          known.marker = true;
          continue;
        }
        if (!owns(owner)) continue;
        if (skipsContainer(runId, st)) continue;
        runs.set(runId, { status: st, marker: true, owner });
        continue;
      }
      const known = runs.get(runId);
      if (!known) continue;
      known.marker = true;
    }
    const states = {};
    let active = 0;
    let unversioned = 0;
    const agents = [];
    for (const [runId, { status: st, marker, owner }] of runs) {
      const state = runState(st, boot);
      states[state] = (states[state] ?? 0) + 1;
      if (st && !isVersioned(st)) unversioned += 1;
      const alive = marker && !provablyDead(st, boot);
      if (alive) active += 1;
      const ownerSessionId = typeof owner === "string" && owner ? owner : null;
      const step = firstStep(st);
      agents.push({
        runId,
        state,
        alive,
        failureReason: failureReasonOf(st, state),
        steerable: ownerSessionId !== null && ownerSessionId === session,
        ownerSessionId,
        label: oneLine(step?.label ?? st?.label ?? st?.title ?? null),
        agent: oneLine(step?.agent ?? st?.agent ?? null),
        toolCount: typeof st?.toolCount === "number" && Number.isFinite(st.toolCount) ? st.toolCount : null,
        turnCount: typeof st?.turnCount === "number" && Number.isFinite(st.turnCount) ? st.turnCount : null,
        durationMs:
          msOrNull(st?.startedAt) !== null && (msOrNull(st?.lastUpdate) ?? msOrNull(st?.lastActivityAt)) !== null
            ? Math.max(0, (msOrNull(st?.lastUpdate) ?? msOrNull(st?.lastActivityAt)) - msOrNull(st?.startedAt))
            : null,
        lastActivityAt: msOrNull(st?.lastUpdate) ?? msOrNull(st?.lastActivityAt) !== null
          ? new Date(msOrNull(st?.lastUpdate) ?? msOrNull(st?.lastActivityAt)).toISOString()
          : null,
      });
    }
    agents.sort(compareAgents);
    const sorted = {};
    for (const name of Object.keys(states).sort()) sorted[name] = states[name];
    return { session, total: runs.size, active, states: sorted, degraded: { unversioned }, agents };
  };
  return {
    boot,
    parentIdOf,
    isVersioned,
    isWorkflowContainer,
    workflowChildRunIds,
    stepSessionFileCandidates,
    sessionIdFromStatus,
    provablyDead,
    bootMatches,
    runState,
    failureReasonOf,
    summary,
  };
})();

const dualPrimitiveStatuses = [
  null,
  { lifecycleArtifactVersion: 3, state: "running", pid: process.pid, bootId: BOOT_ID ?? "x", sessionId: sessionFile(ID_S1), cwd: "/tmp/proj", steps: [{ sessionFile: "/a/b.jsonl" }] },
  { lifecycleArtifactVersion: 3, state: "running", pid: 999999, bootId: BOOT_ID ?? "x", sessionId: ".pi/sessions/2026-01-01_00000005-0000-4000-8000-000000000000.jsonl", cwd: "/tmp/proj" },
  { lifecycleArtifactVersion: 3, state: "running", pid: 999999 },
  { lifecycleArtifactVersion: 3, state: "running", pid: process.pid, bootId: "other-boot" },
  { lifecycleArtifactVersion: 3, state: "complete", pid: 1 },
  { lifecycleArtifactVersion: 4, state: "running", pid: process.pid },
  { state: "complete", sessionId: "relative.jsonl", cwd: "/tmp/proj" },
  { state: "exploded" },
  { lifecycleArtifactVersion: 3, state: "failed", failureReason: "wrap\n  text", steps: [{ error: "step-err" }] },
  { lifecycleArtifactVersion: 3, state: "complete", failureReason: "should-hide" },
  { lifecycleArtifactVersion: 3, state: "failed", failure: { reason: "f-reason", message: "f-msg" }, error: { message: "e-msg" } },
  { mode: "workflow", state: "running", steps: [{ runId: RUN_WF2_CHILD_A }, { runId: "not-a-uuid" }], workflowChildren: { children: [{ runId: RUN_WF2_CHILD_B }, { runId: RUN_WF2_CHILD_A }] } },
  { mode: "single", steps: [{ agent: "a", sessionFile: "/x/1.jsonl" }, { sessionFile: "" }, { sessionFile: "rel/2.jsonl" }] },
];
const legacyEq = (name, a, b) => check(`双读对拍：${name} 旧核心实现 === 新边界实现`, JSON.stringify(a) === JSON.stringify(b), `legacy=${JSON.stringify(a)} compat=${JSON.stringify(b)}`);
for (const [i, st] of dualPrimitiveStatuses.entries()) {
  const tag = `样本#${i}`;
  legacyEq(`${tag}.isVersioned`, LEGACY.isVersioned(st), compat.isVersioned(st));
  legacyEq(`${tag}.isWorkflowContainer`, LEGACY.isWorkflowContainer(st), compat.isWorkflowContainer(st));
  legacyEq(`${tag}.workflowChildRunIds`, LEGACY.workflowChildRunIds(st, "container"), compat.workflowChildRunIds(st, "container"));
  legacyEq(`${tag}.stepSessionFileCandidates`, LEGACY.stepSessionFileCandidates(st), compat.stepSessionFileCandidates(st));
  legacyEq(`${tag}.sessionIdFromStatus`, LEGACY.sessionIdFromStatus(st), compat.sessionIdFromStatus(st, LEGACY.parentIdOf));
  legacyEq(`${tag}.provablyDead`, LEGACY.provablyDead(st, LEGACY.boot), compat.provablyDead(st, compat.currentBoot()));
  if (st) legacyEq(`${tag}.bootMatches`, LEGACY.bootMatches(st, LEGACY.boot), compat.bootMatches(st, compat.currentBoot()));
  legacyEq(`${tag}.runState`, LEGACY.runState(st, LEGACY.boot), compat.runState(st, compat.currentBoot()));
  const stateForFailure = compat.runState(st, compat.currentBoot());
  legacyEq(`${tag}.failureReasonOf`, LEGACY.failureReasonOf(st, stateForFailure), compat.failureReasonOf(st, stateForFailure));
}

/** 汇总对拍：旧核心摘要 vs 新核心（经边界解码）逐字段等价。 */
const dualSummaryCases = [
  ["S1", FILE_S1, RUNS],
  ["STALE", FILE_STALE, RUNS],
  ["UNVERSIONED", FILE_UNVERSIONED, RUNS],
  ["NOBOOT", FILE_NOBOOT, RUNS],
  ["OTHER", FILE_OTHER, RUNS],
  ["S1_NO_MARKERS", FILE_S1, RUNS_NO_MARKERS],
  ["V2", FILE_V2, RUNS_V2],
  ["WF1", FILE_WF1, RUNS_WF],
  ["WF2", FILE_WF2, RUNS_WF],
  ["WF3", FILE_WF3, RUNS_WF],
  ["WF4", FILE_WF4, RUNS_WF],
];
const dualShape = (summary) => ({
  session: summary.session,
  total: summary.total,
  active: summary.active,
  states: summary.states,
  degraded: summary.degraded,
  agents: summary.agents.map((entry) => ({
    runId: entry.runId,
    state: entry.state,
    alive: entry.alive,
    failureReason: entry.failureReason,
    steerable: entry.steerable,
    ownerSessionId: entry.ownerSessionId,
  })),
});
for (const [name, file, root] of dualSummaryCases) {
  const current = subagentSummary(file, { root, force: true, agents: true });
  const legacy = LEGACY.summary(file, root);
  check(
    `双读对拍：${name} runId 集合/state/alive/failureReason/steerable/容器展开/degraded 逐字段等价`,
    JSON.stringify(dualShape(current)) === JSON.stringify(dualShape(legacy)),
    `new=${JSON.stringify(dualShape(current))} legacy=${JSON.stringify(dualShape(legacy))}`,
  );
}

// S1：用 986df32 上核对过的同一组完整输出锁定读侧兼容性（只剔除实时生成的 scannedAt）。
{
  const root = path.join(tmp, "runs-compat");
  const session = uuid(301);
  const file = writeSession(session, []);
  const childRoot = file.replace(/\.jsonl$/, "");
  const wrapper = uuid("abc1");
  const wrapped = uuid(312);
  const old = uuid(313);
  const corrupt = uuid(314);
  const bait = uuid(315); // 有同归属的真实目录，但只出现在非目标回执/非文本块里
  const receipt = (content, over = {}) => ({ type: "message", message: { role: "toolResult", toolName: "subagent", content, ...over } });
  const records = [
    receipt(bait, { toolName: "other" }), receipt(bait, { role: "user" }), { ...receipt(bait), type: "custom" },
    receipt(null), receipt({ text: bait }), receipt(`Async workflow [${wrapper.toUpperCase()}]\nMission: ${uuid(399)}`),
    receipt([null, { type: "image", text: bait }, { type: "text", text: `${old} ${old}` }, { type: "text", text: corrupt }]),
  ];
  fs.appendFileSync(file, `\n{broken\n${records.map((r) => JSON.stringify(r)).join("\n")}\n{"partial":"${bait}`);
  writeRun(root, bait, status(bait, { sessionId: file }));
  writeRun(root, wrapper, workflowStatus(wrapper, session, { steps: [{ runId: wrapped }] }));
  writeRun(root, corrupt, null);
  marker(root, corrupt);

  const child = (dir, id) => {
    const childFile = path.join(dir, "session.jsonl");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(childFile, JSON.stringify({ type: "session", id, cwd: PROJECT, name: "child\n name" }));
    return { childSessionId: id, file: childFile, cwd: PROJECT, name: "child name" };
  };
  const outside = child(`${childRoot}-outside`, uuid(320)); // 相似前缀、真实头行，不能接纳
  const first = child(path.join(childRoot, wrapped), uuid(321));
  const second = child(path.join(childRoot, old), uuid(322));
  const startedAt = new Date(NOW).toISOString();
  const lastActivityAt = new Date(NOW + 1234).toISOString();
  writeRun(root, wrapped, status(wrapped, {
    sessionId: path.relative(childRoot, file), cwd: childRoot, state: "failed", label: "ignored", agent: "ignored",
    startedAt, lastUpdate: "bad", lastActivityAt, toolCount: undefined, turnCount: " 0 ",
    steps: [
      null, "bad",
      { label: " step\n A ", agent: " worker ", toolCount: " 007 ", error: " step\n failed ", sessionFile: path.relative(childRoot, outside.file) },
      { label: "ignored", sessionFile: path.relative(childRoot, first.file) },
    ],
  }));
  writeRun(root, old, status(old, {
    lifecycleArtifactVersion: 2, sessionId: file, cwd: "relative", state: "complete", title: " old\n title ", agent: "reader",
    lastUpdate: 0, lastActivityAt, toolCount: "bad", turnCount: undefined,
    steps: [{ toolCount: 6, turnCount: 8, sessionFile: path.relative(path.join(root, old), second.file) }],
  }));

  const summary = { session, total: 3, active: 1, states: { complete: 1, failed: 1, unknown: 1 }, degraded: { unversioned: 1 } };
  const agents = [
    {
      runId: corrupt, stepCount: 0, label: null, agent: null, state: "unknown", toolCount: null, turnCount: null,
      durationMs: null, startedAt: null, lastActivityAt: null, failureReason: null, alive: true,
      steerable: false, ownerSessionId: null, childSessionId: null,
    },
    {
      runId: wrapped, stepCount: 4, label: "step A", agent: "worker", state: "failed", toolCount: 7, turnCount: 0,
      durationMs: 1234, startedAt, lastActivityAt, failureReason: "step failed", alive: false,
      steerable: true, ownerSessionId: session, childSessionId: first.childSessionId,
    },
    {
      runId: old, stepCount: 1, label: "old title", agent: "reader", state: "complete", toolCount: null, turnCount: null,
      durationMs: 0, startedAt, lastActivityAt: new Date(0).toISOString(), failureReason: null, alive: false,
      steerable: true, ownerSessionId: session, childSessionId: second.childSessionId,
    },
  ];
  legacyEq("S1 回执过滤、容器展开、坏/旧版本摘要", summary, subagentSummary(file, { root }));
  const { scannedAt, ...panel } = subagentSummary(file, { root, agents: true });
  legacyEq("S1 面板全部字段与排序", { ...summary, agents, truncated: false, source: "index" }, panel);
  check("S1 scannedAt 仍为 ISO 时间", Number.isFinite(Date.parse(scannedAt)) && new Date(scannedAt).toISOString() === scannedAt);
  const small = subagentSummary(file, { root, agents: true, limit: 1 });
  check("S1 limit=1 只返回无子会话的首条", small.truncated && small.agents.length === 1 && small.agents[0].runId === corrupt);
  legacyEq("S1 截断后完整子会话索引（绝对 cwd / 状态目录兜底 / 相对越界拒绝）", [
    { runId: corrupt, resolved: null }, { runId: wrapped, resolved: first }, { runId: old, resolved: second },
  ], subagentChildIndex(file, { root }));
}

clearSubagentCaches(); // 双读对拍暖过缓存：恢复冷态，后面的 fs 计数断言才可比

// ---------- fs 访问计数：证明「不读 events.jsonl」「不 listdir 根」 ----------
const real = {
  readFileSync: fs.readFileSync,
  statSync: fs.statSync,
  readdirSync: fs.readdirSync,
  existsSync: fs.existsSync,
};
const counters = { reads: [], stats: [], listdirs: [], bytes: 0 };
const track = () => {
  fs.readFileSync = function trackedRead(file, ...rest) {
    counters.reads.push(String(file));
    const out = real.readFileSync.call(fs, file, ...rest);
    counters.bytes += Buffer.byteLength(out);
    return out;
  };
  fs.statSync = function trackedStat(...args) {
    counters.stats.push(String(args[0]));
    return real.statSync.apply(fs, args);
  };
  fs.readdirSync = function trackedReaddir(...args) {
    counters.listdirs.push(String(args[0]));
    return real.readdirSync.apply(fs, args);
  };
  fs.existsSync = function trackedExists(...args) {
    counters.stats.push(String(args[0]));
    return real.existsSync.apply(fs, args);
  };
};
const untrack = () => Object.assign(fs, real);
const resetCounters = () => {
  counters.reads = [];
  counters.stats = [];
  counters.listdirs = [];
  counters.bytes = 0;
};

/** 一次「冷」读：绕开 1 s 快照缓存。 */
const summarize = (file, root = RUNS) => subagentSummary(file, { root, force: true });

// ---------- 1. 主口径：active=3 / total=5 ----------
track();
resetCounters();
const s1 = summarize(FILE_S1);
const s1Bytes = counters.bytes;
const s1Reads = counters.reads.filter((p) => p.startsWith(RUNS) || p.startsWith(PROJECT));
/** 只留 run 根里的读（对比「兄弟目录数不涨」时不算会话 jsonl）。 */
const s1RunReads = s1Reads.filter((p) => p.startsWith(RUNS)).map((p) => p.replace(RUNS, "<root>"));
const s1Stats = [...counters.stats];
const s1Listdirs = [...counters.listdirs];
untrack();

check(
  "夹子主口径 total=5 active=3 states={running:1,complete:2,unknown:2}（全是 v3 形状 ⇒ degraded.unversioned=0）",
  s1.total === 5 && s1.active === 3 && JSON.stringify(s1.states) === JSON.stringify({ complete: 2, running: 1, unknown: 2 }) && s1.degraded.unversioned === 0,
  JSON.stringify(s1),
);
check("session 字段 = 文件名里的 hub 会话 id", s1.session === ID_S1, String(s1.session));
check(
  "`.active-runs` 里的 `tool-calls/` 子目录不算 marker（active 仍是 3）",
  s1.active === 3,
  `listdirs=${JSON.stringify(s1Listdirs)}`,
);
checkWithBadSample(
  "映射断言不是恒真：把 active 改成 4 就红",
  (v) => v.active === 3,
  s1,
  { ...s1, active: 4 },
);

// ---------- 2. 不读 events.jsonl（4 MB × 5 份诱饵） ----------
const eventsHit = [...s1Reads, ...s1Stats].filter((p) => p.endsWith("events.jsonl"));
check("不读 events.jsonl：read/stat 里 0 条命中", eventsHit.length === 0, eventsHit.join(","));
check(
  `不读 events.jsonl：整次冷读的字节数远小于 5×4 MB（实测 ${s1Bytes} B）`,
  s1Bytes < 1024 * 1024,
  `bytes=${s1Bytes} reads=${s1Reads.length}`,
);

// ---------- 3. 不 listdir run 根 ----------
check(
  "不 listdir run 根：readdir 只出现 .active-runs",
  s1Listdirs.length > 0 && s1Listdirs.every((p) => path.basename(p) === ".active-runs"),
  JSON.stringify(s1Listdirs),
);
// 根目录放 500 个空目录（真机 2700+）：读文件数与耗时都不许涨
fs.mkdirSync(RUNS_CROWDED, { recursive: true });
for (const runId of fs.readdirSync(RUNS)) {
  if (runId === ".active-runs") continue;
  fs.cpSync(path.join(RUNS, runId), path.join(RUNS_CROWDED, runId), { recursive: true });
}
fs.cpSync(path.join(RUNS, ".active-runs"), path.join(RUNS_CROWDED, ".active-runs"), { recursive: true });
for (let i = 0; i < 500; i++) fs.mkdirSync(path.join(RUNS_CROWDED, uuid(1000 + i)), { recursive: true });

track();
resetCounters();
const t0 = process.hrtime.bigint();
const crowded = summarize(FILE_S1, RUNS_CROWDED);
const crowdedMs = Number(process.hrtime.bigint() - t0) / 1e6;
const crowdedReads = counters.reads.filter((p) => p.startsWith(RUNS_CROWDED)).map((p) => p.replace(RUNS_CROWDED, "<root>"));
const crowdedListdirs = [...counters.listdirs];
untrack();

check(
  "runs 根多 500 个空目录：读的文件集合一模一样（不随兄弟目录数增长）",
  crowdedReads.join(",") === s1RunReads.join(",") && crowded.total === s1.total,
  `${s1RunReads.length} vs ${crowdedReads.length} 次; ${crowdedMs.toFixed(1)} ms`,
);
check(
  "runs 根多 500 个空目录：仍然不 listdir 根",
  crowdedListdirs.every((p) => path.basename(p) === ".active-runs"),
  JSON.stringify(crowdedListdirs),
);

// ---------- 4. .active-runs 缺失 ⇒ active=0 不报错 ----------
const noMarkers = summarize(FILE_S1, RUNS_NO_MARKERS);
check(
  "没有 .active-runs 目录 ⇒ active=0，total 仍按 jsonl 算（5），不抛错",
  noMarkers.active === 0 && noMarkers.total === 5,
  JSON.stringify(noMarkers),
);

// ---------- 5. 判死：pid / bootId / lifecycleArtifactVersion 的降级链 ----------
const stale = summarize(FILE_STALE);
check(
  "死 pid 的 running（marker 还在）⇒ active=0、state 降级 unknown、不从 total 除名",
  stale.total === 1 && stale.active === 0 && stale.states.unknown === 1,
  JSON.stringify(stale),
);
checkWithBadSample(
  "stale 断言不是恒真：报成 running 就红",
  (v) => v.states.unknown === 1,
  stale,
  { ...stale, states: { running: 1 } },
);
// 版本不认得的三类（定稿口径）：state 命中跨版本值域 ⇒ 用来计数 + degraded.unversioned++；
// 值域外 ⇒ unknown；全程不解析 pid/bootId（所以未来版本里的活 pid 用法不影响判定）。
const unversioned = summarize(FILE_UNVERSIONED);
check(
  "未带版本 / 未来版本：state 在值域内就计数（complete + running），全部记入 degraded.unversioned=3",
  unversioned.total === 3 &&
    unversioned.states.complete === 1 &&
    unversioned.states.running === 1 &&
    unversioned.degraded.unversioned === 3,
  JSON.stringify(unversioned),
);
check(
  "未带版本且 state 不在值域（`exploded`）⇒ unknown（不拿未来 schema 的风险换数字）",
  unversioned.states.unknown === 1,
  JSON.stringify(unversioned.states),
);
checkWithBadSample(
  "值域门禁不是恒真：非法 state 被当成 complete 就红",
  (v) => v.states.unknown === 1,
  unversioned,
  { ...unversioned, states: { complete: 2, running: 1 } },
);
check(
  "未带版本的 ^running 不参与判活：marker 在 ⇒ active=1（不从 total 除名、也不谎报死）",
  unversioned.active === 1,
  JSON.stringify(unversioned),
);
const noBoot = summarize(FILE_NOBOOT);
check(
  "bootId 缺失而 pid 活着 ⇒ 仍报 running（不许因私有字段缺失就降级）",
  noBoot.total === 1 && noBoot.active === 1 && noBoot.states.running === 1,
  JSON.stringify(noBoot),
);
const noPidOnly = { ...s1 };
check(
  "pid 缺失的 running（夹具 RUN_NOPID）被计入 unknown 而不是 running",
  noPidOnly.states.running === 1 && noPidOnly.states.unknown === 2 && noPidOnly.total === 5,
  JSON.stringify(noPidOnly),
);

// ---------- 6. 归属：不按 sessionId 过滤就会串会话 ----------
const other = summarize(FILE_OTHER);
check(
  "串会话：别的会话的 run 只是在 jsonl 里被列出来 ⇒ total=0 / active=0",
  other.total === 0 && other.active === 0,
  JSON.stringify(other),
);
checkWithBadSample(
  "串会话断言不是恒真：把 total 改成 1 就红",
  (v) => v.total === 0,
  other,
  { ...other, total: 1 },
);

// ---------- 7. 同 session 1 s 内复用同一快照；轮询只走 .active-runs ----------
check(
  "冷读的 fs 次数是有限常量：1 份会话 jsonl + 每份 status.json 一次（共 10 次；boot_id 不计入）",
  s1Reads.length === 10 && s1RunReads.length === 9,
  `reads=${s1Reads.length} 其中 run 目录 ${s1RunReads.length} 次, stats=${s1Stats.length}`,
);

// ---------- 7. 缓存层：1 s 内容复用同一快照；轮询只 listdir .active-runs ----------
track();
const mark7 = { reads: counters.reads.length, stats: counters.stats.length, listdirs: counters.listdirs.length };
const rebuilt = subagentSummary(FILE_S1, { force: true }); // 缓存已热：重建快照只 stat，不重读文件
const rebuildDelta = {
  reads: counters.reads.length - mark7.reads,
  listdirs: counters.listdirs.slice(mark7.listdirs),
};
const beforeSecond = { reads: counters.reads.length, stats: counters.stats.length, listdirs: counters.listdirs.length };
const second = subagentSummary(FILE_S1); // 1 s 内：直接吃快照
const secondDelta = {
  reads: counters.reads.length - beforeSecond.reads,
  stats: counters.stats.length - beforeSecond.stats,
  listdirs: counters.listdirs.length - beforeSecond.listdirs,
};
untrack();
check(
  "重算快照不重读文件（mtime 缓存），且只 listdir .active-runs",
  rebuildDelta.reads === 0 && rebuildDelta.listdirs.length === 1 && rebuildDelta.listdirs[0].endsWith(".active-runs") && rebuilt.total === 5,
  `reads=${rebuildDelta.reads} listdirs=${JSON.stringify(rebuildDelta.listdirs)}`,
);
check(
  "1 s 内第二次调用零 fs 访问（复用同一快照）",
  rebuilt.total === second.total && secondDelta.reads === 0 && secondDelta.stats === 0 && secondDelta.listdirs === 0,
  JSON.stringify(secondDelta),
);
track();
resetCounters();
await new Promise((r) => setTimeout(r, 1050));
subagentSummary(FILE_S1);
const cooledReads = counters.reads.length;
const cooledListdirs = [...counters.listdirs];
untrack();
check(
  "TTL 过后重算，但轮询路径只重 listdir .active-runs（jsonl 与 status.json 被 mtime 缓存住）",
  cooledListdirs.length === 1 && cooledListdirs[0].endsWith(".active-runs") && cooledReads === 0,
  `reads=${cooledReads} listdirs=${JSON.stringify(cooledListdirs)}`,
);

// ---------- 6c. V2：agents[] 展开列表 ----------
const v2 = summarize(FILE_V2, RUNS_V2);
check(
  "V2 夹具主口径：total=4 active=2（HOT + 无 status.json 的 UNK），不给 agents 时不带 agents 字段",
  v2.total === 4 && v2.active === 2 && v2.agents === undefined,
  JSON.stringify(v2),
);
track();
resetCounters();
const v2Agents = subagentSummary(FILE_V2, { root: RUNS_V2, force: true, agents: true });
const v2ScannedBytes = counters.bytes;
const v2EventsHit = [...counters.reads, ...counters.stats].filter((p) => p.endsWith("events.jsonl"));
const v2RootListdirs = counters.listdirs.filter((p) => p === RUNS_V2);
untrack();
check(
  "agents=1 不额外读盘：不碰 events.jsonl、不 listdir run 根",
  v2EventsHit.length === 0 && v2RootListdirs.length === 0,
  `bytes=${v2ScannedBytes} events=${v2EventsHit.length} root=${v2RootListdirs.length}`,
);
check(
  "agents[] 长度 = total，含全部约定字段（只增字段，不认识的多给无妨）",
  Array.isArray(v2Agents.agents) &&
    v2Agents.agents.length === 4 &&
    v2Agents.agents.every(
      (entry) =>
        typeof entry.runId === "string" &&
        ["runId", "label", "agent", "state", "toolCount", "turnCount", "durationMs", "startedAt", "lastActivityAt", "failureReason"].every((k) => k in entry),
    ),
  JSON.stringify(v2Agents.agents.map((a) => a.runId)),
);
const byRun = Object.fromEntries(v2Agents.agents.map((entry) => [entry.runId, entry]));
check(
  "steerable/ownerSessionId（只增字段）：直接拥有的 run steerable=true、owner=当前会话；无 status.json 的 run 不可确认 ⇒ false/null",
  byRun[RUN_V2_HOT].steerable === true &&
    byRun[RUN_V2_HOT].ownerSessionId === ID_V2 &&
    byRun[RUN_V2_UNK].steerable === false &&
    byRun[RUN_V2_UNK].ownerSessionId === null,
  JSON.stringify({
    hot: [byRun[RUN_V2_HOT].steerable, byRun[RUN_V2_HOT].ownerSessionId],
    unk: [byRun[RUN_V2_UNK].steerable, byRun[RUN_V2_UNK].ownerSessionId],
  }),
);
check(
  "entry 字段逐项对得上 status.json：label/agent/toolCount/turnCount/durationMs",
  byRun[RUN_V2_HOT].label === "lane hot" &&
    byRun[RUN_V2_HOT].agent === "worker" &&
    byRun[RUN_V2_HOT].toolCount === 12 &&
    byRun[RUN_V2_HOT].turnCount === 5 &&
    byRun[RUN_V2_HOT].durationMs === 119_000 &&
    byRun[RUN_V2_HOT].state === "running" &&
    byRun[RUN_V2_HOT].failureReason === null,
  JSON.stringify(byRun[RUN_V2_HOT]),
);
check(
  "failed 的 failureReason 压成一行（换行/多余空白不留）；complete 即使带 failureReason 残留也一律 null",
  byRun[RUN_V2_FAIL].failureReason === "boom worker exit 2" &&
    byRun[RUN_V2_FAIL].state === "failed" &&
    byRun[RUN_V2_FAIL].label === "复核 A" &&
    byRun[RUN_V2_DONE].failureReason === null,
  JSON.stringify({ fail: byRun[RUN_V2_FAIL].failureReason, done: byRun[RUN_V2_DONE].failureReason }),
);
checkWithBadSample(
  "失败原因不是恒有：把完整 run 的 failureReason 改成有值就红",
  (v) => v.failureReason === null,
  byRun[RUN_V2_DONE],
  { ...byRun[RUN_V2_DONE], failureReason: "boom" },
);
check(
  "缺字段不填 0：complete 的 toolCount/turnCount=null，无 status.json 的 UNK 全 null 且 state=unknown",
  byRun[RUN_V2_DONE].toolCount === null &&
    byRun[RUN_V2_DONE].turnCount === null &&
    byRun[RUN_V2_DONE].label === null &&
    byRun[RUN_V2_DONE].agent === null &&
    byRun[RUN_V2_UNK].state === "unknown" &&
    byRun[RUN_V2_UNK].toolCount === null &&
    byRun[RUN_V2_UNK].durationMs === null,
  JSON.stringify({ done: byRun[RUN_V2_DONE], unk: byRun[RUN_V2_UNK] }),
);
check(
  "排序：活着的在前；同组按最近活动降序（HOT → UNK → FAIL → DONE）",
  JSON.stringify(v2Agents.agents.map((entry) => entry.runId)) === JSON.stringify([RUN_V2_HOT, RUN_V2_UNK, RUN_V2_FAIL, RUN_V2_DONE]),
  JSON.stringify(v2Agents.agents.map((entry) => entry.runId)),
);
checkWithBadSample(
  "排序断言不是恒真：把末尾两条换位就红",
  (v) => v.at(-1).runId === RUN_V2_DONE,
  v2Agents.agents,
  [v2Agents.agents[0], v2Agents.agents[1], v2Agents.agents[3], v2Agents.agents[2]],
);
const v2Limited = subagentSummary(FILE_V2, { root: RUNS_V2, force: true, agents: true, limit: 2 });
check(
  "limit 只切返回数组：2 条 + truncated=true，快照仍是完整 4 条",
  v2Limited.agents.length === 2 && v2Limited.truncated === true,
  JSON.stringify({ n: v2Limited.agents.length, truncated: v2Limited.truncated }),
);
checkWithBadSample(
  "truncated 不是恒真：全量返回时必须 false",
  (v) => v.truncated === false,
  subagentSummary(FILE_V2, { root: RUNS_V2, force: true, agents: true, limit: 10 }),
  v2Limited,
);
check(
  "agents=1 才带 source/scannedAt；不带 agents 的响应保持 V1 形状（只增字段）",
  v2Agents.source === "index" && typeof v2Agents.scannedAt === "string" && v2.source === undefined && v2.scannedAt === undefined,
  JSON.stringify({ source: v2Agents.source, scannedAt: v2Agents.scannedAt }),
);
check(
  "同一快照派生不同 limit：不再重建（缓存里是完整列表）",
  subagentSummary(FILE_V2, { root: RUNS_V2, agents: true, limit: 4 }).agents.length === 4,
  "紧随 force 后的 1 s 内调用",
);

// ---------- 6d. V3：workflow 容器去重（wrapper 不计，真实子 run 只算一次） ----------
const wf1 = subagentSummary(FILE_WF1, { root: RUNS_WF, force: true, agents: true });
check(
  "V3 用例1 wrapper+child 同会话：只计 child 一条（total=1 active=1 agents=1），label/turnCount/toolCount 取 child，不双计 active",
  wf1.total === 1 &&
    wf1.active === 1 &&
    wf1.agents.length === 1 &&
    wf1.agents[0].runId === RUN_WF1_CHILD &&
    wf1.agents[0].label === "wf-child-1" &&
    wf1.agents[0].turnCount === 5 &&
    wf1.agents[0].toolCount === 9 &&
    wf1.states.running === 1 &&
    wf1.degraded.unversioned === 0,
  JSON.stringify(wf1),
);
checkWithBadSample(
  "V3 用例1 断言不是恒真：把容器也计成 agent（total=2/active=2）就红",
  (v) => v.total === 1 && v.active === 1 && v.agents.length === 1 && v.agents[0].runId === RUN_WF1_CHILD,
  wf1,
  {
    ...wf1,
    total: 2,
    active: 2,
    agents: [...wf1.agents, { ...wf1.agents[0], runId: RUN_WF1_WRAP, turnCount: null }],
  },
);

const wf2 = subagentSummary(FILE_WF2, { root: RUNS_WF, force: true, agents: true });
const wf2Ids = wf2.agents.map((entry) => entry.runId).sort();
const wf2ByRun = Object.fromEntries(wf2.agents.map((entry) => [entry.runId, entry]));
check(
  "V3 用例2 一 wrapper 两 child：两条各计 1，容器不计；同一子 run 被两容器引用也只算一次",
  wf2.total === 2 &&
    wf2.active === 0 &&
    wf2.agents.length === 2 &&
    JSON.stringify(wf2Ids) === JSON.stringify([RUN_WF2_CHILD_A, RUN_WF2_CHILD_B].sort()) &&
    wf2.states.complete === 2 &&
    wf2.degraded.unversioned === 0 &&
    wf2ByRun[RUN_WF2_CHILD_A].label === "wf2-a" &&
    wf2ByRun[RUN_WF2_CHILD_A].turnCount === 11 &&
    wf2ByRun[RUN_WF2_CHILD_B].label === "wf2-b" &&
    wf2ByRun[RUN_WF2_CHILD_B].turnCount === 22,
  JSON.stringify(wf2),
);

const wf3 = subagentSummary(FILE_WF3, { root: RUNS_WF, force: true, agents: true });
check(
  "V3 用例3 wrapper-only（子 run 无 status.json 也无 run 目录）：保留容器 1 条降级条目，不猜",
  wf3.total === 1 &&
    wf3.agents.length === 1 &&
    wf3.agents[0].runId === RUN_WF3_WRAP &&
    wf3.states.complete === 1 &&
    wf3.degraded.unversioned === 1,
  JSON.stringify(wf3),
);

const wf4 = subagentSummary(FILE_WF4, { root: RUNS_WF, force: true, agents: true });
check(
  "V3 用例4 普通单 run（无 wrapper）行为不变：1 条、turnCount/label 原样",
  wf4.total === 1 &&
    wf4.active === 0 &&
    wf4.agents.length === 1 &&
    wf4.agents[0].runId === RUN_WF4_PLAIN &&
    wf4.agents[0].label === "plain-run" &&
    wf4.agents[0].turnCount === 3 &&
    wf4.degraded.unversioned === 0,
  JSON.stringify(wf4),
);

// ---------- 8. HTTP 路由 ----------
const { createHubServer } = await import("../src/server.mjs");
const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };

const getSubagents = async (query) => {
  const res = await fetch(`${base}/v1/subagents${query}`, { headers: auth });
  return { status: res.status, body: await res.json() };
};

const routeOk = await getSubagents(`?session=${ID_S1}`);check(
  "GET /v1/subagents?session=<id> → 200 {session,total,active,states,degraded}",
  routeOk.status === 200 &&
    routeOk.body.session === ID_S1 &&
    routeOk.body.total === 5 &&
    routeOk.body.active === 3 &&
    JSON.stringify(routeOk.body.states) === JSON.stringify({ complete: 2, running: 1, unknown: 2 }) &&
    routeOk.body.degraded?.unversioned === 0,
  `${routeOk.status} ${JSON.stringify(routeOk.body)}`,
);
const routeNoParam = await getSubagents("");
check("缺 session 参数 → 400 invalid_session", routeNoParam.status === 400 && routeNoParam.body?.error?.code === "invalid_session", JSON.stringify(routeNoParam.body));
const routeUnknown = await getSubagents(`?session=${uuid(999)}`);
check(
  "未知会话 → 404 unknown_session（与其它 /v1 参数风格一致）",
  routeUnknown.status === 404 && routeUnknown.body?.error?.code === "unknown_session",
  JSON.stringify(routeUnknown.body),
);
const routeNoAuth = await fetch(`${base}/v1/subagents?session=${ID_S1}`);
check("无鉴权 → 401（与其它 /v1/* 同一入口）", routeNoAuth.status === 401, String(routeNoAuth.status));

// V2 路由参数：agents=1&limit=；非法 limit 400；不带 agents 时形状与 V1 一致
/** 路由层按 `PI_SUBAGENT_RUNS_DIR` 现读 run 根：V2 夹具在独立根里，切一下再切回来。 */
const withRunsRoot = async (root, fn) => {
  const prev = process.env.PI_SUBAGENT_RUNS_DIR;
  process.env.PI_SUBAGENT_RUNS_DIR = root;
  try {
    return await fn();
  } finally {
    process.env.PI_SUBAGENT_RUNS_DIR = prev;
  }
};
const routeAgents = await withRunsRoot(RUNS_V2, () => getSubagents(`?session=${ID_V2}&agents=1&limit=2`));
check(
  "GET ?agents=1&limit=2 → 200，agents 2 条 + truncated=true + source=index",
  routeAgents.status === 200 &&
    routeAgents.body.agents?.length === 2 &&
    routeAgents.body.truncated === true &&
    routeAgents.body.source === "index" &&
    routeAgents.body.total === 4,
  `${routeAgents.status} ${JSON.stringify(routeAgents.body).slice(0, 200)}`,
);
const routeAgentsDefault = await withRunsRoot(RUNS_V2, () => getSubagents(`?session=${ID_V2}&agents=1`));
check(
  "limit 缺省 20：4 条 run 全返回、truncated=false",
  routeAgentsDefault.body.agents?.length === 4 && routeAgentsDefault.body.truncated === false,
  JSON.stringify({ n: routeAgentsDefault.body.agents?.length, truncated: routeAgentsDefault.body.truncated }),
);
const routeBadLimit = await withRunsRoot(RUNS_V2, () => getSubagents(`?session=${ID_V2}&agents=1&limit=0`));
check(
  "limit=0 → 400 invalid_limit（缺省/上限之外一律拒绝）",
  routeBadLimit.status === 400 && routeBadLimit.body?.error?.code === "invalid_limit",
  JSON.stringify(routeBadLimit.body),
);
const routeHugeLimit = await withRunsRoot(RUNS_V2, () => getSubagents(`?session=${ID_V2}&agents=1&limit=101`));
check(
  "limit=101 → 400 invalid_limit（上限 100）",
  routeHugeLimit.status === 400 && routeHugeLimit.body?.error?.code === "invalid_limit",
  JSON.stringify(routeHugeLimit.body),
);
const routeAgentsOff = await withRunsRoot(RUNS_V2, () => getSubagents(`?session=${ID_V2}&agents=0`));
check(
  "agents=0 ⇒ 走 V1 形状（无 agents/source/scannedAt 字段）",
  routeAgentsOff.status === 200 && routeAgentsOff.body.agents === undefined && routeAgentsOff.body.source === undefined,
  JSON.stringify(routeAgentsOff.body).slice(0, 160),
);

// ---------- 9. /v1/sessions/:id/stats 响应与耗时不变 ----------
const statsOnce = async () => {
  const t = process.hrtime.bigint();
  const res = await fetch(`${base}/v1/sessions/${ID_S1}/stats`, { headers: auth });
  const body = await res.json();
  return { status: res.status, body, ms: Number(process.hrtime.bigint() - t) / 1e6 };
};
// 缓存暖机（分派 r6 §4.1）：`/stats` 的 live 分支走 `readHistory()`，它按 `(file,mtime,size)` 缓存。
// 不暖机时 A 次与 B 次谁 MISS 完全是「谁先读」的时序彩票（旧断言就因此变成既有红：`1 vs 0`）。
// 先打一次把缓存填上 ⇒ A/B 两次都在 HIT 态，断言才真的在测「中间那次 `/v1/subagents` 有没有把 stats 弄脏」。
await statsOnce();
track();
resetCounters();
const statsA = await statsOnce();
const statsReadsA = counters.reads.length;
const statsRunHits = [...counters.reads, ...counters.stats, ...counters.listdirs].filter((p) => p.startsWith(RUNS));
untrack();
// 阳性对照（防真空：这一窗口必须真的在计量）——`/v1/subagents` 自己得读点东西（会话文件/run 目录）。
track();
resetCounters();
await getSubagents(`?session=${ID_S1}`);
const subagentWindow = {
  reads: counters.reads.length,
  stats: counters.stats.length,
  listdirs: counters.listdirs.length,
};
untrack();
track();
resetCounters();
const statsB = await statsOnce();
untrack();
check(
  "stats 响应体与调用 /v1/subagents 前后一字不差（只增不改）",
  JSON.stringify(statsA.body) === JSON.stringify(statsB.body) && statsA.status === 200,
  `${statsA.status} bytesA=${JSON.stringify(statsA.body).length} bytesB=${JSON.stringify(statsB.body).length}`,
);
check(
  "stats 的读文件数不因 /v1/subagents 存在而变（两条路完全解耦）",
  statsReadsA === counters.reads.length && statsReadsA === 0,
  `${statsReadsA} vs ${counters.reads.length}（暖机后两边都应为 0；不为 0 就是 subagents 把 stats 缓存弄脏了）`,
);
check(
  "阳性对照：/v1/subagents 那一窗口确实在计量（否则上面 0 vs 0 是真空）",
  subagentWindow.reads + subagentWindow.stats + subagentWindow.listdirs > 0,
  JSON.stringify(subagentWindow),
);
check(
  "stats 路径一次都没碰 subagent run 目录（0 条命中）",
  statsRunHits.length === 0,
  statsRunHits.join(","),
);
check(
  `stats 耗时远低于 1 s 阈值（A=${statsA.ms.toFixed(1)} ms, B=${statsB.ms.toFixed(1)} ms）`,
  statsA.ms < 1000 && statsB.ms < 1000,
  "只作异常兜底，不是性能断言",
);

// ---------- 清理 ----------
await hub.close?.();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAIL`);
process.exit(failures === 0 ? 0 : 1);
