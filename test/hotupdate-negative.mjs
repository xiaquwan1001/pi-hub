#!/usr/bin/env node
// HU-2R 专项负控：锁/重试互斥、显式禁用、安装失败/版本不符/异常/回退失败、Web 构建缺证、
// 忙态与 journal 一致、候选隔离、排空未知、write fence 延后与回退、切换竞态、shell 假 runner。
// 纯合成数据/临时 HOME/短 TMPDIR/回环随机端口/假 hub/假 systemctl；不碰真实服务/凭据/会话/registry。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const FIXTURE = path.join(ROOT, "test", "fixtures", "fake-colour-hub.mjs");
const PLUGINS_ROOT = process.env.PI_HUB_PLUGINS_ROOT || path.resolve(ROOT, "..", "..", "..", "pi-plugins", "self");
process.env.PI_HUB_PLUGINS_ROOT = PLUGINS_ROOT;

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "hu2-neg-"));
let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const exists = (p) => fs.existsSync(p);

const { runHotUpdate, acquireUpdateLock, releaseUpdateLock, readHotUpdateJournal, acquireSwitchLock, pinnedUpdateCommand } = await import("../src/update-install.mjs");
const { liveProbeAllowsSwitch } = await import("../src/cli/update.mjs");

// ---------- 清理：只按本次临时根路径核对 /proc cmdline + 进程组，避免宽杀 ----------
const tracked = new Set();
function track(child) {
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
      const cmd = procCmd(pid);
      if (!cmd.includes(root)) continue;
      const info = procInfo(pid);
      if (!info || !info.starttime) continue;
      const again = procInfo(pid);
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
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
  tracked.clear();
  fs.rmSync(root, { recursive: true, force: true });
}

