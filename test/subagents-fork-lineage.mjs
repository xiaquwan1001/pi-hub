#!/usr/bin/env node
/**
 * 显式 fork 的子代理血缘兼容 + 有活跃子代理时的 fork 护栏（S5）。
 *
 * 判据（PLAN hub-rewind-tree-r1 §1 S5）：
 * - run 归属接受 owner ∈ 当前会话及祖先链（pi 会话头 `parentSession` + hub `handoff-lineage.hubParentOf`，
 *   深度上限防环）；fork 出的子会话仍看得到父会话的 run（summary/active/agents）；
 * - `childSessionOf` 允许子会话文件落在当前或任一祖先 sessionRoot 内（仍保留越界拒绝与 UUID runId 校验）；
 * - 完全无血缘的陌生会话仍看不到别人的 run（防成「谁都能认领」）；
 * - `POST /v1/sessions/:id/fork` 有活跃子代理时先回 409 `busy` + hint（避免 pi-subagents 确认框 30 s 超时）；
 *   无活跃子代理时行为不变。
 *
 * 夹具全在 `REPO/.tmp-tests/`（`PI_SUBAGENT_RUNS_DIR` + `PI_CODING_AGENT_SESSION_DIR` 指过去），绝不读真实
 * run 目录；不 spawn 真 pi。`--selftest` 三组坏样本：归属改回 exact id / 路径限制改回只认当前 root /
 * 删掉越界检查 —— 必须各自变红。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.join(HERE, "..");
const SRC = path.join(HUB, "src");
const PKG = path.join(HUB, "package.json");
const SELFTEST = process.argv.includes("--selftest");

const TMP_BASE = path.join(HUB, ".tmp-tests");
fs.mkdirSync(TMP_BASE, { recursive: true });
const tmp = fs.mkdtempSync(path.join(TMP_BASE, "subagents-fork-lineage-"));
const RUNS = path.join(tmp, "runs");
const SESSIONS = path.join(tmp, "sessions");
const PROJECT = path.join(SESSIONS, "--tmp-proj--");
const OUTSIDE = path.join(tmp, "outside");
for (const dir of [RUNS, PROJECT, OUTSIDE, path.join(tmp, "config"), path.join(tmp, "uploads")]) fs.mkdirSync(dir, { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
process.env.PI_CODING_AGENT_SESSION_DIR = SESSIONS;
process.env.PI_SUBAGENT_RUNS_DIR = RUNS;
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;

const uuid = (n) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
const P1 = uuid(1); // 父会话
const F1 = uuid(2); // 显式 fork 子会话（pi 头 parentSession = P1 文件）
const F2 = uuid(3); // 显式 fork 子会话（只有 hub 血缘 handoffs.json，没有头 parentSession）
const G1 = uuid(4); // 陌生会话（无任何血缘）
const CHILD_A = uuid(5);
const ESCAPE_CHILD = uuid(6);
const RUN_A = uuid(11);
const RUN_B = uuid(12);
const RUN_ESC = uuid(13);

const NOW = Date.UTC(2026, 11, 15, 4, 0, 0);
const stamp = new Date(NOW).toISOString().replace(/[:.]/g, "-");
const parentFile = path.join(PROJECT, `${stamp}_${P1}.jsonl`);
const f1File = path.join(PROJECT, `${stamp}_${F1}.jsonl`);
const f2File = path.join(PROJECT, `${stamp}_${F2}.jsonl`);
const g1File = path.join(PROJECT, `${stamp}_${G1}.jsonl`);
const parentRoot = parentFile.replace(/\.jsonl$/, "");
const childFileA = path.join(parentRoot, RUN_A, "run-0", "session.jsonl");
const escapeFile = path.join(OUTSIDE, "session.jsonl");

const toolResult = (id) => ({
  type: "message",
  id,
  timestamp: new Date(NOW + 1000).toISOString(),
  message: {
    role: "toolResult",
    toolCallId: "call_0",
    toolName: "subagent",
    isError: false,
    content: [{ type: "text", text: `Status target: active runs\n\n- ${RUN_A}\n complete\n- ${RUN_B}\n running\n- ${RUN_ESC}\n complete` }],
  },
});
const writeJsonl = (file, lines) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  return file;
};

writeJsonl(parentFile, [
  { type: "session", id: P1, cwd: "/tmp/proj", timestamp: new Date(NOW).toISOString() },
  toolResult("p1"),
]);
writeJsonl(f1File, [
  { type: "session", id: F1, cwd: "/tmp/proj", parentSession: parentFile, timestamp: new Date(NOW).toISOString() },
  toolResult("f1"),
]);
writeJsonl(f2File, [
  { type: "session", id: F2, cwd: "/tmp/proj", timestamp: new Date(NOW).toISOString() },
  toolResult("f2"),
]);
writeJsonl(g1File, [
  { type: "session", id: G1, cwd: "/tmp/proj", timestamp: new Date(NOW).toISOString() },
  toolResult("g1"),
]);
writeJsonl(childFileA, [
  { type: "session", id: CHILD_A, cwd: "/tmp/proj", parentSession: parentFile, timestamp: new Date(NOW).toISOString() },
  { type: "message", id: "c1", timestamp: new Date(NOW + 1000).toISOString(), message: { role: "user", content: [{ type: "text", text: "子会话提问" }] } },
]);
writeJsonl(escapeFile, [
  { type: "session", id: ESCAPE_CHILD, cwd: "/tmp/proj", parentSession: parentFile, timestamp: new Date(NOW).toISOString() },
  { type: "message", id: "e1", timestamp: new Date(NOW + 1000).toISOString(), message: { role: "user", content: [{ type: "text", text: "越界文件" }] } },
]);

function writeRun(runId, status, steps) {
  const dir = path.join(RUNS, runId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify({ ...status, runId, cwd: "/tmp/proj", startedAt: NOW, lastUpdate: NOW, steps }, null, 1));
}
writeRun(RUN_A, { state: "complete", sessionId: parentFile }, [{ agent: "worker", label: "lane S", status: "complete", sessionFile: childFileA }]);
writeRun(RUN_B, { state: "running", sessionId: parentFile }, [{ agent: "worker", label: "running", status: "running" }]);
writeRun(RUN_ESC, { state: "complete", sessionId: parentFile }, [{ agent: "worker", status: "complete", sessionFile: escapeFile }]);

const ACTIVE_DIR = path.join(RUNS, ".active-runs");
const ACTIVE_MARKER = path.join(ACTIVE_DIR, RUN_B);
fs.mkdirSync(ACTIVE_DIR, { recursive: true });
fs.writeFileSync(ACTIVE_MARKER, "");

const sessionsMod = await import(pathToFileURL(path.join(SRC, "sessions-index.mjs")).href);
sessionsMod.invalidateSessionScan();
const { linkFork } = await import(pathToFileURL(path.join(SRC, "handoff-lineage.mjs")).href);
// hub 自己的 fork 血缘（F2 没有 pi 头 parentSession，只能靠 handoffs.json 认父）
linkFork(P1, F2);

/** 假 live 会话：只实现 forkSession 用到的面。 */
function makeForkSession(id, sessionFile, { newId = `${id}-forked` } = {}) {
  const calls = [];
  const emitted = [];
  const session = {
    id,
    name: "父会话",
    cwd: "/tmp/proj",
    model: null,
    status: "idle",
    isStreaming: false,
    isCompacting: false,
    firstUserText: null,
    lastActivity: Date.now(),
    startedAt: Date.now(),
    state: { sessionName: "父会话" },
    closed: false,
    calls,
    emitted,
    rekeyCalls: 0,
    snapshot() {
      return { id: session.id, name: session.name, cwd: session.cwd, model: null, status: session.status, sessionFile, sessionName: session.state.sessionName };
    },
    async command(name, payload) {
      calls.push({ name, payload });
      if (name === "fork") return { text: "第一问" };
      if (name === "get_state") return { sessionId: newId, sessionFile: null, sessionName: "父会话 · 分支", cwd: session.cwd, model: { provider: "p", id: "m" } };
      if (name === "set_session_name") return {};
      return {};
    },
    rekey(patch) {
      session.rekeyCalls += 1;
      const old = session.id;
      Object.assign(session, patch);
      return old;
    },
    emit(ev) {
      emitted.push(ev);
    },
    stop() {},
  };
  return session;
}

