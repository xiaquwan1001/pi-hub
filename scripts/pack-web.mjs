#!/usr/bin/env node
/**
 * 薄壳（decouple-r3 lane W；repo-slim-r1 G1）：打包断言在 `packages/web/scripts/pack-check.mjs`。
 *
 * 保留本文件只为仓内既有入口不断链（package.json scripts / test/web-package.mjs / 文档 / CI）。
 * 逻辑（npm pack → 解 tar → 布局 + .build.json 断言）只在 packages/web/scripts/pack-check.mjs 里有一份。
 */
import { fileURLToPath } from "node:url";

import { runPackCli } from "../packages/web/scripts/pack-check.mjs";

export * from "../packages/web/scripts/pack-check.mjs";

if (process.argv[1] && process.argv[1] === fileURLToPath(import.meta.url)) runPackCli();
