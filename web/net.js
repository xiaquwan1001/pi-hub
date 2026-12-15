// 网络与连接层：fetch 封装（认证头 / CSRF 重试 / 错误兜底）、SSE 控制器接线、登录与会话票据。

import { $, AUTHED_KEY, HISTORY_PAGE_SIZE, LEASE_INTERVAL_MS, state } from "./state.js";
import { historyPageQuery, liveMessageKey, oldestEntryId } from "./model.js";
import { createStream } from "./stream.js";

// 上行回调（打破 import 环）：这些函数住在更上层的模块里，静态 import 会成环，
// 改由 app.js 在 boot() 之前用 link() 注入；模块内的调用写法与普通函数完全一致。
let applyStats, renderHistoryPreservingLive, saveHistoryCache, handleEvent, applyReplay, showLogin, start;

/** 由 app.js 装配：把上层模块的函数注入本模块（boot() 之前一定调用过）。 */
export function link(deps) {
  ({
  applyStats,
  renderHistoryPreservingLive,
  saveHistoryCache,
  handleEvent,
  applyReplay,
  showLogin,
  start,
} = deps);
}

class ApiError extends Error {
  constructor(status, code, message, hint) {
    super(message || `HTTP ${status}`);
    this.status = status;
    this.code = code;
    // 403 门禁那种「得去电脑上做一步」的提示（本轮：unsupported_native_command 的中文 hint）
    this.hint = hint;
  }
}

