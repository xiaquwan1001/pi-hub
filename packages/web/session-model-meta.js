// 会话模型/推理强度的客户端展示与变更：顶栏唯一展示位 + 输入栏选择器展开态 + 变更落库。
// 单独成叶子：sessions/composer/actions 都要用，避免把行数顶过 800 模块门。
"use strict";

import { $, state } from "./state.js";
import { api, toast } from "./net.js";
import { endpointPath } from "./protocol-path.js";
import { t, tError } from "./i18n.js";
import { shellUiActive } from "./platform-shell.js";
import { clearModelChoice, explicitModel, switchLiveModel, waitForModel } from "./session-model-choice.js";
import { modelValueCandidates, pickSessionModel, thinkingLevelLabel } from "./model.js";

/** 模型/强度选择器展开态：首次发送后收起（新草稿仍展开；点顶栏模型/强度标签可再展开）。 */
export function setModelSelectorsExpanded(expanded) {
  const toggle = $("composer-model-toggle");
  if (toggle) toggle.checked = Boolean(expanded);
}

/** 顶栏会话模型 + 思考强度（唯一展示位；只读当前会话真源，不跟其它会话/选择器缓存串台）。 */
export function renderSessionModelMeta() {
  const el = $("session-model-meta");
  if (!el) return;
  const model = modelValueCandidates(state.sessionId ? pickSessionModel(state.session?.model, state.items) : state.pendingModel)[0];
  const level = state.level ? thinkingLevelLabel(state.level) : "";
  const parts = [];
  if (model) parts.push(model);
  else parts.push(t("composer.modelDefault"));
  if (level) parts.push(t("composer.thinking") + " " + level);
  el.textContent = parts.join(" · ");
  el.htmlFor = shellUiActive() ? "composer-panel-toggle" : "composer-model-toggle";
  el.hidden = false;
  el.title = parts.join(" · ");
}

/** 推理强度落到当前会话：更新状态、选择器（若存在）与顶栏展示。 */
export function applyThinkingLevel(level) {
  state.level = level ?? null;
  const select = $("thinking-select");
  if (select && state.level && [...select.options].some((o) => o.value === state.level)) select.value = state.level;
  renderSessionModelMeta();
}

/** 切会话/新建草稿/回空态：清上一会话模型/强度并复位顶栏与选择器展开态。 */
export function resetSessionModelUi({ expanded = true } = {}) {
  clearModelChoice();
  state.session = null;
  state.level = null;
  setModelSelectorsExpanded(expanded);
  const el = $("session-model-meta");
  if (el) { el.hidden = true; el.textContent = ""; }
}

/** 切换当前会话模型（无会话时只记 pendingModel，首次建会话带上）。 */
export async function changeSessionModel({ provider, modelId, onChanged = null } = {}) {
  if (!state.sessionId) {
    state.pendingModel = provider && modelId ? `${provider}/${modelId}` : "";
    renderSessionModelMeta();
    return true;
  }
  if (!provider || !modelId) return false;
  const id = state.sessionId;
  return switchLiveModel(id, provider, modelId, () => {
    renderSessionModelMeta();
    onChanged?.(id);
  });
}

// /tree 后仅复核用户尚未使用的显式选择；同一模型不重复设置，避免重置推理强度。
export async function restoreRewindModel(id, before) {
  if (!(await waitForModel(id))) return false;
  if (!before || before !== explicitModel(id)) return true;
  if (!(await changeSessionModel(before))) return false;
  return waitForModel(id);
}

/** 切换当前会话推理强度（成功后同步顶栏；失败回滚选择器到已生效值）。 */
export async function changeSessionThinking(level) {
  if (!state.sessionId || !level) return false;
  const id = state.sessionId;
  try {
    await api(endpointPath("session-thinking-set", { id }), { method: "POST", body: { level } });
    if (state.sessionId !== id) return false;
    applyThinkingLevel(level);
    return true;
  } catch (err) {
    if (state.sessionId === id) applyThinkingLevel(state.level);
    toast(t("composer.switchThinkingFailed", { message: tError(err) }));
    return false;
  }
}
