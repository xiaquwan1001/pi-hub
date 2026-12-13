#!/usr/bin/env node
/**
 * 协议生成器（包内入口：`pi-hub-protocol/gen`，decouple-r4 §3.2-3）。
 *
 * 住在契约包里而不是 hub 仓：装了 `pi-hub-protocol` 的仓（web 仓 / 安卓仓 / 只解包本包的 CI）
 * 都能自己跑生成，不再依赖 hub 仓路径。hub 仓的 `scripts/gen-protocol.mjs` 只剩一层转发壳。
 *
 * 为什么要有：客户端各自手抄协议常量（web 的心跳/退避数字、安卓的事件名 when 分支、
 * 测试里喂的假帧），契约一改，抄的那份没有人替你发现。这里把「契约 → 客户端常量 + 夹具快照」
 * 变成**可重放的一步**：产物逐字节由 `protocol/endpoints.json` 决定，`--check` 一跑就知道漂没漂。
 *
 * 产物（文件头都带「勿手改」+ 契约 sha256；同一契约重复生成逐字节相同）：
 *   1) web 常量 `web/protocol.generated.js`：纯 ESM（无 `node:` import，浏览器/打包器直接吃）；
 *   2) 安卓常量 `.../dev/pi/hub/ProtocolGenerated.kt`：`object ProtocolGenerated`（const val + Set）；
 *   3) 安卓测试夹具 `app/src/test/resources/protocol-fixtures.json`：`protocol/fixtures/**` 的合并快照。
 *
 * 用法：
 *   node protocol/bin/gen.mjs --write|--check
 *     [--contract <json>] [--web-out <p>] [--kotlin-out <p>] [--fixtures-out <p>]
 *     [--android <dir>] [--web-lock <p>] [--android-lock <p>]
 *
 * 默认落点：契约 = 本包 `endpoints.json`；web 产物 = `<hub>/web/protocol.generated.js`；
 * 安卓产物 = `<同级>/pi-hub-android/...`（`--android` 可换目录）；`protocol.lock.json` 落在两客户端侧。
 *
 * 退出码：0=写出/同步 · 1=漂移（含产物/lock 缺文件）· 2=用法错误 · 77=安卓仓缺席（诚实 SKIP，不是 PASS）。
 * 不联网、不 spawn 服务。
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** 契约包根（`protocol/`，npm 安装后是 `node_modules/pi-hub-protocol/`）。 */
const PKG = path.resolve(HERE, "..");
/** hub 仓根：本包就在 hub 仓里时 = PKG 的父目录；单独安装时缺席（web 产物需要显式 --web-out）。 */
const HUB = fs.existsSync(path.join(PKG, "..", "web")) ? path.resolve(PKG, "..") : null;
const SUITE = HUB ? path.dirname(HUB) : null;
const DEFAULT_ANDROID = SUITE ? path.join(SUITE, "pi-hub-android") : null;

/** 三件产物与夹具快照共用的「勿手改」头标记（`scripts/check-protocol.mjs` 也认它）。 */
export const GENERATED_MARKER = "由 pi-hub-protocol 生成器（protocol/bin/gen.mjs）生成，勿手改";

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};

const MODE = flag("--write") ? "write" : flag("--check") ? "check" : null;
if (!MODE) {
  console.error("用法：node protocol/bin/gen.mjs --write|--check [--contract <json>] [--web-out <p>] [--kotlin-out <p>] [--fixtures-out <p>] [--android <dir>] [--web-lock <p>] [--android-lock <p>]");
  process.exit(2);
}

const CONTRACT_FILE = path.resolve(opt("--contract", path.join(PKG, "endpoints.json")));
const ANDROID = path.resolve(opt("--android", DEFAULT_ANDROID ?? path.join(PKG, ".no-android")));
/** web 产物落点：hub 仓内默认 `web/`；单独安装（没有 hub）时必须显式 `--web-out`，否则跳过。 */
const WEB_OUT = opt("--web-out", null)
  ? path.resolve(opt("--web-out", null))
  : HUB
    ? path.join(HUB, "web/protocol.generated.js")
    : null;
const KOTLIN_OUT = path.resolve(opt("--kotlin-out", path.join(ANDROID, "app/src/main/java/dev/pi/hub/ProtocolGenerated.kt")));
const FIXTURES_OUT = path.resolve(opt("--fixtures-out", path.join(ANDROID, "app/src/test/resources/protocol-fixtures.json")));
const WEB_LOCK_OUT = opt("--web-lock", null)
  ? path.resolve(opt("--web-lock", null))
  : WEB_OUT
    ? path.join(path.dirname(WEB_OUT), "protocol.lock.json")
    : null;
