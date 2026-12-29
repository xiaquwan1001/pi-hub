#!/usr/bin/env node
/**
 * 网页端协议语义客户端单测（client-audit 04 E4/E7/E8/E9）：
 *   A 能力协商（health.capabilities 解析 + protocolVersion 版本门）
 *   B 错误封装/重试（retryable/retryAfterMs + Retry-After；安全方法重试一次，非幂等不重试）
 *   C 幂等键（clientMessageId/clientRequestId 的生成/失败重试复用/成功后清除）
 *   D 全局流摘要对账（sessionsDigest 变化或重连后重拉列表）
 *   E 源码接线锚点（net.js / composer.js / app.js / stream.js 真的用了这些纯函数）
 *
 * 纯 Node，无 DOM、不启服务、不联网。正控与阴控都在同一套 check 里（阴控以「阴控：」命名）。
 * 用法：node test/web-protocol-client.mjs
 * 退出码：0=全过 / 1=有 FAIL。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.resolve(HERE, "..");
const WEB = path.resolve(HUB, "packages", "web");

const generated = await import("../packages/web/protocol.generated.js");
const pc = await import("../packages/web/protocol-client.js");
const {
  DEFAULT_RETRY_AFTER_MS,
  capabilitiesOf,
  globalStreamCapabilityAllows,
  hasCapability,
  negotiateProtocol,
  parseRetryAfterHeaderMs,
  errorEnvelopeOf,
  planRetry,
  retryAfterSeconds,
  newIdempotencyKey,
  resolveIdempotencyAttempt,
  clearIdempotencyAttempt,
  promptMessageId,
  clearPromptMessageId,
  resetNegotiationState,
  sessionsDigestOf,
  planGlobalLiveSync,
} = pc;
const PROTOCOL_VERSION = generated.PROTOCOL_VERSION;

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

// ---------- A. 能力协商 + 版本门 ----------
{
  const missing = capabilitiesOf({});
  check("A1 health 缺 capabilities：supported=false 且空集（不把缺字段当支持）", missing.supported === false && missing.list.length === 0 && !hasCapability({}, "global-sse"));
  const bad = capabilitiesOf({ capabilities: "global-sse" });
  check("A2 阴控：capabilities 不是数组 ⇒ supported=false（不解析字符串）", bad.supported === false && bad.list.length === 0);
  const parsed = capabilitiesOf({ capabilities: [" global-sse ", "", 42, "prompt-idempotency", "global-sse"] });
  check(
    "A3 capabilities 数组：去空白、丢弃坏元素、保留契约能力位",
    parsed.supported === true &&
      JSON.stringify(parsed.list) === JSON.stringify(["global-sse", "prompt-idempotency", "global-sse"]) &&
      parsed.set.has("global-sse") &&
      hasCapability({ capabilities: ["global-sse"] }, "global-sse") &&
      !hasCapability({ capabilities: ["global-sse"] }, "prompt-idempotency"),
    JSON.stringify(parsed.list),
  );

  const ok = negotiateProtocol({ protocolVersion: PROTOCOL_VERSION });
  check("A4 同版本 ⇒ ok/compatible", ok.status === "ok" && ok.compatible === true && ok.serverVersion === PROTOCOL_VERSION);
  const newer = negotiateProtocol({ protocolVersion: PROTOCOL_VERSION + 1 });
  check("A5 服务端更新 ⇒ newer 且不兼容（要提示）", newer.status === "newer" && newer.compatible === false && newer.serverVersion === PROTOCOL_VERSION + 1);
  const older = negotiateProtocol({ protocolVersion: PROTOCOL_VERSION - 1 });
  check("A6 服务端更旧 ⇒ older 且不兼容（要提示）", older.status === "older" && older.compatible === false && older.serverVersion === PROTOCOL_VERSION - 1);
  const unknown = negotiateProtocol({});
  check("A7 旧服务端缺 protocolVersion ⇒ unknown 且不提示（兼容）", unknown.status === "unknown" && unknown.compatible === true && unknown.serverVersion === null);
  const bogus = negotiateProtocol({ protocolVersion: "not-a-number" });
  check("A8 阴控：非法 protocolVersion ⇒ unknown（不误判成 ok/newer）", bogus.status === "unknown" && bogus.compatible === true);
  const custom = negotiateProtocol({ protocolVersion: 3 }, { appVersion: 2 });
  check("A9 版本门可注入 appVersion（3 > 2 ⇒ newer）", custom.status === "newer" && custom.appVersion === 2);
  check(
    "A10 全局流能力门三态：未知/含 global-sse 照旧连；已声明但缺 global-sse ⇒ 不连",
    globalStreamCapabilityAllows({}) === true &&
      globalStreamCapabilityAllows({ capabilities: "global-sse" }) === true &&
      globalStreamCapabilityAllows({ capabilities: ["global-sse"] }) === true &&
      globalStreamCapabilityAllows({ capabilities: ["prompt-idempotency"] }) === false &&
      globalStreamCapabilityAllows({ capabilities: [] }) === false,
    JSON.stringify([
      globalStreamCapabilityAllows({}),
      globalStreamCapabilityAllows({ capabilities: ["global-sse"] }),
      globalStreamCapabilityAllows({ capabilities: [] }),
    ]),
  );
}

// ---------- B. 错误封装 / 重试 ----------
{
  check("B1 契约默认重试等待 = 5000ms", DEFAULT_RETRY_AFTER_MS === 5000, String(DEFAULT_RETRY_AFTER_MS));
  const retryable = planRetry({ method: "GET", status: 429, retryable: true, retryAfterMs: 1200, attempt: 0 });
  check("B2 GET + retryable:true + retryAfterMs ⇒ 重试一次并按 body 等待", retryable.retry === true && retryable.delayMs === 1200, JSON.stringify(retryable));
  const header = planRetry({ method: "GET", status: 429, retryable: true, retryAfterHeader: "3", attempt: 0 });
  check("B3 body 无 retryAfterMs 时用 Retry-After 头（秒→ms）", header.retry === true && header.delayMs === 3000, JSON.stringify(header));
  const preferBody = planRetry({ method: "HEAD", status: 503, retryable: true, retryAfterMs: 1500, retryAfterHeader: "9", attempt: 0 });
  check("B4 body retryAfterMs 优先于 Retry-After 头（HEAD 也是安全方法）", preferBody.retry === true && preferBody.delayMs === 1500, JSON.stringify(preferBody));
  const fallback = planRetry({ method: "GET", status: 500, retryable: true, attempt: 0 });
  check("B5 无等待字段 ⇒ 契约默认 5000ms", fallback.retry === true && fallback.delayMs === 5000, JSON.stringify(fallback));
  const once = planRetry({ method: "GET", status: 429, retryable: true, retryAfterMs: 100, attempt: 1 });
  check("B6 阴控：attempt>=1 不再重试（最多重试一次）", once.retry === false && once.delayMs === 0, JSON.stringify(once));
  const post = planRetry({ method: "POST", status: 429, retryable: true, retryAfterMs: 100, attempt: 0 });
  const put = planRetry({ method: "PUT", status: 503, retryable: true, attempt: 0 });
  const del = planRetry({ method: "DELETE", status: 500, retryable: true, attempt: 0 });
  check(
    "B7 阴控：非幂等写（POST/PUT/DELETE 的 prompt/create 等）绝不重试",
    post.retry === false && put.retry === false && del.retry === false,
    JSON.stringify({ post, put, del }),
  );
  const notRetryable = planRetry({ method: "GET", status: 400, retryable: false, attempt: 0 });
  check("B8 阴控：retryable:false 的 4xx 不重试", notRetryable.retry === false);
  const legacyStatus = planRetry({ method: "GET", status: 400, retryable: null, attempt: 0 });
  const legacy5xx = planRetry({ method: "GET", status: 502, retryable: null, attempt: 0 });
  check("B9 旧服务端缺 retryable 时按 retryableStatuses（429/5xx 才重试）", legacyStatus.retry === false && legacy5xx.retry === true && legacy5xx.delayMs === 5000);
  const envelope = errorEnvelopeOf({
    error: { code: "rate_limited", message: "slow down", hint: "wait", data: { n: 1 }, retryable: true, retryAfterMs: 1200 },
  });
  check(
    "B10 errorEnvelope 抽取 code/message/hint/data/retryable/retryAfterMs",
    envelope.code === "rate_limited" && envelope.message === "slow down" && envelope.hint === "wait" && envelope.data?.n === 1 && envelope.retryable === true && envelope.retryAfterMs === 1200,
    JSON.stringify(envelope),
  );
  const empty = errorEnvelopeOf({ error: { code: "bad_request", message: "nope" } });
  check("B11 阴控：缺 retryable/retryAfterMs ⇒ null（不冒充 false/0）", empty.retryable === null && empty.retryAfterMs === null, JSON.stringify(empty));
  check(
    "B12 Retry-After 解析：数字秒→ms，非法/负值→null",
    parseRetryAfterHeaderMs("5") === 5000 &&
      parseRetryAfterHeaderMs("1.2") === 1200 &&
      parseRetryAfterHeaderMs(" 2 ") === 2000 &&
      parseRetryAfterHeaderMs("-1") === null &&
      parseRetryAfterHeaderMs("soon") === null &&
      parseRetryAfterHeaderMs(null) === null,
  );
  check(
    "B13 429 统一提示秒数：向上取整至少 1 秒，缺省按 5000ms",
    retryAfterSeconds(1200) === 2 && retryAfterSeconds(5000) === 5 && retryAfterSeconds(0) === 1 && retryAfterSeconds(null) === 5,
  );
}

// ---------- C. 幂等键 ----------
{
  let seq = 0;
  const gen = () => `k-${++seq}`;
  const first = resolveIdempotencyAttempt(null, "s1\nhello\n", gen);
  check("C1 首次尝试生成新 key（reused=false）", first.key === "k-1" && first.reused === false && first.attempt.signature === "s1\nhello\n");
  const retry = resolveIdempotencyAttempt(first.attempt, "s1\nhello\n", gen);
  check("C2 失败重试（同 signature）复用同 key 且不重新生成", retry.key === "k-1" && retry.reused === true && seq === 1, `key=${retry.key} seq=${seq}`);
  const changed = resolveIdempotencyAttempt(first.attempt, "s1\nother\n", gen);
  check("C3 阴控：新正文/换会话（signature 变化）必须生成新 key", changed.key === "k-2" && changed.reused === false);
  const afterSuccess = clearIdempotencyAttempt(first.attempt, first.key);
  check("C4 成功清除匹配 key 的 attempt（同正文下次是新消息）", afterSuccess === null);
  const keep = clearIdempotencyAttempt(first.attempt, "k-other");
  check("C5 阴控：迟到/并发回包不清后来尝试的 key（key 不匹配保留）", keep === first.attempt);
  const fresh = resolveIdempotencyAttempt(afterSuccess, "s1\nhello\n", gen);
  check("C6 清除后同 signature 再发是全新 key", fresh.key === "k-3" && fresh.reused === false);
  const a = newIdempotencyKey("web-msg");
  const b = newIdempotencyKey("web-msg");
  check("C7 newIdempotencyKey 非空且两次不同", typeof a === "string" && a.length > 0 && a !== b);
}

// ---------- D. 全局流摘要对账 ----------
{
  const first = planGlobalLiveSync({ previousDigest: null, nextDigest: "d1", reconnect: false });
  check("D1 首次 live 边界只记基线不重拉", first.reload === false && first.nextDigest === "d1", JSON.stringify(first));
  const same = planGlobalLiveSync({ previousDigest: "d1", nextDigest: "d1", reconnect: false });
  check("D2 摘要相同不重拉", same.reload === false && same.nextDigest === "d1");
  const changed = planGlobalLiveSync({ previousDigest: "d1", nextDigest: "d2", reconnect: false });
  check("D3 摘要变化 ⇒ 重拉会话列表", changed.reload === true && changed.nextDigest === "d2");
  const reconnect = planGlobalLiveSync({ previousDigest: "d1", nextDigest: "d1", reconnect: true });
  check("D4 重连后的边界 ⇒ 重拉（覆盖外部 TUI 新建的非 live 会话）", reconnect.reload === true && reconnect.nextDigest === "d1");
  const legacy = planGlobalLiveSync({ previousDigest: "d1", nextDigest: null, reconnect: false });
  check("D5 阴控：旧服务端缺 sessionsDigest 不丢上次基线、不误重拉", legacy.nextDigest === "d1" && legacy.reload === false);
  const legacyReconnect = planGlobalLiveSync({ previousDigest: null, nextDigest: null, reconnect: true });
  check("D6 旧服务端重连也重拉（无摘要兜底）", legacyReconnect.reload === true && legacyReconnect.nextDigest === null);
  check(
    "D7 sessionsDigestOf 只认非空字符串",
    sessionsDigestOf({ sessionsDigest: "abc" }) === "abc" &&
      sessionsDigestOf({ sessionsDigest: "" }) === null &&
      sessionsDigestOf({}) === null &&
      sessionsDigestOf(null) === null,
  );
}

// ---------- E. 源码接线锚点 ----------
{
  const read = (name) => fs.readFileSync(path.join(WEB, name), "utf8");
  const net = read("net.js");
  const composer = read("composer.js");
  const app = read("app.js");
  const stream = read("stream.js");
  check(
    "E1 net.js：429/retryable 走 planRetry/errorEnvelopeOf 并按 Retry-After 等待重试",
    net.includes("planRetry({") && net.includes("errorEnvelopeOf(payload)") && net.includes("sleep(plan.delayMs)") && net.includes("parseRetryAfterHeaderMs(headerOf(res.headers, \"retry-after\"))"),
  );
  check(
    "E2 net.js/app.js：启动时检查 health.protocolVersion 与 capabilities，并给出提示",
    net.includes("export async function checkProtocolNegotiation()") && net.includes("negotiateProtocol(health") && net.includes("capabilitiesOf(health)") && app.includes("net.checkProtocolNegotiation()"),
  );
  check(
    "E3 net.js：全局流消费 sessionsDigest，摘要变化/重连后重拉会话列表",
    net.includes("sessionsDigestOf(info?.payload)") && net.includes("planGlobalLiveSync({") && app.includes("reloadSessions: sessions.loadSessions"),
  );
  check(
    "E4 composer.js：session-prompt 带 clientMessageId（失败重试复用、成功清除）；sessions-create 仍带 clientRequestId",
    composer.includes("body.clientMessageId = promptKey;") &&
      composer.includes("promptMessageId(promptAttempt,") &&
      composer.includes("clearPromptMessageId(promptAttempt, promptKey)") &&
      typeof promptMessageId === "function" && typeof clearPromptMessageId === "function" &&
      composer.includes("body.clientRequestId = sessionCreateAttempt.key;") &&
      composer.includes("sessionCreateAttempt = { signature, key: newIdempotencyKey(\"web-create\") };"),
  );
  check("E5 stream.js：onLive 边界回调透传原始 live 帧（含 sessionsDigest）", stream.includes("onLive({ since: cursor, epoch: liveEpoch, payload: ev })"));
  check(
    "E6 阴控：net.js 的 request 循环只在 planRetry 判定后重试（没有按 status 裸重试/对 POST 重试）",
    !/res\.status\s*===\s*429\s*\)\s*\{[^}]*fetch\(/.test(net) && net.includes("if (!plan.retry || options.noRetry === true) throw finalizeApiError(err)"),
  );
  check(
    "E7 能力门真消费：connectGlobalStream 用最近 health 判 global-sse，缺能力门控并提示；start 先协商再建流",
    net.includes("state.health = health") &&
      net.includes("if (!globalStreamCapabilityAllows(state.health))") &&
      net.includes('toast(t("net.globalStreamUnsupported")') &&
      app.includes("await net.checkProtocolNegotiation(); net.connectGlobalStream();"),
  );
  check(
    "登录持久化：start 在显示主界面和发出首屏请求前同步标记，不等待 health",
    /export async function start\(\) \{(?:\s|\/\/[^\n]*)*net\.markAuthed\(true\);(?:\s|\/\/[^\n]*)*showApp\(\);/.test(app),
  );
  check(
    "E8 阴控：能力门不是只看 capabilities 非空（缺字段/坏值仍连；已知缺 global-sse 必不连）",
    globalStreamCapabilityAllows(null) === true &&
      globalStreamCapabilityAllows({ capabilities: ["bridge-answer"] }) === false &&
      net.includes("state.globalStreamUnsupported = true"),
  );
}

console.log(failures === 0 ? "PASS web-protocol-client" : `FAIL web-protocol-client (${failures})`);
process.exit(failures === 0 ? 0 : 1);
