#!/usr/bin/env node
/**
 * 协议契约自检（decouple-r1 P）：`protocol/endpoints.json` 的静态合法性 + 本仓协议门 rc=0。
 *
 * 覆盖：
 *   1) 文件可解析、`protocolVersion` 是正整数、`generatedFrom` 非空；
 *   2) 每条端点字段齐全、值域合法（method/auth/clients/status）；
 *   3) `id` 与 `(method, path)` 无重复；`path` 一律 `/v1/` 开头、参数占位是 `:name`；
 *   4) `scripts/check-protocol.mjs` 在本仓 rc=0（服务端路由 ↔ 契约 ↔ web/android 消费一致）；
 *   5) 版本兼容矩阵 `docs/PROTOCOL-COMPAT.md`（decouple-r3 G7）：表内当前 `protocolVersion` 那一行的
 *      服务端/网页/安卓版本号 = 三仓的**真实读数**（安卓 `versionName` 读不到时该列 SKIP 并打印，不算通过）。
 *
 * 不联网、不 spawn hub、不读真实 `~/.config`。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { renderProtocol, byteDrift } from "../packages/protocol/bin/gen.mjs";

const HUB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SUITE = path.resolve(HUB, "..");
const PROTOCOL = process.env.PI_HUB_PROTOCOL_REPO ? path.resolve(process.env.PI_HUB_PROTOCOL_REPO) : path.join(HUB, "packages", "protocol");
const WEB = process.env.PI_HUB_WEB_REPO ? path.resolve(process.env.PI_HUB_WEB_REPO) : path.join(HUB, "packages", "web");
const ANDROID = process.env.PI_HUB_ANDROID_REPO ? path.resolve(process.env.PI_HUB_ANDROID_REPO) : path.join(SUITE, "pi-hub-android");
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

const file = path.join(PROTOCOL, "endpoints.json");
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

// ---- 字段 schema（dispatch-r14 P-SCHEMA）：结构合法 + 覆盖口径 ----
const schemaModuleFile = path.join(PROTOCOL, "bin/schema.mjs");
let schemaModule = null;
try {
  schemaModule = await import(pathToFileURL(schemaModuleFile).href);
} catch (err) {
  check("协议包 bin/schema.mjs 可加载", false, `${schemaModuleFile}：${err.message}`);
}
if (schemaModule) {
  const problems = schemaModule.validateContractSchema(doc);
  check("契约字段 schema 合法（events[].fields / endpoints[].request|response.fields）", problems.length === 0, problems.slice(0, 5).join("；"));
  check(
    "全部事件都声明了 fields（含 clients 为空的内部事件）",
    events.length > 0 && events.every((e) => Array.isArray(e.fields)),
    `${events.filter((e) => Array.isArray(e.fields)).length}/${events.length}`,
  );
  check(
    "X13 字段面端点都有字段 schema（sessions-list/workspaces/workspaces-inactive/session-inactive）",
    ["sessions-list", "workspaces", "workspaces-inactive", "session-inactive"].every((id) => {
      const ep = endpoints.find((e) => e?.id === id);
      if (id === "sessions-list" || id === "workspaces") return Array.isArray(ep?.response?.fields);
      return Array.isArray(ep?.request?.fields) && Array.isArray(ep?.response?.fields);
    }),
  );
  // dispatch-r15 P-PROTO：客户端高频 17 条端点的 request/response 字段面（files 的响应是二进制流，无 response）
  const clientFreq = [
    ["health", false, true],
    ["settings-get", false, true],
    ["settings-set", true, true],
    ["models", false, true],
    ["commands", false, true],
    ["subagents", true, true],
    ["subagent-steer", true, true],
    ["session-detail", false, true],
    ["session-history", true, true],
    ["session-entries", true, true],
    ["session-prompt", true, true],
    ["session-abort", false, true],
    ["session-name", true, true],
    ["session-model", true, true],
    ["session-compact", false, true],
    ["files", true, false],
    ["workspace", true, true],
  ];
  const missingFreq = clientFreq
    .filter(([id, wantReq, wantResp]) => {
      const ep = endpoints.find((e) => e?.id === id);
      const hasReq = Array.isArray(ep?.request?.fields) && ep.request.fields.length > 0;
      const hasResp = Array.isArray(ep?.response?.fields) && ep.response.fields.length > 0;
      return hasReq !== wantReq || hasResp !== wantResp;
    })
    .map(([id]) => id);
  check(
    "客户端高频 17 条端点都有声明的 request/response 字段面（dispatch-r15）",
    missingFreq.length === 0,
    `不符的：${missingFreq.join(", ")}`,
  );
  check(
    "dispatch-r15 新增稳定错误码已在契约 errors[]（13 条，只增）",
    [
      "body_too_large",
      "commands_unavailable",
      "empty_body",
      "entries_failed",
      "export_path_invalid",
      "fork_failed",
      "invalid_enabled",
      "invalid_json",
      "invalid_level",
      "invalid_model",
      "invalid_session_name",
      "invalid_ui_answer",
      "models_unavailable",
    ].every((code) => doc.errors.some((e) => e?.code === code)),
  );
}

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

// ---- 发布面：maintenance-slim-r2 T6（D5）协议并入 server/packages/protocol，不再有独立 npm 协议包 ----
const pkg = JSON.parse(fs.readFileSync(path.join(HUB, "package.json"), "utf8"));
check(
  "package.json 不再声明独立协议依赖（协议已内置 packages/protocol）",
  Object.keys(pkg.dependencies ?? {}).every((name) => !/protocol/i.test(name)),
  `dependencies=${JSON.stringify(pkg.dependencies ?? {})}`,
);
check(
  "package.json dependencies 不再声明 pi-hub-web（web 已并入 packages/web）",
  pkg.dependencies?.["pi-hub-web"] === undefined,
  `dependencies=${JSON.stringify(pkg.dependencies ?? {})}`,
);
check(
  "package.json files 含 packages/web/dist 且仓内 packages/web 在场",
  (pkg.files ?? []).includes("packages/web/dist") && fs.existsSync(path.join(WEB, "package.json")),
  `files=${JSON.stringify(pkg.files ?? [])} web=${WEB}`,
);
check("契约文件存在于仓内 packages/protocol", fs.existsSync(path.join(PROTOCOL, "endpoints.json")));
check(
  "协议目录在 server 仓内 packages/protocol",
  path.resolve(PROTOCOL) === path.join(HUB, "packages", "protocol"),
  String(PROTOCOL),
);

// ---- 协议元数据（private；不再独立发布）与客户端 lock（三端对拍保留） ----
const protoPkgFile = path.join(PROTOCOL, "package.json");
const protoPkg = fs.existsSync(protoPkgFile) ? JSON.parse(fs.readFileSync(protoPkgFile, "utf8")) : null;
check(
  "packages/protocol/package.json 是 private 协议元数据（name=@pi-hub/protocol 仅作 lock 标识）",
  protoPkg?.name === "@pi-hub/protocol" && protoPkg?.private === true,
  `${protoPkg?.name} private=${protoPkg?.private}`,
);
check(
  "协议元数据不再含独立发布字段（无 publishConfig/bin/exports/files）",
  !protoPkg?.publishConfig && !protoPkg?.bin && !protoPkg?.exports && !protoPkg?.files,
  JSON.stringify({ publishConfig: Boolean(protoPkg?.publishConfig), bin: Boolean(protoPkg?.bin), exports: Boolean(protoPkg?.exports), files: Boolean(protoPkg?.files) }),
);
check("协议元数据版本是 semver", /^\d+\.\d+\.\d+$/.test(protoPkg?.version ?? ""), String(protoPkg?.version));

const contractSha = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
/** 生成器同源期望：锁四字段/整份内容、web 产物、安卓 KT/夹具都按字节核（不只看头部）。 */
let expectedArtifacts = null;
let expectedError = null;
try {
  expectedArtifacts = renderProtocol({ packageDir: PROTOCOL, contractFile: file });
} catch (err) {
  expectedError = err.message;
}
if (expectedError) check("生成器期望渲染可用（锁/产物逐字节对照前提）", false, expectedError);

