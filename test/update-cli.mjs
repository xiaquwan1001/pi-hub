#!/usr/bin/env node
/**
 * `pi-hub update` 家族单测（src/update-cache.mjs / src/update-install.mjs / src/cli/update.mjs）。
 *
 * 硬约束：**不联网、不 spawn 真进程、不碰真实 ~/.config**。
 *   · npm / GitHub 取数全部注入（fetchImpl / githubFetch）；
 *   · 时间全部注入（now / checkedAt），TTL 显式给；
 *   · 文件缓存落在 mktemp 目录；
 *   · 后台刷新注入 spawnImpl（只记录，不真的起 node）。
 * `PI_HUB_CONFIG_DIR` 在 import 业务模块之前就指向临时目录，避免 config.mjs 读真实配置。
 *
 * `--selftest`（形状照 `test/session-cwd-page.mjs`）：把 `src/` 复制到 tmp 后打 7 组坏补丁
 * （U1–U8 的 5 组 + 非交互 env 去掉 BatchMode / 超时不升级 SIGKILL），
 * 每组的判据断言必须变红；真实实现则必须全绿 —— 否则这些断言只是「恒真」。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELFTEST = process.argv.includes("--selftest");
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(TEST_DIR, "..", "src");
const PKG = path.resolve(TEST_DIR, "..", "package.json");
const HUB_ROOT = path.resolve(TEST_DIR, "..");

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-update-test-")));
process.env.PI_HUB_CONFIG_DIR = path.join(ROOT, "config");
delete process.env.PI_HUB_NO_UPDATE_CHECK;
delete process.env.PI_HUB_UPDATE_TTL_MS;

const {
  LOCAL_VERSION,
  cacheTtlMs,
  checkVersions,
  cliUpdateNotice,
  isFresh,
  readCache,
  updateCachePath,
  updateNoticeLine,
  writeCache,
} = await import("../src/update-cache.mjs");
const { criteriaLines, checkExitCode, updateCheckJson } = await import("../src/cli/update.mjs");
const { probeLiveSessions } = await import("../src/cli/shared.mjs");
const { installedVersionAt, installPrefixOf, linkedInstallOf, npmAtPrefix, npmEnvFor, npmPrefixOfEntry, pathShadowing, runUpdateCommand, whichPiHub } =
  await import("../src/update-install.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const tempDir = (name) => fs.realpathSync(fs.mkdtempSync(path.join(ROOT, `${name}-`)));
const env = { ...process.env };
const T0 = Date.parse("2026-06-01T00:00:00Z");
const HOUR = 60 * 60 * 1000;
const noFetch = async () => {
  throw new Error("测试里不许联网");
};
const fakeNpm = (version) => {
  const impl = async () => ({ ok: true, status: 200, json: async () => ({ version }) });
  impl.count = 0;
  const counted = async (...args) => {
    impl.count += 1;
    return impl(...args);
  };
  counted.count = () => impl.count;
  return counted;
};
const cacheRow = (over) => ({ checkedAt: T0, local: LOCAL_VERSION, npm: "0.0.1", github: null, updateCommand: "npm i -g pi-hub-server@latest", ...over });

// ---------- 缓存文件：回读 / 坏 JSON / 权限 ----------
{
  const dir = tempDir("cache");
  const data = cacheRow({ npm: "0.0.1" });
  check("writeCache 成功", writeCache(dir, data) === true);
  const back = readCache(dir);
  check("readCache 回读字段", back?.npm === "0.0.1" && back?.local === LOCAL_VERSION && back?.checkedAt === T0);
  if (process.platform === "win32") {
    // Windows 没有 POSIX 权限位（stat 一律 0o666），这条断言在那边没有意义：诚实 skip。
    console.log("SKIP 缓存文件权限 0600（Windows 无 POSIX 权限位）");
  } else {
    const mode = fs.statSync(updateCachePath(dir)).mode & 0o777;
    check("缓存文件权限 0600", mode === 0o600, mode.toString(8));
  }
  fs.writeFileSync(updateCachePath(dir), "{ this is not json");
  check("坏 JSON 缓存当没有（不抛）", readCache(dir) === null);
  check("不存在的目录读缓存 = null", readCache(path.join(dir, "nope")) === null);
}

// ---------- 热缓存：零网络，且 updateCommand 取自缓存 ----------
{
  const dir = tempDir("hot");
  writeCache(dir, cacheRow({ npm: "0.0.1", updateCommand: "git -C /src/pi-hub pull --ff-only" }));
  const fetchImpl = fakeNpm("999.0.0");
  const info = await checkVersions({ configDir: dir, now: () => T0 + 1000, ttlMs: HOUR, fetchImpl, githubFetch: noFetch });
  check("热缓存不联网（fetch 调用 0 次）", fetchImpl.count() === 0, `calls=${fetchImpl.count()}`);
  check("热缓存 stale=false", info.stale === false);
  check("热缓存 npm 来自文件", info.npm === "0.0.1");
  check("热缓存 updateCommand 来自文件", info.updateCommand === "git -C /src/pi-hub pull --ff-only");
  check("notes 结构 = {version, items}", typeof info.notes?.version === "string" && Array.isArray(info.notes?.items));
}

// ---------- 冷缓存 / --force：取数一次并写缓存 ----------
{
  const dir = tempDir("cold-force");
  const fetchImpl = fakeNpm("999.0.0");
  const info = await checkVersions({
    configDir: dir,
    now: () => T0,
    ttlMs: HOUR,
    fetchImpl,
    githubFetch: async () => ({ tag_name: "v999.0.0" }),
    env,
  });
  check("冷缓存取数一次", fetchImpl.count() === 1, `calls=${fetchImpl.count()}`);
  check("冷缓存 stale=true", info.stale === true);
  check("冷缓存 npm / github", info.npm === "999.0.0" && info.github === "999.0.0");
  check("同版本 publishChainBroken=false", info.publishChainBroken === false);
  check("冷缓存写盘", readCache(dir)?.npm === "999.0.0" && readCache(dir)?.checkedAt === T0);
  const forced = await checkVersions({ configDir: dir, now: () => T0 + 1, ttlMs: HOUR, force: true, fetchImpl, githubFetch: async () => null, env });
  check("force 忽略热缓存再取数", fetchImpl.count() === 2 && forced.stale === true, `calls=${fetchImpl.count()}`);
  check("GitHub 取不到只降级（github=null）", forced.github === null);
}

// ---------- 三态判据（用缓存注入，不联网）----------
{
  // ① npm 低于本地 → 已是最新
  const dir = tempDir("state-latest");
  writeCache(dir, cacheRow({ npm: "0.0.1" }));
  const info = await checkVersions({ configDir: dir, now: () => T0 + 1, ttlMs: HOUR, fetchImpl: noFetch, githubFetch: noFetch, env });
  const lines = criteriaLines(info);
  check("npm < 本地 → 已是最新", lines[0] === `已是最新 v${LOCAL_VERSION}`, lines[0]);
  check("npm < 本地 → --check 退出码 0", checkExitCode(info) === 0);
  check("npm < 本地 → 一行提示为 null", updateNoticeLine({ local: LOCAL_VERSION, npm: info.npm }) === null);

  // ② npm 高于本地 → 有新版（含可复制的升级入口）
  writeCache(dir, cacheRow({ npm: "999.0.0" }));
  const newer = await checkVersions({ configDir: dir, now: () => T0 + 1, ttlMs: HOUR, fetchImpl: noFetch, githubFetch: noFetch, env });
  const newerLines = criteriaLines(newer);
  check("npm > 本地 → 有新版", newerLines[0] === `有新版 v${LOCAL_VERSION} → v999.0.0；升级：pi-hub update`, newerLines[0]);
  check("npm > 本地 → --check 退出码 1", checkExitCode(newer) === 1);
  check("一行提示含「升级：pi-hub update」", /升级：pi-hub update/.test(updateNoticeLine({ local: LOCAL_VERSION, npm: newer.npm }) ?? ""));

  // ③ GitHub > npm → 发布链告警
  writeCache(dir, cacheRow({ npm: "999.0.0", github: "1000.0.0" }));
  const broken = await checkVersions({ configDir: dir, now: () => T0 + 1, ttlMs: HOUR, fetchImpl: noFetch, githubFetch: noFetch, env });
  check("GitHub > npm → publishChainBroken=true", broken.publishChainBroken === true);
  check("发布链告警出现在判据里", criteriaLines(broken).some((line) => line.includes("发布链告警") && line.includes("v1000.0.0") && line.includes("v999.0.0")));
  check("检查失败没有 npm → 退出码 2", checkExitCode({ local: LOCAL_VERSION, npm: null }) === 2);
}

// ---------- --check --json 结构 ----------
{
  const dir = tempDir("json");
  writeCache(dir, cacheRow({ npm: "999.0.0", github: "999.0.0" }));
  const info = await checkVersions({ configDir: dir, now: () => T0, ttlMs: HOUR, fetchImpl: noFetch, githubFetch: noFetch, env });
  const json = updateCheckJson(info);
  for (const key of ["local", "npm", "github", "publishChainBroken", "updateCommand", "checkedAt"]) {
    check(`--json 含 ${key}`, Object.prototype.hasOwnProperty.call(json, key));
  }
  check("--json checkedAt 是 ISO", /^\d{4}-\d{2}-\d{2}T/.test(json.checkedAt), json.checkedAt);
  check("--json notes 结构", typeof json.notes?.version === "string" && Array.isArray(json.notes?.items));
}

// ---------- CLI 一行提示：热缓存直接给；冷缓存不阻塞（spawn 后台刷新）----------
{
  const hotDir = tempDir("notice-hot");
  writeCache(hotDir, cacheRow({ npm: "999.0.0" }));
  const spawned = [];
  const hotLine = cliUpdateNotice({
    entry: "/fake/bin/pi-hub.mjs",
    configDir: hotDir,
    env,
    now: () => T0 + 1,
    ttlMs: HOUR,
    spawnImpl: (...args) => {
      spawned.push(args);
      return { unref() {} };
    },
  });
  check("热缓存提示一行（含升级入口）", /有新版 v.+ → v999\.0\.0/.test(hotLine ?? "") && /升级：pi-hub update/.test(hotLine ?? ""), hotLine ?? "null");
  check("热缓存不 spawn 后台刷新", spawned.length === 0);

  const coldDir = tempDir("notice-cold");
  const coldSpawned = [];
  let networkDuringNotice = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    networkDuringNotice += 1;
    throw new Error("测试里不许联网");
  };
  const coldLine = cliUpdateNotice({
    entry: "/fake/bin/pi-hub.mjs",
    configDir: coldDir,
    env,
    now: () => T0,
    ttlMs: HOUR,
    spawnImpl: (cmd, args, opts) => {
      coldSpawned.push({ cmd, args, opts, unrefed: false });
      return {
        unref() {
          coldSpawned[coldSpawned.length - 1].unrefed = true;
        },
      };
    },
  });
  globalThis.fetch = realFetch;
  check("冷缓存返回 null（本次不等待）", coldLine === null);
  check("冷缓存不联网", networkDuringNotice === 0, `fetch calls=${networkDuringNotice}`);
  check("冷缓存 spawn 一次后台刷新", coldSpawned.length === 1);
  const spawnedCall = coldSpawned[0] ?? { args: [], opts: {}, unrefed: false };
  check("后台刷新用当前 node", spawnedCall.cmd === process.execPath);
  check("后台刷新 argv = <entry> update --refresh-cache", spawnedCall.args.join(" ") === "/fake/bin/pi-hub.mjs update --refresh-cache", spawnedCall.args.join(" "));
  check("后台刷新 detached + stdio ignore", spawnedCall.opts.detached === true && spawnedCall.opts.stdio === "ignore");
  check("后台刷新 unref（父进程不等它）", spawnedCall.unrefed === true);

  const suppressed = cliUpdateNotice({
    entry: "/fake/bin/pi-hub.mjs",
    configDir: coldDir,
    env: { ...env, PI_HUB_NO_UPDATE_CHECK: "1" },
    spawnImpl: () => coldSpawned.push({ args: [], opts: {} }),
  });
  check("PI_HUB_NO_UPDATE_CHECK=1 → null 且不 spawn", suppressed === null && coldSpawned.length === 1);
}

// ---------- 刷新失败：也落冷却标记，冷却期内不再 spawn ----------
{
  const dir = tempDir("fail-cooldown");
  const boom = async () => {
    throw new Error("network down");
  };
  let threw = null;
  try {
    await checkVersions({ configDir: dir, now: () => T0, ttlMs: HOUR, fetchImpl: boom, githubFetch: noFetch, env });
  } catch (err) {
    threw = err;
  }
  const cache = readCache(dir);
  check("取数失败仍抛错（调用方按 exit 2 处理）", threw !== null);
  check("取数失败落冷却标记（npm=null + error）", cache?.npm === null && cache?.checkedAt === T0 && typeof cache?.error === "string", JSON.stringify(cache));
  check("失败标记 1 h 内算新鲜", isFresh(cache, { now: T0 + 1000, ttlMs: HOUR }) === true);
  const fetchImpl = fakeNpm("999.0.0");
  const info = await checkVersions({ configDir: dir, now: () => T0 + 1000, ttlMs: HOUR, fetchImpl, githubFetch: noFetch, env });
  check("冷却期内不再取数（fetch 调用 0 次）", fetchImpl.count() === 0 && info.npm === null, `calls=${fetchImpl.count()}`);
  const spawned = [];
  const line = cliUpdateNotice({
    entry: "/fake/bin/pi-hub.mjs",
    configDir: dir,
    env,
    now: () => T0 + 1000,
    ttlMs: HOUR,
    spawnImpl: () => {
      spawned.push(1);
      return { unref() {} };
    },
  });
  check("失败冷却期内 cliUpdateNotice 不 spawn、返回 null", line === null && spawned.length === 0, `spawned=${spawned.length}`);
}

// ---------- TTL ----------
{
  check("isFresh：1 h 内新鲜", isFresh({ checkedAt: T0, npm: "1.0.0" }, { now: T0 + HOUR - 1, ttlMs: HOUR }) === true);
  check("isFresh：超过 1 h 过期", isFresh({ checkedAt: T0, npm: "1.0.0" }, { now: T0 + HOUR, ttlMs: HOUR }) === false);
  check("isFresh：缺 npm 当过期", isFresh({ checkedAt: T0 }, { now: T0, ttlMs: HOUR }) === false);
  check("PI_HUB_UPDATE_TTL_MS 覆盖 TTL", cacheTtlMs({ PI_HUB_UPDATE_TTL_MS: "1234" }) === 1234 && cacheTtlMs({}) === HOUR);
}

// ---------- PATH 影子（两个不同目录的伪安装）----------
{
  const makePrefix = (name, version) => {
    const prefix = path.join(tempDir(name), "node_modules", "pi-hub-server");
    fs.mkdirSync(path.join(prefix, "bin"), { recursive: true });
    fs.writeFileSync(path.join(prefix, "package.json"), JSON.stringify({ name: "pi-hub-server", version }));
    fs.writeFileSync(path.join(prefix, "bin", "pi-hub.mjs"), "#!/usr/bin/env node\n");
    return { prefix: fs.realpathSync(prefix), entry: path.join(fs.realpathSync(prefix), "bin", "pi-hub.mjs") };
  };
  const current = makePrefix("shadow-a", "0.21.0");
  const other = makePrefix("shadow-b", "0.17.6");
  check("installPrefixOf = <entry>/../..", installPrefixOf(current.entry) === current.prefix);
  check("installedVersionAt 读对的 package.json", installedVersionAt(current.entry) === "0.21.0");
  check("installedVersionAt 读不到 = null", installedVersionAt(path.join(ROOT, "nope", "bin", "pi-hub.mjs")) === null);
  const shadow = pathShadowing({ entry: current.entry, commandPath: other.entry });
  check("pathShadowing 识别「不是同一份」", shadow.same === false);
  check("pathShadowing 报出两边版本", shadow.entryVersion === "0.21.0" && shadow.effectiveVersion === "0.17.6");
  check("pathShadowing 报出两边前缀", shadow.runningFrom === current.prefix && shadow.effectiveFrom === other.prefix);
  const self = pathShadowing({ entry: current.entry, commandPath: current.entry });
  check("pathShadowing 同一份 = same", self.same === true);
  check("pathShadowing 没有 pi-hub = same false", pathShadowing({ entry: current.entry, commandPath: null }).same === false);

  const binDir = fs.realpathSync(fs.mkdtempSync(path.join(ROOT, "pathbin-")));
  fs.writeFileSync(path.join(binDir, "pi-hub"), "#!/bin/sh\n");
  check("whichPiHub 扫 PATH", whichPiHub({ env: { PATH: `/nonexistent${path.delimiter}${binDir}` } }) === path.join(binDir, "pi-hub"));
  check("whichPiHub 找不到 = null", whichPiHub({ env: { PATH: "/nonexistent" } }) === null);
}

// ---------- 升级命令：成功 / 失败原样退出码 / 硬超时 ----------
{
  const fakeChild = ({ code = 0, signal = null, closeAfter = 0, never = false, closeOnKill = false } = {}) => {
    const listeners = new Map();
    const child = {
      killed: null,
      on(event, fn) {
        listeners.set(event, fn);
        return child;
      },
      kill(sig) {
        child.killed = sig;
        // 真 spawn 的 SIGKILL 之后一定会来 close；用 fake 复现这个顺序。
        if (closeOnKill) setTimeout(() => listeners.get("close")?.(null, sig), 0);
      },
    };
    if (!never) setTimeout(() => listeners.get("close")?.(code, signal), closeAfter);
    return child;
  };
  const okRun = await runUpdateCommand({ spawnImpl: () => fakeChild({ code: 0, closeAfter: 1 }), timeoutMs: 500, stdio: "ignore" });
  check("升级命令成功 = {ok:true, exitCode:0}", okRun.ok === true && okRun.exitCode === 0 && okRun.timedOut === false);
  const failRun = await runUpdateCommand({ spawnImpl: () => fakeChild({ code: 7, closeAfter: 1 }), timeoutMs: 500, stdio: "ignore" });
  check("升级命令失败 = ok:false + 原样 exitCode", failRun.ok === false && failRun.exitCode === 7);
  const killed = [];
  const timeoutRun = await runUpdateCommand({
    spawnImpl: () => {
      const child = fakeChild({ never: true, closeOnKill: true });
      killed.push(child);
      return child;
    },
    timeoutMs: 20,
    stdio: "ignore",
  });
  check("超时返回 {ok:false, timedOut:true}", timeoutRun.ok === false && timeoutRun.timedOut === true);
  check("超时先发 SIGTERM（closeOnKill 子进程收到即退，不再升级 SIGKILL）", killed[0]?.killed === "SIGTERM", String(killed[0]?.killed));
  const spawnError = await runUpdateCommand({
    spawnImpl: () => {
      throw new Error("ENOENT npm");
    },
    timeoutMs: 500,
    stdio: "ignore",
  });
  check("spawn 抛错不炸 = ok:false", spawnError.ok === false && /ENOENT/.test(spawnError.error ?? ""));
}

// ---------- R4 用户问题①：显式 update/--check 不许吃热缓存的否定结论 ----------
{
  // U-A：热缓存说「没有新版」（1 h 内），但显式命令必须现在查一次。
  const dir = tempDir("explicit-force");
  writeCache(dir, cacheRow({ checkedAt: T0, local: LOCAL_VERSION, npm: "0.23.1", github: "0.23.2" }));
  const fetchImpl = fakeNpm("999.0.0");
  const info = await checkVersions({
    configDir: dir,
    now: () => T0 + 1000,
    ttlMs: HOUR,
    force: true,
    fetchImpl,
    githubFetch: async () => ({ tag_name: "v999.0.0" }),
    env,
  });
  check("U-A 显式命令绕过热缓存（真实取数 1 次）", fetchImpl.count() === 1, `calls=${fetchImpl.count()}`);
  check("U-A npm 字段来自真实取数而不是缓存", info.npm === "999.0.0", `npm=${info.npm}`);
  check("U-A 判据报出可安装新版", /^有新版/.test(criteriaLines(info)[0] ?? ""), criteriaLines(info)[0]);
  // CLI 两条显式路径（checkOnly / upgrade）都必须是 force，否则用户敲 update 仍然读旧结论。
  const cliSrc = fs.readFileSync(new URL("../src/cli/update.mjs", import.meta.url), "utf8");
  check(
    "U-A cli/update.mjs 两条显式路径都走 force",
    (cliSrc.match(/loadVersions\(ctx, \{ force: true \}\)/g) ?? []).length >= 2,
    `matches=${(cliSrc.match(/loadVersions\(ctx, \{ force: true \}\)/g) ?? []).length}`,
  );

  // U-B：缓存 local 与本机版本不一致（升级后残留）⇒ 缓存整体作废，必须重新取数。
  const staleLocalDir = tempDir("stale-local");
  writeCache(staleLocalDir, cacheRow({ checkedAt: T0, local: "0.0.0-old", npm: "0.0.0-old", github: null }));
  check("U-B readCache 丢弃 local 失配的缓存", readCache(staleLocalDir) === null);
  const staleLocalFetch = fakeNpm("0.23.2");
  const staleLocalInfo = await checkVersions({
    configDir: staleLocalDir,
    now: () => T0 + 1000,
    ttlMs: HOUR,
    fetchImpl: staleLocalFetch,
    githubFetch: async () => null,
    env,
  });
  check("U-B local 失配 ⇒ 重新取数", staleLocalFetch.count() === 1 && staleLocalInfo.npm === "0.23.2", `calls=${staleLocalFetch.count()} npm=${staleLocalInfo.npm}`);
  check("U-B local 失配 ⇒ stale=true（不是热缓存命中）", staleLocalInfo.stale === true);

  // U-C：force 刷新不许写坏 0600/0700（--check 仍只动缓存文件）。
  if (process.platform !== "win32") {
    const permDir = tempDir("force-perm");
    const fetchImpl2 = fakeNpm("0.23.2");
    await checkVersions({ configDir: permDir, now: () => T0, ttlMs: HOUR, force: true, fetchImpl: fetchImpl2, githubFetch: async () => null, env });
    const dirMode = fs.statSync(permDir).mode & 0o777;
    const fileMode = fs.statSync(updateCachePath(permDir)).mode & 0o777;
    check("U-C force 刷新后目录 0700", dirMode === 0o700, dirMode.toString(8));
    check("U-C force 刷新后缓存文件 0600", fileMode === 0o600, fileMode.toString(8));
  }

  // U-D：网络失败时回退到缓存，并明确说「用的是 x 分钟前的缓存」（不许静默当已最新）。
  const fallbackDir = tempDir("fallback");
  writeCache(fallbackDir, cacheRow({ checkedAt: T0, local: LOCAL_VERSION, npm: "0.23.2", github: "0.23.2" }));
  const fallbackInfo = await checkVersions({
    configDir: fallbackDir,
    now: () => T0 + 37 * 60 * 1000,
    ttlMs: HOUR,
    force: true,
    fetchImpl: async () => {
      throw new Error("network down");
    },
    githubFetch: noFetch,
    env,
  });
  check("U-D 网络失败回退缓存（npm 仍来自旧缓存）", fallbackInfo.npm === "0.23.2" && fallbackInfo.fromCacheOnError === true, JSON.stringify({ npm: fallbackInfo.npm, fromCacheOnError: fallbackInfo.fromCacheOnError }));
  const fallbackLines = criteriaLines(fallbackInfo);
  check("U-D 判据明说用的是几分钟前的缓存", fallbackLines.some((line) => /用的是 37 分钟前的缓存/.test(line)), fallbackLines.join(" | "));
  check("U-D 回退不清空缓存（不写 npm:null）", readCache(fallbackDir)?.npm === "0.23.2");
}

// ---------- 多前缀：按安装前缀取 npm / 识别开发检出（F5）----------
{
  const root = tempDir("prefixes");
  const npmPrefix = path.join(root, "installation");
  fs.mkdirSync(path.join(npmPrefix, "bin"), { recursive: true });
  fs.writeFileSync(path.join(npmPrefix, "bin", "npm"), "#!/bin/sh\n");
  const pkgDir = path.join(npmPrefix, "lib", "node_modules", "pi-hub-server");
  fs.mkdirSync(path.join(pkgDir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ version: "0.23.2" }));
  fs.writeFileSync(path.join(pkgDir, "bin", "pi-hub.mjs"), "#!/usr/bin/env node\n");
  const entry = path.join(pkgDir, "bin", "pi-hub.mjs");
  check("npmAtPrefix 找到前缀内 npm", npmAtPrefix(npmPrefix) === path.join(npmPrefix, "bin", "npm"));
  check("npmAtPrefix 不存在 = null", npmAtPrefix(path.join(root, "nope")) === null);

  // 回归（2026-12-10 实测）：<prefix>/bin/npm 的 shebang 是 `#!/usr/bin/env node`，npm 的
  // globalPrefix 跟「跑它的那个 node」走 —— 只用前缀 npm 而不同时前置前缀 node，包装进另一套前缀。
  fs.writeFileSync(path.join(npmPrefix, "bin", "node"), "#!/bin/sh\n");
  const baseEnv = { PATH: ["__PREFIX__", "/usr/local/bin", "/usr/bin"].join(path.delimiter).split("__PREFIX__").join(path.join(root, "othernode", "bin")) };
  const withNode = npmEnvFor(npmPrefix, baseEnv);
  check("npmEnvFor 把 <prefix>/bin 放到 PATH 最前", withNode.PATH.split(path.delimiter)[0] === path.join(npmPrefix, "bin"), withNode.PATH);
  check("npmEnvFor 不动原 env（不可变）", baseEnv.PATH.split(path.delimiter)[0] !== path.join(npmPrefix, "bin"));
  check("npmEnvFor 已在最前时不重复追加",
    npmEnvFor(npmPrefix, { PATH: [path.join(npmPrefix, "bin"), "/usr/bin"].join(path.delimiter) }).PATH === [path.join(npmPrefix, "bin"), "/usr/bin"].join(path.delimiter));
  fs.rmSync(path.join(npmPrefix, "bin", "node"));
  check("npmEnvFor 前缀内没有 node ⇒ 原样返回（不做假动作）", npmEnvFor(npmPrefix, baseEnv) === baseEnv);
  check("npmEnvFor 无前缀 ⇒ 原样返回", npmEnvFor(null, baseEnv) === baseEnv);
  check("npmPrefixOfEntry 由 lib/node_modules 反推 npm 前缀", npmPrefixOfEntry(entry) === npmPrefix, String(npmPrefixOfEntry(entry)));
  check("linkedInstallOf：registry 安装不是开发检出", linkedInstallOf(entry).linked === false, JSON.stringify(linkedInstallOf(entry)));

  const gitRepo = path.join(root, "pi-hub");
  fs.mkdirSync(path.join(gitRepo, "bin"), { recursive: true });
  fs.writeFileSync(path.join(gitRepo, "bin", "pi-hub.mjs"), "#!/usr/bin/env node\n");
  const linkPath = path.join(root, "bin", "pi-hub");
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  fs.symlinkSync(path.join(gitRepo, "bin", "pi-hub.mjs"), linkPath);
  const linked = linkedInstallOf(linkPath);
  check("linkedInstallOf：npm link/符号链接识别为开发检出", linked.linked === true && /符号链接/.test(linked.reason ?? ""), JSON.stringify(linked));
  check("linkedInstallOf：Git 检出目录（无 node_modules 布局）也识别", linkedInstallOf(path.join(gitRepo, "bin", "pi-hub.mjs")).linked === true);
  check("linkedInstallOf：空路径不抛 = 未链接", linkedInstallOf(null).linked === false);
}

// ==========================================================================
// cli-update-r1（U-1）：P1 前缀只确认一次 / P2 明细带 pid / P3 先重建后继续 / P4 changelog 在 update 时
// 断言与坏样本共用一份：`runUAssertions(impl)` 只吃掉 impl 上的模块与源码文本。
// ==========================================================================

/** 读一份 `src/`（真实或坏样本副本）的模块与源码：纯函数断言吃模块，接线断言吃源码文本。 */
async function implFrom(srcDir) {
  const load = (rel) => import(pathToFileURL(path.join(srcDir, rel)).href);
  return {
    update: await load("cli/update.mjs"),
    shared: await load("cli/shared.mjs"),
    updateSrc: fs.readFileSync(path.join(srcDir, "cli", "update.mjs"), "utf8"),
    sharedSrc: fs.readFileSync(path.join(srcDir, "cli", "shared.mjs"), "utf8"),
    cacheSrc: fs.readFileSync(path.join(srcDir, "update-cache.mjs"), "utf8"),
    helpSrc: fs.readFileSync(path.join(srcDir, "help-text.mjs"), "utf8"),
    install: await load("update-install.mjs"),
    control: await load("cli-control.mjs"),
  };
}

