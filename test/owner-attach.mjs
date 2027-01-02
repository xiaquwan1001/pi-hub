#!/usr/bin/env node
// attach 模式（一个写者 + 手机只读跟随）的单测：判活矩阵 / attach 判定 / 只读投影 / 信箱投递 / tail。
//
// 零依赖、不 spawn 真 pi、不联网、不碰真实 `~/.pi`：
//   - `PI_HUB_AGENT_DIR` + `PI_MAILBOX_DIR` + `PI_HUB_CONFIG_DIR` + `PI_CODING_AGENT_SESSION_DIR`
//     全部指到一次性临时目录（config.mjs 在 import 期就读这些常量，所以必须在 import 前设）；
//   - 会话 `.jsonl` 是自己写的夹具；「活主人」用**真的活着的 pid**（父进程）+ 真实 `/proc` starttime，
//     这样判活路径走的是生产代码，不用桩；
//   - 「坏样本自证」把 `src/` 整个复制一份、把判活改成恒 false，attach 断言必须红 —— 证明这组测试不是恒绿。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-owner-attach-"));
const AGENT_DIR = path.join(TMP, "agent");
const MAILBOX_DIR = path.join(TMP, "mailbox");
fs.mkdirSync(AGENT_DIR, { recursive: true });
fs.mkdirSync(MAILBOX_DIR, { recursive: true });
process.env.PI_HUB_AGENT_DIR = AGENT_DIR;
process.env.PI_MAILBOX_DIR = MAILBOX_DIR;
process.env.PI_HUB_CONFIG_DIR = path.join(TMP, "config");
process.env.PI_CODING_AGENT_SESSION_DIR = path.join(TMP, "sessions");
// attach 的图片落盘目录（`config.mjs` 在 import 期读成常量，所以也必须在 import 前指定）。
const UPLOAD_DIR = path.join(TMP, "uploads");
process.env.PI_HUB_UPLOAD_DIR = UPLOAD_DIR;
// 刻意**不**预建：目录必须由 attach 自己以 0700 建出来（下面的 mode 断言就是这条）。
delete process.env.PI_HUB_ATTACH;

const {
  ownerPath,
  readOwner,
  sendMailboxMessage,
  mailboxRoot,
  findSessionFileById,
  OWNER_TTL_MS,
  CORE_STATUS,
  sessionKey,
  canonicalSessionPath,
} = await import("../src/session-owner.mjs");
// 夹具用**插件自己的写函数**生成指针（目录名/key/字段表都由它决定），所以这里也直接 import 插件。
const core = await import("pi-session-integrity/core");
const { AttachedSession, ATTACH_PENDING_MAX_MS, ATTACH_TAIL_MS, ATTACH_EMITTED_MAX } = await import("../src/attached-session.mjs");
const { Registry } = await import("../src/registry.mjs");
const { ownerConflict } = await import("../src/pi-session.mjs");

let pass = 0;
let fail = 0;
const results = [];
function test(name, fn) {
  try {
    const out = fn();
    if (out && typeof out.then === "function") throw new Error("test() 只收同步用例，异步用 awaitTest");
    results.push({ name, ok: true });
    pass++;
    console.log(`PASS ${name}`);
  } catch (err) {
    results.push({ name, ok: false, detail: err.message });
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

const nowIso = () => new Date().toISOString();
const SELF = process.pid;

/** 一个**真的活着**的 pid（父进程 = npm/node 的父），用它扮演桌面 pi。 */
const LIVE_PID = process.ppid;

let fixtureSeq = 0;
function sessionFileFixture(lines = []) {
  const file = path.join(TMP, `sess-${++fixtureSeq}.jsonl`);
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + (lines.length ? "\n" : ""));
  return file;
}

/**
 * 写一份 owner 指针：**用插件自己的 `tryClaimOwner`**（目录名 / key / 字段表 / starttime 全由它算），
 * 手写一份「与插件逐字段一致」的 JSON 正是跨仓隐式依赖的来源（REPORT §2.1）。
 * 只有造**坏样本**时才在读回的记录上打补丁（`patch`），补丁字段是测试故意改坏的那几个。
 */
function writePointer(file, patch = {}) {
  dropPointer(file);
  const pid = Number.isInteger(patch.pid) ? patch.pid : LIVE_PID;
  const { pid: _pid, ...overrides } = patch;
  const claim = core.tryClaimOwner(file, { pid, cwd: TMP, token: "fixture-token" }, { agentDir: AGENT_DIR });
  assert.equal(claim.ok, true, `tryClaimOwner 失败：${claim.reason ?? "?"}`);
  if (Object.keys(overrides).length === 0) return claim.owner;
  const pointer = ownerPath(file);
  const record = { ...JSON.parse(fs.readFileSync(pointer, "utf8")), ...overrides };
  fs.writeFileSync(pointer, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  return record;
}
const dropPointer = (file) => fs.rmSync(ownerPath(file), { force: true });

// 依赖显式化（REPORT §2.1）：指针协议必须真的来自插件，而不是 hub 里的一份副本。
// 这两条红了就说明 `session-owner.mjs` 在走退化路径（CLI 兜底 / fail-open），后面的用例就不再是
// 「hub 消费插件协议」的证明。
test("依赖：pi-session-integrity/core 可解析且契约版本 = 3", () => {
  assert.equal(CORE_STATUS, "ok", `CORE_STATUS=${CORE_STATUS}`);
  assert.equal(core.CORE_API_VERSION, 3);
});
test("依赖：OWNER_TTL_MS / key 函数就是插件导出的那一个（hub 不再自带副本）", () => {
  assert.equal(OWNER_TTL_MS, core.DEFAULT_TTL_MS);
  // identity，不是「数值相等」：谁把 key 算法内联回 hub，这里必红（NC 见 LANE.md）。
  assert.equal(sessionKey, core.sessionKey);
  assert.equal(canonicalSessionPath, core.canonicalSessionPath);
  const file = sessionFileFixture([{ type: "session", id: "s-path", timestamp: nowIso() }]);
  assert.equal(ownerPath(file), core.ownerPath(file, { agentDir: AGENT_DIR }));
  assert.match(path.basename(ownerPath(file)), new RegExp(`^${core.sessionKey(file)}[.]owner[.]json$`));
});

// ---------------------------------------------------------------- 1) 判活矩阵
{
  const file = sessionFileFixture([{ type: "session", id: "s-owner", cwd: TMP, timestamp: nowIso() }]);

  test("无指针 → no-pointer（fail-open 到 spawn）", () => {
    dropPointer(file);
    const st = readOwner(file);
    assert.equal(st.alive, false);
    assert.equal(st.owner, null);
    assert.equal(st.reason, "no-pointer");
    assert.equal(st.stalePointer, false);
  });

  test("活主人（真 pid + 真 starttime + 新鲜心跳）", () => {
    writePointer(file);
    const st = readOwner(file);
    assert.equal(st.alive, true, st.reason);
    assert.equal(st.reason, "alive");
    assert.equal(st.owner.pid, LIVE_PID);
    assert.equal(st.stalePointer, false);
  });

  test("pid 消失 → pid-gone（可接管）", () => {
    writePointer(file, { pid: 999_999, startTime: "1" });
    const st = readOwner(file);
    assert.equal(st.alive, false);
    assert.equal(st.reason, "pid-gone");
    assert.equal(st.stalePointer, true);
  });

  test("starttime 不符（pid 被复用）→ starttime-mismatch", () => {
    writePointer(file, { startTime: "1" });
    const st = readOwner(file);
    assert.equal(st.alive, false);
    assert.equal(st.reason, "starttime-mismatch");
  });

  test(`心跳过期（> ${OWNER_TTL_MS}ms）→ stale-heartbeat`, () => {
    writePointer(file, { updatedAt: new Date(Date.now() - OWNER_TTL_MS - 5_000).toISOString() });
    const st = readOwner(file);
    assert.equal(st.alive, false);
    assert.equal(st.reason, "stale-heartbeat");
    assert.equal(st.stalePointer, true);
  });

  test("updatedAt 缺失 → 不活（判不出新旧就不许沉默进只读）", () => {
    writePointer(file, { updatedAt: undefined });
    assert.equal(readOwner(file).alive, false);
  });

  test("坏 JSON → bad-json + stalePointer（可接管）", () => {
    dropPointer(file);
    fs.mkdirSync(path.dirname(ownerPath(file)), { recursive: true });
    fs.writeFileSync(ownerPath(file), '{"pid": 12');
    const st = readOwner(file);
    assert.equal(st.alive, false);
    assert.equal(st.reason, "bad-json");
    assert.equal(st.stalePointer, true);
  });

  test("selfPid（指针就是本进程）→ 活，reason=self", () => {
    writePointer(file, { pid: SELF });
    const st = readOwner(file);
    assert.equal(st.alive, true);
    assert.equal(st.reason, "self");
  });

  test("selfPid 可注入（判活口径不绑死 process.pid）", () => {
    writePointer(file);
    assert.equal(readOwner(file, { selfPid: LIVE_PID }).reason, "self");
  });

  test("写保护先查指针：活主人 ⇒ ownerConflict（409 session_locked 的来源）", () => {
    writePointer(file);
    const conflict = ownerConflict(file);
    assert.ok(conflict, "活主人必须判冲突");
    assert.equal(conflict.owner.pid, LIVE_PID);
    assert.equal(conflict.reason, "alive");
  });

  test("写保护：主人就是本会话的 pi 子进程 / 死指针 ⇒ 不冲突", () => {
    writePointer(file);
    // childPid = 主人 pid（hub 代管时是 pi 子进程）不算冲突
    assert.equal(ownerConflict(file, { childPid: LIVE_PID }), null);
    dropPointer(file);
    assert.equal(ownerConflict(file), null);
  });
}

// ---------------------------------------------------------------- 2) Registry.open：attach vs spawn
const attachFile = sessionFileFixture([
  { type: "session", id: "s-attach", cwd: TMP, timestamp: nowIso() },
  { type: "message", id: "m1", parentId: null, timestamp: nowIso(), message: { role: "user", content: [{ type: "text", text: "手机能看到吗" }] } },
  {
    type: "message",
    id: "m2",
    parentId: "m1",
    timestamp: nowIso(),
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "看到了" },
        { type: "toolCall", id: "t1", name: "bash", arguments: { cmd: "ls" } },
      ],
      usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, totalTokens: 15, cost: { total: 0.01 } },
      durationMs: 120,
      stopReason: "toolUse",
      model: "fixture-model",
      timestamp: Date.now(),
    },
  },
  {
    type: "message",
    id: "m3",
    parentId: "m2",
    timestamp: nowIso(),
    message: { role: "toolResult", toolCallId: "t1", toolName: "bash", isError: false, durationMs: 50, content: [{ type: "text", text: "out" }] },
  },
  {
    type: "message",
    id: "m4",
    parentId: "m3",
    timestamp: nowIso(),
    message: { role: "assistant", content: [{ type: "text", text: "做完了" }], timestamp: Date.now() },
  },
]);

