// 会话模型 → `#model-select` option value 的匹配（裸 id / `{provider,id}` / `provider/id` 三种形态）。
// 拆自 web/model.js：模型选型的归一与匹配判据只在这一处，单独成叶子模块避免和文案/渲染混在一份文件里。
"use strict";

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
