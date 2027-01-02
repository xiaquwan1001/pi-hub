// /v1/web/* 的 8 条路由（登录 / 会话 / CSRF / 一次性码 / 会话台账）从 server.mjs 收编于此（decouple-r1 S2）。
//
// 本模块只做「路由分派 + 响应编排」；鉴权语义、限速、TOTP、cookie 属性仍由 web-auth / otp / totp
// 决定，依赖全部从 ctx 显式注入，server.mjs 不再持有这些处理体。
// 分两个相位是因为 `/v1/web/otp` 需要主令牌鉴权（在 authenticate 之后），其余六条在鉴权之前
// （登录页本身不能要求 cookie）。
import { HttpError } from "./registry.mjs";

/** 一次性码兑换可选的会话 TTL（`sessionTtlMs`）允许范围。 */
const SESSION_TTL_MIN_MS = 60 * 1000;
const SESSION_TTL_MAX_MS = 90 * 24 * 60 * 60 * 1000;

/** OTP 兑换可选的会话 TTL；缺省返回 null（用 WebAuth 默认 30 天）。 */
function readSessionTtl(raw) {
  if (raw === undefined || raw === null) return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < SESSION_TTL_MIN_MS || value > SESSION_TTL_MAX_MS) {
    throw new HttpError(
      400,
      `sessionTtlMs must be an integer in ${SESSION_TTL_MIN_MS}..${SESSION_TTL_MAX_MS}`,
      "invalid_session_ttl",
    );
  }
  return value;
}

/**
 * ctx 全部显式注入：
 *   webAuth / otpStore / otpCreateLimited / otpRedeemLimited / matchesPrimaryToken / checkTotp / verifyDeviceToken /
 *   peerIp / readJsonBody / issueWebSession / sleep / loginFailureDelayMs / token / authDisabled /
 *   bearerToken / isLocalRequest / isSecureRequest / sessionCookie / clearSessionCookie /
 *   handleWebSessionsList / handleWebSessionRevoke / json / log
 */
