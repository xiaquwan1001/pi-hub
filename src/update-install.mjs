// src/update-install.mjs —— `pi-hub update` 真正「装包」的那一半（检查与缓存见 update-cache.mjs）。
//
// 三条硬约束（PLAN §1 / §3.2）：
//   · 执行的命令口径**只有一份**：`src/admin.mjs` 的 `updateCommandOf`（npm 全局装 / `PI_HUB_UPDATE_CMD`），
//     这里 import 它，不另造第二份「npm i -g …」的拼写；
//   · 所有子进程都带硬超时（默认 2 min，`PI_HUB_UPDATE_TIMEOUT_MS` 可覆盖；超时先 SIGTERM 再
//     SIGKILL 整个进程组并返回 `{ok:false,timedOut:true}`），且一律非交互 env（git/ssh 不会卡等输入）；
//   · **不调用 `pi-hub restart` CLI**（同 admin.mjs 的理由：会再套一层 systemctl/stop）——
//     重启由调用方走 `src/cli-control.mjs` 的 `restartHub`。
//
// 另一件事：「我更新的是哪个前缀 / PATH 上会生效的是哪一份」。本机实测 PATH 上的 pi-hub 可能是
// 另一套 node 前缀里的旧版（PLAN §1），所以升级后必须核对 `readlink -f $(command -v pi-hub)`。
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

import { nonInteractiveUpdateEnv, updateCommandOf, UPDATE_TIMEOUT_MS, updateTimeoutMs } from "./admin.mjs";
import { runHotUpdateCore } from "./hotupdate.mjs";

export {
  acquireUpdateLock,
  releaseUpdateLock,
  readUpdateLock,
  releaseSwitchLock,
  acquireSwitchLock,
  readHotUpdateJournal,
  hotupdatePaths,
  journalPath,
  systemctlRunner,
} from "./hotupdate.mjs";

/** 装包默认硬超时（与 admin 共用一份默认值：2 min；npm 卡住不能把 CLI 也无期限地挂着）。 */
export const UPDATE_INSTALL_TIMEOUT_MS = UPDATE_TIMEOUT_MS;
/** 超时后先 SIGTERM，等这么久还没退再 SIGKILL 进程组。 */
export const UPDATE_INSTALL_KILL_GRACE_MS = 1000;
export { updateTimeoutMs };

/** 杀升级子进程：POSIX 上 detached 子进程是进程组长，先杀整组，再兜底 child.kill。 */
function killProcessGroup(child, signal) {
  let group = false;
  if (Number.isInteger(child?.pid) && process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
      group = true;
    } catch {
      // 进程组已不存在：兜底 child.kill
    }
  }
  try {
    child?.kill?.(signal);
  } catch {
    // 已经退了
  }
  return group;
}

const SAFE_TARGET_VERSION = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/;

/**
 * 把默认 npm 命令从可变的 `@latest` 收窄到已受理的精确目标版本；自定义命令原样保留
 * （主机自定义命令自行读取 `PI_HUB_TARGET_VERSION`，装完仍按磁盘版本核对）。
 * 仍然是 admin.updateCommandOf 的唯一命令出口，只在参数上钉死版本。
 */
export function pinnedUpdateCommand(command, targetVersion) {
  if (!targetVersion || !SAFE_TARGET_VERSION.test(String(targetVersion))) return command;
  if (command?.kind !== "npm") return command;
  const spec = `pi-hub-server@${String(targetVersion)}`;
  const args = (command.args ?? []).map((arg) => (arg === "pi-hub-server@latest" ? spec : arg));
  if (!args.includes(spec)) return command;
  return { ...command, args, label: `${command.command} ${args.join(" ")}` };
}

/** 失败诊断保留的输出尾巴长度。 */
export const UPDATE_OUTPUT_TAIL_CHARS = 2000;

/**
 * 跑升级命令：stdin 恒为 ignore，stdout/stderr 默认 pipe 后**实时转发**给终端并保留尾日志
 * （`outputTail` 用于失败诊断）；非交互 env 关闭 git/ssh/npm 的一切输入提示。
 * 返回 `{ok, exitCode, timedOut, signal, error, durationMs, outputTail}`：正常结束看 exitCode，
 * 超时固定 `timedOut:true`。超时先 SIGTERM 整个进程组，grace 后还在再 SIGKILL；就算子进程不报
 * close 也会在 forceKillWaitMs 后返回，绝不死锁调用方。依赖可注入（`spawnImpl`/`command`/输出
 * 回调/计时）只给测试用。
 */
