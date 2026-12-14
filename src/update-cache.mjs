// src/update-cache.mjs —— 「有没有新版」的唯一判据 + 一份文件缓存（CLI / serve 共用）。
//
// 两个版本源，语义不许混（PLAN §3.1）：
//   · 可安装版本 = https://registry.npmjs.org/pi-hub-server/latest 的 `version`
//     —— 决定「能不能真升上去」。GitHub 比 npm 新就说明发布链断了（0.17.7–0.21.0 从未 publish），
//     这时若以 GitHub 为准，用户会陷入「提示有新版本但升不上去」的死循环；
//   · 发布版本 = GitHub releases latest（src/update-check.mjs 的取数口径）—— 只做 notes 与告警。
//
// 缓存文件 `$CONFIG_DIR/update-cache.json`（0600，目录 0700）只存**取数结果**，
// TTL 1 h（`PI_HUB_UPDATE_TTL_MS` 可覆盖，测试用）。CLI 热缓存零网络；
// 冷/过期缓存由 `refreshInBackground` detached 刷新，**绝不 await**（不许拖慢任何命令）。
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { formatChangelogLines, notesForVersion, normalizeVersion } from "./changelog.mjs";
import { CONFIG_DIR } from "./config.mjs";
import {
  UPDATE_FETCH_TIMEOUT_MS,
  compareVersions,
  fetchJsonCurlThenHttps,
  localChangelogEntries,
  selectNewerNotes,
  tagToVersion,
} from "./update-check.mjs";

/** 本模块所在安装的版本（与 update-check 的 HUB_VERSION 同一份 package.json）。 */
export const LOCAL_VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

/** 可安装版本的权威源（gate 断言 U3：不许拿 GitHub 当可安装版本）。 */
export const NPM_LATEST_URL = "https://registry.npmjs.org/pi-hub-server/latest";
/** 发布版本的源（与 update-check.mjs 的 HUB_API_URL 同一个 URL；那边没导出，这里只读地重述一次）。 */
export const GITHUB_LATEST_URL = "https://api.github.com/repos/xiaquwan1001/pi-hub/releases/latest";
export const UPDATE_CACHE_FILE = "update-cache.json";
export const UPDATE_CACHE_TTL_MS = 60 * 60 * 1000;
/** 提示文案里的升级入口（命令面收敛后唯一入口，不是 npm 命令本身）。 */
export const UPGRADE_HINT = "升级：pi-hub update";

export function updateCachePath(configDir) {
  return path.join(configDir, UPDATE_CACHE_FILE);
}

