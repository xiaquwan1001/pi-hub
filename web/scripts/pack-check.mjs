#!/usr/bin/env node
/**
 * pi-hub-web 独立打包器 + 打包断言（decouple-r2 lane W；decouple-r3 搬进 web/scripts/ 自包含）。
 *
 * 流程：构建 web/dist（C-DIST 不变）→ `npm pack web/`（--pack-destination 落**临时目录**，
 * 不出网、不 publish）→ 解 tar → 断言：
 *   1. tar 内**只**有 `package/dist/**` 与包元数据（package.json / README / LICENSE / CHANGELOG）；
 *      web 源文件（如 `package/app.js`、`package/web/...`）一律不许出现；
 *   2. 三件必需文件在：`package/dist/index.html`、`package/dist/app.js`、`package/dist/.build.json`；
 *   3. `.build.json` 的 files 表 sha256 与解出的文件内容一致（篡改 dist 文件必红）。
 *
 * 只用 Node 内置模块 + 系统 npm/tar（子进程，无网络访问）。
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** web/ 根（本脚本住 `web/scripts/`）：构建器与包元数据都在它下面。 */
const WEB_DIR = path.resolve(HERE, "..");
const REPO = path.resolve(WEB_DIR, "..");
const BUILD_WEB = path.join(HERE, "build.mjs");

/** 包内必须有这三件（C-DIST 入口 / 主脚本 / 构建清单）。 */
export const REQUIRED_PACKAGE_FILES = ["package/dist/index.html", "package/dist/app.js", "package/dist/.build.json"];
/** dist 之外允许的包元数据（npm 自动附带；多余的名堂一律算违规）。 */
const METADATA_ENTRIES = new Set([
  "package/package.json",
  "package/README.md",
  "package/README",
  "package/LICENSE",
  "package/LICENCE",
  "package/CHANGELOG.md",
]);

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/**
 * tar 条目布局断言。entries：tar 内路径数组（如 `package/dist/app.js`）。
 * 返回问题清单（空数组 = 通过）：dist 之外的任何非元数据条目（尤其是 web 源文件）都算。
 */
export function layoutProblems(entries) {
  const problems = [];
  for (const entry of entries) {
    if (!entry.startsWith("package/") || entry.endsWith("/")) continue;
    if (entry.startsWith("package/dist/")) continue;
    if (METADATA_ENTRIES.has(entry)) continue;
    problems.push(`包里出现 dist 之外的条目: ${entry}`);
  }
  for (const required of REQUIRED_PACKAGE_FILES) {
    if (!entries.includes(required)) problems.push(`包里缺少必需文件: ${required}`);
  }
  return problems;
}

/**
 * `.build.json` 断言：dist 内每个文件都被清单列出且 sha256 一致，清单里每个条目都真实存在。
 * distRoot：解包后的 `package/dist` 目录（或仓库 web/dist）。返回问题清单。
 */
export function manifestProblems(distRoot) {
  const metaPath = path.join(distRoot, ".build.json");
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  } catch (error) {
    return [`读不到 .build.json: ${error instanceof Error ? error.message : String(error)}`];
  }
  const listed = manifest?.files;
  if (!listed || typeof listed !== "object") return [".build.json 缺少 files 表"];
  const problems = [];
  const onDisk = [];
  const stack = [""];
  while (stack.length) {
    const rel = stack.pop();
    for (const entry of fs.readdirSync(path.join(distRoot, rel), { withFileTypes: true })) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) stack.push(relPath);
      else if (entry.isFile()) onDisk.push(relPath);
    }
  }
  for (const rel of onDisk.sort()) {
    if (rel === ".build.json") continue; // 清单自身不进 files（避免自引用哈希，见 build-web.mjs）
    const want = listed[rel];
    if (typeof want !== "string") {
      problems.push(`dist 文件不在 .build.json 清单里: ${rel}`);
      continue;
    }
    const got = sha256(fs.readFileSync(path.join(distRoot, rel)));
    if (want !== got) problems.push(`sha256 不一致: ${rel}（清单 ${want.slice(0, 12)}… 实际 ${got.slice(0, 12)}…）`);
  }
  for (const rel of Object.keys(listed).sort()) {
    if (!onDisk.includes(rel)) problems.push(`.build.json 清单条目在 dist 里不存在: ${rel}`);
  }
  return problems;
}

/** 列出 tar 的条目路径（`tar -tzf`）。 */
function tarList(tarball) {
  return execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" })
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function run(cmd, args, cwd) {
  execFileSync(cmd, args, { cwd, stdio: ["ignore", "pipe", "inherit"] });
}

/**
 * 完整打包检查：构建 canonical web/dist → npm pack（产物落临时目录）→ 解包 → 布局 + 清单断言。
 * 返回 { problems, entries }；临时目录由调用方（main）清理。
 */
export function packAndCheck({ webDir = WEB_DIR } = {}) {
  run(process.execPath, [BUILD_WEB], REPO);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-web-pack-"));
  const dest = path.join(work, "pack");
  const extract = path.join(work, "extract");
  fs.mkdirSync(dest, { recursive: true });
  fs.mkdirSync(extract, { recursive: true });
  try {
    run("npm", ["pack", "--pack-destination", dest, webDir], REPO);
    const tarball = fs.readdirSync(dest).find((name) => name.endsWith(".tgz"));
    if (!tarball) return { problems: ["npm pack 没有产出 .tgz"], entries: [] };
    run("tar", ["-xzf", path.join(dest, tarball), "-C", extract]);
    const entries = tarList(path.join(dest, tarball));
    const problems = [...layoutProblems(entries), ...manifestProblems(path.join(extract, "package", "dist"))];
    return { problems, entries };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

const USAGE = `用法: node web/scripts/pack-check.mjs [选项]

  --check       构建 → npm pack（临时目录）→ 解包断言（布局 + .build.json sha256）
  -h, --help    打印本帮助`;

export function runPackCli() {
  const argv = process.argv.slice(2);
  if (argv.includes("-h") || argv.includes("--help")) {
    console.log(USAGE);
    return;
  }
  if (!argv.includes("--check")) {
    console.error(USAGE);
    process.exit(1);
  }
  try {
    const { problems, entries } = packAndCheck();
    if (problems.length) {
      for (const problem of problems) console.error(`pack-web --check: ${problem}`);
      console.error(`pack-web --check: FAIL (${problems.length} 处问题)`);
      process.exit(1);
    }
    const distCount = entries.filter((entry) => entry.startsWith("package/dist/") && !entry.endsWith("/")).length;
    console.log(`pack-web --check: OK (${distCount} 个 dist 文件，布局与 .build.json 断言全过）`);
  } catch (error) {
    console.error(`pack-web --check: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runPackCli();
