#!/usr/bin/env node
// HU-R 回归：原授权更新单在忙态解除后安全续办（同 ID、只装一次、已装不重装、
// 切换后只清退可证明归属且已排空的旧色；撤销/禁用/矛盾/未知/持锁不执行）。
// 纯合成数据/临时 HOME/短 TMPDIR/随机回环端口/假 hub、假安装器、假 systemd；不碰真实服务/凭据/会话。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import { spawn } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const FIXTURE = path.join(ROOT, "test", "fixtures", "fake-colour-hub.mjs");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "hu-r-recovery-"));
const PLUGINS_ROOT = process.env.PI_HUB_PLUGINS_ROOT || path.resolve(ROOT, "..", "..", "..", "pi-plugins", "self");
process.env.PI_HUB_PLUGINS_ROOT = PLUGINS_ROOT;

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const exists = (p) => fs.existsSync(p);

const { AdminControl } = await import("../src/admin.mjs");
const { runHotUpdate, readHotUpdateJournal, journalPath, acquireUpdateLock, releaseUpdateLock } = await import("../src/update-install.mjs");

const tracked = new Set();
function track(child) {
  child.ownStart = procInfo(child.pid)?.starttime;
  tracked.add(child);
  child.once("exit", () => tracked.delete(child));
  return child;
}
function procInfo(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    const f = stat.slice(close + 2).split(" ");
    return { state: f[0], pgrp: Number(f[2]), starttime: f[19] ?? null };
  } catch {
    return null;
  }
}
function procCmd(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ");
  } catch {
    return "";
  }
}
async function reapRoot(root) {
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    for (const entry of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (pid === process.pid) continue;
      if (!procCmd(pid).includes(root + path.sep)) continue;
      const info = procInfo(pid);
      if (!info?.starttime) continue;
      const again = procInfo(pid);
      if (!again || again.starttime !== info.starttime) continue;
      try {
        process.kill(pid, signal);
      } catch {
        // ignore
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
      if (procCmd(pid).includes(root)) {
        alive = true;
        break;
      }
    }
    if (!alive) break;
    await sleep(50);
  }
  for (const child of tracked) {
    try {
      // The tracked front runs from the checkout, not the temporary prefix.
      if (child.ownStart && procInfo(child.pid)?.starttime === child.ownStart &&
          procCmd(child.pid).split(" ")[1] === child.spawnargs[1] && procInfo(child.pid)?.starttime === child.ownStart) {
        child.kill("SIGKILL");
      }
    } catch {
      // ignore
    }
  }
  tracked.clear();
  fs.rmSync(root, { recursive: true, force: true });
}

