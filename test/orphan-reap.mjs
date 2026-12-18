#!/usr/bin/env node
/**
 * 会话子进程孤儿回收回归（P1 lane A）。
 *
 * 背景：生产 `pi-hub.service` cgroup 曾到 14.7GB 而 node 主进程 RSS 仅 182MB —— 会话被回收/结束后，
 * pi 派生的工具子进程（gradle daemon / headless 浏览器等）变成 ppid=1 的孤儿，却仍留在 hub service
 * cgroup 里。根因两条：
 *   1. 会话子进程与 hub 同进程组，`killChildTree` 在 POSIX 上只 `child.kill()` 直接子进程；
 *   2. 直接子进程自己退出（exit 事件）后 `#shutdown` 跳过 kill，后代没有任何人收。
 * 修复：会话子进程 `detached` 自成进程组（pgid=pid），回收/关闭/hub 退出时用 `process.kill(-pid)` 收整组，
 * 且子进程已退出时仍补杀整组。
 *
 * 本文件只用假会话命令（不依赖真 pi RPC / 模型），验证：
 *   A. helper 层：detached 假会话 + 孙进程 → `killChildTree` 后孙进程与进程组消失；
 *   B. LiveSession 回收（`stop("reap")`）：会话子进程与孙进程一起消失；
 *   C. 会话子进程自行退出（自然 exit）：遗留孙进程仍被 exit 回调补杀；
 *   D. hub 退出路径 `stop("shutdown", { force: true })`：忽略 SIGTERM 的孙进程也被整组 SIGKILL。
 *
 * 阴性控制（`--selftest`）：拷一份 `src/pi-spawn.mjs` 做两个坏样本（① 不杀进程组、只杀直接子进程；
 * ② 会话子进程不 detached），用同一探测断言跑，必须判红（孙进程留下）；真实实现必须为绿。
 *
 * 用法：node test/orphan-reap.mjs [--selftest]
 * 退出码：0 过 / 1 红 / 77 win32 不适用（没有进程组信号，走 taskkill /T）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { killChildTree, processGroupSpawnOptions } from "../src/pi-spawn.mjs";

const SELF = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SELF), "..");
const SELFTEST = process.argv.includes("--selftest");

if (process.platform === "win32") {
  console.log("ORPHAN-REAP: SKIP（win32 没有进程组信号，回收走 taskkill /T）");
  process.exit(77);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 进程是否还活着（僵尸进程在 /proc 里仍算存在，等 init 收尸）。 */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

/** 进程组是否还有成员（负 pid 信号探测）。 */
function groupAlive(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

async function waitFor(predicate, timeoutMs = 5000, stepMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(stepMs);
  }
  return predicate();
}

function pgidOf(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const res = spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" });
  const value = Number(String(res.stdout ?? "").trim());
  return Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * 假会话命令：拉起一个常驻孙进程，把孙进程 pid 打到 stdout 第一行，然后自己也不退出。
 * 孙进程默认响应 SIGTERM 退出（`IGNORE_TERM=1` 时忽略 SIGTERM，用来验证 force 路径）。
 */
function parentScript({ ignoreTerm = false } = {}) {
  const grandchildScript = ignoreTerm
    ? 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'
    : "setInterval(() => {}, 1000);";
  return `
const { spawn } = require("node:child_process");
const g = spawn(process.execPath, ["-e", ${JSON.stringify(grandchildScript)}], { stdio: "ignore" });
process.stdout.write(String(g.pid) + "\\n");
setInterval(() => {}, 1000);
`;
}

/**
 * 起一组「父进程 + 孙进程」，用给定 spawn 选项与 kill 实现触发回收，
 * 断言孙进程与进程组都消失。`reaped=false` 就是本回归要抓的红灯。
 */
async function runTreeProbe({ spawnOptions, killFn, parent = parentScript(), observeMs = 1500 }) {
  const detached = spawnOptions?.detached === true;
  const child = spawn(process.execPath, ["-e", parent], {
    stdio: ["ignore", "pipe", "ignore"],
    ...spawnOptions,
  });
  const childPid = child.pid;
  let grandchildPid = null;
  try {
    grandchildPid = await new Promise((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("假会话没有输出孙进程 pid")), 5000);
      child.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const line = buf.split("\n")[0].trim();
        if (!line) return;
        clearTimeout(timer);
        resolve(Number(line));
      });
      child.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    const ready = await waitFor(() => pidAlive(childPid) && pidAlive(grandchildPid), 5000);
    if (!ready) throw new Error(`假会话未就绪 child=${childPid} grandchild=${grandchildPid}`);
    const pgidBefore = pgidOf(childPid);
    const grandchildPgid = pgidOf(grandchildPid);
    killFn(child, { force: true });
    const reaped = await waitFor(() => !pidAlive(grandchildPid) && !groupAlive(childPid), observeMs);
    return {
      childPid,
      grandchildPid,
      pgidBefore,
      grandchildPgid,
      detached,
      reaped,
      sameGroupAsParent: grandchildPgid === pgidBefore,
    };
  } finally {
    // 阳性/阴性都把现场收干净：先按 pid 兜底孙进程，再按整组清理（仅当本组是自己拉起的 detached 组，
    // 否则 -pid 可能落到测试进程自己的进程组上）。
    if (Number.isInteger(grandchildPid)) {
      try {
        process.kill(grandchildPid, "SIGKILL");
      } catch {
        // 已退
      }
    }
    if (Number.isInteger(childPid)) {
      try {
        process.kill(childPid, "SIGKILL");
      } catch {
        // 已退
      }
      if (detached && pgidOf(childPid) === childPid) {
        try {
          process.kill(-childPid, "SIGKILL");
        } catch {
          // 组已退
        }
      }
    }
    await sleep(30);
  }
}

