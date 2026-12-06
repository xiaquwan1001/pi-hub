#!/usr/bin/env node
// 插件参与面的健壮性 + 「显式指针配错」的口径：
//   1) 插件集合被清理/重构后，`/v1/plugins` 与 `/v1/extensions` 碰到断链 symlink、空目录、
//      权限拒绝时**只读、不 500、不误报**；
//   2) 没装 `pi-session-lock` 时 `/v1/health` 报 `sessionLock:"fallback"` + 一行中性原因 +
//      一行「要不要装」的提示（内置锁是默认状态，不是故障）；
//   3) `PI_HUB_SESSION_LOCK_CORE` 指到不存在的文件 = **配置错误**，绝不静默回退到内置锁：
//      `serve`/`doctor` 非 0 退出并打同一行，锁操作抛同一条，而 import 期不 throw、
//      与锁无关的命令（`-v`/`-h`）照常 0 —— 这条是显式不变量，删掉任何一半都会让这里的断言红。
//
// 用 PI_HUB_AGENT_DIR 指向一个假 agentDir，并在 import server.mjs **之前**设好
// （AGENT_DIR / PI_HUB_EXTENSIONS 都在模块求值时读一次）。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-lock-plugins-"));
const AGENT = path.join(TMP, "agent");
const EXT = path.join(AGENT, "extensions");
const SETTINGS = path.join(AGENT, "settings.json");

fs.mkdirSync(EXT, { recursive: true });
fs.writeFileSync(path.join(EXT, "good.ts"), "export default () => {};\n");
fs.mkdirSync(path.join(EXT, "empty-dir")); // 空目录：不是扩展入口
fs.symlinkSync(path.join(TMP, "does-not-exist.ts"), path.join(EXT, "broken.ts")); // 断链
// symlink 环：stat 抛 ELOOP，必须被吞掉而不是让整个端点 500
fs.symlinkSync(path.join(EXT, "loop-b.ts"), path.join(EXT, "loop-a.ts"));
fs.symlinkSync(path.join(EXT, "loop-a.ts"), path.join(EXT, "loop-b.ts"));
const locked = path.join(EXT, "locked-dir");
fs.mkdirSync(locked);
fs.writeFileSync(path.join(locked, "index.ts"), "export default () => {};\n");
fs.chmodSync(locked, 0o000); // 权限拒绝：stat/readdir 里面都会 EACCES

const localPkgs = path.join(AGENT, "local-packages");
fs.mkdirSync(localPkgs, { recursive: true });
fs.mkdirSync(path.join(localPkgs, "locked"), { recursive: true });
fs.chmodSync(path.join(localPkgs, "locked"), 0o000);

// settings.packages：存在 / 不存在 / 断链，三种都要给出结论而不是抛错
fs.symlinkSync(path.join(TMP, "missing-package"), path.join(AGENT, "broken-package"));
fs.writeFileSync(
  SETTINGS,
  JSON.stringify({ packages: ["./extensions/good.ts", "./missing-package", "./broken-package"] }),
);

// 显式扩展列表里也放一个断链：/v1/extensions 应回 ok:false 而不是错误
process.env.PI_HUB_AGENT_DIR = AGENT;
process.env.PI_HUB_EXTENSIONS = [path.join(TMP, "no-such-ext.ts"), path.join(EXT, "good.ts")].join(":");
process.env.PI_HUB_CONFIG_DIR = path.join(TMP, "config");
process.env.PI_CODING_AGENT_SESSION_DIR = path.join(TMP, "sessions");
// 锁走**默认状态**：HOME 指到空目录 + 不设显式指针 ⇒ 自动发现全落空 ⇒ 内置锁（fallback）。
process.env.HOME = TMP;
delete process.env.PI_HUB_SESSION_LOCK_CORE;
delete process.env.PI_SESSION_LOCK;

const { createHubServer } = await import("../src/server.mjs");
const LOCK_URL = pathToFileURL(path.join(REPO, "src", "session-lock.mjs")).href;

/** 子进程统一环境：临时 HOME/config/sessions，去掉所有「假装在用插件」的变量。 */
const childEnv = (extra = {}) => {
  const env = { ...process.env, HOME: TMP, PI_HUB_CONFIG_DIR: path.join(TMP, "config") };
  delete env.PI_HUB_SESSION_LOCK_CORE;
  delete env.PI_SESSION_LOCK;
  return { ...env, ...extra };
};

const runCli = (args, extra = {}) => spawnSync(process.execPath, [path.join(REPO, "bin", "pi-hub.mjs"), ...args], {
  env: childEnv(extra),
  encoding: "utf8",
  timeout: 60000,
});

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

