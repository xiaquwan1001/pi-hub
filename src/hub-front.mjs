#!/usr/bin/env node
/**
 * pi-hub 的稳定前门：一个普通 TCP 泵，127.0.0.1:6768 → blue(6770) / green(6771)。
 *
 * 语义照抄本机 litellm 的 blue/green 前门（`~/.config/systemd/user/litellm-proxy.service` 的注释 +
 * `~/litellm/bluegreen/proxy.py`）：
 *   **每个被 accept 的连接在连接时读一次 ACTIVE 文件，此后终生绑定那个后端**
 *   ⇒ 翻转 ACTIVE 只影响**新连接**，在途 SSE 继续由旧色答完。
 *
 * 为什么需要它：hub 自己的 SIGTERM 路径是 `closing hub + child sessions`（`src/cli/serve.mjs`），
 * 重启/升级一定断在途流（2026-12-10 事故）。有了前门，升级 = 起空闲色 → 断言版本 → 翻转 →
 * 排空 → 停旧色，客户端始终只认识 6768。
 *
 * 边界（v1，见 docs/archive/r8-hub-stability/HOTUPDATE-REPORT.md）：这是**连接级**保护。
 * 排空超时后旧色仍会被停，旧色自己的在途流与其 pi 子进程会随之结束；要做到「真无缝」还需
 * 会话跑在独立 scope 并支持被新色 attach。
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** 两色后端端口。MV：`PI_HUB_BLUE_PORT` / `PI_HUB_GREEN_PORT`。 */
export const DEFAULT_PORTS = { blue: 6770, green: 6771 };
/** 目标文件：一行一个颜色名。切换只影响新连接。 */
export const DEFAULT_ACTIVE_FILE = path.join(os.homedir(), ".pi-hub", "bluegreen", "ACTIVE");
/** 单方向缓冲上限（与 litellm proxy 同口径）：两端 socket 的 highWaterMark 都用它。 */
export const BUFFER = 64 * 1024;
/** 双向都无流量的连接最多留多久（秒）：客户端消失时不能永远钉住一个后端连接。 */
export const DEFAULT_IDLE_TIMEOUT_S = 900;
/**
 * SIGTERM 后等待现有连接自行结束的上限（毫秒）。必须小于 unit 的 `TimeoutStopSec=5`，
 * 否则 systemd 会在我们收尾前 SIGKILL 整个 cgroup。
 */
export const DEFAULT_STOP_GRACE_MS = 4000;

const LOG_PREFIX = "[pi-hub-front]";

/** ACTIVE 文件正文 → 颜色；认不出（空/垃圾/不存在）返回 null。 */
export function parseActiveColour(text, ports = DEFAULT_PORTS) {
  const value = String(text ?? "").trim().toLowerCase();
  return Object.hasOwn(ports, value) ? value : null;
}

/** 读 ACTIVE 文件。每次调用都真读盘（不在进程里缓存）——但只在 accept 时调用一次。 */
export function readActiveColour(file = DEFAULT_ACTIVE_FILE, ports = DEFAULT_PORTS) {
  try {
    return parseActiveColour(fs.readFileSync(file, "utf8"), ports);
  } catch {
    return null;
  }
}

/** 端口 ← 环境变量（前门与两色都靠它，switch.sh 读同一组变量）。 */
export function portsFromEnv(env = process.env) {
  const int = (name, fallback) => {
    const value = Number.parseInt(env[name] ?? "", 10);
    return Number.isInteger(value) && value > 0 && value < 65536 ? value : fallback;
  };
  return { blue: int("PI_HUB_BLUE_PORT", DEFAULT_PORTS.blue), green: int("PI_HUB_GREEN_PORT", DEFAULT_PORTS.green) };
}

/**
 * 起一个前门实例（不监听，由调用方 `listen()`；测试直接用这个入口）。
 *
 * @param {object} options
 * @param {string} [options.activeFile] 目标文件路径
 * @param {{blue:number,green:number}} [options.ports] 两色端口
 * @param {string} [options.backendHost] 后端地址（默认 127.0.0.1）
 * @param {number} [options.idleTimeoutMs] 双向静默上限
 * @param {number} [options.stopGraceMs] close() 等现有连接的上限
 * @param {(line:string)=>void} [options.log] 日志出口（默认 stdout）
 */
