// 输入栏选择的模型：草稿按工作区隔离；已有会话等切换成功再发送。
import { $, state } from "./state.js";
import { api, toast } from "./net.js";
import { endpointPath } from "./protocol-path.js";
import { matchModelValue } from "./model.js";
import { t, tError } from "./i18n.js";

const drafts = new Map();

/** 与文字一样，模型跟着草稿走。不能从 select 反推：它可能仍显示着上个会话的模型。 */
export function switchDraftModel(previous, next) {
  if (previous !== next) {
    if (previous?.startsWith("n:") && state.pendingModel) drafts.set(previous, state.pendingModel);
    state.pendingModel = drafts.get(next) ?? "";
    if (previous === "n:" && next?.startsWith("n:") && !state.pendingModel) {
      state.pendingModel = drafts.get(previous) ?? "";
      drafts.delete(previous);
    }
    drafts.delete(next);
  }
  if (!state.sessionId) $("model-select").value = state.pendingModel;
}

// /model 在冷会话中可能需要先启动 pi；同一会话快速连选也要按顺序生效。
const changes = new Map();
export const modelChangeFor = (id) => changes.get(id);

// 只记本视图中用户主动切换且尚未用于发送的模型。历史、ready 帧及工作区草稿都不能创建这个意图。
let choice = null;
export const explicitModel = (id) => choice?.id === id ? choice : null;
export function rememberModel(id, provider, modelId) {
  choice = { id, provider, modelId };
}
export function clearModelChoice(previous = choice) {
  if (choice === previous) choice = null;
}

/** 普通发送和回退都等待同一个串行队列。等待中有新选择时，最后一次确认才算数。 */
export async function waitForModel(id, initial) {
  let pending = changes.get(id) ?? initial;
  while (pending) {
    const ok = await pending;
    pending = changes.get(id);
    if (!ok && !pending) return false;
  }
  return state.sessionId === id;
}

export function switchLiveModel(id, provider, modelId, onChanged) {
  const previous = changes.get(id);
  const change = (async () => {
    if (previous) await previous;
    try {
      await api(endpointPath("session-model", { id }), { method: "POST", body: { provider, modelId } });
      if (state.sessionId === id) {
        rememberModel(id, provider, modelId);
        state.session = { ...state.session, model: { provider, id: modelId } };
        if (changes.get(id) === change) {
          const select = $("model-select");
          const value = provider + "/" + modelId;
          // 已有会话落到具体模型项（等于全局默认也不折回「默认」行）
          if (![...select.options].some((o) => o.value === value)) {
            const option = document.createElement("option");
            option.value = value;
            option.textContent = value;
            select.append(option);
          }
          select.value = value;
          onChanged();
        }
      }
      return true;
    } catch (err) {
      if (state.sessionId === id && changes.get(id) === change) {
        const select = $("model-select");
        select.value = matchModelValue([...select.options].map((o) => o.value), state.session?.model) ?? "";
        toast(t("composer.switchModelFailed", { message: tError(err) }));
      }
      return false;
    } finally {
      if (changes.get(id) === change) changes.delete(id);
    }
  })();
  changes.set(id, change);
  return change;
}
