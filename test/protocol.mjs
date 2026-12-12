#!/usr/bin/env node
/**
 * 协议契约自检（decouple-r1 P）：`protocol/endpoints.json` 的静态合法性 + 本仓协议门 rc=0。
 *
 * 覆盖：
 *   1) 文件可解析、`protocolVersion` 是正整数、`generatedFrom` 非空；
 *   2) 每条端点字段齐全、值域合法（method/auth/clients/status）；
 *   3) `id` 与 `(method, path)` 无重复；`path` 一律 `/v1/` 开头、参数占位是 `:name`；
 *   4) `scripts/check-protocol.mjs` 在本仓 rc=0（服务端路由 ↔ 契约 ↔ web/android 消费一致）。
 *
 * 不联网、不 spawn hub、不读真实 `~/.config`。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HUB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const AUTH = new Set(["primary", "device", "web-cookie", "local", "none"]);
const CLIENTS = new Set(["web", "android", "cli", "admin"]);
const STATUS = new Set(["stable", "legacy", "internal"]);
const EVENT_CLIENTS = new Set(["web", "android"]);

const file = path.join(HUB, "protocol/endpoints.json");
check("protocol/endpoints.json 存在", fs.existsSync(file), file);
let doc = null;
try {
  doc = JSON.parse(fs.readFileSync(file, "utf8"));
} catch (err) {
  check("契约可解析为 JSON", false, err.message);
}
check("契约可解析为 JSON", doc !== null);
check(
  "protocolVersion 是正整数",
  Number.isInteger(doc?.protocolVersion) && doc.protocolVersion > 0,
  String(doc?.protocolVersion),
);
check("generatedFrom 非空", typeof doc?.generatedFrom === "string" && doc.generatedFrom.length > 0);

const endpoints = Array.isArray(doc?.endpoints) ? doc.endpoints : [];
check("endpoints 是非空数组", endpoints.length > 0, `${endpoints.length} 条`);

const ids = new Set();
const keys = new Set();
let bad = 0;
for (const e of endpoints) {
  const where = e?.id ?? "(无 id)";
  const problems = [];
  if (typeof e?.id !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(e.id)) problems.push("id 不是 kebab-case");
  if (ids.has(e?.id)) problems.push("id 重复");
  ids.add(e?.id);
  if (!METHODS.has(e?.method)) problems.push(`method 值域外：${e?.method}`);
  if (typeof e?.path !== "string" || !e.path.startsWith("/v1/")) problems.push(`path 不以 /v1/ 开头：${e?.path}`);
  if (typeof e?.path === "string" && /\$\{|\*/.test(e.path)) problems.push("path 参数占位必须是 :name");
  if (typeof e?.path === "string" && e.path.split("/").some((s) => s.includes(":") && !/^:[a-zA-Z][a-zA-Z0-9]*$/.test(s)))
    problems.push(`path 参数占位不合法：${e.path}`);
  const key = `${e?.method} ${e?.path}`;
  if (keys.has(key)) problems.push(`(method,path) 重复：${key}`);
  keys.add(key);
  if (!AUTH.has(e?.auth)) problems.push(`auth 值域外：${e?.auth}`);
  if (!Array.isArray(e?.clients) || e.clients.length === 0) problems.push("clients 为空");
  else for (const c of e.clients) if (!CLIENTS.has(c)) problems.push(`clients 值域外：${c}`);
  if (!STATUS.has(e?.status)) problems.push(`status 值域外：${e?.status}`);
  if (typeof e?.summary !== "string" || e.summary.length === 0) problems.push("summary 为空");
  if (problems.length) bad++;
  check(`端点 ${where} 字段合法`, problems.length === 0, problems.join("；"));
}
check("全部端点字段合法", bad === 0, `${bad} 条有问题`);

// ---- 事件（protocol-r2）：契约副本的静态合法性 ----
const events = Array.isArray(doc?.events) ? doc.events : [];
check("events 是非空数组", events.length > 0, `${events.length} 条`);
const evTypes = new Set();
let badEv = 0;
for (const e of events) {
  const problems = [];
  if (typeof e?.id !== "string" || !/^[a-z][a-z0-9_]*$/.test(e.id)) problems.push("id 不是 snake_case");
  if (typeof e?.type !== "string" || !/^[a-z][a-z0-9_]*$/.test(e.type)) problems.push("type 不合法");
  if (evTypes.has(e?.type)) problems.push("type 重复");
  evTypes.add(e?.type);
  if (!Array.isArray(e?.clients)) problems.push("clients 不是数组");
  else for (const c of e.clients) if (!EVENT_CLIENTS.has(c)) problems.push(`clients 值域外：${c}`);
  if (!STATUS.has(e?.status)) problems.push(`status 值域外：${e?.status}`);
  if (e?.status === "internal") problems.push("SSE 事件只能是 stable/legacy");
  if (typeof e?.summary !== "string" || e.summary.length === 0) problems.push("summary 为空");
  if (problems.length) badEv++;
  check(`事件 ${e?.type ?? "(无 type)"} 字段合法`, problems.length === 0, problems.join("；"));
}
check("全部事件字段合法", badEv === 0, `${badEv} 条有问题`);

