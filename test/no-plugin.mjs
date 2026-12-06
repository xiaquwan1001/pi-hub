#!/usr/bin/env node
// **无插件矩阵**：证明 `pi-session-lock` 是彻底可选的 —— hub 不预设它存在。
//
// 做法：把 `src/*.mjs` + `package.json` 复制到一个**隔离副本**（不带 node_modules），
// `HOME`/`PI_HUB_CONFIG_DIR`/`PI_CODING_AGENT_DIR` 全部指到临时目录，并清掉
// `PI_HUB_SESSION_LOCK_CORE`（显式指针）与 `PI_SESSION_LOCK`（插件侧逃生阀）：
//   1. import 不抛；
//   2. `lockDirFor` / `claim` / `peek` / `release` 正常（跨进程：两个 claim 冲突 → 释放后可 claim）；
//   3. `serve`（`createHubServer().listen`）起来后 `/v1/health` 的 `sessionLock === "fallback"`，
//      且带一行中性原因 + 一行「要不要装」的提示（不是「失败/降级异常」）。
// 再用**假 core fixture**（`PI_HUB_SESSION_LOCK_CORE` 指向临时 core.mjs，`CORE_API_VERSION=1` 且
// 7 个导出符号齐全）跑同一批矩阵 ⇒ `sessionLock === "plugin"`：证明插件通道本身没坏，
// 「fallback」确实是「没装插件」的结论，而不是加载器坏了。
//
// fixture 刻意复用副本里的内置实现（`export ... from session-lock-fallback.mjs`）：
// 这里要验的是**加载与上报通道**，不是两套算法的一致性（那是 test/lock-conformance.mjs 的活）。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, "..");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-no-plugin-"));
const COPY = path.join(TMP, "hub");
const COPY_SRC = path.join(COPY, "src");
const SCRIPTS = path.join(TMP, "scripts");
fs.mkdirSync(COPY_SRC, { recursive: true });
fs.mkdirSync(SCRIPTS, { recursive: true });

// 隔离副本：只带源码与 package.json，**不带 node_modules**（这正是「没装依赖」的实机形状）。
for (const name of fs.readdirSync(path.join(REPO, "src"))) {
  if (name.endsWith(".mjs")) fs.copyFileSync(path.join(REPO, "src", name), path.join(COPY_SRC, name));
}
fs.copyFileSync(path.join(REPO, "package.json"), path.join(COPY, "package.json"));

const AGENT_DIR = path.join(TMP, "agent");
const SESSION_DIR = path.join(TMP, "sessions");
const SESSION_FILE = path.join(SESSION_DIR, "probe.jsonl");
fs.mkdirSync(SESSION_DIR, { recursive: true });
fs.writeFileSync(SESSION_FILE, "");

const baseEnv = () => {
  const env = {
    ...process.env,
    HOME: TMP,
    PI_HUB_CONFIG_DIR: path.join(TMP, "config"),
    PI_CODING_AGENT_DIR: AGENT_DIR,
    PI_CODING_AGENT_SESSION_DIR: SESSION_DIR,
  };
  delete env.PI_HUB_SESSION_LOCK_CORE;
  delete env.PI_SESSION_LOCK;
  delete env.PI_HUB_NO_SESSION_LOCK;
  delete env.PI_SESSION_LOCK_CONFORMANCE_CORE;
  return env;
};

/** 把一段脚本落到 tmp/scripts 下（相对副本之外的路径），返回绝对路径。 */
function script(name, body) {
  const file = path.join(SCRIPTS, name);
  fs.writeFileSync(file, body);
  return file;
}

const LOCK_IMPORT = (file) => `const lock = await import(${JSON.stringify(pathToFileURL(file).href)});`;
const COPY_LOCK = path.join(COPY_SRC, "session-lock.mjs");

