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

export function switchLiveModel(id, provider, modelId, onChanged) {
  const previous = changes.get(id);
  const change = (async () => {
    if (previous) await previous;
    try {
      await api(endpointPath("session-model", { id }), { method: "POST", body: { provider, modelId } });
      if (state.sessionId === id) {
        state.session = { ...state.session, model: { provider, id: modelId } };
        if (changes.get(id) === change) {
          $("model-select").value = provider + "/" + modelId;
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
