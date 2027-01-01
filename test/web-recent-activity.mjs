#!/usr/bin/env node
// 最近活跃排序（recent）提交式门控 + 刷新按钮索引对账的自动化测试。
// 覆盖：a 工具调用不重排；b 完成且出现绿色正式汇报才提升；c 完成无绿点不提升；
// d 其余两档排序不受影响；e 刷新后失效/他主机目录消失且工作区按当前排序重算；f 主机隔离不串；
// g 服务端工作区表不可信（请求失败/旧服务端）时刷新跳过裁剪、一条索引都不删。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..", "packages", "web");
const mod = (name) => import(pathToFileURL(path.join(WEB, name)).href);
const {
  cleanupSessionsByPaths, cleanupWorkspaceIndex, commitRecentActivity, greenReportIds, createRecentActivityState,
  orderInteractionGroupRows, reconcileRefreshedSessions, rowIsActive, sortGroupRows, reconcileWorkspaceIndex,
  refreshWorkspaceSortState,
} = await mod("model-status.js");
const {
  applyFrozenWorkspaceOrder, collectMigratedWorkspaces, mergeWorkspaceList, sortWorkspaceGroups, touchRecentSession,
  workspaceSortModeOf, initialWorkspaceOrder, parseRecentWorkspaces, parseWorkspaceOrder, serializeWorkspaceOrder,
  RECENT_WORKSPACES_CAP, RECENT_SESSIONS_CAP,
} = await mod("workspaces.js");
const { mergeSessionPages } = await mod("model-view.js");

