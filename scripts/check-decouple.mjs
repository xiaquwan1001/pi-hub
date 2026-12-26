#!/usr/bin/env node
/**
 * 解耦门（r13-tidy C2）：服务端纯度 / 纯 API 部署 / 静态面安全，从评审看 diff 变成可执行判据。
 *
 * 为什么需要：decouple-r1 的三条不变量当时只写在计划里（服务端不认识 web 资产名、`PI_HUB_WEB=off`
 * 整体下线、静态面白名单/穿界硬线）。任何一次「顺手在 server.mjs 里读一下 index.html」都会把耦合
 * 长回来，而纯 API 部署恰好是最难人工回归的形态（要起真实例、改 env、看五条 404）。
 *
 * 口径（逐条对应 PLAN §2 C2；每条打印 PASS/FAIL/SKIP）：
 *   D1 `src/` 下所有 `.mjs` 出现 web 资产名（index.html / app.js / style.css / manifest.webmanifest / sw.js）
 *      只允许在 `src/static.mjs` / `src/web-surface.mjs`；命中打印 `文件:行 名字`。
 *      边界：刻意不列 `tutorial.html` —— `pi-hub web --tutorial`（src/cli/web.mjs）与 reach.mjs 的
 *      排障提示合法地称呼这一页（CLI 开本地文件，不是服务端静态面）。注释行也扫（注释同样在教人耦合）。
 *   D1/D2 的扫描面都是 `normalizeForScan(src)` 的产物（纯函数，见该函数注释）：先把同一表达式里的
 *      静态字符串拼接 concat 成字面量（`"index" + ".html"` → `"index.html"`、模板串 `${X}` 的静态段），
 *      再把跨行方法链 multiline 并回一行（`fs\n  .readFileSync(` → `fs.readFileSync(`）。
 *      没有这层归一，上面两种写法就能绕过逐行正则（r13-fixups R13-3）。
 *   D2 服务端不得自己拼 web 目录路径读盘：**同一行**（归一后）里既出现「web 目录引用」又有 `fs.*(`
 *      读盘调用即算命中；例外只有 `src/static.mjs`。这是**刻意窄**的口径（不做数据流分析）：
 *      只认 `fs.readFileSync|readFile|createReadStream|statSync|lstatSync|readdirSync|realpathSync|
 *      existsSync|openSync(` 与 web 目录字面量（`"web"` / `"web/…"` / `"../web/…"` / PI_HUB_WEB_ROOT /
 *      BUNDLED_WEB_ROOT / DIST_ROOT / `webRoot(`）；`/v1/web/*` 这种 API 路径不算。
 *      因此「版本戳经 admin.mjs 的 readWebAssetsVersion(webRoot())」与 `pi-hub web` 开教程页都不红；
 *      而 `fs.readFileSync(path.join(webRoot(), …))` 会红。
 *   D3 `PI_HUB_WEB=off` 起真实例（临时 HOME + 端口 0 + 127.0.0.1）：`/`、`/index.html`、`/app.js`、
 *      `/style.css`、`/v1/web/session` 全 404，`/v1/health` 200；结束必 close。
 *      D3 只有一种 SKIP：第三方包没装（npm 解包目录未 `npm i`）—— 环境前提，按 77 灰处理；
 *      源码被改坏 / 实例起不来一律 FAIL（D3 不允许被静默关掉，见 --selftest 最后一条样本）。
 *   D4 静态面安全抽样：白名单外扩展名（.sh）/ `..` 穿越 / symlink 逃逸 / root 优先级，直接断言
 *      `src/static.mjs` 的 `resolveStaticPath` / `pickWebRoot`。全量回归在 `test/web-routes.mjs`
 *      （`bash scripts/gate.sh --all` 跑）；这里不重复端到端。
 *   D5 `package.json` 的 `files` 覆盖 packages/web/dist（仓内 web 构建产物）与 docs/bin/src/systemd，
 *      且仓内路径真实存在（发布包不残缺：静态面、文档、CLI、服务端、unit 缺一个都装不起来）。
 *   `--selftest`：把**整份脚本**复制进夹具仓（`.tmp-tests/` 下 —— 父目录同源，第三方依赖按同样的
 *      目录链解析），11 类坏样本（6 条原有 + 5 条拼接/跨行绕过）必须让检查器变红，恢复后必须再次
 *      变绿；另外直接断言 `normalizeForScan` 的归一结果（纯函数，不靠夹具）。判定逻辑只有一份。
 *
 * 退出码：0=全部 PASS / 1=有 FAIL / 77=只有 SKIP（环境前提缺失：未 `npm i`、缺 android 源码、
 *          缺 slots 等；`gate.sh` 开跑前对 `pi-mailbox` / `pi-session-integrity` 逐个解析，
 *          任一缺失同样 77）。77 永远是灰，不是绿（规则 30）。
 * 用法：node scripts/check-decouple.mjs [--selftest]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { BUNDLED_WEB_ROOT, pickWebRoot, resolveStaticPath } from "../src/static.mjs";
import { WEB_ROOT, PROTOCOL_ROOT } from "./repo-paths.mjs";

const SELF = fileURLToPath(import.meta.url);
const HUB = path.resolve(path.dirname(SELF), "..");
const SUITE = path.resolve(HUB, "..");
/** repo-slim-r1 G1：web 唯一位置 = 仓内 `packages/web`（`PI_HUB_WEB_REPO` 覆盖供自测/阴性验证）。 */
const WEB_REPO = WEB_ROOT;
const PROTOCOL_REPO = PROTOCOL_ROOT;
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);

