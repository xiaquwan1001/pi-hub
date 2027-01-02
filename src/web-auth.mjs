// Web 会话：同源 SPA 用 cookie 注入鉴权（Bearer / 设备签名继续有效）。
// 契约见 docs/archive/mobile-r4/PLAN.md C5 与 docs/archive/auth-multi/PLAN.md M3：只存 sha256(session)，CSRF 与 cookie 绑定（double-submit）。
//
// 路由助手的形式（W1 接线口径，二选一取「纯函数」）：
//   handleWebLogin / handleWebSession / handleWebLogout / handleWebCsrf / handleWebSessionsList / handleWebSessionRevoke
//   统一签名 `(req, ctx) => {status, headers, body}`：
//     - req：Node 的 http.IncomingMessage（只读 method / headers）；
//     - ctx：{ webAuth, ip?, secure?, body?, params?, primary? }，body 是已解析的 JSON 对象，params 是路由参数；
//     - 返回体 `body` 是 JSON 可序列化的值（不是字符串），由 W1 用 `json(res, status, body, headers)` 输出；
//     - `headers` 里可能含 `set-cookie`，原样透传。
//   这样本模块不碰 res，可纯单测（test/web-auth.mjs 不 spawn、不联网）。
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { AUTH_DISABLED } from "./config.mjs";
import { errorEnvelopeExtra, retryAfterHeaders } from "./error-envelope.mjs";

export const SESSION_COOKIE = "pihub_session";
const DEFAULT_WEB_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** PI_HUB_WEB_TTL_MS 校验：非正数 / 非数字一律回落到 30 天（不让坏 env 把所有人立刻登出）。 */
function parseTtlMs(raw) {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : DEFAULT_WEB_TTL_MS;
}
/** 会话 TTL：默认 30 天，PI_HUB_WEB_TTL_MS 覆盖（测试可传 ttlMs 注入）。 */
export const WEB_TTL_MS = parseTtlMs(process.env.PI_HUB_WEB_TTL_MS);
/** 登录限速：每 IP 每 60 s 最多 10 次失败。 */
export const WEB_LOGIN_RATE_LIMIT = 10;
export const WEB_LOGIN_RATE_WINDOW_MS = 60 * 1000;
/** 滑动续期窗口：validate 时距到期不足 7 天就延长到 now + TTL。 */
export const WEB_RENEW_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** lastSeenAt 写节流：≥60 s 才更新一次，避免每个请求都写台账。 */
export const WEB_LAST_SEEN_THROTTLE_MS = 60 * 1000;

function sha256hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

/** UA 只留 16 hex 指纹（够区分设备，不可逆）。 */
function uaHashOf(ua) {
  if (typeof ua !== "string" || !ua) return null;
  return sha256hex(ua).slice(0, 16);
}

function headerValue(headers, name) {
  const raw = headers?.[name];
  return Array.isArray(raw) ? raw[0] : raw;
}

