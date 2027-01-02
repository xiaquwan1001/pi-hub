// 网络与连接层：fetch 封装（认证头 / CSRF 重试 / 错误兜底）、SSE 控制器接线、登录与会话票据。

import { $, AUTHED_KEY, HISTORY_PAGE_SIZE, LEASE_INTERVAL_MS, state } from "./state.js";
import { historyPageQuery, liveMessageKey, oldestEntryId } from "./model.js";
import { historyTsFloor } from "./model-view.js";
import { createStream } from "./stream.js";
import { endpointPath } from "./protocol-path.js";
import { PROTOCOL_VERSION } from "./protocol.generated.js";
import {
  DEFAULT_RETRY_AFTER_MS,
  capabilitiesOf,
  errorEnvelopeOf,
  globalStreamCapabilityAllows,
  negotiateProtocol,
  parseRetryAfterHeaderMs,
  planGlobalLiveSync,
  planRetry,
  retryAfterSeconds,
  sessionsDigestOf,
} from "./protocol-client.js";
import { t } from "./i18n.js";
import { serverStatusView } from "./model-status-view.js";
import { shellSecretRead, shellSecretWrite } from "./platform-shell.js";
import { isPairingCode, readDeviceMeta } from "./pairing-client.js";

// 上行回调（打破 import 环）：这些函数住在更上层的模块里，静态 import 会成环，
// 改由 app.js 在 boot() 之前用 link() 注入；模块内的调用写法与普通函数完全一致。
let applyStats, renderHistoryPreservingLive, saveHistoryCache, handleEvent, applyReplay, showLogin, start, reloadSessions, pairLogin, clearUiRequests;

/** 由 app.js 装配：把上层模块的函数注入本模块（boot() 之前一定调用过）。 */
export function link(deps) {
  ({
  applyStats,
  renderHistoryPreservingLive,
  saveHistoryCache,
  clearUiRequests,
  handleEvent,
  applyReplay,
  showLogin,
  start,
  reloadSessions,
  pairLogin,
} = deps);
}

/** 响应头取值：兼容真 Headers 与测试里 Map/对象形态的假响应。 */
function headerOf(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") return headers.get(name) ?? headers.get(name.toLowerCase()) ?? null;
  if (typeof headers === "object") {
    const lower = name.toLowerCase();
    for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === lower) return value;
  }
  return null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class ApiError extends Error {
  constructor(status, code, message, hint, data, { retryable = null, retryAfterMs = null } = {}) {
    super(message || `HTTP ${status}`);
    this.status = status;
    this.code = code;
    // 403 门禁那种「得去电脑上做一步」的提示（本轮：unsupported_native_command 的中文 hint）
    this.hint = hint;
    // queue-reorder-r1 Stage 2：error.data（409 queue_conflict 的 current 快照）；缺省 null。
    this.data = data ?? null;
    // client-audit 04 E8：通用错误封装 retryable/retryAfterMs（body 优先，Retry-After 头兜底）。
    this.retryable = typeof retryable === "boolean" ? retryable : null;
    this.retryAfterMs = retryAfterMs;
  }
}

async function requestOnce(path, { method = "GET", body, raw = false, contentType, signal, sensitive = false } = {}) {
  const headers = {};
  const opts = { method, credentials: "same-origin", headers };
  if (signal) opts.signal = signal;
  if (sensitive) opts.redirect = "error";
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
    const meta = errorEnvelopeOf(payload);
    const retryAfterMs = meta.retryAfterMs ?? parseRetryAfterHeaderMs(headerOf(res.headers, "retry-after"));
    throw new ApiError(
      res.status,
      meta.code,
      meta.message ?? `HTTP ${res.status}`,
      meta.hint,
      payload?.error?.data ?? null,
      { retryable: meta.retryable, retryAfterMs },
    );
  }
  return payload;
}

/** 429 统一提示：按 contract retryAfterMs/Retry-After 给等待秒数（调用方失败兜底显示 err.message）。 */
function finalizeApiError(err) {
  if (err instanceof ApiError && err.status === 429) {
    const seconds = retryAfterSeconds(err.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS);
    err.message = t("net.rateLimitedWait", { seconds });
  }
  return err;
}