/** 假 LiveSession：只记「有没有被叫去 spawn」，绝不真起 pi。 */
function fakeRegistry() {
  const spawned = [];
  const registry = new Registry({
    log: () => {},
    createSession: (opts) => {
      spawned.push(opts.id);
      return {
        id: opts.id,
        cwd: opts.cwd,
        sessionFile: opts.sessionFile ?? null,
        name: opts.name ?? null,
        state: { status: "idle", isStreaming: false, isCompacting: false },
        snapshot() {
          return { id: this.id, status: "idle", isStreaming: false, isCompacting: false };
        },
        async start() {
          return this;
        },
        stop() {},
        closed: false,
      };
    },
  });
  return { registry, spawned };
}

const openCase = (file, patch) => {
  writePointer(file, patch);
  const { registry, spawned } = fakeRegistry();
  return registry.open({ id: `id-${path.basename(file)}`, cwd: TMP, sessionFile: file }).then((session) => ({ session, spawned }));
};

const attachOpened = await openCase(attachFile);
test("Registry.open：活主人 + 别的 pid ⇒ AttachedSession（不 spawn）", () => {
  assert.equal(attachOpened.session.mode, "attached");
  assert.equal(attachOpened.session.owner.pid, LIVE_PID);
  assert.deepEqual(attachOpened.spawned, []);
});

const deadOpened = await openCase(sessionFileFixture([{ type: "session", id: "s-dead", timestamp: nowIso() }]), { pid: 999_999, startTime: "1" });
test("Registry.open：死指针 ⇒ 走 spawn（= 接管）", () => {
  assert.equal(deadOpened.session.mode, undefined);
  assert.equal(deadOpened.spawned.length, 1);
});

process.env.PI_HUB_ATTACH = "off";
const offOpened = await openCase(attachFile);
delete process.env.PI_HUB_ATTACH;
test("Registry.open：PI_HUB_ATTACH=off ⇒ 关掉 attach 分支（运维回退）", () => {
  assert.equal(offOpened.session.mode, undefined);
  assert.equal(offOpened.spawned.length, 1);
});

const selfOpened = await openCase(attachFile, { pid: SELF });
test("Registry.open：指针是本进程 ⇒ spawn（hub 自己起的子进程不算 attach）", () => {
  assert.equal(selfOpened.session.mode, undefined);
  assert.equal(selfOpened.spawned.length, 1);
});

// ---------------------------------------------------------------- 2b) owner 判据不可用 vs 确认无主人 / CLI 兜底
// 合成回归（cb725df 上必红）：core 与 CLI 均不可用时，桌面写者存在但无法判定；不得把
// 「不可判定」自动当作可接管（spawn=0/无写入/无假成功/有修复入口），且无插件新建会话仍可写。
await awaitTest("owner 判据不可用（core+CLI 均缺）⇒ 已有会话 409 session_locked + 修复入口，spawn=0/无写入；新建会话仍可写", async () => {
  const root = path.join(TMP, "no-oracle");
  fs.cpSync(path.join(ROOT, "src"), path.join(root, "src"), { recursive: true });
  fs.copyFileSync(path.join(ROOT, "package.json"), path.join(root, "package.json"));
  const emptyBin = path.join(root, "empty-bin");
  const home = path.join(root, "home");
  for (const d of [emptyBin, home, path.join(root, "config"), path.join(root, "sessions"), path.join(root, "uploads"), path.join(root, "mailbox")]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const ownedFile = sessionFileFixture([
    { type: "session", id: "s-no-oracle-owned", cwd: TMP, timestamp: nowIso() },
    { type: "message", id: "u1", parentId: null, timestamp: nowIso(), message: { role: "user", content: [{ type: "text", text: "桌面在写" }] } },
  ]);
  writePointer(ownedFile);
  const plainFile = sessionFileFixture([{ type: "session", id: "s-no-oracle-plain", cwd: TMP, timestamp: nowIso() }]);
  dropPointer(plainFile);
  const runner = path.join(root, "runner.mjs");
  fs.writeFileSync(
    runner,
    `import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { readOwner, livePlan } from "./src/session-owner.mjs";
import { ownerConflict } from "./src/pi-session.mjs";
import { Registry } from "./src/registry.mjs";
import { createHubServer } from "./src/server.mjs";
const [ownedFile, plainFile, cwd] = process.argv.slice(2);
const before = fs.readFileSync(ownedFile, "utf8");
for (const file of [ownedFile, plainFile]) {
  const st = readOwner(file);
  assert.equal(st.ownerUnavailable, true, "no core+cli must mark ownerUnavailable: " + st.reason);
  assert.equal(st.alive, false);
  assert.match(st.reason, /^no-core\\(/);
  const plan = livePlan(st);
  assert.equal(plan.ownerUnavailable, true);
  assert.equal(plan.kind, "spawn");
}
let conflictErr = null;
try { ownerConflict(ownedFile); } catch (err) { conflictErr = err; }
assert.equal(conflictErr?.statusCode, 409, "ownerConflict must refuse unavailable probe");
assert.equal(conflictErr?.code, "session_locked");
assert.match(conflictErr.message, /pi-hub status --doctor/);
assert.ok(!/已关闭|已停止|已停|no-pointer/.test(conflictErr.message), "不得宣称已停或确认无主人");
assert.equal(ownerConflict(ownedFile, { childPid: process.pid }), null, "hub 自己已有子进程的会话可续写");
assert.equal(fs.readFileSync(ownedFile, "utf8"), before, "判据不可用不得写会话文件");
const spawned = [];
const registry = new Registry({
  log: () => {},
  createSession: (opts) => {
    spawned.push(opts.id);
    return {
      id: opts.id, cwd: opts.cwd, sessionFile: opts.sessionFile ?? null, closed: false,
      state: { status: "idle", isStreaming: false, isCompacting: false },
      async start() { return this; }, stop() {}, snapshot() { return { id: this.id, status: "idle" }; },
    };
  },
});
for (const file of [ownedFile, plainFile]) {
  spawned.length = 0;
  let err = null;
  try { await registry.open({ id: "existing-" + Math.random(), cwd, sessionFile: file }); } catch (e) { err = e; }
  assert.equal(err?.status ?? err?.statusCode, 409, "existing session must be blocked when probe unavailable");
  assert.equal(err?.code, "session_locked");
  assert.match(err.message, /pi-hub status --doctor/);
  assert.equal(spawned.length, 0, "spawn must stay 0");
}
assert.equal(fs.readFileSync(ownedFile, "utf8"), before, "no message write after blocked open");
const created = await registry.open({ id: "brand-new", cwd, sessionFile: null });
assert.equal(created.id, "brand-new");
assert.deepEqual(spawned, ["brand-new"], "无插件新建会话仍可写（sessionFile=null）");
// HTTP 详情：外部归属判据不可用 ⇒ 顶层只增 ownerUnavailable:true，不冒充未运行/可发送。
{
  const sessionsRoot = process.env.PI_CODING_AGENT_SESSION_DIR;
  const httpId = "s-no-oracle-http";
  const httpCwd = path.join(cwd, "http-proj");
  fs.mkdirSync(httpCwd, { recursive: true });
  const projDir = path.join(sessionsRoot, "--" + httpCwd.replace(/^\\//, "").replace(/\\//g, "-") + "--");
  fs.mkdirSync(projDir, { recursive: true });
  const ts = new Date().toISOString();
  fs.writeFileSync(path.join(projDir, ts.replace(/[:.]/g, "-") + "_" + httpId + ".jsonl"), [
    { type: "session", id: httpId, cwd: httpCwd, timestamp: ts },
    { type: "message", id: "u1", parentId: null, timestamp: ts, message: { role: "user", content: [{ type: "text", text: "历史只读" }] } },
  ].map((x) => JSON.stringify(x)).join("\\n") + "\\n");
  const hub = createHubServer({ fetchJson: async () => ({ tag_name: "v0.0.0" }) });
  const addr = await hub.listen({ port: 0, host: "127.0.0.1" });
  const res = await fetch("http://127.0.0.1:" + addr.port + "/v1/sessions/" + httpId, { headers: { authorization: "Bearer " + hub.token } });
  const detail = await res.json();
  assert.equal(res.status, 200, JSON.stringify(detail));
  assert.equal(detail.live, false);
  assert.equal(detail.session, null);
  assert.equal(detail.ownerUnavailable, true, "detail must expose ownerUnavailable");
  assert.equal(detail.viewer, undefined, "unknown owner must not fabricate viewer");
  assert.equal(detail.index?.id, httpId);
  await hub.close?.();
}
console.log("NO_ORACLE_OK");
`,
  );
  const run = spawnSync(process.execPath, [runner, ownedFile, plainFile, TMP], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      ...process.env,
      HOME: home,
      PATH: emptyBin,
      PI_HUB_AGENT_DIR: AGENT_DIR,
      PI_CODING_AGENT_DIR: AGENT_DIR,
      PI_HUB_CONFIG_DIR: path.join(root, "config"),
      PI_CODING_AGENT_SESSION_DIR: path.join(root, "sessions"),
      PI_HUB_UPLOAD_DIR: path.join(root, "uploads"),
      PI_MAILBOX_DIR: path.join(root, "mailbox"),
      PI_HUB_WEB: "off",
    },
  });
  assert.equal(run.status, 0, `no-oracle child exit=${run.status}\nstdout=${run.stdout}\nstderr=${run.stderr}`);
  assert.match(run.stdout, /NO_ORACLE_OK/);
});