/** D1：服务端源码里不许出现的 web 资产名（模板除外，见 D1_EXEMPT）。 */
const WEB_ASSET_NAMES = ["index.html", "app.js", "style.css", "manifest.webmanifest", "sw.js"];
const D1_EXEMPT = new Set(["src/static.mjs", "src/web-surface.mjs"]);
/** D2：只有静态托管模块可以拼 web 目录路径读盘。 */
const D2_EXEMPT = new Set(["src/static.mjs"]);
/** D2 的「web 目录引用」信号：相对路径进 web/、裸 "web" 段（含归一后带尾斜杠的 "web/…"）、root 常量、webRoot()。 */
const WEB_DIR_REFS = [
  /\bPI_HUB_WEB_ROOT\b/,
  /\bBUNDLED_WEB_ROOT\b/,
  /\bDIST_ROOT\b/,
  /\bwebRoot\s*\(/,
  /["'`](?:\.\.?\/)+web\/[^"'`]*["'`]/,
  /["'`]web["'`]/,
  // `"web" + "/x"` 归一成 `"web/x"`：原两条都不认这种写法，必须单独收（PLAN §1.3 点名的绕过口）。
  /["'`]web\/[^"'`]*["'`]/,
  /["'`](?:\.\.?\/)*packages\/web\/[^"'`]*["'`]/,
];
const FS_READ = /\bfs\.(?:readFileSync|readFile|createReadStream|statSync|lstatSync|readdirSync|realpathSync|existsSync|openSync)\s*\(/;
/** D5：npm 包必须带上的顶层路径；另外单独核 `packages/web/dist`（仓内 web 构建产物）。 */
const D5_REQUIRED = ["docs", "bin", "src", "systemd"];
const D5_WEB_DIST = "packages/web/dist";

const relOf = (file) => path.relative(HUB, file).split(path.sep).join("/");

/** `src/` 下所有 `.mjs`（含 src/cli/ 子目录）：D1/D2 的扫描面。 */
function mjsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...mjsFiles(full));
    else if (entry.name.endsWith(".mjs")) out.push(full);
  }
  return out.sort();
}

// ---------- 扫描前归一（纯函数，D1/D2 共用） ----------
/**
 * D1/D2 的判据只认「源码写成了什么」，不认「写法绕了几道弯」。逐行正则于是有两个绕过口：
 *   ① 同一表达式里把字符串拼起来：`"index" + ".html"`、`"web" + "/"`、模板串 `${X}` 的静态段；
 *   ② 跨行写调用：`fs\n  .readFileSync(`。
 * 所以先归一、再匹配（口径仍与原来一样窄，只是空白/换行不再能改变结果）：
 *   - concat：连续静态字符串字面量按源码顺序接成一个字面量（模板串里可静态求值的 `${}` 也归进去）；
 *   - multiline：以 `.` 开头的续行（跨行方法链）并回上一行。
 * 纯函数：只读入参 src，不碰 fs；返回 [{ lineNo, text }]，lineNo 是归并**前**的物理行号（命中能直接 grep 到）。
 * 边界（刻意不扩）：注释内容原样保留（注释行照旧逐行扫，但不会把注释里的 `"a" + "b"` 拼成命中）；
 *   含动态 `${}` 的模板串与未知转义求不出静态值，保持原样；字符串/注释夹在 `+` 两侧时不归并。
 */
export function normalizeForScan(src) {
  return joinContinuationLines(joinConcatLiterals(String(src)));
}

const ESCAPE_CHARS = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", 0: "\0", "'": "'", '"': '"', "`": "`", "\\": "\\" };
const hasEscape = (ch) => Object.prototype.hasOwnProperty.call(ESCAPE_CHARS, ch);
const isSpace = (ch) => ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
const countNewlines = (text) => (text.match(/\n/g) ?? []).length;

function skipSpace(src, i) {
  let j = i;
  while (j < src.length && isSpace(src[j])) j++;
  return j;
}

/** 二元 `+`（不是 `++` / `+=`）。 */
const isBinaryPlus = (src, i) => src[i] === "+" && src[i + 1] !== "+" && src[i + 1] !== "=";

/** 注释结束位置（`//` 到行尾、`/*` 到 `*\/` 之后）。 */
function commentEnd(src, i) {
  if (src[i + 1] === "/") {
    const nl = src.indexOf("\n", i);
    return nl === -1 ? src.length : nl;
  }
  const close = src.indexOf("*/", i + 2);
  return close === -1 ? src.length : close + 2;
}

/**
 * 读一个字面量：返回 { end, value }；value=null 表示静态求不出（含插值/未知转义），end 仍指向字面量之后。
 * 非字面量起点返回 null（调用方按普通字符处理）。
 */
function readLiteral(src, i) {
  const lead = src[i];
  if (lead === "'" || lead === '"') return readQuoted(src, i);
  if (lead === "`") return readTemplate(src, i);
  return null;
}

function readQuoted(src, i) {
  const quote = src[i];
  let value = "";
  let resolvable = true;
  let j = i + 1;
  while (j < src.length) {
    const ch = src[j];
    if (ch === "\\") {
      const esc = src[j + 1];
      if (hasEscape(esc)) value += ESCAPE_CHARS[esc];
      else resolvable = false;
      j += 2;
      continue;
    }
    if (ch === quote) return { end: j + 1, value: resolvable ? value : null };
    if (ch === "\n") return { end: j, value: null };
    value += ch;
    j++;
  }
  return { end: src.length, value: null };
}

function readTemplate(src, i) {
  let value = "";
  let resolvable = true;
  let j = i + 1;
  while (j < src.length) {
    const ch = src[j];
    if (ch === "\\") {
      const esc = src[j + 1];
      if (hasEscape(esc)) value += ESCAPE_CHARS[esc];
      else resolvable = false;
      j += 2;
      continue;
    }
    if (ch === "`") return { end: j + 1, value: resolvable ? value : null };
    if (ch === "$" && src[j + 1] === "{") {
      const close = matchBrace(src, j + 1);
      if (close === -1) return { end: src.length, value: null };
      const sub = resolveStaticExpr(src.slice(j + 2, close - 1));
      if (sub === null) resolvable = false;
      else value += sub;
      j = close;
      continue;
    }
    value += ch;
    j++;
  }
  return { end: src.length, value: null };
}

/** `${...}` 的结束位置（`}` 之后）；不配对返回 -1。嵌套字面量要跳过，否则 `}` 会数错。 */
function matchBrace(src, open) {
  let depth = 0;
  let j = open;
  while (j < src.length) {
    const ch = src[j];
    if (ch === "/" && (src[j + 1] === "/" || src[j + 1] === "*")) {
      j = commentEnd(src, j);
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const lit = readLiteral(src, j);
      j = lit ? lit.end : j + 1;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return j + 1;
    }
    j++;
  }
  return -1;
}

/** `${expr}` 里只有静态字符串（或它们的 `+` 拼接）时返回其值；否则 null。 */
function resolveStaticExpr(expr) {
  const lit = readLiteral(expr, skipSpace(expr, 0));
  if (!lit) return null;
  const merged = mergeConcatLiterals(expr, lit);
  if (merged.value === null) return null;
  return skipSpace(expr, merged.end) >= expr.length ? merged.value : null;
}

/** 从已读到的第一个字面量出发，把同一表达式里连续拼的静态字符串接成一个。 */
function mergeConcatLiterals(src, first) {
  let value = first.value;
  let end = first.end;
  while (value !== null) {
    const plus = skipSpace(src, end);
    if (!isBinaryPlus(src, plus)) break;
    const next = readLiteral(src, skipSpace(src, plus + 1));
    if (!next || next.value === null) break;
    value += next.value;
    end = next.end;
  }
  return { value, end };
}

/** concat 归一：静态字符串拼接接成一个字面量（其余源码逐字节保留）。 */
function joinConcatLiterals(src) {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "/" && (src[i + 1] === "/" || src[i + 1] === "*")) {
      const stop = commentEnd(src, i);
      out += src.slice(i, stop);
      i = stop;
      continue;
    }
    const lit = readLiteral(src, i);
    if (lit) {
      const merged = mergeConcatLiterals(src, lit);
      const span = src.slice(i, merged.end);
      // 重写两种情形：真拼过（`"a" + "b"`）；或模板串里有可静态求值的 `${}`（`${X}` 的静态段）。
      const rewrite = merged.value !== null && (merged.end !== lit.end || span.includes("${"));
      // 把吃掉的新行补回去：虚拟行号必须等于物理行号（命中要能直接 grep 到原行）。
      out += rewrite ? JSON.stringify(merged.value) + "\n".repeat(countNewlines(span)) : src.slice(i, lit.end);
      i = merged.end;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** 续行尾部：停在标识符/括号/引号上才算「表达式没说完」（`;` `,` `{` 与中文注释不会中）。 */
const CONTINUABLE_TAIL = /[A-Za-z0-9_$)\]}"'`]$/;

