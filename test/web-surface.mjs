#!/usr/bin/env node
/**
 * /v1/web/* 收编回归（decouple-r1 S2）：8 条路由从 server.mjs 搬进 src/web-surface.mjs 后行为不变。
 * 真 http server 但只监听 127.0.0.1:0，不 spawn pi、不碰公网；/v1/update 等网络取数不在本测试范围。
 * 覆盖：一次性码生成（仅 loopback + 主令牌 + 限速）/ 兑换（TTL、错误码、重放）/ 会话台账吊销。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-websurface-"));
process.env.PI_HUB_CONFIG_DIR = tmp;
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_WEB;
delete process.env.PI_HUB_WEB_ROOT;

const { createHubServer } = await import("../src/server.mjs");

const fakeFetchJson = async () => ({ tag_name: "v0.0.0" });
const hub = createHubServer({ fetchJson: fakeFetchJson });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const bearer = { authorization: `Bearer ${hub.token}` };
const jsonHeaders = (extra = {}) => ({ "content-type": "application/json", ...extra });

async function login(token) {
  const res = await fetch(`${base}/v1/web/login`, { method: "POST", headers: jsonHeaders(), body: JSON.stringify({ token }) });
  const setCookie = res.headers.getSetCookie?.()[0] ?? res.headers.get("set-cookie") ?? "";
  return { res, body: await res.json(), cookie: setCookie.split(";")[0] };
}

const cookieOf = (setCookie) => (setCookie.split(";")[0] ?? "");

try {
  // ---------- POST /v1/web/otp（鉴权后相位） ----------
  {
    const unauth = await fetch(`${base}/v1/web/otp`, { method: "POST", headers: jsonHeaders(), body: "{}" });
    const body = await unauth.json();
    check("无凭据生成 OTP → 401 unauthorized", unauth.status === 401 && body.error?.code === "unauthorized", `status=${unauth.status}`);
  }

  const created = await fetch(`${base}/v1/web/otp`, { method: "POST", headers: jsonHeaders(bearer), body: "{}" });
  const createdBody = await created.json();
  check("主令牌生成 OTP → 201 + code/expiresAt", created.status === 201 && /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/.test(createdBody.code ?? "") && Number.isFinite(Date.parse(createdBody.expiresAt)), JSON.stringify(createdBody));
  const otpCode = createdBody.code;

  const loginRes = await login(hub.token);
  check("主令牌登录 → cookie（后续要当「非主令牌」用）", loginRes.res.status === 200 && loginRes.cookie.startsWith("pihub_session="));
  const cookieOnly = { cookie: loginRes.cookie };

  {
    const csrf = (await (await fetch(`${base}/v1/web/csrf`, { headers: cookieOnly })).json()).csrf;
    const res = await fetch(`${base}/v1/web/otp`, {
      method: "POST",
      headers: jsonHeaders({ ...cookieOnly, "x-pi-csrf": csrf }),
      body: "{}",
    });
    const body = await res.json();
    check("cookie（非主令牌）生成 OTP → 403 primary_token_required", res.status === 403 && body.error?.code === "primary_token_required", `status=${res.status} ${JSON.stringify(body)}`);
  }

  // ---------- POST /v1/web/otp/redeem ----------
  {
    const res = await fetch(`${base}/v1/web/otp/redeem`, { method: "POST", headers: jsonHeaders(), body: JSON.stringify({ code: "NOPE-NOPE" }) });
    const body = await res.json();
    check("未知码兑换 → 400 invalid_code", res.status === 400 && body.error?.code === "invalid_code", `status=${res.status}`);
  }
  {
    const res = await fetch(`${base}/v1/web/otp/redeem`, { method: "POST", headers: jsonHeaders(), body: JSON.stringify({ code: otpCode, sessionTtlMs: 1000 }) });
    const body = await res.json();
    check("非法 sessionTtlMs → 400 invalid_session_ttl（码不被消耗）", res.status === 400 && body.error?.code === "invalid_session_ttl", `status=${res.status}`);
  }
  const redeemed = await fetch(`${base}/v1/web/otp/redeem`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ code: otpCode, sessionTtlMs: 120000 }),
  });
  const redeemedBody = await redeemed.json();
  const redeemedCookie = cookieOf(redeemed.headers.getSetCookie?.()[0] ?? redeemed.headers.get("set-cookie") ?? "");
  const ttlMs = Date.parse(redeemedBody.expiresAt) - Date.now();
  check("兑换成功 → 200 ok + session cookie", redeemed.status === 200 && redeemedBody.ok === true && redeemedCookie.startsWith("pihub_session="), JSON.stringify(redeemedBody));
  check("sessionTtlMs 生效（≈120s）", ttlMs > 110000 && ttlMs <= 125000, `${ttlMs}ms`);
  const otpSession = await fetch(`${base}/v1/web/session`, { headers: { cookie: redeemedCookie } });
  const otpSessionBody = await otpSession.json();
  check("兑换出的 cookie 可查会话 → ok:true", otpSession.status === 200 && otpSessionBody.ok === true);
  {
    const replay = await fetch(`${base}/v1/web/otp/redeem`, { method: "POST", headers: jsonHeaders(), body: JSON.stringify({ code: otpCode }) });
    const body = await replay.json();
    check("同一码重放 → 410 code_used", replay.status === 410 && body.error?.code === "code_used", `status=${replay.status}`);
  }

  // ---------- GET/DELETE /v1/web/sessions ----------
  {
    const noAuth = await fetch(`${base}/v1/web/sessions`, { method: "DELETE" });
    const body = await noAuth.json();
    check("DELETE 无凭据 → 401 (surface 不越权)", noAuth.status === 401 && body.error?.code === "unauthorized", `status=${noAuth.status}`);
  }

  const list = await fetch(`${base}/v1/web/sessions`, { headers: bearer });
  const listBody = await list.json();
  check("主令牌列会话台账 → 200 + sessions[]", list.status === 200 && Array.isArray(listBody.sessions) && listBody.sessions.length >= 2, JSON.stringify(listBody).slice(0, 120));
  const loginCurrent = (await (await fetch(`${base}/v1/web/sessions`, { headers: cookieOnly })).json()).currentId;
  const victim = listBody.sessions.find((s) => s.id && s.id !== loginCurrent)?.id;

  {
    const revoke = await fetch(`${base}/v1/web/sessions/${encodeURIComponent(victim)}`, { method: "DELETE", headers: bearer });
    const body = await revoke.json();
    check("主令牌吊销会话 → 200 ok", revoke.status === 200 && body.ok === true, `status=${revoke.status}`);
    const again = await fetch(`${base}/v1/web/sessions/${encodeURIComponent(victim)}`, { method: "DELETE", headers: bearer });
    const againBody = await again.json();
    check("重复吊销未知 id → 404 session_not_found", again.status === 404 && againBody.error?.code === "session_not_found", `status=${again.status}`);
  }

  {
    // cookie 会话吊销自己：需要 x-pi-csrf，成功后下发清理 cookie
    const csrfRes = await fetch(`${base}/v1/web/csrf`, { headers: cookieOnly });
    const csrfBody = await csrfRes.json();
    const self = await fetch(`${base}/v1/web/sessions`, { headers: cookieOnly });
    const selfId = (await self.json()).currentId;
    const noCsrf = await fetch(`${base}/v1/web/sessions/${encodeURIComponent(selfId)}`, { method: "DELETE", headers: cookieOnly });
    const noCsrfBody = await noCsrf.json();
    check("cookie 吊销自己缺 CSRF → 403 csrf", noCsrf.status === 403 && noCsrfBody.error?.code === "csrf", `status=${noCsrf.status}`);
    const revoke = await fetch(`${base}/v1/web/sessions/${encodeURIComponent(selfId)}`, {
      method: "DELETE",
      headers: { ...cookieOnly, "x-pi-csrf": csrfBody.csrf },
    });
    const clearCookie = revoke.headers.getSetCookie?.()[0] ?? revoke.headers.get("set-cookie") ?? "";
    check("cookie + CSRF 吊销自己 → 200 + Max-Age=0", revoke.status === 200 && /Max-Age=0/.test(clearCookie), `status=${revoke.status}`);
  }

  // ---------- 生成限速（放最后：消耗本 IP 额度） ----------
  {
    let saw429 = false;
    for (let i = 0; i < 12 && !saw429; i += 1) {
      const attempt = await fetch(`${base}/v1/web/otp`, { method: "POST", headers: jsonHeaders(bearer), body: "{}" });
      await attempt.text();
      saw429 = attempt.status === 429;
    }
    check("OTP 生成每 IP 10 次/分 → 429", saw429);
  }
} catch (err) {
  failures += 1;
  console.log(`FAIL 异常退出 — ${err?.stack ?? err}`);
} finally {
  await hub.close().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures === 0 ? "WEB-SURFACE: OK" : `WEB-SURFACE: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
