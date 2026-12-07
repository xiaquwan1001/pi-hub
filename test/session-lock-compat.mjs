#!/usr/bin/env node
// 兼容闸门：用假 core 逐场景验证 src/session-lock.mjs 的「先验 CORE_API_VERSION、再验函数」。
//
// 背景：插件 0.6.0 起把 CORE_API_VERSION 冻结为对外契约（core.mjs:35，README「冻结面」：
// 不匹配就自己降级，不要猜算法）。旧 hub 只看 7 个函数是否存在 ⇒ 版本对不上也照用，
// 等于拿未知算法去抢锁。每个降级场景都先断言「假 core 的函数是齐的」，证明只靠函数
// 存在性会误判为 plugin，版本闸门才是真正让它降级的那一条。
//
// 加载期用 `?case=N` 打散 ESM 缓存：session-lock.mjs 在模块求值时读 env/候选路径。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, "..", "src");
const LOCK_URL = pathToFileURL(path.join(SRC, "session-lock.mjs")).href;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-lock-compat-"));
const REQUIRED = ["identity", "lockDirFor", "peek", "claim", "release", "classify", "readOwner"];

let pass = 0;
let fail = 0;
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      pass++;
      console.log(`PASS ${name}`);
    })
    .catch((err) => {
      fail++;
      console.log(`FAIL ${name}\n     ${err.message}`);
    });
}

let caseSeq = 0;
/** 在「只让本 case 的 core 生效」的环境里 import 一次 session-lock.mjs（缓存用 query 打散）。 */
async function loadWith(corePath, moduleUrl = LOCK_URL) {
  const prevCore = process.env.PI_HUB_SESSION_LOCK_CORE;
  process.env.PI_HUB_SESSION_LOCK_CORE = corePath;
  const lines = [];
  const origError = console.error;
  console.error = (...args) => lines.push(args.join(" "));
  try {
    const mod = await import(`${moduleUrl}${moduleUrl.includes("?") ? "&" : "?"}case=${++caseSeq}`);
    return { mod, lines };
  } finally {
    console.error = origError;
    if (prevCore === undefined) delete process.env.PI_HUB_SESSION_LOCK_CORE;
    else process.env.PI_HUB_SESSION_LOCK_CORE = prevCore;
  }
}

const FUNCS = `
export const identity = () => ({ pid: process.pid, host: "test", bootId: "", startTicks: "" });
export const lockDirFor = () => ${JSON.stringify(path.join(TMP, "locks", "x.lock"))};
export const peek = () => ({ state: "none" });
export const claim = () => ({ ok: true, state: "owned", dir: "" });
export const release = () => {};
export const classify = () => "none";
export const readOwner = () => null;
`;

/** 造一个假插件包（core.mjs + package.json 版本 9.9.9）；body 里省略的函数用 drop 去掉。 */
function fakePlugin(name, body, { drop = [] } = {}) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  let core = body;
  for (const fn of drop) core = core.replace(new RegExp(`export const ${fn} =[^;]+;`, "g"), "");
  fs.writeFileSync(path.join(dir, "core.mjs"), core);
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: `fake-${name}`, version: "9.9.9" }));
  return path.join(dir, "core.mjs");
}

const V1 = `export const CORE_API_VERSION = 1;\n${FUNCS}`;

await test("v1 + 函数齐 ⇒ plugin，上报插件版本与 core API", async () => {
  const core = fakePlugin("v1", V1);
  const { mod } = await loadWith(core);
  assert.equal(mod.lockSource, "plugin");
  assert.equal(mod.corePath, core);
  assert.equal(mod.coreApiVersion, 1);
  assert.equal(mod.pluginVersion, "9.9.9");
  assert.equal(mod.lockReason, null);
  assert.equal(mod.capabilities().platform, process.platform);
});