/** multiline 归一：以 `.` 开头的续行并回上一行（`fs\n  .readFileSync(` → `fs.readFileSync(`）。 */
function joinContinuationLines(text) {
  const lines = [];
  let open = null; // 当前敞开着、还能被续行并回去的那一行；被吃掉的行走空行占位
  for (const [index, raw] of text.split("\n").entries()) {
    const trimmed = raw.trim();
    if (open && trimmed.startsWith(".") && !trimmed.startsWith("...") && CONTINUABLE_TAIL.test(open.text.trimEnd())) {
      open.text = `${open.text.trimEnd()}${trimmed}`;
      lines.push({ lineNo: index + 1, text: "" });
      continue;
    }
    // 行注释不打开续行（否则会把真代码归并进注释里，静默少扫）。
    const entry = { lineNo: index + 1, text: raw };
    lines.push(entry);
    open = !trimmed.startsWith("//") && CONTINUABLE_TAIL.test(raw.trimEnd()) ? entry : null;
  }
  return lines;
}

/** 逐行扫描（归一后）：`callback(text, lineNo, rel)` 返回非空即记为命中。 */
function scanNormalizedLines(files, callback) {
  const hits = [];
  for (const file of files) {
    const rel = relOf(file);
    for (const { lineNo, text } of normalizeForScan(fs.readFileSync(file, "utf8"))) {
      const hit = callback(text, lineNo, rel);
      if (hit) hits.push(hit);
    }
  }
  return hits;
}

