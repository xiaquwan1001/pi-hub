#!/usr/bin/env node
// HU-2 回归：真实安装布局（npm pack → 解到 npm 布局）下的热切换、在途任务/单写者、排空超时、
// 失败回退、默认单实例 reexec 与看门狗不反复抢占。
// 只用合成数据/临时目录/随机回环端口/假 pi；不碰真实 hub/会话/凭据/registry/systemd。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import { execFileSync, spawn } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const FAKE_PI = path.join(ROOT, "test", "fixtures", "fake-pi-stream.mjs");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-hu2-e2e-"));
const versionsDir = path.join(TMP, "versions");
fs.mkdirSync(versionsDir, { recursive: true });

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fenceStub = async () => ({ ok: true, release: async () => {} });

const { runHotUpdate, acquireUpdateLock, releaseUpdateLock, readHotUpdateJournal } = await import("../src/update-install.mjs");

// ---------- 打包两个版本（真实 npm pack 产物） ----------
function ensureWebDist() {
  if (fs.existsSync(path.join(ROOT, "packages", "web", "dist", ".build.json"))) return;
  execFileSync(process.execPath, [path.join(ROOT, "scripts", "build-web.mjs")], { cwd: ROOT, stdio: "pipe", timeout: 120000 });
}
function stageCopy(dest, version, mutate) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of ["package.json", "bin", "extensions", "src", "packages", "systemd", "scripts", "LICENSE", "docs", "CHANGELOG.md", "README.md"]) {
    const src = path.join(ROOT, entry);
    if (fs.existsSync(src)) fs.cpSync(src, path.join(dest, entry), { recursive: true, dereference: false });
  }
  const pkgFile = path.join(dest, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
  pkg.version = version;
  fs.writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`);
  const buildFile = path.join(dest, "packages", "web", "dist", ".build.json");
  if (fs.existsSync(buildFile)) {
    const b = JSON.parse(fs.readFileSync(buildFile, "utf8"));
    b.version = `${b.version}-${version}`;
    fs.writeFileSync(buildFile, `${JSON.stringify(b, null, 2)}\n`);
  }
  if (mutate) mutate(dest);
}
function packVersion(name, version, mutate) {
  const stage = path.join(TMP, "stage", name);
  stageCopy(stage, version, mutate);
  const packOut = path.join(TMP, "pack", name);
  fs.mkdirSync(packOut, { recursive: true });
  execFileSync("npm", ["pack", "--pack-destination", packOut], { cwd: stage, stdio: "pipe", timeout: 120000 });
  const tgz = path.join(packOut, fs.readdirSync(packOut).find((f) => f.endsWith(".tgz")));
  const extract = path.join(TMP, "extract", name);
  fs.mkdirSync(extract, { recursive: true });
  execFileSync("tar", ["-xzf", tgz, "-C", extract], { stdio: "pipe", timeout: 120000 });
  const finalDir = path.join(versionsDir, name);
  fs.renameSync(path.join(extract, "package"), finalDir);
  return finalDir;
}

const VERSION_A = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
function nextPatchVersion(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)(.*)$/.exec(String(version));
  if (!m) return `${version}.1`;
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}${m[4].startsWith("-") ? m[4] : ""}`;
}
const VERSION_B = nextPatchVersion(VERSION_A);
ensureWebDist();
const verA = packVersion("A", VERSION_A);
const verB = packVersion("B", VERSION_B);
check("双包分列且版本可升级（A != B）", VERSION_A !== VERSION_B && fs.existsSync(verA) && fs.existsSync(verB), `${VERSION_A} -> ${VERSION_B}`);
const verBadStart = packVersion("B-bad-start", VERSION_B, (dir) => {
  const entry = path.join(dir, "bin", "pi-hub.mjs");
  fs.writeFileSync(entry, "#!/usr/bin/env node\nprocess.exit(1);\n", { mode: 0o755 });
});
function patchHealthCounter(dir, mode, fixedPort = 0) {
  const file = path.join(dir, "src", "server.mjs");
  const src = fs.readFileSync(file, "utf8");
  const needle = 'if (method === "GET" && url.pathname === "/v1/health") {';
  if (!src.includes(needle)) throw new Error("health route needle missing");
  const guard =
    mode === "count"
      ? `let __activeGreen = false; try { __activeGreen = fs.readFileSync(String(process.env.PI_HUB_ACTIVE_FILE ?? ""), "utf8").trim() === "green"; } catch {} if (__activeGreen) { res.writeHead(500, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { code: "synthetic_unhealthy" } })); return; }`
      : `if (String(process.env.PI_HUB_PORT ?? "") === "${fixedPort}") { res.writeHead(500, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { code: "synthetic_unhealthy" } })); return; }`;
  fs.writeFileSync(file, src.replace(needle, `${needle} ${guard}`));
}
const verPostFail = packVersion("B-post-fail", VERSION_B, (d) => patchHealthCounter(d, "count"));

const installer = path.join(TMP, "installer.mjs");
fs.writeFileSync(
  installer,
  `#!/usr/bin/env node
import fs from "node:fs";
const map = JSON.parse(fs.readFileSync(process.env.E2E_VERSION_MAP, "utf8"));
const src = map[process.env.PI_HUB_TARGET_VERSION] ?? map.default;
const dest = process.env.E2E_INSTALL_DIR;
if (!src || !dest) process.exit(2);
fs.rmSync(dest, { recursive: true, force: true });
fs.mkdirSync(dest, { recursive: true });
fs.cpSync(src, dest, { recursive: true, dereference: false });
`,
  { mode: 0o755 },
);