const ANDROID_LOCK_OUT = path.resolve(opt("--android-lock", path.join(ANDROID, "protocol.lock.json")));
const FIXTURES_DIR = path.join(PKG, "fixtures");

// ---------- 读契约 ----------
let contractText;
try {
  contractText = fs.readFileSync(CONTRACT_FILE, "utf8");
} catch (err) {
  console.error(`[gen-protocol] FAIL 读不到契约 ${CONTRACT_FILE}：${err.message}`);
  process.exit(2);
}
let contract;
try {
  contract = JSON.parse(contractText);
} catch (err) {
  console.error(`[gen-protocol] FAIL 契约不是合法 JSON ${CONTRACT_FILE}：${err.message}`);
  process.exit(2);
}
const SHA256 = createHash("sha256").update(contractText).digest("hex");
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
    console.error(`[gen-protocol] FAIL 契约缺 ${name}（连接常量是客户端断网时的唯一依据，不能缺席）`);
    process.exit(2);
  }
}
for (const [name, value] of [
  ["connection.stream.resume.boundaryFrame", stream.resume?.boundaryFrame],
  ["connection.stream.replay.gapFrame", replay.gapFrame],
]) {
  if (typeof value !== "string" || !value) {
    console.error(`[gen-protocol] FAIL 契约缺 ${name}`);
    process.exit(2);
  }
}

// ---------- 生成：web 常量（纯 ESM） ----------
/** JS/Kotlin 字符串字面量共用：JSON 的双引号转义对两边都合法（产物里的名字全是 ASCII）。 */
const q = (s) => JSON.stringify(String(s));
const header = (comment) =>
  [
    `${comment} ${GENERATED_MARKER}。`,
    `${comment} 契约：protocol/endpoints.json（sha256 ${SHA256}）· protocolVersion ${contract.protocolVersion}`,
    `${comment} 重新生成：node protocol/bin/gen.mjs --write`,
  ].join("\n");

function webSource() {
  const lines = [];
  lines.push(header("//"));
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
function kotlinSource() {
  const lines = [];
  // Kotlin 要求 package 在最前（注释可以在它前面），生成头放 package 之后更稳。
  lines.push("package dev.pi.hub");
  lines.push("");
  lines.push(header("//"));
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
  lines.push("}");
  lines.push("");
  return lines.join("\n");
}

// ---------- 生成：安卓测试夹具（`protocol/fixtures/**` 合并快照） ----------
function readFixtures() {
  const out = [];
  const walk = (dir, rel) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const abs = path.join(dir, name);
      const key = rel ? `${rel}/${name}` : name;
      if (fs.statSync(abs).isDirectory()) walk(abs, key);
      else if (name.endsWith(".json")) out.push({ path: key, file: abs });
    }
  };
  if (!fs.existsSync(FIXTURES_DIR)) {
    console.error(`[gen-protocol] FAIL 缺夹具目录 ${FIXTURES_DIR}（先跑 node protocol/fixtures.test.mjs 看覆盖）`);
    process.exit(2);
  }
  walk(FIXTURES_DIR, "");
  return out.map(({ path: rel, file }) => ({ path: rel, ...JSON.parse(fs.readFileSync(file, "utf8")) }));
}

function fixturesJson(fixtures) {
  return (
    JSON.stringify(
      { protocolVersion: contract.protocolVersion, sha256: SHA256, fixtures },
      null,
      2,
    ) + "\n"
  );
}

/** 输出用的相对路径：能相对 suite 就相对，否则绝对（单独安装的场景没有 suite）。 */
const shown = (file) => (SUITE && file.startsWith(`${SUITE}${path.sep}`) ? path.relative(SUITE, file) : file);

const webText = webSource();
const kotlinText = kotlinSource();
const fixtures = readFixtures();
const fixturesText = fixturesJson(fixtures);

// ---------- 客户端 vendoring 记录（decouple-r4 §3.2-4）：`protocol.lock.json` ----------
// 升级 = 改 lock + 重生成，一次 diff 可审：包版本 / 协议代 / 契约 sha256 三个数就能回答
// 「这份客户端产物是从哪一版契约长出来的」。
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(PKG, "package.json"), "utf8")).version;
const lockText =
  JSON.stringify(
    {
      package: "pi-hub-protocol",
      packageVersion: PKG_VERSION,
      protocolVersion: contract.protocolVersion,
      contractSha256: SHA256,
    },
    null,
    2,
  ) + "\n";

