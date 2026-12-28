// 会话快照 → 顶栏标题/状态 + 模型/强度展示（从 sessions.js 拆出的叶子上层，守卫 800 行模块门）。
"use strict";

import { $, state } from "./state.js";
import { shellDisplayTitle, shellUiActive } from "./platform-shell.js";
import { t } from "./i18n.js";
import { api } from "./net.js";
import { endpointPath } from "./protocol-path.js";
import { defaultModelOptionLabel, pickSessionModel, sessionTitle } from "./model.js";
import { explicitModel } from "./session-model-choice.js";
import { applyPickerDefaults, renderSessionModelMeta, renderThinkingOptions } from "./session-model-meta.js";

let setSubText, renderSessionCrumbs, selectSessionModel, setModelPlaceholder;

/** 由 sessions.link 装配（打破与 drawer/composer 的依赖环）。 */
export function linkSessionApply(deps) {
  ({ setSubText, renderSessionCrumbs, selectSessionModel, setModelPlaceholder } = deps);
}

export function applySession(session) {
  if (session?.id && session.id !== state.sessionId) return;
  const choice = explicitModel(state.sessionId);
  if (choice) session = { ...session, model: { provider: choice.provider, id: choice.modelId } };
  state.session = session;
  const title = sessionTitle(session, state.sessionId);
  $("session-title").textContent = shellDisplayTitle(title);
  // 完整值放 title 属性（标题只显示人读的那段，hover 才能看到全路径/全 id）
  $("session-title").title = session?.name || session?.cwd || session?.id || session?.sessionId || state.sessionId || "";
  const parts = shellUiActive() ? [session?.status].filter((s) => s && s !== "idle") : [session?.cwd, session?.status].filter(Boolean);
  setSubText(parts.join(" · "));
  // 顶栏状态文字变了就顺手重算面包屑：父会话行可能刚随后台列表刷新到（crumbs 只读 `state.sessions`）
  renderSessionCrumbs();
  // 推理强度以 /state 快照为准（live 快照 / 文件快照都带 thinkingLevel）
  if (typeof session?.thinkingLevel === "string" && session.thinkingLevel) state.level = session.thinkingLevel;
  renderSessionModelMeta();
  // 快照没有 model 时（`starting` 的新会话）再从历史消息里拿；都没有就显示「默认」，不停在「模型…」
  const model = pickSessionModel(session?.model, state.items);
  if (model) selectSessionModel($("model-select"), model);
  setModelPlaceholder($("model-select"), defaultModelOptionLabel(state.defaultModel, state.models));
}

let thinkingRequest = 0;
export async function loadThinking(id) {
  // 必须先问 /state：/thinking 走 requireLive 会 spawn 非 live 会话（为读档位起进程不划算），保持串行。
  const request = ++thinkingRequest;
  const info = await api(endpointPath("session-state", { id })).catch(() => null);
  if (state.sessionId !== id || request !== thinkingRequest) return;
  // 非 live 会话不会收到 SSE ready 帧，模型/工作区展示靠这里补（已打开会话幂等）。
  if (info?.state) {
    applySession(info.state);
    // 快照里已有真实档位时先落选择器（具体档位项），别等 /thinking 回来还停在默认第一行。
    const levels = state.levels?.length ? state.levels : state.defaultLevels;
    if (levels?.length) renderThinkingOptions(levels, state.level);
  }
  const live = info?.live === true;
  const data = live ? await api(endpointPath("session-thinking-get", { id })) : await api(endpointPath("thinking-defaults"));
  if (state.sessionId !== id || request !== thinkingRequest) return;
  if (!live && data) applyPickerDefaults(data);
  state.levels = data?.levels ?? [];
  // 非 live 会话读文件快照里的真实档位（/thinking-defaults 只是默认值）；live 以 /thinking 为准。
  state.level = (live ? data?.level : (info?.state?.thinkingLevel ?? data?.level)) ?? null;
  renderThinkingOptions(state.levels, state.level);
  renderSessionModelMeta();
}
