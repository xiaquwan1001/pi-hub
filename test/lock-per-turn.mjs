#!/usr/bin/env node
// 写保护语义（会话锁退役后）：真源是 `pi-session-integrity` 的 **owner 指针**，hub 不持锁/不抢锁/不释放。
//
// 2026-12-08 起（mobile-r14 #3）：hub 自带的 mkdir 锁实现已删（连同它的锁目录协议），判据只剩插件写的指针：
//   1) spawn 前有活主人（不是本进程/本会话的子进程）⇒ 409 session_locked，不 spawn；
//   2) 写命令前再做一次同样的检查；只读命令（手机轮询）永远不检查；
//   3) 回合结束（agent_settled）/ 停会话 / rekey 都不动指针 —— 指针是插件的是非题，不是 hub 的租约；
//   4) 无指针 / 死指针（pid 没了）⇒ fail-open（接管 spawn 或直接写），绝不静默变只读。
//
// 不 spawn 真 pi、不联网：假 child（EventEmitter + 可写 stdin），夹具用插件自己的 `tryClaimOwner` 造。
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const AGENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-owner-per-turn-"));
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
process.env.PI_HUB_ATTACH = "off"; // 本文件直测 LiveSession，不经 Registry 的 attach 分支

const { LiveSession, ownerConflict } = await import("../src/pi-session.mjs");
const { ownerPath } = await import("../src/session-owner.mjs");
const core = await import("pi-session-integrity/core");

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SELF = process.pid;
/** 一个**真的活着**的进程（父进程）扮演「桌面 pi」。 */
const LIVE_PID = process.ppid;

let pass = 0;
let fail = 0;
function test(name, fn) {
  try {
    const out = fn();
    if (out && typeof out.then === "function") throw new Error("test() 只收同步用例，异步用 awaitTest");
    pass++;
    console.log(`PASS ${name}`);
  } catch (err) {
    fail++;
    console.log(`FAIL ${name}\n     ${err.message}`);
  }
}
async function awaitTest(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`PASS ${name}`);
  } catch (err) {
    fail++;
    console.log(`FAIL ${name}\n     ${err.message}`);
  }
}

const sessionFile = path.join(AGENT_DIR, "sess.jsonl");
fs.writeFileSync(sessionFile, "");
const pointer = ownerPath(sessionFile);

/**
 * 写一份 owner 指针：用插件的 `tryClaimOwner`（目录 / key / 字段表 / starttime 全由它算）。
 * 先摘旧指针，所以每个用例都从「干净的一页」开始。
 * @param {number} pid 指针里的主人进程
 * @param {string} [file]
 */
function writePointer(pid, file = sessionFile) {
  fs.rmSync(ownerPath(file), { force: true });
  const claim = core.tryClaimOwner(file, { pid, cwd: AGENT_DIR, token: "fixture-token" }, { agentDir: AGENT_DIR });
  assert.equal(claim.ok, true, `tryClaimOwner 失败：${claim.reason ?? "?"}`);
  return claim.owner;
}
const dropPointer = (file = sessionFile) => {
  fs.rmSync(ownerPath(file), { force: true });
  fs.rmSync(ownerPath(file).replace(/\.owner\.json$/, ".owner.json.tmp"), { force: true });
};
const pointerExists = (file = sessionFile) => fs.existsSync(ownerPath(file));

/** 假 pi 子进程：stdin 只记录写入（不真跑 pi），stdout 由用例喂 RPC 行。 */
function makeSession({ childPid } = {}) {
  const s = new LiveSession({ id: "s1", cwd: AGENT_DIR, sessionFile });
  const child = new EventEmitter();
  child.pid = Number.isInteger(childPid) ? childPid : SELF;
  const written = [];
  child.stdin = { writable: true, destroyed: false, on: () => {}, write: (line) => written.push(String(line)) };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  s.child = child;
  s.childExited = true; // 关会话时别按 pid 发信号（没真的 spawn）
  return { session: s, written };
}

