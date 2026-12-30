#!/usr/bin/env node
/**
 * `POST /v1/subagents/:runId/steer` + `GET /v1/subagents` 的 `caps` 位（dispatch-r6 S1）。
 *
 * 端点实现 = 通道 A（`docs/archive/dispatch-r5/R1-STEER-FEASIBILITY.md` §3）：
 * 在 run 的**父 live 会话**上投一条 `/subagents-steer <runId>[ --child <childId>] <text>`，
 * 由 pi-subagents 注册的斜杠命令消费（`disposition:"handled"`）。**不**写 run 目录控制文件。
 *
 * 隔离口径（两条都必须）：
 *   1) 跑法带 `env -u PI_SUBAGENT_CHILD`（pi-subagents 见到 `SUBAGENT_CHILD_ENV` 会自我禁用 ⇒ 命令表里
 *      没有 `subagents-steer` ⇒ 假红/假绿两头都可能）；本文件另外在 import 任何 `src/*` 之前 `delete` 掉它；
 *   2) `PI_HUB_PI_BIN` 指到**本测试生成的假 pi**（RPC 线格式子集，见 `FAKE_PI_SOURCE`），
 *      真源目录一律指到 `<repo>/.tmp-tests/` 下的一次性夹具（`PI_HUB_CONFIG_DIR` /
 *      `PI_CODING_AGENT_SESSION_DIR` / `PI_SUBAGENT_RUNS_DIR`），绝不读真实会话库/run 根、不联网。
 *
 * 判据（全在真 HTTP 端点上打）：
 *   - 202 `{accepted:true, runId, channel:"prompt"}`；只发一次，报文逐字节保真（可选 `--child`、空白、多行、多字节）；
 *   - 七个失败码：404 `unknown_run`（别人的 run / 非 UUID）/ 400 `invalid_session` /
 *     400 `invalid_text`（空 / 纯空白 / 超 128 KiB）/ 409 `not_alive`（state 终态、alive=false 两种）/
 *     409 `not_steerable`（祖先 run）/ 409 `server_no_steer`（非 live、attach 或无通道）/
 *     409 `steer_rejected`（`disposition !== "handled"` 或 pi 报错）；
 *   - `caps:["subagent-steer"]` 只在命令表里有 `subagents-steer` 时出现（`--scenario no-steer` 子进程反证）；
 *   - 作用域：runId 必须在这个 `session` 的 `agents[]` 里（别的会话的 run ⇒ 404）。
 *
 * `--selftest`：在 `src/` 临时副本逐个注入 MUTANTS（含终态动作、作用域、命令名、能力位、归属、拼参）；
 * 每个坏样本都应命中对应的失败断言。
 *
 * 用法：node test/subagent-steer.mjs [--selftest]
 * 内部参数：`--scenario no-steer`（子进程模式）、`PI_HUB_STEER_SRC=<dir>`（selftest 的 src 副本）。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SELF), "..");
const SELFTEST = process.argv.includes("--selftest");
const scenarioAt = process.argv.indexOf("--scenario");
/** `main` = 命令表里有 `subagents-steer`；`no-steer` = 没有（`PI_HUB_EXTENSIONS=off` 那种服务端）。 */
const SCENARIO = scenarioAt >= 0 ? process.argv[scenarioAt + 1] : "main";
/** selftest 时指到 `src/` 副本；正常跑就是仓内 `src/`。 */
const SRC_DIR = process.env.PI_HUB_STEER_SRC ? path.resolve(process.env.PI_HUB_STEER_SRC) : path.join(REPO, "src");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const uuid = (n) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
const PARENT = uuid(101);
const PARENT_IDLE = uuid(102); // 文件在、会话不 live（非 live ⇒ 409 server_no_steer）
const OTHER = uuid(103); // 另一个会话（串会话作用域用例）
const RUN_HOT = uuid(201); // running + marker ⇒ 唯一的 202 目标
const RUN_DONE = uuid(202); // complete + marker（alive 真、state 终态）
const RUN_NOMARK = uuid(203); // running 但没有 marker（alive=false）
const RUN_FOREIGN = uuid(204); // 归属 OTHER 的 run
const RUN_IDLE = uuid(205); // 归属 PARENT_IDLE 的活 run
const HANDOFF_B = uuid(104); // handoff 新会话 B（handoffs.json 记 A→B）
const RUN_OWNED_B = uuid(206); // 归属 HANDOFF_B 的活 run（直接 owned 正控）
const NOW = Date.UTC(2026, 11, 12, 4, 0, 0);
const IS_NO_STEER = SCENARIO === "no-steer";
const IS_HANDOFF = SCENARIO === "handoff";
const IS_NON_EXTENSION = SCENARIO === "non-extension";
const IS_LEGACY_SOURCE = SCENARIO === "legacy-source";
const IS_EXT_NONE = SCENARIO === "extensions-none";

/**
 * 假 `pi --mode rpc`：只回本测试要用的三类命令。
 * 行为全部从 `$FAKE_PI_CTRL` 目录里的文件现读（同一个子进程可以被用例改口径，不必重 spawn）：
 *   `commands.json`   → `get_commands` 的 `{commands:[…]}`
 *   `disposition.txt` → `prompt` 的 `disposition`（缺省 `handled`）
 *   `session-file.txt`→ `get_state.sessionFile`（= 夹具父会话 jsonl 的绝对路径）
 *   `prompts.jsonl`   → 每次 `prompt` 追加一行 `{"message":…}`（报文保真断言的取样点）
 * 响应行同时带 `id` 与 `command`：`LiveSession` 按 id 匹配，`rpcOnce`（`listCommands`）按 command 匹配。
 */
