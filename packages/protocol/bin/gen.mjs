#!/usr/bin/env node
/**
 * 协议生成器（`packages/protocol/bin/gen.mjs`；maintenance-slim-r2 T6 起协议已并入 server，
 * 不再有独立 npm 协议包）。hub 仓的 `scripts/gen-protocol.mjs` 是仓内转发壳。
 *
 * 为什么要有：客户端各自手抄协议常量（web 的心跳/退避数字、安卓的事件名 when 分支、
 * 测试里喂的假帧），契约一改，抄的那份没有人替你发现。这里把「契约 → 客户端常量 + 夹具快照」
 * 变成**可重放的一步**：产物逐字节由 `protocol/endpoints.json` 决定，`--check` 一跑就知道漂没漂。
 *
 * 产物（文件头都带「勿手改」+ 契约 sha256；同一契约重复生成逐字节相同）：
 *   1) web 常量 `web/protocol.generated.js`：纯 ESM（无 `node:` import，浏览器/打包器直接吃）；
 *   2) 安卓常量 `.../dev/pi/hub/ProtocolGenerated.kt`：`object ProtocolGenerated`（const val + Set）；
 *   3) 安卓测试夹具 `app/src/test/resources/protocol-fixtures.json`：`protocol/fixtures/**` 的合并快照。
 *   4) 字段 schema 常量（dispatch-r14 P-SCHEMA）：web 的 `EVENT_FIELDS` / `ENDPOINT_FIELDS`、安卓的
 *      `ProtoField` / `EndpointFields` / `EVENT_FIELDS` / `ENDPOINT_FIELDS`（由契约 `fields` 派生）。
 *
 * 用法：
 *   node packages/protocol/bin/gen.mjs --write|--check|--selftest
 *     [--contract <json>] [--web-out <p>] [--kotlin-out <p>] [--fixtures-out <p>]
 *     [--android <dir>] [--web-lock <p>] [--android-lock <p>] [--protocol-verifier]
 *   --protocol-verifier 仅将 KT / 夹具落在安卓仓根 protocol-verifier/；两锁仍在原位。
 *
 * 默认落点：契约 = 本包 `endpoints.json`；web 产物 = `<hub>/web/protocol.generated.js`；
 * 安卓产物 = `<同级>/pi-hub-android/...`（`--android` 可换目录）；`protocol.lock.json` 落在两客户端侧。
 *
 * 退出码：0=写出/同步/自检通过 · 1=漂移（含产物/lock 缺文件）或自检失败 · 2=用法错误/契约 shared 非法 · 77=安卓仓缺席（诚实 SKIP，不是 PASS）。
 * 不联网、不 spawn 服务。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { schemaEntries, validateSharedConstants } from "./schema.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** 协议目录根（`packages/protocol/`；含 endpoints.json / fixtures / bin）。 */
const PKG = path.resolve(HERE, "..");
const PARENT = path.resolve(PKG, "..");
/**
 * 落点自动发现（同时支持多种布局）：
 *   - 现行布局（协议并入 server）：`<server>/packages/protocol/` + `<server>/packages/web/` + `<suite>/pi-hub-android/`
 *   - 协议外置/自测夹具（PI_HUB_PROTOCOL_REPO）：仍按相对父目录回退找 `packages/web` / `pi-hub-server/packages/web`
 *   - 历史布局：`<hub>/protocol/` + `<hub>/web/`，或旧并排 `<suite>/pi-hub-web/`
 * 显式 `--web-out` / `--android` 始终覆盖自动发现。
 */
const WEB_DIR =
  [
    path.join(PARENT, "web"),
    path.join(PARENT, "packages", "web"),
    path.join(PARENT, "..", "packages", "web"),
    path.join(PARENT, "pi-hub-server", "packages", "web"),
    path.join(PARENT, "..", "pi-hub-server", "packages", "web"),
    path.join(PARENT, "pi-hub-web"),
  ].find((dir) => fs.existsSync(path.join(dir, "app.js"))) ?? null;
const ANDROID_CANDIDATES = [
  path.join(PARENT, "pi-hub-android"),
  path.join(PARENT, "..", "pi-hub-android"),
  path.join(PARENT, "..", "..", "pi-hub-android"),
];

/** --android 始终指仓根；新目标不依赖 app 是否存在，也不另建一份锁。 */
export function androidProtocolFiles(root, verifier = false) {
  const src = path.join(root, verifier ? "protocol-verifier" : "app", "src");
  return {
    kt: path.join(src, "main", verifier ? "kotlin" : "java", "dev/pi/hub/ProtocolGenerated.kt"),
    fixtures: path.join(src, "test/resources/protocol-fixtures.json"),
    lock: path.join(root, "protocol.lock.json"),
  };
}

/** 三件产物与夹具快照共用的「勿手改」头标记（`scripts/check-protocol.mjs` 也认它）。 */
export const GENERATED_MARKER = "由协议生成器（packages/protocol/bin/gen.mjs）生成，勿手改";

