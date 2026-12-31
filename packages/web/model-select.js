// 会话模型 → `#model-select` option value 的匹配（裸 id / `{provider,id}` / `provider/id` 三种形态）。
// 拆自 web/model.js：模型选型的归一与匹配判据只在这一处，单独成叶子模块避免和文案/渲染混在一份文件里。
"use strict";

import { t } from "./i18n.js";
import { thinkingLevelLabel } from "./model-format.js";

/** option value 里的模型 id：`provider/id` 只去掉 provider 前缀（id 自身可含 `/`）。 */
export function modelIdPart(value) {
  const s = String(value ?? "");
  const slash = s.indexOf("/");
  return slash === -1 ? s : s.slice(slash + 1);
}

/**
 * 会话模型 → 候选 option value。
 * `/v1/sessions` 的历史行给的是裸 id（`ustc-dsf`，来自 `model_change.modelId`），
 * live 快照给 `{provider,id}` 对象；而 `#model-select` 的 value 是 `provider/id`。
 * 所以裸 id 只能靠 id 部分匹配，这里把两种形态拉平成候选列表（精确值在前）。
 */
export function modelValueCandidates(model) {
  if (model && typeof model === "object") {
    const out = [];
    if (model.provider && model.id) out.push(`${model.provider}/${model.id}`);
    if (model.id) out.push(String(model.id));
    return out;
  }
  const raw = String(model ?? "");
  return raw ? [raw] : [];
}

/**
 * 在 option value 列表里挑出会话模型对应的那个：先精确匹配，再按 id 部分匹配。
 * 都匹配不上返回 null —— 调用方据此画「当前模型不在列表」的项，而不是停在「模型…」占位。
 */
export function matchModelValue(values, model) {
  const candidates = modelValueCandidates(model);
  if (!candidates.length) return null;
  const list = [...(values ?? [])];
  for (const candidate of candidates) if (list.includes(candidate)) return candidate;
  // 明确的 provider 不允许降级匹配到另一家；旧裸 id 也不能在同名后端间猜测。
  if (model?.provider || candidates[0].includes("/")) return null;
  const matches = list.filter((value) => modelIdPart(value) === candidates[0]);
  return matches.length === 1 ? matches[0] : null;
}

/** 历史请求只能用自己的窗口；当前模型的 RPC 窗口不可借给另一个模型或同名后端。 */
export function usageContextWindow(model, models, currentModel, currentWindow) {
  if (!model) return null;
  const current = modelValueCandidates(currentModel)[0];
  if (current && current === model && Number.isFinite(currentWindow) && currentWindow > 0) return currentWindow;
  const value = resolveDefaultModel(model, models)?.value;
  const match = value && models?.find((m) => m && `${m.provider}/${m.id}` === value);
  return Number.isFinite(match?.contextWindow) && match.contextWindow > 0 ? match.contextWindow : null;
}

/**
 * 会话用的模型：优先 `/state` 的会话快照，其次历史里最后一条带 model 的 assistant 消息。
 * `starting` 的新会话 live 快照常常还没有 model（F4 用户截图），没有它就只能停在占位；
 * 都拿不到返回 null —— 调用方据此显示「默认」而不是空占位。
 */
export function pickSessionModel(sessionModel, items) {
  if (modelValueCandidates(sessionModel).length) return sessionModel;
  for (let i = (items?.length ?? 0) - 1; i >= 0; i -= 1) {
    const model = items[i]?.model;
    if (modelValueCandidates(model).length) return model;
  }
  return null;
}


/**
 * 默认模型解析：`/v1/thinking` 只回裸 id 或 `provider/id`，结合 `/v1/models` 列表补齐 provider/id。
 * 返回 `{provider,id,value,label}`；无默认/无法解析 provider 时 `value=null`（只能展示，不能切换）。
 */
