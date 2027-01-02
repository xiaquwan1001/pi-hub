// 由 check-pack-install 在干净子进程中运行：被测模块来自 npm tarball，不是 checkout。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const pkg = process.argv[2];
const home = process.cwd(); // pack 门的一次性 run 目录
const agent = path.join(home, ".pi", "agent");
const entry = "src/plugin-boundary/contracts.mjs";
const fromHub = createRequire(path.join(pkg, "package.json"));
const fromAgent = createRequire(path.join(agent, "npm", "package.json"));
const load = (root = pkg) => import(pathToFileURL(path.join(root, entry)));

// 只在 pi 的个人 npm 树提供两份真实发布契约，绝不向 Hub 链入 devDependencies。
for (const spec of ["pi-mailbox/contract", "pi-session-integrity/core"]) {
  assert.throws(() => fromHub.resolve(spec), { code: "MODULE_NOT_FOUND" });
}
fs.mkdirSync(path.join(agent, "npm"), { recursive: true });
fs.symlinkSync(path.resolve(import.meta.dirname, "../node_modules"), path.join(agent, "npm/node_modules"), "junction");
const contracts = await load();
assert.deepEqual(contracts.CONTRACT_STATUSES, { mailbox: "ok(v2)", integrityCore: "ok" });
assert.equal(contracts.writeMessage, fromAgent("pi-mailbox/contract").writeMessage);
assert.equal(contracts.sessionKey, fromAgent("pi-session-integrity/core").sessionKey);
const { AttachedSession } = await import(pathToFileURL(path.join(pkg, "src/attached-session.mjs")));
// 用隔离插件契约生成可核实的活指针；不能靠失效的缓存 PID 通过投递门。
const sessionFile = path.join(home, "test.jsonl");
fs.writeFileSync(sessionFile, "");
const claim = fromAgent("pi-session-integrity/core").tryClaimOwner(sessionFile,
  { pid: process.ppid, cwd: home, token: "fixture-token" }, { agentDir: agent });
assert.equal(claim.ok, true);
const session = new AttachedSession({ id: "pack", cwd: home, sessionFile, owner: claim.owner });
const sent = await session.command("prompt", { message: "pack probe" });
assert.equal(path.dirname(sent.file), path.join(process.env.PI_MAILBOX_DIR, "inbox", String(process.ppid)));
const msg = JSON.parse(fs.readFileSync(sent.file, "utf8"));
assert.equal(msg.text, "pack probe");
assert.equal(msg.deliverAs, "steer");
assert.equal(Date.parse(msg.expiresAt) - Date.parse(msg.ts), 600_000);

// 独立进程覆盖 agentDir 优先级；node --version 代替真 pi，不依赖本机服务、模型或凭据。
function doctor(overrides) {
  return execFileSync(process.execPath, ["--no-global-search-paths", path.join(pkg, "bin/pi-hub.mjs"), "status", "--doctor"], {
    env: { ...process.env, PI_HUB_PI_BIN: process.execPath, PI_HUB_NO_UPDATE_CHECK: "1", ...overrides },
    encoding: "utf8", timeout: 30_000,
  });
}
const empty = path.join(home, "empty");
const ok = doctor({ PI_CODING_AGENT_DIR: empty, PI_HUB_AGENT_DIR: agent });
assert.match(ok, /mailbox contract: ok\(v2\)/);
assert.match(ok, /session-integrity core: ok/);

// <agentDir>/node_modules 不是个人 npm 树：不能让 createRequire 的向上搜索误命中。
function stub(root, source) {
  const dir = path.join(root, "node_modules/pi-mailbox");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "pi-mailbox", exports: { "./contract": "./contract.cjs" } }));
  fs.writeFileSync(path.join(dir, "contract.cjs"), source);
}
stub(empty, "exports.mailboxRoot = exports.writeMessage = () => {}; exports.MAILBOX_API_VERSION = 99;");
fs.mkdirSync(path.join(empty, "npm/node_modules"), { recursive: true });
const missing = doctor({ PI_CODING_AGENT_DIR: empty });
assert.match(missing, /WARN .*pi-mailbox/);
assert.doesNotMatch(missing, /mailbox contract: ok/);

// 每个副本独立解析；模拟本地包可用、加载时缺传递依赖，以及两边都没装。
async function copy(label, agentDir, local) {
  const root = path.join(home, label);
  fs.cpSync(path.join(pkg, "src"), path.join(root, "src"), { recursive: true });
  if (local) stub(root, local);
  process.env.PI_HUB_AGENT_DIR = agentDir;
  return load(root);
}
const local = await copy("local", agent, "exports.mailboxRoot = () => 'local'; exports.writeMessage = () => {};");
assert.equal(local.mailboxRoot(), "local");
const broken = await copy("broken", agent, "require('missing-inner-dependency');");
assert.match(broken.MAILBOX_STATUS, /MODULE_NOT_FOUND/);
const absent = await copy("absent", empty);
for (const c of [broken, absent]) {
  assert.throws(() => c.sendMailboxMessage({ pid: 424242, text: "not sent" }), (error) => {
    assert.match(error.message, /pi-hub status --doctor/);
    assert.doesNotMatch(error.message, /Require stack|missing-inner-dependency/);
    assert.ok(!error.message.includes(home));
    return true;
  });
}
