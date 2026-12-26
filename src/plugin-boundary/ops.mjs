/**
 * 插件管理（搜索 / 安装 / 卸载）边界（已冻结：maintenance-slim-r2 T4）。
 * 归属退回：插件管理交还 pi 插件生态，**hub 不再 spawn 管理子进程**（无 child_process import，
 * 已从平台边界白名单移除）。`createPluginOps` 只在显式注入 `run` / `spawnImpl` 时执行命令；
 * 生产组合根不注入 ⇒ 三个管理端点回 503 `plugins_unavailable`（`GET /v1/plugins` 只读清单保留）。
 * 注入执行器时纪律仍成立：固定 argv、shell:false、stdin ignore、硬超时 kill、非交互 env、
 * 入参先归一化白名单、install/remove 互斥（409 busy）、失败如实映射错误码。
 */
import fs from "node:fs";
import path from "node:path";
import { HttpError } from "./http-error.mjs";

export const PLUGIN_QUERY_MAX = 200;
export const PLUGIN_SEARCH_LIMIT = 10;
export const PLUGIN_OUTPUT_TAIL_MAX = 2000;
export const PLUGIN_SEARCH_TIMEOUT_MS = 15_000;
export const PLUGIN_VIEW_TIMEOUT_MS = 15_000;
export const PLUGIN_INSTALL_TIMEOUT_MS = 120_000;
export const PLUGIN_REMOVE_TIMEOUT_MS = 60_000;
const STREAM_CAP = 64 * 1024;
const REPORT_ERROR_MAX = 400;

// npm 包名：可选 @scope/，首字符禁 `.`/`_`/`-`（npm 规则）；版本只收常见 semver/tag 字符。
const NPM_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
const NPM_VERSION_RE = /^[A-Za-z0-9.^~][A-Za-z0-9._^~+-]*$/;
const GITHUB_OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;
const GIT_REF_RE = /^[A-Za-z0-9._/-]+$/;

function hasControlChars(text) {
  return /[\u0000-\u001f\u007f]/.test(text);
}

/** 搜索 query：trim 后 1..200 字、禁控制字符/换行、禁以 `-` 开头；非法返回 null。 */
export function normalizePluginQuery(raw) {
  if (typeof raw !== "string") return null;
  if (hasControlChars(raw)) return null;
  const q = raw.trim();
  if (!q || q.length > PLUGIN_QUERY_MAX) return null;
  if (q.startsWith("-")) return null;
  return q;
}

function parseNpmSpec(spec) {
  if (typeof spec !== "string" || !spec) return null;
  let name = spec;
  let version = null;
  if (spec.startsWith("@")) {
    const at = spec.indexOf("@", 1);
    if (at > 0) {
      name = spec.slice(0, at);
      version = spec.slice(at + 1);
    }
  } else {
    const at = spec.indexOf("@");
    if (at === 0) return null;
    if (at > 0) {
      name = spec.slice(0, at);
      version = spec.slice(at + 1);
    }
  }
  if (!NPM_NAME_RE.test(name)) return null;
  if (version !== null && !NPM_VERSION_RE.test(version)) return null;
  return { name, version };
}

function parseGithubRepo(text, { allowRef = true } = {}) {
  if (typeof text !== "string" || !text) return null;
  let body = text;
  let ref = null;
  const at = body.lastIndexOf("@");
  if (at >= 0) {
    if (!allowRef) return null;
    ref = body.slice(at + 1);
    body = body.slice(0, at);
    if (!ref || ref.startsWith("-") || ref.includes("..") || !GIT_REF_RE.test(ref)) return null;
  }
  if (body.endsWith("/")) body = body.slice(0, -1);
  const parts = body.split("/");
  if (parts.length !== 2) return null;
  let [owner, repo] = parts;
  if (repo.endsWith(".git")) repo = repo.slice(0, -4);
  if (!GITHUB_OWNER_RE.test(owner) || owner.includes("..")) return null;
  if (!GITHUB_REPO_RE.test(repo) || repo.includes("..")) return null;
  return { owner, repo, ref };
}

/**
 * 插件源归一化：仅 `npm:<pkg>[@ver]` 与 GitHub 源。
 * GitHub 接受 `git:github.com/owner/repo[@ref]`、`https://github.com/owner/repo`（可带 `.git`）
 * 与 `github:owner/repo[@ref]`（规范化为 `git:github.com/owner/repo[@ref]`）；其它一律 null。
 */
