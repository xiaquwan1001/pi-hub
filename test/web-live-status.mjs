#!/usr/bin/env node
/**
 * web 活跃工作区细粒度增量（纯状态层 + groupHasActive 判据；不启浏览器，不联网）。
 *
 * 判据：`pi-hub-web/live-status.js` 的 applyLiveEvent / applyLiveSnapshot / applyLocalSessionStatus：
 *   ① live delta 只 patch 对应行/工作区 live 计数，组头 groupHasActive 随之真；重复同帧 3 次不漂（幂等）；
 *   ② live:false 帧清 live 集合并让该组 live 归 0（liveZeroPaths 供收敛兜底）；
 *   ③ live_sessions 快照 = 全量替换（快照外的旧 live 行必须置 false/lastStatus=done，幽灵 live 清掉）；
 *   ④ 未知工作区路径返回 unknownPaths（驱动节流兜底）；坏帧/空 id 不抛不改状态；
 *   ⑤ 本地 status/settled 只改状态不改 live 语义（settled → idle/done/isStreaming=false）。
 *
 * `--selftest`（阴性控制）：坏实现写进副本，同一套断言必须判红。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SELF), "..");
const WEB_DIR = process.env.PI_HUB_WEB_LIVE_DIR ? path.resolve(process.env.PI_HUB_WEB_LIVE_DIR) : path.resolve(REPO, "..", "pi-hub-web");
const SELFTEST = process.argv.includes("--selftest");

if (SELFTEST) {
  const base = fs.mkdtempSync(path.join(REPO, ".tmp-tests-web-live-selftest-"));
  const run = (name, mutate) => {
    const copy = path.join(base, name);
    fs.mkdirSync(copy, { recursive: true });
    for (const f of fs.readdirSync(WEB_DIR)) {
      if (!f.endsWith(".js")) continue;
      let text = fs.readFileSync(path.join(WEB_DIR, f), "utf8");
      if (f === "live-status.js") text = mutate(text);
      fs.writeFileSync(path.join(copy, f), text);
    }
    const res = spawnSync(process.execPath, [SELF], { env: { ...process.env, PI_HUB_WEB_LIVE_DIR: copy }, encoding: "utf8" });
    const red = res.status !== 0;
    console.log(`${red ? "PASS" : "FAIL"} selftest:${name}（坏实现必须判红） rc=${res.status}`);
    if (!red) console.log(res.stdout.split("\n").slice(-6).join("\n"));
    return red ? 0 : 1;
  };
  let bad = 0;
  bad += run("snapshot-keeps-stale-live", (t) =>
    t.replace('} else if (row.live || row.lastStatus === "running" || isBusy(row.status)) {', "} else if (false) {"),
  );
  bad += run("live-false-not-removed", (t) =>
    t.replace("  } else if (idx >= 0) {\n    list.splice(idx, 1);\n  }", "  } else if (idx >= 0) {\n    /* mutated: keep live row */\n  }"),
  );
  try {
    fs.rmSync(base, { recursive: true, force: true });
  } catch {}
  process.exit(bad ? 1 : 0);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const impl = await import(pathToFileURL(path.join(WEB_DIR, "live-status.js")).href);
const { applyLiveEvent, applyLiveSnapshot, applyLocalSessionStatus, normalizeLiveRow } = impl;
const { groupHasActive } = await import(pathToFileURL(path.join(WEB_DIR, "drawer.js")).href);

const mkState = () => ({
  sessionId: "s1",
  streaming: false,
  readAt: {},
  sessions: [
    { id: "s1", cwd: "/w/a", live: true, status: "idle", lastStatus: "done", updatedAt: "2026-12-16T00:00:00.000Z" },
    { id: "s2", cwd: "/w/b", live: false, status: null, lastStatus: "done", updatedAt: "2026-12-16T00:00:00.000Z" },
  ],
  workspaces: [
    { path: "/w/a", name: "a", sessions: 1, live: 1, lastUsedAt: "2026-12-16T00:00:00.000Z", inactive: false },
    { path: "/w/b", name: "b", sessions: 1, live: 0, lastUsedAt: "2026-12-16T00:00:00.000Z", inactive: false },
  ],
  liveSessions: [{ id: "s1", cwd: "/w/a", live: true, status: "idle", lastStatus: "done", isStreaming: false, isCompacting: false }],
});

// ① delta：s2 开跑 → 行/live 集合/工作区 live 计数/组头绿点同时变
let st = mkState();
const frame = { type: "session_live", id: "s2", cwd: "/w/b", live: true, status: "thinking", lastStatus: "running", isStreaming: true, isCompacting: false, updatedAt: "2026-12-16T01:00:00.000Z" };
const r1 = applyLiveEvent(st, frame);
check("delta 命中 s2 行", st.sessions[1].live === true && st.sessions[1].status === "thinking" && st.sessions[1].lastStatus === "running" && st.sessions[1].isStreaming === true);
check("delta 更新 liveSessions 与工作区 live 计数", st.liveSessions.some((r) => r.id === "s2") && st.workspaces[1].live === 1);
check("delta 返回受影响 path/id", r1.changed && r1.paths.has("/w/b") && r1.ids.has("s2"));
check("组头绿点：/w/b 变真、/w/a 保持真", groupHasActive({ cwd: "/w/a", rows: [st.sessions[0]] }, st) === true && groupHasActive({ cwd: "/w/b", rows: [st.sessions[1]] }, st) === true);

