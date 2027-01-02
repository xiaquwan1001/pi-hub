// src/cli/update.mjs —— `pi-hub update`：检查（三态判据）/ 升级 / 看改了什么。
//
// 版本判据的唯一口径在 src/update-cache.mjs（可安装版本 = npm registry，GitHub 只做 notes 与
// 「发布链告警」）；装包与 PATH 核对在 src/update-install.mjs。这里只做流程与打印。
//
// 退出码（脚本可依赖）：
//   `--check`：0 = 已是最新；1 = 有可安装新版；2 = 检查失败（网络/registry 不可用）
//   `update` ：0 = 成功（含「已是最新」与 `--no-restart`）；1 = 没执行/被取消，或升级命令自身的退出码；
//              2 = 检查失败；3 = 升级后 PATH 上生效的是另一份（本机双前缀坑，显式点名）
//   `--notes`：0 = 打印成功（CHANGELOG 里没有对应段也算 0）
//   `--refresh-cache`（内部，不进帮助）：0 = 已刷新；1 = 取数失败（调用方 stdio ignore，静默）
import fs from "node:fs";
import path from "node:path";

import { compareVersions, localChangelogEntries } from "../update-check.mjs";
import { notesForVersion, parseChangelog } from "../changelog.mjs";
import { checkVersions, updateCachePath } from "../update-cache.mjs";
import {
  acquireUpdateLock,
  companionUpdateLine,
  releaseUpdateLock,
  runHotUpdate,
  updateTimeoutMs,
  installedVersionAt,
  installPrefixOf,
  linkedInstallOf,
  npmAtPrefix,
  npmEnvFor,
  npmPrefixOfEntry,
  npmVersionAt,
  pathShadowing,
  pinnedUpdateCommand,
  runUpdateCommand,
  systemctlRunner,
  whichNpm,
  whichPiHub,
} from "../update-install.mjs";
import {
  patchAutoUpdateState,
  readBootId,
  readPromptState,
  shouldRunBoot,
  writePromptState,
} from "../auto-update.mjs";
import { HEALTH_TIMEOUT_MS, restartHub, unitNameOf } from "../cli-control.mjs";
import { readToken } from "../config.mjs";
import { resolveAllowSelfUpdate, resolveResumeAfterRestart } from "../settings.mjs";
import { frozenEnabled } from "../frozen.mjs";

import {
  askLine,
  clearRestartIntent,
  liveSessionLines,
  localNotesFor,
  probeLiveSessions,
  printNotes,
  printVersionSkew,
  resolveResumeFlag,
  resolveResumeSelection,
  writeRestartIntent,
} from "./shared.mjs";
import { frontLine, frontMode } from "./install.mjs";

/** 三态判据的文本（纯函数，测试直接断言；PLAN §3.1 表）。 */
export function criteriaLines(info) {
  const local = info.local ?? "?";
  const lines = [];
  if (info.fromCacheOnError) {
    // 网络失败回退旧缓存：必须把「这不是此刻的结论」讲出来，不许静默当已最新。
    const minutes = Math.max(1, Math.round(Number(info.cacheAgeMs ?? 0) / 60000));
    lines.push(`⚠ 网络取数失败：用的是 ${minutes} 分钟前的缓存（不是此刻 registry 的结论）`);
  }
  if (!info.npm) {
    lines.push(`检查失败：拿不到 npm registry 的 latest（本地 v${local}）`);
    return lines;
  }
  if (compareVersions(info.npm, local) <= 0) lines.push(`已是最新 v${local}`);
  else lines.push(`有新版 v${local} → v${info.npm}；升级：pi-hub update`);
  if (info.publishChainBroken) {
    lines.push(`⚠ 发布链告警：GitHub 有 v${info.github}，npm 只有 v${info.npm} —— 先在主机补发 npm 版本（npm-pub publish）`);
  }
  return lines;
}

/** `--check` 的退出码（纯函数）：0 = 已最新 / 1 = 有可安装新版 / 2 = 检查失败。 */
export function checkExitCode(info) {
  if (!info?.npm) return 2;
  return compareVersions(info.npm, info.local) > 0 ? 1 : 0;
}

/** CLI 前门 canSwitch 的纯决定：probe ok:false / 非整数 / 非 0 都不能当作任务空闲。 */
export function liveProbeAllowsSwitch(probe) {
  return Boolean(probe && probe.ok === true && probe.count === 0);
}

/** `--check --json` 的结构（PLAN §3.1；字段只增不改）。 */
export function updateCheckJson(info) {
  return {
    local: info.local,
    npm: info.npm,
    github: info.github,
    notes: info.notes,
    updateCommand: info.updateCommand,
    publishChainBroken: info.publishChainBroken,
    checkedAt: new Date(info.checkedAt).toISOString(),
  };
}

export async function run(ctx) {
  if (ctx.has("--refresh-cache")) return refreshCache(ctx);
  if (ctx.has("--auto-boot")) return autoBoot(ctx);
  if (ctx.has("--notes")) return printUpdateNotes(ctx);
  if (ctx.has("--check")) return checkOnly(ctx);
  return upgrade(ctx);
}

// ---------- P1：安装前缀只确认一次（`<config>/update-prefix-ack.json`） ----------

/** ack 文件名（hats：`ctx.CONFIG_DIR` 下，与 update-cache / restart-intent 同目录）。*/
export const PREFIX_ACK_FILE = "update-prefix-ack.json";

export function prefixAckPath(configDir) {
  return path.join(configDir, PREFIX_ACK_FILE);
}

/** 读 ack：没有 / 坏 JSON / 字段不对都当「没确认过」（宁可再讲一遍，不可静默丢坑）。*/
export function readPrefixAck(configDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(prefixAckPath(configDir), "utf8"));
    if (typeof raw?.prefix !== "string" || !raw.prefix) return null;
    return { prefix: raw.prefix, npmPath: typeof raw.npmPath === "string" ? raw.npmPath : null, at: typeof raw.at === "string" ? raw.at : null };
  } catch {
    return null;
  }
}