// ---- 连接层契约（decouple-r2 C-CONN）：必填键 + gap 事件 ----
const conn = doc?.connection;
const connStream = conn?.stream ?? {};
for (const [at, okv] of [
  ["connection.transport", conn?.transport === "http+sse"],
  ["connection.stream.endpointId", connStream.endpointId === "session-events"],
  ["connection.stream.contentType", connStream.contentType === "text/event-stream; charset=utf-8"],
  ["connection.stream.resume",
    connStream.resume?.param === "since" && connStream.resume?.dedupe === "seq" &&
    connStream.resume?.namespace === "epoch" && connStream.resume?.boundaryFrame === "live"],
  ["connection.stream.heartbeat",
    Number.isInteger(connStream.heartbeat?.intervalMs) && Number.isInteger(connStream.heartbeat?.silenceMs) &&
    Array.isArray(connStream.heartbeat?.frames) && connStream.heartbeat.frames.includes("heartbeat")],
  ["connection.stream.replay", Number.isInteger(connStream.replay?.ringMax) && connStream.replay?.gapFrame === "gap"],
  ["connection.stream.reconnect",
    Number.isInteger(connStream.reconnect?.baseMs) && Number.isInteger(connStream.reconnect?.factor) &&
    Number.isInteger(connStream.reconnect?.maxMs) &&
    JSON.stringify(connStream.reconnect?.giveUpOn) === JSON.stringify([401, 403, 404])],
  ["connection.negotiation",
    conn?.negotiation?.healthEndpointId === "health" && conn?.negotiation?.field === "protocolVersion" &&
    JSON.stringify(conn?.negotiation?.compatible) === JSON.stringify([1])],
]) {
  check(`连接契约必填键 ${at}`, Boolean(okv));
}
check(
  "events[] 含 gap（回放缺口帧）且 clients 覆盖 web/android",
  events.some((e) => e?.type === "gap" && ["web", "android"].every((c) => (e.clients ?? []).includes(c))),
);

// ---- 错误码（protocol-r2）：契约副本的静态合法性 ----
const errors = Array.isArray(doc?.errors) ? doc.errors : [];
check("errors 是非空数组", errors.length > 0, `${errors.length} 条`);
const errCodes = new Set();
const httpOk = (h) =>
  h === null ||
  (Number.isInteger(h) && h >= 400 && h <= 599) ||
  (Array.isArray(h) && h.length > 1 && h.every((x) => Number.isInteger(x) && x >= 400 && x <= 599));
let badErr = 0;
for (const e of errors) {
  const problems = [];
  if (typeof e?.code !== "string" || !/^[a-z][a-z0-9_]*$/.test(e.code)) problems.push("code 不是 snake_case");
  if (errCodes.has(e?.code)) problems.push("code 重复");
  errCodes.add(e?.code);
  if (!httpOk(e?.http)) problems.push(`http 不合法：${JSON.stringify(e?.http)}`);
  if (!STATUS.has(e?.status)) problems.push(`status 值域外：${e?.status}`);
  if (e?.clients !== undefined) {
    if (!Array.isArray(e.clients)) problems.push("clients 不是数组");
    else for (const c of e.clients) if (!EVENT_CLIENTS.has(c)) problems.push(`clients 值域外：${c}`);
  }
  if (typeof e?.summary !== "string" || e.summary.length === 0) problems.push("summary 为空");
  if (problems.length) badErr++;
  check(`错误码 ${e?.code ?? "(无 code)"} 字段合法`, problems.length === 0, problems.join("；"));
}
check("全部错误码字段合法", badErr === 0, `${badErr} 条有问题`);

// ---- 发布面：契约必须随 npm 包发出（README 把 protocol/endpoints.json 当唯一真源引用） ----
const pkg = JSON.parse(fs.readFileSync(path.join(HUB, "package.json"), "utf8"));
check(
  "package.json files 包含 protocol（契约随包发布）",
  (pkg.files ?? []).includes("protocol"),
  `files=[${(pkg.files ?? []).join(",")}]`,
);
check("契约文件在 files 覆盖范围内存在", fs.existsSync(path.join(HUB, "protocol/endpoints.json")));

// ---- 源码里的协议版本常量与契约顶层对齐（/v1/health 回给客户端的就是它） ----
const protoSrc = fs.readFileSync(path.join(HUB, "src/protocol.mjs"), "utf8");
const declared = Number(protoSrc.match(/PROTOCOL_VERSION\s*=\s*(\d+)/)?.[1]);
check(
  "src/protocol.mjs 的 PROTOCOL_VERSION 与契约 protocolVersion 一致",
  declared === doc?.protocolVersion,
  `src=${declared} 契约=${doc?.protocolVersion}`,
);

const gate = spawnSync(process.execPath, [path.join(HUB, "scripts/check-protocol.mjs")], {
  cwd: HUB,
  encoding: "utf8",
});
check("scripts/check-protocol.mjs 在本仓 rc=0", gate.status === 0, (gate.stderr || gate.stdout || "").trim().split("\n").slice(-3).join(" / "));

console.log(failures === 0 ? "ALL PASS" : `FAILURES ${failures}`);
process.exit(failures === 0 ? 0 : 1);
