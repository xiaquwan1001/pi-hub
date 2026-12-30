#!/usr/bin/env node
/**
 * 跨端 i18n 公共键目录校验（client-audit 02 R2 P2 · bin/check-i18n-common.mjs）。
 *
 * 为什么存在：web 与 android 各自手写 zh-CN / en 两张键表（约 1200 键），同名键里只有一小撮
 * 语义相同。把这一小撮抽成真源 `fixtures/i18n/common.zh-CN.json` + `common.en.json` 后，
 * 任何一端改坏一个公共键值、或删掉一个公共键，都必须有一条门能立即发现。
 *
 * 判据（`--check`，默认）：
 *   1) 真源两份文件是合法 JSON、值全为非空字符串、键集双向一致、zh/en 占位符集合一致；
 *   2) web `i18n.zh-CN.js` / `i18n.en.js` 的导出表（ZH_CN / EN）包含每个公共键且值逐字一致；
 *   3) android `StringsZhCn.kt` / `StringsEn.kt` 的键表包含每个公共键且值逐字一致
 *      （Kotlin 字符串转义反转义成运行期值后比较）。
 *   两端各自的 UI 结构差异键不做要求（只钉公共键，不改各自实现）。
 *
 * 退出码：0=全绿 / 1=有缺键或值不一致 / 2=用法错误或目录/文件缺失 / 77=侧仓缺席（诚实 SKIP）。
 * `--selftest`：把真源与两端键表复制到临时目录，逐类注入坏样本（篡改 web 值 / 篡改 android 值 /
 *   删 web 键 / 删 android 键 / 篡改真源值）必须 rc=1，好样本必须 rc=0。
 *
 * 零依赖：只用 node:fs / node:path / node:os / node:url / node:child_process。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.resolve(HERE, "..");
const PARENT = path.resolve(PKG, "..");
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
if (flag("-h") || flag("--help")) {
  console.log("用法：node bin/check-i18n-common.mjs --check|--selftest [--web-root <dir>] [--android-root <dir>] [--common-dir <dir>] [--legacy-compat]");
  process.exit(0);
}
const KNOWN = new Set(["--check", "--selftest", "--web-root", "--android-root", "--common-dir", "--legacy-compat"]);
for (let i = 0; i < argv.length; i++) {
  if (!KNOWN.has(argv[i])) {
    console.error(`[check-i18n-common] 未知参数 ${argv[i]}`);
    process.exit(2);
  }
  if (["--web-root", "--android-root", "--common-dir"].includes(argv[i])) i++;
}
const SELFTEST = flag("--selftest");
/** A4 批次4 并行入口：显式 `--legacy-compat` 读 C 的键表；默认仍读旧 app/。 */
const LEGACY_COMPAT = flag("--legacy-compat");
const ANDROID_SRC_REL = LEGACY_COMPAT
  ? ["legacy-compat", "src", "main", "java", "dev", "pi", "hub"]
  : ["app", "src", "main", "java", "dev", "pi", "hub"];

const pickWebRoot = () => {
  const explicit = opt("--web-root", null);
  if (explicit) return path.resolve(explicit);
  if (process.env.PI_HUB_WEB_REPO) return path.resolve(process.env.PI_HUB_WEB_REPO);
  // 当前布局（maintenance-slim-r2 T6）：协议嵌在 server 的 `packages/protocol`，网页在同级 `packages/web`；
  // 兼容旧并排 `pi-hub-web/` / 旧单仓 `web/`，以及协议外置时的 `pi-hub-server/packages/web`。
  const candidates = [
    path.join(PARENT, "web"),
    path.join(PARENT, "packages", "web"),
    path.join(PARENT, "pi-hub-server", "packages", "web"),
    path.join(PARENT, "..", "packages", "web"),
    path.join(PARENT, "pi-hub-web"),
  ];
  return candidates.find((d) => fs.existsSync(path.join(d, "i18n.zh-CN.js"))) ?? candidates[1];
};
const pickAndroidRoot = () => {
  const explicit = opt("--android-root", null);
  if (explicit) return path.resolve(explicit);
  if (process.env.PI_HUB_ANDROID_REPO) return path.resolve(process.env.PI_HUB_ANDROID_REPO);
  const candidates = [
    path.join(PARENT, "pi-hub-android"),
    path.join(PARENT, "..", "pi-hub-android"),
    path.join(PARENT, "..", "..", "pi-hub-android"),
  ];
  return (
    candidates.find((d) => fs.existsSync(path.join(d, ...ANDROID_SRC_REL))) ??
    candidates.find((d) => fs.existsSync(path.join(d, "app", "src", "main"))) ??
    candidates[2]
  );
};
const WEB_ROOT = pickWebRoot();
const ANDROID_ROOT = pickAndroidRoot();
const COMMON_DIR = path.resolve(opt("--common-dir", path.join(PKG, "fixtures", "i18n")));

