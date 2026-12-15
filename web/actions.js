// 会话动作：新建 / 分叉 / 回滚（同会话原地换叶）/ 导出 / 分享 / 改名 / 删除 / 压缩，以及由此产生的视图复位。

import { $, HISTORY_PAGE_SIZE, isWideScreen, state, store, STORE_KEYS, unstore } from "./state.js";
import { api, showError, stopLease, stopStream, toast } from "./net.js";
import { loadSessions, openSession, renderDrawer, renderSessionCrumbs, setSubText } from "./sessions.js";
import { autosize, dropDraftAttachments, saveDraft, setStreamingUi, switchDraft } from "./composer.js";
import { refreshLiveSettings } from "./panels.js";
import { draftKeyOf, draftStorageKey } from "./compose.js";
import { historyPageQuery, oldestEntryId, sessionTitle } from "./model.js";
import { renderHistoryMore, renderHistoryPreservingLive, saveHistoryCache } from "./timeline.js";

// 上行回调（打破 import 环）：这些函数住在更上层的模块里，静态 import 会成环，
// 改由 app.js 在 boot() 之前用 link() 注入；模块内的调用写法与普通函数完全一致。
let closeAnchoredMenu, sessionMenuTarget, setSidebarCollapsed, showDrawer;

/** 由 app.js 装配：把上层模块的函数注入本模块（boot() 之前一定调用过）。 */
export function link(deps) {
  ({
  closeAnchoredMenu,
  sessionMenuTarget,
  setSidebarCollapsed,
  showDrawer,
} = deps);
}

// ---------- 分叉 / 导出 ----------

/**
 * 这条消息之前最后一个 user 消息的序号（0 基，即 fork 的 `userIndex`）。
 * **窗口内下标**：`state.items` 只是分页已载入的那一段（`historyRaw`/`historyTotal`），
 * 历史没翻全时会比会话内全局下标小 —— 所以只有 `forkAnchorFor` 在「历史完整」守卫之后才敢调它。
 */
function userIndexFor(item) {
  let index = -1;
  for (const it of state.items) {
    if (it === item) return index;
    if (it.role === "user") index += 1;
  }
  return index;
}

/**
 * 分叉锚点的 `item`：user 消息自带；assistant 项往前找最近一条 user（「从这一轮之后分叉」的语义不变）。
 * @param {any|null} item
 * @returns {any|null}
 */
function forkAnchorItemFor(item) {
  if (!item) return null;
  if (item.role === "user") return item;
  const start = state.items.indexOf(item);
  for (let i = start; i >= 0; i -= 1) {
    if (state.items[i]?.role === "user") return state.items[i];
  }
  return null;
}

/**
 * 分叉请求体：优先 `{entryId}`（会话内精确锚点）；没有 `entryId` 时**只在历史完整加载时**才发
 * `{userIndex}`，否则拒绝并说明——绝不发一个窗口内的假下标（服务端因此会落到错误的 user 消息上）。
 * @param {any|null} item
 * @returns {{entryId:string}|{userIndex:number}|null} null = 已 toast 拒绝，调用方直接 return
 */
function forkAnchorFor(item) {
  const anchored = forkAnchorItemFor(item);
  if (anchored?.entryId) return { entryId: anchored.entryId };
  if (!anchored) {
    toast("这条回答之前没有用户消息，无法分叉");
    return null;
  }
  // `userIndex` 是窗口内计数：历史没翻全就等于一个偏小的假下标
  if (state.historyRaw.length < state.historyTotal) {
    toast("历史未完整加载，无法定位分叉点（请先向上翻到对话开头）");
    return null;
  }
  const userIndex = userIndexFor(anchored);
  if (userIndex < 0) {
    toast("这条回答之前没有用户消息，无法分叉");
    return null;
  }
  return { userIndex };
}