await awaitTest("有效 CLI 兜底（core 缺失）⇒ 活 owner attach、无指针/死指针仍 spawn，不被锁死", async () => {
  const root = path.join(TMP, "cli-only");
  fs.cpSync(path.join(ROOT, "src"), path.join(root, "src"), { recursive: true });
  const cliBin = path.join(root, "bin");
  const home = path.join(root, "home");
  for (const d of [cliBin, home, path.join(root, "config"), path.join(root, "sessions"), path.join(root, "uploads"), path.join(root, "mailbox")]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const cliPath = path.join(ROOT, "node_modules", "pi-session-integrity", "bin", "pi-session-integrity.mjs");
  const wrapper = path.join(cliBin, "pi-session-integrity");
  fs.writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(cliPath)} "$@"\n`, { mode: 0o755 });
  const ownedFile = sessionFileFixture([{ type: "session", id: "s-cli-owned", cwd: TMP, timestamp: nowIso() }]);
  writePointer(ownedFile);
  const plainFile = sessionFileFixture([{ type: "session", id: "s-cli-plain", cwd: TMP, timestamp: nowIso() }]);
  dropPointer(plainFile);
  const deadFile = sessionFileFixture([{ type: "session", id: "s-cli-dead", cwd: TMP, timestamp: nowIso() }]);
  writePointer(deadFile, { pid: 999_999, startTime: "1" });
  const viewerFile = sessionFileFixture([{ type: "session", id: "s-cli-viewer", cwd: TMP, timestamp: nowIso() }]);
  writePointer(viewerFile, { mode: "viewer" });
  const runner = path.join(root, "runner.mjs");
  fs.writeFileSync(
    runner,
    `import assert from "node:assert/strict";
import { readOwner, livePlan } from "./src/session-owner.mjs";
import { ownerConflict } from "./src/pi-session.mjs";
import { Registry } from "./src/registry.mjs";
const [ownedFile, plainFile, deadFile, viewerFile, cwd] = process.argv.slice(2);
// 确认真的走在 CLI 兜底（不是 core）
const owned = readOwner(ownedFile);
assert.equal(owned.alive, true, owned.reason);
assert.equal(owned.reason, "cli");
assert.equal(owned.ownerUnavailable, false);
assert.equal(livePlan(owned).kind, "attach");
assert.equal(ownerConflict(ownedFile)?.owner?.pid !== undefined, true, "CLI alive owner must still conflict");
const plain = readOwner(plainFile);
assert.equal(plain.alive, false);
assert.equal(plain.ownerUnavailable, false);
assert.equal(plain.reason, "no-pointer");
assert.equal(livePlan(plain).kind, "spawn");
assert.equal(ownerConflict(plainFile), null, "CLI 确认无指针仍可接管 spawn");
const dead = readOwner(deadFile);
assert.equal(dead.alive, false);
assert.equal(dead.reason, "cli-stale");
assert.equal(dead.ownerUnavailable, false);
assert.equal(livePlan(dead).kind, "spawn");
const viewer = readOwner(viewerFile);
assert.equal(viewer.alive, true);
assert.equal(viewer.mode, "viewer");
assert.equal(livePlan(viewer).kind, "viewer");
assert.equal(ownerConflict(viewerFile), null, "viewer 写路径仍允许 auto-upgrade");
const spawned = [];
const registry = new Registry({
  log: () => {},
  createSession: (opts) => {
    spawned.push(opts.id);
    return {
      id: opts.id, cwd: opts.cwd, sessionFile: opts.sessionFile ?? null, closed: false,
      state: { status: "idle", isStreaming: false, isCompacting: false },
      async start() { return this; }, stop() {}, snapshot() { return { id: this.id, status: "idle" }; },
    };
  },
});
for (const id of ["plain", "dead"]) {
  spawned.length = 0;
  const file = id === "plain" ? plainFile : deadFile;
  const s = await registry.open({ id, cwd, sessionFile: file });
  assert.equal(s.mode, undefined, id + " should spawn");
  assert.deepEqual(spawned, [id]);
  s.stop("test-done");
  registry.live.delete(id);
}
spawned.length = 0;
const attached = await registry.open({ id: "owned", cwd, sessionFile: ownedFile });
assert.equal(attached.mode, "attached", "CLI 活 owner 仍 attach 不 spawn");
assert.equal(spawned.length, 0);
attached.stop("test-done");
registry.live.delete("owned");
console.log("CLI_ONLY_OK");
`,
  );
  const run = spawnSync(process.execPath, [runner, ownedFile, plainFile, deadFile, viewerFile, TMP], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      ...process.env,
      HOME: home,
      PATH: `${cliBin}:/usr/bin:/bin`,
      PI_HUB_AGENT_DIR: AGENT_DIR,
      PI_CODING_AGENT_DIR: AGENT_DIR,
      PI_HUB_CONFIG_DIR: path.join(root, "config"),
      PI_CODING_AGENT_SESSION_DIR: path.join(root, "sessions"),
      PI_HUB_UPLOAD_DIR: path.join(root, "uploads"),
      PI_MAILBOX_DIR: path.join(root, "mailbox"),
      PI_HUB_WEB: "off",
    },
  });
  assert.equal(run.status, 0, `cli-only child exit=${run.status}\nstdout=${run.stdout}\nstderr=${run.stderr}`);
  assert.match(run.stdout, /CLI_ONLY_OK/);
});

await awaitTest("LIVE-1R：attach 后 CLI 暂失不误报 settled/owner_gone、不用旧 PID 转发；恢复同一条消息一次，确认离线仍收口", async () => {
  const root = path.join(TMP, "cli-outage");
  fs.cpSync(path.join(ROOT, "src"), path.join(root, "src"), { recursive: true });
  fs.copyFileSync(path.join(ROOT, "package.json"), path.join(root, "package.json"));
  const cliBin = path.join(root, "bin");
  const home = path.join(root, "home");
  const mailbox = path.join(root, "mailbox");
  for (const d of [cliBin, home, mailbox, path.join(root, "config"), path.join(root, "sessions"), path.join(root, "uploads")]) fs.mkdirSync(d, { recursive: true });
  fs.mkdirSync(path.join(root, "node_modules"), { recursive: true });
  fs.symlinkSync(path.join(ROOT, "node_modules", "pi-mailbox"), path.join(root, "node_modules", "pi-mailbox"), "dir");
  const marker = path.join(root, "cli-enabled");
  fs.writeFileSync(marker, "1");
  const cliPath = path.join(ROOT, "node_modules", "pi-session-integrity", "bin", "pi-session-integrity.mjs");
  fs.writeFileSync(
    path.join(cliBin, "pi-session-integrity"),
    `#!/bin/sh\nif [ ! -f ${JSON.stringify(marker)} ]; then exit 1; fi\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(cliPath)} "$@"\n`,
    { mode: 0o755 },
  );
  const id = "s-cli-outage";
  const file = sessionFileFixture([
    { type: "session", id, cwd: TMP, timestamp: nowIso() },
    { type: "message", id: "u0", parentId: null, timestamp: nowIso(), message: { role: "user", content: [{ type: "text", text: "前文" }] } },
    { type: "message", id: "a0", parentId: "u0", timestamp: nowIso(), message: { role: "assistant", content: [{ type: "text", text: "答" }], stopReason: "stop" } },
    { type: "message", id: "u1", parentId: "a0", timestamp: nowIso(), message: { role: "user", content: [{ type: "text", text: "等待收口" }] } },
  ]);
  const pointer = ownerPath(file);
  writePointer(file);
  const runner = path.join(root, "runner.mjs");
  fs.writeFileSync(
    runner,
    `import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { AttachedSession } from "./src/attached-session.mjs";
import { readOwner } from "./src/session-owner.mjs";
const [root, marker, file, pointer, ownerPid] = process.argv.slice(2);
const session = new AttachedSession({ id: "s-cli-outage", cwd: root, sessionFile: file, owner: { pid: Number(ownerPid), mode: "owner" }, log: () => {} });
const events = [];
session.subscribe((ev) => events.push(ev));
await session.start();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await sleep(700);
const before = readOwner(file);
assert.equal(before.reason, "cli");
fs.rmSync(marker, { force: true });
await sleep(1500);
const during = readOwner(file);
assert.equal(during.ownerUnavailable, true, "CLI 消失后必须标记 ownerUnavailable");
assert.equal(events.filter((e) => e.type === "settled").length, 0, "CLI 暂失不得发虚假 settled");
assert.equal(session.closed, false, "CLI 暂失不得 stop(owner_gone)");
let refused = null;
try { await session.command("prompt", { message: "恢复后的同一条消息" }); } catch (err) { refused = { status: err.statusCode ?? err.status, code: err.code, message: String(err.message ?? err) }; }
assert.equal(refused?.status, 409, JSON.stringify(refused));
assert.equal(refused?.code, "session_locked", JSON.stringify(refused));
assert.ok(!refused.message.includes(root) && !refused.message.includes(file), "拒绝错误不得回显主机路径");
const inbox = path.join(process.env.PI_MAILBOX_DIR, "inbox", String(ownerPid));
const deliveredNow = () => (fs.existsSync(inbox) ? fs.readdirSync(inbox).filter((f) => f.endsWith(".json")).length : 0);
assert.equal(deliveredNow(), 0, "CLI 暂失期间不得按旧 PID 投递信箱");
fs.writeFileSync(marker, "1");
await sleep(1300);
const after = readOwner(file);
assert.equal(after.reason, "cli");
const done = await session.command("prompt", { message: "恢复后的同一条消息" });
assert.equal(done.forwarded, true);
assert.equal(done.owner, Number(ownerPid));
await sleep(700);
assert.equal(deliveredNow(), 1, "恢复后同一条消息只投一次");
assert.equal(events.filter((e) => e.type === "settled").length, 0, "恢复后不得补发虚假 settled");
// 确实离线（指针移除，判据可用）⇒ 仍可正常收口为 owner_gone。
fs.rmSync(pointer, { force: true });
const deadline = Date.now() + 2500;
while (Date.now() < deadline && !session.closed) await sleep(40);
assert.equal(session.closed, true, "确认离线后应收口");
assert.equal(events.filter((e) => e.type === "closed").at(-1)?.reason, "owner_gone");
assert.equal(events.filter((e) => e.type === "settled").length, 1, "确认离线后 settled 恰好一次");
session.stop("test-done");
console.log("CLI_OUTAGE_OK");
`,
  );
  const run = spawnSync(process.execPath, [runner, root, marker, file, pointer, String(LIVE_PID)], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      ...process.env,
      HOME: home,
      PATH: `${cliBin}:/usr/bin:/bin`,
      PI_HUB_AGENT_DIR: AGENT_DIR,
      PI_CODING_AGENT_DIR: AGENT_DIR,
      PI_HUB_CONFIG_DIR: path.join(root, "config"),
      PI_CODING_AGENT_SESSION_DIR: path.join(root, "sessions"),
      PI_HUB_UPLOAD_DIR: path.join(root, "uploads"),
      PI_MAILBOX_DIR: mailbox,
      PI_HUB_WEB: "off",
    },
  });
  assert.equal(run.status, 0, `cli-outage child exit=${run.status}\nstdout=${run.stdout}\nstderr=${run.stderr}`);
  assert.match(run.stdout, /CLI_OUTAGE_OK/);
});

// ---------------------------------------------------------------- 3) 只读投影
const projectionFile = sessionFileFixture([
  { type: "session", id: "s-proj", cwd: TMP, timestamp: nowIso() },
  { type: "message", id: "m1", timestamp: nowIso(), message: { role: "user", content: [{ type: "text", text: "第一句" }] } },
  {
    type: "message",
    id: "m2",
    timestamp: nowIso(),
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "想想" },
        { type: "text", text: "答案" },
        { type: "toolCall", id: "t1", name: "read", arguments: { file: "a" } },
      ],
      usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 5, totalTokens: 120, cost: { total: 0.02 } },
      model: "fixture-model",
      timestamp: Date.now(),
    },
  },
  { type: "message", id: "m3", timestamp: nowIso(), message: { role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: "内容" }] } },
]);
writePointer(projectionFile);
const attached = new AttachedSession({ id: "s-proj", cwd: TMP, name: "投影", model: "fixture-model", sessionFile: projectionFile, owner: writePointer(projectionFile), log: () => {} });
await attached.start();

await awaitTest("get_state：messageCount / isStreaming / sessionFile", async () => {
  const state = await attached.command("get_state");
  assert.equal(state.sessionId, "s-proj");
  assert.equal(state.sessionFile, projectionFile);
  assert.equal(state.messageCount, 3);
  // 语义变更（chat-scroll-r1 同日修）：isStreaming = 「这一轮还没收口」。
  // 夹具尾行是 toolResult（工具跑完等下次模型调用）⇒ 还在跑；旧实现用「最近 1.5s 有增长」会误报 false。
  assert.equal(state.isStreaming, true);
});