export function resolveDefaultModel(defaultModel, models) {
  const raw = String(defaultModel ?? "").trim();
  if (!raw) return null;
  const list = Array.isArray(models) ? models : [];
  const rowOf = (m) => ({
    provider: String(m.provider ?? ""),
    id: String(m.id ?? ""),
    value: `${m.provider}/${m.id}`,
    label: `${m.provider}/${m.id}`,
  });
  const slash = raw.indexOf("/");
  if (slash > 0) {
    const provider = raw.slice(0, slash);
    const id = raw.slice(slash + 1);
    if (provider && id) {
      const exact = list.find((m) => String(m?.provider ?? "") === provider && String(m?.id ?? "") === id);
      return exact ? rowOf(exact) : { provider, id, value: raw, label: raw };
    }
  }
  const matches = list.filter((m) => String(m?.id ?? "") === raw && m?.provider).map(rowOf);
  if (matches.length === 1) return matches[0];
  const byName = list.filter((m) => String(m?.name ?? "") === raw && m?.provider).map(rowOf);
  if (byName.length === 1) return byName[0];
  return { provider: null, id: raw, value: null, label: raw };
}

/** 模型「默认」项文案：带上当前默认模型（`默认（provider/id）`）；不知道默认时退回「默认」。 */
export function defaultModelOptionLabel(defaultModel, models) {
  const resolved = resolveDefaultModel(defaultModel, models);
  return resolved ? t("composer.modelDefaultWith", { model: resolved.label }) : t("composer.modelDefault");
}

/** 推理强度「默认」项文案：带上当前默认档位（`默认（中）`）；不知道默认时退回「默认」。 */
export function defaultThinkingOptionLabel(defaultLevel) {
  return defaultLevel ? t("composer.thinkingDefaultWith", { level: thinkingLevelLabel(defaultLevel) }) : t("composer.modelDefault");
}

/**
 * 模型下拉应选中的 option value：已有会话命中具体模型项就用它（哪怕等于全局默认，也不折回「默认」行，
 * 否则上一轮刚好用默认模型时会误导成「默认」）；草稿/新会话才把等于默认模型的值折回空值「默认」项。
 */
export function modelOptionValue(matched, { hasSession = true, defaultModelValue = null } = {}) {
  if (!matched) return "";
  if (!hasSession && defaultModelValue && matched === defaultModelValue) return "";
  return matched;
}

/**
 * 推理强度下拉应选中的 option value：已有会话一律落到具体档位项（含与全局默认同档，避免显示成「默认」行）；
 * 草稿/新会话才把空值或等于默认档位的值折回空值「默认」项。
 */
export function thinkingOptionValue(level, { hasSession = true, defaultLevel = null } = {}) {
  const effective = typeof level === "string" ? level : "";
  if (!effective) return "";
  if (!hasSession && defaultLevel && effective === defaultLevel) return "";
  return effective;
}

/**
 * 推理强度分段 chips 的可选项/选中值：保持 `#thinking-select` 的原始 level 值域与补当前项口径；
 * 草稿未显式选择时按全局默认档位高亮（chips 没有「默认」占位行）。
 * @param {string[]} levels 可选档位
 * @param {string|null} selectedLevel 当前会话/草稿档位
 * @param {{hasSession?:boolean, defaultLevel?:string|null}} [opts]
 * @returns {{levels:string[], selected:string}}
 */
export function thinkingChipChoices(levels, selectedLevel = null, { hasSession = true, defaultLevel = null } = {}) {
  const list = [];
  for (const raw of Array.isArray(levels) ? levels : []) {
    const level = typeof raw === "string" ? raw.trim() : "";
    if (level && !list.includes(level)) list.push(level);
  }
  const effective = typeof selectedLevel === "string" && selectedLevel
    ? selectedLevel
    : (!hasSession && typeof defaultLevel === "string" ? defaultLevel : "");
  const selected = thinkingOptionValue(effective, { hasSession, defaultLevel });
  const display = selected || effective;
  if (display && !list.includes(display)) list.push(display);
  return { levels: list, selected: display };
}