async function runAssertions({ server, runs }) {
  const results = [];
  const ok = (name, pass, detail = "") => results.push({ name, ok: Boolean(pass), detail: String(detail ?? "") });
  const ids = (list) => (list ?? []).map((a) => a.runId).sort().join(",");
  const expectedIds = [RUN_A, RUN_B, RUN_ESC].sort().join(",");
  const ownsExact = (sessionId, owner) => owner === sessionId;

  // ---------- 1. 原会话：基线不变 ----------
  {
    runs.clearSubagentCaches();
    const base = runs.subagentSummary(parentFile, { force: true });
    ok("父会话基线：total=3 active=1", base.total === 3 && base.active === 1 && base.session === P1, JSON.stringify(base));
    ok("父会话 childSessionOf 仍按当前 sessionRoot 解析", runs.childSessionOf(parentFile, RUN_A)?.childSessionId === CHILD_A, JSON.stringify(runs.childSessionOf(parentFile, RUN_A)));
    ok("父会话 childSessionOf 越界仍拒", runs.childSessionOf(parentFile, RUN_ESC) === null, String(runs.childSessionOf(parentFile, RUN_ESC)));
  }

  // ---------- 1b. steerable：父会话直接拥有的 run 可操作；fork/继承来的 run 仅展示不可操作 ----------
  {
    runs.clearSubagentCaches();
    const parentAgents = runs.subagentSummary(parentFile, { force: true, agents: true });
    ok(
      "父会话直接拥有的 run：steerable=true 且 ownerSessionId=P1",
      parentAgents.agents.length === 3 && parentAgents.agents.every((a) => a.steerable === true && a.ownerSessionId === P1),
      JSON.stringify(parentAgents.agents.map((a) => [a.runId, a.steerable, a.ownerSessionId])),
    );
  }

  // ---------- 2. pi 头 parentSession 的 fork 子会话：看到父会话 run + 解析父 root 的子会话 ----------
  {
    runs.clearSubagentCaches();
    const summary = runs.subagentSummary(f1File, { force: true, agents: true });
    ok(
      "fork 子会话（头 parentSession）看到父会话 run：total=3 active=1 ids 一致",
      summary.session === F1 && summary.total === 3 && summary.active === 1 && ids(summary.agents) === expectedIds,
      JSON.stringify({ session: summary.session, total: summary.total, active: summary.active, ids: ids(summary.agents) }),
    );
    ok(
      "（坏样本自证：exact-id 归属下 F1 会一个 run 都看不到）",
      summary.total > 0 && !ownsExact(F1, P1),
      `total=${summary.total} exact=${ownsExact(F1, P1)}`,
    );
    ok(
      "fork 子会话继承来的 run：仍可见但 steerable=false 且 ownerSessionId=P1（不猜同进程 succession）",
      summary.agents.length === 3 && summary.agents.every((a) => a.steerable === false && a.ownerSessionId === P1),
      JSON.stringify(summary.agents.map((a) => [a.runId, a.steerable, a.ownerSessionId])),
    );
    ok(
      "fork 子会话 childSessionOf 解析到父 sessionRoot 内的子会话（RUN_A → CHILD_A）",
      runs.childSessionOf(f1File, RUN_A)?.childSessionId === CHILD_A,
      JSON.stringify(runs.childSessionOf(f1File, RUN_A)),
    );
    ok(
      "fork 子会话 agents[].childSessionId：RUN_A 解析成功、越界 RUN_ESC 仍为 null",
      summary.agents.find((a) => a.runId === RUN_A)?.childSessionId === CHILD_A &&
        summary.agents.find((a) => a.runId === RUN_ESC)?.childSessionId === null,
      JSON.stringify(summary.agents.map((a) => [a.runId, a.childSessionId])),
    );
    ok(
      "fork 子会话越界仍拒：RUN_ESC sessionFile 在任一祖先 root 之外 ⇒ null",
      runs.childSessionOf(f1File, RUN_ESC) === null,
      String(runs.childSessionOf(f1File, RUN_ESC)),
    );
    ok(
      "路径段注入防线不变：非 UUID runId ⇒ null",
      runs.childSessionOf(f1File, "../outside") === null && runs.childSessionOf(f1File, "session.jsonl") === null,
      "runId 形状校验",
    );
  }

  // ---------- 3. 只有 hub 血缘（handoffs.json）的 fork 子会话 ----------
  {
    runs.clearSubagentCaches();
    const summary = runs.subagentSummary(f2File, { force: true, agents: true });
    ok(
      "hub 血缘 fork 子会话（无头 parentSession）同样看到父会话 run",
      summary.session === F2 && summary.total === 3 && summary.active === 1 && ids(summary.agents) === expectedIds,
      JSON.stringify({ session: summary.session, total: summary.total, active: summary.active, ids: ids(summary.agents) }),
    );
    ok(
      "hub 血缘 fork 子会话继承来的 run 一律 steerable=false（ownerSessionId=P1）",
      summary.agents.length === 3 && summary.agents.every((a) => a.steerable === false && a.ownerSessionId === P1),
      JSON.stringify(summary.agents.map((a) => [a.runId, a.steerable, a.ownerSessionId])),
    );
    ok(
      "hub 血缘 fork 子会话 childSessionOf 仍能解析父 root 的子会话",
      runs.childSessionOf(f2File, RUN_A)?.childSessionId === CHILD_A,
      JSON.stringify(runs.childSessionOf(f2File, RUN_A)),
    );
  }

  // ---------- 4. 无血缘陌生会话：不能认领别人的 run ----------
  {
    runs.clearSubagentCaches();
    const stranger = runs.subagentSummary(g1File, { force: true, agents: true });
    ok("无血缘会话不认领 P1 的 run（total=0）", stranger.total === 0 && stranger.active === 0, JSON.stringify({ total: stranger.total, active: stranger.active }));
    ok("无血缘会话 childSessionOf 不越界到 P1 root（null）", runs.childSessionOf(g1File, RUN_A) === null, String(runs.childSessionOf(g1File, RUN_A)));
  }

  // ---------- 5. HTTP + fork 护栏 ----------
  const hub = server.createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
  const address = await hub.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { authorization: `Bearer ${hub.token}`, "content-type": "application/json" };
  try {
    sessionsMod.invalidateSessionScan();
    const subRes = await fetch(`${base}/v1/subagents?session=${F1}&agents=1`, { headers });
    const subBody = await subRes.json();
    ok(
      "GET /v1/subagents?session=F1&agents=1 → 200，含父会话 run 且子会话 id 可解析",
      subRes.status === 200 && subBody.total === 3 && subBody.active === 1 && subBody.agents.find((a) => a.runId === RUN_A)?.childSessionId === CHILD_A,
      `${subRes.status} ${JSON.stringify({ total: subBody.total, active: subBody.active })}`,
    );
    ok(
      "GET /v1/subagents?session=F1&agents=1 的 agent 带 additive steerable=false / ownerSessionId=P1",
      Array.isArray(subBody.agents) && subBody.agents.every((a) => a.steerable === false && a.ownerSessionId === P1),
      JSON.stringify(subBody.agents?.map((a) => [a.runId, a.steerable, a.ownerSessionId])),
    );

    // 有活跃子代理（RUN_B marker）⇒ fork 409 busy + hint，零 fork RPC
    let seq = 0;
    const fakeId = `s-fork-guard-${(seq += 1)}`;
    const blocked = makeForkSession(fakeId, f1File);
    hub.registry.live.set(fakeId, blocked);
    const forkBlocked = await fetch(`${base}/v1/sessions/${fakeId}/fork`, { method: "POST", headers, body: JSON.stringify({ entryId: "u1" }) });
    const blockedBody = await forkBlocked.json();
    ok(
      "有活跃子代理时 fork → 409 busy + 中文 hint（提到回滚/子代理）",
      forkBlocked.status === 409 &&
        blockedBody?.error?.code === "busy" &&
        /回滚|子代理/.test(blockedBody?.error?.hint ?? "") &&
        blocked.calls.filter((c) => c.name === "fork").length === 0 &&
        blocked.rekeyCalls === 0,
      `${forkBlocked.status} ${JSON.stringify(blockedBody)} calls=${blocked.calls.map((c) => c.name).join(",")}`,
    );
    hub.registry.live.delete(fakeId);

    // 无活跃子代理 ⇒ 行为不变（201 正常 fork）；临时摘掉 marker，finally 复原
    fs.rmSync(ACTIVE_MARKER, { force: true });
    runs.clearSubagentCaches();
    try {
      const openId = `s-fork-open-${(seq += 1)}`;
      const allowed = makeForkSession(openId, f1File);
      hub.registry.live.set(openId, allowed);
      const forkAllowed = await fetch(`${base}/v1/sessions/${openId}/fork`, { method: "POST", headers, body: JSON.stringify({ entryId: "u1" }) });
      const allowedBody = await forkAllowed.json();
      ok(
        "无活跃子代理 ⇒ fork 照旧 201（anchor=entryId），零回归",
        forkAllowed.status === 201 &&
          allowedBody.anchor === "entryId" &&
          allowedBody.text === "第一问" &&
          allowed.calls.filter((c) => c.name === "fork").length === 1 &&
          allowed.rekeyCalls === 1,
        `${forkAllowed.status} ${JSON.stringify(allowedBody)} calls=${allowed.calls.map((c) => c.name).join(",")}`,
      );
      hub.registry.live.delete(openId);
      hub.registry.live.delete(`${openId}-forked`);
    } finally {
      fs.writeFileSync(ACTIVE_MARKER, "");
      runs.clearSubagentCaches();
    }
  } finally {
    try {
      await hub.close?.();
    } catch {
      /* ignore */
    }
  }
  return results;
}