await awaitTest("get_session_stats：message 计数 + tokens 聚合", async () => {
  const stats = await attached.command("get_session_stats");
  assert.deepEqual(
    { userMessages: stats.userMessages, assistantMessages: stats.assistantMessages, toolCalls: stats.toolCalls, toolResults: stats.toolResults, thinkingBlocks: stats.thinkingBlocks, totalMessages: stats.totalMessages },
    { userMessages: 1, assistantMessages: 1, toolCalls: 1, toolResults: 1, thinkingBlocks: 1, totalMessages: 3 },
  );
  assert.deepEqual(stats.tokens, { input: 100, output: 20, cacheRead: 30, cacheWrite: 5, total: 120 });
  assert.equal(stats.cost, 0.02);
  assert.equal(stats.contextUsage, null);
});

await awaitTest("get_messages：从会话文件投影出完整历史", async () => {
  const data = await attached.command("get_messages");
  assert.equal(data.messages.length, 3);
  assert.equal(data.messages[0].text, "第一句");
  assert.equal(data.messages[1].text, "答案");
  assert.equal(data.messages[1].thinking, "想想");
  assert.deepEqual(data.messages[1].toolCalls, [{ id: "t1", name: "read", args: { file: "a" } }]);
  assert.equal(data.messages[2].role, "toolResult");
});

await awaitTest("get_entries 读会话文件原始记录（过滤 session 头行）/ get_available_thinking_levels", async () => {
  const data = await attached.command("get_entries");
  assert.deepEqual(data.entries.map((e) => e.id), ["m1", "m2", "m3"]);
  assert.equal(data.leafId, "m3");
  assert.equal(data.nextSince, "m3");
  assert.deepEqual(await attached.command("get_available_thinking_levels"), { levels: ["off", "low", "medium", "high"] });
});

await awaitTest("snapshot：与 LiveSession 同形 + mode/ownerPid", async () => {
  const snap = attached.snapshot();
  for (const key of ["id", "cwd", "name", "model", "status", "ready", "isStreaming", "isCompacting", "sessionFile", "pid", "startedAt", "lastActivity"]) {
    assert.ok(key in snap, `snapshot 缺字段 ${key}`);
  }
  assert.equal(snap.mode, "attached");
  assert.equal(snap.ownerPid, LIVE_PID);
  assert.equal(snap.pid, LIVE_PID);
});

// ---------------------------------------------------------------- 4) 信箱投递
const inboxOf = (pid) => path.join(MAILBOX_DIR, "inbox", String(pid));
const readInbox = (pid) =>
  fs.existsSync(inboxOf(pid))
    ? fs.readdirSync(inboxOf(pid)).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(inboxOf(pid), f), "utf8")))
    : [];

await awaitTest("跟随时会话文件与归属指针一同消失：不得沿用旧 PID 投递", async () => {
  const file = sessionFileFixture();
  const session = new AttachedSession({ id: "s-removed", cwd: TMP, sessionFile: file, owner: writePointer(file) });
  const before = readInbox(LIVE_PID).length;
  dropPointer(file);
  fs.unlinkSync(file);
  await assert.rejects(session.command("prompt", { message: "must not forward" }), { code: "session_locked" });
  assert.equal(readInbox(LIVE_PID).length, before);
});

await awaitTest("prompt → inbox/<ownerPid>/*.json（deliverAs=steer，0600）", async () => {
  fs.rmSync(inboxOf(LIVE_PID), { recursive: true, force: true });
  const data = await attached.command("prompt", { message: "手机插一句" });
  assert.equal(data.mode, "attached");
  assert.equal(data.owner, LIVE_PID);
  assert.equal(data.forwarded, true);
  const files = fs.readdirSync(inboxOf(LIVE_PID)).filter((f) => f.endsWith(".json"));
  assert.equal(files.length, 1);
  const file = path.join(inboxOf(LIVE_PID), files[0]);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const payload = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(payload.text, "手机插一句");
  assert.equal(payload.from, "pi-hub");
  assert.equal(payload.deliverAs, "steer");
  assert.ok(Number.isFinite(Date.parse(payload.ts)));
  // expiresAt 由写方（这里 = hub）写明：pid 被新会话复用时，读方靠它把旧指令扣成 .expired。
  assert.ok(Number.isFinite(Date.parse(payload.expiresAt)), `缺 expiresAt：${JSON.stringify(payload)}`);
  assert.ok(Date.parse(payload.expiresAt) > Date.parse(payload.ts));
});

// 漂移点（2026-12-08）：根解析曾在本文件自己实现、不展开 `~`，于是 `PI_MAILBOX_DIR=~/mbox` 时
// hub 写 `<cwd>/~/mbox`、pi-mailbox 读 `$HOME/mbox` = 静默丢信。口径必须来自 `pi-mailbox/contract`。
// 旧别名 `PI_AUTO_MAILBOX_DIR` 已随 pi-mailbox 0.15.0 移除；现行 latest 只认 `PI_MAILBOX_DIR`。
test("mailboxRoot 展开 ~（与 pi-mailbox 同一口径）", () => {
  assert.equal(mailboxRoot({ PI_MAILBOX_DIR: "~/mbox" }), path.join(os.homedir(), "mbox"));
  assert.equal(mailboxRoot({ PI_MAILBOX_DIR: "~/mbox", PI_AUTO_MAILBOX_DIR: "~/other" }), path.join(os.homedir(), "mbox"));
  assert.equal(mailboxRoot({}), path.join(os.homedir(), ".pi", "agent", "mailbox"));
});

await awaitTest("follow_up → deliverAs=followUp；steer → steer", async () => {
  fs.rmSync(inboxOf(LIVE_PID), { recursive: true, force: true });
  await attached.command("follow_up", { message: "说完再做" });
  await attached.command("steer", { message: "插话" });
  const payloads = readInbox(LIVE_PID);
  assert.deepEqual(payloads.map((p) => p.deliverAs).sort(), ["followUp", "steer"]);
  assert.deepEqual(payloads.map((p) => p.text).sort(), ["插话", "说完再做"]);
});

await awaitTest("sendMailboxMessage 原子写（目录里不留 tmp 残留）", async () => {
  fs.rmSync(inboxOf(777_001), { recursive: true, force: true });
  sendMailboxMessage({ pid: 777_001, text: "直接投递", deliverAs: "steer" });
  const entries = fs.readdirSync(inboxOf(777_001));
  assert.equal(entries.filter((f) => f.includes(".tmp")).length, 0);
  assert.equal(entries.filter((f) => f.endsWith(".json")).length, 1);
});

// ---------------------------------------------------------------- 5) 写命令一律 409 attached_read_only
await awaitTest("写命令 → 409 attached_read_only（不假装能改别人的会话）", async () => {
  const writes = [
    ["set_model", { provider: "p", modelId: "m" }],
    ["set_thinking_level", { level: "high" }],
    ["set_session_name", { name: "x" }],
    ["abort", {}],
    ["compact", {}],
    ["fork", { entryId: "m1" }],
    ["clear_queue", {}],
    ["export_html", { outputPath: path.join(TMP, "x.html") }],
  ];
  for (const [type, payload] of writes) {
    await assert.rejects(
      () => attached.command(type, payload),
      (err) => {
        assert.equal(err.status, 409, `${type} 应为 409，实际 ${err.status}`);
        assert.equal(err.code, "attached_read_only", `${type} code=${err.code}`);
        return true;
      },
    );
  }
  assert.throws(() => attached.send("prompt", {}), (err) => err.code === "attached_read_only");
});

// ---------------------------------------------------------------- 5b) 图片/附件 → 落盘 + 正文给地址
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const uploadsNow = () => (fs.existsSync(UPLOAD_DIR) ? fs.readdirSync(UPLOAD_DIR) : []);

await awaitTest("prompt 带 1 张图 → UPLOAD_DIR 落盘（0600/.png）+ 正文含 `[附件] <绝对路径>`", async () => {
  for (const f of uploadsNow()) fs.rmSync(path.join(UPLOAD_DIR, f));
  fs.rmSync(inboxOf(LIVE_PID), { recursive: true, force: true });
  const data = await attached.command("prompt", {
    message: "看图",
    images: [{ type: "image", data: PNG_B64, mimeType: "image/png" }],
  });
  // 返回体：原字段不变 + 新增 attachments/skipped
  assert.equal(data.mode, "attached");
  assert.equal(data.forwarded, true);
  assert.equal(data.deliverAs, "steer");
  assert.ok(fs.existsSync(data.file), `信箱文件不存在：${data.file}`);
  assert.equal(data.skipped, 0);
  assert.equal(data.attachments.length, 1);

  const saved = data.attachments[0];
  assert.ok(path.isAbsolute(saved), `附件路径必须是绝对路径：${saved}`);
  assert.equal(path.dirname(saved), UPLOAD_DIR, "必须落在 UPLOAD_DIR（复用 /v1/upload 约定）");
  assert.match(path.basename(saved), /^[0-9a-z]+-[0-9a-f]{6}-attachment[.]png$/);
  assert.equal(fs.statSync(saved).mode & 0o777, 0o600);
  assert.equal(fs.statSync(UPLOAD_DIR).mode & 0o777, 0o700);
  assert.deepEqual(fs.readFileSync(saved), Buffer.from(PNG_B64, "base64"), "落盘字节必须等于解码后的图片");

  const inbox = readInbox(LIVE_PID);
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].text, `看图\n\n[附件] ${saved}`);
  assert.equal(inbox[0].deliverAs, "steer");
});

await awaitTest("图片条目缺字段/坏数据 → 降级 skipped（不 500、不丢文本）", async () => {
  for (const f of uploadsNow()) fs.rmSync(path.join(UPLOAD_DIR, f));
  fs.rmSync(inboxOf(LIVE_PID), { recursive: true, force: true });
  const data = await attached.command("prompt", {
    message: "文字照发",
    images: [
      {},
      { data: PNG_B64 },
      { mimeType: "image/png" },
      { data: "", mimeType: "image/png" },
      { data: PNG_B64, mimeType: "application/x-unknown-thing" },
    ],
  });
  assert.equal(data.skipped, 4, `4 条坏条目应跳过（实际 ${data.skipped}）`);
  assert.equal(data.attachments.length, 1, "唯一能用的那条仍要落盘");
  assert.match(path.basename(data.attachments[0]), /[.]bin$/, "未知 mimeType 用 .bin");
  assert.equal(uploadsNow().length, 1, "坏条目不许留下半成品文件");
  const inbox = readInbox(LIVE_PID);
  assert.equal(inbox[0].text, `文字照发\n\n[附件] ${data.attachments[0]}`);
});

await awaitTest("超过字节闸的图 → skipped 降级，不写盘（不能绕过 /v1/upload 的 MAX_UPLOAD）", async () => {
  for (const f of uploadsNow()) fs.rmSync(path.join(UPLOAD_DIR, f));
  fs.rmSync(inboxOf(LIVE_PID), { recursive: true, force: true });
  // 32MB 闸 +1 字节：base64 后体积另有 4/3 膨胀，这里按解码后字节算
  const oversize = Buffer.alloc(32 * 1024 * 1024 + 1, 0x41).toString("base64");
  const data = await attached.command("prompt", {
    message: "大图",
    images: [
      { data: oversize, mimeType: "image/png" },
      { data: PNG_B64, mimeType: "image/png" },
    ],
  });
  assert.equal(data.skipped, 1, "超限那张必须计 skipped");
  assert.equal(data.attachments.length, 1, "合规那张仍要落盘");
  assert.equal(uploadsNow().length, 1, "超限图不许写盘（否则可绕过 /v1/upload 限制写满盘）");
  for (const f of uploadsNow()) {
    assert.ok(fs.statSync(path.join(UPLOAD_DIR, f)).size <= 32 * 1024 * 1024, "落盘文件不得超 32MB");
  }
  const inbox = readInbox(LIVE_PID);
  assert.equal(inbox[0].text, `大图\n\n[附件] ${data.attachments[0]}`);
});