/** 发一条会挂起的命令（没人回 response）；返回值 = 同步抛出的错误（或 null）。 */
function fire(session, type, payload = {}) {
  let error = null;
  try {
    session.command(type, payload).catch(() => {});
  } catch (err) {
    error = err;
  }
  return error;
}

// ---------------------------------------------------------------- 1) 冲突判定矩阵
test("无指针 ⇒ 不冲突（fail-open 到 spawn）", () => {
  dropPointer();
  assert.equal(ownerConflict(sessionFile), null);
  assert.equal(core.readOwner(sessionFile, { agentDir: AGENT_DIR }), null, "前提：确实没有指针");
});

test("活主人（别的进程）⇒ 冲突，reason=alive", () => {
  writePointer(LIVE_PID);
  const conflict = ownerConflict(sessionFile);
  assert.ok(conflict, "活主人必须判冲突");
  assert.equal(conflict.owner.pid, LIVE_PID);
  assert.equal(conflict.reason, "alive");
});

test("死指针（pid 已消失）⇒ 不冲突，可接管", () => {
  writePointer(999_999);
  assert.equal(ownerConflict(sessionFile), null);
});

test("指针就是本进程 ⇒ 不冲突（hub 自己起的子进程 / 自测夹具）", () => {
  writePointer(SELF);
  assert.equal(ownerConflict(sessionFile), null);
});

test("指针是本会话的 pi 子进程 ⇒ 不冲突（owner.pid === childPid）", () => {
  writePointer(LIVE_PID);
  assert.equal(ownerConflict(sessionFile, { childPid: LIVE_PID }), null);
});

// ---------------------------------------------------------------- 2) spawn 前的检查
await awaitTest("spawn 前有活主人 ⇒ 409 session_locked，且不 spawn", async () => {
  writePointer(LIVE_PID);
  const session = new LiveSession({ id: "s-pre", cwd: AGENT_DIR, sessionFile });
  await assert.rejects(
    () => session.start(),
    (err) => {
      assert.equal(err.statusCode, 409, `statusCode=${err.statusCode}`);
      assert.equal(err.code, "session_locked", `code=${err.code}`);
      assert.match(err.message, /正被另一个 pi 进程写/);
      return true;
    },
  );
  assert.equal(session.child, null, "预检查失败时不许留下 pi 子进程");
  dropPointer();
});

// ---------------------------------------------------------------- 3) 写命令前
test("写命令前有活主人 ⇒ 409 session_locked，且这条命令没写进 pi stdin", () => {
  writePointer(LIVE_PID);
  const { session, written } = makeSession();
  const err = fire(session, "prompt", { message: "hi" });
  assert.ok(err, "被桌面占着时必须抛错，不能无锁写");
  assert.equal(err.statusCode, 409);
  assert.equal(err.code, "session_locked");
  assert.equal(written.length, 0, "409 之后不许把命令写进 stdin");
});

test("hub 不写指针：放行的写命令之后指针仍是插件那份（pid 不变）", () => {
  writePointer(LIVE_PID);
  const { session } = makeSession({ childPid: LIVE_PID });
  assert.equal(fire(session, "prompt", { message: "ok" }), null);
  const record = JSON.parse(fs.readFileSync(pointer, "utf8"));
  assert.equal(record.pid, LIVE_PID, "hub 不得改写/认领指针");
  assert.equal(record.token, "fixture-token", "hub 不得覆盖插件写的记录");
});

test("只读命令不检查 owner（手机端轮询不被桌面挡住）", () => {
  writePointer(LIVE_PID);
  const { session } = makeSession();
  for (const type of ["get_state", "get_messages", "get_session_stats", "get_entries", "get_available_thinking_levels", "export_html"]) {
    assert.equal(fire(session, type), null, `${type} 不该抛（只读命令不碰写保护）`);
  }
  // 写命令对照：同样的环境必须 409，否则上面那组「不抛」就没有意义
  assert.equal(fire(session, "prompt", { message: "x" })?.code, "session_locked");
});

