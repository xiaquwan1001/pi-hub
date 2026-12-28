// 子代理只读会话页（subagent-visibility-r1 lane W；dispatch-r4 W3 加「同级切换」）：
// 从子代理面板的一行点开，拉 `GET /v1/sessions/<childSessionId>/history` 画进 `#subagent-view` 覆盖层。
//
// 为什么单独拆：这是父会话之外的第二条**只读旁路**——它必须画在 `state.items` 之外的独立容器里，
// 不碰 `#messages` / `state.sessionId` / SSE / composer，父会话的流才不会被打断。单列一个模块，
// import 图本身就把这条边界说清了：本模块不 import `sessions.js` / `stream.js` / `composer.js`。
// 子会话只读：历史与列表只走 GET，不开子会话 SSE，不复用父会话编辑器。
// 同级切换只换正文，清轮询并更新世代号；旧历史、列表和写入回执不能影响新视图。
// 唯一写入口是经父会话引导：优先读所选行的 actions，旧服务端回退 caps + steerable。
// 只有明确允许时才发一次 POST /v1/subagents/<runId>/steer，不修改父会话草稿。

import { $, state } from "./state.js";
import { api } from "./net.js";
import { renderItemsInto } from "./messages.js";
import { subagentChildItems, subagentRow, subagentRunHeader, subagentStatusView } from "./model.js";
import { endpointPath } from "./protocol-path.js";
// dispatch-r15 W-SUB：与主会话 `#messages` 共用的「复制代理 + 折叠记忆」绑定（同一条实现，不另写一份）。
import { bindMessageInteractions } from "./message-bind.js";
// 只读页自己的容器也关掉浏览器 scroll anchoring（`#messages` 那套锚/补偿通道不适用于这里）。
import { bindReadAnchor } from "./scroll-anchor.js";
import { t } from "./i18n.js";
import {
  SUBAGENT_STEER_CAPABILITY,
  nextSubagentToken,
  steerPlan,
  steerResultText,
  steerUiState,
  subagentSwitchPlan,
  subagentSwitchRows,
} from "./model-subagent.js";
// 保留子代理页公共导出面（测试/调用方仍从 subagent.js 取这些纯函数；定义在 L1 纯模块 model-subagent.js）。
export {
  SUBAGENT_STEER_CAPABILITY,
  nextSubagentToken,
  steerPlan,
  steerResultText,
  steerUiState,
  subagentSwitchPlan,
  subagentSwitchRows,
} from "./model-subagent.js";
import { copyText } from "./clipboard.js";

/** 子会话历史一次拉多少条（子代理一轮对话通常远小于这个数）。 */
const CHILD_HISTORY_LIMIT = 100;
/** `alive` 为真时的轮询间隔（PLAN §2.4 冻结值 2 s；**不**为子会话开 SSE）。 */
const CHILD_POLL_MS = 2000;
/** 详情层刷新 roster（`GET /v1/subagents?agents=1`）的最短间隔：与 panels.js#SUBAGENT_POLL_MS 同口径。 */
const SUBAGENT_ROSTER_REFRESH_MS = 5000;
/** 详情层重拉 roster 的 limit（服务端上限 100，保证选中行在列时能刷到）。 */
const SUBAGENT_ROSTER_LIMIT = 100;
/** 只读页自己的「算贴底」容差（px）：父会话那套 `isPinned` 算的是 `#messages`，不适用这里。 */
const CHILD_BOTTOM_SLACK_PX = 32;
/** 子代理页底文字前缀：折叠记忆键 = 前缀 + 块/组自己的键（`child:<childSessionId>:`，与父会话隔开）。 */
export function childFoldPrefix(childSessionId) {
  const id = typeof childSessionId === "string" ? childSessionId : "";
  return `child:${id}:`;
}

/**
 * 子代理只读页一次渲染的口径位（纯函数，单测 `test/web-subagent.mjs`）：`readOnly: true` ⇒ 用户气泡只留
 * 复制图钉（**绝不**带 ✎「修改」写入口，审计 O1/P0）；`running: alive` ⇒ 在跑时末轮过程组自动展开；
 * `foldedAll: false` ⇒ **不**读父会话 `state.processFolded`（R3 串台）；`foldKeyPrefix: child:<id>:`
 * 折叠态留在只读页自己的键空间里；窗口/模型口径不套父会话。
 * @param {{alive?: boolean, childSessionId?: string}} [input]
 */
