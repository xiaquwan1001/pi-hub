#!/usr/bin/env node
/**
 * `pi-hub stop --port` 的两道守卫（backlog-r1 C lane）：
 *   1) pidfile 身份：pidfile 里的 pid 已被别的进程复用 ⇒ **绝不发信号**、清 pidfile、exit 1 说人话。
 *      证据有两条：`pidStart`（/proc/<pid>/stat 第 22 字段）比对；老 pidfile 没有 pidStart 时用
 *      进程启动时间与 `startedAt` 比对（偏差 > 120 s 视为复用）。拿不到进程启动时间就按旧行为。
 *   2) systemd 归属兜底：`--port`（只认 pidfile）且 systemd 不可用时，若 /proc/<pid>/cgroup 落在
 *      pi-hub*.service 里、cmdline 又是 serve ⇒ 认成 systemd 管的，拒杀并指路不带 --port 的 stop。
 *
 * 每个坏样本都配一句「进程仍存活」的断言：守卫的价值就是那一次不该发的信号没发出去。
 * G5：「pidfile 过期」对 `stop` 是失败（exit 1），对 `restart` 不是 —— 过期凭据已清，起新实例是安全的。
 * procfs 用 `PI_HUB_PROC_ROOT` 指到临时假目录（真机没法把随便一个进程塞进 pi-hub.service 的 cgroup）。
 * 退出码：0=全过 1=有失败。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const BIN = path.join(ROOT, "bin", "pi-hub.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-stop-guard-"));

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

/** 拿一个「现在空着」的端口（先占一下再放掉）。 */
function freePort() {
  return new Promise((resolve) => {
    const server = http.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.closeAllConnections?.();
      server.close(() => resolve(port));
    });
  });
}

/** 跑一次 CLI（带 20 s 硬超时；输出全收）。 */
function runCli(args, { env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: tmp,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
    child.stdout.on("data", (b) => (out += b));
    child.stderr.on("data", (b) => (err += b));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out, err, text: `${out}${err}` });
    });
  });
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

/** 一个无关的存活进程（不是 hub、cmdline 里没有 serve）。 */
function spawnBystander() {
  return spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
}

async function killBystander(child) {
  child.kill("SIGKILL");
  await new Promise((resolve) => (child.exitCode !== null || child.signalCode ? resolve() : child.once("close", resolve)));
}


/**
 * 在假 procfs 里造一个进程目录：`stat`（含 ppid）、`comm`、`cmdline`、`cgroup`。
 * `ppid` 通常是另一个假进程（user manager 或 hub 的 serve）——守卫现在要读父进程。
 */
