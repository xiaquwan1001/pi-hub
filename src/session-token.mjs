// 会话窄令牌（`PI_HUB_TOKEN`）：hub spawn 每个 pi 子进程时注入一把，只允许插件真正需要的那几个通用会话端点。
//
// 背景（pi-plugins 2026-12-10 的请求）：会话内插件要在 rpc 语义下发起「交接」，走 HTTP 就得带
// 主令牌 —— 而主令牌等于全 API（能改设置、能登录面、能删会话）。同一 uid 下 agent 本来就读得到
// `~/.config/pi-hub/token`，所以这不是安全边界，而是**把误用/泄漏面收窄**：
// 会话令牌只能调「探活 / 建会话 / 投 prompt / abort / 续租」，调别的面一律 403 `session_token_forbidden`。
//
// 去插件化（0.87.0）后 `/v1/handoff` 路由已退场，插件侧（pi-agent-handoff / pi-peer-agent）主传输
// 已切到通用 API：`GET /v1/sessions?limit=1|live=1`（探活）→ `POST /v1/sessions {cwd,clientRequestId}`
// （建会话）→ `POST /v1/sessions/:id/prompt`（投 kickoff；stopOld 时 `POST /v1/sessions/:id/abort`）。
// 所以白名单从死掉的 `/v1/handoff` 改为这几个通用会话面；**不**重开 `/v1/handoff`，也**不**放开
// settings / files / export / login / pairing / plugins / commands / sessions/:id/command 等宽面。
// `GET /v1/sessions` 的窄令牌响应在 `src/server.mjs` 进一步收成只读探活最小形状（不回任何会话行）。
//
// 生命周期：`LiveSession` 构造时 mint，fork/clone 时跟随子进程换 id，退出 / 淘汰时 revoke；
// attach 的会话不 spawn（没有子进程），所以不 mint（插件读不到 `PI_HUB_TOKEN` 就退回主令牌）。
import { randomBytes } from "node:crypto";

/**
 * 会话令牌只允许这些 `(method, pathname)`：
 *   - `GET /v1/sessions`：只读探活（服务端对会话令牌回受限最小形状，不返回会话行）；
 *   - `POST /v1/sessions`：通用建/续会话（插件 handoff/spawn 的建会话通道）；
 *   - `POST /v1/sessions/:id/{prompt,abort,lease}`：既有投话/停止/续租。
 * 其它 /v1 面（设置、文件、导出、登录/配对、插件、命令行、/v1/handoff 等）一律不放行。
 */
const SESSION_TOKEN_ROUTES = [
  { method: "GET", re: /^\/v1\/sessions$/ },
  { method: "POST", re: /^\/v1\/sessions$/ },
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

/** fork/clone 复用原子进程，env 不变；只移动它自己的在册令牌，不复活已撤销的令牌。 */
export function rekeySessionToken(token, oldId, newId) {
  const rec = registry.get(token);
  if (rec && rec.sessionId === oldId) rec.sessionId = newId;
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
  // 仅上述通用会话窄口；/v1/sessions/:id/{prompt,abort,lease} 以外的会话子路由（command/export/…）一律不放行。
  return SESSION_TOKEN_ROUTES.some((route) => route.method === m && route.re.test(pathname));
}

/** 当前在册的令牌数（status/诊断用，不输出令牌本身）。 */
export function sessionTokenCount() {
  return registry.size;
}
