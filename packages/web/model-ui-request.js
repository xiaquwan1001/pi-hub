// 扩展 UI 请求状态机与载荷语义（client-audit P1-1）：web `ui-request.js` 只渲染，
// android `UiRequestState.kt` 镜像同一套纯规则（跨端夹具 `fixtures/intents/ui-request.json`）。
//
// 冻结语义（对齐 pi `answerUi`）：
//   - confirm 允许 `{confirmed:true}`、拒绝 `{confirmed:false}`；`{cancelled:true}` 只表示取消/关闭。
//   - select / input / editor 作答一律 `{value:string}`。
//   - 队列只呈现队首；已答/已过期 id 记入 answered 做幂等去重（since 回放/重连补发不重复弹）。

/** 统一作答载荷派发：method ∈ confirm|select|input|editor，action ∈ allow|reject|submit|cancel。 */
export function uiRequestPayload(method, action, value) {
  if (action === "cancel") return { cancelled: true };
  if (action === "allow") return method === "confirm" ? { confirmed: true } : null;
  if (action === "reject") return method === "confirm" ? { confirmed: false } : null;
  if (action === "submit") {
    return method === "select" || method === "input" || method === "editor" ? { value: String(value ?? "") } : null;
  }
  return null;
}

/**
 * 入队 / 作答 / 取消 / 过期状态转移（返回新 state，不改入参）：
 *   - enqueue：空白 uiId 或已出现于 answered/queue ⇒ 原样返回（去重）；
 *   - answer/cancel：从 queue 移除并记入 answered（下一条自动顶到队首）；
 *   - expire：只在 queue 中存在时移除并记入 answered，否则原样返回。
 */
export function uiRequestApply(queue, answered, op, uiId) {
  const q = Array.isArray(queue) ? queue : [];
  const a = Array.isArray(answered) ? answered : [];
  const id = String(uiId ?? "");
  if (!id.trim()) return { queue: [...q], answered: [...a] };
  if (op === "enqueue") {
    if (a.includes(id) || q.includes(id)) return { queue: [...q], answered: [...a] };
    return { queue: [...q, id], answered: [...a] };
  }
  const inQueue = q.includes(id);
  if (op === "expire" && !inQueue) return { queue: [...q], answered: [...a] };
  const nextQueue = q.filter((entry) => entry !== id);
  const nextAnswered = a.includes(id) ? [...a] : [...a, id];
  return { queue: nextQueue, answered: nextAnswered };
}

/** timeoutMs 倒计时剩余毫秒：无 timeout（null/<=0）返回 null，到点后钳到 0。 */
export function uiRequestRemainingMs(receivedAt, timeoutMs, nowMs) {
  if (timeoutMs === null || timeoutMs === undefined) return null;
  const total = Number(timeoutMs);
  if (!Number.isFinite(total) || total <= 0) return null;
  const left = Number(receivedAt) + total - Number(nowMs);
  return left > 0 ? Math.floor(left) : 0;
}

/** timeout 是否已到期（无 timeout 永不到期）。 */
export function uiRequestExpired(receivedAt, timeoutMs, nowMs) {
  const left = uiRequestRemainingMs(receivedAt, timeoutMs, nowMs);
  return left !== null && left <= 0;
}

/**
 * 敏感输入（A3 / W1 冻结）：只认显式 `masked`/`sensitive` 字段，绝不按 title/占位符猜密码。
 * 即使字段要求敏感，也要服务端显式声明 `masked-ui-input` 能力才允许收集；
 * 能力未知（旧服务端 / health 未回来）或缺失一律 fail-closed 拒绝收集。
 * @param {{method?: string, masked?: unknown, sensitive?: unknown}} req
 * @param {{capabilities?: unknown, capabilitiesKnown?: unknown}} [caps]
 * @returns {{secret: boolean, allowed: boolean}}
 */
export function uiRequestSecretPolicy(req, caps = {}) {
  const wantsSecret = req?.method === "input" && (req.masked === true || req.sensitive === true);
  if (!wantsSecret) return { secret: false, allowed: true };
  const known = caps?.capabilitiesKnown === true;
  const list = Array.isArray(caps?.capabilities) ? caps.capabilities : [];
  return { secret: true, allowed: known && list.includes("masked-ui-input") };
}

/** 作答失败错误键：409 / unknown_ui_request 用专用键，其余返回 null（调用方走各自通用兜底）。 */
export function uiRequestErrorKey(status, errorCode) {
  if (errorCode === "unknown_ui_request" || Number(status) === 409) return "error.unknown_ui_request";
  return null;
}
