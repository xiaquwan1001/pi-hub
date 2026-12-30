import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_DIR, PI_BIN } from "./config.mjs";

/**
 * hub 自带的 pi 扩展（`extensions/hub-tree.js`）：注册 `/hub-rewind <entryId>`，
 * 供服务端 `/tree <entryId>` 通过扩展命令通道做同会话原地换叶（pi RPC 没有 navigate_tree）。
 * 路径按本模块位置解析（不依赖 cwd / npm 安装形态的 AGENT_DIR）。
 */
export const HUB_TREE_EXTENSION = fileURLToPath(new URL("../extensions/hub-tree.js", import.meta.url));

/**
 * hub 启动 pi 时的扩展加载口径（PLAN auth-simple §3 / C3）。
 *
 * 默认 **不再** 传 `--no-extensions`：pi 按自己的规则发现 `~/.pi/agent/extensions/*`、
 * settings 里 `pi install` 的包、npm/local-packages。手机上触发的会话因此能用桌面扩展
 * 注册的 slash 命令/工具。
 *
 * 三种模式（`extensionsMode()`）：
 * - `all`（默认）：不加 `--no-extensions`；`extensionPaths()` 命中的显式 `-e` 仍作为补充列表
 *   （`better-custom-provider` 注册本机自定义 provider，缺了 `--model custom.*` 会报 Model not found）。
 *   该自动补充服从宿主有效配置：`settings.json` 里同包被 `extensions` 过滤器排除时不再补回；
 *   未登记包暂留原兼容补充，已登记且允许的包保持既有补充与顺序（D29 / P2）。
 *   用户在生效配置中明确指定的路径（`PI_HUB_EXTENSIONS` 显式模式）不受此过滤影响。
 * - `explicit`（`PI_HUB_EXTENSIONS` 用平台路径分隔符串接，POSIX `:` / Windows `;`）：`--no-extensions` + 每个路径一个 `-e`（旧白名单语义），
 *   末尾仍追加 hub 自带的会话树扩展（`/tree <entryId>` 的 `/hub-rewind` 通道）。
 * - `none`（`PI_HUB_EXTENSIONS=off` / `none` / 空串）：只传 `--no-extensions`，不加载任何扩展（旧行为一行回退）。
 *
 * per-session（`POST /v1/sessions {extensions:"all"|"none"}`）只覆盖本次 spawn：`"none"` = `--no-extensions`
 * 但仍加载 hub 自带 `hub-tree`（见 `extensionPlan({session})`）；缺省不传保持上面的 env 口径。
 */
export const OFF_VALUES = Object.freeze(["off", "none"]);
/** `POST /v1/sessions` 可按会话请求的扩展模式（additive；省略 = 走进程 env `PI_HUB_EXTENSIONS`）。 */
export const SESSION_EXTENSIONS = Object.freeze(["all", "none"]);

/** 是否合法的 per-session 扩展请求值（严格 `"all"`/`"none"`，不做 trim/大小写宽容）。 */
export function isSessionExtensions(value) {
  return value === "all" || value === "none";
}

/**
 * 当前 spawn 的扩展加载计划（唯一真源：`piArgs` / `extensionPaths` / 会话回显共用一份）。
 *
 * `session` = per-session 请求（`"all"` / `"none"`，其余/缺省 = 走 env）：
 * - `"none"`：不加载用户/自动发现扩展（`--no-extensions`），但**仍加载 hub 自带**的
 *   `hub-tree`（`/tree <entryId>` 在 none 下仍可用）；
 * - `"all"`：与 env 默认 `all` 同口径（不加 `--no-extensions`，显式 `-e` 命中项作补充）。
 *
 * env 口径（`PI_HUB_EXTENSIONS` 未传 per-session 时保持旧行为）：
 * - `all`（默认）：不加 `--no-extensions`，`-e` 列出 `better-custom-provider` + hub 自带扩展；
 * - `explicit`：`--no-extensions` + 配置路径逐个 `-e`（末尾补缺的 hub 自带扩展）；
 * - `none`（`off`/`none`/空串）：只传 `--no-extensions`，不加载任何扩展（含 hub 自带；旧行为一行回退）。
 * @param {{session?: "all"|"none"|null, cwd?:string, env?: Record<string,string|undefined>}} [opts]
 * @returns {{mode: "all"|"explicit"|"none", extensions: string[], hubExtensions: boolean}}
 */
