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
const WEB = path.join(ROOT, "pi-hub-web");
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
  createWorkspaceGroup,
  renameWorkspaceGroup,
  deleteWorkspaceGroup,
  moveWorkspaceGroup,
  workspaceGroupTabs,
  activeWorkspaceGroupTab,
  resolveGroupTab,
} = await import(pathToFileURL(path.join(WEB, "workspace-groups.js")).href);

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
  // CRUD
  const created = m.createWorkspaceGroup(norm, "  生活 ");
  ck("createWorkspaceGroup 追加且 id 不冲突", created.length === 3 && created[2].name === "生活" && created[2].id !== "g1" && created[2].id !== "g2");
  ck("createWorkspaceGroup 空名忽略", JSON.stringify(m.createWorkspaceGroup(norm, "   ")) === JSON.stringify(norm));
  const renamed = m.renameWorkspaceGroup(norm, "g1", "新名");
  ck("renameWorkspaceGroup", renamed[0].name === "新名" && m.renameWorkspaceGroup(norm, "g1", " ")[0].name === "工作");
  ck("deleteWorkspaceGroup 路径回未分组", m.groupOfWorkspace(m.deleteWorkspaceGroup(norm, "g1"), "/a") === "" && m.deleteWorkspaceGroup(norm, "nx").length === norm.length);
  ck("moveWorkspaceGroup 上下移与边界", m.moveWorkspaceGroup(norm, "g1", 1)[1].id === "g1" && m.moveWorkspaceGroup(norm, "g1", -1)[0].id === "g1" && m.moveWorkspaceGroup(norm, "g2", 1)[1].id === "g2");
  // tab 过滤（web-group-ux-r1：不显示「未分组」chip，未归属工作区只在「全部」）
  ck("workspaceInGroupTab 全部/组/未归属只在全部", m.workspaceInGroupTab(norm, m.ALL_GROUP_TAB, "/a") && m.workspaceInGroupTab(norm, m.ALL_GROUP_TAB, "/x") && !m.workspaceInGroupTab(norm, "g2", "/a") && m.workspaceInGroupTab(norm, "g2", "/d") && !m.workspaceInGroupTab(norm, "g2", "/x"));
  const tabs = m.workspaceGroupTabs(norm, [{ path: "/a" }, { path: "/d" }, { path: "/x" }]);
  ck("workspaceGroupTabs 只有全部与自定义组（无未分组）", tabs.map((t) => t.id).join(",") === `${m.ALL_GROUP_TAB},g1,g2` && tabs.every((t) => t.kind !== "ungrouped"));
  const tabsNoGroups = m.workspaceGroupTabs([], [{ path: "/x" }]);
  ck("workspaceGroupTabs 无分组时仅全部（未归属放全部）", tabsNoGroups.length === 1 && tabsNoGroups[0].id === m.ALL_GROUP_TAB);
  ck("activeWorkspaceGroupTab 未归属不给 chip 指示", m.activeWorkspaceGroupTab(norm, "/d") === "g2" && m.activeWorkspaceGroupTab(norm, "/x") === "" && m.activeWorkspaceGroupTab(norm, "") === "");
  ck("resolveGroupTab 组被删/旧未分组值回落全部", m.resolveGroupTab(norm, "g1") === "g1" && m.resolveGroupTab(norm, "gone") === m.ALL_GROUP_TAB && m.resolveGroupTab(norm, m.UNGROUPED_GROUP_TAB) === m.ALL_GROUP_TAB);
  return red;
}

const red = groupModelChecks({
  ALL_GROUP_TAB, UNGROUPED_GROUP_TAB, normalizeWorkspaceGroups, parseWorkspaceGroups,
  serializeWorkspaceGroups, groupOfWorkspace, workspaceInGroupTab, moveWorkspaceToGroup,
  createWorkspaceGroup, renameWorkspaceGroup, deleteWorkspaceGroup, moveWorkspaceGroup,
  workspaceGroupTabs, activeWorkspaceGroupTab, resolveGroupTab,
});
for (const name of [
  "坏值回空表", "分组形状坏值丢弃", "归一化 id 去重 + 路径跨组保首次 + 尾斜杠", "序列化往返", "groupOfWorkspace",
  "moveWorkspaceToGroup 剥离旧组", "moveWorkspaceToGroup 幂等", "moveWorkspaceToGroup 目标不存在=移出",
  "moveWorkspaceToGroup 空路径不改", "createWorkspaceGroup 追加且 id 不冲突", "createWorkspaceGroup 空名忽略",
  "renameWorkspaceGroup", "deleteWorkspaceGroup 路径回未分组", "moveWorkspaceGroup 上下移与边界",
  "workspaceInGroupTab 全部/组/未归属只在全部", "workspaceGroupTabs 只有全部与自定义组（无未分组）",
  "workspaceGroupTabs 无分组时仅全部（未归属放全部）", "activeWorkspaceGroupTab 未归属不给 chip 指示",
  "resolveGroupTab 组被删/旧未分组值回落全部",
]) check(`J1 ${name}`, !red.includes(name));