function makeVersionDir(base, version, webVersion) {
  const dir = path.join(base, `${version}-${webVersion}`);
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), `${JSON.stringify({ name: "pi-hub-server", version }, null, 2)}\n`);
  fs.copyFileSync(FIXTURE, path.join(dir, "bin", "fake-hub.mjs"));
  const webDir = path.join(dir, "packages", "web", "dist");
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, ".build.json"), `${JSON.stringify({ version: webVersion }, null, 2)}\n`);
  return dir;
}
function baseEnv(root, configDir, extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("PI_HUB_")) env[k] = v;
  }
  for (const dir of ["home", "xdg", "sessions", "uploads", "agent", "mailbox", "cwd"]) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
  Object.assign(env, {
    HOME: path.join(root, "home"),
    XDG_CONFIG_HOME: path.join(root, "xdg"),
    XDG_RUNTIME_DIR: path.join(root, "xdg"),
    PI_HUB_CONFIG_DIR: configDir,
    PI_HUB_NO_SYSTEMD: "1",
    PI_HUB_NO_UPDATE_CHECK: "1",
    PI_HUB_ATTACH_RELAY: "0",
    PI_HUB_WEB: "off",
    PI_HUB_PLUGINS_ROOT: PLUGINS_ROOT,
    PI_CODING_AGENT_SESSION_DIR: path.join(root, "sessions"),
    PI_HUB_UPLOAD_DIR: path.join(root, "uploads"),
    PI_HUB_AGENT_DIR: path.join(root, "agent"),
    PI_MAILBOX_DIR: path.join(root, "mailbox"),
    ...extra,
  });
  return env;
}
function freshCase(label) {
  const root = fs.mkdtempSync(path.join(TMP, `${label}-`));
  const configDir = path.join(root, "config");
  fs.mkdirSync(configDir, { recursive: true });
  const versions = path.join(root, "versions");
  const A = makeVersionDir(versions, "1.0.0", "wa-1.0.0");
  const B = makeVersionDir(versions, "1.1.0", "wb-1.1.0");
  const installDir = path.join(root, "prefix", "lib", "node_modules", "pi-hub-server");
  fs.mkdirSync(path.dirname(installDir), { recursive: true });
  fs.cpSync(A, installDir, { recursive: true });
  const token = `tok-${label}-${Date.now()}`;
  fs.writeFileSync(path.join(configDir, "token"), `${token}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(configDir, "settings.json"), `${JSON.stringify({ allowSelfUpdate: true }, null, 2)}\n`, { mode: 0o600 });
  const env = baseEnv(root, configDir);
  const entry = path.join(installDir, "bin", "fake-hub.mjs");
  let installRuns = 0;
  const installFrom = (src) => async () => {
    installRuns += 1;
    fs.rmSync(installDir, { recursive: true, force: true });
    fs.mkdirSync(installDir, { recursive: true });
    fs.cpSync(src, installDir, { recursive: true });
    return { ok: true };
  };
  return { root, configDir, installDir, token, env, entry, A, B, installFrom, get installRuns() { return installRuns; }, resetInstallRuns() { installRuns = 0; } };
}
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
function httpRequest(port, method, pathname, { token = null } = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: pathname, agent: false, headers: token ? { authorization: `Bearer ${token}` } : {} }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (d) => (text += d));
      res.on("end", () => {
        let body = null;
        try { body = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, body });
      });
    });
    req.on("error", (err) => resolve({ status: 0, body: null, text: String(err?.message ?? err) }));
    req.setTimeout(1500, () => req.destroy(new Error("timeout")));
    req.end();
  });
}
async function getHealth(port, token) {
  return httpRequest(port, "GET", "/v1/health", { token });
}
async function waitHealth(port, token, predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  for (;;) {
    last = await getHealth(port, token);
    if (last.status === 200 && predicate(last.body ?? {})) return { ok: true, body: last.body };
    if (Date.now() >= deadline) return { ok: false, body: last?.body ?? null, status: last?.status ?? 0 };
    await sleep(50);
  }
}
function spawnProcess(entry, args, env, logFile) {
  const fd = fs.openSync(logFile, "a", 0o600);
  const child = track(spawn(process.execPath, [entry, ...args], { env, stdio: ["ignore", fd, fd] }));
  fs.closeSync(fd);
  return child;
}
function makeFence(log = []) {
  let released = 0;
  const hook = async (info) => {
    log.push(`fence:${info?.mode ?? ""}`);
    return {
      ok: true,
      release: async () => {
        released += 1;
        log.push("fence-release");
      },
    };
  };
  return { hook, log, get released() { return released; } };
}
async function setupBlueGreen(c, { liveSessions = 0 } = {}) {
  const bgDir = path.join(c.root, "bg");
  fs.mkdirSync(bgDir, { recursive: true });
  const ports = { front: await freePort(), blue: await freePort(), green: await freePort() };
  while (ports.green === ports.blue) ports.green = await freePort();
  while (ports.front === ports.blue || ports.front === ports.green) ports.front = await freePort();
  const activeFile = path.join(bgDir, "ACTIVE");
  const liveFile = path.join(c.root, "blue-live.txt");
  fs.writeFileSync(liveFile, String(liveSessions));
  fs.writeFileSync(activeFile, "blue\n");
  fs.writeFileSync(path.join(bgDir, "blue.env"), `PI_HUB_PORT=${ports.blue}\n`);
  fs.writeFileSync(path.join(bgDir, "green.env"), `PI_HUB_PORT=${ports.green}\n`);
  Object.assign(c.env, {
    PI_HUB_BG_DIR: bgDir,
    PI_HUB_ACTIVE_FILE: activeFile,
    PI_HUB_FRONT_PORT: String(ports.front),
    PI_HUB_BLUE_PORT: String(ports.blue),
    PI_HUB_GREEN_PORT: String(ports.green),
  });
  const blueEnv = { ...c.env, PI_HUB_PORT: String(ports.blue), PI_HUB_HOST: "127.0.0.1", FAKE_HUB_LIVE_FILE: liveFile };
  const oldHub = spawnProcess(c.entry, ["serve", "--port", String(ports.blue), "--host", "127.0.0.1"], blueEnv, path.join(c.root, "blue.out.log"));
  const blueHealth = await waitHealth(ports.blue, c.token, (b) => b.version === "1.0.0");
  if (!blueHealth.ok) throw new Error(`blue 起不来: ${JSON.stringify(blueHealth)}`);
  fs.writeFileSync(path.join(bgDir, "blue.pid"), `${JSON.stringify({ pid: oldHub.pid, port: ports.blue, colour: "blue", starttime: procInfo(oldHub.pid)?.starttime ?? null })}\n`, { mode: 0o600 });
  const frontEntry = path.join(ROOT, "src", "hub-front.mjs");
  const frontEnv = { ...c.env, PI_HUB_FRONT_PORT: String(ports.front), PI_HUB_BLUE_PORT: String(ports.blue), PI_HUB_GREEN_PORT: String(ports.green), PI_HUB_ACTIVE_FILE: activeFile, PI_HUB_FRONT_HOST: "127.0.0.1" };
  const front = spawnProcess(frontEntry, [], frontEnv, path.join(c.root, "front.out.log"));
  const frontHealth = await waitHealth(ports.front, c.token, (b) => b.version === "1.0.0");
  if (!frontHealth.ok) throw new Error(`front 起不来: ${JSON.stringify(frontHealth)}`);
  c.bgDir = bgDir;
  c.activeFile = activeFile;
  c.liveFile = liveFile;
  c.ports = ports;
  c.oldHub = oldHub;
  c.front = front;
  return c;
}
const wait = async (ctl) => {
  for (let i = 0; i < 400 && ctl.updateInProgress; i += 1) await sleep(5);
  if (ctl.updateInProgress) throw new Error("unexpectedly long execution");
};
const waitTerminal = async (ctl, id, principal = "primary", timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const s = ctl.updateState(id, { principalKey: principal });
    if (s.terminal === true) return s;
    if (Date.now() >= deadline) return s;
    await sleep(30);
  }
};
const providerFor = (version) => async () => ({ version, source: "npm-registry", checkedAt: new Date().toISOString(), errorCode: null });
function adminFor(c, opts = {}) {
  return new AdminControl({
    configDir: c.configDir,
    env: c.env,
    registry: { list: () => [] },
    version: "0.93.22",
    entry: c.entry,
    installableProvider: providerFor("1.1.0"),
    hotUpdateHooks: { runInstall: c.installFrom(c.B), countConnections: () => 0 },
    acquireWriteFence: makeFence().hook,
    resumeRecheckIntervalMs: 20,
    ...opts,
  });
}

// ---------- 1) 安装前 busy → 清忙换控制器 → 同 ID 只安装一次并完成 ─----------
try {
  const c = freshCase("preinstall");
  try {
    const port = await freePort();
    Object.assign(c.env, { PI_HUB_PORT: String(port), PI_HUB_HOST: "127.0.0.1" });
    const oldHub = spawnProcess(c.entry, ["serve", "--port", String(port), "--host", "127.0.0.1"], { ...c.env, PI_HUB_PORT: String(port), PI_HUB_HOST: "127.0.0.1" }, path.join(c.root, "old.out.log"));
    c.oldHub = oldHub;
    const h0 = await waitHealth(port, c.token, (b) => b.version === "1.0.0");
    if (!h0.ok) throw new Error(`old hub 起不来: ${JSON.stringify(h0)}`);
    let busy = true;
    let canSwitchChecks = 0;
    const canSwitch = async () => {
      canSwitchChecks += 1;
      return busy ? { ok: false, reasonCode: "busy" } : { ok: true, generation: "g1" };
    };
    const req = { confirm: "update", restart: true, targetVersion: "1.1.0", clientRequestId: "pre-1", initiatorKey: "primary" };
    const first = adminFor(c, { canSwitch });
    const acc = await first.scheduleUpdate(req);
    await wait(first);
    const mid = first.updateState(acc.updateId, { principalKey: "primary" });
    check("1a 安装前忙：原单 accepted/busy、安装 0 次、旧服务仍在 A", mid.phase === "accepted" && mid.terminal === false && mid.errorCode === "busy" && c.installRuns === 0 && fs.existsSync(`/proc/${oldHub.pid}`), JSON.stringify({ mid, installs: c.installRuns }));
    // GET/status/同键重放不得触发安装（等待再检查有界但忙仍保持）
    const beforeChecks = canSwitchChecks;
    const beforeRuns = c.installRuns;
    first.cancelUpdateResume({ final: true });
    await first.status({ principalKey: "primary" });
    first.updateState(acc.updateId, { principalKey: "primary" });
    await first.scheduleUpdate(req);
    await sleep(80);
    check("1b 查单/status/同键重放不触发安装", c.installRuns === beforeRuns && canSwitchChecks === beforeChecks, JSON.stringify({ canSwitchChecks: canSwitchChecks - beforeChecks, installs: c.installRuns - beforeRuns }));
    busy = false;
    const next = adminFor(c, { canSwitch });
    const started = next.resumePendingUpdate({ immediate: true });
    const done = await waitTerminal(next, acc.updateId);
    const j = readHotUpdateJournal(c.configDir, acc.updateId);
    const hB = await waitHealth(port, c.token, (b) => b.version === "1.1.0");
    check("1c 清忙换控制器：显式生命周期续办原单同一 ID、只安装一次并终态成功", started === true && done.id === acc.updateId && done.phase === "succeeded" && done.terminal === true && c.installRuns === 1 && j?.phase === "succeeded" && j?.terminal === true && hB.ok && !fs.existsSync(`/proc/${oldHub.pid}`), JSON.stringify({ started, done, installs: c.installRuns, j: j?.phase }));
    next.cancelUpdateResume({ final: true });
  } finally {
    await reapRoot(c.root);
  }
} catch (err) {
  check("1 安装前续办未捕获异常", false, String(err?.stack ?? err));
}

// ---------- 2) 已安装后 busy → 换控制器同 ID 续办不重装 ─----------
try {
  const c = freshCase("installed-busy");
  try {
    await setupBlueGreen(c);
    let checks = 0;
    const canSwitch = async () => {
      checks += 1;
      return checks <= 1 ? { ok: true, generation: "g1" } : { ok: false, reasonCode: "busy" };
    };
    const req = { confirm: "update", restart: true, targetVersion: "1.1.0", clientRequestId: "inst-1", initiatorKey: "primary" };
    const first = adminFor(c, { canSwitch });
    const acc = await first.scheduleUpdate(req);
    await wait(first);
    const mid = first.updateState(acc.updateId, { principalKey: "primary" });
    const backupExistsMid = exists(path.join(c.configDir, "hotupdate", "backup", "package.json"));
    check("2a 已装未切 busy：原单 installed/busy、安装 1 次、保留旧备份", mid.phase === "installed" && mid.terminal === false && mid.errorCode === "busy" && c.installRuns === 1 && backupExistsMid && fs.readFileSync(c.activeFile, "utf8").trim() === "blue", JSON.stringify({ mid, installs: c.installRuns, backupExistsMid }));
    first.cancelUpdateResume({ final: true });
    const pkg = path.join(c.installDir, "package.json");
    const original = fs.readFileSync(pkg);
    fs.writeFileSync(pkg, JSON.stringify({ version: "1.0.1" }));
    let reinstalls = 0;
    const drift = await runHotUpdate({ updateId: acc.updateId, targetVersion: req.targetVersion, resume: true,
      configDir: c.configDir, env: c.env, entry: c.entry, canSwitch: async () => ({ ok: true }) },
      { runInstall: async () => { reinstalls++; return { ok: false }; } });
    check("2a-1 已装后磁盘版本发生变化：不得重装或覆盖原备份", reinstalls === 0 && !drift.terminal && drift.phase === "installed" &&
      exists(path.join(c.configDir, "hotupdate", "backup", "package.json")));
    fs.writeFileSync(pkg, original);
    const next = adminFor(c, { canSwitch: async () => ({ ok: true, generation: "g2" }) });
    next.resumePendingUpdate({ immediate: true });
    const done = await waitTerminal(next, acc.updateId);
    const j = readHotUpdateJournal(c.configDir, acc.updateId);
    const front = await waitHealth(c.ports.front, c.token, (b) => b.version === "1.1.0");
    check("2b 同 ID 续办不重复安装，切换成功并清退旧色/备份", done.phase === "succeeded" && done.terminal === true && c.installRuns === 1 && j?.phase === "succeeded" && front.ok && fs.readFileSync(c.activeFile, "utf8").trim() === "green" && !exists(`/proc/${c.oldHub.pid}`) && !exists(path.join(c.configDir, "hotupdate", "backup", "package.json")), JSON.stringify({ done, installs: c.installRuns, active: fs.readFileSync(c.activeFile, "utf8").trim(), oldAlive: exists(`/proc/${c.oldHub.pid}`) }));
    next.cancelUpdateResume({ final: true });
  } finally {
    await reapRoot(c.root);
  }
} catch (err) {
  check("2 已装续办未捕获异常", false, String(err?.stack ?? err));
}

// ---------- 3) 切换后排空延后 → 只清退可证明归属且已排空的旧色；未知不停止 ─----------
try {
  const c = freshCase("switching-drain");
  try {
    await setupBlueGreen(c, { liveSessions: 1 });
    let installRuns = 0;
    const hooks = {
      runInstall: async () => {
        installRuns += 1;
        return c.installFrom(c.B)();
      },
      countConnections: () => 0,
    };
    const baseOpts = {
      updateId: "u-switch-drain",
      targetVersion: "1.1.0",
      configDir: c.configDir,
      entry: c.entry,
      env: c.env,
      canSwitch: async () => ({ ok: true, generation: "g1" }),
      acquireWriteFence: makeFence().hook,
      healthTimeoutMs: 4000,
      pollMs: 50,
      drainTimeoutMs: 250,
    };
    const first = await runHotUpdate(baseOpts, hooks);
    const j1 = readHotUpdateJournal(c.configDir, "u-switch-drain");
    const backupMid = exists(path.join(c.configDir, "hotupdate", "backup", "package.json"));
    check("3a 切换后旧色仍有活会话：非终态 switching/busy、备份/旧色保留", first.phase === "switching" && first.terminal === false && first.errorCode === "busy" && first.drain?.deferred === true && installRuns === 1 && backupMid && fs.existsSync(`/proc/${c.oldHub.pid}`) && fs.readFileSync(c.activeFile, "utf8").trim() === "green", JSON.stringify({ first, backupMid }));
    check("3b journal 内部记录原旧色/上一运行版本供归属核对", j1?.internal?.oldColour === "blue" && j1?.internal?.newColour === "green" && j1?.internal?.previousVersion === "1.0.0", JSON.stringify(j1?.internal));

    // 切换后的再检查也可能再次遇忙。必须保留 switching 与清退证明，否则下一次可能走回安装路径。
    const resume = { ...baseOpts, resume: true };
    const retryBusy = await runHotUpdate({ ...resume, canSwitch: async () => ({ ok: false, reasonCode: "busy" }) }, hooks);
    check("3b-1 再次判忙不回退到 accepted", retryBusy.phase === "switching" && retryBusy.drain?.deferred === true && !retryBusy.terminal);
    const noFence = await runHotUpdate({ ...resume, acquireWriteFence: async () => ({ ok: false }) }, hooks);
    check("3b-2 未取得栅栏时仍保留原单清退阶段", noFence.phase === "switching" && noFence.drain?.deferred === true && !noFence.terminal);

    // 旧色 pidfile 不明（端口仍被占用）：不得停止未知进程
    const pidFile = path.join(c.bgDir, "blue.pid");
    const savedPid = fs.readFileSync(pidFile, "utf8");
    fs.rmSync(pidFile);
    const unknownRes = await runHotUpdate({ ...baseOpts, resume: true }, { runInstall: async () => { throw new Error("unexpected reinstall"); }, countConnections: () => 0 });
    check("3c 旧色归属未知：只延后、不停止旧色、不删备份、不重装", !unknownRes.ok && !unknownRes.terminal && unknownRes.phase === "switching" && unknownRes.errorCode === "busy" && fs.existsSync(`/proc/${c.oldHub.pid}`) && exists(path.join(c.configDir, "hotupdate", "backup", "package.json")) && installRuns === 1, JSON.stringify({ unknownRes, oldAlive: exists(`/proc/${c.oldHub.pid}`) }));
    fs.writeFileSync(pidFile, savedPid, { mode: 0o600 });

    // 旧色仍有活会话：已证明归属但未排空，仍不得停止
    const busyRes = await runHotUpdate({ ...baseOpts, resume: true }, { runInstall: async () => { throw new Error("unexpected reinstall"); }, countConnections: () => 0 });
    check("3d 旧色未排空：只延后、保留旧色/备份", !busyRes.ok && !busyRes.terminal && busyRes.phase === "switching" && busyRes.errorCode === "busy" && busyRes.drain?.deferred === true && fs.existsSync(`/proc/${c.oldHub.pid}`) && exists(path.join(c.configDir, "hotupdate", "backup", "package.json")), JSON.stringify(busyRes));

    // 清空活会话：同一 ID 续办只清退原旧色并收单
    fs.writeFileSync(c.liveFile, "0");
    const done = await runHotUpdate({ ...baseOpts, resume: true }, { runInstall: async () => { throw new Error("unexpected reinstall"); }, countConnections: () => 0 });
    const jDone = readHotUpdateJournal(c.configDir, "u-switch-drain");
    const front = await waitHealth(c.ports.front, c.token, (b) => b.version === "1.1.0");
    check("3e 排空后同 ID 只清退可证明旧色：成功收单、不重装、清备份", done.ok === true && done.phase === "succeeded" && done.terminal === true && done.drain?.drained === true && done.drain?.deferred === false && installRuns === 1 && jDone?.phase === "succeeded" && front.ok && !exists(`/proc/${c.oldHub.pid}`) && !exists(path.join(c.configDir, "hotupdate", "backup", "package.json")), JSON.stringify({ done, installs: installRuns, oldAlive: exists(`/proc/${c.oldHub.pid}`) }));
  } finally {
    await reapRoot(c.root);
  }
} catch (err) {
  check("3 切换后续办未捕获异常", false, String(err?.stack ?? err));
}

// ---------- 4) 撤权/禁用/矛盾/旧 running/锁被占：不执行或等待锁 ─----------
async function seedAcceptedBusy(c, { initiatorKey = "primary", target = "1.1.0", journalPatch = {}, recordPatch = {} } = {}) {
  const req = { confirm: "update", restart: true, targetVersion: target, clientRequestId: `seed-${Math.random().toString(16).slice(2)}`, initiatorKey };
  let runnerCalls = 0;
  const seed = adminFor(c, {
    runHotUpdateImpl: async (opts) => {
      runnerCalls += 1;
      const j = {
        updateId: opts.updateId,
        phase: "accepted",
        terminal: false,
        errorCode: "busy",
        versions: { target: opts.targetVersion, installed: "1.0.0", running: "1.0.0", webAssetsVersion: "wa-1.0.0" },
        rollback: { attempted: false, restoredVersion: null, reasonCode: null },
        at: new Date().toISOString(),
        ...journalPatch,
      };
      fs.mkdirSync(path.dirname(journalPath(c.configDir, opts.updateId)), { recursive: true });
      fs.writeFileSync(journalPath(c.configDir, opts.updateId), `${JSON.stringify(j, null, 2)}\n`, { mode: 0o600 });
      return { ok: false, updateId: opts.updateId, ...j };
    },
  });
  const acc = await seed.scheduleUpdate(req);
  await wait(seed);
  seed.cancelUpdateResume({ final: true });
  if (Object.keys(recordPatch).length) {
    const tf = path.join(c.configDir, "hotupdate", `task-${acc.updateId}.json`);
    const rec = JSON.parse(fs.readFileSync(tf, "utf8"));
    const patched = { ...rec, ...recordPatch };
    fs.writeFileSync(tf, `${JSON.stringify(patched, null, 2)}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(c.configDir, "update.json"), `${JSON.stringify(patched, null, 2)}\n`, { mode: 0o600 });
  }
  return { id: acc.updateId, runnerCalls, seed };
}
async function expectNoResume(c, id, label, runnerSetup = {}) {
  let calls = 0;
  const ctl = adminFor(c, {
    runHotUpdateImpl: async (opts) => {
      calls += 1;
      return { ok: true, updateId: opts.updateId, phase: "succeeded", terminal: true, errorCode: null, versions: { target: "1.1.0", installed: "1.1.0", running: "1.1.0", webAssetsVersion: "wb-1.1.0" }, rollback: { attempted: false, restoredVersion: null, reasonCode: null }, drain: { drained: true, deferred: false } };
    },
    ...runnerSetup,
  });
  const started = ctl.resumePendingUpdate({ immediate: true });
  await sleep(90);
  ctl.cancelUpdateResume({ final: true });
  check(label, calls === 0, JSON.stringify({ started, calls, id }));
  return { started, calls };
}
try {
  {
    const c = freshCase("neg-revoked");
    try {
      fs.writeFileSync(path.join(c.configDir, "devices.json"), `${JSON.stringify({ version: 1, devices: [{ id: "dev-1", name: "phone", revoked: true, revokedAt: new Date().toISOString() }] }, null, 2)}\n`, { mode: 0o600 });
      const { id } = await seedAcceptedBusy(c, { initiatorKey: "device:dev-1" });
      const r = await expectNoResume(c, id, "4a 已撤销设备发起者：不续办、不执行", { env: c.env });
      check("4a-start 无候选不启动续办", r.started === false);
    } finally {
      await reapRoot(c.root);
    }
  }
  {
    const c = freshCase("neg-disabled");
    try {
      const { id } = await seedAcceptedBusy(c, { initiatorKey: "primary" });
      fs.writeFileSync(path.join(c.configDir, "settings.json"), `${JSON.stringify({ allowSelfUpdate: false }, null, 2)}\n`, { mode: 0o600 });
      const r = await expectNoResume(c, id, "4b 主机已禁用自更新：不续办", { env: c.env });
      check("4b-start 禁用时无候选", r.started === false);
    } finally {
      await reapRoot(c.root);
    }
  }
  {
    const c = freshCase("neg-contradiction");
    try {
      const { id } = await seedAcceptedBusy(c, { initiatorKey: "primary", journalPatch: { versions: { target: "9.9.9", installed: "1.0.0", running: "1.0.0", webAssetsVersion: "wa-1.0.0" } } });
      const r = await expectNoResume(c, id, "4c journal 目标与记录矛盾：不执行", { env: c.env });
      check("4c-start 矛盾时不启动", r.started === false);
    } finally {
      await reapRoot(c.root);
    }
  }
  {
    const c = freshCase("neg-legacy");
    try {
      fs.writeFileSync(path.join(c.configDir, "update.json"), `${JSON.stringify({ id: "legacy-run", state: "running", at: new Date().toISOString(), restart: true })}\n`, { mode: 0o600 });
      let calls = 0;
      const ctl = adminFor(c, { runHotUpdateImpl: async () => { calls += 1; return {}; } });
      const started = ctl.resumePendingUpdate({ immediate: true });
      await sleep(60);
      ctl.cancelUpdateResume({ final: true });
      check("4d 旧版 running/无 phase：不续办不执行", started === false && calls === 0, JSON.stringify({ started, calls }));
      // 旧版 running 仍拦新单（409）
      let code = 0;
      try {
        await ctl.scheduleUpdate({ confirm: "update", restart: true, targetVersion: "1.1.0", clientRequestId: "legacy-new", initiatorKey: "primary" });
      } catch (e) {
        code = e?.status ?? 0;
      }
      check("4d-new 旧 running 仍拦新单", code === 409, String(code));
    } finally {
      await reapRoot(c.root);
    }
  }
  {
    const c = freshCase("neg-lock");
    try {
      const { id } = await seedAcceptedBusy(c, { initiatorKey: "primary" });
      const held = acquireUpdateLock(c.configDir, { owner: "cli", updateId: "other", env: c.env });
      let calls = 0;
      const ctl = adminFor(c, {
        resumeRecheckIntervalMs: 20,
        runHotUpdateImpl: async (opts) => {
          calls += 1;
          const j = { updateId: opts.updateId, phase: "succeeded", terminal: true, errorCode: null, versions: { target: "1.1.0", installed: "1.1.0", running: "1.1.0", webAssetsVersion: "wb-1.1.0" }, rollback: { attempted: false, restoredVersion: null, reasonCode: null }, drain: { drained: true, deferred: false }, at: new Date().toISOString() };
          fs.mkdirSync(path.dirname(journalPath(c.configDir, opts.updateId)), { recursive: true });
          fs.writeFileSync(journalPath(c.configDir, opts.updateId), `${JSON.stringify(j, null, 2)}\n`, { mode: 0o600 });
          return { ok: true, updateId: opts.updateId, ...j };
        },
      });
      ctl.resumePendingUpdate({ immediate: true });
      await sleep(90);
      check("4e 共享更新锁被 CLI/其他实例持有时不抢不执行", calls === 0 && readHotUpdateJournal(c.configDir, id)?.phase === "accepted", JSON.stringify({ calls }));
      releaseUpdateLock(held.handle);
      const done = await waitTerminal(ctl, id, "primary", 3000);
      check("4e-unlock 锁释放后同 ID 续办一次", calls === 1 && done.id === id && done.phase === "succeeded" && done.terminal === true, JSON.stringify({ calls, done }));
      ctl.cancelUpdateResume({ final: true });
    } finally {
      await reapRoot(c.root);
    }
  }
  {
    const c = freshCase("neg-cancel");
    try {
      let calls = 0;
      const ctl = adminFor(c, {
        resumeRecheckIntervalMs: 15,
        resumeRecheckMaxAttempts: 50,
        canSwitch: async () => ({ ok: false, reasonCode: "busy" }),
        runHotUpdateImpl: async (opts) => {
          calls += 1;
          const j = { updateId: opts.updateId, phase: "accepted", terminal: false, errorCode: "busy", versions: { target: opts.targetVersion, installed: "1.0.0", running: "1.0.0", webAssetsVersion: "wa-1.0.0" }, rollback: { attempted: false, restoredVersion: null, reasonCode: null }, at: new Date().toISOString() };
          fs.mkdirSync(path.dirname(journalPath(c.configDir, opts.updateId)), { recursive: true });
          fs.writeFileSync(journalPath(c.configDir, opts.updateId), `${JSON.stringify(j, null, 2)}\n`, { mode: 0o600 });
          return { ok: false, updateId: opts.updateId, ...j };
        },
      });
      const acc = await ctl.scheduleUpdate({ confirm: "update", restart: true, targetVersion: "1.1.0", clientRequestId: "cancel-1", initiatorKey: "primary" });
      await wait(ctl);
      await sleep(60);
      const grown = calls;
      ctl.cancelUpdateResume({ final: true });
      await sleep(120);
      check("4f 可取消：取消后不再安排再检查", grown >= 1 && calls === grown, JSON.stringify({ grown, calls }));
      check("4f-keeps-id 取消不清原单", ctl.updateState(acc.updateId, { principalKey: "primary" }).id === acc.updateId);
    } finally {
      await reapRoot(c.root);
    }
  }
} catch (err) {
  check("4 负控未捕获异常", false, String(err?.stack ?? err));
}