export function subagentRenderOpts(input) {
  const { alive, childSessionId } = input && typeof input === "object" ? input : {};
  return {
    contextWindow: null,
    sessionModel: "",
    readOnly: true,
    running: alive === true,
    foldedAll: false,
    foldKeyPrefix: childFoldPrefix(childSessionId),
  };
}

/** 「↓ 最新」回底键可见性（纯函数）：不贴底才给入口（对齐主会话 `#btn-jump`）；滚不动/坏入参 ⇒ 不可见。
 * @param {{scrollHeight?:number, scrollTop?:number, clientHeight?:number}} [box] */
export function subagentJumpVisible(box) {
  const height = Number(box?.scrollHeight) || 0;
  const top = Number(box?.scrollTop) || 0;
  const client = Number(box?.clientHeight) || 0;
  if (height <= client) return false;
  return height - top - client > CHILD_BOTTOM_SLACK_PX;
}

/** 「复制全文」正文（纯函数）：按「角色：文本」拼成纯文本（只读操作）；空/坏入参 ⇒ 空串。
 * @param {Array<any>} items `subagentChildItems` 的产物 */
export function subagentCopyAllText(items) {
  const list = Array.isArray(items) ? items : [];
  const parts = [];
  for (const item of list) {
    const role = item?.role === "user" ? "user" : item?.role === "assistant" ? "assistant" : "";
    const text = String(item?.text ?? "").trim();
    if (!role || !text) continue;
    parts.push(`${role}:\n${text}`);
  }
  return parts.join("\n\n");
}

/**
 * 当前这一层（`null` = 关闭）。一次只开一层，层里可以有多行（本会话的 `agents[]`）。
 * `token` 是**当前选中行**的身份：异步回包先比 `token.gen` 与模块世代号再落 DOM。
 * `caps` = 打开这一层时 `/v1/subagents` 响应里的能力位（缺字段 ⇒ 空数组 = 老服务端形状）。
 */
let view = null;
/** 唯一在跑的轮询定时器（任何时刻最多 1 个：换行/关层都必须先清）。 */
let pollTimer = 0;
/** 上次重拉 roster 的时间（毫秒）：详情层 alive 轮询时按 >=5 s 节流，避免放大磁盘 stat。 */
let rosterRefreshAt = 0;
/** 世代号：每次「换正文」「关层」都 +1。晚到的旧响应按 `token.gen` 丢弃，绝不会画进新行。 */
let generation = 0;

// ---------- 纯函数（不碰 DOM / 不发请求，test/web-subagent.mjs 直接单测） ----------


/**
 * 当前选中行的 `steerable`（服务端 `agents[]` 的 additive 字段）：只有显式 `false` 才判不可操作；
 * 缺字段/坏值（旧服务端）⇒ `undefined`，保持旧行为（仍只由 `caps` 决定）。
 * @returns {boolean|undefined}
 */
function selectedSteerable() {
  const row = view?.rows?.find((item) => item.runId === view.selectedRunId);
  const raw = row?.raw;
  return raw && typeof raw === "object" && typeof raw.steerable === "boolean" ? raw.steerable : undefined;
}

/** 当前选中行的服务端动作面（additive `actions`/`actionsReason`；旧服务端缺字段返回空对象走回退）。 */
function selectedActions() {
  // 写侧刚拒绝了通道，不能让旧列表的 actions:["steer"] 再次放行。
  if (view?.channelRejected) return { actions: [], actionsReason: "server_no_steer" };
  const rejected = view?.rejectedActions.get(view.selectedRunId);
  if (rejected) return { actions: [], actionsReason: rejected };
  const row = view?.rows?.find((item) => item.runId === view.selectedRunId);
  const raw = row?.raw;
  if (!raw || typeof raw !== "object") return {};
  return {
    actions: Array.isArray(raw.actions) ? raw.actions : undefined,
    actionsReason: typeof raw.actionsReason === "string" ? raw.actionsReason : undefined,
  };
}

