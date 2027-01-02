// 会话模型/推理强度的客户端展示与变更：顶栏唯一展示位 + 输入栏选择器展开态 + 变更落库。
// 单独成叶子：sessions/composer/actions 都要用，避免把行数顶过 800 模块门。
"use strict";

import { $, state } from "./state.js";
import { api, toast } from "./net.js";
import { endpointPath } from "./protocol-path.js";
import { t, tError } from "./i18n.js";
import { shellUiActive } from "./platform-shell.js";
import { clearModelChoice, explicitModel, modelChangeFor, switchLiveModel, waitForModel } from "./session-model-choice.js";
import {
  defaultModelOptionLabel, defaultThinkingOptionLabel, matchModelValue, modelOptionValue, modelValueCandidates,
  pickSessionModel, resolveDefaultModel, thinkingChipChoices, thinkingLevelLabel, thinkingOptionValue,
} from "./model.js";

/** 模型/强度选择器展开态：首次发送后收起（新草稿仍展开；点顶栏模型/强度标签可再展开）。 */
export function setModelSelectorsExpanded(expanded) {
  const toggle = $("composer-model-toggle");
  if (toggle) toggle.checked = Boolean(expanded);
}

/** 当前默认模型文案（`默认（provider/id）`，不知道时就是「默认」）。 */
export function modelDefaultLabel() {
  return defaultModelOptionLabel(state.defaultModel, state.models);
}

/** 当前默认推理档位文案（`默认（中）`，不知道时就是「默认」）。 */
export function thinkingDefaultLabel() {
  return defaultThinkingOptionLabel(state.defaultLevel);
}

/** 同步两个 icon 选择器的 title/aria-label：把当前选中项（含默认实际值）说出来。 */
export function refreshPickerLabels() {
  const modelSelect = $("model-select");
  if (modelSelect) {
    const label = modelSelect.closest("label");
    const selected = modelSelect.options?.[modelSelect.selectedIndex];
    const value = selected && selected.value ? selected.textContent : modelDefaultLabel();
    const title = t("composer.modelTitle", { value: value || modelDefaultLabel() });
    if (label) label.title = title;
    modelSelect.setAttribute("aria-label", title);
  }
  const thinkingSelect = $("thinking-select");
  if (thinkingSelect) {
    const label = thinkingSelect.closest("label");
    const selected = thinkingSelect.options?.[thinkingSelect.selectedIndex];
    const value = selected?.textContent || thinkingDefaultLabel();
    const title = t("composer.thinkingTitle", { value });
    if (label) label.title = title;
    thinkingSelect.setAttribute("aria-label", title);
  }
}

/** 刷新模型下拉第一项（默认项）的文案，让它显示当前真实默认模型。 */
export function refreshModelDefaultOption() {
  const select = $("model-select");
  if (select) {
    const option = select.querySelector('option[value=""]');
    if (option) option.textContent = modelDefaultLabel();
  }
  refreshPickerLabels();
}

/**
 * 记下全局默认（来自 GET /v1/thinking）：模型默认值 + 推理默认档位/可选档位。
 * 新草稿立刻用默认档位重建强度选项；已打开会话只更新默认项文案（会话有专属档位清单）。
 */
export function applyPickerDefaults(data) {
  const source = data && typeof data === "object" ? data : {};
  if (typeof source.level === "string" && source.level) state.defaultLevel = source.level;
  if (Array.isArray(source.levels)) {
    const levels = source.levels.filter((level) => typeof level === "string" && level);
    if (levels.length) state.defaultLevels = levels;
  }
  if (Object.prototype.hasOwnProperty.call(source, "model")) state.defaultModel = source.model || null;
  if (data) state.supportsSessionDefaults = Object.prototype.hasOwnProperty.call(source, "defaultThinkingLevel");
  refreshModelDefaultOption();
  if (!state.sessionId) {
    renderThinkingOptions(state.defaultLevels, state.pendingLevel);
  } else {
    const select = $("thinking-select");
    const option = select?.querySelector('option[value=""]');
    if (option) option.textContent = thinkingDefaultLabel();
    refreshPickerLabels();
  }
}

/**
 * 重建推理强度下拉：第一项永远是显式「默认（当前默认档位）」；其余档位 value 保持原始 level。
 * 选中项：已有会话落到具体档位项（等于默认档位也是具体项，不在列表就补当前项）；草稿才用默认项。
 */