export function normalizePluginSource(raw) {
  if (typeof raw !== "string") return null;
  if (hasControlChars(raw)) return null;
  const s = raw.trim();
  if (!s || s.length > 300) return null;
  if (/\s/.test(s)) return null;
  if (s.startsWith("-")) return null;

  if (s.startsWith("npm:")) {
    const parsed = parseNpmSpec(s.slice(4));
    if (!parsed) return null;
    return `npm:${parsed.name}${parsed.version ? `@${parsed.version}` : ""}`;
  }

  let repoText = null;
  let allowRef = true;
  if (s.startsWith("git:github.com/")) {
    repoText = s.slice("git:github.com/".length);
  } else if (s.startsWith("github:")) {
    repoText = s.slice("github:".length);
  } else if (s.startsWith("https://github.com/")) {
    repoText = s.slice("https://github.com/".length);
    allowRef = false;
  } else {
    return null;
  }
  const parsed = parseGithubRepo(repoText, { allowRef });
  if (!parsed) return null;
  return `git:github.com/${parsed.owner}/${parsed.repo}${parsed.ref ? `@${parsed.ref}` : ""}`;
}

function githubQueryRepo(query) {
  let repoText = null;
  let allowRef = true;
  if (query.startsWith("git:github.com/")) {
    repoText = query.slice("git:github.com/".length);
  } else if (query.startsWith("github:")) {
    repoText = query.slice("github:".length);
  } else if (query.startsWith("https://github.com/")) {
    repoText = query.slice("https://github.com/".length);
    allowRef = false;
  } else if (query.startsWith("github.com/")) {
    repoText = query.slice("github.com/".length);
  } else if (/^[A-Za-z0-9][A-Za-z0-9.-]*\/[A-Za-z0-9._-]+$/.test(query)) {
    repoText = query;
  }
  if (repoText === null) return null;
  return parseGithubRepo(repoText, { allowRef });
}

/**
 * 搜索计划：query 非法 → 400 invalid_plugin_query。
 * GitHub 仓库形态 → `{kind:"github", repo, source}`；其余 → `{kind:"npm", npmSpec}`（合法 npm spec 才带 exact）。
 */
export function planPluginSearch(rawQuery) {
  const query = normalizePluginQuery(rawQuery);
  if (!query) throw new HttpError(400, "invalid plugin query", "invalid_plugin_query");
  const repo = githubQueryRepo(query);
  if (repo) {
    return {
      query,
      kind: "github",
      repo: `${repo.owner}/${repo.repo}`,
      source: `git:github.com/${repo.owner}/${repo.repo}${repo.ref ? `@${repo.ref}` : ""}`,
    };
  }
  const npmSpec = normalizePluginSource(`npm:${query}`);
  return { query, kind: "npm", npmSpec: npmSpec ? npmSpec.slice("npm:".length) : null };
}

function candidateOf(row) {
  return {
    source: `npm:${row.name}`,
    name: row.name,
    kind: "npm",
    version: typeof row.version === "string" ? row.version : null,
    description: typeof row.description === "string" ? row.description : "",
  };
}

/** `npm view <spec> name version description --json` 输出：对象或对象数组；坏 JSON/形状返回 null。 */
export function parseNpmViewOutput(text) {
  if (typeof text !== "string") return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  if (!rows.length) return null;
  if (!rows.every((r) => r !== null && typeof r === "object" && !Array.isArray(r))) return null;
  return rows.filter((r) => typeof r.name === "string" && r.name).map(candidateOf);
}

/** `npm search <query> --json --searchlimit=10` 输出：对象数组；坏 JSON/形状返回 null。 */
export function parseNpmSearchOutput(text) {
  if (typeof text !== "string") return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  return parsed
    .filter((r) => r !== null && typeof r === "object" && !Array.isArray(r) && typeof r.name === "string" && r.name)
    .map(candidateOf);
}

function mergeSearchResults(exactRows, searchRows, limit = PLUGIN_SEARCH_LIMIT) {
  const out = [];
  const seen = new Set();
  for (const row of [...exactRows, ...searchRows]) {
    if (seen.has(row.name)) continue;
    seen.add(row.name);
    out.push(row);
    if (out.length >= limit) break;
  }
  return out;
}

function rawPackagesOf(settingsDoc) {
  const list = Array.isArray(settingsDoc?.packages) ? settingsDoc.packages : [];
  return list;
}

/** settings.json 的 packages 项（string 或 `{source}`）里是否已配置该源；源先归一化再比较。 */
export function isRemovablePluginSource(source, packages = []) {
  const canonical = normalizePluginSource(source);
  if (!canonical) return false;
  const list = packages instanceof Set ? [...packages] : Array.isArray(packages) ? packages : [];
  for (const entry of list) {
    const raw = typeof entry === "string" ? entry : entry?.source;
    if (typeof raw !== "string" || !raw) continue;
    if (raw === canonical) return true;
    if (normalizePluginSource(raw) === canonical) return true;
  }
  return false;
}