/**
 * 分叉会话。
 * @param {{id?:string, item?:any|null, clone?:boolean}} [opts]
 *   `id` 缺省 = 当前会话（顶栏 ⋯ 行为不变）；`item` 只能是当前会话里的消息
 *   （`userIndex` 只对本会话有意义）；`clone=false` 且没给 `item` 时无法定位分叉点。
 *   非 clone 的锚点由 `forkAnchorFor` 决定：优先 `entryId`，`userIndex` 只在历史完整加载时才发。
 * 服务端 `POST /v1/sessions/:id/fork` 走 `requireLive()`：对非当前/非 live 会话会 spawn pi 子进程。
 * @returns {Promise<string|null>} 新会话 id（成功）；`null` = 取消/失败（失败已 `showError`）。
 *   显式分叉/克隆走这里；「回滚并编辑」走同会话的 `rewindSessionAt`（不再 fork）。
 */
export async function forkSession({ id = state.sessionId, item = null, clone = false } = {}) {
  if (!id) return null;
  const body = clone ? { clone: true } : forkAnchorFor(item);
  if (!body) return null; // `forkAnchorFor` 已经把拒绝理由 toast 出去
  try {
    const data = await api(`/v1/sessions/${encodeURIComponent(id)}/fork`, { method: "POST", body });
    if (data?.cancelled) {
      toast("已取消分叉");
      return null;
    }
    // 服务端快照的主键是 `id`（会话行/`/v1/sessions` 同一口径）；`sessionId` 只作老版本的兼容回退。
    const nextId = data?.session?.id ?? data?.session?.sessionId ?? null;
    if (!nextId) {
      toast("分叉失败：服务端没返回新会话");
      return null;
    }
    await loadSessions().catch(() => {});
    if (state.sessionId !== nextId) await openSession(nextId);
    // 非 clone 时服务端回传被分叉的那条 user 文本：回填输入框方便改完重问
    if (!clone && data.text) {
      $("prompt").value = data.text;
      saveDraft(state.draftKey, data.text);
      autosize();
      $("prompt").focus();
    }
    toast("已分叉到新会话");
    return nextId;
  } catch (err) {
    showError(`分叉失败：${err.message}`);
    return null;
  }
}

/**
 * 同会话原地回滚到某条 user 提问之前（`POST /v1/sessions/:id/command {text:"/tree <entryId>"}`）。
 * 与 `forkSession` 的区别：**不新建会话**（session id / 文件 / 目录不变，不写血缘、不切走当前会话）；
 * 旧分支保留在会话树里，只是活动路叶移到该提问的 `parentId`。成功后刷新当前会话历史，
 * 让旧分支内容从视图消失；随后发送方（`composer.js#send`）继续在当前会话 `POST /prompt`。
 * @param {{id?:string, entryId?:string}} [opts]
 * @returns {Promise<string|null>} 成功 = 当前会话 id（仍是 `id`）；`null` = 失败（已 `showError`）。
 */
export async function rewindSessionAt({ id = state.sessionId, entryId = "" } = {}) {
  if (!id) return null;
  const anchor = String(entryId ?? "");
  if (!anchor) {
    showError("回滚失败：这条提问没有 entryId（请刷新会话后重试）");
    return null;
  }
  try {
    await api(`/v1/sessions/${encodeURIComponent(id)}/command`, {
      method: "POST",
      body: { text: `/tree ${anchor}` },
    });
  } catch (err) {
    showError(`回滚失败：${err.hint || err.message}`);
    return null;
  }
  try {
    await refreshHistoryAfterRewind(id);
  } catch (err) {
    // 换叶已在服务端生效：历史刷新失败只提示，不让用户重试（重试同一锚点会因已不在活动分支而 400）
    toast(`回滚已生效，但历史刷新失败：${err.message}（可重新打开会话查看）`);
  }
  return id;
}

/**
 * 回滚后按活动路径重拉当前会话历史并重画（口径同 `openSession` / `net.js#reloadAfterGap`）：
 * 只换历史数据与视图，不换会话、不碰流。
 * `keepLive: false`：回滚前有流式守卫（`planRewindSend`），刷新时不可能有在飞流式，
 * 本页经 SSE 到达的 live 旧分支项也必须丢弃（REVIEW-SW P1-1），否则旧气泡留在屏幕上、新消息还会重复。
 * @param {string} id
 */
