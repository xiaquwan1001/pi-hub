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
const WEB_DIR = process.env.PI_HUB_WEB_LIVE_DIR ? path.resolve(process.env.PI_HUB_WEB_LIVE_DIR) : path.resolve(REPO, "packages", "web");
const SELFTEST = process.argv.includes("--selftest");

if (SELFTEST) {
  const base = fs.mkdtempSync(path.join(REPO, ".tmp-tests-web-live-selftest-"));
  const run = (name, mutate, target = "live-status.js") => {
    const copy = path.join(base, name);
    fs.mkdirSync(copy, { recursive: true });
    for (const f of fs.readdirSync(WEB_DIR)) {
      if (!f.endsWith(".js")) continue;
      let text = fs.readFileSync(path.join(WEB_DIR, f), "utf8");
      if (f === target) text = mutate(text);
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
  // ⑦ U4 阴控 ①：陈旧 parked 盖过 active（旧形状）⇒ active+parked 的断言必红
  bad += run("stale-parked-wins", (t) =>
    t.replace(
      'const liveness = !live ? null : busy ? "active" : explicitLiveness ?? (ev.parked === true ? "parked" : "inactive");',
      'const liveness = !live ? null : explicitLiveness ?? (ev.parked === true ? "parked" : busy ? "active" : "inactive");',
    ),
  );
  // ⑦ U4 阴控 ②：不消费服务端 liveness 增量（只看旧 parked 布尔）⇒ liveness 增量断言必红
  bad += run("ignore-liveness-field", (t) =>
    t.replace(
      'const explicitLiveness = rawLiveness === "active" || rawLiveness === "parked" || rawLiveness === "inactive" ? rawLiveness : null;',
      "const explicitLiveness = null;",
    ),
  );
  // ⑦ U4 阴控 ③：徽标文案不看 liveness（回到只看 streaming/parked 的旧形状）⇒ 徽标断言必红
  bad += run(
    "owner-unavailable-as-not-running",
    (t) => t.replace('  if (peek?.ownerUnavailable === true) return "ownerUnavailable";\n', ""),
    "model-status.js",
  );
  bad += run(
    "badge-ignores-liveness",
    (t) =>
      t.replace(
        '  if (row?.live) {\n    const liveness = liveLivenessOf(row);\n    if (liveness === "active") return t("modelStatus.generating");\n    if (liveness === "parked") return t("modelStatus.parked");\n    return t("modelStatus.idle");\n  }',
        '  if (row?.live) {\n    if (row.parked === true) return t("modelStatus.parked");\n    return t("modelStatus.idle");\n  }',
      ),
    "model-status.js",
  );
  // ⑧ §1.2c 阴控 ①：待唤醒/不活跃又算活跃（回到旧 groupHasActive live 即活跃）⇒ 组头转圈断言必红
  bad += run(
    "parked-counts-active",
    (t) =>
      t.replace(
        "function rowActive(row) {\n  return rowIsBusy(row) || liveLivenessOf(row) === \"active\";\n}",
        "function rowActive(row) {\n  return Boolean(row?.live) || rowIsBusy(row);\n}",
      ),
    "model-indicator.js",
  );
  // ⑧ §1.2c 阴控 ②：绿点优先级压过活跃（旧「绿点表示活跃」形状）⇒ 组头指示器断言必红
  bad += run(
    "unread-beats-active",
    (t) =>
      t.replace(
        '  if (groupHasActive(group, ctx)) return "streaming";\n  if (groupHasUnread(group, ctx)) return "unread";',
        '  if (groupHasUnread(group, ctx)) return "unread";\n  if (groupHasActive(group, ctx)) return "streaming";',
      ),
    "model-indicator.js",
  );
  // ⑧ 阴控 ③（用户 2026-12-17 追加）：会话行复活 leading .session-mark（前置转圈/缩进回归）⇒ 断言必红
  bad += run(
    "session-mark-revived",
    (t) =>
      t.replace(
        "item.append(body, rowMore);",
        'const mark = document.createElement("span"); mark.className = "session-mark"; item.append(mark, body, rowMore);',
      ),
    "drawer.js",
  );
  // ⑨ dispatch-r13 U4 阴控 ①：状态快照行缺 live 字段时不补齐 / lastStatus 不看 isStreaming
  bad += run(
    "snapshot-row-laststatus-ignores-streaming",
    (t) =>
      t.replace(
        '      : isStreaming || isCompacting || isBusy(status) ? "running" : "done")',
        '      : isBusy(status) ? "running" : "done")',
      ),
    "live-status.js",
  );
  // ⑨ U4 阴控 ②：live 快照每次都宣称 changed（不再幂等）⇒ 相同快照 changed=false 断言必红
  bad += run(
    "snapshot-not-idempotent",
    (t) => t.replace("  result.changed = prevSigs !== nextSigs;", "  result.changed = true;"),
    "live-status.js",
  );
  // ⑨ U4 阴控 ③：本地 status 忙时不再补进 live 集合 ⇒ 行不在列表的当前会话组头无法转圈
  bad += run(
    "local-status-skips-live-set",
    (t) => t.replace("  if (trackedLive) {", "  if (false) {"),
    "live-status.js",
  );
  // ⑨ U4 阴控 ④：整表渲染传回残缺 ctx（丢 liveSessions/streaming）⇒ 首屏组头只看行数据的断言必红
  bad += run(
    "drawer-render-drops-live-ctx",
    (t) => t.replace("const indicator = groupIndicator(group, state);", "const indicator = groupIndicator(group, { readAtMs: state.readAt, currentId: state.sessionId });"),
    "drawer.js",
  );
  // ⑨ U4 阴控 ⑤：status 事件 busy 不看 isStreaming/isCompacting（边界重放帧误判空闲）⇒ 源码断言必红
  bad += run(
    "status-busy-ignores-isstreaming",
    (t) => t.replace(' || ev.isStreaming === true || ev.isCompacting === true;', ";"), 
    "app.js",
  );
  // ⑩ dispatch-r13 W-LIVE 阴控：全局流必须登录即建（只靠会话流/peek.follow 建流必红）
  bad += run(
    "global-stream-not-started-at-login",
    (t) => t.replace("net.connectGlobalStream();", ""),
    "app.js",
  );
  // ⑪ 2026-12-23 未读复亮回归阴控：
  //  ① 退回无条件覆盖 updatedAt（旧实现）⇒ 「只读帧不推 updatedAt / 不复亮绿点」必红；
  //  ② 过度修复（永不接受 updatedAt）⇒ 「真实轮次收口必须点亮绿点」必红；
  //  ③ markRead 退回只用 Date.now()（不钳制 row.updatedAt）⇒ 源码/纯函数断言必红。
  bad += run(
    "live-frame-always-bumps-updatedAt",
    (t) =>
      t.replace(
        '  if (norm.updatedAt && String(norm.updatedAt) > String(row.updatedAt ?? "") && (wasBusy || nextBusy || settledToDone)) {',
        '  if (norm.updatedAt && String(norm.updatedAt) > String(row.updatedAt ?? "")) {',
      ),
    "live-status.js",
  );
  bad += run(
    "never-accepts-content-time",
    (t) =>
      t.replace(
        '  if (norm.updatedAt && String(norm.updatedAt) > String(row.updatedAt ?? "") && (wasBusy || nextBusy || settledToDone)) {',
        '  if (false) {',
      ),
    "live-status.js",
  );
  bad += run(
    "mark-read-no-clock-clamp",
    (t) =>
      t.replace(
        "  state.readAt = allReadAt(state.readAt, [{ id, updatedAt: row?.updatedAt }], Date.now());",
        "  state.readAt[id] = Date.now();",
      ),
    "sessions.js",
  );
  bad += run(
    "global-stream-stopped-on-readonly-peek",
    (t) => t.replace("  stopStream();\n  // 只读/无流打开", "  stopStream(); stopGlobalStream();\n  // 只读/无流打开"),
    "sessions.js",
  );
  bad += run(
    "polling-gated-by-session-stream",
    (t) => t.replace("    if (state.globalStreamUp) return;", "    if (state.stream) return;"),
    "sessions.js",
  );
  bad += run(
    "global-stream-wrong-endpoint",
    (t) => t.replace('endpointPath("global-events")', 'endpointPath("session-events", { id: "x" })'),
    "net.js",
  );
  bad += run(
    "global-stream-crosses-session-frames",
    (t) => t.replace("dispatchStreamFrame(payload, { globalOnly: true })", "dispatchStreamFrame(payload, { globalOnly: false })"),
    "net.js",
  );
  bad += run(
    "global-frame-dedupe-removed",
    (t) => t.replace("  if (seen !== undefined && now - seen < GLOBAL_FRAME_DEDUP_MS) return;", "  if (false) return;"),
    "net.js",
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
const statusMod = await import(pathToFileURL(path.join(WEB_DIR, "model-status.js")).href);
const { liveLivenessOf, sessionBadgeText, rowIsBusy, allReadAt, newestUnreadIdsByWorkspace, sessionRuntimeStatus, sessionRuntimeView } = statusMod;
const { groupHasActive, groupIndicator, groupHasUnread } = await import(pathToFileURL(path.join(WEB_DIR, "drawer.js")).href);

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

// Ⓐ LIVE-1R：归属未知（ownerUnavailable）顶栏状态不是未运行/空闲，文案走 i18n
{
  const peek = { live: false, ownerUnavailable: true };
  const view = sessionRuntimeView({ peek });
  check("LIVE-1R 顶栏：ownerUnavailable ⇒ 归属未知（不是 notRunning/idle，dot 仍可见）", sessionRuntimeStatus({ peek }) === "ownerUnavailable" && view.state === "ownerUnavailable" && view.text === "归属未知" && view.dotClass !== "dot idle" && view.dotClass !== "dot off");
  check("LIVE-1R 顶栏：未标 ownerUnavailable 时仍按旧口径 notRunning/未运行", sessionRuntimeStatus({ peek: { live: false } }) === "notRunning" && sessionRuntimeView({ peek: { live: false } }).text === "未运行");
}

// ① delta：s2 开跑 → 行/live 集合/工作区 live 计数/组头绿点同时变
let st = mkState();
const frame = { type: "session_live", id: "s2", cwd: "/w/b", live: true, status: "thinking", lastStatus: "running", isStreaming: true, isCompacting: false, updatedAt: "2026-12-16T01:00:00.000Z" };
const r1 = applyLiveEvent(st, frame);
check("delta 命中 s2 行", st.sessions[1].live === true && st.sessions[1].status === "thinking" && st.sessions[1].lastStatus === "running" && st.sessions[1].isStreaming === true);
check("delta 更新 liveSessions 与工作区 live 计数", st.liveSessions.some((r) => r.id === "s2") && st.workspaces[1].live === 1);
check("delta 返回受影响 path/id", r1.changed && r1.paths.has("/w/b") && r1.ids.has("s2"));
check("组头活跃：/w/b（thinking）变 true；/w/a 仅 live idle 不算活跃（§1.2c 待唤醒/空闲不转圈）", groupHasActive({ cwd: "/w/a", rows: [st.sessions[0]] }, st) === false && groupHasActive({ cwd: "/w/b", rows: [st.sessions[1]] }, st) === true);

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
// dispatch-r12 §1.2c：待唤醒（idle+parked）不算活跃（组头不转圈）；绿点只表示已完成未读
st.readAt = { s2: Date.parse("2030-01-01T00:00:00.000Z") };
check("待唤醒（idle+parked）不算活跃（组头不转圈）", groupHasActive({ cwd: "/w/b", rows: [st.sessions[1]] }, st) === false && groupIndicator({ cwd: "/w/b", rows: [st.sessions[1]] }, st) === "none");
applyLiveSnapshot(st, [{ id: "s1", cwd: "/w/a", status: "idle", lastStatus: "done", parked: true }]);
check("快照透传 parked，并清掉不在快照行的 parked", st.sessions.find((x) => x.id === "s1").parked === true && st.sessions.find((x) => x.id === "s2").parked === false);
check(
  "web 徽标/文案的「待唤醒」分支单一真源在 model-status.js（drawer.js / live-status.js 都调 sessionBadgeText，不再各写一份）",
  fs.readFileSync(path.join(WEB_DIR, "model-status.js"), "utf8").includes("待唤醒") &&
    ["drawer.js", "live-status.js"].every((f) => fs.readFileSync(path.join(WEB_DIR, f), "utf8").includes("sessionBadgeText(")),
);

// ⑦ 判活细粒度状态（dispatch-r12 U4 / PLAN §1.2）：active|parked|inactive + 旧服务端只有 parked 时兼容
{
  // 新服务端：liveness 三态增量直接消费
  st = mkState();
  applyLiveEvent(st, { type: "session_live", id: "s2", cwd: "/w/b", live: true, status: "running", lastStatus: "running", isStreaming: true, isCompacting: false, liveness: "active" });
  check("U4 delta 消费 liveness:active（行 + live 集合）", st.sessions[1].liveness === "active" && st.liveSessions.find((r) => r.id === "s2")?.liveness === "active");
  applyLiveEvent(st, { type: "session_live", id: "s2", cwd: "/w/b", live: true, status: "idle", lastStatus: "done", isStreaming: false, isCompacting: false, parked: false, liveness: "parked" });
  check("U4 delta 消费 liveness:parked（idle + parked）", st.sessions[1].liveness === "parked" && st.sessions[1].parked === true);

  // 活状态不因陈旧 parked 显示「待唤醒」（U4 的原始 bug）：busy/active 时 liveness 一律 active
  const stale = normalizeLiveRow({ id: "s3", cwd: "/w/c", live: true, status: "idle", isStreaming: true, parked: true, liveness: "parked" });
  check(
    "U4 陈旧 parked:true + isStreaming ⇒ liveness=active 且 parked=false（运行中不判待唤醒）",
    stale.liveness === "active" && stale.parked === false,
    JSON.stringify({ liveness: stale.liveness, parked: stale.parked }),
  );
  const staleThinking = normalizeLiveRow({ id: "s4", cwd: "/w/c", live: true, status: "thinking", parked: true });
  check("U4 旧服务端（只有 parked 布尔）+ status=thinking ⇒ liveness=active/parked=false", staleThinking.liveness === "active" && staleThinking.parked === false);
  // 旧服务端兼容：只有 parked 布尔时派生 parked / inactive
  const legacyParked = normalizeLiveRow({ id: "s5", cwd: "/w/c", live: true, status: "idle", packed: false, parked: true });
  check("U4 旧服务端只有 parked:true（idle）⇒ liveness=parked（兼容）", legacyParked.liveness === "parked" && legacyParked.parked === true);
  const legacyIdle = normalizeLiveRow({ id: "s6", cwd: "/w/c", live: true, status: "idle", parked: false });
  check("U4 旧服务端 idle 无 parked ⇒ liveness=inactive 且 parked=false", legacyIdle.liveness === "inactive" && legacyIdle.parked === false);

  // 快照：liveness 透传 + 快照外的行清掉 liveness（不留陈旧 active/parked）
  st = mkState();
  st.sessions[1].live = true;
  st.sessions[1].liveness = "parked";
  st.sessions[1].parked = true;
  applyLiveSnapshot(st, [{ id: "s1", cwd: "/w/a", status: "idle", lastStatus: "done", isStreaming: false, isCompacting: false, parked: false, liveness: "inactive" }]);
  check(
    "U4 快照透传 liveness，并把不在快照里的行 liveness 清成 null",
    st.sessions.find((x) => x.id === "s1").liveness === "inactive" && st.sessions.find((x) => x.id === "s2").liveness === null,
    JSON.stringify({ s1: st.sessions.find((x) => x.id === "s1").liveness, s2: st.sessions.find((x) => x.id === "s2").liveness }),
  );

  // 本地 status 帧：thinking + 旧 parked ⇒ active（不判待唤醒）；settled ⇒ 不再 active、不假称 parked
  st = mkState();
  st.sessions[0].parked = true;
  st.sessions[0].liveness = "parked";
  applyLocalSessionStatus(st, { id: "s1", status: "thinking", streaming: true });
  check("U4 本地 thinking + 旧 parked ⇒ liveness=active / parked=false", st.sessions[0].liveness === "active" && st.sessions[0].parked === false, JSON.stringify({ l: st.sessions[0].liveness, p: st.sessions[0].parked }));
  applyLocalSessionStatus(st, { id: "s1", status: "idle", streaming: false });
  check("U4 本地 settled ⇒ liveness 收敛到 inactive（不再宣称 active，也不假称 parked）", st.sessions[0].liveness === "inactive" && st.sessions[0].parked === false, JSON.stringify({ l: st.sessions[0].liveness, p: st.sessions[0].parked }));

  // 徽标文案（单一真源 sessionBadgeText / liveLivenessOf）
  const badge = (row, streaming = false) => sessionBadgeText(row, { streaming, time: "12:00" });
  check(
    "U4 徽标：streaming/active 优先「生成中」（即便带 parked）",
    badge({ live: true, isStreaming: true, parked: true, liveness: "parked" }) === "生成中" &&
      badge({ live: true, status: "running", parked: true }) === "生成中" &&
      badge({ live: true, status: "idle", liveness: "active" }) === "生成中",
  );
  check(
    "U4 徽标：idle + parked ⇒「待唤醒」；idle + inactive（live 空闲）⇒「空闲」（不再叫运行中）",
    badge({ live: true, status: "idle", lastStatus: "done", parked: true, liveness: "parked" }) === "待唤醒" &&
      badge({ live: true, status: "idle", lastStatus: "done", parked: false, liveness: "inactive" }) === "空闲",
  );
  check(
    "U4 徽标：非 live 的 inactive 行 ⇒「不活跃」（U1），其余回落到时间",
    badge({ live: false, inactive: true }) === "不活跃" && badge({ live: false, inactive: false }) === "12:00",
  );
  check(
    "U4 liveLivenessOf / rowIsBusy 可单测（纯函数导出）",
    liveLivenessOf({ live: true, status: "compacting" }) === "active" &&
      rowIsBusy({ live: true, lastStatus: "running" }) === true &&
      liveLivenessOf({ live: false }) === null,
  );
}

// ⑧ dispatch-r12 §1.2c：双端状态展示统一（组头蓝转圈/绿点未读、固定 gutter 缩进、徽标文案）
{
  const drawerSrc = fs.readFileSync(path.join(WEB_DIR, "drawer.js"), "utf8");
  const liveSrc = fs.readFileSync(path.join(WEB_DIR, "live-status.js"), "utf8");
  const statusSrc = fs.readFileSync(path.join(WEB_DIR, "model-status.js"), "utf8");
  const cssSrc = fs.readFileSync(path.join(WEB_DIR, "style.css"), "utf8");
  const minute = 60_000;
  const iso = (ms) => new Date(ms).toISOString();
  const now = Date.parse("2026-12-16T12:00:00.000Z");
  const row = (id, extra = {}) => ({
    id, cwd: "/w/x", name: id, preview: "p", updatedAt: iso(now - 5 * minute), lastStatus: "done", live: false, ...extra,
  });
  const unreadRow = row("done-unread");
  const busyRow = row("busy", { live: true, status: "running", lastStatus: "running", isStreaming: true, liveness: "active" });
  const parkedRow = row("parked", { live: true, status: "idle", lastStatus: "done", parked: true, liveness: "parked" });
  const inactiveRow = row("gone", { live: false, inactive: true });
  const ctxBase = (rows, extra = {}) => ({
    sessionId: null, streaming: false, liveSessions: [], workspaces: [], sessions: rows,
    readAt: {}, ...extra,
  });
  check(
    "§1.2c 组头指示器：有活跃（active/生成中）⇒ streaming（蓝转圈），压过未读",
    groupIndicator({ cwd: "/w/x", rows: [unreadRow, busyRow] }, ctxBase([unreadRow, busyRow])) === "streaming" &&
      groupIndicator({ cwd: "/w/x", rows: [busyRow] }, ctxBase([busyRow])) === "streaming",
  );
  check(
    "§1.2c 组头指示器：无活跃且最新已完成未读 ⇒ unread（绿点）；已读 ⇒ none",
    groupIndicator({ cwd: "/w/x", rows: [unreadRow] }, ctxBase([unreadRow])) === "unread" &&
      groupHasUnread({ cwd: "/w/x", rows: [unreadRow] }, { readAtMs: { "done-unread": now }, currentId: null }) === false &&
      groupIndicator({ cwd: "/w/x", rows: [unreadRow] }, { sessionId: null, streaming: false, liveSessions: [], readAt: { "done-unread": now } }) === "none",
  );
  check(
    "§1.2c 组头指示器：待唤醒（idle+parked）与不活跃不算活跃（无转圈）",
    groupHasActive({ cwd: "/w/x", rows: [parkedRow] }, ctxBase([parkedRow])) === false &&
      groupHasActive({ cwd: "/w/x", rows: [inactiveRow] }, ctxBase([inactiveRow])) === false &&
      groupIndicator({ cwd: "/w/x", rows: [parkedRow] }, { sessionId: null, streaming: false, liveSessions: [], readAt: { parked: now } }) === "none",
  );
  const groupActiveCss = (cssSrc.match(/\.group-title \.group-live\.streaming::before\s*\{[^}]*\}/) ?? [""])[0];
  const groupUnreadCss = (cssSrc.match(/\.group-title \.group-live\.unread::before\s*\{[^}]*\}/) ?? [""])[0];
  check(
    "§1.2c 组头样式：活跃=蓝色转圈（--accent + mark-spin），未读=绿点（--ok），去掉旧绿点闪烁（无 mark-pulse）",
    /border:\s*1\.5px solid var\(--accent\)/.test(groupActiveCss) &&
      /animation:\s*mark-spin/.test(groupActiveCss) &&
      !/--ok|mark-pulse/.test(groupActiveCss) &&
      /background:\s*var\(--ok\)/.test(groupUnreadCss) &&
      !/\.group-title \.group-live[^{]*\{[^}]*mark-pulse/.test(cssSrc),
  );
  check(
    "§1.2c 会话行不再前置状态符号槽位/蓝转圈（标题不缩进；仅组头蓝转圈；行内状态只用文字徽标）",
    !/\.session-mark\b/.test(cssSrc) && !/className = "session-mark"/.test(drawerSrc) &&
      !/applySessionMark/.test(liveSrc) && /item\.append\(body, rowMore\)/.test(drawerSrc) &&
      /function applyGroupIndicator\(/.test(liveSrc),
  );
  check(
    "§1.2c 组头/行内渲染与 SSE patch 同一份判据（groupIndicator 由 drawer 导出、live-status 消费）",
    /groupIndicator\(group, state\)/.test(drawerSrc) &&
      /applyGroupIndicator\(/.test(liveSrc) &&
      /activeDot\.className =/.test(drawerSrc) && /"group-live"/.test(drawerSrc),
  );
  check(
    "§1.2c 徽标文案单一真源与安卓一致：生成中 / 待唤醒 / 空闲 / 不活跃",
    /if \(streaming\) return t\("modelStatus\.generating"\);/.test(statusSrc) &&
      /if \(liveness === "parked"\) return t\("modelStatus\.parked"\);/.test(statusSrc) &&
      /return t\("modelStatus\.idle"\);/.test(statusSrc) &&
      /if \(row\?\.inactive === true\) return t\("modelStatus\.inactive"\);/.test(statusSrc) &&
      /sessionBadgeText\(row,/.test(drawerSrc) && /sessionBadgeText\(row,/.test(liveSrc),
  );
}

// ⑨ dispatch-r13 U4：工作区组头实时状态（本地 status/settled、快照行规整、幂等 recompute、无点击即亮）
{
  const sessionsSrc = fs.readFileSync(path.join(WEB_DIR, "sessions.js"), "utf8");
  const appSrc = fs.readFileSync(path.join(WEB_DIR, "app.js"), "utf8");
  const composerSrc = fs.readFileSync(path.join(WEB_DIR, "composer.js"), "utf8");
  const drawerSrc = fs.readFileSync(path.join(WEB_DIR, "drawer.js"), "utf8");

  // ① `?live=1` 快照行（无 live 字段、有 isStreaming/name/inactive/lastActivity）规整后可直接驱动组头
  const snapRow = normalizeLiveRow({
    id: "u4-live",
    cwd: "/w/u4",
    name: "活跃会话",
    status: "idle",
    isStreaming: true,
    isCompacting: false,
    inactive: true,
    lastActivity: "2026-12-17T02:00:00.000Z",
  });
  check(
    "U4 快照行规整：缺 live 补 true、isStreaming 优先判 running/active、保留 name/inactive/lastActivity",
    snapRow.live === true && snapRow.lastStatus === "running" && snapRow.liveness === "active"
      && snapRow.isStreaming === true && snapRow.name === "活跃会话" && snapRow.inactive === true
      && snapRow.updatedAt === "2026-12-17T02:00:00.000Z",
    JSON.stringify(snapRow),
  );
  check(
    "U4 快照行：idle+inactive 保留 inactive 位（不误当活跃）",
    groupIndicator({ cwd: "/w/u4", rows: [] }, { liveSessions: [normalizeLiveRow({ id: "u4-idle", cwd: "/w/u4", status: "idle", lastStatus: "done", inactive: true })], sessionId: null, streaming: false, readAt: {} }) === "none",
  );

  // ② 当前会话 status（本地 SSE）实时驱动所属工作区组头：行不在 state.sessions（新会话/隐藏行）也能亮
  st = mkState();
  st.sessions = [];
  st.liveSessions = [];
  st.sessionId = "u4-new";
  st.session = { cwd: "/w/new" };
  const busyRes = applyLocalSessionStatus(st, { id: "u4-new", status: "running", streaming: true });
  check(
    "U4 本地 status=running（当前会话行不在列表）：补进 liveSessions + 组头 recompute 为 streaming",
    busyRes.changed && busyRes.paths.has("/w/new") && st.liveSessions.some((r) => r.id === "u4-new" && r.liveness === "active")
      && groupIndicator({ cwd: "/w/new", rows: [] }, st) === "streaming",
  );
  const idleRes = applyLocalSessionStatus(st, { id: "u4-new", status: "idle", streaming: false });
  check(
    "U4 本地 settled=idle：组头收敛回 none（行/live 集合不再宣称 active）",
    idleRes.changed && st.liveSessions.find((r) => r.id === "u4-new")?.liveness === "inactive"
      && groupIndicator({ cwd: "/w/new", rows: [] }, st) === "none",
  );

  // ③ live_sessions 全量快照：同快照第二次 changed=false（幂等，不反复刷 DOM）；行未在列表时组头照样亮
  st = mkState();
  st.sessions = [{ id: "u4-idle-row", cwd: "/w/u4", live: false, status: null, lastStatus: "done", updatedAt: "2026-12-16T00:00:00.000Z" }];
  st.workspaces = [{ path: "/w/u4", name: "u4", sessions: 1, live: 0, lastUsedAt: null, inactive: false }];
  st.liveSessions = [];
  const liveFrame = [{ id: "u4-other", cwd: "/w/u4", live: true, status: "running", lastStatus: "running", isStreaming: true, isCompacting: false, liveness: "active", inactive: false, updatedAt: "2026-12-17T01:00:00.000Z" }];
  const snap1 = applyLiveSnapshot(st, liveFrame);
  const snap2 = applyLiveSnapshot(st, liveFrame);
  check(
    "U4 live_sessions 快照：活跃行在快照但不在会话列表 ⇒ 组头蓝转圈（liveSessions 参与 recompute）",
    snap1.changed && groupIndicator({ cwd: "/w/u4", rows: st.sessions }, st) === "streaming" && st.workspaces.find((w) => w.path === "/w/u4").live === 1,
  );
  check("U4 live_sessions 快照幂等：相同快照第二次 changed=false（不重复 patch DOM）", snap2.changed === false);

  // ④ 整表渲染入口（drawer.js）必须把完整 state 传给 groupIndicator（不能只传 readAt/currentId）
  check(
    "U4 接线：renderDrawer 用完整 state 算组头指示器；applyLocalLiveStatus 走 patchDrawerLive（不整表重拉）",
    /groupIndicator\(group, state\)/.test(drawerSrc)
      && /if \(res\.changed\) patchDrawerLive\(res\)/.test(sessionsSrc)
      && /export async function refreshLiveSnapshot\(/.test(sessionsSrc)
      && /return applyLiveSessionsSnapshot\(liveData\.sessions\)/.test(sessionsSrc)
      && /updateLiveRows\(applyLiveSnapshot, sessions\)/.test(sessionsSrc)
      && /startLivePolling\(\)/.test(sessionsSrc)
      && /kickLiveSnapshot\(\)/.test(sessionsSrc),
  );
  check(
    "U4 接线：status busy 认 isStreaming/isCompacting；assistant_start/send/status 都驱动 applyLocalLiveStatus",
    /ev\.isStreaming === true \|\| ev\.isCompacting === true/.test(appSrc)
      && appSrc.includes("sessions.applyLocalLiveStatus({ id: state.sessionId, status: \"thinking\", streaming: true, compacting: false })")
      && composerSrc.includes("applyLocalLiveStatus({ id: state.sessionId, status: \"running\", streaming: true, compacting: false })"),
  );
  check(
    "U4 接线：初载 /v1/sessions?live=1 走 applyLiveSnapshot（不再裸赋值缺 live 字段）",
    !/state\.liveSessions = liveData\.sessions/.test(sessionsSrc) && /updateLiveRows\(applyLiveSnapshot, liveData\.sessions\)/.test(sessionsSrc)
      && /const result = reduce\(state, data\)/.test(sessionsSrc) && /if \(state\.liveSessions\?\.length !== before\) renderLiveSlot\(\)/.test(sessionsSrc),
  );
}

// groupHasActive 空 cwd 永不 active（未分类组）
check("groupHasActive：空 cwd 恒 false", groupHasActive({ cwd: "", rows: [{ id: "s1", live: true }] }, st) === false);

// ⑩ dispatch-r13 W-LIVE：全局事件流（GET /v1/events）消费 + 与会话流去重 + 兑底轮询门控
{
  const net = await import(pathToFileURL(path.join(WEB_DIR, "net.js")).href);
  const { state: liveState } = await import(pathToFileURL(path.join(WEB_DIR, "state.js")).href);
  class FakeEventSource {
    static instances = [];
    constructor(url) {
      this.url = url;
      this.closed = false;
      this.onopen = null;
      this.onerror = null;
      this.onmessage = null;
      FakeEventSource.instances.push(this);
    }
    close() {
      this.closed = true;
    }
    open() {
      this.onopen?.({});
    }
    fail() {
      this.onerror?.({ type: "error" });
    }
    push(payload) {
      this.onmessage?.({ data: JSON.stringify(payload), lastEventId: "" });
    }
  }
  const delivered = [];
  const savedES = globalThis.EventSource;
  const savedDoc = globalThis.document;
  const savedGlobal = {
    sessionId: liveState.sessionId,
    globalStream: liveState.globalStream,
    globalStreamUp: liveState.globalStreamUp,
    stream: liveState.stream,
    streamUp: liveState.streamUp,
  };
  globalThis.EventSource = FakeEventSource;
  // connectStream 的 onState 会更新 #conn-dot（setConn）：node 里给一个最小 document 桩。
  globalThis.document = { getElementById: () => ({ className: "", title: "" }), visibilityState: "visible" };
  net.link({ handleEvent: (ev) => delivered.push(ev) });
  liveState.sessionId = "s-global";
  net.stopGlobalStream();
  FakeEventSource.instances.length = 0;
  const ctrl = net.connectGlobalStream();
  const g = FakeEventSource.instances.at(-1);
  check(
    "W-LIVE 全局流：URL = 契约 global-events（/v1/events）且不拼 ?since（无 seq/回放）",
    Boolean(ctrl) && g?.url === "/v1/events" && !g.url.includes("since="),
    g?.url,
  );
  g.open();
  check("W-LIVE 全局流：onopen 置 state.globalStreamUp=true（轮询兑底让位）", liveState.globalStreamUp === true);
  g.push({ type: "live", epoch: null, ts: 1 });
  const snapPayload = {
    type: "live_sessions",
    sessions: [{ id: "s-global", cwd: "/w/global", live: true, status: "running", lastStatus: "running", isStreaming: true, liveness: "active" }],
  };
  g.push(snapPayload);
  g.push({ type: "heartbeat", ts: 2 });
  g.push({ type: "text_delta", delta: "global-stream-should-ignore" });
  check(
    "W-LIVE 全局流：无 id 帧照常交付，只消费全局帧（live_sessions；heartbeat/会话内容帧忽略）",
    delivered.length === 1 && delivered[0].type === "live_sessions" && delivered[0].sessions?.length === 1,
    JSON.stringify(delivered.map((x) => x.type)),
  );
  net.connectStream();
  const ses = FakeEventSource.instances.at(-1);
  check(
    "W-LIVE 会话流仍连 /v1/sessions/:id/events?since=0（与全局流分开）",
    ses?.url === "/v1/sessions/s-global/events?since=0",
    ses?.url,
  );
  ses.open();
  ses.push({ type: "live", since: 0, epoch: "e1" });
  ses.push(snapPayload); // 同一帧从会话流再来一次（双连接重复）
  check("W-LIVE 同名全局帧从会话流+全局流重复到达只交付一次（去重）", delivered.length === 1, `${delivered.length}`);
  ses.push({ type: "text_delta", delta: "session-only-frame" });
  check(
    "W-LIVE 会话流非全局帧照常直通 handleEvent",
    delivered.length === 2 && delivered[1].type === "text_delta",
    JSON.stringify(delivered.map((x) => x.type)),
  );
  g.fail();
  check("W-LIVE 全局流断开：globalStreamUp=false（恢复 10s 快照兑底）", liveState.globalStreamUp === false);
  net.stopGlobalStream();
  net.stopStream();
  globalThis.EventSource = savedES;
  if (savedDoc === undefined) delete globalThis.document;
  else globalThis.document = savedDoc;
  Object.assign(liveState, savedGlobal);
  const netSrc = fs.readFileSync(path.join(WEB_DIR, "net.js"), "utf8");
  const sessionsSrc = fs.readFileSync(path.join(WEB_DIR, "sessions.js"), "utf8");
  const appSrc = fs.readFileSync(path.join(WEB_DIR, "app.js"), "utf8");
  const peekFn = sessionsSrc.slice(sessionsSrc.indexOf("export function applyPeek"), sessionsSrc.indexOf("export function becomeLive"));
  check(
    "W-LIVE 接线：登录即建全局流（start 调 connectGlobalStream，logout 停），无当前会话/只读会话也保持",
    /net\.connectGlobalStream\(\)/.test(appSrc) &&
      /net\.stopGlobalStream\(\)/.test(appSrc) &&
      /endpointPath\("global-events"\)/.test(netSrc) &&
      /sinceQuery:\s*false/.test(netSrc) &&
      /export function connectGlobalStream\(/.test(netSrc) &&
      /export function stopGlobalStream\(/.test(netSrc) &&
      !/stopGlobalStream\(/.test(peekFn) &&
      peekFn.includes("stopStream();") &&
      peekFn.includes("kickLiveSnapshot();"),
  );
  check(
    "W-LIVE 接线：10s 轮询仅在全局流不可用时兑底（globalStreamUp=false）；focus/visibility 对账保留",
    /if \(state\.globalStreamUp\) return;/.test(sessionsSrc) &&
      !/livePollTimer[\s\S]{0,300}if \(state\.stream\) return;/.test(sessionsSrc) &&
      /window\.addEventListener\("focus", \(\) => kickLiveSnapshot\(\)\)/.test(sessionsSrc),
  );
}

// ⑪ 2026-12-23 回归：已读后收到只读 live 帧/快照不得再变未读（绿点不复亮）；真实轮次完成必须点亮。
{
  const T = (s) => new Date(Date.UTC(2026, 11, 23, 12, 0, 0) + s * 1000).toISOString();
  // 正控（复现 bug）：live idle/done 会话已读（readAt 晚于内容 updatedAt），随后收到只读活动触发的 live 帧
  // （updatedAt = now > readAt，status idle / lastStatus done 都没变）⇒ 不得推进行 updatedAt、不得变 unread。
  st = {
    sessionId: "other",
    streaming: false,
    readAt: { s1: Date.parse(T(120)) },
    sessions: [{ id: "s1", cwd: "/w/a", live: true, status: "idle", lastStatus: "done", isStreaming: false, isCompacting: false, updatedAt: T(60) }],
    workspaces: [{ path: "/w/a", name: "a", sessions: 1, live: 1, lastUsedAt: T(60), inactive: false }],
    liveSessions: [{ id: "s1", cwd: "/w/a", live: true, status: "idle", lastStatus: "done", isStreaming: false, isCompacting: false, updatedAt: T(60) }],
  };
  applyLiveEvent(st, { type: "session_live", id: "s1", cwd: "/w/a", live: true, status: "idle", lastStatus: "done", isStreaming: false, isCompacting: false, updatedAt: T(180) });
  check("⑪ 只读活动帧（idle/done 同态，updatedAt=now）不推进行 updatedAt", st.sessions[0].updatedAt === T(60), st.sessions[0].updatedAt);
  check(
    "⑪ 已读后只读帧不把会话推回未读（组头 none + newestUnread 为空）",
    groupIndicator({ cwd: "/w/a", rows: st.sessions }, st) === "none" &&
      newestUnreadIdsByWorkspace([{ rows: st.sessions }], { readAtMs: st.readAt, currentId: st.sessionId }).size === 0,
  );
  // 全量快照同理（打开会话/重连时服务端发 live_sessions；只读活动不得让绿点复亮）。
  applyLiveSnapshot(st, [{ id: "s1", cwd: "/w/a", live: true, status: "idle", lastStatus: "done", isStreaming: false, isCompacting: false, updatedAt: T(200) }]);
  check(
    "⑪ 只读对账快照（同态 idle/done）同样不推 updatedAt / 不复亮绿点",
    st.sessions[0].updatedAt === T(60) && groupIndicator({ cwd: "/w/a", rows: st.sessions }, st) === "none",
  );
  // 移开焦点/切走（currentId 排除消失）后仍不亮：readAt 已追上内容时间。
  st.sessionId = null;
  check("⑪ 移开焦点（currentId 排除消失）后仍不亮：readAt 晚于内容时间", groupIndicator({ cwd: "/w/a", rows: st.sessions }, st) === "none");

  // 阴控（防过度修复）：真实新一轮完成（running → done 且内容时间前进）必须点亮绿点。
  st = {
    sessionId: "other",
    streaming: false,
    readAt: { s1: Date.parse(T(100)) },
    sessions: [{ id: "s1", cwd: "/w/a", live: true, status: "running", lastStatus: "running", isStreaming: true, isCompacting: false, updatedAt: T(60) }],
    workspaces: [{ path: "/w/a", name: "a", sessions: 1, live: 1, lastUsedAt: T(60), inactive: false }],
    liveSessions: [{ id: "s1", cwd: "/w/a", live: true, status: "running", lastStatus: "running", isStreaming: true, isCompacting: false, updatedAt: T(60) }],
  };
  applyLiveEvent(st, { type: "session_live", id: "s1", cwd: "/w/a", live: true, status: "idle", lastStatus: "done", isStreaming: false, isCompacting: false, updatedAt: T(150) });
  check(
    "⑪ 真实轮次收口（running→done 且内容时间前进）推进 updatedAt 并点亮绿点",
    st.sessions[0].updatedAt === T(150) &&
      groupIndicator({ cwd: "/w/a", rows: st.sessions }, st) === "unread" &&
      newestUnreadIdsByWorkspace([{ rows: st.sessions }], { readAtMs: st.readAt, currentId: st.sessionId }).has("s1"),
  );
  st.sessionId = "s1";
  check("⑪ 当前正在看的会话不挂组头绿点（currentId 排除不变）", groupIndicator({ cwd: "/w/a", rows: st.sessions }, st) === "none");

  // markRead 时钟钳制：纯函数 allReadAt = max(now, 行 updatedAt, 旧值)；sessions.js markRead 必须走它。
  const clamped = allReadAt({ s1: 0 }, [{ id: "s1", updatedAt: T(300) }], Date.parse(T(200)));
  check("⑪ 已读时间戳钳制：客户端时钟落后时取 max(now, row.updatedAt)", clamped.s1 === Date.parse(T(300)), String(clamped.s1));
  const sessionsSrc2 = fs.readFileSync(path.join(WEB_DIR, "sessions.js"), "utf8");
  const markReadBody = sessionsSrc2.slice(sessionsSrc2.indexOf("function markRead(id)"), sessionsSrc2.indexOf("export function markAllRead"));
  check("⑪ sessions.js markRead 走 allReadAt（不再只用 Date.now()）", /allReadAt\(/.test(markReadBody) && /updatedAt/.test(markReadBody));
}

if (failures) {
  console.log(`\nWEB-LIVE-STATUS: FAIL (${failures})`);
  process.exit(1);
}
console.log("\nWEB-LIVE-STATUS: PASS");
process.exit(0);