// ---------- 渲染 ----------

/** 页头文案：`子代理 · <agent> · <state>`（agent 缺失时退回 label，再退回「子代理」）。 */
function headerTitle(header) {
  return t("subagent.header.titleWithState", {
    agent: header.agent || header.title || t("subagent.title"),
    state: header.state,
  });
}
/** 页头（标题 / meta / 失败原因）。失败原因只在 failed 时出现（model.js 已把其它状态滤成空串）。 */
function renderHeader(header) {
  const title = $("subagent-view-title");
  title.textContent = headerTitle(header);
  title.title = `${header.title}${header.meta ? ` · ${header.meta}` : ""}`;
  title.classList.toggle("failed", header.failed);
  $("subagent-view-sub").textContent = header.meta;
  const failure = $("subagent-view-failure");
  failure.hidden = !header.failure;
  failure.textContent = header.failure ? t("subagent.failure", { reason: header.failure }) : "";
}

/** 列表栏：本会话的 `agents[]`，当前行高亮、状态徽标复用主会话口径（不按 alive 另画绿点）、无子会话文件的行置灰。 */
function renderList() {
  const list = $("subagent-view-list");
  if (!list) return;
  list.textContent = "";
  const rows = view?.rows ?? [];
  if (!rows.length) {
    const empty = document.createElement("div");
    empty.className = "empty subagent-list-empty";
    empty.textContent = t("subagent.list.empty");
    list.append(empty);
    return;
  }
  for (const row of rows) {
    const current = row.runId === view.selectedRunId;
    const item = document.createElement("div");
    item.className =
      "subagent-item" +
      (current ? " active" : "") +
      (row.openable ? "" : " unopenable");
    item.dataset.runId = row.runId;
    item.setAttribute("role", "option");
    item.setAttribute("aria-selected", String(current));
    const top = document.createElement("div");
    top.className = "subagent-item-top";
    const label = document.createElement("span");
    label.className = "subagent-item-label";
    label.textContent = row.label;
    const status = subagentStatusView(row);
    const state = document.createElement("span");
    state.className = status.className;
    state.textContent = status.text;
    top.append(label, state);
    const detail = document.createElement("div");
    detail.className = "subagent-item-detail";
    detail.textContent = row.detail;
    item.append(top, detail);
    if (row.openable && row.runId) {
      item.tabIndex = 0;
      item.title = t("subagent.list.switchTitle", { id: row.childSessionId.slice(0, 8) });
      const pick = () => switchChildSession(row.runId);
      item.addEventListener("click", pick);
      item.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        pick();
      });
    } else {
      item.setAttribute("aria-disabled", "true");
      item.title = t("subagent.row.unopenable", { run: row.runId || row.label });
    }
    list.append(item);
  }
}
/** 「↓ 最新」回底键：不贴底才显示；层关着/没内容时隐藏。 */
function syncJumpLatest(box = $("subagent-view-body")) {
  const btn = $("subagent-jump-latest");
  if (!btn) return false;
  const visible = Boolean(view) && subagentJumpVisible(box);
  if (btn.hidden !== !visible) btn.hidden = !visible;
  return visible;
}
/** 「↓ 最新」：滚回底并重新贴底跟随（只改子代理自己的容器，绝不碰 `#messages`）。 */
function jumpChildToLatest() {
  const box = $("subagent-view-body");
  if (!box) return;
  box.scrollTop = box.scrollHeight;
  syncJumpLatest(box);
}
/** 正文：复用主聊天的渲染项 → DOM；贴底时跟着长，否则保持阅读位置不动。 */
function renderBody(box, items, token) {
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight <= CHILD_BOTTOM_SLACK_PX;
  const keep = box.scrollTop;
  box.textContent = "";
  if (view) view.lastItems = items;
  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = t("subagent.child.empty");
    box.append(empty);
    syncJumpLatest(box);
    return;
  }
  // 本轮口径用自己的（子代理的窗口/默认模型不归父会话管）：不知道窗口就只报 tokens（不报 %）。
  // 兜底模型给空串 ⇒ 不会把**父会话**的模型名套上去；子代理自己的每轮 model 该显示还显示。
  // dispatch-r15 W-SUB：只读图钉 / 在跑自动展开 / 独立折叠键空间 / 不读父会话 foldedAll 都在 opts 里。
  renderItemsInto(box, items, subagentRenderOpts({ alive: token?.alive === true, childSessionId: token?.childSessionId }));
  box.scrollTop = atBottom ? box.scrollHeight : keep;
  syncJumpLatest(box);
}

