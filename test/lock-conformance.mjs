#!/usr/bin/env node
// 协议一致性闸门：把「hub 内置实现」与「pi-session-lock 插件」放在同一批夹具上跑，
// 逐条比对锁目录命名、判定取值、claim 语义、owner.json 字段。
//
// 为什么需要它：hub 与插件共享的是一份**落盘协议**（锁目录名 + owner.json + 「什么算活着」），
// 不是代码。以前这两份实现靠人眼对齐，已经漂过一次（`classify` 的 pid 缺失保护只有 hub 有）。
// 加了这条闸门之后，任何一边改算法而另一边没跟 ⇒ 这里变红，而不是等真机上两个工具
// 对同一把锁给出相反判定（一个判 dead 去回收、一个判 unknown 让着）。
//
// 口径：比对的是**消费面**（`peek` / `claim` / `release` / `lockDirFor`），不是内部 helper；
// 插件未安装时只校验内置实现与常量表（诚实 SKIP，不假装比过两边）。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, "..", "src");
const PROTOCOL_URL = pathToFileURL(path.join(SRC, "lock-protocol.mjs")).href;
const FALLBACK_URL = pathToFileURL(path.join(SRC, "session-lock-fallback.mjs")).href;
const HUB_LOCK_URL = pathToFileURL(path.join(SRC, "session-lock.mjs")).href;

// 逃生阀若被设上，测的就不是锁了（`PI_HUB_SESSION_LOCK_CORE` 不删：它是显式指针，不是逃生阀）。
delete process.env.PI_SESSION_LOCK;
delete process.env.PI_HUB_NO_SESSION_LOCK;

const PROTOCOL = await import(PROTOCOL_URL);
const HUB = await import(HUB_LOCK_URL);
const FALLBACK = await import(FALLBACK_URL);
// 这个测试要拿**插件本体**来比：生产代码已经不再猜作者本机的仓目录布局，
// 所以这里按「显式 > 装载器已解析 > 开发机并列 checkout 约定」自己找，找不到就诚实只测内置实现。
const PLUGIN_HINT = await (async () => {
  const hints = [];
  if (process.env.PI_SESSION_LOCK_CONFORMANCE_CORE) hints.push(["PI_SESSION_LOCK_CONFORMANCE_CORE", process.env.PI_SESSION_LOCK_CONFORMANCE_CORE]);
  if (HUB.lockSource === "plugin") hints.push(["hub 装载器解析（corePath）", HUB.corePath]);
  try {
    hints.push(["require.resolve('pi-session-lock/core')", createRequire(import.meta.url).resolve("pi-session-lock/core")]);
  } catch {
    /* 没装 */
  }
  hints.push(
    ["并列 checkout（~/pi-plugins/pi-session-lock）", path.join(os.homedir(), "pi-plugins", "pi-session-lock", "core.mjs")],
    ["并列 checkout（<repo>/../pi-session-lock）", path.join(HERE, "..", "..", "pi-session-lock", "core.mjs")],
  );
  for (const [why, file] of hints) {
    if (file && fs.existsSync(file)) return { why, file };
  }
  return null;
})();
const PLUGIN = PLUGIN_HINT ? await import(pathToFileURL(PLUGIN_HINT.file).href) : null;

let pass = 0;
let fail = 0;
let skip = 0;
const test = (name, fn) => {
  try {
    fn();
    pass++;
    console.log(`PASS ${name}`);
  } catch (err) {
    fail++;
    console.log(`FAIL ${name}\n     ${err.message}`);
  }
};
const skipTest = (name, why) => {
  skip++;
  console.log(`SKIP ${name} — ${why}`);
};

const IMPLS = PLUGIN ? [["plugin", PLUGIN], ["fallback", FALLBACK]] : [["fallback", FALLBACK]];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-lock-conformance-"));
const agentDir = path.join(tmp, "agent");
const HOST = os.hostname();
const children = [];

function readBootId() {
  try {
    return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return "";
  }
}

function readStartTicks(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return rest[19] ?? "";
  } catch {
    return "";
  }
}

const BOOT = readBootId();

/** 起一个活着的 node 子进程当 owner（跨平台，不依赖 pid 1 是否存在）。 */
function liveChild() {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" });
  children.push(child);
  return child;
}

/** 起一个进程再杀掉，拿一个「确实已经没了」的 pid。 */
async function deadPid() {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((resolve) => child.on("exit", resolve));
  return child.pid;
}

