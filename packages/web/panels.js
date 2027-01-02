// 面板与外围：设置面、存活上限、更新提示、首次运行向导、子代理面板、主题与字号。
import { $, state, store, STORE_KEYS } from "./state.js";
import { api, syncConnPanel, toast } from "./net.js";
import { endpointPath } from "./protocol-path.js";
import { closeOpsPanel, loadOpsPanel, markOpsOperatorDenied, openOpsPanel, opsIsOperatorKnown, probeOpsOperator } from "./ops-panel.js";
import { bindSessionDefaults, loadSessionDefaults, renderSessionDefaults } from "./session-defaults.js";
import { bindPiConfigPanel } from "./pi-config-panel.js"; import { bindUpdateCenter, resumeUpdateCenter } from "./update-panel.js";
import { clearHistoryCaches, progressRemeasure } from "./timeline.js";
import { loadSessions, openSession, postSessionInactive } from "./sessions.js";
import { renderDrawer } from "./drawer.js";
import { applyGroupTabsLayout } from "./group-tabs.js";
export { applyGroupTabsLayout };
import { renderAttachments, renderSendMode } from "./composer.js";
import { firstRunGuide, firstRunGuideView } from "./model-firstrun.js";
import { liveSlotView, maxLiveSourceLabel } from "./model-live.js";
import { renderSettingsPlugins } from "./plugin-admin.js";
import {
  FONT_LABEL_KEYS,
  LOCALE_LABEL_KEYS,
  SETTINGS_STORE_KEYS,
  THEME_LABEL_KEYS,
  formatBytes,
  localizedChoices,
  normalizeUpdateInterval,
  settingsChoiceRows,
  updateIntervalMs,
  updateOff,
} from "./model-settings.js";
import { pruneReadAt } from "./model-status.js";
import { parsePathList, serializePathList } from "./workspaces.js";
import { updateDecision } from "./model-update.js"; import { updateCheckReasonText, updateInstallNotice, updateSummaryView } from "./update-model.js";
import { applyI18nDom, LOCALE_MODES, normalizeLocaleMode, setLocale, t, tError } from "./i18n.js";
import { closeModal, openModal, registerModalCloser } from "./modal-focus.js"; import { applyShellLocaleOverrides } from "./shell-locale.js";
// 子代理只读页（lane W）：panels 只判断这一行能不能点，打开/轮询/关闭在 subagent.js（单向防环）。
import { closeChildSession, openChildSession, syncChildSession } from "./subagent.js";
import {
  FONT_SCALE_CHOICES,
  fontScaleZoom,
  formatUptime,
  HISTORY_CACHE_PREFIX,
  liveLivenessOf,
  normalizeFontScale,
  normalizeOrigin,
  normalizeTheme,
  releaseView,
  subagentBadgeText,
  subagentPanelView,
  subagentStatusView,
  THEME_CHOICES,
  updateBannerView,
} from "./model.js";
import { shellHasBridge, shellSetWebTheme, shellSystemTheme, shellUiActive } from "./platform-shell.js";
// 上行回调（打破 import 环）：这些函数住在更上层的模块里，静态 import 会成环，
// 改由 app.js 在 boot() 之前用 link() 注入；模块内的调用写法与普通函数完全一致。
let anchoredMenu, closeAnchoredMenu, openMenuAt;
/** app.js 装配注入上层模块函数（boot() 之前一定调用过）。 */
export function link(deps) {
  ({ anchoredMenu, closeAnchoredMenu, openMenuAt } = deps);
}
export { loadThinking } from "./session-apply.js"; export { resumeUpdateCenter, resetUpdateCenter } from "./update-panel.js";
// ---------- 设置面（X4：字号 / 主题 / 本地缓存 / 服务端地址） ----------
export function applyTheme() {
  const mode = normalizeTheme(store(STORE_KEYS.theme));
  // 薄壳内 auto 以原生系统主题为准（旧 WebView 的 prefers-color-scheme 可能不跟随系统 uiMode）；
  // 浏览器直连无桥返回 null，继续用 data-theme="auto" + CSS prefers-color-scheme。
  const native = mode === "auto" ? shellSystemTheme() : null;
  document.documentElement.dataset.theme = native ?? mode;
  // 同步薄壳系统栏图标/窗口底色到 Web 生效主题：显式 light/dark 覆盖，auto 交回壳随 uiMode 跟随；
  // 无桥（浏览器/老壳）no-op；boot 冷启与设置切换/系统主题事件都会走到这里。
  shellSetWebTheme(mode);
}
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("pihub:system-theme", () => applyTheme());
}
export function applyFontScale() {
  const mode = normalizeFontScale(store(STORE_KEYS.fontScale));
  document.documentElement.dataset.font = mode;
  document.documentElement.style.setProperty("--message-zoom", String(fontScaleZoom(mode)));
  // 字号档位改的是 .messages 的 zoom：行高跟着变，高度表与轨道位置都要重量
  progressRemeasure();
}
/** 首屏定屏（与 applyTheme/applyFontScale 同批）：落语言偏好 → <html lang> + manifest → 静态 DOM。 */
export function applyLocale() {
  setLocale(store(STORE_KEYS.locale) ?? "follow");
  applyI18nDom();
  applyShellLocaleOverrides();
}
/** 切换语言后重渲染可见面（设置/抽屉/输入栏）；不 reload、不动在途会话。 */
function rerenderLocaleSurfaces() {
  renderSettings();
  renderDrawer();
  renderSendMode();
  renderAttachments();
}
function historyCacheStats() {
  let count = 0;
  let bytes = 0;
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(HISTORY_CACHE_PREFIX)) continue;
      count += 1;
      bytes += (localStorage.getItem(key) || "").length;
    }
  } catch {
    // 隐私模式
  }
  return { count, bytes };
}
function buildChips(container, choices, current, onPick, name = "") {
  container.textContent = "";
  if (name) container.setAttribute("role", "radiogroup");
  choices.forEach(([value, label], index) => {
    if (name) {
      // 单选档位用原生 radio（W8）：方向键/焦点/checked 语义交浏览器；隐藏圆点 + label 上色（style.css）
      const input = document.createElement("input");
      input.type = "radio"; input.className = "chip-input"; input.name = name;
      input.id = `chip-${name}-${index}`; input.value = value; input.dataset.value = value;
      input.checked = value === current;
      input.addEventListener("change", () => { if (input.checked) onPick(value); });
      const chip = document.createElement("label");
      chip.className = "chip" + (value === current ? " active" : ""); chip.setAttribute("for", input.id);
      chip.dataset.value = value; chip.textContent = label;
      container.append(input, chip);
      return;
    }
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip" + (value === current ? " active" : "");
    chip.dataset.value = value;
    chip.textContent = label;
    chip.setAttribute("aria-pressed", value === current ? "true" : "false");
    chip.addEventListener("click", () => onPick(value));
    container.append(chip);
  });
}
/** 设置面可选组容器（B-15/B-21）：统一用原生 <details class="settings-section">（收起/展开 + 缩进同静态分组），
 *  内含标签 summary + chip-row（buildChips 的 click 监听已存在，不新增入口计数）。 */
