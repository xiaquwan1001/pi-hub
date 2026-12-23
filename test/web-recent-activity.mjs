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
const WEB = path.resolve(HERE, "..", "..", "pi-hub-web");
const mod = (name) => import(pathToFileURL(path.join(WEB, name)).href);
const {
  commitRecentActivity, greenReportIds, createRecentActivityState,
  sortGroupRows, reconcileWorkspaceIndex, refreshWorkspaceSortState,
} = await mod("model-status.js");
const { sortWorkspaceGroups, workspaceSortModeOf } = await mod("workspaces.js");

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

  // e) 刷新：失效目录/他主机目录立刻删除；工作区按当前排序状态重算
  const allCwds = ["/w/a", "/w/b", "/stale/gone", "/host-b/only"];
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
    groupPaths: ["/stale/gone", "/w/a", "/host-b/only"],
  });
  check("e) 刷新剔除不存在/他主机目录（local/hidden/pinned/collapsed/recent/group）",
    rec.localPaths.join(",") === "/w/a,/w/b" && rec.hiddenPaths.join(",") === "/w/a" &&
      rec.pinnedPaths.join(",") === "/w/a" && rec.collapsedPaths.length === 0 &&
      rec.recentPaths.join(",") === "/w/b" && rec.groupPaths.join(",") === "/w/a");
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
    groupPaths: ["/host-b/other"],
  });
  check("f) 主机隔离：本机空列表/他主机路径不串（只保留当前主机目录）",
    hostB.localPaths.join(",") === "/host-a/proj" && hostB.pinnedPaths.length === 0 &&
      hostB.recentPaths.join(",") === "/host-a/proj" && hostB.groupPaths.length === 0);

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

// 接线断言（行为面已在上面验证；这里防刷新/实时/渲染入口被绕过）
{
  const read = (rel) => fs.readFileSync(path.join(WEB, rel), "utf8");
  const sessionsSrc = read("sessions.js");
  const prefSrc = read("session-prefs.js");
  const drawerSrc = read("drawer.js");
  const liveSrc = read("live-status.js");
  check("接线：refreshSessionList 触发刷新索引对账 + 当前排序状态更新",
    /pruneIndexRequested = true;/.test(sessionsSrc) && /pruneWorkspaceIndexes\(/.test(sessionsSrc) &&
      /refreshWorkspaceSortStateForCurrentMode\(\)/.test(sessionsSrc) && /reconcileWorkspaceIndex\(/.test(prefSrc));
  check("接线：live 帧更新行 updatedAt 并在出现绿色汇报时提升重画",
    /row\.updatedAt = norm\.updatedAt/.test(liveSrc) && /syncRecentActivityAfterLive\(\)/.test(sessionsSrc) &&
      /commitRecentActivity\(/.test(prefSrc));
  check("接线：抽屉渲染使用提交式 recentActivity（recent 档行/组排序）",
    /commitRecentActivity\(state\.recentActivity/.test(drawerSrc) && /sortGroupRows\(rows, ctx\)/.test(drawerSrc) &&
      /recentWorkspaceRanks: recent\.state\.workspaceRanks/.test(drawerSrc));
  check("接线：刷新裁剪受「服务端工作区表可信」守卫（不可信不调 pruneWorkspaceIndexes）",
    /workspaceData !== null && workspaceData\.supported !== false/.test(sessionsSrc) &&
      /pruneIndex && workspacesTrusted\) pruneWorkspaceIndexes\(/.test(sessionsSrc));
}

console.log(`WEB-RECENT-ACTIVITY: ${fails === 0 ? "OK" : `FAIL (${fails}/${total})`}`);
process.exit(fails === 0 ? 0 : 1);