const FAKE_PI_SOURCE = String.raw`#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

if (process.argv.includes("--version")) {
  process.stdout.write("9.9.9\n");
  process.exit(0);
}
const ctrl = process.env.FAKE_PI_CTRL;
const read = (name, dflt) => {
  try {
    return fs.readFileSync(path.join(ctrl, name), "utf8");
  } catch {
    return dflt;
  }
};
function respond(rec) {
  if (rec.type === "get_state") {
    const file = read("session-file.txt", "").trim();
    return { sessionFile: file || null, sessionName: null, model: null, messageCount: 0, isStreaming: false };
  }
  if (rec.type === "get_commands") return { commands: JSON.parse(read("commands.json", "[]")) };
  if (rec.type === "prompt") {
    fs.appendFileSync(path.join(ctrl, "prompts.jsonl"), JSON.stringify({ message: rec.message ?? null }) + "\n");
    const error = read("prompt-error.txt", "").trim();
    if (error) return { __promptError: error };
    return { disposition: read("disposition.txt", "handled").trim() };
  }
  return {};
}
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let rec;
  try {
    rec = JSON.parse(line);
  } catch {
    return;
  }
  const data = respond(rec);
  if (data && typeof data.__promptError === "string") {
    process.stdout.write(JSON.stringify({ type: "response", id: rec.id, command: rec.type, success: false, error: data.__promptError }) + "\n");
    return;
  }
  process.stdout.write(JSON.stringify({ type: "response", id: rec.id, command: rec.type, success: true, data }) + "\n");
});
rl.on("close", () => process.exit(0));
`;

const BOOT_ID = (() => {
  try {
    return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
  } catch {
    return null;
  }
})();

// ---------- 夹具（必须在 import src/* 之前把 env 钉死） ----------
const TMP_BASE = path.join(REPO, ".tmp-tests");
fs.mkdirSync(TMP_BASE, { recursive: true });
const ROOT = fs.mkdtempSync(path.join(TMP_BASE, `subagent-steer-${SCENARIO}-`));
const CONF = path.join(ROOT, "config");
const SESSIONS = path.join(ROOT, "sessions");
const PROJECT = path.join(SESSIONS, "--tmp-proj--");
const RUNS = path.join(ROOT, "runs");
const CTRL = path.join(ROOT, "ctrl");
for (const dir of [CONF, PROJECT, RUNS, CTRL]) fs.mkdirSync(dir, { recursive: true });

const FAKE_PI = path.join(ROOT, "fake-pi.mjs");
fs.writeFileSync(FAKE_PI, FAKE_PI_SOURCE);
fs.chmodSync(FAKE_PI, 0o755);

