#!/usr/bin/env node
/**
 * web/ 源目录 → web/dist/ 的零依赖构建器（web 自包含，decouple-r3 lane W）。
 *
 * 产物布局由 C-DIST 固定：index.html + 根作用域 sw.js/manifest + 子路径资产 + .build.json。
 * **模块清单不手写**：从入口 `app.js` 的 `import "./x.js"` 图递归发现，产物里自动补齐
 * 每个模块（含 `?v=` 注入）。版本串 = 目标文件（已注入后的）sha256 前 10 位，
 * 注入顺序是拓扑序：叶子模块先算哈希，引用方的 import 注入 `?v=` 后再算自己的哈希，
 * 最后 index.html 注入并算哈希。构建与时间无关（无时间戳），同一份源码连续构建逐字节相同。
 *
 * 只用 node:fs / node:path / node:crypto / node:os（--check 的临时目录）。
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** web/ 根（构建器自己住 `web/scripts/`）。 */
const WEB_ROOT = path.resolve(HERE, "..");
const REPO = path.resolve(WEB_ROOT, "..");
const DEFAULT_SRC = WEB_ROOT;
const DEFAULT_OUT = path.join(WEB_ROOT, "dist");

/** URL 版本串长度：与 src/static.mjs 的 ETag（16）分工不同，10 位足够区分本仓几十个文件。 */
export const VERSION_LEN = 10;
/** 入口模块（index.html 的 `<script type="module" src="/app.js">`）。 */
export const ENTRY_MODULE = "app.js";
/** index.html 里留给构建器展开 modulepreload 的位置。 */
const PRELOAD_MARKER = "<!--__PRELOADS__-->";
/** 构建清单文件名（自身不进 files，避免自引用哈希）。 */
const BUILD_META = ".build.json";
/** 整目录不进产物（构建器自身、产物、依赖）。 */
const SKIP_DIRS = new Set(["dist", "scripts", "node_modules"]);
/** 单文件不进产物（包元数据与文档；*.md 一律不进）。 */
const SKIP_FILES = new Set(["package.json", "package-lock.json"]);

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
/** 内容 → URL 版本串（sha256 前 10 位）。 */
export const contentVersion = (buf) => sha256(buf).slice(0, VERSION_LEN);

/**
 * 相对模块引用（`from "./x.js"`、`import "./lib/x.js"`、`import("../x.js")`）的**原始说明符**。
 *
 * decouple-r3 复核 P2-1：以前只认 `./x.js` 单段，`web/lib/big.js` 这类子目录模块会被漏掉
 * （既不进产物版本串，行数/环/孤儿门也看不见）。这里保留原始写法（`./`、`../` 都收），
 * 解析成相对 srcRoot 的路径由 [resolveSpecifier] 做（按引用方所在目录归一）。
 */