async function request(path, { method = "GET", body, raw = false, contentType } = {}) {
  const headers = {};
  const opts = { method, credentials: "same-origin", headers };
  if (body !== undefined && body !== null) {
    if (raw) {
      opts.body = body;
      if (contentType) headers["content-type"] = contentType;
    } else {
      headers["content-type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
  }
  if (method !== "GET" && method !== "HEAD" && state.csrf) headers["x-pi-csrf"] = state.csrf;
  const res = await fetch(path, opts);
  const text = await res.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  if (!res.ok) {
    throw new ApiError(
      res.status,
      payload?.error?.code ?? null,
      payload?.error?.message ?? `HTTP ${res.status}`,
      payload?.error?.hint ?? null,
    );
  }
  return payload;
}

/** CSRF 过期/会话重建时刷新一次再重试（其余错误原样抛）。 */
export async function api(path, options = {}) {
  try {
    return await request(path, options);
  } catch (err) {
    if (err instanceof ApiError && err.code === "csrf") {
      await loadCsrf();
      return await request(path, options);
    }
    throw err;
  }
}

export async function refreshStats() {
  if (!state.sessionId) return;
  try {
    const data = await api(`/v1/sessions/${state.sessionId}/stats`);
    applyStats(data?.stats ?? null);
  } catch {
    // 统计失败不影响聊天
  }
}

// ---------- 流式 ----------

export function setConn(cls, title) {
  const dot = $("conn-dot");
  dot.className = `dot ${cls}`;
  dot.title = title;
}

/** 关掉当前会话的 SSE 控制器（退避/判死定时器都在控制器里，close() 一起清）。 */
export function stopStream() {
  state.stream?.close();
  state.stream = null;
  state.streamUp = false;
}

export function stopLease() {
  clearInterval(state.leaseTimer);
  state.leaseTimer = null;
  state.leaseSessionId = null;
}

/** 断线期间每 30s 打一次 /lease；回 live:false 说明服务端已回收，停止打点。 */
function startLease(id) {
  if (state.leaseTimer && state.leaseSessionId === id) return;
  stopLease();
  state.leaseSessionId = id;
  state.leaseTimer = setInterval(() => {
    // 已重连或已切会话就不再续租
    if (state.sessionId !== id || state.streamUp) return;
    api(`/v1/sessions/${id}/lease`, { method: "POST", body: {} })
      .then((res) => {
        if (res && res.live === false) stopLease();
      })
      .catch(() => {});
  }, LEASE_INTERVAL_MS);
}

/** 首连回放段里与消息内容有关的帧：命中历史项时做前缀合并，未命中时按 live 帧正常落地。 */
const REPLAY_CONTENT_TYPES = new Set([
  "assistant_start",
  "thinking_delta",
  "thinking_end",
  "text_delta",
  "text_end",
  "tool_call",
  "tool_start",
  "tool_progress",
  "tool_end",
  "assistant_message",
]);

/** 首连回放缓冲（`live` 边界到达时一次性消费；切换会话/重建控制器时清空）。 */
let replayFrames = [];

/**
 * 消费一段首连回放帧（`/events` 在 live 边界前发来的历史回放；web/stream.js#onReplay）。
 *
 * 为什么不能像以前那样整段丢弃：正在流式的那条 assistant 还没落盘（pi 只在 message_end 写 jsonl），
 * 恢复只靠回放里的 `thinking_delta`/`text_delta` 续接；丢弃会让刷新后的思考前缀丢到 `*_end` 全文为止。
 * 去重口径：
 * - `user_message`：历史里已有同文本项（按出现次数）就跳过，否则照常落地（历史拉取与连流之间的新消息）；
 * - 命中历史项的 assistant 内容帧：只按 `mergeStreamText` 把重放文本并进历史块（前缀不丢不重）；
 * - 未命中历史项的内容帧 / `queue`：按原顺序走 `handleEvent`（在飞的那条消息就此重建）；
 * - 其它帧（status/settled/turn_end/ready…）：丢弃，live 边界后服务端会补状态快照。
 * @param {Array<any>} frames 回放帧
 */
export function consumeReplayFrames(frames) {
  const list = Array.isArray(frames) ? frames : [];
  if (!list.length) return;
  const historyByKey = new Map();
  for (const item of state.items) if (item.key) historyByKey.set(item.key, item);
  // 已落盘汇报的文本计数：重连回放里若带着**已完成**的 assistant_message（进程重启后 live 计数重置，
  // key 与历史里的 L<turn>:<msg> 不再对得上），按文本认领并跳过，绝不能把历史最后一条汇报再画一遍。
  const historyAssistantTexts = new Map();
  for (const item of state.items) {
    if (item?.role !== "assistant") continue;
    const text = String(item.text ?? "").trim();
    if (text) historyAssistantTexts.set(text, (historyAssistantTexts.get(text) ?? 0) + 1);
  }
  const replayFullText = (events) => {
    for (const ev of events ?? []) {
      if (ev?.type === "assistant_message" && typeof ev.text === "string" && ev.text.trim()) return ev.text.trim();
      if (ev?.type === "text_end" && typeof ev.text === "string" && ev.text.trim()) return ev.text.trim();
    }
    return "";
  };
  const userCounts = new Map();
  for (const item of state.items) {
    if (item?.role !== "user") continue;
    const text = String(item.text ?? "").trim();
    userCounts.set(text, (userCounts.get(text) ?? 0) + 1);
  }
  const grouped = new Map();
  const unmatched = new Map();
  const passthrough = [];
  for (const ev of list) {
    if (!ev || typeof ev !== "object") continue;
    if (ev.type === "user_message") {
      const text = String(ev.text ?? "").trim();
      const left = userCounts.get(text) ?? 0;
      if (left > 0) {
        userCounts.set(text, left - 1);
        continue;
      }
      passthrough.push(ev);
      continue;
    }
    if (ev.type === "queue") {
      passthrough.push(ev);
      continue;
    }
    if (!REPLAY_CONTENT_TYPES.has(ev.type)) continue;
    const key = liveMessageKey(ev.turnIndex, ev.messageIndex);
    const historyItem = key ? historyByKey.get(key) : null;
    if (historyItem) {
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(ev);
      continue;
    }
    // key 对不上历史项：先按消息 key 攒起来，整条消息判完再决定是否透传（避免半条先落地成重复气泡）。
    if (key) {
      if (!unmatched.has(key)) unmatched.set(key, []);
      unmatched.get(key).push(ev);
    } else {
      passthrough.push(ev);
    }
  }
  for (const [key, events] of unmatched) {
    const full = replayFullText(events);
    const left = full ? (historyAssistantTexts.get(full) ?? 0) : 0;
    if (left > 0) {
      historyAssistantTexts.set(full, left - 1);
      continue; // 历史里已有这条已完成汇报 ⇒ 回放是重复帧，丢弃
    }
    for (const ev of events) passthrough.push(ev);
  }
  for (const ev of passthrough) handleEvent(ev);
  for (const [key, events] of grouped) {
    const item = historyByKey.get(key);
    const head = events[0];
    const pending = events.some((e) => e.type === "assistant_start" || e.type === "thinking_delta" || e.type === "text_delta") && !events.some((e) => e.type === "assistant_message");
    if (pending) handleEvent({ type: "assistant_start", turnIndex: head.turnIndex, messageIndex: head.messageIndex });
    applyReplay?.(item, events);
  }
}

/**
 * 开当前会话的 SSE 流。连接语义在 `web/stream.js`：首连 `live` 前的回放交给 `onReplay`
 * （由 `consumeReplayFrames` 去重续接），seq 单调去重、epoch 归零、gap 重拉、判死与退避。
 */
export function connectStream() {
  stopStream();
  replayFrames = [];
  const id = state.sessionId;
  if (!id) return;
  state.stream = createStream({
    url: `/v1/sessions/${id}/events`,
    since: 0,
    epoch: null,
    EventSourceImpl: EventSource,
    handlers: {
      onEvent: (payload) => handleEvent(payload),
      onReplay: (payload) => { replayFrames.push(payload); },
      onLive: () => {
        if (!replayFrames.length) return;
        const frames = replayFrames;
        replayFrames = [];
        consumeReplayFrames(frames);
      },
      onGap: () => toast("连接断档，正在重新加载历史"),
      onReload: () => { reloadAfterGap(id); },
      onState: (phase) => {
        if (phase === "open") {
          state.streamUp = true;
          stopLease();
          setConn("", "已连接");
        } else if (phase === "down") {
          state.streamUp = false;
          setConn("off", "连接断开，正在重连…");
          startLease(id);
        } else {
          setConn("busy", "连接中");
        }
      },
    },
  });
  state.stream.start();
}

/**
 * `gap` 帧之后的收尾：服务端环形缓冲已经滚掉客户端要的那一段（否则会静默丢消息）。
 * 控制器已把游标置为 `live.since`；这里按 openSession 的口径重拉最新一页并重画，
 * 只碰历史数据，不动会话切换与流本身（否则会把正在重连的控制器关掉）。
 */
async function reloadAfterGap(id) {
  if (state.sessionId !== id) return;
  try {
    const hist = await api(historyPageQuery(id, null, HISTORY_PAGE_SIZE));
    if (state.sessionId !== id) return;
    state.historyRaw = hist?.messages ?? [];
    state.historyTotal = Number.isFinite(Number(hist?.total)) ? Number(hist.total) : state.historyRaw.length;
    state.historyNextBefore = hist?.nextBefore ?? oldestEntryId(state.historyRaw);
    state.historyHasMore = state.historyRaw.length < state.historyTotal;
    renderHistoryPreservingLive();
    saveHistoryCache(id, state.historyRaw);
  } catch (err) {
    showError(`历史重载失败：${err.message}`);
  }
}

export async function loadCsrf() {
  try {
    const data = await api("/v1/web/csrf");
    state.csrf = data?.csrf ?? null;
  } catch {
    state.csrf = null;
  }
}

// ---------- 界面切换 ----------

export function toast(message) {
  const box = $("toast");
  box.textContent = message;
  // /help 是多行目录：默认 pill 样式会把换行挤成一行
  const multiline = String(message).includes("\n");
  box.style.whiteSpace = multiline ? "pre-line" : "";
  box.style.borderRadius = multiline ? "14px" : "";
  box.style.textAlign = multiline ? "left" : "";
  box.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => {
    box.hidden = true;
  }, 3200);
}

/**
 * 常驻错误横幅（P1-9）：3.2s toast 一闪就没、错误的 `message` 根本没机会读。
 * 横幅不自动消失（保留手动关闭 ✕），位置在顶栏下方，不遮输入框。
 */
export function showError(message) {
  $("error-banner-text").textContent = message;
  $("error-banner").hidden = false;
}

export function hideError() {
  $("error-banner").hidden = true;
}

/** 记住「上次是已登录」：首帧据此直接给 App 骨架，不用先闪一下登录页。 */
export function markAuthed(on) {
  try {
    if (on) sessionStorage.setItem(AUTHED_KEY, "1");
    else sessionStorage.removeItem(AUTHED_KEY);
  } catch {
    // 隐私模式下 sessionStorage 不可写：退化成每次先闪登录页，不是错误
  }
}

export function wasAuthed() {
  try {
    return sessionStorage.getItem(AUTHED_KEY) === "1";
  } catch {
    return false;
  }
}

/** 一次性码形如 XXXX-XXXX（Crockford base32），也接受不带连字符。 */
function isOneTimeCode(value) {
  return /^[0-9A-HJKMNP-TV-Z]{4}-?[0-9A-HJKMNP-TV-Z]{4}$/i.test(value.replace(/\s+/g, ""));
}

export async function redeemCode(code) {
  const body = { code: code.replace(/\s+/g, "") };
  const totp = $("login-totp")?.value.trim();
  if (totp) body.totp = totp;
  await api("/v1/web/otp/redeem", { method: "POST", body });
}

export async function login(event) {
  event.preventDefault();
  const token = $("login-token").value.trim();
  if (!token) return;
  const button = $("login-submit");
  button.disabled = true;
  try {
    if (isOneTimeCode(token)) {
      await redeemCode(token);
    } else {
      const body = { token };
      const totp = $("login-totp")?.value.trim();
      if (totp) body.totp = totp;
      await api("/v1/web/login", { method: "POST", body });
    }
    $("login-token").value = "";
    $("login-totp") && ($("login-totp").value = "");
    $("login-totp-wrap") && ($("login-totp-wrap").hidden = true);
    $("login-error").hidden = true;
    await start();
  } catch (err) {
    if (err.status === 429) showLogin("尝试太频繁，等一分钟再试");
    else if (err.code === "bad_totp") {
      $("login-totp-wrap").hidden = false;
      $("login-totp").focus();
      showLogin("需要验证器 6 位码（TOTP）");
      return;
    } else if (err.status === 410) showLogin("一次性码已过期或已用过，请在主机上重新生成");
    else if (err.status === 401) showLogin("令牌错误");
    else showLogin(`登录失败：${err.message}`);
  } finally {
    button.disabled = false;
  }
}

/** #error-banner 的关闭键（常驻错误横幅）（由 app.js#wire 调用）。 */
export function bindNet() {
  $("error-banner-close").addEventListener("click", hideError);
}
