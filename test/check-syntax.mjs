#!/usr/bin/env node
/**
 * 跨平台语法检查：等价于原来 CI 里那句 `for f in src/*.mjs ...; do node --check "$f"`。
 *
 * 为什么必须由 Node 做：Windows 上没有 bash glob，`npm run` 的 shell 是 cmd.exe，
 * 同一段循环在那里直接失效（这也是「换台机器就跑不起来」的典型来源）。
 * 检查范围与旧 CI 一致：src/ bin/ test/ 下的 *.mjs（fixtures/*.ts 不参与）。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIRS = ["src", "bin", "test"];

const files = [];
for (const dir of DIRS) {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) continue;
  for (const name of fs.readdirSync(abs).sort()) {
    if (name.endsWith(".mjs")) files.push(path.join(dir, name));
  }
}

let failed = 0;
for (const rel of files) {
  const result = spawnSync(process.execPath, ["--check", path.join(ROOT, rel)], { encoding: "utf8" });
  if (result.status === 0) continue;
  failed += 1;
  console.log(`FAIL ${rel}`);
  console.log((result.stderr ?? "").trim());
}
console.log(`check-syntax: ${files.length - failed}/${files.length} files ok`);
process.exit(failed ? 1 : 0);