function settingsGroup(host, labelKey) {
  const section = document.createElement("details"); section.className = "settings-section"; section.open = true;
  const label = document.createElement("summary"); label.className = "settings-label"; label.textContent = t(labelKey);
  const wrap = document.createElement("div"); wrap.className = "settings-section-body";
  const body = document.createElement("div"); body.className = "chip-row"; body.setAttribute("role", "group"); body.setAttribute("aria-label", label.textContent);
  wrap.append(body); section.append(label, wrap); host.append(section);
  return body;
}
/** B-15（U9 逐项 web 补：发送模式默认 / 缓存开关 / 保留天数 / 未读清理 / 隐藏工作区恢复）+ B-21（off/interval）。 */
function renderSettingsExtras() {
  const host = $("settings-extra");
  if (!host) return;
  host.textContent = "";
  for (const row of settingsChoiceRows()) {
    const chips = settingsGroup(host, row.labelKey);
    const current = row.normalize(store(row.storeKey));
    const choices = row.labelKeys ? localizedChoices(row.choices.map((v) => [v]), row.labelKeys) : row.choices.map((v) => [v, v]);
    buildChips(chips, choices, current, (value) => {
      const next = row.normalize(value); store(row.storeKey, next);
      if (row.id === "previewHours" || row.id === "previewLimit") {
        state.expandedGroups = new Map();
        renderDrawer();
      }
      if (row.id === "cacheEnabled" && next === "0") { const n = clearHistoryCaches(); toast(n ? t("settings.cacheCleared", { count: n }) : t("settings.cacheNothing")); }
      if (row.id === "unreadCleanupDays") { state.readAt = pruneReadAt(state.readAt, Date.now(), Number(next)); store(STORE_KEYS.readAt, JSON.stringify(state.readAt)); renderDrawer(); }
      if (row.id === "groupTabsLayout") applyGroupTabsLayout();
      renderSettings();
    }, row.id);
  }
  const hidden = parsePathList(store(SETTINGS_STORE_KEYS.hiddenWorkspaces));
  if (!hidden.length) return;
  const chips = settingsGroup(host, "settings.hiddenWorkspaces");
  buildChips(chips, hidden.map((path) => [path, path]), "", (path) => {
    store(SETTINGS_STORE_KEYS.hiddenWorkspaces, serializePathList(hidden.filter((p) => p !== path)));
    loadSessions().catch(() => {}); renderSettings();
  });
}
export function renderSettings() {
  buildChips($("font-scale-chips"), localizedChoices(FONT_SCALE_CHOICES, FONT_LABEL_KEYS), normalizeFontScale(store(STORE_KEYS.fontScale)), (value) => { store(STORE_KEYS.fontScale, value); applyFontScale(); renderSettings(); }, "font-scale");
  buildChips($("theme-chips"), localizedChoices(THEME_CHOICES, THEME_LABEL_KEYS), normalizeTheme(store(STORE_KEYS.theme)), (value) => { store(STORE_KEYS.theme, value); applyTheme(); renderSettings(); }, "theme");
  buildChips($("locale-chips"), localizedChoices(LOCALE_MODES.map((v) => [v]), LOCALE_LABEL_KEYS), normalizeLocaleMode(store(STORE_KEYS.locale)), (value) => { store(STORE_KEYS.locale, value); applyLocale(); rerenderLocaleSurfaces(); }, "locale");
  $("settings-origin").textContent = t("settings.originCurrent", { origin: location.origin });
  const stats = historyCacheStats();
  $("settings-cache").textContent = stats.count ? t("settings.cacheStats", { count: stats.count, bytes: formatBytes(stats.bytes) }) : t("settings.cacheEmpty");
  renderSettingsExtras();
  renderSettingsPlugins();
  syncConnPanel();
  applyMaxLiveOperatorGate();
}

