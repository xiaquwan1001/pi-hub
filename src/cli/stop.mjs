// src/cli/stop.mjs —— `pi-hub stop`：停并确认端口 /v1/health 不再应答（幂等）。
import { readToken } from "../config.mjs";
import { UNIT, stopHub } from "../cli-control.mjs";

export async function run(ctx) {
  const port = Number(ctx.flag("--port", ctx.PORT));
  const res = await stopHub({ port, configDir: ctx.CONFIG_DIR, token: readToken() });
  if (!res.ok) {
    console.error(`停止失败（${res.mode}）：${res.error ?? "进程仍在应答 /v1/health"}`);
    console.error("  看 systemd 日志：journalctl --user -u pi-hub -n 40 --no-pager");
    return 1;
  }
  if (!res.wasRunning) {
    console.log(`本来就没在跑（端口 ${port}）：已确认 /v1/health 无应答`);
    return 0;
  }
  console.log(
    `已停止（${res.mode === "systemd" ? `systemd ${UNIT}.service` : `pid ${res.how === "sigkill" ? "被 SIGKILL（5 s 没退）" : "已 SIGTERM"}`}，确认端口 ${port} 无应答）`,
  );
  await ctx.noticeUpdate();
  return 0;
}