async function refreshHistoryAfterRewind(id) {
  if (state.sessionId !== id) return;
  const hist = await api(historyPageQuery(id, null, HISTORY_PAGE_SIZE));
  if (state.sessionId !== id) return;
  const fresh = hist?.messages ?? [];
  state.historyRaw = fresh;
  state.historyTotal = Number.isFinite(Number(hist?.total)) ? Number(hist.total) : fresh.length;
  state.historyNextBefore = hist?.nextBefore ?? oldestEntryId(fresh);
  state.historyHasMore = state.historyRaw.length < state.historyTotal;
  renderHistoryPreservingLive({ keepLive: false });
  renderHistoryMore();
  saveHistoryCache(id, state.historyRaw);
}

/** 生成导出文件并取回 blob + 文件名（导出与分享共用同一条链路）。`id` 缺省 = 当前会话。 */
async function fetchExport(id = state.sessionId) {
  if (!id) throw new Error("没有会话");
  const data = await api(`/v1/sessions/${encodeURIComponent(id)}/export`, { method: "POST", body: {} });
  const res = await fetch(`/v1/files?path=${encodeURIComponent(data.path)}`, { credentials: "same-origin" });
  if (!res.ok) throw new Error(`下载失败 ${res.status}`);
  const blob = await res.blob();
  const name = data.path.split("/").pop() || "session.html";
  return { blob, name };
}

export function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/** 导出指定会话（缺省 = 当前会话）。服务端 `/export` 走 `requireLive()`：非 live 会话会 spawn pi 子进程。 */
export async function exportSession(id = state.sessionId) {
  if (!id) return;
  try {
    const { blob, name } = await fetchExport(id);
    downloadBlob(blob, name);
    toast(`已导出 ${name}`);
  } catch (err) {
    showError(`导出失败：${err.message}`);
  }
}

/**
 * 分享指定会话（缺省 = 当前会话）：对齐安卓 H2（导出 HTML → 系统分享；不支持 Web Share 就下载）。
 * 标题从会话列表里按 id 取（非当前会话没有 `state.session`）。
 */
export async function shareSession(id = state.sessionId) {
  if (!id) return;
  try {
    const { blob, name } = await fetchExport(id);
    const row = state.sessions.find((s) => s.id === id);
    const title = row?.name || sessionTitle(id === state.sessionId ? state.session : null, id);
    const file = new File([blob], name, { type: blob.type || "text/html" });
    if (navigator.canShare?.({ files: [file] }) && navigator.share) {
      await navigator.share({ files: [file], title: `分享会话：${title}` });
      return;
    }
    downloadBlob(blob, name);
    toast("当前浏览器不支持系统分享，已下载 HTML");
  } catch (err) {
    // 用户取消系统分享不算错误
    if (err?.name === "AbortError") return;
    showError(`分享失败：${err.message}`);
  }
}

/**
 * 抽屉底部「新建会话」表单默认收起（常驻展开会把历史列表挤掉一大截）。
 * @param {boolean} open
 * @param {string} [cwd] 预填的工作区（顶栏 ＋ 用当前会话 cwd，仓库分组 ＋ 用该组 cwd）
 */
export function setNewSessionOpen(open, cwd) {
  const form = $("new-session");
  const toggle = $("btn-new-session-toggle");
  form.hidden = !open;
  toggle.setAttribute("aria-expanded", open ? "true" : "false");
  if (!open) return;
  if (cwd) $("new-cwd").value = cwd;
  else if (!$("new-cwd").value) $("new-cwd").value = store(STORE_KEYS.cwd) ?? state.session?.cwd ?? "";
  $("new-cwd").focus();
}

/**
 * 只把「指定工作区」表单露出来（窄屏先拉抽屉，宽屏折叠态先展开侧栏），不动草稿。
 * 失败回退走这里：当前会话还在眼前，输入框必须继续是这条会话的草稿。
 */
function showNewSessionForm(cwd) {
  if (isWideScreen()) {
    if (state.sidebarCollapsed) setSidebarCollapsed(false);
  } else showDrawer();
  loadSessions().catch(() => {});
  setNewSessionOpen(true, cwd);
}