/** lock 只在这两个客户端侧出现；缺一份就红（客户端说不清自己从哪版契约长出来的）。 */
const LOCK_FIELDS = ["package", "packageVersion", "protocolVersion", "contractSha256"];
const lockFiles = [
  ["packages/web/protocol.lock.json", path.join(WEB, "protocol.lock.json"), { optionalIfAbsentRoot: false }],
  ["pi-hub-android/protocol.lock.json", path.join(ANDROID, "protocol.lock.json"), { optionalIfAbsentRoot: true }],
];
for (const [label, lockFile, { optionalIfAbsentRoot }] of lockFiles) {
  if (!fs.existsSync(lockFile)) {
    // 安卓仓整体缺席（只拿 pi-hub 仓）时无从核对：SKIP 并打印，不当 PASS（规则 30）。
    // 但安卓仓在场而缺锁是缺件，必须 FAIL。
    if (optionalIfAbsentRoot && !fs.existsSync(ANDROID)) {
      console.log(`[SKIP] ${label}：安卓仓缺席，无从核对客户端 vendoring 记录`);
      continue;
    }
    check(`${label} 存在（客户端 vendoring 记录）`, false, "缺文件（跑 node protocol/bin/gen.mjs --write）");
    continue;
  }
  const lockRaw = fs.readFileSync(lockFile, "utf8");
  let lock = null;
  try {
    lock = JSON.parse(lockRaw);
  } catch (err) {
    check(`${label} 是合法 JSON`, false, err.message);
    continue;
  }
  const keys = Object.keys(lock ?? {});
  const missing = LOCK_FIELDS.filter((f) => !(f in (lock ?? {})));
  const extra = keys.filter((k) => !LOCK_FIELDS.includes(k));
  check(`${label} 字段集合恰为四字段（缺/多都红）`, missing.length === 0 && extra.length === 0, `缺=${JSON.stringify(missing)} 多=${JSON.stringify(extra)}`);
  check(
    `${label} 指向当前契约与包版本`,
    lock.package === "@pi-hub/protocol" &&
      lock.packageVersion === protoPkg?.version &&
      lock.protocolVersion === doc?.protocolVersion &&
      lock.contractSha256 === contractSha,
    JSON.stringify(lock),
  );
  if (expectedArtifacts) {
    check(
      `${label} 内容与生成器 lock 逐字节一致（含字段/顺序/空白）`,
      lockRaw === expectedArtifacts.lockText,
      lockRaw === expectedArtifacts.lockText ? "" : `偏移 ${(() => { const a = Buffer.from(lockRaw), b = Buffer.from(expectedArtifacts.lockText); let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++; return i; })()}`,
    );
  }
}

