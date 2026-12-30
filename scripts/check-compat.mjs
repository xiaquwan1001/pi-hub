#!/usr/bin/env node
/**
 * 兼容矩阵门（suite-decouple-ui-i18n-r1 G1 / DEC1）：客户端-服务端解耦后，「谁跟谁的版本对得上」
 * 以前散在 check-protocol（server ↔ 契约）、gen-protocol --check（生成物逐字节）、test/protocol
 * （三仓版本读数字）三处，没有任何一条能把整张矩阵一次说清。拆仓后最容易出的就是「契约升了
 * 安卓/web 没重生成」「web 的 serverMin 高于服务端当前版本」「server 依赖声明（latest/范围）
 * 不满足仓库当前版本」这类**跨仓错版**——单仓 CI 全绿、合起来装不上。
 *
 * 口径（逐行打印 PASS/FAIL/SKIP；每一行只读不写）：
 *   C1  契约 `packages/protocol/endpoints.json` 合法：`protocolVersion` 正整数；sha256 契约字节。
 *   C2  协议元数据 `packages/protocol/package.json`（private，不再是独立发布包）：name=@pi-hub/protocol、version 是合法 semver。
 *   C3  web lock `packages/web/protocol.lock.json`：package/packageVersion/protocolVersion/contractSha256
 *       四字段分别 = 协议包名 / C2 版本 / C1 协议代 / C1 契约 sha256。
 *   C4  web 生成物 `packages/web/protocol.generated.js`：`PROTOCOL_VERSION` = C1 协议代；
 *       头部注释里的 `sha256 …` = C1 契约 sha256（手改/没重生成即红）。
 *   C5  web `package.json#piHub`：`protocolVersion` = C1 协议代；`serverMin` 合法 semver 且
 *       **不高于** server 包当前版本（serverMin 是「这份 web 要求的最低服务端版本」）。
 *   C6  server 自带 web（repo-slim-r1 G1）：`package.json#files` 含 `packages/web/dist`、不再声明
 *       `dependencies["pi-hub-web"]`；仓内 `packages/web` 的 package.json / lock / 生成物齐全且 web 版本
 *       与服务端版本对齐（不再从 npm 拉 pi-hub-web）。运维含义：web 与 server 同仓同版本号发布，改
 *       `packages/web` 也必须同步 bump server 版本（见 docs/PROTOCOL-COMPAT.md）。
 *   C7  android lock `pi-hub-android/protocol.lock.json`：同 C3 四字段。
 *   C8  android 生成物 `ProtocolGenerated.kt`：`const val VERSION` = C1 协议代；头部 `sha256 …` = C1 sha256。
 *   C9  server 内置协议（D5/T6）：协议目录必须在 server 仓内 `packages/protocol/`，且 server `package.json`
 *       **不得再声明任何独立协议依赖**（协议随 server 同仓发布，不再从 npm 拉包）。
 *   C10 server `src/protocol.mjs` 的 `PROTOCOL_VERSION` = C1 协议代（/v1/health 回给客户端的那个数）。
 *
 * 仓路径解析统一经 `scripts/repo-paths.mjs`：protocol/web 默认取仓内 `<server>/packages/{protocol,web}`
 * （env `PI_HUB_PROTOCOL_REPO` / `PI_HUB_WEB_REPO` 覆盖供自测/阴性验证）；android 默认取兄弟仓。
 * 某个仓整个不在（只拿单仓 checkout / npm 解包）⇒ 相关行 SKIP（整体 77 灰，不是绿）；仓在场但
 * 缺文件 ⇒ FAIL（不算缺席）。
 *
 * 退出码：0=全部 PASS / 1=有 FAIL / 77=只有 SKIP（仓缺席；SKIP 不是 PASS）。
 * `--selftest`：把整份脚本复制进 `.tmp-tests/` 夹具套件（四仓最小副本），坏样本逐个必须 exit 1：
 *   改 protocol 版本 / 改契约 protocolVersion / 改契约字节(sha) / 改 web serverMin / 改 web
 *   piHub.protocolVersion / 改 web lock / 改 web 生成物 / 改 android lock / 改 android 生成物 /
 *   删 files 的 packages/web/dist / 重新声明 pi-hub-web 依赖 / server 重新声明独立协议依赖 /
 *   改坏 packages/web 元数据（版本/piHub）/
 *   改坏 lock 或生成物 / 改 server 声明版本 / 删 android lock；
 *   另断言 android 仓整体缺席时 rc=77（空样本不是 PASS）。恢复后必须回绿。
 *
 * 用法：node scripts/check-compat.mjs [--protocol-verifier] [--selftest]
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { PROTOCOL_ROOT, WEB_ROOT, ANDROID_ROOT, protocolVerifierPaths } from "./repo-paths.mjs";
import { renderProtocol, byteDrift } from "../packages/protocol/bin/gen.mjs";

const SELF = fileURLToPath(import.meta.url);
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const HUB = path.resolve(path.dirname(SELF), "..");
const SUITE = path.resolve(HUB, "..");

const PROTOCOL_DIR = PROTOCOL_ROOT;
const WEB_DIR = WEB_ROOT;
const ANDROID_DIR = ANDROID_ROOT;
const IN_REPO_WEB_DIR = path.join(HUB, "packages", "web");

// ---------- 纯函数：semver 解析 / 比较 / 依赖声明满足 ----------
export function parseSemver(text) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(String(text ?? "").trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
}

/** 依赖声明是否是精确版本 pin（无范围符的 `1.2.3`）—— 现行口径禁止 pin，由 C6/C9 直接判红。 */
export function isExactPin(spec) {
  return /^\d+\.\d+\.\d+$/.test(String(spec ?? "").trim());
}