function matchConfiguredSource(source, packages) {
  const canonical = normalizePluginSource(source);
  if (!canonical) return null;
  let fallback = null;
  for (const entry of packages) {
    const raw = typeof entry === "string" ? entry : entry?.source;
    if (typeof raw !== "string" || !raw) continue;
    if (raw === canonical) return raw;
    if (!fallback && normalizePluginSource(raw) === canonical) fallback = raw;
  }
  return fallback;
}

function readConfiguredPackages(agentDir) {
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"));
  } catch {
    return [];
  }
  return rawPackagesOf(doc);
}

function truncate(text, max) {
  const value = String(text ?? "");
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/** 输出尾巴：最多保留 ~2000 字（stderr 在后，便于看到失败原因）。 */
export function tailOutput(text, max = PLUGIN_OUTPUT_TAIL_MAX) {
  const value = String(text ?? "").trim();
  if (value.length <= max) return value;
  return `…${value.slice(value.length - max + 1)}`;
}

function failureReason(res, timeoutMs) {
  if (res.timedOut) return `timed out after ${timeoutMs}ms`;
  const text = `${res.stderr ?? ""}\n${res.stdout ?? ""}`
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)[0];
  const status = res.code ?? res.signal ?? "unknown";
  return `exit ${status}${text ? `: ${truncate(text, 200)}` : ""}`;
}

function spawnRun(spawnImpl, command, args, { cwd, env, timeoutMs }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(command, args, {
        cwd,
        env,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      resolve({ code: -1, signal: null, stdout: "", stderr: String(err?.message ?? err), timedOut: false });
      return;
    }
    let stdout = "";
    let stderr = "";
    let done = false;
    const append = (current, chunk) => {
      if (current.length >= STREAM_CAP) return current;
      return current + String(chunk).slice(0, STREAM_CAP - current.length);
    };
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* 进程可能已退出 */
      }
      finish({ code: null, signal: "SIGKILL", stdout, stderr, timedOut: true });
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (buf) => {
      stdout = append(stdout, buf);
    });
    child.stderr?.on("data", (buf) => {
      stderr = append(stderr, buf);
    });
    child.on("error", (err) => {
      finish({ code: -1, signal: null, stdout, stderr, error: err?.message ?? String(err), timedOut: false });
    });
    child.on("close", (code, signal) => {
      finish({ code, signal, stdout, stderr, timedOut: false });
    });
  });
}

/**
 * 创建插件管理操作对象（服务端路由与测试共用）。
 * @param {object} opts
 * @param {string} opts.agentDir 主机 AGENT_DIR（settings.json 与 pi env 的根）
 * @param {string} [opts.piBin]  pi 可执行文件（config.PI_BIN）
 * @param {Function} [opts.describePlugins] 成功后取 `GET /v1/plugins` 全量快照（依赖注入避免循环 import）
 * @param {Function} [opts.run]  命令执行器 `(cmd, args, {cwd, env, timeoutMs}) => Promise<{code,stdout,stderr,timedOut}>`
 * @param {Function} [opts.spawnImpl] 注入的 spawn 实现（无默认值：hub 自己不 spawn 管理子进程）
 */
