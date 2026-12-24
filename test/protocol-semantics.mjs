#!/usr/bin/env node
/**
 * 协议语义维度 P1（client-audit 04 E7/E8/E5）服务端验收：
 *   A. 纯逻辑：通用错误封装 `error-envelope.mjs`（429/5xx 可重试 + retryAfterMs 默认 5000；
 *      4xx 业务拒收 retryable:false 不带 retryAfterMs；`Retry-After` 头秒数向上取整）。
 *   B. 端到端（隔离 hub + 真 HTTP，不 spawn pi）：
 *      ① `GET /v1/health.capabilities` 真实返回且 = 契约 `connection.negotiation.capabilities`；
 *      ② 429 `rate_limited`（otp/redeem 第 11 次限速）⇒ `retryable:true` + `retryAfterMs:5000` + `Retry-After: 5` 头；
 *      ③ 5xx（注入 createSession 抛错）⇒ 同样带 retryable/retryAfterMs + `Retry-After` 头；
 *      ④ 4xx 代表端点（sessions-create 400 / upload 400）⇒ `retryable:false`、无 retryAfterMs、无 Retry-After；
 *      ⑤ `GET /v1/admin/status` 正常响应不受错误封装改造影响（200）。
 *
 * 用法：node test/protocol-semantics.mjs
 */
import "./_isolate.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const HUB = path.resolve(path.dirname(SELF), "..");
const SUITE = path.resolve(HUB, "..");
delete process.env.PI_HUB_NO_AUTH;
process.env.PI_HUB_WEB = "off";