// ---------------------------------------------------------------- 4) 不再有「回合结束让锁」
test("agent_settled 不动指针（hub 没有租约可让）", () => {
  writePointer(LIVE_PID);
  const { session } = makeSession({ childPid: LIVE_PID });
  fire(session, "prompt", { message: "hi" });
  const feed = (rec) => session.onStdout(Buffer.from(`${JSON.stringify(rec)}\n`));
  feed({ type: "agent_start" });
  feed({ type: "agent_settled" });
  assert.ok(pointerExists(), "settled 之后指针必须原样在（删它的是插件，不是 hub）");
  assert.equal(JSON.parse(fs.readFileSync(pointer, "utf8")).pid, LIVE_PID);
});

test("stop() / rekey() 都不删别人的指针", () => {
  writePointer(LIVE_PID);
  const { session } = makeSession({ childPid: LIVE_PID });
  session.rekey({ id: "s2", sessionFile, name: null, cwd: AGENT_DIR });
  assert.ok(pointerExists(), "rekey 不许动指针");
  session.stop("test");
  assert.ok(pointerExists(), "stop 不许动指针");
});

// ---------------------------------------------------------------- 5) 坏样本自证
// 把判活改成恒 null（= 永远不冲突）⇒ 「409 session_locked」那组断言必须红。
const probe = path.join(AGENT_DIR, "probe");
fs.cpSync(path.join(ROOT, "src"), path.join(probe, "src"), { recursive: true });
const hubModules = path.join(ROOT, "node_modules");
if (fs.existsSync(hubModules)) fs.symlinkSync(hubModules, path.join(probe, "node_modules"), "dir");
const probeRunner = path.join(probe, "probe-runner.mjs");
fs.writeFileSync(
  probeRunner,
  `import { EventEmitter } from "node:events";
import { LiveSession } from "./src/pi-session.mjs";
import { ownerPath } from "./src/session-owner.mjs";
const file = process.argv[2];
const session = new LiveSession({ id: "probe", cwd: process.cwd(), sessionFile: file });
const child = new EventEmitter();
child.pid = process.pid;
child.stdin = { writable: true, destroyed: false, on: () => {}, write: () => true };
child.stdout = new EventEmitter();
child.stderr = new EventEmitter();
child.kill = () => {};
session.child = child;
session.childExited = true;
try {
  session.command("prompt", { message: "x" }).catch(() => {});
  console.log("NOT BLOCKED");
  process.exit(1);
} catch (err) {
  console.log(err.code === "session_locked" ? "BLOCKED" : "WRONG CODE " + err.code);
  process.exit(err.code === "session_locked" ? 0 : 2);
}
`,
);
const runProbe = () =>
  spawnSync(process.execPath, [probeRunner, sessionFile], {
    cwd: probe,
    env: { ...process.env, PI_CODING_AGENT_DIR: AGENT_DIR, PI_HUB_ATTACH: "off" },
    encoding: "utf8",
    timeout: 30_000,
  });

test("坏样本自证：基线（真源码）活主人必须拦住写命令", () => {
  writePointer(LIVE_PID);
  const run = runProbe();
  assert.equal(run.status, 0, `probe exit=${run.status} ${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /BLOCKED/);
});

test("坏样本自证：把冲突判定改成恒 null ⇒ 这次写命令不再 409（断言必红）", () => {
  writePointer(LIVE_PID);
  const target = path.join(probe, "src", "pi-session.mjs");
  const original = fs.readFileSync(target, "utf8");
  const mutated = original.replace("  if (!sessionFile) return null;\n", "  return null;\n");
  assert.notEqual(mutated, original, "坏样本没改到任何一行（锚点漂了，这条自证会变成恒绿）");
  fs.writeFileSync(target, mutated);
  try {
    const run = runProbe();
    assert.notEqual(run.status, 0, `判定恒 null 时 probe 仍拦住：${run.stdout}`);
    assert.match(run.stdout, /NOT BLOCKED/);
  } finally {
    fs.writeFileSync(target, original);
  }
});

dropPointer();
fs.rmSync(AGENT_DIR, { recursive: true, force: true });
console.log(fail === 0 ? `owner-per-turn: OK (${pass} passed)` : `owner-per-turn: ${fail} FAILURE(S)`);
process.exit(fail === 0 ? 0 : 1);
