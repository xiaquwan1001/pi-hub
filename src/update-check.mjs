// 更新检查：GET /v1/update 背后的纯函数 + 上游取数（缓存 1 h）。
// 取数顺序：spawn `curl -fsS --retry 0 --max-time 8`（继承宿主代理 env）→ Node https 直连兜底；
// `--retry 0` 不能省：用户 ~/.curlrc 普遍带 `retry = 5` + `retry-all-errors`，代理回 403 时
// curl 会把 0.9 s 的失败退避重试成 12.6 s 静默（实测，pi-hub update 因此被误判成「卡死」）；
// 全失败回 {error}，绝不抛、绝不 500（PLAN C4）。
//
// 「改了什么」的真源是本机 CHANGELOG.md（src/changelog.mjs 解析，离线可用）：
//   currentNotes = 当前版本段；newer = 本机 CHANGELOG 里比 current 新、且不晚于远端 latest 的段。
// Android 的 notes 来自同一个 release 响应体（缓存里带 body），不为它多发一次请求。
import fs from "node:fs";
import path from "node:path";
import https from "node:https";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { normalizeVersion, notesForVersion, parseChangelog, releaseNotesFromBody } from "./changelog.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 服务端版本以 package.json 为唯一真源（/v1/health 与 /v1/update 都读它）。 */
export const HUB_VERSION = JSON.parse(fs.readFileSync(path.join(HERE, "..", "package.json"), "utf8")).version;

const CHANGELOG_FILE = path.join(HERE, "..", "CHANGELOG.md");

export const NPM_INSTALLABLE_URL = "https://registry.npmjs.org/pi-hub-server/latest";
export const HUB_RELEASES_URL = "https://github.com/xiaquwan1001/pi-hub/releases/latest";
export const ANDROID_RELEASES_URL = "https://github.com/xiaquwan1001/pi-hub-android/releases/latest";
const HUB_API_URL = "https://api.github.com/repos/xiaquwan1001/pi-hub/releases/latest";
const ANDROID_API_URL = "https://api.github.com/repos/xiaquwan1001/pi-hub-android/releases/latest";

export const UPDATE_TTL_MS = 60 * 60 * 1000;
export const UPDATE_FETCH_TIMEOUT_MS = 8000;

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

function parseVersion(value) {
  const text = String(value ?? "").trim().replace(/^[vV]/, "");
  const match = SEMVER_RE.exec(text);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), pre: match[4] ?? null };
}

/** semver 简化：数字标识比字母标识小，标识多者（前缀相同时）更大。 */
function comparePrerelease(a, b) {
  const left = a.split(".");
  const right = b.split(".");
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const l = left[i];
    const r = right[i];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    const ln = /^\d+$/.test(l);
    const rn = /^\d+$/.test(r);
    if (ln && rn) {
      const diff = Number(l) - Number(r);
      if (diff !== 0) return diff < 0 ? -1 : 1;
      continue;
    }
    if (ln !== rn) return ln ? -1 : 1;
    if (l !== r) return l < r ? -1 : 1;
  }
  return 0;
}

/**
 * `compareVersions(a,b)` → -1 / 0 / 1。
 * `x.y.z` + 可选 `-pre`；带 pre 的小于同号正式版。解析不了的按字符串比较（行为确定，不抛）。
 */
export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) {
    const ls = String(a ?? "");
    const rs = String(b ?? "");
    if (ls === rs) return 0;
    return ls < rs ? -1 : 1;
  }
  for (const key of ["major", "minor", "patch"]) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  if (left.pre === right.pre) return 0;
  if (left.pre === null) return 1;
  if (right.pre === null) return -1;
  return comparePrerelease(left.pre, right.pre);
}

/** `tag_name` / `name` → 去掉前导 v 的版本串；取不到返回 null。 */
export function tagToVersion(release) {
  const raw = release?.tag_name ?? release?.name ?? null;
  if (typeof raw !== "string" || !raw.trim()) return null;
  return raw.trim().replace(/^[vV]/, "");
}

/** curl 的参数（纯函数，单测据它守住「--retry 0」这条防线）。 */
export function curlArgs(url, { timeoutMs = UPDATE_FETCH_TIMEOUT_MS } = {}) {
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  // 连不上的时候别把整份预算都耗在建链上：连接超时 <= 3 s，总时限仍是 timeoutMs。
  const connectSeconds = Math.max(1, Math.min(3, seconds));
  return [
    "-fsS",
    // 显式关掉 ~/.curlrc 的 retry/retry-all-errors（见文件头注释），否则 403 会被退避重试拖成十几秒。
    "--retry",
    "0",
    "--connect-timeout",
    String(connectSeconds),
    "--max-time",
    String(seconds),
    "-H",
    "accept: application/vnd.github+json",
    "-H",
    "user-agent: pi-hub-update-check",
    url,
  ];
}