// --- 矩阵脚本 1：import + lockDirFor/peek/claim/readOwner/release ---
const PROBE = script(
  "probe.mjs",
  `
import fs from "node:fs";
import path from "node:path";
${LOCK_IMPORT(COPY_LOCK)}
const file = ${JSON.stringify(SESSION_FILE)};
const dir = lock.lockDirFor(file);
const peekNone = lock.peek(file).state;
const claim1 = lock.claim(file, { source: "no-plugin-probe" });
const owner = claim1.state === "owned" ? lock.readOwner(claim1.dir) : null;
const peekSelf = lock.peek(file).state;
lock.release(claim1.dir);
const dirGone = !fs.existsSync(claim1.dir);
const claim2 = lock.claim(file, { source: "no-plugin-probe-2" });
lock.release(claim2.dir);
console.log(JSON.stringify({
  source: lock.lockSource,
  reason: lock.lockReason,
  hint: lock.lockHint,
  corePath: lock.corePath,
  pluginVersion: lock.pluginVersion,
  coreApiVersion: lock.coreApiVersion,
  supportedCoreApi: lock.supportedCoreApi,
  explicitPointerError: lock.explicitPointerError,
  dir,

  peekNone,
  claim1State: claim1.state,
  owner,
  peekSelf,
  dirGone,
  claim2State: claim2.state,
  dirGone2: !fs.existsSync(claim2.dir),
}));
`,
);

// --- 矩阵脚本 2：跨进程的「占锁者」，收到 stdin 的 release 才松手 ---
const HOLDER = script(
  "holder.mjs",
  `
${LOCK_IMPORT(COPY_LOCK)}
const res = lock.claim(${JSON.stringify(SESSION_FILE)}, { source: "no-plugin-holder" });
console.log("CLAIMED " + JSON.stringify({ state: res.state, dir: res.dir ?? null }));
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  if (!chunk.includes("release")) return;
  if (res.dir) lock.release(res.dir);
  console.log("RELEASED");
  process.exit(0);
});
`,
);

// --- 矩阵脚本 3：另一个进程来抢同一把锁 ---
const CLAIMER = script(
  "claimer.mjs",
  `
import fs from "node:fs";
${LOCK_IMPORT(COPY_LOCK)}
const res = lock.claim(${JSON.stringify(SESSION_FILE)}, { source: "no-plugin-claimer" });
console.log(JSON.stringify({
  state: res.state,
  ok: res.ok ?? null,
  reason: res.reason ?? null,
  dir: res.dir ?? null,
  ownerSource: res.dir ? lock.readOwner(res.dir)?.source ?? null : null,
}));
if (res.dir) lock.release(res.dir);
`,
);

// --- 矩阵脚本 4：起 serve（= createHubServer().listen）读 /v1/health ---
const HEALTH = script(
  "health.mjs",
  `
${LOCK_IMPORT(COPY_LOCK)}
const { createHubServer } = await import(${JSON.stringify(pathToFileURL(path.join(COPY_SRC, "server.mjs")).href)});
const hub = createHubServer();
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const res = await fetch("http://127.0.0.1:" + address.port + "/v1/health", {
  headers: { authorization: "Bearer " + hub.token },
});
const body = await res.json();
console.log(JSON.stringify({
  status: res.status,
  sessionLock: body.sessionLock,
  info: body.sessionLockInfo,
  moduleSource: lock.lockSource,
}));
await hub.close();
process.exit(0);
`,
);

/** 跑一个脚本，收集 stdout/stderr 与退出码（不抛，断言交给调用方）。 */
function run(file, env, { input = null } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [file], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (b) => {
      stdout += b;
    });
    child.stderr.on("data", (b) => {
      stderr += b;
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 60000);
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    if (input === null) child.stdin.end();
    else child.stdin.write(input);
  });
}

const jsonOf = (r, label) => {
  const lines = r.stdout.trim().split("\n").filter(Boolean);
  assert.ok(lines.length > 0, `${label} 没有输出（code=${r.code}）stderr=${r.stderr}`);
  try {
    return JSON.parse(lines[lines.length - 1]);
  } catch (err) {
    throw new Error(`${label} 最后一行不是 JSON：${lines[lines.length - 1]}\n${err.message}`);
  }
};

