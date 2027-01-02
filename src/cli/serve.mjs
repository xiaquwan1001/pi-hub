// src/cli/serve.mjs —— 前台起 hub（internal：`pi-hub.service` 的 ExecStart、start/restart 的
// detach 分支、web 的后台拉起都用它）。不是兼容别名，也不会出现在 `pi-hub -h` 里。
import fs from "node:fs";

import { AUTH_DISABLED, CONFIG_DIR, SESSIONS_DIR, readToken, tokenFile } from "../config.mjs";
import { createHubServer } from "../server.mjs";
import { formatListenUrl, listenFile, resolveListen, writeListenFile } from "../listen.mjs";
import { formatFirstRunLines, formatReachLines, probeInterfaces, reachPlan } from "../reach.mjs";
import { createPublicEntryCache } from "../public-url.mjs";
import { clearPidFile, writePidFile } from "../cli-control.mjs";
import { readTlsConfig } from "../tls.mjs";

export async function run(ctx) {
  // serve（--no-auth 已由 bin 在 import 之前写进 env，晚于 import 会无效）
  let listen;
  try {
    listen = resolveListen({
      argvHost: ctx.flag("--host", null),
      argvPort: ctx.flag("--port", null),
      env: process.env,
      configDir: CONFIG_DIR,
      // 只有 stdin 是 TTY 且 listen.json 不存在时 resolveListen 才会真提问
      interactive: process.stdin?.isTTY === true,
      ask: readPromptSync,
    });
  } catch (err) {
    console.error(err.message);
    process.exit(err.exitCode ?? 1);
  }
  const port = listen.port;
  const host = listen.host;

  // attach live-relay 已吸收进 hub（客户端在 packages/live-relay/，ingress 在 plugin-boundary）：
  // POSIX 上默认启动 relay socket（win32 由 AttachRelayServer 内部拒绝，不监听）；显式
  // PI_HUB_ATTACH_RELAY=0/off/false 可关闭，保留“读外部会话文件 + 单写者接管”（AttachedSession）。
  const relayFlag = String(process.env.PI_HUB_ATTACH_RELAY ?? "").trim().toLowerCase();
  const attachRelayEnabled = !["0", "off", "false"].includes(relayFlag);
  const hub = createHubServer({ attachRelay: attachRelayEnabled ? true : null });

  let address;
  try {
    address = await listenWithPortWait(hub, { port, host });
  } catch (err) {
    if (err.code !== "EADDRINUSE") {
      console.error(`启动失败：${err.code ? `${err.code} ` : ""}${err.message}`);
      process.exit(1);
    }
    const running = await probeRunningHub({ host, port, token: readToken() });
    console.error(`端口 ${port} 已被占用（${host}:${port}），本次没有启动。`);
    if (running?.version) {
      console.error(
        `  占用者就是另一个 pi-hub：${running.url}（v${running.version}，write guard: ${running.sessionLock ?? "?"}，live sessions: ${running.liveSessions}）`,
      );
      console.error("  直接用它就行（不用再起一个）；要重启：systemctl --user restart pi-hub，或先结束那个进程");
    } else if (running) {
      console.error(`  ${running.url}/v1/health 回答 unauthorized —— 占用者很可能是另一个 pi-hub（本机令牌与它不一致）`);
      console.error("  直接用它就行；要重启先结束占用进程");
    } else {
      console.error("  占用者不是 pi-hub（/v1/health 没有应答）。查是谁占着：");
      console.error(process.platform === "win32" ? `    netstat -ano | findstr :${port}` : `    ss -ltnp | grep ':${port}'`);
    }
    console.error(`  换端口：pi-hub serve --port ${port === 65535 ? 65534 : port + 1}（要长期生效：pi-hub install --port <N>）`);
    process.exit(1);
  }
  const token = hub.token;
  // pidfile：detach 模式（`pi-hub start` / `web` 后台拉起）与 systemd 都对得上号的唯一凭据，
  // stop 靠它精确 SIGTERM，不用去扫端口猜 pid。按端口命名（hub-<port>.json）：
  // 同一台机器上的多个临时实例各写各的。写失败不影响服务。
  writePidFile(CONFIG_DIR, { pid: process.pid, port: address.port, host: listen.host, startedAt: new Date().toISOString() });
  // 重启后的收尾：把 restart.json 标 ready，并按开关重建被中断的会话（绝不重发被中断的那一轮 prompt，只投一条「继续」提示）。
  // 放在监听成功之后：新进程真的占住端口了才算「重启成功」，客户端轮询 restart 状态等这一笔。
  try {
    const ready = await hub.admin.markReady({ startedAt: new Date().toISOString(), host: listen.host, port: address.port });
    if (ready.restartId) {
      console.log(`  restart ${ready.restartId}: ready（恢复会话 ${ready.resumed}，跳过 ${ready.skipped}）`);
    } else if (ready.resumed || ready.skipped) {
      console.log(`  上次中断的会话：已重建 ${ready.resumed}，跳过 ${ready.skipped}`);
    }
  } catch (err) {
    console.error(`重启后恢复会话失败（不影响启动）：${err.message}`);
  }
  // HU-R：进程交接后由新生命周期入口续办原授权延后单（同 ID、有界可取消；不在 GET/POST 中触发）。
  try {
    hub.admin.resumePendingUpdate?.();
  } catch (err) {
    console.error(`续办延后更新任务失败（不影响启动）：${err.message}`);
  }
  // listen.json 只在**监听真的成功之后**才落盘：以前先写后启动，端口被占时留下一个
  // 占着旧端口的文件，下一次 serve 直接读它又崩一次，而且再也不提问（从零安装实测）。
  if (listen.prompted) {
    try {
      console.log(`已保存 ${writeListenFile({ host: listen.host, port: listen.port }, CONFIG_DIR)}`);
    } catch (err) {
      console.error(`写 ${listenFile(CONFIG_DIR)} 失败：${err.message}`);
    }
  }
  // TLS：hub 自己读同一对 env；这里只负责把「现在是 https 还是明文」如实打出来。
  let tls = null;
  try {
    const parsed = readTlsConfig(process.env);
    tls = parsed.enabled ? parsed : null;
  } catch (err) {
    console.error(`TLS 配置有问题：${err.message}（现在按上一次的状态说，实际能不能起看 hub 自己）`);
  }
  const scheme = tls ? "https" : "http";
  console.log(`pi-hub listening on ${formatListenUrl(listen.host, address.port, scheme)}`);
  if (tls) {
    console.log(`  tls: ${tls.selfSigned ? "self-signed" : "CA-signed"}  sha256 ${tls.fingerprint256}`);
    if (tls.selfSigned) console.log("  ⚠ 自签证书：浏览器要手动信任；自带 pinning 的客户端按指纹校验（`pi-hub status` 也印这一行）");
  } else {
    console.log("  tls: off（明文 HTTP）");
  }
  console.log(`  auth: ${AUTH_DISABLED ? "DISABLED" : "bearer token"}`);
  // 写保护 = owner 指针（`pi-session-integrity`）；banner 与 `/v1/health.sessionLock` 同一口径。
  console.log(`  write guard: owner pointer`);
  // 路径必须走 CONFIG_DIR：PI_HUB_CONFIG_DIR 换目录时写死 ~/.config 会误导（V1 验收实测）。
  if (token) console.log(`  token: ${token.length} chars (file: ${tokenFile()}) — 查看用 \`pi-hub token\``);
  console.log(`  sessions dir: ${SESSIONS_DIR}`);
  // 启动即生成一次性 6 位配对码（C1.4）；生成失败不影响 serve。
  let startupCode = null;
  try {
    startupCode = hub.pairing.createCode();
  } catch (err) {
    console.error(`生成配对码失败：${err.message}（可用 pi-hub token --pair 重试）`);
  }
  if (startupCode) {
    console.log(`配对码 ${startupCode.code}（5 分钟内有效，一次性）`);
  }
  // 「从易到难」的连接清单：只列现在真能用的地址，其余按难度给一句提示。
  const reach = reachPlan({ host, port: address.port, interfaces: probeInterfaces(), publicEntry: publicEntryFor(address.port), scheme });
  for (const line of formatReachLines(reach)) console.log(line);
  console.log(`  legacy 设备配对: ssh host 'pi-hub token --pair'  (见 README「设备配对」)`);
  try {
    // 首次运行 = 还没配对过任何设备：多打一段「下一步」。
    if (hub.pairing.listDevices().length === 0) {
      for (const line of formatFirstRunLines({
        loopbackUrl: formatListenUrl("127.0.0.1", address.port, scheme),
        phoneUrls: reach.candidates.filter((c) => c.usable && c.mode !== "loopback").map((c) => c.url),
        code: startupCode?.code,
      })) console.log(line);
    }
  } catch (err) {
    console.error(`读取已配对设备失败：${err.message}`);
  }
  console.log(
    `  try: curl -s${scheme === "https" ? "k" : ""} -H "authorization: Bearer $(pi-hub token)" ${formatListenUrl("127.0.0.1", address.port, scheme)}/v1/sessions | head -c 400`,
  );

  await announceUpdate(ctx);

  let closing = false;
  // SIGBREAK 是 Windows 上 Ctrl+Break / 任务管理器「关闭」的信号；POSIX 没有它，按平台挑。
  const STOP_SIGNALS = process.platform === "win32" ? ["SIGINT", "SIGBREAK"] : ["SIGINT", "SIGTERM"];
  for (const signal of STOP_SIGNALS) {
    process.on(signal, async () => {
      if (closing) return;
      closing = true;
      console.log(`\n${signal}: closing hub + child sessions`);
      // HU-R：收到停止信号后不再安排新的延后单再检查；正在进行的更新由 runHotUpdate 自己收尾锁。
      try {
        hub.admin.cancelUpdateResume?.({ final: true });
      } catch {
        // 关闭阶段不因取消失败拒绝停服
      }
      // 被信号停掉也要留快照：下次启动才能告诉用户「上次中断了 N 个会话」（默认不恢复）。
      try {
        hub.admin.captureInterrupted({ reason: signal });
      } catch (err) {
        console.error(`写中断会话快照失败：${err.message}`);
      }
      // 硬闸：SSE/keep-alive 连接没断干净时 server.close() 会一直等（实测 systemd restart 要 30 s，
      // 用户不知道成没成功）。3 s 内收不完就自己走：进程已经收到停止信号，硬退不会漏掉写入。
      const hardExit = setTimeout(() => {
        console.error("关闭超时（3s）：强制退出（未断的 SSE 由客户端重连处理）");
        clearPidFile(CONFIG_DIR, address.port);
        process.exit(0);
      }, 3000);
      hardExit.unref();
      try {
        await hub.close();
      } catch (err) {
        console.error(`关闭出错：${err.message}`);
      }
      clearPidFile(CONFIG_DIR, address.port);
      process.exit(0);
    });
  }
}