export function runUpdateCommand({
  spawnImpl = spawn,
  stdio = ["ignore", "pipe", "pipe"],
  env = process.env,
  timeoutMs = updateTimeoutMs(env),
  killGraceMs = UPDATE_INSTALL_KILL_GRACE_MS,
  forceKillWaitMs = 300,
  command = null,
  targetVersion = null,
  writeOut = (chunk) => process.stdout.write(chunk),
  writeErr = (chunk) => process.stderr.write(chunk),
  outputTailChars = UPDATE_OUTPUT_TAIL_CHARS,
  signalTarget = process,
} = {}) {
  const runEnv = nonInteractiveUpdateEnv(env);
  const resolvedCommand = pinnedUpdateCommand(command ?? updateCommandOf(env), targetVersion);
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(resolvedCommand.command, resolvedCommand.args, { stdio, env: runEnv, detached: process.platform !== "win32" });
    } catch (err) {
      resolve({ ok: false, exitCode: null, timedOut: false, signal: null, error: String(err?.message ?? err), durationMs: Date.now() - startedAt, outputTail: "" });
      return;
    }
    let settled = false;
    let timedOut = false;
    let interrupted = null;
    let timer = null;
    let graceTimer = null;
    let killTimer = null;
    let outputTail = "";
    const appendOutput = (chunk) => {
      const text = typeof chunk === "string" ? chunk : String(chunk);
      outputTail = (outputTail + text).slice(-outputTailChars);
    };
    const pipeOutput = (stream, write) => {
      stream?.on?.("data", (chunk) => {
        appendOutput(chunk);
        try {
          write(chunk);
        } catch {
          // 终端已关/管道断了：不因为打印失败拖垮升级命令
        }
      });
    };
    pipeOutput(child?.stdout, writeOut);
    pipeOutput(child?.stderr, writeErr);
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      clearTimeout(killTimer);
      detachSignals();
      resolve({ durationMs: Date.now() - startedAt, outputTail, ...result });
    };
    // P2-2：detached 子进程在新进程组，CLI 被 ^C / SIGTERM 时不再连带结束它；
    // 这里接管信号，先向子进程组转发 SIGTERM（grace 后 SIGKILL），子进程退出后返回 interrupted
    // 结果交给 CLI 收尾（不 abrupt 退出，尾日志还能打出来）。finish 必摘监听，绝不泄漏。
    function onSignal(sig) {
      if (settled || interrupted) return;
      interrupted = sig;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      killProcessGroup(child, "SIGTERM");
      graceTimer = setTimeout(() => {
        if (settled) return;
        killProcessGroup(child, "SIGKILL");
        killTimer = setTimeout(
          () => finish({ ok: false, exitCode: null, timedOut: false, interrupted, signal: "SIGKILL", error: `interrupted by ${interrupted} (killed)` }),
          forceKillWaitMs,
        );
      }, killGraceMs);
    }
    function detachSignals() {
      if (!signalTarget || typeof signalTarget.off !== "function") return;
      try {
        signalTarget.off("SIGINT", onSignal);
        signalTarget.off("SIGTERM", onSignal);
      } catch {
        // 注射的假 target 没有 off 时忽略
      }
    }
    if (signalTarget && typeof signalTarget.on === "function") {
      signalTarget.on("SIGINT", onSignal);
      signalTarget.on("SIGTERM", onSignal);
    }
    timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child, "SIGTERM");
      graceTimer = setTimeout(() => {
        if (settled) return;
        killProcessGroup(child, "SIGKILL");
        killTimer = setTimeout(
          () => finish({ ok: false, exitCode: null, timedOut: true, signal: "SIGKILL", error: `timeout after ${timeoutMs} ms (killed)` }),
          forceKillWaitMs,
        );
      }, killGraceMs);
    }, timeoutMs);
    child?.on?.("error", (err) => finish({ ok: false, exitCode: null, timedOut: false, signal: null, error: String(err?.message ?? err) }));
    child?.on?.("close", (code, signal) => {
      if (interrupted) return finish({ ok: false, exitCode: null, timedOut: false, interrupted, signal: signal ?? null, error: `interrupted by ${interrupted}` });
      if (timedOut) return finish({ ok: false, exitCode: null, timedOut: true, signal, error: `timeout after ${timeoutMs} ms` });
      return finish({ ok: code === 0, exitCode: code, timedOut: false, signal: signal ?? null, error: code === 0 ? null : `exit ${code ?? "?"}` });
    });
  });
}

/** entry = `<prefix>/bin/pi-hub.mjs` 时对应的安装前缀（`<entry>/../..`）。 */
export function installPrefixOf(entry) {
  return path.resolve(path.dirname(entry), "..");
}

