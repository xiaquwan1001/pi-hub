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
const WEB = process.env.PI_HUB_WEB_REPO ? path.resolve(process.env.PI_HUB_WEB_REPO) : path.join(REPO, "packages", "web");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-web-build-test-"));
/**
 * 入口静态 import 集合（模块清单不再手写：拆模块后从源文件推导，decouple-r3 §1 G3）。
 * `app.js` 是唯一入口；它引用的全部模块都必须进 dist、打 `?v=` 并出现在 modulepreload 里。
 */
const SRC_APP = fs.readFileSync(path.join(WEB, "app.js"), "utf8");
const ENTRY_IMPORTS = [...new Set([...SRC_APP.matchAll(/\bfrom\s*"\.\/([A-Za-z0-9._-]+\.js)"/g)].map((m) => m[1]))].sort();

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

  // ---------- a2) decouple-r4 W2：产物自包含（不靠源目录、不靠 node 运行时） ----------
  const actualDistFiles = filesA.filter((rel) => rel !== ".build.json").sort();
  const manifestFiles = Object.keys(manifest.files).sort();
  check(
    "清单 files 集合 = dist 实际文件集合（多/少一个都算不自包含）",
    JSON.stringify(manifestFiles) === JSON.stringify(actualDistFiles),
    `manifest=${manifestFiles.length} dist=${actualDistFiles.length}`,
  );
  const hashMismatch = actualDistFiles.filter(
    (rel) => manifest.files[rel] !== sha256(fs.readFileSync(path.join(distA, rel))),
  );
  check("清单里每个文件的 sha256 与产物一致", hashMismatch.length === 0, hashMismatch.join(","));
  const distTexts = actualDistFiles
    .filter((rel) => rel.endsWith(".js") || rel.endsWith(".html") || rel.endsWith(".css"))
    .map((rel) => [rel, read(path.join(distA, rel))]);
  const nodeImports = distTexts.filter(([, text]) => /\bfrom\s*["']node:|\bimport\s*\(\s*["']node:/.test(text)).map(([rel]) => rel);
  check("dist 里没有 `node:` import（浏览器直接吃）", nodeImports.length === 0, nodeImports.join(","));
  const escapingRefs = [];
  for (const [rel, text] of distTexts) {
    for (const m of text.matchAll(/\b(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) {
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1].split("?")[0]));
      if (resolved.startsWith("../")) escapingRefs.push(`${rel} → ${m[1]}`);
    }
  }
  check("dist 里的相对引用不逃出产物目录（不依赖 ../src 之类的源文件）", escapingRefs.length === 0, escapingRefs.join(" | "));

  // ---------- a3) decouple-r4 W4：web 包的兼容声明可机检 ----------
  const webPkg = JSON.parse(read(path.join(WEB, "package.json")));
  const rootPkg = JSON.parse(read(path.join(REPO, "package.json")));
  const generated = read(path.join(WEB, "protocol.generated.js"));
  const generatedVersion = Number(generated.match(/PROTOCOL_VERSION = (\d+);/)?.[1]);
  check(
    "web/package.json#piHub.protocolVersion = 生成物的 PROTOCOL_VERSION",
    webPkg.piHub?.protocolVersion === generatedVersion,
    `pkg=${webPkg.piHub?.protocolVersion} 生成物=${generatedVersion}`,
  );
  /** semver（只比较 major.minor.patch；prerelease 不参与）。 */
  const semver = (v) => String(v).split("-")[0].split(".").map((n) => Number(n));
  const cmp = (a, b) => {
    const [x, y] = [semver(a), semver(b)];
    for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
    return 0;
  };
  check(
    "web/package.json#piHub.serverMin ≤ 根包 version（旧 hub 缺端点的兜底声明）",
    typeof webPkg.piHub?.serverMin === "string" && cmp(webPkg.piHub.serverMin, rootPkg.version) <= 0,
    `serverMin=${webPkg.piHub?.serverMin} 根包=${rootPkg.version}`,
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
    "index.html 带 ?v= 的模块集合 = app.js + 入口静态 import 集合",
    JSON.stringify(htmlModuleNames) === JSON.stringify(["app.js", ...ENTRY_IMPORTS].sort()),
    htmlModuleNames.join(","),
  );

  const appCode = read(path.join(distA, "app.js"));
  const appRefs = [...appCode.matchAll(/\.\/([A-Za-z0-9._-]+\.js)\?v=([0-9a-f]{10})/g)];
  const appRefNames = [...new Set(appRefs.map(([, name]) => name))].sort();
  check(
    "dist/app.js 的 ?v= 模块集合 = 入口静态 import 集合",
    JSON.stringify(appRefNames) === JSON.stringify(ENTRY_IMPORTS),
    appRefNames.join(","),
  );
  let appRefsOk = true;
  for (const [, name, version] of appRefs) {
    const target = path.join(distA, name);
    if (!fs.existsSync(target) || versionOf(target) !== version) {
      appRefsOk = false;
      console.log(`  app.js 引用不符: ./${name}?v=${version}`);
    }
  }
  check("app.js 的 ?v= 都是目标文件 sha256[:10]", appRefsOk);
  // 拆模块后每个模块自己也有相对 import（如 stream.js → protocol.generated.js）：
  // 版本串必须覆盖全部模块边，否则浏览器会拿缓存的旧依赖（decouple-r3 W2 口径预演）。
  const distModules = listTree(distA).filter((rel) => rel.endsWith(".js"));
  const unversioned = distModules.filter((rel) => /from\s*"\.\/[A-Za-z0-9._-]+\.js"/.test(read(path.join(distA, rel))));
  check("dist 里所有模块的相对 import 都打了 ?v=", unversioned.length === 0, unversioned.join(","));

  // ---------- c) modulepreload 数 = 入口静态 import 数 ----------
  const srcApp = SRC_APP;
  const staticImports = ENTRY_IMPORTS;
  const preloads = [...indexHtml.matchAll(/<link rel="modulepreload" href="\/([^"?]+)\?v=[0-9a-f]{10}" \/>/g)].map(
    (m) => m[1],
  );
  check(
    "源 app.js 的静态 import 都能在 web/ 找到（模块清单从源文件推导）",
    staticImports.length >= 5 && staticImports.every((name) => fs.existsSync(path.join(WEB, name))),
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