/** 层内顶部错误横幅（404 / 网络失败都落这里，**不清正文**；不 toast、不把页面崩掉）。 */
function renderErrorBanner(err) {
  const banner = $("subagent-error");
  if (!banner) return;
  banner.textContent =
    err?.status === 404
      ? t("subagent.child.notPersisted")
      : t("subagent.child.loadFailed", { message: err?.message ?? t("subagent.child.unknownError") });
  banner.hidden = false;
}
/** 新一页/换行/关层时清掉错误横幅（旧错误不能飘到新内容上）。 */
function clearErrorBanner() {
  const banner = $("subagent-error");
  if (!banner) return;
  banner.textContent = "";
  banner.hidden = true;
}
// ---------- 数据 / 轮询 ----------

/** 清掉当前轮询（换行/关层的第一步：任何时刻最多一个定时器，不留双轮询）。 */
function clearPoll() {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = 0;
}

/** 这一行还是当前选中行吗（世代号比 token 自己的新 ⇒ 旧响应一律丢弃）。 */
const stillCurrent = (token) => Boolean(view) && token.gen === generation;

/**
 * 拉一页子会话历史并落屏。`token` 是本次选中行的身份：请求回来时若已换行/已关层
 * （`token.gen !== generation`），直接丢弃回包。
 * @param {{gen:number, childSessionId:string, signature:string}} token
 */
async function loadHistory(token) {
  const box = $("subagent-view-body");
  try {
    const data = await api(
      `${endpointPath("session-history", { id: token.childSessionId })}?limit=${CHILD_HISTORY_LIMIT}`,
    );
    if (!stillCurrent(token)) return;
    const messages = Array.isArray(data?.messages) ? data.messages : [];
    const last = messages[messages.length - 1];
    // 轮询时内容没变就不重建 DOM（否则每 2 s 把用户正在读的正文整块重画一次）
    const signature = `${messages.length}:${last?.entryId ?? ""}:${String(last?.text ?? "").length}`;
    if (signature === token.signature) return;
    token.signature = signature;
    clearErrorBanner();
    renderBody(box, subagentChildItems(messages), token);
  } catch (err) {
    if (!stillCurrent(token)) return;
    token.signature = "";
    renderErrorBanner(err);
  }
}

/** `alive` 才轮询：串行 setTimeout（不叠加请求），关掉/换行/父会话变了就停。 */
function schedulePoll(token) {
  if (!token.alive || !stillCurrent(token)) return;
  pollTimer = setTimeout(async () => {
    pollTimer = 0;
    if (!stillCurrent(token)) return;
    // 父会话换了（用户在别处切了会话）：这一层是上一个会话的子代理，收掉
    if (state.sessionId !== view.parentSessionId) {
      closeChildSession();
      return;
    }
    await Promise.all([loadHistory(token), refreshRoster(token)]);
    schedulePoll(token);
  }, CHILD_POLL_MS);
}

/**
 * 详情层 roster 刷新（≥5 s 节流）：只重拉现有 `GET /v1/subagents?agents=1`，刷新选中行状态与
 * `actions`（不新增端点/SSE；服务端快照缓存 1 s 去抖）。失败/旧服务端静默忽略，不打断历史轮询。
 */