// ---------- D1：服务端不认 web 资产名 ----------
function checkD1(files) {
  const scanned = files.filter((file) => !D1_EXEMPT.has(relOf(file)));
  const hits = scanNormalizedLines(scanned, (line, lineNo, rel) => {
    const name = WEB_ASSET_NAMES.find((n) => line.includes(n));
    return name ? `${rel}:${lineNo} ${name}` : null;
  });
  return hits.length
    ? { status: "FAIL", details: hits.map((h) => `服务端源码出现 web 资产名 ${h}`) }
    : { status: "PASS", details: [`扫描 ${scanned.length} 个 src/**/*.mjs，未出现 web 资产名`] };
}

// ---------- D2：服务端不自己拼 web 目录路径读盘 ----------
function checkD2(files) {
  const scanned = files.filter((file) => !D2_EXEMPT.has(relOf(file)));
  const hits = scanNormalizedLines(scanned, (line, lineNo, rel) => {
    if (!FS_READ.test(line)) return null;
    const ref = WEB_DIR_REFS.find((re) => re.test(line));
    return ref ? `${rel}:${lineNo}` : null;
  });
  return hits.length
    ? { status: "FAIL", details: hits.map((h) => `服务端自己拼 web 目录读盘（应委托 src/static.mjs）${h}`) }
    : { status: "PASS", details: [`扫描 ${scanned.length} 个 src/**/*.mjs，无 web 目录读盘`] };
}