const CJK_OR_TEXT = /\S/;
const placeholdersOf = (s) =>
  [...String(s).matchAll(/\{([A-Za-z0-9_]+)\}/g)]
    .map((m) => m[1])
    .sort()
    .join(",");

/** Kotlin 字符串字面量反转义（与 `pi-hub-server/scripts/check-i18n.mjs#unescapeKotlinString` 同口径）。 */
export function unescapeKotlinString(raw) {
  return raw.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_, esc) => {
    if (esc.length === 5 && esc[0] === "u") return String.fromCharCode(parseInt(esc.slice(1), 16));
    switch (esc) {
      case "n": return "\n";
      case "r": return "\r";
      case "t": return "\t";
      case "b": return "\b";
      case "f": return "\f";
      case "\\": return "\\";
      case '"': return '"';
      case "'": return "'";
      case "$": return "$";
      default: return esc;
    }
  });
}

/** 从 Android `Strings*.kt` 源码抽 `"key" to "value"` 键表（值还原为运行期字符串）。 */
export function parseKotlinTable(text) {
  const out = new Map();
  for (const m of String(text).matchAll(/"([^"]+)"\s+to\s+"((?:[^"\\]|\\.)*)"/g)) {
    out.set(m[1], unescapeKotlinString(m[2]));
  }
  return out;
}

function readJsonTable(file, label, failures) {
  if (!fs.existsSync(file)) {
    failures.push(`缺 ${label}：${file}`);
    return null;
  }
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    failures.push(`${label} 不是合法 JSON（${file}）：${err.message}`);
    return null;
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    failures.push(`${label} 顶层必须是 JSON 对象`);
    return null;
  }
  for (const [key, value] of Object.entries(doc)) {
    if (typeof value !== "string" || !CJK_OR_TEXT.test(value)) failures.push(`${label}.${key} 必须是非空字符串`);
  }
  return doc;
}

/**
 * 纯判定：分别把四个客户端键表与公共键真源逐字比对。
 * @returns {{failures:string[], stats:{common:number, webZh:number, webEn:number, androidZh:number, androidEn:number}}}
 */
