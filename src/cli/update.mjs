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
import readline from "node:readline/promises";

import { compareVersions, localChangelogEntries } from "../update-check.mjs";
import { notesForVersion, parseChangelog } from "../changelog.mjs";
import { checkVersions, updateCachePath } from "../update-cache.mjs";
import {
  UPDATE_INSTALL_TIMEOUT_MS,
  installedVersionAt,
  installPrefixOf,
  linkedInstallOf,
  npmAtPrefix,
  npmEnvFor,
  npmPrefixOfEntry,
  npmVersionAt,
  pathShadowing,
  runUpdateCommand,
  whichNpm,
  whichPiHub,
} from "../update-install.mjs";
import { restartHub } from "../cli-control.mjs";
import { readToken } from "../config.mjs";

import {
  clearRestartIntent,
  liveSessionLines,
  localNotesFor,
  probeLiveSessions,
  printNotes,
  printVersionSkew,
  resolveResumeFlag,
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
  if (ctx.has("--notes")) return printUpdateNotes(ctx);
  if (ctx.has("--check")) return checkOnly(ctx);
  return upgrade(ctx);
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

  // 本机双前缀坑：先讲清「我更新的是哪个前缀」（PLAN §1 第二条 P0 后果）。
  const runningFrom = installPrefixOf(ctx.SELF_ENTRY);
  const installNpmPrefix = npmPrefixOfEntry(ctx.SELF_ENTRY);
  const pathNpm = whichNpm();
  const pathNpmPrefix = pathNpm ? path.dirname(path.dirname(pathNpm)) : null;
  const prefixNpm = npmAtPrefix(installNpmPrefix);
  if (pathNpmPrefix && installNpmPrefix && pathNpmPrefix !== installNpmPrefix) {
    // 多前缀（F5）：PATH 的 npm 与本次安装前缀不是同一套，说说清楚，并优先用前缀内的 npm。
    console.log(`⚠ PATH 上的 npm：${pathNpm}（npm v${npmVersionAt(pathNpmPrefix) ?? "?"}，前缀 ${pathNpmPrefix}）`);
    console.log(`  本次安装前缀：${installNpmPrefix}（npm v${npmVersionAt(installNpmPrefix) ?? "?"}，${prefixNpm ? `用 ${prefixNpm}` : "前缀内没有 npm，退回 PATH 上的 npm"}）`);
  }
  const { updateCommandOf } = await import("../admin.mjs");
  let command = updateCommandOf(process.env);
  let installEnv = process.env;
  if (command.kind === "npm" && prefixNpm) {
    command = { ...command, command: prefixNpm };
    // 光指到前缀内的 npm 不够：它的 shebang 是 `#!/usr/bin/env node`，npm 的 globalPrefix
    // 跟着「跑它的那个 node」走。把前缀自带的 node 放到 PATH 最前，才真的装进这个前缀。
    installEnv = npmEnvFor(installNpmPrefix, process.env);
  }
  const commandLabel = command.kind === "custom" ? command.label : `${command.command} ${command.args.join(" ")}`;
  console.log(`将执行 ${commandLabel}${installEnv !== process.env ? `（PATH 前置 ${path.join(installNpmPrefix, "bin")}：npm 的全局前缀跟跑它的 node 走）` : ""}`);
  console.log(`安装前缀 ${runningFrom}（当前 v${installedVersionAt(ctx.SELF_ENTRY) ?? "?"}）`);

  // K2：升级会重启 hub，先把「会打断谁」摆出来（确认框在同一屏里，不用再翻日志）。
  const resume = resolveResumeFlag(ctx);
  if (resume.error) {
    console.error(resume.error);
    return 1;
  }
  try {
    const live = await probeLiveSessions({ port: Number(ctx.flag("--port", ctx.PORT)), token: readToken() });
    if (live.count > 0) {
      console.log(`升级后会重启 hub，打断 ${live.count} 个活跃会话：`);
      for (const line of liveSessionLines(live.rows)) console.log(line);
      console.log(
        resume.value === true
          ? "  重启后会重建这些会话（--resume；只 open，不重发消息）。"
          : resume.value === false
            ? "  重启后不会重建这些会话（--no-resume）。"
            : "  重启后是否重建：按 settings.json / PI_HUB_RESUME_AFTER_RESTART 开关。",
      );
    }
  } catch {
    // 探活失败不当成错误：升级本身不需要 hub 在线
  }

  const yes = ctx.has("--yes");
  if (!yes) {
    // 非交互环境**绝不静默改机器**（CI/脚本里少一个 --yes 就该什么都不发生）。
    if (process.stdin?.isTTY !== true) {
      console.error("非交互环境：没有 --yes，所以没有执行。加 --yes 再跑，或手动执行上面那条命令。");
      return 1;
    }
    const answer = await askLine("继续？[y/N] ");
    if (!/^(y|yes)$/i.test(answer.trim())) {
      console.log("已取消（没有改动任何文件）");
      return 1;
    }
  }

  console.log(`执行中（硬超时 ${Math.round(UPDATE_INSTALL_TIMEOUT_MS / 60000)} 分钟）…`);
  const result = await runUpdateCommand({ env: installEnv, command });
  if (!result.ok) {
    if (result.timedOut) console.error(`升级超时（${Math.round(UPDATE_INSTALL_TIMEOUT_MS / 60000)} 分钟），已杀死命令`);
    else console.error(`升级命令失败：${result.error ?? `exit ${result.exitCode ?? "?"}`}`);
    // 失败原样退出命令自己的退出码（拿不到就 1）。
    return Number.isInteger(result.exitCode) && result.exitCode !== 0 ? result.exitCode : 1;
  }

  // 事后核对：这份安装前缀里现在是什么版本？PATH 上生效的又是哪一份？
  const shadow = pathShadowing({ entry: ctx.SELF_ENTRY, commandPath: whichPiHub() });
  console.log(`已安装 ${shadow.runningFrom} v${shadow.entryVersion ?? "?"}（npm 上可安装的最新：v${info.npm ?? "?"}）`);
  if (shadow.entryVersion && info.npm && compareVersions(shadow.entryVersion, info.npm) < 0) {
    // npm 报成功但前缀里还是旧版：要么发布链断了（registry 上能装的就比本地旧），
    // 要么装进了另一套 node 前缀（npm 的 globalPrefix 跟跑它的那个 node 走）。
    console.error(`⚠ 更新命令成功，但 ${shadow.runningFrom} 里仍是 v${shadow.entryVersion}：npm registry 上能装的最新是 v${info.npm}。`);
    console.error(`  先确认装到哪去了：${path.join(installNpmPrefix ?? "<前缀>", "bin", "node")} -e 'console.log(process.execPath)' 与 PATH 上的 node 是同一份吗（不是就会装到另一套前缀）。`);
    return 3;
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
    return 3;
  }

  if (ctx.has("--no-restart")) {
    console.log(`（--no-restart：新版本已装到磁盘，运行中的进程仍是旧版；下次 pi-hub restart 生效）`);
    console.log("  现在重启：pi-hub restart（会先提示会打断哪些活跃会话）");
    return 0;
  }
  // 前门（blue/green）模式：重启单实例 hub 等于什么都没发生（它可能都不存在），
  // 真正让新版生效的是「起空闲色 → 断言版本 → 翻 ACTIVE → 排空 → 停旧色」= scripts/hotupdate/switch.sh。
  const front = await frontMode({ env: process.env });
  if (front.on) {
    console.log(frontLine(front));
    console.log("前门模式：不重启 hub（在途流不该被一次 restart 断掉）。让新版本生效：");
    console.log("  scripts/hotupdate/switch.sh --dry-run    # 先看会执行什么（零动作）");
    console.log("  scripts/hotupdate/switch.sh              # 起空闲色 → /v1/health 断言版本 → 翻 ACTIVE → 排空 → 停旧色");
    console.log("  scripts/hotupdate/switch.sh --status     # 现在哪个色、版本、在途连接数");
    return 0;
  }
  return restartAfterUpgrade(ctx, shadow.entryVersion ?? info.npm);
}

