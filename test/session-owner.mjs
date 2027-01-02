#!/usr/bin/env node
/**
 * `src/session-owner.mjs` 的指针读侧单测：`mode` 的翻译口（`ownerMode` / `livePlan`）与
 * `readOwner()` 的 `mode` 透出。
 *
 * 为什么要单独立一份：peek-mode-r1 把「有人只是打开着会话」（指针 `mode:"viewer"`）与
 * 「有人在写」（`mode:"owner"`）分成了两种动作，而这两个动作的**唯一**判据就是这两个函数。
 * 端到端行为在 `test/peek-mode.mjs`（真服务端 + 假 pi），这里只锁纯函数与指针读取本身。
 *
 * 契约（pi-session-integrity 当前与 `latest` 契约版本 3 对齐；接管/锁口径沿用 0.6.0 协商版，2026-12-13）：
 *   - 同一份指针文件上**只增**字段 `mode: "owner" | "viewer"`；
 *   - 没有这个字段（0.5.x 指针）⇒ 按 `owner` 处理，行为与改动前逐字节一致；
 *   - 只有**小写字面值** `owner` / `viewer` 被承认；其余（`"VIEWER"`、`true`、空串…）一律
 *     按 `owner` 处理并在 `readOwner().reason` 里标出来 —— 未知值绝不许把会话静默变成「只是打开着」。
 *
 * 隔离：`PI_HUB_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR` / `PI_HUB_CONFIG_DIR` 全指到一次性临时目录；
 * 「活主人」用真的活着的 pid（父进程）+ 真实 `/proc` starttime，判活走生产代码，不用桩。
 * 指针文件**手写**（不调插件的 `tryClaimOwner`）—— 0.5.7 的插件还不写 `mode`，契约不等 npm 发布。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-session-owner-"));
const AGENT_DIR = path.join(TMP, "agent");
fs.mkdirSync(AGENT_DIR, { recursive: true });
process.env.PI_HUB_CONFIG_DIR = path.join(TMP, "config");
process.env.PI_CODING_AGENT_SESSION_DIR = path.join(TMP, "sessions");
process.env.PI_HUB_AGENT_DIR = AGENT_DIR;
delete process.env.PI_HUB_EXTRA_SESSION_DIRS;

await import("./_isolate.mjs");
const { writeSessionFixture } = await import("./_isolate.mjs");
const { readOwner, ownerMode, livePlan, ownerPath, ownerLockHeld, ownerLockStale, waitOwnerLockFree } = await import("../src/session-owner.mjs");
const core = await import("pi-session-integrity/core");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

/** 真的活着的 pid（跑测试的 node 的父进程）扮演「桌面上那个 pi」。 */
const LIVE_PID = process.ppid;
const LIVE_START = core.procStartTime(LIVE_PID);