const collect = () => {
  const logs = [];
  return { logs, log: (line) => logs.push(String(line)), error: (line) => logs.push(String(line)) };
};

/** 双前缀现场（纯函数直测用；与真机两次 node 前缀的店一个形状）。 */
const PREFIX_BASE = {
  installPrefix: "/opt/node/lib/node_modules/pi-hub-server",
  currentVersion: "0.48.0",
  installNpmPrefix: "/opt/node",
  pathNpm: "/usr/bin/npm",
  pathNpmPrefix: "/usr",
  pathNpmVersion: "10.5.0",
  installNpmVersion: "10.9.0",
  prefixNpm: "/opt/node/bin/npm",
  prefixBin: "/opt/node/bin",
  commandLabel: "/opt/node/bin/npm i -g pi-hub-server@latest",
  prependsPath: true,
};

/** 假 hub：`/v1/health` 报 live 数，`/v1/sessions` 按跟数决定回什么形状。 */
function startFakeHub({ live = 6, sessions }) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const send = (status, body) => {
      const text = JSON.stringify(body);
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    };
    if (url.pathname === "/v1/health") return send(200, { ok: true, version: "0.48.0", liveSessions: live, listen: { host: "127.0.0.1", port: server.address().port } });
    if (url.pathname === "/v1/sessions") return sessions(send);
    return send(404, { error: { message: "no route", code: "no_route" } });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })));
}