/**
 * 写 ack（目录 0700 / 文件 0600，与 update-cache 同口径）。
 * **只在用户真的确认执行之后调**（取消 / 非交互拒绝都不写），否则下次会把坑藏起来。
 */
export function writePrefixAck(configDir, { prefix, npmPath = null, at = new Date().toISOString() } = {}) {
  if (!configDir || !prefix) return false;
  try {
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(prefixAckPath(configDir), `${JSON.stringify({ prefix, npmPath, at }, null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(prefixAckPath(configDir), 0o600);
    return true;
  } catch {
    return false; // 写不了 ack 只是「下次再讲一遍」，不阻断升级
  }
}

/**
 * 前缀提示块（纯函数，测试直接断言）：
 * - 没有 ack / ack 里的前缀与本次不同（换机器、换 node 前缀）⇒ 完整块（含双前缀告警）；
 * - ack 命中 ⇒ 只留一行；但 `pathNpmPrefix !== installNpmPrefix` 这个真坑仍要一行告警；
 * - `--verbose` / `PI_HUB_UPDATE_VERBOSE=1` ⇒ 永远完整块。
 *
 * `pathNpmVersion` / `installNpmVersion` 可传函数：`npm -v` 要 spawn，只在真要打那两行时才算。
 */
export function prefixNoticeLines({
  ack = null,
  installPrefix,
  currentVersion = "?",
  installNpmPrefix = null,
  pathNpm = null,
  pathNpmPrefix = null,
  pathNpmVersion = null,
  installNpmVersion = null,
  prefixNpm = null,
  prefixBin = null,
  commandLabel = "",
  prependsPath = false,
  verbose = false,
} = {}) {
  const ackHit = Boolean(ack && installPrefix && ack.prefix === installPrefix);
  const otherPrefix = Boolean(pathNpmPrefix && installNpmPrefix && pathNpmPrefix !== installNpmPrefix);
  if (verbose || !ackHit) {
    const ver = (value) => (typeof value === "function" ? value() : value) ?? "?";
    const lines = [];
    if (otherPrefix) {
      lines.push(`⚠ PATH 上的 npm：${pathNpm}（npm v${ver(pathNpmVersion)}，前缀 ${pathNpmPrefix}）`);
      lines.push(`  本次安装前缀：${installNpmPrefix}（npm v${ver(installNpmVersion)}，${prefixNpm ? `用 ${prefixNpm}` : "前缀内没有 npm，退回 PATH 上的 npm"}）`);
    }
    lines.push(`将执行 ${commandLabel}${prependsPath ? `（PATH 前置 ${prefixBin}：npm 的全局前缀跟跑它的 node 走）` : ""}`);
    lines.push(`安装前缀 ${installPrefix}（当前 v${currentVersion}）`);
    return { lines, ackHit, full: true };
  }
  // 已确认过：一行就够；但「PATH 上的 npm 是另一套前缀」不能因为确认过就藏起来。
  const lines = [`安装前缀 ${installPrefix}（当前 v${currentVersion}）`];
  if (otherPrefix) lines.push(`⚠ PATH 上的 npm 属于另一套前缀 ${pathNpmPrefix}（本次仍装进 ${installPrefix}；完整细节：pi-hub update --verbose）`);
  return { lines, ackHit, full: false };
}

// ---------- P3：先问「重启后是否重建」，再问「继续」 ----------

/**
 * 「重启后是否重建」的显式默认：`--resume`/`--no-resume` > `PI_HUB_RESUME_AFTER_RESTART` > settings.json。
 * 三源都没有 ⇒ `{kind:"none"}` = 要当场问一句（旧行为是只陈述规则、用户没机会回答）。
 */
export function resolveResumeDefault(ctx, env = process.env) {
  const flag = resolveResumeFlag(ctx);
  if (flag.error) return { error: flag.error };
  if (flag.value !== undefined) return { kind: "explicit", value: flag.value, source: flag.value ? "--resume" : "--no-resume" };
  const settings = resolveResumeAfterRestart({ env, configDir: ctx.CONFIG_DIR });
  if (settings.value !== null) return { kind: "explicit", value: settings.value, source: settings.source === "env" ? "PI_HUB_RESUME_AFTER_RESTART" : "settings.json" };
  return { kind: "none", value: null, source: null };
}

/** 回显当前取值一行（已有显式默认 / `--yes` 时用；那时不再提问）。*/
export function resumeEchoLine(resumeDefault) {
  if (resumeDefault?.value === true) return `  重启后将重建这些会话（来源 ${resumeDefault.source}）。`;
  if (resumeDefault?.value === false) return `  重启后不重建这些会话（来源 ${resumeDefault.source}）。`;
  return "  重启后是否重建：按 settings.json / PI_HUB_RESUME_AFTER_RESTART 开关。";
}

export const RESUME_PROMPT = "重启后是否重建这些会话？[y/N] ";
export const CONTINUE_PROMPT = "继续？[y/N] ";

/**
 * 升级确认闸门（P3 的顺序：先重建，再继续；确认语义与 `shared.confirmLiveGuard` 同口径）。
 * - `--yes`：一条都不问，取显式默认 / 规则默认（live>0 时回显一行当前取值）；
 * - 非 TTY 且没 `--yes`：一条都不问，`proceed:false` + `code:1`（调用方报错退出，行为与以前一致）；
 * - 有显式默认：不问重建，只回显来源；
 * - `--no-restart`：本次不重启 hub，重建开关不生效 ⇒ 不问重建（只回显一行）；
 * - 无显式默认且 live>0：第一个问题就是重建，答案直接决定 `writeRestartIntent` 的 `resume`。
 * @returns {Promise<{proceed:boolean, resume:boolean|null, code?:number}>}
 */
export async function confirmUpgrade({ liveCount = 0, resumeDefault = { kind: "none", value: null, source: null }, yes = false, isTTY = false, noRestart = false, ask = askLine, out = console } = {}) {
  const explicit = resumeDefault.kind === "explicit";
  if (noRestart && liveCount > 0) out.log("  --no-restart：本次不重启 hub，所以不涉及重建（开关与 --resume/--no-resume 不生效）。");
  else if (liveCount > 0 && (yes || explicit)) out.log(resumeEchoLine(resumeDefault));
  if (yes) return { proceed: true, resume: noRestart ? null : (resumeDefault.value ?? null) };
  if (!isTTY) return { proceed: false, code: 1, resume: null };
  let resume = noRestart ? null : (resumeDefault.value ?? null);
  if (liveCount > 0 && !explicit && !noRestart) {
    const answer = await ask(RESUME_PROMPT);
    resume = /^(y|yes)$/i.test(String(answer ?? "").trim());
    out.log(resume ? "  重启后会重建这些会话并投一条「继续」提示（只 open，不重发被中断的那一轮请求）。" : "  重启后不会重建这些会话。");
  }
  const answer = await ask(CONTINUE_PROMPT);
  if (!/^(y|yes)$/i.test(String(answer ?? "").trim())) {
    out.log("已取消（没有改动任何文件）");
    return { proceed: false, code: 1, resume };
  }
  return { proceed: true, resume };
}

// ---------- P4：目标版本「改了什么」在 update 时就给 ----------

/** 安装前最多打几条（用户要的是「一眼扫过」，不是 changelog 全文）。*/
export const TARGET_NOTES_MAX = 5;

/** 安装前「目标版本改了什么」（纯函数）：`info.notes` = `loadVersions` 已取到的 notes。*/
export function targetNotes(info, { maxItems = TARGET_NOTES_MAX } = {}) {
  const notes = info?.notes;
  if (!notes || !Array.isArray(notes.items) || !notes.items.length) return null;
  return { heading: `\n目标版本改了什么（v${notes.version}${notes.date ? ` — ${notes.date}` : ""}）`, notes, maxItems };
}

/** 装完用**新安装目录**的 CHANGELOG 复核：与安装前那份不同才补打（同一份就不重复刷屏）。*/
export function notesChanged(before, after) {
  if (!after?.items?.length) return false;
  if (!before?.items?.length) return true;
  if (before.version !== after.version) return true;
  return JSON.stringify(before.items) !== JSON.stringify(after.items);
}

/** 取数失败统一出口：说清「这是网络问题」并给下一步，exit 2。 */
async function loadVersions(ctx, { force = false } = {}) {
  try {
    return await checkVersions({ configDir: ctx.CONFIG_DIR, force, env: process.env });
  } catch (err) {
    console.error(`检查失败：${err?.message ?? err}`);
    console.error(`  本地版本仍可用（pi-hub -v）；缓存文件：${updateCachePath(ctx.CONFIG_DIR)}`);
    return null;
  }
}

async function checkOnly(ctx) {
  // 显式 `update --check` = 「现在就查一次」：不吃热缓存里的否定结论（R4 用户问题①）。
  const info = await loadVersions(ctx, { force: true });
  if (!info) return 2;
  if (ctx.has("--json")) {
    console.log(JSON.stringify(updateCheckJson(info), null, 2));
  } else {
    for (const line of criteriaLines(info)) console.log(line);
    // K1：磁盘已装新版但进程没重启时，这里必须能看出来。
    try {
      const { probeHealth } = await import("../cli-control.mjs");
      const health = await probeHealth({ port: Number(ctx.flag("--port", ctx.PORT)), token: readToken() });
      // 老 hub 没报 installedVersion：磁盘版本本进程自己就能读（CLI 就跑在磁盘上）。
      if (health.ok) printVersionSkew(health, { diskVersion: installedVersionAt(ctx.SELF_ENTRY) ?? ctx.HUB_VERSION });
    } catch {
      // 只读提示，探活失败不影响 --check 的退出码
    }
  }
  return checkExitCode(info);
}

/**
 * `--notes [--since <ver>]`：内容只来自本机 CHANGELOG.md（离线、零网络）。
 * 无 `--since` = 本版段 + 比本版新的段；有 `--since` = 只要比该版新的段（原 `changelog --since`）。
 */
async function printUpdateNotes(ctx) {
  const since = ctx.flag("--since", null);
  const base = since ?? ctx.HUB_VERSION;
  let printed = false;
  if (!since) {
    const current = localNotesFor(ctx.HUB_VERSION);
    if (current?.items?.length) {
      printed = printNotes(`本版 v${current.version}${current.date ? ` — ${current.date}` : ""} 改了什么`, current, { maxItems: 8, maxChars: 0 }) || printed;
    }
  }
  const newer = localChangelogEntries()
    .filter((entry) => compareVersions(entry.version, base) > 0)
    .sort((a, b) => compareVersions(b.version, a.version));
  for (const entry of newer) {
    printed = printNotes(`\n比 v${base} 新：v${entry.version}${entry.date ? ` — ${entry.date}` : ""}`, entry, { maxItems: 8, maxChars: 0 }) || printed;
  }
  if (!printed) console.log(`${path.join(installPrefixOf(ctx.SELF_ENTRY), "CHANGELOG.md")} 里没有对应版本段（--since v${base}）`);
  return 0;
}

/** 内部 `--refresh-cache`：只刷新缓存文件，不打印任何东西（供 cliUpdateNotice 的后台刷新）。 */
async function refreshCache(ctx) {
  try {
    await checkVersions({ configDir: ctx.CONFIG_DIR, force: true, env: process.env });
    return 0;
  } catch {
    return 1;
  }
}

/** 安装命令/前缀上下文（升级、开机自动更新、首次 start 提示共用同一份前缀选择）。 */
export async function resolveInstallCommand({ entry, configDir, env = process.env, targetVersion = null } = {}) {
  const runningFrom = installPrefixOf(entry);
  const installNpmPrefix = npmPrefixOfEntry(entry);
  const pathNpm = whichNpm();
  const pathNpmPrefix = pathNpm ? path.dirname(path.dirname(pathNpm)) : null;
  const prefixNpm = npmAtPrefix(installNpmPrefix);
  const { updateCommandOf } = await import("../admin.mjs");
  let command = pinnedUpdateCommand(updateCommandOf(env, configDir), targetVersion);
  let installEnv = env;
  if (command.kind === "npm" && prefixNpm) {
    command = { ...command, command: prefixNpm, label: `${prefixNpm} ${command.args.join(" ")}` };
    // 光指到前缀内的 npm 不够：它的 shebang 是 `#!/usr/bin/env node`，npm 的 globalPrefix
    // 跟着「跑它的那个 node」走。把前缀自带的 node 放到 PATH 最前，才真的装进这个前缀。
    installEnv = npmEnvFor(installNpmPrefix, env);
  }
  const commandLabel = command.kind === "custom" ? command.label : `${command.command} ${command.args.join(" ")}`;
  return { runningFrom, installNpmPrefix, pathNpm, pathNpmPrefix, prefixNpm, command, installEnv, commandLabel };
}

function printCompanionUpdate(ctx, env = process.env, out = console) {
  for (const line of companionUpdateLine(ctx.SELF_ENTRY, env)) out.log(line);
}

/** 开机自动更新专用超时：默认 60s（systemd ExecStartPre 不能被一次 npm 安装拖到 90s 超时杀服务），
 * `PI_HUB_AUTO_UPDATE_TIMEOUT_MS` 可显式覆盖；否则不超过 PI_HUB_UPDATE_TIMEOUT_MS。 */
export function autoBootTimeoutMs(env = process.env) {
  const raw = Number(env.PI_HUB_AUTO_UPDATE_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  return Math.min(updateTimeoutMs(env), 60_000);
}

/**
 * systemd ExecStartPre 入口：`pi-hub update --auto-boot`。
 * 同一 boot（/proc boot_id）只检查一次；不交互、不重启；检查/安装失败只记录状态并返回非 0
 * （unit 模板里 ExecStartPre 带 `-` 前缀，失败不会阻止旧版服务启动）。
 * 依赖可注入（测试不联网、不 spawn 真 npm）。
 */
export async function autoBoot(
  ctx,
  {
    env = process.env,
    out = console,
    now = () => Date.now(),
    bootId,
    readBootIdImpl = readBootId,
    checkVersionsImpl = checkVersions,
    runUpdateCommandImpl = runUpdateCommand,
  } = {},
) {
  const configDir = ctx.CONFIG_DIR;
  if (!frozenEnabled("hotupdate", env)) {
    out.log("自动更新（开机）：热更新已被主机显式禁用，跳过");
    return 0;
  }
  if (env.PI_HUB_NO_UPDATE_CHECK === "1") return 0;
  const resolvedBootId = bootId !== undefined ? bootId : readBootIdImpl();
  const gate = shouldRunBoot({ configDir, env, bootId: resolvedBootId });
  if (!gate.run) {
    if (gate.reason === "disabled") out.log("自动更新（开机）：已关闭（autoUpdate.boot=false）");
    return 0;
  }
  const at = new Date(now()).toISOString();
  const bootFields = { lastBootId: resolvedBootId ?? null, lastBootAt: at };
  const allow = resolveAllowSelfUpdate({ env, configDir });
  if (!allow.value) {
    patchAutoUpdateState(configDir, { ...bootFields, lastBootStatus: "disabled" });
    out.log("自动更新（开机）：allowSelfUpdate=false，跳过");
    return 0;
  }
  let info;
  try {
    info = await checkVersionsImpl({ configDir, env, now, force: true });
  } catch (err) {
    const error = String(err?.message ?? err).slice(0, 200);
    patchAutoUpdateState(configDir, { ...bootFields, lastBootStatus: "check_failed", error });
    out.error(`自动更新（开机）：检查失败（${error}），继续启动当前版本`);
    return 1;
  }
  if (!info?.npm || compareVersions(info.npm, info.local) <= 0) {
    patchAutoUpdateState(configDir, {
      ...bootFields,
      lastBootStatus: "up_to_date",
      local: info?.local ?? null,
      npm: info?.npm ?? null,
      error: null,
    });
    out.log(`自动更新（开机）：已是最新 v${info?.local ?? "?"}`);
    return 0;
  }
  out.log(`自动更新（开机）：有新版 v${info.local} → v${info.npm}，开始安装…`);
  let plan;
  try {
    plan = await resolveInstallCommand({ entry: ctx.SELF_ENTRY, configDir, env, targetVersion: info.npm });
  } catch (err) {
    const error = String(err?.message ?? err).slice(0, 200);
    patchAutoUpdateState(configDir, { ...bootFields, lastBootStatus: "failed", error });
    out.error(`自动更新（开机）：准备安装命令失败（${error}）`);
    return 1;
  }
  const timeoutMs = autoBootTimeoutMs(env);
  out.log(`自动更新（开机）：执行 ${plan.commandLabel}（硬超时 ${Math.round(timeoutMs / 1000)}s）`);
  const bootLock = acquireUpdateLock(configDir, { owner: "auto-boot", env });
  if (!bootLock.ok) {
    out.log("自动更新（开机）：另一个更新/安装正在进行中，跳过");
    return 0;
  }
  let result;
  try {
    result = await runUpdateCommandImpl({ env: plan.installEnv, command: plan.command, timeoutMs });
  } finally {
    releaseUpdateLock(bootLock.handle);
  }
  if (!result.ok) {
    const error = result.timedOut ? `timeout after ${timeoutMs} ms` : result.error ?? `exit ${result.exitCode ?? "?"}`;
    patchAutoUpdateState(configDir, {
      ...bootFields,
      lastBootStatus: "failed",
      local: info.local,
      npm: info.npm,
      error: String(error).slice(0, 200),
    });
    out.error(`自动更新（开机）：安装失败（${error}），继续启动当前版本`);
    return Number.isInteger(result.exitCode) && result.exitCode !== 0 ? result.exitCode : 1;
  }
  const installed = installedVersionAt(ctx.SELF_ENTRY);
  if (installed && compareVersions(installed, info.npm) < 0) {
    patchAutoUpdateState(configDir, {
      ...bootFields,
      lastBootStatus: "version_mismatch",
      local: info.local,
      npm: info.npm,
      installed,
      error: `installed ${installed} < npm ${info.npm}`,
    });
    out.error(`自动更新（开机）：命令成功但安装前缀仍是 v${installed}（npm 最新 v${info.npm}）`);
    return 3;
  }
  writePrefixAck(configDir, { prefix: plan.runningFrom, npmPath: plan.pathNpm, at });
  patchAutoUpdateState(configDir, {
    ...bootFields,
    lastBootStatus: "updated",
    lastBootLocal: info.local,
    lastBootNpm: info.npm,
    lastBootInstalled: installed ?? null,
    error: null,
  });
  out.log(`自动更新（开机）：已更新 v${info.local} → v${installed ?? info.npm}，随后启动新版`);
  printCompanionUpdate(ctx, env, out);
  return 0;
}

/**
 * `pi-hub start` 的首次交互提醒：有可安装新版且用户还没拒绝过这个版本时问一句；
 * 答 y 直接装进磁盘（不重启，因为 hub 还没起），随后 start 自然拉起新版。
 * 非 TTY / 临时实例（--port/--host）/ 检查失败都不打扰，绝不阻塞启动。
 */
export async function offerUpdateBeforeStart(
  ctx,
  {
    env = process.env,
    out = console,
    isTTY = process.stdin?.isTTY === true,
    ask = askLine,
    now = () => Date.now(),
    checkVersionsImpl = checkVersions,
    runUpdateCommandImpl = runUpdateCommand,
  } = {},
) {
  if (!isTTY || env.PI_HUB_NO_UPDATE_CHECK === "1") return { action: "skipped", reason: "non_tty" };
  if (ctx.has("--port") || ctx.has("--host") || ctx.has("--no-update-prompt")) return { action: "skipped", reason: "non_interactive_start" };
  const configDir = ctx.CONFIG_DIR;
  let info;
  try {
    info = await checkVersionsImpl({ configDir, env, now, force: false });
  } catch {
    return { action: "skipped", reason: "check_failed" };
  }
  if (!info?.npm || compareVersions(info.npm, info.local) <= 0) return { action: "up_to_date", local: info?.local ?? null };
  if (readPromptState(configDir).declinedVersion === info.npm) return { action: "skipped", reason: "already_declined", npm: info.npm };
  out.log(`有新版 v${info.local} → v${info.npm}；升级：pi-hub update`);
  const answer = await ask(`现在更新到 v${info.npm} 再启动？[y/N] `);
  if (!/^(y|yes)$/i.test(String(answer ?? "").trim())) {
    writePromptState(configDir, { declinedVersion: info.npm, declinedAt: new Date(now()).toISOString() });
    out.log(`已跳过，继续启动 v${info.local}（不再提醒 v${info.npm}；手动升级：pi-hub update）`);
    return { action: "declined", local: info.local, npm: info.npm };
  }
  if (!resolveAllowSelfUpdate({ env, configDir }).value) {
    out.log("自动更新已被关闭（settings.allowSelfUpdate=false），继续启动当前版本");
    return { action: "skipped", reason: "self_update_disabled" };
  }
  let plan;
  try {
    plan = await resolveInstallCommand({ entry: ctx.SELF_ENTRY, configDir, env, targetVersion: info.npm });
  } catch (err) {
    out.error(`准备升级命令失败：${err?.message ?? err}`);
    return { action: "failed", error: String(err?.message ?? err) };
  }
  out.log(`执行中：${plan.commandLabel}（输出实时显示，完成后继续启动）`);
  const startLock = acquireUpdateLock(configDir, { owner: "start-prompt", env });
  if (!startLock.ok) {
    out.log("另一个更新/安装正在进行中，跳过启动前更新，继续启动当前版本");
    return { action: "skipped", reason: "update_busy" };
  }
  let result;
  try {
    result = await runUpdateCommandImpl({ env: plan.installEnv, command: plan.command, timeoutMs: updateTimeoutMs(plan.installEnv) });
  } finally {
    releaseUpdateLock(startLock.handle);
  }
  if (!result.ok) {
    const tail = String(result.outputTail ?? "").trim();
    out.error(`更新失败（${result.timedOut ? "超时" : result.error ?? `exit ${result.exitCode ?? "?"}`}），继续启动当前版本`);
    if (tail) for (const line of tail.split("\n").slice(-5)) out.error(`  ${line}`);
    return { action: "failed", error: String(result.error ?? "update failed") };
  }
  const installed = installedVersionAt(ctx.SELF_ENTRY);
  writePrefixAck(configDir, { prefix: plan.runningFrom, npmPath: plan.pathNpm, at: new Date(now()).toISOString() });
  writePromptState(configDir, { acceptedVersion: info.npm, acceptedAt: new Date(now()).toISOString(), declinedVersion: null });
  out.log(`已更新到磁盘 v${installed ?? info.npm}；接下来启动的就是新版`);
  printCompanionUpdate(ctx, env, out);
  return { action: "updated", local: info.local, npm: info.npm, installed };
}

/** `pi-hub update`：查版本 → 确认 → 装 → 核对 PATH → 重启。 */
async function upgrade(ctx) {
  // 显式 `pi-hub update` 同样强制取数；`--force` 只额外表示「同版本也重装」。
  const info = await loadVersions(ctx, { force: true });
  if (!info) return 2;

  for (const line of criteriaLines(info)) console.log(line);
  const installable = Boolean(info.npm && compareVersions(info.npm, info.local) > 0);
  if (!installable && !ctx.has("--force")) {
    console.log("没有可安装的新版（要强制重装同一版本：pi-hub update --force）");
    return 0;
  }

  // P4：确认之前先把「目标版本改了什么」给出来（用户 2026-12-14 报：changelog 提示只在
  // 重启后才出现，`--no-restart`/前门模式路径完全看不到）。来源 = `loadVersions` 的 `info.notes`。
  const plannedNotes = targetNotes(info);
  if (plannedNotes) printNotes(plannedNotes.heading, plannedNotes.notes, { maxItems: plannedNotes.maxItems, maxChars: 0 });

  // 本机双前缀坑：先讲清「我更新的是哪个前缀」（PLAN §1 第二条 P0 后果）。
  // P1：只在首次 / 换前缀时讲全，之后一行；`--verbose`（或 PI_HUB_UPDATE_VERBOSE=1）随时看全量。
  const { runningFrom, installNpmPrefix, pathNpm, pathNpmPrefix, prefixNpm, command, installEnv, commandLabel } = await resolveInstallCommand({
    entry: ctx.SELF_ENTRY,
    configDir: ctx.CONFIG_DIR,
    env: process.env,
    targetVersion: info.npm ?? null,
  });
  const notice = prefixNoticeLines({
    ack: readPrefixAck(ctx.CONFIG_DIR),
    installPrefix: runningFrom,
    currentVersion: installedVersionAt(ctx.SELF_ENTRY) ?? "?",
    installNpmPrefix,
    pathNpm,
    pathNpmPrefix,
    // `npm -v` 要 spawn：只在真要打双前缀那两行时才算（ack 命中时一行都不算）。
    pathNpmVersion: () => (pathNpmPrefix ? npmVersionAt(pathNpmPrefix) : null),
    installNpmVersion: () => (installNpmPrefix ? npmVersionAt(installNpmPrefix) : null),
    prefixNpm,
    prefixBin: installNpmPrefix ? path.join(installNpmPrefix, "bin") : null,
    commandLabel,
    prependsPath: installEnv !== process.env,
    verbose: ctx.has("--verbose") || process.env.PI_HUB_UPDATE_VERBOSE === "1",
  });
  for (const line of notice.lines) console.log(line);

  // K2：升级会重启 hub，先把「会打断谁」摆出来（名字 + pid；rows 空时留一行兜底，不静默留白）。
  const resumeDefault = resolveResumeDefault(ctx);
  if (resumeDefault.error) {
    console.error(resumeDefault.error);
    return 1;
  }
  let live = { count: 0, rows: [], reason: null };
  try {
    live = await probeLiveSessions({ port: Number(ctx.flag("--port", ctx.PORT)), token: readToken() });
    if (live.count > 0 && !ctx.has("--no-restart")) {
      console.log(`升级后会重启 hub，打断 ${live.count} 个活跃会话：`);
      for (const line of liveSessionLines(live.rows, { count: live.count, reason: live.reason })) console.log(line);
    }
  } catch {
    // 探活失败不当成错误：升级本身不需要 hub 在线
  }
  // 重启控制台的 CLI 选择（--resume-sessions / --skip-sessions / --resume-prompt）。
  const selection = resolveResumeSelection(ctx.argv ?? [], live.rows);
  if (selection.error) {
    console.error(selection.error);
    return 1;
  }

  const yes = ctx.has("--yes");
  const isTTY = process.stdin?.isTTY === true;
  if (!live.count && !ctx.has("--no-restart")) console.log("升级成功后默认重启 hub（只装包请用 --no-restart）。");
  // P3：第一个问题（无显式默认且 live>0）是「重启后是否重建」，第二个才是「继续」。
  // `--no-restart` 不重启 hub ⇒ 重建开关不生效，**不再问**（只回显一行）。
  const gate = await confirmUpgrade({ liveCount: live.count, resumeDefault, yes, isTTY, noRestart: ctx.has("--no-restart"), ask: askLine });
  if (!gate.proceed) {
    if (!yes && !isTTY) {
      // 非交互环境**绝不静默改机器**（CI/脚本里少一个 --yes 就该什么都不发生）。
      console.error("非交互环境：没有 --yes，所以没有执行。加 --yes 再跑，或手动执行：");
      console.error(`  ${commandLabel}`);
    }
    return gate.code ?? 1;
  }
  // 用户真的确认执行了 ⇒ 记下「这个前缀已经讲过」（取消 / 非交互拒绝都不写）。
  if (!notice.ackHit) writePrefixAck(ctx.CONFIG_DIR, { prefix: runningFrom, npmPath: pathNpm });

  const timeoutMs = updateTimeoutMs(installEnv);
  const timeoutLabel = timeoutMs >= 60000 ? `${Math.round((timeoutMs / 60000) * 10) / 10} 分钟` : `${Math.max(1, Math.round(timeoutMs / 1000))} 秒`;
  // 主机显式禁用热更新：前门模式默认要切色，禁用时不安装；--no-restart 仅装磁盘仍保留。
  const frontPrecheck = await frontMode({ env: process.env });
  if (frontPrecheck.on && !ctx.has("--no-restart") && !frozenEnabled("hotupdate", process.env)) {
    console.error("热更新已被主机显式禁用（PI_HUB_ENABLE_FROZEN_HOTUPDATE=0/false/off）；本次未安装、未重启。--no-restart 仅装磁盘不受影响。");
    return 1;
  }
  const updateLock = acquireUpdateLock(ctx.CONFIG_DIR, { owner: "cli", env: process.env });
  if (!updateLock.ok) {
    const holder = updateLock.holder ? `（${updateLock.holder.owner ?? "?"} pid ${updateLock.holder.pid ?? "?"}）` : "";
    console.error(`另一个更新/安装正在进行中${holder}；本次未执行。`);
    return 1;
  }
  let lockReleased = false;
  const releaseCliLock = () => {
    if (lockReleased) return;
    lockReleased = true;
    releaseUpdateLock(updateLock.handle);
  };
  const exitUpgrade = (code) => {
    releaseCliLock();
    return code;
  };
  console.log(`执行中（硬超时 ${timeoutLabel}）：${commandLabel} —— 输出实时显示；卡住会在超时后自动终止`);
  const startedAt = Date.now();
  const heartbeatMs = Math.max(1000, Number(process.env.PI_HUB_UPDATE_HEARTBEAT_MS) || 10_000);
  const heartbeat = setInterval(() => {
    console.error(`… 仍在执行（已 ${Math.round((Date.now() - startedAt) / 1000)}s）：${commandLabel}`);
  }, heartbeatMs);
  heartbeat.unref?.();
  let result;
  try {
    result = await runUpdateCommand({ env: installEnv, command, timeoutMs });
  } finally {
    clearInterval(heartbeat);
  }
  const elapsedSec = Math.round((result.durationMs ?? Date.now() - startedAt) / 1000);
  if (!result.ok) {
    if (result.interrupted) {
      const code = result.interrupted === "SIGINT" ? 130 : 143;
      console.error(
        `升级被中断（${result.interrupted}，已等 ${elapsedSec}s）：已向升级进程组转发 SIGTERM${result.signal === "SIGKILL" ? "→SIGKILL" : ""}`,
      );
      console.error(`  命令：${commandLabel}`);
      const tail = String(result.outputTail ?? "").trim();
      if (tail) {
        console.error(`  尾日志（最后 ${tail.length} 字符）：`);
        for (const line of tail.split("\n").slice(-12)) console.error(`    ${line}`);
      }
      return exitUpgrade(code);
    }
    if (result.timedOut) {
      console.error(`升级超时（${timeoutLabel}，已等 ${elapsedSec}s）：命令已终止（SIGTERM→SIGKILL 进程组）`);
      console.error(`  命令：${commandLabel}`);
    } else {
      console.error(`升级命令失败（${elapsedSec}s）：${result.error ?? `exit ${result.exitCode ?? "?"}`}`);
      console.error(`  命令：${commandLabel}`);
    }
    const tail = String(result.outputTail ?? "").trim();
    if (tail) {
      console.error(`  尾日志（最后 ${tail.length} 字符）：`);
      for (const line of tail.split("\n").slice(-12)) console.error(`    ${line}`);
    } else {
      console.error("  尾日志：（命令没有任何输出）");
    }
    if (result.timedOut) console.error("  排查：常见是 SSH/host-key/密码提示或网络挂起；已强制非交互 env，可用 PI_HUB_UPDATE_TIMEOUT_MS 调大超时");
    // 失败原样退出命令自己的退出码（拿不到就 1）。
    return exitUpgrade(Number.isInteger(result.exitCode) && result.exitCode !== 0 ? result.exitCode : 1);
  }
  console.log(`升级命令完成（${elapsedSec}s）`);

  // 事后核对：这份安装前缀里现在是什么版本？PATH 上生效的又是哪一份？
  const shadow = pathShadowing({ entry: ctx.SELF_ENTRY, commandPath: whichPiHub() });
  console.log(`已安装 ${shadow.runningFrom} v${shadow.entryVersion ?? "?"}（npm 上可安装的最新：v${info.npm ?? "?"}）`);
  printCompanionUpdate(ctx, process.env, console);
  if (shadow.entryVersion && info.npm && compareVersions(shadow.entryVersion, info.npm) < 0) {
    // npm 报成功但前缀里还是旧版：要么发布链断了（registry 上能装的就比本地旧），
    // 要么装进了另一套 node 前缀（npm 的 globalPrefix 跟跑它的那个 node 走）。
    console.error(`⚠ 更新命令成功，但 ${shadow.runningFrom} 里仍是 v${shadow.entryVersion}：npm registry 上能装的最新是 v${info.npm}。`);
    console.error(`  先确认装到哪去了：${path.join(installNpmPrefix ?? "<前缀>", "bin", "node")} -e 'console.log(process.execPath)' 与 PATH 上的 node 是同一份吗（不是就会装到另一套前缀）。`);
    return exitUpgrade(3);
  }
  if (!shadow.same) {
    console.error(
      shadow.commandPath
        ? `⚠ PATH 上生效的是 ${shadow.commandPath}（v${shadow.effectiveVersion ?? "?"}）；刚更新的是另一份 ${shadow.runningFrom}。`
        : `⚠ PATH 上没有 pi-hub；刚更新的是 ${shadow.runningFrom}（v${shadow.entryVersion ?? "?"}）。`,
    );
    console.error("  日常要跑到新版：把那个前缀放进 PATH，或用绝对路径运行（pi-hub -v 会打出安装位置）。");
    // PATH 生效的是 git 检出 / npm link 时，`npm i -g` 永远替换不到它，给可执行的换法。
    const linked = linkedInstallOf(shadow.commandPath);
    if (linked.linked) {
      console.error(`⚠ PATH 上生效的这份是开发检出（${linked.reason}）：npm i -g 不会替换它。`);
      console.error("  要用 npm 版：npm rm -g pi-hub-server && npm i -g pi-hub-server@latest");
    }
    return exitUpgrade(3);
  }

  // P4 复核：新安装目录里的 CHANGELOG 才是「这一版到底改了什么」的真源（进程内那份是升级前的）；
  // 与安装前那 5 条一致就不重复刷屏；`--no-restart` / 前门路径也走到这里。
  {
    const installed = installedNotes(installPrefixOf(ctx.SELF_ENTRY), shadow.entryVersion ?? info.npm);
    if (notesChanged(plannedNotes?.notes ?? null, installed)) {
      printNotes(`\n新安装目录里的这一版（v${installed.version}${installed.date ? ` — ${installed.date}` : ""}）`, installed, { maxItems: TARGET_NOTES_MAX });
    }
  }

  if (ctx.has("--no-restart")) {
    console.log("（--no-restart：新版本已装到磁盘，运行中的进程仍是旧版；下次重启生效）");
    console.log(`  已装 systemd 用户单元：systemctl --user restart ${unitNameOf()}；后台实例：pi-hub restart`);
    return exitUpgrade(0);
  }
  // 前门（blue/green）模式：重启单实例 hub 等于什么都没发生（它可能都不存在），
  // 真正让新版生效的是「起空闲色 → 断言版本 → 翻 ACTIVE → 排空 → 停旧色」= scripts/hotupdate/switch.sh。
  const front = await frontMode({ env: process.env });
  if (front.on) {
    console.log(frontLine(front));
    console.log("前门模式：不重启 hub；执行热切换（候选验证 → 翻 ACTIVE → 排空/保留旧色）…");
    const installed = installedVersionAt(ctx.SELF_ENTRY) ?? info.npm;
    const hot = await runHotUpdate({
      updateId: null,
      targetVersion: installed,
      configDir: ctx.CONFIG_DIR,
      entry: ctx.SELF_ENTRY,
      skipInstall: true,
      heldLock: { handle: updateLock.handle },
      serviceMode: frontPrecheck.enabled ? "systemd" : "process",
      systemctlImpl: systemctlRunner,
      canSwitch: async () => {
        try {
          const liveNow = await probeLiveSessions({ port: Number(ctx.flag("--port", ctx.PORT)), token: readToken() });
          if (!liveProbeAllowsSwitch(liveNow)) return { ok: false, reasonCode: "busy" };
          return { ok: true, generation: 0 };
        } catch {
          return { ok: false, reasonCode: "busy" };
        }
      },
      onPhase: (phase) => console.log(`  · phase=${phase}`),
    }).catch(() => ({ ok: false, errorCode: "switch_failed", terminal: true }));
    if (hot.ok) {
      console.log(`热切换完成：运行 v${hot.versions?.running ?? installed}${hot.drain?.deferred ? "（旧色保留继续服务在途任务）" : ""}`);
      return exitUpgrade(0);
    }
    if (hot.errorCode === "busy" || hot.terminal === false) {
      console.log("存在活跃任务/切换忙或缺少安全写栅栏（busy）：旧服务保持运行（未报切换成功），稍后重试或由客户端按 updateId 继续查单。");
      return exitUpgrade(1);
    }
    console.error(`热切换失败（${hot.errorCode ?? "unknown"}）：旧服务/上一可用版本已保留。`);
    return exitUpgrade(1);
  }
  try {
    return exitUpgrade(await restartAfterUpgrade(ctx, shadow.entryVersion ?? info.npm, { resume: gate.resume, selection }));
  } catch (err) {
    releaseCliLock();
    throw err;
  }
}

/** 升级后重启（走 src/cli-control.mjs 的 restartHub，**不调用 `pi-hub restart` CLI**）。 */
async function restartAfterUpgrade(ctx, newVersion, { resume = null, selection = null } = {}) {
  const port = Number(ctx.flag("--port", ctx.PORT));
  const host = ctx.flag("--host", ctx.HOST);
  const forceDetach = ctx.has("--port") || ctx.has("--host");
  const unit = unitNameOf();
  // systemctl 接受通配符；升级只允许重启一个明确的用户单元。
  if (!forceDetach && process.env.PI_HUB_NO_SYSTEMD !== "1" && !/^[A-Za-z0-9_][A-Za-z0-9_.@:-]*$/.test(unit)) {
    console.error("未重启：PI_HUB_UNIT_NAME 必须是单个 systemd 单元名");
    return 1;
  }
  console.log(`重启 hub 让新版本生效…（端口 ${port}，健康等待上限 ${Math.round(HEALTH_TIMEOUT_MS / 1000)}s）`);
  // K3：与 `pi-hub restart` 写同一份意图，新进程才知道这是「重启」而不是普通停止。
  // `resume` = 确认闸门的答案（P3 先问的那一条）：答 y/n 就是 true/false；没问过（显式默认全无）
  // 则是它取到的默认值 / null（null = 新进程按 settings.json / env 开关走）。
  // selection = 重启控制台的选择白名单（null = 全部可重建）。
  writeRestartIntent(ctx.CONFIG_DIR, {
    source: "cli",
    resume,
    resumeSessions: selection?.resumeSessions ?? null,
    resumePrompts: selection?.resumePrompts ?? null,
  });
  const startedAt = Date.now();
  const heartbeat = setInterval(() => {
    console.error(`… 仍在重启（已 ${Math.round((Date.now() - startedAt) / 1000)}s）`);
  }, 5000);
  heartbeat.unref?.();
  let res;
  try {
    res = await restartHub({
      entry: ctx.SELF_ENTRY,
      port,
      host,
      configDir: ctx.CONFIG_DIR,
      token: readToken(),
      unit,
      forceDetach,
      afterUpgrade: true,
      log: (line) => console.log(line),
    });
  } finally {
    clearInterval(heartbeat);
    if (!res?.ok) clearRestartIntent(ctx.CONFIG_DIR);
  }
  for (const step of res.steps ?? []) {
    const ms = Math.round((step.ms ?? 0) / 100) / 10;
    console.log(`  · ${step.name}: ${step.ok ? "ok" : "FAIL"}（${ms}s）${step.detail ? ` — ${step.detail}` : ""}`);
  }
  if (!res.ok) {
    const totalMs = Math.round((res.totalMs ?? Date.now() - startedAt) / 100) / 10;
    console.error(`重启失败（${res.mode}，耗时 ${totalMs}s）${res.health?.timedOut ? `：等 /v1/health 超过 ${Math.round(HEALTH_TIMEOUT_MS / 1000)}s` : ""}`);
    if (res.mode === "systemd") {
      console.error(`看 journalctl --user -u ${unit} -n 40 --no-pager；手动重试 systemctl --user restart ${unit}`);
    } else {
      console.error(`请检查 pi-hub status；手动重试 pi-hub restart${forceDetach ? ` --port ${port}` : ""}`);
    }
    return 1;
  }
  if (newVersion && res.health.version !== newVersion) {
    clearRestartIntent(ctx.CONFIG_DIR);
    console.error(`已安装 v${newVersion}，但 /v1/health 报告 v${res.health.version ?? "?"}；请检查运行实例的安装路径和端口。`);
    return 1;
  }
  console.log(`✓ 已重启：v${res.health.version ?? "?"}，${res.health.liveSessions ?? "?"} live（${Math.round((res.totalMs ?? Date.now() - startedAt) / 100) / 10}s）`);
  return 0;
}

function installedNotes(prefix, version) {
  try {
    return notesForVersion(parseChangelog(fs.readFileSync(path.join(prefix, "CHANGELOG.md"), "utf8")), version);
  } catch {
    return null;
  }
}