// 幂等：同帧再来 3 次，live 计数与集合不漂
for (let i = 0; i < 3; i++) applyLiveEvent(st, frame);
check("同帧重复 3 次幂等（liveSessions 不重复、计数不漂）", st.liveSessions.filter((r) => r.id === "s2").length === 1 && st.workspaces[1].live === 1);

// ② live:false 帧：清 live 行/集合 → 组 live=0 → liveZeroPaths
const offFrame = { type: "session_live", id: "s2", cwd: "/w/b", live: false, status: null, lastStatus: "done", isStreaming: false, isCompacting: false, reason: "reap" };
const r2 = applyLiveEvent(st, offFrame);
check("live:false 清行+集合+工作区计数", st.sessions[1].live === false && st.sessions[1].lastStatus === "done" && !st.liveSessions.some((r) => r.id === "s2") && st.workspaces[1].live === 0);
check("live:false 返回 liveZeroPaths（驱动 5s 收敛兜底）", r2.liveZeroPaths.includes("/w/b"));
check("组头绿点：/w/b 归假（组里无 live 行且 liveSessions 无它）", groupHasActive({ cwd: "/w/b", rows: [st.sessions[1]] }, st) === false);

// ③ 快照全量替换：幽灵 live + 快照外旧 live 行必须失活
st = mkState();
st.liveSessions.push({ id: "ghost", cwd: "/w/b", live: true, status: "running", lastStatus: "running" });
st.sessions.push({ id: "ghost", cwd: "/w/b", live: true, status: "running", lastStatus: "running", updatedAt: "2026-12-16T00:00:00.000Z" });
const r3 = applyLiveSnapshot(st, [{ id: "s1", cwd: "/w/a", status: "idle", lastStatus: "done", isStreaming: false, isCompacting: false, updatedAt: "2026-12-16T02:00:00.000Z" }]);
check("快照：live 集合被全量替换（幽灵/未在快照的 s2 都没了）", st.liveSessions.length === 1 && st.liveSessions[0].id === "s1");
check("快照：幽灵行失活（live=false, status=null, lastStatus=done）", st.sessions.find((x) => x.id === "ghost").live === false && st.sessions.find((x) => x.id === "ghost").lastStatus === "done");
check("快照：工作区 live 计数 recompute", st.workspaces[1].live === 0 && st.workspaces[0].live === 1);
check("快照返回受影响 ids 含失踪行/存活行", r3.changed && r3.ids.has("ghost") && r3.ids.has("s1"));

// ④ 未知路径 / 坏帧
st = mkState();
const ru = applyLiveEvent(st, { type: "session_live", id: "s9", cwd: "/w/never-loaded", live: true, status: "running", lastStatus: "running", isStreaming: true });
check("未知工作区路径返回 unknownPaths", ru.unknownPaths.includes("/w/never-loaded"));
const before = JSON.stringify(st);
const rb = applyLiveEvent(st, { type: "session_live", id: "", cwd: "/w/a", live: true });
check("空 id 帧忽略且不抛", rb.changed === false && JSON.stringify(st) === before);
check("normalizeLiveRow 坏值返回 null", normalizeLiveRow(null) === null && normalizeLiveRow({}) === null);

// ⑤ 本地 status/settled：只改状态，不改 live（registry 进程仍活）；settled → idle/done
st = mkState();
applyLocalSessionStatus(st, { id: "s1", status: "thinking", streaming: true });
check("本地 thinking：行/组 live 保持 true，lastStatus=running", st.sessions[0].live === true && st.sessions[0].status === "thinking" && st.sessions[0].lastStatus === "running" && st.liveSessions.some((r) => r.id === "s1"));
applyLocalSessionStatus(st, { id: "s1", status: "idle", streaming: false });
check("本地 settled：live 仍 true、status=idle、lastStatus=done、isStreaming=false", st.sessions[0].live === true && st.sessions[0].status === "idle" && st.sessions[0].lastStatus === "done" && st.sessions[0].isStreaming === false);

// ⑥ parked（pi-auto 联动字段）：透传/保留，组头仍算活跃
st = mkState();
applyLiveEvent(st, { type: "session_live", id: "s2", cwd: "/w/b", live: true, status: "idle", lastStatus: "done", isStreaming: false, isCompacting: false, parked: true });
check("delta 透传 parked:true 到行与 live 集合", st.sessions[1].parked === true && st.liveSessions.find((r) => r.id === "s2")?.parked === true);
applyLocalSessionStatus(st, { id: "s2", status: "idle", streaming: false });
check("本地 status 帧保留 parked（不被清零）", st.sessions[1].parked === true);
check("parked 会话仍算活跃（组头绿点不变）", groupHasActive({ cwd: "/w/b", rows: [st.sessions[1]] }, st) === true);
applyLiveSnapshot(st, [{ id: "s1", cwd: "/w/a", status: "idle", lastStatus: "done", parked: true }]);
check("快照透传 parked，并清掉不在快照行的 parked", st.sessions.find((x) => x.id === "s1").parked === true && st.sessions.find((x) => x.id === "s2").parked === false);
check("web 徽标/文案含「待唤醒」分支（drawer/live-status 两处）", ["drawer.js", "live-status.js"].every((f) => fs.readFileSync(path.join(WEB_DIR, f), "utf8").includes("待唤醒")));

// groupHasActive 空 cwd 永不 active（未分类组）
check("groupHasActive：空 cwd 恒 false", groupHasActive({ cwd: "", rows: [{ id: "s1", live: true }] }, st) === false);

if (failures) {
  console.log(`\nWEB-LIVE-STATUS: FAIL (${failures})`);
  process.exit(1);
}
console.log("\nWEB-LIVE-STATUS: PASS");
process.exit(0);