const SPECIFIER_RE = /(\bfrom\s*|\bimport\s*\(?\s*)(["'])(\.{1,2}\/[A-Za-z0-9._/-]+\.js)\2/g;

export function moduleSpecifiers(code) {
  return [...new Set([...code.matchAll(SPECIFIER_RE)].map((m) => m[3]))];
}

/** 把 [spec] 按引用方 [fromRel] 所在目录归一成相对 web/ 根 的路径；逃出根目录直接抛。 */
export function resolveSpecifier(fromRel, spec) {
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  if (resolved.startsWith("../") || resolved === "..") {
    throw new Error(`模块引用逃出 web/ 根：${fromRel} → ${spec}`);
  }
  return resolved;
}

/**
 * 从入口递归发现模块（`app.js` → 域模块 → 底座）。返回 name → {code, deps}。
 * 缺文件直接抛：产物少一个模块时页面会 404，不如在构建期就红。
 */
export function moduleGraph(srcRoot = DEFAULT_SRC) {
  const graph = new Map();
  const visit = (name) => {
    if (graph.has(name)) return;
    const abs = path.join(srcRoot, name);
    if (!fs.existsSync(abs)) throw new Error(`缺少模块: ${name}（${ENTRY_MODULE} 的 import 指向它）`);
    const code = fs.readFileSync(abs, "utf8");
    const deps = moduleSpecifiers(code).map((spec) => resolveSpecifier(name, spec));
    graph.set(name, { code, deps });
    for (const dep of deps) visit(dep);
  };
  visit(ENTRY_MODULE);
  return graph;
}

/** 拓扑序（被依赖的在前）：注入 `?v=` 必须按这个顺序算哈希。 */
export function injectOrder(graph) {
  const order = [];
  const seen = new Set();
  const walk = (name) => {
    if (seen.has(name)) return;
    seen.add(name);
    for (const dep of graph.get(name).deps) walk(dep);
    order.push(name);
  };
  walk(ENTRY_MODULE);
  return order;
}

/**
 * 把模块里的相对 import 改写成 `<原说明符>?v=<sha10>`（versions 里没有的保持原样）。
 * [fromRel] 是引用方相对 web/ 根的路径：目标版本按「引用方目录 + 说明符」解析后查表，
 * 子目录模块（`./lib/big.js`、`../x.js`）因此也能拿到版本串。
 */
export function injectModuleImports(code, versions, fromRel = ENTRY_MODULE) {
  return code.replace(SPECIFIER_RE, (match, prefix, quote, spec) => {
    const version = versions.get(resolveSpecifier(fromRel, spec));
    if (!version) return match;
    return match.replace(spec, `${spec}?v=${version}`);
  });
}

/**
 * 改写 index.html：`href|src="/x.css|js"` 打 `?v=<sha10>`，并把 marker 展开成
 * 入口静态 import 的 modulepreload 行（顺序 = 源码里的 import 顺序）。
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

/** 源目录里该进产物的文件（`/` 分隔的相对路径，排序）。 */
export function sourceFiles(srcRoot = DEFAULT_SRC) {
  const out = [];
  const stack = [""];
  while (stack.length) {
    const rel = stack.pop();
    const abs = rel ? path.join(srcRoot, rel) : srcRoot;
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".")) continue;
        if (SKIP_DIRS.has(relPath) || SKIP_DIRS.has(entry.name)) continue;
        stack.push(relPath);
        continue;
      }
      if (!entry.isFile()) continue;
      if (entry.name.startsWith(".")) continue;
      if (SKIP_FILES.has(entry.name) || entry.name.endsWith(".md")) continue;
      out.push(relPath);
    }
  }
  return out.sort();
}

/** 在内存里构建完整产物：返回 rel → Buffer。 */
export function buildAssets(srcRoot = DEFAULT_SRC) {
  const graph = moduleGraph(srcRoot);
  const versions = new Map();
  for (const name of injectOrder(graph)) {
    const node = graph.get(name);
    node.injected = injectModuleImports(node.code, versions, name);
    versions.set(name, contentVersion(Buffer.from(node.injected, "utf8")));
  }

  const assets = new Map();
  for (const rel of sourceFiles(srcRoot)) assets.set(rel, fs.readFileSync(path.join(srcRoot, rel)));
  for (const [name, node] of graph) assets.set(name, Buffer.from(node.injected, "utf8"));

  // 其余资产（css / 图标 / manifest / tutorial）按内容哈希，供 index.html 的 ?v= 使用
  for (const [rel, buf] of assets) if (!versions.has(rel)) versions.set(rel, contentVersion(buf));

  const indexHtml = assets.get("index.html").toString("utf8");
  assets.set("index.html", Buffer.from(injectIndexHtml(indexHtml, versions, graph.get(ENTRY_MODULE).deps), "utf8"));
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

const USAGE = `用法: node web/scripts/build.mjs [选项]

  --src <dir>   源目录（默认 web/ 自己）
  --out <dir>   产物目录（默认 web/dist）
  --write       显式写盘（默认行为；与 --check 同给时 --check 优先）
  --check       临时目录重建并与 --out 逐字节比对；漂移或缺失退出 1
  --quiet       成功时不打印摘要
  -h, --help    打印本帮助`;

function parseArgs(argv) {
  const opts = { src: DEFAULT_SRC, out: DEFAULT_OUT, check: false, write: false, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") opts.check = true;
    else if (arg === "--write") opts.write = true;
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

/** CLI 主体（server 侧 scripts/build-web.mjs 薄壳也调它）。 */
export function runCli(argv = process.argv.slice(2)) {
  try {
    const opts = parseArgs(argv);
    if (opts.check) {
      const problems = checkWeb(opts.src, opts.out);
      if (problems.length) {
        for (const problem of problems) console.error(`web-build --check: ${problem}`);
        console.error(`web-build --check: FAIL (${problems.length} 处漂移，重建: node web/scripts/build.mjs)`);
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

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runCli();
