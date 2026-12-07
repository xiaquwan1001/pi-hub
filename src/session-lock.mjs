/**
 * 会话锁 —— hub 自带一份实现；`pi-session-lock` 插件是**用户显式安装才有的互通增强**，不是依赖。
 *
 * 三种状态（`lockSource`）：
 *   plugin   —— 装了插件且能消费（`CORE_API_VERSION` 匹配 + 7 个函数齐）：
 *               hub 与桌面 pi / 其它装了插件的进程**共用同一份锁**。
 *   fallback —— **默认状态**：没装插件，用 `session-lock-fallback.mjs`。
 *               hub 自己（多会话、多端）的互斥照常；只是不与桌面 pi 共享锁。
 *   error    —— 配置错误：`PI_HUB_SESSION_LOCK_CORE` 指到的不是文件。绝不静默回退（见下）。
 *
 * 两种正常模式落盘协议**完全相同**（`lock-protocol.mjs`），所以「装没装插件」只影响互通面，
 * 不影响互斥面 —— 这也是本模块不再把 fallback 说成「降级/异常」的原因。
 *
 * 加载期不 throw：开箱即用是硬指标（全新机器上 `pi-hub doctor` / `serve` / `status` / `-h`
 * 都必须能起来）。没装插件**不刷屏**（本模块被所有子命令 import），原因与「要不要装」的提示
 * 由 `pi-hub doctor`、`serve` banner 与 `/v1/health.sessionLockInfo` 打出来。
 *
 * 唯一例外是**显式配置错误**：设了 `PI_HUB_SESSION_LOCK_CORE` 却指到不存在的文件/目录时，
 * 用户点名的就是那一份，静默换用内置实现等于「你以为在共享锁，其实没有」。此时：
 *   - `explicitPointerError` 给出**一行**原因（`/v1/health.sessionLockInfo.explicitPointerError` 也报）；
 *   - `serve` 在监听前打这一行并以非 0 退出；`doctor` 打这一行并以非 0 退出；
 *   - `claim`/`peek`/`release`/… 被调用时抛同一条错误（绝不静默回退）。
 * 但**仍然不在 import 期 throw** —— 本模块被所有子命令共享，import-time throw 会把与锁无关的
 * `pi-hub token` / `-h` / `status` 一起打死（`test/no-plugin.mjs` 钉住这条不变量）。
 *
 * 自动发现顺序（显式优先，其次各处**文档化**的安装位置；每条都带理由，形状由闸门钉死）：
 *   1. `PI_HUB_SESSION_LOCK_CORE`（显式指定；指坏了就是上面的 error 状态，不会落到 2-4）
 *   2. 本包依赖解析（`npm i pi-session-lock` 落在本包 node_modules）
 *   3. 兄弟全局目录 `<prefix>/lib/node_modules/pi-session-lock/core.mjs`（两个包各自全局装）
 *   4. `~/.pi/agent/npm/node_modules/pi-session-lock/core.mjs`（pi 自己的 npm 布局）
 *
 * 兼容口径：插件 0.6.0 起把 `CORE_API_VERSION` 冻结为对外契约（`core.mjs:35` /
 * README「冻结面」：不匹配就自己降级，不要猜算法）。所以这里**先验版本再验函数**：
 * 版本缺失或不等于 `SUPPORTED_CORE_API` 一律不用插件，不拿半残的实现去抢锁。
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { HOME } from "./config.mjs";
import { REQUIRED_CORE_EXPORTS, SUPPORTED_CORE_API, lockCoreCandidates } from "./lock-protocol.mjs";
import { readOwner } from "./session-owner.mjs";
import * as fallbackLock from "./session-lock-fallback.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 插件必须给出的函数与可消费版本：常量表在 `lock-protocol.mjs`（与 fallback 同源）。 */
const REQUIRED = REQUIRED_CORE_EXPORTS;

/**
 * 显式指针的**配置错误**（一行原因）；没有设/指到了文件时为 null。
 *
 * 这是「用户说要用哪份插件」与「hub 到底用了哪份」之间唯一允许失败的地方：
 * 指坏了就报错，不猜下一个候选（猜中了别的安装 = 用户被骗）。
 */
