/**
 * 会话锁协议的**唯一常量表**（hub 侧）。
 *
 * 为什么单独一份：hub 与 `pi-session-lock` 插件之间真正共享的不是代码，而是一份
 * **落盘协议** —— 锁目录怎么命名、`owner.json` 有哪些字段、什么情况算「活着」。
 * 之前这些常量各写一遍（hub 的 `session-lock-fallback.mjs` 一份、插件 `core.mjs` 一份），
 * 靠人眼对齐，已经漂过一次（`classify` 的 pid 缺失保护只有 hub 有）。
 * 现在 hub 侧只认本文件；插件仍是独立实现，靠 `test/lock-conformance.mjs`
 * 用同一批夹具跑两边、逐条比对结果来保证不漂。
 *
 * 协议面（改动=breaking，必须同步改插件并升 `CORE_API_VERSION`）：
 *   1. 锁目录：`<agentDir>/session-locks/<sha256(realpath(session))>.lock/`
 *   2. `owner.json`：`{v,pid,host,bootId,startTicks,instanceId}` 必备，
 *      `{source,sessionFile,acquiredAt,ownerPid,idleYield}` 可选
 *   3. 身份复用键：同进程同时加载插件与内置实现时必须共用同一个 globalThis 身份
 *   4. 判定取值域：`self | live | dead | unknown`（只有 dead 允许回收）
 *
 * 进程外消费者（hub）能消费的插件版本：`SUPPORTED_CORE_API`。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

/** hub 能消费的插件 core API 版本；插件 README「冻结面」要求消费方不匹配就降级。 */
export const SUPPORTED_CORE_API = 1;

/** 插件必须给出的函数（= 消费面全集）；缺一个就当没装，不许半残着抢锁。 */
export const REQUIRED_CORE_EXPORTS = ["identity", "lockDirFor", "peek", "claim", "release", "classify", "readOwner"];

/** 同进程多实现的身份复用键（插件 `core.mjs` 与内置实现用同一个 `Symbol.for`）。 */
export const IDENTITY_KEY = Symbol.for("pi.session-lock.identity");

export const LOCK_ROOT_DIRNAME = "session-locks";
export const LOCK_DIR_SUFFIX = ".lock";
export const OWNER_FILE_NAME = "owner.json";

/** `owner.json` 必备字段（`classify` 只依赖这几个；其余是排查用的可选字段）。 */
export const OWNER_REQUIRED_FIELDS = ["v", "pid", "host", "bootId", "startTicks", "instanceId"];

/** `classify` 的取值域；只有 `dead` 允许回收别人的锁目录。 */
export const OWNER_VERDICTS = ["self", "live", "dead", "unknown"];

/** 锁根目录：显式参数 > `PI_CODING_AGENT_DIR` > `~/.pi/agent`（与 pi/插件同式）。 */
export function resolveAgentDir(explicit) {
  return explicit || process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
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

/** 与插件逐字一致的锁目录：`<agentDir>/session-locks/<sha256(canonical)>.lock`。 */
export function lockDirFor(sessionFile, opts = {}) {
  const hash = crypto.createHash("sha256").update(canonicalSessionPath(sessionFile)).digest("hex");
  return path.join(resolveAgentDir(opts.agentDir), LOCK_ROOT_DIRNAME, `${hash}${LOCK_DIR_SUFFIX}`);
}

/** 锁目录里的 owner 文件路径。 */
export function ownerPath(dir) {
  return path.join(dir, OWNER_FILE_NAME);
}

/**
 * 自动发现插件 `core.mjs` 的候选位置（顺序即优先级），每条都带**它能被写进发布包的理由**。
 *
 * 判据：候选只能是「本包自己的依赖解析」或「插件/pi 明确文档化的安装位置」。
 * **作者本机的仓目录布局（`~/pi-plugins/**`、同级 checkout）不进候选** —— 发布出去的
 * 包不该扫用户的 home 找别人的源码仓；这类装法用 `PI_HUB_SESSION_LOCK_CORE` 显式指。
 *
 * 注意：这里的每一项都是「猜位置」，所以命中后要报 `corePath`（`/v1/health` 与 banner 都打），
 * 让用户看得到 hub 到底加载了哪一份。而 `PI_HUB_SESSION_LOCK_CORE` 是**用户点名的**：
 * 指到不存在的文件时 `session-lock.mjs` 直接进 error 状态，不会顺着这张表往下猜。
 *
 * @param {{here:string, home:string, resolved?:string|null}} ctx
 *   here = 本模块所在目录（`<prefix>/lib/node_modules/pi-hub-server/src`）
 * @returns {{file:string, why:string}[]}
 */
export function lockCoreCandidates({ here, home, resolved = null }) {
  const list = [];
  if (process.env.PI_HUB_SESSION_LOCK_CORE) {
    list.push({ file: process.env.PI_HUB_SESSION_LOCK_CORE, why: "显式指定：PI_HUB_SESSION_LOCK_CORE" });
  }
  if (resolved) list.push({ file: resolved, why: "本包依赖解析命中（用户自己 npm i pi-session-lock 落在本包 node_modules）" });
  list.push(
    {
      file: path.join(here, "..", "node_modules", "pi-session-lock", "core.mjs"),
      why: "本包 node_modules 里的嵌套安装（npm i pi-session-lock 落在包内；hub 不再声明这个依赖）",
    },
    {
      file: path.join(here, "..", "..", "pi-session-lock", "core.mjs"),
      why: "全局并列安装（npm i -g pi-session-lock：两个包各自的 <prefix>/lib/node_modules）",
    },
    {
      file: path.join(home, ".pi", "agent", "npm", "node_modules", "pi-session-lock", "core.mjs"),
      why: "pi 自己的包目录（pi install pi-session-lock）",
    },
  );
  return list;
}
