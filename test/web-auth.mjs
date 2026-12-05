#!/usr/bin/env node
/**
 * Web 会话（src/web-auth.mjs）纯单测：不起服务、不 spawn pi、不碰网络。
 * 覆盖：cookie 解析 / 令牌恒时比较 / TTL / CSRF double-submit / 限速 / AUTH_DISABLED 放行 / cookie 属性；
 * AUTH-1 扩展：会话台账（id/lastSeenAt/uaHash）/ 列表与吊销 / TTL 滑动续期 / 登录限速器 /
 * checkCsrf 强制全部非 GET / 六个 handleWeb* 纯函数（含停用后旧 cookie 失效）。
 */
import { createHash } from "node:crypto";
import {
  WebAuth,
  checkCsrf,
  clearSessionCookie,
  handleWebCsrf,
  handleWebLogin,
  handleWebLogout,
  handleWebSession,
  handleWebSessionRevoke,
  handleWebSessionsList,
  isSecureRequest,
  loginLimiter,
  parseCookies,
  sessionCookie,
  SESSION_COOKIE,
  WEB_LOGIN_RATE_LIMIT,
  WEB_LOGIN_RATE_WINDOW_MS,
  WEB_RENEW_WINDOW_MS,
} from "../src/web-auth.mjs";

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

// ---------- cookie 解析 ----------
{
  const cookies = parseCookies("a=1; pihub_session=xyz; b=\"q u o\"");
  check("parseCookies 取到多个键", cookies.get("a") === "1" && cookies.get("b") === "q u o");
  check("parseCookies 取会话 cookie", cookies.get(SESSION_COOKIE) === "xyz");
  check("parseCookies 空/坏输入返回空表", parseCookies(undefined).size === 0 && parseCookies("no-equals").size === 0);
}