let pass = 0;
let fail = 0;
async function test(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`PASS ${name}`);
  } catch (err) {
    fail++;
    console.log(`FAIL ${name}\n     ${err.message}`);
  }
}

/**
 * 同一批矩阵，两种模式各跑一遍。
 * @param {"fallback"|"plugin"} mode
 * @param {Record<string,string>} env
 */
async function runMatrix(mode, env) {
  const label = (what) => `[${mode}] ${what}`;

  await test(label("隔离副本里没有 node_modules（真·没装依赖）"), () => {
    assert.equal(fs.existsSync(path.join(COPY, "node_modules")), false);
    assert.equal(fs.existsSync(path.join(REPO, "node_modules")), false, "本仓也不该有 node_modules");
  });

  let probe = null;
  await test(label("import session-lock.mjs 不抛，不刷「没装插件」的日志"), async () => {
    const r = await run(PROBE, env);
    assert.equal(r.code, 0, `import/probe 退出码 ${r.code}：${r.stderr}`);
    assert.equal(r.stderr, "", `没装插件是默认状态，不该往 stderr 刷东西：${r.stderr}`);
    probe = jsonOf(r, "probe");
  });
  /** 前面的用例失败时后续断言要给出可读原因，而不是 TypeError。 */
  const needsProbe = () => assert.ok(probe, "probe 没跑通（上面的用例已经红了），后续断言无法进行");

  await test(label(`lockSource === "${mode}"，原因/提示口径正确`), () => {
    needsProbe();
    assert.equal(probe.source, mode);
    if (mode === "fallback") {
      assert.match(probe.reason, /没有找到 pi-session-lock 插件/);
      assert.match(probe.hint, /内置锁照常工作/);
      assert.match(probe.hint, /npm i -g pi-session-lock/);
      assert.equal(probe.corePath, null);
      assert.equal(probe.pluginVersion, null);
      assert.equal(probe.coreApiVersion, null);
    } else {
      assert.equal(probe.reason, null);
      assert.equal(probe.hint, null);
      assert.equal(probe.corePath, path.join(TMP, "plugin", "core.mjs"));
      assert.equal(probe.pluginVersion, "0.0.0-fixture");
      assert.equal(probe.coreApiVersion, 1);
    }
    assert.equal(probe.supportedCoreApi, 1);
    assert.equal(probe.explicitPointerError, null);
  });

  await test(label("lockDirFor 与内置锁同一命名空间，peek 无锁 = none"), () => {
    needsProbe();
    assert.match(path.basename(probe.dir), /^[0-9a-f]{64}\.lock$/);
    assert.equal(path.dirname(probe.dir), path.join(AGENT_DIR, "session-locks"));
    assert.equal(probe.peekNone, "none");
  });

  await test(label("claim 成功、owner.json 该有的字段都在、peek 判 self"), () => {
    needsProbe();
    assert.equal(probe.claim1State, "owned");
    assert.equal(typeof probe.owner?.pid, "number");
    assert.equal(typeof probe.owner?.instanceId, "string");
    assert.equal(typeof probe.owner?.host, "string");
    assert.equal(probe.owner?.sessionFile, fs.realpathSync(SESSION_FILE));
    assert.equal(probe.peekSelf, "self");
  });

  await test(label("release 删掉自己的锁目录，之后能重新 claim"), () => {
    needsProbe();
    assert.equal(probe.dirGone, true, "release 后锁目录必须消失");
    assert.equal(probe.claim2State, "owned", "释放后必须能重新抢到");
    assert.equal(probe.dirGone2, true);
  });

  await test(label("两个进程抢同一把锁 ⇒ 后者 conflict，不覆盖 owner"), async () => {
    const holder = spawn(process.execPath, [HOLDER], { env, stdio: ["pipe", "pipe", "pipe"] });
    const out = [];
    let holderErr = "";
    holder.stdout.setEncoding("utf8");
    holder.stderr.setEncoding("utf8");
    let settled = false;
    const claimed = new Promise((resolve, reject) => {
      holder.stdout.on("data", (chunk) => {
        out.push(chunk);
        if (out.join("").includes("CLAIMED")) {
          settled = true;
          resolve(out.join(""));
        }
      });
      holder.on("error", reject);
      // 没等到 CLAIMED 就退出（例如 claim/peek 在坏样本里直接抛）时也要给出可读失败，
      // 不能让 await 永远悬着（Node 会以 unsettled top-level await 结束，看不出是哪个断言）。
      holder.on("exit", (code) => {
        if (settled) return;
        reject(new Error(`占锁者没打出 CLAIMED 就退出了（exit=${code}）：${out.join("")}${holderErr}`));
      });
    });
    holder.stderr.on("data", (b) => {
      holderErr += b;
    });
    try {
      const text = await claimed;
      const res = JSON.parse(text.slice(text.indexOf("CLAIMED") + "CLAIMED".length).trim().split("\n")[0]);
      assert.equal(res.state, "owned", `占锁者没拿到锁：${JSON.stringify(res)}`);

      const rival = jsonOf(await run(CLAIMER, env), "claimer");
      assert.equal(rival.state, "conflict", `第二个进程不该抢到：${JSON.stringify(rival)}`);
      assert.equal(rival.ok, false);
      assert.equal(rival.ownerSource, "no-plugin-holder", "冲突时不许覆盖占锁者的 owner.json");

      holder.stdin.write("release\n");
      await new Promise((resolve) => holder.on("exit", resolve));
      assert.match(out.join(""), /RELEASED/);

      const after = jsonOf(await run(CLAIMER, env), "claimer-after-release");
      assert.equal(after.state, "owned", `释放后另一个进程必须能抢到：${JSON.stringify(after)}`);
    } finally {
      try {
        holder.kill("SIGKILL");
      } catch {
        /* 已退出 */
      }
    }
    assert.equal(holderErr, "", `占锁者 stderr 应为空：${holderErr}`);
  });

  await test(label("起 serve 后 /v1/health 报同一模式 + 可操作口径"), async () => {
    const r = await run(HEALTH, env);
    assert.equal(r.code, 0, `serve 没起来：${r.stderr}`);
    const health = jsonOf(r, "health");
    assert.equal(health.status, 200);
    assert.equal(health.sessionLock, mode);
    assert.equal(health.moduleSource, mode);
    assert.equal(health.info.source, mode);
    assert.equal(health.info.supportedCoreApi, 1);
    if (mode === "fallback") {
      assert.match(health.info.reason, /没有找到 pi-session-lock 插件/);
      assert.match(health.info.hint, /npm i -g pi-session-lock/);
      assert.equal(health.info.explicitPointerError, null);
    } else {
      assert.equal(health.info.reason, null);
      assert.equal(health.info.hint, null);
      assert.equal(health.info.pluginVersion, "0.0.0-fixture");
    }
  });
}