await test("CORE_API_VERSION=0 ⇒ 显式降级 + 一行原因（函数齐也不许用）", async () => {
  const core = fakePlugin("v0", `export const CORE_API_VERSION = 0;\n${FUNCS}`);
  const fake = await import(pathToFileURL(core).href);
  // 阴性对照：旧实现只看这 7 个函数，它们一个不少 ⇒ 会误判为 plugin。
  for (const fn of REQUIRED) assert.equal(typeof fake[fn], "function", `假 core 应导出 ${fn}`);
  const { mod, lines } = await loadWith(core);
  assert.equal(mod.lockSource, "fallback");
  assert.equal(mod.coreApiVersion, null);
  assert.equal(mod.pluginVersion, null);
  assert.match(mod.lockReason, /CORE_API_VERSION=0/);
  assert.match(mod.lockReason, /不兼容/);
  assert.equal(lines.length, 1, `降级必须打且只打一行原因，实际 ${lines.length} 行`);
  assert.match(lines[0], /CORE_API_VERSION=0/);
});

await test("缺少 CORE_API_VERSION ⇒ 降级（不猜算法）", async () => {
  const core = fakePlugin("noversion", FUNCS);
  const { mod, lines } = await loadWith(core);
  assert.equal(mod.lockSource, "fallback");
  assert.equal(mod.coreApiVersion, null);
  assert.match(mod.lockReason, /缺少 CORE_API_VERSION/);
  assert.equal(lines.length, 1);
});

await test("v1 但缺函数 readOwner ⇒ 降级并点名缺哪个", async () => {
  const core = fakePlugin("missing-fn", V1, { drop: ["readOwner"] });
  const { mod, lines } = await loadWith(core);
  assert.equal(mod.lockSource, "fallback");
  assert.match(mod.lockReason, /readOwner/);
  assert.equal(lines.length, 1);
});

await test("core import 抛异常 ⇒ 降级且不把异常漏出去", async () => {
  const core = fakePlugin("throws", `throw new Error("boom");\n`);
  const { mod, lines } = await loadWith(core);
  assert.equal(mod.lockSource, "fallback");
  assert.match(mod.lockReason, /加载失败：boom/);
  assert.equal(lines.length, 1);
});

await test("安装位置的 exports 表只有 './core'（没有 '.'）仍能解析", async () => {
  // 复制最小运行面到 tmp/src，并在 tmp/node_modules 造一个只导出 "./core" 的包：
  // require.resolve 锚在 session-lock.mjs 所在目录，所以只有这种布局能真正走到 resolveInstalled。
  const root = path.join(TMP, "core-only-layout");
  const srcDir = path.join(root, "src");
  fs.mkdirSync(srcDir, { recursive: true });
  // session-owner.mjs 是 session-lock.mjs 的静态依赖（主人指针 = 第一真源），最小运行面里必须有它。
  for (const file of ["session-lock.mjs", "session-lock-fallback.mjs", "lock-protocol.mjs", "session-owner.mjs", "config.mjs", "listen.mjs"]) {
    fs.copyFileSync(path.join(SRC, file), path.join(srcDir, file));
  }
  const pkgDir = path.join(root, "node_modules", "pi-session-lock");
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, "core.mjs"), V1);
  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: "pi-session-lock", version: "9.9.9", exports: { "./core": "./core.mjs" } }),
  );

  const prevCore = process.env.PI_HUB_SESSION_LOCK_CORE;
  delete process.env.PI_HUB_SESSION_LOCK_CORE;
  const lines = [];
  const origError = console.error;
  console.error = (...args) => lines.push(args.join(" "));
  try {
    const mod = await import(`${pathToFileURL(path.join(srcDir, "session-lock.mjs")).href}?case=${++caseSeq}`);
    assert.equal(mod.lockSource, "plugin");
    assert.equal(mod.corePath, path.join(pkgDir, "core.mjs"));
    assert.equal(mod.coreApiVersion, 1);
    assert.equal(lines.length, 0, "plugin 分支不该打降级日志");
  } finally {
    console.error = origError;
    if (prevCore !== undefined) process.env.PI_HUB_SESSION_LOCK_CORE = prevCore;
  }
});

console.log(`\nsession-lock-compat: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
