// pi hub 网页端的 SSE 连接控制器（连接层，契约见 PLAN decouple-r2 §1 C-CONN）。
//
// 为什么独立成模块：连接层的坑（首连回放丢弃、seq 去重、epoch 归零、gap 断档、静默判死、
// 指数退避）全在时序里，用真浏览器复现一次代价太高。这里只做「帧 → 游标 + 回调」的纯映射，
// **不碰 DOM**；EventSource 与定时器由调用方注入，test/web-stream.mjs 用假实现钉行为。
//
// 游标语义（与协议文档一致）：
//   - `since` = 已应用的最大 seq；data `live` 帧是权威边界，回放段（live 之前）只推进游标不交付；
//   - `epoch` 变 = 服务端换了 seq 命名空间（hub 重启 / 会话对象重建）⇒ 游标归零；
//   - `gap` 帧 = 环形缓冲已滚掉一段 ⇒ 记录 pendingGap + 游标归零，随后的 `live` 把游标置为
//     `live.since` 并回调一次 `onReload()`（历史全量重拉由调用方负责）。
"use strict";

// 连接常量不手写：从契约生成物取（契约唯一真源 `protocol/endpoints.json`，
// `scripts/gen-protocol.mjs` 把它落成 `protocol.generated.js`，三端同一份数字）。
import { CONNECTION } from "./protocol.generated.js";
import { t } from "./i18n.js";

/** 连续这么久没有任何帧 → 判链路半开，主动断开重连（与安卓同值）。 */
export const FRAME_SILENCE_MS = CONNECTION.silenceMs;
/** 判死检查间隔。契约 `connection.stream` 没有对应字段（它是客户端探活策略，不是协议语义），保留字面量。 */
export const FRAME_CHECK_MS = 15_000;
/** 退避基数：第 n 次失败等 base × 2^(n-1)。 */
export const RECONNECT_BASE_MS = CONNECTION.reconnect.baseMs;
/** 退避上限（base × 2^n 封顶）。 */
export const RECONNECT_MAX_MS = CONNECTION.reconnect.maxMs;

/**
 * 创建一个 SSE 连接控制器。
 *
 * @param {object} options
 * @param {string} options.url 事件流端点（不含查询串；`since` 由控制器拼上去）
 * @param {number} [options.since] 初始游标（= 已应用的最大 seq；0 = 从边界帧开始）
 * @param {string|null} [options.epoch] 本地记住的 seq 命名空间（上次 `live` 的 epoch）
 * @param {boolean} [options.sinceQuery] 是否在 URL 后拼 `?since=<cursor>`（默认 true；全局 `/v1/events`
 *   无 since/seq，传 false 保持端点原样）
 * @param {Function} options.EventSourceImpl EventSource 构造器（浏览器传 `EventSource`）
 * @param {Function} [options.setTimeoutImpl] 定时器（注入为了离线测试）
 * @param {Function} [options.clearTimeoutImpl]
 * @param {object} [options.handlers]
 * @param {(payload: object, seq: number|null) => void} [options.handlers.onEvent] 实时段交付
 * @param {(payload: object, seq: number|null) => void} [options.handlers.onReplay] 首连回放段交付（`live` 之前）
 * @param {(info: {since: number, epoch: string|null, payload: object}) => void} [options.handlers.onLive] 边界帧（payload = 原始 live 帧，含全局流 sessionsDigest）
 * @param {(gap: {oldestSeq: number|null, latestSeq: number|null, since: number|null}) => void} [options.handlers.onGap]
 * @param {() => void} [options.handlers.onReload] gap 之后：调用方全量重拉历史
 * @param {(state: "open"|"down"|"connecting") => void} [options.handlers.onState] 链路状态
 * @param {(err: unknown) => void} [options.handlers.onError] 一次失败（`onerror` 事件）
 * @returns {{start: () => void, close: () => void, cursor: () => number}}
 */
