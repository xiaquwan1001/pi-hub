/**
 * 兼容旧入口：实现已迁入 `src/plugin-boundary/`（`sudo-bridge.mjs` / `sudo-bridge-protocol.mjs` /
 * `env.mjs`）。本文件只做 re-export，不含实现；新代码请从 `./plugin-boundary/index.mjs` 取。
 */
export * from "./plugin-boundary/sudo-bridge.mjs";
export * from "./plugin-boundary/env.mjs";