// ---- 生成物/夹具正文逐字节（只验头部不够；正文漂移/缺件都红） ----
if (expectedArtifacts) {
  const webGenFile = path.join(WEB, "protocol.generated.js");
  check("web 生成物正文逐字节同步", byteDrift(webGenFile, expectedArtifacts.webText) === null, byteDrift(webGenFile, expectedArtifacts.webText) ?? "");
  if (fs.existsSync(ANDROID)) {
    const androidKtFile = path.join(ANDROID, "app/src/main/java/dev/pi/hub/ProtocolGenerated.kt");
    const androidFixturesFile = path.join(ANDROID, "app/src/test/resources/protocol-fixtures.json");
    check("安卓 ProtocolGenerated.kt 正文逐字节同步", byteDrift(androidKtFile, expectedArtifacts.kotlinText) === null, byteDrift(androidKtFile, expectedArtifacts.kotlinText) ?? "");
    check("安卓夹具快照正文逐字节同步", byteDrift(androidFixturesFile, expectedArtifacts.fixturesText) === null, byteDrift(androidFixturesFile, expectedArtifacts.fixturesText) ?? "");
  }
}

// ---- A4 显式新落点：protocol-verifier/（锁仍固定仓根原锁；默认读者不变） ----
if (process.argv.includes("--protocol-verifier")) {
  const verifierKt = path.join(ANDROID, "protocol-verifier/src/main/kotlin/dev/pi/hub/ProtocolGenerated.kt");
  const verifierFixtures = path.join(ANDROID, "protocol-verifier/src/test/resources/protocol-fixtures.json");
  if (!fs.existsSync(ANDROID)) {
    check("protocol-verifier 显式核验要求安卓仓在场", false, `缺 ${ANDROID}`);
  } else if (expectedArtifacts) {
    const oldKt = path.join(ANDROID, "app/src/main/java/dev/pi/hub/ProtocolGenerated.kt");
    const oldFixtures = path.join(ANDROID, "app/src/test/resources/protocol-fixtures.json");
    check("protocol-verifier KT 缺件/正文漂移检查", byteDrift(verifierKt, expectedArtifacts.kotlinText) === null, byteDrift(verifierKt, expectedArtifacts.kotlinText) ?? "");
    check("protocol-verifier 夹具快照缺件/正文漂移检查", byteDrift(verifierFixtures, expectedArtifacts.fixturesText) === null, byteDrift(verifierFixtures, expectedArtifacts.fixturesText) ?? "");
    if (fs.existsSync(oldKt) && fs.existsSync(verifierKt)) {
      check("新旧 KT 逐字节一致", fs.readFileSync(oldKt).equals(fs.readFileSync(verifierKt)));
    }
    if (fs.existsSync(oldFixtures) && fs.existsSync(verifierFixtures)) {
      check("新旧夹具快照逐字节一致", fs.readFileSync(oldFixtures).equals(fs.readFileSync(verifierFixtures)));
    }
    check("protocol-verifier 不得另建 protocol.lock.json（锁保持原位）", !fs.existsSync(path.join(ANDROID, "protocol-verifier", "protocol.lock.json")));
  }
}