let fails = 0;
let total = 0;
const check = (name, ok, detail = "") => {
  total += 1;
  if (!ok) fails += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const iso = (ms) => new Date(ms).toISOString();
const row = (id, cwd, ms, extra = {}) => ({
  id, cwd, name: id, preview: "p", updatedAt: iso(ms), lastStatus: "done", live: false, ...extra,
});

// 基线：a 已完成但已读（无绿点），b 正在工作（running，无绿点）
{
  const a = row("a", "/w/a", 1000);
  const b = row("b", "/w/b", 2000, { live: true, status: "running", lastStatus: "running", isStreaming: true });
  const init = commitRecentActivity(createRecentActivityState(), [a, b], { readAtMs: { a: 9999, b: 1000 }, currentId: null });
  check("基线：无绿点时建立稳定顺序与工作区顺序", init.state.order.join(",") === "b,a" && init.state.workspaceOrder.join(",") === "/w/b,/w/a", JSON.stringify(init.state));

  // a) 工具调用/流式中间进度：updatedAt 变新但不改变顺序
  const bTool = { ...b, updatedAt: iso(5000) };
  const toolCommit = commitRecentActivity(init.state, [a, bTool], { readAtMs: { a: 9999, b: 1000 }, currentId: null });
  check("a) 工具调用/中间进度不触发最近活跃重排（changed=false，顺序不动）",
    toolCommit.changed === false && toolCommit.promotedIds.length === 0 && toolCommit.state.order.join(",") === "b,a" && toolCommit.state.workspaceOrder.join(",") === "/w/b,/w/a");
  const badAnyUpdate = { changed: true, promotedIds: ["b"] };
  check("a) 阴控：按任意时间戳提升的坏实现与判据相反", badAnyUpdate.promotedIds.length !== toolCommit.promotedIds.length);

  // b) 完成一轮且产生正式汇报（绿点）→ 提升到最前（跨工作区也提到最前）
  const bDone = { ...bTool, live: false, status: null, lastStatus: "done", updatedAt: iso(6000) };
  const green = greenReportIds([a, bDone], { readAtMs: { a: 9999, b: 1000 }, currentId: null });
  check("b) 绿点判据复用最新条完成未读（b 完成未读 ⇒ 绿；a 已读 ⇒ 不绿）", green.has("b") && !green.has("a"));
  const promoted = commitRecentActivity(toolCommit.state, [a, bDone], { readAtMs: { a: 9999, b: 1000 }, currentId: null });
  check("b) 绿色正式汇报出现 ⇒ 提升会话与所属工作区到最前",
    promoted.changed === true && promoted.promotedIds.join(",") === "b" && promoted.promotedWorkspaces.join(",") === "/w/b" &&
      promoted.state.order.join(",") === "b,a" && promoted.state.workspaceOrder.join(",") === "/w/b,/w/a");
  const repeat = commitRecentActivity(promoted.state, [a, bDone], { readAtMs: { a: 9999, b: 1000 }, currentId: null });
  check("b) 同一绿点重复扫描幂等（不重复提升/不抖）",
    repeat.changed === false && repeat.promotedIds.length === 0 && repeat.state.order.join(",") === "b,a");

  // 先造一个 a 在后、b 在前的次序，再让 a 完成且有绿点，验证真的会提到前面
  const baseline2 = commitRecentActivity(createRecentActivityState(),
    [row("a", "/w/a", 1000), row("b", "/w/b", 2000, { live: true, status: "running", lastStatus: "running" })],
    { readAtMs: { a: 9999, b: 1000 }, currentId: null });
  const aDone = row("a", "/w/a", 12000);
  const lifted = commitRecentActivity(baseline2.state, [aDone, row("b", "/w/b", 2000, { live: true, status: "running", lastStatus: "running" })],
    { readAtMs: { a: 9999, b: 1000 }, currentId: null });
  check("b) 后进会话出现绿点 ⇒ 提到最前（a 从第二名提到第一）",
    lifted.promotedIds.join(",") === "a" && lifted.state.order.join(",") === "a,b" && lifted.state.workspaceOrder.join(",") === "/w/a,/w/b");

  // c) 完成但无正式汇报：已读 / error / aborted / 非最新 / 当前会话 都不提升
  const cBase = baseline2.state;
  const noGreenCases = [
    ["已读", row("a", "/w/a", 8000)],
    ["error", row("a", "/w/a", 8000, { lastStatus: "error" })],
    ["aborted", row("a", "/w/a", 8000, { lastStatus: "aborted" })],
  ];
  for (const [label, aRow] of noGreenCases) {
    const res = commitRecentActivity(cBase, [aRow, row("b", "/w/b", 2000, { live: true, status: "running", lastStatus: "running" })],
      { readAtMs: { a: 9999, b: 9999 }, currentId: null });
    check(`c) 完成但无绿点（${label}）不提升`, res.changed === false && res.promotedIds.length === 0 && res.state.order.join(",") === "b,a");
  }
  // 非最新条未读（同工作区更新的 b 已完成且更旧 a 未读）：a 不是最新 ⇒ 不绿也不提升
  const olderUnread = commitRecentActivity(cBase, [
    row("a", "/w/a", 8000),
    row("b", "/w/a", 9000),
  ], { readAtMs: { a: 0, b: 9999 }, currentId: null });
  check("c) 非本工作区最新条（更旧未读）不提升", olderUnread.promotedIds.length === 0 && olderUnread.state.order.join(",") === "b,a");
  // 当前会话（currentId 抑制绿点）
  const currentSuppressed = commitRecentActivity(cBase,
    [row("a", "/w/a", 8000), row("b", "/w/b", 2000, { live: true, status: "running", lastStatus: "running" })],
    { readAtMs: { a: 0, b: 9999 }, currentId: "a" });
  check("c) 当前会话不因绿点提升（currentId 抑制）", currentSuppressed.promotedIds.length === 0 && currentSuppressed.state.order.join(",") === "b,a");

  // d) 其余两种排序不受影响：interaction/size 与是否带 recentWorkspaceRanks 无关；组内非 recent 仍按 updatedAt
  const groups = [
    { path: "/w/a", sessions: 1, lastUsedAt: iso(1000) },
    { path: "/w/b", sessions: 3, lastUsedAt: iso(2000) },
  ];
  const ctx = { activePath: "/w/a", recentWorkspaces: ["/w/b"], previousOrder: [], recentWorkspaceRanks: { "/w/a": 9000, "/w/b": 1000 } };
  const interWith = sortWorkspaceGroups(groups, "interaction", ctx).map((g) => g.path).join(",");
  const interWithout = sortWorkspaceGroups(groups, "interaction", { activePath: "/w/a", recentWorkspaces: ["/w/b"], previousOrder: [] }).map((g) => g.path).join(",");
  const sizeWith = sortWorkspaceGroups(groups, "size", ctx).map((g) => g.path).join(",");
  const sizeWithout = sortWorkspaceGroups(groups, "size", { previousOrder: [] }).map((g) => g.path).join(",");
  check("d) interaction 档不受最近活跃 rank 影响", interWith === interWithout && interWith === "/w/a,/w/b");
  check("d) size 档不受最近活跃 rank 影响（会话数降序）", sizeWith === sizeWithout && sizeWith === "/w/b,/w/a");
  const rowsSorted = sortGroupRows([row("a", "/w/a", 1000), row("b", "/w/b", 5000)], { mode: "size" }).map((r) => r.id).join(",");
  check("d) 非 recent 档组内行序仍按 updatedAt（原口径不变）", rowsSorted === "b,a");
  check("d) 坏/缺失排序档仍回落 interaction", workspaceSortModeOf("bogus") === "interaction" && workspaceSortModeOf("recent") === "recent");

  // d2) interaction 档工作区内固定调度：活跃先于完成、活跃按客户端交互顺序（LRU），冻结快照内不移动已有行
  const activeSlow = row("active-slow", "/w/a", 3000, { live: true, status: "running", lastStatus: "running", isStreaming: true });
  const activeFast = row("active-fast", "/w/a", 2000, { live: true, status: "thinking", lastStatus: "running" });
  const doneNew = row("done-new", "/w/a", 9000);
  const doneOld = row("done-old", "/w/a", 1000);
  const interRows = [doneOld, activeSlow, doneNew, activeFast];
  const ctxInter = { interactionSessionOrder: ["active-fast", "active-slow"], sessionId: null, streaming: false };
  const sortedInter = orderInteractionGroupRows(interRows, [], ctxInter);
  check("interaction 组内排序：活跃先于完成；活跃按交互 LRU；完成按 updatedAt",
    rowIsActive(activeSlow) && rowIsActive(activeFast) && !rowIsActive(doneNew) &&
      sortedInter.rows.map((r) => r.id).join(",") === "active-fast,active-slow,done-new,done-old" &&
      sortedInter.order.join(",") === "active-fast,active-slow,done-new,done-old");
  const frozenInter = orderInteractionGroupRows(
    [activeSlow, activeFast, doneNew, doneOld].map((r) => ({ ...r, updatedAt: iso(99_000) })),
    sortedInter.order,
    ctxInter,
  );
  check("interaction 冻结顺序：两次触发之间 updatedAt 全变也不移动已有行",
    frozenInter.order.join(",") === "active-fast,active-slow,done-new,done-old");
  const withNew = orderInteractionGroupRows(
    [doneOld, activeSlow, doneNew, activeFast, row("fresh-active", "/w/a", 50_000, { live: true, status: "running", lastStatus: "running" })],
    sortedInter.order,
    ctxInter,
  );
  check("interaction 冻结顺序：新活跃行按比较器插到完成行之前、已有行相对顺序不变",
    withNew.order.join(",") === "active-fast,active-slow,fresh-active,done-new,done-old");
  check("interaction 固定调度阴控：旧 updatedAt 实时排序会把 done-new 顶到最前（与判据相反）",
    [doneOld, activeSlow, doneNew, activeFast].slice().sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0].id === "done-new");

  // d3) interaction 档工作区冻结展示顺序：快照内有交集则复用，新组不插队，未分类固定最后
  const frozenWs = applyFrozenWorkspaceOrder(
    [{ path: "/a", sessions: 1 }, { path: "/new", sessions: 9 }, { path: "/b", sessions: 1 }, { path: "", sessions: 9 }],
    ["/b", "/a"],
  ).map((item) => item.path);
  check("interaction 工作区冻结顺序：快照内保序、新组追加不插队、未分类固定最后",
    frozenWs.join(",") === "/b,/a,/new,");
  check("touchRecentSession：LRU 提到最前/去重/按上限裁剪，空 id 不写入",
    touchRecentSession(["a", "b"], "b").join(",") === "b,a" &&
      touchRecentSession(["a", "b"], "c", 2).join(",") === "c,a" &&
      touchRecentSession(["a"], "") .join(",") === "a" &&
      RECENT_SESSIONS_CAP > 12);

  // e) 刷新：失效目录/他主机目录立刻删除；自定义分组成员路径豁免（无会话新组目录不能被剪掉）；工作区按当前排序状态重算
  const allCwds = ["/w/a", "/w/b", "/stale/gone", "/host-b/only", "/w/group-only"];
  const sessions = [row("a", "/w/a", 1000), row("b", "/w/b", 2000)];
  const rec = reconcileWorkspaceIndex({
    serverRows: [{ path: "/w/a" }, { path: "/w/b" }],
    sessions,
    activePath: "/w/a",
    localPaths: allCwds,
    hiddenPaths: ["/stale/gone", "/w/a"],
    pinnedPaths: ["/host-b/only", "/w/a"],
    collapsedPaths: ["/stale/gone"],
    recentPaths: ["/stale/gone", "/w/b"],
    groupPaths: ["/w/group-only", "/w/a"],
  });
  check("e) 刷新剔除不存在/他主机目录，但自定义分组成员（即使无服务端行/会话）豁免保留",
    rec.localPaths.join(",") === "/w/a,/w/b,/w/group-only" && rec.hiddenPaths.join(",") === "/w/a" &&
      rec.pinnedPaths.join(",") === "/w/a" && rec.collapsedPaths.length === 0 &&
      rec.recentPaths.join(",") === "/w/b" && rec.groupPaths.join(",") === "/w/group-only,/w/a");
  const badKeepAll = allCwds.filter(Boolean);
  check("e) 阴控：不过滤的坏实现会保留 /stale/gone（与判据相反）", badKeepAll.includes("/stale/gone") && !rec.localPaths.includes("/stale/gone"));

  const refreshed = refreshWorkspaceSortState("recent",
    { recentWorkspaces: ["/stale/gone", "/w/a"], previousOrder: ["/stale/gone", "/w/b", "/w/a"], recentWorkspaceRanks: { "/stale/gone": 9, "/w/b": 5000, "/w/a": 100 } },
    ["/w/a", "/w/b"]);
  check("e) 刷新按当前 recent 排序状态更新：失效路径从 order/ranks/LRU 清掉",
    !refreshed.previousOrder.includes("/stale/gone") && refreshed.recentWorkspaces.join(",") === "/w/a" &&
      !Object.prototype.hasOwnProperty.call(refreshed.recentWorkspaceRanks, "/stale/gone") && refreshed.recentWorkspaceRanks["/w/b"] === 5000);
  const reranked = sortWorkspaceGroups(
    [{ path: "/w/a", sessions: 1, lastUsedAt: iso(9999) }, { path: "/w/b", sessions: 1, lastUsedAt: iso(1000) }],
    "recent", { recentWorkspaceRanks: refreshed.recentWorkspaceRanks },
  ).map((g) => g.path).join(",");
  check("e) 刷新后工作区按当前排序重算（冻结 rank 决定 /w/b 在前，不被实时 lastUsedAt 抢走）", reranked === "/w/b,/w/a");
  const prunedRecent = commitRecentActivity(promoted.state, [row("a", "/w/a", 1000)], { readAtMs: { a: 9999 }, currentId: null });
  check("e) 刷新后消失的会话/工作区从最近活跃状态里剔除",
    prunedRecent.state.order.join(",") === "a" && prunedRecent.state.workspaceOrder.join(",") === "/w/a" && !prunedRecent.state.ranks.b && !prunedRecent.state.workspaceRanks["/w/b"]);

  // f) 主机隔离：他主机目录不进当前主机列表（server/sessions 只给当前主机）
  const hostB = reconcileWorkspaceIndex({
    serverRows: [{ path: "/host-a/proj" }],
    sessions: [row("a1", "/host-a/proj", 1000)],
    activePath: "/host-a/proj",
    localPaths: ["/host-a/proj", "/host-b/other"],
    pinnedPaths: ["/host-b/other"],
    recentPaths: ["/host-b/other", "/host-a/proj"],
    groupPaths: ["/host-a/proj"],
  });
  check("f) 主机隔离：本机空列表/他主机路径不串（只保留当前主机目录）",
    hostB.localPaths.join(",") === "/host-a/proj" && hostB.pinnedPaths.length === 0 &&
      hostB.recentPaths.join(",") === "/host-a/proj" && hostB.groupPaths.join(",") === "/host-a/proj");

  // g) 服务端工作区表不可信（workspaceData===null / supported===false）⇒ 一条索引都不删
  const untrusted = reconcileWorkspaceIndex({
    serverRows: [],
    sessions: [row("a", "/w/a", 1000)],
    activePath: "/w/a",
    localPaths: allCwds,
    hiddenPaths: ["/stale/gone", "/w/a"],
    pinnedPaths: ["/host-b/only", "/w/a"],
    collapsedPaths: ["/stale/gone"],
    recentPaths: ["/stale/gone", "/w/b"],
    groupPaths: ["/stale/gone", "/w/a", "/host-b/only"],
    trusted: false,
  });
  check("g) 服务端表不可信 ⇒ 跳过破坏性裁剪（local/hidden/pinned/collapsed/recent/group 一条不删）",
    untrusted.localPaths.join(",") === allCwds.join(",") &&
      untrusted.hiddenPaths.join(",") === "/stale/gone,/w/a" &&
      untrusted.pinnedPaths.join(",") === "/host-b/only,/w/a" &&
      untrusted.collapsedPaths.join(",") === "/stale/gone" &&
      untrusted.recentPaths.join(",") === "/stale/gone,/w/b" &&
      untrusted.groupPaths.join(",") === "/stale/gone,/w/a,/host-b/only");
  check("g) 阴控：同一夹具 trusted=true 会删掉 /stale/gone（与不可信分支相反）",
    !rec.localPaths.includes("/stale/gone") && untrusted.localPaths.includes("/stale/gone"));
}