export function extensionPlan({ session = null, cwd = null, env = process.env } = {}) {
  const hubExtensions = [HUB_TREE_EXTENSION].filter(existsFile);
  const loadsHubExtensions = (extensions) => hubExtensions.length > 0 && hubExtensions.every((p) => extensions.includes(p));
  const appendHub = (extensions) => [...extensions, ...hubExtensions.filter((p) => !extensions.includes(p))];
  const allCandidates = () =>
    [
      path.join(AGENT_DIR, "npm", "node_modules", "better-custom-provider", "index.ts"),
      HUB_TREE_EXTENSION,
    ].filter((p) => existsFile(p) && (p === HUB_TREE_EXTENSION || autoPackageAllowed(p, cwd)));

  if (session === "none") {
    return { mode: "none", extensions: hubExtensions, hubExtensions: loadsHubExtensions(hubExtensions) };
  }
  if (session === "all") {
    const extensions = allCandidates();
    return { mode: "all", extensions, hubExtensions: loadsHubExtensions(extensions) };
  }

  const raw = env.PI_HUB_EXTENSIONS;
  let mode = "all";
  if (raw !== undefined) {
    const text = String(raw).trim().toLowerCase();
    mode = text === "" || OFF_VALUES.includes(text) ? "none" : "explicit";
  }
  if (mode === "none") return { mode, extensions: [], hubExtensions: false };
  if (mode === "explicit") {
    const configured = String(env.PI_HUB_EXTENSIONS ?? "")
      .split(path.delimiter)
      .map((s) => s.trim())
      .filter(Boolean);
    const extensions = appendHub(configured);
    return { mode, extensions, hubExtensions: loadsHubExtensions(extensions) };
  }
  const extensions = allCandidates();
  return { mode: "all", extensions, hubExtensions: loadsHubExtensions(extensions) };
}

/** 进程默认（env）扩展模式：`all` | `explicit` | `none`。 */
export function extensionsMode(env = process.env) {
  return extensionPlan({ env }).mode;
}

/** 进程默认（env）显式 `-e` 路径列表（per-session 覆盖见 `extensionPlan({session})`）。 */
export function extensionPaths(env = process.env) {
  return extensionPlan({ env }).extensions;
}