// ---------- 隔离环境 ----------
async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}
const children = new Set();
function track(child) {
  children.add(child);
  child.once("close", () => children.delete(child));
  return child;
}
async function killChildren() {
  for (const child of [...children]) {
    try {
      child.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  }
  await sleep(300);
  for (const child of [...children]) {
    try {
      child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }
}

function freshRoot(label, versionMap) {
  const root = path.join(TMP, `case-${label}`);
  const home = path.join(root, "home");
  const configDir = path.join(root, "config");
  const installDir = path.join(root, "prefix", "lib", "node_modules", "pi-hub-server");
  for (const dir of [home, configDir, path.join(root, "uploads"), path.join(root, "sessions"), path.join(root, "agent"), path.join(root, "mailbox"), path.join(root, "xdg"), path.join(root, "cwd"), path.dirname(installDir)]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.cpSync(verA, installDir, { recursive: true, dereference: false });
  const token = `tok-${label}-${Date.now()}`;
  fs.writeFileSync(path.join(configDir, "token"), `${token}\n`, { mode: 0o600 });
  const mapFile = path.join(root, "versions.json");
  fs.writeFileSync(mapFile, JSON.stringify(versionMap ?? { [VERSION_B]: verB, [VERSION_A]: verA }));
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("PI_HUB_")) env[k] = v;
  }
  delete env.INVOCATION_ID;
  Object.assign(env, {
    HOME: home,
    XDG_CONFIG_HOME: path.join(root, "xdg"),
    XDG_RUNTIME_DIR: path.join(root, "xdg"),
    PI_HUB_CONFIG_DIR: configDir,
    PI_HUB_UPLOAD_DIR: path.join(root, "uploads"),
    PI_CODING_AGENT_SESSION_DIR: path.join(root, "sessions"),
    PI_HUB_AGENT_DIR: path.join(root, "agent"),
    PI_MAILBOX_DIR: path.join(root, "mailbox"),
    PI_HUB_WEB: "off",
    PI_HUB_PI_BIN: FAKE_PI,
    PI_HUB_NO_UPDATE_CHECK: "1",
    PI_HUB_ATTACH_RELAY: "0",
    PI_HUB_NO_SYSTEMD: "1",
    FAKE_PI_SPAWN_LOG: path.join(root, "pi-spawns.log"),
    FAKE_PI_STREAM_INTERVAL_MS: "80",
    FAKE_PI_STREAM_MS: "30000",
    PI_HUB_UPDATE_CMD: `${process.execPath} ${installer}`,
    E2E_INSTALL_DIR: installDir,
    E2E_VERSION_MAP: mapFile,
  });
  return { root, home, configDir, installDir, token, env, entry: path.join(installDir, "bin", "pi-hub.mjs"), mapFile };
}

// 每次检查都建新 TCP 连接（agent:false）：前门按连接级绑定，连接池复用旧连接会一直落在旧色。
function httpRequest(port, method, pathname, { token = null, body = null } = {}) {
  return new Promise((resolve) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: pathname,
        agent: false,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (d) => (text += d));
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            /* ignore */
          }
          resolve({ status: res.statusCode, headers: res.headers, text, body: json });
        });
      },
    );
    req.on("error", (err) => resolve({ status: 0, headers: {}, text: String(err?.message ?? err), body: null }));
    req.setTimeout(6000, () => req.destroy(new Error("timeout")));
    if (payload) req.write(payload);
    req.end();
  });
}
async function getHealth(port, token) {
  const res = await httpRequest(port, "GET", "/v1/health", { token });
  if (res.status !== 200 || !res.body?.ok) return { ok: false, status: res.status, body: res.body };
  return { ok: true, status: 200, body: res.body };
}
async function waitHealth(port, token, predicate = () => true, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  for (;;) {
    last = await getHealth(port, token);
    if (last.ok && predicate(last.body)) return last;
    if (Date.now() >= deadline) return last;
    await sleep(120);
  }
}
function spawnHub(env, entry, port, host = "127.0.0.1") {
  const out = path.join(env.PI_HUB_CONFIG_DIR, `hub-${port}.out.log`);
  const fd = fs.openSync(out, "a", 0o600);
  const child = track(
    spawn(process.execPath, [entry, "serve", "--port", String(port), "--host", host], {
      env: { ...env, PI_HUB_PORT: String(port), PI_HUB_HOST: host },
      stdio: ["ignore", fd, fd],
    }),
  );
  fs.closeSync(fd);
  return child;
}
async function startFront(env, entry, ports, activeFile) {
  const frontEntry = path.join(path.dirname(entry), "..", "src", "hub-front.mjs");
  const out = path.join(env.PI_HUB_CONFIG_DIR, "front.out.log");
  const fd = fs.openSync(out, "a", 0o600);
  const child = track(
    spawn(process.execPath, [frontEntry], {
      env: {
        ...env,
        PI_HUB_FRONT_PORT: String(ports.front),
        PI_HUB_BLUE_PORT: String(ports.blue),
        PI_HUB_GREEN_PORT: String(ports.green),
        PI_HUB_ACTIVE_FILE: activeFile,
        PI_HUB_FRONT_HOST: "127.0.0.1",
      },
      stdio: ["ignore", fd, fd],
    }),
  );
  fs.closeSync(fd);
  return child;
}
async function api(base, token, method, pathname, body) {
  const port = Number(new URL(base).port);
  const res = await httpRequest(port, method, pathname, { token, body: body ?? null });
  return { status: res.status, body: res.body, text: res.text };
}

