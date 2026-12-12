#!/usr/bin/env node
/**
 * web/ 源目录 → web/dist/ 的零依赖构建器（decouple-r1 lane W，契约见 web/README.md）。
 *
 * 产物布局由 C-DIST 固定：index.html + 根作用域 sw.js/manifest + 子路径资产 + .build.json。
 * 版本串 = 目标文件 sha256 前 10 位，注入顺序是拓扑两遍：叶子模块先算哈希，
 * app.js 的静态/动态 import 注入 `?v=` 后再算自己的哈希，最后 index.html 注入并算哈希。
 * 构建结果与时间无关（无时间戳），同一份源码连续构建必须逐字节相同。
 *
 * 只用 node:fs / node:path / node:crypto / node:os（--check 的临时目录）。
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const DEFAULT_SRC = path.join(REPO, "web");
const DEFAULT_OUT = path.join(REPO, "web", "dist");

/** URL 版本串长度：与 src/static.mjs 的 ETag（16）分工不同，10 位足够区分本仓几十个文件。 */
export const VERSION_LEN = 10;
/** 叶子模块：app.js 依赖它们，先算哈希再做 import 注入。 */
export const LEAF_MODULES = ["stream.js", "model.js", "compose.js", "markdown.js"];
/** 必须存在的源文件（index.html 单独最后处理，其余原样拷贝，app.js 单独注入）。 */
const REQUIRED_FILES = [
  "index.html",
  "app.js",
  "model.js",
  "compose.js",
  "markdown.js",
  "stream.js",
  "style.css",
  "sw.js",
  "manifest.webmanifest",
  "tutorial.html",
];
/** 子目录按整目录拷贝（*.md 与 dist 自身排除）。 */
const ASSET_DIRS = ["icons"];
/** index.html 里留给构建器展开的位置。 */
const PRELOAD_MARKER = "<!--__PRELOADS__-->";
/** 构建清单文件名（自身不进 files，避免自引用哈希）。 */
const BUILD_META = ".build.json";

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
/** 内容 → URL 版本串（sha256 前 10 位）。 */
export const contentVersion = (buf) => sha256(buf).slice(0, VERSION_LEN);