/**
 * 一次请求（含 E8 安全方法重试）：GET/HEAD 遇到 retryable（或 429/5xx）按 retryAfterMs/Retry-After
 * 等待后重试一次；POST/PUT 等非幂等写绝不重试（prompt 等防重复投递）。
 */
async function request(path, options = {}) {
  const method = String(options.method || "GET").toUpperCase();
  let attempt = 0;
  while (true) {
    try {
      return await requestOnce(path, options);
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      const plan = planRetry({
        method,
        status: err.status,
        retryable: err.retryable,
        retryAfterMs: err.retryAfterMs,
        attempt,
      });
      if (!plan.retry || options.noRetry === true) throw finalizeApiError(err);
      attempt += 1;
      if (plan.delayMs > 0) await sleep(plan.delayMs);
    }
  }
}

/** CSRF 过期/会话重建时刷新一次再重试（其余错误原样抛）。 */
export async function api(path, options = {}) {
  try {
    return await request(path, options);
  } catch (err) {
    if (!options.sensitive && err instanceof ApiError && err.code === "csrf") {
      await loadCsrf();
      return await request(path, options);
    }
    throw err;
  }
}

/**
 * 启动/连接时的协议协商（E7）：读 `/v1/health` 的 `protocolVersion` 与 `capabilities`，
 * 落 `state.capabilities`/`state.protocolStatus`，版本不匹配给可见但非阻断的 toast 提示。
 * `api()` 自己处理 429/5xx 重试；健康检查失败不阻断启动。
 */
export async function checkProtocolNegotiation() {
  try {
    const health = await api(endpointPath("health"));
    const caps = capabilitiesOf(health);
    state.health = health;
    state.capabilities = caps.list;
    state.capabilitiesKnown = caps.supported;
    const negotiation = negotiateProtocol(health, { appVersion: PROTOCOL_VERSION });
    state.protocolStatus = negotiation.status;
    state.serverProtocolVersion = negotiation.serverVersion;
    if (negotiation.compatible) {
      state.protocolNotice = null;
      return negotiation;
    }
    const key = negotiation.status === "newer" ? "net.protocolNewer" : "net.protocolOlder";
    const notice = t(key, { server: negotiation.serverVersion, app: negotiation.appVersion });
    state.protocolNotice = notice;
    toast(notice, 8000);
    return negotiation;
  } catch {
    return null;
  }
}

// 换叶不换会话 id：旧请求即使最后返回也不能盖过新的活动分支。
export async function refreshStats({ clear = false } = {}) {
  const id = state.sessionId;
  const request = ++state.statsRequest;
  if (clear) applyStats(null);
  if (!id) return;
  try {
    const data = await api(endpointPath("session-stats", { id }));
    if (request === state.statsRequest && id === state.sessionId) applyStats(data?.stats ?? null);
  } catch {
    // 统计失败不影响聊天
  }
}

// ---------- 流式 ----------

/** B-22 连接详情「最后错误」：showError 记下的最近一条错误横幅文案（不额外发请求）。 */
let lastConnError = "";
let connClass = "dot off";
let connTitle = "";

/** B-22：连接状态详情视图（状态色由连接状态推导；web 令牌走 HttpOnly Cookie，不暴露明文）。 */
export function connStatusView() {
  const checking = /\bbusy\b/.test(connClass);
  return serverStatusView({
    serverOk: !checking && !/\boff\b/.test(connClass),
    checking,
    error: lastConnError || null,
    token: "",
    baseUrl: typeof location !== "undefined" ? location.origin : "",
  });
}

export function setConn(cls, title) {
  connClass = `dot ${cls}`;
  connTitle = String(title ?? "");
  const dot = $("conn-dot");
  if (dot) {
    dot.className = connClass;
    dot.title = connTitle;
  }
  // T14：薄壳抽屉顶栏的状态点跟随同一连接状态（无该元素/浏览器直连时 display:none，无副作用）。
  const drawerDot = $("drawer-conn-dot");
  if (drawerDot) drawerDot.className = connClass;
  syncConnPanel();
}