/** 升级后重启（走 src/cli-control.mjs 的 restartHub，**不调用 `pi-hub restart` CLI**）。 */
async function restartAfterUpgrade(ctx, newVersion) {
  const port = Number(ctx.flag("--port", ctx.PORT));
  const host = ctx.flag("--host", ctx.HOST);
  console.log("重启 hub 让新版本生效…");
  // K3：与 `pi-hub restart` 写同一份意图，新进程才知道这是「重启」而不是普通停止。
  const resume = resolveResumeFlag(ctx);
  writeRestartIntent(ctx.CONFIG_DIR, { source: "cli", resume: resume.value ?? null });
  const res = await restartHub({ entry: ctx.SELF_ENTRY, port, host, configDir: ctx.CONFIG_DIR, token: readToken() });
  if (!res.ok) {
    clearRestartIntent(ctx.CONFIG_DIR);
    console.error(`重启失败（${res.mode}）：看 journalctl --user -u pi-hub -n 40 --no-pager；手动重试 pi-hub restart`);
    return 1;
  }
  console.log(`✓ 已重启：v${res.health.version ?? newVersion}，${res.health.liveSessions ?? "?"} live`);
  // 「新版改了什么」读**升级后**安装目录里的 CHANGELOG（进程内缓存那份还是升级前的）。
  const notes = installedNotes(installPrefixOf(ctx.SELF_ENTRY), res.health.version ?? newVersion);
  if (notes?.items?.length) {
    printNotes(`\n新版本更新（v${notes.version}${notes.date ? ` — ${notes.date}` : ""}）`, notes, { maxItems: 3 });
    console.log("  完整清单：pi-hub update --notes");
  }
  return 0;
}

function installedNotes(prefix, version) {
  try {
    return notesForVersion(parseChangelog(fs.readFileSync(path.join(prefix, "CHANGELOG.md"), "utf8")), version);
  } catch {
    return null;
  }
}

async function askLine(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}