// 交互排序持久化 / 升级不重置 / 初始兜底序（Bug2 回归）：
// 旧版本 web 只在内存保存 recentWorkspaces/workspaceOrder（刷新/升级即丢），空表又退回 path 字典序，
// 结果 `.pi/.../pi-2860-*` 这类零星测试工作区压过会话多的高频真实工作区。
{
  const workspacesFixture = [
    { path: "/home/x/.pi/agent/pi-2860-1", sessions: 1, lastUsedAt: iso(9000) },
    { path: "/home/x/pi-hub", sessions: 65, lastUsedAt: iso(1000) },
    { path: "/home/x/gopeed", sessions: 26, lastUsedAt: iso(5000) },
    { path: "/home/x/home", sessions: 2, lastUsedAt: iso(2000) },
  ];
  const initial = initialWorkspaceOrder(workspacesFixture, []);
  check("Bug2 初始兜底序：体积高的真实工作区压过零星测试/低频工作区",
    initial.join(",") === "/home/x/pi-hub,/home/x/gopeed,/home/x/home,/home/x/.pi/agent/pi-2860-1", initial.join(","));
  check("Bug2 阴控：按 path 字典序会把 .pi/.../pi-2860 测试目录顶到第一（与判据相反）",
    workspacesFixture.map((w) => w.path).sort()[0] === "/home/x/.pi/agent/pi-2860-1" && initial[0] !== "/home/x/.pi/agent/pi-2860-1");
  const sessionsOnlyInitial = initialWorkspaceOrder([], [
    row("s1", "/home/x/.pi/agent/pi-2860-1", 9000),
    row("s2", "/home/x/pi-hub", 1000),
    row("s3", "/home/x/pi-hub", 2000),
    row("s4", "/home/x/pi-hub", 3000),
    row("s5", "/home/x/gopeed", 5000),
    row("s6", "/home/x/gopeed", 6000),
  ]);
  check("Bug2 初始兜底序：无 /v1/workspaces 时用本地会话数/最新活动同口径",
    sessionsOnlyInitial.join(",") === "/home/x/pi-hub,/home/x/gopeed,/home/x/.pi/agent/pi-2860-1", sessionsOnlyInitial.join(","));
  const tieInitial = initialWorkspaceOrder([
    { path: "/b", sessions: 3, lastUsedAt: iso(900) },
    { path: "/a", sessions: 3, lastUsedAt: iso(100) },
    { path: "/c", sessions: 3, lastUsedAt: iso(100) },
  ], []);
  check("Bug2 初始兜底序：同会话数按最近使用降序 → path 升序", tieInitial.join(",") === "/b,/a,/c", tieInitial.join(","));

  // 解析/迁移：新 JSON 格式回放；旧换行格式与旧键（pihub.recentCwds）可迁；坏值不回吐脏路径。
  const recentRaw = JSON.stringify(["/home/x/pi-hub/", "/home/x/gopeed", "/home/x/pi-hub", "bogus", 42, ""]);
  const parsedRecent = parseRecentWorkspaces(recentRaw);
  check("Bug2 持久化解析：归一/去重/坏值丢弃/保序",
    parsedRecent.join(",") === "/home/x/pi-hub,/home/x/gopeed", parsedRecent.join(","));
  const manyRecent = Array.from({ length: RECENT_WORKSPACES_CAP + 3 }, (_, i) => `/w/${i}`);
  check("Bug2 持久化解析：最近交互列表按上限裁剪",
    parseRecentWorkspaces(JSON.stringify(manyRecent)).length === RECENT_WORKSPACES_CAP);
  check("Bug2 持久化解析：旧换行格式（安卓 prefs lines 形态）可读，坏串回落空表",
    parseRecentWorkspaces("/home/x/pi-hub\n/home/x/gopeed\n").join(",") === "/home/x/pi-hub,/home/x/gopeed" &&
      parseRecentWorkspaces("not-json").length === 0 && parseRecentWorkspaces("[bad").length === 0 &&
      parseWorkspaceOrder("{}").length === 0 && parseWorkspaceOrder(null).length === 0);
  check("Bug2 上一版组序序列化 roundtrip（归一 JSON 数组）",
    parseWorkspaceOrder(serializeWorkspaceOrder(["/home/x/pi-hub/", "/home/x/gopeed", "/home/x/pi-hub"])).join(",") ===
      "/home/x/pi-hub,/home/x/gopeed");

  // 真实 localStorage 回放：模拟旧版只剩 pihub.workspaceSort（无交互键）与旧键 pihub.recentCwds 升级。
  const mem = new Map();
  let quota = Infinity;
  const used = () => [...mem.values()].reduce((n, value) => n + value.length, 0);
  globalThis.localStorage = {
    get length() { return mem.size; },
    key: (i) => [...mem.keys()][i] ?? null,
    getItem: (key) => (mem.has(key) ? mem.get(key) : null),
    setItem: (key, value) => {
      if (used() - (mem.get(key)?.length ?? 0) + String(value).length > quota) throw new DOMException("full", "QuotaExceededError");
      mem.set(key, String(value));
    },
    removeItem: (key) => { mem.delete(key); },
  };
  const { loadWorkspaceInteractionPrefs } = await mod("session-prefs.js");
  mem.set("pihub.workspaceSort", "interaction");
  const oldLoad = loadWorkspaceInteractionPrefs();
  check("Bug2 旧版升级首载：缺交互键不崩（回空表），排序档仍 interaction，首屏由初始兜底序接管",
    oldLoad.recentWorkspaces.length === 0 && oldLoad.workspaceOrder.length === 0 &&
      sortWorkspaceGroups(workspacesFixture, "interaction", { previousOrder: initial }).map((g) => g.path).join(",") === initial.join(","));
  mem.clear();
  mem.set("pihub.recentCwds", "/home/x/pi-hub\n/home/x/gopeed");
  const legacyLoad = loadWorkspaceInteractionPrefs();
  check("Bug2 旧键迁移：pihub.recentCwds 读入并迁到 pihub.recentWorkspaces（旧键保留）",
    legacyLoad.recentWorkspaces.join(",") === "/home/x/pi-hub,/home/x/gopeed" &&
      JSON.parse(mem.get("pihub.recentWorkspaces")).join(",") === "/home/x/pi-hub,/home/x/gopeed" &&
      mem.get("pihub.recentCwds") === "/home/x/pi-hub\n/home/x/gopeed");
  mem.clear();
  mem.set("pihub.recentWorkspaces", JSON.stringify(["/home/x/pi-hub", "/home/x/gopeed"]));
  mem.set("pihub.workspaceOrder", JSON.stringify(["/home/x/gopeed", "/home/x/pi-hub", "/home/x/home", "/home/x/.pi/agent/pi-2860-1"]));
  const persistedLoad = loadWorkspaceInteractionPrefs();
  check("Bug2 新版升级回放：交互顺序/上一版组序均从 localStorage 恢复（不重置）",
    persistedLoad.recentWorkspaces.join(",") === "/home/x/pi-hub,/home/x/gopeed" &&
      persistedLoad.workspaceOrder.join(",") === "/home/x/gopeed,/home/x/pi-hub,/home/x/home,/home/x/.pi/agent/pi-2860-1");
  const replayOrder = sortWorkspaceGroups(workspacesFixture, "interaction", {
    activePath: "/home/x/pi-hub", recentWorkspaces: persistedLoad.recentWorkspaces,
    previousOrder: persistedLoad.workspaceOrder,
  }).map((g) => g.path);
  check("Bug2 升级后交互档：activePath → 持久化最近交互 → 上一版组序（测试工作区不跳前）",
    replayOrder.join(",") === "/home/x/pi-hub,/home/x/gopeed,/home/x/home,/home/x/.pi/agent/pi-2860-1", replayOrder.join(","));

  // 显式刷新全量回放本地状态（bug1）：重读分组/折叠/排序档，并把自定义分组 tab 过滤复位到默认——
  // 否则用户在自定义 tab 里刷新，别的分组/未分组里 TUI 新开的会话永远看不见（F5 则保持上次选中 tab）。
  const { resyncDrawerLocalState } = await mod("session-prefs.js");
  const { state: sharedState } = await mod("state.js");
  mem.clear();
  mem.set("pihub.workspaceGroups", JSON.stringify({ version: 1, groups: [{ id: "g-pi", name: "pi", paths: ["/home/x/pi-hub"] }] }));
  mem.set("pihub.collapsedGroups", JSON.stringify(["/home/x/pi-hub"]));
  mem.set("pihub.workspaceSort", "size");
  sharedState.workspaceGroups = [];
  sharedState.collapsedGroups = [];
  sharedState.workspaceSortMode = "interaction";
  sharedState.activeWorkspaceGroupTab = "g-pi";
  resyncDrawerLocalState();
  check("刷新全量回放：重读本地分组/折叠/排序档并复位分组 tab（自定义 tab → 默认）",
    sharedState.workspaceGroups.length === 1 && sharedState.workspaceGroups[0].id === "g-pi" &&
      sharedState.collapsedGroups.join(",") === "/home/x/pi-hub" &&
      sharedState.workspaceSortMode === "size" && sharedState.activeWorkspaceGroupTab === "__all__" &&
      mem.get("pihub.activeWorkspaceGroupTab") === "__all__",
    JSON.stringify({ tab: sharedState.activeWorkspaceGroupTab, sort: sharedState.workspaceSortMode }));

  // F5 回放（用户报「新建分组后 F5 分组没了」）：新建分组切到新组 tab 后落盘，重载按存储恢复选中；
  // 旧数据缺键/坏 id 回落默认，坏实现的「刷新必回 __all__」阴控必须与期望相反。
  const { loadWorkspaceGroupPrefs, saveWorkspaceGroups, setActiveWorkspaceGroupTab } = await mod("session-prefs.js");
  mem.clear();
  sharedState.workspaceGroups = [];
  sharedState.activeWorkspaceGroupTab = "__all__";
  saveWorkspaceGroups([{ id: "g-new", name: "新建组", paths: [] }]);
  setActiveWorkspaceGroupTab("g-new");
  const savedTab = mem.get("pihub.activeWorkspaceGroupTab");
  sharedState.workspaceGroups = [];
  sharedState.activeWorkspaceGroupTab = "__all__";
  loadWorkspaceGroupPrefs();
  check("F5 回放：新建分组切到新组 tab 后重载仍选中该组（不回落未分组）",
    savedTab === "g-new" && sharedState.activeWorkspaceGroupTab === "g-new" &&
      sharedState.workspaceGroups.length === 1 && sharedState.workspaceGroups[0].name === "新建组",
    JSON.stringify({ savedTab, tab: sharedState.activeWorkspaceGroupTab, groups: sharedState.workspaceGroups }));
  check("F5 回放阴控：只认默认 tab（不读持久化键）的坏实现会回落 __all__（与期望相反）",
    (mem.get("pihub.activeWorkspaceGroupTab") || "__all__") === "g-new" && "__all__" !== "g-new");
  mem.set("pihub.activeWorkspaceGroupTab", "g-gone");
  sharedState.activeWorkspaceGroupTab = "__all__";
  loadWorkspaceGroupPrefs();
  check("F5 回放：持久化 tab 指向已删分组/坏值时归一回落默认",
    sharedState.activeWorkspaceGroupTab === "__all__", sharedState.activeWorkspaceGroupTab);

  // 历史缓存占满配额时，原实现只改了内存和短 tab 键，F5 读到的仍是旧组表。
  const groups = await mod("workspace-groups.js");
  mem.clear();
  saveWorkspaceGroups([{ id: "g1", name: "原组", paths: ["/a", "/b"] }]);
  setActiveWorkspaceGroupTab("g1");
  mem.set("pihub.draft.s:1", "保留草稿");
  mem.set("pihub.history.1", "x".repeat(512));
  mem.set("pihub.history.2", "y".repeat(512));
  quota = used();
  const reloadGroups = () => {
    sharedState.workspaceGroups = [];
    sharedState.activeWorkspaceGroupTab = "__all__";
    return loadWorkspaceGroupPrefs();
  };
  saveWorkspaceGroups(groups.createWorkspaceGroupWithPaths(sharedState.workspaceGroups, "新组", ["/a"]));
  setActiveWorkspaceGroupTab("g2");
  check("F5 配额满：新组、成员和选中态均能回放；只腾出一条历史缓存，保留草稿",
    reloadGroups().length === 2 && sharedState.activeWorkspaceGroupTab === "g2" &&
      groups.groupOfWorkspace(sharedState.workspaceGroups, "/a") === "g2" && mem.get("pihub.draft.s:1") === "保留草稿" &&
      [...mem.keys()].filter((k) => k.startsWith("pihub.history.")).length === 1);
  saveWorkspaceGroups(groups.renameWorkspaceGroup(sharedState.workspaceGroups, "g2", "改名"));
  saveWorkspaceGroups(groups.moveWorkspaceToGroup(sharedState.workspaceGroups, "/b", "g2"));
  saveWorkspaceGroups(groups.moveWorkspaceGroupToIndex(sharedState.workspaceGroups, "g2", 0));
  check("F5 回放：改名、移动成员、拖拽排序", reloadGroups()[0]?.name === "改名" && sharedState.workspaceGroups[0].paths.join() === "/a,/b");
  saveWorkspaceGroups(groups.deleteWorkspaceGroup(sharedState.workspaceGroups, "g2"));
  check("F5 回放：删除选中组后只剩原组且回落默认", reloadGroups().length === 1 && sharedState.workspaceGroups[0].id === "g1" && sharedState.activeWorkspaceGroupTab === "__all__");
}