/**
 * 生成器正/阴控（`--selftest`）：在临时目录生成一套产物，然后
 * ① 篡改契约 `shared.image.maxEdge` ⇒ `--check` 必红（共享常量漂移被抓住）；
 * ② 篡改生成物 web `SHARED.image.maxEdge` ⇒ `--check` 必红（手改产物被抓住）；
 * ③ 删除契约 `shared.attachments.maxBytes` ⇒ rc=2（值域/必填校验不是摆设）。
 */
function runSelftest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-gen-selftest-"));
  let bad = 0;
  const check = (name, ok, detail = "") => {
    if (!ok) bad++;
    console.log(`${ok ? "PASS" : "FAIL"} gen selftest:${name}${ok || !detail ? "" : ` —— ${detail}`}`);
  };
  try {
    const webDir = path.join(tmp, "web");
    const androidDir = path.join(tmp, "android");
    fs.mkdirSync(androidDir, { recursive: true });
    const contractFile = path.join(tmp, "endpoints.json");
    const baseContractText = fs.readFileSync(path.join(PKG, "endpoints.json"), "utf8");
    fs.writeFileSync(contractFile, baseContractText);
    const args = [
      "--contract", contractFile,
      "--web-out", path.join(webDir, "protocol.generated.js"),
      "--web-lock", path.join(webDir, "protocol.lock.json"),
      "--android", androidDir,
    ];
    const run = (...mode) => spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...mode, ...args], { encoding: "utf8" });
    const outOf = (r) => `${r.stdout ?? ""}${r.stderr ?? ""}`;
    const tailOf = (r) => outOf(r).trim().split("\n").slice(-2).join(" | ");
    const baseContract = JSON.parse(baseContractText);
    const writeContract = (doc) => fs.writeFileSync(contractFile, JSON.stringify(doc, null, 2) + "\n");

    const wrote = run("--write");
    check("好样本 --write rc=0", wrote.status === 0, `rc=${wrote.status} ${tailOf(wrote)}`);
    const synced = run("--check");
    check("好样本 --check rc=0", synced.status === 0, `rc=${synced.status} ${tailOf(synced)}`);

    const mutated = structuredClone(baseContract);
    mutated.shared.image.maxEdge = 1567;
    writeContract(mutated);
    const contractDrift = run("--check");
    check("篡改共享常量 shared.image.maxEdge ⇒ --check 必红 (rc=1)", contractDrift.status === 1 && outOf(contractDrift).includes("DRIFT"), `rc=${contractDrift.status}`);

    fs.writeFileSync(contractFile, baseContractText);
    const restored = run("--check");
    check("还原契约后 --check rc=0", restored.status === 0, `rc=${restored.status} ${tailOf(restored)}`);

    const webGen = path.join(webDir, "protocol.generated.js");
    const originalWeb = fs.readFileSync(webGen, "utf8");
    const tamperedWeb = originalWeb.replace("maxEdge: 1568", "maxEdge: 1567");
    fs.writeFileSync(webGen, tamperedWeb);
    const webDrift = run("--check");
    check("篡改生成物 web SHARED.image.maxEdge ⇒ --check 必红 (rc=1)", tamperedWeb !== originalWeb && webDrift.status === 1 && outOf(webDrift).includes("DRIFT"), `rc=${webDrift.status}`);
    fs.writeFileSync(webGen, originalWeb);

    // ---- 显式 --protocol-verifier：同契约新旧 KT/夹具逐字节一致，锁仍在仓根原位 ----
    fs.writeFileSync(contractFile, baseContractText);
    const verifierRepo = path.join(tmp, "verifier-repo");
    fs.mkdirSync(verifierRepo, { recursive: true });
    const oldKt = path.join(androidDir, "app/src/main/java/dev/pi/hub/ProtocolGenerated.kt");
    const oldFixtures = path.join(androidDir, "app/src/test/resources/protocol-fixtures.json");
    const vKt = path.join(verifierRepo, "protocol-verifier/src/main/kotlin/dev/pi/hub/ProtocolGenerated.kt");
    const vFixtures = path.join(verifierRepo, "protocol-verifier/src/test/resources/protocol-fixtures.json");
    const vLock = path.join(verifierRepo, "protocol.lock.json");
    const vWeb = path.join(tmp, "verifier-web/protocol.generated.js");
    const vArgs = [
      "--contract", contractFile,
      "--web-out", vWeb,
      "--web-lock", path.join(tmp, "verifier-web/protocol.lock.json"),
      "--android", verifierRepo,
      "--protocol-verifier",
    ];
    const runVerifier = (...mode) => spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...mode, ...vArgs], { encoding: "utf8" });
    const vWrote = runVerifier("--write");
    check("--protocol-verifier --write rc=0", vWrote.status === 0, `rc=${vWrote.status} ${tailOf(vWrote)}`);
    check("--protocol-verifier 锁在安卓仓根、无第二份锁", fs.existsSync(vLock) && !fs.existsSync(path.join(verifierRepo, "protocol-verifier/protocol.lock.json")));
    check("--protocol-verifier 不写旧 app 路径", !fs.existsSync(path.join(verifierRepo, "app")));
    check("新旧 KT 逐字节一致", fs.existsSync(vKt) && fs.readFileSync(vKt).equals(fs.readFileSync(oldKt)));
    check("新旧夹具快照逐字节一致", fs.existsSync(vFixtures) && fs.readFileSync(vFixtures).equals(fs.readFileSync(oldFixtures)));
    const vSynced = runVerifier("--check");
    check("--protocol-verifier --check rc=0", vSynced.status === 0, `rc=${vSynced.status} ${tailOf(vSynced)}`);

    const vFixturesOrig = fs.readFileSync(vFixtures, "utf8");
    const vDoc = JSON.parse(vFixturesOrig);
    vDoc.fixtures[0].note = "body-drift-for-selftest";
    fs.writeFileSync(vFixtures, JSON.stringify(vDoc, null, 2) + "\n");
    const vBodyDrift = runVerifier("--check");
    check(
      "--protocol-verifier 只改夹具正文（头部摘要不变）⇒ --check 红",
      vBodyDrift.status === 1 && outOf(vBodyDrift).includes("DRIFT 安卓夹具快照") && outOf(vBodyDrift).includes("字节漂移"),
      `rc=${vBodyDrift.status} ${tailOf(vBodyDrift)}`,
    );
    fs.writeFileSync(vFixtures, vFixturesOrig);

    const vLockOrig = fs.readFileSync(vLock, "utf8");
    const vLockDoc = JSON.parse(vLockOrig);
    vLockDoc.packageVersion = "9.9.9";
    fs.writeFileSync(vLock, JSON.stringify(vLockDoc, null, 2) + "\n");
    const vLockDrift = runVerifier("--check");
    check(
      "--protocol-verifier 错锁 ⇒ --check 红",
      vLockDrift.status === 1 && outOf(vLockDrift).includes("DRIFT 安卓 lock"),
      `rc=${vLockDrift.status} ${tailOf(vLockDrift)}`,
    );
    fs.writeFileSync(vLock, vLockOrig);

    const vKtOrig = fs.readFileSync(vKt, "utf8");
    fs.rmSync(vKt);
    const vMissing = runVerifier("--check");
    check(
      "--protocol-verifier 缺 KT ⇒ --check 红（缺件不跳过）",
      vMissing.status === 1 && outOf(vMissing).includes("缺文件"),
      `rc=${vMissing.status} ${tailOf(vMissing)}`,
    );
    fs.writeFileSync(vKt, vKtOrig);
    check(
      "--protocol-verifier 复原后 --check rc=0",
      runVerifier("--check").status === 0,
    );

    const vConflict = spawnSync(
      process.execPath,
      [fileURLToPath(import.meta.url), "--check", "--protocol-verifier", "--android", verifierRepo, "--kotlin-out", oldKt],
      { encoding: "utf8" },
    );
    check("--protocol-verifier 拒绝另传 --kotlin-out ⇒ rc=2", vConflict.status === 2, `rc=${vConflict.status}`);

    const missing = structuredClone(baseContract);
    delete missing.shared.attachments.maxBytes;
    writeContract(missing);
    const missingRun = run("--check");
    check("缺共享常量 shared.attachments.maxBytes ⇒ rc=2", missingRun.status === 2, `rc=${missingRun.status}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`gen selftest：${bad === 0 ? "OK" : `FAIL（${bad} 条）`}`);
  return bad === 0;
}

function generationContext(bytes) {
  const contract = JSON.parse(bytes);
  const SHA256 = createHash("sha256").update(bytes).digest("hex");
  const stream = contract.connection?.stream ?? {};
  const heartbeat = stream.heartbeat ?? {};
  const replay = stream.replay ?? {};
  const reconnect = stream.reconnect ?? {};
  for (const [name, value] of [
    ["connection.stream.heartbeat.intervalMs", heartbeat.intervalMs],
    ["connection.stream.heartbeat.silenceMs", heartbeat.silenceMs],
    ["connection.stream.replay.ringMax", replay.ringMax],
    ["connection.stream.reconnect.baseMs", reconnect.baseMs],
    ["connection.stream.reconnect.maxMs", reconnect.maxMs],
  ]) {
    if (!Number.isInteger(value)) {
      throw new Error(`契约缺 ${name}（连接常量是客户端断网时的唯一依据，不能缺席）`);
    }
  }
  for (const [name, value] of [
    ["connection.stream.resume.boundaryFrame", stream.resume?.boundaryFrame],
    ["connection.stream.replay.gapFrame", replay.gapFrame],
  ]) {
    if (typeof value !== "string" || !value) {
      throw new Error(`契约缺 ${name}`);
    }
  }
  const sharedProblems = validateSharedConstants(contract);
  if (sharedProblems.length) {
    throw new Error(`契约 shared 节不合法：${sharedProblems.join("；")}`);
  }
  return { contract, stream, heartbeat, replay, reconnect, shared: contract.shared, SCHEMA: schemaEntries(contract), SHA256 };
}

// ---------- 生成：web 常量（纯 ESM） ----------
/** JS/Kotlin 字符串字面量共用：JSON 的双引号转义对两边都合法（产物里的名字全是 ASCII）。 */
const q = (s) => JSON.stringify(String(s));
const header = (comment, SHA256, contract) =>
  [
    `${comment} ${GENERATED_MARKER}。`,
    `${comment} 契约：protocol/endpoints.json（sha256 ${SHA256}）· protocolVersion ${contract.protocolVersion}`,
    `${comment} 重新生成：node protocol/bin/gen.mjs --write`,
  ].join("\n");

// ---------- 字段 schema 渲染（web / Kotlin 共用同一份归一化条目，键序固定 → 逐字节可重现） ----------
/** web 字段表达式：叶子一行；有 items/fields 时换行缩进（JS 语法由 `q()` 的双引号字面量保证）。 */
function webExpr(node, pad, isItem = false) {
  const head = isItem
    ? `Object.freeze({ type: ${q(node.type)}, nullable: ${node.nullable}`
    : `Object.freeze({ name: ${q(node.name)}, type: ${q(node.type)}, required: ${node.required}, nullable: ${node.nullable}`;
  const parts = [];
  if (node.items) parts.push(`${pad}  items: ${webExpr(node.items, `${pad}  `, true)}`);
  if (node.fields) {
    const list = node.fields.map((c) => `${pad}    ${webExpr(c, `${pad}    `)},`).join("\n");
    parts.push(`${pad}  fields: Object.freeze([\n${list}\n${pad}  ])`);
  }
  if (!parts.length) return `${head} })`;
  return `${head},\n${parts.join(",\n")} })`;
}

function webFieldArray(fields, pad) {
  if (!fields.length) return "Object.freeze([])";
  return `Object.freeze([\n${fields.map((f) => `${pad}  ${webExpr(f, `${pad}  `)},`).join("\n")}\n${pad}])`;
}

/** Kotlin 字段表达式（数组项节点 name 记 `""`、required 记 true，与 `flattenFields` 口径一致）。 */
function ktExpr(node, pad, isItem = false) {
  const required = isItem ? "true" : String(node.required);
  const head = `ProtoField(name = ${isItem ? '""' : q(node.name)}, type = ${q(node.type)}, required = ${required}, nullable = ${node.nullable}`;
  let tail = "";
  if (node.items) tail += `, items = ${ktExpr(node.items, `${pad}    `, true)}`;
  if (node.fields) {
    const list = node.fields.map((c) => `${pad}        ${ktExpr(c, `${pad}        `)}`).join(",\n");
    tail += `, fields = listOf(\n${list}\n${pad}    )`;
  }
  return `${head}${tail})`;
}

function ktList(items, pad) {
  if (!items.length) return "emptyList()";
  return `listOf(\n${items.map((i) => `${pad}    ${i}`).join(",\n")}\n${pad})`;
}

function webSource({ contract, heartbeat, replay, reconnect, shared, SCHEMA, SHA256 }) {
  const lines = [];
  lines.push(header("//", SHA256, contract));
  lines.push("//");
  lines.push("// 纯 ESM、无 `node:` import：浏览器与打包器可直接 import（Node 侧的契约包是 protocol/index.mjs）。");
  lines.push(`export const PROTOCOL_VERSION = ${contract.protocolVersion};`);
  lines.push("");
  lines.push("/** 连接常量（断网时客户端要能独立判断：不要在别处硬写这些数字）。 */");
  lines.push("export const CONNECTION = Object.freeze({");
  lines.push(`  heartbeatMs: ${heartbeat.intervalMs},`);
  lines.push(`  silenceMs: ${heartbeat.silenceMs},`);
  lines.push(`  ringMax: ${replay.ringMax},`);
  lines.push("  reconnect: Object.freeze({");
  lines.push(`    baseMs: ${reconnect.baseMs},`);
  lines.push(`    factor: ${reconnect.factor},`);
  lines.push(`    maxMs: ${reconnect.maxMs},`);
  lines.push(`    giveUpOn: Object.freeze([${(reconnect.giveUpOn ?? []).join(", ")}]),`);
  lines.push("  }),");
  lines.push("});");
  lines.push("");
  lines.push("/** 跨端共享业务常量（图片压缩 / 附件配额 / 搜索补拉 / 工作区档位；两端都从生成物取，不许硬写数字）。 */");
  lines.push("export const SHARED = Object.freeze({");
  lines.push("  image: Object.freeze({");
  lines.push(`    maxEdge: ${shared.image.maxEdge},`);
  lines.push(`    quality: ${shared.image.quality},`);
  lines.push("  }),");
  lines.push("  attachments: Object.freeze({");
  lines.push(`    max: ${shared.attachments.max},`);
  lines.push(`    maxImages: ${shared.attachments.maxImages},`);
  lines.push(`    maxBytes: ${shared.attachments.maxBytes},`);
  lines.push("  }),");
  lines.push("  search: Object.freeze({");
  lines.push("    backfill: Object.freeze({");
  lines.push(`      maxPages: ${shared.search.backfill.maxPages},`);
  lines.push(`      maxRows: ${shared.search.backfill.maxRows},`);
  lines.push(`      zeroStreak: ${shared.search.backfill.zeroStreak},`);
  lines.push(`      pageSize: ${shared.search.backfill.pageSize},`);
  lines.push(`      debounceMs: ${shared.search.backfill.debounceMs},`);
  lines.push("    }),");
  lines.push("  }),");
  lines.push("  workspace: Object.freeze({");
  lines.push(`    tierDays: Object.freeze([${shared.workspace.tierDays.join(", ")}]),`);
  lines.push("  }),");
  lines.push("  sessionSearch: Object.freeze({");
  lines.push(`    scopes: Object.freeze(${JSON.stringify(shared.sessionSearch.scopes)}),`);
  for (const key of [
    "minQuery",
    "maxQuery",
    "limit",
    "limitMax",
    "snippetRadius",
    "snippetMax",
    "maxSnippets",
    "maxFilesPerRequest",
    "maxBytesPerRequest",
    "maxFileBytes",
    "ratePerMinute",
    "schemaVersion",
  ]) {
    lines.push(`    ${key}: ${shared.sessionSearch[key]},`);
  }
  lines.push("  }),");
  lines.push("});");
  lines.push("");
  lines.push("/** 契约 events[].type（含 `clients` 为空的内部事件，客户端按未知类型忽略即可）。 */");
  lines.push("export const EVENT_TYPES = Object.freeze([");
  for (const e of contract.events) lines.push(`  ${q(e.type)},`);
  lines.push("]);");
  lines.push("");
  lines.push("/** 契约 errors[].code（响应体 `error.code` 的取值域）。 */");
  lines.push("export const ERROR_CODES = Object.freeze([");
  for (const e of contract.errors) lines.push(`  ${q(e.code)},`);
  lines.push("]);");
  lines.push("");
  lines.push("/** 契约 events[].fields（事件负载字段 schema；required/nullable 显式给出，嵌套用 items/fields）。 */");
  lines.push("export const EVENT_FIELDS = Object.freeze({");
  for (const [type, fields] of SCHEMA.events) {
    lines.push(`  ${q(type)}: ${webFieldArray(fields, "  ")},`);
  }
  lines.push("});");
  lines.push("");
  lines.push("/** 契约 endpoints[].request/response.fields（只含声明了字段面的端点；未声明侧是空数组）。 */");
  lines.push("export const ENDPOINT_FIELDS = Object.freeze({");
  for (const [id, { request, response }] of SCHEMA.endpoints) {
    lines.push(`  ${q(id)}: Object.freeze({`);
    lines.push(`    request: ${webFieldArray(request, "    ")},`);
    lines.push(`    response: ${webFieldArray(response, "    ")}`);
    lines.push("  }),");
  }
  lines.push("});");
  lines.push("");
  lines.push("/** 端点 id → `{method, path, auth}`（path 里的 `:name` 是占位符）。 */");
  lines.push("export const ENDPOINTS = Object.freeze({");
  for (const e of contract.endpoints) {
    lines.push(`  ${q(e.id)}: Object.freeze({ method: ${q(e.method)}, path: ${q(e.path)}, auth: ${q(e.auth)} }),`);
  }
  lines.push("});");
  lines.push("");
  return lines.join("\n");
}

// ---------- 生成：安卓常量（Kotlin） ----------
function kotlinSource({ contract, stream, heartbeat, replay, reconnect, shared, SCHEMA, SHA256 }) {
  const lines = [];
  // Kotlin 要求 package 在最前（注释可以在它前面），生成头放 package 之后更稳。
  lines.push("package dev.pi.hub");
  lines.push("");
  lines.push(header("//", SHA256, contract));
  lines.push("");
  lines.push("/**");
  lines.push(" * 协议常量（全部由契约派生，别在这里手写值）。");
  lines.push(" *");
  lines.push(" * 连接常量是断网时的唯一依据：心跳间隔、静默判死窗口、环形缓冲窗口、指数退避基数/上限。");
  lines.push(" * `BOUNDARY_FRAME`/`GAP_FRAME` 是无 `id:` 行的边界帧与缺口帧的 data `type`（帧类型判别用它们，不要写字面量）。");
  lines.push(" */");
  lines.push("object ProtocolGenerated {");
  lines.push(`    const val VERSION = ${contract.protocolVersion}`);
  lines.push("");
  lines.push("    /** 跨端共享业务常量（图片压缩 / 附件配额 / 搜索补拉 / 工作区档位；别在别处手写这些数字）。 */");
  lines.push("    object Shared {");
  lines.push(`        const val IMAGE_MAX_EDGE: Int = ${shared.image.maxEdge}`);
  lines.push(`        const val IMAGE_QUALITY: Int = ${shared.image.quality}`);
  lines.push(`        const val ATTACHMENTS_MAX: Int = ${shared.attachments.max}`);
  lines.push(`        const val ATTACHMENTS_MAX_IMAGES: Int = ${shared.attachments.maxImages}`);
  lines.push(`        const val ATTACHMENTS_MAX_BYTES: Long = ${shared.attachments.maxBytes}L`);
  lines.push(`        const val SEARCH_BACKFILL_MAX_PAGES: Int = ${shared.search.backfill.maxPages}`);
  lines.push(`        const val SEARCH_BACKFILL_MAX_ROWS: Int = ${shared.search.backfill.maxRows}`);
  lines.push(`        const val SEARCH_BACKFILL_ZERO_STREAK: Int = ${shared.search.backfill.zeroStreak}`);
  lines.push(`        const val SEARCH_BACKFILL_PAGE_SIZE: Int = ${shared.search.backfill.pageSize}`);
  lines.push(`        const val SEARCH_BACKFILL_DEBOUNCE_MS: Long = ${shared.search.backfill.debounceMs}L`);
  lines.push(`        val WORKSPACE_TIER_DAYS: List<Int> = listOf(${shared.workspace.tierDays.join(", ")})`);
  lines.push(`        const val WORKSPACE_TIER_WARM_DAYS: Int = ${shared.workspace.tierDays[0]}`);
  lines.push(`        const val WORKSPACE_TIER_COLD_DAYS: Int = ${shared.workspace.tierDays[1]}`);
  const ss = shared.sessionSearch;
  lines.push(`        val SESSION_SEARCH_SCOPES: List<String> = listOf(${ss.scopes.map((scope) => q(scope)).join(", ")})`);
  lines.push(`        const val SESSION_SEARCH_MIN_QUERY: Int = ${ss.minQuery}`);
  lines.push(`        const val SESSION_SEARCH_MAX_QUERY: Int = ${ss.maxQuery}`);
  lines.push(`        const val SESSION_SEARCH_LIMIT: Int = ${ss.limit}`);
  lines.push(`        const val SESSION_SEARCH_LIMIT_MAX: Int = ${ss.limitMax}`);
  lines.push(`        const val SESSION_SEARCH_SNIPPET_RADIUS: Int = ${ss.snippetRadius}`);
  lines.push(`        const val SESSION_SEARCH_SNIPPET_MAX: Int = ${ss.snippetMax}`);
  lines.push(`        const val SESSION_SEARCH_MAX_SNIPPETS: Int = ${ss.maxSnippets}`);
  lines.push(`        const val SESSION_SEARCH_MAX_FILES_PER_REQUEST: Int = ${ss.maxFilesPerRequest}`);
  lines.push(`        const val SESSION_SEARCH_MAX_BYTES_PER_REQUEST: Long = ${ss.maxBytesPerRequest}L`);
  lines.push(`        const val SESSION_SEARCH_MAX_FILE_BYTES: Long = ${ss.maxFileBytes}L`);
  lines.push(`        const val SESSION_SEARCH_RATE_PER_MINUTE: Int = ${ss.ratePerMinute}`);
  lines.push(`        const val SESSION_SEARCH_SCHEMA_VERSION: Int = ${ss.schemaVersion}`);
  lines.push("    }");
  lines.push("");
  lines.push("    /** 字段 schema 节点（由契约 events[].fields / endpoints[].request|response.fields 派生）。 */");
  lines.push("    data class ProtoField(");
  lines.push("        val name: String,");
  lines.push("        val type: String,");
  lines.push("        val required: Boolean,");
  lines.push("        val nullable: Boolean,");
  lines.push("        val items: ProtoField? = null,");
  lines.push("        val fields: List<ProtoField> = emptyList()");
  lines.push("    )");
  lines.push("");
  lines.push("    /** 端点请求/响应字段表（只含声明了字段面的端点；未声明侧是空表）。 */");
  lines.push("    data class EndpointFields(");
  lines.push("        val request: List<ProtoField>,");
  lines.push("        val response: List<ProtoField>");
  lines.push("    )");
  lines.push("");
  lines.push("    /** data `live` = 权威边界帧（之前都是回放；`epoch` 变则游标归零）。 */");
  lines.push(`    const val BOUNDARY_FRAME = ${q(stream.resume.boundaryFrame)}`);
  lines.push("");
  lines.push("    /** 回放缺口帧（先 gap 再 live；客户端把游标置为 latestSeq 并全量重拉历史）。 */");
  lines.push(`    const val GAP_FRAME = ${q(replay.gapFrame)}`);
  lines.push("");
  lines.push(`    const val HEARTBEAT_MS: Long = ${heartbeat.intervalMs}L`);
  lines.push(`    const val SILENCE_MS: Long = ${heartbeat.silenceMs}L`);
  lines.push(`    const val RING_MAX = ${replay.ringMax}`);
  lines.push(`    const val RECONNECT_BASE_MS: Long = ${reconnect.baseMs}L`);
  lines.push(`    const val RECONNECT_MAX_MS: Long = ${reconnect.maxMs}L`);
  lines.push("");
  lines.push(`    /** 契约 events[].type（${contract.events.length} 条，含 clients 为空的内部事件）。 */`);
  lines.push("    val EVENT_TYPES: Set<String> = setOf(");
  // Kotlin 的尾逗号要 1.4+；这里不写，老工具链也能编。
  lines.push(contract.events.map((e) => `        ${q(e.type)}`).join(",\n"));
  lines.push("    )");
  lines.push("");
  lines.push(`    /** 契约 errors[].code（${contract.errors.length} 条）。 */`);
  lines.push("    val ERROR_CODES: Set<String> = setOf(");
  lines.push(contract.errors.map((e) => `        ${q(e.code)}`).join(",\n"));
  lines.push("    )");
  lines.push("");
  lines.push(`    /** 契约 endpoints[].id → path 模板（${contract.endpoints.length} 条，按契约顺序；\`:name\` 占位符）。 */`);
  lines.push("    val ENDPOINT_PATHS: Map<String, String> = mapOf(");
  lines.push(contract.endpoints.map((e) => `        ${q(e.id)} to ${q(e.path)}`).join(",\n"));
  lines.push("    )");
  lines.push("");
  lines.push(`    /** 契约 events[].fields（${SCHEMA.events.length} 条事件字段 schema；required/nullable 显式）。 */`);
  lines.push("    val EVENT_FIELDS: Map<String, List<ProtoField>> = mapOf(");
  lines.push(
    SCHEMA.events
      .map(([type, fields]) => `        ${q(type)} to ${ktList(fields.map((f) => ktExpr(f, "            ")), "        ")}`)
      .join(",\n"),
  );
  lines.push("    )");
  lines.push("");
  lines.push(`    /** 契约 endpoints[].request/response.fields（${SCHEMA.endpoints.length} 条端点字段 schema）。 */`);
  lines.push("    val ENDPOINT_FIELDS: Map<String, EndpointFields> = mapOf(");
  lines.push(
    SCHEMA.endpoints
      .map(
        ([id, { request, response }]) =>
          `        ${q(id)} to EndpointFields(\n            request = ${ktList(request.map((f) => ktExpr(f, "                ")), "            ")},\n            response = ${ktList(response.map((f) => ktExpr(f, "                ")), "            ")}\n        )`,
      )
      .join(",\n"),
  );
  lines.push("    )");
  lines.push("}");
  lines.push("");
  return lines.join("\n");
}

// ---------- 生成：安卓测试夹具（`protocol/fixtures/**` 合并快照） ----------
function readFixtures(fixturesDir) {
  const out = [];
  const walk = (dir, rel) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const abs = path.join(dir, name);
      const key = rel ? `${rel}/${name}` : name;
      if (fs.statSync(abs).isDirectory()) {
        // fixtures/i18n 是 i18n 公共键目录（bin/check-i18n-common.mjs 校验），不是协议帧夹具。
        if (!rel && name === "i18n") continue;
        // fixtures/attach-relay 是 Unix socket relay 的独立线协议夹具，由 pi-hub-live-relay
        // contract-check C37 跨仓消费（不是 endpoints.json 的 SSE/端点夹具，不入安卓快照）。
        if (!rel && name === "attach-relay") continue;
        walk(abs, key);
      } else if (name.endsWith(".json")) out.push({ path: key, file: abs });
    }
  };
  walk(fixturesDir, "");
  return out.map(({ path: rel, file }) => ({ path: rel, ...JSON.parse(fs.readFileSync(file, "utf8")) }));
}

/** 同一份只读渲染供生成器、兼容门、安卓并行自证使用。夹具正文不在契约 SHA 内。 */
export function renderProtocol({ packageDir = PKG, contractFile = path.join(packageDir, "endpoints.json") } = {}) {
  const ctx = generationContext(fs.readFileSync(contractFile));
  const webText = webSource(ctx);
  if (/from\s+["']node:|import\s*\(\s*["']node:/.test(webText)) throw new Error("web 产物里出现了 node: import");
  if (!webText.startsWith("//") || !webText.includes(GENERATED_MARKER)) throw new Error("web 产物缺「勿手改」头");
  const meta = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));
  const protocolVersion = ctx.contract.protocolVersion;
  const sha256 = ctx.SHA256;
  const fixtures = readFixtures(path.join(packageDir, "fixtures"));
  const lock = { package: meta.name, packageVersion: meta.version, protocolVersion, contractSha256: sha256 };
  return {
    webText, kotlinText: kotlinSource(ctx),
    fixturesText: JSON.stringify({ protocolVersion, sha256, fixtures }, null, 2) + "\n",
    lockText: JSON.stringify(lock, null, 2) + "\n",
    sha256,
  };
}

/** 按字节比较；不回显文件内容。缺件和读失败都不能算同步。 */
export function byteDrift(file, want) {
  let actual;
  try {
    actual = fs.readFileSync(file);
  } catch (err) {
    return err.code === "ENOENT" ? "缺文件" : `读失败（${err.code}）`;
  }
  const expected = Buffer.from(want);
  if (actual.equals(expected)) return null;
  let at = 0;
  while (actual[at] === expected[at]) at++;
  return `字节漂移（偏移 ${at}）`;
}

const shown = (file) => (file.startsWith(`${PARENT}${path.sep}`) ? path.relative(PARENT, file) : file);

function main() {
  const { values: opts } = parseArgs({ options: {
    check: { type: "boolean" }, write: { type: "boolean" }, selftest: { type: "boolean" },
    "protocol-verifier": { type: "boolean" }, contract: { type: "string" }, android: { type: "string" },
    "web-out": { type: "string" }, "web-lock": { type: "string" }, "android-lock": { type: "string" },
    "kotlin-out": { type: "string" }, "fixtures-out": { type: "string" },
  } });
  if (Object.values(opts).includes("")) throw new Error("路径不能为空");
  if (opts.selftest) return runSelftest() ? 0 : 1;
  if (!!opts.write === !!opts.check) throw new Error("用法：node packages/protocol/bin/gen.mjs --write|--check|--selftest [--android <仓根>] [--protocol-verifier]");
  const verifier = opts["protocol-verifier"];
  if (verifier && ["kotlin-out", "fixtures-out", "android-lock"].some((key) => key in opts)) {
    throw new Error("--protocol-verifier 固定安卓仓内落点，不可另传 --kotlin-out / --fixtures-out / --android-lock");
  }
  const root = opts.android ? path.resolve(opts.android) : verifier
    ? path.resolve(PARENT, "../..", "pi-hub-android")
    : ANDROID_CANDIDATES.find((dir) => fs.existsSync(path.join(dir, "app/src/main")));
  const web = opts["web-out"] ? path.resolve(opts["web-out"]) : WEB_DIR && path.join(WEB_DIR, "protocol.generated.js");
  const expected = renderProtocol({ contractFile: opts.contract && path.resolve(opts.contract) });
  const outputs = [];
  if (web) {
    outputs.push(["web 常量", web, expected.webText],
      ["web lock", path.resolve(opts["web-lock"] ?? path.join(path.dirname(web), "protocol.lock.json")), expected.lockText]);
  } else {
    console.log("[gen-protocol] SKIP web 产物（没有 hub 仓，用 --web-out 指定落点）");
  }
  const androidReady = root && fs.existsSync(root);
  if (androidReady) {
    const files = androidProtocolFiles(root, verifier);
    outputs.push(["安卓常量", path.resolve(opts["kotlin-out"] ?? files.kt), expected.kotlinText],
      ["安卓夹具快照", path.resolve(opts["fixtures-out"] ?? files.fixtures), expected.fixturesText],
      ["安卓 lock", path.resolve(opts["android-lock"] ?? files.lock), expected.lockText]);
  } else {
    console.log("[gen-protocol] SKIP 安卓仓缺席（用 --android 指定仓根）");
  }
  let drift = 0;
  for (const [label, file, want] of outputs) {
    if (opts.write) {
      if (byteDrift(file, want) === null) {
        console.log(`[gen-protocol] OK ${label} ${shown(file)}`);
        continue;
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, want);
      console.log(`[gen-protocol] WROTE ${shown(file)}`);
    } else {
      const why = byteDrift(file, want);
      if (why) drift++;
      console.log(`[gen-protocol] ${why ? "DRIFT" : "OK"} ${label} ${shown(file)} ${why ?? ""}`.trimEnd());
    }
  }
  if (drift) {
    console.log(`[gen-protocol] FAIL（漂移 ${drift} 件：改生成器后跑 --write，别手改产物）`);
    return 1;
  }
  if (!androidReady) {
    if (opts.check) console.log("[gen-protocol] SKIP（web 侧已核对；安卓目标缺席，rc=77 不是 PASS）");
    return 77;
  }
  if (opts.check) console.log(`[gen-protocol] PASS（三件产物 + 两份 lock 与契约同步：sha256 ${expected.sha256.slice(0, 12)}…）`);
  return 0;
}

if (import.meta.main ?? (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(`[gen-protocol] FAIL ${err.message}`);
    process.exitCode = 2;
  }
}
