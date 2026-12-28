#!/usr/bin/env node
/**
 * CLI 启动路径自测（从零安装实测的坑）：
 *   1. 旧别名 `pi-hub server` 已删除：必须 exit 2 + unknown command（不再被当成 serve）；
 *   2. 端口已被占用时 **不许打整屏 Node 栈崩**：要 reject + 一句人话，并且认得出占用者是另一个 pi-hub；
 *   3. 新命令面的日常路径：无参=status、start 幂等且打配对码、restart 步骤、stop 幂等、
 *      token 只输出令牌、token --pair 出 6 位码、status --doctor 的退出码口径。
 *   4. 契约 A（临时实例）：显式 --port/--host 时即使装了 systemd 单元也一律 detach（0 次非探测
 *      systemctl）、pidfile 是 hub-<port>.json；stop --port 只认该端口 pidfile（没有就 exit 1 并指路）；
 *      旧 hub.json 仅在 port 匹配时被采用（不迁移、不删）。
 * 另外守一条不变量：listen.json 只在监听成功之后才写（失败不留污染下一次启动的配置）。
 *
 * 不 spawn pi：只跑 createHubServer().listen() 与 `bin/pi-hub.mjs`（后者启动时会后台探 pi 版本，
 * 探不到只是字段为 null，不影响本测试的断言）。
 * 退出码：0=全过 1=有失败。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const BIN = path.join(ROOT, "bin", "pi-hub.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-cli-"));

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

/**
 * 占一个随机端口并返回 { port, close }；用来制造 EADDRINUSE。
 * 默认 handler 答 404（「有人在监听，但不是 pi-hub」那种形状）。
 * close 要 closeAllConnections：CLI 那边的 fetch 会留 keep-alive 连接，只 close 会挂住。
 */
function occupy(handler = (req, res) => {
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message: "not found" } }));
}) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        port,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

/** 拿一个「现在空着」的端口（先占一下再放掉）。 */
async function freePort() {
  const holder = await occupy();
  const { port } = holder;
  await holder.close();
  return port;
}

/**
 * 跑一次 CLI，带超时（不许挂住 CI）。
 * `until` 给了就「看到这行输出即 kill」——serve 成功后会一直跑，不能等它自己退。
 */
function runCli(args, { env = {}, until = null } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: tmp,
      env: {
        ...process.env,
        PI_HUB_CONFIG_DIR: path.join(tmp, "cfg"),
        XDG_RUNTIME_DIR: path.join(tmp, "xdg"),
        PI_HUB_RELAY_SOCKET: path.join(tmp, "xdg", "relay.sock"),
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    let settled = false;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, signal, out, err, killed: code === null });
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(null, "SIGKILL-timeout");
    }, 20000);
    child.stdout.on("data", (b) => {
      out += b;
      if (until && out.includes(until)) {
        child.kill("SIGTERM");
      }
    });
    child.stderr.on("data", (b) => (err += b));
    child.on("close", finish);
  });
}