/** 新会话表单（开一个新窗口）：露出表单 + 把草稿切到 `n:<cwd>` 这份副本。 */
function openNewSession(cwd) {
  showNewSessionForm(cwd);
  // 新会话窗口有自己的草稿副本（F7）：按表单里实际生效的 cwd 取键（`n:<cwd>`，空 cwd 也有一份）
  switchDraft(draftKeyOf(null, $("new-cwd").value.trim()));
}

/** 新建会话请求在飞（防连点建出两个会话）：表单提交与 ＋ 直达共用这一个开关。 */
let creatingSession = false;

/**
 * 在飞态的可见面：＋ 进 pending（`disabled` + `aria-busy`），`<body>` 挂 `creating-session`
 * 让抽屉里每个分组 ＋ 一起变灰（它们是 renderDrawer 每次重画的，挂不了 disabled）。
 *
 * 为什么要它：`creatingSession` 守卫在请求期间会**静默**丢掉第二次点击 —— 首击到界面切换之间有
 * 0.7–2s 的零反馈空窗（用户报的「按一次没反应，必须按两次」）。加上可见的 pending 态后，
 * 第二击落在 disabled 按钮上时浏览器本就不派发 click，观感从「按了没动」变成「按钮灰着，正在建」。
 * 守卫一字未动：同一个开关、同一处拦截，仍然不会因为连点建出两个会话。
 */
function setCreateBusy(on) {
  for (const id of ["btn-new", "btn-rail-new"]) {
    const btn = $(id);
    if (!btn) continue;
    btn.disabled = on;
    if (on) btn.setAttribute("aria-busy", "true");
    else btn.removeAttribute("aria-busy");
  }
  document.body.classList.toggle("creating-session", on);
}

/**
 * 新建会话的唯一实现（顶部/分组 ＋ 直达 与 抽屉表单提交 共用一份）。
 * 先校验目录再 POST，避免把「不存在/不是目录」的路径送进 registry。
 * 守卫放这里而不是各入口：组头＋ 在飞时表单里回车也不能再发一次 POST。
 */
export async function createSessionIn(cwd, model = "") {
  if (creatingSession) throw new Error("上一个新建请求还在进行，请稍候");
  creatingSession = true;
  try {
    const check = await api(`/v1/workspace?path=${encodeURIComponent(cwd)}`);
    if (!check.exists || !check.isDir) throw new Error(`${cwd} 不是目录`);
    const body = { cwd: check.path };
    if (model) body.model = model;
    const data = await api("/v1/sessions", { method: "POST", body });
    store(STORE_KEYS.cwd, check.path);
    return data.session;
  } finally {
    creatingSession = false;
  }
}

/**
 * 顶部 / 分组 ＋ 的入口（用户反馈的本轮主线）：目标工作区**已知**就直接建会话，
 * 不再弹抽屉底部那张「再选一次工作区路径」的表单（早期遗留）。
 * 只有不知道 cwd（还没开会话的空白页）或建会话失败时，才退回表单让人改路径 / 看错误。
 */
export async function newSessionIn(cwd) {
  const target = typeof cwd === "string" ? cwd.trim() : "";
  if (!target) {
    openNewSession(null);
    return;
  }
  if (creatingSession) return;
  $("new-error").hidden = true;
  setCreateBusy(true);
  try {
    const session = await createSessionIn(target);
    setNewSessionOpen(false);
    await openSession(session.id);
  } catch (err) {
    // 失败回退不切草稿（showNewSessionForm）：用户还在原会话里，打了一半的字不能换键
    showNewSessionForm(target);
    const error = $("new-error");
    error.textContent = `新建失败：${err.message}`;
    error.hidden = false;
  } finally {
    setCreateBusy(false);
  }
}

/**
 * 删除当前会话（H2：网页补齐安卓已有的删除能力）。`?delete=1` 连会话文件一起删；
 * 被其它活进程持锁时服务端回 409 session_locked —— 这时不删文件，提示用户先关掉那个进程。
 * 删除后回到空态；列表里还有会话就打开最新一条，避免停在一个已不存在的会话上。
 */
