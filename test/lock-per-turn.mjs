#!/usr/bin/env node
// hub 的「按轮持锁」：会话常驻、锁不常驻。
//
// 2026-12-05 实机反馈：桌面 TUI 一打开 hub 的会话就弹「正被 pi-hub 使用（在线但空闲）」——
// 因为 hub 从 spawn 认领一次就攥到进程退出，手机端只是偶尔来一句，其余时间它一直占着会话。
// 现在的语义（与 paseo 托管同一套）：
//   1) spawn / 续会话时先认领（覆盖 spawn→get_state 那段 pi 自己写元数据的窗口），owner 带 idleYield；
//   2) 回合结束（agent_settled）立即让锁 ⇒ 空闲的 hub 不占会话；
//   3) 下一次写会话（prompt / steer / 改模型…）前重新认领；桌面这时占着就 409 session_locked；
//   4) 只读命令（get_state / get_messages / get_entries…）永远不抢锁，手机端轮询不会被桌面挡住。
//
// 不 spawn pi、不联网：假 child（EventEmitter + 可写 stdin），事件走真实 #onStdout 解析路径。
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const AGENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-lock-per-turn-"));
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
delete process.env.PI_SESSION_LOCK;
delete process.env.PI_HUB_NO_SESSION_LOCK;

const { LiveSession } = await import("../src/pi-session.mjs");
const { lockDirFor } = await import("../src/session-lock.mjs");

let pass = 0;
let fail = 0;
function test(name, fn) {
  try {
    fn();
    pass++;
    console.log(`PASS ${name}`);
  } catch (err) {
    fail++;
    console.log(`FAIL ${name}\n     ${err.message}`);
  }
}

const sessionFile = path.join(AGENT_DIR, "sess.jsonl");
fs.writeFileSync(sessionFile, "");
const lockDir = lockDirFor(sessionFile);

/** 假 pi 子进程：stdin 可写（写进去的记录直接丢掉），stdout 由用例喂 RPC 行。 */
function makeSession() {
  reset();
  const s = new LiveSession({ id: "s1", cwd: AGENT_DIR, sessionFile });
  const child = new EventEmitter();
  child.pid = process.pid; // 写者 = 本进程：classify 一定判 live
  child.stdin = { writable: true, destroyed: false, on: () => {}, write: () => true };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  s.child = child;
  s.childExited = true; // 关会话时别再按 pid 发信号（我们没真的 spawn）
  return { session: s, child };
}

const owner = () =>
  fs.existsSync(path.join(lockDir, "owner.json")) ? JSON.parse(fs.readFileSync(path.join(lockDir, "owner.json"), "utf8")) : null;
const rid = () => (fs.existsSync(lockDir) ? fs.readdirSync(lockDir).join(",") : "");

/** 喂一行假 RPC 事件（走真实的 onStdout → normalizeEvent → #route 路径）。 */
function feed(session, rec) {
  session.onStdout(Buffer.from(`${JSON.stringify(rec)}\n`));
}

/** 每个用例从「没有锁」开始（同一 sessionFile，锁目录是共享的）。 */
function reset() {
  fs.rmSync(lockDir, { recursive: true, force: true });
}

/** 发一条不会等到 response 的命令（没人回 response；锁副作用在写之前同步发生）。 */
function fireAndForget(session, type, payload = {}) {
  let error = null;
  let promise = null;
  try {
    promise = session.command(type, payload);
  } catch (err) {
    error = err;
  }
  if (promise) promise.catch(() => {}); // response 永远不来 ⇒ 挂起的 promise 不算失败
  return error;
}

test("写命令前认领锁，owner 带 source=pi-hub / idleYield / 写者 pid", () => {
  const { session } = makeSession();
  assert.equal(fireAndForget(session, "prompt", { message: "hi" }), null);
  assert.ok(fs.existsSync(lockDir), "prompt 之前应已认领");
  const o = owner();
  assert.equal(o.source, "pi-hub");
  assert.equal(o.idleYield, true, "要声明「回合结束会让锁」");
  assert.equal(o.pid, process.pid, "owner.pid 记的是真正写盘的那个");
  fs.rmSync(lockDir, { recursive: true, force: true });
});

test("agent_settled ⇒ 立刻让锁（空闲的 hub 不占会话）", () => {
  const { session } = makeSession();
  fireAndForget(session, "prompt", { message: "hi" });
  assert.ok(fs.existsSync(lockDir));

  feed(session, { type: "agent_start" });
  assert.ok(fs.existsSync(lockDir), "回合进行中要持锁");
  feed(session, { type: "agent_settled" });
  assert.equal(rid(), "", "settled 之后锁必须消失（桌面这时就能直接打开会话）");
});

test("让锁之后的下一条写命令重新认领；期间被别的活进程占了就 409 session_locked", () => {
  const { session } = makeSession();
  fireAndForget(session, "prompt", { message: "hi" });
  feed(session, { type: "agent_settled" });
  assert.equal(rid(), "");

  // 场景 A：没人抢 ⇒ 重新认领，命令照发
  assert.equal(fireAndForget(session, "prompt", { message: "again" }), null);
  assert.ok(fs.existsSync(lockDir), "第二次 prompt 应重新认领");
  feed(session, { type: "agent_settled" });

  // 场景 B：桌面（另一个活进程）这时把会话拿走了 ⇒ 手机再发就是 409，且不许无锁写
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(lockDir, "owner.json"),
    JSON.stringify({
      v: 1,
      pid: 1, // init：一定判 live
      host: os.hostname(),
      bootId: fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
      startTicks: fs.readFileSync("/proc/1/stat", "utf8").split(") ")[1].split(" ")[19],
      sessionFile,
      source: "pi-session-lock",
      instanceId: "desktop-test",
    }),
  );
  const err = fireAndForget(session, "prompt", { message: "phone" });
  assert.ok(err, "被桌面占着时必须抛错，不能无锁写");
  assert.equal(err.statusCode, 409);
  assert.equal(err.code, "session_locked");
  assert.match(err.message, /cannot own session/);
  fs.rmSync(lockDir, { recursive: true, force: true });
});

test("只读命令不抢锁（手机端轮询状态不该被桌面挡住）", () => {
  const { session } = makeSession();
  for (const type of ["get_state", "get_messages", "get_entries", "get_available_thinking_levels", "export_html"]) {
    assert.equal(fireAndForget(session, type), null, `${type} 不该抛`);
    assert.equal(rid(), "", `${type} 不该创建/占用锁`);
  }
});

test("关会话（shutdown）让锁；rekey 换文件后按新文件重认领", () => {
  const { session } = makeSession();
  fireAndForget(session, "prompt", { message: "hi" });
  assert.ok(fs.existsSync(lockDir));
  session.rekey({ id: "s2", sessionFile, name: null, cwd: AGENT_DIR });
  // rekey 之后仍受同一把锁保护（换文件也一样：先放后抢）
  assert.ok(fs.existsSync(lockDir), "rekey 应重新认领");
  session.stop("test");
  assert.equal(rid(), "", "stop 之后锁必须释放");
});

console.log(`\nlock-per-turn: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
