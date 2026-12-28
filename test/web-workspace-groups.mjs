#!/usr/bin/env node
// 工作区自定义分组（PLAN workspace-groups-r1，INTERACTION-SPEC X19）判据：
//   J1 纯函数归一化/移动/分组 CRUD 与坏值容错；
//   J2/J3/J4 tab 过滤语义、搜索态跨组（静态接线）；
//   J5 持久化写回（静态接线）；J6 管理弹层/二次确认；J7 可访问性与尺寸；
// 带 --selftest 阴性控制（改坏实现/删接线必须判红）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, "..");
const ROOT = path.resolve(SERVER, "..");
const WEB = path.join(SERVER, "packages", "web");
const SELFTEST = process.argv.includes("--selftest");

const {
  ALL_GROUP_TAB,
  UNGROUPED_GROUP_TAB,
  normalizeWorkspaceGroups,
  parseWorkspaceGroups,
  serializeWorkspaceGroups,
  groupOfWorkspace,
  workspaceInGroupTab,
  moveWorkspaceToGroup,
  moveWorkspacesToGroup,
  createWorkspaceGroup,
  renameWorkspaceGroup,
  deleteWorkspaceGroup,
  moveWorkspaceGroup,
  moveWorkspaceGroupToIndex,
  workspaceGroupTabs,
  effectiveGroupTab,
  activeWorkspaceGroupTab,
  resolveGroupTab,
  createWorkspaceGroupWithPaths,
  nextActiveGroupTabAfterCreate,
  workspaceGroupPaths,
} = await import(pathToFileURL(path.join(WEB, "workspace-groups.js")).href);
// N4（user-todo-20261220-r2）：本地工作区登记/清 hidden 的纯函数（workspaces.js）。
const { addLocalWorkspacePaths, removeHiddenWorkspacePaths } = await import(pathToFileURL(path.join(WEB, "workspaces.js")).href);

