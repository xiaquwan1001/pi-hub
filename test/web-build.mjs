#!/usr/bin/env node
// web 构建器（scripts/build-web.mjs）的契约测试（decouple-r1 lane W / C-DIST）：
// a) 同一份源码两次构建逐字节相同（无时间戳）；b) 每个 ?v= 都是目标文件 sha256 前 10 位；
// c) modulepreload 数 = app.js 静态 import 数且目标文件存在；d) --check 对漂移/缺失退出 1、重建后 0；
// e) dist 里除 .build.json 外没有 *.md（README 这类源目录文档不进产物）。
// 断言只用 node 内置模块，退出码 0/1。
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const SCRIPT = path.join(REPO, "scripts", "build-web.mjs");
const WEB = path.join(REPO, "web");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-web-build-test-"));
/** app.js 静态 import 的模块集合（连接层把 stream.js 也算进来；条数从源文件推导，不写死）。 */
const EXPECTED_MODULES = ["compose.js", "markdown.js", "model.js", "stream.js"];

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const versionOf = (file) => sha256(fs.readFileSync(file)).slice(0, 10);
const read = (file) => fs.readFileSync(file, "utf8");

const run = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });

/** 目录内全部文件的 `/` 相对路径（排序）。 */
function listTree(root) {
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

try {
  // ---------- a) 两次构建逐字节相同 ----------
  const distA = path.join(TMP, "a");
  const distB = path.join(TMP, "b");
  const first = run(["--src", WEB, "--out", distA, "--quiet"]);
  const second = run(["--src", WEB, "--out", distB, "--quiet"]);
  check("首次构建 exit 0", first.status === 0, (first.stderr ?? "").trim());
  check("二次构建 exit 0", second.status === 0, (second.stderr ?? "").trim());

  const filesA = listTree(distA);
  const filesB = listTree(distB);
  check(
    "两次构建文件清单相同",
    filesA.length > 0 && filesA.join("\n") === filesB.join("\n"),
    `${filesA.length} vs ${filesB.length}`,
  );
  const differing = filesA.filter((rel) => {
    const a = path.join(distA, rel);
    const b = path.join(distB, rel);
    return !fs.existsSync(b) || !fs.readFileSync(a).equals(fs.readFileSync(b));
  });
  check("两次构建逐字节相同", filesA.length > 0 && differing.length === 0, differing.join(","));

  const manifest = JSON.parse(read(path.join(distA, ".build.json")));
  check("清单无时间戳字段", !("builtAt" in manifest) && !JSON.stringify(manifest).includes("builtAt"));
  check(
    "清单 files 覆盖 index.html 与图标",
    typeof manifest.files["index.html"] === "string" && typeof manifest.files["icons/icon.svg"] === "string",
  );
  check(
    "清单 files 的哈希是全串 sha256",
    manifest.files["index.html"] === sha256(fs.readFileSync(path.join(distA, "index.html"))),
  );

  // ---------- b) 每个 ?v= = 目标文件 sha256 前 10 位 ----------
  const indexHtml = read(path.join(distA, "index.html"));
  const htmlRefs = [...indexHtml.matchAll(/\b(?:href|src)="(\/[^"?]+)\?v=([0-9a-f]{10})"/g)];
  check("index.html 有带 ?v= 的引用", htmlRefs.length >= 2, `${htmlRefs.length} 个`);
  let htmlRefsOk = true;
  for (const [, urlPath, version] of htmlRefs) {
    const target = path.join(distA, urlPath.slice(1));
    if (!fs.existsSync(target) || versionOf(target) !== version) {
      htmlRefsOk = false;
      console.log(`  index.html 引用不符: ${urlPath}?v=${version}`);
    }
  }
  check("index.html 的 ?v= 都是目标文件 sha256[:10]", htmlRefsOk);
  check("index.html 的 /style.css 与 /app.js 都打了 ?v=", /\/(?:style\.css|app\.js)\?v=/.test(indexHtml) && indexHtml.includes("/style.css?v=") && indexHtml.includes("/app.js?v="));
  const htmlModuleNames = [...new Set(htmlRefs.map(([, urlPath]) => urlPath.slice(1)).filter((name) => name.endsWith(".js")))].sort();
  check(
    "index.html 带 ?v= 的模块集合 = app.js + 预期模块",
    JSON.stringify(htmlModuleNames) === JSON.stringify(["app.js", ...EXPECTED_MODULES].sort()),
    htmlModuleNames.join(","),
  );

  const appCode = read(path.join(distA, "app.js"));
  const appRefs = [...appCode.matchAll(/\.\/([A-Za-z0-9._-]+\.js)\?v=([0-9a-f]{10})/g)];
  const appRefNames = appRefs.map(([, name]) => name).sort();
  check(
    "dist/app.js 的 ?v= 模块集合 = 预期模块（model/compose/markdown/stream）",
    JSON.stringify(appRefNames) === JSON.stringify(EXPECTED_MODULES),
    appRefNames.join(","),
  );
  check("dist/app.js 里 stream.js 的 import 也带 ?v=", /\.\/stream\.js\?v=[0-9a-f]{10}/.test(appCode));
  let appRefsOk = true;
  for (const [, name, version] of appRefs) {
    const target = path.join(distA, name);
    if (!fs.existsSync(target) || versionOf(target) !== version) {
      appRefsOk = false;
      console.log(`  app.js 引用不符: ./${name}?v=${version}`);
    }
  }
  check("app.js 的 ?v= 都是目标文件 sha256[:10]", appRefsOk);
  check("app.js 里已无未打版本串的相对 import", !/from\s*"\.\/[A-Za-z0-9._-]+\.js"/.test(appCode));

  // ---------- c) modulepreload 数 = 静态 import 数 ----------
  const srcApp = read(path.join(WEB, "app.js"));
  const staticImports = [...srcApp.matchAll(/\bfrom\s*"\.\/([A-Za-z0-9._-]+\.js)"/g)].map((m) => m[1]);
  const preloads = [...indexHtml.matchAll(/<link rel="modulepreload" href="\/([^"?]+)\?v=[0-9a-f]{10}" \/>/g)].map(
    (m) => m[1],
  );
  check(
    "源 app.js 的静态 import 集合 = 预期模块（条数从源文件推导）",
    JSON.stringify([...staticImports].sort()) === JSON.stringify(EXPECTED_MODULES),
    staticImports.join(","),
  );
  check("modulepreload 数 = 静态 import 数", preloads.length === staticImports.length, `${preloads.length} vs ${staticImports.length}`);
  check(
    "每个静态 import 都有 modulepreload",
    staticImports.every((name) => preloads.includes(name)),
    `preloads=${preloads.join(",")}`,
  );
  check(
    "modulepreload 目标文件都在 dist 里",
    preloads.length > 0 && preloads.every((name) => fs.existsSync(path.join(distA, name))),
  );

  // ---------- d) --check：漂移 exit 1，重建后 exit 0 ----------
  const srcCopy = path.join(TMP, "src");
  const distCheck = path.join(TMP, "check-dist");
  fs.cpSync(WEB, srcCopy, {
    recursive: true,
    filter: (source) => !source.split(path.sep).includes("dist"),
  });

  const seeded = run(["--src", srcCopy, "--out", distCheck, "--quiet"]);
  check("--check 前置构建 exit 0", seeded.status === 0, (seeded.stderr ?? "").trim());
  const cleanBefore = run(["--check", "--src", srcCopy, "--out", distCheck]);
  check("无漂移时 --check exit 0", cleanBefore.status === 0, (cleanBefore.stderr ?? "").trim());

  fs.appendFileSync(path.join(srcCopy, "model.js"), "\n// drift probe\n");
  const drifted = run(["--check", "--src", srcCopy, "--out", distCheck]);
  check("源漂移时 --check exit 1", drifted.status === 1, `exit ${drifted.status}`);
  check("--check 报了 stale: model.js", /stale: model\.js/.test(drifted.stderr ?? ""));

  const rebuilt = run(["--src", srcCopy, "--out", distCheck, "--quiet"]);
  check("重建 exit 0", rebuilt.status === 0, (rebuilt.stderr ?? "").trim());
  const cleanAfter = run(["--check", "--src", srcCopy, "--out", distCheck]);
  check("重建后 --check exit 0", cleanAfter.status === 0, (cleanAfter.stderr ?? "").trim());

  const missing = run(["--check", "--src", srcCopy, "--out", path.join(TMP, "absent-dist")]);
  check("dist 缺失时 --check exit 1", missing.status === 1, `exit ${missing.status}`);

  // ---------- e) dist 里没有 *.md ----------
  const markdownInDist = listTree(distA).filter((rel) => rel.endsWith(".md"));
  check("dist 里除 .build.json 外无 .md", markdownInDist.length === 0, markdownInDist.join(","));
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(failures ? `\nWEB-BUILD: FAIL (${failures})` : "\nWEB-BUILD: OK");
process.exit(failures ? 1 : 0);
