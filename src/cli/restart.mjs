// src/cli/restart.mjs —— `pi-hub restart`：停 → 起 → 等 health，逐步报耗时。
import { ensureToken, readToken } from "../config.mjs";
import { formatListenUrl } from "../listen.mjs";
import { restartHub, systemdState, unitNameOf } from "../cli-control.mjs";

import { formatDuration, localNotesFor, printNotes, reachableHost } from "./shared.mjs";

export async function run(ctx) {
  const port = Number(ctx.flag("--port", ctx.PORT));
  const host = ctx.flag("--host", ctx.HOST);
  // 显式 --port/--host = 只重启这个端口的临时实例（pidfile 缺失 = 没在跑，直接起），不走 systemctl。
  const forceDetach = ctx.has("--port") || ctx.has("--host");
  const token = readToken() ?? ensureToken();
  // 重启前的版本：升级后重启要知道「这是新版本」，才能提示改了什么。
  const { probeHealth } = await import("../cli-control.mjs");
  const beforeVersion = (await probeHealth({ port, token })).version ?? null;
  const svc = forceDetach ? { usable: false } : await systemdState({});
  console.log(`重启中…（${svc.usable ? `systemd ${unitNameOf()}.service` : forceDetach ? "临时实例（不走 systemctl）" : "后台进程"}，端口 ${port}）`);
  const res = await restartHub({ entry: ctx.SELF_ENTRY, port, host, configDir: ctx.CONFIG_DIR, token, forceDetach });
  for (const step of res.steps) {
    console.log(`  ${step.ok ? "ok  " : "FAIL"}  ${step.name.padEnd(18)} ${formatDuration(step.ms).padStart(5)}${step.detail ? `  ${step.detail}` : ""}`);
  }
  if (!res.ok) {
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
