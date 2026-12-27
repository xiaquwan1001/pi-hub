// 会话窄令牌（`PI_HUB_TOKEN`）：hub spawn 每个 pi 子进程时注入一把，只允许插件真正需要的那几个端点。
//
// 背景（pi-plugins 2026-12-10 的请求）：会话内插件要在 rpc 语义下发起「交接」，走 HTTP 就得带
// 主令牌 —— 而主令牌等于全 API（能改设置、能登录面、能删会话）。同一 uid 下 agent 本来就读得到
// `~/.config/pi-hub/token`，所以这不是安全边界，而是**把误用/泄漏面收窄**：
// 会话令牌只能调「交接 / 投 prompt / abort / 续租」，调别的面一律 403 `session_token_forbidden`。
//
// 生命周期：`LiveSession` 构造时 mint，子进程退出 / 会话被淘汰 / rekey 时 revoke；
// attach 的会话不 spawn（没有子进程），所以不 mint（插件读不到 `PI_HUB_TOKEN` 就退回主令牌）。
import { randomBytes } from "node:crypto";

/** 会话令牌只允许这些 `(method, pathname)`（pi-plugins 明确列出的五项，别擅自放宽）。 */
const SESSION_TOKEN_ROUTES = [
  { method: "GET", re: /^\/v1\/handoff\/?$/ },
  { method: "POST", re: /^\/v1\/handoff\/?$/ },
  { method: "POST", re: /^\/v1\/sessions\/[^/]+\/(prompt|abort|lease)$/ },
];

/** token -> { sessionId, createdAt } */
const registry = new Map();

/** 给一条会话 mint 一把新令牌（覆盖旧值：同 id 重开就换新，旧令牌立即失效）。 */
export function mintSessionToken(sessionId) {
  revokeSessionToken(sessionId);
  const token = randomBytes(24).toString("hex");
  registry.set(token, { sessionId, createdAt: Date.now() });
  return token;
}

/** 撤销这条会话的令牌（stop / 淘汰 / 子进程退出时调；找不到是幂等 no-op）。 */
export function revokeSessionToken(sessionId) {
  for (const [token, rec] of registry) {
    if (rec.sessionId === sessionId) registry.delete(token);
  }
}

/** 只清表（测试用）。 */
export function resetSessionTokens() {
  registry.clear();
}

/**
 * 校验一把令牌是不是某个活会话的窄令牌。
 * @param {unknown} given
 * @returns {{ok:true, sessionId:string}|{ok:false}}
 */
export function verifySessionToken(given) {
  if (typeof given !== "string" || !given) return { ok: false };
  const rec = registry.get(given);
  if (!rec) return { ok: false };
  return { ok: true, sessionId: rec.sessionId };
}

/** 窄令牌能不能调这个端点（false ⇒ 403，且不泄漏「这个端点存在但你不许」以外的信息）。 */
export function sessionTokenAllows(method, pathname) {
  const m = String(method ?? "GET").toUpperCase();
  // `/v1/handoff`（路由已退场，白名单冻结保留）与 `/v1/sessions/:id/{prompt,abort,lease}` 之外一律不放行（含 GET 列表、设置、登录面）
  return SESSION_TOKEN_ROUTES.some((route) => route.method === m && route.re.test(pathname));
}

/** 当前在册的令牌数（status/诊断用，不输出令牌本身）。 */
export function sessionTokenCount() {
  return registry.size;
}