async function setupBlueGreen(label, versionMap) {
  const ctx = freshRoot(label, versionMap);
  const bgDir = path.join(ctx.root, "bg");
  fs.mkdirSync(bgDir, { recursive: true });
  const ports = { front: await freePort(), blue: await freePort(), green: await freePort() };
  while (new Set([ports.front, ports.blue, ports.green]).size < 3) ports.front = await freePort();
  const activeFile = path.join(bgDir, "ACTIVE");
  fs.writeFileSync(activeFile, "blue\n");
  fs.writeFileSync(path.join(bgDir, "blue.env"), `PI_HUB_PORT=${ports.blue}\n`);
  fs.writeFileSync(path.join(bgDir, "green.env"), `PI_HUB_PORT=${ports.green}\n`);
  Object.assign(ctx.env, {
    PI_HUB_BG_DIR: bgDir,
    PI_HUB_ACTIVE_FILE: activeFile,
    PI_HUB_FRONT_PORT: String(ports.front),
    PI_HUB_BLUE_PORT: String(ports.blue),
    PI_HUB_GREEN_PORT: String(ports.green),
  });
  ctx.bgDir = bgDir;
  ctx.activeFile = activeFile;
  ctx.ports = ports;
  const blue = spawnHub(ctx.env, ctx.entry, ports.blue);
  ctx.blue = blue;
  const blueHealth = await waitHealth(ports.blue, ctx.token, (b) => b.version === VERSION_A);
  if (!blueHealth.ok) throw new Error(`blue 起不来: ${JSON.stringify(blueHealth)}`);
  await startFront(ctx.env, ctx.entry, ports, activeFile);
  const frontHealth = await waitHealth(ports.front, ctx.token, (b) => b.version === VERSION_A);
  if (!frontHealth.ok) throw new Error(`front 起不来: ${JSON.stringify(frontHealth)}`);
  return ctx;
}

