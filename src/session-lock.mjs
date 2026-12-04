/**
 * 会话锁 —— 只是 `~/pi-plugins/pi-session-lock/core.mjs` 的转发层。
 *
 * 唯一实现（含判定口径）在 plugin 里；pi 侧扩展与进程外调用方（pi-hub）共用它，
 * 避免两份算法漂移。找不到就直接报错：宁可 hub 起不来，也不要无锁写会话文件。
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { HOME } from "./config.mjs";

const candidates = [
  process.env.PI_HUB_SESSION_LOCK_CORE,
  path.join(HOME, "pi-plugins", "pi-session-lock", "core.mjs"),
  path.join(HOME, ".pi", "agent", "npm", "node_modules", "pi-session-lock", "core.mjs"),
].filter(Boolean);

const found = candidates.find((p) => {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
});

if (!found) {
  throw new Error(
    `pi-session-lock core not found (looked in: ${candidates.join(", ")}).\n` +
      `Install the plugin at ~/pi-plugins/pi-session-lock or set PI_HUB_SESSION_LOCK_CORE.`,
  );
}

const core = await import(pathToFileURL(found).href);

export const corePath = found;
export const identity = core.identity;
export const lockDirFor = core.lockDirFor;
export const peek = core.peek;
export const claim = core.claim;
export const release = core.release;
export const classify = core.classify;
export const readOwner = core.readOwner;