const hub = createHubServer();
const address = await hub.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${address.port}`;
const auth = { authorization: `Bearer ${hub.token}` };
const get = async (p) => {
  const res = await fetch(base + p, { headers: auth });
  return { status: res.status, body: await res.json().catch(() => null) };
};

try {
  await test("断链/空目录/权限拒绝下 /v1/plugins 仍 200", async () => {
    const res = await get("/v1/plugins");
    assert.equal(res.status, 200);
    assert.equal(res.body.host.agentDir, AGENT);
    assert.ok(Array.isArray(res.body.host.errors), "errors 必须是数组（坏条目只登记，不抛）");
    assert.equal(res.body.host.settingsPackages.length, 3, "声明项全保留（存在与否用 exists 标）");

    const bySource = Object.fromEntries(res.body.host.settingsPackages.map((p) => [p.source, p]));
    assert.equal(bySource["./extensions/good.ts"].exists, true);
    assert.equal(bySource["./missing-package"].exists, false);
    assert.equal(bySource["./broken-package"].exists, false, "断链 symlink 按不存在处理");

    // extensions 段：好扩展在；断链 / 环 / 空目录 / 权限拒绝的条目要么被略过，要么 ok:false
    const names = res.body.host.extensions.map((e) => e.name);
    assert.ok(names.includes("good"), `应列出 good.ts，实际 ${JSON.stringify(names)}`);
    for (const entry of res.body.host.extensions) {
      if (entry.name === "good") continue;
      assert.equal(entry.ok, false, `坏条目 ${entry.name} 不许标 ok`);
    }
  });

  await test("断链/空目录/权限拒绝下 /v1/extensions 仍 200 且逐条给结论", async () => {
    const res = await get("/v1/extensions");
    assert.equal(res.status, 200);
    assert.equal(res.body.mode, "explicit");
    assert.equal(res.body.extensions.length, 2);
    const [broken, good] = res.body.extensions;
    assert.equal(broken.ok, false);
    assert.equal(broken.error, "not found");
    assert.equal(good.ok, true);
  });

  await test("没装插件时 /v1/health 报 fallback + 一行原因 + 一行装插件提示（不报错）", async () => {
    const res = await get("/v1/health");
    assert.equal(res.status, 200);
    assert.equal(res.body.sessionLock, "fallback");
    const info = res.body.sessionLockInfo;
    assert.equal(info.source, "fallback");
    assert.equal(info.corePath, null);
    assert.equal(info.pluginVersion, null);
    assert.equal(info.coreApiVersion, null);
    assert.equal(info.supportedCoreApi, 1);
    assert.match(info.reason, /没有找到 pi-session-lock 插件/);
    assert.match(info.hint, /npm i -g pi-session-lock/);
    assert.match(info.hint, /PI_HUB_SESSION_LOCK_CORE/);
    assert.equal(info.explicitPointerError, null);
  });
} finally {
  await hub.close();
  // 权限拒绝的目录要先还原权限才删得掉
  try {
    fs.chmodSync(locked, 0o700);
    fs.chmodSync(path.join(localPkgs, "locked"), 0o700);
  } catch {
    /* best effort */
  }
}

// ---------------- 显式指针配错 = 配置错误，不是「降级」 ----------------
const BAD_CORE = path.join(TMP, "no-such-core.mjs");
const BAD_ENV = { PI_HUB_SESSION_LOCK_CORE: BAD_CORE };

await test("显式指针配错：import 期不 throw，进 error 状态且原因点名那个路径", () => {
  const script = `
    const mod = await import(${JSON.stringify(LOCK_URL)});
    let claimError = null;
    try { mod.claim(${JSON.stringify(path.join(TMP, "sessions", "x.jsonl"))}); } catch (err) { claimError = err.message; }
    console.log(JSON.stringify({
      source: mod.lockSource,
      reason: mod.lockReason,
      hint: mod.lockHint,
      explicit: mod.explicitPointerError,
      claimError,
    }));
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    env: childEnv(BAD_ENV),
    encoding: "utf8",
    timeout: 60000,
  });
  assert.equal(r.status, 0, `import 期不该抛（会连带打死 token/-h/status）：${r.stderr}`);
  const out = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.equal(out.source, "error");
  assert.match(out.explicit, /PI_HUB_SESSION_LOCK_CORE 指到的不是一个文件/);
  assert.ok(out.explicit.includes(BAD_CORE));
  assert.equal(out.reason, out.explicit, "health/doctor 的原因必须是同一条配置错误");
  assert.equal(out.hint, null, "error 状态不该提示「内置锁照常工作」");
  assert.match(out.claimError, /会话锁不可用/, "锁操作必须失败，绝不静默用内置实现顶上");
  assert.match(out.claimError, /指到的不是一个文件/);
  assert.equal(r.stdout.includes("没有找到"), false, "配错时不许落到「没装插件」的通用原因");
});

await test("显式指针配错：doctor 打印同一行并非 0 退出", () => {
  const r = runCli(["doctor"], BAD_ENV);
  assert.equal(r.status, 1, `doctor 应以非 0 退出（stdout=${r.stdout}）`);
  assert.match(r.stderr, /PI_HUB_SESSION_LOCK_CORE 指到的不是一个文件/);
  assert.ok(r.stderr.includes(BAD_CORE));
  assert.match(r.stdout, /session lock: error/);
  assert.match(r.stdout, /显式指针优先于一切自动发现/);
});

await test("显式指针配错：serve 监听前就退出，且没有 「listening」", () => {
  const r = runCli(["serve", "--no-auth"], { ...BAD_ENV, PI_HUB_PORT: "6799", PI_HUB_HOST: "127.0.0.1" });
  assert.equal(r.status, 1, "serve 应以非 0 退出");
  assert.match(r.stderr, /PI_HUB_SESSION_LOCK_CORE 指到的不是一个文件/);
  assert.equal(/listening on/.test(r.stdout), false, "配错时不许开始监听");
});

await test("显式指针配错只影响锁：-v / -h / token 仍然 0（本模块被所有子命令共享）", () => {
  for (const args of [["-v"], ["-h"], ["token"]]) {
    const r = runCli(args, BAD_ENV);
    assert.equal(r.status, 0, `pi-hub ${args.join(" ")} 不该被锁的配置错误打死：${r.stderr}`);
    assert.equal(/PI_HUB_SESSION_LOCK_CORE/.test(r.stdout + r.stderr), false, `${args[0]} 不该刷这条错误`);
  }
});

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\nlock-plugins: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