function equalSecret(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** `a=1; b=2` → Map（值里的引号与空白按浏览器实际发送的形态处理）。 */
export function parseCookies(header) {
  const out = new Map();
  if (typeof header !== "string" || !header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const name = part.slice(0, idx).trim();
    if (!name) continue;
    out.set(name, part.slice(idx + 1).trim().replace(/^"(.*)"$/, "$1"));
  }
  return out;
}

/** 请求是否走 https（直连 TLS 或反向代理转发的 x-forwarded-proto）。 */
export function isSecureRequest(req) {
  if (req?.socket?.encrypted === true) return true;
  return String(headerValue(req?.headers, "x-forwarded-proto") ?? "").split(",")[0].trim().toLowerCase() === "https";
}

export function sessionCookie(value, { secure = false, maxAgeSeconds = Math.floor(WEB_TTL_MS / 1000) } = {}) {
  const parts = [`${SESSION_COOKIE}=${value}`, "HttpOnly", "SameSite=Strict", "Path=/", `Max-Age=${maxAgeSeconds}`];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function clearSessionCookie({ secure = false } = {}) {
  const parts = [`${SESSION_COOKIE}=`, "HttpOnly", "SameSite=Strict", "Path=/", "Max-Age=0"];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

/** 把台账内条目投影成对外元数据（不含 session 值 / sha256 / csrf）。 */
function publicSession(entry) {
  return {
    id: entry.id,
    createdAt: new Date(entry.createdAt).toISOString(),
    lastSeenAt: new Date(entry.lastSeenAt).toISOString(),
    expiresAt: new Date(entry.expiresAt).toISOString(),
    ip: entry.ip,
    uaHash: entry.uaHash,
  };
}

/**
 * 登录限速器：每 IP 60 s 内最多 10 次失败；超限给出 retryAfterMs，成功登录清零。
 * now 可注入（测试用固定时钟）。契约：
 *   before(ip) → null | {ok:false, code:"rate_limited", retryAfterMs}
 *   fail(ip) / succeed(ip) / reset(ip?)
 */
export class LoginLimiter {
  constructor({ limit = WEB_LOGIN_RATE_LIMIT, windowMs = WEB_LOGIN_RATE_WINDOW_MS, now = () => Date.now() } = {}) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = now;
    /** ip → 窗口内失败时间戳（升序） */
    this.failures = new Map();
  }

  #hits(ip) {
    const key = ip || "unknown";
    const now = this.now();
    const hits = (this.failures.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (hits.length) this.failures.set(key, hits);
    else this.failures.delete(key);
    return { key, hits, now };
  }

  /** 已超限则返回拒因（不计数）；未超限返回 null，调用方登录失败后要自己 fail()。 */
  before(ip) {
    const { hits, now } = this.#hits(ip);
    if (hits.length < this.limit) return null;
    return { ok: false, code: "rate_limited", retryAfterMs: Math.max(0, hits[0] + this.windowMs - now) };
  }

  fail(ip) {
    const { key, hits, now } = this.#hits(ip);
    hits.push(now);
    this.failures.set(key, hits);
    return hits.length;
  }

  succeed(ip) {
    this.failures.delete(ip || "unknown");
  }

  reset(ip) {
    if (ip === undefined) return this.failures.clear();
    return this.failures.delete(ip || "unknown");
  }
}

/** 便捷工厂：`loginLimiter({ now })`。 */
export function loginLimiter(options) {
  return new LoginLimiter(options);
}

/** CSRF 强制助手：非 GET/HEAD 必须带与会话绑定的 x-pi-csrf（恒时比较）。 */
export function checkCsrf(req, session) {
  const method = String(req?.method ?? "GET").toUpperCase();
  if (method === "GET" || method === "HEAD") return { ok: true };
  if (!session?.csrf) return { ok: false, code: "csrf" };
  const given = headerValue(req?.headers, "x-pi-csrf");
  if (!equalSecret(given, session.csrf)) return { ok: false, code: "csrf" };
  return { ok: true };
}

/**
 * 内存会话台账：key 是 sha256(session)，不存明文；cookie 泄漏以外的场景（内存 dump）也拿不到可用值。
 * 每条：{id, createdAt, lastSeenAt, expiresAt, ip, uaHash, csrf}，对外只经 listSessions() 暴露元数据。
 */
export class WebAuth {
  constructor({
    token = null,
    authDisabled = AUTH_DISABLED,
    ttlMs = WEB_TTL_MS,
    now = () => Date.now(),
    log = () => {},
    limiter = null,
  } = {}) {
    this.token = token;
    this.authDisabled = authDisabled;
    this.ttlMs = ttlMs;
    this.now = now;
    this.log = log;
    this.limiter = limiter ?? loginLimiter({ now });
    /** sha256(session) → {id, createdAt, lastSeenAt, expiresAt, ip, uaHash, csrf} */
    this.sessions = new Map();
    /** ip → 最近 60 s 内的登录尝试时间戳（未接线前的旧口径，保留给 server.mjs 现状） */
    this.rate = new Map();
  }

  get ttlSeconds() {
    return Math.floor(this.ttlMs / 1000);
  }

  /** 返回 true 表示该 IP 本轮被限速（调用即计数；旧口径，登录失败计数请用 this.limiter）。 */
  rateLimited(ip) {
    const now = this.now();
    const key = ip || "unknown";
    const hits = (this.rate.get(key) ?? []).filter((t) => now - t < WEB_LOGIN_RATE_WINDOW_MS);
    if (hits.length >= WEB_LOGIN_RATE_LIMIT) {
      this.rate.set(key, hits);
      return true;
    }
    hits.push(now);
    this.rate.set(key, hits);
    return false;
  }

  cookieValue(req) {
    return parseCookies(req?.headers?.cookie).get(SESSION_COOKIE) ?? null;
  }

  /** 建会话（不校验令牌，调用方已判定）；ip/ua 只落台账元数据，ua 存 16 hex 指纹。
   * `principal` 是稳定的非秘密发起者键（primary / device:<id> / cookie:<hash>），用于更新单归属。 */
  createSession({ ip = null, ua = null, principal = null } = {}) {
    const session = randomBytes(32).toString("base64url");
    const csrf = randomBytes(32).toString("base64url");
    const now = this.now();
    let id = randomBytes(4).toString("hex");
    while ([...this.sessions.values()].some((entry) => entry.id === id)) id = randomBytes(4).toString("hex");
    this.sessions.set(sha256hex(session), {
      id,
      createdAt: now,
      lastSeenAt: now,
      expiresAt: now + this.ttlMs,
      ip: ip ?? null,
      uaHash: uaHashOf(ua),
      csrf,
      principal: typeof principal === "string" && principal ? principal : null,
    });
    this.sweep();
    return { session, csrf, expiresAt: now + this.ttlMs, id };
  }

  /**
   * 登录：`{token}` 与主令牌恒时比较。
   * AUTH_DISABLED 时直接放行（`disabled:true` 交给路由说明），不建会话。
   */
  login({ token = "", ip = null, ua = null, principal = null } = {}) {
    if (this.authDisabled) return { ok: true, disabled: true, session: null, csrf: null, expiresAt: null };
    if (!this.token || !equalSecret(token, this.token)) {
      this.log("web login rejected", ip ?? "unknown");
      return { ok: false, code: "invalid_token", message: "invalid token" };
    }
    return { ok: true, disabled: false, ...this.createSession({ ip, ua, principal }) };
  }

  /** 查会话：`{ok, expiresAt, csrf}`；过期即删（不做续期，续期在 validate）。 */
  session(cookieValue) {
    if (typeof cookieValue !== "string" || !cookieValue) return { ok: false };
    const key = sha256hex(cookieValue);
    const entry = this.sessions.get(key);
    if (!entry) return { ok: false };
    if (entry.expiresAt <= this.now()) {
      this.sessions.delete(key);
      return { ok: false, expired: true };
    }
    return { ok: true, id: entry.id, expiresAt: entry.expiresAt, csrf: entry.csrf, principal: entry.principal ?? null };
  }

  /**
   * 台账校验（W1 用它替代 session）：过期/被吊销 → null。
   * 滑动续期：距到期 < 7 天则延长到 now + TTL（返回的 renewed 为 true）；
   * lastSeenAt 每 ≥60 s 才写一次。返回的是副本，改它不会影响台账。
   */
  validate(cookieValue) {
    if (typeof cookieValue !== "string" || !cookieValue) return null;
    const key = sha256hex(cookieValue);
    const entry = this.sessions.get(key);
    if (!entry) return null;
    const now = this.now();
    if (entry.expiresAt <= now) {
      this.sessions.delete(key);
      return null;
    }
    let renewed = false;
    if (entry.expiresAt - now < WEB_RENEW_WINDOW_MS) {
      entry.expiresAt = now + this.ttlMs;
      renewed = true;
    }
    if (now - entry.lastSeenAt >= WEB_LAST_SEEN_THROTTLE_MS) entry.lastSeenAt = now;
    return {
      id: entry.id,
      createdAt: entry.createdAt,
      lastSeenAt: entry.lastSeenAt,
      expiresAt: entry.expiresAt,
      ip: entry.ip,
      uaHash: entry.uaHash,
      csrf: entry.csrf,
      principal: entry.principal ?? null,
      renewed,
    };
  }

  /** 状态变更请求的 CSRF 校验（cookie 鉴权时才用）。 */
  verifyCsrf(cookieValue, headerValue) {
    const found = this.session(cookieValue);
    if (!found.ok) return false;
    const given = Array.isArray(headerValue) ? headerValue[0] : headerValue;
    return equalSecret(given, found.csrf);
  }

  /** 台账元数据（新增在前），不含 session 值 / sha256 / csrf。 */
  listSessions() {
    this.sweep();
    return [...this.sessions.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(publicSession);
  }

  /** 按短 id 吊销；返回是否命中。 */
  revokeSession(id) {
    if (typeof id !== "string" || !id) return false;
    for (const [key, entry] of this.sessions) {
      if (entry.id === id) return this.sessions.delete(key);
    }
    return false;
  }

  /** 吊销全部会话（停用所有浏览器登录态），返回吊销条数。 */
  revokeAll() {
    const count = this.sessions.size;
    this.sessions.clear();
    return count;
  }

  logout(cookieValue) {
    if (typeof cookieValue !== "string" || !cookieValue) return false;
    return this.sessions.delete(sha256hex(cookieValue));
  }

  sweep() {
    const now = this.now();
    for (const [key, entry] of this.sessions) {
      if (entry.expiresAt <= now) this.sessions.delete(key);
    }
  }
}

// ---------- 路由助手（纯函数：不碰 res，返回 {status, headers, body}） ----------

function errorBody(code, message, extra = {}) {
  return { error: { code, message, ...extra } };
}

function cookieOptions(req, ctx, webAuth) {
  return { secure: ctx?.secure ?? isSecureRequest(req), maxAgeSeconds: webAuth.ttlSeconds };
}

/** POST /v1/web/login {token} → {ok, expiresAt} + Set-Cookie；失败计数进 loginLimiter，成功清零。 */
export function handleWebLogin(req, ctx) {
  const webAuth = ctx.webAuth;
  const ip = ctx.ip ?? null;
  const limited = webAuth.limiter.before(ip);
  if (limited) {
    const extra = errorEnvelopeExtra(429, { retryAfterMs: limited.retryAfterMs });
    return {
      status: 429,
      headers: retryAfterHeaders(extra),
      body: errorBody("rate_limited", "too many login attempts", extra),
    };
  }
  const token = typeof ctx.body?.token === "string" ? ctx.body.token : "";
  const verdict = webAuth.login({ token, ip, ua: headerValue(req?.headers, "user-agent") ?? null });
  if (!verdict.ok) {
    webAuth.limiter.fail(ip);
    return { status: 401, headers: {}, body: errorBody(verdict.code, verdict.message) };
  }
  webAuth.limiter.succeed(ip);
  if (verdict.disabled) return { status: 200, headers: {}, body: { ok: true, authDisabled: true, expiresAt: null } };
  return {
    status: 200,
    headers: { "set-cookie": sessionCookie(verdict.session, cookieOptions(req, ctx, webAuth)) },
    body: { ok: true, disabled: false, sessionId: verdict.id, expiresAt: new Date(verdict.expiresAt).toISOString() },
  };
}

/** GET /v1/web/session → {ok, expiresAt}；无 cookie 时 Bearer 也算登录。滑动续期会重下 cookie。 */
export function handleWebSession(req, ctx) {
  const webAuth = ctx.webAuth;
  const found = webAuth.validate(webAuth.cookieValue(req));
  if (found) {
    const headers = found.renewed
      ? { "set-cookie": sessionCookie(webAuth.cookieValue(req), cookieOptions(req, ctx, webAuth)) }
      : {};
    return {
      status: 200,
      headers,
      body: { ok: true, sessionId: found.id, expiresAt: new Date(found.expiresAt).toISOString() },
    };
  }
  if (webAuth.authDisabled) return { status: 200, headers: {}, body: { ok: true, expiresAt: null, authDisabled: true } };
  const bearer = /^Bearer\s+(.+)$/i.exec(String(headerValue(req?.headers, "authorization") ?? ""));
  if (bearer && webAuth.token && equalSecret(bearer[1].trim(), webAuth.token)) {
    return { status: 200, headers: {}, body: { ok: true, expiresAt: null } };
  }
  return { status: 200, headers: {}, body: { ok: false, expiresAt: null } };
}

/** POST /v1/web/logout → 删会话 + 清 cookie（cookie 鉴权下仍需 CSRF）。 */
export function handleWebLogout(req, ctx) {
  const webAuth = ctx.webAuth;
  const cookie = webAuth.cookieValue(req);
  const found = cookie ? webAuth.validate(cookie) : null;
  const csrf = checkCsrf(req, found);
  if (!csrf.ok) return { status: 403, headers: {}, body: errorBody("csrf", "x-pi-csrf header required") };
  webAuth.logout(cookie);
  return {
    status: 200,
    headers: { "set-cookie": clearSessionCookie({ secure: ctx?.secure ?? isSecureRequest(req) }) },
    body: { ok: true },
  };
}

/** GET /v1/web/csrf → {csrf, expiresAt}（与 cookie 绑定的 double-submit 值）。 */
export function handleWebCsrf(req, ctx) {
  const webAuth = ctx.webAuth;
  const found = webAuth.validate(webAuth.cookieValue(req));
  if (!found) {
    if (webAuth.authDisabled) return { status: 200, headers: {}, body: { csrf: null, authDisabled: true } };
    return { status: 401, headers: {}, body: errorBody("unauthorized", "unauthorized") };
  }
  return {
    status: 200,
    headers: {},
    body: { csrf: found.csrf, sessionId: found.id, expiresAt: new Date(found.expiresAt).toISOString() },
  };
}

/** GET /v1/web/sessions → {ok, sessions}；需 cookie 会话或 ctx.primary（主令牌已通过 Bearer 校验）。 */
export function handleWebSessionsList(req, ctx) {
  const webAuth = ctx.webAuth;
  const found = webAuth.validate(webAuth.cookieValue(req));
  if (!found && !ctx.primary) {
    if (webAuth.authDisabled) return { status: 200, headers: {}, body: { ok: true, sessions: webAuth.listSessions() } };
    return { status: 401, headers: {}, body: errorBody("unauthorized", "unauthorized") };
  }
  return { status: 200, headers: {}, body: { ok: true, sessions: webAuth.listSessions(), currentId: found?.id ?? null } };
}

/** DELETE /v1/web/sessions/:id → 吊销一条；吊销自己时顺带清 cookie。 */
export function handleWebSessionRevoke(req, ctx) {
  const webAuth = ctx.webAuth;
  const found = webAuth.validate(webAuth.cookieValue(req));
  if (!found && !ctx.primary) {
    return { status: 401, headers: {}, body: errorBody("unauthorized", "unauthorized") };
  }
  if (found) {
    const csrf = checkCsrf(req, found);
    if (!csrf.ok) return { status: 403, headers: {}, body: errorBody("csrf", "x-pi-csrf header required") };
  }
  const id = ctx.params?.id ?? null;
  if (!id) return { status: 400, headers: {}, body: errorBody("invalid_session_id", "session id is required") };
  const revoked = webAuth.revokeSession(id);
  if (!revoked) return { status: 404, headers: {}, body: errorBody("session_not_found", "unknown session id") };
  const headers = id === found?.id ? { "set-cookie": clearSessionCookie({ secure: ctx?.secure ?? isSecureRequest(req) }) } : {};
  return { status: 200, headers, body: { ok: true, id } };
}