/** 设置面板「关于 / 服务端」（只读）：/v1/update + /v1/health 字段；写操作只在 App/CLI 做。 */
async function renderServerInfo() {
  const line = $("settings-server");
  const title = $("settings-notes-title");
  const list = $("settings-notes");
  line.textContent = t("settings.serverReading");
  title.textContent = "";
  fillNotes(list, []);
  try {
    const [update, health] = await Promise.all([api(endpointPath("update-check")).catch(() => null), api(endpointPath("health")).catch(() => null)]);
    const view = releaseView(update, health);
    const parts = [t("settings.serverVersion", { version: view.version ?? "?" })];
    const uptime = formatUptime(view.startedAt);
    if (uptime) parts.push(t("settings.serverUptime", { uptime }));
    if (view.listen?.host) parts.push(t("settings.serverListen", { host: view.listen.host, port: view.listen.port ?? "?" }));
    if (view.liveSessions !== null) parts.push(t("settings.serverLiveSessions", { count: view.liveSessions }));
    if (view.interrupted !== null) parts.push(t("settings.serverInterrupted", { count: view.interrupted }));
    line.textContent = parts.join(" · ");
    // 本版更新段直接用 `/v1/update` 的 server.currentNotes（旧服务端没有它就只显示版本号）。
    const currentNotes = update?.server?.currentNotes ?? null;
    if (currentNotes?.date) title.textContent = t("settings.notesTitleWithDate", { version: currentNotes.version, date: currentNotes.date });
    else if (currentNotes) title.textContent = t("settings.notesTitleWithVersion", { version: currentNotes.version });
    else if (view.version) title.textContent = t("settings.notesTitleWithVersion", { version: view.version });
    else title.textContent = t("settings.notesTitlePlain");
    fillNotes(list, currentNotes?.items ?? view.items);
  } catch {
    line.textContent = t("settings.serverFailed");
  }
}

// 首屏原生桥可能早于 onPageFinished 注入的样式类到场。
let liveLimitAt = 0;
const usesShellLiveSlot = () => shellUiActive() || shellHasBridge();

// 薄壳 N/M：N 跟随活跃清单（含外部会话），M 来自设置。增量不碰表单。
export function renderLiveSlot() {
  const slot = $("live-slot");
  if (!slot || !state.liveSlotLimit) return;
  const { cap, capLabel, source, count: used } = state.liveSlotLimit;
  const shell = usesShellLiveSlot();
  const count = shell ? state.liveSessions?.length ?? used : used;
  const slotView = liveSlotView(count, cap);
  slot.hidden = !state.sessionId && !shell;
  slot.textContent = shell ? slotView.text : String(count);
  slot.title = t("settings.liveSlotTitle", { count, cap: capLabel, source });
  slot.setAttribute("aria-label", t("settings.liveSlotAria", { count, cap: capLabel }));
  slot.classList.toggle("full", slotView.full);
}

/** 设置面板的已用槽位仍读 registry 计数，不把外部会话算作 Hub 子进程。 */
export function applyLiveLimit(view) {
  if (!view?.effective) return;
  const cap = Number(view.effective.value);
  const count = Number(view.live?.count ?? 0);
  const capLabel = cap > 0 ? String(cap) : t("settings.maxLiveUnlimited");
  const source = maxLiveSourceLabel(view.effective.source);
  state.liveSlotLimit = { cap, capLabel, source, count };
  renderLiveSlot();
  const status = $("settings-maxlive-status");
  if (status) {
    const err = view.error ? ` · WARN ${view.error}` : "";
    status.textContent = t("settings.maxLiveStatus", { cap: capLabel, source, count, file: view.file ?? "settings.json", err });
  }
  const input = $("settings-maxlive-input");
  if (input && document.activeElement !== input) input.value = String(cap);
}