/** 假 pi（最小 RPC）：回 get_state 让 LiveSession.start() ready；同时派生一个常驻孙进程。 */
const FAKE_PI = `#!/usr/bin/env node
import fs from "node:fs";
import { spawn } from "node:child_process";
import readline from "node:readline";

if (process.argv.includes("--version")) {
  process.stdout.write("0.0.0\\n");
  process.exit(0);
}
const ignoreTerm = process.env.FAKE_PI_IGNORE_TERM === "1";
const grandchildScript = ignoreTerm
  ? 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'
  : "setInterval(() => {}, 1000);";
const grandchild = spawn(process.execPath, ["-e", grandchildScript], { stdio: "ignore" });
const pidFile = process.env.FAKE_PI_GRANDCHILD_FILE;
if (pidFile) fs.writeFileSync(pidFile, String(grandchild.pid));

const rl = readline.createInterface({ input: process.stdin });
let exitScheduled = false;
rl.on("line", (line) => {
  if (!line.trim()) return;
  let rec;
  try {
    rec = JSON.parse(line);
  } catch {
    return;
  }
  const data =
    rec.type === "get_state"
      ? { sessionFile: null, sessionName: null, model: null, messageCount: 0, isStreaming: false }
      : {};
  process.stdout.write(JSON.stringify({ type: "response", id: rec.id, success: true, data }) + "\\n");
  if (process.env.FAKE_PI_EXIT_AFTER && !exitScheduled) {
    exitScheduled = true;
    setTimeout(() => process.exit(0), Number(process.env.FAKE_PI_EXIT_AFTER));
  }
});
rl.on("close", () => process.exit(0));
setInterval(() => {}, 1000);
`;