// ---------- 合成版本目录 / 环境 ----------
function makeVersionDir(base, version, webVersion, { withWeb = true } = {}) {
  const dir = path.join(base, `${version}-${webVersion ?? "noweb"}`);
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), `${JSON.stringify({ name: "pi-hub-server", version }, null, 2)}\n`);
  fs.copyFileSync(FIXTURE, path.join(dir, "bin", "fake-hub.mjs"));
  if (withWeb) {
    const webDir = path.join(dir, "packages", "web", "dist");
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(path.join(webDir, ".build.json"), `${JSON.stringify({ version: webVersion }, null, 2)}\n`);
  }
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
function freshCase(label, { withWebB = true } = {}) {
  const root = fs.mkdtempSync(path.join(TMP, `${label}-`));
  const configDir = path.join(root, "config");
  fs.mkdirSync(configDir, { recursive: true });
  const versions = path.join(root, "versions");
  const A = makeVersionDir(versions, "1.0.0", "wa-1.0.0");
  const B = makeVersionDir(versions, "1.1.0", withWebB ? "wb-1.1.0" : null, { withWeb: withWebB });
  const installDir = path.join(root, "prefix", "lib", "node_modules", "pi-hub-server");
  fs.mkdirSync(path.dirname(installDir), { recursive: true });
  fs.cpSync(A, installDir, { recursive: true });
  const token = `tok-${label}-${Date.now()}`;
  fs.writeFileSync(path.join(configDir, "token"), `${token}\n`, { mode: 0o600 });
  const env = baseEnv(root, configDir);
  const entry = path.join(installDir, "bin", "fake-hub.mjs");
  const installFrom = (src) => async () => {
    fs.rmSync(installDir, { recursive: true, force: true });
    fs.mkdirSync(installDir, { recursive: true });
    fs.cpSync(src, installDir, { recursive: true });
    return { ok: true };
  };
  return { root, configDir, installDir, token, env, entry, A, B, installFrom };
}
function journalEqReturn(j, r, extra = []) {
  if (!j || !r) return false;
  const keys = ["phase", "terminal", "errorCode", "mode", "restartId", ...extra];
  for (const k of keys) {
    if (k === "mode" && r[k] == null) continue;
    if (k === "restartId" && r[k] == null) continue;
    if (JSON.stringify(j[k]) !== JSON.stringify(r[k])) return false;
  }
  if (j.versions && r.versions && JSON.stringify(j.versions) !== JSON.stringify(r.versions)) return false;
  if (j.rollback && r.rollback && JSON.stringify(j.rollback) !== JSON.stringify(r.rollback)) return false;
  if (j.drain && r.drain && JSON.stringify(j.drain) !== JSON.stringify(r.drain)) return false;
  return true;
}
function httpRequest(port, method, pathname, { token = null } = {}) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: pathname, agent: false, headers: token ? { authorization: `Bearer ${token}` } : {} },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (d) => (text += d));
        res.on("end", () => {
          let body = null;
          try {
            body = JSON.parse(text);
          } catch {
            // ignore
          }
          resolve({ status: res.statusCode, body, text });
        });
      },
    );
    req.on("error", (err) => resolve({ status: 0, body: null, text: String(err?.message ?? err) }));
    req.setTimeout(2500, () => req.destroy(new Error("timeout")));
    req.end();
  });
}
async function getHealth(port, token) {
  const res = await httpRequest(port, "GET", "/v1/health", { token });
  if (res.status !== 200 || !res.body?.ok) return { ok: false, status: res.status, body: res.body };
  return { ok: true, status: 200, body: res.body };
}
async function waitHealth(port, token, predicate = () => true, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  for (;;) {
    last = await getHealth(port, token);
    if (last.ok && predicate(last.body)) return last;
    if (Date.now() >= deadline) return last;
    await sleep(60);
  }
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
function spawnProcess(entry, args, env, logFile) {
  const fd = fs.openSync(logFile, "a", 0o600);
  const child = track(spawn(process.execPath, [entry, ...args], { env, stdio: ["ignore", fd, fd] }));
  fs.closeSync(fd);
  return child;
}
function makeFence(log = []) {
  let released = 0;
  const hook = async (info) => {
    log.push(`fence-acquire:${info?.mode ?? ""}`);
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

async function setupBlueGreen(c, { oldEnv = {}, liveSessions = 0 } = {}) {
  const bgDir = path.join(c.root, "bg");
  fs.mkdirSync(bgDir, { recursive: true });
  const ports = { front: await freePort(), blue: await freePort(), green: await freePort() };
  while (new Set([ports.front, ports.blue, ports.green]).size < 3) ports.front = await freePort();
  const activeFile = path.join(bgDir, "ACTIVE");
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
  const oldHub = spawnProcess(c.entry, ["serve", "--port", String(ports.blue), "--host", "127.0.0.1"], { ...c.env, PI_HUB_PORT: String(ports.blue), PI_HUB_HOST: "127.0.0.1", FAKE_HUB_LIVE_SESSIONS: String(liveSessions), ...oldEnv }, path.join(c.root, "blue.out.log"));
  const blueHealth = await waitHealth(ports.blue, c.token, (b) => b.version === "1.0.0");
  if (!blueHealth.ok) throw new Error(`blue 起不来: ${JSON.stringify(blueHealth)}`);
  fs.writeFileSync(path.join(bgDir, "blue.pid"), `${JSON.stringify({ pid: oldHub.pid, port: ports.blue, colour: "blue", starttime: procInfo(oldHub.pid)?.starttime ?? null })}\n`, { mode: 0o600 });
  const frontEntry = path.join(ROOT, "src", "hub-front.mjs");
  const frontEnv = { ...c.env, PI_HUB_FRONT_PORT: String(ports.front), PI_HUB_BLUE_PORT: String(ports.blue), PI_HUB_GREEN_PORT: String(ports.green), PI_HUB_ACTIVE_FILE: activeFile, PI_HUB_FRONT_HOST: "127.0.0.1" };
  const frontLog = path.join(c.root, "front.out.log");
  const fd = fs.openSync(frontLog, "a", 0o600);
  const front = track(spawn(process.execPath, [frontEntry], { env: frontEnv, stdio: ["ignore", fd, fd] }));
  fs.closeSync(fd);
  const frontHealth = await waitHealth(ports.front, c.token, (b) => b.version === "1.0.0");
  if (!frontHealth.ok) throw new Error(`front 起不来: ${JSON.stringify(frontHealth)}`);
  c.bgDir = bgDir;
  c.activeFile = activeFile;
  c.ports = ports;
  c.oldHub = oldHub;
  c.front = front;
  return c;
}
async function cleanupCase(c) {
  await reapRoot(c.root);
}

// ---------- A. 锁语义 ----------
{
  const root = fs.mkdtempSync(path.join(TMP, "locks-"));
  const cfg = path.join(root, "cfg");
  const env = { HOME: root };
  try {
    const a = acquireUpdateLock(cfg, { owner: "old", now: () => Date.now() - 16 * 60000, env });
    const b = acquireUpdateLock(cfg, { owner: "new", env });
    check("锁：活持有者即使记录时间超过16分钟也不被抢", a.ok === true && b.ok === false && b.holder?.owner === "old", JSON.stringify(b));
    check("锁：释放后同进程可再取得", releaseUpdateLock(a.handle) === true && acquireUpdateLock(cfg, { owner: "next", env }).ok === true);

    const cfg2 = path.join(root, "cfg2");
    fs.mkdirSync(cfg2, { recursive: true });
    fs.writeFileSync(path.join(cfg2, "update.lock"), "");
    const emptyTry = acquireUpdateLock(cfg2, { owner: "new", env });
    check("锁：暂时空文件不被抢且原文件保留", emptyTry.ok === false && fs.readFileSync(path.join(cfg2, "update.lock"), "utf8") === "", JSON.stringify(emptyTry));
    fs.writeFileSync(path.join(cfg2, "update.lock"), "garbage-not-json");
    const badTry = acquireUpdateLock(cfg2, { owner: "new", env });
    check("锁：坏 JSON 不当作死锁抢", badTry.ok === false && fs.readFileSync(path.join(cfg2, "update.lock"), "utf8") === "garbage-not-json");

    const cfg3 = path.join(root, "cfg3");
    fs.mkdirSync(cfg3, { recursive: true });
    fs.writeFileSync(path.join(cfg3, "update.lock"), JSON.stringify({ owner: "dead", pid: 999999, token: "x", at: Date.now() }) + "\n");
    const deadTry = acquireUpdateLock(cfg3, { owner: "new", env });
    check("锁：死 pid 旧锁可清理并取得", deadTry.ok === true, JSON.stringify(deadTry));
    if (deadTry.ok) releaseUpdateLock(deadTry.handle);

    const cfg4 = path.join(root, "cfg4");
    fs.mkdirSync(cfg4, { recursive: true });
    const swPaths = { bgDir: path.join(root, "bg4"), switchLockFile: path.join(root, "bg4", ".switch.lock") };
    fs.mkdirSync(swPaths.bgDir, { recursive: true });
    fs.writeFileSync(swPaths.switchLockFile, `${process.pid}\n`);
    const swLive = await acquireSwitchLock(swPaths);
    check("切换锁：活 pid 不被抢", swLive.ok === false && swLive.holderPid === process.pid, JSON.stringify(swLive));
    // 空文件 + flock 持有 ⇒ 不能当空闲
    fs.writeFileSync(swPaths.switchLockFile, "");
    const holder = track(spawn("flock", ["-n", swPaths.switchLockFile, "-c", `sleep 1.2`], { stdio: "ignore" }));
    await sleep(150);
    const swFlock = await acquireSwitchLock(swPaths);
    check("切换锁：空文件被 flock 持有时仍 busy", swFlock.ok === false, JSON.stringify(swFlock));
    await new Promise((resolve) => {
      holder.once("exit", resolve);
      setTimeout(resolve, 1500);
    });
    try { holder.kill("SIGKILL"); } catch { /* ignore */ }
    fs.rmSync(swPaths.switchLockFile, { force: true });
    fs.writeFileSync(swPaths.switchLockFile, "");
    const swEmpty = await acquireSwitchLock(swPaths);
    check("切换锁：无 flock 的暂时空文件也不被抢", swEmpty.ok === false && fs.readFileSync(swPaths.switchLockFile, "utf8") === "", JSON.stringify(swEmpty));
  } finally {
    await reapRoot(root);
  }
}

// ---------- B. 显式禁用 ----------
try {
  const c = freshCase("disabled");
  let runs = 0;
  const r = await runHotUpdate(
    { updateId: "u-dis", targetVersion: "1.1.0", configDir: c.configDir, entry: c.entry, env: { ...c.env, PI_HUB_ENABLE_FROZEN_HOTUPDATE: "0" }, canSwitch: async () => ({ ok: true }) },
    { runInstall: async () => { runs += 1; return { ok: true }; } },
  );
  const j = readHotUpdateJournal(c.configDir, "u-dis");
  check("显式禁用：零安装、失败终态 disabled、journal 一致", runs === 0 && r.ok === false && r.phase === "failed" && r.errorCode === "disabled" && journalEqReturn(j, r), JSON.stringify({ r, j }));
  const again = acquireUpdateLock(c.configDir, { owner: "retry", env: c.env });
  check("显式禁用：未留锁，随后可取得", again.ok === true, JSON.stringify(again));
  if (again.ok) releaseUpdateLock(again.handle);
} finally {
  // cleanup in finally below with root? use variable pattern
}
// 上面 Base case 清理：统一收集每个 case 的 root 以便清理
// （简化：用独立 try/finally 包每个 case 的 freshCase）

// 由于 B 已创建临时根，这里单独补清理（幂等）
// 重新组织：后续 case 都显式 reapRoot(c.root)

// ---------- C. 安装失败 / 异常 / 版本不符 / 回退失败 / Web 缺证 ----------
for (const mode of ["fail", "throw", "mismatch", "rollback_fail", "web_missing"]) {
  const c = freshCase(`install-${mode}`, { withWebB: mode !== "web_missing" });
  try {
    let runs = 0;
    let r;
    const base = { updateId: `u-${mode}`, targetVersion: "1.1.0", configDir: c.configDir, entry: c.entry, env: c.env, canSwitch: async () => ({ ok: true }) };
    if (mode === "fail") {
      r = await runHotUpdate(base, { runInstall: async () => { runs += 1; return { ok: false }; } });
    } else if (mode === "throw") {
      r = await runHotUpdate(base, { runInstall: async () => { runs += 1; throw new Error("installer exploded"); } });
    } else if (mode === "mismatch") {
      r = await runHotUpdate(base, { runInstall: async () => { runs += 1; return { ok: true }; } });
    } else if (mode === "rollback_fail") {
      r = await runHotUpdate(base, {
        runInstall: async () => {
          runs += 1;
          fs.rmSync(path.join(c.configDir, "hotupdate", "backup"), { recursive: true, force: true });
          return { ok: false };
        },
      });
    } else if (mode === "web_missing") {
      r = await runHotUpdate(base, { runInstall: async () => { runs += 1; return c.installFrom(c.B)(); } });
    }
    const j = readHotUpdateJournal(c.configDir, base.updateId);
    const expectError = {
      fail: "install_failed",
      throw: "install_failed",
      mismatch: "version_mismatch",
      rollback_fail: "rollback_failed",
      web_missing: "version_mismatch",
    }[mode];
    const diskVersion = JSON.parse(fs.readFileSync(path.join(c.installDir, "package.json"), "utf8")).version;
    const diskOk = mode === "rollback_fail" ? diskVersion === "1.0.0" : mode === "web_missing" ? diskVersion === "1.0.0" : mode === "mismatch" ? diskVersion === "1.0.0" : diskVersion === "1.0.0";
    check(`安装负控 ${mode}：不成功 + errorCode=${expectError} + journal/返回一致`, runs === 1 && r.ok === false && r.terminal === true && r.phase === "failed" && r.errorCode === expectError && journalEqReturn(j, r), JSON.stringify({ r, j }));
    if (mode === "rollback_fail") {
      check("回退失败：rollback.attempted=true、restoredVersion=null、reasonCode=rollback_failed（不误报已恢复）", r.rollback?.attempted === true && r.rollback?.restoredVersion === null && r.rollback?.reasonCode === "rollback_failed", JSON.stringify(r.rollback));
    } else if (mode !== "fail" && mode !== "throw") {
      check(`安装负控 ${mode}：磁盘恢复上一可用版本 A`, diskOk && r.rollback?.restoredVersion === "1.0.0", JSON.stringify({ diskVersion, rb: r.rollback }));
    }
    const retry = acquireUpdateLock(c.configDir, { owner: "retry", env: c.env });
    check(`安装负控 ${mode}：失败后同进程可再取得锁`, retry.ok === true, JSON.stringify(retry));
    if (retry.ok) releaseUpdateLock(retry.handle);
  } catch (err) {
    check(`安装负控 ${mode} 未捕获异常`, false, String(err?.stack ?? err));
  } finally {
    await cleanupCase(c);
  }
}

// ---------- D. 并发竞争 + 锁贯穿安装/切换 + heldLock 不放开重抢 ----------
try {
  const c = freshCase("race");
  try {
    let runs = 0;
    let lockBlockedDuringInstall = false;
    let tokenDuringInstall = null;
    const p1 = runHotUpdate(
      { updateId: "race-1", targetVersion: "1.1.0", configDir: c.configDir, entry: c.entry, env: c.env, canSwitch: async () => ({ ok: true }) },
      {
        runInstall: async () => {
          runs += 1;
          const probe = acquireUpdateLock(c.configDir, { owner: "probe", env: c.env });
          lockBlockedDuringInstall = probe.ok === false;
          try {
            tokenDuringInstall = JSON.parse(fs.readFileSync(path.join(c.configDir, "update.lock"), "utf8")).token;
          } catch {
            tokenDuringInstall = null;
          }
          await sleep(250);
          return { ok: false };
        },
      },
    );
    await sleep(30);
    let runs2 = 0;
    const p2 = runHotUpdate(
      { updateId: "race-2", targetVersion: "1.1.0", configDir: c.configDir, entry: c.entry, env: c.env, canSwitch: async () => ({ ok: true }) },
      { runInstall: async () => { runs2 += 1; return { ok: true }; } },
    );
    const [r1, r2] = await Promise.all([p1, p2]);
    const j1 = readHotUpdateJournal(c.configDir, "race-1");
    const j2 = readHotUpdateJournal(c.configDir, "race-2");
    check("并发竞争：只执行一次安装，第二个非终态 busy", runs === 1 && runs2 === 0 && r1.errorCode === "install_failed" && r2.ok === false && r2.errorCode === "busy" && r2.terminal === false, JSON.stringify({ r1, r2, runs, runs2 }));
    check("并发竞争：安装期间锁被持有，busy journal 与返回一致", lockBlockedDuringInstall && Boolean(tokenDuringInstall) && journalEqReturn(j1, r1) && journalEqReturn(j2, r2), JSON.stringify({ lockBlockedDuringInstall, j2 }));
    const retry = acquireUpdateLock(c.configDir, { owner: "retry", env: c.env });
    check("并发竞争：结束后锁可再取得", retry.ok === true, JSON.stringify(retry));
    if (retry.ok) releaseUpdateLock(retry.handle);
  } finally {
    await cleanupCase(c);
  }
} catch (err) {
  check("并发竞争 未捕获异常", false, String(err?.stack ?? err));
}

try {
  const c = freshCase("held-lock");
  try {
    const held = acquireUpdateLock(c.configDir, { owner: "cli", env: c.env });
    let observedToken = null;
    const r = await runHotUpdate(
      { updateId: "held-1", targetVersion: "1.1.0", configDir: c.configDir, entry: c.entry, env: c.env, canSwitch: async () => ({ ok: true }), heldLock: { handle: held.handle } },
      {
        runInstall: async () => {
          try {
            observedToken = JSON.parse(fs.readFileSync(path.join(c.configDir, "update.lock"), "utf8")).token;
          } catch {
            observedToken = null;
          }
          return { ok: false };
        },
      },
    );
    const stillThere = exists(path.join(c.configDir, "update.lock"));
    const lockAfter = JSON.parse(fs.readFileSync(path.join(c.configDir, "update.lock"), "utf8"));
    check("heldLock：调用方持有的锁在安装期保持同一 token，不被释放/重抢", observedToken === held.handle.token && stillThere && lockAfter.token === held.handle.token && r.errorCode === "install_failed", JSON.stringify({ observedToken, r }));
    check("heldLock：调用方负责释放（释放后可再取得）", releaseUpdateLock(held.handle) === true && acquireUpdateLock(c.configDir, { owner: "retry", env: c.env }).ok === true);
  } finally {
    await cleanupCase(c);
  }
} catch (err) {
  check("heldLock 未捕获异常", false, String(err?.stack ?? err));
}

// ---------- E/F/G. bluegreen：缺栅栏延后、忙态一致、候选隔离、成功切换与栅栏顺序/锁贯穿 ----------
try {
  const c = freshCase("bg-nofence");
  let keep = false;
  try {
    await setupBlueGreen(c);
    const r = await runHotUpdate(
      { updateId: "u-nofence", targetVersion: "1.1.0", configDir: c.configDir, entry: c.entry, env: c.env, canSwitch: async () => ({ ok: true }) },
      { runInstall: c.installFrom(c.B) },
    );
    const j = readHotUpdateJournal(c.configDir, "u-nofence");
    const front = await getHealth(c.ports.front, c.token);
    check("缺少写入栅栏：非终态 installed busy 延后（不假报切换成功）", r.ok === false && r.terminal === false && r.phase === "installed" && r.errorCode === "busy" && journalEqReturn(j, r), JSON.stringify({ r, j }));
    check("缺少写入栅栏：旧服务/ACTIVE 未动，新色未起", fs.readFileSync(c.activeFile, "utf8").trim() === "blue" && front.body?.version === "1.0.0" && exists(`/proc/${c.oldHub.pid}`) && !(await getHealth(c.ports.green, c.token)).ok);
    const retry = acquireUpdateLock(c.configDir, { owner: "retry", env: c.env });
    check("缺少写入栅栏：锁已释放", retry.ok === true);
    if (retry.ok) releaseUpdateLock(retry.handle);
  } catch (err) {
    check("bg nofence 未捕获异常", false, String(err?.stack ?? err));
  } finally {
    await cleanupCase(c);
  }
} catch (err) {
  check("bg nofence setup 异常", false, String(err?.stack ?? err));
}

try {
  const c = freshCase("bg-busy");
  try {
    await setupBlueGreen(c);
    let calls = 0;
    const fence = makeFence();
    const r = await runHotUpdate(
      {
        updateId: "u-busy",
        targetVersion: "1.1.0",
        configDir: c.configDir,
        entry: c.entry,
        env: c.env,
        canSwitch: async () => {
          calls += 1;
          return calls === 1 ? { ok: true, generation: "g1" } : { ok: false, reasonCode: "busy", generation: "g1" };
        },
        acquireWriteFence: fence.hook,
      },
      { runInstall: c.installFrom(c.B) },
    );
    const j = readHotUpdateJournal(c.configDir, "u-busy");
    const front = await getHealth(c.ports.front, c.token);
    const probeDirs = fs.readdirSync(path.join(c.configDir, "hotupdate")).filter((n) => n.startsWith("probe-cfg-"));
    check("忙态：最终判忙非终态 installed busy，journal/返回一致", r.ok === false && r.terminal === false && r.phase === "installed" && r.errorCode === "busy" && journalEqReturn(j, r) && r.versions?.installed === "1.1.0" && r.versions?.running === "1.0.0", JSON.stringify({ r, j }));
    check("忙态：固定入口健康版本/ACTIVE 保持旧 A，候选色不留监听/隔离目录", front.body?.version === "1.0.0" && fs.readFileSync(c.activeFile, "utf8").trim() === "blue" && exists(`/proc/${c.oldHub.pid}`) && !(await getHealth(c.ports.green, c.token)).ok && probeDirs.length === 0 && fence.released === 1, JSON.stringify({ probeDirs, released: fence.released }));
    const retry = acquireUpdateLock(c.configDir, { owner: "retry", env: c.env });
    check("忙态：锁已释放", retry.ok === true);
    if (retry.ok) releaseUpdateLock(retry.handle);
  } finally {
    await cleanupCase(c);
  }
} catch (err) {
  check("bg busy 未捕获异常", false, String(err?.stack ?? err));
}

try {
  const c = freshCase("bg-success");
  try {
    await setupBlueGreen(c, { liveSessions: 0 });
    const fenceLog = [];
    const fence = makeFence(fenceLog);
    const calls = [];
    let installToken = null;
    let r;
    r = await runHotUpdate(
      {
        updateId: "u-success",
        targetVersion: "1.1.0",
        configDir: c.configDir,
        entry: c.entry,
        env: c.env,
        healthTimeoutMs: 5500,
        pollMs: 60,
        drainTimeoutMs: 600,
        canSwitch: async () => {
          let tok = null;
          try {
            tok = JSON.parse(fs.readFileSync(path.join(c.configDir, "update.lock"), "utf8")).token;
          } catch {
            tok = null;
          }
          calls.push({ tok, active: fs.readFileSync(c.activeFile, "utf8").trim() });
          return { ok: true, generation: "g1" };
        },
        acquireWriteFence: fence.hook,
      },
      {
        runInstall: async () => {
          try {
            installToken = JSON.parse(fs.readFileSync(path.join(c.configDir, "update.lock"), "utf8")).token;
          } catch {
            installToken = null;
          }
          return c.installFrom(c.B)();
        },
      },
    );
    const j = readHotUpdateJournal(c.configDir, "u-success");
    const front = await getHealth(c.ports.front, c.token);
    await sleep(250);
    check("切换成功：固定入口新连接运行/安装版本 B + web 构建证一致", r.ok === true && r.phase === "succeeded" && r.terminal === true && r.versions?.running === "1.1.0" && r.versions?.installed === "1.1.0" && r.versions?.webAssetsVersion === "wb-1.1.0" && front.body?.version === "1.1.0" && front.body?.installedVersion === "1.1.0" && front.body?.webAssetsVersion === "wb-1.1.0" && journalEqReturn(j, r), JSON.stringify({ r, front: front.body }));
    check("切换成功：排空归零后旧色停止，ACTIVE=green", r.drain?.drained === true && r.drain?.deferred === false && fs.readFileSync(c.activeFile, "utf8").trim() === "green" && !exists(`/proc/${c.oldHub.pid}`), JSON.stringify({ drain: r.drain, oldAlive: exists(`/proc/${c.oldHub.pid}`) }));
    check("栅栏/判忙/锁顺序：fence 早于最终 canSwitch 且 ACTIVE 翻转前仍是 blue；锁 token 全程同一枚", fenceLog[0] === "fence-acquire:bluegreen" && fenceLog.includes("fence-release") && fence.released === 1 && calls.length >= 2 && calls.every((x) => x.tok && x.tok === installToken) && calls.slice(0, 2).every((x) => x.active === "blue"), JSON.stringify({ fenceLog, calls, installToken }));
    const retry = acquireUpdateLock(c.configDir, { owner: "retry", env: c.env });
    check("切换成功：锁已释放", retry.ok === true);
    if (retry.ok) releaseUpdateLock(retry.handle);
  } finally {
    await cleanupCase(c);
  }
} catch (err) {
  check("bg success 未捕获异常", false, String(err?.stack ?? err));
}

// ---------- G2. 写入栅栏取得失败/异常/释放失败语义 ----------
for (const mode of ["fence_refuse", "fence_throw", "fence_release_fail"]) {
  const c = freshCase(`bg-${mode}`);
  try {
    await setupBlueGreen(c);
    const calls = [];
    const events = [];
    const fenceHook = async () => {
      calls.push("acquire");
      if (mode === "fence_throw") throw new Error("fence backend down");
      if (mode === "fence_refuse") return { ok: false, reasonCode: "busy" };
      return {
        ok: true,
        release: async () => {
          calls.push("release");
          throw new Error("fence release failed");
        },
      };
    };
    const r = await runHotUpdate(
      { updateId: `u-${mode}`, targetVersion: "1.1.0", configDir: c.configDir, entry: c.entry, env: c.env, canSwitch: async () => ({ ok: true, generation: "g1" }), acquireWriteFence: fenceHook, onPhase: (p) => events.push(p) },
      { runInstall: c.installFrom(c.B) },
    );
    const j = readHotUpdateJournal(c.configDir, `u-${mode}`);
    const front = await getHealth(c.ports.front, c.token);
    if (mode === "fence_refuse" || mode === "fence_throw") {
      check(`栅栏失败 ${mode}：非终态 installed busy 延后，旧服务保持 A`, r.ok === false && r.terminal === false && r.phase === "installed" && r.errorCode === "busy" && journalEqReturn(j, r) && front.body?.version === "1.0.0" && fs.readFileSync(c.activeFile, "utf8").trim() === "blue" && exists(`/proc/${c.oldHub.pid}`), JSON.stringify({ r, front: front.body }));
    } else {
      const backupKept = exists(path.join(c.configDir, "hotupdate", "backup", "package.json")) && JSON.parse(fs.readFileSync(path.join(c.configDir, "hotupdate", "backup", "package.json"), "utf8")).version === "1.0.0";
      check("栅栏释放失败：不误报 succeeded，降级非终态 unconfirmed、journal 一致且保留恢复备份", r.ok === false && r.phase === "unconfirmed" && r.terminal === false && r.errorCode === "unconfirmed" && journalEqReturn(j, r) && calls.includes("release") && !events.includes("succeeded") && events.at(-1) === "unconfirmed" && backupKept, JSON.stringify({ r, j, events, backupKept }));
    }
  } catch (err) {
    check(`栅栏 ${mode} 未捕获异常`, false, String(err?.stack ?? err));
  } finally {
    await cleanupCase(c);
  }
}

// ---------- G3. 单元路径：显式 serviceMode=systemd 走假 runner；INVOCATION_ID 不决定服务操作 ----------
for (const mode of ["systemd_runner", "invocation_ignored"]) {
  const c = freshCase(`bg-${mode}`);
  try {
    await setupBlueGreen(c);
    if (mode === "invocation_ignored") c.env.INVOCATION_ID = "synthetic-invocation";
    const runnerCalls = [];
    let greenChild = null;
    const units = { "pi-hub@blue": "active", "pi-hub@green": "inactive" };
    const fakeSystemctl = async (args) => {
      runnerCalls.push(args.join(" "));
      const [op, unit] = args;
      if (op === "is-active") {
        const state = units[unit] ?? "inactive";
        return { ok: state === "active", code: state === "active" ? 0 : 3, stdout: `${state}\n` };
      }
      if (op === "start" && unit === "pi-hub@green") {
        if (units[unit] === "active") return { ok: true, code: 0 };
        greenChild = spawnProcess(c.entry, ["serve", "--port", String(c.ports.green), "--host", "127.0.0.1"], { ...c.env, PI_HUB_PORT: String(c.ports.green), PI_HUB_HOST: "127.0.0.1" }, path.join(c.root, "green.out.log"));
        units[unit] = "active";
        return { ok: true, code: 0 };
      }
      if (op === "stop" && unit === "pi-hub@green") {
        if (greenChild) { try { greenChild.kill("SIGTERM"); } catch { /* ignore */ } }
        units[unit] = "inactive";
        return { ok: true, code: 0 };
      }
      if (op === "stop" && unit === "pi-hub@blue") {
        try { c.oldHub.kill("SIGTERM"); } catch { /* ignore */ }
        units[unit] = "inactive";
        return { ok: true, code: 0 };
      }
      return { ok: true, code: 0 };
    };
    const fence = makeFence();
    const r = await runHotUpdate(
      {
        updateId: `u-${mode}`,
        targetVersion: "1.1.0",
        configDir: c.configDir,
        entry: c.entry,
        env: c.env,
        healthTimeoutMs: 4000,
        pollMs: 60,
        drainTimeoutMs: 350,
        canSwitch: async () => ({ ok: true, generation: "g1" }),
        acquireWriteFence: fence.hook,
        ...(mode === "systemd_runner" ? { serviceMode: "systemd", systemctlImpl: fakeSystemctl } : { systemctlImpl: fakeSystemctl }),
      },
      { runInstall: c.installFrom(c.B) },
    );
    const front = await getHealth(c.ports.front, c.token);
    if (mode === "systemd_runner") {
      check("systemd 单元路径：只经假 runner 起停单元，不直接 spawn 生产新色", r.ok === true && r.phase === "succeeded" && front.body?.version === "1.1.0" && runnerCalls.some((x) => x.includes("start pi-hub@green")) && runnerCalls.some((x) => x.includes("stop pi-hub@blue")) && !runnerCalls.some((x) => x.includes("--noop")), JSON.stringify({ r, runnerCalls }));
    } else {
      check("仅设 INVOCATION_ID 不操作单元（默认 process 路径，假 runner 零调用）", r.ok === true && r.phase === "succeeded" && front.body?.version === "1.1.0" && runnerCalls.length === 0, JSON.stringify({ r, runnerCalls }));
    }
  } catch (err) {
    check(`单元路径 ${mode} 未捕获异常`, false, String(err?.stack ?? err));
  } finally {
    await cleanupCase(c);
  }
}

// ---------- H. 排空未知（连接数未知 / liveSessions 未知 / 旧色探活失败） ----------
for (const mode of ["conns_unknown", "live_unknown", "old_health_unknown"]) {
  const c = freshCase(`bg-drain-${mode}`);
  try {
    const marker = path.join(c.root, "old-fail.marker");
    await setupBlueGreen(c, { oldEnv: mode === "live_unknown" ? { FAKE_HUB_LIVE_UNKNOWN: "1" } : mode === "old_health_unknown" ? { FAKE_HUB_FAIL_FILE: marker } : {} });
    const fence = makeFence();
    let call = 0;
    const hooks = { runInstall: c.installFrom(c.B) };
    if (mode === "conns_unknown") hooks.countConnections = (port) => (port === c.ports.blue ? null : 0);
    const r = await runHotUpdate(
      {
        updateId: `u-drain-${mode}`,
        targetVersion: "1.1.0",
        configDir: c.configDir,
        entry: c.entry,
        env: c.env,
        healthTimeoutMs: 5500,
        pollMs: 60,
        drainTimeoutMs: 350,
        canSwitch: async () => {
          call += 1;
          if (mode === "old_health_unknown" && call >= 2) fs.writeFileSync(marker, "fail\n");
          return { ok: true, generation: "g1" };
        },
        acquireWriteFence: fence.hook,
      },
      hooks,
    );
    const j = readHotUpdateJournal(c.configDir, `u-drain-${mode}`);
    const front = await getHealth(c.ports.front, c.token);
    check(`排空未知 ${mode}：等待清退，旧色保留不被杀`, !r.ok && !r.terminal && r.phase === "switching" && r.errorCode === "busy" && r.drain?.drained === false && r.drain?.deferred === true && exists(`/proc/${c.oldHub.pid}`) && journalEqReturn(j, r), JSON.stringify({ drain: r.drain, oldAlive: exists(`/proc/${c.oldHub.pid}`), j }));
    check(`排空未知 ${mode}：ACTIVE 新色且固定入口 B`, fs.readFileSync(c.activeFile, "utf8").trim() === "green" && front.body?.version === "1.1.0" && fence.released === 1);
  } catch (err) {
    check(`排空未知 ${mode} 未捕获异常`, false, String(err?.stack ?? err));
  } finally {
    await cleanupCase(c);
  }
}

// ---------- I. 切后异常回退（准确）与回退失败不误报 ----------
for (const mode of ["rollback_ok", "rollback_fail"]) {
  const c = freshCase(`bg-post-${mode}`);
  try {
    await setupBlueGreen(c);
    c.env.FAKE_HUB_FAIL_ACTIVE = "green";
    const fence = makeFence();
    let call = 0;
    const r = await runHotUpdate(
      {
        updateId: `u-post-${mode}`,
        targetVersion: "1.1.0",
        configDir: c.configDir,
        entry: c.entry,
        env: c.env,
        healthTimeoutMs: 1300,
        pollMs: 60,
        drainTimeoutMs: 200,
        canSwitch: async () => {
          call += 1;
          if (mode === "rollback_fail" && call >= 2) fs.rmSync(path.join(c.configDir, "hotupdate", "backup"), { recursive: true, force: true });
          return { ok: true, generation: "g1" };
        },
        acquireWriteFence: fence.hook,
      },
      { runInstall: c.installFrom(c.B) },
    );
    const j = readHotUpdateJournal(c.configDir, `u-post-${mode}`);
    const front = await getHealth(c.ports.front, c.token);
    if (mode === "rollback_ok") {
      const disk = JSON.parse(fs.readFileSync(path.join(c.installDir, "package.json"), "utf8")).version;
      check("切后异常回退：rolled_back 且固定入口/磁盘/恢复版本一致 A", r.ok === false && r.phase === "rolled_back" && r.terminal === true && r.rollback?.attempted === true && r.rollback?.restoredVersion === "1.0.0" && journalEqReturn(j, r) && fs.readFileSync(c.activeFile, "utf8").trim() === "blue" && front.body?.version === "1.0.0" && disk === "1.0.0" && exists(`/proc/${c.oldHub.pid}`), JSON.stringify({ r, front: front.body, disk }));
      check("切后异常回退：新色已停且栅栏释放", !(await getHealth(c.ports.green, c.token)).ok && fence.released === 1);
    } else {
      const disk = JSON.parse(fs.readFileSync(path.join(c.installDir, "package.json"), "utf8")).version;
      check("回退失败：failed rollback_failed，不误报 rolled_back/已恢复", r.ok === false && r.phase === "failed" && r.terminal === true && r.errorCode === "rollback_failed" && r.rollback?.attempted === true && r.rollback?.restoredVersion === null && r.rollback?.reasonCode === "rollback_failed" && journalEqReturn(j, r), JSON.stringify({ r, disk, j }));
      check("回退失败：旧服务仍尝试保留（ACTIVE=blue 固定入口 A 或明确失败不假报成功）", r.ok === false && fence.released === 1);
    }
    const retry = acquireUpdateLock(c.configDir, { owner: "retry", env: c.env });
    check(`切后异常 ${mode}：锁已释放`, retry.ok === true);
    if (retry.ok) releaseUpdateLock(retry.handle);
  } catch (err) {
    check(`切后异常 ${mode} 未捕获异常`, false, String(err?.stack ?? err));
  } finally {
    await cleanupCase(c);
  }
}

// ---------- J. reexec：缺栅栏/恢复态延后、成功、切后异常回退/回退失败 ----------
for (const scenario of ["success", "nofence", "pending_recovery", "rollback_ok", "rollback_fail"]) {
  const c = freshCase(`reexec-${scenario}`);
  try {
    const fixedPort = await freePort();
    c.env.PI_HUB_PORT = String(fixedPort);
    const oldHub = spawnProcess(c.entry, ["serve", "--port", String(fixedPort), "--host", "127.0.0.1"], { ...c.env, PI_HUB_PORT: String(fixedPort), PI_HUB_HOST: "127.0.0.1" }, path.join(c.root, "old.out.log"));
    const oh = await waitHealth(fixedPort, c.token, (b) => b.version === "1.0.0");
    if (!oh.ok) throw new Error("old reexec hub 起不来");
    if (scenario === "rollback_ok" || scenario === "rollback_fail") c.env.FAKE_HUB_FAIL_VERSION = "1.1.0";
    if (scenario === "pending_recovery") fs.writeFileSync(path.join(c.configDir, "restart-intent.json"), `${JSON.stringify({ at: new Date().toISOString() })}\n`, { mode: 0o600 });
    const fence = makeFence();
    let call = 0;
    const r = await runHotUpdate(
      {
        updateId: `u-reexec-${scenario}`,
        targetVersion: "1.1.0",
        configDir: c.configDir,
        entry: c.entry,
        env: c.env,
        fixedPort,
        fixedHost: "127.0.0.1",
        healthTimeoutMs: 2500,
        pollMs: 60,
        canSwitch: async () => {
          call += 1;
          if (scenario === "rollback_fail" && call >= 2) fs.rmSync(path.join(c.configDir, "hotupdate", "backup"), { recursive: true, force: true });
          return { ok: true, generation: "r1" };
        },
        ...(scenario === "nofence" || scenario === "pending_recovery" ? {} : { acquireWriteFence: fence.hook }),
      },
      { runInstall: c.installFrom(c.B) },
    );
    const j = readHotUpdateJournal(c.configDir, `u-reexec-${scenario}`);
    const front = await getHealth(fixedPort, c.token);
    if (scenario === "success") {
      const pidFile = JSON.parse(fs.readFileSync(path.join(c.configDir, `hub-${fixedPort}.json`), "utf8"));
      const disk = JSON.parse(fs.readFileSync(path.join(c.installDir, "package.json"), "utf8")).version;
      check("reexec 成功：固定入口/磁盘/健康版本 B + web 证一致，journal 一致", r.ok === true && r.phase === "succeeded" && r.terminal === true && r.mode === "reexec" && r.versions?.running === "1.1.0" && r.versions?.installed === "1.1.0" && r.versions?.webAssetsVersion === "wb-1.1.0" && journalEqReturn(j, r) && front.body?.version === "1.1.0" && front.body?.installedVersion === "1.1.0" && front.body?.webAssetsVersion === "wb-1.1.0" && disk === "1.1.0", JSON.stringify({ r, front: front.body, disk }));
      check("reexec 成功：旧 pid 退出、新 pid 接管固定入口、栅栏与锁释放", pidFile.pid !== oldHub.pid && !exists(`/proc/${oldHub.pid}`) && exists(`/proc/${pidFile.pid}`) && fence.released === 1, JSON.stringify({ old: oldHub.pid, new: pidFile.pid }));
      const retry = acquireUpdateLock(c.configDir, { owner: "retry", env: c.env });
      check("reexec 成功：锁已释放", retry.ok === true);
      if (retry.ok) releaseUpdateLock(retry.handle);
    } else if (scenario === "nofence" || scenario === "pending_recovery") {
      check(`reexec ${scenario}：非终态 installed busy 延后，旧服务保留`, r.ok === false && r.terminal === false && r.phase === "installed" && r.errorCode === "busy" && journalEqReturn(j, r) && front.body?.version === "1.0.0" && exists(`/proc/${oldHub.pid}`), JSON.stringify({ r, front: front.body }));
      if (scenario === "pending_recovery") check("reexec pending_recovery：栅栏未被要求、旧 pid 未动", fence.released === 0 && exists(`/proc/${oldHub.pid}`));
      const retry = acquireUpdateLock(c.configDir, { owner: "retry", env: c.env });
      check(`reexec ${scenario}：锁已释放`, retry.ok === true);
      if (retry.ok) releaseUpdateLock(retry.handle);
    } else if (scenario === "rollback_ok") {
      const disk = JSON.parse(fs.readFileSync(path.join(c.installDir, "package.json"), "utf8")).version;
      const pidFile = JSON.parse(fs.readFileSync(path.join(c.configDir, `hub-${fixedPort}.json`), "utf8"));
      check("reexec 切后异常回退：rolled_back，固定入口/磁盘恢复 A", r.ok === false && r.phase === "rolled_back" && r.terminal === true && r.rollback?.attempted === true && r.rollback?.restoredVersion === "1.0.0" && journalEqReturn(j, r) && front.body?.version === "1.0.0" && disk === "1.0.0" && exists(`/proc/${pidFile.pid}`), JSON.stringify({ r, front: front.body, disk }));
      const retry = acquireUpdateLock(c.configDir, { owner: "retry", env: c.env });
      if (retry.ok) releaseUpdateLock(retry.handle);
      check("reexec 切后异常回退：锁与栅栏释放", retry.ok === true && fence.released === 1);
    } else if (scenario === "rollback_fail") {
      check("reexec 回退失败：failed rollback_failed，不误报已恢复", r.ok === false && r.phase === "failed" && r.terminal === true && r.errorCode === "rollback_failed" && r.rollback?.attempted === true && r.rollback?.restoredVersion === null && r.rollback?.reasonCode === "rollback_failed" && journalEqReturn(j, r), JSON.stringify({ r, j }));
      const retry = acquireUpdateLock(c.configDir, { owner: "retry", env: c.env });
      if (retry.ok) releaseUpdateLock(retry.handle);
      check("reexec 回退失败：锁与栅栏释放", retry.ok === true && fence.released === 1);
    }
  } catch (err) {
    check(`reexec ${scenario} 未捕获异常`, false, String(err?.stack ?? err));
  } finally {
    await cleanupCase(c);
  }
}

// ---------- K. self-reexec：锁/切换权交棒不放开重抢，plan 不复制凭据 ----------
try {
  const c = freshCase("self");
  try {
    const fixedPort = await freePort();
    c.env.PI_HUB_PORT = String(fixedPort);
    const caller = path.join(c.root, "self-caller.mjs");
    const fenceMarker = path.join(c.root, "fence-released.txt");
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
    res.end(JSON.stringify({ ok: true, version: "1.0.0", installedVersion: "1.0.0", versionSkew: false, webAssetsVersion: "wa-1.0.0", webAssetsSkew: false, liveSessions: 0 }));
    return;
  }
  res.writeHead(404, { "content-type": "application/json", connection: "close" });
  res.end("{}");
});
await new Promise((resolve) => oldSrv.listen(port, "127.0.0.1", resolve));
fs.writeFileSync(process.env.E2E_PIDFILE, JSON.stringify({ pid: process.pid, port, host: "127.0.0.1" }));
const res = await runHotUpdate({
  updateId: "u-self",
  targetVersion: "1.1.0",
  configDir: cfg,
  entry: process.env.E2E_ENTRY,
  env: process.env,
  fixedPort: port,
  fixedHost: "127.0.0.1",
  healthTimeoutMs: 4000,
  pollMs: 60,
  canSwitch: async () => ({ ok: true, generation: "s1" }),
  acquireWriteFence: async () => ({ ok: true, release: async () => { fs.writeFileSync(process.env.E2E_FENCE_MARK, "released\\n"); } }),
}, {
  entry: process.env.E2E_ENTRY,
  installDir: process.env.E2E_INSTALL_DIR,
  runInstall: async () => {
    fs.rmSync(process.env.E2E_INSTALL_DIR, { recursive: true, force: true });
    fs.mkdirSync(process.env.E2E_INSTALL_DIR, { recursive: true });
    fs.cpSync(process.env.E2E_VERSION_B, process.env.E2E_INSTALL_DIR, { recursive: true });
    return { ok: true };
  },
});
let lockPid = null;
let swPid = null;
try { lockPid = JSON.parse(fs.readFileSync(cfg + "/update.lock", "utf8")).pid; } catch {}
try { swPid = Number.parseInt(fs.readFileSync(process.env.E2E_BG_DIR + "/.switch.lock", "utf8").trim(), 10); } catch {}
process.stdout.write("RESULT " + JSON.stringify({ res, lockPid, swPid, self: process.pid }) + "\\n");
setTimeout(() => process.exit(0), 30000);
`,
      { mode: 0o600 },
    );
    const pidFile = path.join(c.configDir, `hub-${fixedPort}.json`);
    const outFile = path.join(c.root, "caller.out");
    const fd = fs.openSync(outFile, "a", 0o600);
    const child = track(
      spawn(process.execPath, [caller], {
        env: {
          ...c.env,
          E2E_FIXED_PORT: String(fixedPort),
          E2E_PIDFILE: pidFile,
          E2E_ENTRY: c.entry,
          E2E_INSTALL_DIR: c.installDir,
          E2E_VERSION_B: c.B,
          E2E_BG_DIR: path.join(c.env.PI_HUB_BG_DIR || path.join(c.env.HOME, ".pi-hub", "bluegreen")),
          E2E_FENCE_MARK: fenceMarker,
        },
        stdio: ["ignore", fd, fd],
      }),
    );
    fs.closeSync(fd);
    const deadline = Date.now() + 10000;
    let journal = null;
    let health = null;
    let output = "";
    while (Date.now() < deadline) {
      output = exists(outFile) ? fs.readFileSync(outFile, "utf8") : "";
      journal = readHotUpdateJournal(c.configDir, "u-self");
      health = await getHealth(fixedPort, c.token);
      if (output.includes("RESULT ") && journal?.phase === "succeeded" && journal?.terminal === true && health.body?.version === "1.1.0") break;
      await sleep(100);
    }
    const line = output.split("\n").find((l) => l.startsWith("RESULT "));
    const got = line ? JSON.parse(line.slice(7)) : null;
    check("self-reexec：调用者得到 switching 非终态（不假报成功）", got?.res?.phase === "switching" && got?.res?.terminal === false && got?.res?.ok === false && got?.res?.restartId === "u-self", JSON.stringify(got?.res));
    check("self-reexec：交棒瞬间更新锁/切换锁都由 worker 持有（无放锁空档）", Number.isInteger(got?.lockPid) && got?.lockPid !== got?.self && got?.swPid === got?.lockPid, JSON.stringify({ lockPid: got?.lockPid, swPid: got?.swPid, self: got?.self }));
    check("self-reexec：worker 完成换新并写终态 journal，固定入口 B", journal?.phase === "succeeded" && journal?.terminal === true && health.body?.version === "1.1.0" && health.body?.installedVersion === "1.1.0", JSON.stringify({ j: journal?.phase, h: health.body?.version }));
    await sleep(250);
    const planFile = path.join(c.configDir, "hotupdate", "plan-u-self.json");
    const planText = exists(planFile) ? fs.readFileSync(planFile, "utf8") : "";
    check("self-reexec：plan 不复制凭据（不含 shared token）", !planText.includes(c.token), planText.includes(c.token) ? "token leaked" : "ok");
    check("self-reexec：旧调用者被身份校验后停止，栅栏未由旧进程提前释放", !exists(`/proc/${child.pid}`) && !exists(fenceMarker));
    const retry = acquireUpdateLock(c.configDir, { owner: "retry", env: c.env });
    check("self-reexec：worker 完成后锁已释放", retry.ok === true);
    if (retry.ok) releaseUpdateLock(retry.handle);
  } finally {
    await cleanupCase(c);
  }
} catch (err) {
  check("self-reexec 未捕获异常", false, String(err?.stack ?? err));
}

// ---------- L. CLI 互斥（autoBoot / start 提示 / 探测判据） ----------
try {
  check("CLI 探活判据：ok:false/count:0 不算空闲", liveProbeAllowsSwitch({ ok: false, count: 0 }) === false);
  check("CLI 探活判据：count>0 不算空闲", liveProbeAllowsSwitch({ ok: true, count: 1 }) === false);
  check("CLI 探活判据：ok:true count:0 才允许", liveProbeAllowsSwitch({ ok: true, count: 0 }) === true);
  const { autoBoot, offerUpdateBeforeStart } = await import("../src/cli/update.mjs");
  const root = fs.mkdtempSync(path.join(TMP, "cli-"));
  try {
    const cfg = path.join(root, "config");
    fs.mkdirSync(cfg, { recursive: true });
    const ctx = { CONFIG_DIR: cfg, SELF_ENTRY: path.join(ROOT, "bin", "pi-hub.mjs"), HUB_VERSION: "1.0.0", has: () => false, flag: () => null };
    const env = baseEnv(root, cfg, { PI_HUB_UPDATE_CMD: `${process.execPath} -e "process.exit(0)"`, PI_HUB_AUTO_UPDATE_BOOT: "on", PI_HUB_ALLOW_SELF_UPDATE: "1", PI_HUB_NO_UPDATE_CHECK: "" });
    const info = { local: "1.0.0", npm: "2.0.0" };
    const held = acquireUpdateLock(cfg, { owner: "other", env });
    let bootRuns = 0;
    const logs = [];
    const bootBusy = await autoBoot(ctx, {
      env,
      out: { log: (l) => logs.push(l), error: (l) => logs.push(l) },
      bootId: "boot-1",
      checkVersionsImpl: async () => info,
      runUpdateCommandImpl: async () => { bootRuns += 1; return { ok: true, exitCode: 0 }; },
    });
    check("CLI autoBoot 与其它更新互斥（持锁时跳过、不安装）", bootBusy === 0 && bootRuns === 0 && logs.join(" ").includes("另一个更新"), logs.join(" | "));
    let startRuns = 0;
    const startBusy = await offerUpdateBeforeStart(ctx, {
      env,
      out: { log: () => {}, error: () => {} },
      isTTY: true,
      ask: async () => "y",
      checkVersionsImpl: async () => info,
      runUpdateCommandImpl: async () => { startRuns += 1; return { ok: true, exitCode: 0 }; },
    });
    check("CLI start 提示与其它更新互斥（持锁时跳过安装）", startBusy?.action === "skipped" && startBusy?.reason === "update_busy" && startRuns === 0, JSON.stringify(startBusy));
    releaseUpdateLock(held.handle);
    let disabledChecks = 0;
    const disabledRc = await autoBoot(ctx, {
      env: { ...env, PI_HUB_ENABLE_FROZEN_HOTUPDATE: "0" },
      out: { log: () => {}, error: () => {} },
      bootId: "boot-2",
      checkVersionsImpl: async () => { disabledChecks += 1; return info; },
      runUpdateCommandImpl: async () => ({ ok: true, exitCode: 0 }),
    });
    check("CLI autoBoot 尊重主机显式禁用（不检查/不安装）", disabledRc === 0 && disabledChecks === 0);
  } finally {
    await reapRoot(root);
  }
} catch (err) {
  check("CLI 互斥 未捕获异常", false, String(err?.stack ?? err));
}

// ---------- M. shell switch.sh / watchdog 假 runner：未知排空、候选失败、互斥、禁用 ----------
try {
  const wroot = fs.mkdtempSync(path.join(TMP, "shell-"));
  try {
    const fakeBin = path.join(wroot, "bin");
    const bgDir = path.join(wroot, "bg");
    const cfgDir = path.join(wroot, "cfg");
    const stateDir = path.join(wroot, "state");
    for (const d of [fakeBin, bgDir, cfgDir, stateDir]) fs.mkdirSync(d, { recursive: true });
    let frontPort, bluePort, greenPort;
    do {
      frontPort = await freePort();
      bluePort = await freePort();
      greenPort = await freePort();
    } while (new Set([frontPort, bluePort, greenPort]).size < 3);
    fs.writeFileSync(path.join(cfgDir, "token"), "t\n", { mode: 0o600 });
    const calls = path.join(wroot, "calls.log");
    const unitsFile = path.join(wroot, "units.json");
    const healthFile = path.join(wroot, "health.json");
    const ssFile = path.join(wroot, "ss.json");
    const fakeSystemctl = path.join(fakeBin, "fake-systemctl");
    fs.writeFileSync(
      fakeSystemctl,
      `#!/usr/bin/env node
const fs=require("fs");
const args=process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, "systemctl " + args.join(" ") + "\\n");
const uf=${JSON.stringify(unitsFile)};
const units=JSON.parse(fs.readFileSync(uf,"utf8"));
const name=args.find(a=>a.startsWith("pi-hub"))||"";
if(args.includes("is-active")){const state=units[name]||"inactive";if(state==="__exception__")process.exit(1);process.stdout.write(state+"\\n");process.exit(state==="active"?0:3);}
if(args.includes("show")){process.stdout.write(args.includes("pi-hub-front")?"4242\\n":"1111\\n");process.exit(0);}
if(args.includes("start")){units[name]="active";fs.writeFileSync(uf,JSON.stringify(units));process.exit(0);}
if(args.includes("stop")||args.includes("restart")){units[name]="inactive";fs.writeFileSync(uf,JSON.stringify(units));process.exit(0);}
if(args.includes("reset-failed")||args.includes("status")){process.exit(0);}
process.exit(0);
`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(fakeBin, "curl"),
      `#!/usr/bin/env node
const fs=require("fs");
const args=process.argv.slice(2);
const url=args.find(a=>a.includes("/v1/health"))||"";
const m=/:([0-9]+)\\/v1\\/health/.exec(url);
const port=m?m[1]:"0";
const outIdx=args.indexOf("-o");
const bodyFile=outIdx>=0?args[outIdx+1]:null;
const table=JSON.parse(fs.readFileSync(${JSON.stringify(healthFile)},"utf8"));
const rec=table[port]||{code:0,body:{}};
if(bodyFile) fs.writeFileSync(bodyFile, JSON.stringify(rec.body||{}));
process.stdout.write(String(rec.code||0));
process.exit(0);
`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(fakeBin, "ss"),
      `#!/usr/bin/env node
const fs=require("fs");
const args=process.argv.slice(2);
const cfg=JSON.parse(fs.readFileSync(${JSON.stringify(ssFile)},"utf8"));
if(args.includes("-ltnpH")){
  const m=/:(\\d+)/.exec(args[args.length-1]); const port=m?m[1]:"0";
  process.stdout.write(port===${JSON.stringify(String(frontPort))}?"users:((\\"node\\",pid=4242,fd=1))\\n":"");
  process.exit(0);
}
const m=/:(\\d+)/.exec(args[args.length-1]); const port=m?m[1]:"0";
if(cfg.mode==="fail" && String(port)!==String(cfg.failExcept)) process.exit(1);
const n=(cfg.conns&&cfg.conns[port])||0;
for(let i=0;i<n;i++) process.stdout.write("0 0 127.0.0.1:1 127.0.0.1:"+port+"\\n");
process.exit(0);
`,
      { mode: 0o755 },
    );
    const resetShell = ({
      mode = "ok",
      failExcept = null,
      conns = { [bluePort]: 0, [greenPort]: 0 },
      blueBody = { ok: true, version: "1.0.0", liveSessions: 0 },
      greenBody = { ok: true, version: "2.0.0", liveSessions: 0 },
      units = { "pi-hub@blue": "active", "pi-hub@green": "inactive", "pi-hub-front": "active" },
    } = {}) => {
      fs.writeFileSync(calls, "");
      fs.writeFileSync(unitsFile, JSON.stringify(units));
      fs.writeFileSync(
        healthFile,
        JSON.stringify({
          [frontPort]: { code: 200, body: { ok: true, version: "1.0.0", liveSessions: 0 } },
          [bluePort]: { code: 200, body: blueBody },
          [greenPort]: { code: 200, body: greenBody },
        }),
      );
      fs.writeFileSync(ssFile, JSON.stringify({ mode, failExcept, conns }));
      fs.writeFileSync(path.join(bgDir, "ACTIVE"), "blue\n");
      fs.writeFileSync(path.join(bgDir, "blue.env"), `PI_HUB_PORT=${bluePort}\n`);
      fs.writeFileSync(path.join(bgDir, "green.env"), `PI_HUB_PORT=${greenPort}\n`);
      for (const f of [".switch.lock", "update.lock"]) {
        try { fs.rmSync(path.join(bgDir, f), { force: true }); } catch { /* ignore */ }
      }
      try { fs.rmSync(path.join(cfgDir, "update.lock"), { force: true }); } catch { /* ignore */ }
      try { fs.rmSync(path.join(bgDir, "green.pid"), { force: true }); } catch { /* ignore */ }
    };
    const shellEnv = (extra = {}) => ({
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH}`,
      HOME: wroot,
      PI_HUB_CONFIG_DIR: cfgDir,
      PI_HUB_BG_DIR: bgDir,
      PI_HUB_FRONT_PORT: String(frontPort),
      PI_HUB_BLUE_PORT: String(bluePort),
      PI_HUB_GREEN_PORT: String(greenPort),
      PI_HUB_EXPECT_VERSION: "2.0.0",
      PI_HUB_SYSTEMCTL: fakeSystemctl,
      PI_HUB_SWITCH_DRAIN: "0",
      HEALTH_TRIES: "1",
      HEALTH_INTERVAL: "0",
      PI_HUB_WATCHDOG_STATE: stateDir,
      PI_HUB_ENABLE_FROZEN_HOTUPDATE: "",
      ...extra,
    });
    const runSwitch = (args = ["--drain", "0"], extra = {}) =>
      spawnSync("/bin/bash", [path.join(ROOT, "scripts", "hotupdate", "switch.sh"), ...args], { env: shellEnv(extra), cwd: wroot, timeout: 8000, encoding: "utf8" });

    resetShell();
    let out = runSwitch();
    let callText = fs.readFileSync(calls, "utf8");
    check("switch.sh 全零已知：翻转并停止旧色", out.status === 0 && fs.readFileSync(path.join(bgDir, "ACTIVE"), "utf8").trim() === "green" && /stop pi-hub@blue/.test(callText), `${out.status} ${callText.replaceAll("\n", " | ")}`);

    resetShell();
    {
      // 非 HTTP 监听（真实回环 TCP LISTEN）：/proc 监听态直接判定占用，零鉴权探针
      let accepted = 0;
      let bytes = 0;
      const occupied = net.createServer((sock) => {
        accepted += 1;
        sock.on("data", (d) => { bytes += d.length; });
        sock.destroy();
      });
      await new Promise((resolve, reject) => {
        occupied.once("error", reject);
        occupied.listen(greenPort, "127.0.0.1", resolve);
      });
      try {
        out = runSwitch();
        callText = fs.readFileSync(calls, "utf8");
      } finally {
        await new Promise((resolve) => occupied.close(resolve));
      }
      check(
        "switch.sh 备用色端口已有非HTTP监听：拒绝改动、不启停 green、不发鉴权探针",
        out.status === 1 && accepted === 0 && bytes === 0 && fs.readFileSync(path.join(bgDir, "ACTIVE"), "utf8").trim() === "blue" && !/(reset-failed|start|stop|restart) .*@green/.test(callText),
        `${out.status} ${out.stderr} ${callText.replaceAll("\n", " | ")}`,
      );
    }

    resetShell({ units: { "pi-hub@blue": "active", "pi-hub@green": "active", "pi-hub-front": "active" } });
    out = runSwitch();
    callText = fs.readFileSync(calls, "utf8");
    check(
      "switch.sh 备用色单元 active 且无监听：拒绝改动且不启停 green",
      out.status === 1 && fs.readFileSync(path.join(bgDir, "ACTIVE"), "utf8").trim() === "blue" && !/(reset-failed|start|stop|restart) .*@green/.test(callText),
      `${out.status} ${out.stderr} ${callText.replaceAll("\n", " | ")}`,
    );

    resetShell({ units: { "pi-hub@blue": "active", "pi-hub@green": "unknown", "pi-hub-front": "active" } });
    out = runSwitch();
    callText = fs.readFileSync(calls, "utf8");
    check(
      "switch.sh 备用色单元状态未知：拒绝改动且不启停 green",
      out.status === 1 && fs.readFileSync(path.join(bgDir, "ACTIVE"), "utf8").trim() === "blue" && !/(reset-failed|start|stop|restart) .*@green/.test(callText),
      `${out.status} ${out.stderr} ${callText.replaceAll("\n", " | ")}`,
    );

    resetShell({ units: { "pi-hub@blue": "active", "pi-hub@green": "__exception__", "pi-hub-front": "active" } });
    out = runSwitch();
    callText = fs.readFileSync(calls, "utf8");
    check(
      "switch.sh 备用色单元查询异常：拒绝改动且不启停 green",
      out.status === 1 && fs.readFileSync(path.join(bgDir, "ACTIVE"), "utf8").trim() === "blue" && !/(reset-failed|start|stop|restart) .*@green/.test(callText),
      `${out.status} ${out.stderr} ${callText.replaceAll("\n", " | ")}`,
    );

    resetShell({ mode: "fail", failExcept: String(greenPort) });
    out = runSwitch();
    callText = fs.readFileSync(calls, "utf8");
    check("switch.sh 连接数未知（ss 失败）：延后保留旧色不 stop", out.status === 0 && fs.readFileSync(path.join(bgDir, "ACTIVE"), "utf8").trim() === "green" && !/stop pi-hub@blue/.test(callText) && /deferred/.test(out.stdout + out.stderr), `${out.status} ${out.stdout}${out.stderr} ${callText.replaceAll("\n", " | ")}`);

    resetShell({ blueBody: { ok: true, version: "1.0.0" } });
    out = runSwitch();
    callText = fs.readFileSync(calls, "utf8");
    check("switch.sh 仅连接归零但 liveSessions 未知：不当空闲，延后保留旧色", out.status === 0 && !/stop pi-hub@blue/.test(callText) && /deferred/.test(out.stdout + out.stderr), `${out.status} ${out.stdout}${out.stderr}`);

    resetShell({ greenBody: { ok: true, version: "1.0.0", liveSessions: 0 } });
    out = runSwitch();
    callText = fs.readFileSync(calls, "utf8");
    check("switch.sh 候选版本不符：不翻 ACTIVE，停候选保留旧色", out.status === 1 && fs.readFileSync(path.join(bgDir, "ACTIVE"), "utf8").trim() === "blue" && /stop pi-hub@green/.test(callText) && !/stop pi-hub@blue/.test(callText), `${out.status} ${callText.replaceAll("\n", " | ")}`);

    resetShell();
    {
      const holder = track(spawn("sleep", ["5"], { stdio: "ignore" }));
      fs.writeFileSync(path.join(bgDir, ".switch.lock"), `${holder.pid}\n`);
      out = runSwitch();
      callText = fs.readFileSync(calls, "utf8");
      check("switch.sh 切换锁活 pid：拒绝并发且零系统变更", out.status === 1 && callText === "" && fs.readFileSync(path.join(bgDir, "ACTIVE"), "utf8").trim() === "blue", `${out.status} ${out.stderr}`);
      try { holder.kill("SIGKILL"); } catch { /* ignore */ }
    }
    resetShell();
    {
      const holder = track(spawn("sleep", ["5"], { stdio: "ignore" }));
      fs.writeFileSync(path.join(cfgDir, "update.lock"), `${JSON.stringify({ owner: "cli", pid: holder.pid, token: "x", at: Date.now() })}\n`);
      out = runSwitch();
      callText = fs.readFileSync(calls, "utf8");
      check("switch.sh 更新锁活 pid：拒绝并发（CLI 更新互斥）", out.status === 1 && callText === "" && fs.readFileSync(path.join(bgDir, "ACTIVE"), "utf8").trim() === "blue", `${out.status} ${out.stderr}`);
      try { holder.kill("SIGKILL"); } catch { /* ignore */ }
    }
    resetShell();
    fs.writeFileSync(path.join(cfgDir, "restart-intent.json"), JSON.stringify({ at: new Date().toISOString() }) + "\n");
    out = runSwitch();
    callText = fs.readFileSync(calls, "utf8");
    check("switch.sh 共享配置有恢复态：拒绝起候选（不触发恢复/代管）", out.status === 1 && callText === "", `${out.status} ${out.stderr}`);
    fs.rmSync(path.join(cfgDir, "restart-intent.json"), { force: true });
    resetShell();
    fs.writeFileSync(path.join(cfgDir, "settings.json"), JSON.stringify({ autoUpdate: { boot: true } }) + "\n");
    out = runSwitch();
    callText = fs.readFileSync(calls, "utf8");
    check("switch.sh 主机开启自动更新 boot：拒绝共享单元起候选", out.status === 1 && callText === "", `${out.status} ${out.stderr}`);
    fs.rmSync(path.join(cfgDir, "settings.json"), { force: true });
    resetShell();
    out = runSwitch(["--drain", "0"], { PI_HUB_ENABLE_FROZEN_HOTUPDATE: "0" });
    callText = fs.readFileSync(calls, "utf8");
    check("switch.sh 显式禁用：拒绝且零调用", out.status === 1 && callText === "", `${out.status}`);

    resetShell();
    {
      const holder = track(spawn("sleep", ["5"], { stdio: "ignore" }));
      fs.writeFileSync(path.join(cfgDir, "update.lock"), `${JSON.stringify({ owner: "cli", pid: holder.pid, token: "x", at: Date.now() })}\n`);
      const wd = spawnSync("/bin/bash", [path.join(ROOT, "scripts", "hotupdate", "watchdog.sh")], { env: shellEnv(), cwd: wroot, timeout: 8000, encoding: "utf8" });
      callText = fs.readFileSync(calls, "utf8");
      check("watchdog 更新锁活 pid：跳过探活/重启", wd.status === 0 && callText === "", `${wd.status} ${callText}`);
      try { holder.kill("SIGKILL"); } catch { /* ignore */ }
    }
  } finally {
    await reapRoot(wroot);
  }
} catch (err) {
  check("shell 测试 未捕获异常", false, String(err?.stack ?? err));
}