try {
  const { createHubServer } = await import("../src/server.mjs");

  // ---------- 1. hub.listen 拒绝而不是崩 ----------
  {
    const holder = await occupy();
    const hub = createHubServer();
    let rejected = null;
    try {
      await hub.listen({ port: holder.port, host: "127.0.0.1" });
    } catch (err) {
      rejected = err;
    }
    check("hub.listen 端口占用 → reject（不再打到未处理 error 事件）", rejected?.code === "EADDRINUSE", rejected ? rejected.code : "没有抛错");
    await hub.close().catch(() => {});
    await holder.close();
  }

  // ---------- 2. 占用的端口能再起来（说明失败后没有把 server 弄坏） ----------
  {
    const hub = createHubServer();
    const addr = await hub.listen({ port: 0, host: "127.0.0.1" });
    check("失败之后仍能正常监听（port:0）", addr?.port > 0, JSON.stringify(addr));
    await hub.close();
  }

  // ---------- 3. 旧别名 `server` 已删：unknown + exit 2 ----------
  {
    const res = await runCli(["server"]);
    check("`pi-hub server` 已删（exit 2 + unknown）", res.code === 2 && /unknown command: server/.test(res.err), `${res.code} ${res.err.trim().split("\n")[0]}`);
    check("`pi-hub server` 不打 banner（没有偷偷当 serve 跑）", !/pi-hub listening on/.test(res.out));
  }

  // ---------- 4. 未知命令给出提示 + 退出码 2 ----------
  {
    const res = await runCli(["statu"]);
    check("未知命令退出码 2", res.code === 2, String(res.code));
    check("未知命令带 did-you-mean 提示（只来自对外命令）", /可能是想 `pi-hub status`/.test(res.err), res.err.trim().split("\n").slice(0, 2).join(" | "));
    const internal = await runCli(["serv"]);
    check("笔误不会被建议到 internal 命令", internal.code === 2 && !/pi-hub serve/.test(internal.err), internal.err.trim().split("\n").slice(0, 2).join(" | "));
  }

  // ---------- 4b. `-h` / `--help`：不许落到命令执行 ----------
  {
    const res = await runCli(["-h"]);
    check("-h 退出码 0", res.code === 0, String(res.code));
    check("-h 打印通用帮助（含三种场景）", /先看这里：三种常见场景/.test(res.out) && /本机自用/.test(res.out) && /外网安全接入/.test(res.out));
    check(
      "-h 列全 9 条对外命令",
      ["status", "start", "restart", "stop", "web", "token", "update", "install", "uninstall"].every((c) => new RegExp(`^  ${c} `, "m").test(res.out)),
      res.out.split("\n").filter((l) => /^  \w/.test(l)).map((l) => l.trim().split(/\s/)[0]).join(","),
    );
    check("-h 不把 internal serve 当主命令列", !/^  serve /m.test(res.out));
    check("-h 说明地址/端口优先级（听 install --host/--port）", /--host\/--port > PI_HUB_HOST\/PI_HUB_PORT/.test(res.out) && /install --host\/--port/.test(res.out));
    check("-h 不启动 hub", !/pi-hub listening on/.test(res.out) && res.code !== null);
  }
  // ---------- 4b2. `-v` / `--version`：只打印版本与安装位置，跟端口/配置无关 ----------
  {
    const holder = await occupy();
    const busy = { env: { PI_HUB_PORT: String(holder.port) } };
    for (const flag of ["-v", "--version"]) {
      const res = await runCli([flag], busy);
      const lines = res.out.trim().split("\n");
      check(`${flag} 首行是 pi-hub <version>`, res.code === 0 && /^pi-hub \d+\.\d+\.\d+/.test(lines[0]), `${res.code} ${res.out.trim()}`);
      check(`${flag} 含本文件绝对路径（双前缀坑）`, lines.some((l) => l.startsWith("entry  ") && l.includes(BIN)), res.out.trim().replace(/\n/g, " | "));
      check(`${flag} 含 node 版本与可执行路径`, /^node {3}v\d+\.\d+\.\d+ \(.+node(\.exe)?\)$/m.test(res.out), res.out.trim().replace(/\n/g, " | "));
      check(`${flag} 不因端口被占而报错`, !/已被占用|listening on/.test(res.out + res.err));
    }
    const help = await runCli(["-h"], busy);
    check("-h 在端口被占时也照常打印（不撞端口）", help.code === 0 && /用法/.test(help.out) && !/已被占用/.test(help.out + help.err));
    await holder.close();
  }
  {
    const res = await runCli(["--help", "status"]);
    check("--help status 给单命令帮助", res.code === 0 && /用法: pi-hub status/.test(res.out) && /--doctor/.test(res.out));
  }
  {
    const res = await runCli(["--help", "serve"]);
    check("--help serve：internal 不给对外帮助（exit 2）", res.code === 2 && /没有这个命令的帮助/.test(res.err), res.err.trim().split("\n")[0]);
  }
  {
    const res = await runCli(["--help", "nosuchthing"]);
    check("--help 未知目标退出码 2 且指路 -h", res.code === 2 && /用 pi-hub -h 看全部命令/.test(res.err));
  }
  {
    const res = await runCli(["web", "--tutorial", "--print"], { env: { PI_HUB_PORT: "6768" } });
    check("web --tutorial --print 只打印不打开浏览器", res.code === 0 && /tutorial\.html/.test(res.out));
    check("web --tutorial 给出 hub 上同一页地址", /127\.0\.0\.1:6768\/tutorial\.html/.test(res.out));
  }

  // ---------- 4c. status / start / restart / stop / token（无 systemd 的 detach 模式） ----------
  {
    const port = await freePort();
    const env = { PI_HUB_NO_SYSTEMD: "1" };
    const args = ["--port", String(port), "--host", "127.0.0.1"];
    const stopped = await runCli(["status", ...args], { env });
    check("status 未运行 → 退出码 1 且说「未运行」", stopped.code === 1 && /未运行/.test(stopped.out), `${stopped.code} ${stopped.out.trim().split("\n")[1] ?? ""}`);
    // 默认上限 0 = 不限（dispatch-r15）：无配置时 status 打「上限  不限（来源 default）」，有配置才是「N live」。
    check("status 打印生效 maxLive 与安装位置", /上限 {2}(\d+ live|不限)（来源 (settings|env|default)）/.test(stopped.out) && /安装 {2}.*bin[\\/]pi-hub\.mjs/.test(stopped.out), stopped.out.trim().split("\n").slice(-4).join(" | "));
    const json = await runCli(["status", "--json", ...args], { env });
    let parsed = null;
    try {
      parsed = JSON.parse(json.out);
    } catch {
      parsed = null;
    }
    check("status --json 输出可解析结构", json.code === 1 && parsed !== null && parsed.running === false && typeof parsed.version === "string", json.out.trim().slice(0, 60));
    const noArg = await runCli([], { env: { ...env, PI_HUB_PORT: String(port) } });
    check("不带参数 = status（不会再起服务）", noArg.code === 1 && /未运行/.test(noArg.out) && !/listening on/.test(noArg.out));
    const portOnly = await runCli(["--port", String(port)], { env });
    check("只有 --port 也是 status（argv 归一，不当命令名）", portOnly.code === 1 && /未运行/.test(portOnly.out), portOnly.out.trim().split("\n")[0]);
    const started = await runCli(["start", ...args], { env });
    check("start 起来并确认 /v1/health", started.code === 0 && /已启动/.test(started.out) && /v\d+\.\d+\.\d+/.test(started.out), `${started.code} ${started.out.trim().split("\n")[0]}`);
    check("start 顺带打印 6 位配对码 + 手机地址", /配对码 \d{6}/.test(started.out) && /App 里填地址：http:\/\/127\.0\.0\.1:\d+/.test(started.out), started.out.trim().split("\n").slice(-5).join(" | "));
    const again = await runCli(["start", ...args], { env });
    check("start 幂等（已在跑只提醒一句，配对码照打）", again.code === 0 && /已经在跑/.test(again.out) && /配对码 \d{6}/.test(again.out), again.out.trim().split("\n")[0]);
    const running = await runCli(["status", ...args], { env });
    check("status 运行中 → 退出码 0", running.code === 0 && /运行中/.test(running.out) && /live/.test(running.out));
    const runningJson = await runCli(["status", "--json", ...args], { env });
    let runningParsed = null;
    try {
      runningParsed = JSON.parse(runningJson.out);
    } catch {
      runningParsed = null;
    }
    check("status --json 运行中 → running=true", runningJson.code === 0 && runningParsed?.running === true, runningJson.out.trim().slice(0, 60));
    const restarted = await runCli(["restart", ...args], { env });
    check("restart 逐步报 stop/start 并确认应答", restarted.code === 0 && /ok    stop/.test(restarted.out) && /✓ 已重启并确认应答/.test(restarted.out), `${restarted.code} ${restarted.out.trim().split("\n")[0]}`);
    const tok = await runCli(["token", ...args], { env });
    check("token 只打印主令牌（stdout 一行）", tok.code === 0 && /^[A-Za-z0-9_-]{16,}$/.test(tok.out.trim()), tok.out.trim().split("\n")[0]);
    const pairCode = await runCli(["token", "--pair", ...args], { env });
    check("token --pair 出 6 位配对码", pairCode.code === 0 && /配对码 \d{6}/.test(pairCode.out), `${pairCode.code} ${pairCode.out.trim().split("\n")[0]}`);
    const devices = await runCli(["token", "--devices", ...args], { env });
    check("token --devices 走设备视图", devices.code === 0 && /没有已配对设备|设备列表/.test(devices.out), devices.out.trim().split("\n")[0]);
    const stop = await runCli(["stop", ...args], { env });
    check("stop 成功且确认端口无应答", stop.code === 0 && /已停止/.test(stop.out), stop.out.trim());
    const afterStop = await runCli(["status", ...args], { env });
    check("stop 之后 status 退出码 1", afterStop.code === 1 && /未运行/.test(afterStop.out));
    // 显式 --port 的 stop 只认该端口的 pidfile：pidfile 已经清掉 ⇒ 退出码 1 并指路（契约 A）。
    const stopAgainPort = await runCli(["stop", ...args], { env });
    check(
      "stop --port 再跑一次：没有 pidfile → exit 1 并指路",
      stopAgainPort.code === 1 && /没有临时实例/.test(`${stopAgainPort.out}${stopAgainPort.err}`),
      `${stopAgainPort.code} ${`${stopAgainPort.out}${stopAgainPort.err}`.trim().split("\n")[0]}`,
    );
    // 不带 --port 的 stop 仍幂等（没在跑 = 成功）。
    const stopAgain = await runCli(["stop"], { env: { ...env, PI_HUB_PORT: String(port) } });
    check("stop（不带 --port）幂等（本来没跑也算成功）", stopAgain.code === 0 && /本来就没在跑/.test(stopAgain.out), `${stopAgain.code} ${stopAgain.out.trim().split("\n")[0]}`);
  }

  // ---------- 4c2. 显式 --port/--host = 临时实例：装了 systemd 单元也一律 detach ----------
  // 契约 A：假 systemctl 报 LoadState=loaded（单元在），start --port 仍必须后台 detach：
  // 不调 systemctl start/stop/restart（连探测都不该有），pidfile 落在 hub-<port>.json。
  // 非 Linux 没有 systemd 用户单元，这些用例没法验「装了单元也 detach」⇒ 诚实 SKIP。
  if (process.platform !== "linux") {
    console.log("SKIP 4c2/4c3（需要 Linux + 假 systemctl；当前 " + process.platform + "）");
  } else {
    const fakeBin = path.join(tmp, "fake-systemd-bin");
    const fakeLog = path.join(tmp, "fake-systemctl.log");
    const fakeMainPid = 2147483647; // 超出 Linux pid_max，即使守卫回归也不会命中真实进程。
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(
      path.join(fakeBin, "systemctl"),
      `#!/bin/sh
printf '%s\\n' "$*" >> "${fakeLog}"
case "$*" in
  *LoadState*) printf 'LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=${fakeMainPid}\nNRestarts=0\n'; exit 0 ;;
  '--user is-enabled pi-hub-front.service') test "$FAKE_FRONT" = 1; exit $? ;;
  '--user restart '*) test -f "$PI_HUB_CONFIG_DIR/restart-intent.json" && test "$FAKE_RESTART_FAIL" != 1; exit $? ;;
esac
exit 0
`,
      { mode: 0o755 },
    );
    const cfg = path.join(tmp, "cfg-temp-instance");
    const port = await freePort();
    const env = { PATH: `${fakeBin}:${process.env.PATH}`, PI_HUB_CONFIG_DIR: cfg, PI_HUB_PORT: String(port) };
    const pidfile = path.join(cfg, `hub-${port}.json`);
    const systemctlCalls = () => {
      try {
        return fs.readFileSync(fakeLog, "utf8").split("\n").filter(Boolean);
      } catch {
        return [];
      }
    };

    const started = await runCli(["start", "--port", String(port), "--host", "127.0.0.1"], { env });
    check("有 systemd 单元时 start --port 仍 detach（exit 0，不再 exit 2）", started.code === 0, `${started.code} ${started.err.trim().split("\n")[0]}`);
    check("start --port 输出点明「临时实例」", /临时实例/.test(started.out) && /不碰 systemd 单元/.test(started.out), started.out.trim().split("\n")[0]);
    let info = null;
    try {
      info = JSON.parse(fs.readFileSync(pidfile, "utf8"));
    } catch {
      info = null;
    }
    check("临时实例写按端口的 pidfile hub-<port>.json（含 pid/port/host/startedAt）", info?.port === port && Number.isInteger(info?.pid) && info?.host === "127.0.0.1" && Boolean(info?.startedAt), `${pidfile} → ${JSON.stringify(info)}`);
    check("不再写旧的单份 hub.json", !fs.existsSync(path.join(cfg, "hub.json")));
    const up = await fetch(`http://127.0.0.1:${port}/v1/health`, { signal: AbortSignal.timeout(2000) }).catch(() => null);
    check("临时实例 /v1/health 有应答", up !== null, up ? `HTTP ${up.status}` : "无应答");
    const callsAfterStart = systemctlCalls();
    check("start 期间一次 systemctl 都没调（含探测）", callsAfterStart.length === 0, callsAfterStart.join(" | "));

    const stopped = await runCli(["stop", "--port", String(port)], { env });
    check("stop --port 停掉临时实例", stopped.code === 0 && /已停止/.test(stopped.out), `${stopped.code} ${stopped.out.trim().split("\n")[0]}`);
    check("stop --port 后 pidfile 已清", !fs.existsSync(pidfile));
    const down = await fetch(`http://127.0.0.1:${port}/v1/health`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
    check("stop --port 后端口无应答", down === null);
    const callsAfterStop = systemctlCalls().filter((line) => / (start|stop|restart|enable|disable)\b/.test(line));
    check("stop --port 没碰 systemd（无 start/stop/restart 调用）", callsAfterStop.length === 0, callsAfterStop.join(" | "));

    // ---------- 4c3. 没有 pidfile 的端口：stop --port 必须 exit 1 + 指路，且不动 systemd ----------
    {
      const emptyCfg = path.join(tmp, "cfg-no-instance");
      const otherPort = await freePort();
      const res = await runCli(["stop", "--port", String(otherPort)], { env: { ...env, PI_HUB_CONFIG_DIR: emptyCfg } });
      const text = `${res.out}${res.err}`;
      check("没有 pidfile 时 stop --port → exit 1", res.code === 1, `${res.code} ${text.trim().split("\n")[0]}`);
      check("stop --port 指路：临时实例 / 不带 --port 的 pi-hub stop", /没有临时实例/.test(text) && /不带 --port 的/.test(text), text.trim().split("\n").slice(0, 2).join(" | "));
      const paused = systemctlCalls().filter((line) => / (start|stop|restart|enable|disable)\b/.test(line));
      check("没有 pidfile 时 stop --port 不碰 systemd", paused.length === 0, paused.join(" | "));
      check("没有 pidfile 的 stop --port 不乱写 pidfile", !fs.existsSync(path.join(emptyCfg, `hub-${otherPort}.json`)));
    }

    // ---------- 4c3b. `stop --host` = 临时实例口径：不得调 systemctl stop ----------
    {
      fs.writeFileSync(fakeLog, "");
      const hostCfg = path.join(tmp, "cfg-host-only");
      const hostPort = await freePort();
      const res = await runCli(["stop", "--host", "127.0.0.1"], { env: { ...env, PI_HUB_CONFIG_DIR: hostCfg, PI_HUB_PORT: String(hostPort) } });
      const text = `${res.out}${res.err}`;
      check("stop --host 走临时实例口径（exit 1 + 没有临时实例）", res.code === 1 && /没有临时实例/.test(text), `${res.code} ${text.trim().split("\n")[0]}`);
      const mutations = systemctlCalls().filter((line) => / (start|stop|restart|enable|disable)\b/.test(line));
      check("stop --host 不调 systemctl stop（与 --port 同口径）", mutations.length === 0, mutations.join(" | "));
    }

    // ---------- 4c3c. T5 冻结：已装 systemd unit 时 start/stop/restart 不再代调 systemctl ----------
    {
      fs.writeFileSync(fakeLog, "");
      const frozenCfg = path.join(tmp, "cfg-systemd-frozen");
      const frozenPort = await freePort();
      const frozenEnv = { PATH: `${fakeBin}:${process.env.PATH}`, PI_HUB_CONFIG_DIR: frozenCfg, PI_HUB_PORT: String(frozenPort) };
      const startRes = await runCli(["start"], { env: frozenEnv });
      const startText = `${startRes.out}${startRes.err}`;
      check("T5 冻结：已装 unit 时 start 拒绝代调 systemctl 并指路手工", startRes.code === 1 && /systemd 用户单元/.test(startText) && /已冻结/.test(startText) && /systemctl --user start/.test(startText), `${startRes.code} ${startText.trim().split("\n").slice(-2).join(" | ")}`);
      const stopRes = await runCli(["stop"], { env: frozenEnv });
      const stopText = `${stopRes.out}${stopRes.err}`;
      check("T5 冻结：已装 unit 时 stop 拒绝代调 systemctl 并指路手工", stopRes.code === 1 && /systemd 用户单元/.test(stopText) && /systemctl --user stop/.test(stopText), `${stopRes.code} ${stopText.trim().split("\n").slice(-2).join(" | ")}`);
      const restartRes = await runCli(["restart"], { env: frozenEnv });
      const restartText = `${restartRes.out}${restartRes.err}`;
      check("T5 冻结：已装 unit 时 restart 拒绝代调 systemctl 并指路手工", restartRes.code === 1 && /已冻结/.test(restartText) && /systemctl --user restart/.test(restartText), `${restartRes.code} ${restartText.trim().split("\n").slice(-2).join(" | ")}`);
      const mutations = systemctlCalls().filter((line) => / (start|stop|restart|enable|disable|daemon-reload)\b/.test(line));
      check("T5 冻结：start/stop/restart 全程零变更类 systemctl 调用", mutations.length === 0, mutations.join(" | "));
      check("T5 冻结：没有留下重启意图文件", !fs.existsSync(path.join(frozenCfg, "restart-intent.json")));
    }

    // 4c3d. 真 CLI 走确认、安装、PATH 复核和探活；只用临时 HOME、离线缓存、空安装命令和假 systemctl。
    {
      const { LOCAL_VERSION, writeCache } = await import("../src/update-cache.mjs");
      const dir = path.join(tmp, "cfg-update");
      const intent = path.join(dir, "restart-intent.json");
      writeCache(dir, { local: LOCAL_VERSION, npm: LOCAL_VERSION, checkedAt: Date.now() });
      fs.symlinkSync(BIN, path.join(fakeBin, "pi-hub"));
      fs.writeFileSync(path.join(tmp, "offline.mjs"), `
        const realFetch = fetch;
        globalThis.fetch = (url, opts) => new URL(url).hostname === "127.0.0.1"
          ? realFetch(url, opts) : Promise.reject(new Error("offline"));
      `);
      let version = LOCAL_VERSION;
      const hub = await occupy((req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(req.url === "/v1/health" ? { ok: true, version, liveSessions: 0 } : { sessions: [] }));
      });
      const update = async (args = [], extra = {}) => {
        fs.rmSync(intent, { force: true });
        fs.writeFileSync(fakeLog, "");
        const result = await runCli(["update", "--yes", "--force", ...args], {
          env: {
            HOME: tmp,
            PATH: fakeBin,
            NODE_OPTIONS: "--import=./offline.mjs",
            PI_HUB_CONFIG_DIR: dir,
            PI_HUB_PORT: String(hub.port),
            PI_HUB_BG_DIR: path.join(tmp, "bg"),
            PI_HUB_UPDATE_CMD: ":",
            PI_HUB_NO_SYSTEMD: "0",
            PI_HUB_ENABLE_FROZEN_SYSTEMD_INSTALL: "0",
            PI_HUB_UNIT_NAME: "",
            ...extra,
          },
        });
        const changes = systemctlCalls().filter((line) => !/^--user (show|is-enabled) /.test(line));
        return { ...result, changes: changes.join(" | ") };
      };
      try {
        const ok = await update(["--resume"]);
        check("update 默认只重启 pi-hub 一次，再确认 health", ok.code === 0 && ok.changes === "--user restart pi-hub" && ok.out.includes(`health ok v${LOCAL_VERSION}`), ok.changes || ok.err.trim());
        check("update 重启保留 --resume 意图", fs.existsSync(intent) && JSON.parse(fs.readFileSync(intent, "utf8")).resume === true);
        const failed = await update([], { FAKE_RESTART_FAIL: "1", PI_HUB_UNIT_NAME: "pi-hub-test.service" });
        check("update 重启失败清理意图，指路实际 unit，不回退到 detach", failed.code === 1 && failed.changes === "--user restart pi-hub-test" && failed.err.includes("systemctl --user restart pi-hub-test") && !fs.existsSync(intent), failed.err.trim());
        for (const [label, args, extra] of [["--no-restart", ["--no-restart"]], ["前门", [], { FAKE_FRONT: "1" }]]) {
          const skipped = await update(args, extra);
          check(`update ${label} 不重启、不写意图`, skipped.code === 0 && !skipped.changes && !fs.existsSync(intent), skipped.changes);
        }
        const installFailed = await update([], { PI_HUB_UPDATE_CMD: "exit 7" });
        check("update 装包失败保留退出码，不重启", installFailed.code === 7 && !installFailed.changes && !fs.existsSync(intent));
        const wildcard = await update([], { PI_HUB_UNIT_NAME: "pi-hub-*" });
        check("update 拒绝通配单元名", wildcard.code === 1 && !wildcard.changes && !fs.existsSync(intent));
        version = "0.0.1";
        const stale = await update();
        check("update 探活仍为旧版不报成功", stale.code === 1 && stale.err.includes("0.0.1") && !stale.out.includes("✓ 已重启") && !fs.existsSync(intent), stale.err.trim());
        fs.writeFileSync(path.join(dir, `hub-${hub.port}.json`), JSON.stringify({ pid: fakeMainPid, port: hub.port }));
        for (const args of [["--port", String(hub.port)], ["--host", "127.0.0.1"]]) {
          const guarded = await update(args);
          check(`update ${args[0]} 不能重启 systemd 主进程`, guarded.code === 1 && guarded.out.includes("MainPID") && !guarded.changes && !fs.existsSync(intent), guarded.changes);
        }
      } finally {
        await hub.close();
      }
    }
  }

  // ---------- 4c4. 旧 hub.json 兼容：只在 port 与目标端口一致时采用（不迁移、不删） ----------
  {
    const { pidFile, readPidFile } = await import("../src/cli-control.mjs");
    const dir = path.join(tmp, "cfg-legacy-pid");
    fs.mkdirSync(dir, { recursive: true });
    const legacy = path.join(dir, "hub.json");
    const legacyInfo = { pid: process.pid, port: 51234, host: "127.0.0.1", startedAt: new Date().toISOString() };
    fs.writeFileSync(legacy, JSON.stringify(legacyInfo));
    check("pidfile 命名是 hub-<port>.json", pidFile(dir, 6799) === path.join(dir, "hub-6799.json"), pidFile(dir, 6799));
    check("旧 hub.json 端口匹配时被采用", readPidFile(dir, 51234)?.pid === process.pid, JSON.stringify(readPidFile(dir, 51234)));
    check("旧 hub.json 端口不匹配时被忽略", readPidFile(dir, 51235) === null, JSON.stringify(readPidFile(dir, 51235)));
    check("读旧 hub.json 不迁移也不删（文件仍在）", fs.existsSync(legacy) && !fs.existsSync(pidFile(dir, 51234)));
    fs.writeFileSync(pidFile(dir, 51234), JSON.stringify({ pid: process.pid + 1, port: 51234, host: "127.0.0.1" }));
    check("按端口的 pidfile 优先于旧 hub.json", readPidFile(dir, 51234)?.pid === process.pid + 1, JSON.stringify(readPidFile(dir, 51234)));
  }

  // ---------- 4c5. 旧 hub.json 指向 systemd MainPID：stop --port 必须拒绕，绝不 SIGTERM MainPID ----------
  if (process.platform !== "linux") {
    console.log("SKIP 4c5（需要 Linux + 假 systemctl；当前 " + process.platform + "）");
  } else {
    const { pidAlive } = await import("../src/cli-control.mjs");
    const target = spawn("sleep", ["60"], { stdio: "ignore" });
    try {
      const fakeBinMainPid = path.join(tmp, "fake-systemd-mainpid");
      const fakeLogMainPid = path.join(tmp, "fake-systemctl-mainpid.log");
      fs.mkdirSync(fakeBinMainPid, { recursive: true });
      fs.writeFileSync(
        path.join(fakeBinMainPid, "systemctl"),
        `#!/bin/sh
printf '%s\\n' "$*" >> "${fakeLogMainPid}"
case "$*" in
  *LoadState*) printf 'LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=${target.pid}\nNRestarts=0\n'; exit 0 ;;
esac
exit 0
`,
        { mode: 0o755 },
      );
      const cfg = path.join(tmp, "cfg-systemd-owned");
      fs.mkdirSync(cfg, { recursive: true });
      const port = await freePort();
      fs.writeFileSync(path.join(cfg, "hub.json"), JSON.stringify({ pid: target.pid, port, host: "127.0.0.1", startedAt: new Date().toISOString() }));
      const res = await runCli(["stop", "--port", String(port)], { env: { PATH: `${fakeBinMainPid}:${process.env.PATH}`, PI_HUB_CONFIG_DIR: cfg } });
      const text = `${res.out}${res.err}`;
      check("stop --port 遇到 systemd MainPID → exit 1", res.code === 1, `${res.code} ${text.trim().split("\n")[0]}`);
      check("输出指路「systemd 管的实例」", /systemd 管的实例/.test(text), text.trim().split("\n")[0]);
      check("靶进程未被杀（没有 SIGTERM systemd MainPID）", pidAlive(target.pid), `pid ${target.pid}`);
      let calls = [];
      try {
        calls = fs.readFileSync(fakeLogMainPid, "utf8").split("\n").filter(Boolean);
      } catch {
        calls = [];
      }
      const mutations = calls.filter((line) => / (start|stop|restart|enable|disable)\b/.test(line));
      check("判 systemd 管只做只读探测（0 次变更类 systemctl）", mutations.length === 0, mutations.join(" | "));
    } finally {
      target.kill("SIGKILL");
      await new Promise((resolve) => target.once("close", resolve));
    }
  }

  // ---------- 4f. `install --unit` 不带值 = 用法错误（不是静默用默认值） ----------
  {
    const res = await runCli(["install", "--dry-run", "--unit"]);
    check("install --dry-run --unit（无值）→ exit 2", res.code === 2 && /--unit/.test(res.err), `${res.code} ${res.err.trim().split("\n")[0]}`);
  }

  // ---------- 4d. status 的「地址」以 /v1/health.listen 为准（不是配置里写的那个） ----------
  // 真坑：systemd unit 的 Environment=PI_HUB_HOST=127.0.0.1 会覆盖 listen.json 的 0.0.0.0，
  // 旧 status 照配置打「0.0.0.0」，用户照着这个地址填手机，永远连不上（本机服务实测踩到）。
  {
    const fake = await occupy((req, res) => {
      if (String(req.url).startsWith("/v1/health")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, version: "9.9.9", liveSessions: 0, listen: { host: "127.0.0.2", port: 4242 } }));
        return;
      }
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "unauthorized" } }));
    });
    try {
      const res = await runCli(["status", "--port", String(fake.port), "--host", "0.0.0.0"], { env: { PI_HUB_NO_SYSTEMD: "1" } });
      check(
        "status 地址取 /v1/health.listen（配置写 0.0.0.0 也不算数）",
        res.code === 0 && /地址\s+http:\/\/127\.0\.0\.2:4242/.test(res.out) && !/0\.0\.0\.0:4242/.test(res.out),
        res.out.split("\n").find((l) => l.includes("地址")) ?? res.out.trim().split("\n")[0],
      );
    } finally {
      await fake.close();
    }
  }

  // ---------- 4e. status --doctor 的退出码口径 ----------
  {
    const res = await runCli(["status", "--doctor"], { env: { PI_HUB_PI_BIN: "/nonexistent/pi-missing" } });
    check("status --doctor：pi 不可用 → 退出码 1 并点名坏路径", res.code === 1 && /pi 不可用（\/nonexistent\/pi-missing）/.test(res.out), `${res.code} ${res.out.trim().split("\n").slice(-2).join(" | ")}`);
    check("status --doctor 打印自检各段", /session-integrity core:/.test(res.out) && /devices: \d+ paired/.test(res.out));
  }

  // ---------- 5. 端口被占用：人话，不是 Node 栈 ----------
  {
    const holder = await occupy();
    const res = await runCli(["serve", "--port", String(holder.port), "--host", "127.0.0.1"]);
    const text = `${res.out}${res.err}`;
    check("internal serve 首行 stderr 是 internal 提示", /^（internal：给 systemd 用，日常请用 pi-hub start）$/m.test(res.err.trim().split("\n")[0]), res.err.trim().split("\n")[0]);
    check("占用 → 退出码 1", res.code === 1, String(res.code));
    check("占用 → 打印「端口 … 已被占用」", /端口 \d+ 已被占用/.test(res.err), res.err.trim().split("\n").find((l) => l.includes("已被占用")) ?? "");
    check("占用 → 不打未处理 error 栈", !/Unhandled 'error' event|node:events:/.test(text), text.slice(0, 120).replace(/\n/g, " "));
    check("占用 → 给出换端口办法", /pi-hub serve --port \d+/.test(res.err));
    check("占用者不是 hub → 说明并给出查进程命令", /占用者不是 pi-hub/.test(res.err) && /ss -ltnp|netstat -ano/.test(res.err));
    await holder.close();
  }

  // ---------- 6. 占用者是另一个 pi-hub：认出来并报 URL ----------
  {
    const holder = await occupy((req, res) => {
      if (req.url === "/v1/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, version: "0.4.1", sessionLock: "owner", liveSessions: 2 }));
        return;
      }
      res.writeHead(404).end();
    });
    const res = await runCli(["serve", "--port", String(holder.port), "--host", "127.0.0.1"]);
    check("占用者是 hub → 报「占用者就是另一个 pi-hub」", /占用者就是另一个 pi-hub/.test(res.err), res.err.trim().split("\n").find((l) => l.includes("占用者就是")) ?? "");
    check("占用者是 hub → 打印它的 URL", new RegExp(`127\\.0\\.0\\.1:${holder.port}`).test(res.err));
    check("占用者是 hub → 报版本与写保护来源", /v0\.4\.1/.test(res.err) && /write guard: owner/.test(res.err));
    check("占用者认出来 → 不再教用户去查进程", !/ss -ltnp|netstat -ano/.test(res.err));
    await holder.close();
  }

  // ---------- 7. listen.json 只在监听成功后写 ----------
  {
    const holder = await occupy();
    const dir = path.join(tmp, "cfg-fail");
    const res = await runCli(["serve", "--port", String(holder.port), "--host", "127.0.0.1"], { env: { PI_HUB_CONFIG_DIR: dir } });
    const file = path.join(dir, "listen.json");
    check("启动失败不写 listen.json", res.code === 1 && !fs.existsSync(file), `exit=${res.code} exists=${fs.existsSync(file)}`);
    await holder.close();
  }

  // ---------- 8. attach relay ingress 默认启用（D24）；显式 PI_HUB_ATTACH_RELAY=0 可关 ----------
  // attach relay 是 POSIX-only（win32 下 AttachRelayServer.listen 拒绝、hub fail-open 只记日志）：
  // Windows 上验「不创建 socket 且 HTTP 照常起来」，不验 socket 存在。
  {
    const port = await freePort();
    const relaySock = path.join(tmp, "xdg", "relay.sock");
    const on = await runCli(["serve", "--port", String(port), "--host", "127.0.0.1"], { until: "pi-hub listening on" });
    if (process.platform === "win32") {
      check(
        "serve 在 win32 正常监听（attach relay POSIX-only，不创建 relay socket）",
        on.out.includes("pi-hub listening on") && !fs.existsSync(relaySock),
        `sock=${fs.existsSync(relaySock)}`,
      );
    } else {
      check("serve 默认启用 attach relay（创建 relay socket）", on.out.includes("pi-hub listening on") && fs.existsSync(relaySock), `sock=${fs.existsSync(relaySock)}`);
    }
    const offDir = path.join(tmp, "xdg-off");
    const port2 = await freePort();
    const off = await runCli(["serve", "--port", String(port2), "--host", "127.0.0.1"], {
      env: { XDG_RUNTIME_DIR: offDir, PI_HUB_RELAY_SOCKET: path.join(offDir, "relay.sock"), PI_HUB_ATTACH_RELAY: "0" },
      until: "pi-hub listening on",
    });
    check(
      "PI_HUB_ATTACH_RELAY=0 关闭 attach relay（不创建 relay socket）",
      off.out.includes("pi-hub listening on") && !fs.existsSync(path.join(offDir, "relay.sock")),
      off.out.trim().split("\n")[0],
    );
  }
} catch (err) {
  failures += 1;
  console.error(`FAIL 测试自身异常：${err.stack ?? err.message}`);
} finally {
  // Windows 上刚 spawn 过的临时目录可能还被句柄占着（EPERM/EBUSY）：重试几次，失败只警告不判红。
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (err) {
    console.log(`WARN 临时目录清理失败（不影响结论）：${err.code ?? err.message} ${tmp}`);
  }
}

console.log(failures === 0 ? "cli-serve: OK" : `cli-serve: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
