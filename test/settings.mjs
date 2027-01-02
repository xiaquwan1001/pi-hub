// settings.mjs 自测：运行时上限（settings.json > PI_HUB_MAX_LIVE > 0=不限）的读/写/优先级/坏文件，
// 以及 registry.open 真的按它判定（负样本：settings 写 1 时第 2 个 open 必须 429，且消息里是 max 1）。
//
// 隔离必须在任何 ../src/*.mjs 之前（config.mjs 在 import 期就定 CONFIG_DIR）：
// 不隔离的话，本机真实的 ~/.config/pi-hub/settings.json 会改变测试判定（假绿/假红都可能）。
import "./_isolate.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const {
  MAX_MAX_LIVE,
  MIN_MAX_LIVE,
  extraSessionDirs,
  normalizeExtraSessionDirs,
  normalizeMaxLive,
  readSettings,
  resolveAllowSelfUpdate,
  resolveMaxLive,
  resolveUpdateCommand,
  saveSettings,
  settingsFile,
} = await import("../src/settings.mjs");
const { HttpError, Registry } = await import("../src/registry.mjs");

let passed = 0;
const check = (name, cond) => {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  ok ${name}`);
};

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-settings-"));

// 1) 纯函数：合法范围 / 数字字符串 / 非法值
check("normalizeMaxLive 接受整数/0=不限/纯数字字符串", normalizeMaxLive(5) === 5 && normalizeMaxLive(0) === 0 && normalizeMaxLive("7") === 7 && normalizeMaxLive("0") === 0);
check("normalizeMaxLive 拒绝负数/小数/越界/非数字", [-1, 2.5, MAX_MAX_LIVE + 1, "abc", null, undefined, {}].every((v) => normalizeMaxLive(v) === null));
check("范围常量自洽（0=不限）", MIN_MAX_LIVE === 0 && MAX_MAX_LIVE === 1_000_000);

// 1b) configDir 唯一口径（2026-12-18 与 pi-hub-client#hubConfigDir 对齐）：
//     PI_HUB_CONFIG_DIR trim > env.HOME trim > os.homedir，再拼 .config/pi-hub。
{
  const { resolveConfigDir } = await import("../src/config-dir.mjs");
  const { defaultConfigDir: settingsConfigDir } = await import("../src/settings.mjs");
  const { defaultConfigDir: listenConfigDir } = await import("../src/listen.mjs");
  check("resolveConfigDir：显式值 trim 后优先", resolveConfigDir({ PI_HUB_CONFIG_DIR: "  /tmp/cfg-dir  ", HOME: "/home/x" }) === "/tmp/cfg-dir");
  check("resolveConfigDir：显式空串/空白回落 env.HOME", resolveConfigDir({ PI_HUB_CONFIG_DIR: "   ", HOME: "  /home/x  " }) === path.join("/home/x", ".config", "pi-hub"));
  check("resolveConfigDir：env.HOME 缺/空回落 os.homedir()", resolveConfigDir({}) === path.join(os.homedir(), ".config", "pi-hub") && resolveConfigDir({ HOME: "" }) === path.join(os.homedir(), ".config", "pi-hub"));
  check("settings/listen 的 defaultConfigDir 同源", settingsConfigDir({ HOME: "/home/y" }) === path.join("/home/y", ".config", "pi-hub") && listenConfigDir() === resolveConfigDir(process.env));
}

// 2) 缺文件 = 这一层没值；env 生效；都没有 = 默认 0=不限
{
  const dir = tmpDir();
  const s = readSettings(dir);
  check("缺文件不报错、maxLive=null", s.maxLive === null && s.error === null && s.corrupt === false);
  const fromEnv = resolveMaxLive({ env: { PI_HUB_MAX_LIVE: "6" }, configDir: dir });
  check("无 settings 时 env 生效", fromEnv.value === 6 && fromEnv.source === "env");
  const dflt = resolveMaxLive({ env: {}, configDir: dir });
  check("都没有时回落默认 0=不限", dflt.value === 0 && dflt.source === "default");
  const badEnv = resolveMaxLive({ env: { PI_HUB_MAX_LIVE: "many" }, configDir: dir });
  check("坏 env 不生效（回落默认 0=不限）", badEnv.value === 0 && badEnv.source === "default");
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
  // 0 = 不限：超过旧上限 2 仍可继续 open（阴控：上面 maxLive=1 时第 2 个必 429）
  saveSettings({ maxLive: 0 }, dir);
  await registry.open({ id: "d", cwd: "/tmp/s" });
  await registry.open({ id: "e", cwd: "/tmp/s" });
  check("maxLive=0 ⇒ 不限（3、4 个 live 都开得起来）", registry.live.size === 4);
  if (prevEnv === undefined) delete process.env.PI_HUB_CONFIG_DIR;
  else process.env.PI_HUB_CONFIG_DIR = prevEnv;
}


// 6) r9：额外会话库根的规范化（~ 展开 / 去重 / 非法项忽略并计入 warnings）
{
  const home = "/home/u";
  const norm = normalizeExtraSessionDirs(["~/a", "/home/u/a", "relative/dir", 42, "", "/abs//b"], { home });
  check(
    "~ 展开后与同目录绝对路径去重",
    JSON.stringify(norm.dirs) === JSON.stringify(["/home/u/a", "/abs/b"]),
    JSON.stringify(norm.dirs),
  );
  check("非法项（相对路径/非字符串/空）忽略且各一条 warning", norm.warnings.length === 3, JSON.stringify(norm.warnings));
  const notList = normalizeExtraSessionDirs({ a: 1 });
  check("非数组/非字符串整体忽略 + warning", notList.dirs.length === 0 && notList.warnings.length === 1);
  const fromString = normalizeExtraSessionDirs("/one:/two");
  check("冒号分隔的字符串按 env 口径吃", JSON.stringify(fromString.dirs) === JSON.stringify(["/one", "/two"]));
}

// 7) r9：env 与 settings 并存 ⇒ 并集（按真实路径去重，env 在前）；每次调用现读 settings
{
  const dir = tmpDir();
  fs.writeFileSync(settingsFile(dir), JSON.stringify({ extraSessionDirs: ["/s/one", "/s/two"] }));
  const merged = extraSessionDirs({ env: { PI_HUB_EXTRA_SESSION_DIRS: "/s/one:/e/x" }, configDir: dir });
  check(
    "env ∪ settings 并集且去重（env 在前）",
    JSON.stringify(merged.dirs) === JSON.stringify(["/s/one", "/e/x", "/s/two"]),
    JSON.stringify(merged.dirs),
  );
  check("来源标 env+settings 且两侧各自可见", merged.source === "env+settings" && merged.envDirs.length === 2 && merged.settingsDirs.length === 2);
  fs.rmSync(settingsFile(dir));
  check("只有 env（无 settings 键）时来源 env", extraSessionDirs({ env: { PI_HUB_EXTRA_SESSION_DIRS: "/e/x" }, configDir: dir }).source === "env");
  check("都没有时来源 default 且空列表", extraSessionDirs({ env: {}, configDir: dir }).source === "default");
  // 同一个进程里重写 settings 再读一次就变：这是「写 settings 不用重启」的最底层证据
  fs.writeFileSync(settingsFile(dir), JSON.stringify({ extraSessionDirs: ["/s/three"] }));
  check("重写 settings 后下一次读取立即生效（无需重启）", JSON.stringify(extraSessionDirs({ env: {}, configDir: dir }).dirs) === JSON.stringify(["/s/three"]));
}

// 8) r9：updateCommand / allowSelfUpdate 的优先级（settings > env > 默认）与坏类型
{
  const dir = tmpDir();
  check("默认没有自定义命令", resolveUpdateCommand({ env: {}, configDir: dir }).source === "default" && resolveUpdateCommand({ env: {}, configDir: dir }).value === null);
  const allowDefault = resolveAllowSelfUpdate({ env: {}, configDir: dir });
  check("三源都未给值时 D32 默认允许主动更新", allowDefault.value === true && allowDefault.source === "default", JSON.stringify(allowDefault));
  check("env 提供自定义命令时来源 env", resolveUpdateCommand({ env: { PI_HUB_UPDATE_CMD: "git -C /r pull" }, configDir: dir }).value === "git -C /r pull");
  check("env 打开自更新时来源 env", resolveAllowSelfUpdate({ env: { PI_HUB_ALLOW_SELF_UPDATE: "1" }, configDir: dir }).value === true);
  check("env=0 显式关闭自更新", resolveAllowSelfUpdate({ env: { PI_HUB_ALLOW_SELF_UPDATE: "0" }, configDir: dir }).value === false);
  saveSettings({ updateCommand: "git -C /s pull --ff-only", allowSelfUpdate: false }, dir);
  const cmd = resolveUpdateCommand({ env: { PI_HUB_UPDATE_CMD: "git -C /r pull" }, configDir: dir });
  const allow = resolveAllowSelfUpdate({ env: { PI_HUB_ALLOW_SELF_UPDATE: "1" }, configDir: dir });
  check("settings 压过 env（updateCommand）", cmd.value === "git -C /s pull --ff-only" && cmd.source === "settings");
  check("settings 压过 env（allowSelfUpdate=false 是显式关闭）", allow.value === false && allow.source === "settings");
  saveSettings({ updateCommand: null, allowSelfUpdate: null }, dir);
  check("null 删掉这两项（回落 env）", resolveUpdateCommand({ env: { PI_HUB_UPDATE_CMD: "x" }, configDir: dir }).source === "env");
  // 坏类型：忽略 + warnings，不炸
  fs.writeFileSync(settingsFile(dir), JSON.stringify({ extraSessionDirs: ["rel/x", "~/y"], updateCommand: 42, allowSelfUpdate: "yes" }));
  const bad = readSettings(dir);
  check("extraSessionDirs 只留合法项（~ 已展开）", bad.extraSessionDirs.length === 1 && bad.extraSessionDirs[0] === path.join(os.homedir(), "y"), JSON.stringify(bad.extraSessionDirs));
  check("updateCommand/allowSelfUpdate 坏类型 → null + warnings", bad.updateCommand === null && bad.allowSelfUpdate === null && bad.warnings.length === 3, JSON.stringify(bad.warnings));
  check("坏 allowSelfUpdate 类型/坏配置 ⇒ 自更新拒绝而非回落默认开", resolveAllowSelfUpdate({ env: {}, configDir: dir }).value === false);
  const corruptDir = tmpDir();
  fs.writeFileSync(settingsFile(corruptDir), "{ bad json");
  check("settings.json 不是合法 JSON ⇒ 自更新拒绝且标 corrupt", resolveAllowSelfUpdate({ env: { PI_HUB_ALLOW_SELF_UPDATE: "1" }, configDir: corruptDir }).value === false);
}

// 9) r9 真读：运行中的隔离实例，写 settings.json 加目录后**不重启**就能看到（缺陷回归样本）
{
  const { spawn } = await import("node:child_process");
  const net = await import("node:net");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-r9-"));
  const cfg = path.join(root, "config");
  const mainSessions = path.join(root, "main-sessions");
  const y700 = path.join(root, "y700-elden", ".pi", "sessions");
  for (const d of [cfg, mainSessions, y700]) fs.mkdirSync(d, { recursive: true });
  // 夹具：一个平铺的会话文件（pi 在 sessionDir 显式指向目录时就这么存）
  const ts = new Date().toISOString();
  fs.writeFileSync(
    path.join(y700, `${ts.replace(/[:.]/g, "-")}_11111111-1111-4111-8111-111111111111.jsonl`),
    [
      { type: "session", id: "11111111-1111-4111-8111-111111111111", cwd: "/work/y700-elden", timestamp: ts },
      { type: "message", id: "m1", timestamp: ts, message: { role: "user", content: [{ type: "text", text: "y700 的会话" }] } },
    ].map((l) => JSON.stringify(l)).join("\n") + "\n",
  );

  const port = await (async () => {
    for (const candidate of [6793, 6794, 6795, 6796, 6797, 6798, 6799]) {
      const free = await new Promise((resolve) => {
        const srv = net.createServer();
        srv.once("error", () => resolve(false));
        srv.once("listening", () => srv.close(() => resolve(true)));
        srv.listen(candidate, "127.0.0.1");
      });
      if (free) return candidate;
    }
    throw new Error("6793–6799 都被占用");
  })();

  const child = spawn(process.execPath, [path.join(path.dirname(new URL(import.meta.url).pathname), "..", "bin", "pi-hub.mjs"), "serve", "--host", "127.0.0.1", "--port", String(port)], {
    env: {
      ...process.env,
      PI_HUB_CONFIG_DIR: cfg,
      PI_CODING_AGENT_SESSION_DIR: mainSessions,
      PI_HUB_EXTRA_SESSION_DIRS: "",
      PI_HUB_NO_AUTH: "1",
      PI_HUB_NO_UPDATE_CHECK: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (b) => (log += b));
  child.stderr.on("data", (b) => (log += b));
  const base = `http://127.0.0.1:${port}`;
  const getJson = async (p) => {
    const res = await fetch(`${base}${p}`);
    if (!res.ok) throw new Error(`${p} → HTTP ${res.status}`);
    return res.json();
  };
  try {
    const deadline = Date.now() + 20000;
    let up = false;
    while (Date.now() < deadline) {
      try {
        await getJson("/v1/health");
        up = true;
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    check("隔离实例起来了", up, log.slice(-400));
    const before = await getJson("/v1/workspaces");
    check("写 settings 前：看不到 y700 工作区", !before.workspaces.some((w) => w.path === "/work/y700-elden"), JSON.stringify(before.workspaces.map((w) => w.path)));
    const writes = saveSettings({ extraSessionDirs: [y700] }, cfg);
    check("settings.json 写入 extraSessionDirs", JSON.parse(fs.readFileSync(writes.file, "utf8")).extraSessionDirs[0] === y700);
    // 扫描缓存 TTL 3 s（同一进程内的磁盘缓存，不是重启）：等它过期再看
    await new Promise((r) => setTimeout(r, 3200));
    const after = await getJson("/v1/workspaces");
    const row = after.workspaces.find((w) => w.path === "/work/y700-elden");
    check("写 settings 后（未重启）下一个扫描窗口就看得到 y700，sessions=1", Boolean(row) && row.sessions === 1, JSON.stringify(after.workspaces));
  } finally {
    if (child.exitCode === null && child.pid) {
      child.kill("SIGTERM");
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 5000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

console.log(`SETTINGS: OK (${passed} passed)`);
process.exit(0);
