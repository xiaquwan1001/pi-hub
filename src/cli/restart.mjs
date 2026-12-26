// src/cli/restart.mjs —— `pi-hub restart`：停 → 起 → 等 health，逐步报耗时。
//
// ops-stability-r1（K2/K3）：
//   · live>0 时先列会话并要求确认（TTY 提问；非 TTY 拒绝并 exit 4，`--yes` 才执行）；
//   · `--dry-run` 只打印「会打断谁 / 重启后是否恢复」，零信号；
//   · `--resume` / `--no-resume` 写进 `restart-intent.json`（新进程据此决定是否重建中断会话；
//     不写 = 按 settings.json / env 的开关走）；
//   · 重启失败时删掉意图文件，避免下一次 stop/start 误判成「重启」。
import { ensureToken, readToken } from "../config.mjs";
import { formatListenUrl } from "../listen.mjs";
import { frozenEnabled } from "../frozen.mjs";
import { restartHub, systemdState, unitNameOf } from "../cli-control.mjs";

import {
  clearRestartIntent,
  confirmLiveGuard,
  formatDuration,
  localNotesFor,
  printNotes,
  reachableHost,
  resolveResumeFlag,
  resolveResumeSelection,
  writeRestartIntent,
} from "./shared.mjs";

export async function run(ctx) {
  const port = Number(ctx.flag("--port", ctx.PORT));
  const host = ctx.flag("--host", ctx.HOST);
  // 显式 --port/--host = 只重启这个端口的临时实例（pidfile 缺失 = 没在跑，直接起），不走 systemctl。
  const forceDetach = ctx.has("--port") || ctx.has("--host");
  const token = readToken() ?? ensureToken();
  const dryRun = ctx.has("--dry-run");
  const resume = resolveResumeFlag(ctx);
  if (resume.error) {
    console.error(resume.error);
    return 1;
  }
  // 重启前的版本：升级后重启要知道「这是新版本」，才能提示改了什么。
  const { probeHealth } = await import("../cli-control.mjs");
  const beforeVersion = (await probeHealth({ port, token })).version ?? null;

  const resumeText =
    resume.value === true
      ? "重启后会重建中断的会话并投一条「继续」提示（只 open，不重发被中断的那一轮请求、不跑工具）。"
      : resume.value === false
        ? "重启后不会重建中断的会话（--no-resume）。"
        : "重启后是否重建会话：按 settings.json / PI_HUB_RESUME_AFTER_RESTART 的开关（T5 冻结默认关；要开加 --resume，或在 settings.json 写 resumeAfterRestart=true / 设 PI_HUB_RESUME_AFTER_RESTART=1）。";
  const guard = await confirmLiveGuard(ctx, { action: "重启", port, token, resumeText });
  if (!guard.proceed) return guard.code;
  const selection = resolveResumeSelection(ctx.argv ?? [], guard.live?.rows ?? []);
  if (selection.error) {
    console.error(selection.error);
    return 1;
  }

  const svc = forceDetach ? { usable: false } : await systemdState({});
  // T5 冻结：已装 systemd 用户单元时不代调 systemctl --user restart（只提示手工命令）。
  const systemdFrozen = svc.usable && !frozenEnabled("systemdInstall");
  const targetLabel = svc.usable
    ?`systemd ${unitNameOf()}.service${systemdFrozen ? "（服务操作已冻结：请手工 systemctl --user restart）" : ""}`
    : forceDetach
      ? "临时实例（不走 systemctl）"
      : "后台进程";
  if (dryRun) {
    console.log(`（--dry-run）没有停/起任何进程：${targetLabel}，端口 ${port}`);
    return 0;
  }
  console.log(`重启中…（${targetLabel}，端口 ${port}）`);
  // 意图先落盘：hub 收到 SIGTERM 时据此判断「这是重启，不是普通停止」。
  writeRestartIntent(ctx.CONFIG_DIR, {
    source: "cli",
    resume: resume.value ?? null,
    resumeSessions: selection.resumeSessions,
    resumePrompts: selection.resumePrompts,
  });
  const res = await restartHub({ entry: ctx.SELF_ENTRY, port, host, configDir: ctx.CONFIG_DIR, token, forceDetach });
  for (const step of res.steps) {
    console.log(`  ${step.ok ? "ok  " : "FAIL"}  ${step.name.padEnd(18)} ${formatDuration(step.ms).padStart(5)}${step.detail ? `  ${step.detail}` : ""}`);
  }
  if (!res.ok) {
    clearRestartIntent(ctx.CONFIG_DIR);
    if (res.systemdOwned) {
      console.error(`端口 ${port} 上是 systemd 管的实例：\`pi-hub restart --port ${port}\` 不会绕过 systemd 重起。`);
      console.error("  重启它请用不带 --port/--host 的 `pi-hub restart`。");
      return 1;
    }
    console.error(`重启失败（${res.mode}，共 ${formatDuration(res.totalMs)}）`);
    console.error(`  看 systemd 日志：journalctl --user -u ${unitNameOf()} -n 40 --no-pager`);
    return 1;
  }
  console.log(
    `✓ 已重启并确认应答：${formatListenUrl(reachableHost(host), port)}  v${res.health.version}，` +
      `${res.health.liveSessions ?? "?"} live（共 ${formatDuration(res.totalMs)}）`,
  );
  if (res.health.versionSkew) {
    console.log(`⚠ 进程 v${res.health.version} 与磁盘 v${res.health.installedVersion} 仍不一致：检查 PATH 上生效的是不是刚装的那一份。`);
  }
  // 版本变了 = 这次重启顺带升了级：把新版本改了什么说清楚（内容来自本机 CHANGELOG.md）。
  if (res.health.version && res.health.version !== beforeVersion) {
    const notes = localNotesFor(res.health.version);
    if (notes?.items?.length) {
      printNotes(`\n新版本更新（v${notes.version}${notes.date ? ` — ${notes.date}` : ""}）`, notes, { maxItems: 3 });
      console.log("  完整清单：pi-hub update --notes");
    }
  }
  await ctx.noticeUpdate();
  return 0;
}
