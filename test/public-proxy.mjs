#!/usr/bin/env node
/**
 * 公网模式（Tailscale 不可用时的 TLS 反代）鉴权硬化：
 *   1) 本地反代不能冒充「本机 CLI」穿透 `/v1/pair/*`、`/v1/web/otp`
 *   2) `PI_HUB_TRUST_FORWARDED_FOR=1` 时按 x-forwarded-for 首跳分桶（否则全世界共用一个限速桶）
 *   3) `PI_HUB_PAIR_MAX_PENDING` 封顶无鉴权的配对申请（公网匿名可写）
 * 全程只监听 127.0.0.1:0，不 spawn pi、不碰公网。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { generateKeyPairSync } from "node:crypto";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-pubproxy-"));
process.env.PI_HUB_CONFIG_DIR = tmp;
process.env.PI_HUB_NO_AUTH = "1";
delete process.env.PI_HUB_TRUST_FORWARDED_FOR;
delete process.env.PI_HUB_PAIR_MAX_PENDING;
delete process.env.PI_HUB_TRUST_PROXY;
delete process.env.PI_HUB_PROXY_CIDRS;

const { hasForwardedHeaders, isLocalRequest, parseTrustProxyEnv, resolveClientIp } = await import(
  "../src/proxy-auth.mjs"
);
const { createHubServer } = await import("../src/server.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const pubKey = (() => {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return publicKey.export({ type: "spki", format: "der" }).toString("base64");
})();

// ---------- 1. 纯函数：resolveClientIp ----------
const fakeReq = (peer, headers = {}) => ({ socket: { remoteAddress: peer }, headers });

{
  const off = parseTrustProxyEnv({});
  check("默认不采信 x-forwarded-for", resolveClientIp(fakeReq("127.0.0.1", { "x-forwarded-for": "8.8.8.8" }), off) === "127.0.0.1");

  const on = parseTrustProxyEnv({ PI_HUB_TRUST_FORWARDED_FOR: "1" });
  check(
    "开启后：可信对端 → 取 xff 地址",
    resolveClientIp(fakeReq("127.0.0.1", { "x-forwarded-for": "8.8.8.8" }), on) === "8.8.8.8",
  );
  check(
    "开启后：多跳取最右一跳（左边可被客户端伪造）",
    resolveClientIp(fakeReq("127.0.0.1", { "x-forwarded-for": "1.2.3.4, 8.8.8.8" }), on) === "8.8.8.8",
  );
  check(
    "开启后：客户端伪造的最左地址不生效",
    resolveClientIp(fakeReq("127.0.0.1", { "x-forwarded-for": "9.9.9.9, 203.0.113.50" }), on) === "203.0.113.50",
  );
  check(
    "开启后：IPv4-mapped 与空白归一化",
    resolveClientIp(fakeReq("::ffff:127.0.0.1", { "x-forwarded-for": "  9.9.9.9 " }), on) === "9.9.9.9",
  );
  check(
    "开启后：不可信对端 → 忽略 xff（防伪造）",
    resolveClientIp(fakeReq("203.0.113.9", { "x-forwarded-for": "8.8.8.8" }), on) === "203.0.113.9",
  );
  check(
    "开启后：xff 非法值 → 回退对端",
    resolveClientIp(fakeReq("127.0.0.1", { "x-forwarded-for": "not-an-ip" }), on) === "127.0.0.1",
  );
  check("没带 xff → 对端", resolveClientIp(fakeReq("127.0.0.1"), on) === "127.0.0.1");

  const narrowed = parseTrustProxyEnv({ PI_HUB_TRUST_FORWARDED_FOR: "1", PI_HUB_PROXY_CIDRS: "10.0.0.0/8" });
  check(
    "开启后：对端不在 PI_HUB_PROXY_CIDRS → 不采信 xff",
    resolveClientIp(fakeReq("127.0.0.1", { "x-forwarded-for": "8.8.8.8" }), narrowed) === "127.0.0.1",
  );
}

// ---------- 2. 纯函数：isLocalRequest ----------
check("回环且无代理头 → 本机直连", isLocalRequest(fakeReq("127.0.0.1")) === true);
check("回环 + x-forwarded-for → 不是本机直连", isLocalRequest(fakeReq("127.0.0.1", { "x-forwarded-for": "1.2.3.4" })) === false);
check("回环 + x-forwarded-proto → 不是本机直连", isLocalRequest(fakeReq("127.0.0.1", { "x-forwarded-proto": "https" })) === false);
check("回环 + forwarded → 不是本机直连", isLocalRequest(fakeReq("127.0.0.1", { forwarded: "for=1.2.3.4" })) === false);
check("非回环 → 不是本机直连", isLocalRequest(fakeReq("203.0.113.9")) === false);
check("hasForwardedHeaders 不误判普通头", hasForwardedHeaders({ "user-agent": "x", "content-type": "application/json" }) === false);

// ---------- 3. 真 server ----------
async function withServer(env, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const hub = createHubServer();
  const addr = await hub.listen({ port: 0, host: "127.0.0.1" });
  try {
    return await fn(addr.port);
  } finally {
    await hub.close?.();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function request(port, { method = "GET", path: p = "/", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: p, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () =>
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }),
      );
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

const jsonBody = (obj) => {
  const text = JSON.stringify(obj);
  return { "content-type": "application/json", "content-length": Buffer.byteLength(text) };
};

await withServer({}, async (port) => {
  const plain = await request(port, { path: "/v1/pair/pending" });
  check("本机直连 → /v1/pair/pending 可达", plain.status === 200, `status=${plain.status}`);

  const proxied = await request(port, { path: "/v1/pair/pending", headers: { "x-forwarded-for": "1.2.3.4" } });
  check("本地反代带 xff → 403 local_only（不能冒充 CLI）", proxied.status === 403, `status=${proxied.status}`);
  check("403 带 local_only 码", (() => {
    try {
      return JSON.parse(proxied.body)?.error?.code === "local_only";
    } catch {
      return false;
    }
  })(), proxied.body.slice(0, 90));

  const proxiedProto = await request(port, { path: "/v1/pair/pending", headers: { "x-forwarded-proto": "https" } });
  check("只带 x-forwarded-proto 也拦住", proxiedProto.status === 403, `status=${proxiedProto.status}`);

  const otpPlain = await request(port, { method: "POST", path: "/v1/web/otp", headers: jsonBody({}), body: "{}" });
  check("本机直连 → /v1/web/otp 可达", otpPlain.status === 201, `status=${otpPlain.status}`);

  const otpProxied = await request(port, {
    method: "POST",
    path: "/v1/web/otp",
    headers: { "x-forwarded-for": "1.2.3.4", ...jsonBody({}) },
    body: "{}",
  });
  check("本地反代带 xff → /v1/web/otp 403", otpProxied.status === 403, `status=${otpProxied.status}`);
});

// ---------- 4. 待批准表封顶 ----------
await withServer({ PI_HUB_PAIR_MAX_PENDING: "2" }, async (port) => {
  const create = () =>
    request(port, {
      method: "POST",
      path: "/v1/pair/request",
      headers: jsonBody({ name: "test-dev", platform: "test", publicKey: pubKey }),
      body: JSON.stringify({ name: "test-dev", platform: "test", publicKey: pubKey }),
    });
  const a = await create();
  const b = await create();
  const c = await create();
  check("前两个配对申请成功", a.status === 201 && b.status === 201, `a=${a.status} b=${b.status}`);
  check("超出上限 → 429", c.status === 429, `status=${c.status}`);
  check("429 带 pair_queue_full", (() => {
    try {
      return JSON.parse(c.body)?.error?.code === "pair_queue_full";
    } catch {
      return false;
    }
  })(), c.body.slice(0, 110));
});

// ---------- 5. 限速按真实客户端分桶 ----------
await withServer({ PI_HUB_TRUST_FORWARDED_FOR: "1", PI_HUB_PAIR_MAX_PENDING: "64" }, async (port) => {
  const create = (xff) =>
    request(port, {
      method: "POST",
      path: "/v1/pair/request",
      headers: { "x-forwarded-for": xff, ...jsonBody({ name: "t", platform: "t", publicKey: pubKey }) },
      body: JSON.stringify({ name: "t", platform: "t", publicKey: pubKey }),
    });
  let lastA = 0;
  for (let i = 0; i < 11; i += 1) lastA = (await create("203.0.113.7")).status;
  check("同一客户端第 11 次 → 429 rate_limited（桶按 xff 走）", lastA === 429, `status=${lastA}`);
  const other = await create("203.0.113.8");
  check("另一个客户端不受影响 → 201", other.status === 201, `status=${other.status}`);
});

await withServer({ PI_HUB_TRUST_FORWARDED_FOR: "0" }, async (port) => {
  const create = (xff) =>
    request(port, {
      method: "POST",
      path: "/v1/pair/request",
      headers: { "x-forwarded-for": xff, ...jsonBody({ name: "t", platform: "t", publicKey: pubKey }) },
      body: JSON.stringify({ name: "t", platform: "t", publicKey: pubKey }),
    });
  let lastA = 0;
  for (let i = 0; i < 11; i += 1) lastA = (await create(`203.0.113.${i}`)).status;
  check("关闭采信时共用一个桶（第 11 次即 429）", lastA === 429, `status=${lastA}`);
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures === 0 ? "PUBLIC-PROXY: OK" : `PUBLIC-PROXY: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