export function createStream({
  url,
  since = 0,
  epoch = null,
  sinceQuery = true,
  EventSourceImpl,
  setTimeoutImpl = (fn, ms) => setTimeout(fn, ms),
  clearTimeoutImpl = (id) => clearTimeout(id),
  handlers = {},
} = {}) {
  if (typeof EventSourceImpl !== "function") throw new Error(t("dev.streamNeedsEventSource"));
  const {
    onEvent = () => {},
    onReplay = () => {},
    onLive = () => {},
    onGap = () => {},
    onReload = () => {},
    onState = () => {},
    onError = () => {},
  } = handlers;

  /** 已应用的最大 seq（重连时作 `since`）。 */
  let cursor = Number.isFinite(since) && since > 0 ? since : 0;
  /** 最近一次 `live` 帧的 epoch。 */
  let liveEpoch = epoch ?? null;
  /** 首连（since=0）时 `live` 之前的帧都是 /history 画过的历史：只推进游标。 */
  let awaitLive = cursor === 0;
  /** 本控制器是否已经见过一次 `live` 边界（跨重连保持）：没见过之前，任何重连拿到的 pre-live 帧仍是回放段。 */
  let boundarySeen = false;
  /** 初始游标是否就是 0（首连语义）；创建时显式传 since>0 的调用方不走「回放段缓冲」语义。 */
  const initialSinceZero = cursor === 0;
  /** gap 帧记录：等 `live` 到达后再置游标 + 重拉历史（gap 帧本身不带边界）。 */
  let pendingGap = null;
  /** 连续失败次数（收到 `live` 归零）。 */
  let fails = 0;
  let source = null;
  let watchdogTimer = null;
  let reconnectTimer = null;
  /** 最近一帧（data 帧）到达时间：判死用。 */
  let lastFrameAt = 0;
  let closed = false;

  function clearWatchdog() {
    if (watchdogTimer !== null) clearTimeoutImpl(watchdogTimer);
    watchdogTimer = null;
  }

  function clearReconnect() {
    if (reconnectTimer !== null) clearTimeoutImpl(reconnectTimer);
    reconnectTimer = null;
  }

  // 每 FRAME_CHECK_MS 用 lastFrameAt 判一次半开链路；自己排下一次，不依赖 interval。
  function scheduleWatchdog() {
    clearWatchdog();
    watchdogTimer = setTimeoutImpl(() => {
      watchdogTimer = null;
      if (closed || !source) return;
      if (Date.now() - lastFrameAt > FRAME_SILENCE_MS) {
        down();
        return;
      }
      scheduleWatchdog();
    }, FRAME_CHECK_MS);
  }

  /** 边界帧：epoch 变 ⇒ 游标归零；`live.since` 是服务端最新 seq；有 pendingGap ⇒ 重拉一次历史。 */
  function enterLive(ev) {
    boundarySeen = true;
    const next = ev.epoch ?? null;
    if (next !== liveEpoch) {
      liveEpoch = next;
      cursor = 0;
    }
    const liveSince = Number(ev.since);
    if (Number.isFinite(liveSince)) cursor = Math.max(cursor, liveSince);
    fails = 0;
    onLive({ since: cursor, epoch: liveEpoch, payload: ev });
    if (pendingGap) {
      pendingGap = null;
      onReload();
    }
  }

  function receive(event) {
    let payload = null;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return; // 坏帧不推进游标，也不打断链路
    }
    if (!payload || typeof payload !== "object") return;
    const seq = Number(event.lastEventId);
    const hasSeq = Number.isFinite(seq) && seq > 0;

    if (payload.type === "gap") {
      // 环形缓冲滚掉了客户端要的那一段：游标归零，等随后的 live 重新定界 + 重拉历史。
      pendingGap = {
        oldestSeq: payload.oldestSeq ?? null,
        latestSeq: payload.latestSeq ?? null,
        since: payload.since ?? null,
      };
      cursor = 0;
      onGap({ ...pendingGap });
      return;
    }

    if (awaitLive) {
      // 回放段：推进游标并通过 onReplay 交付（调用方按历史项去重续接：在飞消息的思考/正文前缀靠它恢复）。
      if (hasSeq && seq > cursor) cursor = seq;
      if (payload.type === "live") {
        enterLive(payload);
        awaitLive = false;
      } else {
        onReplay(payload, hasSeq ? seq : null);
      }
      return;
    }

    // 实时段：同一帧在重连竞态下可能到两次，按 seq 单调去重；无 seq 的帧（heartbeat 等）照常交付。
    if (hasSeq) {
      if (seq <= cursor) return;
      cursor = seq;
    }
    if (payload.type === "live") enterLive(payload);
    onEvent(payload, hasSeq ? seq : null);
  }

  function open() {
    clearWatchdog();
    clearReconnect();
    if (closed) return;
    // since=0 时 live 之前的都是历史；since>0 的回放是断线期间的新事件，必须交付。
    // 例外：首连（initialSinceZero）在回放段中途断线、游标已被回放帧推进到 >0，但还没见过 `live` 边界 ⇒
    // 重连拿到的仍是回放段剩余帧，必须继续走 onReplay（否则前段被缓冲、后段直接 onEvent 落地，
    // `live` 到达时再消费旧缓冲就会乱序/重放）。
    awaitLive = cursor === 0 || (initialSinceZero && !boundarySeen);
    onState("connecting");
    // 不用 EventSource 的内置重连：它把 URL 里的 `since` 原样重发，游标只能自己管。
    const es = new EventSourceImpl(sinceQuery ? `${url}?since=${cursor}` : url);
    source = es;
    lastFrameAt = Date.now();
    scheduleWatchdog();
    es.onopen = () => {
      if (source !== es) return;
      lastFrameAt = Date.now();
      onState("open");
    };
    es.onerror = (err) => {
      if (source !== es) return;
      down(err);
    };
    es.onmessage = (event) => {
      if (source !== es) return;
      lastFrameAt = Date.now();
      receive(event);
    };
  }

  /** 统一失败收尾：关 source、报 down、按指数退避重开（同一次失败只排一个定时器）。 */
  function down(err) {
    clearWatchdog();
    if (source) {
      try {
        source.close();
      } catch {
        // 已关闭的 source 再 close 不算错
      }
      source = null;
    }
    if (closed) return;
    if (err !== undefined) onError(err);
    fails += 1;
    onState("down");
    const delay = Math.min(RECONNECT_BASE_MS * 2 ** (fails - 1), RECONNECT_MAX_MS);
    reconnectTimer = setTimeoutImpl(() => {
      reconnectTimer = null;
      if (!closed) open();
    }, delay);
  }

  return {
    /** 打开连接（首次进入会话时调用一次；之后的重连由控制器自己负责）。 */
    start() {
      closed = false;
      open();
    },
    /** 幂等收尾：清定时器、关 source、不再重连。 */
    close() {
      if (closed) return;
      closed = true;
      clearWatchdog();
      clearReconnect();
      if (source) {
        try {
          source.close();
        } catch {
          // 同上
        }
        source = null;
      }
    },
    /** 当前游标（= 已应用的最大 seq）。 */
    cursor() {
      return cursor;
    },
  };
}