/** 递归列文件，路径统一为 `/` 分隔的相对路径（构建清单跨平台稳定）。 */
function walkFiles(root, rel) {
  const dir = path.join(root, rel);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const relPath = `${rel}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walkFiles(root, relPath));
    else if (entry.isFile()) out.push(relPath);
  }
  return out;
}

/**
 * 改写 app.js 的相对模块引用：`from "./x.js"` 与 `import("./x.js")` → `./x.js?v=<sha10>`。
 * 返回静态 import（from 形式）的模块名，供 index.html 展开 modulepreload。
 */
export function injectAppImports(code, versions) {
  const staticImports = [];
  const withFrom = code.replace(
    /(\bfrom\s*)(["'])\.\/([A-Za-z0-9._-]+\.js)\2/g,
    (match, prefix, quote, name) => {
      const version = versions.get(name);
      if (!version) return match;
      if (!staticImports.includes(name)) staticImports.push(name);
      return `${prefix}${quote}./${name}?v=${version}${quote}`;
    },
  );
  const withDynamic = withFrom.replace(
    /(\bimport\s*\(\s*)(["'])\.\/([A-Za-z0-9._-]+\.js)\2(\s*\))/g,
    (match, prefix, quote, name, suffix) => {
      const version = versions.get(name);
      if (!version) return match;
      return `${prefix}${quote}./${name}?v=${version}${quote}${suffix}`;
    },
  );
  return { code: withDynamic, staticImports };
}

/**
 * 改写 index.html：`href|src="/x.css|js"` 打 `?v=<sha10>`，并把 marker 展开成
 * app.js 静态 import 的 modulepreload 行（顺序 = 源码里的 import 顺序）。
 */
export function injectIndexHtml(html, versions, staticImports) {
  if (!html.includes(PRELOAD_MARKER)) {
    throw new Error(`index.html 缺少 ${PRELOAD_MARKER} marker，无法展开 modulepreload`);
  }
  const withVersions = html.replace(
    /(\b(?:href|src)\s*=\s*)(["'])\/([A-Za-z0-9._/-]+\.(?:css|js))\2/g,
    (match, prefix, quote, rel) => {
      const version = versions.get(rel);
      if (!version) return match;
      return `${prefix}${quote}/${rel}?v=${version}${quote}`;
    },
  );
  const links = staticImports.map((name) => {
    const version = versions.get(name);
    if (!version) throw new Error(`modulepreload 目标没有构建产物: ${name}`);
    return `<link rel="modulepreload" href="/${name}?v=${version}" />`;
  });
  return withVersions.replace(PRELOAD_MARKER, links.join(`\n    `));
}

/** 读取全部构建输入（index.html 稍后单独注入，先不放进 assets 的哈希集合里）。 */
function readInputs(srcRoot) {
  const assets = new Map();
  for (const rel of REQUIRED_FILES) {
    if (rel === "index.html") continue;
    const abs = path.join(srcRoot, rel);
    if (!fs.existsSync(abs)) throw new Error(`缺少源文件: ${rel}`);
    assets.set(rel, fs.readFileSync(abs));
  }
  for (const dir of ASSET_DIRS) {
    for (const rel of walkFiles(srcRoot, dir)) {
      if (rel.endsWith(".md")) continue;
      assets.set(rel, fs.readFileSync(path.join(srcRoot, rel)));
    }
  }
  const indexPath = path.join(srcRoot, "index.html");
  if (!fs.existsSync(indexPath)) throw new Error("缺少源文件: index.html");
  return { assets, indexHtml: fs.readFileSync(indexPath, "utf8") };
}

/** 在内存里构建完整产物：返回 rel → Buffer。 */
export function buildAssets(srcRoot) {
  const { assets, indexHtml } = readInputs(srcRoot);

  const leafVersions = new Map(LEAF_MODULES.map((name) => [name, contentVersion(assets.get(name))]));
  const injected = injectAppImports(assets.get("app.js").toString("utf8"), leafVersions);
  assets.set("app.js", Buffer.from(injected.code, "utf8"));

  const versions = new Map([...assets].map(([rel, buf]) => [rel, contentVersion(buf)]));
  const indexOut = injectIndexHtml(indexHtml, versions, injected.staticImports);
  assets.set("index.html", Buffer.from(indexOut, "utf8"));
  return assets;
}

/** 构建清单：{version, files:{相对路径: sha256 全串}}，键排序、无时间戳 ⇒ 可重复。 */
export function buildManifest(assets) {
  const files = {};
  for (const rel of [...assets.keys()].sort()) files[rel] = sha256(assets.get(rel));
  const fingerprint = [...assets.keys()]
    .sort()
    .map((rel) => `${rel}\0${files[rel]}\n`)
    .join("");
  return { version: sha256(Buffer.from(fingerprint, "utf8")).slice(0, 16), files };
}

/** 把产物写进 outRoot（先清空，旧产物不会残留成假 drift）。 */
export function writeAssets(assets, outRoot) {
  fs.rmSync(outRoot, { recursive: true, force: true });
  fs.mkdirSync(outRoot, { recursive: true });
  for (const [rel, buf] of assets) {
    const abs = path.join(outRoot, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, buf);
  }
  const manifest = buildManifest(assets);
  fs.writeFileSync(path.join(outRoot, BUILD_META), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** 构建到 outDir；返回 {version, files}。 */
export function buildWeb(srcDir = DEFAULT_SRC, outDir = DEFAULT_OUT) {
  const srcRoot = path.resolve(srcDir);
  const outRoot = path.resolve(outDir);
  if (outRoot === srcRoot) throw new Error("--out 不能等于 --src");
  if (srcRoot.startsWith(outRoot + path.sep)) throw new Error("--out 不能是 --src 的父目录（构建前会清空）");
  if (!fs.existsSync(srcRoot)) throw new Error(`源目录不存在: ${srcRoot}`);
  return writeAssets(buildAssets(srcRoot), outRoot);
}

/** 递归列出目录下全部文件（`/` 分隔的相对路径）。 */
function listTree(root) {
  if (!fs.existsSync(root)) return [];
  const out = [];
  const stack = [""];
  while (stack.length) {
    const rel = stack.pop();
    for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) stack.push(relPath);
      else if (entry.isFile()) out.push(relPath);
    }
  }
  return out.sort();
}

/** 逐字节比对两个目录；返回漂移清单（空数组 = 一致）。 */
export function diffDirs(expectedRoot, actualRoot) {
  const expected = new Set(listTree(expectedRoot));
  const actual = new Set(listTree(actualRoot));
  const problems = [];
  for (const rel of [...expected].sort()) {
    if (!actual.has(rel)) {
      problems.push(`missing: ${rel}`);
      continue;
    }
    const want = fs.readFileSync(path.join(expectedRoot, rel));
    const got = fs.readFileSync(path.join(actualRoot, rel));
    if (!want.equals(got)) problems.push(`stale: ${rel}`);
  }
  for (const rel of [...actual].sort()) {
    if (!expected.has(rel)) problems.push(`extra: ${rel}`);
  }
  return problems;
}

/** --check：临时目录重建后与现有 dist 逐字节比对。 */
export function checkWeb(srcDir = DEFAULT_SRC, outDir = DEFAULT_OUT) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-web-build-"));
  try {
    buildWeb(srcDir, tmp);
    return diffDirs(tmp, path.resolve(outDir));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const USAGE = `用法: node scripts/build-web.mjs [选项]

  --src <dir>   源目录（默认 <repo>/web）
  --out <dir>   产物目录（默认 <repo>/web/dist）
  --check       临时目录重建并与 --out 逐字节比对；漂移或缺失退出 1
  --quiet       成功时不打印摘要
  -h, --help    打印本帮助`;

function parseArgs(argv) {
  const opts = { src: DEFAULT_SRC, out: DEFAULT_OUT, check: false, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") opts.check = true;
    else if (arg === "--quiet") opts.quiet = true;
    else if (arg === "-h" || arg === "--help") {
      console.log(USAGE);
      process.exit(0);
    } else if (arg === "--src" || arg === "--out") {
      const value = argv[++i];
      if (!value) throw new Error(`${arg} 需要目录参数`);
      opts[arg.slice(2)] = path.resolve(value);
    } else if (arg.startsWith("--src=")) opts.src = path.resolve(arg.slice("--src=".length));
    else if (arg.startsWith("--out=")) opts.out = path.resolve(arg.slice("--out=".length));
    else throw new Error(`未知参数: ${arg}\n\n${USAGE}`);
  }
  return opts;
}

function main() {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.check) {
      const problems = checkWeb(opts.src, opts.out);
      if (problems.length) {
        for (const problem of problems) console.error(`web-build --check: ${problem}`);
        console.error(`web-build --check: FAIL (${problems.length} 处漂移，重建: node scripts/build-web.mjs)`);
        process.exit(1);
      }
      if (!opts.quiet) console.log(`web-build --check: OK (${path.relative(REPO, opts.out) || opts.out})`);
      return;
    }
    const manifest = buildWeb(opts.src, opts.out);
    if (!opts.quiet) {
      const count = Object.keys(manifest.files).length;
      console.log(`web-build: ${count} files, version ${manifest.version} -> ${path.relative(REPO, opts.out) || opts.out}`);
    }
  } catch (error) {
    console.error(`web-build: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