/** 生成物自身的不变量：web 产物必须是纯 ESM（不是 Node 模块）。 */
if (/from\s+["']node:|import\s*\(\s*["']node:/.test(webText)) {
  console.error("[gen-protocol] FAIL web 产物里出现了 `node:` import（浏览器/打包器会直接失败）");
  process.exit(2);
}
if (!webText.startsWith("//") || !webText.includes(GENERATED_MARKER)) {
  console.error("[gen-protocol] FAIL web 产物缺「勿手改」头（漂移检查与判归属都靠它）");
  process.exit(2);
}

// ---------- 写 / 检 ----------
const same = (file, want) => {
  try {
    return fs.readFileSync(file, "utf8") === want;
  } catch {
    return false;
  }
};
/** 安卓仓缺席（只拿 pi-hub 仓 / npm tarball 解包）⇒ 安卓产物无法核对，报 77 而不是假绿。 */
const androidReady = fs.existsSync(ANDROID);

if (MODE === "write") {
  if (WEB_OUT) {
    fs.mkdirSync(path.dirname(WEB_OUT), { recursive: true });
    fs.writeFileSync(WEB_OUT, webText);
    console.log(`[gen-protocol] WROTE ${shown(WEB_OUT)}`);
    if (WEB_LOCK_OUT) {
      fs.writeFileSync(WEB_LOCK_OUT, lockText);
      console.log(`[gen-protocol] WROTE ${shown(WEB_LOCK_OUT)}`);
    }
  } else {
    console.log("[gen-protocol] SKIP web 产物（单独安装：没有 hub 仓，用 --web-out/--web-lock 指定落点）");
  }
  if (!androidReady) {
    console.log(`[gen-protocol] SKIP 安卓产物（安卓仓缺席：${ANDROID}）`);
    console.log("[gen-protocol] SKIP 不是 PASS（规则 30：android 仓缺席时只写 web 产物）");
    process.exit(77);
  }
  fs.mkdirSync(path.dirname(KOTLIN_OUT), { recursive: true });
  fs.writeFileSync(KOTLIN_OUT, kotlinText);
  console.log(`[gen-protocol] WROTE ${shown(KOTLIN_OUT)}`);
  fs.mkdirSync(path.dirname(FIXTURES_OUT), { recursive: true });
  fs.writeFileSync(FIXTURES_OUT, fixturesText);
  console.log(`[gen-protocol] WROTE ${shown(FIXTURES_OUT)}`);
  fs.writeFileSync(ANDROID_LOCK_OUT, lockText);
  console.log(`[gen-protocol] WROTE ${shown(ANDROID_LOCK_OUT)}`);
  process.exit(0);
}

// --check：逐件比对；缺文件也算漂移。
let drift = 0;
const report = (label, file, want) => {
  if (!fs.existsSync(file)) {
    console.log(`[gen-protocol] DRIFT ${label} 缺文件 ${shown(file)}`);
    drift++;
    return;
  }
  if (same(file, want)) {
    console.log(`[gen-protocol] OK ${label} ${shown(file)}`);
    return;
  }
  drift++;
  const got = fs.readFileSync(file, "utf8").split("\n");
  const expect = want.split("\n");
  const at = got.findIndex((line, i) => line !== expect[i]);
  const line = at < 0 ? Math.min(got.length, expect.length) : at + 1;
  console.log(`[gen-protocol] DRIFT ${label} ${shown(file)}（首处不同在第 ${line} 行）`);
  console.log(`[gen-protocol]   现有：${(got[at] ?? "(文件更短)").slice(0, 120)}`);
  console.log(`[gen-protocol]   期望：${(expect[at] ?? "(文件更长)").slice(0, 120)}`);
};

if (WEB_OUT) {
  report("web 常量", WEB_OUT, webText);
  if (WEB_LOCK_OUT) report("web lock", WEB_LOCK_OUT, lockText);
} else {
  console.log("[gen-protocol] SKIP web 产物核对（单独安装：没有 hub 仓，用 --web-out 指定落点）");
}
if (!androidReady) {
  console.log(`[gen-protocol] SKIP 安卓产物（安卓仓缺席：${ANDROID}）`);
  if (drift) {
    console.log(`[gen-protocol] FAIL（漂移 ${drift} 件；安卓侧 SKIP 不是 PASS）`);
    process.exit(1);
  }
  console.log("[gen-protocol] SKIP（web 侧已核对；安卓目标缺席，rc=77 不是 PASS）");
  process.exit(77);
}
report("安卓常量", KOTLIN_OUT, kotlinText);
report("安卓夹具快照", FIXTURES_OUT, fixturesText);
report("安卓 lock", ANDROID_LOCK_OUT, lockText);

if (drift) {
  console.log(`[gen-protocol] FAIL（漂移 ${drift} 件：改生成器后跑 --write，别手改产物）`);
  process.exit(1);
}
console.log(`[gen-protocol] PASS（三件产物 + 两份 lock 与契约同步：sha256 ${SHA256.slice(0, 12)}…）`);
process.exit(0);
