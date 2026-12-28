// 抽屉工作区分组切换条（只造 DOM；点击由 sessions.js 在稳定容器上委托；右键/长按由 group-dialog.js 接线）。
import { $, state } from "./state.js";
import { t } from "./i18n.js";
import { effectiveGroupTab, workspaceGroupTabs } from "./workspace-groups.js";
import { workspaceGroupTabIndicator } from "./model-indicator.js";

/**
 * 分组切换条（workspace-groups-r1 + web-group-ux-r1 + web-group-ux-r2）：`未分组` + 自定义组（按序）
 * + 「隐藏/显示未分组」功能键 + 末尾「＋ 新建分组」按钮。
 * 「未分组」只列未归属任何自定义分组的工作区（已归属分组的不再重复出现在它里面），不画旧的未分组 chip。
 * 选中态自定义组 chip 不渲染 ⋯（管理入口只走右键 / 长按）。
 * 每个 chip 可挂状态指示点（与组头同一把尺子，不自动切 tab）：组内有活跃会话 → 蓝点；
 * 否则有已完成未读 → 绿点（活跃压过未读）。
 */
export function renderGroupTabs({ searching }) {
  const host = $("workspace-group-tabs");
  if (!host) return;
  host.textContent = "";
  host.hidden = Boolean(searching);
  if (searching) return;
  const hideUngrouped = Boolean(state.hideUngroupedWorkspaces);
  const tabs = workspaceGroupTabs(state.workspaceGroups, undefined, { hideUngrouped });
  const current = effectiveGroupTab(state.workspaceGroups, state.activeWorkspaceGroupTab, { hideUngrouped });
  const indicatorCtx = {
    rows: state.sessions,
    liveSessions: state.liveSessions,
    sessionId: state.sessionId,
    streaming: state.streaming,
    readAtMs: state.readAt,
    currentId: state.sessionId,
  };
  for (const tab of tabs) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "group-tab" + (tab.id === current ? " active" : "");
    btn.dataset.groupTab = tab.id;
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", tab.id === current ? "true" : "false");
    btn.setAttribute("aria-pressed", tab.id === current ? "true" : "false");
    const group = tab.kind === "all" ? null : state.workspaceGroups.find((g) => g.id === tab.id);
    if (tab.kind === "all") btn.textContent = t("drawer.groupAll");
    else btn.textContent = group?.name ?? tab.id;
    const indicator = workspaceGroupTabIndicator(state.workspaceGroups, tab.id, indicatorCtx);
    if (indicator !== "none") {
      const dot = document.createElement("span");
      dot.className = "group-tab-dot " + (indicator === "unread" ? "unread" : "active");
      dot.setAttribute("role", "img");
      dot.title = t(indicator === "unread" ? "liveStatus.groupUnread" : "liveStatus.groupActive");
      dot.setAttribute("aria-label", dot.title);
      btn.append(dot);
    }
    host.append(btn);
  }
  const hideToggle = document.createElement("button");
  hideToggle.type = "button";
  hideToggle.className = "group-tab-hide";
  hideToggle.dataset.groupHideUngrouped = "";
  hideToggle.setAttribute("aria-pressed", hideUngrouped ? "true" : "false");
  hideToggle.textContent = t(hideUngrouped ? "drawer.groupShowUngrouped" : "drawer.groupHideUngrouped");
  hideToggle.title = hideToggle.textContent;
  hideToggle.setAttribute("aria-label", hideToggle.textContent);
  host.append(hideToggle);
  const create = document.createElement("button");
  create.type = "button";
  create.className = "group-tab group-tab-create";
  create.textContent = "＋";
  create.title = t("drawer.groupCreate");
  create.setAttribute("aria-label", t("drawer.groupCreate"));
  host.append(create);
}