process.env.PI_HUB_CONFIG_DIR = CONF;
process.env.PI_HUB_UPLOAD_DIR = path.join(ROOT, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
process.env.PI_SUBAGENT_RUNS_DIR = RUNS;
process.env.PI_HUB_PI_BIN = FAKE_PI;
process.env.PI_HUB_WEB = "off";
process.env.FAKE_PI_CTRL = CTRL;
delete process.env.PI_HUB_NO_AUTH;
// 测试隔离红线（R1 实测坑）：带着它跑，pi-subagents 自我禁用 ⇒ 命令表里没有 `subagents-steer`。
delete process.env.PI_SUBAGENT_CHILD;
delete process.env.PI_SUBAGENT_RUNNER_PID;

fs.writeFileSync(
  path.join(CTRL, "commands.json"),
  JSON.stringify(
    IS_NO_STEER
      ? [{ name: "help", description: "内置帮助", source: "builtin" }]
      : IS_NON_EXTENSION
        ? [
            { name: "help", description: "内置帮助", source: "builtin" },
            ...["builtin", "prompt", "skill", null].map((source) => ({ name: "subagents-steer", source })),
          ]
        : IS_LEGACY_SOURCE
          ? [{ name: "subagents-steer", description: "旧宿主无 source 字段" }]
          : [
              { name: "help", description: "内置帮助", source: "builtin" },
              { name: "subagents-steer", description: "给运行中的子代理补一句话", source: "extension" },
            ],
  ),
);
fs.writeFileSync(path.join(CTRL, "disposition.txt"), "handled");

const sessionFile = (id) => path.join(PROJECT, `${new Date(NOW).toISOString().replace(/[:.]/g, "-")}_${id}.jsonl`);

/** 父会话 jsonl：header + 若干 `subagent` toolResult（正文带 runId，与真实回执同形状）。 */
function writeSession(id, texts) {
  const file = sessionFile(id);
  const records = [
    { type: "session", id, cwd: PROJECT, timestamp: new Date(NOW).toISOString() },
    ...texts.map((text, i) => ({
      type: "message",
      id: `t${i}`,
      timestamp: new Date(NOW + i * 1000).toISOString(),
      message: { role: "toolResult", toolCallId: `call_${i}`, toolName: "subagent", isError: false, content: [{ type: "text", text }] },
    })),
  ];
  fs.writeFileSync(file, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
  return file;
}

function writeRun(runId, status) {
  const dir = path.join(RUNS, runId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify(status, null, 1));
}
/** `.active-runs` marker 的真格式：0 字节文件，文件名就是 runId。 */
function marker(runId) {
  const dir = path.join(RUNS, ".active-runs");
  fs.mkdirSync(path.join(dir, "tool-calls"), { recursive: true });
  fs.writeFileSync(path.join(dir, runId), "");
}

const status = (runId, ownerFile, over = {}) => ({
  lifecycleArtifactVersion: 3,
  runId,
  sessionId: ownerFile,
  mode: "single",
  state: "running",
  pid: process.pid, // 夹具里唯一能核的活进程就是测试自己
  bootId: BOOT_ID ?? "unknown-boot",
  cwd: PROJECT,
  startedAt: NOW,
  lastUpdate: NOW,
  steps: [{ agent: "worker", label: "steer 夹具", status: "running" }],
  ...over,
});

const FILE_PARENT = writeSession(PARENT, [
  `Async workflow [${RUN_HOT}]\nRun fan-out: 1/64 used`,
  `Async run '${RUN_DONE}' is complete.\nAsync run '${RUN_NOMARK}' is running`,
]);
const FILE_IDLE = writeSession(PARENT_IDLE, [`Async workflow [${RUN_IDLE}]`]);
const FILE_OTHER = writeSession(OTHER, [`Async workflow [${RUN_FOREIGN}]`]);

writeRun(RUN_HOT, status(RUN_HOT, FILE_PARENT));
marker(RUN_HOT);
writeRun(RUN_DONE, status(RUN_DONE, FILE_PARENT, { state: "complete", pid: 1 }));
marker(RUN_DONE);
writeRun(RUN_NOMARK, status(RUN_NOMARK, FILE_PARENT)); // 没有 marker ⇒ alive=false
writeRun(RUN_IDLE, status(RUN_IDLE, FILE_IDLE));
marker(RUN_IDLE);
writeRun(RUN_FOREIGN, status(RUN_FOREIGN, FILE_OTHER));
marker(RUN_FOREIGN);

// handoff 场景：新会话 B 通过 hub handoffs.json（A→B）继承血缘，B 的 jsonl 提到祖先 A 的 RUN_HOT
// 与 B 自己的 RUN_OWNED_B（夹具里 A、B 共享 PROJECT/cwd，owner 按 status.json.sessionId 区分）。
let FILE_B = null;
if (IS_HANDOFF) {
  FILE_B = writeSession(HANDOFF_B, [`Async workflow [${RUN_HOT}]\nAsync workflow [${RUN_OWNED_B}]`]);
  writeRun(RUN_OWNED_B, status(RUN_OWNED_B, FILE_B));
  marker(RUN_OWNED_B);
  const lineageMod = await import(pathToFileURL(path.join(SRC_DIR, "handoff-lineage.mjs")).href);
  lineageMod.linkHandoff(PARENT, HANDOFF_B, { relation: "handoff" });
}

// 假 pi 的 `get_state.sessionFile`：夹具会话 jsonl 的绝对路径（hub 据此把 live 会话与 agents[] 对上）。
// main 场景只 live 一个 `PARENT`；no-steer 场景只 live 一个 `PARENT_IDLE`；handoff 场景只 live 一个 `HANDOFF_B`。
fs.writeFileSync(
  path.join(CTRL, "session-file.txt"),
  IS_HANDOFF ? FILE_B : IS_NO_STEER || IS_NON_EXTENSION || IS_LEGACY_SOURCE ? FILE_IDLE : FILE_PARENT,
);

// ---------- 起临时 hub（真 HTTP、随机端口、假 pi，不碰生产 hub） ----------
const { createHubServer } = await import(pathToFileURL(path.join(SRC_DIR, "server.mjs")).href);
const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}`, "content-type": "application/json" };
const call = async (method, p, body) => {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: auth,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let parsed = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed };
};
const steer = (runId, body) => call("POST", `/v1/subagents/${runId}/steer`, body);
const subagents = (query) => call("GET", `/v1/subagents?${query}`, undefined);
const STEER_SECRET = `S3NTINEL-STEER-${Date.now()}-p@ss`;
const AUDIT_FILE = path.join(CONF, "command-audit.log");
const readAudits = () => {
  try {
    return fs
      .readFileSync(AUDIT_FILE, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((row) => row?.kind === "command_audit");
  } catch {
    return [];
  }
};

/** 假 pi 收到的 `prompt` 报文（按到达顺序）。 */
const prompts = () => {
  let raw = "";
  try {
    raw = fs.readFileSync(path.join(CTRL, "prompts.jsonl"), "utf8");
  } catch {
    return [];
  }
  return raw
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line).message);
};

// ---------- caps 位 ----------
if (SCENARIO === "main") {
  const live = await call("POST", "/v1/sessions", { id: PARENT, cwd: PROJECT });
  check("父会话 spawn 成 live（假 pi）：201", live.status === 201, `${live.status} ${JSON.stringify(live.body).slice(0, 120)}`);
}
const listing = await subagents(`session=${PARENT}&agents=1&limit=100`);
check(
  `GET /v1/subagents → 200，agents[] 里能看到目标 run（夹具：${RUN_HOT}）`,
  listing.status === 200 && Array.isArray(listing.body?.agents) && listing.body.agents.some((a) => a.runId === RUN_HOT),
  `${listing.status} ${JSON.stringify(listing.body?.agents?.map((a) => [a.runId, a.state, a.alive]))}`,
);
const listingAgent = (runId) => listing.body?.agents?.find((a) => a.runId === runId) ?? null;
const actionsOf = (agent) => (Array.isArray(agent?.actions) ? agent.actions : null);
const actionConsistent = (agent) =>
  Array.isArray(agent?.actions) &&
  typeof agent?.actionsReason === "string" &&
  (agent.actions.includes("steer") === (agent.actionsReason === "ok"));
if (!IS_NO_STEER && !IS_NON_EXTENSION) {
  check(
    `caps 含位：命令表里有 source=extension 的 subagents-steer ⇒ caps=["subagent-steer"]`,
    Array.isArray(listing.body?.caps) && listing.body.caps.includes("subagent-steer"),
    JSON.stringify(listing.body?.caps),
  );
} else {
  check(
    `caps 不置位：命令表里没有 source=extension 的 subagents-steer ⇒ caps 缺席或空数组`,
    listing.body?.caps === undefined || (Array.isArray(listing.body?.caps) && listing.body.caps.length === 0),
    JSON.stringify(listing.body?.caps),
  );
}
if (SCENARIO === "main") {
  const hot = listingAgent(RUN_HOT);
  const done = listingAgent(RUN_DONE);
  const noMark = listingAgent(RUN_NOMARK);
  check(
    "actions 过渡字段：alive+running+自有 run ⇒ actions=['steer'] / actionsReason=ok（且 caps/steerable 保留）",
    JSON.stringify(actionsOf(hot)) === JSON.stringify(["steer"]) &&
      hot?.actionsReason === "ok" &&
      hot?.steerable === true &&
      Array.isArray(listing.body?.caps) &&
      listing.body.caps.includes("subagent-steer"),
    JSON.stringify(hot),
  );
  check(
    "actions 过渡字段：终态 run（complete）⇒ actions 不含 steer / actionsReason=not_alive",
    Array.isArray(actionsOf(done)) && actionsOf(done).length === 0 && done?.actionsReason === "not_alive" && actionConsistent(done),
    JSON.stringify(done),
  );
  check(
    "actions 过渡字段：alive=false（running 无 marker）⇒ actions 不含 steer / actionsReason=not_alive",
    Array.isArray(actionsOf(noMark)) && actionsOf(noMark).length === 0 && noMark?.actionsReason === "not_alive" && actionConsistent(noMark),
    JSON.stringify(noMark),
  );
}
if (IS_NO_STEER || IS_NON_EXTENSION || IS_LEGACY_SOURCE) {
  const listingIdle = await subagents(`session=${PARENT_IDLE}&agents=1&limit=100`);
  const idleAgent = listingIdle.body?.agents?.find((a) => a.runId === RUN_IDLE) ?? null;
  if (IS_LEGACY_SOURCE) {
    check(
      "旧宿主命令表仍按名字命中，但非 live 父会话无写权 ⇒ caps 置位、actions 为空",
      listingIdle.body?.caps?.includes("subagent-steer") &&
        actionsOf(idleAgent)?.length === 0 && idleAgent?.actionsReason === "server_no_steer",
      JSON.stringify({ caps: listingIdle.body?.caps, agent: idleAgent }),
    );
  } else if (idleAgent) {
    check(
      "actions 过渡字段：无 steer 通道 ⇒ actions 不含 steer / actionsReason=server_no_steer（与 caps 空一致）",
      Array.isArray(actionsOf(idleAgent)) && actionsOf(idleAgent).length === 0 && idleAgent?.actionsReason === "server_no_steer" && actionConsistent(idleAgent),
      JSON.stringify(idleAgent),
    );
  }
}

// ---------- 成功路径 ----------
if (SCENARIO === "main") {
  const before = prompts().length;
  const okText = "请看日志第 3 行";
  const accepted = await steer(RUN_HOT, { session: PARENT, text: okText });
  check(
    "202 {accepted:true, runId, channel:\"prompt\"}",
    accepted.status === 202 && accepted.body?.accepted === true && accepted.body?.runId === RUN_HOT && accepted.body?.channel === "prompt",
    `${accepted.status} ${JSON.stringify(accepted.body)}`,
  );
  const sent = prompts().slice(before);
  check(
    "报文逐字节 = `/subagents-steer <runId> <text>`（斜杠命令拼参口径）",
    sent.length === 1 && sent[0] === `/subagents-steer ${RUN_HOT} ${okText}`,
    JSON.stringify(sent),
  );

  // 期望报文独立于编码器：路由只 trim 首尾，正文内部的空白、多字节字符均原样发给 pi。
  const multiline = "第一行  保留\t空格\r\n第二行\n\n🧭 café";
  const atLimit = "🧭".repeat(128 * 1024 / 4); // UTF-8 恰好 128 KiB
  for (const { name, body, expected } of [
    {
      name: "单行保真：`text` 里的连续空格原样透传（逐字节）",
      body: { text: "a b  c" },
      expected: `/subagents-steer ${RUN_HOT} a b  c`,
    },
    {
      name: "childId ⇒ `--child <id>` 夹在 runId 与 text 之间",
      body: { text: "继续", childId: "step:0" },
      expected: `/subagents-steer ${RUN_HOT} --child step:0 继续`,
    },
    {
      name: "空白 childId ⇒ 省略参数，多行多字节正文保真",
      body: { text: `  ${multiline}\n`, childId: " \t " },
      expected: `/subagents-steer ${RUN_HOT} ${multiline}`,
    },
    {
      name: "childId 首尾去空白，多行多字节正文保真",
      body: { text: `\t${multiline}  `, childId: " step:2 " },
      expected: `/subagents-steer ${RUN_HOT} --child step:2 ${multiline}`,
    },
    {
      name: "多字节正文恰好 128 KiB ⇒ 202 且原样发送一次",
      body: { text: atLimit },
      expected: `/subagents-steer ${RUN_HOT} ${atLimit}`,
    },
  ]) {
    const count = prompts().length;
    const res = await steer(RUN_HOT, { session: PARENT, ...body });
    const messages = prompts().slice(count);
    check(name, res.status === 202 && messages.length === 1 && messages[0] === expected, `${res.status} / ${messages.length} 条`);
  }

  // ---------- 失败码 ----------
  const deniedBefore = prompts().length;
  const foreign = await steer(RUN_FOREIGN, { session: PARENT, text: "x" });
  check(
    "作用域：别的会话的 run ⇒ 404 unknown_run（含别的会话的 live run 也不行）",
    foreign.status === 404 && foreign.body?.error?.code === "unknown_run",
    `${foreign.status} ${JSON.stringify(foreign.body)}`,
  );
  const badShape = await steer("not-a-uuid", { session: PARENT, text: "x" });
  check(
    "非 UUID 形状 ⇒ 404 unknown_run（不拼路径、不猜）",
    badShape.status === 404 && badShape.body?.error?.code === "unknown_run",
    `${badShape.status} ${JSON.stringify(badShape.body)}`,
  );
  const noSession = await steer(RUN_HOT, { text: "x" });
  check(
    "缺 session ⇒ 400 invalid_session",
    noSession.status === 400 && noSession.body?.error?.code === "invalid_session",
    `${noSession.status} ${JSON.stringify(noSession.body)}`,
  );
  const blankSession = await steer(RUN_HOT, { session: "   ", text: "x" });
  check(
    "session 纯空白 ⇒ 400 invalid_session",
    blankSession.status === 400 && blankSession.body?.error?.code === "invalid_session",
    `${blankSession.status} ${JSON.stringify(blankSession.body)}`,
  );
  const emptyText = await steer(RUN_HOT, { session: PARENT, text: " \n\t " });
  check(
    "text 纯空白 ⇒ 400 invalid_text",
    emptyText.status === 400 && emptyText.body?.error?.code === "invalid_text",
    `${emptyText.status} ${JSON.stringify(emptyText.body)}`,
  );
  const hugeText = await steer(RUN_HOT, { session: PARENT, text: "x".repeat(128 * 1024 + 1) });
  check(
    "text 超 128 KiB ⇒ 400 invalid_text（与插件 steer 请求同上限）",
    hugeText.status === 400 && hugeText.body?.error?.code === "invalid_text",
    `${hugeText.status} ${JSON.stringify(hugeText.body)}`,
  );
  const overLimit = await steer(RUN_HOT, { session: PARENT, text: `${atLimit}x` });
  check("多字节正文超出 1 字节 ⇒ 400 invalid_text", overLimit.status === 400 && overLimit.body?.error?.code === "invalid_text");
  const doneRun = await steer(RUN_DONE, { session: PARENT, text: "x" });
  check(
    "终态 run（state=complete，marker 还在 ⇒ alive:true）⇒ 409 not_alive",
    doneRun.status === 409 && doneRun.body?.error?.code === "not_alive",
    `${doneRun.status} ${JSON.stringify(doneRun.body)}`,
  );
  const noMark = await steer(RUN_NOMARK, { session: PARENT, text: "x" });
  check(
    "alive=false（running 但没有 marker）⇒ 409 not_alive",
    noMark.status === 409 && noMark.body?.error?.code === "not_alive",
    `${noMark.status} ${JSON.stringify(noMark.body)}`,
  );
  check("越权、无效参数、终态或不活跃的 run 均不发送", prompts().length === deniedBefore);
  const rejectedBefore = prompts().length;
  fs.writeFileSync(path.join(CTRL, "disposition.txt"), "steer");
  const rejected = await steer(RUN_HOT, { session: PARENT, text: STEER_SECRET });
  check(
    "disposition !== handled ⇒ 409 steer_rejected",
    rejected.status === 409 && rejected.body?.error?.code === "steer_rejected",
    `${rejected.status} ${JSON.stringify(rejected.body)}`,
  );
  check(
    "steer_rejected 响应体脱敏：不含哨兵明文/参数原文",
    !JSON.stringify(rejected.body).includes(STEER_SECRET),
    JSON.stringify(rejected.body),
  );
  check(
    "steer_rejected 时命令确实已发给 pi（不是提前拒绝）",
    prompts().length === rejectedBefore + 1,
    `${prompts().length - rejectedBefore} 条`,
  );
  const rejectedAudit = readAudits().at(-1);
  check(
    "steer_rejected 落 command-audit 仅元数据（command/source/sessionId/resultCode/durationMs，无哨兵/参数原文）",
    rejectedAudit &&
      rejectedAudit.command === "subagents-steer" &&
      rejectedAudit.source === "subagent-steer" &&
      rejectedAudit.sessionId === PARENT &&
      rejectedAudit.resultCode === "steer_rejected" &&
      Number.isFinite(rejectedAudit.durationMs) &&
      rejectedAudit.durationMs >= 0 &&
      Object.keys(rejectedAudit).every((k) => ["kind", "at", "command", "source", "sessionId", "resultCode", "durationMs"].includes(k)) &&
      !JSON.stringify(rejectedAudit).includes(STEER_SECRET),
    JSON.stringify(rejectedAudit),
  );
  check("command-audit 文件不含哨兵明文/参数原文", !fs.readFileSync(AUDIT_FILE, "utf8").includes(STEER_SECRET));
  fs.writeFileSync(path.join(CTRL, "disposition.txt"), "handled");

  // pi 抛错（err.message 可能带参数原文/秘密）同样脱敏且只落元数据。
  const thrownBefore = prompts().length;
  fs.writeFileSync(path.join(CTRL, "prompt-error.txt"), `steer exploded ${STEER_SECRET}`);
  let thrown = null;
  try {
    thrown = await steer(RUN_HOT, { session: PARENT, text: STEER_SECRET });
  } finally {
    fs.rmSync(path.join(CTRL, "prompt-error.txt"), { force: true });
  }
  check("pi 报错时仅发送一次，不重试", prompts().length === thrownBefore + 1);
  const thrownAudit = readAudits().at(-1);
  check(
    "pi 报错 ⇒ 409 steer_rejected 且不回显 err.message（脱敏固定文案）",
    thrown?.status === 409 &&
      thrown.body?.error?.code === "steer_rejected" &&
      !JSON.stringify(thrown.body).includes(STEER_SECRET) &&
      !String(thrown.body?.error?.message ?? "").includes("steer exploded"),
    `${thrown?.status} ${JSON.stringify(thrown?.body)}`,
  );
  check(
    "pi 报错分支审计：resultCode=steer_rejected 且无哨兵/err.message 明文",
    thrownAudit &&
      thrownAudit.command === "subagents-steer" &&
      thrownAudit.source === "subagent-steer" &&
      thrownAudit.sessionId === PARENT &&
      thrownAudit.resultCode === "steer_rejected" &&
      !JSON.stringify(thrownAudit).includes(STEER_SECRET) &&
      !JSON.stringify(thrownAudit).includes("steer exploded"),
    JSON.stringify(thrownAudit),
  );
  const okAudit = readAudits().find((row) => row.command === "subagents-steer" && row.resultCode === "ok");
  check(
    "steer 成功路径落 command-audit 元数据（resultCode=ok，无参数原文）",
    okAudit &&
      okAudit.source === "subagent-steer" &&
      okAudit.sessionId === PARENT &&
      Number.isFinite(okAudit.durationMs) &&
      !JSON.stringify(okAudit).includes(STEER_SECRET),
    JSON.stringify(okAudit),
  );
}

// ---------- handoff 血缘场景：祖先 A→B，B 能看到但不可 steer；B 直接拥有的 run 仍可 steer ----------
if (IS_HANDOFF) {
  const liveB = await call("POST", "/v1/sessions", { id: HANDOFF_B, cwd: PROJECT });
  check("handoff：新会话 B spawn 成 live（假 pi）：201", liveB.status === 201, `${liveB.status} ${JSON.stringify(liveB.body).slice(0, 120)}`);

  const listB = await subagents(`session=${HANDOFF_B}&agents=1&limit=100`);
  const ancestorAgent = listB.body?.agents?.find((a) => a.runId === RUN_HOT) ?? null;
  const ownedAgent = listB.body?.agents?.find((a) => a.runId === RUN_OWNED_B) ?? null;
  check(
    "handoff：B 的 agents[] 仍能看到祖先 A 的 run（血缘可见）",
    listB.status === 200 && ancestorAgent !== null && ancestorAgent.alive === true,
    `${listB.status} ${JSON.stringify(listB.body?.agents?.map((a) => [a.runId, a.state, a.alive, a.steerable]))}`,
  );
  check(
    "handoff：祖先 run 仍可展示但 steerable=false（ownerSessionId=A）",
    ancestorAgent?.steerable === false && ancestorAgent?.ownerSessionId === PARENT,
    JSON.stringify(ancestorAgent),
  );
  check(
    "handoff：B 直接拥有的 run steerable=true（ownerSessionId=B）",
    ownedAgent?.steerable === true && ownedAgent?.ownerSessionId === HANDOFF_B,
    JSON.stringify(ownedAgent),
  );
  check(
    "handoff：caps 仍是全局 subagent-steer（能力位 ≠ 逐 run 可操作）",
    Array.isArray(listB.body?.caps) && listB.body.caps.includes("subagent-steer"),
    JSON.stringify(listB.body?.caps),
  );
  check(
    "handoff：actions 与归属一致 —— 祖先 run actions=[] / not_steerable；B 自有 run actions=[\"steer\"] / ok",
    JSON.stringify(actionsOf(ancestorAgent)) === JSON.stringify([]) &&
      ancestorAgent?.actionsReason === "not_steerable" &&
      JSON.stringify(actionsOf(ownedAgent)) === JSON.stringify(["steer"]) &&
      ownedAgent?.actionsReason === "ok",
    JSON.stringify({ ancestor: ancestorAgent, owned: ownedAgent }),
  );

  const before = prompts().length;
  const rejected = await steer(RUN_HOT, { session: HANDOFF_B, text: "旧会话的子代理也指挥一下" });
  check(
    "handoff：祖先 run ⇒ 409 not_steerable（不向当前 pi 注入）",
    rejected.status === 409 && rejected.body?.error?.code === "not_steerable",
    `${rejected.status} ${JSON.stringify(rejected.body)}`,
  );
  check(
    "handoff：被拒时 fake pi prompts 没收到任何 /subagents-steer",
    prompts().slice(before).length === 0 && !prompts().some((line) => String(line ?? "").includes(`/subagents-steer ${RUN_HOT}`)),
    JSON.stringify(prompts().slice(before)),
  );

  const acceptedOwned = await steer(RUN_OWNED_B, { session: HANDOFF_B, text: "继续当前会话的子代理" });
  check(
    "handoff：B 直接 owned 的 run 仍 202 {accepted:true, runId, channel:\"prompt\"}",
    acceptedOwned.status === 202 &&
      acceptedOwned.body?.accepted === true &&
      acceptedOwned.body?.runId === RUN_OWNED_B &&
      acceptedOwned.body?.channel === "prompt",
    `${acceptedOwned.status} ${JSON.stringify(acceptedOwned.body)}`,
  );
  const sentOwned = prompts().slice(before);
  check(
    "handoff：直接 owned 的报文逐字节仍是 `/subagents-steer <runId> <text>`",
    sentOwned.length === 1 && sentOwned[0] === `/subagents-steer ${RUN_OWNED_B} 继续当前会话的子代理`,
    JSON.stringify(sentOwned),
  );
}

// ---------- 父会话无写权 ⇒ 409 server_no_steer ----------
const idleBefore = prompts().length;
const idle = await steer(RUN_IDLE, { session: PARENT_IDLE, text: "x" });
check(
  "父会话非 live ⇒ 409 server_no_steer（不 spawn 会话、不扔进别人的命令表）",
  idle.status === 409 && idle.body?.error?.code === "server_no_steer",
  `${idle.status} ${JSON.stringify(idle.body)}`,
);
check("父会话非 live 时不拉起、不发送", !hub.registry.get(PARENT_IDLE) && prompts().length === idleBefore);

if (SCENARIO === "main") {
  // 只切换假父会话的写权标志，保留可用的扩展命令和 prompt 记录器，不接触真实桌面信箱。
  const parent = hub.registry.get(PARENT);
  const previousMode = parent.mode;
  parent.mode = "attached";
  try {
    const list = await subagents(`session=${PARENT}&agents=1`);
    const hot = list.body?.agents?.find((row) => row.runId === RUN_HOT);
    check(
      "attach：caps 仍有通道，但自有活 run 无写权",
      list.body?.caps?.includes("subagent-steer") && actionsOf(hot)?.length === 0 && hot.actionsReason === "server_no_steer",
    );
    const attached = await steer(RUN_HOT, { session: PARENT, text: "x" });
    check(
      "attach：409 server_no_steer 且不发送",
      attached.status === 409 && attached.body?.error?.code === "server_no_steer" && prompts().length === idleBefore,
    );
  } finally {
    parent.mode = previousMode;
  }
}

if (IS_NO_STEER) {
  // 命令表里没有 subagents-steer：live 父会话也得 409（与 caps 同一判据）。
  const liveIdle = await call("POST", "/v1/sessions", { id: PARENT_IDLE, cwd: PROJECT });
  check("no-steer 场景：父会话仍能 spawn 成 live", liveIdle.status === 201, `${liveIdle.status}`);
  const noCmd = await steer(RUN_IDLE, { session: PARENT_IDLE, text: "x" });
  check(
    "no-steer 场景：live 父会话但命令表没 subagents-steer ⇒ 409 server_no_steer",
    noCmd.status === 409 && noCmd.body?.error?.code === "server_no_steer",
    `${noCmd.status} ${JSON.stringify(noCmd.body)}`,
  );
  const listingIdle = await subagents(`session=${PARENT_IDLE}&agents=1&limit=100`);
  check(
    "no-steer 场景：caps 仍然不置位（与 409 server_no_steer 同一判据）",
    listingIdle.body?.caps === undefined || (Array.isArray(listingIdle.body.caps) && listingIdle.body.caps.length === 0),
    JSON.stringify(listingIdle.body?.caps),
  );
}

// ---------- non-extension：同名非扩展命令不算 steer 通道 ----------
if (IS_NON_EXTENSION) {
  const liveIdle = await call("POST", "/v1/sessions", { id: PARENT_IDLE, cwd: PROJECT });
  check("non-extension 场景：父会话 spawn 成 live", liveIdle.status === 201, `${liveIdle.status}`);
  const liveList = await subagents(`session=${PARENT_IDLE}&agents=1&limit=100`);
  const run = liveList.body?.agents?.find((row) => row.runId === RUN_IDLE);
  check("同名 builtin/prompt/skill 或显式 null 不算扩展，live 父会话也不开放引导",
    liveList.body?.caps?.length === 0 && actionsOf(run)?.length === 0 && run.actionsReason === "server_no_steer");
  const noCmd = await steer(RUN_IDLE, { session: PARENT_IDLE, text: "x" });
  check(
    "non-extension 场景：不向非扩展命令转发 ⇒ 409 server_no_steer",
    noCmd.status === 409 && noCmd.body?.error?.code === "server_no_steer",
    `${noCmd.status} ${JSON.stringify(noCmd.body)}`,
  );
}

// ---------- legacy-source：旧宿主行无 source 字段保留兼容回退 ----------
if (IS_LEGACY_SOURCE) {
  const liveIdle = await call("POST", "/v1/sessions", { id: PARENT_IDLE, cwd: PROJECT });
  check("legacy-source 场景：父会话 spawn 成 live", liveIdle.status === 201, String(liveIdle.status));
  const liveList = await subagents(`session=${PARENT_IDLE}&agents=1&limit=100`);
  const writable = liveList.body?.agents?.find((row) => row.runId === RUN_IDLE);
  check("旧宿主行无 source + 父会话 live ⇒ actions 含 steer", actionsOf(writable)?.includes("steer") && writable.actionsReason === "ok");
  const accepted = await steer(RUN_IDLE, { session: PARENT_IDLE, text: "继续" });
  check(
    "legacy-source 场景：无 source 字段旧宿主行仍放行 steer（202）",
    accepted.status === 202 && accepted.body?.accepted === true && accepted.body?.runId === RUN_IDLE,
    `${accepted.status} ${JSON.stringify(accepted.body)}`,
  );
}

// ---------- extensions-none：per-session 关闭扩展 ⇒ caps=[] / actions 不含 steer / 409 server_no_steer ----------
if (IS_EXT_NONE) {
  const liveNone = await call("POST", "/v1/sessions", { id: PARENT, cwd: PROJECT, extensions: "none" });
  check("extensions-none 场景：父会话以 extensions:none spawn 成 live", liveNone.status === 201, `${liveNone.status}`);
  const listingNone = await subagents(`session=${PARENT}&agents=1&limit=100`);
  const hotNone = listingNone.body?.agents?.find((a) => a.runId === RUN_HOT) ?? null;
  check(
    "extensions-none：即使全局命令表有扩展 steer，目标会话扩展模式=none ⇒ caps=[] 且 actions=[]/server_no_steer",
    Array.isArray(listingNone.body?.caps) &&
      listingNone.body.caps.length === 0 &&
      Array.isArray(actionsOf(hotNone)) &&
      actionsOf(hotNone).length === 0 &&
      hotNone?.actionsReason === "server_no_steer" &&
      actionConsistent(hotNone),
    JSON.stringify({ caps: listingNone.body?.caps, agent: hotNone }),
  );
  const rejectedNone = await steer(RUN_HOT, { session: PARENT, text: "x" });
  check(
    "extensions-none：POST steer ⇒ 409 server_no_steer（与 caps/actions 同一判据）",
    rejectedNone.status === 409 && rejectedNone.body?.error?.code === "server_no_steer",
    `${rejectedNone.status} ${JSON.stringify(rejectedNone.body)}`,
  );
}

if (IS_NO_STEER || IS_NON_EXTENSION || IS_EXT_NONE) {
  check(`${SCENARIO}：禁扩展、命令缺失或同名非扩展均不发送`, prompts().length === 0);
}

// ---------- 清理 + no-steer 反证 ----------
await hub.close?.();
if (SCENARIO === "main") {
  // 同一套实现、不同夹具/命令表（子进程：`listCommands` 的 5 min 缓存是进程内的，必须换进程）。
  for (const childCase of [
    {
      scenario: "no-steer",
      label: "no-steer 子场景（命令表里没有 subagents-steer）：caps 不置位 + 409 server_no_steer 全绿",
    },
    {
      scenario: "handoff",
      label:
        "handoff 子场景（handoffs.json A→B）：祖先 run 可见但 steerable=false、POST 409 not_steerable 且不注入；B 自有 run 仍 202",
    },
    {
      scenario: "non-extension",
      label: "non-extension 子场景（同名 builtin/prompt/skill/null）：不算 steer 通道，caps=[] + 409 server_no_steer 全绿",
    },
    {
      scenario: "legacy-source",
      label: "legacy-source 子场景（旧宿主命令表行无 source 字段）：兼容回退仍命中，caps 置位 + 202",
    },
    {
      scenario: "extensions-none",
      label: "extensions-none 子场景（per-session extensions:none）：caps=[] / actions 无 steer / 409 server_no_steer",
    },
  ]) {
    const child = runSelf({ scenario: childCase.scenario, src: SRC_DIR });
    const childFails = child.out.split("\n").filter((line) => line.startsWith("FAIL "));
    check(
      childCase.label,
      child.status === 0,
      child.status === 0 ? "" : childFails.slice(0, 3).join(" / ") || `rc=${child.status}`,
    );
    // 把子进程的 FAIL 行搬上来：selftest 靠它们判「红的是预期那条」（不搬就只剩一个 rc）。
    for (const line of childFails) console.log(`       ${line}`);
  }
}
fs.rmSync(ROOT, { recursive: true, force: true });
console.log(failures === 0 ? "\nSUBAGENT-STEER: OK" : `\n${failures} FAIL`);
if (!SELFTEST) process.exit(failures === 0 ? 0 : 1);

// ---------- 阴性控制：改 src/ 副本，同一套断言必须判红 ----------
/**
 * 各处实现各一份坏样本（锚点在真实源码里必须唯一，否则算失败——锚点漂了这条自测就是恒真）。
 * `expect` 是必须出现的那条 FAIL 断言名（防止「红了但不是因为这个」）。
 */
const MUTANTS = [
  {
    name: "动作计算忽略终态，错误开放 steer",
    file: "subagent-runs.mjs",
    find: '    return { actions: [], actionsReason: "not_alive" };',
    replace: '    return { actions: ["steer"], actionsReason: "ok" };',
    expect: "actions 过渡字段：终态 run",
  },
  {
    name: "删运行作用域校验（不查 agents[] 直接往下走）",
    find: '            const agent = agents.find((entry) => entry.runId === runId) ?? null;\n            if (!agent) throw new HttpError(404, `unknown run ${runId} for session ${sessionId}`, "unknown_run");',
    replace: "            const agent = agents.find((entry) => entry.runId === runId) ?? agents[0] ?? null;",
    expect: "作用域：别的会话的 run ⇒ 404 unknown_run",
  },
  {
    name: "caps 恒真（不看命令表）",
    find: "        const steerCapability = await hasSubagentSteerChannel(live);",
    replace: "        const steerCapability = true; // 坏实现：不看命令表/会话扩展模式",
    expect: "caps 不置位",
  },
  {
    name: "命令名写成 subagents_steer（命令表永远命中不了）",
    file: "plugin-boundary/subagent-runs-compat.mjs",
    find: 'export const SUBAGENTS_STEER_COMMAND = "subagents-steer";',
    replace: 'export const SUBAGENTS_STEER_COMMAND = "subagents_steer";',
    expect: "202",
  },
  {
    name: "编码漏掉 --child，错误引导整个 run",
    file: "plugin-boundary/subagent-steer-compat.mjs",
    find: "${runId}${childArg} ${text}",
    replace: "${runId} ${text}",
    expect: "childId ⇒ `--child <id>` 夹在 runId 与 text 之间",
  },
  {
    name: "删掉 steerable 归属闸（祖先 run 也放行 ⇒ 旧 202 泄漏）",
    file: "server.mjs",
    find:
      '            if (agent.steerable !== true) {\n              throw new HttpError(409, `run ${runId} is not owned by session ${sessionId} and cannot be steered`, "not_steerable");\n            }',
    replace: "            // 坏实现：不查归属闸，照旧往当前 pi 投 /subagents-steer",
    expect: "handoff：祖先 run ⇒ 409 not_steerable",
  },
  {
    name: "steerable 恒 true（祖先/旧会话 run 也标可操作）",
    file: "subagent-runs.mjs",
    find: "    const steerable = ownerSessionId !== null && ownerSessionId === session;",
    replace: "    const steerable = true;",
    expect: "handoff：祖先 run 仍可展示但 steerable=false",
  },
];

/** 在子进程里跑本文件（默认 scenario 或 selftest 子用例），回 {status, out}。 */
function runSelf({ scenario, src }) {
  const argv = [SELF];
  if (scenario) argv.push("--scenario", scenario);
  else argv.push("--scenario", "main");
  const env = { ...process.env, PI_HUB_STEER_SRC: src };
  const r = spawnSync(process.execPath, argv, { encoding: "utf8", env, timeout: 300_000 });
  return { status: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

let bad = 0;
const realSrc = path.join(REPO, "src");
for (const [index, mutant] of MUTANTS.entries()) {
  const dir = fs.mkdtempSync(path.join(TMP_BASE, `subagent-steer-mutant-${index}-`));
  // 副本必须保留同样的相对布局（`src/` + `package.json`）：`src/update-cache.mjs` 会在 import 期读
  // `<..>/package.json`，只拷 `src/` 会让子进程在加载阶段就崩（那就不是「断言红」而是「根本起不来」）。
  const copySrc = path.join(dir, "src");
  try {
    fs.cpSync(realSrc, copySrc, { recursive: true });
    fs.copyFileSync(path.join(REPO, "package.json"), path.join(dir, "package.json"));
    const file = path.join(copySrc, mutant.file ?? "server.mjs");
    const real = fs.readFileSync(file, "utf8");
    if (real.split(mutant.find).length !== 2) {
      console.error(`[selftest] FAIL 坏样本锚点不唯一/不存在：${mutant.name}\n       ← ${mutant.find}`);
      bad++;
      continue;
    }
    fs.writeFileSync(file, real.replace(mutant.find, mutant.replace));
    const run = runSelf({ scenario: "main", src: copySrc });
    const caught = run.status === 1 && run.out.split("\n").some((line) => line.trimStart().startsWith(`FAIL ${mutant.expect}`));
    if (caught) {
      const failed = run.out.split("\n").filter((line) => line.startsWith("FAIL ")).length;
      console.log(`[selftest] OK ${mutant.name} → 红（${failed} 条失败，含「${mutant.expect}」）`);
    } else {
      console.error(`[selftest] FAIL ${mutant.name} → 仍绿（rc=${run.status}）`);
      bad++;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
if (bad) process.exit(1);
console.log(`[selftest] OK ${MUTANTS.length} 类坏实现全部必红`);
process.exit(failures ? 1 : 0);