await awaitTest("无文本只有图 → 正文就是附件引用行", async () => {
  for (const f of uploadsNow()) fs.rmSync(path.join(UPLOAD_DIR, f));
  fs.rmSync(inboxOf(LIVE_PID), { recursive: true, force: true });
  const data = await attached.command("follow_up", { images: [{ data: PNG_B64, mimeType: "image/png" }] });
  assert.equal(data.deliverAs, "followUp");
  const inbox = readInbox(LIVE_PID);
  assert.equal(inbox[0].text, `[附件] ${data.attachments[0]}`);
  assert.equal(inbox[0].deliverAs, "followUp");
});

await awaitTest("无文本且图片全不可用 → 400 empty_message（不放空信进信箱）", async () => {
  fs.rmSync(inboxOf(LIVE_PID), { recursive: true, force: true });
  await assert.rejects(
    () => attached.command("prompt", { images: [{}, { data: PNG_B64 }] }),
    (err) => {
      assert.equal(err.status, 400);
      assert.equal(err.code, "empty_message");
      return true;
    },
  );
  assert.equal(readInbox(LIVE_PID).length, 0, "失败时不许留下投递件");
});

// ---------------------------------------------------------------- 6) tail：整条消息粒度
await awaitTest("tail：追加一条 assistant 行 → assistant_message/turn_end/tool_*", async () => {
  const file = sessionFileFixture([{ type: "session", id: "s-tail", cwd: TMP, timestamp: nowIso() }]);
  writePointer(file);
  const session = new AttachedSession({ id: "s-tail", cwd: TMP, sessionFile: file, owner: writePointer(file), log: () => {} });
  const events = [];
  session.subscribe((ev) => events.push(ev));
  await session.start();
  events.length = 0; // start 的 ready 不算

  const append = (rec) => fs.appendFileSync(file, `${JSON.stringify(rec)}\n`);
  append({ type: "message", id: "u1", timestamp: nowIso(), message: { role: "user", content: [{ type: "text", text: "桌面敲的" }] } });
  append({
    type: "message",
    id: "a1",
    timestamp: nowIso(),
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "桌面的回答" },
        { type: "toolCall", id: "tc1", name: "bash", arguments: { cmd: "pwd" } },
      ],
      usage: { input: 7, output: 3, totalTokens: 10 },
      durationMs: 88,
      timestamp: Date.now(),
    },
  });
  append({ type: "message", id: "r1", timestamp: nowIso(), message: { role: "toolResult", toolCallId: "tc1", toolName: "bash", content: [{ type: "text", text: "/tmp" }] } });

  const deadline = Date.now() + 2_000; // 短轮询上限 2s（tail 间隔 500ms）
  while (Date.now() < deadline && !events.some((ev) => ev.type === "assistant_message")) {
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  session.stop("test-done");

  const types = events.map((ev) => ev.type);
  assert.ok(types.includes("assistant_message"), `没等到 assistant_message（拿到 ${types.join(",")}）`);
  const message = events.find((ev) => ev.type === "assistant_message");
  assert.equal(message.text, "桌面的回答");
  assert.equal(message.durationMs, 88);
  assert.equal(message.stopReason ?? null, null);
  assert.ok(types.includes("assistant_start"));
  assert.equal(types.filter((t) => t === "assistant_start").length, 1, "user 那条记录不许也被当成 assistant 发");
  assert.ok(types.includes("turn_end"));
  assert.ok(types.includes("tool_start") && events.find((ev) => ev.type === "tool_start").id === "tc1");
  assert.ok(types.includes("tool_end") && events.find((ev) => ev.type === "tool_end").preview === "/tmp");
  // 同一次 tail 里那条 user 记录也发了回显（attach-echo-r1）：恰好一条，且是文件里那句
  const echoes = events.filter((ev) => ev.type === "user_message");
  assert.equal(echoes.length, 1, `user 记录应恰好回显一条 user_message（拿到 ${echoes.length}）`);
  assert.equal(echoes[0].text, "桌面敲的");
  assert.equal(echoes[0].source, "attach");
  assert.ok(types.includes("status"), "文件增长应发 status");
});

