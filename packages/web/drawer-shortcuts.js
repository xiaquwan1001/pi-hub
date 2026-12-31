// FIX-B P1-5/P2：薄壳抽屉三行入口（开启新对话 / 新建工作区 / 搜索聚焦）与欢迎态工作目录切换。
// 依赖上层动作经 linkDrawerShortcuts 注入（避免 actions ↔ 本模块 import 环）；复用现有 cwd-picker 能力。
import { $, state, store, STORE_KEYS } from "./state.js";
import { t } from "./i18n.js";
import { draftCwdOfKey } from "./compose.js";
import { showError, toast } from "./net.js";
import { openCwdPickerFor } from "./cwd-picker.js";

let deps = null;
let bound = false;

/** 由 actions.js#bindSessionActions 注入上层动作（newSessionIn/prepareNewSession/...）。 */
export function linkDrawerShortcuts(next) {
  deps = next && typeof next === "object" ? next : null;
}

function currentCwd() {
  return state.session?.cwd || draftCwdOfKey(state.draftKey) || store(STORE_KEYS.cwd) || null;
}

/** 欢迎态工作目录 chip：复用共享 cwd-picker，选完落到该工作区的新会话草稿。 */
export async function pickWelcomeCwd(opener = null) {
  return openCwdPickerFor({
    initialPath: currentCwd() || "",
    opener,
    onPick: (picked) => {
      deps?.newSessionIn?.(picked);
    },
  });
}

/** 抽屉「新建工作区」：选择目录 → 校验并登记本机工作区（复用 prepareNewSession 口径）。 */
export async function addWorkspaceFromPicker(opener = null) {
  return openCwdPickerFor({
    initialPath: currentCwd() || "",
    opener,
    onPick: async (picked) => {
      try {
        const path = await deps.prepareNewSession(picked);
        deps.setNewSessionOpen(false);
        await deps.loadSessions().catch(() => {});
        deps.renderDrawer();
        toast(t("drawer.workspaceAdded", { path }));
      } catch (err) {
        showError(t("actions.createFailed", { message: err.message }));
      }
    },
  });
}

/** 绑定薄壳抽屉三行入口（actions.js#bindSessionActions 调用一次）。 */
export function bindDrawerShortcuts() {
  if (bound) return;
  bound = true;
  $("btn-drawer-new-chat").addEventListener("click", () => deps?.newSessionIn?.(currentCwd()));
  $("btn-drawer-new-workspace").addEventListener("click", () => {
    addWorkspaceFromPicker($("btn-drawer-new-workspace")).catch(() => {});
  });
  $("btn-drawer-search").addEventListener("click", () => {
    const input = $("session-search");
    if (!input) return;
    input.scrollIntoView?.({ block: "nearest" });
    input.focus();
    input.select?.();
  });
}