function expectRejected(details, label, pathname, root) {
  if (resolveStaticPath(pathname, root) !== null) details.push(`${label}：${pathname} 应 404，却解析成了文件`);
}

// ---------- D4：静态面安全抽样 ----------
function checkD4() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-static-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-outside-"));
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-dist-"));
  const sourceRoot = BUNDLED_WEB_ROOT;
  const details = [];
  try {
    fs.writeFileSync(path.join(root, "probe.js"), "export const probe = 1;\n");
    fs.writeFileSync(path.join(root, "probe.sh"), "echo owned\n");
    fs.mkdirSync(path.join(root, "sub"));
    fs.writeFileSync(path.join(root, "sub", "nested.js"), "export const nested = 1;\n");
    fs.writeFileSync(path.join(outside, "escape.html"), "<!doctype html><title>outside</title>");
    let symlinkOk = true;
    try {
      fs.symlinkSync(path.join(outside, "escape.html"), path.join(root, "escape.html"));
    } catch {
      symlinkOk = false;
    }
    fs.writeFileSync(path.join(dist, "index.html"), "<!doctype html><title>dist</title>");

    expectRejected(details, "白名单外扩展名", "/probe.sh", root);
    expectRejected(details, "`..` 穿越", "/sub/../../package.json", root);
    expectRejected(details, "`..` 段（同目录）", "/sub/../probe.js", root);
    if (symlinkOk) expectRejected(details, "symlink 逃逸", "/escape.html", root);
    const allowed = resolveStaticPath("/probe.js", root);
    if (allowed !== fs.realpathSync(path.join(root, "probe.js"))) details.push("root 内白名单文件应放行：/probe.js");
    if (resolveStaticPath("/sub/nested.js", root) === null) details.push("root 子目录内白名单文件应放行：/sub/nested.js");

    const absent = path.join(dist, "missing");
    if (pickWebRoot({ env: {}, distRoot: dist, sourceRoot }) !== dist) details.push("root 优先级：dist 存在时应优先 dist");
    if (pickWebRoot({ env: {}, distRoot: absent, sourceRoot }) !== sourceRoot) {
      details.push("root 优先级：无 dist 时应回落源目录 packages/web");
    }
    const explicit = path.resolve(outside);
    if (pickWebRoot({ env: { PI_HUB_WEB_ROOT: explicit }, distRoot: dist, sourceRoot }) !== explicit) {
      details.push("root 优先级：PI_HUB_WEB_ROOT 应最优先");
    }

    const notes = [`白名单/穿越/symlink/root 优先级各 1 项抽样（全量由 test/web-routes.mjs 覆盖）`];
    if (!symlinkOk) notes.push("symlink 逃逸未测（文件系统不支持 symlink）");
    return { status: details.length ? "FAIL" : "PASS", details: details.length ? details : notes };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
    fs.rmSync(dist, { recursive: true, force: true });
  }
}

// ---------- D5：发布包 files 覆盖必需路径 ----------
function checkD5() {
  const pkgFile = path.join(HUB, "package.json");
  if (!fs.existsSync(pkgFile)) return { status: "FAIL", details: [`缺 ${relOf(pkgFile)}`] };
  const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
  const files = Array.isArray(pkg.files) ? pkg.files : [];
  const details = [];
  for (const entry of D5_REQUIRED) {
    if (!files.includes(entry)) details.push(`package.json files 缺 "${entry}"（发布包会少这一层）`);
    if (!fs.existsSync(path.join(HUB, entry))) details.push(`package.json files 声明了 ${entry}，但仓库里没有这个路径`);
  }
  if (!files.includes(D5_WEB_DIST)) details.push(`package.json files 缺 "${D5_WEB_DIST}"（仓内 web 构建产物不进发布包）`);
  if (!fs.existsSync(path.join(HUB, "packages", "web"))) details.push("仓内缺 packages/web（web 源目录唯一位置）");
  return details.length
    ? { status: "FAIL", details }
    : { status: "PASS", details: [`files 覆盖 ${D5_REQUIRED.join("/")} + ${D5_WEB_DIST}`] };
}

