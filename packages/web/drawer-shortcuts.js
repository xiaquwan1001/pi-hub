// 目录切换与新建工作区共用选择器，前者换草稿，后者只登记目录。
import { $ } from "./state.js";
import { t } from "./i18n.js";
import { showError, toast } from "./net.js";
import { openCwdPickerFor } from "./cwd-picker.js";
import { newSessionCwd } from "./session-prefs.js";

export function pickWorkspace(opener, onPick) {
  return openCwdPickerFor({ initialPath: newSessionCwd() || "", opener, onPick });
}

/** 点击确认后再显示隐藏的搜索框。按下时展开会移动触点下的按钮，导致 WebView 把 click 发给别的行。 */
export function focusDrawerSearch() {
  const input = $("session-search");
  $("drawer").classList.remove("drawer-header-level-2");
  // 薄壳默认只显示「搜索」快捷行，聚焦前先展开薄壳专用搜索框（浏览器布局常显，类无副作用）。
  $("drawer").classList?.add?.("drawer-search-open");
  input.focus(); // focus 由 shell-mobile 接管展开；失焦后按原滚动位置恢复。
  input.scrollIntoView?.({ block: "nearest" });
  input.select?.();
}

/** 由 actions.js#bindSessionActions 绑定一次，直接闭包持有动作，不另设可空注入点。 */
export function bindDrawerShortcuts({ newSessionIn, prepareNewSession, setNewSessionOpen, renderDrawer }) {
  async function addWorkspace(picked) {
    try {
      const path = await prepareNewSession(picked);
      setNewSessionOpen(false);
      renderDrawer();
      toast(t("drawer.workspaceAdded", { path }));
    } catch (err) {
      showError(t("actions.createFailed", { message: err.message }));
    }
  }

  $("drawer-quick-actions").addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (button === $("btn-drawer-new-chat")) return newSessionIn(newSessionCwd());
    if (button === $("btn-drawer-new-workspace")) return pickWorkspace(button, addWorkspace);
    if (button === $("btn-drawer-search")) focusDrawerSearch();
  });
}