export function createFrontProxy(options = {}) {
  const activeFile = options.activeFile ?? DEFAULT_ACTIVE_FILE;
  const ports = options.ports ?? DEFAULT_PORTS;
  const backendHost = options.backendHost ?? "127.0.0.1";
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_S * 1000;
  const log = options.log ?? ((line) => console.log(`${LOG_PREFIX} ${line}`));
  // 每 >=250ms 检查一次静默；静默上限很短时（测试）也要跟着收紧。
  const sweepMs = Math.max(20, Math.min(5000, Math.floor(idleTimeoutMs / 4)));

  /** 在途连接：client/upstream + 最后双向流量时刻 + 绑定时的颜色。 */
  const conns = new Set();
  let stopped = false;

  const touch = (conn) => {
    conn.lastTraffic = Date.now();
  };

  /** 单方向泵：读 src 写 dst，背压靠 pause/drain；EOF 只结束 dst 的写侧（半关闭），不销毁对端。 */
  function pump(src, dst, conn) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const onDrain = () => src.resume();
      const cleanup = () => {
        src.off("data", onData);
        src.off("end", onEnd);
        src.off("error", onError);
        src.off("close", onClose);
        dst.off("drain", onDrain);
      };
      const done = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve();
      };
      const onData = (chunk) => {
        touch(conn);
        if (!dst.write(chunk)) {
          src.pause();
          dst.once("drain", onDrain);
        }
      };
      const onEnd = () => {
        dst.end();
        done();
      };
      const onError = (error) => done(error);
      const onClose = () => {
        if (!settled && !src.readableEnded) done(new Error("premature close"));
      };
      src.on("data", onData);
      src.on("end", onEnd);
      src.on("error", onError);
      src.on("close", onClose);
    });
  }

  function handleConnection(client) {
    const colour = readActiveColour(activeFile, ports); // ← 连接级绑定：整个生命周期只读这一次
    if (colour === null) {
      log(`ACTIVE 里没有可识别的颜色（${activeFile}）；拒绝连接`);
      client.destroy();
      return;
    }
    const port = ports[colour];
    // allowHalfOpen：HTTP 客户端会先半关闭再等应答；默认 false 会在上游收到 FIN 时提前收尾，
    // 把后端还没转发的最后一段应答吞掉（air-gap 半关闭用例红）。两端都保持半关闭，EOF 由两个
    // 方向的 pump 一一对应传递。
    const upstream = net.connect({ host: backendHost, port, highWaterMark: BUFFER, allowHalfOpen: true });
    const conn = { client, upstream, colour, lastTraffic: Date.now(), ended: 0 };
    conns.add(conn);
    touch(conn);

    const fail = () => {
      if (!conns.delete(conn)) return;
      client.destroy();
      upstream.destroy();
    };
    const release = () => {
      if (!conns.has(conn)) return;
      conn.ended += 1;
      if (conn.ended >= 2) conns.delete(conn);
    };
    client.on("error", fail);
    upstream.on("error", (error) => {
      if (conns.has(conn)) log(`${colour}:${port} 后端出错（${error.code ?? error.message}）；断开该连接`);
      fail();
    });
    // 任何一侧非正常关闭（RST/超时销毁）都立刻收口；正常半关闭由两个 pump 各自传递 EOF 后 release。
    client.on("close", () => {
      if (conns.has(conn)) fail();
    });
    upstream.on("close", () => {
      if (conns.has(conn)) fail();
    });

    upstream.once("connect", () => {
      touch(conn);
      void Promise.all([
        pump(client, upstream, conn).then(release, fail),
        pump(upstream, client, conn).then(release, fail),
      ]);
    });
  }

  // allowHalfOpen：HTTP 客户端/common 库会先半关闭再等应答；默认 false 会让 Node 收到 FIN 就自动收尾，
  // 把后端还没发出的最后一段（例如 SSE 的尾帧/HTTP 响应）吞掉。两个方向的 EOF 由 pump 一一对应地传递。
  const server = net.createServer({ highWaterMark: BUFFER, allowHalfOpen: true }, handleConnection);

  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const conn of conns) {
      if (now - conn.lastTraffic < idleTimeoutMs) continue;
      log(`${conn.colour} 连接空闲 ${Math.round((now - conn.lastTraffic) / 1000)}s（上限 ${Math.round(idleTimeoutMs / 1000)}s）；断开`);
      conn.client.destroy();
      conn.upstream.destroy();
      conns.delete(conn);
    }
  }, sweepMs);
  sweeper.unref();

  return {
    server,
    ports,
    activeFile,
    /** 在途连接快照（测试/自检用；switch.sh 的权威口径仍是 `ss`）。 */
    stats() {
      const byColour = { blue: 0, green: 0 };
      for (const conn of conns) byColour[conn.colour] += 1;
      return { total: conns.size, byColour };
    },
    listen(port, host = "127.0.0.1") {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.removeListener("error", reject);
          resolve(server.address());
        });
      });
    },
    /**
     * 优雅停机：不再接新连接，等现有连接自己结束；`graceMs` 到了还没结束就强行断开。
     * （与 litellm 的「SIGTERM 后 server 关闭」同义，只是这里把等待上限写实。）
     */
    async close({ graceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS } = {}) {
      stopped = true;
      clearInterval(sweeper);
      const closed = new Promise((resolve) => server.close(() => resolve()));
      server.close();
      let timer;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(resolve, graceMs);
      });
      await Promise.race([closed, timeout]);
      clearTimeout(timer);
      if (conns.size > 0) {
        log(`停机：${graceMs}ms 内还有 ${conns.size} 条连接未结束，强制断开`);
        for (const conn of [...conns]) {
          conn.client.destroy();
          conn.upstream.destroy();
          conns.delete(conn);
        }
      }
      await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 1000))]);
    },
    get stopped() {
      return stopped;
    },
  };
}