/**
 * HU-0/HU-2 冻结对接点：可调用热更新编排（安装 → 候选验证 → 切新连接 → 回退/排空）。
 *   runHotUpdate({ updateId, targetVersion, configDir, onPhase, canSwitch, ... }, hooks)
 * - 依赖只在主机内注入/解析，不接受 HTTP 传入的命令、路径或回调；
 * - 先持更新锁 + 切换锁（.switch.lock），再取主机写入栅栏 `acquireWriteFence`（HU-1 提供：
 *   `async ({updateId,mode,targetVersion,configDir}) => ({ok,reasonCode?,release:async({activeColour,drain})=>void})`），
 *   再作最后 `canSwitch()` 判定；缺失/异常/false/generation 变化/无栅栏一律非终态 busy 延后
 *   （旧服务保留 + journal 与返回一致）；决议后到同步翻 ACTIVE/发信号之间无 await；
 * - `canSwitch()` 异步返回 `{ok, reasonCode, generation?}`，首次变更前与提交切换前各查一次；
 *   两次采样不排除新请求，提交竞态由写入栅栏与排空判据（未知探活/连接数不当空闲）负责；
 *   释放本次互斥不等于恢复旧色写入；蓝绿须校验 ACTIVE，仅允许当前色写，drain.deferred 时仍需防双写；
 * - `onPhase(phase, detail)` 与返回值只含事实（versions/rollback/errorCode/mode/drain/restartId），
 *   同时写入 `configDir/hotupdate/journal-<updateId>.json`；
 * - 显式 `PI_HUB_ENABLE_FROZEN_HOTUPDATE=0/false/off` 在安装前拒绝（errorCode=disabled）；
 * - 服务模式只认显式 `serviceMode:"systemd"` + 注入 `systemctlImpl`（不凭 INVOCATION_ID）；
 *   默认安装走唯一命令口径 `admin.updateCommandOf`（custom 命令可读 `PI_HUB_TARGET_VERSION`），
 *   装后必核对磁盘版本 == targetVersion 且存在 web 构建证，否则 version_mismatch 并恢复上一版本。
 */
export async function runHotUpdate(options = {}, hooks = {}) {
  const env = options.env ?? process.env;
  const configDir = options.configDir ?? env.PI_HUB_CONFIG_DIR ?? path.join(env.HOME || "", ".config", "pi-hub");
  const entry = options.entry ?? hooks.entry ?? (process.argv[1] ? path.resolve(process.argv[1]) : null);
  const installDir = options.installDir ?? hooks.installDir ?? (entry ? installPrefixOf(entry) : null);
  const mergedHooks = {
    ...hooks,
    entry,
    installDir,
    async runInstall({ targetVersion, configDir: cfg, env: runBaseEnv, timeoutMs }) {
      if (typeof hooks.runInstall === "function") return hooks.runInstall({ targetVersion, configDir: cfg, env: runBaseEnv, entry, timeoutMs });
      let command = pinnedUpdateCommand(updateCommandOf(runBaseEnv, cfg), targetVersion);
      let runEnv = { ...runBaseEnv, PI_HUB_TARGET_VERSION: targetVersion };
      if (command.kind === "npm" && entry) {
        const prefix = npmPrefixOfEntry(entry);
        const prefixNpm = npmAtPrefix(prefix);
        if (prefixNpm) {
          command = { ...command, command: prefixNpm, label: `${prefixNpm} ${command.args.join(" ")}` };
          runEnv = npmEnvFor(prefix, runEnv);
        }
      }
      return runUpdateCommand({ env: runEnv, command, timeoutMs: timeoutMs ?? updateTimeoutMs(runEnv) });
    },
  };
  return runHotUpdateCore({ ...options, configDir, entry, env }, mergedHooks);
}

/** `<prefix>/package.json` 的 `version`；读不到/坏 JSON → null（调用方只说「不知道」，不猜）。 */
export function installedVersionAt(entry) {
  try {
    return JSON.parse(fs.readFileSync(path.join(installPrefixOf(entry), "package.json"), "utf8")).version ?? null;
  } catch {
    return null;
  }
}

/**
 * 解析 PATH，返回第一个 `pi-hub` 的绝对路径（`readlink -f $(command -v pi-hub)` 的等价物）。
 * 手扫 PATH 而不是 spawn `command -v`：同步、无子进程、测试能注入 `exists`。
 */