// ---------- 5) 进程交接：新 OS 进程从共享记录/journal/锁接续同一原单 ----------
try {
  const c = freshCase("cross-process");
  try {
    const { id } = await seedAcceptedBusy(c, { initiatorKey: "primary" });
    const counter = path.join(c.root, "resume-calls.txt");
    const adminUrl = new URL("../src/admin.mjs", import.meta.url).href;
    const journalUrl = new URL("../src/hotupdate.mjs", import.meta.url).href;
    const childScript = `
      import fs from "node:fs";
      import path from "node:path";
      const { AdminControl } = await import(process.env.ADMIN_URL);
      const { journalPath } = await import(process.env.JOURNAL_URL);
      let calls = 0;
      const target = process.env.RESUME_TARGET;
      const ctl = new AdminControl({
        configDir: process.env.PI_HUB_CONFIG_DIR,
        env: process.env,
        registry: { list: () => [] },
        version: "1.0.0",
        entry: process.env.RESUME_ENTRY,
        installableProvider: async () => ({ version: target, source: "npm-registry", checkedAt: new Date().toISOString(), errorCode: null }),
        resumeRecheckIntervalMs: 20,
        runHotUpdateImpl: async (opts) => {
          calls += 1;
          fs.appendFileSync(process.env.RESUME_COUNTER, opts.updateId + "\\n");
          const j = { updateId: opts.updateId, phase: "succeeded", terminal: true, errorCode: null, versions: { target, installed: target, running: target, webAssetsVersion: "wb-1.1.0" }, rollback: { attempted: false, restoredVersion: null, reasonCode: null }, drain: { drained: true, deferred: false }, at: new Date().toISOString() };
          fs.mkdirSync(path.dirname(journalPath(process.env.PI_HUB_CONFIG_DIR, opts.updateId)), { recursive: true });
          fs.writeFileSync(journalPath(process.env.PI_HUB_CONFIG_DIR, opts.updateId), JSON.stringify(j));
          return { ok: true, updateId: opts.updateId, ...j };
        },
      });
      const started = ctl.resumePendingUpdate({ immediate: true });
      for (let i = 0; i < 200; i += 1) {
        try { if (ctl.updateState(process.env.RESUME_ID, { principalKey: "primary" }).terminal) break; } catch {}
        await new Promise((r) => setTimeout(r, 20));
      }
      const done = ctl.updateState(process.env.RESUME_ID, { principalKey: "primary" });
      ctl.cancelUpdateResume({ final: true });
      console.log(JSON.stringify({ started, calls, id: done.id, phase: done.phase, terminal: done.terminal }));
    `;
    const { execFileSync } = await import("node:child_process");
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", childScript], {
      env: { ...c.env, ADMIN_URL: adminUrl, JOURNAL_URL: journalUrl, RESUME_TARGET: "1.1.0", RESUME_ENTRY: c.entry, RESUME_COUNTER: counter, RESUME_ID: id },
      timeout: 8000,
      encoding: "utf8",
    });
    const result = JSON.parse(out.trim().split("\n").pop());
    const calls = exists(counter) ? fs.readFileSync(counter, "utf8").trim().split("\n").filter(Boolean) : [];
    const record = JSON.parse(fs.readFileSync(path.join(c.configDir, "update.json"), "utf8"));
    check("5 跨进程交接：新 OS 进程只续办原 ID 一次并共享落盘终态", result.started === true && result.calls === 1 && result.id === id && result.phase === "succeeded" && result.terminal === true && calls.length === 1 && calls[0] === id && record.id === id && record.phase === "succeeded" && record.terminal === true, JSON.stringify({ result, calls, record: { id: record.id, phase: record.phase, terminal: record.terminal } }));
  } finally {
    await reapRoot(c.root);
  }
} catch (err) {
  check("5 跨进程交接未捕获异常", false, String(err?.stack ?? err));
}

async function cleanupTmp() {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}
await cleanupTmp();
console.log(`hotupdate-recovery failures=${failures}`);
process.exitCode = failures ? 1 : 0;