let failures = 0;
function check(name, ok, detail = "") {
  if (ok) console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`);
  else {
    failures += 1;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

/** 对一份 workspace-groups 模块跑纯函数断言，返回失败名列表（真测与阴控共用）。 */
export function groupModelChecks(m) {
  const red = [];
  const ck = (name, ok) => { if (!ok) red.push(name); };
  // J1 坏值 / 归一化
  ck("坏值回空表", m.parseWorkspaceGroups("not json").length === 0 && m.parseWorkspaceGroups("").length === 0 && m.parseWorkspaceGroups(null).length === 0);
  ck("分组形状坏值丢弃", m.normalizeWorkspaceGroups({ groups: [null, 1, { id: "", name: "x" }, { id: "g1", name: "工作", paths: ["/a/", "/a", "/b"] }] }).length === 1);
  const norm = m.normalizeWorkspaceGroups({
    groups: [
      { id: "g1", name: " 工作 ", paths: ["/a/", "/a", "/b"] },
      { id: "g1", name: "重复 id", paths: ["/c"] },
      { id: "g2", name: "", paths: ["/b", "/d"] },
    ],
  });
  ck("归一化 id 去重 + 路径跨组保首次 + 尾斜杠", norm.length === 2 && norm[0].name === "工作" && norm[0].paths.join(",") === "/a,/b" && norm[1].paths.join(",") === "/d" && norm[1].name === "g2");
  const round = m.parseWorkspaceGroups(m.serializeWorkspaceGroups(norm));
  ck("序列化往返", JSON.stringify(round) === JSON.stringify(norm));
  ck("groupOfWorkspace", m.groupOfWorkspace(norm, "/a/") === "g1" && m.groupOfWorkspace(norm, "/d") === "g2" && m.groupOfWorkspace(norm, "/x") === "");
  // 移动（旧组剥离 + 幂等 + 不存在目标 = 移出）
  const moved = m.moveWorkspaceToGroup(norm, "/a", "g2");
  ck("moveWorkspaceToGroup 剥离旧组", m.groupOfWorkspace(moved, "/a") === "g2" && !moved[0].paths.includes("/a"));
  ck("moveWorkspaceToGroup 幂等", JSON.stringify(m.moveWorkspaceToGroup(moved, "/a", "g2")) === JSON.stringify(moved));
  ck("moveWorkspaceToGroup 目标不存在=移出", m.groupOfWorkspace(m.moveWorkspaceToGroup(moved, "/a", "nx"), "/a") === "");
  ck("moveWorkspaceToGroup 空路径不改", JSON.stringify(m.moveWorkspaceToGroup(norm, "", "g1")) === JSON.stringify(norm));
  // D9（web-group-ux-r2）：批量移动（幂等、批量剥旧组、去重、空 target=移出）
  const batch = m.moveWorkspacesToGroup(norm, ["/a/", "/d", "/a", "", "/x"], "g2");
  ck("D9 moveWorkspacesToGroup 批量剥旧组并加入目标（去重保序/空串忽略）",
    batch.length === 2 && batch[0].paths.join(",") === "/b" && batch[1].paths.join(",") === "/a,/d,/x" && m.groupOfWorkspace(batch, "/a") === "g2" && m.groupOfWorkspace(batch, "/d") === "g2");
  ck("D9 moveWorkspacesToGroup 幂等", JSON.stringify(m.moveWorkspacesToGroup(batch, ["/a", "/d", "/x"], "g2")) === JSON.stringify(batch));
  ck("D9 moveWorkspacesToGroup 空 target=全部移出", m.moveWorkspacesToGroup(batch, ["/a", "/d"], "").every((g) => g.paths.every((p) => p !== "/a" && p !== "/d")));
  ck("D9 moveWorkspacesToGroup 目标不存在=移出；空/坏 paths 不改", m.groupOfWorkspace(m.moveWorkspacesToGroup(batch, ["/a"], "nx"), "/a") === "" &&
    JSON.stringify(m.moveWorkspacesToGroup(norm, [], "g1")) === JSON.stringify(norm) && JSON.stringify(m.moveWorkspacesToGroup(norm, null, "g1")) === JSON.stringify(norm));
  // CRUD
  const created = m.createWorkspaceGroup(norm, "  生活 ");
  ck("createWorkspaceGroup 追加且 id 不冲突", created.length === 3 && created[2].name === "生活" && created[2].id !== "g1" && created[2].id !== "g2");
  ck("createWorkspaceGroup 空名忽略", JSON.stringify(m.createWorkspaceGroup(norm, "   ")) === JSON.stringify(norm));
  const renamed = m.renameWorkspaceGroup(norm, "g1", "新名");
  ck("renameWorkspaceGroup", renamed[0].name === "新名" && m.renameWorkspaceGroup(norm, "g1", " ")[0].name === "工作");
  ck("deleteWorkspaceGroup 路径回未分组", m.groupOfWorkspace(m.deleteWorkspaceGroup(norm, "g1"), "/a") === "" && m.deleteWorkspaceGroup(norm, "nx").length === norm.length);
  ck("moveWorkspaceGroup 上下移与边界", m.moveWorkspaceGroup(norm, "g1", 1)[1].id === "g1" && m.moveWorkspaceGroup(norm, "g1", -1)[0].id === "g1" && m.moveWorkspaceGroup(norm, "g2", 1)[1].id === "g2");
  // 拖拽排序：insertIndex 为「移除该组后的剩余列表」插入下标（越界夹到末端；原位/不存在原样返回）
  ck("moveWorkspaceGroupToIndex 拖拽落点与边界", m.moveWorkspaceGroupToIndex(norm, "g1", 1)[0].id === "g2" && m.moveWorkspaceGroupToIndex(norm, "g1", 1)[1].id === "g1" &&
    m.moveWorkspaceGroupToIndex(norm, "g2", 0)[0].id === "g2" && m.moveWorkspaceGroupToIndex(norm, "g2", 0)[1].id === "g1" &&
    m.moveWorkspaceGroupToIndex(norm, "g1", 99)[1].id === "g1" && JSON.stringify(m.moveWorkspaceGroupToIndex(norm, "nx", 0)) === JSON.stringify(norm) &&
    JSON.stringify(m.moveWorkspaceGroupToIndex(norm, "g1", "bad")) === JSON.stringify(norm));
  // tab 过滤（默认只收未归属分组的工作区：已归属分组的不再重复出现在默认）
  ck("workspaceInGroupTab 默认只含未归属/自定义组", !m.workspaceInGroupTab(norm, m.ALL_GROUP_TAB, "/a") && m.workspaceInGroupTab(norm, m.ALL_GROUP_TAB, "/x") && m.workspaceInGroupTab(norm, m.UNGROUPED_GROUP_TAB, "/x") && !m.workspaceInGroupTab(norm, m.UNGROUPED_GROUP_TAB, "/a") && !m.workspaceInGroupTab(norm, "g2", "/a") && m.workspaceInGroupTab(norm, "g2", "/d") && !m.workspaceInGroupTab(norm, "g2", "/x"));
  const tabs = m.workspaceGroupTabs(norm, [{ path: "/a" }, { path: "/d" }, { path: "/x" }]);
  ck("workspaceGroupTabs 只有全部与自定义组（无未分组）", tabs.map((t) => t.id).join(",") === `${m.ALL_GROUP_TAB},g1,g2` && tabs.every((t) => t.kind !== "ungrouped"));
  const tabsNoGroups = m.workspaceGroupTabs([], [{ path: "/x" }]);
  ck("workspaceGroupTabs 无分组时仅默认", tabsNoGroups.length === 1 && tabsNoGroups[0].id === m.ALL_GROUP_TAB);
  const tabsHidden = m.workspaceGroupTabs(norm, undefined, { hideUngrouped: true });
  ck("workspaceGroupTabs hideUngrouped 隐藏未分组 tab", tabsHidden.map((t) => t.id).join(",") === "g1,g2" && tabsHidden.every((t) => t.kind === "group"));
  ck("effectiveGroupTab 隐藏未分组时回落首组、无组时保留默认",
    m.effectiveGroupTab(norm, m.ALL_GROUP_TAB, { hideUngrouped: true }) === "g1" &&
    m.effectiveGroupTab(norm, "g2", { hideUngrouped: true }) === "g2" &&
    m.effectiveGroupTab(norm, "gone", { hideUngrouped: true }) === "g1" &&
    m.effectiveGroupTab(norm, m.ALL_GROUP_TAB, { hideUngrouped: false }) === m.ALL_GROUP_TAB &&
    m.effectiveGroupTab([], m.ALL_GROUP_TAB, { hideUngrouped: true }) === m.ALL_GROUP_TAB);
  ck("activeWorkspaceGroupTab 未归属不给 chip 指示", m.activeWorkspaceGroupTab(norm, "/d") === "g2" && m.activeWorkspaceGroupTab(norm, "/x") === "" && m.activeWorkspaceGroupTab(norm, "") === "");
  ck("resolveGroupTab 组被删/旧未分组值回落全部", m.resolveGroupTab(norm, "g1") === "g1" && m.resolveGroupTab(norm, "gone") === m.ALL_GROUP_TAB && m.resolveGroupTab(norm, m.UNGROUPED_GROUP_TAB) === m.ALL_GROUP_TAB);
  // N4（user-todo-20261220-r2）：新建分组直接带目录
  const n4 = m.createWorkspaceGroupWithPaths(norm, "  新组 ", ["/a/", "/a", "/c", "/e/../e2", "", null, 5]);
  ck("N4 createWorkspaceGroupWithPaths 空名忽略", JSON.stringify(m.createWorkspaceGroupWithPaths(norm, "   ", ["/a"])) === JSON.stringify(norm));
  ck("N4 createWorkspaceGroupWithPaths 路径按选择顺序归一/去重/坏值丢弃",
    n4.length === 3 && n4[2].name === "新组" && n4[2].paths.join(",") === "/a,/c,/e2" && n4[2].id !== "g1" && n4[2].id !== "g2");
  ck("N4 createWorkspaceGroupWithPaths 从旧组剥除（一个工作区至多属一组）",
    n4[0].paths.join(",") === "/b" && n4[1].paths.join(",") === "/d" && m.groupOfWorkspace(n4, "/a") === n4[2].id && m.groupOfWorkspace(n4, "/c") === n4[2].id);
  ck("N4 createWorkspaceGroupWithPaths 非数组 rawPaths 不崩（空 paths）",
    JSON.stringify(m.createWorkspaceGroupWithPaths(norm, "空", null)[2].paths) === "[]" && JSON.stringify(m.createWorkspaceGroupWithPaths(norm, "空", "x")[2].paths) === "[]");
  ck("N4 createWorkspaceGroup 旧签名（无 paths）行为不变",
    JSON.stringify(m.createWorkspaceGroup(norm, "生活2")) === JSON.stringify(m.createWorkspaceGroupWithPaths(norm, "生活2", [])) &&
    m.createWorkspaceGroup(norm, "生活2")[2].paths.length === 0);
  ck("N4 nextActiveGroupTabAfterCreate 返回新组 id；空表/坏值回落全部",
    m.nextActiveGroupTabAfterCreate(n4) === n4[2].id && m.nextActiveGroupTabAfterCreate([]) === m.ALL_GROUP_TAB && m.nextActiveGroupTabAfterCreate("bad") === m.ALL_GROUP_TAB);
  ck("workspaceGroupPaths 汇总分组成员路径（归一去重保序，坏值安全）",
    m.workspaceGroupPaths(norm).join(",") === "/a,/b,/d" &&
    m.workspaceGroupPaths(n4).join(",") === "/b,/d,/a,/c,/e2" &&
    m.workspaceGroupPaths(null).length === 0);
  return red;
}

/** N4 本地工作区登记/清 hidden 纯函数断言（workspaces.js；真测与阴控共用）。 */
export function localWorkspaceChecks(w) {
  const red = [];
  const ck = (name, ok) => { if (!ok) red.push(name); };
  const added = w.addLocalWorkspacePaths(["/old/a", "/old/b/"], ["/new/x/", "/old/a", "/new/y", "", null, 7]);
  ck("N4 local 登记去重保序（原顺序保留 + 追加新路径）", added.join(",") === "/old/a,/old/b,/new/x,/new/y");
  ck("N4 local 登记忽略空/坏值", JSON.stringify(w.addLocalWorkspacePaths("bad json", ["/ok"])) === JSON.stringify(["/ok"]) && JSON.stringify(w.addLocalWorkspacePaths(["/a"], null)) === JSON.stringify(["/a"]));
  const hidden = w.removeHiddenWorkspacePaths(["/h/a/", "/h/b", "/h/c"], ["/h/a", "/h/zz"]);
  ck("N4 清 hidden 移除同路径（归一匹配）", hidden.join(",") === "/h/b,/h/c");
  return red;
}

const red = groupModelChecks({
  ALL_GROUP_TAB, UNGROUPED_GROUP_TAB, normalizeWorkspaceGroups, parseWorkspaceGroups,
  serializeWorkspaceGroups, groupOfWorkspace, workspaceInGroupTab, moveWorkspaceToGroup, moveWorkspacesToGroup,
  createWorkspaceGroup, renameWorkspaceGroup, deleteWorkspaceGroup, moveWorkspaceGroup, moveWorkspaceGroupToIndex,
  workspaceGroupTabs, effectiveGroupTab, activeWorkspaceGroupTab, resolveGroupTab,
  createWorkspaceGroupWithPaths, nextActiveGroupTabAfterCreate, workspaceGroupPaths,
});
for (const name of [
  "坏值回空表", "分组形状坏值丢弃", "归一化 id 去重 + 路径跨组保首次 + 尾斜杠", "序列化往返", "groupOfWorkspace",
  "moveWorkspaceToGroup 剥离旧组", "moveWorkspaceToGroup 幂等", "moveWorkspaceToGroup 目标不存在=移出",
  "moveWorkspaceToGroup 空路径不改",
  "D9 moveWorkspacesToGroup 批量剥旧组并加入目标（去重保序/空串忽略）", "D9 moveWorkspacesToGroup 幂等",
  "D9 moveWorkspacesToGroup 空 target=全部移出", "D9 moveWorkspacesToGroup 目标不存在=移出；空/坏 paths 不改",
  "createWorkspaceGroup 追加且 id 不冲突", "createWorkspaceGroup 空名忽略",
  "renameWorkspaceGroup", "deleteWorkspaceGroup 路径回未分组", "moveWorkspaceGroup 上下移与边界",
  "moveWorkspaceGroupToIndex 拖拽落点与边界",
  "workspaceInGroupTab 默认只含未归属/自定义组", "workspaceGroupTabs 只有全部与自定义组（无未分组）",
  "workspaceGroupTabs 无分组时仅默认", "activeWorkspaceGroupTab 未归属不给 chip 指示",
  "resolveGroupTab 组被删/旧未分组值回落全部",
  "workspaceGroupTabs hideUngrouped 隐藏未分组 tab",
  "effectiveGroupTab 隐藏未分组时回落首组、无组时保留默认",
  // N4（user-todo-20261220-r2）
  "N4 createWorkspaceGroupWithPaths 空名忽略",
  "N4 createWorkspaceGroupWithPaths 路径按选择顺序归一/去重/坏值丢弃",
  "N4 createWorkspaceGroupWithPaths 从旧组剥除（一个工作区至多属一组）",
  "N4 createWorkspaceGroupWithPaths 非数组 rawPaths 不崩（空 paths）",
  "N4 createWorkspaceGroup 旧签名（无 paths）行为不变",
  "N4 nextActiveGroupTabAfterCreate 返回新组 id；空表/坏值回落全部",
  "workspaceGroupPaths 汇总分组成员路径（归一去重保序，坏值安全）",
]) check(`J1 ${name}`, !red.includes(name));

const localRed = localWorkspaceChecks({ addLocalWorkspacePaths, removeHiddenWorkspacePaths });
for (const name of [
  "N4 local 登记去重保序（原顺序保留 + 追加新路径）",
  "N4 local 登记忽略空/坏值",
  "N4 清 hidden 移除同路径（归一匹配）",
]) check(`N4 纯函数 ${name}`, !localRed.includes(name));

// ---------- 静态接线（J2–J7） ----------
const read = (p) => fs.readFileSync(p, "utf8");
const drawer = read(path.join(WEB, "drawer.js"));
const groupTabs = read(path.join(WEB, "group-tabs.js"));
// web-modules S2 拆分：工作区偏好回放/写回在 session-prefs.js（sessions.js 转出）。
const sessions = read(path.join(WEB, "sessions.js")) + "\n" + read(path.join(WEB, "session-prefs.js"));
// N4（user-todo-20261220-r2）：分组弹层（移动到分组/管理/新建 + 目录多选）从 dialogs.js 搬到 group-dialog.js
// （dialogs.js 撞 800 行门），目录多选区的 DOM 在 group-dir-picker.js、列目录/过滤在 dir-browser.js；
// 断言按「承载实现的那组文件」拼接读。
const dialogs = read(path.join(WEB, "dialogs.js")) + "\n" + read(path.join(WEB, "group-dialog.js"));
const groupOps = read(path.join(WEB, "group-add-dialog.js"));
const dirPicker = read(path.join(WEB, "group-dir-picker.js")) + "\n" + read(path.join(WEB, "cwd-picker.js")) + "\n" + read(path.join(WEB, "dir-browser.js"));
const html = read(path.join(WEB, "index.html"));
const css = read(path.join(WEB, "style.css"));
const state = read(path.join(WEB, "state.js"));
const zh = read(path.join(WEB, "i18n.zh-CN.js"));
const en = read(path.join(WEB, "i18n.en.js"));

check("J2 分组 tab 条接线：容器 + renderGroupTabs + 过滤接入 renderDrawer",
  html.includes('id="workspace-group-tabs"') && groupTabs.includes("function renderGroupTabs(") &&
  drawer.includes("workspaceInGroupTab(state.workspaceGroups, groupTab, group.path)") &&
  drawer.includes("activeGroups = activeGroups.filter(inGroupTab);") &&
  drawer.includes("inactiveGroups.filter(inGroupTab)") &&
  groupTabs.includes("const tabs = workspaceGroupTabs(state.workspaceGroups, undefined, { hideUngrouped });"));
check("J3 排序与固定不回归：分组过滤在 pinnedFirst(sortWorkspaceGroups(...)) 之前",
  drawer.indexOf("activeGroups = activeGroups.filter(inGroupTab);") < drawer.indexOf("activeGroups = pinnedFirst(orderWorkspaceGroupsForDisplay(sortWorkspaceGroups(activeGroups"));
check("J4 搜索态忽略/隐藏分组 tab",
  drawer.includes("const groupTab = searching") &&
  drawer.includes("effectiveGroupTab(state.workspaceGroups, state.activeWorkspaceGroupTab, { hideUngrouped: hideUngroupedWorkspaces })") &&
  groupTabs.includes("host.hidden = Boolean(searching);"));
check("J5 持久化键与写回单一入口",
  state.includes('workspaceGroups: "pihub.workspaceGroups"') && sessions.includes("loadWorkspaceGroupPrefs()") &&
  sessions.includes("store(STORE_KEYS.workspaceGroups, serializeWorkspaceGroups(state.workspaceGroups))"));
check("J8 选中分组 tab 跨 F5 持久化（新建分组/点击 tab 落盘；显式刷新复位并落盘）",
  state.includes('activeWorkspaceGroupTab: "pihub.activeWorkspaceGroupTab"') &&
  sessions.includes("store(STORE_KEYS.activeWorkspaceGroupTab, state.activeWorkspaceGroupTab)") &&
  sessions.includes("const savedTab = store(STORE_KEYS.activeWorkspaceGroupTab) || ALL_GROUP_TAB;") &&
  sessions.includes("setActiveWorkspaceGroupTab(tab.dataset.groupTab ?? \"__all__\")") &&
  dialogs.includes("setActiveWorkspaceGroupTab(nextActiveGroupTabAfterCreate(state.workspaceGroups))") &&
  sessions.includes("effectiveGroupTab(state.workspaceGroups, ALL_GROUP_TAB, { hideUngrouped: state.hideUngroupedWorkspaces })"));
check("J10 隐藏未分组工作区：按钮/点击接线/过滤/持久化/i18n/空态提示",
  state.includes('hideUngroupedWorkspaces: "pihub.hideUngroupedWorkspaces"') &&
  sessions.includes("toggleHideUngroupedWorkspaces()") &&
  sessions.includes('target.closest(".group-tab-hide")') &&
  groupTabs.includes('hideToggle.dataset.groupHideUngrouped = ""') &&
  groupTabs.includes('hideToggle.setAttribute("aria-pressed", hideUngrouped ? "true" : "false")') &&
  groupTabs.includes('t(hideUngrouped ? "drawer.groupShowUngrouped" : "drawer.groupHideUngrouped")') &&
  drawer.includes("if (hideUngroupedWorkspaces && groupOfWorkspace(state.workspaceGroups, group.path) === \"\") return false;") &&
  drawer.includes('t("drawer.ungroupedHidden")') &&
  css.includes(".group-tab-hide {"));
check("J6 移动与新建分组弹层接线（无管理列表）+ 气泡菜单删除二次确认 + bindGroupTabMenu + Esc（R1 统一）",
  html.includes('id="btn-group-move"') && html.includes('id="move-group-modal"') &&
  html.includes('id="group-manage-modal"') && !html.includes('id="group-manage-list"') &&
  dialogs.includes("function openMoveGroupDialog(") && dialogs.includes("function openGroupManageDialog(") &&
  dialogs.includes("confirmDialog({ message: t(\"dialogs.groupDeleteConfirm\"") &&
  !dialogs.includes("window.confirm(") &&
  dialogs.includes("bindGroupTabMenu();") && dialogs.includes("closeGroupModals();") &&
  groupTabs.includes("group-tab-create") && groupTabs.includes('t("drawer.groupCreate")') &&
  !drawer.includes("group-tab-manage") && !drawer.includes('t("drawer.groupManage")'));
check("J7 可访问性与尺寸：role=tab/aria-selected + 点击区 min-height",
  groupTabs.includes('btn.setAttribute("role", "tab")') && groupTabs.includes('btn.setAttribute("aria-selected"') &&
  css.includes(".group-tab {") && css.includes("min-height: 32px;") && css.includes(".group-pick-item {") && css.includes("min-height: 40px;"));
check("G9 i18n 键两端键表对称", [
  "drawer.groupAll", "drawer.groupUngrouped", "drawer.groupManage", "drawer.groupMoveTo",
  "drawer.groupMoveHint", "drawer.groupCreate", "drawer.groupEmpty",
  "drawer.groupHideUngrouped", "drawer.groupShowUngrouped", "drawer.ungroupedHidden", "dialogs.groupMoved",
  "dialogs.groupRenamePrompt", "dialogs.groupDeleteConfirm",
].every((k) => zh.includes(`"${k}"`) && en.includes(`"${k}"`)));

// ---------- N4（user-todo-20261220-r2）：新建分组直接多选添加目录为分组工作区 ----------
/** N4 静态接线断言（真测与阴控共用：传一份可能被改坏的源码集合）。 */
export function n4WebChecks(src) {
  const red = [];
  const ck = (name, ok) => { if (!ok) red.push(name); };
  const gd = src.groupDialog;
  const ops = src.groupOps ?? "";
  const dp = src.dirPicker;
  // 入口/容器：index.html 只留容器（静态 <button> 会推高 A12 入口计数）；错误行 role=alert
  ck("N4-web 容器：index.html 有 #group-dir-picker（空容器）与 #group-manage-error",
    src.html.includes('id="group-dir-picker"') && src.html.includes('id="group-manage-error"') &&
    src.html.includes('id="group-manage-error" class="error" role="alert"'));
  // dialogs.js 转出 + 接线 bindGroupDirPicker（N4 多选区靠单一委托 click 监听，不再加按钮监听）
  ck("N4-web 接线：dialogs.js 转出 openGroupManageDialog/openMoveGroupDialog 并调 bindGroupDirPicker()",
    src.dialogs.includes("bindGroupDirPicker()") &&
    src.dialogs.includes("from \"./group-dialog.js\"") && src.dialogs.includes("export { openGroupManageDialog, openMoveGroupDialog };"));
  // 目录浏览：走契约端点 + list=1；只列 isDir、隐藏 `.` 开头、按名排序
  ck("N4-web 目录浏览：endpointPath(\"workspace\") + list=1 + 只认 isDir + 过滤点开头 + 排序",
    dp.includes('endpointPath("workspace")') && dp.includes("&list=1") && dp.includes("entry?.isDir") &&
    dp.includes('startsWith(".")') && dp.includes("localeCompare"));
  // 多选语义：切换目录不丢已选（selected 模块级、勾选 aria-checked、移除 aria-label、添加当前目录）
  ck("N4-web 多选：共享弹层原生 input[type=checkbox] 打钩即选 + 已选计数 + 不再单独列重复路径清单",
    dp.includes('input.type = "checkbox"') && dp.includes("input.checked = checked;") && !dp.includes('setAttribute("role", "checkbox")') &&
    dp.includes("openCwdPickerFor") && dp.includes("multi: true") && dp.includes("onPickMany") &&
    dp.includes('t("drawer.groupPickPicked", { n: selected.length })') &&
    !dp.includes('row.className = "group-dir-picked-row"') && !dp.includes("group-dir-picked-path"));
  ck("N4-web 多选：目录空态/读取失败走共享选择器键（cwdPicker.empty/loadFailed）",
    dp.includes('t("cwdPicker.empty")') && dp.includes('t("cwdPicker.loadFailed"'));
  ck("N4-web 统一选择面板：新建分组与添加工作区弹层共用目录入口容器 + 单一 click 委托",
    src.html.includes('id="add-workspaces-dir"') && src.html.includes('id="add-workspaces-error"') &&
    src.dirPicker.includes("add-workspaces-dir") && src.dirPicker.includes("document.addEventListener(\"click\", onPickerClick)") &&
    src.groupAdd.includes('openGroupDirPicker({ rootId: "add-workspaces-dir"') &&
    src.groupAdd.includes("validateWorkspaceDirs(picked)") &&
    src.groupAdd.includes("registerLocalWorkspacePaths(picked)"));
  ck("N4-web 添加工作区确认：已有勾选 ∪ 目录选择（validateWorkspaceDirs → moveWorkspacesToGroup → save/render/toast）",
    src.groupAdd.includes("selectedGroupDirPaths()") && src.groupAdd.includes("moveWorkspacesToGroup(state.workspaceGroups, paths, group.id)") &&
    src.groupAdd.includes("saveWorkspaceGroups(next);") && src.groupAdd.includes("toast(t(\"drawer.groupAddedCount\"") &&
    src.groupAdd.includes("if (picked.length) registerLocalWorkspacePaths(picked);"));
  // 提交：先逐条校验（存在 + isDir），任一无效抛 drawer.groupBadDir 并中止；通过后才建组/登记 local/清 hidden/切新组 tab
  const vAt = gd.indexOf("await validateWorkspaceDirs(picked)");
  const cAt = gd.indexOf("createWorkspaceGroupWithPaths(state.workspaceGroups, name, paths)");
  ck("N4-web 提交：先校验目录后建组（validateWorkspaceDirs 在 createWorkspaceGroupWithPaths 之前）",
    vAt >= 0 && cAt > vAt && ops.includes("async function validateWorkspaceDirs(") &&
    ops.includes('t("drawer.groupBadDir", { path })') && ops.includes("!payload?.exists || !payload?.isDir") &&
    ops.includes('api(`${endpointPath("workspace")}?path=${encodeURIComponent(path)}`)'));
  ck("N4-web 提交：建组用 createWorkspaceGroupWithPaths + 写 localWorkspaces + 清 hidden + 切新组 tab",
    gd.includes("createWorkspaceGroupWithPaths") && gd.includes("registerLocalWorkspacePaths(paths)") &&
    ops.includes("addLocalWorkspacePaths(") &&
    ops.includes("SETTINGS_STORE_KEYS.localWorkspaces") && ops.includes("removeHiddenWorkspacePaths(") &&
    ops.includes("SETTINGS_STORE_KEYS.hiddenWorkspaces") &&
    gd.includes("nextActiveGroupTabAfterCreate(state.workspaceGroups)") &&
    ops.includes("mergeWorkspaceList(state.workspaces, local, hidden)"));
  ck("N4-web 提交：新建分组弹层始终显示多选区（openGroupDirPicker）+ 关闭清状态 closeGroupDirPicker + 错误行",
    gd.includes("  openGroupDirPicker();") && gd.includes("closeGroupDirPicker()") &&
    gd.includes("setGroupManageError(") && gd.includes('$("group-manage-error")'));
  ck("N4-web 提交：空名不建组（name.trim() 守卫仍在）", gd.includes('if (!name.trim()) return;'));
  // i18n：§3 冻结 10 键两端同键且值逐字相等
  const frozen = {
    "drawer.groupPickTitle": "选择分组工作区目录",
    "drawer.groupPickDirs": "选择目录（可多选）",
    "drawer.groupPickConfirm": "添加所选目录（{n}）",
    "drawer.groupAddCurrentDir": "添加当前目录",
    "drawer.groupPickPicked": "已选 {n} 个目录",
    "drawer.groupPickRemove": "移除 {path}",
    "drawer.groupPickEmpty": "这个目录下没有子目录",
    "drawer.groupPickLoadFailed": "目录读取失败：{message}",
    "drawer.groupBadDir": "不是有效目录：{path}",
    "drawer.groupPickMultiHint": "勾选要加入分组的目录，可切换目录继续选",
  };
  ck("N4-web i18n：冻结 10 键落入 zh-CN 表且值逐字相等",
    Object.entries(frozen).every(([k, v]) => src.zh[k] === v));
  ck("N4-web i18n：冻结 10 键落入 en 表（非空且占位符一致）",
    Object.keys(frozen).every((k) => typeof src.en[k] === "string" && src.en[k].trim() !== "") &&
    Object.keys(frozen).every((k) => (src.en[k].match(/\{\w+\}/g) || []).join(",") === (frozen[k].match(/\{\w+\}/g) || []).join(",")));
  // 触控尺寸（B-34 口径 ≥40px）
  ck("N4-web 触控：勾选行/目录名/移除钮/确认钮 min-height 40px",
    /\.group-dir-check\s*\{[^}]*min-height:\s*40px/.test(src.css) &&
    /\.group-dir-name\s*\{[^}]*min-height:\s*40px/.test(src.css) &&
    /\.group-dir-picked-row \.group-dir-remove\s*\{[^}]*min-height:\s*40px/.test(src.css) &&
    /\.group-dir-picked-bar \.btn,[\s\S]*?min-height:\s*40px/.test(src.css));
  return red;
}

const { ZH_CN } = await import(pathToFileURL(path.join(WEB, "i18n.zh-CN.js")).href);
const { EN } = await import(pathToFileURL(path.join(WEB, "i18n.en.js")).href);
const n4Red = n4WebChecks({
  html,
  css,
  groupDialog: read(path.join(WEB, "group-dialog.js")),
  groupOps,
  groupAdd: read(path.join(WEB, "group-add-dialog.js")),
  dirPicker,
  dialogs: read(path.join(WEB, "dialogs.js")),
  zh: ZH_CN,
  en: EN,
});
for (const name of [
  "N4-web 容器：index.html 有 #group-dir-picker（空容器）与 #group-manage-error",
  "N4-web 接线：dialogs.js 转出 openGroupManageDialog/openMoveGroupDialog 并调 bindGroupDirPicker()",
  "N4-web 目录浏览：endpointPath(\"workspace\") + list=1 + 只认 isDir + 过滤点开头 + 排序",
  "N4-web 多选：共享弹层原生 input[type=checkbox] 打钩即选 + 已选计数 + 不再单独列重复路径清单",
  "N4-web 多选：目录空态/读取失败走共享选择器键（cwdPicker.empty/loadFailed）",
  "N4-web 统一选择面板：新建分组与添加工作区弹层共用目录入口容器 + 单一 click 委托",
  "N4-web 添加工作区确认：已有勾选 ∪ 目录选择（validateWorkspaceDirs → moveWorkspacesToGroup → save/render/toast）",
  "N4-web 提交：先校验目录后建组（validateGroupDirs 在 createWorkspaceGroupWithPaths 之前）",
  "N4-web 提交：建组用 createWorkspaceGroupWithPaths + 写 localWorkspaces + 清 hidden + 切新组 tab",
  "N4-web 提交：新建分组弹层始终显示多选区（openGroupDirPicker）+ 关闭清状态 closeGroupDirPicker + 错误行",
  "N4-web 提交：空名不建组（name.trim() 守卫仍在）",
  "N4-web i18n：冻结 10 键落入 zh-CN 表且值逐字相等",
  "N4-web i18n：冻结 10 键落入 en 表（非空且占位符一致）",
  "N4-web 触控：勾选行/目录名/移除钮/确认钮 min-height 40px",
]) check(name, !n4Red.includes(name));

// ---------- 阴性控制（--selftest）：改坏实现/删接线必红 ----------
if (SELFTEST) {
  for (const control of [
    {
      label: "moveWorkspaceToGroup 只追加不剥旧组",
      file: "workspace-groups.js",
      find: "paths: g.paths.filter((p) => p !== path)",
      replace: "paths: g.paths",
      expect: "moveWorkspaceToGroup 剥离旧组",
      set: "group",
    },
    {
      label: "D9 moveWorkspacesToGroup 只追加不剥旧组",
      file: "workspace-groups.js",
      find: "  const stripped = base.map((g) => ({ id: g.id, name: g.name, paths: g.paths.filter((p) => !moved.has(p)) }));",
      replace: "  const stripped = base.map((g) => ({ id: g.id, name: g.name, paths: g.paths.slice() }));",
      expect: "D9 moveWorkspacesToGroup 批量剥旧组并加入目标（去重保序/空串忽略）",
      set: "group",
    },
    {
      label: "normalizeWorkspaceGroups 不去重跨组路径",
      file: "workspace-groups.js",
      find: "if (!path || claimed.has(path) || paths.includes(path)) continue;",
      replace: "if (!path || paths.includes(path)) continue;",
      expect: "归一化 id 去重 + 路径跨组保首次 + 尾斜杠",
      set: "group",
    },
    {
      label: "deleteWorkspaceGroup 不删组",
      file: "workspace-groups.js",
      find: "return base.filter((g) => g.id !== target);",
      replace: "return base;",
      expect: "deleteWorkspaceGroup 路径回未分组",
      set: "group",
    },
    // N4（user-todo-20261220-r2）：纯函数坏样本
    {
      label: "N4 createWorkspaceGroupWithPaths 忽略 paths（丢路径）",
      file: "workspace-groups.js",
      find: "  if (!clean) return base;\n  const paths = normalizeSelectedPaths(rawPaths);",
      replace: "  if (!clean) return base;\n  const paths = [];",
      expect: "N4 createWorkspaceGroupWithPaths 路径按选择顺序归一/去重/坏值丢弃",
      set: "group",
    },
    {
      label: "N4 createWorkspaceGroupWithPaths 不剥旧组（保双归属）",
      file: "workspace-groups.js",
      find: "paths: g.paths.filter((p) => !paths.includes(p))",
      replace: "paths: g.paths",
      expect: "N4 createWorkspaceGroupWithPaths 从旧组剥除（一个工作区至多属一组）",
      set: "group",
    },
    {
      label: "N4 createWorkspaceGroupWithPaths 不归一（/a/ 与 /a 算两条）",
      file: "workspace-groups.js",
      find: "    const path = normalizeWorkspacePath(item);\n    if (!path || seen.has(path)) continue;",
      replace: "    const path = typeof item === \"string\" ? item.trim() : \"\";\n    if (!path || seen.has(path)) continue;",
      expect: "N4 createWorkspaceGroupWithPaths 路径按选择顺序归一/去重/坏值丢弃",
      set: "group",
    },
    {
      label: "N4 createWorkspaceGroupWithPaths 空名也建组",
      file: "workspace-groups.js",
      find: "  const clean = cleanName(name);\n  if (!clean) return base;\n  const paths = normalizeSelectedPaths(rawPaths);",
      replace: "  const clean = cleanName(name);\n  if (clean === \"\\u0000\") return base;\n  const paths = normalizeSelectedPaths(rawPaths);",
      expect: "N4 createWorkspaceGroupWithPaths 空名忽略",
      set: "group",
    },
    {
      label: "N4 addLocalWorkspacePaths 不累加原顺序（只留新路径）",
      file: "workspaces.js",
      find: "  return parsePathList([...base, ...added]);",
      replace: "  return parsePathList(added);",
      expect: "N4 local 登记去重保序（原顺序保留 + 追加新路径）",
      set: "local",
    },
    {
      label: "N4 addLocalWorkspacePaths 不归一/不去重（直接拼）",
      file: "workspaces.js",
      find: "  return parsePathList([...base, ...added]);",
      replace: "  return [...base, ...added];",
      expect: "N4 local 登记去重保序（原顺序保留 + 追加新路径）",
      set: "local",
    },
  ]) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wg-selftest-"));
    try {
      for (const f of [
        "workspace-groups.js", "workspaces.js", "protocol.generated.js", "i18n.js", "i18n.zh-CN.js", "i18n.en.js",
        "platform.js", "platform-locale.js", "platform-share.js", "platform-observe.js", "platform-sw.js", "platform-viewport.js", "platform-shell.js",
      ]) {
        fs.copyFileSync(path.join(WEB, f), path.join(tmp, f));
      }
      fs.cpSync(path.join(WEB, "i18n"), path.join(tmp, "i18n"), { recursive: true });
      const target = path.join(tmp, control.file);
      const src = fs.readFileSync(target, "utf8");
      if (!src.includes(control.find)) {
        failures += 1;
        console.log(`FAIL SELFTEST 未能替换 ${control.label}`);
        continue;
      }
      fs.writeFileSync(target, src.replace(control.find, control.replace));
      const mod = await import(pathToFileURL(control.set === "local" ? target : path.join(tmp, "workspace-groups.js")).href);
      const badRed = control.set === "local" ? localWorkspaceChecks(mod) : groupModelChecks(mod);
      const ok = badRed.includes(control.expect);
      if (!ok) failures += 1;
      console.log(`${ok ? "PASS" : "FAIL"} SELFTEST 坏样本必红：${control.label}（红 ${badRed.length} 条）`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // N4 静态接线阴控（段落替换后 n4WebChecks 必红；替换未命中计 FAIL，不假绿）
  const n4Base = {
    html,
    css,
    groupDialog: read(path.join(WEB, "group-dialog.js")),
    groupOps,
    groupAdd: read(path.join(WEB, "group-add-dialog.js")),
    dirPicker,
    dialogs: read(path.join(WEB, "dialogs.js")),
    zh: ZH_CN,
    en: EN,
  };
  for (const control of [
    {
      label: "N4-web 接线：dialogs.js 绑定 bindGroupDirPicker 被删",
      field: "dialogs",
      find: "  bindGroupDirPicker();",
      replace: "  /* removed */",
      expect: "N4-web 接线：dialogs.js 转出 openGroupManageDialog/openMoveGroupDialog 并调 bindGroupDirPicker()",
    },
    {
      label: "N4-web 目录浏览：list=1 被删",
      field: "dirPicker",
      find: "&list=1",
      replace: "",
      expect: "N4-web 目录浏览：endpointPath(\"workspace\") + list=1 + 只认 isDir + 过滤点开头 + 排序",
    },
    {
      label: "N4-web 提交：不校验 isDir（只看 exists）",
      field: "groupOps",
      find: "if (!payload?.exists || !payload?.isDir) throw",
      replace: "if (!payload?.exists) throw",
      expect: "N4-web 提交：先校验目录后建组（validateWorkspaceDirs 在 createWorkspaceGroupWithPaths 之前）",
    },
    {
      label: "N4-web 提交：不登记本地工作区（addLocalWorkspacePaths 调用被删）",
      field: "groupOps",
      find: "  const local = addLocalWorkspacePaths(parsePathList(store(SETTINGS_STORE_KEYS.localWorkspaces)), paths);",
      replace: "  const local = [];",
      expect: "N4-web 提交：建组用 createWorkspaceGroupWithPaths + 写 localWorkspaces + 清 hidden + 切新组 tab",
    },
    {
      label: "N4-web 提交：不清 hidden",
      field: "groupOps",
      find: "  const hidden = removeHiddenWorkspacePaths(parsePathList(store(SETTINGS_STORE_KEYS.hiddenWorkspaces)), paths);",
      replace: "  const hidden = parsePathList(store(SETTINGS_STORE_KEYS.hiddenWorkspaces));",
      expect: "N4-web 提交：建组用 createWorkspaceGroupWithPaths + 写 localWorkspaces + 清 hidden + 切新组 tab",
    },
    {
      label: "N4-web 提交：不切新组 tab（D-N4-1）",
      field: "groupDialog",
      find: "  setActiveWorkspaceGroupTab(nextActiveGroupTabAfterCreate(state.workspaceGroups));",
      replace: "",
      expect: "N4-web 提交：建组用 createWorkspaceGroupWithPaths + 写 localWorkspaces + 清 hidden + 切新组 tab",
    },
    {
      label: "N4-web 提交：空名也提交建组（空名守卫被删）",
      field: "groupDialog",
      find: "  if (!name.trim()) return;",
      replace: "",
      expect: "N4-web 提交：空名不建组（name.trim() 守卫仍在）",
    },
    {
      label: "N4-web i18n：zh 值被改字（非冻键值）",
      field: "zh",
      find: "x",
      replace: "x",
      expect: "N4-web i18n：冻结 10 键落入 zh-CN 表且值逐字相等",
      mutate: (src) => ({ ...src, zh: { ...src.zh, "drawer.groupPickConfirm": "添加目录（{n}）" } }),
    },
    {
      label: "N4-web 触控：勾选行 min-height 低于 40px",
      field: "css",
      find: ".group-dir-check {\n  flex: none;",
      replace: ".group-dir-check {\n  flex: none;",
      expect: "N4-web 触控：勾选行/目录名/移除钮/确认钮 min-height 40px",
      mutate: (src) => ({ ...src, css: src.css.replace(/(\.group-dir-check\s*\{[^}]*min-height:\s*)40px/, "$132px") }),
    },
  ]) {
    let mutated = n4Base;
    let applied = true;
    if (typeof control.mutate === "function") {
      mutated = control.mutate(n4Base);
      applied = JSON.stringify(mutated) !== JSON.stringify(n4Base);
    } else {
      const before = n4Base[control.field];
      const after = before.split(control.find).join(control.replace);
      applied = after !== before;
      mutated = { ...n4Base, [control.field]: after };
    }
    const badRed = n4WebChecks(mutated);
    const red = badRed.includes(control.expect);
    const ok = applied && red;
    if (!ok) failures += 1;
    console.log(`${ok ? "PASS" : "FAIL"} SELFTEST N4 坏样本必红：${control.label}${applied ? "" : "（替换未命中）"}${red ? "" : "（断言仍绿）"}`);
  }
}

console.log(failures ? `\nWEB-WORKSPACE-GROUPS: FAIL (${failures})` : "\nWEB-WORKSPACE-GROUPS: OK");
process.exit(failures ? 1 : 0);