await awaitTest("tail：user 记录 → 恰好一条 user_message（text 逐字 / source=attach / ts 来自文件）", async () => {
  const file = sessionFileFixture([{ type: "session", id: "s-admin", cwd: TMP, timestamp: nowIso() }]);
  writePointer(file);
  const session = new AttachedSession({ id: "s-admin", cwd: TMP, sessionFile: file, owner: writePointer(file), log: () => {} });
  const events = [];
  session.subscribe((ev) => events.push(ev));
  await session.start();
  events.length = 0; // start 的 ready 不算

  // 插件队列注入的那句（网页端以前不刷新就看不见；PLAN §0）
  const text = "【pi:auto:idle】继续：把 attach 的 user_message 补上";
  const recTs = nowIso();
  const rec = { type: "message", id: "u-echo", timestamp: recTs, message: { role: "user", content: [{ type: "text", text }] } };
  fs.appendFileSync(file, `${JSON.stringify(rec)}\n`);

  const waiting = Date.now() + 2_000; // tail 间隔 500 ms
  while (Date.now() < waiting && !events.some((ev) => ev.type === "user_message")) {
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  session.stop("test-done");

  const echoes = events.filter((ev) => ev.type === "user_message");
  assert.equal(echoes.length, 1, `user 记录应恰好回显一条（拿到 ${echoes.map((e) => e.type).join(",") || "空"}）`);
  assert.equal(echoes[0].text, text, "正文必须逐字（插件标签不能被截断/改写）");
  assert.equal(echoes[0].source, "attach", "attach 的文件投影必须带 source=attach（客户端才知道这是回显）");
  assert.equal(echoes[0].ts, new Date(recTs).toISOString(), "ts 取文件里那条记录的时间");
  // 阴性对照的另一面：user 记录不许污染 assistant 投影
  assert.equal(events.filter((ev) => ev.type === "assistant_start").length, 0, "user 记录不许当 assistant_start 发");
  assert.equal(events.filter((ev) => ev.type === "assistant_message").length, 0, "user 记录不许当 assistant_message 发");
  assert.equal(events.filter((ev) => ev.type === "turn_end").length, 0, "user 记录不许发 turn_end");
});

// ---------------------------------------------------------------- 6b) 慢上游：收口看尾部语义，不看静默时长
// 用户 2026-12-08 报的 bug：网关上游慢时，手机端「思考中…」1.2s 后消失、会话被判成已停止。
// 根因是旧实现用 ATTACH_SETTLE_MS=1200 的「文件静默」当收口判据。
const appendLine = (file, rec) => fs.appendFileSync(file, `${JSON.stringify(rec)}\n`);
const userRec = (text) => ({ type: "message", id: `u-${Math.random().toString(36).slice(2, 7)}`, timestamp: nowIso(), message: { role: "user", content: [{ type: "text", text }] } });
const assistantRec = (opts = {}) => ({
  type: "message",
  id: `a-${Math.random().toString(36).slice(2, 7)}`,
  timestamp: nowIso(),
  message: {
    role: "assistant",
    content: opts.content ?? [{ type: "text", text: "答完了" }],
    stopReason: opts.stopReason,
    timestamp: Date.now(),
  },
});
const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

await awaitTest("慢上游：user 消息后静默 2.5s 不得 settled，状态保持 thinking（客户端才显示思考中…）", async () => {
  const file = sessionFileFixture([{ type: "session", id: "s-slow", cwd: TMP, timestamp: nowIso() }]);
  writePointer(file);
  const session = new AttachedSession({ id: "s-slow", cwd: TMP, sessionFile: file, owner: writePointer(file), log: () => {} });
  const events = [];
  session.subscribe((ev) => events.push(ev));
  await session.start();
  events.length = 0;
  appendLine(file, userRec("上游很慢的一句"));
  // > 旧阈值（1200ms）：旧实现会在 1.2s 静默后发 settled
  await waitMs(ATTACH_TAIL_MS * 2 + 1_300);
  const snap = session.snapshot();
  session.stop("test-done");
  assert.equal(events.filter((ev) => ev.type === "settled").length, 0, "慢上游被误判成收口（settled）");
  assert.ok(events.some((ev) => ev.type === "status" && ev.status === "thinking"), `应发 status=thinking（拿到 ${events.map((e) => e.type + ":" + (e.status ?? "")).join(",")}）`);
  assert.equal(snap.status, "thinking", `状态应保持 thinking（拿到 ${snap.status}）`);
  assert.equal(snap.isStreaming, true, "isStreaming 应为 true");
});

await awaitTest("慢上游：toolResult / assistant(toolUse) 尾巴同样算 running，不 settled", async () => {
  const file = sessionFileFixture([{ type: "session", id: "s-tool", cwd: TMP, timestamp: nowIso() }]);
  writePointer(file);
  const session = new AttachedSession({ id: "s-tool", cwd: TMP, sessionFile: file, owner: writePointer(file), log: () => {} });
  const events = [];
  session.subscribe((ev) => events.push(ev));
  await session.start();
  events.length = 0;
  appendLine(file, userRec("跑个工具"));
  appendLine(file, assistantRec({ stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-slow", name: "bash", arguments: { cmd: "sleep 90" } }] }));
  appendLine(file, { type: "message", id: "r-slow", timestamp: nowIso(), message: { role: "toolResult", toolCallId: "tc-slow", toolName: "bash", content: [{ type: "text", text: "ok" }] } });
  await waitMs(ATTACH_TAIL_MS * 2 + 1_300);
  const snap = session.snapshot();
  session.stop("test-done");
  assert.equal(events.filter((ev) => ev.type === "settled").length, 0, "工具/等模型阶段被误判收口");
  assert.equal(snap.status, "running");
  assert.equal(snap.isStreaming, true);
});

await awaitTest("终态 assistant 落地 ⇒ 立即 settled（不再等静默窗口），状态回 idle", async () => {
  const file = sessionFileFixture([{ type: "session", id: "s-done", cwd: TMP, timestamp: nowIso() }]);
  writePointer(file);
  const session = new AttachedSession({ id: "s-done", cwd: TMP, sessionFile: file, owner: writePointer(file), log: () => {} });
  const events = [];
  session.subscribe((ev) => events.push(ev));
  await session.start();
  events.length = 0;
  appendLine(file, userRec("快答"));
  await waitMs(ATTACH_TAIL_MS + 200); // 让 user 行先落到 pending
  appendLine(file, assistantRec({ stopReason: "stop" }));
  const deadline = Date.now() + 1_500;
  while (Date.now() < deadline && !events.some((ev) => ev.type === "settled")) await waitMs(30);
  const snap = session.snapshot();
  session.stop("test-done");
  assert.equal(events.filter((ev) => ev.type === "settled").length, 1, "终态落盘后应收口一次");
  assert.equal(snap.status, "idle");
  assert.equal(snap.isStreaming, false);
});

await awaitTest("进会话时主人还在跑（尾部是 user）⇒ 快照就是 thinking/running，不是已完成", async () => {
  const file = sessionFileFixture([
    { type: "session", id: "s-mid", cwd: TMP, timestamp: nowIso() },
    userRec("半路进来看"),
  ]);
  writePointer(file);
  const session = new AttachedSession({ id: "s-mid", cwd: TMP, sessionFile: file, owner: writePointer(file), log: () => {} });
  await session.start();
  const snap = session.snapshot();
  session.stop("test-done");
  assert.equal(snap.status, "thinking", `尾行是 user 应判 thinking（拿到 ${snap.status}）`);
  assert.equal(snap.isStreaming, true);
});

await awaitTest("turnPending 纯函数：user/toolResult/toolUse ⇒ true；终态 assistant ⇒ false；未知 ⇒ null", async () => {
  const { turnPending } = await import("../src/attached-session.mjs");
  assert.equal(turnPending({ role: "user", content: [] }), true);
  assert.equal(turnPending({ role: "toolResult", content: [] }), true);
  assert.equal(turnPending({ role: "assistant", stopReason: "toolUse", content: [] }), true);
  assert.equal(turnPending({ role: "assistant", stopReason: "stop", content: [{ type: "toolCall", id: "t" }] }), true);
  assert.equal(turnPending({ role: "assistant", stopReason: "stop", content: [] }), false);
  assert.equal(turnPending({ role: "assistant", stopReason: "aborted", content: [] }), false);
  assert.equal(turnPending({ role: "system" }), null);
  assert.equal(turnPending(null), null);
});

// ---------------------------------------------------------------- 6c) 重同步：compaction/fork 重写后不许立刻误收口
// REVIEW P2-1：重写后尾行不是 message ⇒ `#refreshProjection` 把 pending 归 false，下一 tick 立刻 settled，
// 即使 owner 还在跑。口径：**重同步引起的 pending 丢失不算收口证据**（记 resyncPendingLostAt）。
const restartFile = (file, lines) => {
  // 新 inode 覆盖（真 compaction/fork 是写新文件再 rename），保证走 rotated/resync 分支。
  const tmp = `${file}.rewrite-${Math.random().toString(36).slice(2, 7)}`;
  fs.writeFileSync(tmp, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  fs.renameSync(tmp, file);
};
const compactionRecord = () => ({ type: "compaction", id: `c-${Math.random().toString(36).slice(2, 7)}`, timestamp: nowIso(), summary: "压缩后的历史摘要" });

await awaitTest("重同步重写（尾行不是 message）+ owner 心跳活 ⇒ 不得 settled、不落 idle（pending 丢失不算收口证据）", async () => {
  const file = sessionFileFixture([{ type: "session", id: "s-resync", cwd: TMP, timestamp: nowIso() }, userRec("跑一轮很长的")]);
  writePointer(file);
  const session = new AttachedSession({ id: "s-resync", cwd: TMP, sessionFile: file, owner: writePointer(file), log: () => {} });
  const events = [];
  session.subscribe((ev) => events.push(ev));
  await session.start();
  assert.equal(session.snapshot().status, "thinking", "前置：尾部是 user 应判 thinking");
  events.length = 0; // ready 不算
  // compaction/fork：重写成「session 头 + compaction 记录」，尾行不是 message ⇒ 投影里一条消息都没有
  restartFile(file, [{ type: "session", id: "s-resync", cwd: TMP, timestamp: nowIso() }, compactionRecord()]);
  await waitMs(ATTACH_TAIL_MS * 2 + 1_300);
  const snap = session.snapshot();
  session.stop("test-done");
  assert.equal(events.filter((ev) => ev.type === "settled").length, 0, `重同步后 owner 还在跑，不该 settled（拿到 ${events.map((e) => e.type).join(",")}）`);
  assert.notEqual(snap.status, "idle", `重同步丢 pending 不得落 idle（拿到 ${snap.status}）`);
  assert.equal(snap.isStreaming, true, "重同步期间 isStreaming 应保持 true");
});

await awaitTest("重同步挂账 30 min 兜底：owner 仍活、没有新 message ⇒ 到期必须收口一次", async () => {
  const file = sessionFileFixture([{ type: "session", id: "s-resync-timeout", cwd: TMP, timestamp: nowIso() }, userRec("跑一轮很长的")]);
  writePointer(file);
  const session = new AttachedSession({ id: "s-resync-timeout", cwd: TMP, sessionFile: file, owner: writePointer(file), log: () => {} });
  const events = [];
  session.subscribe((ev) => events.push(ev));
  await session.start();
  events.length = 0;
  restartFile(file, [{ type: "session", id: "s-resync-timeout", cwd: TMP, timestamp: nowIso() }, compactionRecord()]);
  await waitMs(ATTACH_TAIL_MS * 2 + 300); // 走完 resync，挂账已落
  assert.ok(session.resyncPendingLostAt > 0, "前置：重写后应挂账 resyncPendingLostAt");
  assert.equal(events.filter((ev) => ev.type === "settled").length, 0, "兜底到期前不该 settled");
  // 把「进入 pending 的时刻」回拨到超过兜底阈值：owner 心跳照样活着（没人改指针），
  // 于是只剩 `ATTACH_PENDING_MAX_MS` 到期这一条凭据能收口 —— 判断被删掉就会永远转圈。
  session.pendingSince = Date.now() - ATTACH_PENDING_MAX_MS - 1_000;
  await waitMs(ATTACH_TAIL_MS * 3);
  const snap = session.snapshot();
  session.stop("test-done");
  assert.equal(events.filter((ev) => ev.type === "settled").length, 1, `30 min 到期应恰好 settled 一次（拿到 ${events.map((e) => e.type).join(",")}）`);
  assert.equal(snap.status, "idle", `兜底收口后状态应是 idle（拿到 ${snap.status}）`);
  assert.equal(session.resyncPendingLostAt, 0, `收口后 resync 挂账必须清掉（拿到 ${session.resyncPendingLostAt}）`);
});

await awaitTest("重同步阴性控制：同场景但 owner 心跳停 ⇒ 必须 settled（不是恒不收口）", async () => {
  const file = sessionFileFixture([{ type: "session", id: "s-resync-stale", cwd: TMP, timestamp: nowIso() }, userRec("跑一轮很长的")]);
  writePointer(file);
  const session = new AttachedSession({ id: "s-resync-stale", cwd: TMP, sessionFile: file, owner: writePointer(file), log: () => {} });
  const events = [];
  session.subscribe((ev) => events.push(ev));
  await session.start();
  events.length = 0;
  restartFile(file, [{ type: "session", id: "s-resync-stale", cwd: TMP, timestamp: nowIso() }, compactionRecord()]);
  // 心跳过期（updatedAt 早于 TTL）⇒ readOwner 判 stale-heartbeat ⇒ 必须收口
  writePointer(file, { updatedAt: new Date(Date.now() - 10 * 60_000).toISOString() });
  const deadline = Date.now() + ATTACH_TAIL_MS * 4;
  while (Date.now() < deadline && !events.some((ev) => ev.type === "settled")) await waitMs(30);
  const snap = session.snapshot();
  session.stop("test-done");
  assert.ok(events.some((ev) => ev.type === "settled"), `owner 心跳停后必须 settled（拿到 ${events.map((e) => e.type).join(",")}）`);
  assert.equal(snap.status, "closed", `owner_gone 收口后会话进 closed（拿到 ${snap.status}）`);
});

await awaitTest("重同步后落新 message ⇒ 恢复 running，终态 assistant 落地后正常 settled 一次", async () => {
  const file = sessionFileFixture([{ type: "session", id: "s-resync-live", cwd: TMP, timestamp: nowIso() }, userRec("跑一轮很长的")]);
  writePointer(file);
  const session = new AttachedSession({ id: "s-resync-live", cwd: TMP, sessionFile: file, owner: writePointer(file), log: () => {} });
  const events = [];
  session.subscribe((ev) => events.push(ev));
  await session.start();
  events.length = 0;
  restartFile(file, [{ type: "session", id: "s-resync-live", cwd: TMP, timestamp: nowIso() }, compactionRecord()]);
  await waitMs(ATTACH_TAIL_MS * 2 + 300); // 走完 resync + 至少一个 tick
  assert.equal(events.filter((ev) => ev.type === "settled").length, 0, "重同步后不该 settled");
  appendLine(file, userRec("重写之后的下一句"));
  await waitMs(ATTACH_TAIL_MS * 2 + 300);
  const mid = session.snapshot();
  assert.equal(mid.status, "thinking", `新 message 落地应恢复 thinking（拿到 ${mid.status}）`);
  assert.equal(mid.isStreaming, true);
  assert.equal(events.filter((ev) => ev.type === "settled").length, 0, "恢复 running 期间不该 settled");
  appendLine(file, assistantRec({ stopReason: "stop" }));
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline && !events.some((ev) => ev.type === "settled")) await waitMs(30);
  const snap = session.snapshot();
  session.stop("test-done");
  assert.equal(events.filter((ev) => ev.type === "settled").length, 1, "终态落地应收口恰好一次");
  assert.equal(snap.status, "idle");
  assert.equal(snap.isStreaming, false);
});

// ---------------------------------------------------------------- 6d) R2：按 rec.id 记账去重（有界）
// 同一条落盘 message 记录只发一次：文件被截断/重写后再读到旧记录不许重发（手机端会看到重复气泡，
// turnIndex/messageIndex/messageCount 也跟着涨）。记账在 resync 后不清空；缺 rec.id 的旧格式保持旧行为。
const waitUntil = async (pred, timeout = 2_500) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline && !pred()) await waitMs(30);
  return pred();
};
const dupUserRec = (id, text) => ({ type: "message", id, timestamp: nowIso(), message: { role: "user", content: [{ type: "text", text }] } });
const dupAssistantRec = (id, text) => ({
  type: "message",
  id,
  timestamp: nowIso(),
  message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: Date.now() },
});

await awaitTest("R2 去重：重复 rec.id 的 message 记录（user/assistant/toolResult）只发一次，不同 id 正常发", async () => {
  const file = sessionFileFixture([{ type: "session", id: "s-dedup", cwd: TMP, timestamp: nowIso() }]);
  writePointer(file);
  const session = new AttachedSession({ id: "s-dedup", cwd: TMP, sessionFile: file, owner: writePointer(file), log: () => {} });
  const events = [];
  session.subscribe((ev) => events.push(ev));
  await session.start();
  events.length = 0;

  const batch = [
    dupUserRec("dup-u", "同一句"),
    dupAssistantRec("dup-a", "同一条回答"),
    { type: "message", id: "dup-r", timestamp: nowIso(), message: { role: "toolResult", toolCallId: "tc-dup", toolName: "bash", content: [{ type: "text", text: "ok" }] } },
  ];
  for (const rec of batch) appendLine(file, rec);
  assert.ok(
    await waitUntil(() => events.some((ev) => ev.type === "tool_end")),
    `第一批记录没发出来（拿到 ${events.map((e) => e.type).join(",")}）`,
  );
  const seqAfterFirst = session.seq;
  assert.equal(events.filter((ev) => ev.type === "user_message").length, 1);
  assert.equal(events.filter((ev) => ev.type === "assistant_message").length, 1);
  assert.equal(events.filter((ev) => ev.type === "tool_end").length, 1);
  const countsAfterFirst = {
    turnIndex: session.turnIndex,
    messageIndex: session.messageIndex,
    messageCount: session.state.messageCount,
    status: session.state.status,
    isStreaming: session.state.isStreaming,
  };

  // 第二批：逐字重复同一批记录（同 rec.id）+ 一条新 id 的 user 记录
  for (const rec of batch) appendLine(file, rec);
  appendLine(file, dupUserRec("new-u", "新的一句"));
  assert.ok(
    await waitUntil(() => events.filter((ev) => ev.type === "user_message").length >= 2),
    `新 id 的记录没发出来（拿到 ${events.filter((e) => e.type === "user_message").length} 条 user_message）`,
  );
  await waitMs(ATTACH_TAIL_MS + 200); // 再等一个 tick，确认没有迟到的重复帧
  session.stop("test-done");

  const users = events.filter((ev) => ev.type === "user_message");
  assert.equal(users.length, 2, `重复 rec.id 不许再发 user_message（拿到 ${users.length} 条）`);
  assert.equal(users[1].text, "新的一句");
  assert.equal(events.filter((ev) => ev.type === "assistant_message").length, 1, "重复 rec.id 的 assistant 不许再发");
  assert.equal(events.filter((ev) => ev.type === "assistant_start").length, 1, "重复 rec.id 的 assistant 不许再发 assistant_start");
  assert.equal(events.filter((ev) => ev.type === "turn_end").length, 1, "重复 rec.id 不许再发 turn_end");
  assert.equal(events.filter((ev) => ev.type === "tool_end").length, 1, "重复 rec.id 的 toolResult 不许再发 tool_end");
  assert.equal(session.messageIndex, countsAfterFirst.messageIndex, "重复 rec.id 不许推进 messageIndex");
  assert.equal(session.turnIndex, countsAfterFirst.turnIndex + 1, "只有新 id 的 user 记录推进 turnIndex");
  assert.equal(session.state.messageCount, countsAfterFirst.messageCount + 1, "重复 rec.id 不许涨 messageCount");
  // 被丢弃的记录一个事件也不发：第一批之后到新记录之前的 seq 不应被重复批占用
  assert.ok(session.seq > seqAfterFirst, "新记录本身要发事件");
});

await awaitTest("R2 去重：不动 state —— 只喂重复 rec.id 时 status/isStreaming 一并保持不变", async () => {
  const file = sessionFileFixture([{ type: "session", id: "s-dedup-state", cwd: TMP, timestamp: nowIso() }]);
  writePointer(file);
  const session = new AttachedSession({ id: "s-dedup-state", cwd: TMP, sessionFile: file, owner: writePointer(file), log: () => {} });
  const events = [];
  session.subscribe((ev) => events.push(ev));
  await session.start();
  events.length = 0;
  // 先把 st-u 真的发一次（才会入账），再用终态 assistant 把 pending 收口回 idle
  const stUser = dupUserRec("st-u", "先一句");
  appendLine(file, stUser);
  assert.ok(await waitUntil(() => events.filter((ev) => ev.type === "user_message").length === 1), "前置：st-u 应先发一次");
  appendLine(file, dupAssistantRec("st-a", "答完"));
  assert.ok(await waitUntil(() => events.some((ev) => ev.type === "settled")), "前置：终态 assistant 应能收口");
  const before = { seq: session.seq, status: session.state.status, isStreaming: session.state.isStreaming, messageCount: session.state.messageCount };
  events.length = 0;
  // 重复喂已发过的 user rec.id（会让 pending 变回 thinking 的那条）：必须被丢弃，state 一字节不动
  appendLine(file, stUser);
  await waitMs(ATTACH_TAIL_MS * 2 + 200);
  const emitted = events.slice(); // stop() 自己的 closed 事件不算（先取走再断言）
  const after = {
    seq: session.seq,
    status: session.state.status,
    isStreaming: session.state.isStreaming,
    messageCount: session.state.messageCount,
  };
  session.stop("test-done");
  assert.equal(emitted.length, 0, `重复记录不许发任何事件（拿到 ${emitted.map((e) => e.type).join(",")}）`);
  assert.deepEqual(after, before, "重复记录不许推进 seq / 改 status / isStreaming / messageCount");
});

await awaitTest("R2 旧格式：缺 rec.id 的 message 记录仍按旧行为发（不静默吞消息）", async () => {
  const file = sessionFileFixture([{ type: "session", id: "s-noid", cwd: TMP, timestamp: nowIso() }]);
  writePointer(file);
  const session = new AttachedSession({ id: "s-noid", cwd: TMP, sessionFile: file, owner: writePointer(file), log: () => {} });
  const events = [];
  session.subscribe((ev) => events.push(ev));
  await session.start();
  events.length = 0;
  // 同一条（无 id）写两遍：旧格式不编造键，两遍都发（宁可重复也不能吞）
  const legacy = { type: "message", timestamp: nowIso(), message: { role: "user", content: [{ type: "text", text: "老格式没 id" }] } };
  appendLine(file, legacy);
  appendLine(file, legacy);
  assert.ok(await waitUntil(() => events.filter((ev) => ev.type === "user_message").length >= 2), "无 rec.id 的旧格式记录必须照旧发");
  session.stop("test-done");
  assert.equal(events.filter((ev) => ev.type === "user_message").length, 2, "旧格式两条都发");
  assert.equal(session.emittedRecordIds.size, 0, "缺 rec.id 的记录不记账（不编造键）");
});

await awaitTest("R2 有界：记账超 ATTACH_EMITTED_MAX 后最老的 id 被淘汰（FIFO），不无限增长", async () => {
  const file = sessionFileFixture([{ type: "session", id: "s-bound", cwd: TMP, timestamp: nowIso() }]);
  writePointer(file);
  const session = new AttachedSession({ id: "s-bound", cwd: TMP, sessionFile: file, owner: writePointer(file), log: () => {} });
  const events = [];
  session.subscribe((ev) => events.push(ev));
  await session.start();
  events.length = 0;
  const total = ATTACH_EMITTED_MAX + 2;
  const lines = [];
  for (let i = 0; i < total; i++) lines.push(`${JSON.stringify(dupUserRec(`b-${i}`, `第 ${i} 句`))}\n`);
  fs.appendFileSync(file, lines.join(""));
  assert.ok(
    await waitUntil(() => events.filter((ev) => ev.type === "user_message").length >= total, 8_000),
    `一次 tail 没吃完 ${total} 条（拿到 ${events.filter((e) => e.type === "user_message").length} 条）`,
  );
  assert.equal(session.emittedRecordIds.size, ATTACH_EMITTED_MAX, `记账必须被限制在 ${ATTACH_EMITTED_MAX}（拿到 ${session.emittedRecordIds.size}）`);
  assert.equal(session.emittedRecordOrder.length, ATTACH_EMITTED_MAX, "FIFO 数组与 Set 同长，不无限增长");
  assert.equal(session.emittedRecordIds.has("b-0"), false, "最老的 b-0 应已被淘汰");
  assert.equal(session.emittedRecordIds.has("b-1"), false, "次老的 b-1 也应已被淘汰");
  assert.equal(session.emittedRecordIds.has(`b-${total - 1}`), true, "最新的 id 仍在记账里");

  // 被淘汰的 b-0 再出现 ⇒ 重新发；仍在账上的最新 id 再出现 ⇒ 丢弃
  const emittedBefore = events.filter((ev) => ev.type === "user_message").length;
  appendLine(file, dupUserRec("b-0", "被淘汰后又来"));
  appendLine(file, dupUserRec(`b-${total - 1}`, "仍在账上"));
  assert.ok(
    await waitUntil(() => events.filter((ev) => ev.type === "user_message").length >= emittedBefore + 1),
    "被淘汰的 b-0 再出现应重新发",
  );
  await waitMs(ATTACH_TAIL_MS + 200);
  session.stop("test-done");
  const users = events.filter((ev) => ev.type === "user_message");
  assert.equal(users.length, emittedBefore + 1, `只有被淘汰的 b-0 重发（拿到 ${users.length - emittedBefore} 条新增）`);
  assert.equal(users[users.length - 1].text, "被淘汰后又来");
  assert.equal(session.emittedRecordIds.size, ATTACH_EMITTED_MAX, "重发后记账仍被限制在上限");
});

await awaitTest("R2 记账跨 resync 不清空：文件重写（rotated）后再读到旧 rec.id 不重发", async () => {
  const file = sessionFileFixture([{ type: "session", id: "s-dedup-resync", cwd: TMP, timestamp: nowIso() }]);
  writePointer(file);
  const session = new AttachedSession({ id: "s-dedup-resync", cwd: TMP, sessionFile: file, owner: writePointer(file), log: () => {} });
  const events = [];
  session.subscribe((ev) => events.push(ev));
  await session.start();
  events.length = 0;
  const keep = dupUserRec("keep-1", "重写前的那句");
  appendLine(file, keep);
  assert.ok(await waitUntil(() => events.filter((ev) => ev.type === "user_message").length === 1), "前置：keep-1 应先发一次");
  // compaction/fork 重写（新 inode）⇒ rotated/resync
  restartFile(file, [{ type: "session", id: "s-dedup-resync", cwd: TMP, timestamp: nowIso() }, compactionRecord()]);
  const newIno = fs.statSync(file).ino;
  assert.ok(await waitUntil(() => session.tail.ino === newIno), "前置：应走完 resync");
  // 重写后旧 rec.id 再次出现在文件里 ⇒ 记账还在，必须丢弃；新 id 正常发
  appendLine(file, keep);
  appendLine(file, dupUserRec("keep-2", "重写后的新一句"));
  assert.ok(await waitUntil(() => events.some((ev) => ev.type === "user_message" && ev.text === "重写后的新一句")), "新 id 应正常发");
  await waitMs(ATTACH_TAIL_MS + 200);
  session.stop("test-done");
  const users = events.filter((ev) => ev.type === "user_message");
  assert.equal(users.length, 2, `重写后旧 rec.id 不许重发（拿到 ${users.map((e) => e.text).join("|")}）`);
  assert.equal(users.filter((e) => e.text === "重写前的那句").length, 1, "旧 rec.id 只发过那一次");
});

await awaitTest("tail：owner 掉线 ⇒ settled + stop(owner_gone)，registry 里被移除", async () => {
  const file = sessionFileFixture([{ type: "session", id: "s-gone", cwd: TMP, timestamp: nowIso() }]);
  const { registry, spawned } = fakeRegistry();
  writePointer(file);
  const session = await registry.open({ id: "s-gone", cwd: TMP, sessionFile: file });
  assert.equal(session.mode, "attached");
  const events = [];
  session.subscribe((ev) => events.push(ev));
  const closed = new Promise((resolve) => session.subscribe((ev) => ev.type === "closed" && resolve(ev.reason)));
  dropPointer(file);
  const reason = await Promise.race([closed, new Promise((resolve) => setTimeout(() => resolve("timeout"), 3 * ATTACH_TAIL_MS))]);
  assert.equal(reason, "owner_gone");
  assert.ok(events.some((ev) => ev.type === "settled"));
  assert.equal(registry.get("s-gone"), null);
  assert.equal(spawned.length, 0);
});

await awaitTest("0 消息桌面会话：entry=null 时按 id 从 owner 指针定位文件并 attach（不 spawn）", async () => {
  const id = `0msg-${Date.now().toString(36)}`;
  const file = path.join(TMP, `2026-12-07_${id}.jsonl`);
  fs.writeFileSync(file, ""); // 桌面刚开会话：0 消息、findSession 扫不到
  writePointer(file);
  const found = findSessionFileById(id);
  assert.equal(found, fs.realpathSync(file), "按 id 应能从 pointer.sessionFile 定位到文件");
  assert.equal(findSessionFileById(`absent-${id}`), null, "不存在的 id 必须返回 null（不许凭猜 attach）");
  const { registry, spawned } = fakeRegistry();
  const session = await registry.open({ id, cwd: TMP, sessionFile: found });
  assert.equal(session.mode, "attached", `0 消息会话仍应 attach（mode=${session.mode}）`);
  assert.equal(spawned.length, 0, "attach 不许 spawn");
  session.stop("test-done");
});

// ---------------------------------------------------------------- 6e) 续接已有历史的计数种入
// Lane W 发现的 bug：AttachedSession 构造时 turnIndex/messageIndex 恒 0，attach 续接已有历史后
// 新落盘记录从 L1:1 起，会与历史首条 assistant 撞号（客户端 live key 冲突）。修复 = start() 按
// 活动路径种入计数（与 LiveSession.adoptCounters 同口径）。
await awaitTest("计数种入：历史已有 L1:1 时，attach 后新落盘记录顺延到 L2:2（不撞号）", async () => {
  const file = sessionFileFixture([
    { type: "session", id: "s-attach-counters", cwd: TMP, timestamp: nowIso() },
    { type: "message", id: "u1", parentId: null, timestamp: nowIso(), message: { role: "user", content: [{ type: "text", text: "历史提问" }] } },
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: nowIso(),
      message: { role: "assistant", content: [{ type: "text", text: "历史回答" }], stopReason: "stop", timestamp: Date.now() },
    },
  ]);
  writePointer(file);
  const session = new AttachedSession({ id: "s-attach-counters", cwd: TMP, sessionFile: file, owner: writePointer(file), log: () => {} });
  const events = [];
  session.subscribe((ev) => events.push(ev));
  await session.start();
  assert.equal(session.turnIndex, 1, `start() 应按历史活动路径种入 turnIndex=1（拿到 ${session.turnIndex}）`);
  assert.equal(session.messageIndex, 1, `start() 应按历史活动路径种入 messageIndex=1（拿到 ${session.messageIndex}）`);
  events.length = 0;
  appendLine(file, dupUserRec("u2", "继续"));
  appendLine(file, dupAssistantRec("a2", "继续回答"));
  assert.ok(await waitUntil(() => events.some((ev) => ev.type === "assistant_message")), "新落盘的 assistant 应发出 assistant_message");
  session.stop("test-done");
  const start = events.find((ev) => ev.type === "assistant_start");
  const msg = events.find((ev) => ev.type === "assistant_message");
  assert.equal(start?.turnIndex, 2, `assistant_start.turnIndex 应顺延到 2（拿到 ${start?.turnIndex}）`);
  assert.equal(start?.messageIndex, 2, `assistant_start.messageIndex 应顺延到 2（拿到 ${start?.messageIndex}）`);
  assert.equal(msg?.turnIndex, 2, `assistant_message.turnIndex 应顺延到 2（拿到 ${msg?.turnIndex}）`);
  assert.equal(msg?.messageIndex, 2, `assistant_message.messageIndex 应顺延到 2（拿到 ${msg?.messageIndex}）`);
  assert.notEqual(`${msg?.turnIndex}:${msg?.messageIndex}`, "1:1", "不许与历史首条 assistant 撞号（L1:1）");
});