// ---------------- 1. 没装插件（默认状态） ----------------
await runMatrix("fallback", baseEnv());

// ---------------- 2. 假 core fixture：同批矩阵走插件通道 ----------------
const PLUGIN_DIR = path.join(TMP, "plugin");
fs.mkdirSync(PLUGIN_DIR, { recursive: true });
fs.writeFileSync(
  path.join(PLUGIN_DIR, "core.mjs"),
  `// 假 core：只证明「hub 用插件通道」这一面，行为复用副本里的内置实现。
export const CORE_API_VERSION = 1;
export {
  identity,
  lockDirFor,
  peek,
  claim,
  release,
  classify,
  readOwner,
} from ${JSON.stringify(pathToFileURL(path.join(COPY_SRC, "session-lock-fallback.mjs")).href)};
`,
);
fs.writeFileSync(
  path.join(PLUGIN_DIR, "package.json"),
  JSON.stringify({ name: "pi-session-lock", version: "0.0.0-fixture" }),
);
await runMatrix("plugin", { ...baseEnv(), PI_HUB_SESSION_LOCK_CORE: path.join(PLUGIN_DIR, "core.mjs") });

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\nno-plugin: ${pass} pass, ${fail} fail（隔离副本：复制 src/*.mjs + package.json，未带 node_modules）`);
process.exit(fail ? 1 : 0);