/** Q7/P1-2：非 operator 置灰 maxLive 控件（未知/旧 hub 不置灰）。 */
function applyMaxLiveOperatorGate() {
  renderSessionDefaults();
  const denied = opsIsOperatorKnown() === false;
  const input = $("settings-maxlive-input");
  const submit = $("settings-maxlive-form")?.querySelector('button[type="submit"]');
  const hint = $("settings-maxlive-op-hint");
  if (input) input.disabled = denied;
  if (submit) submit.disabled = denied;
  if (hint) {
    hint.textContent = denied ? t("settings.operatorRequiredHint") : "";
    hint.hidden = !denied;
  }
}

/** 活跃会话清单（N/M 徽标的弹层）：把「数字」变成「哪几个」，行可点直接跳过去。 */
function liveRowState(row) {
  // 判活细粒度状态（dispatch-r12 U4）：active/生成中 优先；idle+parked ⇒ 待唤醒；其余 live（进程活但空闲）⇒ 空闲。
  // 与会话行 sessionBadgeText / 安卓 liveRowStatusLabel 同一语义表，不再出现「运行中」状态标签。
  const liveness = liveLivenessOf({ ...row, live: true });
  return liveness === "active" ? t("settings.liveStateActive") : liveness === "parked" ? t("settings.liveStateParked") : t("settings.liveStateIdle");
}

/** 清单行的显示名（与抽屉行同一套回退：name → 首条用户消息 → cwd 末段 → id 前 8 位）。 */
function liveRowName(row) {
  return (
    row.name ||
    row.firstUserText ||
    String(row.cwd ?? "").split("/").filter(Boolean).pop() ||
    String(row.id ?? "").slice(0, 8)
  );
}

/** 回收槽位（U1）：POST /v1/sessions/:id/inactive {inactive:true}，刷新 live 清单与 /v1/settings 计数。 */
export async function reclaimSessionSlot(id, button = null) {
  if (!id) return false;
  const menu = $("live-menu");
  const anchor = anchoredMenu.anchor;
  if (button) button.disabled = true;
  try {
    await postSessionInactive(id, true);
  } catch (err) {
    if (button) button.disabled = false;
    const denied = err?.code === "operator_required";
    if (denied) {
      markOpsOperatorDenied();
      applyMaxLiveOperatorGate();
    }
    toast(denied ? t("error.operator_required") : t("settings.reclaimFailed", { message: tError(err) }));
    return false;
  }
  // 计数（活跃会话 N/M）与抽屉行（live:false + 不活跃徽标）都跟着变：settings 强制刷一次，列表交给 SSE/兜底重拉
  await Promise.all([refreshLiveSettings({ force: true }), loadSessions().catch(() => {})]);
  // 菜单还开着（同一个锚点）就原地重画清单：被回收的那行应当消失
  if (menu && anchor && anchoredMenu.el === menu && anchoredMenu.anchor === anchor) await fillLiveMenu(anchor);
  toast(t("settings.reclaimDone", { id: id.slice(0, 8) }));
  return true;
}

/** live 清单取数 + 落内容；`toggleLiveMenu` 与「回收槽位」后的就地重画共用同一条路。 */
async function fillLiveMenu(anchor) {
  const menu = $("live-menu");
  try {
    const [data] = await Promise.all([api(`${endpointPath("sessions-list")}?live=1`), probeOpsOperator()]);
    // 请求途中菜单可能被关掉/改挂：只在它还挂在同一个锚点上时落内容
    if (anchoredMenu.el === menu && anchoredMenu.anchor === anchor) {
      renderLiveMenu(data?.sessions ?? []);
      // 落点是在「读取中…」的尺寸上算的：内容真填进来后重量一次，避免长清单溢出视口
      openMenuAt(menu, anchor);
    }
  } catch (err) {
    if (anchoredMenu.el === menu) $("live-menu-list").textContent = t("settings.liveMenuFailed", { message: tError(err) });
  }
}