async function openSseStream(base, token, pathname) {
  const port = Number(new URL(base).port);
  const state = { text: "", closed: false };
  let req = null;
  await new Promise((resolve) => {
    req = http.request(
      { host: "127.0.0.1", port, method: "GET", path: pathname, agent: false, headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" } },
      (res) => {
        res.setEncoding("utf8");
        res.on("data", (d) => (state.text += d));
        res.on("end", () => (state.closed = true));
        res.on("close", () => (state.closed = true));
        resolve();
      },
    );
    req.on("error", () => {
      state.closed = true;
      resolve();
    });
    req.end();
  });
  return { state, close: () => req?.destroy() };
}
const countDeltas = (text) => (text.match(/"text_delta"/g) ?? []).length;

// ---------- 场景 1：blue/green 在途 SSE + 在途任务 + 单写者 + 排空超时保留旧色 ----------
try {
  const ctx = await setupBlueGreen("bluegreen-live");
  const base = `http://127.0.0.1:${ctx.ports.front}`;
  const created = await api(base, ctx.token, "POST", "/v1/sessions", { cwd: path.join(ctx.root, "cwd"), clientRequestId: "e2e-create-1" });
  const sid = created.body?.session?.id ?? created.body?.id ?? null;
  check("经固定前门创建合成会话", created.status === 201 && typeof sid === "string" && sid.length > 0, `${created.status} ${created.text.slice(0, 120)}`);
  const sse = await openSseStream(base, ctx.token, `/v1/sessions/${encodeURIComponent(sid)}/events?since=0`);
  const prompted = await api(base, ctx.token, "POST", `/v1/sessions/${encodeURIComponent(sid)}/prompt`, { text: "synthetic long task", clientMessageId: "e2e-msg-1" });
  check("经固定前门投递在途 prompt", prompted.status === 200, `${prompted.status}`);
  const deadline1 = Date.now() + 6000;
  while (Date.now() < deadline1 && countDeltas(sse.state.text) < 3) await sleep(80);
  check("固定前门 SSE 收到在途 text_delta", countDeltas(sse.state.text) >= 3, `deltas=${countDeltas(sse.state.text)}`);
  const liveBlueBefore = await getHealth(ctx.ports.blue, ctx.token);
  check("旧色 blue 持有 live 任务（liveSessions>=1）", liveBlueBefore.ok && (liveBlueBefore.body.liveSessions ?? 0) >= 1, JSON.stringify({ live: liveBlueBefore.body?.liveSessions }));

  // 1a) 安装后切换前 canSwitch 变 busy：保留旧服务、非终态 installed
  let calls = 0;
  const defer = await runHotUpdate(
    {
      updateId: "u-defer",
      targetVersion: VERSION_B,
      configDir: ctx.configDir,
      entry: ctx.entry,
      env: ctx.env,
      healthTimeoutMs: 6000,
      drainTimeoutMs: 500,
      pollMs: 80,
      canSwitch: async () => {
        calls += 1;
        return calls === 1 ? { ok: true, generation: "g1" } : { ok: false, reasonCode: "busy", generation: "g1" };
      },
      acquireWriteFence: fenceStub,
    },
    { entry: ctx.entry, installDir: ctx.installDir },
  );
  check("busy 时非终态 + errorCode=busy + 已安装目标版本", defer.ok === false && defer.terminal === false && defer.errorCode === "busy" && defer.phase === "installed" && defer.versions.installed === VERSION_B && defer.versions.running === VERSION_A, JSON.stringify(defer));
  check("busy 时 ACTIVE 仍 blue、固定前门仍 A、旧色仍活", fs.readFileSync(ctx.activeFile, "utf8").trim() === "blue" && (await getHealth(ctx.ports.front, ctx.token)).body?.version === VERSION_A && fs.existsSync(`/proc/${ctx.blue.pid}`));
  check("busy 候选色未留下监听", !(await getHealth(ctx.ports.green, ctx.token)).ok);
  const journalDefer = readHotUpdateJournal(ctx.configDir, "u-defer");
  check("journal 记录非终态 installed（不泄露路径/命令）", journalDefer?.phase === "installed" && journalDefer?.terminal === false && !JSON.stringify(journalDefer).includes(ctx.root), JSON.stringify(journalDefer));

  // 1b) 正常切换：候选绿健康 → 翻 ACTIVE → 新连接 B；旧 SSE/任务保留（drain 超时 deferred，不杀旧色）
  const beforeSwitchDeltas = countDeltas(sse.state.text);
  const switched = await runHotUpdate(
    {
      updateId: "u-switch",
      targetVersion: VERSION_B,
      configDir: ctx.configDir,
      entry: ctx.entry,
      env: ctx.env,
      healthTimeoutMs: 8000,
      drainTimeoutMs: 600,
      pollMs: 80,
      canSwitch: async () => ({ ok: true, generation: "g2" }),
      acquireWriteFence: fenceStub,
    },
    { entry: ctx.entry, installDir: ctx.installDir },
  );
  check("已切新入口但尚未清退：不报终态成功，记录目标运行版本", switched.ok === false && switched.phase === "switching" && switched.errorCode === "busy" && switched.terminal === false && switched.versions.running === VERSION_B && switched.versions.installed === VERSION_B, JSON.stringify(switched));
  check("排空超时：旧色保留（deferred）不杀在途任务", switched.drain?.deferred === true && fs.existsSync(`/proc/${ctx.blue.pid}`), JSON.stringify(switched.drain));
  check("ACTIVE 已翻 green，固定入口新连接 = 新版本 B", fs.readFileSync(ctx.activeFile, "utf8").trim() === "green" && (await getHealth(ctx.ports.front, ctx.token)).body?.version === VERSION_B);
  const afterSwitch = await getHealth(ctx.ports.front, ctx.token);
  const expectedB = await getHealth(ctx.ports.green, ctx.token);
  check("新色 webAssetsVersion/installedVersion 与目标一致", afterSwitch.body?.installedVersion === VERSION_B && afterSwitch.body?.webAssetsVersion === expectedB.body?.webAssetsVersion && afterSwitch.body?.webAssetsSkew === false, JSON.stringify({ v: afterSwitch.body?.version, iv: afterSwitch.body?.installedVersion, w: afterSwitch.body?.webAssetsVersion }));
  const deadline2 = Date.now() + 3000;
  while (Date.now() < deadline2 && countDeltas(sse.state.text) < beforeSwitchDeltas + 4) await sleep(80);
  check("切换后旧 SSE 仍在收到旧色在途事件（不杀旧任务）", countDeltas(sse.state.text) >= beforeSwitchDeltas + 4, `deltas=${beforeSwitchDeltas}->${countDeltas(sse.state.text)}`);
  const liveOldAfter = await getHealth(ctx.ports.blue, ctx.token);
  const liveNewAfter = await getHealth(ctx.ports.green, ctx.token);
  check("单写者：在途任务只在旧色，新色无该会话（liveSessions=0）", (liveOldAfter.body?.liveSessions ?? 0) >= 1 && (liveNewAfter.body?.liveSessions ?? 0) === 0, JSON.stringify({ old: liveOldAfter.body?.liveSessions, new: liveNewAfter.body?.liveSessions }));
  const spawnCount = fs.readFileSync(ctx.env.FAKE_PI_SPAWN_LOG, "utf8").trim().split("\n").filter(Boolean).length;
  await sleep(300);
  const spawnCount2 = fs.readFileSync(ctx.env.FAKE_PI_SPAWN_LOG, "utf8").trim().split("\n").filter(Boolean).length;
  check("单写者：没有第二个 pi 被为同一会话拉起（spawn 计数稳定）", spawnCount === 1 && spawnCount2 === 1, `${spawnCount}/${spawnCount2}`);
  const journalSwitch = readHotUpdateJournal(ctx.configDir, "u-switch");
  check("journal 等待排空 switching/busy + drain.deferred，无任何主机路径", journalSwitch?.phase === "switching" && journalSwitch?.errorCode === "busy" && journalSwitch?.terminal === false && journalSwitch?.drain?.deferred === true && !JSON.stringify(journalSwitch).includes(ctx.root), JSON.stringify(journalSwitch));
  sse.close();
} catch (err) {
  check("场景 1 未捕获异常", false, String(err?.stack ?? err));
} finally {
  await killChildren();
}

// ---------- 场景 2：候选启动失败 → 旧色/旧版本保留并恢复磁盘 ----------
try {
  const ctx = await setupBlueGreen("candidate-start-fail", { [VERSION_B]: verBadStart, [VERSION_A]: verA });
  const res = await runHotUpdate(
    { updateId: "u-bad-start", targetVersion: VERSION_B, configDir: ctx.configDir, entry: ctx.entry, env: ctx.env, healthTimeoutMs: 1200, drainTimeoutMs: 300, pollMs: 100, canSwitch: async () => ({ ok: true }), acquireWriteFence: fenceStub },
    { entry: ctx.entry, installDir: ctx.installDir },
  );
  check("候选起不来：失败终态（timeout/switch_failed）不报成功", res.ok === false && res.terminal === true && res.phase === "failed" && ["timeout", "switch_failed"].includes(res.errorCode), JSON.stringify(res));
  check("候选失败：旧服务仍服务 A、ACTIVE 未翻", (await getHealth(ctx.ports.front, ctx.token)).body?.version === VERSION_A && fs.readFileSync(ctx.activeFile, "utf8").trim() === "blue" && fs.existsSync(`/proc/${ctx.blue.pid}`));
  check("候选失败：磁盘恢复上一可用版本 A + rollback 事实", JSON.parse(fs.readFileSync(path.join(ctx.installDir, "package.json"), "utf8")).version === VERSION_A && res.rollback?.attempted === true && res.rollback?.restoredVersion === VERSION_A, JSON.stringify(res.rollback));
  check("候选失败：候选色不残留监听", !(await getHealth(ctx.ports.green, ctx.token)).ok);
} catch (err) {
  check("场景 2 未捕获异常", false, String(err?.stack ?? err));
} finally {
  await killChildren();
}

// ---------- 场景 3：切后异常（候选首次健康、翻转后 /v1/health 失败）→ 恢复上一 ACTIVE/磁盘 ----------
try {
  const ctx = await setupBlueGreen("post-switch-rollback", { [VERSION_B]: verPostFail, [VERSION_A]: verA });
  const res = await runHotUpdate(
    { updateId: "u-post-fail", targetVersion: VERSION_B, configDir: ctx.configDir, entry: ctx.entry, env: ctx.env, healthTimeoutMs: 1500, drainTimeoutMs: 300, pollMs: 100, canSwitch: async () => ({ ok: true }), acquireWriteFence: fenceStub },
    { entry: ctx.entry, installDir: ctx.installDir },
  );
  check("切后异常：验证已恢复 → rolled_back 终态", res.ok === false && res.phase === "rolled_back" && res.terminal === true && res.rollback?.attempted === true && res.rollback?.restoredVersion === VERSION_A, JSON.stringify(res));
  check("切后回退：ACTIVE 恢复 blue、固定入口仍/再服务 A", fs.readFileSync(ctx.activeFile, "utf8").trim() === "blue" && (await getHealth(ctx.ports.front, ctx.token)).body?.version === VERSION_A && fs.existsSync(`/proc/${ctx.blue.pid}`));
  check("切后回退：磁盘恢复上一可用版本 A", JSON.parse(fs.readFileSync(path.join(ctx.installDir, "package.json"), "utf8")).version === VERSION_A);
  const j = readHotUpdateJournal(ctx.configDir, "u-post-fail");
  check("切后回退 journal=rolled_back", j?.phase === "rolled_back" && j?.rollback?.restoredVersion === VERSION_A, JSON.stringify(j));
} catch (err) {
  check("场景 3 未捕获异常", false, String(err?.stack ?? err));
} finally {
  await killChildren();
}

// ---------- 场景 4：默认单实例（无前门）reexec 路径：候选验证 → 切换固定入口 → 新版本 ----------
try {
  const ctx = freshRoot("reexec-ok");
  const fixedPort = await freePort();
  ctx.env.PI_HUB_PORT = String(fixedPort);
  // 无 ACTIVE 文件 ⇒ 默认单实例 reexec 模式
  const oldHub = spawnHub(ctx.env, ctx.entry, fixedPort);
  const oldHealth = await waitHealth(fixedPort, ctx.token, (b) => b.version === VERSION_A);
  check("单实例旧版已监听固定入口", oldHealth.ok);
  const oldPid = oldHub.pid;
  const res = await runHotUpdate(
    { updateId: "u-reexec", targetVersion: VERSION_B, configDir: ctx.configDir, entry: ctx.entry, env: ctx.env, fixedPort, fixedHost: "127.0.0.1", healthTimeoutMs: 10000, pollMs: 100, canSwitch: async () => ({ ok: true, generation: "r1" }), acquireWriteFence: fenceStub },
    { entry: ctx.entry, installDir: ctx.installDir },
  );
  check("单实例 reexec 成功：固定入口运行/安装版本 = B", res.ok === true && res.phase === "succeeded" && res.mode === "reexec" && res.versions.running === VERSION_B && res.versions.installed === VERSION_B, JSON.stringify(res));
  const h = await getHealth(fixedPort, ctx.token);
  check("固定入口 /v1/health 报告 vB + installed vB + 无 skew", h.body?.version === VERSION_B && h.body?.installedVersion === VERSION_B && h.body?.versionSkew === false && h.body?.startedAt !== oldHealth.body?.startedAt, JSON.stringify({ v: h.body?.version, iv: h.body?.installedVersion }));
  const pidFile = JSON.parse(fs.readFileSync(path.join(ctx.configDir, `hub-${fixedPort}.json`), "utf8"));
  check("单实例切换后旧 pid 已退出、新 pid 接管（不是假成功）", pidFile.pid !== oldPid && !fs.existsSync(`/proc/${oldPid}`) && fs.existsSync(`/proc/${pidFile.pid}`), `old=${oldPid} new=${pidFile.pid}`);
  const j = readHotUpdateJournal(ctx.configDir, "u-reexec");
  check("reexec journal succeeded + restartId 记录", j?.phase === "succeeded" && j?.restartId === "u-reexec", JSON.stringify(j));
} catch (err) {
  check("场景 4 未捕获异常", false, String(err?.stack ?? err));
} finally {
  await killChildren();
}

// ---------- 场景 5：单实例候选探活超时/切后异常回退（固定端口候选坏 → 自动恢复 A） ----------
try {
  const fixedPort = await freePort();
  const verReexecBad = packVersion("B-reexec-post-fail", VERSION_B, (d) => patchHealthCounter(d, "port", fixedPort));
  const ctx = freshRoot("reexec-rollback", { [VERSION_B]: verReexecBad, [VERSION_A]: verA });
  ctx.env.PI_HUB_PORT = String(fixedPort);
  const oldHub = spawnHub(ctx.env, ctx.entry, fixedPort);
  await waitHealth(fixedPort, ctx.token, (b) => b.version === VERSION_A);
  const res = await runHotUpdate(
    { updateId: "u-reexec-fail", targetVersion: VERSION_B, configDir: ctx.configDir, entry: ctx.entry, env: ctx.env, fixedPort, fixedHost: "127.0.0.1", healthTimeoutMs: 1800, pollMs: 100, canSwitch: async () => ({ ok: true }), acquireWriteFence: fenceStub },
    { entry: ctx.entry, installDir: ctx.installDir },
  );
  check("单实例切后异常：rolled_back 且恢复 A", res.ok === false && res.phase === "rolled_back" && res.terminal === true && res.rollback?.restoredVersion === VERSION_A && res.rollback?.attempted === true, JSON.stringify(res));
  const h = await getHealth(fixedPort, ctx.token);
  check("单实例回退后固定入口运行 A、磁盘 A", h.body?.version === VERSION_A && JSON.parse(fs.readFileSync(path.join(ctx.installDir, "package.json"), "utf8")).version === VERSION_A, JSON.stringify({ v: h.body?.version }));
  void oldHub;
} catch (err) {
  check("场景 5 未捕获异常", false, String(err?.stack ?? err));
} finally {
  await killChildren();
}

// ---------- 场景 6：调用者就是旧 hub 进程（self-reexec）→ 脱离 worker 完成换新/验证 ----------
try {
  const fixedPort = await freePort();
  const ctx = freshRoot("reexec-self");
  const caller = path.join(ctx.root, "self-caller.mjs");
  fs.writeFileSync(
    caller,
    `import fs from "node:fs";
import http from "node:http";
import { runHotUpdate } from ${JSON.stringify(new URL("../src/update-install.mjs", import.meta.url).href)};
const cfg = process.env.PI_HUB_CONFIG_DIR;
const port = Number(process.env.E2E_FIXED_PORT);
const oldSrv = http.createServer((req, res) => {
  if (req.url === "/v1/health") {
    res.writeHead(200, { "content-type": "application/json", connection: "close" });
    res.end(JSON.stringify({ ok: true, version: ${JSON.stringify(VERSION_A)}, installedVersion: ${JSON.stringify(VERSION_A)}, versionSkew: false, webAssetsVersion: "web-a", webAssetsSkew: false, liveSessions: 0 }));
    return;
  }
  res.writeHead(404, { "content-type": "application/json", connection: "close" });
  res.end("{}");
});
await new Promise((resolve) => oldSrv.listen(port, "127.0.0.1", resolve));
fs.writeFileSync(process.env.E2E_PIDFILE, JSON.stringify({ pid: process.pid, port, host: "127.0.0.1" }));
const res = await runHotUpdate({ updateId: "u-self", targetVersion: ${JSON.stringify(VERSION_B)}, configDir: cfg, entry: process.env.E2E_ENTRY, env: process.env, fixedPort: port, fixedHost: "127.0.0.1", healthTimeoutMs: 10000, pollMs: 100, canSwitch: async () => ({ ok: true, generation: "s1" }), acquireWriteFence: async () => ({ ok: true, release: async () => {} }) }, { entry: process.env.E2E_ENTRY, installDir: process.env.E2E_INSTALL_DIR });
process.stdout.write("RESULT " + JSON.stringify(res) + "\\n");
setTimeout(() => process.exit(0), 30000);
`,
    { mode: 0o600 },
  );
  const pidFile = path.join(ctx.configDir, `hub-${fixedPort}.json`);
  let callerOut = "";
  const child = track(
    spawn(process.execPath, [caller], {
      env: { ...ctx.env, E2E_FIXED_PORT: String(fixedPort), E2E_PIDFILE: pidFile, E2E_ENTRY: ctx.entry, E2E_INSTALL_DIR: ctx.installDir },
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  child.stdout.on("data", (d) => (callerOut += d));
  const deadline = Date.now() + 15000;
  let journal = null;
  let health = null;
  while (Date.now() < deadline) {
    journal = readHotUpdateJournal(ctx.configDir, "u-self");
    health = await getHealth(fixedPort, ctx.token);
    if (journal?.phase === "succeeded" && journal?.terminal === true && health.body?.version === VERSION_B) break;
    await sleep(150);
  }
  const firstLine = callerOut.split("\n").find((l) => l.startsWith("RESULT ")) ?? "";
  const returned = firstLine ? JSON.parse(firstLine.slice(7)) : null;
  check("self-reexec：调用者进程立即得到 switching 非终态（不假报 completed）", returned?.phase === "switching" && returned?.terminal === false && returned?.restartId === "u-self", JSON.stringify(returned));
  check("self-reexec：脱离 worker 完成换新并写终态 journal", journal?.phase === "succeeded" && journal?.terminal === true && health.body?.version === VERSION_B && health.body?.installedVersion === VERSION_B, JSON.stringify({ j: journal?.phase, v: health.body?.version }));
  await sleep(300);
  check("self-reexec：旧调用者被 pid 身份校验后停止", !fs.existsSync(`/proc/${child.pid}`), `pid=${child.pid}`);
} catch (err) {
  check("场景 6 self-reexec 未捕获异常", false, String(err?.stack ?? err));
} finally {
  await killChildren();
}

// ---------- 场景 7：更新互斥锁（CLI 同时只能一个更新） ----------
{
  const lockDir = path.join(TMP, "lock-case");
  fs.mkdirSync(lockDir, { recursive: true });
  const a = acquireUpdateLock(lockDir, { owner: "cli" });
  const b = acquireUpdateLock(lockDir, { owner: "admin" });
  check("更新互斥锁：第二个持有者被拒（busy）", a.ok === true && b.ok === false && b.holder?.owner === "cli", JSON.stringify(b));
  check("释放后可再取得", releaseUpdateLock(a.handle) === true && acquireUpdateLock(lockDir, { owner: "admin" }).ok === true);
}

// ---------- 场景 7：watchdog 不反复抢占/重启（假 systemctl/curl/ss） ----------
try {
  const wroot = path.join(TMP, "watchdog");
  const fakeBin = path.join(wroot, "bin");
  const bgDir = path.join(wroot, "bg");
  const stateDir = path.join(wroot, "state");
  const cfgDir = path.join(wroot, "cfg");
  for (const d of [fakeBin, bgDir, stateDir, cfgDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, "token"), "t\n", { mode: 0o600 });
  fs.writeFileSync(path.join(bgDir, "ACTIVE"), "green\n");
  fs.writeFileSync(path.join(bgDir, "green.env"), "PI_HUB_PORT=16771\n");
  fs.writeFileSync(path.join(bgDir, "blue.env"), "PI_HUB_PORT=16770\n");
  const callLog = path.join(wroot, "calls.log");
  const units = path.join(wroot, "units.json");
  fs.writeFileSync(units, JSON.stringify({ "pi-hub@green": "active", "pi-hub@blue": "active", "pi-hub-front": "active" }));
  fs.writeFileSync(path.join(wroot, "health.json"), JSON.stringify({ "16768": [200, "green"], "16770": [200, "blue"], "16771": [500, "green"] }));
  fs.writeFileSync(path.join(wroot, "conns.json"), JSON.stringify({}));
  fs.writeFileSync(
    path.join(fakeBin, "systemctl"),
    `#!/usr/bin/env node
const fs=require("fs"), p=require("path");
const args=process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callLog)}, "systemctl " + args.join(" ") + "\\n");
const root=${JSON.stringify(wroot)};
const unitsFile=p.join(root,"units.json");
const units=JSON.parse(fs.readFileSync(unitsFile,"utf8"));
const name = args.find(a=>a.startsWith("pi-hub")) || "";
if (args.includes("is-active")) { process.stdout.write((units[name]||"inactive")+"\\n"); process.exit(args.includes("--quiet") && units[name]!=="active" ? 3 : 0); }
if (args.includes("show")) { process.stdout.write(args.includes("pi-hub-front") ? "4242\\n" : "1111\\n"); process.exit(0); }
if (args.includes("restart") || args.includes("stop")) { units[name]="inactive"; fs.writeFileSync(unitsFile, JSON.stringify(units)); }
if (args.includes("start")) { units[name]="active"; fs.writeFileSync(unitsFile, JSON.stringify(units)); }
process.exit(0);
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(fakeBin, "curl"),
    `#!/usr/bin/env node
const fs=require("fs");
const args=process.argv.slice(2);
const url=args.find(a=>a.includes("/v1/health")) || "";
const m=/:([0-9]+)\\/v1\\/health/.exec(url);
const port=m?m[1]:"0";
const outIdx=args.indexOf("-o");
const bodyFile=outIdx>=0?args[outIdx+1]:null;
const table=JSON.parse(fs.readFileSync(${JSON.stringify(path.join(wroot, "health.json"))},"utf8"));
const rec=table[port]||[0,"none"];
if(bodyFile) fs.writeFileSync(bodyFile, JSON.stringify({ version: rec[1] }));
process.stdout.write(String(rec[0]));
process.exit(0);
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(fakeBin, "ss"),
    `#!/usr/bin/env node
const fs=require("fs");
const args=process.argv.slice(2);
if (args.includes("-ltnpH")) {
  const m=/:(\\d+)/.exec(args[args.length-1]);
  const port=m?m[1]:"0";
  process.stdout.write(port==="16768" ? "users:((\\"node\\",pid=4242,fd=1))\\n" : "");
  process.exit(0);
}
const m=/:(\\d+)/.exec(args[args.length-1]);
const port=m?m[1]:"0";
const table=JSON.parse(fs.readFileSync(${JSON.stringify(path.join(wroot, "conns.json"))},"utf8"));
const n=table[port]||0;
for(let i=0;i<n;i++) process.stdout.write("0 0 127.0.0.1:1 127.0.0.1:"+port+"\\n");
process.exit(0);
`,
    { mode: 0o755 },
  );
  const runWatchdog = () => {
    const env = { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, HOME: wroot, PI_HUB_BG_DIR: bgDir, PI_HUB_FRONT_PORT: "16768", PI_HUB_BLUE_PORT: "16770", PI_HUB_GREEN_PORT: "16771", PI_HUB_CONFIG_DIR: cfgDir, PI_HUB_WATCHDOG_STATE: stateDir, PI_HUB_ENABLE_FROZEN_HOTUPDATE: "" };
    delete env.PI_HUB_SYSTEMD_DIR;
    return execFileSync("/bin/bash", [path.join(ROOT, "scripts", "hotupdate", "watchdog.sh")], { env, cwd: wroot, timeout: 10000, encoding: "utf8" });
  };
  fs.writeFileSync(callLog, "");
  runWatchdog();
  check("watchdog：active 色不健康 + 另一色健康 → 恢复 ACTIVE（不重启/不抢占）", fs.readFileSync(path.join(bgDir, "ACTIVE"), "utf8").trim() === "blue" && !/restart/.test(fs.readFileSync(callLog, "utf8")), fs.readFileSync(callLog, "utf8").replaceAll("\n", " | "));
  // 冷却期防乒乓：把蓝也设为不健康、绿健康，紧接再跑只允许记日志/不翻回
  fs.writeFileSync(path.join(wroot, "health.json"), JSON.stringify({ "16768": [200, "x"], "16770": [500, "blue"], "16771": [200, "green"] }));
  fs.writeFileSync(callLog, "");
  runWatchdog();
  check("watchdog：恢复冷却期内不反复抢占/切换", fs.readFileSync(path.join(bgDir, "ACTIVE"), "utf8").trim() === "blue" && !/restart/.test(fs.readFileSync(callLog, "utf8")), fs.readFileSync(callLog, "utf8").replaceAll("\n", " | "));
  // 切换进行中（.switch.lock 含活 pid）：跳过探活/重启
  fs.writeFileSync(path.join(bgDir, "ACTIVE"), "green\n");
  fs.writeFileSync(path.join(wroot, "health.json"), JSON.stringify({ "16768": [200, "x"], "16770": [200, "blue"], "16771": [500, "green"] }));
  fs.writeFileSync(path.join(bgDir, ".switch.lock"), `${process.pid}\n`);
  fs.writeFileSync(callLog, "");
  runWatchdog();
  check("watchdog：切换锁存在（活 pid）时跳过，不抢占/重启", fs.readFileSync(path.join(bgDir, "ACTIVE"), "utf8").trim() === "green" && !/restart|start|stop/.test(fs.readFileSync(callLog, "utf8")), fs.readFileSync(callLog, "utf8").replaceAll("\n", " | "));
} catch (err) {
  check("场景 7 watchdog 未捕获异常", false, String(err?.stack ?? err));
}

// 清退所有属于本次 TMP 的 detached 子孙（核对 cmdline + /proc starttime），再删临时目录。
function readStat(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    const f = stat.slice(close + 2).split(" ");
    return { pgrp: Number(f[2]), starttime: f[19] ?? null };
  } catch {
    return null;
  }
}
async function reapTmp() {
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    for (const entry of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (pid === process.pid) continue;
      let cmd = "";
      try {
        cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ");
      } catch {
        continue;
      }
      if (!cmd.includes(TMP)) continue;
      const info = readStat(pid);
      if (!info || !info.starttime) continue;
      const again = readStat(pid);
      if (!again || again.starttime !== info.starttime) continue;
      try {
        process.kill(pid, signal);
      } catch {
        // ignore
      }
      if (info.pgrp === pid) {
        try {
          process.kill(-pid, signal);
        } catch {
          // ignore
        }
      }
    }
    await sleep(120);
  }
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    let alive = false;
    for (const entry of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (pid === process.pid) continue;
      try {
        if (fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(TMP)) {
          alive = true;
          break;
        }
      } catch {
        // ignore
      }
    }
    if (!alive) break;
    await sleep(50);
  }
}
await reapTmp();
try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* ignore */
}
console.log(failures === 0 ? "HOTUPDATE-E2E: OK" : `HOTUPDATE-E2E: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