export const explicitPointerError = (() => {
  const pointer = process.env.PI_HUB_SESSION_LOCK_CORE;
  if (!pointer) return null;
  try {
    if (fs.statSync(pointer).isFile()) return null;
  } catch {
    /* 不存在：下面统一报错 */
  }
  return `PI_HUB_SESSION_LOCK_CORE 指到的不是一个文件：${pointer}（不会静默回退到内置锁；改对路径，或清掉这个环境变量）`;
})();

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

/** 自动发现候选（`lock-protocol.mjs` 里带每条的理由；**不扫作者本机的仓目录布局**）。 */
function candidates() {
  return lockCoreCandidates({ here: HERE, home: HOME, resolved: resolveInstalled() }).map((c) => c.file);
}

function exists(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

/** 显式指针失效时**不做任何自动发现**：用户点名的那一份不在，别处的安装不算数。 */
const foundPath = explicitPointerError ? null : candidates().find(exists) ?? null;

/** 插件版本：与 core.mjs 同目录的 package.json（找不到就是 null，上报时按 unknown 处理）。 */
function readPluginVersion(coreFilePath) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(coreFilePath), "package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

/** 没用插件时的**一行中性原因**（plugin 分支为 null）；banner / doctor / /v1/health 都打它。 */
let unusedReason = null;

/**
 * 记下「为什么没用插件」。
 *
 * `loud` 只给「装了但用不了」用：那说明用户以为生效了、其实没有，值得打一行。
 * 「没装」是**默认状态**，不打（本模块被所有子命令 import，刷屏等于把正常状态说成故障）。
 */
function withoutPlugin(reason, { loud = true } = {}) {
  unusedReason = reason;
  if (loud) console.error(`会话锁：没有用上 pi-session-lock 插件 —— ${reason}`);
  return null;
}

async function loadPlugin() {
  if (!foundPath) return withoutPlugin("没有找到 pi-session-lock 插件（默认用内置锁）", { loud: false });
  let mod;
  try {
    mod = await import(pathToFileURL(foundPath).href);
  } catch (err) {
    return withoutPlugin(`${foundPath} 加载失败：${err.message}`);
  }
  const api = mod.CORE_API_VERSION;
  if (typeof api !== "number") {
    return withoutPlugin(`${foundPath} 缺少 CORE_API_VERSION（hub 支持 ${SUPPORTED_CORE_API}）`);
  }
  if (api !== SUPPORTED_CORE_API) {
    return withoutPlugin(`${foundPath} 的 CORE_API_VERSION=${api} 与 hub 支持的 ${SUPPORTED_CORE_API} 不兼容`);
  }
  const missing = REQUIRED.filter((name) => typeof mod[name] !== "function");
  if (missing.length) return withoutPlugin(`${foundPath} 缺少 ${missing.join(", ")}`);
  return mod;
}

/**
 * 显式指针坏掉时的替身：每个锁操作都抛同一行错误。
 * 用内置实现顶上就是「静默回退」——用户以为在和桌面 pi 共享锁，其实没有。
 */
function refusingImplementation() {
  const refused = {};
  for (const name of REQUIRED) {
    refused[name] = () => {
      throw new Error(`会话锁不可用：${explicitPointerError}`);
    };
  }
  return refused;
}

const plugin = await loadPlugin();
const impl = explicitPointerError ? refusingImplementation() : plugin ?? fallbackLock;

/** 实际使用的锁来源："plugin" | "fallback" | "error"（serve banner / doctor / /v1/health 都打它）。 */
export const lockSource = explicitPointerError ? "error" : plugin ? "plugin" : "fallback";
/** 插件 core.mjs 的绝对路径；没用插件时为 null（内置实现的路径就是本仓 src/session-lock-fallback.mjs）。 */
export const corePath = plugin ? foundPath : null;
/** 插件 package.json 的 version；没用插件时 null（内置实现没有版本）。 */
export const pluginVersion = plugin ? readPluginVersion(foundPath) : null;
/** 插件冻结的 core API 版本；没用插件时 null（`/v1/health` 用 null 而不是报错）。 */
export const coreApiVersion = plugin ? plugin.CORE_API_VERSION : null;
/** 没用插件的原因（一行）；plugin 分支为 null。显式指针失效时就是那条配置错误。 */
export const lockReason = plugin ? null : explicitPointerError ?? unusedReason;
/** 一行「要不要装插件」的可操作提示；plugin 与「显式指针配错」两种情况下为 null（后者看 explicitPointerError）。 */
export const lockHint =
  plugin || explicitPointerError
    ? null
    : "内置锁照常工作（hub 内多端互斥不变）；要与桌面 pi 共用同一份锁：npm i -g pi-session-lock，或 PI_HUB_SESSION_LOCK_CORE=/abs/path/core.mjs";
/** hub 支持并可消费的 core API 版本（上报用；插件版本不等于它时不用插件）。 */
export const supportedCoreApi = SUPPORTED_CORE_API;

export const identity = impl.identity;
export const lockDirFor = impl.lockDirFor;
export const release = impl.release;
export const classify = impl.classify;
/**
 * 两套「owner」文件，不要混：
 *   - **主人指针**（A lane `pi-session-integrity`，`<agentDir>/session-integrity/owners/<key>.owner.json`）
 *     —— 桌面 pi / hub 的子 pi 都会写，是本模块判「有活主人」的第一真源；内部用 `readOwner`（import 自
 *     `session-owner.mjs`）读它，**本模块不写**。
 *   - **锁协议 owner.json**（`<agentDir>/session-locks/<key>.lock/owner.json`，`lock-protocol.mjs` 定义）
 *     —— 只有装了 `pi-session-lock` 的进程写它，旧机器兼容读。它的读方沿用原导出名 `readOwner`（对外 API 不变）。
 */
const readLockOwner = impl.readOwner;
export { readLockOwner as readOwner };

/**
 * 会话锁的**第一真源**：`pi-session-integrity` 的 owner 指针（PLAN §1.4）。
 *
 * 旧的 `session-locks/` 命名空间只有装了 `pi-session-lock` 的进程会写，桌面 pi 不写它 ⇒
 * 「桌面正开着这份会话」在 hub 里看不见（真机上 doctor 打印 `session lock: fallback`）。
 * 现在所有写入口先问指针：**有活主人就是 live**，这就是 `409 session_locked` 的唯一真源。
 *
 * `writerPid` = 真正写盘的那个进程：hub 代管时是 pi 子进程 pid（它自己会抢指针，于是 pid 对得上），
 * 本进程 pid 同理不算冲突。其余情况（插件/内置锁）照原实现走，`session-locks/` 只作兼容读。
 */
function ownerHolder(file, writerPid) {
  if (!file) return null;
  const state = readOwner(file);
  if (!state.alive || !state.owner) return null;
  if (state.owner.pid === writerPid || state.owner.pid === process.pid) return null;
  return state.owner;
}

/** 只读探测：活主人优先报 live（`source: "integrity"`），否则透传 impl.peek。 */
export function peek(sessionFile, opts = {}) {
  const owner = ownerHolder(sessionFile, opts.writerPid);
  if (owner) {
    return {
      state: "live",
      dir: null,
      owner,
      source: "integrity",
      reason: `owned by live pi pid ${owner.pid} (session-integrity owner pointer)`,
    };
  }
  return impl.peek(sessionFile, opts);
}

/** 认领：活主人优先判 conflict，否则透传 impl.claim（fallback 保留）。 */
export function claim(sessionFile, opts = {}) {
  const owner = ownerHolder(sessionFile, opts.writerPid);
  if (owner) {
    return {
      ok: false,
      state: "conflict",
      dir: null,
      owner,
      source: "integrity",
      reason: `owned by live pi pid ${owner.pid} (session-integrity owner pointer)`,
    };
  }
  return impl.claim(sessionFile, opts);
}

/** 判活能力（插件若没导出就报 plugin，doctor 只用来提示平台差异）。 */
export const capabilities =
  typeof impl.capabilities === "function"
    ? impl.capabilities
    : () => ({ platform: process.platform, note: explicitPointerError });