// ---------- 静态接线（J2–J7） ----------
const read = (p) => fs.readFileSync(p, "utf8");
const drawer = read(path.join(WEB, "drawer.js"));
// web-modules S2 拆分：工作区偏好回放/写回在 session-prefs.js（sessions.js 转出）。
const sessions = read(path.join(WEB, "sessions.js")) + "\n" + read(path.join(WEB, "session-prefs.js"));
const dialogs = read(path.join(WEB, "dialogs.js"));
const html = read(path.join(WEB, "index.html"));
const css = read(path.join(WEB, "style.css"));
const state = read(path.join(WEB, "state.js"));
const zh = read(path.join(WEB, "i18n.zh-CN.js"));
const en = read(path.join(WEB, "i18n.en.js"));

check("J2 分组 tab 条接线：容器 + renderGroupTabs + 过滤接入 renderDrawer",
  html.includes('id="workspace-group-tabs"') && drawer.includes("function renderGroupTabs(") &&
  drawer.includes("workspaceInGroupTab(state.workspaceGroups, groupTab, group.path)") &&
  drawer.includes("activeGroups = activeGroups.filter(inGroupTab);") &&
  drawer.includes("inactiveGroups.filter(inGroupTab)") &&
  drawer.includes("const tabs = workspaceGroupTabs(state.workspaceGroups);"));
check("J3 排序与固定不回归：分组过滤在 pinnedFirst(sortWorkspaceGroups(...)) 之前",
  drawer.indexOf("activeGroups = activeGroups.filter(inGroupTab);") < drawer.indexOf("activeGroups = pinnedFirst(sortWorkspaceGroups(activeGroups"));
check("J4 搜索态忽略/隐藏分组 tab",
  drawer.includes('const groupTab = searching ? ALL_GROUP_TAB : resolveGroupTab(state.workspaceGroups, state.activeWorkspaceGroupTab);') &&
  drawer.includes("host.hidden = Boolean(searching);"));
check("J5 持久化键与写回单一入口",
  state.includes('workspaceGroups: "pihub.workspaceGroups"') && sessions.includes("loadWorkspaceGroupPrefs()") &&
  sessions.includes("store(STORE_KEYS.workspaceGroups, serializeWorkspaceGroups(state.workspaceGroups))"));
check("J6 移动与分组弹层接线 + 新建按钮（web-group-ux-r1）+ 删除二次确认 + Esc",
  html.includes('id="btn-group-move"') && html.includes('id="move-group-modal"') &&
  html.includes('id="group-manage-modal"') && dialogs.includes("function openMoveGroupDialog(") &&
  dialogs.includes("function openGroupManageDialog(") && dialogs.includes("groupManageCreateOnly") &&
  dialogs.includes("if (groupManageCreateOnly) {") && dialogs.includes("window.confirm(t(\"dialogs.groupDeleteConfirm\"") &&
  dialogs.includes("closeGroupModals();") &&
  drawer.includes("group-tab-create") && drawer.includes('t("drawer.groupCreate")') &&
  !drawer.includes("group-tab-manage") && !drawer.includes('t("drawer.groupManage")'));
check("J7 可访问性与尺寸：role=tab/aria-selected + 点击区 min-height",
  drawer.includes('btn.setAttribute("role", "tab")') && drawer.includes('btn.setAttribute("aria-selected"') &&
  css.includes(".group-tab {") && css.includes("min-height: 32px;") && css.includes(".group-pick-item {") && css.includes("min-height: 40px;"));
check("G9 i18n 键两端键表对称", [
  "drawer.groupAll", "drawer.groupUngrouped", "drawer.groupManage", "drawer.groupMoveTo",
  "drawer.groupMoveHint", "drawer.groupCreate", "drawer.groupEmpty", "dialogs.groupMoved",
  "dialogs.groupRenamePrompt", "dialogs.groupDeleteConfirm",
].every((k) => zh.includes(`"${k}"`) && en.includes(`"${k}"`)));

// ---------- 阴性控制（--selftest）：改坏实现/删接线必红 ----------
if (SELFTEST) {
  for (const control of [
    {
      label: "moveWorkspaceToGroup 只追加不剥旧组",
      file: "workspace-groups.js",
      find: "paths: g.paths.filter((p) => p !== path)",
      replace: "paths: g.paths",
      expect: "moveWorkspaceToGroup 剥离旧组",
    },
    {
      label: "normalizeWorkspaceGroups 不去重跨组路径",
      file: "workspace-groups.js",
      find: "if (!path || claimed.has(path) || paths.includes(path)) continue;",
      replace: "if (!path || paths.includes(path)) continue;",
      expect: "归一化 id 去重 + 路径跨组保首次 + 尾斜杠",
    },
    {
      label: "deleteWorkspaceGroup 不删组",
      file: "workspace-groups.js",
      find: "return base.filter((g) => g.id !== target);",
      replace: "return base;",
      expect: "deleteWorkspaceGroup 路径回未分组",
    },
  ]) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wg-selftest-"));
    try {
      for (const f of ["workspace-groups.js", "workspaces.js", "i18n.js", "i18n.zh-CN.js", "i18n.en.js"]) {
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
      const mod = await import(pathToFileURL(target).href);
      const badRed = groupModelChecks(mod);
      const ok = badRed.includes(control.expect);
      if (!ok) failures += 1;
      console.log(`${ok ? "PASS" : "FAIL"} SELFTEST 坏样本必红：${control.label}（红 ${badRed.length} 条）`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
}

console.log(failures ? `\nWEB-WORKSPACE-GROUPS: FAIL (${failures})` : "\nWEB-WORKSPACE-GROUPS: OK");
process.exit(failures ? 1 : 0);
