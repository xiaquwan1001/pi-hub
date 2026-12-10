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
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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
  check("超时真的 kill（SIGKILL）", killed[0]?.killed === "SIGKILL", String(killed[0]?.killed));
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

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(failures === 0 ? "\nall update-cli tests passed" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