function renderLiveMenu(rows) {
  const list = $("live-menu-list");
  list.textContent = "";
  const live = Array.isArray(rows) ? rows : [];
  $("live-menu-count").textContent = live.length ? `（${live.length}）` : "";
  if (!live.length) {
    const empty = document.createElement("div");
    empty.className = "live-menu-empty";
    empty.textContent = t("settings.liveMenuEmpty");
    list.append(empty);
    return;
  }
  for (const row of live) {
    // 行容器是 div：里面是「打开会话」的按钮 + 「回收槽位」的兄弟按钮（不能把 button 套进 button）
    const item = document.createElement("div");
    item.className = "live-menu-item" + (row.id === state.sessionId ? " active" : "");
    const open = document.createElement("button");
    open.type = "button";
    open.className = "live-menu-open";
    const dot = document.createElement("span");
    dot.className = "live-dot" + (liveRowState(row) === t("settings.liveStateActive") ? " busy" : "");
    const body = document.createElement("span");
    body.className = "live-menu-body";
    const name = document.createElement("span");
    name.className = "live-menu-name";
    name.textContent = liveRowName(row);
    const meta = document.createElement("span");
    meta.className = "live-menu-meta";
    meta.textContent = [liveRowState(row), row.cwd].filter(Boolean).join(" · ");
    body.append(name, meta);
    open.append(dot, body);
    open.title = `${name.textContent}（${row.id}）`;
    open.addEventListener("click", () => {
      closeAnchoredMenu();
      openSession(row.id);
    });
    // 回收槽位（U1）：点它只回收、不打开会话（兄弟按钮 + stopPropagation 双保险）
    const reclaim = document.createElement("button");
    reclaim.type = "button";
    reclaim.className = "live-menu-reclaim";
    reclaim.textContent = t("settings.liveMenuReclaim");
    reclaim.title = t("settings.liveMenuReclaimTitle");
    reclaim.setAttribute("aria-label", t("settings.liveMenuReclaimAria", { name: name.textContent }));
    if (opsIsOperatorKnown() === false) {
      reclaim.disabled = true;
      reclaim.title = t("settings.liveMenuReclaimNeedOperator");
      reclaim.setAttribute("aria-label", t("settings.liveMenuReclaimNeedOperator"));
    }
    reclaim.addEventListener("click", (event) => {
      event.stopPropagation();
      reclaimSessionSlot(row.id, reclaim);
    });
    item.append(open, reclaim);
    list.append(item);
  }
}

export async function toggleLiveMenu(anchor) {
  const menu = $("live-menu");
  if (anchoredMenu.anchor === anchor && !menu.hidden) {
    closeAnchoredMenu();
    return;
  }
  $("live-menu-count").textContent = "";
  $("live-menu-list").textContent = t("common.reading");
  openMenuAt(menu, anchor);
  await fillLiveMenu(anchor);
}

export async function refreshLiveSettings({ force = false } = {}) {
  if (!force && !state.sessionId && !usesShellLiveSlot()) return null;
  if (!force && state.sessionId && Date.now() - liveLimitAt < 5000) return null;
  liveLimitAt = Date.now();
  try {
    const view = await api(endpointPath("settings-get"));
    applyLiveLimit(view);
    return view;
  } catch {
    state.liveSlotLimit = null;
    const slot = $("live-slot");
    if (slot) slot.hidden = true;
    return null;
  }
}

// ---------- 子代理徽标 / 面板（r7-subagent-panel V1+V2） ----------

/** 同一个会话的 `GET /v1/subagents` 最短间隔（多端同时刷新不去掉 RPC；与 live 徽标同口径）。 */
const SUBAGENT_POLL_MS = 5000;

/** 面板一次最多列多少条（服务端默认 20、上限 100；面板要能一眼看到一屏之上，取 50）。 */
const SUBAGENT_PANEL_LIMIT = 50;

/** 上次问 `/v1/subagents` 的时间（毫秒）：徽标不跟着每条事件抖。 */
let subagentAt = 0;

/** 把 `/v1/subagents`（V1 字段）落到会话栏徽标；`total` 为 0 / 旧服务端缺字段 ⇒ 隐藏。 */
function applyAgentBadge(view) {
  const slot = $("agent-slot");
  if (!slot) return;
  const text = subagentBadgeText(view);
  slot.hidden = !state.sessionId || !text;
  slot.textContent = text;
  if (!text) return;
  const total = Number(view.total);
  const active = Number(view.active) || 0;
  const states = view.states && typeof view.states === "object" ? view.states : {};
  const detail = Object.entries(states)
    .filter(([, n]) => Number(n) > 0)
    .map(([name, n]) => `${name} ${n}`)
    .join(" · ");
  slot.title = detail
    ? t("subagent.badgeTitleWithDetail", { total, active, detail })
    : t("subagent.badgeTitle", { total, active });
  slot.setAttribute("aria-label", t("subagent.badgeAria", { total, active }));
}

/** 切会话 / 退出登录时清徽标（旧会话计数不带进新会话）。 */
export function clearAgentBadge() {
  // 会话一换人，上一个会话的子代理只读页也收掉（syncChildSession 按父会话 id 比，不误关）。
  syncChildSession(state.sessionId);
  const slot = $("agent-slot");
  if (!slot) return;
  slot.hidden = true;
  slot.textContent = "";
  slot.removeAttribute("title");
  slot.removeAttribute("aria-label");
}