function existsFile(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

const AUTO_PACKAGE_NAME = "better-custom-provider";

/**
 * Hub 自动补充的 npm 包扩展是否被宿主有效配置排除（D29 / P2）。
 *
 * 只看宿主生效的全局 `settings.json#packages`：
 * - 同包未登记 ⇒ 暂留兼容补充（P2「未登记包暂留兼容」）；
 * - 同包已登记为字符串/对象但未给 `extensions` 过滤 ⇒ 允许，保持既有补充与顺序；
 * - 同包登记的对象给了 `extensions` 过滤 ⇒ 按宿主资源过滤语义判断该入口是否启用
 *   （`[]` 关闭全部；普通模式包含、`!` 排除、`+` 强制包含、`-` 强制排除）。
 * - 项目级 `.pi/settings.json` 只有在传入 `cwd` 时才参与过滤；`piArgs` 的会话调用点会传
 *   spawn cwd。项目项按宿主 identity 规则覆盖同包全局项；`autoload:false` 保持宿主的 delta 语义。
 */
function autoPackageAllowed(extensionPath, cwd = null) {
  const packageRoot = path.dirname(extensionPath);
  const globalSettings = readSettings(path.join(AGENT_DIR, "settings.json"));
  const projectSettings = readProjectSettings(cwd);
  const globalEntry = findPackageEntry(globalSettings, packageRoot, AGENT_DIR);
  const projectEntry = findPackageEntry(projectSettings, packageRoot, projectConfigBase(cwd));

  if (projectEntry && projectEntry.autoload === false && globalEntry) {
    const delta = packageDeltaState(extensionPath, packageRoot, projectEntry);
    return delta === null ? packageEntryAllows(extensionPath, packageRoot, globalEntry) : delta;
  }
  if (projectEntry) return packageEntryAllows(extensionPath, packageRoot, projectEntry);
  if (globalEntry) return packageEntryAllows(extensionPath, packageRoot, globalEntry);
  return true;
}

function readSettings(file) {
  try {
    const raw = fs.readFileSync(file, "utf8");
    const settings = JSON.parse(raw.replace(/^\uFEFF/, ""));
    return settings && typeof settings === "object" ? settings : null;
  } catch {
    return null;
  }
}

function readProjectSettings(cwd) {
  if (typeof cwd !== "string" || !cwd.trim()) return null;
  return readSettings(path.join(path.resolve(cwd), ".pi", "settings.json"));
}

function projectConfigBase(cwd) {
  return typeof cwd === "string" && cwd.trim() ? path.join(path.resolve(cwd), ".pi") : null;
}

function findPackageEntry(settings, packageRoot, baseDir) {
  const entries = Array.isArray(settings?.packages) ? settings.packages : [];
  return entries.find((entry) => {
    const source = typeof entry === "string" ? entry : entry?.source;
    return typeof source === "string" && packageSourceMatches(source, packageRoot, baseDir);
  }) ?? null;
}

function packageEntryAllows(extensionPath, packageRoot, entry) {
  const filter = typeof entry === "object" && entry !== null ? entry.extensions : undefined;
  return filter === undefined ? true : packageFilterAllows(extensionPath, packageRoot, filter);
}

/** `autoload:false` 项是宿主对同包全局项的过滤 delta；未命中时保留全局结果。 */
function packageDeltaState(extensionPath, packageRoot, entry) {
  const filter = typeof entry === "object" && entry !== null ? entry.extensions : undefined;
  if (!Array.isArray(filter) || filter.length === 0) return null;
  const allFiles = manifestExtensionFiles(packageRoot);
  const target = allFiles.find((p) => samePath(p, extensionPath));
  if (!target) return null;
  let matched = false;
  let enabled = true;
  for (const pattern of filter.filter((p) => typeof p === "string")) {
    const exact = isOverridePattern(pattern) && (pattern.startsWith("+") || pattern.startsWith("-"));
    const raw = isOverridePattern(pattern) ? pattern.slice(1) : pattern;
    const matches = exact
      ? matchesAnyExactPattern(target, [raw], packageRoot)
      : matchesAnyPattern(target, [raw], packageRoot);
    if (matches) {
      matched = true;
      enabled = !pattern.startsWith("!") && !pattern.startsWith("-");
    }
  }
  return matched ? enabled : null;
}

function packageSourceMatches(source, packageRoot, baseDir = AGENT_DIR) {
  const text = source.trim();
  if (text === `npm:${AUTO_PACKAGE_NAME}`) return true;
  if (text.startsWith(`npm:${AUTO_PACKAGE_NAME}@`)) return true;
  const isLocal = text.startsWith("/") || text.startsWith("./") || text.startsWith("../") || text.startsWith("~") || text.startsWith("file:");
  if (!isLocal) return false;
  try {
    let p = text;
    if (p.startsWith("file://")) p = fileURLToPath(p);
    else if (p === "~") p = os.homedir();
    else if (p.startsWith("~/")) p = path.join(os.homedir(), p.slice(2));
    const resolved = path.resolve(baseDir ?? AGENT_DIR, p);
    return fs.realpathSync(resolved) === fs.realpathSync(packageRoot);
  } catch {
    return false;
  }
}

function packageFilterAllows(extensionPath, packageRoot, filter) {
  if (!Array.isArray(filter)) return true;
  if (filter.length === 0) return false;
  const allFiles = manifestExtensionFiles(packageRoot);
  const target = allFiles.find((p) => samePath(p, extensionPath));
  if (!target) return false;
  const patterns = filter.filter((p) => typeof p === "string");
  return applyPatterns(allFiles, patterns, packageRoot).has(target);
}

/** 宿主 collectManifestFiles("extensions") 的离线等价：manifest 条目经自身模式过滤后的入口列表。 */
function manifestExtensionFiles(packageRoot) {
  let manifest = null;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8").replace(/^\uFEFF/, ""));
    if (pkg?.pi && Array.isArray(pkg.pi.extensions) && pkg.pi.extensions.every((e) => typeof e === "string")) {
      manifest = pkg.pi.extensions;
    }
  } catch {
    manifest = null;
  }
  if (manifest && manifest.length > 0) {
    const entries = manifest.filter((e) => !isOverridePattern(e));
    const allFiles = entries
      .map((e) => path.resolve(packageRoot, e))
      .filter((p) => existsFile(p));
    const patterns = manifest.filter(isOverridePattern);
    if (patterns.length === 0) return allFiles;
    return allFiles.filter((p) => applyPatterns(allFiles, patterns, packageRoot).has(p));
  }
  const dir = path.join(packageRoot, "extensions");
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((d) => (d.isFile() || d.isSymbolicLink()) && /\.(ts|js)$/.test(d.name))
      .map((d) => path.join(dir, d.name));
  } catch {
    return [];
  }
}

function isOverridePattern(s) {
  return s.startsWith("!") || s.startsWith("+") || s.startsWith("-");
}