const me = FALLBACK.identity();const sessionFileFor = (name) => {
  const file = path.join(tmp, "sessions", `${name}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "");
  return file;
};

/** 把一个 owner.json 夹具写进该会话的锁目录（用协议自己的 lockDirFor 算路径）。 */
function writeOwner(sessionFile, owner) {
  const dir = PROTOCOL.lockDirFor(sessionFile, { agentDir });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (owner !== "MALFORMED") fs.writeFileSync(PROTOCOL.ownerPath(dir), `${JSON.stringify(owner, null, 2)}\n`);
  else fs.writeFileSync(PROTOCOL.ownerPath(dir), "{ not json");
  return dir;
}

const ownerBase = (pid, over = {}) => ({
  v: 1,
  pid,
  host: HOST,
  bootId: BOOT,
  startTicks: readStartTicks(pid),
  instanceId: "fixture-owner",
  source: "conformance-fixture",
  sessionFile: "/tmp/fixture.jsonl",
  acquiredAt: new Date().toISOString(),
  ...over,
});

// ---------------- 1. 常量表与插件版本闸门 ----------------
test("身份复用键就是插件那一把 Symbol.for", () => {
  assert.equal(String(PROTOCOL.IDENTITY_KEY), "Symbol(pi.session-lock.identity)");
  assert.equal(FALLBACK.identity().instanceId, globalThis[PROTOCOL.IDENTITY_KEY]?.instanceId);
});
test("hub 的 SUPPORTED_CORE_API 与协议常量表同源", () => {
  assert.equal(HUB.supportedCoreApi, PROTOCOL.SUPPORTED_CORE_API);
  assert.equal(PROTOCOL.SUPPORTED_CORE_API, 1);
});

test("内置实现导出了消费面全集（缺一个就是 fallback 自己半残）", () => {
  for (const name of PROTOCOL.REQUIRED_CORE_EXPORTS) {
    assert.equal(typeof FALLBACK[name], "function", `fallback 缺 ${name}`);
  }
});

// 插件侧的比对：没装插件时**诚实 SKIP**（打印原因，不假装比过两边），不是失败。
const NO_PLUGIN_WHY = "没找到 pi-session-lock 的 core.mjs（未安装插件 / 没设 PI_SESSION_LOCK_CONFORMANCE_CORE）";
if (PLUGIN) {
  test("插件 CORE_API_VERSION 与协议一致", () => {
    assert.equal(PLUGIN.CORE_API_VERSION, PROTOCOL.SUPPORTED_CORE_API);
  });
  test("插件导出消费面全集", () => {
    for (const name of PROTOCOL.REQUIRED_CORE_EXPORTS) {
      assert.equal(typeof PLUGIN[name], "function", `plugin 缺 ${name}`);
    }
  });
  test("同进程加载两实现 ⇒ 共用同一个身份（否则会互相判成「别人」）", () => {
    assert.equal(PLUGIN.identity().instanceId, FALLBACK.identity().instanceId);
    assert.equal(PLUGIN.identity().instanceId, globalThis[PROTOCOL.IDENTITY_KEY]?.instanceId);
  });
} else {
  skipTest("插件 CORE_API_VERSION 与协议一致", NO_PLUGIN_WHY);
  skipTest("插件导出消费面全集", NO_PLUGIN_WHY);
  skipTest("同进程加载两实现 ⇒ 共用同一个身份", NO_PLUGIN_WHY);
}

test("自动发现候选：固定形状、每条都写理由、不扫作者本机的仓目录布局", () => {
  // 形状固定（3 条）：本包 node_modules / 全局并列 <prefix>/lib/node_modules / pi 自己的包目录。
  // 判据不是「路径长什么样」，而是「只能由安装前缀或 pi 的文档化目录推出来」——
  // 所以这里直接钉死期望集合：加一条新猜测就必须同时改这里（有人签字）。
  const here = "/opt/x/lib/node_modules/pi-hub-server/src";
  const home = "/home/someone";
  const list = PROTOCOL.lockCoreCandidates({ here, home });
  assert.deepEqual(
    list.map((c) => c.file),
    [
      path.join(here, "..", "node_modules", "pi-session-lock", "core.mjs"),
      path.join(here, "..", "..", "pi-session-lock", "core.mjs"),
      path.join(home, ".pi", "agent", "npm", "node_modules", "pi-session-lock", "core.mjs"),
    ],
  );
  for (const c of list) {
    assert.ok(typeof c.why === "string" && c.why.length > 0, `候选 ${c.file} 没写理由`);
    assert.ok(!c.file.includes("pi-plugins"), `候选扫到了作者本机的仓目录：${c.file}`);
  }
});

test("显式 PI_HUB_SESSION_LOCK_CORE 指针排第一（用户能覆盖任何猜测）", () => {
  const prev = process.env.PI_HUB_SESSION_LOCK_CORE;
  process.env.PI_HUB_SESSION_LOCK_CORE = "/tmp/explicit/core.mjs";
  try {
    const list = PROTOCOL.lockCoreCandidates({ here: "/opt/x/lib/node_modules/pi-hub-server/src", home: "/home/someone" });
    assert.equal(list[0].file, "/tmp/explicit/core.mjs");
  } finally {
    if (prev === undefined) delete process.env.PI_HUB_SESSION_LOCK_CORE;
    else process.env.PI_HUB_SESSION_LOCK_CORE = prev;
  }
});

// ---------------- 2. 锁目录命名 ----------------
{
  const existing = sessionFileFor("dir-existing");
  const slash = path.join(tmp, "sessions", "dir-nonexistent.jsonl");
  const symlink = path.join(tmp, "sessions", "dir-symlink.jsonl");
  try {
    fs.symlinkSync(existing, symlink);
  } catch {
    /* 没有 symlink 权限的平台就跳过这一条路径样本 */
  }
  const samples = [
    ["已存在的绝对路径", existing],
    ["还不存在的绝对路径", slash],
    ["相对路径", path.relative(process.cwd(), existing) || "."],
  ];
  if (fs.existsSync(symlink)) samples.push(["符号链接", symlink]);

  for (const [label, file] of samples) {
    test(`锁目录命名一致：${label}`, () => {
      const expected = PROTOCOL.lockDirFor(file, { agentDir });
      assert.match(path.basename(expected), /^[0-9a-f]{64}\.lock$/);
      for (const [name, impl] of IMPLS) {
        assert.equal(impl.lockDirFor(file, { agentDir }), expected, `${name} 算出的锁目录不同`);
      }
    });
  }
}

// ---------------- 3. peek 判定取值表 ----------------
// 每个 case：准备一把锁，期望两实现给出**同一个** state（并等于 expected）。
const live = liveChild();
const livePid = live.pid;
const dead = await deadPid();

const cases = [
  ["没有锁目录", null, "none"],
  ["owner 是活着的别的进程", ownerBase(livePid), "live"],
  ["owner 的 pid 已经没了", ownerBase(dead), "dead"],
  ["owner 的 bootId 与本次开机不同", BOOT ? ownerBase(livePid, { bootId: "boot-before-reboot" }) : null, "dead"],
  ["owner 在另一台主机", ownerBase(livePid, { host: "another-host" }), "unknown"],
  ["owner 的 startTicks 对不上（pid 被复用）", BOOT ? ownerBase(livePid, { startTicks: "0" }) : null, "dead"],
  ["锁目录存在但没有 owner.json", "NO_OWNER", "unknown"],
  ["owner.json 不是 JSON", "MALFORMED", "unknown"],
  ["owner 缺 pid 字段", ownerBase(livePid, { pid: undefined }), "unknown"],
];

for (const [name, owner, expected] of cases) {
  if (owner === null && name.includes("bootId")) {
    skipTest(`peek 判定：${name}`, "本平台读不到 boot_id，插件与内置实现都跳过重启判定");
    continue;
  }
  if (owner === null && name.includes("startTicks")) {
    skipTest(`peek 判定：${name}`, "本平台读不到 /proc starttime");
    continue;
  }
  test(`peek 判定一致：${name} → ${expected}`, () => {
    const states = [];
    for (const [implName, impl] of IMPLS) {
      const file = sessionFileFor(`peek-${implName}-${cases.findIndex((c) => c[0] === name)}`);
      if (owner === "NO_OWNER") fs.mkdirSync(PROTOCOL.lockDirFor(file, { agentDir }), { recursive: true, mode: 0o700 });
      else if (owner !== null) writeOwner(file, owner);
      const probe = impl.peek(file, { agentDir });
      states.push([implName, probe.state]);
      assert.equal(probe.state, expected, `${implName} 判成 ${probe.state}（${probe.reason}），期望 ${expected}`);
    }
    const uniq = new Set(states.map(([, s]) => s));
    assert.equal(uniq.size, 1, `两实现判定不一致：${JSON.stringify(states)}`);
  });
}

// ---------------- 4. claim / release 语义 ----------------
test("claim 遇到活着的别人 ⇒ conflict，且不覆盖 owner", () => {
  for (const [implName, impl] of IMPLS) {
    const file = sessionFileFor(`claim-live-${implName}`);
    const dir = writeOwner(file, ownerBase(livePid));
    const before = fs.readFileSync(PROTOCOL.ownerPath(dir), "utf8");
    const res = impl.claim(file, { agentDir, source: "conformance" });
    assert.equal(res.ok, false, `${implName} 抢到了别人的活锁`);
    assert.equal(res.state, "conflict", `${implName} state=${res.state} (${res.reason})`);
    assert.equal(fs.readFileSync(PROTOCOL.ownerPath(dir), "utf8"), before, `${implName} 覆盖了别人的 owner.json`);
  }
});

test("claim 遇到 dead ⇒ 回收并 owned，release 后归零", () => {
  for (const [implName, impl] of IMPLS) {
    const file = sessionFileFor(`claim-dead-${implName}`);
    writeOwner(file, ownerBase(dead));
    const res = impl.claim(file, { agentDir, source: "conformance" });
    assert.equal(res.state, "owned", `${implName} 没回收死锁：${res.state} (${res.reason})`);
    impl.release(res.dir);
    assert.equal(fs.existsSync(res.dir), false, `${implName} release 后锁目录还在`);
  }
});

test("release 只删自己的：别人的 owner 必须留着", () => {
  for (const [implName, impl] of IMPLS) {
    const file = sessionFileFor(`release-foreign-${implName}`);
    const dir = writeOwner(file, ownerBase(livePid, { instanceId: "someone-else" }));
    impl.release(dir);
    assert.equal(fs.existsSync(dir), true, `${implName} 删掉了别人的锁`);
  }
});

// ---------------- 5. 自己写下的 owner.json 形状 ----------------
test("两实现写下的 owner.json 必备字段与 sessionFile 口径一致", () => {
  const shapes = [];
  for (const [implName, impl] of IMPLS) {
    const file = sessionFileFor(`shape-${implName}`);
    const res = impl.claim(file, { agentDir, source: "conformance", idleYield: true });
    assert.equal(res.state, "owned", `${implName} 抢锁失败：${res.reason}`);
    const owner = impl.readOwner(res.dir);
    for (const field of PROTOCOL.OWNER_REQUIRED_FIELDS) {
      assert.ok(field in owner, `${implName} 的 owner.json 缺 ${field}`);
    }
    assert.equal(owner.sessionFile, PROTOCOL.canonicalSessionPath(file), `${implName} 的 owner.sessionFile 不是规范绝对路径`);
    assert.equal(owner.idleYield, true, `${implName} 没记 idleYield（桌面扩展靠它判断对面会松手）`);
    assert.ok(PROTOCOL.OWNER_VERDICTS.includes(impl.classify(owner).kind), `${implName} classify 给出取值域外的结果`);
    shapes.push([implName, Object.keys(owner).sort()]);
    impl.release(res.dir);
  }
  if (shapes.length === 2) {
    assert.deepEqual(shapes[0][1], shapes[1][1], "两实现写下的字段集不同（读方需要按并集容忍）");
  } else {
    skipTest("两实现写下的字段集逐字相同", NO_PLUGIN_WHY);
  }
  assert.equal(FALLBACK.identity().instanceId, me.instanceId, "身份在原地被换掉了");
});

// ---------------- 收尾 ----------------
for (const child of children) {
  try {
    child.kill("SIGKILL");
  } catch {
    /* 已退出 */
  }
}
fs.rmSync(tmp, { recursive: true, force: true });

if (!PLUGIN) {
  console.log(
    `\n注意：没找到 pi-session-lock 的 core.mjs（HUB.lockSource=${HUB.lockSource}），本次只校验了内置实现与常量表；` +
      `要比对插件请设 PI_SESSION_LOCK_CONFORMANCE_CORE=<path>/core.mjs。`,
  );
} else if (HUB.lockSource !== "plugin") {
  console.log(`\n注意：插件来自 ${PLUGIN_HINT.why}（不是 hub 装载器解析的），生产路径当前是 ${HUB.lockSource}。`);
}
console.log(`\nlock-conformance: ${pass} pass, ${fail} fail, ${skip} skip（实现：${IMPLS.map(([n]) => n).join(" + ")}）`);
process.exit(fail ? 1 : 0);
