#!/usr/bin/env node
/**
 * 仓内转发壳：生成器主体在 `packages/protocol/bin/gen.mjs`（T6 / D5 起协议已并入 server，
 * 不再有独立 npm 包 `pi-hub-protocol` / `pi-hub-protocol/gen`）。保留本文件只为仓内既有入口不断链。
 *
 * 逻辑只有一份：`packages/protocol/bin/gen.mjs`。这里只是把 argv 转发过去并透传退出码
 * （0=同步 · 1=漂移 · 2=用法错误 · 77=安卓仓缺席）。
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { PROTOCOL_ROOT, WEB_ROOT } from "./repo-paths.mjs";

const GEN = path.join(PROTOCOL_ROOT, "bin/gen.mjs");

// web 在 server 仓内（`packages/web`）；未显式给 `--web-out`/`--web-lock` 时由本壳补齐仓内落点，
// 生成器本体（`packages/protocol/bin/gen.mjs`）保持通用。
const argv = [...process.argv.slice(2)];
if (!argv.some((a) => a === "--web-out" || a.startsWith("--web-out="))) {
  argv.push("--web-out", path.join(WEB_ROOT, "protocol.generated.js"));
}
if (!argv.some((a) => a === "--web-lock" || a.startsWith("--web-lock="))) {
  argv.push("--web-lock", path.join(WEB_ROOT, "protocol.lock.json"));
}

const res = spawnSync(process.execPath, [GEN, ...argv], { stdio: "inherit" });
process.exit(res.status ?? 1);