/**
 * 启动公告（不阻塞启动、失败静默）：取数与 TTL 只在 src/update-cache.mjs 一份
 * （它写 $CONFIG_DIR/update-cache.json，CLI 热缓存读同一份），这里不再维护第二个 TTL。
 */
async function announceUpdate(ctx) {
  try {
    const { serveUpdateNotice } = await import("../update-cache.mjs");
    for (const line of (await serveUpdateNotice({ entry: ctx.SELF_ENTRY, configDir: CONFIG_DIR })) ?? []) console.log(line);
  } catch {
    // 更新检查永不影响服务启动（断网/代理坏/上游 5xx 都一样）
  }
}

/** 公网入口（Funnel / 反代）：env 优先，其次 `tailscale serve status`；60 s 缓存，失败即「没有」。 */
const publicEntryFor = createPublicEntryCache({});

/**
 * 同步读一行（serve 首次启动的 listen.json 交互）。空输入 = 取默认。
 *
 * `fs.readSync(0, ...)` 只在 POSIX TTY 上可靠：Windows 的控制台句柄不支持同步读
 * （ENXIO/EINVAL/EOF），旧实现在那里会把「第一次 serve」直接抛崩。读不了就当空输入
 * （= 取默认值），交互只是便利功能，不该挡住启动。
 */
