// 子代理只读会话页（subagent-visibility-r1 lane W；dispatch-r4 W3 加「同级切换」）：
// 从子代理面板的一行点开，拉 `GET /v1/sessions/<childSessionId>/history` 画进 `#subagent-view` 覆盖层。
//
// 为什么单独拆：这是父会话之外的第二条**只读旁路**——它必须画在 `state.items` 之外的独立容器里，
// 不碰 `#messages` / `state.sessionId` / SSE / composer，父会话的流才不会被打断。单列一个模块，
// import 图本身就把这条边界说清了：本模块不 import `sessions.js` / `stream.js` / `composer.js`。
// 只读有三层保证：① 覆盖层结构里没有输入区（index.html 只有页头 + 列表 + 正文）② 这里只发 GET `/history`
// （子会话的写路径一律 409 read_only_session，客户端连试都不试）③ 页头写明续跑要用 `subagent_resume`。
//
// r4 W3：层内是「列表栏 + 正文栏」两级同屏。点列表另一行 = **就地换正文**（`switchChildSession`）：
// 不关层、不重进，只换这一行的 token（清旧轮询 + 世代号 +1 + 正文回顶）。
// steer 只留缝（`steerPlan`）：服务端还没这条端点，UI 只放一个禁用的入口，不发任何请求。

import { $, state } from "./state.js";
import { api } from "./net.js";
import { renderItemsInto } from "./messages.js";
import { subagentChildItems, subagentRow, subagentRunHeader } from "./model.js";

/** 子会话历史一次拉多少条（子代理一轮对话通常远小于这个数）。 */
const CHILD_HISTORY_LIMIT = 100;

/** `alive` 为真时的轮询间隔（PLAN §2.4 冻结值 2 s；**不**为子会话开 SSE）。 */
const CHILD_POLL_MS = 2000;

/** 只读页自己的「算贴底」容差（px）：父会话那套 `isPinned` 算的是 `#messages`，不适用这里。 */
const CHILD_BOTTOM_SLACK_PX = 32;

/** 服务端能力位名（`/v1/health` 或 `/v1/subagents` 的 `caps[]` 里该出现；本轮服务端还没接线）。 */
export const SUBAGENT_STEER_CAPABILITY = "subagent-steer";

/**
 * 当前这一层（`null` = 关闭）。一次只开一层，层里可以有多行（本会话的 `agents[]`）。
 * `token` 是**当前选中行**的身份：异步回包先比 `token.gen` 与模块世代号再落 DOM。
 */
let view = null;

/** 唯一在跑的轮询定时器（任何时刻最多 1 个：换行/关层都必须先清）。 */
let pollTimer = 0;

/** 世代号：每次「换正文」「关层」都 +1。晚到的旧响应按 `token.gen` 丢弃，绝不会画进新行。 */
let generation = 0;

// ---------- 纯函数（不碰 DOM / 不发请求，test/web-subagent.mjs 直接单测） ----------

/**
 * steer 计划（dispatch-r4 §3 的客户端缝）：**只有**服务端在能力位里声明了
 * `subagent-steer` 才给出一条带 path 的请求计划；否则一律 `server_no_steer`。
 * 本函数只算计划，不发请求——UI 拿到 `ok:false` 时入口保持禁用。
 * @param {{capabilities?: unknown, runId?: unknown, text?: unknown}} [input]
 * @returns {{ok:true, method:string, path:string, body:{text:string}}|{ok:false, reason:string}}
 */
export function steerPlan(input) {
  // 坏入参（null/字符串/…）当「什么都没声明」：能力位缺失 ⇒ server_no_steer，不抛
  const { capabilities, runId, text } = input && typeof input === "object" ? input : {};
  const caps = Array.isArray(capabilities) ? capabilities.filter((c) => typeof c === "string") : [];
  if (!caps.includes(SUBAGENT_STEER_CAPABILITY)) return { ok: false, reason: "server_no_steer" };
  const id = typeof runId === "string" ? runId.trim() : "";
  if (!id) return { ok: false, reason: "unknown_run" };
  const body = typeof text === "string" ? text.trim() : "";
  if (!body) return { ok: false, reason: "empty_text" };
  return {
    ok: true,
    method: "POST",
    path: `/v1/subagents/${encodeURIComponent(id)}/steer`,
    body: { text: body },
  };
}

/**
 * 列表栏的行模型（纯函数）：本会话 `agents[]` → 「能不能点 / 点了切哪一行」。
 * 行文案与面板行、页头同源（`subagentRow` / `subagentRunHeader`）：`label` + `状态 · agent · N 轮`。
 * `childSessionId` 只认非空字符串（服务端解析不到子会话文件就是 `null`）⇒ 该行置灰不可点。
 * @param {unknown} agents 服务端 `GET /v1/subagents?agents=1` 的 `agents[]`
 */