// ---------- N. HU-2S：备用色占用、重试备份恢复、TLS/绑定延后、worker 缺 go ----------
try {
  const c = freshCase("bg-occupied-standby");
  try {
    await setupBlueGreen(c);
    const runnerCalls = [];
    const fence = makeFence();
    const r = await runHotUpdate(
      {
        updateId: "u-occupied",
        targetVersion: "1.1.0",
        configDir: c.configDir,
        entry: c.entry,
        env: c.env,
        serviceMode: "systemd",
        systemctlImpl: async (args) => {
          runnerCalls.push(args.join(" "));
          if (args[0] === "is-active") return { ok: false, code: 3, stdout: "inactive\n" };
          return { ok: true, code: 0 };
        },
        canSwitch: async () => ({ ok: true, generation: "g1" }),
        acquireWriteFence: fence.hook,
      },
      { runInstall: c.installFrom(c.B), countConnections: (port) => (port === c.ports.green ? 3 : 0) },
    );
    const j = readHotUpdateJournal(c.configDir, "u-occupied");
    check(
      "备用色占用：非终态 busy 延后，不动 green/旧色/ACTIVE",
      r.ok === false && r.terminal === false && r.phase === "installed" && r.errorCode === "busy" && journalEqReturn(j, r) && fs.readFileSync(c.activeFile, "utf8").trim() === "blue" && exists(`/proc/${c.oldHub.pid}`) && fence.released === 1 && !runnerCalls.some((x) => /^(reset-failed|start|stop|restart) .*@green$/.test(x)),
      JSON.stringify({ r, runnerCalls }),
    );
  } finally {
    await cleanupCase(c);
  }
} catch (err) {
  check("备用色占用未捕获异常", false, String(err?.stack ?? err));
}