function applyPatterns(allFiles, patterns, baseDir) {
  const includes = [], excludes = [], forceIncludes = [], forceExcludes = [];
  for (const p of patterns) {
    if (p.startsWith("+")) forceIncludes.push(p.slice(1));
    else if (p.startsWith("-")) forceExcludes.push(p.slice(1));
    else if (p.startsWith("!")) excludes.push(p.slice(1));
    else includes.push(p);
  }
  let result = includes.length === 0 ? [...allFiles] : allFiles.filter((f) => matchesAnyPattern(f, includes, baseDir));
  if (excludes.length > 0) result = result.filter((f) => !matchesAnyPattern(f, excludes, baseDir));
  if (forceIncludes.length > 0) {
    for (const f of allFiles) {
      if (!result.includes(f) && matchesAnyExactPattern(f, forceIncludes, baseDir)) result.push(f);
    }
  }
  if (forceExcludes.length > 0) result = result.filter((f) => !matchesAnyExactPattern(f, forceExcludes, baseDir));
  return new Set(result);
}

/**
 * 宿主 utils/paths.normalizePath 的离线等价：只做 `~` 展开与 `file://` 转换，
 * **不**做 `path.normalize`——`./index.ts` 保持 `./` 前缀，minimatch 不匹配 `index.ts`。
 */
function hostNormalizePath(input) {
  let normalized = input;
  const home = os.homedir();
  if (normalized === "~") return home;
  if (normalized.startsWith("~/")) return path.join(home, normalized.slice(2));
  if (/^file:\/\//.test(normalized)) return fileURLToPath(normalized);
  return normalized;
}

/** 宿主普通模式匹配：保留 `./` 前缀，只测试相对路径、文件名与绝对路径。 */
function matchesAnyPattern(filePath, patterns, baseDir) {
  const rel = toPosix(path.relative(baseDir, filePath));
  const name = path.basename(filePath);
  const filePosix = toPosix(filePath);
  return patterns.some((pattern) => {
    const normalized = toPosix(hostNormalizePath(pattern));
    const re = globToRegExp(normalized);
    return re.test(rel) || re.test(name) || re.test(filePosix);
  });
}

/** 宿主精确模式规则：先剥掉一个前导 `./`（normalizeExactPattern），再按普通规则规范化。 */
function normalizeExactPattern(pattern) {
  const stripped = pattern.startsWith("./") || pattern.startsWith(".\\") ? pattern.slice(2) : pattern;
  return hostNormalizePath(stripped);
}

function matchesAnyExactPattern(filePath, patterns, baseDir) {
  const rel = toPosix(path.relative(baseDir, filePath));
  const filePosix = toPosix(filePath);
  return patterns.some((pattern) => {
    const normalized = toPosix(normalizeExactPattern(pattern));
    return normalized === rel || normalized === filePosix;
  });
}

function toPosix(p) {
  return p.split(path.sep).join("/");
}

/** 最小 glob→RegExp：`**` 跨目录，`*`/`?` 不跨 `/`，方括号取字符集。 */
function globToRegExp(pattern) {
  let out = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") { out += ".*"; i += 1; }
      else out += "[^/]*";
    } else if (ch === "?") out += "[^/]";
    else if (ch === "[") {
      const end = pattern.indexOf("]", i + 1);
      if (end === -1) out += "\\[";
      else {
        const body = pattern.slice(i + 1, end).replace(/\\/g, "\\\\");
        out += `[${body.startsWith("!") ? "^" + body.slice(1) : body}]`;
        i = end;
      }
    } else out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`${out}$`);
}

function samePath(a, b) {
  if (toPosix(path.resolve(a)) === toPosix(path.resolve(b))) return true;
  try {
    return toPosix(fs.realpathSync(a)) === toPosix(fs.realpathSync(b));
  } catch {
    return false;
  }
}

/**
 * @param {{cwd?:string, sessionId?:string, name?:string|null, model?:string|null, thinkingLevel?:string|null, noSession?:boolean,
 *          extensions?:"all"|"none"|null}} opts
 *   `extensions` = per-session 扩展请求（additive；省略/null = 走 env `PI_HUB_EXTENSIONS`）。
 * @returns {string[]}
 */
export function piArgs(opts = {}) {
  const plan = extensionPlan({
    session: isSessionExtensions(opts.extensions) ? opts.extensions : null,
    cwd: opts.cwd ?? null,
  });
  const args = ["--mode", "rpc"];
  if (plan.mode !== "all") args.push("--no-extensions");
  for (const ext of plan.extensions) args.push("-e", ext);
  if (opts.noSession) args.push("--no-session");
  // 不给 --session-dir：默认目录会按 cwd 分到 --<path>-- 子目录，与桌面 TUI 共用同一批会话。
  // 显式传 --session-dir 会让 pi 把会话文件平铺在根目录（实测），手机与桌面就不共享了。
  if (opts.sessionId) args.push("--session-id", opts.sessionId);
  if (opts.name) args.push("--name", opts.name);
  if (opts.model) args.push("--model", opts.model);
  if (opts.thinkingLevel) args.push("--thinking", opts.thinkingLevel);
  return args;
}

export { PI_BIN };
