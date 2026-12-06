#!/usr/bin/env node
// 插件参与面的健壮性：插件集合被清理/重构后，`/v1/plugins` 与 `/v1/extensions`
// 碰到断链 symlink、空目录、权限拒绝时**只读、不 500、不误报**。
//
// 用 PI_HUB_AGENT_DIR 指向一个假 agentDir，并在 import server.mjs **之前**设好
// （AGENT_DIR / PI_HUB_EXTENSIONS 都在模块求值时读一次）。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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
// 锁也顺便走降级分支：HOME 指到空目录（插件只可能从 ~/pi-plugins 等位置被找到），
// 再把显式 core 指到不存在的文件 ⇒ 版本面必须是 null 而不是报错。
process.env.HOME = TMP;
process.env.PI_HUB_SESSION_LOCK_CORE = path.join(TMP, "no-such-core.mjs");

const { createHubServer } = await import("../src/server.mjs");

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

  await test("降级时 /v1/health 的版本面是 null + 一行原因（不报错）", async () => {
    const res = await get("/v1/health");
    assert.equal(res.status, 200);
    assert.equal(res.body.sessionLock, "fallback");
    const info = res.body.sessionLockInfo;
    assert.equal(info.source, "fallback");
    assert.equal(info.corePath, null);
    assert.equal(info.pluginVersion, null);
    assert.equal(info.coreApiVersion, null);
    assert.equal(info.supportedCoreApi, 1);
    assert.match(info.reason, /没有找到/);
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
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\nlock-plugins: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
}