export function whichPiHub({
  env = process.env,
  platform = process.platform,
  exists = (candidate) => {
    try {
      return fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  },
} = {}) {
  const names = platform === "win32" ? ["pi-hub.cmd", "pi-hub.exe", "pi-hub"] : ["pi-hub"];
  for (const dir of String(env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

/** PATH 里的第一个 `npm`（与 whichPiHub 同一套手扫逻辑；多前缀判断用它）。 */
export function whichNpm({ env = process.env, platform = process.platform, exists = (candidate) => { try { return fs.statSync(candidate).isFile(); } catch { return false; } } } = {}) {
  const names = platform === "win32" ? ["npm.cmd", "npm.exe", "npm"] : ["npm"];
  for (const dir of String(env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

/** 前缀里 npm 自己的版本（`<prefix>/lib/node_modules/npm/package.json`）；读不到 = null。 */
export function npmVersionAt(prefix) {
  if (!prefix) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(prefix, "lib", "node_modules", "npm", "package.json"), "utf8")).version ?? null;
  } catch {
    return null;
  }
}

/** 符号链接解析（`readlink -f` 的等价物）；失败就返回原路径。 */
function realPath(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
}

/**
 * 「按安装前缀取 npm」：npm 全局装的前缀里，npm 自己就在 `<prefix>/bin/npm`。
 * 多前缀机器（F5）上 PATH 的 npm 属于另一个 node 前缀，`npm i -g` 会装到那边去，
 * 所以升级命令要优先用**本次安装前缀内**的 npm。`exists` 只给测试注入。
 */
export function npmAtPrefix(prefix, { exists = (candidate) => { try { return fs.statSync(candidate).isFile(); } catch { return false; } } } = {}) {
  if (!prefix) return null;
  const candidate = path.join(prefix, "bin", "npm");
  return exists(candidate) ? candidate : null;
}

/**
 * 用某个前缀的 npm 时必须**同时把该前缀的 node 放到 PATH 最前**（否则会装到另一套前缀去）。
 * 机制：`<prefix>/bin/npm` 的 shebang 是 `#!/usr/bin/env node`，而 npm 的 globalPrefix 由
 * 「跑它的那个 node 的安装目录」推出（`process.execPath` 往上两级），并不看 npm 脚本自己在哪里。
 * 实测（2026-12-10 本机，fnm v24 + v26）：v26 前缀的 npm 被 PATH 上的 node v24 跑起来，
 * 包就装进了 v24 的 `lib/node_modules` —— v26 那份仍是旧版，`pi-hub update` 只能报 exit 3。
 * 没有 `<prefix>/bin/node`（Windows / 非 node 前缀）就原样返回，不做假动作。
 */
export function npmEnvFor(prefix, env = process.env, { platform = process.platform, exists = (candidate) => { try { return fs.statSync(candidate).isFile(); } catch { return false; } } } = {}) {
  if (!prefix) return env;
  const binDir = path.join(prefix, "bin");
  const nodeNames = platform === "win32" ? ["node.exe", "node"] : ["node"];
  if (!nodeNames.some((name) => exists(path.join(binDir, name)))) return env;
  const key = Object.keys(env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  const rest = String(env[key] ?? "").split(path.delimiter).filter((dir) => dir && dir !== binDir);
  return { ...env, [key]: [binDir, ...rest].join(path.delimiter) };
}

/**
 * 由包目录反推它所属的 npm 全局前缀：`<prefix>/lib/node_modules/pi-hub-server` → `<prefix>`。
 * 不在 npm 布局里（git 检出 / 工作区）→ null（这种安装没有「前缀内的 npm」）。
 */
export function npmPrefixOfEntry(entry) {
  const pkg = installPrefixOf(entry);
  const nodeModules = path.dirname(pkg);
  if (path.basename(nodeModules) !== "node_modules") return null;
  return path.basename(path.dirname(nodeModules)) === "lib" ? path.dirname(path.dirname(nodeModules)) : path.dirname(nodeModules);
}

/**
 * 「PATH 生效的那份是不是开发检出 / npm link」：`npm i -g` 不会替换它，必须显式告诉用户。
 * 判据（纯函数）：realpath 与给定路径不同（符号链接）⇒ linked；realpath 后不在
 * `node_modules/pi-hub-server` 布局里（git 检出）⇒ linked。`realpath` 只给测试注入。
 */
export function linkedInstallOf(entry, { realpath = realPath } = {}) {
  if (!entry) return { linked: false, resolved: null, reason: null };
  const resolved = realpath(entry);
  if (resolved !== entry) return { linked: true, resolved, reason: `符号链接 → ${resolved}` };
  const pkg = installPrefixOf(resolved);
  if (!/[\\/]node_modules[\\/]pi-hub-server$/.test(pkg)) {
    return { linked: true, resolved, reason: `${pkg} 不在 npm 的 node_modules/pi-hub-server 布局里（git 检出）` };
  }
  return { linked: false, resolved, reason: null };
}

/**
 * 「PATH 上生效的是哪份、与你更新的前缀是不是同一份」。
 * `entry` 是本次运行的 `<prefix>/bin/pi-hub.mjs`；`commandPath` 是 `whichPiHub()` 的结果。
 * 返回 `{same, runningFrom, effectiveFrom, entryVersion, effectiveVersion, commandPath}`，
 * 由调用方决定怎么打印（文案在 src/cli/update.mjs）。
 */
export function pathShadowing({ entry, commandPath }) {
  const runningFrom = installPrefixOf(entry);
  const resolved = commandPath ? realPath(commandPath) : null;
  const effectiveFrom = resolved ? installPrefixOf(resolved) : null;
  return {
    same: effectiveFrom !== null && effectiveFrom === runningFrom,
    runningFrom,
    effectiveFrom,
    entryVersion: installedVersionAt(entry),
    effectiveVersion: effectiveFrom ? versionAtPrefix(effectiveFrom) : null,
    commandPath: commandPath ?? null,
  };
}

function versionAtPrefix(prefix) {
  try {
    return JSON.parse(fs.readFileSync(path.join(prefix, "package.json"), "utf8")).version ?? null;
  } catch {
    return null;
  }
}

/** 读某个包的 package.json 版本；不存在/坏 JSON → null。 */
function packageVersionAtDir(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).version ?? null;
  } catch {
    return null;
  }
}

/**
 * 服务端随附组件读数（repo-slim-r1 G1：web 已并入 server；maintenance-slim-r2 T6 / D5：protocol 也并入
 * `packages/protocol`，不再有独立 npm 依赖）。
 * - web：读安装前缀里的仓内 `packages/web/`（源码安装有 package.json 版本；发布包只带 `packages/web/dist`，
 *   以 `dist/.build.json` 在场判「内置」）。读不到只报 null/false，不猜。
 * - protocol：读安装前缀里的仓内 `packages/protocol/`（发布包随 `packages/protocol` 一起带；
 *   以 `endpoints.json` 在场判「内置」）。读不到只报 null/false，不猜。
 */
export function companionVersionsOf(entry, { readPackage = (file) => JSON.parse(fs.readFileSync(file, "utf8")) } = {}) {
  const prefix = entry ? installPrefixOf(entry) : null;
  const webDir = prefix ? path.join(prefix, "packages", "web") : null;
  const webBundled = Boolean(webDir && fs.existsSync(path.join(webDir, "dist", ".build.json")));
  const webVersion = webDir ? packageVersionAtDir(webDir) : null;
  const protoDir = prefix ? path.join(prefix, "packages", "protocol") : null;
  const protoBundled = Boolean(protoDir && fs.existsSync(path.join(protoDir, "endpoints.json")));
  const protoVersion = protoDir ? packageVersionAtDir(protoDir) : null;
  return {
    web: { name: "packages/web/dist", bundled: webBundled, installed: webVersion, declared: null },
    protocol: { name: "packages/protocol", bundled: protoBundled, installed: protoVersion, declared: null },
    prefix,
  };
}

/**
 * 一行随附组件读数（update / auto-boot 成功后的核对行）。
 * 显式 `PI_HUB_WEB_ROOT` 会绕过随包 web，必须点名告警（更新服务端不会替换那个目录）。
 */
export function companionUpdateLine(entry, env = process.env) {
  const info = companionVersionsOf(entry);
  const webState = info.web.installed
    ? `packages/web/dist（web v${info.web.installed}）`
    : info.web.bundled
      ? "packages/web/dist"
      : "packages/web/dist（缺）";
  const protoState = info.protocol.installed
    ? `packages/protocol（protocol v${info.protocol.installed}）`
    : info.protocol.bundled
      ? "packages/protocol"
      : "packages/protocol（缺）";
  const lines = [`随附组件：内置 ${webState}、${protoState}（web 与 protocol 均随服务端包一同更新）`];
  const explicitWeb = String(env.PI_HUB_WEB_ROOT ?? "").trim();
  if (explicitWeb) {
    lines.push(`⚠ 已设置 PI_HUB_WEB_ROOT=${explicitWeb}：服务端会继续托管这个外部目录，自动更新不会替换它（升级 web 需单独更新该目录）`);
  }
  return lines;
}
