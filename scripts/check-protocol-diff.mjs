#!/usr/bin/env node
/**
 * 契约 vs 上一发布 tag 的漂移门（decouple-r4 §4.2）：PR 级提前发现「改了契约忘了升协议代」。
 *
 * - old = 上一发布 tag（`git describe --tags --abbrev=0 --match 'v*'`）里的 `protocol/endpoints.json`
 *   （`git show <tag>:protocol/endpoints.json`，不 checkout、不动工作区）；
 * - new = 工作区的 `protocol/endpoints.json`；
 * - 判定口径与退出码走 `protocol/bin/diff.mjs`（0=只增 / 1=破坏 / 2=坏输入）。
 *
 * 不代表真契约时的诚实 SKIP（77）：不是 git 仓、没有任何 `v*` tag、tag 里没有契约文件。
 * 文档矩阵行本身由 `test/protocol.mjs` 钉（破坏性变更加了 protocolVersion 却没加行 ⇒ 那里红）。
 *
 * 用法：node scripts/check-protocol-diff.mjs [--tag <ref>] [--json]
 * 退出码：0=只增/一致 · 1=破坏 · 2=坏输入 · 77=没有可比基线（不是 PASS）
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HUB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const asJson = argv.includes("--json");
const git = (args) => {
  const res = spawnSync("git", args, { cwd: HUB, encoding: "utf8" });
  return { ok: res.status === 0, out: (res.stdout ?? "").trim(), err: (res.stderr ?? "").trim() };
};

if (!git(["rev-parse", "--git-dir"]).ok) {
  console.log("[protocol-diff] SKIP 不是 git 仓，没有可比基线（77 不是 PASS）");
  process.exit(77);
}
const tag = opt("--tag", null) ?? git(["describe", "--tags", "--abbrev=0", "--match", "v*"]).out;
if (!tag) {
  console.log("[protocol-diff] SKIP 没有任何 v* tag（首个发布前无基线；77 不是 PASS）");
  process.exit(77);
}
const show = git(["show", `${tag}:protocol/endpoints.json`]);
if (!show.ok || !show.out) {
  console.log(`[protocol-diff] SKIP tag ${tag} 里没有 protocol/endpoints.json（77 不是 PASS）`);
  process.exit(77);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-protocol-diff-"));
try {
  const oldFile = path.join(tmp, "old.json");
  fs.writeFileSync(oldFile, `${show.out}\n`);
  const newFile = path.join(HUB, "protocol/endpoints.json");
  const args = [path.join(HUB, "protocol/bin/diff.mjs"), oldFile, newFile];
  if (asJson) args.push("--json");
  const res = spawnSync(process.execPath, args, { encoding: "utf8", stdio: "inherit" });
  console.log(`[protocol-diff] 基线 = tag ${tag}`);
  process.exit(res.status ?? 1);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