async function refreshRoster(token) {
  if (!view || !stillCurrent(token)) return;
  if (state.sessionId !== view.parentSessionId) return;
  const now = Date.now();
  if (now - rosterRefreshAt < SUBAGENT_ROSTER_REFRESH_MS) return;
  rosterRefreshAt = now;
  const id = view.parentSessionId;
  const wasRejected = view.channelRejected;
  try {
    const data = await api(
      `${endpointPath("subagents")}?session=${encodeURIComponent(id)}&agents=1&limit=${SUBAGENT_ROSTER_LIMIT}`,
    );
    if (!stillCurrent(token) || state.sessionId !== id || view.parentSessionId !== id) return;
    const agents = Array.isArray(data?.agents) ? data.agents : null;
    if (!agents) return;
    const selected = agents.find((agent) => agent && agent.runId === view.selectedRunId);
    // 选中行仍在本会话清单里才替换（否则保留旧行，不拿别人的行顶替）
    if (!selected) return;
    view.agents = agents;
    view.rows = withRaw(agents);
    if (Array.isArray(data?.caps)) view.caps = data.caps.slice();
    if (wasRejected && Array.isArray(selected.actions)) view.channelRejected = false;
    token.alive = selected.alive === true;
    if (token.childSessionId !== (selected.childSessionId ?? token.childSessionId)) {
      token.childSessionId = selected.childSessionId ?? token.childSessionId;
    }
    const row = view.rows.find((item) => item.runId === view.selectedRunId);
    if (row) renderHeader(subagentRunHeader(row.raw));
    renderList();
    renderSteerUi();
  } catch {
    // 旧服务端/网络失败：保持旧行与轮询，不弹错误横幅
  }
}

/** Esc 只关最内层（审计 E4）：图片查看器/附件预览开着时先让内层消费（`attachments.js` 的 document 监听），
 * 本层保持在；监听走 **capture** 阶段（先于 attachments.js 的冒泡监听，不管谁先登记都先看到「内层还开着」）。 */
function innerOverlayOpen() {
  for (const id of ["image-viewer", "attach-preview"]) {
    const el = $(id);
    if (el && el.hidden === false) return true;
  }
  return false;
}
/** Esc 关层（只在层开着时登记，关掉就摘掉监听）。 */
function onKeydown(event) {
  if (event.key !== "Escape" || !view) return;
  if (innerOverlayOpen()) return; // 内层先消费：不把整层一起关掉
  event.preventDefault();
  closeChildSession();
}

// ---------- 页头 steer 区（dispatch-r6 W2） ----------

/**
 * 把纯函数的可用性落成 DOM：可用性只由 `steerUiState`（caps + 选中行 + 输入文本）给，
 * 这里不再自己判一次 caps（两套写法早晚会跑偏）。层关着时全部回到 disabled。
 */
function renderSteerUi() {
  const input = $("subagent-steer-input");
  const button = $("subagent-steer");
  const ui = steerUiState({
    caps: view?.caps,
    runId: view?.selectedRunId,
    text: typeof input?.value === "string" ? input.value : "",
    steerable: selectedSteerable(),
    ...selectedActions(),
  });
  if (input) {
    input.disabled = !ui.enabled;
    input.placeholder = ui.placeholder;
  }
  const note = $("subagent-view-note");
  if (note) note.hidden = !ui.showReadOnlyNote;
  if (button) {
    button.disabled = !ui.canSend || Boolean(view?.steer.busy);
    button.textContent = ui.sendLabel;
    button.title = ui.enabled
      ? t("subagent.steer.titleEnabled")
      : t("subagent.steer.titleDisabled", { text: ui.disabledText });
  }
}

/** 清输入与上次结果行（换行/关层时调用：上一行的插话不能飘到这一行）。 */
function clearSteerUi() {
  const input = $("subagent-steer-input");
  if (input) input.value = "";
  const result = $("subagent-steer-result");
  if (result) {
    result.hidden = true;
    result.textContent = "";
    result.classList.toggle("ok", false);
  }
  if (view) {
    view.steer.busy = false;
    view.steer.result = null;
  }
}

/** 一行结果提示（成功/失败都落这里，不 toast）：`steerResultText` 的 `disable` ⇒ 能力位板掉。 */
function showSteerResult(result) {
  const box = $("subagent-steer-result");
  if (box) {
    box.hidden = !result.text;
    box.textContent = result.text;
    box.classList.toggle("ok", Boolean(result.ok));
  }
  if (!view) return;
  view.steer.result = result;
  // 409 server_no_steer = 服务端当场承认没接线（命令表变了/扩展被关）：入口退回 disabled，不让人反复点
  if (result.disable) {
    view.caps = [];
    view.channelRejected = true;
  }
}

