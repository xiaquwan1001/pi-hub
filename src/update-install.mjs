// src/update-install.mjs —— `pi-hub update` 真正「装包」的那一半（检查与缓存见 update-cache.mjs）。
//
// 三条硬约束（PLAN §1 / §3.2）：
//   · 执行的命令口径**只有一份**：`src/admin.mjs` 的 `updateCommandOf`（npm 全局装 / `PI_HUB_UPDATE_CMD`），
//     这里 import 它，不另造第二份「npm i -g …」的拼写；
//   · 所有子进程都带硬超时（10 min，超时 SIGKILL 并返回 `{ok:false,timedOut:true}`）；
//   · **不调用 `pi-hub restart` CLI**（同 admin.mjs 的理由：会再套一层 systemctl/stop）——
//     重启由调用方走 `src/cli-control.mjs` 的 `restartHub`。
//
// 另一件事：「我更新的是哪个前缀 / PATH 上会生效的是哪一份」。本机实测 PATH 上的 pi-hub 可能是
// 另一套 node 前缀里的旧版（PLAN §1），所以升级后必须核对 `readlink -f $(command -v pi-hub)`。
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

import { updateCommandOf } from "./admin.mjs";

/** 装包最长跑多久（npm 卡住不能把 CLI 也无期限地挂着）。 */
export const UPDATE_INSTALL_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * 跑升级命令（`stdio: "inherit"`：npm 的输出直接给用户看，日志也由终端自己留）。
 * 返回 `{ok, exitCode, timedOut, signal, error}`：正常结束看 exitCode，超时固定 `timedOut:true`。
 * 依赖可注入（`spawnImpl` / `command`）只给测试用。
 */
export function runUpdateCommand({
  spawnImpl = spawn,
  timeoutMs = UPDATE_INSTALL_TIMEOUT_MS,
  stdio = "inherit",
  env = process.env,
  command = updateCommandOf(env),
} = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(command.command, command.args, { stdio, env });
    } catch (err) {
      resolve({ ok: false, exitCode: null, timedOut: false, signal: null, error: String(err?.message ?? err) });
      return;
    }
    let settled = false;
    let timedOut = false;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // 已经退了
      }
      // 真 spawn 的 SIGKILL 之后一定会来 close；但这里立刻给出结果，不让子进程卡住调用方。
      finish({ ok: false, exitCode: null, timedOut: true, signal: null, error: `timeout after ${timeoutMs} ms` });
    }, timeoutMs);
    child?.on?.("error", (err) => finish({ ok: false, exitCode: null, timedOut: false, signal: null, error: String(err?.message ?? err) }));
    child?.on?.("close", (code, signal) => {
      if (timedOut) return finish({ ok: false, exitCode: null, timedOut: true, signal, error: `timeout after ${timeoutMs} ms` });
      return finish({ ok: code === 0, exitCode: code, timedOut: false, signal: signal ?? null, error: code === 0 ? null : `exit ${code ?? "?"}` });
    });
  });
}

/** entry = `<prefix>/bin/pi-hub.mjs` 时对应的安装前缀（`<entry>/../..`）。 */
export function installPrefixOf(entry) {
  return path.resolve(path.dirname(entry), "..");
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

/** 符号链接解析（`readlink -f` 的等价物）；失败就返回原路径。 */
function realPath(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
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
