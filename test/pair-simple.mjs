#!/usr/bin/env node
/**
 * C1 的模块级 + 路由级自测（6 位码配对）。
 * 覆盖：TTL 5 min（注入时钟）、单次消费、错误码计数=5 锁定、token 形状、devices.json 只存
 * tokenSha256 且无 publicKeyPem、claim 响应不回显 token、每 IP 限速、默认 Bearer-only /
 * PI_HUB_REQUIRE_SIGNATURE=1 强制签名。全部用临时 PI_HUB_CONFIG_DIR，自清理。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-pairsimple-"));
process.env.PI_HUB_CONFIG_DIR = tmp;
process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
delete process.env.PI_HUB_NO_AUTH;
delete process.env.PI_HUB_REQUIRE_SIGNATURE;
delete process.env.PI_HUB_HOST;
delete process.env.PI_HUB_PORT;
// 阴性控制的前提：本文件跑的是明文 HTTP hub，TLS 必须真的关掉（继承来的证书路径会把它打开）。
delete process.env.PI_HUB_TLS_CERT;
delete process.env.PI_HUB_TLS_KEY;

const { PairingStore, PAIR_TTL_MS, requireSignature } = await import("../src/pairing.mjs");
const { createHubServer } = await import("../src/server.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const sha256hex = (data) => createHash("sha256").update(data).digest("hex");
const newToken = () => randomBytes(32).toString("base64url");
const validBody = (overrides = {}) => ({
  name: "HUAWEI ELS-AN00",
  platform: "android",
  token: newToken(),
  code: "123456",
  ...overrides,
});

/** 断言 PairingError 的 status/code，返回错误对象。 */
function expectError(fn, status, code) {
  try {
    fn();
  } catch (err) {
    return { ok: err.status === status && err.code === code, status: err.status, code: err.code, message: err.message };
  }
  return { ok: false, status: null, code: null, message: "no throw" };
}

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
const bearer = (token) => ({ authorization: `Bearer ${token}` });