/** 徽标数据：GET /v1/subagents?session=（5 s 节流 + 旧服务端静默降级；切会话丢回包）。 */
export async function refreshSubagents({ force = false } = {}) {
  const id = state.sessionId;
  if (!id) return null;
  if (!force && Date.now() - subagentAt < SUBAGENT_POLL_MS) return null;
  subagentAt = Date.now();
  try {
    const view = await api(`${endpointPath("subagents")}?session=${encodeURIComponent(id)}`);
    if (state.sessionId !== id) return null;
    applyAgentBadge(view);
    return view;
  } catch {
    // 旧服务端没有这条路由（404）/ 响应缺字段：徽标保持隐藏，不影响聊天
    if (state.sessionId === id) clearAgentBadge();
    return null;
  }
}

/** 面板里的提示行（无清单 / 无法枚举）：不用空面板。 */
function renderAgentPanelEmpty(text) {
  const list = $("agent-panel-list");
  list.textContent = "";
  const empty = document.createElement("div");
  empty.className = "live-menu-empty";
  empty.textContent = text;
  list.append(empty);
}

/** 把 /v1/subagents?agents=1 画进 #agent-panel（行文案 model.js#subagentPanelView；caps 透传给子代理页）。 */
function renderAgentPanel(data) {
  const view = subagentPanelView(data);
  // agents[] 原始项与 view.rows 一一对应（只逐条映射不筛不排），按下标取。
  const rawAgents = Array.isArray(data?.agents) ? data.agents : [];
  const caps = Array.isArray(data?.caps) ? data.caps : [];
  $("agent-panel-count").textContent =
    view.unavailable || view.empty ? "" : `（${view.rows.length}${view.truncated ? "+" : ""}）`;
  if (view.unavailable) {
    renderAgentPanelEmpty(t("subagent.panel.unavailable"));
    return;
  }
  if (view.empty) {
    renderAgentPanelEmpty(t("subagent.panel.empty"));
    return;
  }
  const list = $("agent-panel-list");
  list.textContent = "";
  view.rows.forEach((row, index) => {
    const raw = rawAgents[index] ?? null;
    const childSessionId = typeof raw?.childSessionId === "string" && raw.childSessionId ? raw.childSessionId : null;
    const item = document.createElement("div");
    item.className = "agent-row" + (childSessionId ? " clickable" : " unopenable");
    item.title = childSessionId
      ? t("subagent.panel.rowOpen", { label: row.label, id: childSessionId.slice(0, 8) })
      : t("subagent.row.unopenable", { run: row.runId || row.label });
    if (childSessionId) {
      // 先关锚定菜单再开层；完整 agents[] 与 caps 透传到子代理页（不另算一套）。
      const open = () => {
        closeAnchoredMenu();
        openChildSession(raw, rawAgents, caps);
      };
      item.tabIndex = 0;
      item.setAttribute("role", "button");
      item.addEventListener("click", open);
      item.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        open();
      });
    } else {
      item.setAttribute("aria-disabled", "true");
    }
    const top = document.createElement("div");
    top.className = "agent-row-top";
    const label = document.createElement("span");
    label.className = "agent-row-label";
    label.textContent = row.label;
    const state = document.createElement("span");
    // 状态标识复用主会话口径（running ⇒ 生成中；终态保留服务端 state 原文），不再单独造样式/绿点。
    const status = subagentStatusView(row);
    state.className = status.className;
    state.textContent = status.text;
    top.append(label, state);
    const meta = document.createElement("div");
    meta.className = "agent-row-meta";
    meta.textContent = [row.agent, row.durationText, row.toolsText, row.turnsText].filter(Boolean).join(" · ");
    item.append(top, meta);
    // 失败原因只在 failed 时出现（model.js 已把其它状态的原因滤成空串）
    if (row.failure) {
      const failure = document.createElement("div");
      failure.className = "agent-row-failure";
      failure.textContent = t("subagent.failure", { reason: row.failure });
      item.append(failure);
    }
    list.append(item);
  });
}

/** 点徽标 = 展开/收起面板；每次打开现取（复用 openMenuAt(anchor) 定位，小屏自动 clamp 在视口内）。 */
export async function toggleAgentPanel(anchor) {
  const panel = $("agent-panel");
  if (anchoredMenu.anchor === anchor && !panel.hidden) {
    closeAnchoredMenu();
    return;
  }
  if (!state.sessionId) return;
  const id = state.sessionId;
  $("agent-panel-count").textContent = "";
  $("agent-panel-list").textContent = t("subagent.panel.reading");
  openMenuAt(panel, anchor);
  try {
    const data = await api(
      `${endpointPath("subagents")}?session=${encodeURIComponent(id)}&agents=1&limit=${SUBAGENT_PANEL_LIMIT}`,
    );
    // 请求途中菜单可能被关掉/改挂/切了会话：只在还挂在同一锚点上时落内容
    if (anchoredMenu.el === panel && anchoredMenu.anchor === anchor && state.sessionId === id) {
      renderAgentPanel(data);
      // 落点是在「读取中…」的尺寸上算的：内容真填进来后重量一次，避免长清单溢出视口
      openMenuAt(panel, anchor);
    }
  } catch (err) {
    if (anchoredMenu.el === panel) $("agent-panel-list").textContent = t("subagent.panel.loadFailed", { message: err.message });
  }
}

