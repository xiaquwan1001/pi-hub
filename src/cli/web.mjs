// src/cli/web.mjs —— `pi-hub web`：保证回环 hub 在跑 → 一次性登录码 → 打开浏览器。
// `--tutorial` 走本地教程页（原 `pi-hub tutorial`），不需要 hub 在跑、不需要登录。
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { ensureToken, readToken } from "../config.mjs";
import { formatListenUrl, parsePort } from "../listen.mjs";
import { openerArgs, openerFor } from "../open-browser.mjs";
import { logMaxBytesFromEnv, rotateLogFile } from "../log-rotate.mjs";
import { webRoot } from "../static.mjs";

import { describeDuration, probeHub, readTtlFlag, tokenFile } from "./shared.mjs";

export async function run(ctx) {
  if (ctx.has("--tutorial")) return tutorial(ctx);
  return web(ctx);
}

/**
 * 教程页（原 `pi-hub tutorial`）：打开 web/tutorial.html。
 * 默认开本机文件（file://）：教程讲的正是「监听地址/端口怎么配、连不上怎么查」，
 * 这一刻 hub 往往没在跑，所以不能依赖 hub、也不该要求登录。
 * `--print` / `--no-open` 只打印；hub 在跑时同一页也在 http://<host>:<port>/tutorial.html
 * （静态白名单路由），发给手机看用那条。
 */
function tutorial(ctx) {
  const file = path.join(webRoot(), "tutorial.html");
  const port = Number(ctx.flag("--port", ctx.PORT));
  const host = ctx.flag("--host", ctx.HOST);
  const urlHost = ["0.0.0.0", "::", "[::]"].includes(host) ? "127.0.0.1" : host;
  if (!fs.existsSync(file)) {
    console.error(`教程页缺失：${file}（安装不完整？重新 npm i -g pi-hub-server）`);
    return 1;
  }
  const fileUrl = pathToFileURL(file).href;
  console.log(`教程：${fileUrl}`);
  console.log(`  同一页（hub 在跑时）：${formatListenUrl(urlHost, port)}/tutorial.html`);
  if (ctx.has("--print") || ctx.has("--no-open")) return 0;
  openUrl(fileUrl, "  已在浏览器打开");
  return 0;
}

async function web(ctx) {
  const ttlMs = readTtlFlag(ctx);
  const rawPort = ctx.flag("--port", null);
  const port = rawPort === null ? ctx.PORT : parsePort(rawPort);
  if (port === null) {
    console.error(`--port 无效：${rawPort}（应为 1..65535）`);
    return 2;
  }
  const host = ctx.flag("--host", ctx.HOST);
  const noOpen = ctx.has("--no-open") || ctx.has("--print");
  // 一次性码只能由主令牌换（`POST /v1/web/otp` 要求 loopback + primary）；
  // 令牌文件不存在时先生成一份——它本来就该在首次 serve 时生成，这里提前做不改变权限模型。
  const token = readToken() ?? ensureToken();
  const apiBase = `http://127.0.0.1:${port}`;

  let health = await probeHub(apiBase, token);
  let launched = null;
  let logFile = null;
  if (!health.up) {
    logFile = path.join(ctx.CONFIG_DIR, "hub.log");
    try {
      fs.mkdirSync(ctx.CONFIG_DIR, { recursive: true, mode: 0o700 });
      rotateLogFile(logFile, logMaxBytesFromEnv(process.env));
      const out = fs.openSync(logFile, "a", 0o600);
      // pidfile 由 serve 自己在监听成功后按端口写（hub-<port>.json）：这里只管起进程，不复制一份。
      const child = spawn(process.execPath, [ctx.SELF_ENTRY, "serve", "--host", host, "--port", String(port)], {
        detached: true,
        stdio: ["ignore", out, out],
        env: process.env,
      });
      child.unref();
      fs.closeSync(out);
      launched = child.pid;
    } catch (err) {
      console.error(`后台启动 hub 失败：${err.message}`);
      return 1;
    }
    // 等它开始 listen：pi 版本探测在后台跑，健康检查本身很快，15 s 足够慢机器起来。
    for (let i = 0; i < 75; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      health = await probeHub(apiBase, token);
      if (health.up) break;
    }
    if (!health.ok) {
      console.error(`后台 hub 没起来（127.0.0.1:${port}）。日志尾巴 ${logFile}：`);
      try {
        console.error(fs.readFileSync(logFile, "utf8").trim().split("\n").slice(-20).join("\n"));
      } catch {
        console.error("（日志读不到）");
      }
      console.error("提示：端口被别的进程占用时换 `--port`，或用 `pi-hub install --port N` 长期固定下来。");
      return 1;
    }
  } else if (!health.ok) {
    console.error(`127.0.0.1:${port} 上有服务在听，但不认当前主令牌（HTTP ${health.status ?? "?"}）。`);
    console.error(`  令牌文件：${tokenFile()}（同一个 PI_HUB_CONFIG_DIR 才能复用）`);
    console.error("  换端口/换配置目录，或先 `pi-hub token --web` 确认连的是哪个 hub。");
    return 1;
  }

  let otp;
  try {
    const res = await fetch(`${apiBase}/v1/web/otp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(ttlMs === null ? {} : { sessionTtlMs: ttlMs }),
      signal: AbortSignal.timeout(5000),
    });
    otp = await res.json().catch(() => null);
    if (!res.ok) {
      const code = otp?.error?.code ?? `http_${res.status}`;
      console.error(`生成一次性登录码失败（${code}）：${otp?.error?.message ?? ""}`.trim());
      if (code === "rate_limited") console.error("  每 IP 10 次/分钟，等一分钟再试。");
      return 1;
    }
  } catch (err) {
    console.error(`生成一次性登录码失败：${err.message}`);
    return 1;
  }

  // 通配监听（0.0.0.0 / ::）时本机浏览器要连回环地址；具体 host 原样用。
  const urlHost = ["0.0.0.0", "::", "[::]"].includes(host) ? "127.0.0.1" : host;
  const url = `${formatListenUrl(urlHost, port)}/#code=${otp.code}`;

  console.log(`网页已就绪：${url}`);
  console.log(
    launched === null
      ? `  hub: 复用已在运行的进程（127.0.0.1:${port}${health.version ? `, v${health.version}` : ""}）`
      : `  hub: 已后台启动（pid ${launched}，日志 ${logFile}）`,
  );
  console.log("  一次性码 2 min 内有效、单次使用；码只显示这一次（链接里带的就是它）");
  console.log(
    ttlMs === null
      ? "  浏览器会话默认 30 天（--ttl 30m 可改成临时会话）"
      : `  浏览器会话有效期：${describeDuration(ttlMs)}（--ttl，不是码的有效期）`,
  );
  if (noOpen) {
    console.log("  未自动打开浏览器（--no-open）：请手动打开上面的链接");
    await ctx.noticeUpdate();
    return 0;
  }
  openUrl(url, "  已在浏览器打开");
  await ctx.noticeUpdate();
  return 0;
}

/** 用系统 opener 打开一个地址；失败只提示，不改退出码（码/链接已经打出来了）。 */
function openUrl(url, okPrefix) {
  const opener = openerFor(process.platform);
  try {
    const child = spawn(opener.command, openerArgs(url, process.platform), { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
    console.log(`${okPrefix}（${opener.command}）；没弹窗就手动开上面的地址，或用 --no-open 只打印`);
  } catch {
    console.log("  打开浏览器失败：手动开上面的地址（或用 --no-open 只打印）");
  }
}