async function runUAssertions(impl) {
  const { update, shared } = impl;
  const results = [];
  const add = async (name, fn) => {
    try {
      const value = await fn();
      results.push({ name, ok: value === true, detail: value === true ? "" : String(value) });
    } catch (err) {
      results.push({ name, ok: false, detail: err?.message ?? String(err) });
    }
  };

  // ---------- U1：首次确认 + 以后默认不提醒 ----------
  await add("U1 首次（无 ack）打完整前缀块（含双前缀告警 + PATH 前置原因）", () => {
    const notice = update.prefixNoticeLines({ ...PREFIX_BASE, ack: null });
    const text = notice.lines.join("\n");
    assert.equal(notice.full, true);
    assert.equal(notice.lines.length, 4, text);
    assert.match(text, /⚠ PATH 上的 npm：\/usr\/bin\/npm/);
    assert.match(text, /npm 的全局前缀跟跑它的 node 走/);
    assert.match(notice.lines[3], /^安装前缀 \/opt\/node\/lib\/node_modules\/pi-hub-server（当前 v0\.48\.0）$/);
    return true;
  });
  await add("U1 第二次（ack 命中同一前缀）只留 1 行，不再讲前缀细节", () => {
    const single = { ...PREFIX_BASE, pathNpm: "/opt/node/bin/npm", pathNpmPrefix: PREFIX_BASE.installNpmPrefix };
    const notice = update.prefixNoticeLines({ ...single, ack: { prefix: single.installPrefix, npmPath: "/opt/node/bin/npm", at: "2026-12-14T00:00:00.000Z" } });
    assert.equal(notice.full, false);
    assert.equal(notice.lines.length, 1, notice.lines.join(" | "));
    assert.match(notice.lines[0], /^安装前缀 .+（当前 v0\.48\.0）$/);
    assert.doesNotMatch(notice.lines.join("\n"), /npm 的全局前缀跟跑它的 node 走/);
    return true;
  });
  await add("U1 换了前缀（ack.prefix 不同）⇒ 重新讲全", () => {
    const notice = update.prefixNoticeLines({ ...PREFIX_BASE, ack: { prefix: "/opt/other/lib/node_modules/pi-hub-server" } });
    assert.equal(notice.full, true);
    assert.equal(notice.lines.length, 4);
    return true;
  });
  await add("U1 --verbose / PI_HUB_UPDATE_VERBOSE=1 时 ack 命中仍给完整块", () => {
    const base = { ...PREFIX_BASE, ack: { prefix: PREFIX_BASE.installPrefix } };
    const verbose = update.prefixNoticeLines({ ...base, verbose: true });
    assert.equal(verbose.full, true);
    assert.equal(verbose.lines.length, 4);
    return true;
  });
  await add("U1 ack 文件 roundtrip（0600）、坏 JSON/缺 prefix 当没确认过", () => {
    const dir = tempDir("ack-roundtrip");
    assert.equal(update.readPrefixAck(dir), null);
    assert.equal(update.writePrefixAck(dir, { prefix: "/opt/node", npmPath: "/usr/bin/npm", at: "2026-12-14T00:00:00.000Z" }), true);
    const back = update.readPrefixAck(dir);
    assert.equal(back.prefix, "/opt/node");
    assert.equal(back.npmPath, "/usr/bin/npm");
    if (process.platform !== "win32") assert.equal(fs.statSync(update.prefixAckPath(dir)).mode & 0o777, 0o600);
    fs.writeFileSync(update.prefixAckPath(dir), "{ not json");
    assert.equal(update.readPrefixAck(dir), null);
    fs.writeFileSync(update.prefixAckPath(dir), JSON.stringify({ at: "x" }));
    assert.equal(update.readPrefixAck(dir), null);
    return true;
  });
  await add("U1 WIRING：upgrade 真的读 ack（否则第二次仍打全量）", () => {
    assert.ok(impl.updateSrc.includes("ack: readPrefixAck(ctx.CONFIG_DIR)"), "upgrade 没有读 update-prefix-ack.json");
    assert.ok(impl.updateSrc.includes('process.env.PI_HUB_UPDATE_VERBOSE === "1"'), "没有 PI_HUB_UPDATE_VERBOSE 逃逸口");
    return true;
  });

  // ---------- U2：ack 命中但 PATH 上的 npm 是另一套 ⇒ 仍要一行告警 ----------
  await add("U2 ack 命中 + 双前缀 ⇒ 单行告警不藏", () => {
    const notice = update.prefixNoticeLines({ ...PREFIX_BASE, ack: { prefix: PREFIX_BASE.installPrefix } });
    assert.equal(notice.full, false);
    assert.equal(notice.lines.length, 2, notice.lines.join(" | "));
    assert.match(notice.lines[1], /⚠ PATH 上的 npm 属于另一套前缀 \/usr/);
    return true;
  });
  await add("U2 ack 命中且前缀一致 ⇒ 不掺告警（只有一行）", () => {
    const notice = update.prefixNoticeLines({ ...PREFIX_BASE, pathNpmPrefix: PREFIX_BASE.installNpmPrefix, ack: { prefix: PREFIX_BASE.installPrefix } });
    assert.equal(notice.lines.length, 1, notice.lines.join(" | "));
    return true;
  });

  // ---------- U3：取消不写 ack ----------
  await add("U3 答 n ⇒ proceed=false + code=1，且没有任何 ack 落盘", async () => {
    const dir = tempDir("ack-cancel");
    const out = collect();
    const gate = await update.confirmUpgrade({ liveCount: 2, resumeDefault: { kind: "none", value: null, source: null }, yes: false, isTTY: true, ask: async () => "n", out });
    assert.equal(gate.proceed, false);
    assert.equal(gate.code, 1);
    assert.equal(update.readPrefixAck(dir), null);
    assert.ok(out.logs.some((line) => line.includes("已取消")), out.logs.join(" | "));
    return true;
  });
  await add("U3 WIRING：写 ack 在确认闸门之后（提前写 = 取消也会记下）", () => {
    const gateIdx = impl.updateSrc.indexOf("const gate = await confirmUpgrade");
    const ackIdx = impl.updateSrc.indexOf("writePrefixAck(ctx.CONFIG_DIR");
    assert.ok(gateIdx > 0 && ackIdx > gateIdx, `gate=${gateIdx} ackWrite=${ackIdx}`);
    return true;
  });

  // ---------- U4：明细带 pid ----------
  await add("U4 三条 live 会话 ⇒ 3 行，各带 pid 且 id/title 一一对应", () => {
    const rows = [
      { id: "11111111-aaaa", title: "重构登录", streaming: true, pid: 4242 },
      { id: "22222222-bbbb", title: "修 CI", streaming: false, pid: 4343 },
      { id: "33333333-cccc", title: null, streaming: false, pid: 4444 },
    ];
    const lines = shared.liveSessionLines(rows, { count: 3 });
    assert.equal(lines.length, 3);
    assert.equal(lines[0], "  · 11111111  重构登录（正在生成）  pid 4242");
    assert.equal(lines[1], "  · 22222222  修 CI  pid 4343");
    assert.equal(lines[2], "  · 33333333  （未命名）  pid 4444");
    return true;
  });
  await add("U4 没有 pid 就整段省略（绝不印 pid null）", () => {
    const lines = shared.liveSessionLines([{ id: "x1", title: "t", pid: null }, { id: "x2", title: "u" }]);
    assert.equal(lines[0], "  · x1  t");
    assert.equal(lines[1], "  · x2  u");
    assert.ok(lines.every((line) => !/pid/.test(line)));
    return true;
  });

  // ---------- U5：rows 空而 count>0 ⇒ 一行兜底（用户踩到的就是这里）----------
  await add("U5 rows 空 + count>0 ⇒ 一行兜底（带原因），不静默留白", () => {
    const lines = shared.liveSessionLines([], { count: 6, reason: "HTTP 401" });
    assert.equal(lines.length, 1);
    assert.equal(lines[0], "  · （取不到会话明细：HTTP 401）");
    assert.equal(shared.liveSessionLines([], { count: 0 }).length, 0);
    assert.equal(shared.liveSessionLines([], { count: 6 }).length, 1);
    return true;
  });
  await add("U5 probeLiveSessions 遇 401 ⇒ rows 空 + reason 说清 HTTP 401", async () => {
    const hub = await startFakeHub({ live: 6, sessions: (send) => send(401, { error: { code: "unauthorized", message: "bad token" } }) });
    try {
      const live = await probeLiveSessions({ port: hub.port, token: "wrong" });
      assert.equal(live.count, 6);
      assert.equal(live.rows.length, 0);
      assert.match(live.reason ?? "", /HTTP 401/);
      assert.equal(shared.liveSessionLines(live.rows, { count: live.count, reason: live.reason })[0], "  · （取不到会话明细：HTTP 401）");
    } finally {
      hub.server.close();
    }
    return true;
  });
  await add("U5/P2 真 hub 形状：`?live=1` 的行没有 live 字段也要被收下（这就是用户看到空明细的根因）", async () => {
    const rows = [
      { id: "aaaaaaaa-1", name: "甲会话", status: "idle", pid: 5151 },
      { id: "bbbbbbbb-2", name: null, status: "running", pid: 5252 },
    ];
    const hub = await startFakeHub({ live: 2, sessions: (send) => send(200, { sessions: rows, total: rows.length, truncated: false, live: true }) });
    try {
      const live = await probeLiveSessions({ port: hub.port, token: "t" });
      assert.equal(live.rows.length, 2, JSON.stringify(live));
      assert.deepEqual(live.rows.map((r) => r.pid), [5151, 5252]);
      const lines = shared.liveSessionLines(live.rows, { count: live.count, reason: live.reason });
      assert.match(lines[1], /^ {2}· bbbbbbbb {2}（未命名）（正在生成） {2}pid 5252$/);
    } finally {
      hub.server.close();
    }
    return true;
  });

  // ---------- U6：先问重建，再问继续 ----------
  await add("U6 无显式默认 + live>0 ⇒ 第一个问题是重建、第二个是继续；答 n ⇒ resume=false", async () => {
    const out = collect();
    const asked = [];
    const gate = await update.confirmUpgrade({
      liveCount: 2,
      resumeDefault: { kind: "none", value: null, source: null },
      yes: false,
      isTTY: true,
      ask: async (question) => {
        asked.push(question);
        return asked.length === 1 ? "n" : "y";
      },
      out,
    });
    assert.equal(update.RESUME_PROMPT, "重启后是否重建这些会话？[y/N] ");
    assert.equal(update.CONTINUE_PROMPT, "继续？[y/N] ");
    assert.deepEqual(asked, [update.RESUME_PROMPT, update.CONTINUE_PROMPT], asked.join(" | "));
    assert.equal(gate.proceed, true);
    assert.equal(gate.resume, false);
    assert.ok(out.logs.some((line) => line.includes("重启后不会重建这些会话")), out.logs.join(" | "));
    return true;
  });
  await add("U6 第一个问题答 y ⇒ resume=true", async () => {
    const asked = [];
    const gate = await update.confirmUpgrade({ liveCount: 1, yes: false, isTTY: true, ask: async (q) => (asked.push(q), "y"), out: collect() });
    assert.deepEqual(asked, [update.RESUME_PROMPT, update.CONTINUE_PROMPT]);
    assert.equal(gate.resume, true);
    return true;
  });
  await add("U6 继续答 n ⇒ proceed=false（升不进去）", async () => {
    const asked = [];
    const gate = await update.confirmUpgrade({ liveCount: 1, yes: false, isTTY: true, ask: async (q) => (asked.push(q), "n"), out: collect() });
    assert.deepEqual(asked, [update.RESUME_PROMPT, update.CONTINUE_PROMPT]);
    assert.equal(gate.proceed, false);
    assert.equal(gate.code, 1);
    return true;
  });
  await add("U6 WIRING：闸门的答案直接进 writeRestartIntent", () => {
    assert.match(impl.updateSrc, /restartAfterUpgrade\(ctx, .*resume: gate\.resume, selection \}\)/);
    assert.match(impl.updateSrc, /writeRestartIntent\(ctx\.CONFIG_DIR, \{[\s\S]*?resume,[\s\S]*?resumeSessions: selection\?\.resumeSessions/);
    return true;
  });

  // ---------- U7：有显式默认不问；非 TTY / --yes 不问 ----------
  await add("U7 --resume ⇒ 不问重建，只回显来源", async () => {
    const out = collect();
    const asked = [];
    const gate = await update.confirmUpgrade({ liveCount: 2, resumeDefault: { kind: "explicit", value: true, source: "--resume" }, yes: false, isTTY: true, ask: async (q) => (asked.push(q), "y"), out });
    assert.deepEqual(asked, [update.CONTINUE_PROMPT], asked.join(" | "));
    assert.ok(out.logs.some((line) => line.includes("将重建这些会话（来源 --resume）")), out.logs.join(" | "));
    assert.equal(gate.resume, true);
    return true;
  });
  await add("U7 --no-resume ⇒ 不问重建，回显不重建 + 来源", async () => {
    const out = collect();
    const asked = [];
    const gate = await update.confirmUpgrade({ liveCount: 2, resumeDefault: { kind: "explicit", value: false, source: "--no-resume" }, yes: false, isTTY: true, ask: async (q) => (asked.push(q), "y"), out });
    assert.deepEqual(asked, [update.CONTINUE_PROMPT]);
    assert.ok(out.logs.some((line) => line.includes("不重建这些会话（来源 --no-resume）")));
    assert.equal(gate.resume, false);
    return true;
  });
  await add("U7 --yes ⇒ 两条都不问，取显式默认", async () => {
    const asked = [];
    const gate = await update.confirmUpgrade({ liveCount: 2, resumeDefault: { kind: "explicit", value: true, source: "settings.json" }, yes: true, isTTY: false, ask: async (q) => (asked.push(q), ""), out: collect() });
    assert.deepEqual(asked, []);
    assert.equal(gate.proceed, true);
    assert.equal(gate.resume, true);
    return true;
  });
  await add("U10 --no-restart ⇒ 不问重建（只是不重启，开关不生效），仍问继续", async () => {
    const out = collect();
    const asked = [];
    const gate = await update.confirmUpgrade({
      liveCount: 2,
      resumeDefault: { kind: "none", value: null, source: null },
      yes: false,
      isTTY: true,
      noRestart: true,
      ask: async (q) => (asked.push(q), "y"),
      out,
    });
    assert.deepEqual(asked, [update.CONTINUE_PROMPT], asked.join(" | "));
    assert.ok(out.logs.some((line) => line.includes("--no-restart：本次不重启 hub")), out.logs.join(" | "));
    assert.equal(gate.proceed, true);
    assert.equal(gate.resume, null, "--no-restart 下不该有重建意图");
    return true;
  });
  await add("U10 --no-restart + --yes ⇒ 一条不问、不写重建意图", async () => {
    const asked = [];
    const gate = await update.confirmUpgrade({ liveCount: 3, yes: true, isTTY: false, noRestart: true, ask: async (q) => (asked.push(q), ""), out: collect() });
    assert.deepEqual(asked, []);
    assert.equal(gate.proceed, true);
    assert.equal(gate.resume, null);
    return true;
  });
  await add("U7 非 TTY 无 --yes ⇒ 一条都不问且 proceed=false/code=1（旧行为不变）", async () => {
    const asked = [];
    const gate = await update.confirmUpgrade({ liveCount: 3, yes: false, isTTY: false, ask: async (q) => (asked.push(q), "y"), out: collect() });
    assert.deepEqual(asked, []);
    assert.equal(gate.proceed, false);
    assert.equal(gate.code, 1);
    return true;
  });
  await add("U7 resolveResumeDefault：flag > env > settings（并给出 source）", () => {
    const ctxOf = (args) => ({ has: (name) => args.includes(name), CONFIG_DIR: tempDir(`resume-${args.join("") || "none"}`) });
    assert.deepEqual(update.resolveResumeDefault(ctxOf(["--resume"]), {}), { kind: "explicit", value: true, source: "--resume" });
    assert.deepEqual(update.resolveResumeDefault(ctxOf(["--no-resume"]), {}), { kind: "explicit", value: false, source: "--no-resume" });
    const envCtx = ctxOf([]);
    assert.deepEqual(update.resolveResumeDefault(envCtx, { PI_HUB_RESUME_AFTER_RESTART: "1" }), { kind: "explicit", value: true, source: "PI_HUB_RESUME_AFTER_RESTART" });
    const settingsCtx = ctxOf([]);
    fs.writeFileSync(path.join(settingsCtx.CONFIG_DIR, "settings.json"), JSON.stringify({ resumeAfterRestart: false }));
    assert.deepEqual(update.resolveResumeDefault(settingsCtx, {}), { kind: "explicit", value: false, source: "settings.json" });
    assert.deepEqual(update.resolveResumeDefault(ctxOf([]), {}), { kind: "none", value: null, source: null });
    assert.deepEqual(update.resolveResumeDefault(ctxOf(["--resume", "--no-resume"]), {}), { error: "--resume 与 --no-resume 不能同时给" });
    return true;
  });

  // ---------- U8：changelog 在 update 时给 ----------
  await add("U8 安装前打目标版本「改了什么」（最多 5 条）", () => {
    const items = ["a", "b", "c", "d", "e", "f", "g"];
    const planned = update.targetNotes({ local: "0.48.0", npm: "0.49.1", notes: { version: "0.49.1", items } });
    assert.equal(update.TARGET_NOTES_MAX, 5);
    assert.equal(planned.maxItems, 5);
    assert.equal(planned.heading, "\n目标版本改了什么（v0.49.1）");
    assert.equal(planned.notes.items.length, items.length);
    assert.equal(update.targetNotes({ notes: { version: "0.49.1", items: [] } }), null);
    assert.equal(update.targetNotes({}), null);
    return true;
  });
  await add("U8 WIRING：打印在确认之前，且 --no-restart/前门路径同样有复核", () => {
    const notesIdx = impl.updateSrc.indexOf("const plannedNotes = targetNotes(info)");
    const printIdx = impl.updateSrc.indexOf("printNotes(plannedNotes.heading");
    const gateIdx = impl.updateSrc.indexOf("const gate = await confirmUpgrade");
    assert.ok(notesIdx > 0 && printIdx > notesIdx && gateIdx > printIdx, `notes=${notesIdx} print=${printIdx} gate=${gateIdx}`);
    const recheckIdx = impl.updateSrc.indexOf("notesChanged(plannedNotes?.notes ?? null, installed)");
    const noRestartIdx = impl.updateSrc.indexOf('if (ctx.has("--no-restart")) {');
    assert.ok(recheckIdx > 0 && noRestartIdx > recheckIdx, `recheck=${recheckIdx} noRestart=${noRestartIdx}`);
    assert.doesNotMatch(impl.updateSrc, /新版本更新（v\$\{notes\.version/, "重启后的那份改了什么还在（会打两次）");
    return true;
  });
  await add("U8 装完用新安装目录 CHANGELOG 复核：只在有差异时补打", () => {
    assert.equal(update.notesChanged({ version: "1", items: ["a"] }, { version: "1", items: ["a"] }), false);
    assert.equal(update.notesChanged({ version: "1", items: ["a"] }, { version: "1", items: ["a", "b"] }), true);
    assert.equal(update.notesChanged({ version: "1", items: ["a"] }, { version: "2", items: ["a"] }), true);
    assert.equal(update.notesChanged(null, { version: "1", items: ["a"] }), true);
    assert.equal(update.notesChanged({ version: "1", items: ["a"] }, null), false);
    return true;
  });
  await add("U8 常驻提示撤掉「完整改动/完整清单：pi-hub update --notes」这半句", () => {
    assert.doesNotMatch(impl.sharedSrc, /完整改动：pi-hub update --notes/);
    assert.match(impl.sharedSrc, /升级：pi-hub update/);
    assert.doesNotMatch(impl.cacheSrc, /完整清单：pi-hub update --notes/);
    assert.match(impl.helpSrc, /--verbose {2,}打印完整的安装前缀细节/);
    return true;
  });

  await add("U9 升级命令非交互 env（GIT_TERMINAL_PROMPT=0 / ssh BatchMode=yes）+ detached 进程组", async () => {
    const seen = [];
    const child = {
      on(ev, fn) {
        this._l = fn;
        if (ev === "close") setTimeout(() => fn(0, null), 0);
        return this;
      },
      kill() {},
    };
    const res = await impl.install.runUpdateCommand({
      spawnImpl: (cmd, args, opts) => {
        seen.push({ cmd, args, opts });
        return child;
      },
      env: { PATH: "/usr/bin" },
      command: { kind: "custom", command: "/bin/sh", args: ["-c", "true"], label: "true" },
      timeoutMs: 500,
      stdio: "ignore",
    });
    assert.equal(res.ok, true);
    assert.equal(seen[0]?.opts?.env?.GIT_TERMINAL_PROMPT, "0");
    assert.match(seen[0]?.opts?.env?.GIT_SSH_COMMAND ?? "", /BatchMode=yes/);
    assert.equal(seen[0]?.opts?.detached, process.platform !== "win32");
    return true;
  });
  await add("U9 超时先 SIGTERM 再 SIGKILL 且不死锁（子进程不报 close 也返回）", async () => {
    const signals = [];
    const child = {
      on() {
        return this;
      },
      kill(sig) {
        signals.push(sig);
      },
    };
    const t0 = Date.now();
    const res = await impl.install.runUpdateCommand({
      spawnImpl: () => child,
      env: {},
      command: { kind: "custom", command: "/bin/sh", args: ["-c", "sleep 9"], label: "sleep 9" },
      timeoutMs: 15,
      killGraceMs: 20,
      forceKillWaitMs: 20,
      stdio: "ignore",
    });
    assert.equal(res.timedOut, true);
    assert.deepEqual(signals.slice(0, 2), ["SIGTERM", "SIGKILL"]);
    assert.ok(Date.now() - t0 < 1000, `elapsed=${Date.now() - t0}`);
    return true;
  });
  await add("U9 SIGINT/SIGTERM 转发到升级子进程组 + 返回 interrupted + 监听不泄漏", async () => {
    const { EventEmitter } = await import("node:events");
    const signals = [];
    const child = new EventEmitter();
    child.kill = (sig) => signals.push(sig);
    const target = new EventEmitter();
    const pending = impl.install.runUpdateCommand({
      spawnImpl: () => child,
      env: {},
      command: { kind: "custom", command: "/bin/sh", args: ["-c", "sleep 9"], label: "sleep 9" },
      timeoutMs: 5000,
      killGraceMs: 50,
      forceKillWaitMs: 20,
      stdio: "ignore",
      signalTarget: target,
    });
    target.emit("SIGINT", "SIGINT");
    assert.deepEqual(signals, ["SIGTERM"]);
    child.emit("close", null, "SIGTERM");
    const res = await pending;
    assert.equal(res.ok, false);
    assert.equal(res.interrupted, "SIGINT");
    assert.match(res.error, /interrupted by SIGINT/);
    assert.equal(target.listenerCount("SIGINT"), 0);
    assert.equal(target.listenerCount("SIGTERM"), 0);
    return true;
  });
  await add("U9 中断后子进程赖着不退 ⇒ grace 后升级 SIGKILL 且仍返回 interrupted", async () => {
    const { EventEmitter } = await import("node:events");
    const signals = [];
    const child = new EventEmitter();
    child.kill = (sig) => signals.push(sig);
    const target = new EventEmitter();
    const pending = impl.install.runUpdateCommand({
      spawnImpl: () => child,
      env: {},
      command: { kind: "custom", command: "/bin/sh", args: ["-c", "sleep 9"], label: "sleep 9" },
      timeoutMs: 5000,
      killGraceMs: 15,
      forceKillWaitMs: 15,
      stdio: "ignore",
      signalTarget: target,
    });
    target.emit("SIGTERM", "SIGTERM");
    const res = await pending;
    assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
    assert.equal(res.ok, false);
    assert.equal(res.interrupted, "SIGTERM");
    assert.equal(res.timedOut, false);
    assert.equal(res.signal, "SIGKILL");
    assert.equal(target.listenerCount("SIGINT"), 0);
    assert.equal(target.listenerCount("SIGTERM"), 0);
    return true;
  });
  await add("U9 升级中断 ⇒ CLI 打「升级被中断」并返回 130/143", () => {
    assert.match(impl.updateSrc, /升级被中断（\$\{result\.interrupted\}/);
    assert.match(impl.updateSrc, /result\.interrupted === "SIGINT" \? 130 : 143/);
    return true;
  });
  await add("U9 PI_HUB_UPDATE_TIMEOUT_MS 覆盖默认硬超时（非法值回落）+ 默认值已从 10min 调短", () => {
    assert.ok(impl.install.UPDATE_INSTALL_TIMEOUT_MS > 0 && impl.install.UPDATE_INSTALL_TIMEOUT_MS <= 3 * 60 * 1000, `默认超时仍太长：${impl.install.UPDATE_INSTALL_TIMEOUT_MS}`);
    assert.equal(impl.install.updateTimeoutMs({ PI_HUB_UPDATE_TIMEOUT_MS: "1234" }), 1234);
    assert.equal(impl.install.updateTimeoutMs({}), impl.install.UPDATE_INSTALL_TIMEOUT_MS);
    assert.equal(impl.install.updateTimeoutMs({ PI_HUB_UPDATE_TIMEOUT_MS: "0" }), impl.install.UPDATE_INSTALL_TIMEOUT_MS);
    return true;
  });
  await add("U9 子进程输出实时转发并保留尾日志（失败诊断用）", async () => {
    const { EventEmitter } = await import("node:events");
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const out = [];
    const err = [];
    const pending = impl.install.runUpdateCommand({
      spawnImpl: () => child,
      env: {},
      command: { kind: "custom", command: "/bin/sh", args: ["-c", "x"], label: "x" },
      timeoutMs: 500,
      writeOut: (chunk) => out.push(String(chunk)),
      writeErr: (chunk) => err.push(String(chunk)),
    });
    child.stdout.emit("data", "line-out\n");
    child.stderr.emit("data", "line-err\n");
    child.emit("close", 7, null);
    const res = await pending;
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 7);
    assert.match(out.join(""), /line-out/);
    assert.match(err.join(""), /line-err/);
    assert.match(res.outputTail, /line-out/);
    assert.match(res.outputTail, /line-err/);
    return true;
  });
  await add("U9 waitHealthy 阶段进度回调 + 超时明确 timedOut", async () => {
    const progress = [];
    let calls = 0;
    const res = await impl.control.waitHealthy({
      port: 1,
      token: "t",
      timeoutMs: 40,
      intervalMs: 5,
      progressMs: 0,
      probe: async () => {
        calls += 1;
        return { up: false, ok: false, error: "timeout" };
      },
      onProgress: (p) => progress.push(p),
    });
    assert.equal(res.timedOut, true);
    assert.equal(res.ok, false);
    assert.ok(calls >= 1, `probe calls=${calls}`);
    assert.ok(progress.length >= 1 && progress[0].timeoutMs === 40, JSON.stringify(progress));
    const okProgress = [];
    let n = 0;
    const good = await impl.control.waitHealthy({
      port: 1,
      token: "t",
      timeoutMs: 500,
      intervalMs: 1,
      probe: async () => {
        n += 1;
        return n < 2 ? { up: false, ok: false, error: "refused" } : { up: true, ok: true, version: "1.2.3" };
      },
      onProgress: (p) => okProgress.push(p),
    });
    assert.equal(good.ok, true);
    assert.equal(good.version, "1.2.3");
    assert.ok(okProgress.length >= 1, JSON.stringify(okProgress));
    return true;
  });

  return results;
}

// ---------- 坏样本（每个只打一处「看起来对」的退化）----------
const MUTANTS = [
  {
    name: "去掉 ack 读取（每次都讲全量前缀）",
    edits: [["cli/update.mjs", "    ack: readPrefixAck(ctx.CONFIG_DIR),", "    ack: null,"]],
  },
  {
    name: "吞掉「取不到会话明细」兜底行（退回静默留白）",
    edits: [
      [
        "cli/shared.mjs",
        '  if (!list.length) {\n    if (Number(count) > 0) return [`  · （取不到会话明细：${reason || "hub 没有返回会话行"}）`];\n    return [];\n  }',
        "  if (!list.length) return [];",
      ],
    ],
  },
  {
    name: "prompt 顺序颠倒（先问继续、再问重建）",
    edits: [
      [
        "cli/update.mjs",
        "  let resume = noRestart ? null : (resumeDefault.value ?? null);\n  if (liveCount > 0 && !explicit && !noRestart) {",
        "  let resume = noRestart ? null : (resumeDefault.value ?? null);\n  await ask(CONTINUE_PROMPT);\n  if (liveCount > 0 && !explicit && !noRestart) {",
      ],
    ],
  },
  {
    name: "changelog 挪回只在重启后打印",
    edits: [
      [
        "cli/update.mjs",
        "  const plannedNotes = targetNotes(info);\n  if (plannedNotes) printNotes(plannedNotes.heading, plannedNotes.notes, { maxItems: plannedNotes.maxItems, maxChars: 0 });",
        "  const plannedNotes = targetNotes(info);",
      ],
      [
        "cli/update.mjs",
        '  console.log(`重启 hub 让新版本生效…（端口 ${port}，健康等待上限 ${Math.round(HEALTH_TIMEOUT_MS / 1000)}s）`);',
        '  console.log(`重启 hub 让新版本生效…（端口 ${port}，健康等待上限 ${Math.round(HEALTH_TIMEOUT_MS / 1000)}s）`);\n  {\n    const late = installedNotes(installPrefixOf(ctx.SELF_ENTRY), newVersion);\n    if (late?.items?.length) printNotes(`\\n新版本更新（v${late.version}）`, late, { maxItems: 3 });\n  }',
      ],
    ],
  },
  {
    name: "取消时提前写 ack（下次就把坑藏起来）",
    edits: [
      ["cli/update.mjs", "  if (!notice.ackHit) writePrefixAck(ctx.CONFIG_DIR, { prefix: runningFrom, npmPath: pathNpm });\n", ""],
      [
        "cli/update.mjs",
        "  for (const line of notice.lines) console.log(line);",
        "  for (const line of notice.lines) console.log(line);\n  if (!notice.ackHit) writePrefixAck(ctx.CONFIG_DIR, { prefix: runningFrom, npmPath: pathNpm });",
      ],
    ],
  },
  {
    name: "去掉非交互 ssh BatchMode（SSH 又会卡密码/确认）",
    edits: [["admin.mjs", '    GIT_SSH_COMMAND: env.GIT_SSH_COMMAND || "ssh -oBatchMode=yes",\n', ""]],
  },
  {
    name: "超时只 SIGTERM 不升级 SIGKILL（子进程赖着不退就拖死）",
    edits: [["update-install.mjs", '        killProcessGroup(child, "SIGKILL");\n        killTimer = setTimeout(\n          () => finish({ ok: false, exitCode: null, timedOut: true, signal: "SIGKILL"', '        killTimer = setTimeout(\n          () => finish({ ok: false, exitCode: null, timedOut: true, signal: "SIGKILL"']],
  },
  {
    name: "去掉 SIGINT/SIGTERM 监听注册（^C 不再转发进程组）",
    edits: [
      [
        "update-install.mjs",
        '    if (signalTarget && typeof signalTarget.on === "function") {\n      signalTarget.on("SIGINT", onSignal);\n      signalTarget.on("SIGTERM", onSignal);\n    }',
        "    // 坏实现：不接管 CLI 信号",
      ],
    ],
  },
];

/** 把 `src/` 复制到 tmp 并打上补丁，返回可 import 的副本（与 `test/session-cwd-page.mjs` 同法）。 */
async function loadMutant(mutant, index) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-hub-update-mut-${index}-`));
  fs.cpSync(SRC, path.join(dir, "src"), { recursive: true });
  fs.cpSync(PKG, path.join(dir, "package.json"));
  const modules = path.join(HUB_ROOT, "node_modules");
  if (fs.existsSync(modules)) fs.symlinkSync(modules, path.join(dir, "node_modules"), "dir");
  for (const [file, find, replace] of mutant.edits) {
    const target = path.join(dir, "src", file);
    const source = fs.readFileSync(target, "utf8");
    if (source.split(find).length !== 2) throw new Error(`坏样本锚点不唯一/不存在：${mutant.name} ← ${file}`);
    fs.writeFileSync(target, source.replace(find, replace));
  }
  return { impl: await implFrom(path.join(dir, "src")), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

async function selftest() {
  let bad = 0;
  const real = await runUAssertions(await implFrom(SRC));
  const redNow = real.filter((r) => !r.ok);
  if (redNow.length) {
    console.error("[selftest] FAIL 真实实现已经是红的（坏样本自测没有意义）");
    for (const r of redNow) console.error(`  - ${r.name} — ${r.detail}`);
    bad++;
  } else {
    console.log(`[selftest] 真实实现 ${real.length} 条断言全绿`);
  }
  for (const [i, mutant] of MUTANTS.entries()) {
    let loaded = null;
    try {
      loaded = await loadMutant(mutant, i);
      const failed = (await runUAssertions(loaded.impl)).filter((r) => !r.ok);
      if (failed.length) console.log(`[selftest] OK ${mutant.name} → 红（${failed.length} 条：${failed.map((r) => r.name).slice(0, 2).join(" / ")}）`);
      else {
        console.error(`[selftest] FAIL ${mutant.name} → 仍绿（坏实现没被断言抓住）`);
        bad++;
      }
    } catch (err) {
      console.error(`[selftest] FAIL ${mutant.name} → ${err?.message ?? err}`);
      bad++;
    } finally {
      loaded?.cleanup();
    }
  }
  return bad;
}

// ---------- 主流程：U1–U8 逐条打读数 ----------
const uResults = await runUAssertions(await implFrom(SRC));
for (const r of uResults) check(r.name, r.ok, r.detail);

if (SELFTEST) {
  const bad = await selftest();
  fs.rmSync(ROOT, { recursive: true, force: true });
  console.log(bad === 0 ? `\n[selftest] OK（${MUTANTS.length} 组坏样本都变红）` : `\n[selftest] ${bad} FAILURE(S)`);
  process.exit(bad === 0 && failures === 0 ? 0 : 1);
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(failures === 0 ? `\nall update-cli tests passed（U1–U8 ${uResults.length} 条）` : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
