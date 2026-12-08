#!/usr/bin/env node
// 跨进程写保护 = owner 指针（会话锁退役后）：
//   1) 指针命名空间来自插件（`<agentDir>/<STATE_DIRNAME>/owners/<key>.owner.json`，hub 不再自带一套）；
//   2) 两个进程认领同一份会话：后来的那个被插件判 `owned-by-live-process`，hub 侧一律判冲突；
//   3) 主人被 SIGKILL（= 桌面崩溃 / hub 被 kill -9 的最坏情况）后，指针被判 `pid-gone`，
//      hub **fail-open**（接管 spawn / 直接写），且插件能重新认领；
//   4) 心跳过期同样算「死主可接管」；坏 JSON / 无指针都按 fail-open 处理，绝不静默变只读。
//
// 认领动作由子进程里的**插件** `tryClaimOwner` 完成 —— hub 一个字节都不写指针。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-owner-fallback-"));
const agentDir = path.join(tmp, "agent");
const sessionFile = path.join(tmp, "sessions", "2026-01-01T00-00-00-000Z_abcd.jsonl");
fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
fs.writeFileSync(sessionFile, "");

// hub 侧模块在 import 期固化 AGENT_DIR ⇒ 环境变量必须在 import 之前设。
process.env.PI_CODING_AGENT_DIR = agentDir;
const core = await import("pi-session-integrity/core");
const { readOwner, ownerPath, STATE_DIRNAME, OWNER_TTL_MS } = await import("../src/session-owner.mjs");
const { ownerConflict } = await import("../src/pi-session.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  return ok;
};

// 子进程：用插件的 `tryClaimOwner` 认领 → 打印结果 → 持住 pid（0 = 立即退出）。
const holderScript = path.join(tmp, "holder.mjs");
// Windows：动态 import 只接受 file:// URL（绝对路径 D:\… 会 ERR_UNSUPPORTED_ESM_URL_SCHEME）。
const coreUrl = pathToFileURL(path.join(ROOT, "node_modules", "pi-session-integrity", "core.mjs")).href;
fs.writeFileSync(
  holderScript,
  `const core = await import(${JSON.stringify(coreUrl)});
const [file, agentDir, holdMs] = process.argv.slice(2);
const res = core.tryClaimOwner(file, { cwd: agentDir, token: "holder-" + process.pid }, { agentDir });
console.log(JSON.stringify({ ok: res.ok, reason: res.reason ?? null, pid: res.owner?.pid ?? null }));
if (!res.ok) process.exit(1);
if (Number(holdMs) > 0) setInterval(() => {}, 1000); // 持住让 pid 活着
else process.exit(0);
`,
);

/** 读子进程第一行 JSON（它先打印结果，父进程据此决定下一步）。 */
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
  spawn(process.execPath, [holderScript, sessionFile, agentDir, String(holdMs)], { stdio: ["ignore", "pipe", "inherit"] });