async function readPidFile(file, timeoutMs = 5000) {
  const ok = await waitFor(() => fs.existsSync(file) && fs.readFileSync(file, "utf8").trim() !== "", timeoutMs, 30);
  if (!ok) throw new Error(`没等到孙进程 pid 文件：${file}`);
  const pid = Number(fs.readFileSync(file, "utf8").trim());
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`pid 文件内容非法：${pid}`);
  return pid;
}

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (err) {
    failures += 1;
    console.log(`FAIL ${name} — ${err.message}`);
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

// ---------- 阴性控制：坏实现必须被判红 ----------

const MUTANTS = [
  {
    name: "不杀进程组（旧行为：killChildTree 只 child.kill 直接子进程）",
    apply(source) {
      const find = `    try {\n      process.kill(-pid, signal);\n    } catch {\n      // 进程组不存在（未 detached 或已全部退出）：交给下面的直接子进程兜底\n    }\n`;
      if (source.split(find).length !== 2) throw new Error("坏样本锚点不存在/不唯一：killChildTree 组杀");
      return source.replace(find, "    // mutant: 不杀进程组（旧行为：只杀直接子进程）\n");
    },
  },
  {
    name: "会话子进程不 detached（旧 spawn：pgid = hub 自己的进程组）",
    apply(source) {
      const find = `  return { detached: platform !== "win32" };`;
      if (source.split(find).length !== 2) throw new Error("坏样本锚点不存在/不唯一：processGroupSpawnOptions");
      return source.replace(find, `  return { detached: false };`);
    },
  },
];

async function selftest() {
  const source = fs.readFileSync(path.join(REPO, "src", "pi-spawn.mjs"), "utf8");
  const baseline = await runTreeProbe({
    spawnOptions: processGroupSpawnOptions(),
    killFn: killChildTree,
  });
  if (!baseline.reaped) {
    console.error("[selftest] FAIL 真实实现没把孙进程/进程组收掉（阴性控制失去意义）");
    return 1;
  }
  console.log(
    `[selftest] OK 基线：detached=${baseline.detached} pgid=${baseline.pgidBefore} ` +
      `grandchild(pid=${baseline.grandchildPid}) pgid=${baseline.grandchildPgid} → 整组消失`,
  );
  let bad = 0;
  for (const [index, mutant] of MUTANTS.entries()) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-hub-orphan-reap-selftest-${index}-`));
    try {
      const mutated = mutant.apply(source);
      const file = path.join(dir, `pi-spawn-mutant-${index}.mjs`);
      fs.writeFileSync(file, mutated);
      const mod = await import(pathToFileURL(file).href);
      const probe = await runTreeProbe({
        spawnOptions: mod.processGroupSpawnOptions(),
        killFn: mod.killChildTree,
      });
      if (probe.reaped) {
        console.error(`[selftest] FAIL ${mutant.name} → 仍绿（孙进程/进程组被意外收掉）`);
        bad += 1;
      } else {
        console.log(
          `[selftest] OK ${mutant.name} → 红（孙进程 ${probe.grandchildPid} 仍存活 / 进程组 ${probe.childPid} 仍在）`,
        );
      }
    } catch (err) {
      console.error(`[selftest] FAIL ${mutant.name} — ${err.message}`);
      bad += 1;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  if (bad) return 1;
  console.log(`[selftest] OK ${MUTANTS.length} 类坏样本全部必红`);
  return 0;
}

// ---------- 主断言 ----------

async function main() {
  // A. helper 层：detached 假会话 + 孙进程 → killChildTree 整组回收
  await check("A. killChildTree：detached 会话的孙进程与进程组一起消失", async () => {
    const probe = await runTreeProbe({ spawnOptions: processGroupSpawnOptions(), killFn: killChildTree });
    assert(probe.detached === true, "spawn 选项没有 detached");
    assert(probe.pgidBefore === probe.childPid, `子进程不是独立组长：pgid=${probe.pgidBefore} pid=${probe.childPid}`);
    assert(probe.sameGroupAsParent, `孙进程不在子进程组：grandchild pgid=${probe.grandchildPgid}`);
    assert(probe.reaped, `回收后孙进程 ${probe.grandchildPid} 或进程组 ${probe.childPid} 仍存活`);
  });

  // B/C/D 走真实 LiveSession（最小假 pi，不依赖真 RPC 服务）
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-orphan-reap-"));
  process.on("exit", () => {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });
  process.env.PI_HUB_CONFIG_DIR = path.join(tmp, "config");
  process.env.PI_HUB_UPLOAD_DIR = path.join(tmp, "uploads");
  process.env.PI_CODING_AGENT_SESSION_DIR = path.join(tmp, "sessions");
  for (const key of ["PI_HUB_CONFIG_DIR", "PI_HUB_UPLOAD_DIR", "PI_CODING_AGENT_SESSION_DIR"]) {
    fs.mkdirSync(process.env[key], { recursive: true });
  }
  const fakePi = path.join(tmp, "fake-pi.mjs");
  fs.writeFileSync(fakePi, FAKE_PI);
  fs.chmodSync(fakePi, 0o755);
  process.env.PI_HUB_PI_BIN = fakePi;
  delete process.env.FAKE_PI_EXIT_AFTER;
  delete process.env.FAKE_PI_IGNORE_TERM;
  process.env.FAKE_PI_GRANDCHILD_FILE = path.join(tmp, "grandchild-1.pid");
  const { LiveSession } = await import(pathToFileURL(path.join(REPO, "src", "pi-session.mjs")).href);

  // B. 会话回收 stop("reap")：孙进程一起消失
  const s1 = new LiveSession({ id: "orphan-reap-b", cwd: tmp, name: null, log: () => {} });
  try {
    await s1.start();
    const childPid = s1.child.pid;
    const grandchildPid = await readPidFile(process.env.FAKE_PI_GRANDCHILD_FILE);
    await check("B. 会话回收（stop reap）：会话子进程与孙进程一起消失", async () => {
      assert(pidAlive(childPid) && pidAlive(grandchildPid), "假会话/孙进程未启动");
      assert(pgidOf(childPid) === childPid, `会话子进程不是独立组长：pgid=${pgidOf(childPid)} pid=${childPid}`);
      assert(pgidOf(grandchildPid) === childPid, `孙进程不在会话子进程组：pgid=${pgidOf(grandchildPid)}`);
      s1.stop("reap");
      const gone = await waitFor(() => !pidAlive(grandchildPid) && !pidAlive(childPid) && !groupAlive(childPid), 5000);
      assert(gone, `回收后仍有残留：child=${pidAlive(childPid)} grandchild=${pidAlive(grandchildPid)}`);
    });
  } finally {
    s1.stop("shutdown", { force: true });
  }

  // C. 会话子进程自行退出（自然 exit）后，遗留孙进程仍被 exit 回调补杀
  process.env.FAKE_PI_GRANDCHILD_FILE = path.join(tmp, "grandchild-2.pid");
  process.env.FAKE_PI_EXIT_AFTER = "120";
  const s2 = new LiveSession({ id: "orphan-reap-c", cwd: tmp, name: null, log: () => {} });
  try {
    await s2.start();
    const grandchildPid = await readPidFile(process.env.FAKE_PI_GRANDCHILD_FILE);
    await check("C. 会话子进程自然退出：遗留孙进程仍被整组补杀", async () => {
      assert(pidAlive(grandchildPid), "孙进程未启动");
      const gone = await waitFor(() => s2.closed && s2.childExited && !pidAlive(grandchildPid), 5000);
      assert(gone, `自然退出后孙进程 ${grandchildPid} 仍存活（closed=${s2.closed} childExited=${s2.childExited}）`);
    });
  } finally {
    s2.stop("shutdown", { force: true });
  }
  delete process.env.FAKE_PI_EXIT_AFTER;

  // D. hub 退出路径（force）：忽略 SIGTERM 的孙进程也被整组 SIGKILL
  process.env.FAKE_PI_GRANDCHILD_FILE = path.join(tmp, "grandchild-3.pid");
  process.env.FAKE_PI_IGNORE_TERM = "1";
  const s3 = new LiveSession({ id: "orphan-reap-d", cwd: tmp, name: null, log: () => {} });
  try {
    await s3.start();
    const childPid = s3.child.pid;
    const grandchildPid = await readPidFile(process.env.FAKE_PI_GRANDCHILD_FILE);
    await check("D. hub 退出路径（stop shutdown force）：忽略 SIGTERM 的孙进程也被整组收掉", async () => {
      assert(pidAlive(childPid) && pidAlive(grandchildPid), "假会话/孙进程未启动");
      s3.stop("shutdown", { force: true });
      const gone = await waitFor(() => !pidAlive(grandchildPid) && !pidAlive(childPid) && !groupAlive(childPid), 1500);
      assert(gone, `force 后仍有残留：child=${pidAlive(childPid)} grandchild=${pidAlive(grandchildPid)}`);
    });
  } finally {
    s3.stop("shutdown", { force: true });
  }
  delete process.env.FAKE_PI_IGNORE_TERM;
  await sleep(50);
}

if (SELFTEST) {
  const rc = await selftest();
  process.exit(rc === 0 ? 0 : 1);
}

try {
  await main();
} finally {
  // 让 unref 的 3s 强制回收定时器不拖住测试退出；孙进程已同步 SIGKILL，不会留下孤儿。
  await sleep(50);
}

console.log(failures ? `\nORPHAN-REAP: FAIL (${failures})` : "\nORPHAN-REAP: OK");
process.exit(failures ? 1 : 0);
