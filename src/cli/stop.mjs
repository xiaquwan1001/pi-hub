// src/cli/stop.mjs —— `pi-hub stop`：停并确认端口 /v1/health 不再应答（幂等）。
// 显式 `--port`/`--host` = 只停这个端口的临时实例（只认 pidfile）：没有 pidfile 或查到是 systemd 管的，
// 一律指路给不带 flag 的 `pi-hub stop`，绝不绕过 systemd 直接发信号。
import { readToken } from "../config.mjs";
import { stopHub, unitNameOf } from "../cli-control.mjs";

export async function run(ctx) {
  const port = Number(ctx.flag("--port", ctx.PORT));
  // 与 start/restart 同口径：显式 --port 或 --host = 临时实例（只认 pidfile）。
  const pidfileOnly = ctx.has("--port") || ctx.has("--host");
  const res = await stopHub({ port, configDir: ctx.CONFIG_DIR, token: readToken(), pidfileOnly });
  if (res.noInstance) {
    console.error(`端口 ${port} 上没有临时实例（没有 pidfile）。`);
    console.error(`  临时实例是 \`pi-hub start --port ${port}\` 起的；systemd 管的实例用不带 --port 的 \`pi-hub stop\`。`);
    return 1;
  }
  if (res.systemdOwned) {
    // 不是故障：这个端口上的进程由 systemd 管（MainPID 与 pidfile 一致）——换条命令就行。
    console.error(`端口 ${port} 上是 systemd 管的实例（MainPID 与 pidfile 相同）：\`pi-hub stop --port ${port}\` 不会绕过 systemd 发信号。`);
    console.error("  停它请用不带 --port/--host 的 `pi-hub stop`（走 systemctl --user stop，停干净整个 cgroup）。");
    return 1;
  }
  if (!res.ok) {
    console.error(`停止失败（${res.mode}）：${res.error ?? "进程仍在应答 /v1/health"}`);
    console.error(`  看 systemd 日志：journalctl --user -u ${unitNameOf()} -n 40 --no-pager`);
    return 1;
  }
  if (!res.wasRunning) {
    console.log(`本来就没在跑（端口 ${port}）：已确认 /v1/health 无应答`);
    return 0;
  }
  console.log(
    `已停止（${res.mode === "systemd" ? `systemd ${unitNameOf()}.service` : `pid ${res.how === "sigkill" ? "被 SIGKILL（5 s 没退）" : "已 SIGTERM"}`}，确认端口 ${port} 无应答）`,
  );
  await ctx.noticeUpdate();
  return 0;
}
