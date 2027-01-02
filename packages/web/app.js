// pi hub 网页端入口（薄壳）：启动、SSE 事件分发、DOM 事件绑定、跨模块 link 装配。
import { $, applyQueueFrame, linkQueue, STORE_KEYS, state, store } from "./state.js";
import * as net from "./net.js"; import * as messages from "./messages.js";
import * as timeline from "./timeline.js";
import * as sessions from "./sessions.js";
import * as drawer from "./drawer.js";
import * as composer from "./composer.js";
import * as panels from "./panels.js";
import * as actions from "./actions.js";
import * as dialogs from "./dialogs.js";
import * as searchAdvanced from "./search-advanced.js";
import { draftKeyOf } from "./compose.js";
import { nextLiveUserKey, planUserEcho } from "./echo.js";
import { applyUiNotify, handoffToastVisible, insertSessionRow, parseCollapsedGroups, parseProcessFolded } from "./model.js";
import { applySessionDeleted, resetToEmptyView } from "./session-delete.js";
import { bindCwdPicker } from "./cwd-picker.js";
import { closeSessionTree } from "./session-tree.js";
import { endpointPath } from "./protocol-path.js";
import { resetNegotiationState } from "./protocol-client.js";
import { t, tError } from "./i18n.js"; import { dismissUiRequest, clearUiRequests } from "./ui-request.js";
import { refreshSecureScreen } from "./shell-secure.js"; import { bindShareIncoming } from "./shell-share-in.js"; import { bindTlsPinSettings, setHostTlsPins, syncTlsPinsToShell } from "./shell-tls-pin.js"; // T7 薄壳桥：按页防截屏 / 外部分享入 / 主机 TLS 指纹
import { clearPairedDevice, loginWithDeviceToken, pairLogin as pairLoginWithPin } from "./pairing-client.js";
export function handleEvent(ev) {
  switch (ev.type) {
    case "live":
      // 边界帧的游标/epoch 已由 stream.js 控制器处理（这里不再碰游标）。
      break;
    case "ready": {
      if (ev.session) sessions.applySession(ev.session);
      break;
    }
    case "user_message": {
      if (ev.sessionId && state.sessionId && ev.sessionId !== state.sessionId) break;
      if (ev.source === "custom_message") { messages.appendCustomNotice(ev); sessions.noteCurrentRead(); break; }
      const evEntryId = typeof ev.entryId === "string" && ev.entryId ? ev.entryId : null;
      // 已落地的回放不应认领下一条同文输入，也不能切断正在流式显示的回答。
      if (evEntryId && state.items.some((it) => it?.role === "user" && it.messageType !== "custom_message" && it.entryId === evEntryId)) break;
      state.activeAssistant = null;
      sessions.noteCurrentRead();
      const echo = planUserEcho(state.items, ev, { sessionId: state.sessionId });
      const evAttachments = Array.isArray(ev.attachments) ? ev.attachments : [];
      if (echo.action === "confirm") {
        const item = state.items[echo.index];
        // 不改显示正文。没有 entryId 的回放、历史和回滚用真正收到的文本对账。
        if (ev.text !== item.text) item.echoText = ev.text;
        item.pending = false; item.queued = false; item.ts = ev.ts; if (evEntryId) item.entryId = evEntryId; // 服务端 ts 才是真时间（本地时钟只用于时间窗）
        if (evAttachments.length) { item.attachments = evAttachments; messages.patchItem(item); }
      } else {
        state.items.push({ role: "user", key: nextLiveUserKey(), text: ev.text ?? "", ts: ev.ts, attachments: evAttachments, el: null, refs: null, live: true, ...(evEntryId ? { entryId: evEntryId } : {}) });
        messages.appendItemEl(state.items[state.items.length - 1]);
      }
      // 刚建的空会话被抽屉隐了（服务端 `hide_empty=1`）：第一条消息落地就重拉一次列表，
      // 让它在工作区里出现（只重拉一次，不跟着每条消息刷）。
      if (state.sessionRowMissing) {
        state.sessionRowMissing = false;
        sessions.loadSessions().catch(() => {});
      }
      // 首次用户侧发言到达（流式回显/attach 回显）⇒ 顶栏标题从占位/旧摘要更新为这句摘要。
      sessions.renderSessionTopbar();
      break;
    }
    case "assistant_start": {
      const item = messages.ensureAssistant(ev);
      item.streaming = true;
      state.activeAssistant = item;
      messages.patchItem(item);
      composer.setStreamingUi(true); sessions.applyLocalLiveStatus({ id: state.sessionId, status: "thinking", streaming: true, compacting: false });
      break;
    }
    case "text_delta": {
      messages.schedulePatch(messages.textEvent(ev, "text", ev.delta, true));
      break;
    }
    case "text_end": {
      messages.flushPatch(messages.textEvent(ev, "text", ev.text));
      break;
    }
    case "thinking_delta": {
      messages.schedulePatch(messages.textEvent(ev, "thinking", ev.delta, true));
      break;
    }
    case "thinking_end": {
      messages.flushPatch(messages.textEvent(ev, "thinking", ev.text));
      break;
    }
    case "tool_call":
    case "tool_start":
    case "tool_progress":
    case "tool_end": {
      // 四类工具事件落到同一张卡（按 tool_use.id / blockIndex 归位），不按到达顺序叠卡
      messages.upsertToolBlock(ev);
      // 子代理经 subagent 工具启动/收尾：徽标跟着工具事件走（5 s 节流，不会多打请求）
      panels.refreshSubagents();
      break;
    }
    case "assistant_message": {
      const item = messages.finalizeMessage(messages.ensureAssistant(ev), ev);
      state.activeAssistant = item;
      item.streaming = false;
      messages.flushPatch(item);
      sessions.noteCurrentRead();
      if (ev.stopReason === "error" || ev.stopReason === "aborted") net.refreshStats({ clear: true });
      timeline.loadMarks(state.sessionId).catch(() => {});
      messages.relocateFor("turnEnd");
      break;
    }
    case "turn_end": messages.finishTurn(ev); break;
    case "settled": {
      sessions.noteCurrentRead();
      // P0：会话级流式态先落地，本轮过程组才能在 settled 这一帧收敛（不在下一帧补折）。
      composer.setStreamingUi(false); sessions.applyLocalLiveStatus({ id: state.sessionId, status: "idle", streaming: false, compacting: false });
      const item = messages.lastAssistant();
      if (item) {
        item.streaming = false;
        messages.patchItem(item);
      }
      state.activeAssistant = null;
      // 空轮收口（abort/没有 assistant_message）只到这里：必须在这里同步一次操作行，
      // 否则「撤回本轮」要等下一条消息的 flushPatch 才出现（用户报告的就是这个）。
      messages.syncTurnActions();
      actions.notifyStreamSettled(); net.refreshStats(); actions.reconcileLiveEntryIds().catch(() => {}); // N1：轮收口后补 live 气泡 entryId
      panels.refreshSubagents();
      break;
    }
    case "thinking_level":
      if (typeof ev.level === "string" && ev.level) sessions.applyThinkingLevel(ev.level);
      break;
    case "status": {
      const busy = ev.status === "starting" || ev.status === "running" || ev.status === "thinking" || ev.status === "compacting" || ev.isStreaming === true || ev.isCompacting === true;
      composer.setStreamingUi(busy); if (!busy) actions.notifyStreamSettled(); // 细粒度：只 patch 当前会话行徽标 + 所属组头蓝转圈（不整表重拉）
      sessions.applyLocalLiveStatus({ id: state.sessionId, status: ev.status ?? (busy ? "running" : "idle"), streaming: busy, compacting: ev.isCompacting === true });
      break;
    }
    case "session_renamed": {
      if (ev.name) {
        if (state.session) state.session.name = ev.name;
        sessions.renderSessionTopbar();
      }
      sessions.loadSessions().catch(() => {});
      break;
    }
    case "queue": {
      applyQueueFrame(ev);
      break;
    }
    case "compaction_end": {
      net.toast(t("app.compactionEnd"));
      net.refreshStats({ clear: true });
      break;
    }
    case "ui_request": {
      composer.renderUiRequest(ev);
      break;
    }
    case "ui_notify": {
      if (ev.method === "dismiss") { dismissUiRequest(ev.uiId); break; }
      applyUiNotify(ev, net.toast); // fire-and-forget 五类通用处理/忽略：任意/缺字段/未知 method 不抛不阻断后续事件
      break;
    }
    case "error": {
      state.activeAssistant = null;
      net.refreshStats({ clear: true });
      net.toast(t("app.sessionError", { message: ev.message ?? t("app.unknown") }));
      break;
    }
    case "session_added": {
      // 新会话出现（`POST /v1/sessions` / handoff 首次 201 / fork 路由）：服务端广播
      // `{type:"session_added", session, lineage, parentSessionId, reason}`（契约 PLAN §3.2）。
      // 只**插入/置顶抽屉行**：不切会话、不碰 `#messages`（用户在读的位置必须原地不动）。
      const evRow = ev.session && typeof ev.session === "object" ? ev.session : null;
      if (!evRow?.id) break;
      composer.invalidateCommands();
      const lineage = ev.lineage ?? evRow.lineage ?? null;
      const isNew = !state.sessions.some((r) => r.id === evRow.id);
      // 置顶能否真的排在组头由 groupSessions 的 updatedAt 降序决定：缺时间戳就补「现在」
      const row = { ...evRow, lineage, updatedAt: evRow.updatedAt ?? new Date().toISOString() };
      state.sessions = insertSessionRow(state.sessions, row);
      if (isNew) state.sessionTotal += 1;
      sessions.markNewRow(evRow.id);
      sessions.renderDrawer();
      if (ev.reason === "handoff") {
        const parentId = ev.parentSessionId ?? lineage?.parentId ?? null;
        // 只在当前观察工作区匹配事件会话 cwd 时弹全局 toast（dispatch-r17）；别的只插抽屉行
        const curCwd = state.session?.cwd ?? state.sessions.find((r) => r.id === state.sessionId)?.cwd ?? "";
        if (handoffToastVisible(evRow, state.sessionId ? curCwd : store(STORE_KEYS.cwd))) {
          net.toast(t("app.handoffEstablished", { parent: drawer.rowLabel(parentId), child: drawer.rowLabel(evRow.id, evRow) }));
        }
      }
      break;
    }
    case "session_live": case "live_sessions": sessions.applyLiveStreamFrame(ev); break; // additive 活跃工作区增量（见 live-status.js）
    case "session_deleted": // 会话被删（抽屉摘行；正打开着就回空视图，不重连/不报错）：落地见 session-delete.js
      applySessionDeleted(ev);
      break;
    case "forked": {
      // 会话被分叉（本端或其他端发起）：服务端 rekey 了同一个对象并广播新 id，跟着切过去。
      // `forkSession()` 自己也调 openSession，两个入口用 state.sessionId 去重，不会双开。
      const nextId = ev.session?.id ?? ev.session?.sessionId;
      if (nextId && nextId !== state.sessionId) {
        sessions.loadSessions().catch(() => {});
        sessions.openSession(nextId).catch((err) => net.toast(t("app.forkSwitchFailed", { message: tError(err) })));
      }
      break;
    }
    case "closed": {
      clearUiRequests();
      net.setConn("off", t("app.childExited"));
      state.activeAssistant = null;
      net.refreshStats({ clear: true });
      composer.setStreamingUi(false); sessions.applyLocalLiveStatus({ id: state.sessionId, status: "idle", streaming: false, compacting: false }); actions.notifyStreamSettled();
      messages.syncTurnActions();
      break;
    }
    default:
      break;
  }
}
export function showLogin(message) {
  closeSessionTree(); $("boot")?.remove(); $("app").hidden = true;
  // 更新横幅现在是 `<body>` 直接子节点（不再继承 `#app` 的 hidden）：退出登录时得自己收起来，
  // 否则登录页上方会挂着一条「有新版本」提示
  $("update-banner").hidden = true;
  $("login").hidden = false;
  refreshSecureScreen(); // T7/L3-7：登录页含令牌输入 ⇒ 薄壳按页 FLAG_SECURE 开（无桥 no-op）
  if (message) {
    $("login-error").textContent = message;
    $("login-error").hidden = false;
  }
  $("login-token").focus();
}
function showApp() {
  $("boot")?.remove(); $("login").hidden = true; $("app").hidden = false;
  refreshSecureScreen(); // T7/L3-7：离开登录页 ⇒ 收起 FLAG_SECURE（设置/密码弹层进出时各自再刷新）
  // 折叠态跨刷新保持：先回放上次的选择，再让 CSS 根据 body class 收缩布局。
  state.sidebarCollapsed = store(STORE_KEYS.sidebarCollapsed) === "1";
  dialogs.applySidebarCollapsed();
}
export async function start() {
  // 首屏并发：csrf/models/sessions 照旧并行；health 先回再建全局流（E7 能力门看 global-sse），
  // 老服务端/health 失败照旧连；避免全局流在 capabilities 未知时就先连上。
  net.markAuthed(true); // 登录成功即通知薄壳持久化 Cookie，不能等健康检查重试。
  showApp();
  const bootLoads = Promise.all([net.loadCsrf(), composer.loadModels(), sessions.loadSessions()]); bootLoads.catch(() => {});
  await net.checkProtocolNegotiation(); net.connectGlobalStream(); await bootLoads;
  composer.loadCommands().catch(() => {});
  // 两件「新手友好」的事与主流程解耦：失败不挡聊天
  panels.maybeShowFirstRun();
  panels.checkUpdateNotice();
  const remembered = store(STORE_KEYS.session);
  if (remembered && state.sessions.some((s) => s.id === remembered)) {
    await sessions.openSession(remembered);
  } else {
    messages.renderMessages();
    panels.refreshLiveSettings(); // 欢迎页不走 openSession，薄壳抽屉也要有活跃数。
    // 会话列表已经在 loadSessions 里渲染过了，这里只负责「让抽屉可见」，
    // 不要再 loadSessions 一次（那会整块重建抽屉 = 第二次闪烁）。
    dialogs.showDrawer();
  }
}
async function logout() {
  // 即使 csrf 过期也要清本地状态
  await net.api(endpointPath("web-logout"), { method: "POST", body: {} }).catch(() => {});
  net.stopStream(); net.stopGlobalStream();
  state.sessionId = null; state.csrf = null; clearPairedDevice(); net.markAuthed(false); // 退出同时清 Keystore 设备令牌/登录标记
  resetNegotiationState(state);
  store(STORE_KEYS.session, ""); state.liveSessions = null; state.liveSlotLimit = null;
  $("session-actions").hidden = true; $("live-slot").hidden = true;
  panels.clearAgentBadge();
  showLogin();
}
function wire() {
  linkModules(); // 必须最先（模块里的上行回调是 let，注入前调用会抛）
  bindLoginForm(); net.bindNet(); messages.bindMessages(); timeline.bindTimeline(); sessions.bindSessions(); composer.bindComposer(); panels.bindPanels(); actions.bindSessionActions(); dialogs.bindDialogs(); bindCwdPicker(); bindShareIncoming(); syncTlsPinsToShell(); bindTlsPinSettings(); searchAdvanced.bindSearchAdvanced();
}
// ---------- 启动 ----------
async function boot() {
  // 设置面（X4）先落主题/字号/语言再画首屏，避免先闪默认样式/英文用户闪中文。
  panels.applyTheme();
  panels.applyFontScale(); panels.applyGroupTabsLayout();
  panels.applyLocale();
  state.collapsedGroups = parseCollapsedGroups(store(STORE_KEYS.collapsedGroups));
  state.readAt = sessions.loadReadAt();
  state.processFolded = parseProcessFolded(store(STORE_KEYS.processFolded));
  state.streamingSendMode = composer.normalizeStreamingSendMode(store(STORE_KEYS.streamingSendMode));
  // 切回前台算「看到了」：后台期间攒下的更新在回来那一刻清掉未读
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") sessions.noteCurrentRead();
  });
  wire();
  composer.autosize();
  // 首屏草稿（F7）：还没开会话时用「上次工作区」的新会话键；记住的会话在 openSession 里换副本
  composer.switchDraft(draftKeyOf(null, store(STORE_KEYS.cwd) ?? ""));
  // 首帧定屏：两屏在 HTML 里都带 hidden，若等 `web-session` 往返结束才显示，首次访问会先看到一片纯背景色；这里同步按上次登录态先画一屏骨架，拿到真实结果再纠正。
  if (net.wasAuthed()) showApp();
  else showLogin();
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }
  let session = null;
  try {
    session = await fetch(endpointPath("web-session"), { credentials: "same-origin" }).then((r) => r.json());
  } catch {
    session = null;
  }
  if (session?.ok) { await start(); return; }
  const recovered = await loginWithDeviceToken();
  if (recovered.ok) { await start(); return; }
  net.markAuthed(false);
  if (recovered.reason === "revoked") { showLogin(t("login.pairRevoked")); return; }
  // `pi-hub web` 打印的链接带 #code=XXXX-XXXX：直接兑换成 cookie，不要求手输。
  const hash = new URLSearchParams(location.hash.replace(/^#/, ""));
  const code = hash.get("code");
  if (code) {
    history.replaceState(null, "", location.pathname + location.search);
    try {
      await net.redeemCode(code);
      await start();
      return;
    } catch (err) {
      showLogin(err.status === 410 ? t("app.oneTimeCodeExpired") : t("app.oneTimeCodeFailed", { message: tError(err) }));
      return;
    }
  }
  showLogin();
}
/** 登录表单（由 app.js#wire 调用）。 */
export function bindLoginForm() {
  $("login-form").addEventListener("submit", net.login);
  $("btn-logout").addEventListener("click", async () => {
    dialogs.closeAnchoredMenu(); await logout();
  });
}
/** 上行回调装配：把上层模块的函数注入下层模块（打破 import 环的唯一缝）。 */
function linkModules() {
  linkQueue({ api: net.api, toast: net.toast, setSubText: sessions.setSubText, removeItem: messages.removeItem, renderAttachments: composer.renderAttachments });
  net.link({
    applyStats: timeline.applyStats,
    renderHistoryPreservingLive: timeline.renderHistoryPreservingLive,
    saveHistoryCache: timeline.saveHistoryCache, clearUiRequests,
    handleEvent,
    applyReplay: messages.applyReplayText,
    showLogin,
    start,
    reloadSessions: sessions.loadSessions,
    pairLogin: (code) => pairLoginWithPin(code, { onTlsFingerprint: (fingerprint) => setHostTlsPins(location.host, fingerprint) }),
  });
  messages.link({
    pickWelcomeCwd: actions.pickWelcomeCwd,
    drawProgress: timeline.drawProgress,
    progress: timeline.progress,
    progressInvalidate: timeline.progressInvalidate,
    scheduleProgress: timeline.scheduleProgress,
    processFoldedNow: sessions.processFoldedNow,
    runMsgAction: dialogs.runMsgAction,
  });
  timeline.link({ openSession: sessions.openSession });
  sessions.link({
    hideSlash: composer.hideSlash,
    selectSessionModel: composer.selectSessionModel,
    setModelPlaceholder: composer.setModelPlaceholder,
    setStreamingUi: composer.setStreamingUi,
    switchDraft: composer.switchDraft,
    clearAgentBadge: panels.clearAgentBadge,
    loadThinking: panels.loadThinking,
    refreshLiveSettings: panels.refreshLiveSettings,
    renderLiveSlot: panels.renderLiveSlot,
    refreshSubagents: panels.refreshSubagents,
    newSessionIn: actions.newSessionIn,
    setNewSessionOpen: actions.setNewSessionOpen,
    closeDrawer: dialogs.closeDrawer,
    openGroupManageDialog: dialogs.openGroupManageDialog, openAddWorkspacesDialog: dialogs.openAddWorkspacesDialog,
    resetToEmptyView,
  });
  drawer.link({
    openSession: sessions.openSession, newSessionIn: actions.newSessionIn,
    toggleGroupMenu: dialogs.toggleGroupMenu,
    toggleSessionMenu: dialogs.toggleSessionMenu,
    toggleSessionSelection: dialogs.toggleSessionSelection, cleanPlaceholders: sessions.cleanupPlaceholderReferences,
    copySessionInfo: actions.copySessionInfo,
  });
  composer.link({
    rewindSessionAt: actions.rewindSessionAt,
    loadThinking: panels.loadThinking,
    downloadBlob: actions.downloadBlob,
    openDrawer: dialogs.openDrawer,
  });
  panels.link({
    anchoredMenu: dialogs.anchoredMenu,
    closeAnchoredMenu: dialogs.closeAnchoredMenu,
    openMenuAt: dialogs.openMenuAt,
  });
  actions.link({
    closeAnchoredMenu: dialogs.closeAnchoredMenu,
    sessionMenuTarget: dialogs.sessionMenuTarget,
    setSidebarCollapsed: dialogs.setSidebarCollapsed,
    showDrawer: dialogs.showDrawer,
    closeDrawer: dialogs.closeDrawer,
  });
}

linkModules();

boot();