/** 手写一份 owner 指针（字段表 = 插件那份 `owners/<key>.owner.json`）。`mode` = undefined 就不写该字段。 */
function writePointer(file, { mode, pid = LIVE_PID, startTime = LIVE_START } = {}) {
  const pointer = ownerPath(file);
  fs.mkdirSync(path.dirname(pointer), { recursive: true });
  const record = {
    v: core.OWNER_VERSION,
    token: "fixture-token",
    pid,
    startTime: String(startTime),
    sessionFile: file,
    cwd: TMP,
    updatedAt: new Date().toISOString(),
  };
  if (mode !== undefined) record.mode = mode;
  fs.writeFileSync(pointer, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
}

// ---------- 1) ownerMode：唯一一份 mode 翻译 ----------
{
  check("ownerMode：缺字段 ⇒ owner（0.5.x 指针向后兼容）", ownerMode({ pid: 1 }) === "owner", ownerMode({ pid: 1 }));
  check("ownerMode：null / undefined 记录 ⇒ owner", ownerMode(null) === "owner" && ownerMode(undefined) === "owner");
  check("ownerMode：显式 owner / viewer 原样翻译", ownerMode({ mode: "owner" }) === "owner" && ownerMode({ mode: "viewer" }) === "viewer");
  const others = ["VIEWER", "Viewer", "viewer ", " viewer", "", " reader", true, 1, {}];
  check(
    "ownerMode：其余字面值（大小写/空格/真值/空串）一律 owner，不许静默变成 viewer",
    others.every((mode) => ownerMode({ mode }) === "owner"),
    JSON.stringify(others.map((mode) => ownerMode({ mode }))),
  );
}

// ---------- 2) livePlan：一份判定 → 一个动作 ----------
{
  const plan = (info, opts) => livePlan(info, { selfPid: 1, ...opts });
  check("livePlan：无指针 ⇒ spawn", plan({ owner: null, alive: false, reason: "no-pointer" }).kind === "spawn");
  check(
    "livePlan：坏 JSON / 死指针 ⇒ spawn（可接管，fail-open）",
    plan({ owner: null, alive: false, reason: "bad-json" }).kind === "spawn" &&
      plan({ owner: { pid: 2, mode: "viewer" }, alive: false, reason: "pid-gone" }).kind === "spawn",
  );
  check("livePlan：活 owner ⇒ attach", plan({ owner: { pid: 2, mode: "owner" }, alive: true, reason: "alive" }).kind === "attach");
  check("livePlan：活 viewer ⇒ viewer（只读路径不 spawn）", plan({ owner: { pid: 2, mode: "viewer" }, alive: true, reason: "alive" }).kind === "viewer");
  check("livePlan：没有 mode 字段的活指针 ⇒ attach（与改动前一致）", plan({ owner: { pid: 2 }, alive: true, reason: "alive" }).kind === "attach");
  check("livePlan：未知 mode 字面值 ⇒ attach（按 owner 处理）", plan({ owner: { pid: 2, mode: "VIEWER" }, alive: true, reason: "alive" }).kind === "attach");
  check("livePlan：指针就是本进程 ⇒ spawn（hub 自己不是外部持有者）", plan({ owner: { pid: 1, mode: "viewer" }, alive: true, reason: "self" }).kind === "spawn");
  check(
    "livePlan：owner 是本会话的 pi 子进程 ⇒ spawn（viewer 也一样）",
    plan({ owner: { pid: 2, mode: "owner" }, alive: true, reason: "alive" }, { childPid: 2 }).kind === "spawn" &&
      plan({ owner: { pid: 2, mode: "viewer" }, alive: true, reason: "alive" }, { childPid: 2 }).kind === "spawn",
  );
  // 接管语义（沿用 0.6.0 协商版）：viewer 可被另一进程首写接管 —— plan 只描述「现在是谁」，判据由调用方现读。
  const takeover = plan({ owner: { pid: 3, mode: "viewer" }, alive: true, reason: "alive" });
  check("livePlan：viewer 的判定带上持有者 pid（调用方要现读，不许缓存）", takeover.owner.pid === 3 && takeover.mode === "viewer");
  check("livePlan：reason 原样透出（诊断用）", takeover.reason === "alive" && plan({ owner: null, alive: false, reason: "no-core(x)" }).reason === "no-core(x)");
  check(
    "livePlan：owner 判据不可用（core+CLI 均不可用）⇒ 标记 ownerUnavailable，不当作确认无主人",
    (() => {
      const p1 = plan({ owner: null, alive: false, reason: "no-core(MODULE_NOT_FOUND (resolve))" });
      const p2 = plan({ owner: null, alive: false, reason: "other", ownerUnavailable: true });
      const confirmed = plan({ owner: null, alive: false, reason: "no-pointer" });
      return p1.ownerUnavailable === true && p1.kind === "spawn" && p2.ownerUnavailable === true && confirmed.ownerUnavailable === false;
    })(),
  );
}

// ---------- 3) readOwner：mode 透出 + 向后兼容 ----------
{
  const file = writeSessionFixture("session-owner-read", TMP);
  writePointer(file, { mode: "viewer" });
  const viewer = readOwner(file);
  check("readOwner：活 viewer 指针 ⇒ alive + mode=viewer", viewer.alive === true && viewer.mode === "viewer", `${viewer.alive}/${viewer.mode}/${viewer.reason}`);
  check("readOwner：其余字段不变（pid / reason / stalePointer）", viewer.owner.pid === LIVE_PID && viewer.reason === "alive" && viewer.stalePointer === false, viewer.reason);

  writePointer(file, { mode: "owner" });
  check("readOwner：显式 mode=owner ⇒ mode=owner", readOwner(file).mode === "owner");

  writePointer(file, { mode: undefined });
  const legacy = readOwner(file);
  check("readOwner：老指针没有 mode ⇒ mode=owner（向后兼容硬断言）", legacy.mode === "owner" && legacy.alive === true && legacy.reason === "alive", `${legacy.mode}/${legacy.reason}`);

  writePointer(file, { mode: "VIEWER" });
  const bad = readOwner(file);
  check("readOwner：未知 mode 字面值 ⇒ mode=owner 且 reason 标明", bad.mode === "owner" && bad.reason === "alive+bad-mode(VIEWER)", bad.reason);

  writePointer(file, { mode: "viewer", pid: 999_999, startTime: "1" });
  const dead = readOwner(file);
  check("readOwner：死 viewer 指针 ⇒ alive=false（mode 仍透出，但判据是 alive）", dead.alive === false && dead.mode === "viewer" && dead.reason === "pid-gone", `${dead.alive}/${dead.mode}/${dead.reason}`);

  fs.rmSync(ownerPath(file), { force: true });
  const none = readOwner(file);
  check("readOwner：无指针 ⇒ alive=false 且 mode 缺省 owner（不许当判据）", none.alive === false && none.mode === "owner" && none.reason === "no-pointer", `${none.mode}/${none.reason}`);
}

// ---------- 4) 指针临界区锁：新鲜锁 ⇒ 等；残骸（死 pid / 锁龄 > 5 s）⇒ 当无锁 ----------
{
  const file = writeSessionFixture("lock-stale", TMP, "锁残骸");
  const lock = ownerPath(file).replace(/\.owner\.json$/, ".lock");

  // 新鲜锁 + 活持有者（本进程真实 pid/starttime）：必须判「持有中」
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, "holder.json"), JSON.stringify({ pid: LIVE_PID, startTime: LIVE_START }));
  check("ownerLockHeld：新鲜锁 + 活持有者 ⇒ true", ownerLockHeld(file) === true, String(ownerLockHeld(file)));
  check("ownerLockStale：新鲜锁 + 活持有者 ⇒ false（不是残骸）", ownerLockStale(lock) === false);
  const waited = await waitOwnerLockFree(file, { timeoutMs: 120, stepMs: 20 });
  check("waitOwnerLockFree：锁一直不释放 ⇒ 限时后返回 false（不无限等）", waited === false);

  // 残骸 A：持有者 pid 已死（kill -9 打穿临界区）⇒ 当无锁，不许把会话永久判死
  fs.writeFileSync(path.join(lock, "holder.json"), JSON.stringify({ pid: 999_999, startTime: "1" }));
  check("ownerLockHeld：死持有者的锁 ⇒ false（残骸，插件口径）", ownerLockHeld(file) === false);
  check("ownerLockStale：死持有者 ⇒ true", ownerLockStale(lock) === true);
  check("waitOwnerLockFree：残骸锁 ⇒ 立刻返回 true（不空等 2 s）", (await waitOwnerLockFree(file, { timeoutMs: 2000, stepMs: 20 })) === true);

  // 残骸 B：锁龄 > 5 s（进程被挂起/在锁里崩溃）⇒ 即使 pid 活着也当无锁
  fs.writeFileSync(path.join(lock, "holder.json"), JSON.stringify({ pid: LIVE_PID, startTime: LIVE_START }));
  const old = new Date(Date.now() - 10_000);
  fs.utimesSync(lock, old, old);
  check("ownerLockStale：锁龄 > 5 s ⇒ true（临界区远短于 5 s）", ownerLockStale(lock) === true);
  check("ownerLockHeld：锁龄 > 5 s ⇒ false", ownerLockHeld(file) === false);

  fs.rmSync(lock, { recursive: true, force: true });
  check("ownerLockHeld：锁已释放 ⇒ false", ownerLockHeld(file) === false);
  check("ownerLockStale：锁不存在 ⇒ true（当无锁）", ownerLockStale(lock) === true);
}

try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* 清理失败不影响结论 */
}

console.log(failures === 0 ? "SESSION-OWNER: OK" : `SESSION-OWNER: ${failures} FAILURE(S)`);
assert.equal(failures, 0);