/** TTL：默认 1 h；`PI_HUB_UPDATE_TTL_MS` 覆盖（测试/排障用）。 */
export function cacheTtlMs(env = process.env) {
  const raw = Number(env.PI_HUB_UPDATE_TTL_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : UPDATE_CACHE_TTL_MS;
}

/**
 * 读缓存：文件不存在 / 坏 JSON / 形状不对都当「没有缓存」，绝不抛。
 * 另加一条（R4 用户问题①）：缓存的 `local` 与本机实际版本不一致 ⇒ 整份作废。
 * 升级后残留的旧缓存会把「旧 local 比旧 npm 还是最新」的否定结论继续喂给新版本。
 */
export function readCache(configDir) {
  try {
    const data = JSON.parse(fs.readFileSync(updateCachePath(configDir), "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    if (typeof data.local === "string" && data.local !== LOCAL_VERSION) return null;
    return data;
  } catch {
    return null;
  }
}

/** 写缓存（0600 / 目录 0700）。写不了只返回 false：升级提示是可选功能，不该让命令失败。 */
export function writeCache(configDir, data) {
  const target = updateCachePath(configDir);
  try {
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(target, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    try {
      fs.chmodSync(target, 0o600);
    } catch {
      // 老文件由别的用户创建时 chmod 可能失败：内容已经写进去了，不在这里放大成错误。
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 缓存是否还热（false = 缺失/过期/形状不对）。
 * `npm === null` 是「上次刷新失败」的冷却标记（error 字段），同样算新鲜：
 * 否则断网时每条命令都会再 spawn 一个 ~13 s 的刷新子进程。
 */
export function isFresh(cache, { now = Date.now(), ttlMs = UPDATE_CACHE_TTL_MS } = {}) {
  if (!cache || !Number.isFinite(cache.checkedAt)) return false;
  if (typeof cache.npm !== "string" && cache.npm !== null) return false;
  const age = now - cache.checkedAt;
  return age >= 0 && age < ttlMs;
}

/**
 * 可安装版本（唯一权威源）：GET npm registry 的 `/pi-hub-server/latest`，取 `version`。
 * 网络/HTTP/形状失败都**抛错**——调用方据此区分「已最新 / 有新版 / 检查失败」三态。
 */
export async function npmLatestVersion({ fetchImpl = globalThis.fetch, timeoutMs = UPDATE_FETCH_TIMEOUT_MS } = {}) {
  if (typeof fetchImpl !== "function") throw new Error("没有可用的 fetch 实现");
  const res = await fetchImpl(NPM_LATEST_URL, {
    headers: { accept: "application/json", "user-agent": "pi-hub-update-check" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res || res.ok !== true) throw new Error(`npm registry HTTP ${res?.status ?? "?"}`);
  const data = await res.json();
  const version = normalizeVersion(data?.version);
  if (!version) throw new Error(`npm registry 响应没有合法 version（${String(data?.version ?? "").slice(0, 40)}）`);
  return version;
}

/** 发布版本（GitHub releases latest 的 tag）。失败抛错，由调用方降级成 null。 */
export async function githubLatestVersion({ githubFetch = fetchJsonCurlThenHttps, timeoutMs = UPDATE_FETCH_TIMEOUT_MS } = {}) {
  const release = await githubFetch(GITHUB_LATEST_URL, { timeoutMs });
  return tagToVersion(release);
}

/** 执行的命令口径**只有一份**（src/admin.mjs 的 updateCommandOf）；延迟 import 保持提示热路径轻。 */
async function updateCommandLabel(env) {
  const { updateCommandOf } = await import("./admin.mjs");
  return updateCommandOf(env).label;
}

/** notes 的版本锚点：有可安装新版时是「即将升到的版本」，否则是本地这一版（内容只来自本机 CHANGELOG）。 */
function targetNotes(entries, { local, npm }) {
  if (npm && compareVersions(npm, local) > 0) {
    const newer = selectNewerNotes(entries, { current: local, latest: npm });
    if (newer.length) return { version: newer[0].version, items: newer[0].items.slice(0, 5) };
    return { version: normalizeVersion(npm) ?? npm, items: [] };
  }
  const exact = notesForVersion(entries, local);
  return exact ? { version: exact.version, items: exact.items.slice(0, 5) } : { version: normalizeVersion(local) ?? local, items: [] };
}

/**
 * 三态判据的唯一实现。返回值：
 *   `{local, npm, github, notes, updateCommand, publishChainBroken, checkedAt, stale}`
 *   · `checkedAt` 是数据实际取得的毫秒时间戳（= 缓存写入时间）；
 *   · `stale=true` 表示本次做了网络取数（热缓存命中时 false）；
 *   · npm 取不到会抛错（调用方按「检查失败 exit 2」处理）；GitHub 取不到只是 `github: null`；
 *   · `publishChainBroken = compareVersions(github, npm) > 0`（GitHub 有、npm 没有 ⇒ 发布链断了）。
 * `fetchImpl` / `githubFetch` / `now` / `local` 只给测试注入。
 */
export async function checkVersions({
  configDir,
  now = () => Date.now(),
  ttlMs = cacheTtlMs(),
  fetchImpl = globalThis.fetch,
  githubFetch = fetchJsonCurlThenHttps,
  env = process.env,
  force = false,
  local = LOCAL_VERSION,
} = {}) {
  const at = now();
  const cached = force ? null : readCache(configDir);
  let data;
  let stale;
  let fromCacheOnError = false;
  let cacheAgeMs = null;
  if (isFresh(cached, { now: at, ttlMs })) {
    data = cached;
    stale = false;
  } else {
    // force 时也留一份旧缓存：网络失败要回退到它并说明「用的是几分钟前的缓存」。
    const fallback = cached ?? readCache(configDir);
    let npm;
    try {
      npm = await npmLatestVersion({ fetchImpl });
    } catch (err) {
      if (fallback && typeof fallback.npm === "string") {
        data = fallback;
        stale = true;
        fromCacheOnError = true;
        cacheAgeMs = Math.max(0, at - (Number.isFinite(fallback.checkedAt) ? fallback.checkedAt : at));
      } else {
        // 失败也落一条冷却标记：否则断网/代理坏时每条命令都会再 spawn 一个刷新子进程。
        const error = String(err?.message ?? err).slice(0, 120);
        writeCache(configDir, { checkedAt: at, local, npm: null, github: null, error });
        throw err;
      }
    }
    if (!data) {
      const github = await githubLatestVersion({ githubFetch }).catch(() => null);
      data = { checkedAt: at, local, npm, github, updateCommand: await updateCommandLabel(env) };
      writeCache(configDir, data);
      stale = true;
    }
  }
  const npm = typeof data.npm === "string" ? data.npm : null;
  const github = typeof data.github === "string" ? data.github : null;
  return {
    local,
    npm,
    github,
    notes: targetNotes(localChangelogEntries(), { local, npm }),
    updateCommand: data.updateCommand ?? (await updateCommandLabel(env)),
    publishChainBroken: Boolean(github && npm && compareVersions(github, npm) > 0),
    checkedAt: Number.isFinite(data.checkedAt) ? data.checkedAt : at,
    stale,
    // 网络失败回退到旧缓存时 true；`cacheAgeMs` 是那份缓存距今多久（打印「用的是 x 分钟前的缓存」）。
    fromCacheOnError,
    cacheAgeMs,
  };
}

/**
 * 后台刷新（契约 §3.3）：detached spawn `node <entry> update --refresh-cache`，stdio ignore + unref。
 * **同步返回、绝不 await** —— 冷缓存时本次命令不等待，下一次命令就能读到新缓存。
 */
export function refreshInBackground({ entry, env = process.env, spawnImpl = spawn } = {}) {
  if (!entry) return false;
  try {
    const child = spawnImpl(process.execPath, [entry, "update", "--refresh-cache"], { detached: true, stdio: "ignore", env });
    child?.unref?.();
    return true;
  } catch {
    return false;
  }
}

/** 一行「有可安装新版」提示（纯函数；没有新版/拿不到 npm 版本 → null）。 */
export function updateNoticeLine({ local, npm }) {
  if (!local || !npm) return null;
  if (compareVersions(npm, local) <= 0) return null;
  return `有新版 v${local} → v${npm}（${UPGRADE_HINT}）`;
}

/**
 * CLI 收尾用的升级提示：读热缓存，零网络。
 * 新鲜 → 有可安装新版时返回一行（否则 null）；过期/缺失 → 后台刷新后返回 null。
 * `PI_HUB_NO_UPDATE_CHECK=1` 直接 null（bin 里还有一层抑制，这里保证直接调用也守规矩）。
 */
export function cliUpdateNotice({ entry, configDir = CONFIG_DIR, env = process.env, now = () => Date.now(), ttlMs = cacheTtlMs(env), spawnImpl = spawn } = {}) {
  if (env.PI_HUB_NO_UPDATE_CHECK === "1") return null;
  if (!configDir) return null;
  const cached = readCache(configDir);
  if (!isFresh(cached, { now: now(), ttlMs })) {
    refreshInBackground({ entry, env, spawnImpl });
    return null;
  }
  // 用「当前进程所在安装」的版本比较：缓存可能由另一份前缀写入，local 不能盲信缓存。
  // npm:null 是「上次刷新失败」的冷却标记 —— 没有可安装版本，也就没有提示。
  if (typeof cached.npm !== "string") return null;
  return updateNoticeLine({ local: LOCAL_VERSION, npm: cached.npm });
}

/**
 * serve 启动公告：同步 await 一次取数（热缓存则零网络），失败静默，同时写缓存。
 * 返回行数组：有新版 → 版本行 + 「改了什么」最多 3 条；发布链断了 → 一行告警。
 */
export async function serveUpdateNotice({
  entry = null,
  configDir = CONFIG_DIR,
  env = process.env,
  now = () => Date.now(),
  ttlMs = cacheTtlMs(env),
  fetchImpl = globalThis.fetch,
  githubFetch = fetchJsonCurlThenHttps,
} = {}) {
  void entry; // 取数只看 configDir；entry 保留是为了与 bin 注释里的调用形状一致（serve 传 SELF_ENTRY）。
  if (env.PI_HUB_NO_UPDATE_CHECK === "1" || !configDir) return [];
  let info;
  try {
    info = await checkVersions({ configDir, now, ttlMs, fetchImpl, githubFetch, env });
  } catch {
    return []; // 断网/代理坏/上游 5xx 都不该影响服务启动
  }
  const lines = [];
  if (info.npm && compareVersions(info.npm, info.local) > 0) {
    lines.push(`有新版 v${info.local} → v${info.npm}；${UPGRADE_HINT}`);
    // 「改了什么」只留在 serve 启动公告里（最多 3 条）；完整清单改用 `pi-hub update` 时给
    // （2026-12-14 用户要求：changelog 提示在 update 触发时，不在常驻公告里再指一次 --notes）。
    lines.push(...formatChangelogLines(info.notes, { maxItems: 3, maxChars: 110 }));
  }
  if (info.publishChainBroken) {
    lines.push(`⚠ 发布链告警：GitHub 有 v${info.github}，npm 只有 v${info.npm} —— 先在主机补发 npm 版本（npm-pub publish）`);
  }
  return lines;
}