async function main() {
  // D32：热更新前门默认启用（不再走 T5 冻结门）。
  const ports = portsFromEnv();
  const activeFile = process.env.PI_HUB_ACTIVE_FILE ?? DEFAULT_ACTIVE_FILE;
  const host = process.env.PI_HUB_FRONT_HOST ?? "127.0.0.1";
  const port = Number.parseInt(process.env.PI_HUB_FRONT_PORT ?? "6768", 10);
  const idleTimeoutMs = Number(process.env.PI_HUB_FRONT_IDLE_TIMEOUT ?? DEFAULT_IDLE_TIMEOUT_S) * 1000;
  const stopGraceMs = Number(process.env.PI_HUB_FRONT_STOP_GRACE ?? DEFAULT_STOP_GRACE_MS);

  const front = createFrontProxy({ activeFile, ports, idleTimeoutMs, stopGraceMs });
  try {
    await front.listen(port, host);
  } catch (error) {
    console.error(`${LOG_PREFIX} 监听 ${host}:${port} 失败（${error.code ?? error.message}）`);
    process.exit(1);
  }
  console.log(
    `${LOG_PREFIX} listening on ${host}:${port} → blue:${ports.blue} green:${ports.green} ` +
      `(active=${readActiveColour(activeFile, ports) ?? "<unset>"}, idle=${Math.round(idleTimeoutMs / 1000)}s)`,
  );

  let closing = false;
  for (const signal of process.platform === "win32" ? ["SIGINT", "SIGBREAK"] : ["SIGINT", "SIGTERM"]) {
    process.on(signal, async () => {
      if (closing) return;
      closing = true;
      console.log(`${LOG_PREFIX} ${signal}: 停止接新连接，等现有连接结束（上限 ${stopGraceMs}ms）`);
      await front.close({ graceMs: stopGraceMs });
      console.log(`${LOG_PREFIX} closed`);
      process.exit(0);
    });
  }
}

// 只在被直接执行时起进程；被 import（测试）时只导出工厂。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
