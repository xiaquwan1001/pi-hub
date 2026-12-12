#!/usr/bin/env node
/**
 * HTTPS 接线的集成测试：真 server 只监听 127.0.0.1:0，不 spawn pi、不碰公网。
 * 为什么要有：TLS 这层最危险的失败态不是「起不来」，而是「悄悄还是明文」或「指纹没交付给客户端」——
 * 前者让 Bearer 令牌裸奔，后者让 App 没法分辨自签证书与中间人。
 * 没 openssl 时整条 SKIP（退出码 0 但打印 SKIP，不是假绿）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import https from "node:https";
import { execFileSync } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-tlsserver-"));
process.env.PI_HUB_CONFIG_DIR = tmp;
delete process.env.PI_HUB_NO_AUTH;

const { opensslAvailable, initSelfSigned } = await import("../src/tls.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

if (!opensslAvailable()) {
  console.log("SKIP TLS-SERVER — 本机没有 openssl，无法生成自签证书");
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(0);
}

const cert = initSelfSigned({ dir: path.join(tmp, "tls"), sans: { dns: ["localhost"], ips: ["127.0.0.1"] } });
process.env.PI_HUB_TLS_CERT = cert.certPath;
process.env.PI_HUB_TLS_KEY = cert.keyPath;

const { createHubServer } = await import("../src/server.mjs");
const { randomBytes, generateKeyPairSync } = await import("node:crypto");

/** 自签证书 + 只绑回环：探活用 rejectUnauthorized:false（这里测的是接线，不是 PKI）。 */
function request({ path: reqPath, method = "GET", headers = {}, body = null, port }) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      { hostname: "127.0.0.1", port, path: reqPath, method, headers, rejectUnauthorized: false, timeout: 4000 },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (text += c));
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            /* 非 JSON 就留 null */
          }
          resolve({ status: res.statusCode, json, body: text });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(body ?? undefined);
  });
}

function getJson(url, headers = {}) {
  const u = new URL(url);
  return request({ path: `${u.pathname}${u.search}`, headers, port: u.port });
}

function postJson(url, payload, headers = {}) {
  const u = new URL(url);
  const body = JSON.stringify(payload);
  return request({
    path: `${u.pathname}${u.search}`,
    method: "POST",
    headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), ...headers },
    body,
    port: u.port,
  });
}

const hub = createHubServer({ fetchJson: async () => ({}) });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `https://127.0.0.1:${address.port}`;
const token = hub.token;

try {
  // 1) 同一端口不混协议：明文 HTTP 打上来必须得不到正常响应（TLS 握手失败）
  let plainOk = false;
  try {
    const res = await fetch(`http://127.0.0.1:${address.port}/v1/health`, { signal: AbortSignal.timeout(3000) });
    plainOk = res.ok && (await res.json()).ok === true;
  } catch {
    plainOk = false;
  }
  check("明文 HTTP 打 TLS 端口拿不到健康响应（不混协议）", plainOk === false);

  // 2) /v1/health 携带 TLS 元信息（App 据此决定要不要 pinning）
  const unauth = await getJson(`${base}/v1/health`);
  check("无令牌 /v1/health → 401", unauth.status === 401, `status=${unauth.status}`);
  const authed = await getJson(`${base}/v1/health`, { authorization: `Bearer ${token}` });
  const tls = authed.json?.tls ?? {};
  check("health.tls.enabled = true", tls.enabled === true);
  check("health.tls.fingerprint256 与证书逐字一致", tls.fingerprint256 === cert.fingerprint256, `${tls.fingerprint256}`);
  check("health.tls.selfSigned = true", tls.selfSigned === true);

  // 3) /v1/reach 的候选全部是 https（客户端不用自己拼 scheme）
  const reach = await getJson(`${base}/v1/reach`, { authorization: `Bearer ${token}` });
  const urls = (reach.json?.candidates ?? []).map((c) => c.url);
  check("/v1/reach 候选全是 https", urls.length > 0 && urls.every((u) => u.startsWith("https://")), urls.join(","));

  // 4) 配对载荷交付指纹：信任锚（配对请求码）必须带上它
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const createdPost = await new Promise((resolve, reject) => {
    const payload = JSON.stringify({ name: "tls-test", platform: "test", publicKey: spki });
    const req = https.request(
      { hostname: "127.0.0.1", port: address.port, path: "/v1/pair/request", method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }, rejectUnauthorized: false, timeout: 4000 },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(body) }));
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(payload);
  });
  const pairId = createdPost.json?.pairId ?? createdPost.json?.id ?? null;
  check("POST /v1/pair/request 拿到 pairId", typeof pairId === "string" && pairId.length > 0, JSON.stringify(createdPost.json));
  const status = await getJson(`${base}/v1/pair/status?pairId=${encodeURIComponent(pairId ?? "")}`);
  check("/v1/pair/status 交付 tlsFingerprint", status.json?.tlsFingerprint === cert.fingerprint256, JSON.stringify(status.json?.tlsFingerprint));

  // 5) /v1/pair/claim 成功响应同样交付指纹（App 的 pinning 信任锚就落在这里）
  const pairCode = await postJson(`${base}/v1/pair/code`, {}, { authorization: `Bearer ${token}` });
  check("POST /v1/pair/code 拿到 6 位码", /^\d{6}$/.test(pairCode.json?.code ?? ""), `status=${pairCode.status} code=${pairCode.json?.code}`);
  const claimToken = randomBytes(32).toString("base64url");
  const claim = await postJson(`${base}/v1/pair/claim`, { code: pairCode.json?.code, name: "tls-claim", platform: "android", token: claimToken });
  const claimed = claim.json ?? {};
  check("POST /v1/pair/claim → 200", claim.status === 200 && claimed.ok === true, `status=${claim.status}`);
  check("claim 响应含 tlsFingerprint 键", Object.prototype.hasOwnProperty.call(claimed, "tlsFingerprint"));
  check("claim.tlsFingerprint 与证书逐字一致", claimed.tlsFingerprint === cert.fingerprint256, `${claimed.tlsFingerprint}`);
  check(
    "claim.tlsFingerprint 形态 = 32 组大写 hex 冒号分隔（SHA-256）",
    typeof claimed.tlsFingerprint === "string" && /^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/.test(claimed.tlsFingerprint),
    `${claimed.tlsFingerprint}`,
  );
  check("claim 响应正文仍不回显 token", !claim.body.includes(claimToken));
} finally {
  await hub.close().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures === 0 ? "TLS-SERVER: OK" : `TLS-SERVER: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
