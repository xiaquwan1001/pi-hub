/**
 * 会话锁协议的**唯一常量表**（hub 侧）。
 *
 * 为什么单独一份：真正需要稳定的是**落盘协议** —— 锁目录怎么命名、`owner.json` 有哪些字段、
 * 什么情况算「活着」。这些常量只有本文件一处定义，`session-lock.mjs`（唯一实现）与所有读方
 * （运维删锁、跨版本判活、测试）都从这里取，避免各写一遍再靠人眼对齐。
 *
 * 协议面（改动=breaking）：
 *   1. 锁目录：`<agentDir>/session-locks/<sha256(realpath(session))>.lock/`
 *   2. `owner.json`：`{v,pid,host,bootId,startTicks,instanceId}` 必备，
 *      `{source,sessionFile,acquiredAt,ownerPid,idleYield}` 可选
 *   3. 身份复用键：同一进程多次 import / reload 必须共用同一个 globalThis 身份
 *   4. 判定取值域：`self | live | dead | unknown`（只有 dead 允许回收）
 */
import fs from "node:fs";
import { AGENT_DIR } from "./config.mjs";
import path from "node:path";
import crypto from "node:crypto";

/** 同进程身份复用键（`session-lock.mjs` 的 `identity()` 挂在它上面）。 */
export const IDENTITY_KEY = Symbol.for("pi.session-lock.identity");

export const LOCK_ROOT_DIRNAME = "session-locks";
export const LOCK_DIR_SUFFIX = ".lock";
export const OWNER_FILE_NAME = "owner.json";

/** `owner.json` 必备字段（`classify` 只依赖这几个；其余是排查用的可选字段）。 */
export const OWNER_REQUIRED_FIELDS = ["v", "pid", "host", "bootId", "startTicks", "instanceId"];

/** `classify` 的取值域；只有 `dead` 允许回收别人的锁目录。 */
export const OWNER_VERDICTS = ["self", "live", "dead", "unknown"];

/** 锁根目录：显式参数 > 统一解析的 `AGENT_DIR`（见 config.mjs）。 */
export function resolveAgentDir(explicit) {
  return explicit || AGENT_DIR;
}

/** 会话文件的规范绝对路径：相对路径按当前 cwd 解析，存在时取 realpath。 */
export function canonicalSessionPath(sessionFile) {
  const abs = path.resolve(sessionFile);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

/** 锁目录：`<agentDir>/session-locks/<sha256(canonical)>.lock`。 */
export function lockDirFor(sessionFile, opts = {}) {
  const hash = crypto.createHash("sha256").update(canonicalSessionPath(sessionFile)).digest("hex");
  return path.join(resolveAgentDir(opts.agentDir), LOCK_ROOT_DIRNAME, `${hash}${LOCK_DIR_SUFFIX}`);
}

/** 锁目录里的 owner 文件路径。 */
export function ownerPath(dir) {
  return path.join(dir, OWNER_FILE_NAME);
}