/**
 * 依赖声明是否满足给定包版本。接受 `latest` / `*`（不锁版本，随安装解析）与
 * `^1.2.3`、`~1.2.3`、`>=1.2.3`、精确 `1.2.3`。其余（workspace:、file:、git URL、范围并集）
 * 一律 false —— 矩阵门不替模糊声明背书（要用就得把规则写进这里）。
 */
export function rangeSatisfies(version, range) {
  const v = parseSemver(version);
  const spec = String(range ?? "").trim();
  if (!v || !spec) return false;
  if (spec === "latest" || spec === "*") return true;
  if (spec.startsWith("^")) {
    const b = parseSemver(spec.slice(1));
    if (!b || compareSemver(v, b) < 0) return false;
    if (b[0] > 0) return v[0] === b[0];
    if (b[1] > 0) return v[0] === 0 && v[1] === b[1];
    return v[0] === 0 && v[1] === 0 && v[2] === b[2];
  }
  if (spec.startsWith("~")) {
    const b = parseSemver(spec.slice(1));
    return Boolean(b) && compareSemver(v, b) >= 0 && v[0] === b[0] && v[1] === b[1];
  }
  if (spec.startsWith(">=")) {
    const b = parseSemver(spec.slice(2));
    return Boolean(b) && compareSemver(v, b) >= 0;
  }
  const pinned = parseSemver(spec);
  return Boolean(pinned) && compareSemver(v, pinned) === 0;
}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function readJson(file) {
  const text = readText(file);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** 生成物头部的契约 sha256（web 的 `sha256 <hex>` 与 kotlin 的 `sha256 <hex>` 同写法）。 */
const headerSha = (text) => text?.match(/sha256\s+([0-9a-f]{64})/)?.[1] ?? null;

const LOCK_FIELDS = ["package", "packageVersion", "protocolVersion", "contractSha256"];
/** 协议元数据的中性包标识（private 元数据，不发布；客户端 lock 的 package 字段与之一致）。 */
const PROTO_PACKAGE = "@pi-hub/protocol";

/** lock ↔ 契约/协议包的通用四字段对照（web/android 共用一份判定）；raw 非空时还核整份内容逐字节。 */
function lockProblems(label, raw, { contractVersion, contractSha, protoName, protoVersion, expectedText }) {
  if (raw === null) return [`缺 ${label}`];
  let lock;
  try {
    lock = JSON.parse(raw);
  } catch (err) {
    return [`${label} 不是合法 JSON：${err.message}`];
  }
  if (!lock || typeof lock !== "object" || Array.isArray(lock)) return [`${label} 不是 JSON 对象`];
  const problems = [];
  const keys = Object.keys(lock);
  for (const field of LOCK_FIELDS) {
    if (!(field in lock)) problems.push(`${label} 缺字段 ${field}`);
  }
  for (const extra of keys.filter((k) => !LOCK_FIELDS.includes(k))) {
    problems.push(`${label} 多出未声明字段 ${extra}`);
  }
  if (lock.package !== undefined && lock.package !== protoName) {
    problems.push(`${label} package = ${JSON.stringify(lock.package)}，应 ${JSON.stringify(protoName)}`);
  }
  if (lock.packageVersion !== undefined && lock.packageVersion !== protoVersion) {
    problems.push(`${label} packageVersion = ${JSON.stringify(lock.packageVersion)}，协议包 ${JSON.stringify(protoVersion)}`);
  }
  if (lock.protocolVersion !== undefined && lock.protocolVersion !== contractVersion) {
    problems.push(`${label} protocolVersion = ${JSON.stringify(lock.protocolVersion)}，契约 ${contractVersion}`);
  }
  if (lock.contractSha256 !== undefined && lock.contractSha256 !== contractSha) {
    problems.push(`${label} contractSha256 = ${JSON.stringify(lock.contractSha256)}，契约 ${contractSha}`);
  }
  if (expectedText !== undefined && raw !== expectedText) {
    problems.push(`${label} 内容与生成器期望不一致（逐字节；偏移 ${firstDiffOffset(raw, expectedText)}）`);
  }
  return problems;
}

/** 首个不同字节偏移（用于报告；不回显整份内容）。 */
function firstDiffOffset(actualText, expectedText) {
  const a = Buffer.from(actualText);
  const b = Buffer.from(expectedText);
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

// ---------- 矩阵本体 ----------
function collect({ verifier = false } = {}) {
  const rows = [];
  const row = (id, name, status, details) => rows.push({ id, name, status, details });
  const verdict = (id, name, problems, okDetails) =>
    row(id, name, problems.length ? "FAIL" : "PASS", problems.length ? problems : okDetails);

  // --- 契约 / 协议包（C1/C2）---
  const contractFile = path.join(PROTOCOL_DIR, "endpoints.json");
  const contractRaw = readText(contractFile);
  const hasProtocol = contractRaw !== null;
  let contract = null;
  if (hasProtocol) {
    try {
      contract = JSON.parse(contractRaw);
    } catch {
      contract = null;
    }
  }
  const contractVersion = contract?.protocolVersion;
  const contractSha = hasProtocol ? sha256(contractRaw) : null;
  /** 用生成器同源渲染期望产物：锁/生成物/夹具均按字节比对，不只看头部。 */
  let expected = null;
  let renderError = null;
  if (hasProtocol) {
    try {
      expected = renderProtocol({ packageDir: PROTOCOL_DIR, contractFile });
    } catch (err) {
      renderError = err.message;
    }
  }
  const expectedOrFail = (problems) => {
    if (renderError && problems.length === 0) problems.push(`生成器期望渲染失败：${renderError}`);
    return problems;
  };

  if (!hasProtocol) {
    row("C1", "契约 protocolVersion 与 sha256", "SKIP", [`缺协议仓契约 ${contractFile}`]);
  } else {
    const problems = [];
    if (!contract) problems.push(`${contractFile} 不是合法 JSON`);
    else if (!Number.isInteger(contractVersion) || contractVersion < 1) {
      problems.push(`契约 protocolVersion 不是正整数：${JSON.stringify(contractVersion)}`);
    }
    verdict("C1", "契约 protocolVersion 与 sha256", problems, [
      `protocolVersion=${contractVersion} sha256=${contractSha.slice(0, 12)}…`,
    ]);
  }

  const protoPkg = readJson(path.join(PROTOCOL_DIR, "package.json"));
  const protoVersion = protoPkg?.version;
  if (!hasProtocol) {
    row("C2", "协议包 package.json 版本", "SKIP", [`缺协议仓契约 ${contractFile}`]);
  } else {
    const problems = [];
    if (!protoPkg) problems.push(`缺/坏 ${path.join(PROTOCOL_DIR, "package.json")}`);
    else {
      if (protoPkg.name !== PROTO_PACKAGE) problems.push(`协议包 name = ${JSON.stringify(protoPkg.name)}，应 ${JSON.stringify(PROTO_PACKAGE)}`);
      if (!parseSemver(protoVersion)) problems.push(`协议包 version 不是合法 semver：${JSON.stringify(protoVersion)}`);
    }
    verdict("C2", "协议包 package.json 版本", problems, [`${PROTO_PACKAGE}@${protoVersion}`]);
  }

  // --- server 自身（C10 用；C6/C9 需要它的 dependencies）---
  const serverPkg = readJson(path.join(HUB, "package.json"));
  const serverVersion = serverPkg?.version;

  // --- web 侧（C3..C6）---
  const webPkg = readJson(path.join(WEB_DIR, "package.json"));
  const hasWeb = fs.existsSync(path.join(WEB_DIR, "app.js")) || webPkg !== null;
  if (!hasWeb) {
    row("C3", "web lock 与协议包/契约对齐", "SKIP", [`缺 web 仓（${WEB_DIR}）`]);
    row("C4", "web 生成物 PROTOCOL_VERSION/契约 sha", "SKIP", [`缺 web 仓（${WEB_DIR}）`]);
    row("C5", "web package.json piHub（protocolVersion/serverMin）", "SKIP", [`缺 web 仓（${WEB_DIR}）`]);
  } else {
    const webLockRaw = readText(path.join(WEB_DIR, "protocol.lock.json"));
    const lockFails = expectedOrFail(lockProblems("web protocol.lock.json", webLockRaw, {
      contractVersion,
      contractSha,
      protoName: PROTO_PACKAGE,
      protoVersion,
      expectedText: expected?.lockText,
    }));
    let webLock = null;
    try { webLock = webLockRaw === null ? null : JSON.parse(webLockRaw); } catch { webLock = null; }
    verdict("C3", "web lock 与协议包/契约对齐（四字段 + 内容逐字节）", lockFails, [
      `packageVersion=${webLock?.packageVersion} protocolVersion=${webLock?.protocolVersion} sha=${String(webLock?.contractSha256).slice(0, 12)}…`,
    ]);

    const webGenFile = path.join(WEB_DIR, "protocol.generated.js");
    const genText = readText(webGenFile);
    const genFails = [];
    if (genText === null) genFails.push(`缺 ${webGenFile}`);
    else {
      const version = Number(genText.match(/export const PROTOCOL_VERSION = (\d+)/)?.[1]);
      if (version !== contractVersion) {
        genFails.push(`web 生成物 PROTOCOL_VERSION = ${Number.isInteger(version) ? version : "缺"}，契约 ${contractVersion}`);
      }
      const sha = headerSha(genText);
      if (sha !== contractSha) {
        genFails.push(`web 生成物头部 sha256 = ${sha ?? "缺"}，契约 ${contractSha}`);
      }
      const drift = expected ? byteDrift(webGenFile, expected.webText) : null;
      if (drift) genFails.push(`web 生成物正文与期望逐字节不一致：${drift}`);
    }
    expectedOrFail(genFails);
    verdict("C4", "web 生成物 PROTOCOL_VERSION/契约 sha/正文逐字节", genFails, [
      `protocol.generated.js PROTOCOL_VERSION=${contractVersion} 头 sha 与整文件逐字节一致`,
    ]);

    const piHub = webPkg?.piHub;
    const hubFails = [];
    if (!webPkg) hubFails.push(`缺/坏 ${path.join(WEB_DIR, "package.json")}`);
    else if (!piHub || typeof piHub !== "object") hubFails.push("web package.json 缺 piHub 段（protocolVersion/serverMin）");
    else {
      if (piHub.protocolVersion !== contractVersion) {
        hubFails.push(`web piHub.protocolVersion = ${JSON.stringify(piHub.protocolVersion)}，契约 ${contractVersion}`);
      }
      const serverMin = parseSemver(piHub.serverMin);
      const serverNow = parseSemver(serverVersion);
      if (!serverMin) hubFails.push(`web piHub.serverMin 不是合法 semver：${JSON.stringify(piHub.serverMin)}`);
      else if (!serverNow) hubFails.push(`server package.json version 不是合法 semver：${JSON.stringify(serverVersion)}`);
      else if (compareSemver(serverNow, serverMin) < 0) {
        hubFails.push(`web piHub.serverMin = ${piHub.serverMin} 高于 server 当前版本 ${serverVersion}`);
      }
    }
    verdict("C5", "web package.json piHub（protocolVersion/serverMin）", hubFails, [
      `protocolVersion=${piHub.protocolVersion} serverMin=${piHub.serverMin} ≤ server ${serverVersion}`,
    ]);

  }

  // --- C6：server 自带 web（repo-slim-r1 G1）---
  {
    const C6_NAME = "server 自带 web（files 含 packages/web/dist + 仓内元数据/lock/生成物齐全且版本对齐）";
    const bundledFails = [];
    const inRepoPkg = readJson(path.join(IN_REPO_WEB_DIR, "package.json"));
    const files = Array.isArray(serverPkg?.files) ? serverPkg.files : [];
    if (!serverPkg) bundledFails.push(`缺/坏 ${path.join(HUB, "package.json")}`);
    else {
      if (!files.includes("packages/web/dist")) bundledFails.push('server package.json files 缺 "packages/web/dist"（发布包不带 web）');
      if (serverPkg.dependencies?.["pi-hub-web"] !== undefined) {
        bundledFails.push('server package.json dependencies 不得再声明 "pi-hub-web"（已并入 packages/web）');
      }
    }
    if (!inRepoPkg) bundledFails.push(`仓内缺/坏 ${path.join(IN_REPO_WEB_DIR, "package.json")}`);
    else if (inRepoPkg.version !== serverVersion) {
      bundledFails.push(`仓内 web 版本 ${JSON.stringify(inRepoPkg.version)} ≠ 服务端版本 ${JSON.stringify(serverVersion)}（同仓发布应对齐）`);
    }
    if (!fs.existsSync(path.join(IN_REPO_WEB_DIR, "protocol.lock.json"))) bundledFails.push("仓内缺 packages/web/protocol.lock.json");
    if (!fs.existsSync(path.join(IN_REPO_WEB_DIR, "protocol.generated.js"))) bundledFails.push("仓内缺 packages/web/protocol.generated.js");
    verdict("C6", C6_NAME, bundledFails, [
      `files 含 packages/web/dist；无 pi-hub-web 依赖；packages/web@${inRepoPkg?.version} 与 server@${serverVersion} 对齐，lock/生成物在仓内`,
    ]);
  }

  // --- android 侧（C7/C8）---
  // 默认仍读旧 app/；--protocol-verifier 显式改核 protocol-verifier/ 新路径，锁始终在安卓仓根。
  const androidReady = verifier
    ? fs.existsSync(ANDROID_DIR)
    : fs.existsSync(path.join(ANDROID_DIR, path.join("app", "src", "main")));
  if (!androidReady) {
    row("C7", "android lock 与协议包/契约对齐（四字段 + 内容逐字节）", "SKIP", [`缺 android 仓（${ANDROID_DIR}）`]);
    row("C8", "android 生成物与夹具逐字节/版本", "SKIP", [`缺 android 仓（${ANDROID_DIR}）`]);
  } else {
    const androidLockRaw = readText(path.join(ANDROID_DIR, "protocol.lock.json"));
    const lockFails = expectedOrFail(lockProblems("android protocol.lock.json", androidLockRaw, {
      contractVersion,
      contractSha,
      protoName: PROTO_PACKAGE,
      protoVersion,
      expectedText: expected?.lockText,
    }));
    if (fs.existsSync(path.join(ANDROID_DIR, "protocol-verifier", "protocol.lock.json"))) {
      lockFails.push("禁止 protocol-verifier/protocol.lock.json：安卓锁必须保持在仓根 protocol.lock.json 原位");
    }
    let androidLock = null;
    try { androidLock = androidLockRaw === null ? null : JSON.parse(androidLockRaw); } catch { androidLock = null; }
    verdict("C7", "android lock 与协议包/契约对齐（四字段 + 内容逐字节）", lockFails, [
      `packageVersion=${androidLock?.packageVersion} protocolVersion=${androidLock?.protocolVersion} sha=${String(androidLock?.contractSha256).slice(0, 12)}…`,
    ]);

    const vp = protocolVerifierPaths(ANDROID_DIR);
    const ktFile = verifier ? vp.kt : path.join(ANDROID_DIR, "app/src/main/java/dev/pi/hub/ProtocolGenerated.kt");
    const fixturesFile = verifier ? vp.fixtures : path.join(ANDROID_DIR, "app/src/test/resources/protocol-fixtures.json");
    const ktText = readText(ktFile);
    const ktFails = [];
    if (ktText === null) ktFails.push(`缺 ${ktFile}`);
    else {
      const version = Number(ktText.match(/const val VERSION = (\d+)/)?.[1]);
      if (version !== contractVersion) {
        ktFails.push(
          `android 生成物 VERSION = ${Number.isInteger(version) ? version : "缺"}，契约 ${contractVersion}`,
        );
      }
      const sha = headerSha(ktText);
      if (sha !== contractSha) ktFails.push(`android 生成物头部 sha256 = ${sha ?? "缺"}，契约 ${contractSha}`);
      const drift = expected ? byteDrift(ktFile, expected.kotlinText) : null;
      if (drift) ktFails.push(`android 生成物正文与期望逐字节不一致：${drift}`);
    }
    const fixturesText = readText(fixturesFile);
    if (fixturesText === null) ktFails.push(`缺 ${fixturesFile}`);
    else {
      let fixtures = null;
      try { fixtures = JSON.parse(fixturesText); } catch (err) { ktFails.push(`${fixturesFile} 不是合法 JSON：${err.message}`); }
      if (fixtures) {
        if (fixtures.protocolVersion !== contractVersion) {
          ktFails.push(`夹具快照 protocolVersion = ${JSON.stringify(fixtures.protocolVersion)}，契约 ${contractVersion}`);
        }
        if (fixtures.sha256 !== contractSha) {
          ktFails.push(`夹具快照 sha256 = ${String(fixtures.sha256).slice(0, 12)}…，契约 ${contractSha}`);
        }
      }
      const drift = expected ? byteDrift(fixturesFile, expected.fixturesText) : null;
      if (drift) ktFails.push(`夹具快照正文与期望逐字节不一致：${drift}`);
    }
    expectedOrFail(ktFails);
    verdict("C8", verifier ? "android protocol-verifier 生成物与夹具逐字节/版本" : "android 生成物与夹具逐字节/版本", ktFails, [
      `${verifier ? "protocol-verifier/" : ""}ProtocolGenerated.VERSION=${contractVersion} 头 sha 一致且整文件/夹具快照逐字节一致`,
    ]);
  }

  // --- server 侧（C9/C10）---
  const protoDeps = Object.entries(serverPkg?.dependencies ?? {}).filter(([name]) => /protocol/i.test(name));
  const C9_NAME = "server 内置协议（packages/protocol，不声明独立协议依赖）";
  const inRepoProtoDir = path.resolve(HUB, "packages", "protocol");
  if (protoDeps.length) {
    row("C9", C9_NAME, "FAIL", [
      `server package.json 不得再声明独立协议依赖（协议已并入 packages/protocol）：${JSON.stringify(Object.fromEntries(protoDeps))}`,
    ]);
  } else if (!hasProtocol) {
    row("C9", C9_NAME, "SKIP", [`未声明依赖，但缺协议契约无从对照`]);
  } else {
    const localFails = [];
    if (path.resolve(PROTOCOL_DIR) !== inRepoProtoDir) {
      localFails.push(`协议目录 ${PROTOCOL_DIR} 不是仓内 ${inRepoProtoDir}（协议必须随 server 同仓）`);
    }
    if (!parseSemver(protoVersion)) localFails.push(`协议元数据 version 不可读：${JSON.stringify(protoVersion)}`);
    verdict("C9", C9_NAME, localFails, [
      `packages/protocol@${protoVersion} 内置；server 无独立协议依赖`,
    ]);
  }

  const protocolSrc = readText(path.join(HUB, "src/protocol.mjs"));
  const declared = Number(protocolSrc?.match(/PROTOCOL_VERSION\s*=\s*(\d+)/)?.[1]);
  if (!Number.isInteger(declared)) {
    row("C10", "server src/protocol.mjs PROTOCOL_VERSION", "FAIL", [
      "src/protocol.mjs 缺 PROTOCOL_VERSION（/v1/health 回给客户端的协议版本）",
    ]);
  } else if (!hasProtocol) {
    row("C10", "server src/protocol.mjs PROTOCOL_VERSION", "SKIP", [
      `声明 ${declared}，但缺协议仓契约无从对照`,
    ]);
  } else {
    verdict(
      "C10",
      "server src/protocol.mjs PROTOCOL_VERSION",
      declared === contractVersion ? [] : [`server 声明 PROTOCOL_VERSION = ${declared}，契约 ${contractVersion}`],
      [`PROTOCOL_VERSION=${declared} = 契约`],
    );
  }

  return rows;
}

function report(rows) {
  for (const r of rows) {
    console.log(`[compat] ${r.status} ${r.id} ${r.name}`);
    for (const detail of r.details) console.log(`[compat]   ${detail}`);
  }
  const fails = rows.filter((r) => r.status === "FAIL").length;
  const skips = rows.filter((r) => r.status === "SKIP").length;
  console.log(
    `[compat] ${fails ? "FAIL" : skips ? "SKIP" : "PASS"}（FAIL=${fails} SKIP=${skips} PASS=${rows.length - fails - skips}）`,
  );
  return fails ? 1 : skips ? 77 : 0;
}

// ---------- --selftest：同一份判定逻辑在夹具套件上必须对坏样本变红 ----------
function selftest() {
  const fixtures = path.join(HUB, ".tmp-tests");
  fs.mkdirSync(fixtures, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(fixtures, "check-compat-"));
  const suite = path.join(tmp, "suite");
  const serverDir = path.join(suite, "pi-hub-server");
  const protocolDir = path.join(serverDir, "packages", "protocol");
  const webDir = path.join(serverDir, "packages", "web");
  const androidDir = path.join(suite, "pi-hub-android");
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PI_HUB_")));
  let lastOutput = "";
  let bad = 0;
  let rc = 1;

  const ok = (name, cond) => {
    console.log(`${cond ? "SELFTEST OK" : "SELFTEST FAIL"} ${name}`);
    if (!cond) bad++;
  };
  const copyFile = (from, to) => {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  };

  try {
    // 夹具四仓最小副本：只拷本门读的文件（脚本自己也要拷，HUB 由脚本位置推出）。
    copyFile(SELF, path.join(serverDir, "scripts/check-compat.mjs"));
    copyFile(path.join(HUB, "scripts/repo-paths.mjs"), path.join(serverDir, "scripts/repo-paths.mjs"));
    copyFile(path.join(HUB, "package.json"), path.join(serverDir, "package.json"));
    copyFile(path.join(HUB, "src/protocol.mjs"), path.join(serverDir, "src/protocol.mjs"));
    copyFile(path.join(PROTOCOL_DIR, "endpoints.json"), path.join(protocolDir, "endpoints.json"));
    copyFile(path.join(PROTOCOL_DIR, "package.json"), path.join(protocolDir, "package.json"));
    copyFile(path.join(PROTOCOL_DIR, "bin/gen.mjs"), path.join(protocolDir, "bin/gen.mjs"));
    copyFile(path.join(PROTOCOL_DIR, "bin/schema.mjs"), path.join(protocolDir, "bin/schema.mjs"));
    fs.cpSync(path.join(PROTOCOL_DIR, "fixtures"), path.join(protocolDir, "fixtures"), { recursive: true });
    for (const name of ["app.js", "package.json", "protocol.lock.json", "protocol.generated.js"]) {
      copyFile(path.join(WEB_DIR, name), path.join(webDir, name));
    }
    copyFile(path.join(ANDROID_DIR, "protocol.lock.json"), path.join(androidDir, "protocol.lock.json"));
    copyFile(
      path.join(ANDROID_DIR, "app/src/main/java/dev/pi/hub/ProtocolGenerated.kt"),
      path.join(androidDir, "app/src/main/java/dev/pi/hub/ProtocolGenerated.kt"),
    );
    copyFile(
      path.join(ANDROID_DIR, "app/src/test/resources/protocol-fixtures.json"),
      path.join(androidDir, "app/src/test/resources/protocol-fixtures.json"),
    );
    for (const rel of [
      "protocol-verifier/src/main/kotlin/dev/pi/hub/ProtocolGenerated.kt",
      "protocol-verifier/src/test/resources/protocol-fixtures.json",
    ]) {
      if (fs.existsSync(path.join(ANDROID_DIR, rel))) {
        copyFile(path.join(ANDROID_DIR, rel), path.join(androidDir, rel));
      }
    }
    const script = path.join(serverDir, "scripts/check-compat.mjs");

    const run = (args = []) => {
      try {
        execFileSync(process.execPath, [script, ...args], { cwd: suite, stdio: "pipe", encoding: "utf8", env });
        return 0;
      } catch (err) {
        lastOutput = `${err.stdout ?? ""}${err.stderr ?? ""}`;
        return err.status ?? 1;
      }
    };
    /** 改夹具里的一个文件跑一次，再原样恢复。 */
    const mutate = (file, edit) => {
      const original = fs.readFileSync(file, "utf8");
      try {
        const next = edit(original);
        if (next === original) throw new Error(`selftest 样本没有改动 ${file}`);
        fs.writeFileSync(file, next);
        return run();
      } finally {
        fs.writeFileSync(file, original);
      }
    };
    const expect = (name, wantRc, gotRc) => {
      ok(name, gotRc === wantRc);
      if (gotRc !== wantRc) console.log(lastOutput.split("\n").slice(-8).join("\n"));
    };

    expect("基线夹具 rc=0", 0, run());
    if (bad) console.log(lastOutput.split("\n").slice(-8).join("\n"));

    // 纯函数断言（不靠夹具）：依赖声明满足关系
    ok("rangeSatisfies：^1.10.1 满足 1.10.1/1.11.0，不满足 2.0.0",
      rangeSatisfies("1.10.1", "^1.10.1") && rangeSatisfies("1.11.0", "^1.10.1") && !rangeSatisfies("2.0.0", "^1.10.1"));
    ok("rangeSatisfies：精确版本只认相等",
      rangeSatisfies("0.61.2", "0.61.2") && !rangeSatisfies("0.61.3", "0.61.2"));
    ok("rangeSatisfies：latest / * 不锁版本，接受任意发布版",
      rangeSatisfies("1.19.0", "latest") && rangeSatisfies("0.79.0", "*"));
    ok("isExactPin：只认无范围符的精确版本",
      isExactPin("0.79.0") && !isExactPin("latest") && !isExactPin("^1.19.0") && !isExactPin("*"));

    const contractFile = path.join(protocolDir, "endpoints.json");
    const protoPkgFile = path.join(protocolDir, "package.json");
    const webPkgFile = path.join(webDir, "package.json");
    const webLockFile = path.join(webDir, "protocol.lock.json");
    const webGenFile = path.join(webDir, "protocol.generated.js");
    const androidLockFile = path.join(androidDir, "protocol.lock.json");
    const androidKtFile = path.join(androidDir, "app/src/main/java/dev/pi/hub/ProtocolGenerated.kt");
    const androidFixturesFile = path.join(androidDir, "app/src/test/resources/protocol-fixtures.json");
    const verifierKtFile = path.join(androidDir, "protocol-verifier/src/main/kotlin/dev/pi/hub/ProtocolGenerated.kt");
    const verifierFixturesFile = path.join(androidDir, "protocol-verifier/src/test/resources/protocol-fixtures.json");
    const serverPkgFile = path.join(serverDir, "package.json");
    const serverProtocolFile = path.join(serverDir, "src/protocol.mjs");

    expect(
      "改协议包版本（1.10.1 → 1.10.2）→ exit 1",
      1,
      mutate(protoPkgFile, (t) => `${t.replace(/"version":\s*"[^"]+"/, '"version": "1.10.2"')}`),
    );
    expect(
      "改契约 protocolVersion（1 → 2）→ exit 1",
      1,
      mutate(contractFile, (t) => {
        const doc = JSON.parse(t);
        doc.protocolVersion = (doc.protocolVersion ?? 1) + 1;
        return `${JSON.stringify(doc, null, 2)}\n`;
      }),
    );
    expect("改契约字节（末尾多一个换行 → sha 变）→ exit 1", 1, mutate(contractFile, (t) => `${t}\n`));
    expect(
      "改 web serverMin（→ 9.9.9，高于 server 版本）→ exit 1",
      1,
      mutate(webPkgFile, (t) => {
        const pkg = JSON.parse(t);
        pkg.piHub.serverMin = "9.9.9";
        return `${JSON.stringify(pkg, null, 2)}\n`;
      }),
    );
    expect(
      "改 web piHub.protocolVersion → exit 1",
      1,
      mutate(webPkgFile, (t) => {
        const pkg = JSON.parse(t);
        pkg.piHub.protocolVersion = (pkg.piHub.protocolVersion ?? 1) + 1;
        return `${JSON.stringify(pkg, null, 2)}\n`;
      }),
    );
    expect(
      "改 web lock protocolVersion → exit 1",
      1,
      mutate(webLockFile, (t) => {
        const lock = JSON.parse(t);
        lock.protocolVersion = (lock.protocolVersion ?? 1) + 1;
        return `${JSON.stringify(lock, null, 2)}\n`;
      }),
    );
    expect(
      "改 web lock contractSha256 → exit 1",
      1,
      mutate(webLockFile, (t) => {
        const lock = JSON.parse(t);
        lock.contractSha256 = "0".repeat(64);
        return `${JSON.stringify(lock, null, 2)}\n`;
      }),
    );
    expect(
      "改 web 生成物 PROTOCOL_VERSION → exit 1",
      1,
      mutate(webGenFile, (t) => t.replace(/export const PROTOCOL_VERSION = \d+/, "export const PROTOCOL_VERSION = 9")),
    );
    expect(
      "改 android lock packageVersion → exit 1",
      1,
      mutate(androidLockFile, (t) => {
        const lock = JSON.parse(t);
        lock.packageVersion = "9.9.9";
        return `${JSON.stringify(lock, null, 2)}\n`;
      }),
    );
    expect(
      "改 android 生成物 VERSION → exit 1",
      1,
      mutate(androidKtFile, (t) => t.replace(/const val VERSION = \d+/, "const val VERSION = 9")),
    );
    expect(
      "server 重新声明独立协议依赖（@pi-hub/protocol）→ exit 1",
      1,
      mutate(serverPkgFile, (t) => {
        const pkg = JSON.parse(t);
        pkg.dependencies = { ...(pkg.dependencies ?? {}), "@pi-hub/protocol": "latest" };
        return `${JSON.stringify(pkg, null, 2)}\n`;
      }),
    );
    expect(
      "删 server files 的 packages/web/dist → exit 1",
      1,
      mutate(serverPkgFile, (t) => {
        const pkg = JSON.parse(t);
        pkg.files = pkg.files.filter((f) => f !== "packages/web/dist");
        return `${JSON.stringify(pkg, null, 2)}\n`;
      }),
    );
    expect(
      "server 重新声明 pi-hub-web 依赖 → exit 1",
      1,
      mutate(serverPkgFile, (t) => {
        const pkg = JSON.parse(t);
        pkg.dependencies = { ...(pkg.dependencies ?? {}), "pi-hub-web": "latest" };
        return `${JSON.stringify(pkg, null, 2)}\n`;
      }),
    );
    expect(
      "改坏 packages/web/package.json 版本（与服务端不对齐）→ exit 1",
      1,
      mutate(webPkgFile, (t) => {
        const pkg = JSON.parse(t);
        pkg.version = "0.0.0";
        return `${JSON.stringify(pkg, null, 2)}\n`;
      }),
    );
    expect(
      "改 server 声明版本 PROTOCOL_VERSION → exit 1",
      1,
      mutate(serverProtocolFile, (t) => t.replace(/PROTOCOL_VERSION = \d+/, "PROTOCOL_VERSION = 9")),
    );

    // ---- 正文/锁内容漂移：不能只验头部或四字段值 ----
    expect(
      "改 android lock 内容（多一个未声明字段、四字段值仍对）→ exit 1",
      1,
      mutate(androidLockFile, (t) => `${t.replace(/\n}\s*$/, ',\n  "extra": true\n}\n')}`),
    );
    expect(
      "改 android lock 内容（仅增空白/格式漂移）→ exit 1",
      1,
      mutate(androidLockFile, (t) => t.replace(/\n/g, "\r\n")),
    );
    expect(
      "改 web lock 内容（仅末尾多一个换行）→ exit 1",
      1,
      mutate(webLockFile, (t) => `${t}\n`),
    );
    expect(
      "改 android ProtocolGenerated.kt 正文（头 5 行不变）→ exit 1",
      1,
      mutate(androidKtFile, (t) => `${t}\n// body-drift\n`),
    );
    expect(
      "改 android 夹具正文（顶层 sha256/protocolVersion 不变）→ exit 1",
      1,
      mutate(androidFixturesFile, (t) => {
        const doc = JSON.parse(t);
        doc.fixtures[0].note = "body-drift";
        return `${JSON.stringify(doc, null, 2)}\n`;
      }),
    );
    expect(
      "改 web 生成物正文（头部 sha256/PROTOCOL_VERSION 不变）→ exit 1",
      1,
      mutate(webGenFile, (t) => `${t}\n// body-drift\n`),
    );

    // --protocol-verifier：显式核新落点；锁仍在安卓仓根；缺件/正文漂移/错锁都红。
    ok("--protocol-verifier 基线 rc=0", run(["--protocol-verifier"]) === 0);
    const vKtOrig = fs.readFileSync(verifierKtFile, "utf8");
    fs.rmSync(verifierKtFile);
    expect("--protocol-verifier 缺 KT → exit 1", 1, run(["--protocol-verifier"]));
    fs.writeFileSync(verifierKtFile, vKtOrig);
    ok("--protocol-verifier 恢复 KT 后 rc=0", run(["--protocol-verifier"]) === 0);
    const vFixturesOrig = fs.readFileSync(verifierFixturesFile, "utf8");
    fs.writeFileSync(
      verifierFixturesFile,
      (() => { const d = JSON.parse(vFixturesOrig); d.fixtures[0].note = "v-drift"; return `${JSON.stringify(d, null, 2)}\n`; })(),
    );
    expect("--protocol-verifier 夹具正文漂移（头部不变）→ exit 1", 1, run(["--protocol-verifier"]));
    fs.writeFileSync(verifierFixturesFile, vFixturesOrig);
    const vLockOrig = fs.readFileSync(androidLockFile, "utf8");
    fs.writeFileSync(androidLockFile, vLockOrig.replace('"protocolVersion": 1', '"protocolVersion": 2'));
    expect("--protocol-verifier 根锁错 → exit 1", 1, run(["--protocol-verifier"]));
    fs.writeFileSync(androidLockFile, vLockOrig);
    ok("--protocol-verifier 恢复根锁后 rc=0", run(["--protocol-verifier"]) === 0);

    // 删文件 / 缺仓：缺文件是 FAIL，缺仓是 SKIP(77)，都不是绿。
    const androidLockOrig = fs.readFileSync(androidLockFile, "utf8");
    fs.rmSync(androidLockFile);
    expect("删 android protocol.lock.json → exit 1", 1, run());
    fs.writeFileSync(androidLockFile, androidLockOrig);
    ok("恢复 android lock 后 rc=0（二次）", run() === 0);

    const androidKtOrig = fs.readFileSync(androidKtFile, "utf8");
    fs.rmSync(androidKtFile);
    expect("删 android ProtocolGenerated.kt → exit 1", 1, run());
    fs.writeFileSync(androidKtFile, androidKtOrig);
    ok("恢复 android 生成物后 rc=0（三次）", run() === 0);

    const androidStash = path.join(tmp, "android-stash");
    fs.renameSync(androidDir, androidStash);
    expect("android 仓整体缺席 → rc=77（SKIP 不是 PASS）", 77, run());
    fs.renameSync(androidStash, androidDir);
    ok("恢复 android 仓后 rc=0（四次）", run() === 0);

    console.log(`SELFTEST ${bad === 0 ? "OK" : "FAIL"}`);
    rc = bad === 0 ? 0 : 1;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  // 先清夹具再退出：process.exit() 会跳过 finally，留在仓里的夹具会让后续 gate 看到脏目录。
  process.exit(rc);
}

if (flag("--selftest")) selftest();
else process.exit(report(collect({ verifier: flag("--protocol-verifier") })));