/** 第三方包没装（npm 解包目录未 npm i）是环境前提，不是耦合回归：只有它算 SKIP。 */
const isMissingPackage = (err) => err?.code === "ERR_MODULE_NOT_FOUND" && /Cannot find package/.test(String(err.message));

// ---------- D3：PI_HUB_WEB=off 纯 API 部署 ----------
async function checkD3() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-decouple-"));
  const ENV_KEYS = ["PI_HUB_CONFIG_DIR", "PI_HUB_UPLOAD_DIR", "PI_CODING_AGENT_SESSION_DIR", "PI_HUB_WEB", "PI_HUB_WEB_ROOT", "PI_HUB_NO_AUTH"];
  const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
  const restore = () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  let server = null;
  try {
    // config.mjs 在 import 期就把目录读成常量：env 必须先于 import 落好，否则会碰真实 ~/.config/pi-hub。
    process.env.PI_HUB_CONFIG_DIR = tmp;
    process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
    process.env.PI_CODING_AGENT_SESSION_DIR = path.join(tmp, "sessions");
    for (const dir of [process.env.PI_HUB_UPLOAD_DIR, process.env.PI_CODING_AGENT_SESSION_DIR]) fs.mkdirSync(dir, { recursive: true });
    delete process.env.PI_HUB_NO_AUTH;
    delete process.env.PI_HUB_WEB_ROOT;
    process.env.PI_HUB_WEB = "off";

    let mod;
    try {
      mod = await import(pathToFileURL(path.join(HUB, "src/server.mjs")).href);
    } catch (err) {
      return isMissingPackage(err)
        ? { status: "SKIP", details: [`读不到第三方依赖（先 npm install）：${String(err.message).split("\n")[0]}`] }
        : { status: "FAIL", details: [`导入 src/server.mjs 失败：${err?.stack ?? err}`] };
    }
    let address;
    try {
      server = mod.createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
      address = await server.listen({ port: 0, host: "127.0.0.1" });
    } catch (err) {
      return { status: "FAIL", details: [`PI_HUB_WEB=off 实例起不来：${err?.stack ?? err}`] };
    }
    const base = `http://127.0.0.1:${address.port}`;
    const details = [];
    for (const pathname of ["/", "/index.html", "/app.js", "/style.css", "/v1/web/session"]) {
      const res = await fetch(base + pathname);
      await res.text();
      if (res.status !== 404) details.push(`PI_HUB_WEB=off：${pathname} → ${res.status}（应 404）`);
    }
    const health = await fetch(`${base}/v1/health`, { headers: { authorization: `Bearer ${server.token}` } });
    const body = await health.json().catch(() => ({}));
    if (health.status !== 200 || body.ok !== true) details.push(`PI_HUB_WEB=off：/v1/health → ${health.status}（应 200 ok）`);
    return details.length
      ? { status: "FAIL", details }
      : { status: "PASS", details: [`off 模式：静态面 5 条 404 + /v1/health 200（临时 HOME，端口 ${address.port}）`] };
  } finally {
    if (server) await server.close().catch(() => {});
    restore();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------- 判定汇总：打印 + 退出码 ----------
function report(results) {
  for (const result of results) {
    console.log(`[decouple] ${result.status} ${result.id} ${result.name}`);
    for (const detail of result.details) console.log(`[decouple]   ${detail}`);
  }
  const fails = results.filter((r) => r.status === "FAIL").length;
  const skips = results.filter((r) => r.status === "SKIP").length;
  console.log(`[decouple] ${fails ? "FAIL" : skips ? "SKIP" : "PASS"}（FAIL=${fails} SKIP=${skips} PASS=${results.length - fails - skips}）`);
  return fails ? 1 : skips ? 77 : 0;
}

async function main() {
  const files = mjsFiles(path.join(HUB, "src"));
  const results = [
    { id: "D1", name: "服务端源码不认 web 资产名", ...checkD1(files) },
    { id: "D2", name: "服务端不自己拼 web 目录路径读盘", ...checkD2(files) },
    { id: "D4", name: "静态面安全抽样（白名单/穿越/symlink/root 优先级）", ...checkD4() },
    { id: "D5", name: "package.json files 覆盖协议/静态面/文档/CLI/服务端/unit", ...checkD5() },
    { id: "D3", name: "PI_HUB_WEB=off 纯 API 部署", ...(await checkD3()) },
  ];
  results.sort((a, b) => a.id.localeCompare(b.id));
  process.exit(report(results));
}

// ---------- --selftest：同一份判定逻辑在夹具仓上必须对坏样本变红 ----------
function selftest() {
  const fixtures = path.join(HUB, ".tmp-tests");
  fs.mkdirSync(fixtures, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(fixtures, "check-decouple-"));
  const hubTmp = path.join(tmp, "pi-hub");
  const copy = (rel) => fs.cpSync(path.join(HUB, rel), path.join(hubTmp, rel), { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PI_HUB_")));
  let lastOutput = "";
  let bad = 0;
  let rc = 1;
  const ok = (name, cond) => {
    console.log(`${cond ? "SELFTEST OK" : "SELFTEST FAIL"} ${name}`);
    if (!cond) bad++;
  };
  try {
    fs.mkdirSync(path.join(hubTmp, "scripts"), { recursive: true });
    // 副本要跑**副本里的**脚本：HUB 由脚本位置推出，跑原脚本会读回原仓（自测就假绿）。
    fs.copyFileSync(SELF, path.join(hubTmp, "scripts/check-decouple.mjs"));
    fs.copyFileSync(path.join(HUB, "scripts/repo-paths.mjs"), path.join(hubTmp, "scripts/repo-paths.mjs"));
    for (const rel of ["src", "docs", "bin", "systemd"]) copy(rel);
    // 自测夹具按新布局（hubTmp/packages/{web,protocol}）拷入源（跳过 .git/dist/node_modules）。
    fs.cpSync(WEB_REPO, path.join(hubTmp, "packages", "web"), {
      recursive: true,
      filter: (src) => !src.split(path.sep).some((part) => part === ".git" || part === "dist" || part === "node_modules"),
    });
    fs.cpSync(PROTOCOL_REPO, path.join(hubTmp, "packages", "protocol"), {
      recursive: true,
      filter: (src) => !src.split(path.sep).includes(".git"),
    });
    fs.copyFileSync(path.join(HUB, "package.json"), path.join(hubTmp, "package.json"));
    const script = path.join(hubTmp, "scripts/check-decouple.mjs");

    const run = () => {
      try {
        execFileSync(process.execPath, [script], { cwd: hubTmp, stdio: "pipe", encoding: "utf8", env });
        return 0;
      } catch (err) {
        lastOutput = `${err.stdout ?? ""}${err.stderr ?? ""}`;
        return err.status ?? 1;
      }
    };
    /** 改夹具里的一个文件跑一次，再原样恢复。 */
    const mutate = (rel, edit) => {
      const file = path.join(hubTmp, rel);
      const original = fs.readFileSync(file, "utf8");
      try {
        const next = edit(original);
        if (next === original) throw new Error(`selftest 样本没有改动 ${rel}`);
        fs.writeFileSync(file, next);
        return run();
      } finally {
        fs.writeFileSync(file, original);
      }
    };
    const expectRed = (name, rc) => {
      ok(name, rc === 1);
      if (rc !== 1) console.log(lastOutput.split("\n").slice(-6).join("\n"));
    };

    ok("基线夹具 rc=0", run() === 0);
    if (bad) console.log(lastOutput.split("\n").slice(-6).join("\n"));

    // 归一函数是纯函数：这里直接断言（下面的夹具样本再证明它确实接进了 D1/D2）。
    const concatLines = normalizeForScan('const asset = "index" + ".html";\n');
    ok(
      'normalizeForScan concat（拼接）：`"index" + ".html"` → `"index.html"`，行号仍是 1',
      concatLines.length === 2 && concatLines[0].lineNo === 1 && concatLines[0].text.includes('"index.html"'),
    );
    const multilineLines = normalizeForScan('const b = fs\n  .readFileSync(path.join("web", "tutorial.html"));\n');
    ok(
      "normalizeForScan multiline（跨行）：`fs\\n  .readFileSync(` 并成一行，行号仍是首行",
      multilineLines.length === 3 &&
        multilineLines[0].lineNo === 1 &&
        multilineLines[2].lineNo === 3 &&
        /\bfs\.readFileSync\s*\(/.test(multilineLines[0].text),
    );

    expectRed(
      "D1 源码塞 app.js → exit 1",
      mutate("src/pi-version.mjs", (text) => `${text}\n// 坏样本：服务端认识 web 资产名\nexport const asset = "app.js";\n`),
    );
    expectRed(
      "D2 服务端自己读 web/ → exit 1",
      mutate("src/pi-version.mjs", (text) => `${text}\nexport const probe = () => fs.readFileSync(new URL("../web/tutorial.html", import.meta.url));\n`),
    );
    expectRed(
      'D1 拼接资产名 `"index" + ".html"` → exit 1',
      mutate("src/pi-version.mjs", (text) => `${text}\n// 坏样本：字符串拼接绕过 D1 concat 归一\nexport const assetName = "index" + ".html";\n`),
    );
    expectRed(
      'D2 拼接 web 目录 `".." + "/web/…"` + fs.readFileSync → exit 1',
      mutate("src/pi-version.mjs", (text) => `${text}\nexport const probe = () => fs.readFileSync(".." + "/web/tutorial.html");\n`),
    );
    expectRed(
      'D2 拼接 web 目录 `"web" + "/…"` + fs.readFileSync → exit 1',
      mutate("src/pi-version.mjs", (text) => `${text}\nexport const probe = () => fs.readFileSync("web" + "/tutorial.html");\n`),
    );
    expectRed(
      'D2 跨行 `fs\\n  .readFileSync(path.join("web", …))` → exit 1',
      mutate("src/pi-version.mjs", (text) => `${text}\nexport const probe = () => fs\n  .readFileSync(path.join("web", "tutorial.html"));\n`),
    );
    expectRed(
      "D2 模板串静态段 `${…}` 归一到 webRoot( → exit 1",
      // 字面量里的 `${` 与反引号都要转义：样本源码要真的写出模板串，不能在检查器里就被求值。
      mutate("src/pi-version.mjs", (text) => `${text}\nexport const probe = () => fs.readFileSync(\`\${"webRoot"}()/x.js\`);\n`),
    );
    expectRed(
      "D3 off 模式放行 / → exit 1",
      mutate("src/server.mjs", (text) => text.replace("if (webEnabled()) {", "if (true) {")),
    );
    expectRed(
      "D4 白名单放行 .sh → exit 1",
      mutate("src/static.mjs", (text) => text.replace('  ".md",', '  ".md",\n  ".sh",')),
    );
    expectRed(
      "D5 files 去 docs → exit 1",
      mutate("package.json", (text) => {
        const pkg = JSON.parse(text);
        pkg.files = pkg.files.filter((f) => f !== "docs");
        return `${JSON.stringify(pkg, null, 2)}\n`;
      }),
    );
    expectRed(
      "D5 files 去 packages/web/dist → exit 1",
      mutate("package.json", (text) => {
        const pkg = JSON.parse(text);
        pkg.files = pkg.files.filter((f) => f !== "packages/web/dist");
        return `${JSON.stringify(pkg, null, 2)}\n`;
      }),
    );
    expectRed(
      "D3 被跳过（实例起不来）→ exit 1",
      mutate("src/server.mjs", (text) => `${text}\n// 坏样本：让 D3 无法运行\nexport const decoupleSelftest = (() => {\n  throw new Error("selftest: D3 不可运行");\n})();\n`),
    );

    ok("恢复后 rc=0（二次）", run() === 0);
    console.log(`SELFTEST ${bad === 0 ? "OK" : "FAIL"}`);
    rc = bad === 0 ? 0 : 1;
  } finally {
    // 夹具在仓内 `.tmp-tests/`（父目录同源 ⇒ 第三方依赖按同样目录链解析）；只能清自己的目录。
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  // 先清夹具再退出：process.exit() 会跳过 finally，留在仓里的夹具会让后续 gate 看到脏目录。
  process.exit(rc);
}

if (flag("--selftest")) selftest();
else await main();