function fakeProc(procRoot, pid, { ppid = 1, comm = "node", cmdline = [], cgroup = "" } = {}) {
  const dir = path.join(procRoot, String(pid));
  fs.mkdirSync(dir, { recursive: true });
  // 从最后一个 ")" 之后切：下标 0=state、1=ppid、…、19=starttime
  const tail = ["S", ppid, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1234];
  fs.writeFileSync(path.join(dir, "stat"), `${pid} (${comm}) ${tail.join(" ")}\n`);
  fs.writeFileSync(path.join(dir, "comm"), `${comm}\n`);
  fs.writeFileSync(path.join(dir, "cmdline"), cmdline.map((a) => `${a}\0`).join(""));
  if (cgroup) fs.writeFileSync(path.join(dir, "cgroup"), cgroup);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

try {
  if (process.platform !== "linux") {
    console.log(`SKIP cli-stop-guard（需要 /proc；当前 ${process.platform}）`);
    process.exit(0);
  }

  // ---------- G1. pidfile 的 pid 被复用（pidStart 不符）⇒ 拒杀 + 清 pidfile ----------
  {
    const cfg = path.join(tmp, "cfg-pidstart");
    fs.mkdirSync(cfg, { recursive: true });
    const port = await freePort();
    const target = spawnBystander();
    try {
      const pidfile = path.join(cfg, `hub-${port}.json`);
      // pidStart 故意给错（真实 hub 退了、pid 被这个无关进程拿走的情形）
      fs.writeFileSync(
        pidfile,
        JSON.stringify({ pid: target.pid, port, host: "127.0.0.1", startedAt: new Date().toISOString(), pidStart: 4242 }),
      );
      const res = await runCli(["stop", "--port", String(port)], {
        env: { PI_HUB_CONFIG_DIR: cfg, PI_HUB_NO_SYSTEMD: "1" },
      });
      check("pidStart 不符 → stop --port exit 1", res.code === 1, `${res.code} ${res.text.trim().split("\n")[0]}`);
      check("pidStart 不符 → 说人话「pidfile 过期（pid 已被复用）」", /pidfile 过期（pid 已被复用）/.test(res.text), res.text.trim().split("\n")[0]);
      check("pidStart 不符 → 无关进程仍存活（一个信号都没发）", alive(target.pid), `pid ${target.pid}`);
      check("pidStart 不符 → pidfile 已清", !fs.existsSync(pidfile), pidfile);
    } finally {
      await killBystander(target);
    }
  }

  // ---------- G2. 老 pidfile 没有 pidStart，靠 startedAt 比对（1 小时前 ⇒ 复用）----------
  {
    const cfg = path.join(tmp, "cfg-startedat");
    fs.mkdirSync(cfg, { recursive: true });
    const port = await freePort();
    const target = spawnBystander();
    try {
      const pidfile = path.join(cfg, `hub-${port}.json`);
      fs.writeFileSync(
        pidfile,
        JSON.stringify({ pid: target.pid, port, host: "127.0.0.1", startedAt: new Date(Date.now() - 3600_000).toISOString() }),
      );
      const res = await runCli(["stop", "--port", String(port)], {
        env: { PI_HUB_CONFIG_DIR: cfg, PI_HUB_NO_SYSTEMD: "1" },
      });
      check("startedAt 差 1h → stop --port exit 1", res.code === 1, `${res.code} ${res.text.trim().split("\n")[0]}`);
      check("startedAt 差 1h → 报 pidfile 过期（pid 已被复用）", /pidfile 过期（pid 已被复用）/.test(res.text), res.text.trim().split("\n")[0]);
      check("startedAt 差 1h → 无关进程仍存活", alive(target.pid), `pid ${target.pid}`);
      check("startedAt 差 1h → pidfile 已清", !fs.existsSync(pidfile), pidfile);
    } finally {
      await killBystander(target);
    }
  }

  // ---------- G3. 阴性控制：真实临时实例仍能正常停（守卫不误杀合法停服）----------
  {
    const cfg = path.join(tmp, "cfg-real");
    const port = await freePort();
    const env = { PI_HUB_CONFIG_DIR: cfg, PI_HUB_NO_SYSTEMD: "1" };
    const started = await runCli(["start", "--port", String(port), "--host", "127.0.0.1"], { env });
    check("临时实例起得来（阴性控制前置）", started.code === 0, `${started.code} ${started.err.trim().split("\n")[0]}`);
    const pidfile = path.join(cfg, `hub-${port}.json`);
    const info = readJson(pidfile);
    check(
      "pidfile 带 pidStart（/proc/<pid>/stat 第 22 字段，正整数）",
      Number.isInteger(info?.pidStart) && info.pidStart > 0,
      JSON.stringify(info),
    );
    check("pidfile 保留既有 pid/port/host/startedAt", Number.isInteger(info?.pid) && info?.port === port && Boolean(info?.startedAt), JSON.stringify(info));
    const stopped = await runCli(["stop", "--port", String(port)], { env });
    check("真实实例 stop --port 仍 exit 0 且报已停止", stopped.code === 0 && /已停止/.test(stopped.out), `${stopped.code} ${stopped.text.trim().split("\n")[0]}`);
    check("真实实例停掉后进程消失", info?.pid ? !alive(info.pid) : false, `pid ${info?.pid}`);
    check("真实实例停掉后 pidfile 已清", !fs.existsSync(pidfile), pidfile);
  }

  // ---------- G4. systemd 归属兜底：cgroup 在 pi-hub.service 里 ⇒ 拒杀并指路 ----------
  {
    const cfg = path.join(tmp, "cfg-cgroup-owned");
    fs.mkdirSync(cfg, { recursive: true });
    const port = await freePort();
    const target = spawnBystander();
    try {
      const procRoot = path.join(tmp, "fake-proc-cgroup");
      // service 主进程：父进程是 systemd --user（这才是「systemd 管着」的真判据）
      fakeProc(procRoot, 9001, { ppid: 1, comm: "systemd", cmdline: ["/usr/lib/systemd/systemd", "--user"] });
      fakeProc(procRoot, target.pid, {
        ppid: 9001,
        comm: "node",
        cmdline: ["/usr/bin/node", "/home/u/pi-hub/bin/pi-hub.mjs", "serve", "--port", String(port)],
        cgroup: "0::/user.slice/user-1000.slice/user@1000.service/app.slice/pi-hub.service\n",
      });
      const pidfile = path.join(cfg, `hub-${port}.json`);
      // 没有 pidStart / startedAt ⇒ 身份核查无证据，走 systemd 归属兜底这条新路
      fs.writeFileSync(pidfile, JSON.stringify({ pid: target.pid, port, host: "127.0.0.1" }));
      const res = await runCli(["stop", "--port", String(port)], {
        env: { PI_HUB_CONFIG_DIR: cfg, PI_HUB_NO_SYSTEMD: "1", PI_HUB_PROC_ROOT: procRoot },
      });
      check("cgroup 命中 pi-hub.service（systemd 不可用）→ exit 1", res.code === 1, `${res.code} ${res.text.trim().split("\n")[0]}`);
      check("cgroup 命中 → 说「systemd 管的实例」", /systemd 管的实例/.test(res.text), res.text.trim().split("\n")[0]);
      check("cgroup 命中 → 指路「不带 --port 的 pi-hub stop」", /不带 --port/.test(res.text) && /pi-hub stop/.test(res.text), res.text.trim().split("\n").slice(0, 2).join(" | "));
      check("cgroup 命中 → 该进程仍存活", alive(target.pid), `pid ${target.pid}`);
      check("cgroup 命中 → pidfile 保留（不是过期凭据，别替用户清）", fs.existsSync(pidfile), pidfile);
    } finally {
      await killBystander(target);
    }
  }
  // ---------- G4b. 同 cgroup、ppid 也是 manager，但 pidfile 身份可核实 ⇒ **不再**拒杀 ----------
  // 回归：hub 自己的会话与 detach 的临时实例都在 pi-hub.service 的 cgroup 里、ppid 都是 systemd --user，
  // 旧判据只看 cgroup 就把它们全拒了（会话内 stop --port 不可用 + 测试临时实例漏 serve）。
  // 可核实的 pidStart 只可能由本 hub 写出（systemd 路径从不写 pidfile）⇒ 放行。
  {
    const cfg = path.join(tmp, "cfg-cgroup-session-child");
    fs.mkdirSync(cfg, { recursive: true });
    const port = await freePort();
    const target = spawnBystander();
    try {
      const procRoot = path.join(tmp, "fake-proc-cgroup-child");
      // 真实形态：`start --port` detach 双 fork 后被 user manager 收养 ⇒ 父进程就是 systemd --user，
      // 与真 systemd 主进程**无法用 cgroup/ppid 区分**（2026-12-10 实测 PPID=2170）。
      fakeProc(procRoot, 9002, { ppid: 1, comm: "systemd", cmdline: ["/usr/lib/systemd/systemd", "--user"] });
      fakeProc(procRoot, target.pid, {
        ppid: 1,
        comm: "node",
        cmdline: ["/usr/bin/node", "/home/u/pi-hub/bin/pi-hub.mjs", "serve", "--port", String(port)],
        cgroup: "0::/user.slice/user-1000.slice/user@1000.service/app.slice/pi-hub.service\n",
      });
      const pidfile = path.join(cfg, `hub-${port}.json`);
      // 本 hub 自己写的 pidfile ⇒ 带 pidStart（与假 procfs 的 stat 对齐：1234）⇒ 身份可核实
      fs.writeFileSync(pidfile, JSON.stringify({ pid: target.pid, port, host: "127.0.0.1", pidStart: 1234 }));
      const res = await runCli(["stop", "--port", String(port)], {
        env: { PI_HUB_CONFIG_DIR: cfg, PI_HUB_NO_SYSTEMD: "1", PI_HUB_PROC_ROOT: procRoot },
      });
      check("临时实例（同 cgroup、ppid=manager 但 pidStart 可核实）→ stop --port exit 0", res.code === 0, `${res.code} ${res.text.trim().split("\n")[0]}`);
      check("临时实例 → 真的停掉了（没被 systemd 兜底挡住）", !alive(target.pid), `pid ${target.pid}`);
      check("临时实例 → pidfile 已清", !fs.existsSync(pidfile), pidfile);
    } finally {
      await killBystander(target);
    }
  }
  // ---------- G5. restart --port 遇过期 pidfile ⇒ 不该单次失败（停不了活实例 ≠ 起不来新实例）----------
  {
    const cfg = path.join(tmp, "cfg-restart-stale");
    fs.mkdirSync(cfg, { recursive: true });
    const port = await freePort();
    const env = { PI_HUB_CONFIG_DIR: cfg, PI_HUB_NO_SYSTEMD: "1" };
    const target = spawnBystander();
    let restartedPid = null;
    try {
      const pidfile = path.join(cfg, `hub-${port}.json`);
      // pid 已被复用：pidfile 指向这个无关进程，pidStart 对不上 ⇒ stop 判 stalePidfile
      fs.writeFileSync(
        pidfile,
        JSON.stringify({ pid: target.pid, port, host: "127.0.0.1", startedAt: new Date().toISOString(), pidStart: 4242 }),
      );
      const res = await runCli(["restart", "--port", String(port), "--host", "127.0.0.1"], { env });
      restartedPid = readJson(pidfile)?.pid ?? null;
      check("restart --port 遇过期 pidfile → exit 0", res.code === 0, `${res.code} ${res.text.trim().split("\n").slice(0, 3).join(" | ")}`);
      check("restart --port 遇过期 pidfile → stop 步骤记 ok", /ok\s+stop\s/.test(res.text), res.text.trim().split("\n").slice(0, 3).join(" | "));
      check("restart --port 遇过期 pidfile → 无关进程仍存活", alive(target.pid), `pid ${target.pid}`);
      check(
        "restart --port 遇过期 pidfile → 旧凭据被清、pidfile 重写成新实例",
        Number.isInteger(restartedPid) && restartedPid !== target.pid && alive(restartedPid),
        `pidfile pid ${restartedPid}（无关进程 ${target.pid}）`,
      );
    } finally {
      if (restartedPid) await runCli(["stop", "--port", String(port)], { env });
      await killBystander(target);
    }
  }
} catch (err) {
  failures += 1;
  console.error(`FAIL 测试自身异常：${err.stack ?? err.message}`);
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (err) {
    console.log(`WARN 临时目录清理失败（不影响结论）：${err.code ?? err.message} ${tmp}`);
  }
}

console.log(failures === 0 ? "cli-stop-guard: OK" : `cli-stop-guard: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
