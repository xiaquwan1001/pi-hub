#!/usr/bin/env node
// hub 内置会话锁（唯一实现）的跨进程互斥（gate S7 直接跑本文件）：
//   1) 锁目录命名空间：<agentDir>/session-locks/<sha256(realpath)>.lock/owner.json
//   2) 两个进程抢同一个 session 文件：一个 owned、一个 conflict（互斥不放宽）
//   3) 持有者被 SIGKILL（= hub 被 kill -9 的最坏情况）后，锁能判死并被回收
//   4) 同进程身份复用：多次取 identity 是同一份，classify 判 self（扩展 reload 不会变默认 instanceId）
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { claim, classify, identity, lockDirFor, peek, readOwner, release } from "../src/session-lock.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOCK_MODULE = path.join(HERE, "..", "src", "session-lock.mjs");
// ESM import 只认 URL：Windows 的 `D:\a\...` 会被当成 scheme（ERR_UNSUPPORTED_ESM_URL_SCHEME），
// 所以写进子脚本的一律是 file:// URL，不是裸路径。
const LOCK_MODULE_URL = pathToFileURL(LOCK_MODULE).href;

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  return ok;
};

// 逃生阀（PI_HUB_NO_SESSION_LOCK=1）在本机环境里若被设上，测的就不是锁了。
const env = { ...process.env };
delete env.PI_HUB_NO_SESSION_LOCK;
delete process.env.PI_HUB_NO_SESSION_LOCK;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-lock-fallback-"));
const agentDir = path.join(tmp, "agent");
const sessionFile = path.join(tmp, "sessions", "2026-01-01T00-00-00-000Z_abcd.jsonl");
fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
fs.writeFileSync(sessionFile, "");

// 子进程脚本：认领 → 打印结果 → 持锁 holdMs（0 = 立即退出）。
const holderScript = path.join(tmp, "holder.mjs");
fs.writeFileSync(
  holderScript,
  `import { claim, release } from ${JSON.stringify(LOCK_MODULE_URL)};
const [sessionFile, agentDir, holdMs] = process.argv.slice(2);
const res = claim(sessionFile, { agentDir, source: "holder" });
console.log(JSON.stringify({ ok: res.ok, state: res.state, reason: res.reason }));
if (!res.ok) process.exit(1);
setTimeout(() => { release(res.dir); process.exit(0); }, Number(holdMs));
`,
);

/** 读子进程打的第一行 JSON（它先打印结果再持锁，父进程据此决定下一步）。 */
function firstResult(child) {
  return new Promise((resolve, reject) => {
    let buf = "";
    let done = false;
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      const i = buf.indexOf("\n");
      if (i >= 0 && !done) {
        done = true;
        resolve(JSON.parse(buf.slice(0, i)));
      }
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (!done) reject(new Error(`child exited (${code}) without a result`));
    });
  });
}

const startHolder = (holdMs) =>
  spawn(process.execPath, [holderScript, sessionFile, agentDir, String(holdMs)], {
    stdio: ["ignore", "pipe", "inherit"],
    env,
  });

try {
  const lockDir = lockDirFor(sessionFile, { agentDir });
  check(
    "锁目录命名空间",
    /session-locks[/\\][0-9a-f]{64}\.lock$/.test(lockDir),
    lockDir,
  );

  // ---- 0) 同进程身份复用（扩展 reload / 模块重复加载不改 instanceId）
  check("identity() 多次调用是同一份", identity() === identity());
  check("classify(自己的身份) 判 self", classify(identity()).kind === "self");

  // ---- 1) 第一个进程持锁
  const holder = startHolder(60000);
  const held = await firstResult(holder);
  check("holder 拿到锁", held.ok === true && held.state === "owned", JSON.stringify(held));
  const owner = readOwner(lockDir);
  check("owner.json 记的是实际写盘进程", owner?.pid === holder.pid && owner?.source === "holder", `pid=${owner?.pid} child=${holder.pid}`);

  // ---- 2) 第二个进程抢同一会话必须 conflict（跨进程互斥）
  const contender = startHolder(0);
  const conflict = await firstResult(contender);
  await new Promise((resolve) => contender.on("exit", resolve));
  check("第二个进程被判 conflict", conflict.ok === false && conflict.state === "conflict", JSON.stringify(conflict));
  check("冲突时不覆盖持锁者", readOwner(lockDir)?.pid === holder.pid);

  // ---- 3) 持有者被 SIGKILL（没机会 release）→ 锁必须能判死并回收
  holder.kill("SIGKILL");
  await new Promise((resolve) => holder.on("exit", resolve));
  check("SIGKILL 后锁目录残留（测试前提）", fs.existsSync(lockDir));
  check("残留的锁被判 dead", peek(sessionFile, { agentDir }).state === "dead", peek(sessionFile, { agentDir }).reason);

  const reclaim = claim(sessionFile, { agentDir, source: "reclaimer" });
  check("死锁被回收并重新抢到", reclaim.ok === true && reclaim.state === "owned", `${reclaim.state}: ${reclaim.reason}`);

  // ---- 4) 自己的锁释放后回到 none
  release(reclaim.dir);
  check("release 后锁目录消失", !fs.existsSync(reclaim.dir));
  check("release 后 peek 是 none", peek(sessionFile, { agentDir }).state === "none");
} catch (err) {
  failures++;
  console.log(`FAIL ${err.message}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures === 0 ? "lock-fallback: OK" : `lock-fallback: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