try {
  const c = freshCase("retry-backup");
  try {
    await setupBlueGreen(c);
    let calls = 0;
    const fence = makeFence();
    const first = await runHotUpdate(
      {
        updateId: "u-retry-1",
        targetVersion: "1.1.0",
        configDir: c.configDir,
        entry: c.entry,
        env: c.env,
        canSwitch: async () => {
          calls += 1;
          return calls === 1 ? { ok: true, generation: "g1" } : { ok: false, reasonCode: "busy", generation: "g1" };
        },
        acquireWriteFence: fence.hook,
      },
      { runInstall: c.installFrom(c.B) },
    );
    const backupVer = JSON.parse(fs.readFileSync(path.join(c.configDir, "hotupdate", "backup", "package.json"), "utf8")).version;
    check("已装未切：首次 busy 保留已装 B 与上一版备份 A", first.phase === "installed" && first.terminal === false && first.errorCode === "busy" && JSON.parse(fs.readFileSync(path.join(c.installDir, "package.json"), "utf8")).version === "1.1.0" && backupVer === "1.0.0", JSON.stringify({ first, backupVer }));
    // 重试：已装 B，无需再安装；切后失败时必须用遗留备份恢复 A（不丢上一版）。
    c.env.FAKE_HUB_FAIL_ACTIVE = "green";
    let installRuns = 0;
    const fence2 = makeFence();
    const second = await runHotUpdate(
      {
        updateId: "u-retry-2",
        targetVersion: "1.1.0",
        configDir: c.configDir,
        entry: c.entry,
        env: c.env,
        healthTimeoutMs: 900,
        pollMs: 50,
        canSwitch: async () => ({ ok: true, generation: "g2" }),
        acquireWriteFence: fence2.hook,
      },
      { runInstall: async () => { installRuns += 1; return c.installFrom(c.B)(); } },
    );
    const disk = JSON.parse(fs.readFileSync(path.join(c.installDir, "package.json"), "utf8")).version;
    check(
      "已装未切后重试失败：不重复安装且用旧备份恢复上一版 A",
      installRuns === 0 && second.ok === false && second.phase === "rolled_back" && second.rollback?.attempted === true && second.rollback?.restoredVersion === "1.0.0" && disk === "1.0.0" && fs.readFileSync(c.activeFile, "utf8").trim() === "blue" && exists(`/proc/${c.oldHub.pid}`),
      JSON.stringify({ installRuns, second, disk }),
    );
  } finally {
    await cleanupCase(c);
  }
} catch (err) {
  check("重试备份恢复未捕获异常", false, String(err?.stack ?? err));
}