/**
 * 发一条 steer：**只发一次**（`busy` 挡住重复点击，成功/失败都只落一行提示）。
 * 纯函数 `steerPlan` 给形状（含 caps 门与 `{session, text}` body），这里只负责发与落屏：
 * 不写父会话草稿、不切 `state.sessionId`、不开 SSE——请求只打 `/v1/subagents/<runId>/steer`。
 * @returns {Promise<{ok:boolean, reason?:string, clear?:boolean, disable?:boolean, code?:string, text?:string}>}
 */
export async function sendSteer() {
  if (!view) return { ok: false, reason: "no_view" };
  if (view.steer.busy) return { ok: false, reason: "busy" };
  const input = $("subagent-steer-input");
  const plan = steerPlan({
    capabilities: view.caps,
    runId: view.selectedRunId,
    session: view.parentSessionId,
    text: input?.value,
    steerable: selectedSteerable(),
    ...selectedActions(),
  });
  if (!plan.ok) {
    // 前置检查失败（按钮本该已禁用）：不发明第六套文案，给理由码本身
    showSteerResult({
      ok: false,
      clear: false,
      disable: plan.reason === "server_no_steer",
      code: plan.reason,
      text: t("subagent.steer.reason", { reason: plan.reason }),
    });
    renderSteerUi();
    return plan;
  }
  const token = view.token;
  view.steer.busy = true;
  renderSteerUi();
  let result;
  try {
    const body = await api(plan.path, { method: plan.method, body: plan.body });
    // `api()` 成功只回 JSON（不带 status）：这条端点唯一的成功码是 202（PLAN §2.1），照契约查表
    result = steerResultText(202, body);
  } catch (err) {
    result = steerResultText(err?.status ?? 0, { error: { code: err?.code ?? null } });
    // 终态和归属拒绝只对这一行生效。旧列表可能仍在缓存中，切回来也不能放行。
    if (stillCurrent(token) && err?.status === 409 && ["not_alive", "not_steerable"].includes(result.code)) {
      view.rejectedActions.set(view.selectedRunId, result.code);
    }
  }
  // 即使重新选中同一 run，也不能用上一代写请求的回执清掉新输入。
  if (!stillCurrent(token)) return result;
  view.steer.busy = false;
  view.steer.sent += 1;
  if (result.clear && input) input.value = "";
  showSteerResult(result);
  renderSteerUi();
  return result;
}

/**
 * 页头 steer 区的监听（幂等：元素常驻在 `#subagent-view` 里，层开关不摘）。
 * 幂等用元素自己的 `data-steer-bound` 标记，不用模块级开关——标记跟着元素走，
 * 谁把监听摘了（测试的 DOM 桩每次场景重建监听）就能重新登记，不会出现「按钮点了没反应」。
 */
function bindSteer() {
  const button = $("subagent-steer");
  const input = $("subagent-steer-input");
  if (button && !button.dataset.steerBound) {
    button.dataset.steerBound = "1";
    button.addEventListener("click", () => sendSteer());
  }
  if (input && !input.dataset.steerBound) {
    input.dataset.steerBound = "1";
    input.addEventListener("input", () => renderSteerUi());
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      sendSteer();
    });
  }
}
/** 页头只读键（复制全文 + ↓ 最新）+ 正文容器共用交互绑定（与主会话同一条 `bindMessageInteractions`，
 * 折叠记忆键前缀 `child:<id>:`）；幂等用元素自己的 `data-ro-bound` 标记（同 `bindSteer` 的理由）。 */