// 接线断言（行为面已在上面验证；这里防刷新/实时/渲染入口被绕过）
{
  const read = (rel) => fs.readFileSync(path.join(WEB, rel), "utf8");
  const sessionsSrc = read("sessions.js");
  const prefSrc = read("session-prefs.js");
  const drawerSrc = read("drawer.js");
  const drawerOrderSrc = read("drawer-order.js");
  const liveSrc = read("live-status.js");
  check("接线：refreshSessionList 触发刷新索引对账 + 当前排序状态更新",
    /pruneIndexRequested = true;/.test(sessionsSrc) && /pruneWorkspaceIndexes\(/.test(sessionsSrc) &&
      /refreshWorkspaceSortStateForCurrentMode\(\)/.test(sessionsSrc) && /reconcileWorkspaceIndex\(/.test(prefSrc));
  check("接线：显式刷新做全量同步（重读本地索引 + 复位分组 tab + 现会话统计/刻度 + 成功提示）",
    /resyncDrawerLocalState\(\);/.test(sessionsSrc) && /export function resyncDrawerLocalState\(/.test(prefSrc) &&
      /state\.activeWorkspaceGroupTab = effectiveGroupTab\(state\.workspaceGroups, ALL_GROUP_TAB\)/.test(prefSrc) &&
      /if \(state\.sessionId\) \{ refreshStats\(\); loadMarks\(state\.sessionId\)/.test(sessionsSrc) &&
      /toast\(t\("sessions\.refreshed"\)/.test(sessionsSrc));
  check("接线：live 帧更新行 updatedAt 并在出现绿色汇报时提升重画",
    /row\.updatedAt = norm\.updatedAt/.test(liveSrc) && /syncRecentActivityAfterLive\(\)/.test(sessionsSrc) &&
      /commitRecentActivity\(/.test(prefSrc));
  check("接线：抽屉渲染使用提交式 recentActivity（recent 档行/组排序）",
    /commitRecentActivity\(state\.recentActivity/.test(drawerSrc) && /sortGroupRows\(rows, ctx\)/.test(drawerOrderSrc) &&
      /recentWorkspaceRanks: recent\.state\.workspaceRanks/.test(drawerSrc));
  const selectionSrc = read("selection.js");
  check("接线：interaction 档展示顺序快照只在分组切换/工作区展开折叠/刷新提交点失效",
    /syncInteractionOrder\(\{ mode: state\.workspaceSortMode, tab: groupTab, searching \}\)/.test(drawerSrc) &&
      /invalidateInteractionOrder\(\{ sessionPath: group\.cwd \}\)/.test(drawerSrc) &&
      /invalidateInteractionOrder\(\{ sessionPath: cwd \}\)/.test(drawerSrc) &&
      /invalidateInteractionOrder\(\{ workspace: true, sessions: true \}\)/.test(sessionsSrc) &&
      /invalidateInteractionOrder\(\{ workspace: true, sessions: true \}\)/.test(prefSrc) &&
      /rememberRecentSession\(id\)/.test(sessionsSrc) && /rememberRecentSession\(id\)/.test(selectionSrc) &&
      !/\.workspaceDisplayOrder\s*=/.test(sessionsSrc));
  check("接线：刷新裁剪受「服务端工作区表可信」守卫（不可信不调 pruneWorkspaceIndexes）",
    /workspaceData !== null && workspaceData\.supported !== false/.test(sessionsSrc) &&
      /pruneIndex && workspacesTrusted\) pruneWorkspaceIndexes\(/.test(sessionsSrc));
  const stateSrc = read("state.js");
  check("接线：交互顺序持久键在 state.js（recentWorkspaces / workspaceOrder）",
    /recentWorkspaces: "pihub\.recentWorkspaces"/.test(stateSrc) && /workspaceOrder: "pihub\.workspaceOrder"/.test(stateSrc));
  check("接线：启动回放 + 会话切换/组头点击/渲染落盘交互顺序（升级不重置）",
    /loadWorkspaceInteractionPrefs\(\)/.test(prefSrc) && /loadWorkspaceInteractionPrefs\(\);/.test(sessionsSrc) &&
      /store\(STORE_KEYS\.recentWorkspaces, serializeWorkspaceOrder\(state\.recentWorkspaces\)\)/.test(sessionsSrc) &&
      /store\(STORE_KEYS\.recentWorkspaces, serializeWorkspaceOrder\(state\.recentWorkspaces\)\)/.test(drawerSrc) &&
      /store\(STORE_KEYS\.workspaceOrder, serializeWorkspaceOrder\(visiblePaths\)\)/.test(drawerSrc));
  check("接线：首屏缺上一版组序时用 initialWorkspaceOrder 预热（不退回 path 字典序）",
    /state\.workspaceOrder\.length > 0/.test(drawerSrc) &&
      /initialWorkspaceOrder\(state\.workspaces, state\.sessions\)/.test(drawerSrc));
}

// 刷新：已迁移 / 占位工作区收集、清理占位引用口径与刷新会话对账（refresh-migrated-placeholders-r1）
{
  const serverRows = [
    { path: "/w/live", name: "live", sessions: 7, lastUsedAt: iso(5000) },
    { path: "/w/gone", name: "gone", sessions: 3, lastUsedAt: iso(4000), exists: false },
  ];
  const localPaths = JSON.stringify(["/w/local-only", "/w/valid-local", "/w/live", "/w/gone"]);
  const sessions = [
    row("s1", "/w/valid-local", 3000),
    row("s2", "/w/session-gone", 2000, { cwdExists: false }),
    row("s3", "/w/active-gone", 1000, { cwdExists: false }),
    row("s4", "/w/live", 6000),
  ];
  const collected = collectMigratedWorkspaces({ serverRows, localPaths, sessions, activePath: "/w/active-gone", trusted: true });
  const byPath = new Map(collected.map((item) => [item.path, item]));
  check("迁移收集：服务端 exists=false 进 migrated（名称/会话数/lastUsedAt 取服务端口径）",
    byPath.get("/w/gone")?.kind === "migrated" && byPath.get("/w/gone")?.name === "gone" &&
      byPath.get("/w/gone")?.sessions === 3 && byPath.get("/w/gone")?.lastUsedAt === iso(4000));
  check("迁移收集：会话行 cwdExists=false 的 cwd 也进 migrated",
    byPath.get("/w/session-gone")?.kind === "migrated" && byPath.get("/w/session-gone")?.sessions === 1 &&
      byPath.get("/w/session-gone")?.lastUsedAt === iso(2000));
  check("迁移收集：本地登记路径既不在可用服务端工作区也无有效会话 ⇒ placeholder",
    byPath.get("/w/local-only")?.kind === "placeholder" && byPath.get("/w/local-only")?.sessions === 0 &&
      byPath.get("/w/local-only")?.active === false);
  check("迁移收集：active 工作区即使目录不存在也保留并标 active=true（排序置顶）",
    byPath.get("/w/active-gone")?.active === true && collected[0]?.path === "/w/active-gone");
  check("迁移收集：普通可用工作区与有有效会话的本地路径不进迁移段",
    !byPath.has("/w/live") && !byPath.has("/w/valid-local"));
  const untrustedCollected = collectMigratedWorkspaces({ serverRows, localPaths, sessions, activePath: "/w/active-gone", trusted: false });
  check("迁移收集：trusted=false 时跳过 localPaths 占位判定（断网不把本地工作区全判占位），服务端/会话已迁移仍收口",
    !untrustedCollected.some((item) => item.path === "/w/local-only") &&
      untrustedCollected.some((item) => item.path === "/w/gone" && item.kind === "migrated") &&
      untrustedCollected.some((item) => item.path === "/w/active-gone" && item.active === true));
  check("迁移收集：无数据/坏入参返回空表",
    collectMigratedWorkspaces().length === 0 && collectMigratedWorkspaces({ serverRows: null, localPaths: "[bad", sessions: null }).length === 0);

  const mergedPaths = mergeWorkspaceList(serverRows, localPaths, [], "/w/live", sessions).map((item) => item.path);
  check("合并列表：传 sessions 后排除已迁移与无有效会话的本地占位（普通可用工作区保留）",
    mergedPaths.includes("/w/live") && mergedPaths.includes("/w/valid-local") &&
      !mergedPaths.includes("/w/gone") && !mergedPaths.includes("/w/local-only"));
  const mergedNoSessions = mergeWorkspaceList(serverRows, localPaths, [], "/w/live").map((item) => item.path);
  check("合并列表：未提供 sessions（非会话列表调用）时不判本地占位（旧口径兼容），仍滤掉 exists=false",
    mergedNoSessions.includes("/w/local-only") && !mergedNoSessions.includes("/w/gone"));
  // 回归（新建分组选了目录但未发言）：分组成员路径无服务端行/会话也保留，且不判 placeholder、刷新不剪掉。
  const groupOnly = JSON.stringify(["/w/group-only", "/w/live"]);
  const mergedGroup = mergeWorkspaceList(serverRows, groupOnly, [], "/w/live", sessions, ["/w/group-only"]).map((item) => item.path);
  check("回归：分组成员路径即使无服务端行/无会话也进普通列表（不被当本地占位过滤）",
    mergedGroup.includes("/w/group-only") && !mergedGroup.includes("/w/gone"));
  const collectedGroup = collectMigratedWorkspaces({
    serverRows, localPaths: groupOnly, sessions, activePath: "/w/live", trusted: true, groupPaths: ["/w/group-only"],
  });
  check("回归：分组成员路径不进已迁移/占位收集（不显示成「不存在的工作区」）",
    !collectedGroup.some((item) => item.path === "/w/group-only"));

  const cleaned = cleanupWorkspaceIndex({
    dropPaths: ["/w/gone/", "/w/gone"],
    localPaths: ["/w/gone", "/w/live", "/w/live", ""],
    hiddenPaths: ["/w/gone", "/w/hidden-keep"],
    pinnedPaths: ["/w/gone", "/w/pinned-keep"],
    collapsedPaths: ["/w/gone"],
    recentPaths: ["/w/gone", "/w/recent-keep"],
    groupPaths: ["/w/gone", "/w/group-keep"],
  });
  check("占位清理索引：只剔除 dropPaths（归一/去重），各索引与 groups 保留其余正常路径",
    cleaned.droppedPaths.join(",") === "/w/gone" &&
      cleaned.localPaths.join(",") === "/w/live" &&
      cleaned.hiddenPaths.join(",") === "/w/hidden-keep" &&
      cleaned.pinnedPaths.join(",") === "/w/pinned-keep" &&
      cleaned.collapsedPaths.length === 0 &&
      cleaned.recentPaths.join(",") === "/w/recent-keep" &&
      cleaned.groupPaths.join(",") === "/w/group-keep");
  check("占位清理索引阴控：坏实现保留 /w/gone 会与判据相反",
    ["/w/gone", "/w/live"].includes("/w/gone") && !cleaned.localPaths.includes("/w/gone"));

  const cleanupRows = cleanupSessionsByPaths(
    [
      row("a", "/w/gone", 1000),
      row("b", "/w/live", 2000),
      row("c", "/w/active-gone", 3000),
      row("d", "/w/gone", 4000),
    ],
    ["/w/gone"],
    { activePath: "/w/active-gone", keepId: "d" },
  );
  const cleanupIds = cleanupRows.map((item) => item.id).join(",");
  check("占位清理会话行：移除 dropPaths 下占位行，保留正常路径 + activePath + keepId（当前会话）",
    cleanupIds === "b,c,d", cleanupIds);
  check("占位清理会话行阴控：不保留 active/keepId 会把 c/d 一起误删", !cleanupIds.includes("a") && cleanupIds.includes("c"));

  const incomingRow = { id: "s1", cwd: "/w/live", name: "new", updatedAt: iso(900) };
  const oldDupRow = { id: "s1", cwd: "/w/live", name: "old", updatedAt: iso(100) };
  const mergedSessions = mergeSessionPages(
    [
      { id: "old-valid", cwd: "/w/live", name: "old-valid", updatedAt: iso(100) },
      { id: "old-cwd", cwd: "/w/session-gone", cwdExists: false, updatedAt: iso(200) },
      { id: "old-missing", cwd: "/w/gone", updatedAt: iso(300) },
      { id: "old-unknown", cwd: "/w/unknown", updatedAt: iso(400) },
      { id: "old-active", cwd: "/w/active-gone", updatedAt: iso(500) },
      oldDupRow,
    ],
    [incomingRow],
    { preferIncoming: true },
  );
  const refreshed = reconcileRefreshedSessions(mergedSessions, [incomingRow], serverRows, { activePath: "/w/active-gone" });
  const refreshedIds = refreshed.map((item) => item.id).join(",");
  check("刷新会话对账：移除过期占位（cwdExists=false / 服务端 exists=false / 未知 cwd），保留有效旧页与 active",
    refreshedIds === "s1,old-valid,old-active", refreshedIds);
  check("刷新会话对账：incoming 行覆盖旧同 id 行（保留新 name/updatedAt，旧行不复活）",
    refreshed.find((item) => item.id === "s1")?.name === "new" &&
      refreshed.filter((item) => item.id === "s1").length === 1 &&
      !refreshed.some((item) => item.name === "old"));
  const incomingStale = [{ id: "x1", cwd: "/w/gone", cwdExists: false }];
  check("刷新会话对账：本次 incoming 返回的行即使已迁移也保留（供迁移段展示），不当作旧占位删掉",
    reconcileRefreshedSessions(incomingStale, incomingStale, serverRows, {}).map((item) => item.id).join(",") === "x1");
  // 已删会话（工作区还在）：complete 响应 ⇒ 未返回的旧行全删；非 complete ⇒ 只删时间新于首屏下界的旧行，
  // 更早翻页窗口里的旧行保留。防回归：删了会话点刷新又出现、点进去报 unknown session。
  const deletedInExisting = [
    row("keep-new", "/w/live", 1000),
    row("gone-in-window", "/w/live", 950),
    row("keep-old", "/w/live", 900),
    row("older-page", "/w/live", 100),
  ];
  const partialIncoming = [row("keep-new", "/w/live", 1000), row("keep-old", "/w/live", 900)];
  const partialKept = reconcileRefreshedSessions(deletedInExisting, partialIncoming, serverRows, { complete: false });
  check("刷新会话对账（非全量）：工作区存在但窗口内缺席的旧行被剔除，早于下界的更早页保留",
    partialKept.map((item) => item.id).join(",") === "keep-new,keep-old,older-page", partialKept.map((item) => item.id).join(","));
  const completeKept = reconcileRefreshedSessions(deletedInExisting, partialIncoming, serverRows, { complete: true });
  check("刷新会话对账（全量）：未返回的旧行（含更早页）全部剔除",
    completeKept.map((item) => item.id).join(",") === "keep-new,keep-old", completeKept.map((item) => item.id).join(","));
  const completeEmpty = reconcileRefreshedSessions(deletedInExisting, [], serverRows, { complete: true });
  check("刷新会话对账（全量空列表）：已删会话不会因工作区仍在而残留", completeEmpty.length === 0, completeEmpty.length);
}

// 接线断言（refresh-migrated-placeholders-r1）：刷新 → 对账/收集 → state → 抽屉折叠段/清理回调注入
{
  const read = (rel) => fs.readFileSync(path.join(WEB, rel), "utf8");
  const sessionsSrc = read("sessions.js");
  const stateSrc = read("state.js");
  const prefSrc = read("session-prefs.js");
  const drawerSrc = read("drawer.js");
  const appSrc = read("app.js");
  const viewSrc = read("migrated-view.js");
  const css = read("style.css");
  check("接线：非翻页刷新先算 mergedSessions，再对账/收集/合并（保留既有静态锚点）",
    /const mergedSessions = mergeSessionPages\(state\.sessions, incoming, \{ preferIncoming: true \}\);/.test(sessionsSrc) &&
      /reconcileRefreshedSessions\(mergedSessions, incoming, serverRows, \{ activePath, complete: data\?\.truncated !== true \}\)/.test(sessionsSrc) &&
      /pruneIndex && workspacesTrusted\) pruneWorkspaceIndexes\(/.test(sessionsSrc) &&
      /groupPaths = workspaceGroupPaths\(state\.workspaceGroups\)/.test(sessionsSrc) &&
      /await localWorkspaceRows\(serverRows, pruneIndex\)/.test(sessionsSrc) &&
      /state\.workspaces = mergeWorkspaceList\(workspaceRows, localPaths, hiddenPaths, activePath, state\.sessions, groupPaths\);/.test(sessionsSrc) &&
      /state\.migratedWorkspaces = collectMigratedWorkspaces\(\{ serverRows: workspaceRows, localPaths, sessions: state\.sessions, activePath, trusted: workspacesTrusted, groupPaths \}\);/.test(sessionsSrc));
  check("接线：state.js 初始化 migratedWorkspaces（首屏/无数据安全）",
    /migratedWorkspaces: \[\],/.test(stateSrc));
  check("接线：显式刷新 pruneIndex 后重新读取索引并重算 workspaces/migratedWorkspaces",
    (() => {
      const at = sessionsSrc.indexOf("pruneIndex && workspacesTrusted) pruneWorkspaceIndexes(");
      const migrateAt = sessionsSrc.indexOf("state.migratedWorkspaces = collectMigratedWorkspaces(");
      const localAt = sessionsSrc.indexOf("const localPaths = parsePathList(", at);
      return at > 0 && localAt > at && migrateAt > localAt;
    })());
  check("接线：cleanupPlaceholderReferences 走 cleanupWorkspaceIndex + writeWorkspaceIndexes + cleanupSessionsByPaths，保留 active、不调删除 API",
    /export function cleanupPlaceholderReferences\(rawPaths\)/.test(prefSrc) &&
      /const activePath = currentActiveWorkspacePath\(\);/.test(prefSrc) &&
      /const dropPaths = requested\.filter\(\(p\) => p && p !== activePath\);/.test(prefSrc) &&
      /cleanupWorkspaceIndex\(\{ dropPaths, \.\.\.workspaceIndexSnapshot\(groups\) \}\)/.test(prefSrc) &&
      /writeWorkspaceIndexes\(rec, groups\);/.test(prefSrc) &&
      /cleanupSessionsByPaths\(state\.sessions, \[\.\.\.drop\], \{ activePath, keepId: state\.sessionId \}\)/.test(prefSrc) &&
      /state\.migratedWorkspaces = state\.migratedWorkspaces\.filter/.test(prefSrc) &&
      /return \{ dropped: rec\.droppedPaths, keptActive \};/.test(prefSrc) &&
      (() => {
        const from = prefSrc.indexOf("export function cleanupPlaceholderReferences(");
        const to = prefSrc.indexOf("\n}\n", from);
        const body = from >= 0 && to > from ? prefSrc.slice(from, to) : "";
        return body.length > 0 && !/\bapi\(|fetch\(|deleteSession|workspaces-delete/.test(body);
      })());
  check("接线：drawer.link 注入 cleanPlaceholders 并传给 renderMigratedSection（app.js 装配来源 sessions 转出）",
    /let openSession, newSessionIn, toggleGroupMenu, toggleSessionMenu, toggleSessionSelection, cleanPlaceholders;/.test(drawerSrc) &&
      /renderMigratedSection\(list, migratedForTab, cleanPlaceholders\)/.test(drawerSrc) &&
      /workspaceInGroupTab\(state\.workspaceGroups, groupTab, item\?\.path\)/.test(drawerSrc) &&
      /cleanPlaceholders: sessions\.cleanupPlaceholderReferences/.test(appSrc) &&
      /export \{[\s\S]{0,160}cleanupPlaceholderReferences[\s\S]{0,160}\};/.test(sessionsSrc));
  check("接线：migrated-view 折叠段 DOM 结构与样式类齐全（复用 inactive 折叠风格）",
    /migrated-section-head/.test(viewSrc) && /migrated-toggle/.test(viewSrc) && /migrated-clean-all/.test(viewSrc) &&
      /migrated-item/.test(viewSrc) && /migrated-info/.test(viewSrc) && /migrated-name/.test(viewSrc) &&
      /migrated-path/.test(viewSrc) && /migrated-line/.test(viewSrc) && /migrated-count/.test(viewSrc) &&
      /migrated-clean/.test(viewSrc) && /badge migrated/.test(viewSrc) &&
      /\.migrated-section-head\s*\{/.test(css) && /\.migrated-toggle\s*\{/.test(css) &&
      /\.migrated-clean-all\s*,\s*\n\.migrated-clean\s*\{/.test(css) && /\.migrated-item\s*\{/.test(css) &&
      /\.migrated-line\s*\{/.test(css) && /\.badge\.migrated\s*\{/.test(css));
}

console.log(`WEB-RECENT-ACTIVITY: ${fails === 0 ? "OK" : `FAIL (${fails}/${total})`}`);
process.exit(fails === 0 ? 0 : 1);