export function evaluateCommon({ commonZh, commonEn, webZh, webEn, androidZh, androidEn }) {
  const failures = [];
  const keys = Object.keys(commonZh ?? {}).sort();
  const enKeys = Object.keys(commonEn ?? {}).sort();
  if (keys.length === 0) failures.push("公共键真源为空");
  if (JSON.stringify(keys) !== JSON.stringify(enKeys)) {
    const zhOnly = keys.filter((k) => !(k in (commonEn ?? {})));
    const enOnly = enKeys.filter((k) => !(k in (commonZh ?? {})));
    failures.push(`公共键真源 zh/en 键集不一致：zh-only=[${zhOnly.slice(0, 5).join(", ")}] en-only=[${enOnly.slice(0, 5).join(", ")}]`);
  }
  for (const key of keys) {
    if (typeof commonEn?.[key] === "string" && placeholdersOf(commonZh[key]) !== placeholdersOf(commonEn[key])) {
      failures.push(`公共键真源 ${key} 占位符不一致（zh={${placeholdersOf(commonZh[key])}} en={${placeholdersOf(commonEn[key])}}）`);
    }
  }
  const has = (table, key) => table instanceof Map ? table.has(key) : table !== null && typeof table === "object" && Object.prototype.hasOwnProperty.call(table, key);
  const get = (table, key) => (table instanceof Map ? table.get(key) : table?.[key]);
  const checkSide = (label, table, source) => {
    let missing = 0;
    let mismatch = 0;
    for (const key of keys) {
      const want = source[key];
      if (!has(table, key)) {
        failures.push(`[${label}] 缺公共键 ${key}（真源 ${JSON.stringify(want)}）`);
        missing++;
        continue;
      }
      const got = get(table, key);
      if (got !== want) {
        failures.push(`[${label}] 公共键 ${key} 值不一致：真源 ${JSON.stringify(want)}，实际 ${JSON.stringify(got)}`);
        mismatch++;
      }
    }
    return { missing, mismatch };
  };
  checkSide("web zh-CN", webZh, commonZh);
  checkSide("web en", webEn, commonEn);
  checkSide("android zh-CN", androidZh, commonZh);
  checkSide("android en", androidEn, commonEn);
  return {
    failures,
    stats: {
      common: keys.length,
      webZh: webZh instanceof Map ? webZh.size : Object.keys(webZh ?? {}).length,
      webEn: webEn instanceof Map ? webEn.size : Object.keys(webEn ?? {}).length,
      androidZh: androidZh instanceof Map ? androidZh.size : Object.keys(androidZh ?? {}).length,
      androidEn: androidEn instanceof Map ? androidEn.size : Object.keys(androidEn ?? {}).length,
    },
  };
}

async function loadWebTables() {
  const zhFile = path.join(WEB_ROOT, "i18n.zh-CN.js");
  const enFile = path.join(WEB_ROOT, "i18n.en.js");
  if (!fs.existsSync(zhFile) || !fs.existsSync(enFile)) return { error: `缺 web 键表：${zhFile} / ${enFile}` };
  // 用内容查询串绕开同进程 import 缓存（selftest 用子进程，这里主要是正的幂等）。
  const zhMod = await import(`${pathToFileURL(zhFile).href}?t=${fs.statSync(zhFile).mtimeMs}`);
  const enMod = await import(`${pathToFileURL(enFile).href}?t=${fs.statSync(enFile).mtimeMs}`);
  return { zh: zhMod.ZH_CN ?? null, en: enMod.EN ?? null };
}

function loadAndroidTables() {
  const dir = path.join(ANDROID_ROOT, ...ANDROID_SRC_REL);
  const zhFile = path.join(dir, "StringsZhCn.kt");
  const enFile = path.join(dir, "StringsEn.kt");
  if (!fs.existsSync(zhFile) || !fs.existsSync(enFile)) return { error: `缺 android 键表：${zhFile} / ${enFile}` };
  return {
    zh: parseKotlinTable(fs.readFileSync(zhFile, "utf8")),
    en: parseKotlinTable(fs.readFileSync(enFile, "utf8")),
  };
}

async function runCheck({ quiet = false } = {}) {
  const failures = [];
  const commonZh = readJsonTable(path.join(COMMON_DIR, "common.zh-CN.json"), "common.zh-CN.json", failures);
  const commonEn = readJsonTable(path.join(COMMON_DIR, "common.en.json"), "common.en.json", failures);
  if (!commonZh || !commonEn) {
    for (const f of failures) console.log(`[check-i18n-common] FAIL ${f}`);
    return { failures, stats: null };
  }
  if (!fs.existsSync(WEB_ROOT)) {
    console.log(`[check-i18n-common] SKIP web 仓缺席：${WEB_ROOT}`);
    return { failures: [], stats: null, skip: true };
  }
  if (!fs.existsSync(ANDROID_ROOT)) {
    console.log(`[check-i18n-common] SKIP android 仓缺席：${ANDROID_ROOT}`);
    return { failures: [], stats: null, skip: true };
  }
  const webTables = await loadWebTables();
  const ktTables = loadAndroidTables();
  if (webTables.error) failures.push(webTables.error);
  if (ktTables.error) failures.push(ktTables.error);
  const result = evaluateCommon({
    commonZh,
    commonEn,
    webZh: webTables.zh,
    webEn: webTables.en,
    androidZh: ktTables.zh,
    androidEn: ktTables.en,
  });
  failures.push(...result.failures);
  if (!quiet) {
    console.log(`[check-i18n-common] web=${WEB_ROOT}`);
    console.log(`[check-i18n-common] android=${ANDROID_ROOT}`);
    console.log(
      `[check-i18n-common] common=${result.stats.common} 键；` +
        `web zh=${result.stats.webZh} en=${result.stats.webEn}；android zh=${result.stats.androidZh} en=${result.stats.androidEn}`,
    );
    for (const f of failures) console.log(`[check-i18n-common] FAIL ${f}`);
    if (!failures.length) console.log(`[check-i18n-common] PASS（${result.stats.common} 个公共键在两端 zh-CN/en 逐字一致）`);
  }
  return { failures, stats: result.stats };
}