/** 把连接状态同步进设置面板（原左上角独立状态点 / 弹层已并入设置面板）。 */
export function syncConnPanel() {
  if (typeof document === "undefined" || typeof document.getElementById !== "function") return;
  const status = $("settings-conn-status");
  if (status) status.textContent = connTitle || t("topbar.disconnected");
  const panel = $("conn-detail");
  if (panel && typeof panel.append === "function" && typeof document.createElement === "function") {
    renderConnDetail(panel, connStatusView(), connTitle || t("topbar.disconnected"));
  }
}

/** B-22：把连接状态详情写进 #conn-detail（textContent 逐行，不拼 HTML）。 */
export function renderConnDetail(panel, view, statusLabel = "") {
  panel.textContent = "";
  const meta = readDeviceMeta();
  const paired = meta?.deviceId ? (meta.deviceName ? `${meta.deviceName} (${meta.deviceId})` : meta.deviceId) : t("net.detailUnpaired");
  const lines = [
    t("net.detailStatus", { status: statusLabel || view.status }),
    t("settings.originCurrent", { origin: view.baseUrl }),
    view.token ? t("net.detailToken", { token: view.token }) : t("net.detailTokenNone"),
    t("net.detailPairing", { device: paired }),
    view.error ? t("net.detailError", { error: view.error }) : t("net.detailNoError"),
  ];
  for (const text of lines) {
    const row = document.createElement("div");
    row.className = "live-menu-empty";
    row.textContent = text;
    panel.append(row);
  }
}