/**
 * 删除会话（H2）：`?delete=1` 连会话文件一起删；被其它活进程持锁时服务端回 409 session_locked ——
 * 这时不删文件，提示用户先关掉那个进程（这条路径对非当前会话同样透出）。
 * @param {string} [target] 目标会话 id，缺省 = 当前会话（顶栏 ⋯ 行为不变）。
 * 删非当前会话：只刷新列表，当前会话视图（消息/流/统计）完全不动。
 * 删当前会话：回到空态，列表里还有会话就打开最新一条。
 */
export async function deleteSession(target = state.sessionId) {
  if (!target) return;
  const id = target;
  const label = state.sessions.find((s) => s.id === id)?.name || (id === state.sessionId ? state.session?.name : null) || id.slice(0, 8);
  if (!window.confirm(`删除会话「${label}」？会话文件会一并删除，不可恢复。`)) return;
  let fileDeleted = true;
  try {
    const res = await api(`/v1/sessions/${encodeURIComponent(id)}?delete=1`, { method: "DELETE", body: {} });
    // `file:false` = 服务端没找到会话文件（只停了 live 会话）：不能说「已删除」，否则用户以为没事，
    // 刷新后它又出现（旧版 3 s 扫描缓存还会让「刚建的会话」走这条假删路径）。
    fileDeleted = res?.file !== false;
    toast(fileDeleted ? "会话已删除" : "会话已停止，但没找到会话文件（列表已刷新，若还在请再删一次）");
  } catch (err) {
    if (err.code === "session_locked") showError("会话被其它进程占用，先关闭它再删除");
    else showError(`删除失败：${err.message}`);
    return;
  }
  // 会话被删 ⇒ 它那份输入缓冲区（草稿文字 + 附件）也删（与安卓 R6 同口径）：
  // 留着只会在 localStorage / 内存里积垃圾，重启 App 也没有那个会话可切回去。
  unstore(draftStorageKey(id));
  dropDraftAttachments(id);
  // 本地先摘掉这一行/这一组（乐观更新）：服务端删除与随后的 `loadSessions()` 之间不再有
  // 「点了删除但行还挂着」的空窗；`sessionTotal` 同减（`加载更早（40/1200）` 不会长期偏 1）。
  pruneSessionRow(id);
  if (id !== state.sessionId) {
    // 删的不是当前会话：只重拉列表（顺带刷新 /v1/workspaces 计数），不动当前视图
    await loadSessions().catch(() => {});
    renderDrawer();
    return;
  }
  await resetSessionView();
}

/**
 * 从抽屉的本地状态里摘掉一条会话（删除后的乐观更新）：`state.sessions` / 计数 / 工作区组头数字。
 *
 * 为什么需要：服务端删文件 → 客户端 `loadSessions()` 之间隔着一次网络往返，旧口径下这段时间
 * 已删的行（和它所在的工作区组）还在 DOM 里，用户能对「空工作区」继续操作；服务端 3 s 扫描缓存
 * 命中时这一步甚至会把死行原样画回来（现在是服务端失效缓存 + 这里的本地摘除双保险）。
 */
function pruneSessionRow(id) {
  const before = state.sessions.length;
  state.sessions = state.sessions.filter((row) => row?.id !== id);
  if (state.sessions.length !== before) state.sessionTotal = Math.max(0, (state.sessionTotal ?? before) - 1);
  renderDrawer();
}

/** 当前会话已不存在（被删）时的视图复位：关流、清消息区，回到最新一条会话或空态。 */
export async function resetSessionView() {
  stopStream();
  stopLease();
  state.sessionId = null;
  state.session = null;
  state.items = [];
  state.byKey.clear();
  state.cardByCallId.clear();
  state.streaming = false;
  state.stats = null;
  state.usage = null;
  store(STORE_KEYS.session, "");
  $("messages").textContent = "";
  $("session-title").textContent = "pi hub";
  $("session-title").title = "";
  setSubText("");
  renderSessionCrumbs();
  setStreamingUi(false);
  await loadSessions().catch(() => {});
  const next = state.sessions[0];
  if (next) await openSession(next.id).catch(() => {});
  else renderDrawer();
}

/**
 * 重命名指定会话（缺省 = 当前会话）。非当前会话只刷新抽屉，不动顶栏标题。
 * 服务端 `POST /v1/sessions/:id/name` 走 `requireLive()`：非 live 会话会 spawn 一个 pi 子进程（秒级 + 占锁）。
 */