function loadCommonForFixture(dir) {
  return {
    zh: JSON.parse(fs.readFileSync(path.join(dir, "common.zh-CN.json"), "utf8")),
    en: JSON.parse(fs.readFileSync(path.join(dir, "common.en.json"), "utf8")),
  };
}

/** `--selftest`：临时目录副本 + 五类坏样本（两端篡改值 / 两端缺键 / 真源篡改）必须红。 */
async function runSelftest() {
  const webZhFile = path.join(WEB_ROOT, "i18n.zh-CN.js");
  const webEnFile = path.join(WEB_ROOT, "i18n.en.js");
  const androidDir = path.join(ANDROID_ROOT, ...ANDROID_SRC_REL);
  const androidZhFile = path.join(androidDir, "StringsZhCn.kt");
  const androidEnFile = path.join(androidDir, "StringsEn.kt");
  if (!fs.existsSync(webZhFile) || !fs.existsSync(androidZhFile)) {
    console.log("[check-i18n-common] SKIP selftest（缺 web/android 键表，无法构造真实副本）");
    return 77;
  }
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-i18n-common-selftest-"));
  let bad = 0;
  const report = (name, ok, detail = "") => {
    if (!ok) bad++;
    console.log(`${ok ? "PASS" : "FAIL"} i18n-common selftest:${name}${ok || !detail ? "" : ` —— ${detail}`}`);
  };
  try {
    const template = path.join(base, "template");
    const webTemplate = path.join(template, "web");
    const androidTemplate = path.join(template, "android", ...ANDROID_SRC_REL);
    const commonTemplate = path.join(template, "common");
    fs.mkdirSync(webTemplate, { recursive: true });
    fs.mkdirSync(androidTemplate, { recursive: true });
    fs.mkdirSync(commonTemplate, { recursive: true });
    fs.writeFileSync(path.join(webTemplate, "package.json"), `${JSON.stringify({ type: "module" }, null, 2)}\n`);
    fs.copyFileSync(webZhFile, path.join(webTemplate, "i18n.zh-CN.js"));
    fs.copyFileSync(webEnFile, path.join(webTemplate, "i18n.en.js"));
    const webI18nDir = path.join(WEB_ROOT, "i18n");
    if (fs.existsSync(webI18nDir)) fs.cpSync(webI18nDir, path.join(webTemplate, "i18n"), { recursive: true });
    fs.copyFileSync(androidZhFile, path.join(androidTemplate, "StringsZhCn.kt"));
    fs.copyFileSync(androidEnFile, path.join(androidTemplate, "StringsEn.kt"));
    for (const name of ["common.zh-CN.json", "common.en.json"]) {
      fs.copyFileSync(path.join(COMMON_DIR, name), path.join(commonTemplate, name));
    }
    let caseNo = 0;
    const runCase = async (mutate) => {
      const dir = path.join(base, `case-${++caseNo}`);
      fs.cpSync(template, dir, { recursive: true });
      mutate({
        webZh: path.join(dir, "web", "i18n.zh-CN.js"),
        webEn: path.join(dir, "web", "i18n.en.js"),
        androidZh: path.join(dir, "android", ...ANDROID_SRC_REL, "StringsZhCn.kt"),
        androidEn: path.join(dir, "android", ...ANDROID_SRC_REL, "StringsEn.kt"),
        commonZh: path.join(dir, "common", "common.zh-CN.json"),
        commonEn: path.join(dir, "common", "common.en.json"),
        webRoot: path.join(dir, "web"),
        androidRoot: path.join(dir, "android"),
        commonDir: path.join(dir, "common"),
      });
      const res = spawnSync(
        process.execPath,
        [
          fileURLToPath(import.meta.url),
          "--check",
          ...(LEGACY_COMPAT ? ["--legacy-compat"] : []),
          "--web-root",
          path.join(dir, "web"),
          "--android-root",
          path.join(dir, "android"),
          "--common-dir",
          path.join(dir, "common"),
        ],
        { encoding: "utf8" },
      );
      return { status: res.status, out: `${res.stdout ?? ""}${res.stderr ?? ""}` };
    };
    const mutateCommonValue = (file, key, value) => {
      const text = fs.readFileSync(file, "utf8");
      const re = new RegExp(`("${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`, "u");
      const out = text.replace(re, (_, head) => `${head}${JSON.stringify(value)}`);
      if (out === text) throw new Error(`锚点没命中 ${key} in ${file}`);
      fs.writeFileSync(file, out);
    };

    const good = await runCase(() => {});
    report("好样本 rc=0", good.status === 0, `rc=${good.status} ${good.out.trim().split("\n").slice(-2).join(" | ")}`);

    const webCase = await runCase(({ webZh }) => mutateCommonValue(webZh, "common.close", "改坏的关闭"));
    report("篡改 web zh-CN 公共键值 ⇒ rc=1", webCase.status === 1 && webCase.out.includes("common.close"), `rc=${webCase.status}`);

    const androidCase = await runCase(({ androidEn }) => {
      const text = fs.readFileSync(androidEn, "utf8");
      const out = text.replace('"common.close" to "Close"', '"common.close" to "Tampered"');
      if (out === text) throw new Error("android 锚点没命中");
      fs.writeFileSync(androidEn, out);
    });
    report("篡改 android en 公共键值 ⇒ rc=1", androidCase.status === 1 && androidCase.out.includes("common.close"), `rc=${androidCase.status}`);

    const webMissing = await runCase(({ webZh }) => {
      const text = fs.readFileSync(webZh, "utf8");
      const out = text.replace(/^\s*"common\.close":.*\n/m, "");
      if (out === text) throw new Error("web 缺键锚点没命中");
      fs.writeFileSync(webZh, out);
    });
    report("web zh-CN 删公共键 ⇒ rc=1（缺键必红）", webMissing.status === 1 && webMissing.out.includes("缺公共键 common.close"), `rc=${webMissing.status}`);

    const androidMissing = await runCase(({ androidZh }) => {
      const text = fs.readFileSync(androidZh, "utf8");
      const out = text.replace(/^\s*"common\.close" to .*\n/m, "");
      if (out === text) throw new Error("android 缺键锚点没命中");
      fs.writeFileSync(androidZh, out);
    });
    report("android zh-CN 删公共键 ⇒ rc=1（缺键必红）", androidMissing.status === 1 && androidMissing.out.includes("缺公共键 common.close"), `rc=${androidMissing.status}`);

    const sourceCase = await runCase(({ commonZh }) => mutateCommonValue(commonZh, "common.close", "真源换了"));
    report("篡改公共键真源值（客户端未改）⇒ rc=1", sourceCase.status === 1 && sourceCase.out.includes("common.close"), `rc=${sourceCase.status}`);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
  console.log(`i18n-common selftest：${bad === 0 ? "OK" : `FAIL（${bad} 条）`}`);
  return bad === 0 ? 0 : 1;
}

if (SELFTEST) process.exit(await runSelftest());
const result = await runCheck();
if (result.skip) process.exit(77);
process.exit(result.failures.length ? 1 : 0);
