// settings.mjs 自测：运行时上限（settings.json > PI_HUB_MAX_LIVE > 3）的读/写/优先级/坏文件，
// 以及 registry.open 真的按它判定（负样本：settings 写 1 时第 2 个 open 必须 429，且消息里是 max 1）。
//
// 隔离必须在任何 ../src/*.mjs 之前（config.mjs 在 import 期就定 CONFIG_DIR）：
// 不隔离的话，本机真实的 ~/.config/pi-hub/settings.json 会改变测试判定（假绿/假红都可能）。
import "./_isolate.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { MAX_MAX_LIVE, MIN_MAX_LIVE, normalizeMaxLive, readSettings, resolveMaxLive, saveSettings, settingsFile } =
  await import("../src/settings.mjs");
const { HttpError, Registry } = await import("../src/registry.mjs");

let passed = 0;
const check = (name, cond) => {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  ok ${name}`);
};

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-settings-"));

// 1) 纯函数：合法范围 / 数字字符串 / 非法值
check("normalizeMaxLive 接受整数与纯数字字符串", normalizeMaxLive(5) === 5 && normalizeMaxLive("7") === 7);
check("normalizeMaxLive 拒绝 0/负数/小数/越界/非数字", [0, -1, 2.5, MAX_MAX_LIVE + 1, "abc", null, undefined, {}].every((v) => normalizeMaxLive(v) === null));
check("范围常量自洽", MIN_MAX_LIVE === 1 && MAX_MAX_LIVE === 32);

// 2) 缺文件 = 这一层没值；env 生效；都没有 = 默认 3
{
  const dir = tmpDir();
  const s = readSettings(dir);
  check("缺文件不报错、maxLive=null", s.maxLive === null && s.error === null && s.corrupt === false);
  const fromEnv = resolveMaxLive({ env: { PI_HUB_MAX_LIVE: "6" }, configDir: dir });
  check("无 settings 时 env 生效", fromEnv.value === 6 && fromEnv.source === "env");
  const dflt = resolveMaxLive({ env: {}, configDir: dir });
  check("都没有时回落默认 3", dflt.value === 3 && dflt.source === "default");
  const badEnv = resolveMaxLive({ env: { PI_HUB_MAX_LIVE: "many" }, configDir: dir });
  check("坏 env 不生效（回落默认）", badEnv.value === 3 && badEnv.source === "default");
}

// 3) settings 压过 env（用户设置优先，env 只是部署种子）；未知键保留
{
  const dir = tmpDir();
  fs.writeFileSync(settingsFile(dir), JSON.stringify({ maxLive: 9, somethingElse: { keep: true } }));
  const eff = resolveMaxLive({ env: { PI_HUB_MAX_LIVE: "4" }, configDir: dir });
  check("settings.json 压过 env", eff.value === 9 && eff.source === "settings");
  saveSettings({ maxLive: 12 }, dir);
  const raw = JSON.parse(fs.readFileSync(settingsFile(dir), "utf8"));
  check("写设置保留未知键", raw.maxLive === 12 && raw.somethingElse?.keep === true);
  const mode = fs.statSync(settingsFile(dir)).mode & 0o777;
  check("settings.json 权限 0600", mode === 0o600);
  saveSettings({ maxLive: null }, dir);
  check("maxLive:null 删掉这一项（回落 env）", resolveMaxLive({ env: { PI_HUB_MAX_LIVE: "4" }, configDir: dir }).source === "env");
}

// 4) 坏文件：读得到错误、resolve 不崩、写不静默覆盖
{
  const dir = tmpDir();
  fs.writeFileSync(settingsFile(dir), "{not json");
  const s = readSettings(dir);
  check("坏 JSON 报 error 且 corrupt", Boolean(s.error) && s.corrupt === true);
  check("坏 JSON 时 resolve 回落 env", resolveMaxLive({ env: { PI_HUB_MAX_LIVE: "5" }, configDir: dir }).value === 5);
  assert.throws(() => saveSettings({ maxLive: 4 }, dir), /合法 JSON/);
  passed += 1;
  console.log("  ok 坏 JSON 时拒绝覆盖（不静默丢用户设置）");
  // 结构可读、字段非法：允许就地改成合法值
  fs.writeFileSync(settingsFile(dir), JSON.stringify({ maxLive: "ten" }));
  check("字段非法报 error 但不 corrupt", readSettings(dir).error !== null && readSettings(dir).corrupt === false);
  saveSettings({ maxLive: 4 }, dir);
  check("字段非法可就地修正", readSettings(dir).maxLive === 4);
}

// 5) 真接入：registry.open 按 settings 判定（负样本，证明不是恒绿）
{
  const dir = tmpDir();
  const env = { PI_HUB_CONFIG_DIR: dir, PI_HUB_MAX_LIVE: "5" };
  const prevEnv = process.env.PI_HUB_CONFIG_DIR;
  process.env.PI_HUB_CONFIG_DIR = dir;
  saveSettings({ maxLive: 1 }, dir);
  const stub = (opts) => ({
    id: opts.id,
    cwd: opts.cwd,
    state: { status: "idle", isStreaming: false, isCompacting: false },
    lastActivity: Date.now(),
    closed: false,
    onClose: null,
    snapshot: () => ({ id: opts.id, cwd: opts.cwd, status: "idle" }),
    async start() {},
    stop() {
      this.closed = true;
    },
  });
  const registry = new Registry({ createSession: stub });
  await registry.open({ id: "a", cwd: "/tmp/s" });
  let err = null;
  try {
    await registry.open({ id: "b", cwd: "/tmp/s" });
  } catch (e) {
    err = e;
  }
  check("settings.maxLive=1 时第 2 个 open 抛 429", err instanceof HttpError && err.status === 429 && err.code === "too_many_live");
  check("429 消息里的上限是 settings 值（1，不是 env 的 5）", /max 1\b/.test(err.message));
  check("env 仍在但不压过 settings", resolveMaxLive({ env, configDir: dir }).value === 1);
  // 改大后同一个进程立即生效（不重启）
  saveSettings({ maxLive: 2 }, dir);
  await registry.open({ id: "c", cwd: "/tmp/s" });
  check("改完 settings 立即生效（无需重启进程）", registry.live.size === 2);
  if (prevEnv === undefined) delete process.env.PI_HUB_CONFIG_DIR;
  else process.env.PI_HUB_CONFIG_DIR = prevEnv;
}

console.log(`SETTINGS: OK (${passed} passed)`);
process.exit(0);
