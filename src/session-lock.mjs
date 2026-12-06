/**
 * 会话锁 —— 优先用 `pi-session-lock` 插件的唯一实现，找不到就降级到内置最小实现。
 *
 * 加载期**不再 throw**：全新机器上 `pi-hub doctor` / `pi-hub serve` 必须能起来
 * （开箱即用是硬指标；旧实现 `throw new Error("pi-session-lock core not found")` 让
 * 所有子命令连 import 都过不去）。降级不等于静默：`lockSource` 由 serve banner、
 * `pi-hub doctor` 与 `/v1/health` 打出来，`corePath` 指到实际加载的那份，`lockReason`
 * 给出降级的**一行原因**。
 *
 * 解析顺序（显式优先，其次各处常见安装位置）：
 *   1. `PI_HUB_SESSION_LOCK_CORE`（显式指定，gate 用它验证 plugin/降级两条分支）
 *   2. 自身 node_modules —— `require.resolve`，覆盖 `npm i -g pi-session-lock`（全局时是本包的
 *      嵌套依赖）与仓内 `npm i pi-session-lock` 两种装法
 *   3. 兄弟全局目录 `<prefix>/lib/node_modules/pi-session-lock/core.mjs`（两个包各自全局装）
 *   4. `~/pi-plugins/pi-session-lock/core.mjs`（插件仓直接 clone 的装法）
 *   5. `~/.pi/agent/npm/node_modules/pi-session-lock/core.mjs`（pi 自己的 npm 布局）
 *
 * 兼容口径：插件 0.6.0 起把 `CORE_API_VERSION` 冻结为对外契约（`core.mjs:35` /
 * README「冻结面」：不匹配就自己降级，不要猜算法）。所以这里**先验版本再验函数**：
 * 版本缺失或不等于 `SUPPORTED_CORE_API` 一律降级，不拿半残的实现去抢锁。
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { HOME } from "./config.mjs";
import * as fallbackLock from "./session-lock-fallback.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** hub 能消费的 core API 版本；插件 README「冻结面」要求消费方不匹配就降级。 */
const SUPPORTED_CORE_API = 1;

/** 插件必须给出的函数（= 本模块导出的全部读写面）；缺一个就当没装（降级要显式，不能半残着跑）。 */
const REQUIRED = ["identity", "lockDirFor", "peek", "claim", "release", "classify", "readOwner"];

function resolveInstalled() {
  const require = createRequire(import.meta.url);
  // 插件的 exports 表里 "." 与 "./core" 都指向 core.mjs；两种写法都试，避免依赖表细节。
  for (const specifier of ["pi-session-lock/core", "pi-session-lock"]) {
    try {
      return require.resolve(specifier);
    } catch {
      // 换下一个写法
    }
  }
  return null;
}

function candidates() {
  return [
    process.env.PI_HUB_SESSION_LOCK_CORE,
    resolveInstalled(),
    path.join(HERE, "..", "node_modules", "pi-session-lock", "core.mjs"),
    path.join(HERE, "..", "..", "pi-session-lock", "core.mjs"),
    path.join(HOME, "pi-plugins", "pi-session-lock", "core.mjs"),
    path.join(HOME, ".pi", "agent", "npm", "node_modules", "pi-session-lock", "core.mjs"),
  ].filter(Boolean);
}

function exists(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

const foundPath = candidates().find(exists) ?? null;

/** 插件版本：与 core.mjs 同目录的 package.json（找不到就是 null，上报时按 unknown 处理）。 */
function readPluginVersion(coreFilePath) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(coreFilePath), "package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

/** 降级的**一行原因**（plugin 分支为 null）；banner / doctor / /v1/health 都打它。 */
let degradeReason = null;

function degrade(reason) {
  degradeReason = reason;
  console.error(`pi-session-lock 降级到内置实现：${reason}`);
  return null;
}

async function loadPlugin() {
  if (!foundPath) return degrade("没有找到 pi-session-lock 的 core.mjs");
  let mod;
  try {
    mod = await import(pathToFileURL(foundPath).href);
  } catch (err) {
    return degrade(`${foundPath} 加载失败：${err.message}`);
  }
  const api = mod.CORE_API_VERSION;
  if (typeof api !== "number") {
    return degrade(`${foundPath} 缺少 CORE_API_VERSION（hub 支持 ${SUPPORTED_CORE_API}）`);
  }
  if (api !== SUPPORTED_CORE_API) {
    return degrade(`${foundPath} 的 CORE_API_VERSION=${api} 与 hub 支持的 ${SUPPORTED_CORE_API} 不兼容`);
  }
  const missing = REQUIRED.filter((name) => typeof mod[name] !== "function");
  if (missing.length) return degrade(`${foundPath} 缺少 ${missing.join(", ")}`);
  return mod;
}

const plugin = await loadPlugin();
const impl = plugin ?? fallbackLock;

/** 实际使用的锁实现来源："plugin" | "fallback"（serve banner / doctor / /v1/health 都打它）。 */
export const lockSource = plugin ? "plugin" : "fallback";
/** 插件 core.mjs 的绝对路径；降级时为 null（内置实现的路径就是本仓 src/session-lock-fallback.mjs）。 */
export const corePath = plugin ? foundPath : null;
/** 插件 package.json 的 version；降级时 null（内置实现没有版本）。 */
export const pluginVersion = plugin ? readPluginVersion(foundPath) : null;
/** 插件冻结的 core API 版本；降级时 null（`/v1/health` 用 null 而不是报错）。 */
export const coreApiVersion = plugin ? plugin.CORE_API_VERSION : null;
/** 降级原因（一行）；plugin 分支为 null。 */
export const lockReason = plugin ? null : degradeReason;
/** hub 支持并可消费的 core API 版本（上报用；插件版本不等于它时降级）。 */
export const supportedCoreApi = SUPPORTED_CORE_API;

export const identity = impl.identity;
export const lockDirFor = impl.lockDirFor;
export const peek = impl.peek;
export const claim = impl.claim;
export const release = impl.release;
export const classify = impl.classify;
export const readOwner = impl.readOwner;
/** 判活能力（plugin 若没导出就报 plugin，doctor 只用来提示平台差异）。 */
export const capabilities =
  typeof impl.capabilities === "function" ? impl.capabilities : () => ({ platform: process.platform, note: null });