// ---------------------------------------------------------------- 7) 坏样本自证
const probeSrc = path.join(TMP, "probe");
fs.cpSync(path.join(ROOT, "src"), path.join(probeSrc, "src"), { recursive: true });
// 坏样本副本也要能解析真依赖（`pi-session-integrity/core`）：把 hub 自己的 node_modules 链进去，
// 否则副本会退到 CLI 兜底，这两条自证就不再是「hub 消费插件协议」的阴性控制。
const hubModules = path.join(ROOT, "node_modules");
if (fs.existsSync(hubModules)) fs.symlinkSync(hubModules, path.join(probeSrc, "node_modules"), "dir");
const probeFile = sessionFileFixture([{ type: "session", id: "s-probe", cwd: TMP, timestamp: nowIso() }]);
writePointer(probeFile);
const probeRunner = path.join(probeSrc, "probe-runner.mjs");
fs.writeFileSync(
  probeRunner,
  `import { Registry } from "./src/registry.mjs";
const registry = new Registry({
  log: () => {},
  // 假 LiveSession：坏样本里也不能真 spawn pi
  createSession: () => ({ id: "fake", closed: false, state: { status: "idle" }, async start() { return this; }, stop() {}, snapshot: () => ({}) }),
});
const session = await registry.open({ id: "s-probe", cwd: ${JSON.stringify(TMP)}, sessionFile: ${JSON.stringify(probeFile)} });
if (session.mode !== "attached") {
  console.error("NOT ATTACHED mode=" + session.mode);
  process.exit(1);
}
session.stop("probe");
console.log("ATTACHED");
`,
);
const probeEnv = { ...process.env };
const runProbe = () =>
  spawnSync(process.execPath, [probeRunner], { cwd: probeSrc, env: probeEnv, encoding: "utf8", timeout: 30_000 });

