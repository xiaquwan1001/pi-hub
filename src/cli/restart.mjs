// src/cli/restart.mjs —— `pi-hub restart`：停 → 起 → 等 health，逐步报耗时。
import { ensureToken, readToken } from "../config.mjs";
import { formatListenUrl } from "../listen.mjs";
import { UNIT, restartHub, systemdState } from "../cli-control.mjs";

import { formatDuration, localNotesFor, printNotes, reachableHost } from "./shared.mjs";

export async function run(ctx) {
  const port = Number(ctx.flag("--port", ctx.PORT));
  const host = ctx.flag("--host", ctx.HOST);
  const token = readToken() ?? ensureToken();
  // 重启前的版本：升级后重启要知道「这是新版本」，才能提示改了什么。
  const { probeHealth } = await import("../cli-control.mjs");
  const beforeVersion = (await probeHealth({ port, token })).version ?? null;
  const svc = await systemdState({ unit: UNIT });
  console.log(`重启中…（${svc.usable ? `systemd ${UNIT}.service` : "后台进程"}，端口 ${port}）`);
  const res = await restartHub({ entry: ctx.SELF_ENTRY, port, host, configDir: ctx.CONFIG_DIR, token });
  for (const step of res.steps) {
    console.log(`  ${step.ok ? "ok  " : "FAIL"}  ${step.name.padEnd(18)} ${formatDuration(step.ms).padStart(5)}${step.detail ? `  ${step.detail}` : ""}`);
  }
  if (!res.ok) {
    console.error(`重启失败（${res.mode}，共 ${formatDuration(res.totalMs)}）`);
    console.error("  看 systemd 日志：journalctl --user -u pi-hub -n 40 --no-pager");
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