// ---- 发布载体（T6 / D5）：协议并入 server，CI 不再 clone/打包独立协议仓/包 ----
const ciFile = path.join(HUB, ".github/workflows/ci.yml");
const ci = fs.existsSync(ciFile) ? fs.readFileSync(ciFile, "utf8") : "";
check("CI pack job 仍打包 server 根包（web 已随 packages/web/dist 并入，不再要求独立 web 仓）", /npm pack\b/.test(ci));
check("CI 不再 clone 独立协议仓", !/clone\s+\S*protocol\.git/.test(ci));
check("CI 不再打包独立协议包（无 npm pack ../<协议仓>）", !/npm pack \.\.\/[^\s]*protocol/.test(ci));
check("CI 跑仓内 packages/protocol 夹具/自证", /node packages\/protocol\/fixtures\.test\.mjs/.test(ci) && /node packages\/protocol\/test\.mjs/.test(ci));
check("CI 装全历史（契约 diff 要读上一 tag 的契约）", /fetch-depth:\s*0/.test(ci));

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

// ---- 版本兼容矩阵（decouple-r3 G7）：文档数字必须是真实读数，不是人抄的愿望 ----
const COMPAT = path.join(HUB, "docs/PROTOCOL-COMPAT.md");
check("docs/PROTOCOL-COMPAT.md 存在（版本兼容矩阵的散文入口）", fs.existsSync(COMPAT), COMPAT);
const compat = fs.existsSync(COMPAT) ? fs.readFileSync(COMPAT, "utf8") : "";
check("兼容矩阵说明了「只增字段不算破坏」", /只增字段不算破坏/.test(compat));

/** 解析 `| protocolVersion | 服务端 pi-hub | 网页 pi-hub-web（packages/web） | 安卓 versionName |` 那张表。 */
function parseCompatTable(md) {
  const lines = md.split(/\r?\n/);
  const head = lines.findIndex((l) => /^\|\s*protocolVersion\s*\|/.test(l));
  if (head < 0) return null;
  const rows = [];
  for (let i = head + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!/^\|/.test(line)) break;
    if (/^\|[\s:|-]+\|$/.test(line)) continue; // 分隔行
    const cells = line.split("|").slice(1, -1).map((c) => c.trim());
    if (cells.length < 4) continue;
    rows.push({ version: Number(cells[0]), server: cells[1], web: cells[2], android: cells[3] });
  }
  return rows.length ? rows : null;
}

const rows = parseCompatTable(compat);
check("兼容矩阵表可解析且非空", rows !== null && rows.length > 0, rows ? `${rows.length} 行` : "表头/行缺失");
const row = rows?.find((r) => r.version === doc?.protocolVersion);
check(
  `兼容矩阵含当前 protocolVersion=${doc?.protocolVersion} 那一行`,
  Boolean(row),
  rows ? `表内版本：${rows.map((r) => r.version).join(", ")}` : "",
);

const serverVersion = pkg.version;
check(
  "兼容矩阵「服务端 pi-hub」= pi-hub/package.json 的 version",
  row?.server === serverVersion,
  `表=${row?.server} 包=${serverVersion}`,
);

const webPkgFile = path.join(WEB, "package.json");
const webPkg = fs.existsSync(webPkgFile) ? JSON.parse(fs.readFileSync(webPkgFile, "utf8")) : null;
check(
  "兼容矩阵「网页 pi-hub-web」= packages/web/package.json 的 version",
  webPkg !== null && row?.web === webPkg.version,
  `表=${row?.web} 包=${webPkg?.version ?? "(缺 web/package.json)"}`,
);
// decouple-r4 §4.3：web 包自己声明的兼容代必须就是矩阵当前行，防止「发出去的 web 包认旧的代」
check(
  "web/package.json#piHub.protocolVersion = 矩阵当前行 protocolVersion",
  webPkg?.piHub?.protocolVersion === doc?.protocolVersion,
  `包=${webPkg?.piHub?.protocolVersion} 契约=${doc?.protocolVersion}`,
);

const gradleFile = path.join(ANDROID, "app/build.gradle.kts");
const versionName = fs.existsSync(gradleFile)
  ? fs.readFileSync(gradleFile, "utf8").match(/versionName\s*=\s*"([^"]+)"/)?.[1]
  : undefined;
if (!versionName) {
  // 只拿 pi-hub 仓（npm tarball 解包 / 没 clone 安卓仓）时这一列无从核对：SKIP 并打印，不当 PASS。
  console.log(`[SKIP] 兼容矩阵「安卓 versionName」列：读不到 ${gradleFile} 的 versionName（表内写的是 ${row?.android ?? "(缺)"}）`);
} else {
  check("兼容矩阵「安卓 versionName」= app/build.gradle.kts 的 versionName", row?.android === versionName, `表=${row?.android} gradle=${versionName}`);
}

console.log(failures === 0 ? "ALL PASS" : `FAILURES ${failures}`);
process.exit(failures === 0 ? 0 : 1);