export async function renameSession(id = state.sessionId) {
  if (!id) return;
  const row = state.sessions.find((s) => s.id === id) ?? (id === state.sessionId ? state.session : null);
  const name = window.prompt("会话名称", row?.name ?? "");
  if (!name) return;
  try {
    await api(`/v1/sessions/${encodeURIComponent(id)}/name`, { method: "POST", body: { name } });
    if (id === state.sessionId) {
      $("session-title").textContent = name;
      if (state.session) state.session.name = name;
    }
    await loadSessions().catch(() => {});
  } catch (err) {
    showError(`重命名失败：${err.message}`);
  }
}

/**
 * 压缩指定会话上下文（缺省 = 当前会话）。服务端 `POST /v1/sessions/:id/compact` 走 `requireLive()`：
 * 对非当前会话操作会 spawn 一个 pi 子进程（秒级 + 占锁）。
 */
export async function compactSession(id = state.sessionId) {
  if (!id) return;
  try {
    await api(`/v1/sessions/${encodeURIComponent(id)}/compact`, { method: "POST", body: {} });
    toast("已请求压缩");
  } catch (err) {
    showError(`压缩失败：${err.message}`);
  }
}

/** 会话动作：新建表单提交、顶栏直达条、会话行 ⋮ 菜单项、删除会话（由 app.js#wire 调用）。 */
export function bindSessionActions() {
  $("new-session").addEventListener("submit", async (event) => {
    event.preventDefault();
    const cwd = $("new-cwd").value.trim();
    const model = $("new-model").value;
    const error = $("new-error");
    error.hidden = true;
    // 与 ＋ 直达同一份在飞态：表单提交时 ＋ 也灰着，两个入口的观感不再一边有反馈一边静默
    setCreateBusy(true);
    try {
      const session = await createSessionIn(cwd, model);
      setNewSessionOpen(false);
      await openSession(session.id);
    } catch (err) {
      error.textContent = `新建失败：${err.message}`;
      error.hidden = false;
    } finally {
      setCreateBusy(false);
    }
  });
  // 会话行 ⋮ 菜单（W3）：每一项都作用于**该行**会话；顶栏 ⋯ 仍作用于当前会话
  $("btn-session-rename").addEventListener("click", async () => {
    const id = sessionMenuTarget();
    closeAnchoredMenu();
    await renameSession(id);
  });
  $("btn-session-fork").addEventListener("click", async () => {
    const id = sessionMenuTarget();
    closeAnchoredMenu();
    await forkSession({ id, clone: true });
  });
  $("btn-session-export").addEventListener("click", async () => {
    const id = sessionMenuTarget();
    closeAnchoredMenu();
    await exportSession(id);
  });
  $("btn-session-share").addEventListener("click", async () => {
    const id = sessionMenuTarget();
    closeAnchoredMenu();
    await shareSession(id);
  });
  $("btn-session-delete").addEventListener("click", async () => {
    const id = sessionMenuTarget();
    closeAnchoredMenu();
    await deleteSession(id);
  });
  $("btn-session-compact").addEventListener("click", async () => {
    const id = sessionMenuTarget();
    closeAnchoredMenu();
    await compactSession(id);
  });
  // 会话操作直达条（顶栏下方）：**只留本会话级**的键 —— 分叉/回滚是「某一轮」的动作，
  // 在每轮回答末尾（messages.js#TURN_ACTION_DEFS）；导出/分享收在 ⋯ 里（btn-export）。
  $("act-compact").addEventListener("click", async () => {
    await compactSession();
    refreshLiveSettings({ force: true });
  });
  // ⋯ 菜单的「导出 / 分享 HTML」：一条入口承担两个语义（导出 HTML → 支持系统分享就分享、
  // 否则下载），与安卓 H2 同口径；顶栏不再另有「导出」或「分享」两颗重复按钮。
  $("btn-export").addEventListener("click", async () => {
    closeAnchoredMenu();
    await shareSession();
  });
  $("btn-delete-session").addEventListener("click", async () => {
    closeAnchoredMenu();
    await deleteSession();
  });
}