/** curl 优先（继承 HTTPS_PROXY）；失败抛错，由调用方决定是否走 Node 兜底。 */
function curlJson(url, { timeoutMs = UPDATE_FETCH_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("curl", curlArgs(url, { timeoutMs }), { stdio: ["ignore", "pipe", "pipe"] });
    const out = [];
    const err = [];
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", (e) => reject(e));
    child.on("close", (code) => {
      if (code !== 0) {
        const detail = Buffer.concat(err).toString("utf8").trim().slice(0, 200);
        reject(new Error(`curl exit ${code}${detail ? `: ${detail}` : ""}`));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(out).toString("utf8")));
      } catch (e) {
        reject(new Error(`curl returned non-JSON: ${e.message}`));
      }
    });
  });
}

function httpsJson(url, { timeoutMs = UPDATE_FETCH_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      { headers: { accept: "application/vnd.github+json", "user-agent": "pi-hub-update-check" } },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          if (status !== 200) {
            reject(new Error(`http ${status}`));
            return;
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (e) {
            reject(new Error(`non-JSON response: ${e.message}`));
          }
        });
        res.on("error", reject);
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`timeout after ${timeoutMs} ms`)));
    req.on("error", reject);
  });
}

/** 默认取数：curl 优先，失败再 https 直连。 */
export async function fetchJsonCurlThenHttps(url, options = {}) {
  try {
    return await curlJson(url, options);
  } catch (curlErr) {
    try {
      return await httpsJson(url, options);
    } catch (httpsErr) {
      throw new Error(`${curlErr.message} / https: ${httpsErr.message}`);
    }
  }
}

function errorText(err) {
  return String(err?.message ?? err).slice(0, 200);
}

/** 本机 CHANGELOG.md 原文；读不到 = 空串（更新提示只是缺内容，不报错）。 */
function readChangelogText() {
  try {
    return fs.readFileSync(CHANGELOG_FILE, "utf8");
  } catch {
    return "";
  }
}

let localEntries = null;
/** 本机 CHANGELOG 的解析结果（进程内只解析一次：`/v1/update` 每次调用都要用）。 */
export function localChangelogEntries() {
  if (localEntries === null) localEntries = parseChangelog(readChangelogText());
  return localEntries;
}

/**
 * 本机 CHANGELOG 里「比 current 新、且不晚于远端 latest」的段，新→旧。
 * latest 取不到（断网/限流）→ 空数组：没有远端锚点就不该猜哪几版算新。
 */
export function selectNewerNotes(entries, { current, latest }) {
  if (!current || !latest) return [];
  return (entries ?? [])
    .filter((entry) => compareVersions(entry.version, current) > 0 && compareVersions(entry.version, latest) <= 0)
    .sort((a, b) => compareVersions(b.version, a.version))
    .map((entry) => ({ version: entry.version, date: entry.date ?? null, title: entry.title ?? null, items: [...(entry.items ?? [])] }));
}

/**
 * 1 h 缓存的上游结果（只缓存「最新版本 + 错误」，当前版本每次现算）。
 * 一个仓库失败不影响另一个；两者都失败仍然返回 200 + error。
 */
export class UpdateChecker {
  /**
   * @param {object} [opts]
   *   `changelogText` 只给测试用：注入一份 CHANGELOG 原文，避免把断言绑在真实发版历史上。
   */
  constructor({ fetchJson = fetchJsonCurlThenHttps, now = () => Date.now(), ttlMs = UPDATE_TTL_MS, changelogText = null } = {}) {
    this.fetchJson = fetchJson;
    this.now = now;
    this.ttlMs = ttlMs;
    this.changelogText = typeof changelogText === "string" ? changelogText : null;
    /** {at, serverLatest, androidLatest, serverBody, androidBody, error} */
    this.cache = null;
    /** 可安装版本（npm registry）短缓存：成功用 TTL，失败短冷却，避免测试/断网反复打网络。 */
    this.installableCache = null;
  }