export function subagentSwitchRows(agents) {
  const list = Array.isArray(agents) ? agents : [];
  return list.map((agent) => {
    const header = subagentRunHeader(agent);
    const row = subagentRow(agent ?? {});
    return {
      runId: row.runId,
      label: header.title,
      state: header.state,
      agent: header.agent,
      detail: [header.state, header.agent, row.turnsText].filter(Boolean).join(" · "),
      alive: header.alive,
      childSessionId: header.childSessionId,
      openable: Boolean(header.childSessionId),
    };
  });
}

/**
 * 切换计划（纯函数）：点列表另一行时该做什么。返回的四个开关就是实现要执行的动作
 * （清轮询 / 世代号 +1 / 正文回顶 / 父会话不动），`switchChildSession` 照单执行，不另算一套。
 * 拒绝原因：`unknown_run`（不在本会话清单里）`already_open`（点的就是当前行）
 * `no_child_session`（该行没有子会话文件）`no_subagents`（清单为空）。
 * @param {{agents?: unknown, currentRunId?: string, runId?: string}} [input]
 * @returns {{ok:true, childRunId:string, childSessionId:string, cancelPoll:boolean,
 *            bumpGeneration:boolean, scrollTop:number, keepParentSession:boolean}|{ok:false, reason:string}}
 */
export function subagentSwitchPlan({ agents, currentRunId, runId } = {}) {
  if (!runId) return { ok: false, reason: "unknown_run" };
  const rows = subagentSwitchRows(agents);
  if (!rows.length) return { ok: false, reason: "no_subagents" };
  const target = rows.find((row) => row.runId && row.runId === runId);
  if (!target) return { ok: false, reason: "unknown_run" };
  if (target.runId === currentRunId) return { ok: false, reason: "already_open" };
  if (!target.openable) return { ok: false, reason: "no_child_session" };
  return {
    ok: true,
    childRunId: target.runId,
    childSessionId: target.childSessionId,
    cancelPoll: true,
    bumpGeneration: true,
    scrollTop: 0,
    keepParentSession: true,
  };
}

// ---------- 渲染 ----------

/** 页头文案：`子代理 · <agent> · <state>`（agent 缺失时退回 label，再退回「子代理」）。 */
function headerTitle(header) {
  return `子代理 · ${header.agent || header.title || "子代理"} · ${header.state}`;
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
  failure.textContent = header.failure ? `失败：${header.failure}` : "";
}

/** 列表栏：本会话的 `agents[]`，当前行高亮、`alive` 行给在跑标记、无子会话文件的行置灰。 */
function renderList() {
  const list = $("subagent-view-list");
  if (!list) return;
  list.textContent = "";
  const rows = view?.rows ?? [];
  if (!rows.length) {
    const empty = document.createElement("div");
    empty.className = "empty subagent-list-empty";
    empty.textContent = "本会话还没有可切换的子代理。";
    list.append(empty);
    return;
  }
  for (const row of rows) {
    const current = row.runId === view.selectedRunId;
    const item = document.createElement("div");
    item.className =
      "subagent-item" +
      (current ? " active" : "") +
      (row.alive ? " alive" : "") +
      (row.openable ? "" : " unopenable");
    item.dataset.runId = row.runId;
    item.setAttribute("role", "option");
    item.setAttribute("aria-selected", String(current));
    const top = document.createElement("div");
    top.className = "subagent-item-top";
    const label = document.createElement("span");
    label.className = "subagent-item-label";
    label.textContent = row.label;
    const state = document.createElement("span");
    state.className = "subagent-item-state";
    state.textContent = row.state;
    top.append(label, state);
    if (row.alive) {
      const live = document.createElement("span");
      live.className = "subagent-item-live";
      live.textContent = "●";
      live.title = "在跑（2 s 轮询子会话历史）";
      live.setAttribute("aria-label", "在跑");
      top.append(live);
    }
    const detail = document.createElement("div");
    detail.className = "subagent-item-detail";
    detail.textContent = row.detail;
    item.append(top, detail);
    if (row.openable && row.runId) {
      item.tabIndex = 0;
      item.title = `切到这个子会话（${row.childSessionId.slice(0, 8)}），不用回父会话`;
      const pick = () => switchChildSession(row.runId);
      item.addEventListener("click", pick);
      item.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        pick();
      });
    } else {
      item.setAttribute("aria-disabled", "true");
      item.title = `${row.runId || row.label}：子会话文件还没落盘，暂时点不开`;
    }
    list.append(item);
  }
}

