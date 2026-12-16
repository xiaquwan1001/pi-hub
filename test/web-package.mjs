#!/usr/bin/env node
/**
 * pi-hub-web 独立交付契约测试（decouple-r2 lane W，契约 C-WEBPKG）。
 *
 * 覆盖三类断言：
 *   1. 打包：真构建 → 真 `npm pack`（产物只落临时目录，不出网）→ 解 tar：只含 package/dist/** +
 *      元数据、三件必需文件在、.build.json sha256 与内容一致；篡改 dist 文件后检查器必红。
 *   2. pickWebRoot 五种形态逐一断言（env > 包内 node_modules > 兄弟 node_modules > 仓库 dist > 源目录），
 *      不存在/非目录（指向文件的 symlink）时正确回退。
 *   3. `--selftest`：3 类坏样本（包里多一个源文件 / 篡改哈希 / 优先级写反）必红。
 *
 * 只用 Node 内置模块 + 系统 npm（无网络访问）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const { layoutProblems, manifestProblems, packAndCheck } = await import("../scripts/pack-web.mjs");
const { pickWebRoot } = await import("../src/static.mjs");
const { buildWeb } = await import("../scripts/build-web.mjs");

/** 本仓根（不依赖调用方 cwd：suite 门的 cwd 不是 pi-hub/）。 */
const REPO = path.resolve(import.meta.dirname, "..");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-webpkg-"));
try {
  // ---------- 1. 真 npm pack 断言 ----------
  const packed = packAndCheck();
  check("npm pack 布局与 .build.json 断言全过", packed.problems.length === 0, packed.problems.join("; "));
  check("包里确有 dist/index.html", packed.entries.includes("package/dist/index.html"));

  // ---------- 2. 篡改 dist 文件 → 检查器必红 ----------
  const tamperRoot = path.join(tmp, "dist-tampered");
  buildWeb(path.resolve(REPO, "..", "pi-hub-web"), tamperRoot);
  fs.writeFileSync(path.join(tamperRoot, "style.css"), "/* tampered */\nbody{color:red}\n");
  const tampered = manifestProblems(tamperRoot);
  check("篡改 dist 文件后 .build.json 断言必红", tampered.length > 0, tampered[0] ?? "");

  // ---------- 3. pickWebRoot 五种形态（候选路径全部注入，不搭真 node_modules） ----------
  const sourceRoot = path.join(tmp, "web-src");
  const distRoot = path.join(tmp, "web-dist");
  const installedDist = path.join(tmp, "nm", "pi-hub-web", "dist");
  const hoistedDist = path.join(tmp, "hoisted", "pi-hub-web", "dist");
  for (const dir of [sourceRoot, distRoot, installedDist, hoistedDist]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "index.html"), `<html>${path.basename(dir)}</html>`);
  }
  const opts = { distRoot, sourceRoot, installedDist, hoistedDist };

  check("优先级 1：PI_HUB_WEB_ROOT 显式最优先", pickWebRoot({ env: { PI_HUB_WEB_ROOT: hoistedDist }, ...opts }) === path.resolve(hoistedDist));
  check("优先级 2：包内 node_modules/pi-hub-web/dist 高于仓库 dist", pickWebRoot({ env: {}, ...opts }) === installedDist);
  check("优先级 3：包内缺位时兄弟 hoisted 兜住", pickWebRoot({ env: {}, ...opts, installedDist: path.join(tmp, "nm", "missing") }) === hoistedDist);
  check("优先级 4：两个外置位都缺位 → 仓库 dist", pickWebRoot({ env: {}, ...opts, installedDist: path.join(tmp, "nm", "missing"), hoistedDist: path.join(tmp, "hoisted", "missing") }) === distRoot);
  check("优先级 5：连外置位与 dist 都没有 → 源目录兜底", pickWebRoot({ env: {}, ...opts, installedDist: path.join(tmp, "nm", "missing"), hoistedDist: path.join(tmp, "hoisted", "missing"), distRoot: path.join(tmp, "missing-dist") }) === sourceRoot);
  check("候选存在但是文件（非目录）→ 跳过回退", (() => {
    const fileCandidate = path.join(tmp, "not-a-dir");
    fs.writeFileSync(fileCandidate, "x");
    return pickWebRoot({ env: {}, ...opts, installedDist: fileCandidate }) === hoistedDist;
  })());
  check("候选是指向文件的 symlink → 跳过回退", (() => {
    const link = path.join(tmp, "link-to-file");
    try { fs.symlinkSync(fileCandidateGuard(opts, tmp), link); } catch { /* 平台不支持就算了 */ }
    if (!fs.existsSync(link)) return true;
    return pickWebRoot({ env: {}, ...opts, installedDist: link }) === hoistedDist;
  })());

  // ---------- 4. --selftest：3 类坏样本必红 ----------
  if (process.argv.includes("--selftest")) {
    // 坏样本 1：包里混进 web 源文件（package/app.js）
    const badLayout = layoutProblems(["package/app.js", "package/dist/index.html", "package/dist/app.js", "package/dist/.build.json"]);
    check("selftest 坏样本 1（多一个源文件）必红", badLayout.length > 0, badLayout[0] ?? "");
    if (badLayout.length === 0) failures++;

    // 坏样本 2：篡改哈希（清单说 A 实际是 B）
    const badManifest = manifestProblems(tamperRoot);
    check("selftest 坏样本 2（篡改哈希）必红", badManifest.length > 0, badManifest[0] ?? "");
    if (badManifest.length === 0) failures++;

    // 坏样本 3：优先级写反的实现（源目录盖过 env 与 dist）必须过不了优先级断言
    const reversed = ({ env = {}, distRoot, sourceRoot, installedDist, hoistedDist }) => {
      const explicit = String(env.PI_HUB_WEB_ROOT ?? "").trim();
      if (explicit && fs.existsSync(path.join(sourceRoot, "index.html"))) return sourceRoot; // 故意无视显式 env
      return fs.statSync(sourceRoot).isDirectory() ? sourceRoot : distRoot;
    };
    let reversedCaught = false;
    try {
      const got = reversed({ env: { PI_HUB_WEB_ROOT: hoistedDist }, ...opts });
      reversedCaught = got !== path.resolve(hoistedDist); // 正确答案是 hoistedDist，写反的实现给不出
    } catch {
      reversedCaught = true;
    }
    check("selftest 坏样本 3（优先级写反）必红", reversedCaught);
    if (!reversedCaught) failures++;
  } else {
    console.log("(--selftest 未开：3 类坏样本断言跳过)");
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

/** symlink 坏样本的目标：一个普通文件（非目录）。 */
function fileCandidateGuard(opts, tmp) {
  const fileCandidate = path.join(tmp, "not-a-dir");
  if (!fs.existsSync(fileCandidate)) fs.writeFileSync(fileCandidate, "x");
  return fileCandidate;
}

if (failures > 0) {
  console.error(`web-package: FAIL (${failures} 处)`);
  process.exit(1);
}
console.log("web-package: OK");