function bindChildInteractions() {
  const copyAll = $("subagent-copy-all");
  if (copyAll && !copyAll.dataset.roBound) {
    copyAll.dataset.roBound = "1";
    copyAll.textContent = t("subagent.copyAll");
    copyAll.title = t("subagent.copyAll");
    copyAll.setAttribute("aria-label", t("subagent.copyAll"));
    copyAll.addEventListener("click", async () => {
      const text = subagentCopyAllText(view?.lastItems);
      if (!text) return;
      const ok = await copyText(text);
      copyAll.textContent = t(ok ? "subagent.copied" : "subagent.copyFailed");
      setTimeout(() => {
        copyAll.textContent = t("subagent.copyAll");
      }, 1500);
    });
  }
  const jump = $("subagent-jump-latest");
  if (jump && !jump.dataset.roBound) {
    jump.dataset.roBound = "1";
    jump.textContent = t("subagent.jumpLatest");
    jump.title = t("subagent.jumpLatest");
    jump.addEventListener("click", () => jumpChildToLatest());
  }
  const box = $("subagent-view-body");
  if (box && !box.dataset.toggleBound) {
    box.dataset.toggleBound = "1";
    // 只读页的折叠记忆键空间：`child:<childSessionId>:`；`foldedAll` 恒 false（**不**读父会话的
    // 「收起全部过程」）；不传 `runFold` ⇒ 不碰父会话的「收起本轮」药丸。
    bindMessageInteractions(box, {
      foldKeyPrefix: () => childFoldPrefix(view?.token?.childSessionId),
      foldedAll: () => false,
    });
    // 折叠族元素在只读页不进行父会话的位移补偿（`scroll-anchor.js` 只认 `#messages`），
    // 但浏览器自带的 scroll anchoring 仍要关掉，否则展开长工具卡时阅读位会自己飘（审计 S4）。
    bindReadAnchor(box);
    box.addEventListener("scroll", () => syncJumpLatest(box));
  }
}

// ---------- 层 / 选中行 ----------

/** 内部行模型 = 纯函数行 + 原始 `agents[]` 项（页头要按原始字段走 `subagentRunHeader`）。 */
function withRaw(pool) {
  const rows = subagentSwitchRows(pool);
  return rows.map((row, index) => ({ ...row, raw: pool[index] ?? null }));
}

/**
 * 把某一行的正文换成当前选中（同层，不关不重进）：照 `plan` 的开关执行——
 * ① 清上一行的轮询（`plan.cancelPoll`）② 世代号 +1（`plan.bumpGeneration`，晚到的旧响应丢弃）
 * ③ `state.sessionId`/父会话流与草稿不动（`plan.keepParentSession`：本函数根本不碰它们）
 * ④ 正文滚回该行顶部（`plan.scrollTop`）⑤ 重画列表选中态 + 页头 + steer 区（出入口跟着选中的 run 走）。
 */
function applySelection(row, plan) {
  if (plan.cancelPoll) clearPoll();
  if (plan.bumpGeneration) generation = nextSubagentToken(generation);
  const token = {
    gen: generation,
    childSessionId: row.childSessionId,
    alive: row.alive,
    signature: "",
    parentSessionId: view.parentSessionId,
  };
  view.selectedRunId = row.runId;
  view.token = token;
  view.lastItems = [];
  renderList();
  renderHeader(subagentRunHeader(row.raw));
  clearSteerUi();
  clearErrorBanner();
  renderSteerUi();
  const box = $("subagent-view-body");
  box.textContent = t("subagent.child.loading");
  box.scrollTop = plan.scrollTop;
  syncJumpLatest(box);
  loadHistory(token).then(() => schedulePoll(token));
}

/**
 * 点列表另一行：就地换正文（同一层视图不关不重进）。不在清单里 / 点的就是当前行 /
 * 该行没有子会话文件 ⇒ 什么都不做，返回拒绝原因（列表行的置灰也已经挡住了点击）。
 * @param {string} runId `agents[]` 的 `runId`
 */
export function switchChildSession(runId) {
  if (!view) return { ok: false, reason: "no_view" };
  const plan = subagentSwitchPlan({
    agents: view.agents,
    currentRunId: view.selectedRunId,
    runId,
  });
  if (!plan.ok) return plan;
  const row = view.rows.find((item) => item.runId === plan.childRunId);
  if (!row) return { ok: false, reason: "unknown_run" };
  applySelection(row, plan);
  return plan;
}