test("坏样本自证：基线（真源码）probe 必须 attach", () => {
  const run = runProbe();
  assert.equal(run.status, 0, `probe exit=${run.status} ${run.stderr}`);
  assert.match(run.stdout, /ATTACHED/);
});

test("坏样本自证：把「活 owner 判活」改成恒 false ⇒ attach 断言必须红", () => {
  const target = path.join(probeSrc, "src", "session-owner.mjs");
  const original = fs.readFileSync(target, "utf8");
  const mutated = original.replace(/alive: true/g, "alive: false");
  assert.notEqual(mutated, original, "坏样本没改到任何一行（锚点漂了，这条自证会变成恒绿）");
  fs.writeFileSync(target, mutated);
  try {
    const run = runProbe();
    assert.notEqual(run.status, 0, `判活恒 false 时 probe 仍通过：${run.stdout}`);
    assert.match(run.stderr + run.stdout, /NOT ATTACHED/);
  } finally {
    fs.writeFileSync(target, original);
  }
});


// 计数种入的阴性控制：坏实现（start() 不种入计数 ⇒ 从 0 起）必须让 probe 判红。
const counterProbeRunner = path.join(probeSrc, "counter-probe.mjs");
fs.writeFileSync(
  counterProbeRunner,
  `import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AttachedSession } from "./src/attached-session.mjs";
import { AGENT_DIR } from "./src/config.mjs";
import * as core from "pi-session-integrity/core";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-counter-probe-"));
const file = path.join(dir, "s.jsonl");
const ts = new Date().toISOString();
const lines = [
  { type: "session", id: "s-probe-counters", cwd: dir, timestamp: ts },
  { type: "message", id: "u1", parentId: null, timestamp: ts, message: { role: "user", content: [{ type: "text", text: "u1" }] } },
  { type: "message", id: "a1", parentId: "u1", timestamp: ts, message: { role: "assistant", content: [{ type: "text", text: "a1" }], stopReason: "stop", timestamp: Date.now() } },
];
fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\\n") + "\\n");
const claim = core.tryClaimOwner(file, { pid: process.pid, cwd: dir, token: "probe" }, { agentDir: AGENT_DIR });
if (!claim.ok) {
  console.error("COUNTER_PROBE_FAIL claim " + claim.reason);
  process.exit(1);
}
const session = new AttachedSession({ id: "s-probe-counters", cwd: dir, sessionFile: file, owner: claim.owner, log: () => {} });
const events = [];
session.subscribe((ev) => events.push(ev));
await session.start();
const started = { t: session.turnIndex, m: session.messageIndex };
fs.appendFileSync(file, JSON.stringify({ type: "message", id: "u2", parentId: "a1", timestamp: new Date().toISOString(), message: { role: "user", content: [{ type: "text", text: "u2" }] } }) + "\\n");
fs.appendFileSync(file, JSON.stringify({ type: "message", id: "a2", parentId: "u2", timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: "a2" }], stopReason: "stop", timestamp: Date.now() } }) + "\\n");
const deadline = Date.now() + 2500;
while (Date.now() < deadline && !events.some((ev) => ev.type === "assistant_message")) await new Promise((r) => setTimeout(r, 30));
session.stop("probe");
const msg = events.find((ev) => ev.type === "assistant_message");
const ok = started.t === 1 && started.m === 1 && msg?.turnIndex === 2 && msg?.messageIndex === 2;
if (!ok) {
  console.error("COUNTER_PROBE_FAIL " + JSON.stringify({ started, msg: msg && { t: msg.turnIndex, m: msg.messageIndex } }));
  process.exit(1);
}
console.log("COUNTER_PROBE_OK");
process.exit(0);
`,
);
const probeCounterEnv = { ...process.env };
const runCounterProbe = () =>
  spawnSync(process.execPath, [counterProbeRunner], { cwd: probeSrc, env: probeCounterEnv, encoding: "utf8", timeout: 30_000 });

test("坏样本自证：计数种入基线（真源码）probe 必须绿", () => {
  const run = runCounterProbe();
  assert.equal(run.status, 0, `counter probe exit=${run.status} ${run.stderr}`);
  assert.match(run.stdout, /COUNTER_PROBE_OK/);
});

test("坏样本自证：attach start() 不种入计数 ⇒ 新记录撞 L1:1，probe 必须红", () => {
  const target = path.join(probeSrc, "src", "attached-session.mjs");
  const original = fs.readFileSync(target, "utf8");
  const find = "    const counters = countersFromMessages(messages);\n    this.turnIndex = counters.turnIndex;\n    this.messageIndex = counters.messageIndex;";
  assert.ok(original.includes(find), "坏样本锚点不存在（计数种入代码漂了）");
  const mutated = original.replace(find, "    // mutant: counters stay 0");
  assert.notEqual(mutated, original, "坏样本没改到任何一行");
  fs.writeFileSync(target, mutated);
  try {
    const run = runCounterProbe();
    assert.notEqual(run.status, 0, `不种入计数时 probe 仍通过：${run.stdout}`);
    assert.match(run.stderr + run.stdout, /COUNTER_PROBE_FAIL/);
  } finally {
    fs.writeFileSync(target, original);
  }
});

// ---------------------------------------------------------------- 收尾
for (const session of [attached, attachOpened.session, deadOpened.session, offOpened.session, selfOpened.session]) {
  try {
    session?.stop?.("test-done");
  } catch {
    /* ignore */
  }
}
fs.rmSync(TMP, { recursive: true, force: true });
console.log(fail === 0 ? `OWNER-ATTACH: OK (${pass} passed)` : `OWNER-ATTACH: ${fail} FAILURE(S)`);
process.exit(fail === 0 ? 0 : 1);