/** 关掉当前会话的 SSE 控制器（退避/判死定时器都在控制器里，close() 一起清）。 */
export function stopStream() {
  clearUiRequests?.();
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
    api(endpointPath("session-lease", { id }), { method: "POST", body: {} })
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
 * - `user_message`：优先按 entryId，缺 id 时按已确认的服务端文本计数；已覆盖就跳过，否则照常落地（历史拉取与连流之间的新消息）；
 * - 命中历史项的 assistant 内容帧：只按 `mergeStreamText` 把重放文本并进历史块（前缀不丢不重）；
 * - 未命中历史项的内容帧 / `queue`：按原顺序走 `handleEvent`（在飞的那条消息就此重建）；
 * - 其它帧（status/settled/turn_end/ready…）：丢弃，live 边界后服务端会补状态快照。
 * - **被回滚掉的旧分支**（dispatch-r12 U6）：回放里时间早于「回放水位」（`state.replayFloorMs` 与当前
 *   历史 `ts` 最大值的较大者）的未匹配帧一律丢 —— 它们是 `/tree` 换叶前的旧分支（不在活动路径上，
 *   去重命不中），照常落地会让旧内容在回滚后重新出现在底部。水位之后的（在飞/未落盘的最新一条）与
 *   不带 ts 的帧照旧原样落地，正常回放语义不变。
 * @param {Array<any>} frames 回放帧
 */
export function consumeReplayFrames(frames) {
  const list = Array.isArray(frames) ? frames : [];
  if (!list.length) return;
  /** 回放水位（ms）：历史已覆盖到的服务端时间；0 = 不知道（不按时间过滤）。 */
  const floor = Math.max(Number(state.replayFloorMs) || 0, historyTsFloor(state.items.filter((it) => !it?.pending)));
  const tsMsOf = (value) => {
    if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
    if (typeof value === "string" && value) return Date.parse(value);
    return NaN;
  };
  /** 早于水位的服务端时间戳 = 已被回滚掉的旧分支（水位 0 / 没有 ts 时不判，保持旧行为）。 */
  const staleByFloor = (ts) => {
    if (!(floor > 0)) return false;
    const ms = tsMsOf(ts);
    return Number.isFinite(ms) && ms < floor;
  };
  const historyByKey = new Map();
  for (const item of state.items) if (item.key) historyByKey.set(item.key, item);
  // 已完成消息的签名计数：重连回放里若带着**已完成**的 assistant_message（进程重启后 live 计数重置，
  // key 与历史里的 L<turn>:<msg> 对不上；或旧服务端 turnIndex 口径漂移），按内容签名认领并跳过，
  // 绝不能把历史已有的消息再画一遍（尤其只有思考/工具、没有正文的消息：按 text 认领会漏，
  // 结果就是历史末尾凭空多出一段「过程」组——用户 2026-12-16 截图：汇报之后又出现过程组）。
  const historyAssistantTexts = new Map();
  const historyAssistantSigs = new Map();
  const sigOf = ({ text = "", thinking = "", toolIds = [] } = {}) =>
    `${String(text)}\u0000${String(thinking)}\u0000${[...toolIds].map(String).sort().join(",")}`;
  for (const item of state.items) {
    if (item?.role !== "assistant") continue;
    const text = String(item.text ?? "").trim();
    if (text) historyAssistantTexts.set(text, (historyAssistantTexts.get(text) ?? 0) + 1);
    const blocks = Array.isArray(item.blocks) ? item.blocks : [];
    const sig = sigOf({
      text: blocks.filter((b) => b?.kind === "text").map((b) => String(b.text ?? "")).join("\n").trim(),
      thinking: blocks.filter((b) => b?.kind === "thinking").map((b) => String(b.text ?? "")).join("\n"),
      toolIds: blocks.filter((b) => b?.kind === "toolCall").map((b) => b.tool?.id ?? "").filter(Boolean),
    });
    historyAssistantSigs.set(sig, (historyAssistantSigs.get(sig) ?? 0) + 1);
  }
  const replayFullText = (events) => {
    for (const ev of events ?? []) {
      if (ev?.type === "assistant_message" && typeof ev.text === "string" && ev.text.trim()) return ev.text.trim();
      if (ev?.type === "text_end" && typeof ev.text === "string" && ev.text.trim()) return ev.text.trim();
    }
    return "";
  };
  /** 回放里一条**已完成**消息（有 assistant_message）的签名；在飞消息（无 assistant_message）返回 null。 */
  const replaySigOf = (events) => {
    let completed = false;
    let text = "";
    let thinking = "";
    const toolIds = [];
    for (const ev of events ?? []) {
      if (!ev) continue;
      if (ev.type === "assistant_message") {
        completed = true;
        if (typeof ev.text === "string") text = ev.text;
        if (typeof ev.thinking === "string") thinking = ev.thinking;
      }
      if ((ev.type === "tool_start" || ev.type === "tool_call") && ev.id && !toolIds.includes(ev.id)) toolIds.push(String(ev.id));
    }
    return completed ? sigOf({ text: text.trim(), thinking, toolIds }) : null;
  };
  // 先保留回放中有确定身份的记录。仅一侧缺 id 时才允许按正文抵扣，且一条只能抵扣一次。
  // pending 的时间来自手机本地，不能推高服务端水位；它要由 handleEvent 认领，不能在此吞掉。
  const replayIds = new Set(list.filter((ev) => ev?.type === "user_message" && ev.entryId).map((ev) => ev.entryId));
  const knownUsers = new Set();
  const anonymous = new Map();
  const identified = new Map();
  for (const item of state.items) {
    if (item?.role !== "user" || item.messageType === "custom_message" || item.pending) continue;
    if (item.entryId) knownUsers.add(item.entryId);
    if (item.entryId && replayIds.has(item.entryId)) continue;
    const text = String(item.echoText ?? item.text ?? "").trim();
    const counts = item.entryId ? identified : anonymous;
    counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  const grouped = new Map();
  const unmatched = new Map();
  const passthrough = [];
  for (const ev of list) {
    if (!ev || typeof ev !== "object") continue;
    if (ev.type === "user_message") {
      if (ev.source === "custom_message") {
        const id = typeof ev.entryId === "string" ? ev.entryId : "";
        if (!id) continue;
        if (state.items.some((it) => it?.role === "user" && it.entryId === id && it.messageType === "custom_message")) continue;
        if (staleByFloor(ev.ts)) continue;
        passthrough.push(ev);
        continue;
      }
      if (ev.entryId && knownUsers.has(ev.entryId)) continue;
      const text = String(ev.text ?? "").trim();
      const counts = !ev.entryId && identified.get(text) ? identified : anonymous;
      const left = counts.get(text) ?? 0;
      if (left > 0) {
        counts.set(text, left - 1);
        if (ev.entryId) knownUsers.add(ev.entryId);
        continue;
      }
      // 活动路径历史里没有这句、且时间早于水位 ⇒ 被回滚掉的旧分支回放，丢弃
      if (staleByFloor(ev.ts)) continue;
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
    // 被回滚掉的旧分支：整组事件的时间（assistant_start / *_end / assistant_message 的 ts）都早于水位
    const groupTs = events.map((e) => e?.ts).find((ts) => Number.isFinite(tsMsOf(ts)));
    if (groupTs !== undefined && staleByFloor(groupTs)) continue;
    const sig = replaySigOf(events);
    const sigLeft = sig !== null ? (historyAssistantSigs.get(sig) ?? 0) : 0;
    if (sigLeft > 0) {
      historyAssistantSigs.set(sig, sigLeft - 1);
      continue; // 历史里已有这条已完成消息（含只有思考/工具的那批）⇒ 回放是重复帧，丢弃
    }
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

/** 全局事件流（`GET /v1/events`）只推的四类帧（契约 `global-events`）；其余帧（heartbeat/live 等）忽略。 */
const GLOBAL_FRAME_TYPES = new Set(["live_sessions", "session_live", "session_added", "session_deleted"]);
/** 同一全局帧可能同时从当前会话流与全局流到达：按内容签名在短窗内去重（应用层本身也幂等）。 */
const GLOBAL_FRAME_DEDUP_MS = 1500;
const recentGlobalFrames = new Map();

/**
 * 会话流/全局流共用的帧分发：非全局帧直通 `handleEvent`；四类全局帧先去重再落地。
 * `globalOnly` 用于全局流（它只该消费四类全局帧，会话内容帧不串台）。
 */
function dispatchStreamFrame(payload, { globalOnly = false } = {}) {
  if (!payload || typeof payload !== "object") return;
  const isGlobal = GLOBAL_FRAME_TYPES.has(payload.type);
  if (globalOnly && !isGlobal) return;
  if (!isGlobal) {
    handleEvent(payload);
    return;
  }
  const sig = `${payload.type}\u0000${JSON.stringify(payload)}`;
  const now = Date.now();
  const seen = recentGlobalFrames.get(sig);
  if (seen !== undefined && now - seen < GLOBAL_FRAME_DEDUP_MS) return;
  recentGlobalFrames.set(sig, now);
  for (const [key, at] of recentGlobalFrames) {
    if (now - at >= GLOBAL_FRAME_DEDUP_MS) recentGlobalFrames.delete(key);
  }
  handleEvent(payload);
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
    url: endpointPath("session-events", { id }),
    since: 0,
    epoch: null,
    EventSourceImpl: EventSource,
    handlers: {
      onEvent: (payload) => dispatchStreamFrame(payload),
      onReplay: (payload) => { replayFrames.push(payload); },
      onLive: () => {
        if (!replayFrames.length) return;
        const frames = replayFrames;
        replayFrames = [];
        consumeReplayFrames(frames);
      },
      onGap: () => toast(t("net.gapReloading")),
      onReload: () => { reloadAfterGap(id); },
      onState: (phase) => {
        if (phase === "open") {
          state.streamUp = true;
          stopLease();
          setConn("", t("net.connected"));
        } else if (phase === "down") {
          state.streamUp = false;
          setConn("off", t("net.disconnected"));
          startLease(id);
        } else {
          setConn("busy", t("net.connecting"));
        }
      },
    },
  });
  state.stream.start();
}

/**
 * 开全局事件流（`GET /v1/events`，契约 id `global-events`）：不依附任何会话、无当前会话/只读会话也保持。
 * 服务端先发 `live` 边界 + `live_sessions` 快照，之后只推全局帧（无 `since`/`id:`/seq/replay）；
 * 复用 `stream.js` 的解析/判死/退避/重连，重连时服务端重发快照（应用幂等即收敛）。
 * E7 能力门（`health.capabilities`）：服务端已声明 capabilities 且不含 `global-sse` ⇒ 不连全局流，
 * 由既有 10s 快照轮询兜底并给一次非阻断提示；含该能力或未知（旧服务端/health 失败）⇒ 照旧连。
 */
let globalStreamCapabilityNoticeShown = false;
export function connectGlobalStream() {
  if (state.globalStream) return state.globalStream;
  if (!globalStreamCapabilityAllows(state.health)) {
    state.globalStreamUnsupported = true;
    if (!globalStreamCapabilityNoticeShown) {
      globalStreamCapabilityNoticeShown = true;
      toast(t("net.globalStreamUnsupported"), 6000);
    }
    return null;
  }
  let boundaryCount = 0;
  state.globalStream = createStream({
    url: endpointPath("global-events"),
    since: 0,
    epoch: null,
    sinceQuery: false,
    EventSourceImpl: EventSource,
    handlers: {
      onEvent: (payload) => dispatchStreamFrame(payload, { globalOnly: true }),
      // E4：全局流无 replay/seq，live 边界帧带 sessionsDigest；摘要变化或重连后重拉会话列表
      // （外部 TUI 新建的会话不在推送集合里，靠这条自动补上，不用再等用户点刷新）。
      onLive: (info) => {
        const digest = sessionsDigestOf(info?.payload);
        const plan = planGlobalLiveSync({
          previousDigest: state.globalSessionsDigest,
          nextDigest: digest,
          reconnect: boundaryCount > 0,
        });
        boundaryCount += 1;
        state.globalSessionsDigest = plan.nextDigest;
        if (plan.reload) Promise.resolve(reloadSessions?.()).catch(() => {});
      },
      onGap: () => {},
      onReload: () => {},
      onState: (phase) => {
        if (phase === "open") {
          state.globalStreamUp = true;
          // 全局流建立即服务端可达：连接状态点（抽屉顶栏/顶栏）恢复绿点（旧原生 serverOk 口径）。
          setConn("", t("net.connected"));
        } else if (phase === "down") {
          state.globalStreamUp = false;
          if (!state.streamUp) setConn("off", t("net.disconnected"));
        }
      },
      onError: () => { state.globalStreamUp = false; },
    },
  });
  state.globalStream.start();
  return state.globalStream;
}

/** 关掉全局事件流（退出登录）：清控制器里的定时器/判死/重连并复位可用标记。 */
export function stopGlobalStream() {
  state.globalStream?.close();
  state.globalStream = null;
  state.globalStreamUp = false;
  state.globalSessionsDigest = null;
  state.globalStreamUnsupported = false;
  globalStreamCapabilityNoticeShown = false;
}

/**
 * `gap` 帧之后的收尾：服务端环形缓冲已经滚掉客户端要的那一段（否则会静默丢消息）。
 * 控制器已把游标置为 `live.since`；这里按 openSession 的口径重拉最新一页并重画，
 * 只碰历史数据，不动会话切换与流本身（否则会把正在重连的控制器关掉）。
 */
export async function reloadAfterGap(id) {
  if (state.sessionId !== id) return;
  try {
    const hist = await api(historyPageQuery(id, null, HISTORY_PAGE_SIZE));
    if (state.sessionId !== id) return;
    state.historyRaw = hist?.messages ?? [];
    state.historyTotal = Number.isFinite(Number(hist?.total)) ? Number(hist.total) : state.historyRaw.length;
    state.historyNextBefore = hist?.nextBefore ?? oldestEntryId(state.historyRaw);
    state.historyHasMore = state.historyRaw.length < state.historyTotal;
    // 断档重载后水位跟着新历史走（不比之前低：已被回滚掉的旧分支时间仍在水位之前）
    state.replayFloorMs = Math.max(Number(state.replayFloorMs) || 0, historyTsFloor(state.historyRaw));
    renderHistoryPreservingLive();
    saveHistoryCache(id, state.historyRaw);
    refreshStats({ clear: true });
  } catch (err) {
    showError(t("net.historyReloadFailed", { message: err.message }));
  }
}

export async function loadCsrf() {
  try {
    const data = await api(endpointPath("web-csrf"));
    state.csrf = data?.csrf ?? null;
  } catch {
    state.csrf = null;
  }
}

// ---------- 界面切换 ----------

export function toast(message, durationMs = 3200) {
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
  }, Number.isFinite(Number(durationMs)) ? Number(durationMs) : 3200);
}

/**
 * 常驻错误横幅（P1-9）：3.2s toast 一闪就没、错误的 `message` 根本没机会读。
 * 横幅不自动消失（保留手动关闭 ✕），位置在顶栏下方，不遮输入框。
 */
export function showError(message) {
  lastConnError = String(message ?? "");
  $("error-banner-text").textContent = message;
  $("error-banner").hidden = false;
  syncConnPanel();
}

export function hideError() {
  $("error-banner").hidden = true;
}

/**
 * 登录态标记的 Keystore 键（T7/L3-1）：`pihub.<host>.authed`。web 的真实凭据是服务端 HttpOnly Cookie
 * （JS 拿不到、也不该落盘），所以走 Keystore 的只有这枚「上次已登录」标记；按 host 隔离避免多主机串号。
 */
function authedSecretKey() {
  const host = typeof location !== "undefined" && location.host ? location.host : "local";
  return `pihub.${host}.authed`;
}

/**
 * 记住「上次是已登录」：首帧据此直接给 App 骨架，不用先闪一下登录页。
 * 薄壳里走 Keystore（`PiHubNative.secretWrite`，空串=删键）；无桥/写失败回退原来的 sessionStorage。
 */
export function markAuthed(on) {
  if (shellSecretWrite(authedSecretKey(), on ? "1" : "")) return;
  try {
    if (on) sessionStorage.setItem(AUTHED_KEY, "1");
    else sessionStorage.removeItem(AUTHED_KEY);
  } catch {
    // 隐私模式下 sessionStorage 不可写：退化成每次先闪登录页，不是错误
  }
}

export function wasAuthed() {
  // 薄壳里读 Keystore（null = 没有桥）；无桥保持原 sessionStorage 口径。
  const stored = shellSecretRead(authedSecretKey());
  if (stored !== null) return stored === "1";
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
  await api(endpointPath("web-otp-redeem"), { method: "POST", body });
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
    } else if (isPairingCode(token)) {
      await pairLogin(token);
    } else {
      const body = { token };
      const totp = $("login-totp")?.value.trim();
      if (totp) body.totp = totp;
      await api(endpointPath("web-login"), { method: "POST", body });
    }
    $("login-token").value = "";
    $("login-totp") && ($("login-totp").value = "");
    $("login-totp-wrap") && ($("login-totp-wrap").hidden = true);
    $("login-error").hidden = true;
    await start();
  } catch (err) {
    if (err.status === 429) showLogin(t("net.tooManyAttempts"));
    else if (err.loginKey) showLogin(t(err.loginKey, { message: err.message }));
    else if (["invalid_code", "code_used", "code_expired", "code_locked", "pair_bridge_write_failed", "device_login_failed"].includes(err.code)) showLogin(t("login.pairFailed", { message: err.message }));
    else if (err.code === "bad_totp") {
      $("login-totp-wrap").hidden = false;
      $("login-totp").focus();
      showLogin(t("error.bad_totp"));
      return;
    } else if (err.status === 410) showLogin(t("app.oneTimeCodeExpired"));
    else if (err.status === 401) showLogin(t("net.badToken"));
    else showLogin(t("net.loginFailed", { message: err.message }));
  } finally {
    button.disabled = false;
  }
}

/** #error-banner 的关闭键（常驻错误横幅）（由 app.js#wire 调用）。 */
export function bindNet() {
  $("error-banner-close").addEventListener("click", hideError);
}
