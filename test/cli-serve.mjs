#!/usr/bin/env node
/**
 * CLI 启动路径自测（从零安装实测的两个坑）：
 *   1. `pi-hub server` 不能只报 unknown —— 必须被当成 serve（口语别名），usage 里也带提示；
 *   2. 端口已被占用时 **不许打整屏 Node 栈崩**：要 reject + 一句人话，并且认得出占用者是另一个 pi-hub。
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
      env: { ...process.env, PI_HUB_CONFIG_DIR: path.join(tmp, "cfg"), ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    let settled = false;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (until && code === null) child.kill("SIGKILL");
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
  const cfgDir = path.join(tmp, "cfg");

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

  // ---------- 3. `pi-hub server` = serve（别名） ----------
  {
    const port = await freePort();
    const res = await runCli(["server", "--port", String(port), "--host", "127.0.0.1"], { until: "pi-hub listening on" });
    // serve 会一直跑；看到 banner 就 kill，能出现 banner 就说明别名生效。
    check("`pi-hub server` 被当成 serve（出现 banner 而非 unknown command）", res.out.includes("pi-hub listening on") && !res.err.includes("unknown command"), (res.err || res.out).trim().split("\n")[0]);
  }

  // ---------- 4. 未知命令给出提示 + 退出码 2 ----------
  {
    const res = await runCli(["serv"]);
    check("未知命令退出码 2", res.code === 2, String(res.code));
    check("未知命令带 did-you-mean 提示", /可能是想 `pi-hub serve`/.test(res.err), res.err.trim().split("\n").slice(0, 2).join(" | "));
  }

  // ---------- 4b. `-h` / `--help`：不许落到 serve（那会真起一个服务） ----------
  {
    const res = await runCli(["-h"]);
    check("-h 退出码 0", res.code === 0, String(res.code));
    check("-h 打印通用帮助（含三种场景）", /先看这里：三种常见场景/.test(res.out) && /本机自用/.test(res.out) && /外网安全接入/.test(res.out));
    check(
      "-h 列全 6 个对外命令",
      ["status", "start", "restart", "stop", "web", "auth"].every((c) => new RegExp(`^  ${c} `, "m").test(res.out)),
      res.out.split("\n").filter((l) => /^  \w/.test(l)).map((l) => l.trim().split(/\s/)[0]).join(","),
    );
    check("-h 不再把 serve 当主命令列", !/^  serve /m.test(res.out));
    check("-h 说明监听地址/端口优先级", /--host\/--port > PI_HUB_HOST\/PI_HUB_PORT/.test(res.out));
    check("-h 不启动 hub", !/pi-hub listening on/.test(res.out) && res.code !== null);
  }
  // ---------- 4b2. `-v` / `--version`：只打印版本，跟端口/配置无关 ----------
  {
    const holder = await occupy();
    const busy = { env: { PI_HUB_PORT: String(holder.port) } };
    for (const flag of ["-v", "--version"]) {
      const res = await runCli([flag], busy);
      const lines = res.out.trim().split("\n");
      check(`${flag} 只打一行 pi-hub <version>`, res.code === 0 && lines.length === 1 && /^pi-hub \d+\.\d+\.\d+/.test(lines[0]), `${res.code} ${res.out.trim()}${res.err.trim()}`);
      check(`${flag} 不因端口被占而报错`, !/已被占用|listening on/.test(res.out + res.err));
    }
    const help = await runCli(["-h"], busy);
    check("-h 在端口被占时也照常打印（不撞端口）", help.code === 0 && /用法/.test(help.out) && !/已被占用/.test(help.out + help.err));
    await holder.close();
  }
  {
    const res = await runCli(["--help", "serve"]);
    check("--help serve 给单命令帮助", res.code === 0 && /用法: pi-hub serve \[--host H\] \[--port N\] \[--no-auth\]/.test(res.out));
    check("--help serve 列全三个 flag", /--host H/.test(res.out) && /--port N/.test(res.out) && /--no-auth/.test(res.out));
  }
  {
    const res = await runCli(["--help", "server"]);
    check("--help 认别名（server → serve）", res.code === 0 && /pi-hub serve —/.test(res.out));
  }
  {
    const res = await runCli(["--help", "nosuchthing"]);
    check("--help 未知目标退出码 2 且指路 -h", res.code === 2 && /用 pi-hub -h 看全部命令/.test(res.err));
  }
  {
    const res = await runCli(["tutorial", "--print"], { env: { PI_HUB_PORT: "6768" } });
    check("tutorial --print 只打印不打开浏览器", res.code === 0 && /tutorial\.html/.test(res.out));
    check("tutorial --print 给出 hub 上同一页地址", /127\.0\.0\.1:6768\/tutorial\.html/.test(res.out));
  }

  // ---------- 4c. status / start / restart / stop / auth（无 systemd 的 detach 模式） ----------
  {
    const port = await freePort();
    const env = { PI_HUB_NO_SYSTEMD: "1" };
    const args = ["--port", String(port), "--host", "127.0.0.1"];
    const stopped = await runCli(["status", ...args], { env });
    check("status 未运行 → 退出码 1 且说「未运行」", stopped.code === 1 && /未运行/.test(stopped.out), `${stopped.code} ${stopped.out.trim().split("\n")[1] ?? ""}`);
    const noArg = await runCli([], { env: { ...env, PI_HUB_PORT: String(port) } });
    check("不带参数 = status（不会再起服务）", noArg.code === 1 && /未运行/.test(noArg.out) && !/listening on/.test(noArg.out));
    const started = await runCli(["start", ...args], { env });
    check("start 起来并确认 /v1/health", started.code === 0 && /已启动/.test(started.out) && /v\d+\.\d+\.\d+/.test(started.out), `${started.code} ${started.out.trim().split("\n")[0]}`);
    const again = await runCli(["start", ...args], { env });
    check("start 幂等（已在跑只提醒一句）", again.code === 0 && /已经在跑/.test(again.out), again.out.trim().split("\n")[0]);
    const running = await runCli(["status", ...args], { env });
    check("status 运行中 → 退出码 0", running.code === 0 && /运行中/.test(running.out) && /live/.test(running.out));
    const restarted = await runCli(["restart", ...args], { env });
    check("restart 逐步报 stop/start 并确认应答", restarted.code === 0 && /ok    stop/.test(restarted.out) && /✓ 已重启并确认应答/.test(restarted.out), `${restarted.code} ${restarted.out.trim().split("\n")[0]}`);
    const auth = await runCli(["auth", ...args], { env });
    check("auth 给出 6 位配对码 + 手机该填的地址", auth.code === 0 && /配对码 \d{6}/.test(auth.out) && /App 里填地址：http:\/\/127\.0\.0\.1:\d+/.test(auth.out), auth.out.trim().split("\n")[0]);
    const tok = await runCli(["auth", "--token", ...args], { env });
    check("auth --token 只打印主令牌", tok.code === 0 && /^[A-Za-z0-9_-]{16,}$/.test(tok.out.trim()));
    const stop = await runCli(["stop", ...args], { env });
    check("stop 成功且确认端口无应答", stop.code === 0 && /已停止/.test(stop.out), stop.out.trim());
    const afterStop = await runCli(["status", ...args], { env });
    check("stop 之后 status 退出码 1", afterStop.code === 1 && /未运行/.test(afterStop.out));
    const stopAgain = await runCli(["stop", ...args], { env });
    check("stop 幂等（本来没跑也算成功）", stopAgain.code === 0 && /本来就没在跑/.test(stopAgain.out));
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

  // ---------- 5. 端口被占用：人话，不是 Node 栈 ----------
  {
    const holder = await occupy();
    const res = await runCli(["serve", "--port", String(holder.port), "--host", "127.0.0.1"]);
    const text = `${res.out}${res.err}`;
    check("占用 → 退出码 1", res.code === 1, String(res.code));
    check("占用 → 打印「端口 … 已被占用」", /端口 \d+ 已被占用/.test(res.err), res.err.trim().split("\n")[0]);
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
        res.end(JSON.stringify({ ok: true, version: "0.4.1", sessionLock: "builtin", liveSessions: 2 }));
        return;
      }
      res.writeHead(404).end();
    });
    const res = await runCli(["serve", "--port", String(holder.port), "--host", "127.0.0.1"]);
    check("占用者是 hub → 报「占用者就是另一个 pi-hub」", /占用者就是另一个 pi-hub/.test(res.err), res.err.trim().split("\n")[1] ?? "");
    check("占用者是 hub → 打印它的 URL", new RegExp(`127\\.0\\.0\\.1:${holder.port}`).test(res.err));
    check("占用者是 hub → 报版本与锁来源", /v0\.4\.1/.test(res.err) && /session lock: builtin/.test(res.err));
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
} catch (err) {
  failures += 1;
  console.error(`FAIL 测试自身异常：${err.stack ?? err.message}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures === 0 ? "cli-serve: OK" : `cli-serve: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