  /**
   * 主机核实的精确可安装版本：只信 npm registry 的 `version`（自定义更新命令仍用同一版本源，
   * 由主机用 PI_HUB_TARGET_VERSION 钉死目标）。失败/无版本返回 null version + errorCode，
   * 不把过期缓存当确认结果。
   */
  async installable({ commandKind = "npm", env = process.env, now = this.now(), ttlMs = this.ttlMs } = {}) {
    const kind = commandKind === "custom" ? "custom-command" : "npm-registry";
    const cached = this.installableCache;
    if (cached && cached.kind === kind) {
      const age = now - cached.at;
      const fresh = cached.errorCode ? age < Math.min(ttlMs, 10_000) : age >= 0 && age < ttlMs;
      if (fresh) return { ...cached.value };
    }
    let value;
    try {
      const data = await this.fetchJson(NPM_INSTALLABLE_URL, { kind: "npm-registry", env });
      const version = normalizeVersion(data?.version);
      if (!version) throw new Error(`npm registry 响应没有合法 version（${String(data?.version ?? "").slice(0, 40)}）`);
      value = { version, source: kind, checkedAt: new Date(now).toISOString(), errorCode: null };
    } catch {
      value = { version: null, source: "unknown", checkedAt: new Date(now).toISOString(), errorCode: "check_failed" };
    }
    // 只缓存成功确认结果；检查失败不缓存，避免一次抖动在 TTL 内伪装成持续不可用。
    if (!value.errorCode) this.installableCache = { at: now, kind, errorCode: null, value };
    return { ...value };
  }

  /** 解析后的本机 CHANGELOG 段（注入了 changelogText 就当「本机文件」用）。 */
  changelogEntries() {
    return this.changelogText === null ? localChangelogEntries() : parseChangelog(this.changelogText);
  }

  async upstream() {
    const now = this.now();
    if (this.cache && now - this.cache.at < this.ttlMs) return this.cache;
    const [hub, android] = await Promise.all([
      this.fetchJson(HUB_API_URL).catch((e) => ({ __error: `pi-hub: ${errorText(e)}` })),
      this.fetchJson(ANDROID_API_URL).catch((e) => ({ __error: `pi-hub-android: ${errorText(e)}` })),
    ]);
    const errors = [hub.__error, android.__error].filter(Boolean);
    this.cache = {
      at: now,
      serverLatest: hub.__error ? null : tagToVersion(hub),
      androidLatest: android.__error ? null : tagToVersion(android),
      // release body 一起进缓存：`android.notes` 靠它，不为「改了什么」再发一次请求。
      serverBody: hub.__error ? null : (typeof hub.body === "string" ? hub.body : null),
      androidBody: android.__error ? null : (typeof android.body === "string" ? android.body : null),
      error: errors.length ? errors.join("; ") : null,
    };
    return this.cache;
  }

  /**
   * 对外的 /v1/update 响应（形状见 PLAN update-settings-r1 §2.1，只增字段）；只读操作，任何失败都不抛。
   * 更新内容一律来自本机 CHANGELOG（currentNotes/newer）与 release body（android.notes）。
   */
  async get({ androidCurrent = null } = {}) {
    const upstream = await this.upstream().catch((e) => ({
      at: this.now(),
      serverLatest: null,
      androidLatest: null,
      serverBody: null,
      androidBody: null,
      error: errorText(e),
    }));
    const entries = this.changelogEntries();
    return {
      checkedAt: new Date(upstream.at).toISOString(),
      source: "github",
      error: upstream.error,
      server: {
        current: HUB_VERSION,
        latest: upstream.serverLatest,
        url: HUB_RELEASES_URL,
        currentNotes: notesForVersion(entries, HUB_VERSION),
        newer: selectNewerNotes(entries, { current: HUB_VERSION, latest: upstream.serverLatest }),
      },
      android: {
        current: androidCurrent ?? null,
        latest: upstream.androidLatest,
        url: ANDROID_RELEASES_URL,
        notes: upstream.androidLatest ? releaseNotesFromBody(upstream.androidBody, upstream.androidLatest) : null,
      },
    };
  }
}

export const updateChecker = new UpdateChecker();

/**
 * 一行「有新版」提示（纯函数）：没有新版 / 上游没拿到 / 解析不了 → null。
 * `latest` 必须真的更大（`compareVersions`）；相等或更旧都不提醒 —— 开发中版本号
 * 领先远端是常态，那种情况提醒只会变成噪音。
 */
export function updateNotice({ current, latest, command = "npm i -g pi-hub-server@latest" } = {}) {
  if (!current || !latest) return null;
  if (compareVersions(current, latest) >= 0) return null;
  return `有新版：pi-hub ${current} → ${latest}  升级：${command}`;
}

/** 便捷入口（进程内单例缓存）。 */
export function getUpdateInfo(options = {}) {
  return updateChecker.get(options);
}
