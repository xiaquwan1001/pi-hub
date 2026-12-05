#!/usr/bin/env node
/**
 * W1 接线的路由单测：真 http server 但只监听 127.0.0.1:0，不 spawn pi、不碰公网。
 * 覆盖：/v1/web/otp（仅 loopback + 主令牌）、/v1/web/otp/redeem（单次/失效码/可选会话 TTL）、
 * /v1/web/sessions 列表与吊销（404 语义）、TOTP 未设 env 跳过 / 设了必带、代理身份头缺 secret 被忽略。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-authwiring-"));
process.env.PI_HUB_CONFIG_DIR = tmp;
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_TOTP_SECRET;
delete process.env.PI_HUB_TRUST_PROXY;
delete process.env.PI_HUB_PROXY_SECRET;
delete process.env.PI_HUB_PROXY_CIDRS;
delete process.env.PI_HUB_PROXY_USER_HEADER;

const { createHubServer } = await import("../src/server.mjs");
const { base32Encode, totp } = await import("../src/totp.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

/** 每个场景一个 hub（TOTP / 代理配置在 createHubServer 时读 env，改 env 必须新建实例）。 */
async function withHub(fn) {
  const hub = createHubServer({ fetchJson: async () => ({}) });
  const address = await hub.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${address.port}`;
  try {
    await fn({ hub, base });
  } finally {
    await hub.close().catch(() => {});
  }
}

const post = (base, apiPath, body, headers = {}) =>
  fetch(base + apiPath, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body ?? {}),
  });
const get = (base, apiPath, headers = {}) => fetch(base + apiPath, { headers });
const del = (base, apiPath, headers = {}) => fetch(base + apiPath, { method: "DELETE", headers });
const bearer = (token) => ({ authorization: `Bearer ${token}` });
const setCookieOf = (res) => (res.headers.getSetCookie?.()[0] ?? res.headers.get("set-cookie") ?? "");

try {
  // ---------- 无 TOTP / 无代理：OTP + sessions ----------
  await withHub(async ({ hub, base }) => {
    let issuedSessionId = null;
    let issuedCookie = null;
    {
      const res = await post(base, "/v1/web/otp", {});
      check("/v1/web/otp 无主令牌 → 401", res.status === 401);
      await res.text();
      const wrong = await post(base, "/v1/web/otp", {}, bearer("wrong-token"));
      check("/v1/web/otp 错主令牌 → 401", wrong.status === 401);
      await wrong.text();
    }

    let created;
    {
      const res = await post(base, "/v1/web/otp", {}, bearer(hub.token));
      created = await res.json();
      check("/v1/web/otp 主令牌 → 201 + XXXX-XXXX 码", res.status === 201 && /^[0-9A-Z]{4}-[0-9A-Z]{4}$/.test(created.code ?? ""), JSON.stringify(created));
      check("码 TTL 是 2 min", Math.abs(Date.parse(created.expiresAt) - Date.now() - 120000) < 5000);
    }

    {
      const res = await post(base, "/v1/web/otp/redeem", { code: created.code });
      const body = await res.json();
      const setCookie = setCookieOf(res);
      check("redeem 首次 → 200 + session cookie", res.status === 200 && body.ok === true && /pihub_session=/.test(setCookie), JSON.stringify(body));
      const cookie = setCookie.split(";")[0];
      const listed = await (await get(base, "/v1/web/sessions", bearer(hub.token))).json();
      check("sessions 列表能看到刚兑换的会话", Array.isArray(listed.sessions) && listed.sessions.length === 1 && listed.sessions[0].expiresAt);
      const byCookie = await get(base, "/v1/web/sessions", { cookie });
      check("sessions 列表也接受 cookie", byCookie.status === 200);
      await byCookie.text();
      issuedCookie = cookie;
      issuedSessionId = listed.sessions[0].id;
    }

    {
      const res = await post(base, "/v1/web/otp/redeem", { code: created.code });
      const body = await res.json();
      check("redeem 二次 → 410 code_used", res.status === 410 && body.error?.code === "code_used", JSON.stringify(body));
    }
    {
      const res = await post(base, "/v1/web/otp/redeem", { code: "AAAA-AAAA" });
      const body = await res.json();
      check("redeem 未知码 → 400 invalid_code", res.status === 400 && body.error?.code === "invalid_code");
    }

    // 可选会话 TTL：只在 redeem 时作用于这一条会话，码本身仍是 2 min
    {
      const otp = await (await post(base, "/v1/web/otp", {}, bearer(hub.token))).json();
      const res = await post(base, "/v1/web/otp/redeem", { code: otp.code, sessionTtlMs: 60000 });
      const body = await res.json();
      const maxAge = /Max-Age=(\d+)/.exec(setCookieOf(res))?.[1];
      check("sessionTtlMs=60s 生效（expiresAt + cookie Max-Age）", res.status === 200 && Math.abs(Date.parse(body.expiresAt) - Date.now() - 60000) < 5000 && maxAge === "60", `maxAge=${maxAge}`);
    }
    {
      const otp = await (await post(base, "/v1/web/otp", {}, bearer(hub.token))).json();
      const bad = await post(base, "/v1/web/otp/redeem", { code: otp.code, sessionTtlMs: 1000 });
      check("sessionTtlMs 越界 → 400 invalid_session_ttl", bad.status === 400 && (await bad.json()).error?.code === "invalid_session_ttl");
      const retry = await post(base, "/v1/web/otp/redeem", { code: otp.code });
      check("越界 TTL 不消耗一次性码", retry.status === 200);
      await retry.text();
    }

    // sessions 404 语义 + 吊销
    {
      const unauth = await get(base, "/v1/web/sessions");
      check("GET /v1/web/sessions 无凭据 → 401", unauth.status === 401);
      await unauth.text();
      const unknown = await del(base, "/v1/web/sessions/deadbeef", bearer(hub.token));
      const unknownBody = await unknown.json();
      check("DELETE 未知会话 → 404 session_not_found", unknown.status === 404 && unknownBody.error?.code === "session_not_found");
      const before = await (await get(base, "/v1/web/sessions", bearer(hub.token))).json();
      const ok = await del(base, `/v1/web/sessions/${issuedSessionId}`, bearer(hub.token));
      check("DELETE 已知会话 → 200 {ok:true}", ok.status === 200 && (await ok.json()).ok === true);
      const after = await (await get(base, "/v1/web/sessions", bearer(hub.token))).json();
      check("吊销后列表少一条", after.sessions.length === before.sessions.length - 1 && !after.sessions.some((s) => s.id === issuedSessionId));
      const stale = await get(base, "/v1/web/sessions", { cookie: issuedCookie });
      check("被吊销的 cookie 不再能读会话列表", stale.status === 401);
      await stale.text();
    }

    // TOTP 未设 env：login 正常（向后兼容）
    {
      const res = await post(base, "/v1/web/login", { token: hub.token });
      check("未设 TOTP env 时 login 正常 → 200", res.status === 200 && (await res.json()).ok === true);
    }
  });

  // ---------- 设了 TOTP env：login/redeem 都必须带 code ----------
  {
    const secretBuffer = randomBytes(20);
    process.env.PI_HUB_TOTP_SECRET = base32Encode(secretBuffer);
    await withHub(async ({ hub, base }) => {
      {
        const res = await post(base, "/v1/web/login", { token: hub.token });
        const body = await res.json();
        check("设了 TOTP 但缺 code → 401 bad_totp", res.status === 401 && body.error?.code === "bad_totp", JSON.stringify(body));
      }
      {
        const res = await post(base, "/v1/web/login", { token: hub.token, totp: totp(secretBuffer) });
        check("带正确 TOTP → login 200", res.status === 200 && (await res.json()).ok === true);
      }
      {
        const otp = await (await post(base, "/v1/web/otp", {}, bearer(hub.token))).json();
        const noTotp = await post(base, "/v1/web/otp/redeem", { code: otp.code });
        check("redeem 缺 TOTP → 401 bad_totp", noTotp.status === 401 && (await noTotp.json()).error?.code === "bad_totp");
        // 上一步成功 login 已用掉当前步号，这里取下一步的码（±1 窗口内且未用过）
        const res = await post(base, "/v1/web/otp/redeem", { code: otp.code, totp: totp(secretBuffer, { now: Date.now() + 30000 }) });
        check("缺 TOTP 的尝试不消耗码，正确 TOTP 可兑换 → 200", res.status === 200 && (await res.json()).ok === true);
      }
    });
    delete process.env.PI_HUB_TOTP_SECRET;
  }

  // ---------- 代理可信身份：缺 secret 头被忽略 ----------
  {
    process.env.PI_HUB_TRUST_PROXY = "1";
    process.env.PI_HUB_PROXY_SECRET = "proxy-secret";
    await withHub(async ({ hub, base }) => {
      {
        const res = await get(base, "/v1/devices", { "x-pi-proxy-user": "alice@example" });
        check("代理头缺 secret → 被忽略（401）", res.status === 401);
        await res.text();
      }
      {
        const res = await get(base, "/v1/devices", { "x-pi-proxy-user": "alice@example", "x-pi-proxy-secret": "wrong" });
        check("代理 secret 不匹配 → 被忽略（401）", res.status === 401);
        await res.text();
      }
      {
        const res = await get(base, "/v1/devices", { "x-pi-proxy-user": "alice@example", "x-pi-proxy-secret": "proxy-secret" });
        const body = await res.json();
        check("代理 secret 命中 → 等价主令牌（200 + devices）", res.status === 200 && Array.isArray(body.devices));
        const sessions = await get(base, "/v1/web/sessions", { "x-pi-proxy-user": "alice@example", "x-pi-proxy-secret": "proxy-secret" });
        check("代理身份也可读 /v1/web/sessions", sessions.status === 200);
        await sessions.text();
      }
    });
    delete process.env.PI_HUB_TRUST_PROXY;
    delete process.env.PI_HUB_PROXY_SECRET;
  }
} catch (err) {
  failures += 1;
  console.log(`FAIL 异常退出 — ${err?.stack ?? err}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures === 0 ? "AUTH-WIRING: OK" : `AUTH-WIRING: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
