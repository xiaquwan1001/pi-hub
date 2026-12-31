// 会话快照 → 顶栏标题/状态 + 模型/强度展示（从 sessions.js 拆出的叶子上层，守卫 800 行模块门）。
"use strict";

import { $, state } from "./state.js";
import { shellDisplayTitle, shellUiActive } from "./platform-shell.js";
import { onLocaleChange, t } from "./i18n.js";
import { api } from "./net.js";
import { endpointPath } from "./protocol-path.js";
import { defaultModelOptionLabel, draftSessionTitle, firstUserTextFromItems, mergeTopbarRow, pickSessionModel, sessionRuntimeView, sessionTitle, sessionTitleFull, shellSubtitleHidden } from "./model.js";
import { draftCwdOfKey } from "./compose.js";
import { explicitModel } from "./session-model-choice.js";
import { applyPickerDefaults, renderSessionModelMeta, renderThinkingOptions } from "./session-model-meta.js";

let setSubText, renderSessionCrumbs, selectSessionModel, setModelPlaceholder;

/** 由 sessions.link 装配（打破与 drawer/composer 的依赖环）。 */
export function linkSessionApply(deps) {
  ({ setSubText, renderSessionCrumbs, selectSessionModel, setModelPlaceholder } = deps);
}

function topbarContext() {
  const id = state.sessionId;
  const session = state.session && (!id || state.session.id === id || state.session.sessionId === id) ? state.session : null;
  if (!id) return { id: null, session: null, row: null, firstUserText: "", draftCwd: draftCwdOfKey(state.draftKey) };
  const listRow = (state.sessions ?? []).find((r) => r?.id === id) ?? null;
  const liveRow = (state.liveSessions ?? []).find((r) => r?.id === id) ?? null;
  const row = mergeTopbarRow(listRow, liveRow);
  return { id, session, row, firstUserText: firstUserTextFromItems(state.items) };
}

/** 顶栏：标题（name → 首次用户发言摘要 → pi hub）+ 本会话运行态点与副标题运行状态（唯一渲染出口）。 */
export function renderSessionTopbar() {
  if (typeof document === "undefined") return;
  const ctx = topbarContext();
  const titleEl = $("session-title");
  const name = [ctx.session?.name, ctx.row?.name].find((v) => typeof v === "string" && v.trim()) ?? "";
  const firstText = [ctx.session?.preview, ctx.session?.firstUserText, ctx.row?.preview].find((v) => typeof v === "string" && v.trim()) ?? "";
  const source = { name, preview: firstText };
  if (titleEl) {
    const title = ctx.id ? sessionTitle(source, ctx.firstUserText) : draftSessionTitle(ctx.draftCwd);
    titleEl.textContent = shellDisplayTitle(title);
    titleEl.title = ctx.id ? sessionTitleFull(source, ctx.firstUserText) : ctx.draftCwd;
  }
  const dot = $("session-status-dot");
  const runtimeEl = $("session-runtime");
  const subEl = $("session-sub");
  if (!ctx.id) {
    if (dot) { dot.className = "dot off"; dot.title = ""; }
    if (runtimeEl) runtimeEl.textContent = "";
    if (subEl) subEl.hidden = shellSubtitleHidden({ shell: shellUiActive(), hasSession: false });
    return;
  }
  const view = sessionRuntimeView({
    streaming: state.streaming === true,
    row: ctx.row,
    session: ctx.session,
    peek: state.peek ?? null,
  });
  if (dot) {
    dot.className = view.dotClass;
    dot.title = t("topbar.sessionStatus", { status: view.text });
  }
  if (runtimeEl) runtimeEl.textContent = view.text;
  if (subEl) subEl.hidden = shellSubtitleHidden({ shell: shellUiActive(), hasSession: true, runtimeState: view.state });
}

export function applySession(session) {
  if (session?.id && session.id !== state.sessionId) return;
  const choice = explicitModel(state.sessionId);
  if (choice) session = { ...session, model: { provider: choice.provider, id: choice.modelId } };
  state.session = session;
  renderSessionTopbar();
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
  const revision = state.defaultsRevision;
  const data = live ? await api(endpointPath("session-thinking-get", { id })) : await api(endpointPath("thinking-defaults"));
  if (state.sessionId !== id || request !== thinkingRequest) return;
  if (!live && data && revision === state.defaultsRevision) applyPickerDefaults(data);
  state.levels = data?.levels ?? [];
  // 非 live 会话读文件快照里的真实档位（/thinking-defaults 只是默认值）；live 以 /thinking 为准。
  state.level = (live ? data?.level : (info?.state?.thinkingLevel ?? data?.level)) ?? null;
  renderThinkingOptions(state.levels, state.level);
  renderSessionModelMeta();
}

onLocaleChange(() => { if (typeof document !== "undefined") { renderSessionTopbar(); renderSessionModelMeta(); } });