export function createPluginOps({
  agentDir,
  piBin = "pi",
  describePlugins = () => ({}),
  run = null,
  spawnImpl = null,
  searchTimeoutMs = PLUGIN_SEARCH_TIMEOUT_MS,
  viewTimeoutMs = PLUGIN_VIEW_TIMEOUT_MS,
  installTimeoutMs = PLUGIN_INSTALL_TIMEOUT_MS,
  removeTimeoutMs = PLUGIN_REMOVE_TIMEOUT_MS,
} = {}) {
  if (typeof agentDir !== "string" || !agentDir) throw new Error("createPluginOps requires agentDir");
  const invoke = typeof run === "function" ? run : typeof spawnImpl === "function" ? (command, args, opts) => spawnRun(spawnImpl, command, args, opts) : null;
  const requireInvoke = () => {
    if (!invoke) throw pluginHttpError(503, "plugin management is not available in hub (belongs to the pi plugin ecosystem)", "plugins_unavailable");
    return invoke;
  };
  const execOpts = (timeoutMs) => ({
    cwd: agentDir,
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      PI_HUB_AGENT_DIR: agentDir,
      GIT_TERMINAL_PROMPT: "0",
      npm_config_yes: "true",
      CI: "1",
    },
    timeoutMs,
  });

  let busy = false;
  const withBusy = async (fn) => {
    if (busy) throw new HttpError(409, "another plugin operation is in progress", "plugin_operation_busy");
    busy = true;
    try {
      return await fn();
    } finally {
      busy = false;
    }
  };

  async function search(rawQuery) {
    const plan = planPluginSearch(rawQuery);
    if (plan.kind === "github") {
      const runSearch = requireInvoke();
      const url = `https://github.com/${plan.repo}.git`;
      const res = await runSearch("git", ["ls-remote", "--heads", url], execOpts(searchTimeoutMs));
      if (res.timedOut || res.code !== 0) {
        throw new HttpError(502, `plugin search failed: ${failureReason(res, searchTimeoutMs)}`, "plugin_search_failed");
      }
      return {
        query: plan.query,
        results: [
          {
            source: plan.source,
            name: plan.repo,
            kind: "github",
            version: null,
            description: "GitHub repository",
          },
        ],
      };
    }

    const runSearch = requireInvoke();
    const problems = [];
    let exactRows = null;
    if (plan.npmSpec) {
      const res = await runSearch(
        "npm",
        ["view", plan.npmSpec, "name", "version", "description", "--json"],
        execOpts(viewTimeoutMs),
      );
      if (!res.timedOut && res.code === 0) {
        exactRows = parseNpmViewOutput(res.stdout);
        if (exactRows === null) problems.push("npm view: unparseable output");
      } else {
        problems.push(`npm view: ${failureReason(res, viewTimeoutMs)}`);
      }
    }
    let searchRows = null;
    const searchRes = await runSearch(
      "npm",
      ["search", plan.query, "--json", "--searchlimit=10"],
      execOpts(searchTimeoutMs),
    );
    if (!searchRes.timedOut && searchRes.code === 0) {
      searchRows = parseNpmSearchOutput(searchRes.stdout);
      if (searchRows === null) problems.push("npm search: unparseable output");
    } else {
      problems.push(`npm search: ${failureReason(searchRes, searchTimeoutMs)}`);
    }
    if (exactRows === null && searchRows === null) {
      throw new HttpError(
        502,
        `plugin search failed: ${truncate(problems.join("; "), REPORT_ERROR_MAX)}`,
        "plugin_search_failed",
      );
    }
    return {
      query: plan.query,
      results: mergeSearchResults(exactRows ?? [], searchRows ?? [], PLUGIN_SEARCH_LIMIT),
    };
  }

  async function install(rawSource) {
    const source = normalizePluginSource(rawSource);
    if (!source) throw new HttpError(400, "invalid plugin source", "invalid_plugin_source");
    return withBusy(async () => {
      const packages = readConfiguredPackages(agentDir);
      if (isRemovablePluginSource(source, packages)) {
        return { ok: true, source, action: "already-installed", outputTail: "", plugins: describePlugins() };
      }
      const runInstall = requireInvoke();
      const res = await runInstall(piBin, ["install", source], execOpts(installTimeoutMs));
      if (res.timedOut || res.code !== 0) {
        throw new HttpError(500, `plugin install failed: ${failureReason(res, installTimeoutMs)}`, "plugin_install_failed");
      }
      return {
        ok: true,
        source,
        action: "installed",
        outputTail: tailOutput(`${res.stdout ?? ""}\n${res.stderr ?? ""}`),
        plugins: describePlugins(),
      };
    });
  }

  async function remove(rawSource) {
    const source = normalizePluginSource(rawSource);
    if (!source) throw new HttpError(400, "invalid plugin source", "invalid_plugin_source");
    return withBusy(async () => {
      const packages = readConfiguredPackages(agentDir);
      if (!isRemovablePluginSource(source, packages)) {
        throw new HttpError(404, `plugin not installed: ${source}`, "plugin_not_installed");
      }
      const target = matchConfiguredSource(source, packages) ?? source;
      const runRemove = requireInvoke();
      const res = await runRemove(piBin, ["remove", target], execOpts(removeTimeoutMs));
      if (res.timedOut || res.code !== 0) {
        throw new HttpError(500, `plugin remove failed: ${failureReason(res, removeTimeoutMs)}`, "plugin_remove_failed");
      }
      return {
        ok: true,
        source,
        action: "removed",
        outputTail: tailOutput(`${res.stdout ?? ""}\n${res.stderr ?? ""}`),
        plugins: describePlugins(),
      };
    });
  }

  return { search, install, remove };
}

/** 边界内共享的错误构造（http.mjs 适配器用；与核心 HttpError 同身份）。 */
export function pluginHttpError(status, message, code) {
  return new HttpError(status, message, code);
}
