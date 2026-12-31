#!/usr/bin/env node
/**
 * F-1：6 位配对码 → claim 设备令牌 → POST /v1/web/login 换 Web Cookie。
 * 覆盖：有效设备令牌换 Cookie（operator 同口径、启用 TOTP 时设备令牌不重复要求 TOTP）、
 * 未知/已吊销设备令牌统一 401 invalid_token（不泄露细节）、设备吊销后拒绝重新换 Cookie。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-webdevice-"));
process.env.PI_HUB_CONFIG_DIR = tmp;
process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
process.env.PI_HUB_TOTP_SECRET = "JBSWY3DPEHPK3PXP";
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_REQUIRE_SIGNATURE;
delete process.env.PI_HUB_HOST;
delete process.env.PI_HUB_PORT;
delete process.env.PI_HUB_TLS_CERT;
delete process.env.PI_HUB_TLS_KEY;

const { createHubServer } = await import("../src/server.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const newToken = () => randomBytes(32).toString("base64url");

const hub = createHubServer({ fetchJson: async () => ({}) });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const post = (apiPath, body, headers = {}) =>
  fetch(base + apiPath, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body ?? {}),
  });
const bearer = { authorization: `Bearer ${hub.token}` };
const cookieOf = (res) => (res.headers.getSetCookie?.()[0] ?? res.headers.get("set-cookie") ?? "");

try {
  // 1) 6 位码 → claim
  const codeRes = await post("/v1/pair/code", {}, bearer);
  const codeBody = await codeRes.json();
  check("主令牌生成 6 位配对码 → 201", codeRes.status === 201 && /^\d{6}$/.test(codeBody.code ?? ""), JSON.stringify(codeBody));

  const deviceToken = newToken();
  const claimRes = await post("/v1/pair/claim", {
    code: codeBody.code,
    name: "Web Pairing Test",
    platform: "android",
    token: deviceToken,
  });
  const claimed = await claimRes.json();
  check(
    "6 位码 claim → 200 deviceId（不回显 token）",
    claimRes.status === 200 && typeof claimed.deviceId === "string" && !JSON.stringify(claimed).includes(deviceToken),
    JSON.stringify(claimed),
  );

  // 2) 设备令牌换 Web Cookie（启用 TOTP 时不重复要求 TOTP；operator 同口径）
  const loginRes = await post("/v1/web/login", { token: deviceToken });
  const loginBody = await loginRes.json();
  const setCookie = cookieOf(loginRes);
  const sessionValue = setCookie.split(";")[0].replace(/^pihub_session=/, "");
  check(
    "设备令牌 /v1/web/login → 200 + HttpOnly/SameSite Http cookie",
    loginRes.status === 200 && loginBody.ok === true && /^pihub_session=[A-Za-z0-9_-]{43}/.test(setCookie) && /HttpOnly/.test(setCookie) && /SameSite=Strict/.test(setCookie),
    JSON.stringify(loginBody),
  );
  check("设备登录未因 PI_HUB_TOTP_SECRET 被要求 TOTP", loginBody.ok === true && !loginBody.error);

  const sessionRes = await fetch(`${base}/v1/web/session`, { headers: { cookie: `pihub_session=${sessionValue}` } });
  const sessionBody = await sessionRes.json();
  check("设备令牌换出的 Cookie 可查会话 → ok:true", sessionRes.status === 200 && sessionBody.ok === true, JSON.stringify(sessionBody));

  const opsAuth = JSON.parse(fs.readFileSync(path.join(tmp, "ops-auth.json"), "utf8"));
  const clientKey = createHash("sha256").update(sessionValue).digest("hex");
  check(
    "设备令牌会话按 OTP 同口径登记 operator（ops-auth.json 有未撤销 clientKey）",
    opsAuth.clients?.[clientKey] && opsAuth.clients[clientKey].revokedAt === null,
    JSON.stringify(opsAuth.clients?.[clientKey] ?? null),
  );

  // 阴性控制：主令牌在启用 TOTP 时缺 TOTP 仍须被拒（证明上一步不是 TOTP 被停用）
  const primaryNoTotp = await post("/v1/web/login", { token: hub.token });
  const primaryNoTotpBody = await primaryNoTotp.json();
  check(
    "启用 TOTP 时主令牌缺 TOTP → 401 bad_totp（阴性控制）",
    primaryNoTotp.status === 401 && primaryNoTotpBody.error?.code === "bad_totp",
    `${primaryNoTotp.status}/${primaryNoTotpBody.error?.code}`,
  );

  // 3) 未知设备令牌拒绝且不泄露细节
  const unknownRes = await post("/v1/web/login", { token: newToken() });
  const unknownBody = await unknownRes.json();
  check(
    "未知设备令牌 → 401 invalid_token（不泄露细节）",
    unknownRes.status === 401 && unknownBody.error?.code === "invalid_token" && !JSON.stringify(unknownBody).includes("device_revoked"),
    JSON.stringify(unknownBody),
  );

  // 4) 吊销后拒绝
  const revokeRes = await fetch(`${base}/v1/devices/${encodeURIComponent(claimed.deviceId)}`, { method: "DELETE", headers: bearer });
  const revoked = await revokeRes.json();
  check("DELETE /v1/devices/:id 吊销设备 → 200 revoked:true", revokeRes.status === 200 && revoked.device?.revoked === true, JSON.stringify(revoked));

  const revokedLogin = await post("/v1/web/login", { token: deviceToken });
  const revokedLoginBody = await revokedLogin.json();
  check(
    "已吊销设备令牌换 Cookie → 401 invalid_token（不区分 unknown/revoked）",
    revokedLogin.status === 401 && revokedLoginBody.error?.code === "invalid_token" && !JSON.stringify(revokedLoginBody).includes("device_revoked"),
    JSON.stringify(revokedLoginBody),
  );
} catch (err) {
  failures += 1;
  console.log(`FAIL 异常退出 — ${err?.stack ?? err}`);
} finally {
  await hub.close().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures === 0 ? "WEB-DEVICE-LOGIN: OK" : `WEB-DEVICE-LOGIN: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
