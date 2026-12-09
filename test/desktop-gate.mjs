#!/usr/bin/env node
/**
 * src/desktop-gate.mjs 单测：开机闸门「人已在图形桌面 ⇒ 不拉自动化会话」。
 *
 * 为什么全用假时钟/假 probe：真跑会真的 systemctl 探桌面、真的 sleep 到 boot+5m。
 *
 * 阴性控制（证明判据不是恒绿/恒红）：
 *   - grace=0（闸门关）时 probe **恒 true** 也必须放行 —— 否则「关闸门」被 probe 结果劫持；
 *   - probe 恒 false + 已过 deadline ⇒ 只探一次就 pass（不空转）；
 *   - 模板预算不变量用旧值 120s 代入必须红（否则只是把期望值抄了一遍，没判别力）。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const {
  DEFAULT_POLL_MS,
  DESKTOP_UNIT,
  awaitDesktopGate,
  bootTimeMs,
  isDesktopActive,
} = await import("../src/desktop-gate.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const checkEq = (name, actual, expected) =>
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`);

/** 假时钟：now/sleep 共享一个毫秒刻度，sleep 只是前进（不真的等）。 */
const makeClock = (start = 1_000_000) => {
  const clock = { t: start, sleeps: [] };
  clock.now = () => clock.t;
  clock.sleep = async (ms) => {
    clock.sleeps.push(ms);
    clock.t += ms;
  };
  return clock;
};

// ---------- 1. 判据常量 ----------
checkEq("常量：5s 轮询 / graphical-session.target", [DEFAULT_POLL_MS, DESKTOP_UNIT], [5000, "graphical-session.target"]);

// ---------- 2. bootTimeMs ----------
{
  const ok = bootTimeMs({ readFile: () => "cpu 1 2 3\nbtime 1796824650\nprocesses 9\n" });
  checkEq("btime 解析成 ms", [ok.ok, ok.bootMs], [true, 1796824650000]);
  const noBtime = bootTimeMs({ readFile: () => "cpu 1 2 3\n", nowMs: 42 });
  checkEq("没有 btime 行 → ok:false 且退回 nowMs", [noBtime.ok, noBtime.bootMs], [false, 42]);
  const thrown = bootTimeMs({
    readFile: () => {
      throw new Error("ENOENT");
    },
    nowMs: 7,
  });
  checkEq("读不到 /proc/stat（非 Linux）→ ok:false 且退回 nowMs", [thrown.ok, thrown.bootMs], [false, 7]);
}

// ---------- 3. awaitDesktopGate：不睡觉的判定 ----------
{
  const clock = makeClock();
  let probes = 0;
  const res = await awaitDesktopGate({
    graceMs: 0,
    bootMs: clock.now(),
    probe: () => {
      probes += 1;
      return true;
    },
    now: clock.now,
    sleep: clock.sleep,
  });
  checkEq("grace=0（闸门关）⇒ probe 恒 true 也放行、一次都不探", [res.skipped, probes, clock.sleeps.length], [false, 0, 0]);
}
{
  const clock = makeClock();
  const logs = [];
  const res = await awaitDesktopGate({
    graceMs: 300_000,
    bootMs: clock.now(),
    probe: () => true,
    now: clock.now,
    sleep: clock.sleep,
    log: (l) => logs.push(l),
  });
  checkEq("桌面已活跃 ⇒ 立刻跳过（不等满 5 min）", [res.skipped, res.waitedMs, res.polls, clock.sleeps.length], [true, 0, 1, 0]);
  check("journal 行：wait 一行 + hit 一行", logs.length === 2 && logs[0].includes("desktop_gate grace=300s") && logs[1].includes("desktop_gate=hit"), JSON.stringify(logs));
}
{
  // 人在 boot+12s 进桌面：闸门必须在此之前一直等，等到就跳过。
  const clock = makeClock();
  const start = clock.now();
  const res = await awaitDesktopGate({
    graceMs: 20_000,
    bootMs: start,
    probe: () => clock.now() - start >= 12_000,
    now: clock.now,
    sleep: clock.sleep,
  });
  checkEq("中途进桌面 ⇒ 在 15s 那个探点 hit（不是等满 20s，也不是漏掉）", [res.skipped, res.waitedMs, res.polls], [true, 15_000, 4]);
}
{
  // headless：一直没人进桌面 ⇒ 到 boot+grace 放行，且按 pollMs 分片睡，不空转。
  const clock = makeClock();
  const start = clock.now();
  const logs = [];
  const res = await awaitDesktopGate({
    graceMs: 20_000,
    bootMs: start,
    probe: () => false,
    now: clock.now,
    sleep: clock.sleep,
    log: (l) => logs.push(l),
  });
  checkEq("无人进桌面 ⇒ 到 grace 才放行", [res.skipped, res.waitedMs, res.polls, clock.sleeps], [false, 20_000, 5, [5000, 5000, 5000, 5000]]);
  check("journal 行：pass 而不是 hit", logs.at(-1).includes("desktop_gate=pass"), JSON.stringify(logs));
}
{
  // 手工/异常重跑：开局就已过 deadline ⇒ 只探一次（不空转、不倒退睡）。
  const clock = makeClock();
  const res = await awaitDesktopGate({
    graceMs: 20_000,
    bootMs: clock.now() - 30_000,
    probe: () => false,
    now: clock.now,
    sleep: clock.sleep,
  });
  checkEq("已过 boot+grace ⇒ 单次探完就放行", [res.skipped, res.polls, clock.sleeps.length], [false, 1, 0]);
}
{
  // 尾部余量小于 pollMs 时不能睡过头（否则越过 deadline 还不知道）。
  const clock = makeClock();
  const res = await awaitDesktopGate({
    graceMs: 12_000,
    bootMs: clock.now(),
    probe: () => false,
    now: clock.now,
    sleep: clock.sleep,
    pollMs: 5000,
  });
  checkEq("最后一觉只睡到 deadline（12s = 5+5+2）", [res.waitedMs, clock.sleeps], [12_000, [5000, 5000, 2000]]);
}