let failures = 0;
const check = (name, okDetail, detail = "") => {
  if (!okDetail) failures++;
  console.log(`${okDetail ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const { errorEnvelopeExtra, retryAfterHeaders, DEFAULT_RETRY_AFTER_MS } = await import(
  pathToFileURL(path.join(HUB, "src/error-envelope.mjs")).href
);

// ---------- A) 通用错误封装纯逻辑 ----------
check("DEFAULT_RETRY_AFTER_MS = 5000（契约 errorEnvelope.retry.defaultRetryAfterMs）", DEFAULT_RETRY_AFTER_MS === 5000, String(DEFAULT_RETRY_AFTER_MS));
for (const status of [429, 500, 503]) {
  const extra = errorEnvelopeExtra(status);
  check(
    `${status} ⇒ retryable:true + retryAfterMs:5000`,
    extra.retryable === true && extra.retryAfterMs === 5000,
    JSON.stringify(extra),
  );
  const headers = retryAfterHeaders(extra);
  check(`${status} ⇒ Retry-After 头 = 5 秒`, headers["retry-after"] === "5", JSON.stringify(headers));
}
for (const status of [400, 401, 403, 404, 409]) {
  const extra = errorEnvelopeExtra(status, { retryAfterMs: 1234 });
  check(
    `${status} ⇒ retryable:false 且不透传 retryAfterMs / 无 Retry-After`,
    extra.retryable === false && !("retryAfterMs" in extra) && Object.keys(retryAfterHeaders(extra)).length === 0,
    JSON.stringify(extra),
  );
}
check("自定义 retryAfterMs 透传，Retry-After 向上取整", errorEnvelopeExtra(429, { retryAfterMs: 1200 }).retryAfterMs === 1200 && retryAfterHeaders({ retryAfterMs: 1200 })["retry-after"] === "2", JSON.stringify(retryAfterHeaders({ retryAfterMs: 1200 })));

// ---------- B) 端到端 ----------
const CONTRACT = path.join(SUITE, "pi-hub-protocol/endpoints.json");
const contract = fs.existsSync(CONTRACT) ? JSON.parse(fs.readFileSync(CONTRACT, "utf8")) : null;
const { createHubServer } = await import(pathToFileURL(path.join(HUB, "src/server.mjs")).href);
const CWD = fs.mkdtempSync(path.join(process.env.PI_HUB_UPLOAD_DIR, "..", "sem-cwd-"));
const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }), livenessScanMs: 0 });
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };
const req = async (method, p, { body, headers = {} } = {}) => {
  const res = await fetch(base + p, {
    method,
    headers: { ...auth, ...headers },
    body,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, headers: res.headers, body: json, text };
};

try {
  // ① 能力协商：/v1/health.capabilities 真实返回且 = 契约
  const health = await req("GET", "/v1/health");
  const caps = health.body?.capabilities;
  const declared = contract?.connection?.negotiation?.capabilities ?? [];
  check(
    "GET /v1/health 200 且 capabilities = 契约清单",
    health.status === 200 && Array.isArray(caps) && caps.length === declared.length && declared.every((c) => caps.includes(c)),
    JSON.stringify({ caps, declared }),
  );

  // ② 429 rate_limited：/v1/pair/claim 每 IP 10 次/分，第 11 次被限速（无鉴权路由，前置路由不走 web 面）
  let limited = null;
  let first = null;
  for (let i = 0; i < 11; i += 1) {
    const r = await req("POST", "/v1/pair/claim", {
      body: JSON.stringify({ code: "nope" }),
      headers: { "content-type": "application/json" },
    });
    if (i === 0) first = r;
    limited = r;
  }
  check(
    "4xx 代表端点（pair/claim 400）⇒ retryable:false、无 retryAfterMs、无 Retry-After",
    first.status === 400 && first.body?.error?.code && first.body.error.retryable === false && !("retryAfterMs" in first.body.error) && first.headers.get("retry-after") === null,
    `${first.status} ${JSON.stringify(first.body?.error ?? null)}`,
  );
  check(
    "429 rate_limited ⇒ retryable:true + retryAfterMs:5000 + Retry-After: 5",
    limited.status === 429 &&
      limited.body?.error?.code === "rate_limited" &&
      limited.body?.error?.retryable === true &&
      limited.body?.error?.retryAfterMs === 5000 &&
      limited.headers.get("retry-after") === "5",
    `${limited.status} header=${limited.headers.get("retry-after")} ${JSON.stringify(limited.body?.error ?? null)}`,
  );

  // ③ 5xx（注入 registry.createSession 抛错）⇒ 统一错误封装
  const origCreate = hub.registry.createSession;
  hub.registry.createSession = () => {
    throw new Error("boom-create-session");
  };
  const failed = await req("POST", "/v1/sessions", {
    body: JSON.stringify({ cwd: CWD }),
    headers: { "content-type": "application/json" },
  });
  hub.registry.createSession = origCreate;
  check(
    "5xx ⇒ retryable:true + retryAfterMs:5000 + Retry-After: 5",
    failed.status >= 500 && failed.body?.error?.retryable === true && failed.body?.error?.retryAfterMs === 5000 && failed.headers.get("retry-after") === "5",
    `${failed.status} header=${failed.headers.get("retry-after")} ${JSON.stringify(failed.body?.error ?? null)}`,
  );

  // ④ 4xx 代表端点：sessions-create 缺 cwd / upload 空体
  const badCreate = await req("POST", "/v1/sessions", { body: "{}", headers: { "content-type": "application/json" } });
  check(
    "sessions-create 400 ⇒ error 形状不变 + retryable:false、无 retryAfterMs、无 Retry-After",
    badCreate.status === 400 &&
      badCreate.body?.error?.code === "cwd_missing" &&
      typeof badCreate.body?.error?.message === "string" &&
      badCreate.body.error.retryable === false &&
      !("retryAfterMs" in badCreate.body.error) &&
      badCreate.headers.get("retry-after") === null,
    `${badCreate.status} ${JSON.stringify(badCreate.body?.error ?? null)}`,
  );
  const badUpload = await req("POST", "/v1/upload?name=x.txt", { body: "" });
  check(
    "upload 400 empty_body ⇒ retryable:false、无 retryAfterMs、无 Retry-After",
    badUpload.status === 400 &&
      badUpload.body?.error?.code === "empty_body" &&
      badUpload.body.error.retryable === false &&
      !("retryAfterMs" in badUpload.body.error) &&
      badUpload.headers.get("retry-after") === null,
    `${badUpload.status} ${JSON.stringify(badUpload.body?.error ?? null)}`,
  );

  // ⑤ admin-status 正常响应不受影响
  const adminStatus = await req("GET", "/v1/admin/status");
  check("GET /v1/admin/status 正常 200（错误封装改造不影响成功响应）", adminStatus.status === 200 && adminStatus.body?.ok === true, `status=${adminStatus.status}`);
} finally {
  await hub.close?.().catch(() => {});
  try {
    fs.rmSync(CWD, { recursive: true, force: true });
  } catch {}
}

if (failures) {
  console.log(`\nPROTOCOL-SEMANTICS: FAIL (${failures})`);
  process.exit(1);
}
console.log("\nPROTOCOL-SEMANTICS: PASS");
process.exit(0);
