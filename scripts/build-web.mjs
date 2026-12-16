#!/usr/bin/env node
/**
 * 薄壳（decouple-r3 lane W）：web 构建器已搬进 `web/scripts/build.mjs`（web 自包含）。
 *
 * 保留本文件只为仓内既有入口不断链（package.json scripts / test/web-build.mjs / 文档 / CI）。
 * 这里**不写任何构建逻辑**：清单发现、哈希、`?v=` 注入全在 web/scripts/build.mjs（门禁静态断言会查）。
 */
import { fileURLToPath } from "node:url";

import { runCli } from "../../pi-hub-web/scripts/build.mjs";

export * from "../../pi-hub-web/scripts/build.mjs";

if (process.argv[1] && process.argv[1] === fileURLToPath(import.meta.url)) runCli();
