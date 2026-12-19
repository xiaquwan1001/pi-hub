#!/usr/bin/env node
/**
 * restart-subagent-handoff-r1 P1+P2：
 *   - 杀前采集 `captureSubagentHandoff`（alive∧非终态、unknown 保留、只写 hasSessionFile、不写 resumable、短路/封顶/预算）；
 *   - 重启后复核 `recheckSubagentHandoff`（按 runId 直读 status.json、不过滤终态、verdict 闭合四值、resumable 只在复核期算）；
 *   - prompt 注入 `buildContinuePrompt`（无 handoff 逐字不变、≤2400 码点/≤8 条/单行 JSON 转义/workflow 硬性指引）；
 *   - `captureInterrupted` 行字段、`planResume` 透传、`markReady` 复核注入、`applyResume` 自定义 prompt 逐字不动、phase 状态机。
 *
 * 夹具全在 `<repo>/.tmp-tests/`（`PI_SUBAGENT_RUNS_DIR` 指过去）；**绝不读真实 `~/.cache/pi-tmp/...` run 根**。
 * `--selftest`：把 `src/` 复制到 tmp 后做坏样本变异，断言必须判红（阴控 N1..N13）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

delete process.env.PI_SUBAGENT_CHILD;
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TMP_BASE = path.join(REPO, ".tmp-tests");
fs.mkdirSync(TMP_BASE, { recursive: true });
const tmp = fs.mkdtempSync(path.join(TMP_BASE, "restart-handoff-"));
const RUNS = path.join(tmp, "runs");
const PROJ = path.join(tmp, "proj");
const CONFIG = path.join(tmp, "config");
fs.mkdirSync(PROJ, { recursive: true });
process.env.PI_SUBAGENT_RUNS_DIR = RUNS;
process.env.PI_HUB_CONFIG_DIR = CONFIG;
delete process.env.PI_HUB_RESUME_AFTER_RESTART;
delete process.env.PI_HUB_RESTART_ID;

const BOOT = (() => {
  try {
    return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
  } catch {
    return null;
  }
})();
const UUID = (n) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
const VERDICTS = new Set(["still_alive", "terminal", "interrupted", "unknown"]);

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};

const runsMod = await import(pathToFileURL(path.join(REPO, "src/subagent-runs.mjs")).href);
const adminMod = await import(pathToFileURL(path.join(REPO, "src/admin.mjs")).href);
const {
  captureSubagentHandoff,
  recheckSubagentHandoff,
  clearSubagentCaches,
  CAPTURE_IO_BUDGET_MS,
  CAPTURE_SESSION_JSONL_MAX_BYTES,
} = runsMod;
const {
  AdminControl,
  RESTART_RESUME_PROMPT,
  RESTART_HANDOFF_PROMPT_MAX,
  applyResume,
  buildContinuePrompt,
  planResume,
  readState,
  STATE_FILES,
  writeRestartIntent,
} = adminMod;

// ---------- 夹具 ----------
const SESSION_ID = UUID(1);
const SESSION_FILE = path.join(PROJ, `2026-12-19T00-00-00-000Z_${SESSION_ID}.jsonl`);
const mkSession = (file, runIds) => {
  const lines = runIds.map((id) =>
    JSON.stringify({
      type: "message",
      message: { role: "toolResult", toolName: "subagent", content: [{ type: "text", text: `subagent ${id} running` }] },
    }),
  );
  fs.writeFileSync(file, lines.join("\n") + "\n");
};
const marker = (id, ageMs = 0) => {
  fs.mkdirSync(path.join(RUNS, ".active-runs"), { recursive: true });
  const file = path.join(RUNS, ".active-runs", id);
  fs.writeFileSync(file, "");
  if (ageMs > 0) {
    const at = new Date(Date.now() - ageMs);
    fs.utimesSync(file, at, at);
  }
};
const writeRun = (id, status) => {
  const dir = path.join(RUNS, id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "status.json");
  fs.writeFileSync(file, typeof status === "string" ? status : JSON.stringify(status, null, 1));
  return dir;
};
const baseStatus = (id, over = {}) => ({
  lifecycleArtifactVersion: 3,
  runId: id,
  sessionId: SESSION_FILE,
  mode: "single",
  state: "running",
  pid: process.pid,
  bootId: BOOT ?? "unknown-boot",
  cwd: PROJ,
  startedAt: Date.UTC(2026, 11, 19, 9, 0, 0),
  lastUpdate: Date.UTC(2026, 11, 19, 9, 5, 0),
  outputFile: path.join(RUNS, id, "output-0.log"),
  artifactsDir: path.join(tmp, "artifacts"),
  steps: [{ agent: "worker", label: "demo-label", description: "[prompt redacted]" }],
  ...over,
});

const CHILD_FILE = path.join(PROJ, "child-run", "run-0", "session.jsonl");
fs.mkdirSync(path.dirname(CHILD_FILE), { recursive: true });
fs.writeFileSync(CHILD_FILE, "{}\n");

const R_LIVE = UUID(11);
const R_FAIL = UUID(12);
const R_UNK = UUID(13);
const R_OLD = UUID(14);
mkSession(SESSION_FILE, [R_LIVE, R_FAIL, R_UNK, R_OLD]);
writeRun(R_LIVE, baseStatus(R_LIVE, { steps: [{ agent: "worker", label: "live-label", sessionFile: CHILD_FILE }] }));
marker(R_LIVE);
writeRun(R_FAIL, baseStatus(R_FAIL, { state: "failed", steps: [{ agent: "worker", label: "old-failed" }] }));
marker(R_FAIL);
writeRun(R_UNK, baseStatus(R_UNK, { lifecycleArtifactVersion: 2, state: "weird-state", steps: [{ agent: "scout", label: "unk-label" }] }));
marker(R_UNK);
// 旧 mtime 的 marker + 活着 pid：不得凭 marker 年龄判死。
writeRun(R_OLD, baseStatus(R_OLD, { steps: [{ agent: "worker", label: "old-marker-live" }] }));
marker(R_OLD, 24 * 60 * 60 * 1000);

// 别的会话的 run（归属过滤）
const OTHER_SESSION = path.join(PROJ, `2026-12-19T00-00-00-000Z_${UUID(2)}.jsonl`);
const R_OTHER = UUID(15);
writeRun(R_OTHER, baseStatus(R_OTHER, { sessionId: OTHER_SESSION, steps: [{ agent: "worker", label: "other" }] }));
marker(R_OTHER);

// workflow 容器（无 child 落点 ⇒ 降级 1 条）+ 有 child 的容器
const R_WF_EMPTY = UUID(16);
writeRun(R_WF_EMPTY, baseStatus(R_WF_EMPTY, { mode: "workflow", steps: [{ agent: "worker", label: "wf-empty" }], workflowChildren: { children: [] } }));
marker(R_WF_EMPTY);
const R_WF = UUID(17);
const R_WF_CHILD = UUID(18);
const R_WF_CHILD_STEP = UUID(19);
writeRun(R_WF, baseStatus(R_WF, { mode: "workflow", steps: [{ agent: "worker", label: "wf-container" }], workflowChildren: { children: [{ runId: R_WF_CHILD }, { runId: R_WF_CHILD_STEP }] } }));
marker(R_WF);
// 真机形状：child 自身 mode 仍是 single，靠 parentWorkflowRunId 标出来源（status 级 / step 级两种）。
writeRun(R_WF_CHILD, baseStatus(R_WF_CHILD, { mode: "single", parentWorkflowRunId: R_WF, workflowKey: "task-1", steps: [{ agent: "worker", label: "wf-child", sessionFile: CHILD_FILE }] }));
marker(R_WF_CHILD);
writeRun(R_WF_CHILD_STEP, baseStatus(R_WF_CHILD_STEP, { mode: "single", steps: [{ agent: "worker", label: "wf-child-step", workflowKey: "task-2", parentWorkflowRunId: R_WF, sessionFile: CHILD_FILE }] }));
marker(R_WF_CHILD_STEP);
mkSession(SESSION_FILE, [R_LIVE, R_FAIL, R_UNK, R_OLD, R_WF_EMPTY, R_WF, R_WF_CHILD, R_WF_CHILD_STEP]);

if (process.argv.includes("--selftest")) {
  await runSelftest();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(failures === 0 ? "RESTART-HANDOFF SELFTEST: OK" : `RESTART-HANDOFF SELFTEST: ${failures} failure(s)`);
  process.exit(failures === 0 ? 0 : 1);
}

// ---------- 1) 采集 ----------
{
  // 规则 0：sessionFile 不存在 ⇒ 短路返回空，不读 .active-runs
  const DECOY = UUID(90);
  writeRun(DECOY, baseStatus(DECOY, { sessionId: OTHER_SESSION }));
  marker(DECOY);
  const short = captureSubagentHandoff(path.join(PROJ, `missing_${UUID(99)}.jsonl`), { root: RUNS });
  check("capture：不存在的 sessionFile 短路返回空（不列诱饵）", Array.isArray(short.items) && short.items.length === 0);
  fs.rmSync(path.join(RUNS, ".active-runs", DECOY), { force: true });
  fs.rmSync(path.join(RUNS, DECOY), { recursive: true, force: true });

  const cap = captureSubagentHandoff(SESSION_FILE, { root: RUNS });
  const ids = new Set(cap.items.map((x) => x.runId));
  check("capture：返回 {items,total,truncated,capHit}", Array.isArray(cap.items) && typeof cap.total === "number" && typeof cap.truncated === "boolean" && typeof cap.capHit === "boolean");
  check("capture：收活 run（pid 活 + bootId 对 + marker）", ids.has(R_LIVE));
  check("capture：未知状态保留为 unknown（不猜死）", ids.has(R_UNK) && cap.items.find((x) => x.runId === R_UNK)?.state === "unknown");
  check("capture：排除终态（含残留 marker）", !ids.has(R_FAIL));
  check("capture：别的会话 run 不收", !ids.has(R_OTHER));
  check("capture：marker 旧 mtime 但 pid 活 ⇒ 仍收（不凭年龄判死）", ids.has(R_OLD));
  check("capture：workflow 容器展开为 child（容器本身不计条目）", ids.has(R_WF_CHILD) && !ids.has(R_WF));
  check("capture：workflow 容器无 child 落点 ⇒ 1 条降级条目", ids.has(R_WF_EMPTY));
  const live = cap.items.find((x) => x.runId === R_LIVE);
  check(
    "capture：条目字段白名单（hasSessionFile/statusFile/outputFile/capturedAlive，无 resumable）",
    Boolean(live && live.agent === "worker" && live.label === "live-label" && live.hasSessionFile === true && live.capturedAlive === true && live.statusFile && live.outputFile) &&
      cap.items.every((x) => !Object.prototype.hasOwnProperty.call(x, "resumable")),
  );
  check("capture：排序 lastActivityAt 降序 + runId 升序", cap.items.every((x, i) => i === 0 || Date.parse(cap.items[i - 1].lastActivityAt ?? 0) >= Date.parse(x.lastActivityAt ?? 0)));
  check("capture：CAPTURE_IO_BUDGET_MS / CAPTURE_SESSION_JSONL_MAX_BYTES 导出为常数", CAPTURE_IO_BUDGET_MS === 1200 && CAPTURE_SESSION_JSONL_MAX_BYTES > 0);
}

// ---------- 1b) workflow 来源派生端到端（P1-1 正控）----------
{
  const cap = captureSubagentHandoff(SESSION_FILE, { root: RUNS });
  const byId = new Map(cap.items.map((x) => [x.runId, x]));
  check("capture：workflow child（status.parentWorkflowRunId）⇒ mode 派生为 workflow", byId.get(R_WF_CHILD)?.mode === "workflow", String(byId.get(R_WF_CHILD)?.mode));
  check("capture：workflow child（steps[].parentWorkflowRunId）⇒ mode 派生为 workflow", byId.get(R_WF_CHILD_STEP)?.mode === "workflow", String(byId.get(R_WF_CHILD_STEP)?.mode));
  check("capture：非 workflow 条目 mode 保持 single", byId.get(R_LIVE)?.mode === "single" && byId.get(R_OLD)?.mode === "single");
  const wfChildren = cap.items.filter((x) => x.runId === R_WF_CHILD || x.runId === R_WF_CHILD_STEP);
  const rechecked = recheckSubagentHandoff(wfChildren, { root: RUNS });
  check("recheck：workflow 来源经复核保留（mode=workflow）", rechecked.items.length === 2 && rechecked.items.every((x) => x.mode === "workflow" && VERDICTS.has(x.verdict)), JSON.stringify(rechecked.items.map((x) => [x.runId, x.mode, x.verdict])));
  const prompt = buildContinuePrompt({ base: RESTART_RESUME_PROMPT, handoff: { items: rechecked.items, total: rechecked.total, truncated: rechecked.truncated } });
  check("端到端（容器+child→capture→recheck→prompt）：必含 autoResume 硬性指引",
    prompt.includes("autoResume") && prompt.includes("先 subagent_status/subagent_agents 查") && prompt.includes("勿重复派发") && prompt.includes("以新 id 为准"));
  const nonWf = recheckSubagentHandoff(cap.items.filter((x) => x.mode !== "workflow"), { root: RUNS });
  const nonWfPrompt = buildContinuePrompt({ base: RESTART_RESUME_PROMPT, handoff: { items: nonWf.items, total: nonWf.total, truncated: nonWf.truncated } });
  check("端到端：仅非 workflow 条目经 capture→recheck→prompt 不带 autoResume 指引", nonWf.items.length > 0 && nonWfPrompt.includes("【pi:restart:resume:subagents】") && !nonWfPrompt.includes("autoResume"));
}

// ---------- 2) 采集截断 / IO 预算 / 降级 ----------
{
  const CROWD = path.join(tmp, "crowded");
  fs.mkdirSync(path.join(CROWD, "runs", ".active-runs"), { recursive: true });
  const sess = path.join(PROJ, `2026-12-19T00-00-00-000Z_${UUID(3)}.jsonl`);
  const many = Array.from({ length: 15 }, (_, i) => UUID(200 + i));
  mkSession(sess, many);
  many.forEach((id, i) => {
    const dir = path.join(CROWD, "runs", id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify(baseStatus(id, { sessionId: sess, lastUpdate: Date.UTC(2026, 11, 19, 9, 10 + i, 0) })));
    fs.writeFileSync(path.join(CROWD, "runs", ".active-runs", id), "");
  });
  process.env.PI_SUBAGENT_RUNS_DIR = path.join(CROWD, "runs");
  const capped = captureSubagentHandoff(sess, { root: path.join(CROWD, "runs"), limit: 8 });
  check("capture：超过 limit 截断 + truncated + total=15 + 稳定顺序", capped.items.length === 8 && capped.truncated === true && capped.total === 15 && capped.items[0].runId === many[14]);
  const zeroBudget = captureSubagentHandoff(sess, { root: path.join(CROWD, "runs"), budgetMs: 0 });
  check("capture：budgetMs=0 ⇒ 跳过并置 capHit:true（不抛）", zeroBudget.items.length === 0 && zeroBudget.capHit === true);

  const huge = path.join(PROJ, `2026-12-19T00-00-00-000Z_${UUID(4)}.jsonl`);
  fs.writeFileSync(huge, "");
  fs.truncateSync(huge, CAPTURE_SESSION_JSONL_MAX_BYTES + 1);
  const over = captureSubagentHandoff(huge, { root: path.join(CROWD, "runs") });
  check("capture：sessionFile 超过 CAPTURE_SESSION_JSONL_MAX_BYTES ⇒ 跳过 + capHit:true（不抛）", over.items.length === 0 && over.capHit === true);
  check("capture：sessionFile 为空文件 ⇒ 返回空（不抛）", captureSubagentHandoff(path.join(PROJ, "empty.jsonl"), { root: path.join(CROWD, "runs") }).items.length === 0);
  const numericNow = captureSubagentHandoff(sess, { root: path.join(CROWD, "runs"), now: Date.now() });
  check("capture：opts.now 支持数字（JSDoc 一致）", numericNow.items.length === 12 && numericNow.total === 15, JSON.stringify({ n: numericNow.items.length, total: numericNow.total }));
  // 自定义推进时钟：旧版 collectSessionRuns 无预算检查时会至少收 1 条再停，现在在循环内即截断。
  let ticks = 0;
  const steppedClock = () => {
    ticks += 500;
    return ticks;
  };
  const cut = captureSubagentHandoff(sess, { root: path.join(CROWD, "runs"), budgetMs: CAPTURE_IO_BUDGET_MS, now: steppedClock });
  check("capture：collectSessionRuns 内循环检查预算（分段中止置 capHit，不抛）", cut.capHit === true && cut.items.length === 0 && ticks > 0, JSON.stringify({ n: cut.items.length, capHit: cut.capHit, ticks }));
  process.env.PI_SUBAGENT_RUNS_DIR = RUNS;
}

// ---------- 3) 复核：verdict 闭合四值 / 不过滤终态 / resumable 只在复核期算 ----------
{
  const R_DEAD = UUID(21);
  const R_BOOT = UUID(22);
  const R_BAD = UUID(23);
  const R_PAUSED = UUID(24);
  const R_STOPPED = UUID(25);
  writeRun(R_DEAD, baseStatus(R_DEAD, { pid: 999999 }));
  writeRun(R_BOOT, baseStatus(R_BOOT, { pid: process.pid, bootId: "other-boot-id" }));
  writeRun(R_BAD, "{broken json");
  writeRun(R_PAUSED, baseStatus(R_PAUSED, { state: "paused", pid: 999999, steps: [{ agent: "worker", label: "p", sessionFile: CHILD_FILE }] }));
  writeRun(R_STOPPED, baseStatus(R_STOPPED, { state: "stopped", steps: [{ agent: "worker", label: "s", sessionFile: CHILD_FILE }] }));
  clearSubagentCaches();

  const captured = captureSubagentHandoff(SESSION_FILE, { root: RUNS });
  const rechecked = recheckSubagentHandoff(captured.items, { root: RUNS });
  const byId = new Map(rechecked.items.map((x) => [x.runId, x]));
  check("recheck：verdict 词表闭合四值", rechecked.items.every((x) => VERDICTS.has(x.verdict)), JSON.stringify(rechecked.items.map((x) => x.verdict)));
  check("recheck：活 run ⇒ still_alive", byId.get(R_LIVE)?.verdict === "still_alive");
  check("recheck：unknown 采集条目 ⇒ unknown + resumable=null", byId.get(R_UNK)?.verdict === "unknown" && byId.get(R_UNK)?.resumable === null);
  check("recheck：采集期无 resumable 字段（只有在复核后才有）", captured.items.every((x) => !Object.prototype.hasOwnProperty.call(x, "resumable")) && rechecked.items.every((x) => Object.prototype.hasOwnProperty.call(x, "resumable")));

  // 采集时 running，复核时被 stale reconciliation 改写成 failed ⇒ 必须保留 terminal + resumable=true
  fs.writeFileSync(
    path.join(RUNS, R_LIVE, "status.json"),
    JSON.stringify(baseStatus(R_LIVE, { state: "failed", steps: [{ agent: "worker", label: "live-label", sessionFile: CHILD_FILE, error: "runner exited" }] }), null, 1),
  );
  clearSubagentCaches();
  const recheckFailed = recheckSubagentHandoff([captured.items.find((x) => x.runId === R_LIVE)], { root: RUNS });
  const failedRe = recheckFailed.items[0];
  check(
    "recheck：不过滤终态（failed 条目保留）/ verdict=terminal / state=failed / resumable=true",
    Boolean(failedRe && failedRe.runId === R_LIVE && failedRe.verdict === "terminal" && failedRe.state === "failed" && failedRe.resumable === true),
    JSON.stringify(failedRe),
  );

  const four = recheckSubagentHandoff(
    [
      { runId: R_DEAD, hasSessionFile: true },
      { runId: R_BOOT, hasSessionFile: true },
      { runId: R_BAD, hasSessionFile: true },
      { runId: R_PAUSED, hasSessionFile: true },
      { runId: R_STOPPED, hasSessionFile: true },
    ],
    { root: RUNS },
  );
  const map4 = new Map(four.items.map((x) => [x.runId, x]));
  check("recheck：死 pid ⇒ interrupted", map4.get(R_DEAD)?.verdict === "interrupted");
  check("recheck：bootId 不符 ⇒ interrupted（不报 still_alive）", map4.get(R_BOOT)?.verdict === "interrupted");
  check("recheck：坏 status.json ⇒ unknown + resumable=null", map4.get(R_BAD)?.verdict === "unknown" && map4.get(R_BAD)?.resumable === null);
  check("recheck：paused + 有保存会话 ⇒ interrupted + resumable=true", map4.get(R_PAUSED)?.verdict === "interrupted" && map4.get(R_PAUSED)?.resumable === true);
  check("recheck：stopped 不称可续（resumable=false）", map4.get(R_STOPPED)?.verdict === "terminal" && map4.get(R_STOPPED)?.resumable === false);
}

// ---------- 4) buildContinuePrompt ----------
{
  const plain = buildContinuePrompt({ base: RESTART_RESUME_PROMPT, handoff: { items: [], total: 0, truncated: false } });
  check("prompt：无 handoff ⇒ 逐字节等于 RESTART_RESUME_PROMPT", plain === RESTART_RESUME_PROMPT);
  check("prompt：RESTART_RESUME_PROMPT 常量文本未被改（含主标签/子代理/重新派发/继续）",
    RESTART_RESUME_PROMPT.startsWith("【pi:restart:resume】") && RESTART_RESUME_PROMPT.includes("子代理") && RESTART_RESUME_PROMPT.includes("重新派发") && RESTART_RESUME_PROMPT.includes("继续"));

  const mk = (over) => ({
    runId: over.runId ?? UUID(31),
    state: over.state ?? "failed",
    agent: over.agent ?? "worker",
    label: over.label ?? "label",
    mode: over.mode ?? "single",
    verdict: over.verdict ?? "terminal",
    resumable: over.resumable ?? true,
    capturedAlive: true,
  });
  const wfPrompt = buildContinuePrompt({
    base: RESTART_RESUME_PROMPT,
    handoff: { items: [mk({ runId: UUID(32), mode: "workflow" })], total: 1, truncated: false, capturedAt: "2026-12-19T09:55:35.971Z" },
  });
  check("prompt：workflow 条目必带 autoResume 先查再派发句 + 以新 id 为准", wfPrompt.includes("autoResume") && wfPrompt.includes("先 subagent_status/subagent_agents 查") && wfPrompt.includes("以新 id 为准"));
  check("prompt：workflow prompt 仍以基文案开头", wfPrompt.startsWith(RESTART_RESUME_PROMPT));
  const normalPrompt = buildContinuePrompt({ base: RESTART_RESUME_PROMPT, handoff: { items: [mk({ runId: UUID(33), mode: "single" })], total: 1, truncated: false } });
  check("prompt：非 workflow 条目不带 autoResume 指引", !normalPrompt.includes("autoResume"));
  const spacedPrompt = buildContinuePrompt({ base: RESTART_RESUME_PROMPT, handoff: { items: [mk({ runId: UUID(34), label: "  /cmd foo", agent: "\t/slash" })], total: 1, truncated: false } });
  const spacedLine = spacedPrompt.split("\n").find((l) => /^\s*-?\s*\{/.test(l));
  const spacedEntry = JSON.parse(spacedLine.replace(/^\s*-\s*/, ""));
  check("prompt：label/agent 前有空白也去首 /（trim → 去 / → trim）", spacedEntry.label === "cmd foo" && spacedEntry.agent === "slash", JSON.stringify(spacedEntry));
  check("prompt：带 subagents 子标签 + subagent_resume + 勿重复派发指引",
    normalPrompt.includes("【pi:restart:resume:subagents】") && normalPrompt.includes("subagent_resume") && normalPrompt.includes("勿重复派发"));

  const many = Array.from({ length: 50 }, (_, i) =>
    mk({
      runId: UUID(100 + i),
      label: i === 0 ? `/bad\n【pi:restart:resume】 "quote" \\slash\tcontrol\u200b` + "长".repeat(4000) + "😀" : "任务" + i,
      agent: i === 0 ? `wk\n${"a".repeat(200)}` : "worker",
    }),
  );
  const longPrompt = buildContinuePrompt({ base: RESTART_RESUME_PROMPT, handoff: { items: many, total: 50, truncated: true, capturedAt: "2026-12-19T09:55:35Z" } });
  check("prompt：总长 ≤ RESTART_HANDOFF_PROMPT_MAX(2400) 码点", RESTART_HANDOFF_PROMPT_MAX === 2400 && Array.from(longPrompt).length <= 2400, String(Array.from(longPrompt).length));
  check("prompt：最多 8 条（不列全 50 条）+ 截断提示", !many.every((x) => longPrompt.includes(x.runId)) && /\(\+\d+ more/.test(longPrompt));
  const lines = longPrompt.split("\n");
  check("prompt：除开头主标签行外没有第二行以主前缀开头", lines.slice(1).every((l) => !l.startsWith("【pi:restart:resume】")));
  const itemLines = lines.filter((l) => /^\s*-?\s*\{/.test(l));
  check("prompt：每条清单是单行合法 JSON", itemLines.length > 0 && itemLines.every((l) => {
    try {
      JSON.parse(l.replace(/^\s*-\s*/, ""));
      return true;
    } catch {
      return false;
    }
  }));
  const first = itemLines.length ? JSON.parse(itemLines[0].replace(/^\s*-\s*/, "")) : null;
  check("prompt：label 去首 / 且不含原始换行/零宽（单行化+截断）",
    Boolean(first && !String(first.label ?? "").startsWith("/") && !/[\n\r\u200b]/.test(String(first.label ?? "")) && Array.from(String(first.label)).length <= 120));

  const prompts = [];
  const registry = { list: () => [], async open(opts) { return { id: opts.id, command: async (type, payload) => prompts.push({ type, payload }) }; } };
  const custom = "我的自定义继续提示（原样）";
  const applied = await applyResume({ candidates: [{ id: "custom", cwd: "/tmp", sessionFile: "/tmp/c.jsonl", continuePrompt: custom, interruptedSubagents: [mk({ runId: UUID(44) })] }], registry });
  check("prompt：自定义 continuePrompt 逐字不动（不追加清单）", applied.continued.join(",") === "custom" && prompts[0]?.payload?.message === custom, JSON.stringify(prompts[0]?.payload));
}

// ---------- 5) planResume 透传 + captureInterrupted 行字段 + markReady 复核注入 + phase 状态机 ----------
{
  // 恢复 R_LIVE 为 running（第 3 节曾把它改写成 failed 验复核），保证采集期能收到
  fs.writeFileSync(
    path.join(RUNS, R_LIVE, "status.json"),
    JSON.stringify(baseStatus(R_LIVE, { steps: [{ agent: "worker", label: "live-label", sessionFile: CHILD_FILE }] }), null, 1),
  );
  clearSubagentCaches();
  const liveSession = { id: SESSION_ID, cwd: PROJ, name: "会话", sessionFile: SESSION_FILE, isStreaming: true };
  const prompts = [];
  let openMode = "ok";
  const registry = {
    list: () => [liveSession],
    async open(opts) {
      return {
        id: opts.id,
        command: async (type, payload) => {
          if (openMode === "fail") throw new Error("negative-control: prompt failed");
          prompts.push({ id: opts.id, type, payload });
        },
      };
    },
  };
  const fixedNow = Date.parse("2026-12-19T10:00:00.000Z");
  const control = new AdminControl({
    configDir: CONFIG,
    registry,
    version: "1.0.0",
    startedAt: new Date(fixedNow).toISOString(),
    env: { PI_HUB_RESUME_AFTER_RESTART: "1" },
    now: () => fixedNow,
    spawnImpl: () => ({ on() {}, unref() {} }),
    exitSoon: () => {},
    log: () => {},
  });

  writeRestartIntent(CONFIG, { source: "cli", resume: true, now: fixedNow });
  const capturedRows = control.captureInterrupted({ reason: "SIGTERM" });
  const row = capturedRows[0];
  check("captureInterrupted：行内 additive 字段齐全（重启用）",
    Array.isArray(row?.interruptedSubagents) && Number.isInteger(row?.interruptedSubagentsTotal) && row?.interruptedSubagentsTruncated === false &&
      typeof row?.interruptedSubagentsCapHit === "boolean" && row?.interruptedSubagentsCapturedAt === new Date(fixedNow).toISOString() && row?.subagentHandoff?.phase === "captured",
    JSON.stringify({ total: row?.interruptedSubagentsTotal, n: row?.interruptedSubagents?.length, phase: row?.subagentHandoff?.phase }));
  check("captureInterrupted：采集条目里不含 resumable", (row?.interruptedSubagents ?? []).every((x) => !Object.prototype.hasOwnProperty.call(x, "resumable")));
  const snapFile = path.join(CONFIG, STATE_FILES.interrupted);
  check("captureInterrupted：interrupted.json 仍 0600", (fs.statSync(snapFile).mode & 0o777) === 0o600);

  const snap = readState(CONFIG, STATE_FILES.interrupted);
  const plan = planResume({ interrupted: snap.sessions, enabled: true, configDir: CONFIG });
  check("planResume：候选行透传 interruptedSubagents / subagentHandoff",
    plan.candidates.length === 1 && Array.isArray(plan.candidates[0].interruptedSubagents) && plan.candidates[0].interruptedSubagents.length > 0 &&
      plan.candidates[0].subagentHandoff?.phase === "captured",
    JSON.stringify({ n: plan.candidates[0]?.interruptedSubagents?.length }));

  // 模拟重启后 stale reconciliation：被采集的活 run 改写成 failed
  fs.writeFileSync(
    path.join(RUNS, R_LIVE, "status.json"),
    JSON.stringify(baseStatus(R_LIVE, { state: "failed", steps: [{ agent: "worker", label: "live-label", sessionFile: CHILD_FILE, error: "runner exited" }] }), null, 1),
  );
  clearSubagentCaches();
  const ready = await control.markReady({ host: "127.0.0.1", port: 6768 });
  const msg = prompts[0]?.payload?.message ?? "";
  check("markReady：恢复并投 1 条继续提示（含复核清单）", ready.resumed === 1 && prompts.length === 1, JSON.stringify(ready));
  check("markReady：prompt = 基文案 + subagents 子标签 + failed 复核条目（terminal/resumable=true）+ subagent_resume",
    msg.startsWith(RESTART_RESUME_PROMPT) && msg.includes("【pi:restart:resume:subagents】") && msg.includes(R_LIVE) && msg.includes('"state":"failed"') && msg.includes('"verdict":"terminal"') && msg.includes('"resumable":true') && msg.includes("subagent_resume"),
    msg.slice(0, 400));
  const afterRows = control.interruptedRows();
  check("markReady：写回 subagentHandoff.phase=delivered + 透传 interruptedSubagents", afterRows[0]?.subagentHandoff?.phase === "delivered" && afterRows[0]?.interruptedSubagents?.length > 0, JSON.stringify(afterRows[0]?.subagentHandoff));
  check("markReady：interrupted.json 行仍保留 captured 清单（不带 resumable）", (readState(CONFIG, STATE_FILES.interrupted).sessions[0]?.interruptedSubagents ?? []).every((x) => !Object.prototype.hasOwnProperty.call(x, "resumable")));

  // prompt 失败 ⇒ phase=failed（同快照再跑可重试仍由既有 alreadyNotified 语义决定）
  const CONFIG2 = path.join(tmp, "config2");
  const control2 = new AdminControl({
    configDir: CONFIG2,
    registry,
    version: "1.0.0",
    startedAt: new Date(fixedNow).toISOString(),
    env: { PI_HUB_RESUME_AFTER_RESTART: "1" },
    now: () => fixedNow,
    spawnImpl: () => ({ on() {}, unref() {} }),
    exitSoon: () => {},
    log: () => {},
  });
  writeRestartIntent(CONFIG2, { source: "cli", resume: true, now: fixedNow });
  control2.captureInterrupted({ reason: "SIGTERM" });
  clearSubagentCaches();
  openMode = "fail";
  prompts.length = 0;
  const ready2 = await control2.markReady({});
  check("markReady：prompt 失败 ⇒ continueSkipped=prompt_failed + phase=failed（continueNotified 保持 false）",
    ready2.continueSkipped === 1 && ready2.continued === 0 && control2.interruptedRows()[0]?.subagentHandoff?.phase === "failed" && control2.interruptedRows()[0]?.continueNotified === false,
    JSON.stringify({ ready: ready2, phase: control2.interruptedRows()[0]?.subagentHandoff?.phase }));
  openMode = "ok";
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures === 0 ? "RESTART-HANDOFF: OK" : `RESTART-HANDOFF: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);

// ---------- --selftest：坏样本变异，断言必须判红 ----------
async function runSelftest() {
  const SRC = path.join(REPO, "src");
  const copySrc = () => {
    const dir = fs.mkdtempSync(path.join(TMP_BASE, "rh-mut-"));
    fs.cpSync(SRC, path.join(dir, "src"), { recursive: true });
    fs.cpSync(path.join(REPO, "package.json"), path.join(dir, "package.json"));
    const nm = path.join(REPO, "node_modules");
    if (fs.existsSync(nm)) fs.symlinkSync(nm, path.join(dir, "node_modules"), "dir");
    return dir;
  };
  const mutate = async (name, edits, probe) => {
    const dir = copySrc();
    try {
      for (const { file, from, to } of edits) {
        const target = path.join(dir, "src", file);
        const source = fs.readFileSync(target, "utf8");
        if (source.split(from).length !== 2) throw new Error(`锚点不唯一/不存在：${name} ${file} ${JSON.stringify(from.slice(0, 80))}`);
        fs.writeFileSync(target, source.replace(from, to));
      }
      const mRuns = await import(pathToFileURL(path.join(dir, "src/subagent-runs.mjs")).href);
      const mAdmin = await import(pathToFileURL(path.join(dir, "src/admin.mjs")).href);
      const caught = await probe({ runs: mRuns, admin: mAdmin });
      check(`阴控 ${name}：断言判红（坏实现被抓到）`, caught === true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  const mkEntry = (over = {}) => ({
    runId: over.runId ?? UUID(31),
    state: over.state ?? "failed",
    agent: "worker",
    label: over.label ?? "label",
    mode: over.mode ?? "single",
    verdict: "terminal",
    resumable: true,
    capturedAlive: true,
  });

  // N1：去掉「排除终态」过滤
  await mutate(
    "N1 采集不排除终态",
    [{ file: "subagent-runs.mjs", from: "      if (TERMINAL_STATES.has(String(capState).toLowerCase())) continue;", to: "      if (false) continue;" }],
    ({ runs }) => runs.captureSubagentHandoff(SESSION_FILE, { root: RUNS }).items.some((x) => x.runId === R_FAIL),
  );

  // N2：把 unknown 当 dead（不列出）
  await mutate(
    "N2 unknown 被当死丢弃",
    [{ file: "subagent-runs.mjs", from: "      const capState = runState(status, boot);", to: "      const capState = runState(status, boot);\n      if (capState === \"unknown\") continue;" }],
    ({ runs }) => !runs.captureSubagentHandoff(SESSION_FILE, { root: RUNS }).items.some((x) => x.runId === R_UNK),
  );

  // N3：去掉 prompt 总长/条数封顶
  await mutate(
    "N3 去掉 prompt 条数/总长封顶",
    [
      { file: "admin.mjs", from: "  const maxItems = Math.min(items.length, RESTART_HANDOFF_PROMPT_MAX_ITEMS);", to: "  const maxItems = items.length;" },
      { file: "admin.mjs", from: "    if (Array.from(candidate).length > RESTART_HANDOFF_PROMPT_MAX) break;", to: "    if (false) break;" },
      { file: "admin.mjs", from: "  return chars.length > RESTART_HANDOFF_PROMPT_MAX ? chars.slice(0, RESTART_HANDOFF_PROMPT_MAX).join(\"\") : prompt;", to: "  return prompt;" },
    ],
    ({ admin }) => {
      const many = Array.from({ length: 50 }, (_, i) => mkEntry({ runId: UUID(300 + i), label: "任务" + i }));
      return Array.from(admin.buildContinuePrompt({ base: RESTART_RESUME_PROMPT, handoff: { items: many, total: 50, truncated: true } })).length > 2400;
    },
  );

  // N4：去掉单行化/转义/去首 /
  await mutate(
    "N4 去掉 label 单行化/去首 /",
    [{ file: "admin.mjs", from: "function handoffText(value, max) {\n  if (typeof value !== \"string\") return null;", to: "function handoffText(value, max) {\n  if (typeof value !== \"string\") return null;\n  return value;" }],
    ({ admin }) => {
      const prompt = admin.buildContinuePrompt({ base: RESTART_RESUME_PROMPT, handoff: { items: [mkEntry({ label: "/bad\nline\u200b" })], total: 1, truncated: false } });
      const line = prompt.split("\n").find((l) => l.startsWith("- "));
      const parsed = JSON.parse(line.slice(2));
      return String(parsed.label).startsWith("/") || /[\n\r\u200b]/.test(String(parsed.label));
    },
  );

  // N5：用 marker 年龄判死
  await mutate(
    "N5 marker 年龄参与判死",
    [{
      file: "subagent-runs.mjs",
      from: "      const captureAlive = marker && !provablyDead(status, boot);",
      to: "      const captureAlive = marker && !provablyDead(status, boot) && (() => { try { return Date.now() - fs.statSync(path.join(root, ACTIVE_DIR, runId)).mtimeMs < 1000; } catch { return true; } })();",
    }],
    ({ runs }) => !runs.captureSubagentHandoff(SESSION_FILE, { root: RUNS }).items.some((x) => x.runId === R_OLD),
  );

  // N6：自定义 prompt 被覆盖（追加清单）
  await mutate(
    "N6 自定义 prompt 被覆盖",
    [{ file: "admin.mjs", from: "      const message = custom ?? buildContinuePrompt({ base: RESTART_RESUME_PROMPT, handoff });", to: "      const message = buildContinuePrompt({ base: RESTART_RESUME_PROMPT, handoff });" }],
    async ({ admin }) => {
      const prompts = [];
      const registry = { list: () => [], async open(opts) { return { id: opts.id, command: async (type, payload) => prompts.push(payload) }; } };
      await admin.applyResume({ candidates: [{ id: "c", cwd: "/tmp", sessionFile: "/tmp/c.jsonl", continuePrompt: "自定义", interruptedSubagents: [mkEntry()] }], registry });
      return prompts[0]?.message !== "自定义";
    },
  );

  // N7：采集抛错改为向上抛（captureInterrupted 不再降级）
  await mutate(
    "N7 采集抛错向上抛",
    [
      { file: "subagent-runs.mjs", from: "export function captureSubagentHandoff(sessionFile, opts = {}) {\n  const root = opts.root ?? runsRoot();", to: "export function captureSubagentHandoff(sessionFile, opts = {}) {\n  const root = opts.root ?? runsRoot();\n  throw new Error(\"selftest-boom\");" },
      { file: "admin.mjs", from: "      } catch {\n        // 采集失败绝不抛（与 captureInterrupted 既有「写失败只返回 false」同一精神）。\n        handoff = { items: [], total: 0, truncated: false, capHit: false };\n      }", to: "      } catch (err) {\n        throw err;\n      }" },
    ],
    ({ admin }) => {
      const control = new admin.AdminControl({
        configDir: path.join(tmp, "mut-config"),
        registry: { list: () => [{ id: SESSION_ID, cwd: PROJ, name: "n", sessionFile: SESSION_FILE, isStreaming: true }], open: async () => ({}) },
        version: "1.0.0",
        startedAt: new Date().toISOString(),
        env: {},
        now: () => Date.now(),
        spawnImpl: () => ({ on() {}, unref() {} }),
        exitSoon: () => {},
        log: () => {},
      });
      try {
        control.captureInterrupted({ reason: "SIGTERM" });
        return false; // 不抛 = 降级成功（预期行为），坏实现不该这样
      } catch {
        return true;
      }
    },
  );

  // N8：二次判活忽略 bootId
  const R_BOOT_MUT = UUID(22);
  writeRun(R_BOOT_MUT, baseStatus(R_BOOT_MUT, { pid: process.pid, bootId: "other-boot-id" }));
  clearSubagentCaches();
  await mutate(
    "N8 复核忽略 bootId",
    [{ file: "subagent-runs.mjs", from: "  if (pidAlive(status.pid, boot) === true && bootMatches(status, boot)) {", to: "  if (pidAlive(status.pid, boot) === true) {" }],
    ({ runs }) => {
      const out = runs.recheckSubagentHandoff([{ runId: R_BOOT_MUT, hasSessionFile: true }], { root: RUNS });
      return out.items[0]?.verdict !== "interrupted";
    },
  );

  // N10：复核期复用「排除终态」过滤
  await mutate(
    "N10 复核丢弃终态条目",
    [{ file: "subagent-runs.mjs", from: "    const { state, verdict } = recheckVerdict(status, boot);", to: "    const { state, verdict } = recheckVerdict(status, boot);\n    if (verdict === \"terminal\") continue;" }],
    ({ runs }) => !runs.recheckSubagentHandoff([{ runId: R_FAIL, hasSessionFile: true }], { root: RUNS }).items.some((x) => x.runId === R_FAIL && x.verdict === "terminal"),
  );

  // N11：workflow 条目省掉 autoResume 指引句
  await mutate(
    "N11 workflow 条目缺 autoResume 指引",
    [{ file: "admin.mjs", from: "    if (entry.mode === \"workflow\") block += `\\n  ↳ ${WORKFLOW_AUTO_RESUME_HINT}`;", to: "    if (false) block += `\\n  ↳ ${WORKFLOW_AUTO_RESUME_HINT}`;" }],
    ({ admin }) => {
      const prompt = admin.buildContinuePrompt({ base: RESTART_RESUME_PROMPT, handoff: { items: [mkEntry({ mode: "workflow" })], total: 1, truncated: false } });
      return !prompt.includes("autoResume");
    },
  );

  // N12：sessionFile 不存在时仍继续扫描 .active-runs
  const DECOY2 = UUID(91);
  const missingSess = path.join(PROJ, `2026-12-19T00-00-00-000Z_${UUID(92)}.jsonl`);
  writeRun(DECOY2, baseStatus(DECOY2, { sessionId: missingSess }));
  marker(DECOY2);
  await mutate(
    "N12 不短路读取 .active-runs",
    [
      { file: "subagent-runs.mjs", from: "    if (!sessionStat || !sessionStat.isFile() || sessionStat.size === 0) return empty;", to: "    /* mutant: no short-circuit */" },
      { file: "subagent-runs.mjs", from: "    if (sessionStat.size > CAPTURE_SESSION_JSONL_MAX_BYTES) return { ...empty, capHit: true };", to: "    if (sessionStat && sessionStat.size > CAPTURE_SESSION_JSONL_MAX_BYTES) return { ...empty, capHit: true };" },
    ],
    ({ runs }) => runs.captureSubagentHandoff(missingSess, { root: RUNS }).items.some((x) => x.runId === DECOY2),
  );
  fs.rmSync(path.join(RUNS, ".active-runs", DECOY2), { force: true });
  fs.rmSync(path.join(RUNS, DECOY2), { recursive: true, force: true });

  // N13：child 条目不听 parentWorkflowRunId 来源（真实主路径丢 workflow 身份）
  await mutate(
    "N13 workflow 来源不派生",
    [{
      file: "subagent-runs.mjs",
      from: "  if (isWorkflowDerived(status)) return \"workflow\";\n  return typeof status?.mode === \"string\" && status.mode ? status.mode : null;",
      to: "  return typeof status?.mode === \"string\" && status.mode ? status.mode : null;",
    }],
    ({ runs, admin }) => {
      const cap = runs.captureSubagentHandoff(SESSION_FILE, { root: RUNS });
      const child = cap.items.find((x) => x.runId === R_WF_CHILD);
      if (!child || child.mode === "workflow") return false; // 变异未生效/仍派生 ⇒ 正控没红
      const re = runs.recheckSubagentHandoff([child], { root: RUNS });
      const prompt = admin.buildContinuePrompt({ base: RESTART_RESUME_PROMPT, handoff: { items: re.items, total: re.total, truncated: re.truncated } });
      return !prompt.includes("autoResume");
    },
  );
}