try {
  const c = freshCase("tls-defer");
  try {
    await setupBlueGreen(c);
    c.env.PI_HUB_TLS_CERT = "/nonexistent/synthetic-cert.pem";
    const fence = makeFence();
    const r = await runHotUpdate(
      { updateId: "u-tls", targetVersion: "1.1.0", configDir: c.configDir, entry: c.entry, env: c.env, canSwitch: async () => ({ ok: true, generation: "g1" }), acquireWriteFence: fence.hook },
      { runInstall: c.installFrom(c.B) },
    );
    const j = readHotUpdateJournal(c.configDir, "u-tls");
    check(
      "TLS 配置：安装和明文探活前就延后 busy，不翻 ACTIVE",
      r.ok === false && r.terminal === false && r.phase === "accepted" && JSON.parse(fs.readFileSync(path.join(c.installDir, "package.json"))).version === "1.0.0" && r.errorCode === "busy" && journalEqReturn(j, r) && fs.readFileSync(c.activeFile, "utf8").trim() === "blue" && exists(`/proc/${c.oldHub.pid}`) && !(await getHealth(c.ports.green, c.token)).ok,
      JSON.stringify({ r, j }),
    );
  } finally {
    await cleanupCase(c);
  }
} catch (err) {
  check("TLS 延后未捕获异常", false, String(err?.stack ?? err));
}

