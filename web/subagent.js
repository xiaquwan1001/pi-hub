// 子代理只读会话页（subagent-visibility-r1 lane W）：从子代理面板的一行点开，
// 拉 `GET /v1/sessions/<childSessionId>/history` 画进 `#subagent-view` 覆盖层。
//
// 为什么单独拆：这是父会话之外的第二条**只读旁路**——它必须画在 `state.items` 之外的独立容器里，
// 不碰 `#messages` / `state.sessionId` / SSE / composer，父会话的流才不会被打断。单列一个模块，
// import 图本身就把这条边界说清了：本模块不 import `sessions.js` / `stream.js` / `composer.js`。
// 只读有三层保证：① 覆盖层结构里没有输入区（index.html 只有页头 + 正文）② 这里只发 GET `/history`
// （子会话的写路径一律 409 read_only_session，客户端连试都不试）③ 页头写明续跑要用 `subagent_resume`。

import { $, state } from "./state.js";
import { api } from "./net.js";
import { renderItemsInto } from "./messages.js";
import { subagentChildItems, subagentRunHeader } from "./model.js";

/** 子会话历史一次拉多少条（子代理一轮对话通常远小于这个数）。 */
const CHILD_HISTORY_LIMIT = 100;

/** `alive` 为真时的轮询间隔（PLAN §2.4 冻结值 2 s；**不**为子会话开 SSE）。 */
const CHILD_POLL_MS = 2000;

/** 只读页自己的「算贴底」容差（px）：父会话那套 `isPinned` 算的是 `#messages`，不适用这里。 */
const CHILD_BOTTOM_SLACK_PX = 32;

/**
 * 当前打开的那一层（`null` = 关闭）。所有异步回包先比这个身份再落 DOM：
 * 关掉/换一层之后迟到的响应一律丢弃，不会把已关闭的层画回来。
 */
let opened = null;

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

/**
 * 拉一页子会话历史并落屏。`token` 是本次打开的身份：请求回来时若层已关/已换（`opened !== token`），
 * 直接丢弃回包。
 * @param {{childSessionId:string, signature:string}} token
 */
async function loadHistory(token) {
  const box = $("subagent-view-body");
  try {
    const data = await api(
      `/v1/sessions/${encodeURIComponent(token.childSessionId)}/history?limit=${CHILD_HISTORY_LIMIT}`,
    );
    if (opened !== token) return;
    const messages = Array.isArray(data?.messages) ? data.messages : [];
    const last = messages[messages.length - 1];
    // 轮询时内容没变就不重建 DOM（否则每 2 s 把用户正在读的正文整块重画一次）
    const signature = `${messages.length}:${last?.entryId ?? ""}:${String(last?.text ?? "").length}`;
    if (signature === token.signature) return;
    token.signature = signature;
    renderBody(box, subagentChildItems(messages));
  } catch (err) {
    if (opened !== token) return;
    token.signature = "";
    renderError(box, err);
  }
}

/** `alive` 才轮询：串行 setTimeout（不叠加请求），关掉/换会话/父会话变了就停。 */
function schedulePoll(token) {
  if (!token.alive || opened !== token) return;
  token.timer = setTimeout(async () => {
    token.timer = 0;
    if (opened !== token) return;
    // 父会话换了（用户在别处切了会话）：这一层是上一个会话的子代理，收掉
    if (state.sessionId !== token.parentSessionId) {
      closeChildSession();
      return;
    }
    await loadHistory(token);
    schedulePoll(token);
  }, CHILD_POLL_MS);
}

/** Esc 关层（只在层开着时登记，关掉就摘掉监听）。 */
function onKeydown(event) {
  if (event.key !== "Escape" || !opened) return;
  event.preventDefault();
  closeChildSession();
}

/**
 * 打开子代理只读会话页。入口由 `panels.js#renderAgentPanel` 的行点击调用；
 * 行没有 `childSessionId`（解析不到子会话文件）时不该调到这里，真到了这里就静默返回。
 * @param {Record<string, unknown>} agent 服务端 `agents[]` 的一项
 */
export function openChildSession(agent) {
  const header = subagentRunHeader(agent);
  closeChildSession();
  if (!header.childSessionId) return;
  const token = {
    childSessionId: header.childSessionId,
    parentSessionId: state.sessionId,
    alive: header.alive,
    signature: "",
    timer: 0,
  };
  opened = token;
  renderHeader(header);
  const box = $("subagent-view-body");
  box.textContent = "读取中…";
  $("subagent-view").hidden = false;
  document.addEventListener("keydown", onKeydown);
  loadHistory(token).then(() => schedulePoll(token));
}

/** 关层：停轮询、摘 Esc、清正文（正文 DOM 一起丢掉，下次打开重新拉）。 */
export function closeChildSession() {
  const token = opened;
  opened = null;
  if (token?.timer) clearTimeout(token.timer);
  if (token) document.removeEventListener("keydown", onKeydown);
  const view = $("subagent-view");
  if (view) view.hidden = true;
  const box = $("subagent-view-body");
  if (box) box.textContent = "";
}

/**
 * 父会话变了就收掉这一层（切会话 / 退出登录）。由 `panels.js#clearAgentBadge` 顺手调一次：
 * 那里是「会话换人」的唯一汇聚点，且同会话的刷新失败也会走到（此时 `parentId` 没变，什么也不做）。
 * @param {string|null} [parentId] 当前会话 id
 */
export function syncChildSession(parentId = state.sessionId) {
  if (!opened) return;
  if (opened.parentSessionId !== parentId) closeChildSession();
}