/**
 * 打开子代理只读会话页（当前行 = 点开的那一行，列表栏 = 本会话的 `agents[]`）。
 * 入口由 `panels.js#renderAgentPanel` 的行点击调用；行没有 `childSessionId`
 * （解析不到子会话文件）时不该调到这里，真到了这里就静默返回。
 * @param {Record<string, unknown>} agent 服务端 `agents[]` 的一项
 * @param {unknown[]|null} [agents] 本会话完整的 `agents[]`（列表栏用；缺省只有这一行）
 * @param {unknown} [caps] 同一条 `/v1/subagents` 响应里的 `caps[]`（缺字段 = 旧服务端 ⇒ 空）
 */
export function openChildSession(agent, agents = null, caps = null) {
  const pool = Array.isArray(agents) ? agents.slice() : [];
  if (!pool.length && agent) pool.push(agent);
  const rows = withRaw(pool);
  const wanted = subagentRow(agent ?? {}).runId;
  // 只开「点的那一行」：runId 对不上（或该行没有子会话文件）就静默返回，不拿别的行顶替。
  const row = wanted ? rows.find((item) => item.runId === wanted) : rows[0];
  closeChildSession();
  if (!row || !row.childSessionId) return;
  view = {
    parentSessionId: state.sessionId,
    agents: pool,
    rows,
    selectedRunId: "",
    token: null,
    lastItems: [],
    caps: Array.isArray(caps) ? caps.slice() : [],
    channelRejected: false,
    rejectedActions: new Map(),
    steer: { busy: false, result: null, sent: 0 },
  };
  // 打开时重置节流时间：第一次 roster 刷新至少在 >=5 s 后（不额外打请求）。
  rosterRefreshAt = Date.now();
  $("subagent-view").hidden = false;
  document.addEventListener("keydown", onKeydown, true);
  bindSteer();
  bindChildInteractions();
  applySelection(row, {
    cancelPoll: true,
    bumpGeneration: true,
    scrollTop: 0,
    keepParentSession: true,
  });
}

/** 关层：停轮询、世代号 +1（在飞的响应作废）、摘 Esc、清列表/正文/steer 区。 */
export function closeChildSession() {
  clearPoll();
  generation = nextSubagentToken(generation);
  const wasOpen = Boolean(view);
  view = null;
  if (wasOpen) document.removeEventListener("keydown", onKeydown, true);
  const el = $("subagent-view");
  if (el) el.hidden = true;
  const box = $("subagent-view-body");
  if (box) box.textContent = "";
  const list = $("subagent-view-list");
  if (list) list.textContent = "";
  clearSteerUi();
  clearErrorBanner();
  renderSteerUi();
  syncJumpLatest();
}

/**
 * 父会话变了就收掉这一层（切会话 / 退出登录）。由 `panels.js#clearAgentBadge` 顺手调一次：
 * 那里是「会话换人」的唯一汇聚点，且同会话的刷新失败也会走到（此时 `parentId` 没变，什么也不做）。
 * @param {string|null} [parentId] 当前会话 id
 */
export function syncChildSession(parentId = state.sessionId) {
  if (!view) return;
  if (view.parentSessionId !== parentId) closeChildSession();
}

/**
 * 只读读数（门/回归用；生产 UI 不读）：当前是否开着、哪一行、世代号、
 * 在跑的轮询定时器数（0/1 —— 换行后必须还是 1，双轮询会变成 2 或更多）、
 * 以及 steer 区的读数（可用性 / 能力位数 / 忙 / 上次提示 / 发送次数）。
 */
export function subagentViewStats() {
  return {
    open: Boolean(view),
    generation,
    selectedRunId: view?.selectedRunId ?? "",
    rows: view?.rows.length ?? 0,
    childSessionId: view?.token?.childSessionId ?? "",
    pollPending: pollTimer ? 1 : 0,
    steerEnabled: steerUiState({ caps: view?.caps, runId: view?.selectedRunId, text: "", steerable: selectedSteerable(), ...selectedActions() }).enabled,
    steerCaps: Array.isArray(view?.caps) ? view.caps.length : 0,
    steerBusy: Boolean(view?.steer.busy),
    steerResult: view?.steer.result?.text ?? "",
    steerSent: view?.steer.sent ?? 0,
  };
}