export function createWebSurface(ctx) {
  const {
    webAuth,
    otpStore,
    otpCreateLimited,
    otpRedeemLimited,
    matchesPrimaryToken,
    checkTotp,
    verifyDeviceToken,
    peerIp,
    readJsonBody,
    issueWebSession,
    sleep,
    loginFailureDelayMs,
    token,
    authDisabled,
    bearerToken,
    isLocalRequest,
    isSecureRequest,
    sessionCookie,
    clearSessionCookie,
    handleWebSessionsList,
    handleWebSessionRevoke,
    json,
    log,
  } = ctx;

  /** 主令牌 / 可信代理身份：两条台账路由用它放行「不是 cookie 会话」的管理调用。 */
  const primaryFor = (req, proxyIdentity) =>
    Boolean(proxyIdentity?.ok || (!authDisabled && matchesPrimaryToken(bearerToken(req), token)));

  /**
   * 鉴权前的六条：login / session / logout / csrf / otp/redeem / sessions(+DELETE)。
   * 命中（响应已写）返回 true；否则 false 让 server 继续走通用鉴权链。
   */
  async function handleUnauthenticated(req, res, url, parts, method, proxyIdentity) {
    // POST /v1/web/login {token, totp?}：主令牌或已配对设备令牌换 session cookie
    // （每 IP 10 次/分；失败延迟 250 ms；设备令牌同口径签发 operator 会话，不重复要求 TOTP）
    if (method === "POST" && url.pathname === "/v1/web/login") {
      const ip = peerIp(req);
      if (webAuth.rateLimited(ip)) {
        throw new HttpError(429, "too many login attempts", "rate_limited");
      }
      const body = readJsonBody(req);
      const presented = typeof body.token === "string" ? body.token : "";
      const primaryOk = authDisabled || matchesPrimaryToken(presented, token);
      let device = null;
      if (!primaryOk && presented && typeof verifyDeviceToken === "function") {
        const deviceVerdict = verifyDeviceToken(presented);
        if (deviceVerdict?.ok) device = deviceVerdict.device;
      }
      const tokenOk = primaryOk || Boolean(device);
      const totpOk = primaryOk ? checkTotp(body.totp) : true;
      if (!tokenOk || !totpOk) {
        webAuth.limiter.fail(ip);
        log(tokenOk ? "web login rejected (totp)" : "web login rejected", ip);
        await sleep(loginFailureDelayMs);
        if (!tokenOk) throw new HttpError(401, "invalid token", "invalid_token");
        throw new HttpError(401, "invalid TOTP code", "bad_totp");
      }
      if (device) {
        webAuth.limiter.succeed(ip);
        log("web login", ip, "device");
        issueWebSession(req, res, { ip, reason: "device", principal: `device:${device.id}` });
        return true;
      }
      const verdict = webAuth.login({ token: presented, ip, ua: req.headers["user-agent"] ?? null, principal: "primary" });
      if (verdict.disabled) {
        json(res, 200, { ok: true, authDisabled: true, expiresAt: null });
        return true;
      }
      webAuth.limiter.succeed(ip);
      log("web login", ip);
      json(
        res,
        200,
        { ok: true, expiresAt: new Date(verdict.expiresAt).toISOString() },
        { "set-cookie": sessionCookie(verdict.session, { secure: isSecureRequest(req), maxAgeSeconds: webAuth.ttlSeconds }) },
      );
      return true;
    }

    // GET /v1/web/session：SPA 启动时问「我现在算不算登录」；无 cookie 时 Bearer 也算登录
    if (method === "GET" && url.pathname === "/v1/web/session") {
      const web = webAuth.session(webAuth.cookieValue(req));
      if (web.ok) {
        json(res, 200, { ok: true, sessionId: web.id ?? null, expiresAt: new Date(web.expiresAt).toISOString() });
        return true;
      }
      if (webAuth.authDisabled) {
        json(res, 200, { ok: true, expiresAt: null, authDisabled: true });
        return true;
      }
      if (token && matchesPrimaryToken(bearerToken(req), token)) {
        json(res, 200, { ok: true, expiresAt: null });
        return true;
      }
      json(res, 200, { ok: false, expiresAt: null });
      return true;
    }

    // POST /v1/web/logout：删会话 + 让 cookie 立即过期（cookie 鉴权下仍需 CSRF）
    if (method === "POST" && url.pathname === "/v1/web/logout") {
      const cookie = webAuth.cookieValue(req);
      const web = webAuth.session(cookie);
      if (web.ok && !webAuth.verifyCsrf(cookie, req.headers["x-pi-csrf"])) {
        throw new HttpError(403, "x-pi-csrf header required", "csrf");
      }
      webAuth.logout(cookie);
      json(res, 200, { ok: true }, { "set-cookie": clearSessionCookie({ secure: isSecureRequest(req) }) });
      return true;
    }

    // GET /v1/web/csrf：下发与 cookie 绑定的 CSRF token（double-submit）
    if (method === "GET" && url.pathname === "/v1/web/csrf") {
      const web = webAuth.session(webAuth.cookieValue(req));
      if (!web.ok) {
        if (webAuth.authDisabled) {
          json(res, 200, { csrf: null, authDisabled: true });
          return true;
        }
        throw new HttpError(401, "unauthorized", "unauthorized");
      }
      json(res, 200, { csrf: web.csrf, sessionId: web.id ?? null, expiresAt: new Date(web.expiresAt).toISOString() });
      return true;
    }

    // POST /v1/web/otp/redeem {code, totp?, sessionTtlMs?}：无鉴权但限速（每 IP 10 次/分）
    if (method === "POST" && url.pathname === "/v1/web/otp/redeem") {
      const ip = peerIp(req);
      if (otpRedeemLimited(ip)) throw new HttpError(429, "too many otp redeem attempts", "rate_limited");
      const body = readJsonBody(req);
      // TOTP 先于兑换：错码不能把一次性码消耗掉
      if (!checkTotp(body.totp)) {
        log("web otp redeem rejected (totp)", ip);
        throw new HttpError(401, "invalid TOTP code", "bad_totp");
      }
      const ttlMs = readSessionTtl(body.sessionTtlMs);
      const verdict = otpStore.redeem(typeof body.code === "string" ? body.code : "");
      if (!verdict.ok) {
        const [status, message, code] = {
          unknown: [400, "invalid or unknown code", "invalid_code"],
          meta_mismatch: [400, "invalid or unknown code", "invalid_code"],
          expired: [410, "code expired", "code_expired"],
          used: [410, "code already used", "code_used"],
          too_many: [429, "too many failed attempts", "too_many_attempts"],
        }[verdict.reason] ?? [400, "invalid or unknown code", "invalid_code"];
        log("web otp redeem failed", ip, verdict.reason);
        throw new HttpError(status, message, code);
      }
      issueWebSession(req, res, { ip, ttlMs, reason: "otp", principal: "primary" });
      return true;
    }

    // GET /v1/web/sessions：网页会话列表（cookie 会话，或主令牌 / 可信代理身份）
    if (method === "GET" && url.pathname === "/v1/web/sessions") {
      const out = handleWebSessionsList(req, {
        webAuth,
        ip: peerIp(req),
        secure: isSecureRequest(req),
        primary: primaryFor(req, proxyIdentity),
      });
      json(res, out.status, out.body, out.headers);
      return true;
    }

    // DELETE /v1/web/sessions/:id：吊销一条（cookie 会话需 x-pi-csrf；未知 id → 404）
    if (method === "DELETE" && parts[0] === "v1" && parts[1] === "web" && parts[2] === "sessions" && parts[3]) {
      const out = handleWebSessionRevoke(req, {
        webAuth,
        ip: peerIp(req),
        secure: isSecureRequest(req),
        params: { id: decodeURIComponent(parts[3]) },
        primary: primaryFor(req, proxyIdentity),
      });
      json(res, out.status, out.body, out.headers);
      return true;
    }

    return false;
  }

  /** 鉴权后的：POST /v1/web/otp（仅 loopback + 主令牌）。 */
  function handleAuthenticated(req, res, url, parts, method, auth) {
    if (method === "POST" && url.pathname === "/v1/web/otp") {
      if (!isLocalRequest(req)) throw new HttpError(403, "otp generation is local-only", "local_only");
      if (!auth.primary) throw new HttpError(403, "primary token required", "primary_token_required");
      if (otpCreateLimited(peerIp(req))) throw new HttpError(429, "too many otp requests", "rate_limited");
      const created = otpStore.create();
      log("web otp created", peerIp(req));
      json(res, 201, { code: created.code, expiresAt: new Date(created.expiresAt).toISOString() });
      return true;
    }
    return false;
  }

  return { handleUnauthenticated, handleAuthenticated };
}