// ---------- cookie 属性 ----------
{
  const plain = sessionCookie("abc", { secure: false, maxAgeSeconds: 100 });
  check("cookie: HttpOnly/SameSite=Strict/Path=/", /HttpOnly/.test(plain) && /SameSite=Strict/.test(plain) && /Path=\//.test(plain));
  check("cookie: http 不带 Secure", !/Secure/.test(plain));
  check("cookie: https 带 Secure", /Secure/.test(sessionCookie("abc", { secure: true })));
  const cleared = clearSessionCookie({ secure: false });
  check("清除 cookie: Max-Age=0 且同名", cleared.startsWith(`${SESSION_COOKIE}=;`) && /Max-Age=0/.test(cleared));
}

// ---------- isSecureRequest ----------
{
  check("isSecureRequest: TLS socket", isSecureRequest({ socket: { encrypted: true }, headers: {} }) === true);
  check("isSecureRequest: x-forwarded-proto", isSecureRequest({ socket: {}, headers: { "x-forwarded-proto": "https" } }) === true);
  check("isSecureRequest: 明文 http", isSecureRequest({ socket: {}, headers: {} }) === false);
}

// ---------- 登录 / 会话 ----------
{
  const auth = new WebAuth({ token: "primary-secret" });
  const bad = auth.login({ token: "nope", ip: "1.2.3.4" });
  check("错误令牌被拒", bad.ok === false && bad.code === "invalid_token");

  const ok = auth.login({ token: "primary-secret", ip: "1.2.3.4" });
  check("正确令牌建会话", ok.ok === true && ok.disabled === false);
  check("session 是 32 B base64url（43 字符）", /^[A-Za-z0-9_-]{43}$/.test(ok.session), ok.session?.length);
  check("csrf 是 32 B base64url", /^[A-Za-z0-9_-]{43}$/.test(ok.csrf));
  check("csrf 与会话不同", ok.csrf !== ok.session);

  const key = createHash("sha256").update(ok.session).digest("hex");
  const keys = [...auth.sessions.keys()];
  check("只存 sha256(session)", keys.length === 1 && keys[0] === key);
  check("明文 session 不落内存表", !keys.includes(ok.session) && !JSON.stringify([...auth.sessions.values()]).includes(ok.session));

  const found = auth.session(ok.session);
  check("凭 cookie 值查到会话", found.ok === true && found.expiresAt === ok.expiresAt);
  check("未知 cookie 查不到", auth.session("unknown").ok === false && auth.session(null).ok === false);

  // CSRF：double-submit
  check("正确 csrf 通过", auth.verifyCsrf(ok.session, ok.csrf) === true);
  check("缺失 csrf 不通过", auth.verifyCsrf(ok.session, undefined) === false);
  check("错误 csrf 不通过", auth.verifyCsrf(ok.session, "x".repeat(43)) === false);
  check("别的会话的 csrf 不通过", auth.verifyCsrf("other", ok.csrf) === false);

  check("logout 删会话", auth.logout(ok.session) === true && auth.session(ok.session).ok === false);
  check("重复 logout 幂等", auth.logout(ok.session) === false);
}

// ---------- TTL ----------
{
  let now = Date.parse("2026-01-01T00:00:00Z");
  const auth = new WebAuth({ token: "t", now: () => now, ttlMs: 1000 });
  const ok = auth.login({ token: "t" });
  check("TTL: 创建时 expiresAt = now + ttl", ok.expiresAt === now + 1000);
  now += 999;
  check("TTL: 未到期有效", auth.session(ok.session).ok === true);
  now += 2;
  const expired = auth.session(ok.session);
  check("TTL: 到期失效且已清理", expired.ok === false && expired.expired === true && auth.sessions.size === 0);
}

// ---------- 限速 ----------
{
  let now = 0;
  const auth = new WebAuth({ token: "t", now: () => now });
  let limited = 0;
  for (let i = 0; i < 10; i += 1) if (auth.rateLimited("9.9.9.9")) limited += 1;
  check("限速: 前 10 次放行", limited === 0);
  check("限速: 第 11 次被限", auth.rateLimited("9.9.9.9") === true);
  check("限速: 按 IP 隔离", auth.rateLimited("8.8.8.8") === false);
  now += 61_000;
  check("限速: 窗口过后恢复", auth.rateLimited("9.9.9.9") === false);
}

// ---------- AUTH_DISABLED ----------
{
  const auth = new WebAuth({ token: "t", authDisabled: true });
  const res = auth.login({ token: "" });
  check("AUTH_DISABLED: 空令牌也放行并说明", res.ok === true && res.disabled === true && res.session === null);
  check("AUTH_DISABLED: 不建会话", auth.sessions.size === 0);
}

/** 假 req：路由助手只读 method / headers。 */
const reqOf = (method, headers = {}) => ({ method, headers, socket: {} });
const DAY = 24 * 60 * 60 * 1000;

// ---------- 会话台账 ----------
{
  let now = Date.parse("2026-02-01T00:00:00Z");
  const auth = new WebAuth({ token: "t", now: () => now });
  const a = auth.login({ token: "t", ip: "10.0.0.1", ua: "Mozilla/5.0 TestA" });
  now += 5000;
  const b = auth.login({ token: "t", ip: "10.0.0.2", ua: "Mozilla/5.0 TestB" });
  check("台账: 会话 id 是 8 hex", /^[0-9a-f]{8}$/.test(a.id) && /^[0-9a-f]{8}$/.test(b.id), a.id);
  check("台账: 两个会话 id 不同", a.id !== b.id);

  const list = auth.listSessions();
  check("台账: listSessions 列出 2 条且新增在前", list.length === 2 && list[0].id === b.id);
  const keys = Object.keys(list[0]).sort().join(",");
  check("台账: 元数据字段齐全", keys === "createdAt,expiresAt,id,ip,lastSeenAt,uaHash", keys);
  const serialized = JSON.stringify(list);
  check("台账: 不含明文 session / csrf / sha256", !serialized.includes(a.session) && !serialized.includes(a.csrf) && !/[0-9a-f]{64}/.test(serialized));
  check("台账: 记录 IP 与 UA 指纹", list[0].ip === "10.0.0.2" && /^[0-9a-f]{16}$/.test(list[0].uaHash ?? ""));
  check("台账: 时间戳是 ISO", Number.isFinite(Date.parse(list[0].createdAt)) && Date.parse(list[0].expiresAt) - Date.parse(list[0].createdAt) === auth.ttlMs);

  // 吊销
  check("吊销: revokeSession(id) 命中", auth.revokeSession(a.id) === true);
  check("吊销: 旧 cookie 立即失效（validate/session 都为 null/false）", auth.validate(a.session) === null && auth.session(a.session).ok === false);
  check("吊销: 未受影响的会话仍有效", auth.validate(b.session)?.id === b.id);
  check("吊销: 未知 id 返回 false", auth.revokeSession("deadbeef") === false && auth.revokeSession(null) === false);

  // 停用全部
  check("停用: revokeAll 返回吊销条数", auth.revokeAll() === 1);
  check("停用: 所有旧 cookie 失效", auth.validate(b.session) === null && auth.listSessions().length === 0 && auth.session(b.session).ok === false);
}

// ---------- TTL 滑动续期 / lastSeenAt 节流 ----------
{
  let now = Date.parse("2026-03-01T00:00:00Z");
  const ttl = 30 * DAY;
  const auth = new WebAuth({ token: "t", now: () => now, ttlMs: ttl });
  const s = auth.login({ token: "t", ip: "10.1.1.1" });
  const created = now;

  now += DAY;
  const early = auth.validate(s.session);
  check("续期: 距到期 >7 天不续期", early.renewed === false && early.expiresAt === created + ttl);
  const seenAfter = early.lastSeenAt;
  check("续期: 距上次 ≥60 s → 更新 lastSeenAt", seenAfter === now);
  now += 30 * 1000;
  check("续期: lastSeenAt 不足 60 s 不重复写", auth.validate(s.session).lastSeenAt === seenAfter);

  now = created + ttl - 2 * DAY;
  const late = auth.validate(s.session);
  check("续期: 距到期 <7 天延长到 now+TTL", late.renewed === true && late.expiresAt === now + ttl);
  check("续期: 续期后的台账到期时间同步", auth.listSessions()[0].expiresAt === new Date(now + ttl).toISOString());
  check("续期: 续期窗口常量 7 天", WEB_RENEW_WINDOW_MS === 7 * DAY && late.expiresAt - now === ttl);
  check("续期: lastSeenAt 超过 60 s 才更新", late.lastSeenAt === now);

  const sameMs = auth.validate(s.session);
  check("续期: 同一毫秒重复校验不再改 lastSeenAt", sameMs.lastSeenAt === now);

  now += ttl + 1;
  check("续期: 超过续期后的到期时间 → validate null", auth.validate(s.session) === null && auth.listSessions().length === 0);
}

// ---------- 登录限速（失败计数 / 成功清零 / retryAfterMs） ----------
{
  let now = 1_000_000;
  const limiter = loginLimiter({ now: () => now });
  const ip = "7.7.7.7";
  let limitedAt = -1;
  for (let i = 1; i <= WEB_LOGIN_RATE_LIMIT; i += 1) {
    if (limiter.before(ip) !== null) limitedAt = i;
    limiter.fail(ip);
  }
  check("限速: 前 10 次失败不被拦", limitedAt === -1, `limitedAt=${limitedAt}`);
  const blocked = limiter.before(ip);
  check("限速: 第 11 次返回 rate_limited", blocked?.ok === false && blocked.code === "rate_limited");
  check("限速: retryAfterMs 落在窗口内", blocked.retryAfterMs > 0 && blocked.retryAfterMs <= WEB_LOGIN_RATE_WINDOW_MS, String(blocked.retryAfterMs));
  check("限速: 按 IP 隔离", limiter.before("6.6.6.6") === null);
  limiter.succeed(ip);
  check("限速: 成功登录清零", limiter.before(ip) === null);
  limiter.fail(ip);
  now += WEB_LOGIN_RATE_WINDOW_MS + 1;
  check("限速: 窗口过后恢复", limiter.before(ip) === null);
}

// ---------- CSRF 强制助手 ----------
{
  const session = { id: "aabbccdd", csrf: "csrf-value-123" };
  check("CSRF: GET 直接通过", checkCsrf(reqOf("GET"), session).ok === true);
  check("CSRF: HEAD 直接通过", checkCsrf(reqOf("HEAD"), undefined).ok === true);
  check("CSRF: POST 缺头被拦", checkCsrf(reqOf("POST", {}), session).ok === false && checkCsrf(reqOf("POST"), session).code === "csrf");
  check("CSRF: POST 错值被拦", checkCsrf(reqOf("POST", { "x-pi-csrf": "wrong" }), session).ok === false);
  check("CSRF: DELETE/PATCH 同样强制", checkCsrf(reqOf("DELETE", {}), session).ok === false && checkCsrf(reqOf("PATCH", {}), session).ok === false);
  check("CSRF: 正确头通过", checkCsrf(reqOf("POST", { "x-pi-csrf": "csrf-value-123" }), session).ok === true);
  check("CSRF: 无会话的非 GET 被拦", checkCsrf(reqOf("POST", { "x-pi-csrf": "csrf-value-123" }), null).ok === false);
}

// ---------- 路由助手（纯函数 {status,headers,body}） ----------
{
  let now = Date.parse("2026-04-01T00:00:00Z");
  const auth = new WebAuth({ token: "primary", now: () => now, ttlMs: 30 * DAY });
  const ctx = (extra = {}) => ({ webAuth: auth, ip: "5.5.5.5", secure: false, ...extra });

  const unauth = handleWebSessionsList(reqOf("GET"), ctx());
  check("路由: 未登录列会话 401", unauth.status === 401 && unauth.body.error.code === "unauthorized");

  const bad = handleWebLogin(reqOf("POST", { "user-agent": "ua-1" }), ctx({ body: { token: "nope" } }));
  check("路由: 登录失败 401 invalid_token 且记失败", bad.status === 401 && auth.limiter.failures.get("5.5.5.5")?.length === 1);

  const ok = handleWebLogin(reqOf("POST", { "user-agent": "ua-1" }), ctx({ body: { token: "primary" } }));
  const cookie = ok.headers["set-cookie"].split(";")[0];
  const value = cookie.slice(cookie.indexOf("=") + 1);
  check("路由: 登录成功 200 + HttpOnly cookie", ok.status === 200 && ok.body.ok === true && /HttpOnly/.test(ok.headers["set-cookie"]));
  check("路由: 成功登录清零失败计数", auth.limiter.before("5.5.5.5") === null && (auth.limiter.failures.get("5.5.5.5") ?? []).length === 0);
  check("路由: 会话 id 回传且 8 hex", /^[0-9a-f]{8}$/.test(ok.body.sessionId ?? ""));

  const sess = handleWebSession(reqOf("GET", { cookie }), ctx());
  check("路由: 有 cookie 查会话 200", sess.status === 200 && sess.body.ok === true && Number.isFinite(Date.parse(sess.body.expiresAt)));
  check("路由: 无 cookie 查会话 {ok:false}", handleWebSession(reqOf("GET"), ctx()).body.ok === false);
  check("路由: Bearer 也算登录", handleWebSession(reqOf("GET", { authorization: "Bearer primary" }), ctx()).body.ok === true);

  const csrfRes = handleWebCsrf(reqOf("GET", { cookie }), ctx());
  const csrf = csrfRes.body.csrf;
  check("路由: csrf 下发 43 字符", csrfRes.status === 200 && /^[A-Za-z0-9_-]{43}$/.test(csrf ?? ""));
  check("路由: 无会话取 csrf 401", handleWebCsrf(reqOf("GET"), ctx()).status === 401);

  const list = handleWebSessionsList(reqOf("GET", { cookie }), ctx());
  check("路由: 登录后可列会话且不泄漏 csrf", list.status === 200 && list.body.sessions.length === 1 && !JSON.stringify(list.body).includes(csrf));

  const noCsrf = handleWebSessionRevoke(reqOf("DELETE", { cookie }), ctx({ params: { id: ok.body.sessionId } }));
  check("路由: 吊销无 CSRF → 403", noCsrf.status === 403 && noCsrf.body.error.code === "csrf" && auth.listSessions().length === 1);
  const unknown = handleWebSessionRevoke(reqOf("DELETE", { cookie, "x-pi-csrf": csrf }), ctx({ params: { id: "deadbeef" } }));
  check("路由: 吊销未知 id → 404", unknown.status === 404 && unknown.body.error.code === "session_not_found");

  // 滑动续期会重下 cookie
  now += 30 * DAY - DAY;
  const renewed = handleWebSession(reqOf("GET", { cookie }), ctx());
  check("路由: 续期时重下 cookie", renewed.body.ok === true && /Max-Age=/.test(renewed.headers["set-cookie"] ?? ""));

  const revoked = handleWebSessionRevoke(reqOf("DELETE", { cookie, "x-pi-csrf": csrf }), ctx({ params: { id: ok.body.sessionId } }));
  check("路由: 吊销自己 → 200 + 清 cookie", revoked.status === 200 && /Max-Age=0/.test(revoked.headers["set-cookie"] ?? ""));
  check("路由: 吊销后旧 cookie 失效", handleWebSession(reqOf("GET", { cookie }), ctx()).body.ok === false);

  // 登录失败累计到上限 → 429 且带 retryAfterMs
  for (let i = 0; i < WEB_LOGIN_RATE_LIMIT; i += 1) handleWebLogin(reqOf("POST"), ctx({ body: { token: "nope" } }));
  const limited = handleWebLogin(reqOf("POST"), ctx({ body: { token: "primary" } }));
  check("路由: 超限 429 rate_limited + retryAfterMs", limited.status === 429 && limited.body.error.code === "rate_limited" && limited.body.error.retryAfterMs > 0);

  // 登出（CSRF 强制）
  auth.revokeAll();
  const auth2 = new WebAuth({ token: "primary", now: () => now });
  const login2 = handleWebLogin(reqOf("POST"), { webAuth: auth2, ip: "4.4.4.4", body: { token: "primary" } });
  const cookie2 = login2.headers["set-cookie"].split(";")[0];
  const csrf2 = handleWebCsrf(reqOf("GET", { cookie: cookie2 }), { webAuth: auth2 }).body.csrf;
  const logoutNoCsrf = handleWebLogout(reqOf("POST", { cookie: cookie2 }), { webAuth: auth2 });
  check("路由: 登出无 CSRF → 403", logoutNoCsrf.status === 403 && auth2.listSessions().length === 1);
  const logout = handleWebLogout(reqOf("POST", { cookie: cookie2, "x-pi-csrf": csrf2 }), { webAuth: auth2 });
  check("路由: 登出 200 + 清 cookie 且台账为空", logout.status === 200 && /Max-Age=0/.test(logout.headers["set-cookie"]) && auth2.listSessions().length === 0);
}

// ---------- PI_HUB_WEB_TTL_MS（env 校验） ----------
{
  process.env.PI_HUB_WEB_TTL_MS = "120000";
  const withEnv = await import("../src/web-auth.mjs?ttl=120000");
  check("TTL env: 合法值生效", withEnv.WEB_TTL_MS === 120000);
  process.env.PI_HUB_WEB_TTL_MS = "not-a-number";
  const badEnv = await import("../src/web-auth.mjs?ttl=bad");
  check("TTL env: 坏值回落 30 天", badEnv.WEB_TTL_MS === 30 * DAY);
  delete process.env.PI_HUB_WEB_TTL_MS;
}

console.log(failures === 0 ? "WEB-AUTH: OK" : `WEB-AUTH: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