// ---------- 4. isDesktopActive 的状态解析 ----------
{
  const fakeRun = (state, err = null) => (cmd, args, opts, cb) => {
    assert.equal(cmd, "systemctl");
    assert.deepEqual(args, ["--user", "is-active", "graphical-session.target"]);
    cb(err, state);
  };
  check("active ⇒ true", (await isDesktopActive({ execFileImpl: fakeRun("active\n") })) === true);
  // is-active 对 inactive 返回退出码 3：判据只看 stdout。
  check("inactive + 退出码 3 ⇒ false", (await isDesktopActive({ execFileImpl: fakeRun("inactive\n", Object.assign(new Error("x"), { code: 3 })) })) === false);
  check("systemctl 不存在 ⇒ false（不抛）", (await isDesktopActive({ execFileImpl: fakeRun("", Object.assign(new Error("x"), { code: "ENOENT" })) })) === false);
  check("空 stdout ⇒ false", (await isDesktopActive({ execFileImpl: fakeRun("") })) === false);
}

// ---------- 5. 单元模板的不变量（预算一致性） ----------
{
  const tpl = fs.readFileSync(path.join(import.meta.dirname, "..", "systemd", "pi-hub-boot.service.in"), "utf8");
  const graceMatch = /--desktop-grace\s+(\d+)(s|m|h)/.exec(tpl);
  const unitToMs = { s: 1000, m: 60_000, h: 3_600_000 };
  const graceMs = graceMatch ? Number(graceMatch[1]) * unitToMs[graceMatch[2]] : 0;
  const waitMatch = /--wait-ready\s+(\d+)(s|m)/.exec(tpl);
  const waitMs = waitMatch ? Number(waitMatch[1]) * unitToMs[waitMatch[2]] : 0;
  const timeoutMs = Number(/TimeoutStartSec=(\d+)/.exec(tpl)?.[1]) * 1000;
  check("模板：ExecStart 带 --desktop-grace", graceMs > 0, `graceMs=${graceMs}`);
  // 服务在 boot+90s 起：闸门最多等 grace-90s，再等 hub 就绪 wait，再留 60s 给 HTTP。
  const budget = graceMs - 90_000 + waitMs + 60_000;
  check("模板：TimeoutStartSec > 闸门+wait-ready+收尾预算（否则自己 mid-wait 被 SIGTERM）", timeoutMs > budget, `timeout=${timeoutMs} budget=${budget}`);
  // 阴性控制：旧值 120s 代入必须不满足（证明上式有判别力，不是恒真）。
  check("阴性控制：120s 预算不满足", 120_000 > budget === false, `120s vs budget=${budget}`);
}

console.log(failures === 0 ? "DESKTOP-GATE: OK" : `DESKTOP-GATE: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
