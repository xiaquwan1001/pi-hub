// src/cli/start.mjs —— `pi-hub start`：起 hub（systemd 优先，否则 detach），确认 /v1/health，
// 然后打出 6 位配对码（原 `pi-hub auth` 的默认行为，PLAN §2.3 映射）。
import fs from "node:fs";

import { ensureToken, readToken } from "../config.mjs";
import { formatListenUrl } from "../listen.mjs";
import { probeHealth, startHub, unitNameOf } from "../cli-control.mjs";

import { formatDuration, printPairCode, reachableHost } from "./shared.mjs";

export async function run(ctx) {
  const port = Number(ctx.flag("--port", ctx.PORT));
  const host = ctx.flag("--host", ctx.HOST);
  // 显式 --port/--host = 临时实例（契约 A）：一律 detached，不碰 systemd 单元。
  // 装了单元时要长期改端口/地址，用 `pi-hub install --port N`（写 hub.env）。
  const forceDetach = ctx.has("--port") || ctx.has("--host");
  if (forceDetach) console.log(`临时实例：不碰 systemd 单元（长期改端口用 \`pi-hub install --port ${port}\`）`);
  // 先落 token：detach/serve 的子进程从同一个文件读它，否则 CLI 拿着 null 探测会一直 401。
  const token = readToken() ?? ensureToken();
  const already = await probeHealth({ port, token });
  if (already.ok) {
    console.log(`已经在跑：${formatListenUrl(host, port)}（v${already.version}，${already.liveSessions} live）—— 要重启用 pi-hub restart`);
  } else {
    // 首次 `pi-hub start` 且有可安装新版：交互终端里问一句「现在更新再启动？」（非 TTY/临时实例不问）。
    if (!forceDetach) {
      try {
        const { offerUpdateBeforeStart } = await import("./update.mjs");
        await offerUpdateBeforeStart(ctx);
      } catch {
        // 更新提醒绝不能挡住启动
      }
    }
    const res = await startHub({ entry: ctx.SELF_ENTRY, port, host, configDir: ctx.CONFIG_DIR, token, forceDetach });
    if (!res.ok) {
      console.error(`启动失败（${res.mode}）：${res.error ?? "未知原因"}`);
      if (res.health?.error) console.error(`  /v1/health：${res.health.error}（等了 ${formatDuration(res.health.waitedMs ?? 0)}）`);
      if (res.logFile) {
        console.error(`  日志尾巴 ${res.logFile}：`);
        try {
          console.error(readFileTail(res.logFile, 15));
        } catch {
          console.error("（日志读不到）");
        }
      }
      if (res.mode === "systemd") console.error("  看 systemd 怎么说：journalctl --user -u pi-hub -n 30 --no-pager");
      return 1;
    }
    console.log(
      `已启动（${res.mode === "systemd" ? `systemd ${unitNameOf()}.service` : `后台 pid ${res.pid ?? "?"}`}，` +
        `确认 /v1/health 应答用了 ${formatDuration(res.waitedMs ?? 0)}）`,
    );
    console.log(`  ${formatListenUrl(reachableHost(host), port)}  —  v${res.health.version}，${res.health.liveSessions ?? "?"} live`);
    if (res.logFile) console.log(`  日志：${res.logFile}`);
    if (res.warn) console.log(`  注意：${res.warn}`);
  }

  // 配对码只活在 hub 进程内存里：这里同一进程刚起好它，直接走 HTTP 拿。
  await printPairCode(ctx, { port, host });
  await ctx.noticeUpdate();
  return 0;
}

function readFileTail(file, lines) {
  return fs.readFileSync(file, "utf8").trim().split("\n").slice(-lines).join("\n");
}