export function openSettings() {
  renderSettings();
  // W-8：服务端只读信息（/v1/update + /v1/health）只在打开设置时拉一次，chip 点击只做本地重画。
  renderServerInfo();
  refreshLiveSettings({ force: true });
  loadSessionDefaults();
  probeOpsOperator().then(() => applyMaxLiveOperatorGate());
  openModal("settings");
}

export function closeSettings() {
  closeModal("settings");
}

registerModalCloser("settings", closeSettings);

export async function checkUpdate() {
  try {
    const data = await api(endpointPath("update-check"));
    if (data?.error) { toast(t("settings.updateCheckFailed", { message: data.error })); return; }
    const parts = [t("settings.updateServerLine", { current: data.server.current, latest: data.server.latest ?? "?" })];
    if (data.android?.current) parts.push(t("settings.updateAndroidLine", { current: data.android.current, latest: data.android.latest ?? "?" }));
    const summary = updateSummaryView({ update: data });
    if (summary.state === "available" && summary.targetVersion) parts.push(t("opsUpdate.state.available", { target: summary.targetVersion }));
    else if (summary.state === "up_to_date") parts.push(t("opsUpdate.state.up_to_date"));
    else if (summary.state === "ahead") parts.push(t("opsUpdate.state.ahead"));
    else if (summary.state === "check_failed" || summary.state === "unverified") {
      parts.push(t(summary.state === "check_failed" ? "opsUpdate.state.check_failed" : "opsUpdate.state.unverified", { reason: updateCheckReasonText(summary.checkReason) }));
    }
    else if (summary.state === "pending_switch" && summary.targetVersion) parts.push(t("opsUpdate.state.pending_switch", { target: summary.targetVersion, running: summary.running ?? "?" }));
    toast(parts.join(" · "));
  } catch (err) { toast(t("settings.updateCheckFailed", { message: tError(err) })); }
}

// ---------- 自动更新提示 ----------

/** 自动检查更新：有新版才显示横幅；取数失败/旧服务端静默（与手动检查同一 /v1/update）。 */
/** 一组纯文本条目填进 <ul>（服务端/`CHANGELOG.md` 的内容一律走 textContent，不拼 HTML）。 */
function fillNotes(list, items) {
  list.textContent = "";
  for (const text of items ?? []) {
    const li = document.createElement("li");
    li.textContent = text;
    list.append(li);
  }
  list.hidden = (items?.length ?? 0) === 0;
}

export async function checkUpdateNotice() {
  try {
    const interval = normalizeUpdateInterval(store(SETTINGS_STORE_KEYS.updateInterval));
    const input = { now: Date.now(), lastCheckedAt: Number(store(STORE_KEYS.updateCheckedAt)) || 0, intervalMs: updateIntervalMs(interval), off: updateOff(interval) };
    if (!updateDecision(input).due) return;
    // 先落时间戳：离线/代理坏时不该每次刷新都再试一遍（失败也没有可操作的信息）。
    store(STORE_KEYS.updateCheckedAt, String(Date.now()));
    const data = await api(endpointPath("update-check"));
    const view = updateBannerView(data);
    const install = updateInstallNotice(data);
    const installRow = $("update-install-row");
    if (installRow) {
      installRow.hidden = !install;
      if (install) $("update-install-text").textContent = install.text;
    }
    if (!view && !install) return;
    if (view) {
      $("update-banner-text").textContent = view.text;
      $("update-banner-link").hidden = false;
      if (data?.server?.url) $("update-banner-link").href = data.server.url;
      fillNotes($("update-banner-notes"), view.items);
      fillNotes($("update-banner-all"), view.all);
      $("update-banner-all").hidden = true;
      $("update-banner-more").hidden = view.all.length <= view.items.length;
      $("update-banner-more").textContent = view.moreLabel;
    } else {
      $("update-banner-text").textContent = "";
      $("update-banner-link").hidden = true;
      fillNotes($("update-banner-notes"), []);
      fillNotes($("update-banner-all"), []);
      $("update-banner-more").hidden = true;
    }
    $("update-banner").hidden = false;
  } catch {
    // 离线、内网、旧服务端（404）：不打扰
  }
}

// ---------- 首次运行向导（新手友好） ----------

