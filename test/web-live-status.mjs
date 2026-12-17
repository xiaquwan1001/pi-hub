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
    "badge-ignores-liveness",
    (t) =>
      t.replace(
        '  if (row?.live) {\n    const liveness = liveLivenessOf(row);\n    if (liveness === "active") return "生成中";\n    if (liveness === "parked") return "待唤醒";\n    return "运行中";\n  }',
        '  if (row?.live) {\n    if (row.parked === true) return "待唤醒";\n    return "运行中";\n  }',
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
    "drawer.js",
  );
  // ⑧ §1.2c 阴控 ②：绿点优先级压过活跃（旧「绿点表示活跃」形状）⇒ 组头指示器断言必红
  bad += run(
    "unread-beats-active",
    (t) =>
      t.replace(
        '  if (groupHasActive(group, ctx)) return "streaming";\n  if (groupHasUnread(group, ctx)) return "unread";',
        '  if (groupHasUnread(group, ctx)) return "unread";\n  if (groupHasActive(group, ctx)) return "streaming";',
      ),
    "drawer.js",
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
const { liveLivenessOf, sessionBadgeText, rowIsBusy } = statusMod;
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
    "U4 徽标：idle + parked ⇒「待唤醒」；idle + inactive ⇒「运行中」",
    badge({ live: true, status: "idle", lastStatus: "done", parked: true, liveness: "parked" }) === "待唤醒" &&
      badge({ live: true, status: "idle", lastStatus: "done", parked: false, liveness: "inactive" }) === "运行中",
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
    /groupIndicator\(group, \{ readAtMs: state\.readAt, currentId: state\.sessionId \}\)/.test(drawerSrc) &&
      /applyGroupIndicator\(/.test(liveSrc) &&
      /activeDot\.className =/.test(drawerSrc) && /"group-live"/.test(drawerSrc),
  );
  check(
    "§1.2c 徽标文案单一真源与安卓一致：生成中 / 待唤醒 / 不活跃",
    /if \(streaming\) return "生成中";/.test(statusSrc) &&
      /if \(liveness === "parked"\) return "待唤醒";/.test(statusSrc) &&
      /if \(row\?\.inactive === true\) return "不活跃";/.test(statusSrc) &&
      /sessionBadgeText\(row,/.test(drawerSrc) && /sessionBadgeText\(row,/.test(liveSrc),
  );
}

// groupHasActive 空 cwd 永不 active（未分类组）
check("groupHasActive：空 cwd 恒 false", groupHasActive({ cwd: "", rows: [{ id: "s1", live: true }] }, st) === false);

if (failures) {
  console.log(`\nWEB-LIVE-STATUS: FAIL (${failures})`);
  process.exit(1);
}
console.log("\nWEB-LIVE-STATUS: PASS");
process.exit(0);