try {
  // ---------- 模块级：注入时钟 ----------
  {
    let clock = Date.UTC(2026, 0, 1, 0, 0, 0);
    const store = new PairingStore({ configDir: path.join(tmp, "clock"), now: () => clock });
    const created = store.createCode();
    check("createCode 回 6 位数字（允许前导 0）", /^\d{6}$/.test(created.code), `code=${created.code}`);
    check("TTL = 5 min", Date.parse(created.expiresAt) - clock === PAIR_TTL_MS, `ttl=${Date.parse(created.expiresAt) - clock}`);
    check("PAIR_TTL_MS = 300000", PAIR_TTL_MS === 5 * 60 * 1000);

    clock += PAIR_TTL_MS - 1;
    const claim = store.claimCode(validBody({ code: created.code }));
    check("TTL 内可兑换 → ok + deviceId", claim.ok === true && typeof claim.deviceId === "string", JSON.stringify(claim));
    check("claim 响应不回显 token", !JSON.stringify(claim).includes("token"));
    const replay = expectError(() => store.claimCode(validBody({ code: created.code })), 409, "code_used");
    check("同一码二次兑换 → 409 code_used", replay.ok, `status=${replay.status} code=${replay.code}`);

    const expiring = store.createCode();
    clock += PAIR_TTL_MS + 1;
    const expired = expectError(() => store.claimCode(validBody({ code: expiring.code })), 410, "code_expired");
    check("过期码 → 410 code_expired", expired.ok, `status=${expired.status} code=${expired.code}`);
  }

  // ---------- 模块级：校验顺序与字段形状 ----------
  {
    const store = new PairingStore({ configDir: path.join(tmp, "shape"), now: () => Date.now() });
    const first = store.createCode();

    const badName = expectError(() => store.claimCode(validBody({ code: first.code, name: "  " })), 400, "invalid_name");
    check("空 name → 400 invalid_name", badName.ok, `${badName.status}/${badName.code}`);
    const badName2 = expectError(
      () => store.claimCode(validBody({ code: first.code, name: "x".repeat(65) })),
      400,
      "invalid_name",
    );
    check("name 超 64 → 400 invalid_name", badName2.ok, `${badName2.status}/${badName2.code}`);
    const badPlatform = expectError(
      () => store.claimCode(validBody({ code: first.code, platform: "" })),
      400,
      "invalid_platform",
    );
    check("空 platform → 400 invalid_platform", badPlatform.ok, `${badPlatform.status}/${badPlatform.code}`);

    for (const badToken of ["", "a".repeat(42), "a".repeat(44), `${"a".repeat(42)}!`]) {
      const verdict = expectError(
        () => store.claimCode(validBody({ code: first.code, token: badToken })),
        400,
        "invalid_token",
      );
      check(`token 形状非法（len=${badToken.length}）→ 400 invalid_token`, verdict.ok, `${verdict.status}/${verdict.code}`);
    }

    const badCode = expectError(() => store.claimCode(validBody({ code: "12345" })), 400, "invalid_code");
    check("code 形状非法 → 400 invalid_code", badCode.ok, `${badCode.status}/${badCode.code}`);
  }

  // ---------- 模块级：错误码失败计数 = 5 锁定 ----------
  {
    const store = new PairingStore({ configDir: path.join(tmp, "unknown"), now: () => Date.now() });
    const codes = [];
    for (let i = 0; i < 4; i += 1) {
      const verdict = expectError(() => store.claimCode(validBody({ code: "000001" })), 401, "invalid_code");
      codes.push(`${verdict.status}/${verdict.code}`);
    }
    check("未知码前 4 次 → 401 invalid_code", codes.every((c) => c === "401/invalid_code"), codes.join(","));
    const locked = expectError(() => store.claimCode(validBody({ code: "000001" })), 429, "code_locked");
    check("未知码第 5 次 → 429 code_locked", locked.ok, `${locked.status}/${locked.code}`);
  }
  {
    const store = new PairingStore({ configDir: path.join(tmp, "record-lock"), now: () => Date.now() });
    const created = store.createCode();
    for (let i = 0; i < 5; i += 1) {
      expectError(() => store.claimCode(validBody({ code: created.code, token: "short" })), 400, "invalid_token");
    }
    const locked = expectError(() => store.claimCode(validBody({ code: created.code })), 429, "code_locked");
    check("同一已知码失败 5 次后 → 429 code_locked", locked.ok, `${locked.status}/${locked.code}`);
  }

  // ---------- 模块级：同时未消费码上限 8 ----------
  {
    const store = new PairingStore({ configDir: path.join(tmp, "max"), now: () => Date.now() });
    for (let i = 0; i < 8; i += 1) store.createCode();
    const verdict = expectError(() => store.createCode(), 429, "too_many_codes");
    check("第 9 个未消费码 → 429 too_many_codes", verdict.ok, `${verdict.status}/${verdict.code}`);
  }

  // ---------- 模块级：每 IP 限速（生成 10 次/分、兑换 10 次/分，各自独立桶） ----------
  {
    const store = new PairingStore({ configDir: path.join(tmp, "rate"), now: () => Date.now() });
    const codeHits = Array.from({ length: 11 }, () => store.codeRateLimited("10.0.0.7"));
    check(
      "codeRateLimited：前 10 次放行、第 11 次限速",
      codeHits.slice(0, 10).every((v) => v === false) && codeHits[10] === true,
      codeHits.map((v) => (v ? "1" : "0")).join(""),
    );
    const claimHits = Array.from({ length: 11 }, () => store.redeemRateLimited("10.0.0.7"));
    check(
      "redeemRateLimited：前 10 次放行、第 11 次限速（与生成桶分开）",
      claimHits.slice(0, 10).every((v) => v === false) && claimHits[10] === true,
      claimHits.map((v) => (v ? "1" : "0")).join(""),
    );
    check("另一个 IP 不受影响", store.redeemRateLimited("10.0.0.8") === false);
  }

  // ---------- 模块级：签名开关 ----------
  check("默认不要求签名", requireSignature({}) === false);
  check("PI_HUB_REQUIRE_SIGNATURE=1 才要求签名", requireSignature({ PI_HUB_REQUIRE_SIGNATURE: "1" }) === true);

  // ---------- 路由级：默认 Bearer-only 链路 ----------
  await withHub(async ({ hub, base }) => {
    const noToken = await post(base, "/v1/pair/code", {});
    check("/v1/pair/code 无主令牌 → 401", noToken.status === 401, `status=${noToken.status}`);
    await noToken.text();

    const createdRes = await post(base, "/v1/pair/code", {}, bearer(hub.token));
    const created = await createdRes.json();
    check(
      "/v1/pair/code 主令牌 → 201 + 6 位码 + expiresAt",
      createdRes.status === 201 && /^\d{6}$/.test(created.code ?? "") && Number.isFinite(Date.parse(created.expiresAt)),
      JSON.stringify(created),
    );

    const token = newToken();
    const claimRes = await post(base, "/v1/pair/claim", { name: "测试机", platform: "android", token, code: created.code });
    const claimed = await claimRes.json();
    check(
      "/v1/pair/claim → 200 {ok,deviceId,deviceName}",
      claimRes.status === 200 && claimed.ok === true && typeof claimed.deviceId === "string" && claimed.deviceName === "测试机",
      JSON.stringify(claimed),
    );
    check("claim 响应正文不含 token", !JSON.stringify(claimed).includes(token));
    check(
      "TLS 关时 claim 响应无 tlsFingerprint 键（阴性控制）",
      !Object.prototype.hasOwnProperty.call(claimed, "tlsFingerprint"),
      JSON.stringify(claimed),
    );

    const replayRes = await post(base, "/v1/pair/claim", { name: "测试机2", platform: "android", token: newToken(), code: created.code });
    const replay = await replayRes.json();
    check("同码二次 claim → 409 code_used", replayRes.status === 409 && replay.error?.code === "code_used", JSON.stringify(replay));

    const sessions = await get(base, "/v1/sessions", bearer(token));
    check("只带 Bearer（无任何 x-pi-* 头）GET /v1/sessions → 200", sessions.status === 200, `status=${sessions.status}`);
    await sessions.text();

    const devices = await get(base, "/v1/devices", bearer(hub.token));
    const listed = (await devices.json()).devices.find((d) => d.id === claimed.deviceId);
    check("/v1/devices 能看到 code 设备（source 不对外，lastSeenAt 被 touch）", Boolean(listed) && typeof listed.lastSeenAt === "string", JSON.stringify(listed));

    const raw = fs.readFileSync(path.join(tmp, "devices.json"), "utf8");
    const parsed = JSON.parse(raw);
    const stored = (parsed.devices ?? []).find((d) => d.id === claimed.deviceId);
    const mode = fs.statSync(path.join(tmp, "devices.json")).mode & 0o777;
    check(
      "devices.json 0600 / version 1 / 只存 tokenSha256",
      mode === 0o600 && parsed.version === 1 && stored?.tokenSha256 === sha256hex(token) && !raw.includes(token),
      `mode=${mode.toString(8)}`,
    );
    check(
      "code 设备无 publicKeyPem 且 source=code",
      stored !== undefined && !("publicKeyPem" in stored) && stored.source === "code",
      JSON.stringify(stored && Object.keys(stored)),
    );

    // 每 IP 限速（兑换）：已用 2 次，再打 8 次到 10，第 11 次 429
    const limited = [];
    for (let i = 0; i < 9; i += 1) {
      const res = await post(base, "/v1/pair/claim", { name: "x", platform: "android", token: newToken(), code: created.code });
      limited.push(res.status);
      await res.text();
    }
    const blocked = await post(base, "/v1/pair/claim", { name: "x", platform: "android", token: newToken(), code: created.code });
    const blockedBody = await blocked.json();
    check(
      "claim 每 IP 10 次/分 → 第 11 次 429 rate_limited",
      blocked.status === 429 && blockedBody.error?.code === "rate_limited",
      `statuses=${limited.join(",")} last=${blocked.status}/${blockedBody.error?.code}`,
    );
  });

  // ---------- 路由级：PI_HUB_REQUIRE_SIGNATURE=1 回到旧口径 ----------
  {
    process.env.PI_HUB_REQUIRE_SIGNATURE = "1";
    await withHub(async ({ hub, base }) => {
      const created = await (await post(base, "/v1/pair/code", {}, bearer(hub.token))).json();
      const token = newToken();
      const claimRes = await post(base, "/v1/pair/claim", {
        name: "强制签名机",
        platform: "android",
        token,
        code: created.code,
      });
      check("强制签名模式下 claim 仍可完成（配对本身不需要签名）", claimRes.status === 200, `status=${claimRes.status}`);
      await claimRes.text();
      const sessions = await get(base, "/v1/sessions", bearer(token));
      const body = await sessions.json();
      check(
        "PI_HUB_REQUIRE_SIGNATURE=1：只带 Bearer → 401 bad_signature",
        sessions.status === 401 && body.error?.code === "bad_signature",
        `status=${sessions.status} code=${body.error?.code}`,
      );
    });
    delete process.env.PI_HUB_REQUIRE_SIGNATURE;
  }
} catch (err) {
  failures += 1;
  console.log(`FAIL 未捕获异常 — ${err?.stack ?? err}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures === 0 ? "PAIR-SIMPLE: OK" : `PAIR-SIMPLE: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