/** 首次运行弹一次「从易到难怎么连」（地址只取 /v1/reach 实测候选，不猜局域网 IP）。 */
export async function maybeShowFirstRun() {
  if (store(STORE_KEYS.firstRunSeen) === "1") return;
  try {
    const reach = await api(endpointPath("reach"));
    if (!reach?.firstRun) {
      // 已经配对过：不弹，也不再来问（服务端判定「firstRun」只对全新部署为真）
      store(STORE_KEYS.firstRunSeen, "1");
      return;
    }
    const shown = firstRunGuide(reach);
    if (!shown.show) {
      store(STORE_KEYS.firstRunSeen, "1");
      return;
    }
    const guide = firstRunGuideView(reach);
    $("first-run-title").textContent = guide.title;
    const list = $("first-run-lines");
    list.textContent = "";
    for (const line of guide.lines) {
      const li = document.createElement("li");
      // 文案里的 `code` 用反引号标出：切段插入，别 innerHTML（服务端地址来自网络）。
      const parts = String(line).split("`");
      parts.forEach((part, i) => {
        if (!part) return;
        if (i % 2 === 1) {
          const code = document.createElement("code");
          code.textContent = part;
          li.append(code);
        } else {
          li.append(document.createTextNode(part));
        }
      });
      list.append(li);
    }
    $("first-run-tutorial").href = guide.tutorialUrl;
    openModal("first-run");
  } catch {
    // 旧服务端没有 /v1/reach：安静降级到「看教程」（登录页本来就有链接）
  }
}

export function dismissFirstRun() {
  closeModal("first-run");
  store(STORE_KEYS.firstRunSeen, "1");
}

registerModalCloser("first-run", dismissFirstRun);

export function bindPanels() {
  bindSessionDefaults();
  bindPiConfigPanel(); bindUpdateCenter({ onOpenPanel: openOpsPanel });
  $("btn-ops-panel").addEventListener("click", () => openOpsPanel());
  $("btn-ops-refresh").addEventListener("click", () => loadOpsPanel());
  $("btn-ops-close").addEventListener("click", closeOpsPanel);
  $("btn-update").addEventListener("click", async () => {
    closeAnchoredMenu();
    store(STORE_KEYS.updateCheckedAt, String(Date.now()));
    await checkUpdate();
  });
  $("update-banner-close").addEventListener("click", () => {
    $("update-banner").hidden = true;
  });
  $("update-banner-more").addEventListener("click", () => {
    const full = $("update-banner-all");
    full.hidden = !full.hidden;
    $("update-banner-more").textContent = full.hidden ? t("panels.expandChanges") : t("panels.collapse");
  });
  $("first-run-close").addEventListener("click", dismissFirstRun);
  // 槽位徽标 = 活跃会话清单（哪几个活着），清单底部再给「调整上限」一个低频入口
  $("live-slot").addEventListener("click", () => toggleLiveMenu($("live-slot")));
  // 子代理徽标 = 本会话子代理面板（V2）：点开现取，不做后台轮询
  $("agent-slot").addEventListener("click", () => toggleAgentPanel($("agent-slot")));
  // 子代理只读页的「返回父会话」与 Esc 都收层（Esc 的监听由 subagent.js 开关时自己登记）
  $("subagent-view-back").addEventListener("click", closeChildSession);
  // WG：折叠态图标栏的全局设置入口与展开态 #btn-settings 都走 openSettings()。
  $("btn-rail-settings").addEventListener("click", () => openSettings());
  $("btn-live-settings").addEventListener("click", () => {
    closeAnchoredMenu();
    openSettings();
  });
  $("settings-maxlive-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const value = Number($("settings-maxlive-input").value);
    if (!Number.isInteger(value) || value < 0 || value > 1000000) {
      toast(t("settings.maxLiveInvalid"));
      return;
    }
    try {
      const view = await api(endpointPath("settings-set"), { method: "POST", body: { maxLive: value } });
      liveLimitAt = Date.now();
      applyLiveLimit(view);
      toast(t("settings.maxLiveSaved", { value: view.effective.value }));
    } catch (err) {
      const denied = err?.code === "operator_required";
      if (denied) {
        markOpsOperatorDenied();
        applyMaxLiveOperatorGate();
      }
      toast(denied ? t("error.operator_required") : t("settings.maxLiveSaveFailed", { message: tError(err) }));
    }
  });
  $("btn-settings").addEventListener("click", () => {
    closeAnchoredMenu();
    openSettings();
  });
  $("settings-close").addEventListener("click", closeSettings);
  $("settings").addEventListener("click", (event) => {
    if (event.target === $("settings")) closeSettings();
  });
  $("btn-clear-cache").addEventListener("click", () => {
    const removed = clearHistoryCaches();
    renderSettings();
    toast(removed ? t("settings.cacheCleared", { count: removed }) : t("settings.cacheNothing"));
  });
  $("settings-origin-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const target = normalizeOrigin($("settings-origin-input").value);
    if (!target) {
      toast(t("settings.originInvalid"));
      return;
    }
    if (target === location.origin) {
      toast(t("settings.originSame"));
      return;
    }
    location.href = `${target}/`;
  });
}
