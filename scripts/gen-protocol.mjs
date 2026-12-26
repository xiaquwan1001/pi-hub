#!/usr/bin/env node
/**
 * 薄壳（decouple-r4 §3.2-3）：生成器主体已搬进契约包 `protocol/bin/gen.mjs`（包的 `bin` 入口
 * `pi-hub-protocol/gen`）。保留本文件只为仓内既有入口不断链（门禁 / 文档 / 客户端习惯）。
 *
 * 逻辑只有一份：包内那个文件。这里只是把 argv 转发过去并透传退出码
 * （0=同步 · 1=漂移 · 2=用法错误 · 77=安卓仓缺席）。
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { PROTOCOL_ROOT, WEB_ROOT } from "./repo-paths.mjs";

const GEN = path.join(PROTOCOL_ROOT, "bin/gen.mjs");

// repo-slim-r1 G1：web 已在 server 仓内（`packages/web`），协议包自动发现只认并排旧布局；
// 未显式给 `--web-out`/`--web-lock` 时由本壳补齐仓内落点，生成器本体（契约包）保持不动。
const argv = [...process.argv.slice(2)];
if (!argv.some((a) => a === "--web-out" || a.startsWith("--web-out="))) {
  argv.push("--web-out", path.join(WEB_ROOT, "protocol.generated.js"));
}
if (!argv.some((a) => a === "--web-lock" || a.startsWith("--web-lock="))) {
  argv.push("--web-lock", path.join(WEB_ROOT, "protocol.lock.json"));
}

const res = spawnSync(process.execPath, [GEN, ...argv], { stdio: "inherit" });
process.exit(res.status ?? 1);