export function renderThinkingOptions(levels, selectedLevel = null) {
  const select = $("thinking-select");
  if (!select) return;
  const list = Array.isArray(levels) ? levels.filter((item) => typeof item === "string" && item) : [];
  const hasSession = Boolean(state.sessionId);
  select.textContent = "";
  select.append(new Option(thinkingDefaultLabel(), ""));
  for (const level of list) {
    const option = document.createElement("option");
    // value 保持原始 level（POST /thinking 认它）；只把 label 本地化成 关/极简/低/中/高
    option.value = level;
    option.textContent = thinkingLevelLabel(level);
    select.append(option);
  }
  const effective = selectedLevel ?? (hasSession ? state.level : state.pendingLevel);
  const value = thinkingOptionValue(effective, { hasSession, defaultLevel: state.defaultLevel });
  if (value && ![...select.options].some((option) => option.value === value)) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = thinkingLevelLabel(value);
    option.dataset.current = "1";
    select.append(option);
  }
  select.value = value;
  renderThinkingChips(thinkingChipChoices(list, effective, { hasSession, defaultLevel: state.defaultLevel }));
  refreshPickerLabels();
}

/** 推理强度分段 chips（＋面板薄壳）：原生 radio + label，方向键/焦点由浏览器提供；点击回写 #thinking-select 并触发原 change 监听。 */
function renderThinkingChips(choices) {
  const host = $("thinking-chips");
  if (!host || typeof host.querySelectorAll !== "function") return;
  host.textContent = "";
  host.setAttribute("role", "radiogroup");
  host.setAttribute("aria-label", t("composer.thinking"));
  (choices?.levels ?? []).forEach((level, index) => {
    const input = document.createElement("input");
    input.type = "radio";
    input.className = "chip-input";
    input.name = "thinking-level-chips";
    input.id = `thinking-chip-${index}`;
    input.value = level;
    input.dataset.value = level;
    input.checked = level === choices.selected;
    input.addEventListener("change", () => {
      if (!input.checked) return;
      const select = $("thinking-select");
      if (!select) return;
      select.value = level;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const chip = document.createElement("label");
    chip.className = "chip" + (level === choices.selected ? " active" : "");
    chip.setAttribute("for", input.id);
    chip.dataset.value = level;
    chip.textContent = thinkingLevelLabel(level);
    host.append(input, chip);
  });
}

/** 顶栏会话模型 + 思考强度（唯一展示位；只读当前会话真源，不跟其它会话/选择器缓存串台）。 */
export function renderSessionModelMeta() {
  const el = $("session-model-meta");
  if (!el) return;
  const hasSession = Boolean(state.sessionId);
  const model = modelValueCandidates(hasSession ? pickSessionModel(state.session?.model, state.items) : state.pendingModel)[0];
  const defaultModel = resolveDefaultModel(state.defaultModel, state.models);
  // 已打开会话显示实际模型/档位（与全局默认同值也不改写成「默认」）；只有草稿才用「默认（…）」。
  const usingDefaultModel = !model || (!hasSession && defaultModel?.value && defaultModel.value === model);
  const activeLevel = state.level ?? (hasSession ? null : state.pendingLevel);
  const level = !activeLevel
    ? ""
    : (!hasSession && state.defaultLevel && activeLevel === state.defaultLevel ? thinkingDefaultLabel() : thinkingLevelLabel(activeLevel));
  const parts = [];
  if (usingDefaultModel) parts.push(modelDefaultLabel());
  else parts.push(model);
  if (level) parts.push(t("composer.thinking") + " " + level);
  el.textContent = parts.join(" · ");
  el.htmlFor = shellUiActive() ? "composer-panel-toggle" : "composer-model-toggle";
  el.hidden = false;
  el.title = parts.join(" · ");
  refreshPickerLabels();
}

/** 推理强度落到当前会话：更新状态、选择器（若存在）与顶栏展示。 */
export function applyThinkingLevel(level) {
  state.level = level ?? null;
  const select = $("thinking-select");
  if (select) {
    const value = thinkingOptionValue(state.level, { hasSession: Boolean(state.sessionId), defaultLevel: state.defaultLevel });
    if (value && ![...select.options].some((o) => o.value === value)) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = thinkingLevelLabel(value);
      option.dataset.current = "1";
      select.append(option);
    }
    select.value = value;
  }
  const levels = state.levels?.length ? state.levels : state.defaultLevels;
  renderThinkingChips(thinkingChipChoices(levels, state.level, { hasSession: Boolean(state.sessionId), defaultLevel: state.defaultLevel }));
  renderSessionModelMeta();
}

/** 切会话/新建草稿/回空态：清上一会话模型/强度并复位顶栏与选择器展开态。 */
export function resetSessionModelUi({ expanded = true } = {}) {
  clearModelChoice();
  state.session = null;
  state.level = null;
  state.pendingLevel = "";
  setModelSelectorsExpanded(expanded);
  // 已打开很久的页面切会话或新建草稿时预取，避免原生菜单先拍下过期选项。
  if (catalogLoadedAt && Date.now() - catalogLoadedAt > 30_000) void refreshModelCatalog();
  const el = $("session-model-meta");
  if (el) { el.hidden = true; el.textContent = ""; }
  refreshPickerLabels();
}

/** 无模型时的占位文案：会话已打开就不再是「模型…」，而是这条会话在用的「默认」模型。 */
export function setModelPlaceholder(select, text) {
  const option = select.querySelector('option[value=""]');
  if (option && option.textContent !== text) option.textContent = text;
}

/**
 * 会话模型落到 `#model-select`：按 value（`provider/id`）精确/按 id 匹配；匹配不上补「当前模型（不在列表）」项。
 * @param {HTMLSelectElement} select
 * @param {string|{provider?:string,id?:string}} model
 */
export function selectSessionModel(select, model) {
  if (!state.sessionId || modelChangeFor(state.sessionId)) return;
  select.querySelector('option[data-current="1"]')?.remove();
  const values = [...select.options].map((option) => option.value).filter((value) => value !== "");
  const matched = matchModelValue(values, model);
  if (matched !== null) {
    const defaultModel = resolveDefaultModel(state.defaultModel, state.models);
    select.value = modelOptionValue(matched, {
      hasSession: Boolean(state.sessionId),
      defaultModelValue: defaultModel?.value ?? null,
    });
    refreshPickerLabels();
    return;
  }
  const label = typeof model === "object" ? [model.provider, model.id].filter(Boolean).join("/") : String(model);
  selectMissingModel(select, label);
}

function selectMissingModel(select, label) {
  if (!label) return;
  const option = document.createElement("option");
  option.value = label;
  option.textContent = t("composer.notInList", { label });
  option.dataset.current = "1";
  select.append(option);
  select.value = label;
}

// 列表请求可能晚于切会话、换草稿或点选模型。只认回包时的选择，不触发 change。
function applyModelCatalog(data) {
  const models = data?.models;
  if (!Array.isArray(models)) return;
  catalogLoadedAt = Date.now();
  const old = state.models;
  state.models = models;
  // 同一轮点按可能已经拉起系统选择器；选项没变时不要拆掉它的 DOM。
  if (old.length === models.length && models.every(({ provider, id, name }, i) =>
    provider === old[i].provider && id === old[i].id && name === old[i].name)) return;
  const select = $("model-select");
  if (!select) return;
  const previous = state.sessionId ? select.value : state.pendingModel;
  select.textContent = "";
  select.append(new Option(modelDefaultLabel(), ""));
  for (const model of models) {
    select.append(new Option(model.name || model.id, `${model.provider}/${model.id}`));
  }
  const current = state.sessionId && pickSessionModel(state.session?.model, state.items);
  if (current && !modelChangeFor(state.sessionId)) selectSessionModel(select, current);
  else if (previous) {
    select.value = previous;
    if (!select.value) selectMissingModel(select, previous);
  }
  refreshPickerLabels();
}

let catalogLoadedAt = 0;
let catalogRequest;
function refreshModelCatalog() {
  // 共享面板、pointerdown、键盘焦点与启动时的在途请求；失败保留上次可用的选项。
  catalogRequest ??= api(endpointPath("models"))
    .then(applyModelCatalog, () => {})
    .finally(() => { catalogRequest = null; });
  return catalogRequest;
}

/** 桌面顶栏、薄壳 ＋ 面板、已经展开的草稿选择器都走同一条只读刷新路径。 */
export function bindModelCatalogRefresh() {
  for (const id of ["composer-model-toggle", "composer-panel-toggle"]) {
    const toggle = $(id);
    toggle.addEventListener("change", () => {
      if (toggle.checked) return refreshModelCatalog();
    });
  }
  const select = $("model-select");
  select.addEventListener("pointerdown", refreshModelCatalog);
  select.addEventListener("focus", refreshModelCatalog);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && !$("app").hidden) return refreshModelCatalog();
  });
}

/** 启动和打开设置才需要额外取全局默认值（普通刷新不动推理档位）。 */
export async function loadModels() {
  const revision = state.defaultsRevision;
  const [, defaultsResult] = await Promise.allSettled([
    refreshModelCatalog(),
    api(endpointPath("thinking-defaults")),
  ]);
  if (revision !== state.defaultsRevision) return null;
  const defaults = defaultsResult.status === "fulfilled" ? defaultsResult.value : null;
  applyPickerDefaults(defaults);
  return defaults;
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