/** 正文：复用主聊天的渲染项 → DOM；贴底时跟着长，否则保持阅读位置不动。 */
function renderBody(box, items) {
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight <= CHILD_BOTTOM_SLACK_PX;
  const keep = box.scrollTop;
  box.textContent = "";
  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "子会话还没有落盘的对话（子代理刚启动时会话文件可能还是空的）。";
    box.append(empty);
    return;
  }
  // 本轮口径用自己的（子代理的窗口/默认模型不归父会话管）：不知道窗口就只报 tokens（不报 %）。
  // 兜底模型给空串 ⇒ 不会把**父会话**的模型名套上去；子代理自己的每轮 model 该显示还显示。
  renderItemsInto(box, items, { contextWindow: null, sessionModel: "" });
  box.scrollTop = atBottom ? box.scrollHeight : keep;
}

/** 层内错误行（404 / 网络失败都落在这里，不 toast、不把页面崩掉）。 */
function renderError(box, err) {
  const empty = document.createElement("div");
  empty.className = "empty subagent-error";
  empty.textContent =
    err?.status === 404
      ? "这个子会话还没有落盘（子代理还没写出会话文件）；等它跑起来再点一次。"
      : `读取子会话失败：${err?.message ?? "未知错误"}`;
  box.textContent = "";
  box.append(empty);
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
      `/v1/sessions/${encodeURIComponent(token.childSessionId)}/history?limit=${CHILD_HISTORY_LIMIT}`,
    );
    if (!stillCurrent(token)) return;
    const messages = Array.isArray(data?.messages) ? data.messages : [];
    const last = messages[messages.length - 1];
    // 轮询时内容没变就不重建 DOM（否则每 2 s 把用户正在读的正文整块重画一次）
    const signature = `${messages.length}:${last?.entryId ?? ""}:${String(last?.text ?? "").length}`;
    if (signature === token.signature) return;
    token.signature = signature;
    renderBody(box, subagentChildItems(messages));
  } catch (err) {
    if (!stillCurrent(token)) return;
    token.signature = "";
    renderError(box, err);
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
    await loadHistory(token);
    schedulePoll(token);
  }, CHILD_POLL_MS);
}

/** Esc 关层（只在层开着时登记，关掉就摘掉监听）。 */
function onKeydown(event) {
  if (event.key !== "Escape" || !view) return;
  event.preventDefault();
  closeChildSession();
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
 * ④ 正文滚回该行顶部（`plan.scrollTop`）⑤ 重画列表选中态 + 页头。
 */
function applySelection(row, plan) {
  if (plan.cancelPoll) clearPoll();
  if (plan.bumpGeneration) generation += 1;
  const token = {
    gen: generation,
    childSessionId: row.childSessionId,
    alive: row.alive,
    signature: "",
    parentSessionId: view.parentSessionId,
  };
  view.selectedRunId = row.runId;
  view.token = token;
  renderList();
  renderHeader(subagentRunHeader(row.raw));
  const box = $("subagent-view-body");
  box.textContent = "读取中…";
  box.scrollTop = plan.scrollTop;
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
 */
export function openChildSession(agent, agents = null) {
  const pool = Array.isArray(agents) ? agents.slice() : [];
  if (!pool.length && agent) pool.push(agent);
  const rows = withRaw(pool);
  const wanted = subagentRow(agent ?? {}).runId;
  // 只开「点的那一行」：runId 对不上（或该行没有子会话文件）就静默返回，不拿别的行顶替。
  const row = wanted ? rows.find((item) => item.runId === wanted) : rows[0];
  closeChildSession();
  if (!row || !row.childSessionId) return;
  view = { parentSessionId: state.sessionId, agents: pool, rows, selectedRunId: "", token: null };
  $("subagent-view").hidden = false;
  document.addEventListener("keydown", onKeydown);
  applySelection(row, {
    cancelPoll: true,
    bumpGeneration: true,
    scrollTop: 0,
    keepParentSession: true,
  });
}

/** 关层：停轮询、世代号 +1（在飞的响应作废）、摘 Esc、清列表与正文。 */
export function closeChildSession() {
  clearPoll();
  generation += 1;
  const wasOpen = Boolean(view);
  view = null;
  if (wasOpen) document.removeEventListener("keydown", onKeydown);
  const el = $("subagent-view");
  if (el) el.hidden = true;
  const box = $("subagent-view-body");
  if (box) box.textContent = "";
  const list = $("subagent-view-list");
  if (list) list.textContent = "";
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
 * 在跑的轮询定时器数（0/1 —— 换行后必须还是 1，双轮询会变成 2 或更多）。
 */
export function subagentViewStats() {
  return {
    open: Boolean(view),
    generation,
    selectedRunId: view?.selectedRunId ?? "",
    rows: view?.rows.length ?? 0,
    childSessionId: view?.token?.childSessionId ?? "",
    pollPending: pollTimer ? 1 : 0,
  };
}