try {
  const c = freshCase("bind-defer");
  try {
    await setupBlueGreen(c);
    fs.writeFileSync(path.join(c.configDir, "listen.json"), JSON.stringify({ host: "192.0.2.10", port: c.ports.front }) + "\n", { mode: 0o600 });
    const fence = makeFence();
    const r = await runHotUpdate(
      { updateId: "u-bind", targetVersion: "1.1.0", configDir: c.configDir, entry: c.entry, env: c.env, canSwitch: async () => ({ ok: true, generation: "g1" }), acquireWriteFence: fence.hook },
      { runInstall: c.installFrom(c.B) },
    );
    check(
      "不支持的具名外网卡绑定：可靠延后 busy，不降级成仅 127.0.0.1",
      r.ok === false && r.terminal === false && r.phase === "installed" && r.errorCode === "busy" && fs.readFileSync(c.activeFile, "utf8").trim() === "blue" && exists(`/proc/${c.oldHub.pid}`) && !(await getHealth(c.ports.green, c.token)).ok,
      JSON.stringify({ r }),
    );
  } finally {
    await cleanupCase(c);
  }
} catch (err) {
  check("绑定延后未捕获异常", false, String(err?.stack ?? err));
}

try {
  const root = fs.mkdtempSync(path.join(TMP, "worker-nogo-"));
  try {
    const configDir = path.join(root, "config");
    const bgDir = path.join(root, "bg");
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(bgDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, "token"), "tok\n", { mode: 0o600 });
    const oldStart = procInfo(process.pid)?.starttime ?? null;
    fs.writeFileSync(path.join(configDir, "update.lock"), JSON.stringify({ owner: "old", pid: process.pid, token: "x", updateId: "w-nogo" }) + "\n", { mode: 0o600 });
    fs.writeFileSync(path.join(bgDir, ".switch.lock"), `${process.pid}\n`, { mode: 0o600 });
    const planFile = path.join(root, "plan.json");
    const goFile = path.join(root, "missing-go.txt");
    const plan = {
      configDir,
      updateId: "w-nogo",
      targetVersion: "1.1.0",
      expectedWebAssets: "wb-1.1.0",
      healthTimeoutMs: 200,
      pollMs: 20,
      fixedPort: 9,
      fixedHost: "127.0.0.1",
      entry: path.join(root, "no-entry.mjs"),
      installDir: path.join(root, "no-install"),
      backupDir: path.join(root, "no-backup"),
      oldPid: process.pid,
      oldStarttime: oldStart,
      previousVersion: "1.0.0",
      restartId: "w-nogo",
      goFile,
      serviceMode: "process",
      versions: { target: "1.1.0", installed: "1.1.0", running: "1.0.0", webAssetsVersion: "wb-1.1.0" },
      rollback: { attempted: false, restoredVersion: null, reasonCode: null },
      drain: { drained: false, deferred: false },
    };
    fs.writeFileSync(planFile, JSON.stringify(plan) + "\n", { mode: 0o600 });
    const res = spawnSync(process.execPath, [path.join(ROOT, "src", "hotupdate.mjs"), "--run-plan", planFile], {
      env: { ...baseEnv(root, configDir), PI_HUB_BG_DIR: bgDir },
      timeout: 8000,
      encoding: "utf8",
    });
    const j = readHotUpdateJournal(configDir, "w-nogo");
    check(
      "worker 缺 go：不继续切换，释放接手的锁并留非终态 installed busy",
      res.status === 1 && j?.phase === "installed" && j?.terminal === false && j?.errorCode === "busy" && !exists(path.join(configDir, "update.lock")) && !exists(path.join(bgDir, ".switch.lock")),
      JSON.stringify({ status: res.status, j, stderr: res.stderr }),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
} catch (err) {
  check("worker 缺 go 未捕获异常", false, String(err?.stack ?? err));
}

try {
  const root = fs.mkdtempSync(path.join(TMP, "pin-"));
  try {
    const { updateCommandOf } = await import("../src/admin.mjs");
    const cfg = path.join(root, "cfg");
    fs.mkdirSync(cfg, { recursive: true });
    const npmPinned = pinnedUpdateCommand(updateCommandOf({}, cfg), "1.2.3");
    const custom = pinnedUpdateCommand(updateCommandOf({ PI_HUB_UPDATE_CMD: "echo custom" }, cfg), "1.2.3");
    check(
      "npm 默认命令钉到精确目标版本；主机自定义命令不被替换",
      npmPinned.kind === "npm" && npmPinned.args.includes("pi-hub-server@1.2.3") && !npmPinned.args.includes("pi-hub-server@latest") && custom.kind === "custom" && custom.args[1] === "echo custom",
      JSON.stringify({ npmPinned, custom }),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
} catch (err) {
  check("安装命令钉版本未捕获异常", false, String(err?.stack ?? err));
}

try {
  const c = freshCase("bg-host-preserve");
  try {
    await setupBlueGreen(c);
    fs.writeFileSync(path.join(c.configDir, "listen.json"), JSON.stringify({ host: "0.0.0.0", port: c.ports.front }) + "\n", { mode: 0o600 });
    const captured = [];
    const fence = makeFence();
    const r = await runHotUpdate(
      {
        updateId: "u-host",
        targetVersion: "1.1.0",
        configDir: c.configDir,
        entry: c.entry,
        env: c.env,
        healthTimeoutMs: 200,
        pollMs: 30,
        canSwitch: async () => ({ ok: true, generation: "g1" }),
        acquireWriteFence: fence.hook,
      },
      {
        runInstall: c.installFrom(c.B),
        spawnImpl: (_cmd, argv, opts) => {
          captured.push({ argv: argv.slice(), host: opts?.env?.PI_HUB_HOST ?? null });
          return { pid: 999999, unref() {} };
        },
      },
    );
    check(
      "蓝绿子端口固定回环：通配/外部监听范围不扩散给内部备用色进程",
      r.ok === false && fs.readFileSync(c.activeFile, "utf8").trim() === "blue" && exists(`/proc/${c.oldHub.pid}`) && captured.length === 1 && captured[0].host === "127.0.0.1" && captured[0].argv.includes("--host") && captured[0].argv[captured[0].argv.indexOf("--host") + 1] === "127.0.0.1",
      JSON.stringify({ r, captured }),
    );
  } finally {
    await cleanupCase(c);
  }
} catch (err) {
  check("通配监听保留未捕获异常", false, String(err?.stack ?? err));
}

// ---------- O. HU-2G：备用色独立空闲判断与清退事务时序 ----------
try {
  const c = freshCase("bg-nonhttp-standby");
  try {
    await setupBlueGreen(c);
    let accepted = 0;
    let bytes = 0;
    const occupied = net.createServer((sock) => {
      accepted += 1;
      sock.on("data", (d) => { bytes += d.length; });
      sock.destroy();
    });
    await new Promise((resolve, reject) => {
      occupied.once("error", reject);
      occupied.listen(c.ports.green, "127.0.0.1", resolve);
    });
    const runnerCalls = [];
    const fence = makeFence();
    let r;
    let j;
    try {
      r = await runHotUpdate(
        {
          updateId: "u-nonhttp",
          targetVersion: "1.1.0",
          configDir: c.configDir,
          entry: c.entry,
          env: c.env,
          serviceMode: "systemd",
          systemctlImpl: async (args) => {
            runnerCalls.push(args.join(" "));
            return { ok: false, code: 3, stdout: "inactive\n" };
          },
          canSwitch: async () => ({ ok: true, generation: "g1" }),
          acquireWriteFence: fence.hook,
        },
        { runInstall: c.installFrom(c.B) },
      );
      j = readHotUpdateJournal(c.configDir, "u-nonhttp");
    } finally {
      await new Promise((resolve) => occupied.close(resolve));
    }
    check(
      "JS 备用色非HTTP监听：/proc 监听态判占用，零鉴权探针、零 green 单元操作",
      r.ok === false && r.terminal === false && r.phase === "installed" && r.errorCode === "busy" && journalEqReturn(j, r) && accepted === 0 && bytes === 0 && fence.released === 1 && fs.readFileSync(c.activeFile, "utf8").trim() === "blue" && exists(`/proc/${c.oldHub.pid}`) && !runnerCalls.some((x) => /^(reset-failed|start|stop|restart) .*@green$/.test(x)),
      JSON.stringify({ r, runnerCalls, accepted, bytes }),
    );
  } finally {
    await cleanupCase(c);
  }
} catch (err) {
  check("JS 非HTTP备用色未捕获异常", false, String(err?.stack ?? err));
}

try {
  const c = freshCase("bg-unit-active-nolistener");
  try {
    await setupBlueGreen(c);
    const runnerCalls = [];
    const fence = makeFence();
    const r = await runHotUpdate(
      {
        updateId: "u-unit-active",
        targetVersion: "1.1.0",
        configDir: c.configDir,
        entry: c.entry,
        env: c.env,
        serviceMode: "systemd",
        systemctlImpl: async (args) => {
          runnerCalls.push(args.join(" "));
          if (args[0] === "is-active") return { ok: true, code: 0, stdout: "active\n" };
          return { ok: true, code: 0 };
        },
        canSwitch: async () => ({ ok: true, generation: "g1" }),
        acquireWriteFence: fence.hook,
      },
      { runInstall: c.installFrom(c.B) },
    );
    const j = readHotUpdateJournal(c.configDir, "u-unit-active");
    check(
      "JS 备用色单元 active 且无监听：显式受信 runner 拒绝改动，不启停 green",
      r.ok === false && r.terminal === false && r.phase === "installed" && r.errorCode === "busy" && journalEqReturn(j, r) && fence.released === 1 && fs.readFileSync(c.activeFile, "utf8").trim() === "blue" && exists(`/proc/${c.oldHub.pid}`) && runnerCalls.length === 1 && runnerCalls[0] === "is-active pi-hub@green",
      JSON.stringify({ r, runnerCalls }),
    );
  } finally {
    await cleanupCase(c);
  }
} catch (err) {
  check("JS 单元 active 未捕获异常", false, String(err?.stack ?? err));
}

for (const [mode, makeRunner] of [
  ["unknown", async () => ({ ok: false, code: 4, stdout: "unknown\n" })],
  ["wrong_code", async () => ({ ok: true, code: 0, stdout: "inactive\n" })],
  ["throw", async () => { throw new Error("synthetic systemctl failure"); }],
]) {
  const c = freshCase(`bg-unit-${mode}`);
  try {
    await setupBlueGreen(c);
    const runnerCalls = [];
    const fence = makeFence();
    const r = await runHotUpdate(
      {
        updateId: `u-unit-${mode}`,
        targetVersion: "1.1.0",
        configDir: c.configDir,
        entry: c.entry,
        env: c.env,
        serviceMode: "systemd",
        systemctlImpl: async (args) => {
          runnerCalls.push(args.join(" "));
          return makeRunner(args);
        },
        canSwitch: async () => ({ ok: true, generation: "g1" }),
        acquireWriteFence: fence.hook,
      },
      { runInstall: c.installFrom(c.B) },
    );
    const j = readHotUpdateJournal(c.configDir, `u-unit-${mode}`);
    check(
      `JS 备用色单元状态 ${mode}：不可确认 inactive 即延后，不启停 green`,
      r.ok === false && r.terminal === false && r.phase === "installed" && r.errorCode === "busy" && journalEqReturn(j, r) && fence.released === 1 && fs.readFileSync(c.activeFile, "utf8").trim() === "blue" && exists(`/proc/${c.oldHub.pid}`) && !runnerCalls.some((x) => /^(reset-failed|start|stop|restart) .*@green$/.test(x)),
      JSON.stringify({ r, runnerCalls }),
    );
  } finally {
    await cleanupCase(c);
  }
}

for (const missing of ["both", "tcp", "tcp6", "empty"]) {
  const c = freshCase(`bg-proc-${missing}`);
  try {
    await setupBlueGreen(c);
    const runnerCalls = [];
    const fence = makeFence();
    const r = await runHotUpdate(
      {
        updateId: "u-proc-unknown",
        targetVersion: "1.1.0",
        configDir: c.configDir,
        entry: c.entry,
        env: c.env,
        serviceMode: "systemd",
        systemctlImpl: async (args) => {
          runnerCalls.push(args.join(" "));
          return { ok: false, code: 3, stdout: "inactive\n" };
        },
        canSwitch: async () => ({ ok: true, generation: "g1" }),
        acquireWriteFence: fence.hook,
      },
      {
        runInstall: c.installFrom(c.B),
        countConnections: () => 0,
        procNetReader: (file) => {
          if (missing === "empty") return "";
          if (missing === "both" || path.basename(file) === missing) throw new Error("synthetic /proc unavailable");
          return fs.readFileSync(file, "utf8");
        },
      },
    );
    check(
      `JS 备用色端口缺证 ${missing}：延后，不启停 green 且不询问单元`,
      r.ok === false && r.terminal === false && r.phase === "installed" && r.errorCode === "busy" && fence.released === 1 && fs.readFileSync(c.activeFile, "utf8").trim() === "blue" && exists(`/proc/${c.oldHub.pid}`) && runnerCalls.length === 0,
      JSON.stringify({ r, runnerCalls }),
    );
  } finally {
    await cleanupCase(c);
  }
}

for (const fault of ["stop_failed", "old_unknown"]) {
  const c = freshCase(fault);
  try {
    await setupBlueGreen(c);
    const events = [];
    const stops = [];
    let releaseInfo;
    const opts = {
      updateId: fault, targetVersion: "1.1.0", configDir: c.configDir, entry: c.entry, env: c.env,
      serviceMode: "systemd", drainTimeoutMs: 500, pollMs: 60, healthTimeoutMs: 3000,
      canSwitch: async () => ({ ok: true }),
      acquireWriteFence: async () => ({ ok: true, release: async (info) => { releaseInfo = info; } }),
      onPhase: (phase) => events.push(phase),
      systemctlImpl: async ([op, unit]) => {
        if (op === "is-active") {
          if (unit === "pi-hub@green") return { ok: false, code: 3, stdout: "inactive" };
          return fault === "old_unknown" ? { ok: false, code: 4, stdout: "unknown" } : { ok: true, code: 0, stdout: "active" };
        }
        if (op === "start" && unit === "pi-hub@green") {
          spawnProcess(c.entry, ["serve", "--port", String(c.ports.green), "--host", "127.0.0.1"],
            { ...c.env, PI_HUB_PORT: String(c.ports.green), PI_HUB_HOST: "127.0.0.1" }, path.join(c.root, "green.out.log"));
        }
        if (op === "stop") { stops.push(unit); return { ok: false, code: 1 }; }
        return { ok: true, code: 0 };
      },
    };
    const r = await runHotUpdate(opts, { runInstall: c.installFrom(c.B) });
    const pending = (result) => !result.ok && !result.terminal && result.drain?.deferred && !result.drain.drained
      && journalEqReturn(readHotUpdateJournal(c.configDir, fault), result) && !events.includes("succeeded")
      && exists(path.join(c.configDir, "hotupdate", "backup", "package.json")) && exists(`/proc/${c.oldHub.pid}`);
    check(`旧色 ${fault}：不删备份、不报成功，通知栅栏保留旧色停写`,
      pending(r) && releaseInfo?.drain?.deferred && releaseInfo.activeColour === "green"
      && stops.join() === (fault === "stop_failed" ? "pi-hub@blue" : ""));
    const retry = await runHotUpdate(opts, { runInstall: () => { throw new Error("unexpected reinstall"); } });
    check(`旧色 ${fault}：同版本重查不能绕过清退`, pending(retry) && retry.errorCode === "busy");
  } finally {
    await cleanupCase(c);
  }
}

try {
  const c = freshCase("bg-retire-order");
  try {
    await setupBlueGreen(c);
    let greenChild = null;
    const units = { "pi-hub@blue": "active", "pi-hub@green": "inactive" };
    const fenceState = { released: false };
    const events = [];
    let lockDuringStop = null;
    let switchLockMatchedDuringStop = false;
    let fenceReleasedDuringStop = null;
    const runnerCalls = [];
    const runner = async (args) => {
      runnerCalls.push(args.join(" "));
      const [op, unit] = args;
      if (op === "is-active") {
        const state = units[unit] ?? "inactive";
        return { ok: state === "active", code: state === "active" ? 0 : 3, stdout: `${state}\n` };
      }
      if (op === "reset-failed") return { ok: true, code: 0 };
      if (op === "start" && unit === "pi-hub@green") {
        if (units[unit] === "active") return { ok: true, code: 0 };
        greenChild = spawnProcess(c.entry, ["serve", "--port", String(c.ports.green), "--host", "127.0.0.1"], { ...c.env, PI_HUB_PORT: String(c.ports.green), PI_HUB_HOST: "127.0.0.1" }, path.join(c.root, "green.out.log"));
        units[unit] = "active";
        return { ok: true, code: 0 };
      }
      if (op === "stop" && unit === "pi-hub@green") {
        if (greenChild) { try { greenChild.kill("SIGTERM"); } catch { /* ignore */ } }
        units[unit] = "inactive";
        return { ok: true, code: 0 };
      }
      if (op === "stop" && unit === "pi-hub@blue") {
        const probe = acquireUpdateLock(c.configDir, { owner: "probe", env: c.env });
        lockDuringStop = probe.ok;
        if (probe.ok) releaseUpdateLock(probe.handle);
        try {
          switchLockMatchedDuringStop = Number.parseInt(fs.readFileSync(path.join(c.bgDir, ".switch.lock"), "utf8").trim(), 10) === process.pid;
        } catch {
          switchLockMatchedDuringStop = false;
        }
        fenceReleasedDuringStop = fenceState.released;
        try { c.oldHub.kill("SIGTERM"); } catch { /* ignore */ }
        units[unit] = "inactive";
        return { ok: true, code: 0 };
      }
      return { ok: true, code: 0 };
    };
    const fenceHook = async () => ({
      ok: true,
      release: async () => {
        fenceState.released = true;
      },
    });
    const r = await runHotUpdate(
      {
        updateId: "u-retire-order",
        targetVersion: "1.1.0",
        configDir: c.configDir,
        entry: c.entry,
        env: c.env,
        serviceMode: "systemd",
        systemctlImpl: runner,
        healthTimeoutMs: 4000,
        pollMs: 60,
        drainTimeoutMs: 500,
        canSwitch: async () => ({ ok: true, generation: "g1" }),
        acquireWriteFence: fenceHook,
        onPhase: (p, d) => events.push({ p, terminal: d.terminal, released: fenceState.released }),
      },
      { runInstall: c.installFrom(c.B), countConnections: () => 0 },
    );
    const j = readHotUpdateJournal(c.configDir, "u-retire-order");
    for (let i = 0; i < 40 && exists(`/proc/${c.oldHub.pid}`); i += 1) await sleep(50);
    const retry = acquireUpdateLock(c.configDir, { owner: "retry", env: c.env });
    if (retry.ok) releaseUpdateLock(retry.handle);
    const backupGone = !exists(path.join(c.configDir, "hotupdate", "backup", "package.json"));
    check(
      "清退旧色仍在更新/切换锁与写入栅栏内：stop blue 时不可取得锁、切换锁仍在、栅栏未释放",
      r.ok === true && r.phase === "succeeded" && r.terminal === true && journalEqReturn(j, r) && runnerCalls.includes("stop pi-hub@blue") && lockDuringStop === false && switchLockMatchedDuringStop && fenceReleasedDuringStop === false,
      JSON.stringify({ r, lockDuringStop, switchLockMatchedDuringStop, fenceReleasedDuringStop, runnerCalls }),
    );
    check(
      "清退后终态在栅栏释放之后发布，成功后清理备份并释放锁",
      r.drain?.drained === true && !events.some((e) => e.p === "succeeded" && !e.released) && events.some((e) => e.p === "succeeded" && e.released) && fenceState.released && backupGone && retry.ok === true && !exists(`/proc/${c.oldHub.pid}`) && fs.readFileSync(c.activeFile, "utf8").trim() === "green",
      JSON.stringify({ events, backupGone, retry: retry.ok }),
    );
  } finally {
    await cleanupCase(c);
  }
} catch (err) {
  check("清退事务时序未捕获异常", false, String(err?.stack ?? err));
}

try {
  const c = freshCase("bg-drain-front-broken");
  try {
    await setupBlueGreen(c);
    const marker = path.join(c.root, "green-broken.marker");
    c.env.FAKE_HUB_FAIL_FILE = marker;
    const fence = makeFence();
    const r = await runHotUpdate(
      {
        updateId: "u-drain-front-broken",
        targetVersion: "1.1.0",
        configDir: c.configDir,
        entry: c.entry,
        env: c.env,
        healthTimeoutMs: 500,
        pollMs: 50,
        drainTimeoutMs: 500,
        canSwitch: async () => ({ ok: true, generation: "g1" }),
        acquireWriteFence: fence.hook,
      },
      {
        runInstall: c.installFrom(c.B),
        countConnections: (port) => {
          if (port === c.ports.blue) fs.writeFileSync(marker, "broken-during-drain\n");
          return 0;
        },
      },
    );
    const disk = JSON.parse(fs.readFileSync(path.join(c.installDir, "package.json"), "utf8")).version;
    check(
      "排空期间入口变坏：不报成功，保留旧服务并回退可恢复版本 A",
      r.ok === false && r.phase === "rolled_back" && r.terminal === true && r.rollback?.restoredVersion === "1.0.0" && disk === "1.0.0" && fs.readFileSync(c.activeFile, "utf8").trim() === "blue" && exists(`/proc/${c.oldHub.pid}`) && fence.released === 1,
      JSON.stringify({ r, disk }),
    );
  } finally {
    await cleanupCase(c);
  }
} catch (err) {
  check("排空期间入口变坏未捕获异常", false, String(err?.stack ?? err));
}

try {
  const c = freshCase("reexec-host-preserve");
  try {
    const fixedPort = await freePort();
    c.env.PI_HUB_PORT = String(fixedPort);
    const oldHub = spawnProcess(
      c.entry,
      ["serve", "--port", String(fixedPort), "--host", "127.0.0.1"],
      { ...c.env, PI_HUB_PORT: String(fixedPort), PI_HUB_HOST: "127.0.0.1" },
      path.join(c.root, "old.out.log"),
    );
    const oh = await waitHealth(fixedPort, c.token, (b) => b.version === "1.0.0");
    if (!oh.ok) throw new Error("old reexec hub 起不来");
    const captured = [];
    const fence = makeFence();
    const probePort = await freePort();
    const probeSrv = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ ok: true, version: "1.1.0", installedVersion: "1.1.0", versionSkew: false, webAssetsVersion: "wb-1.1.0", webAssetsSkew: false, liveSessions: 0 }));
    });
    await new Promise((resolve, reject) => {
      probeSrv.once("error", reject);
      probeSrv.listen(probePort, "127.0.0.1", resolve);
    });
    let r;
    try {
      r = await runHotUpdate(
        {
          updateId: "u-reexec-host",
          targetVersion: "1.1.0",
          configDir: c.configDir,
          entry: c.entry,
          env: c.env,
          fixedPort,
          fixedHost: "0.0.0.0",
          probePort,
          healthTimeoutMs: 300,
          pollMs: 40,
          canSwitch: async () => ({ ok: true, generation: "h1" }),
          acquireWriteFence: fence.hook,
        },
        {
          runInstall: c.installFrom(c.B),
          spawnImpl: (_cmd, argv, opts) => {
            captured.push({ argv: argv.slice(), host: opts?.env?.PI_HUB_HOST ?? null });
            return { pid: 999999, unref() {} };
          },
        },
      );
    } finally {
      await new Promise((resolve) => probeSrv.close(resolve));
    }
    const fixedSpawns = captured.filter((x) => x.argv.includes(String(fixedPort)));
    check(
      "单实例 reexec 保留原前门/固定入口绑定（通配不降级），内部蓝绿回环规则不越界",
      fixedSpawns.length >= 1 && fixedSpawns.every((x) => x.host === "0.0.0.0" && x.argv[x.argv.indexOf("--host") + 1] === "0.0.0.0"),
      JSON.stringify({ r, captured }),
    );
  } finally {
    await cleanupCase(c);
  }
} catch (err) {
  check("单实例原绑定保留未捕获异常", false, String(err?.stack ?? err));
}

// 清理 B 留下的临时根（未被 case 清理到的）：扫描 TMP 下所有子根统一按 cmdline 清理
for (const name of fs.readdirSync(TMP)) {
  const root = path.join(TMP, name);
  await reapRoot(root);
}
try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  // ignore
}
console.log(failures === 0 ? "HOTUPDATE-NEGATIVE: OK" : `HOTUPDATE-NEGATIVE: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