function readPromptSync(prompt) {
  process.stdout.write(prompt);
  const buf = Buffer.alloc(256);
  let text = "";
  while (!text.includes("\n")) {
    let n;
    try {
      n = fs.readSync(0, buf, 0, buf.length, null);
    } catch (err) {
      if (err.code === "EAGAIN") continue;
      if (err.code === "EOF") break;
      process.stdout.write(
        `\n（当前终端不支持同步读入：${err.code ?? err.message}，已取默认值；` +
          "可用 --host/--port 或 PI_HUB_HOST/PI_HUB_PORT 指定）\n",
      );
      return "";
    }
    if (n === 0) break;
    text += buf.toString("utf8", 0, n);
  }
  return text.split("\n")[0];
}

/**
 * 端口占用时先判「占用者是不是另一个 pi-hub」：带主令牌打一次 /v1/health。
 * 200 + {ok:true} → 就是 hub，把版本/锁来源/live sessions 一并报出来；
 * 401 + {error:{code:"unauthorized"}} → 形状对得上，也是 hub（只是令牌不一致）。
 * 连不上/其它形状 → 不是 hub（或不是 HTTP），让用户自己去查进程。
 */
async function probeRunningHub({ host, port, token }) {
  const targets = host === "0.0.0.0" || host === "::" ? ["127.0.0.1"] : [host];
  for (const target of targets) {
    const url = formatListenUrl(target, port);
    try {
      const res = await fetch(`${url}/v1/health`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
        signal: AbortSignal.timeout(1500),
      });
      const body = await res.json().catch(() => null);
      if (res.ok && body?.ok) {
        return { url, version: body.version ?? null, sessionLock: body.sessionLock ?? null, liveSessions: body.liveSessions ?? null };
      }
      if (res.status === 401 && body?.error?.code === "unauthorized") return { url, unauthenticated: true };
    } catch {
      // 不是 HTTP / 没在监听：继续下一个候选
    }
  }
  return null;
}

/**
 * 绑定端口。`PI_HUB_WAIT_PORT_FREE=1`（`/v1/admin/restart` 的 reexec 新进程会带它）时
 * 对 EADDRINUSE 重试最多 15 s：旧进程收到退出指令到真的放开端口有几十毫秒窗口，
 * 不重试就会「新进程自己撞上还没退干净的旧进程」，一次良性重启变成起不来。
 */
async function listenWithPortWait(hubServer, { port, host, env = process.env, timeoutMs = 15000, intervalMs = 200 } = {}) {
  const started = Date.now();
  for (;;) {
    try {
      return await hubServer.listen({ port, host });
    } catch (err) {
      if (err.code !== "EADDRINUSE" || env.PI_HUB_WAIT_PORT_FREE !== "1") throw err;
      if (Date.now() - started >= timeoutMs) {
        const timeout = new Error(`端口 ${port} 等了 ${Math.round(timeoutMs / 1000)}s 仍被占用（旧进程没让出端口）`);
        timeout.code = "EADDRINUSE";
        throw timeout;
      }
      console.error(`端口 ${port} 还占着（旧进程正在退），${intervalMs} ms 后重试绑定…`);
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
}