try {
  const pointer = ownerPath(sessionFile);
  check(
    "指针命名空间来自插件（<agentDir>/<STATE_DIRNAME>/owners/<key>.owner.json）",
    pointer === core.ownerPath(sessionFile, { agentDir }) &&
      path.dirname(pointer) === path.join(agentDir, STATE_DIRNAME, "owners") &&
      /^[0-9a-f]+\.owner\.json$/.test(path.basename(pointer)),
    pointer,
  );

  // ---- 0) 无指针：fail-open
  check("无指针 ⇒ 不冲突（接管 spawn）", ownerConflict(sessionFile) === null);
  assert.equal(readOwner(sessionFile).reason, "no-pointer");

  // owner 指针的「活/死」判据来自 pi-session-integrity 的 /proc 取证（pid + starttime + boot_id）：
  // 非 Linux 只能 fail-open（读不到 /proc ⇒ 判死 ⇒ 接管），跨进程判活没有可验证的语义。
  // 诚实 SKIP，不假装通过；Windows 上 hub 的行为写进 README「诚实边界」。
  if (process.platform !== "linux") {
    console.log(`lock-fallback: SKIP 跨进程判活（owner 指针依赖 /proc，本平台 ${process.platform}）`);
    process.exit(failures ? 1 : 0);
  }

  // ---- 1) 桌面进程认领指针 ⇒ hub 判冲突（跨进程互斥）
  const holder = startHolder(60000);
  const held = await firstResult(holder);
  check("holder 认领成功", held.ok === true && held.pid === holder.pid, JSON.stringify(held));
  const state = readOwner(sessionFile);
  check("hub 读到活主人", state.alive === true && state.owner.pid === holder.pid && state.reason === "alive", state.reason);
  const conflict = ownerConflict(sessionFile);
  check("hub 判冲突（409 session_locked 的来源）", conflict?.owner.pid === holder.pid, JSON.stringify(conflict));

  // ---- 2) 第二个进程再认领：插件判 owned-by-live-process，指针不被覆盖
  const contender = startHolder(0);
  const second = await firstResult(contender);
  await new Promise((resolve) => contender.on("exit", resolve));
  check("第二个进程被判 owned-by-live-process", second.ok === false && second.reason === "owned-by-live-process", JSON.stringify(second));
  check("冲突时指针仍是第一个主人", readOwner(sessionFile).owner?.pid === holder.pid);

  // ---- 3) 主人被 SIGKILL ⇒ 死指针 ⇒ hub fail-open，插件可重新认领
  holder.kill("SIGKILL");
  await new Promise((resolve) => holder.on("exit", resolve));
  const dead = readOwner(sessionFile);
  check("SIGKILL 后指针残留但判死", fs.existsSync(pointer) && dead.alive === false && dead.reason === "pid-gone", dead.reason);
  check("死指针 ⇒ hub 不冲突（接管，而不是永久 409）", ownerConflict(sessionFile) === null);
  const reclaim = core.tryClaimOwner(sessionFile, { cwd: agentDir, token: "reclaimer" }, { agentDir });
  check("插件能把死指针接管回来", reclaim.ok === true, reclaim.ok ? "" : reclaim.reason);
  fs.rmSync(pointer, { force: true });

  // ---- 4) 心跳过期（主人进程活着但不再心跳）⇒ 也算可接管
  const stalePid = process.ppid; // 活着但不心跳（不是我们的子进程）
  core.tryClaimOwner(sessionFile, { pid: stalePid, cwd: agentDir, token: "stale" }, { agentDir });
  const fresh = JSON.parse(fs.readFileSync(pointer, "utf8"));
  const stale = { ...fresh, updatedAt: new Date(Date.now() - OWNER_TTL_MS - 5_000).toISOString() };
  fs.writeFileSync(pointer, `${JSON.stringify(stale, null, 2)}\n`, { mode: 0o600 });
  const staleState = readOwner(sessionFile);
  check(
    `心跳过期（> ${OWNER_TTL_MS}ms）⇒ 判死可接管`,
    staleState.alive === false && staleState.reason === "stale-heartbeat" && ownerConflict(sessionFile) === null,
    staleState.reason,
  );
  fs.rmSync(pointer, { force: true });

  // ---- 5) 坏 JSON / 坏指针 ⇒ fail-open（宁可多起一个 pi，也不静默变只读）
  fs.writeFileSync(pointer, '{"pid": 12');
  const broken = readOwner(sessionFile);
  check("坏 JSON ⇒ 不冲突（stalePointer 可接管）", broken.reason === "bad-json" && ownerConflict(sessionFile) === null, broken.reason);
  fs.writeFileSync(pointer, JSON.stringify({ v: 1, pid: 0 }));
  const badPointer = readOwner(sessionFile);
  check("坏指针（pid=0）⇒ 不冲突", badPointer.reason === "bad-pointer" && ownerConflict(sessionFile) === null, badPointer.reason);
} catch (err) {
  failures++;
  console.log(`FAIL ${err.message}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures === 0 ? "lock-fallback: OK" : `lock-fallback: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