const MUTANTS = [
  {
    name: "归属改回 exact id（不再认祖先链）",
    edits: [{ file: "subagent-runs.mjs", find: "const owns = (owner) => owner === null || ancestry.ids.has(owner);", replace: "const owns = (owner) => owner === null || owner === parentSessionIdOf(sessionFile);" }],
  },
  {
    name: "childSessionOf 路径限制改回只认当前 sessionRoot",
    edits: [{ file: "subagent-runs.mjs", find: "if (!roots.some((prefix) => file.startsWith(prefix))) continue;", replace: "if (!file.startsWith(`${sessionRootOf(parentFile)}${path.sep}`)) continue;" }],
  },
  {
    name: "删掉越界检查（不校验子会话文件前缀）",
    edits: [{ file: "subagent-runs.mjs", find: "if (!roots.some((prefix) => file.startsWith(prefix))) continue;", replace: "if (false) continue;" }],
  },
  {
    name: "steerable 恒 true（继承来的 run 也标可操作）",
    edits: [
      {
        file: "subagent-runs.mjs",
        find: "const steerable = ownerSessionId !== null && ownerSessionId === session;",
        replace: "const steerable = true;",
      },
    ],
  },
];

async function loadMutant(mutant, index) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `pi-hub-subagents-fork-lineage-mut-${index}-`));
  fs.cpSync(SRC, path.join(root, "src"), { recursive: true });
  fs.copyFileSync(PKG, path.join(root, "package.json"));
  const modules = path.join(SRC, "..", "node_modules");
  if (fs.existsSync(modules)) fs.symlinkSync(modules, path.join(root, "node_modules"), "dir");
  for (const { file, find, replace } of mutant.edits) {
    const target = path.join(root, "src", file);
    const source = fs.readFileSync(target, "utf8");
    if (source.split(find).length !== 2) {
      fs.rmSync(root, { recursive: true, force: true });
      throw new Error(`坏样本锚点不唯一/不存在：${mutant.name} ← ${file}`);
    }
    fs.writeFileSync(target, source.replace(find, replace));
  }
  const runs = await import(pathToFileURL(path.join(root, "src", "subagent-runs.mjs")).href);
  const server = await import(pathToFileURL(path.join(root, "src", "server.mjs")).href);
  return { pair: { runs, server }, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

async function selftest() {
  let bad = 0;
  const realPair = {
    runs: await import(pathToFileURL(path.join(SRC, "subagent-runs.mjs")).href),
    server: await import(pathToFileURL(path.join(SRC, "server.mjs")).href),
  };
  const real = await runAssertions(realPair);
  const baselineRed = real.filter((r) => !r.ok);
  if (baselineRed.length) {
    console.error("[selftest] FAIL 真实实现已经是红的");
    for (const r of baselineRed) console.error(`  - ${r.name} — ${r.detail}`);
    bad += 1;
  } else {
    console.log(`[selftest] 真实实现 ${real.length} 条断言全绿（坏样本才有意义）`);
  }
  for (const [i, mutant] of MUTANTS.entries()) {
    let loaded = null;
    try {
      loaded = await loadMutant(mutant, i);
      const failed = (await runAssertions(loaded.pair)).filter((r) => !r.ok);
      if (failed.length) {
        console.log(`[selftest] OK ${mutant.name} → 红（${failed.length} 条失败：${failed.map((r) => r.name).slice(0, 2).join(" / ")}）`);
      } else {
        console.error(`[selftest] FAIL ${mutant.name} → 仍绿`);
        bad += 1;
      }
    } catch (err) {
      console.error(`[selftest] FAIL ${mutant.name} → ${err?.message ?? err}`);
      bad += 1;
    } finally {
      loaded?.cleanup();
    }
  }
  return bad;
}

let exitCode = 0;
try {
  if (SELFTEST) {
    exitCode = (await selftest()) === 0 ? 0 : 1;
  } else {
    const results = await runAssertions({
      runs: await import(pathToFileURL(path.join(SRC, "subagent-runs.mjs")).href),
      server: await import(pathToFileURL(path.join(SRC, "server.mjs")).href),
    });
    for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
    const failures = results.filter((r) => !r.ok).length;
    console.log(failures === 0 ? `SUBAGENTS-FORK-LINEAGE: OK（${results.length} 条断言）` : `SUBAGENTS-FORK-LINEAGE: ${failures} FAILURE(S)`);
    assert.equal(failures, 0);
    exitCode = 0;
  }
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
process.exit(exitCode);
