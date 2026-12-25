// src/files.mjs —— 客户端可下载 / 可浏览的服务端文件面：允许根解析、Range、ETag、目录列举。
//
// 唯一的安全不变量（PLAN file-download-r1 §1.2）：只允许两个根 ——
//   1) `UPLOAD_DIR` 子树（上传 / 导出 HTML）；2) `session=<id>` 对应会话的 cwd 子树。
// 两者都用 realpath 之后的**路径前缀**判边界（`root` 本身或 `root + sep` 开头），
// 于是 `..` 穿越、符号链接逃逸、兄弟目录（`uploads-evil` 与 `uploads` 同前缀）都只会是
// 403 `path_not_allowed`，不会因为字符串前缀相同而漏放。
//
// 窄口径只读例外（user-todo-20261221-r3 web-files-403 闭环）：AI 汇报交付物
// `AGENT_DIR/state/agent-handoff/briefs/<name>.md` 在不放宽 AGENT_DIR/CONFIG_DIR 其余边界的前提下
// 允许非 operator cookie 读取：绝对路径 realpath 后必须是 briefs 目录的**直接子文件**、
// 文件名匹配 `^[A-Za-z0-9._-]+\.md$`、`stat.isFile()` 且非目录；符号链接逃逸 realpath 后越界同样 403
// `path_not_allowed`。其它 AGENT_DIR 内容（auth.json / 非 .md / 子目录 / 其它 state 目录）仍走 denylist，
// 且不开放任何目录列举。
//
// operator 文件访问（user-todo-20261222 R2 + 复核修复 P1/P2-2）：operator（主令牌/设备令牌/本机回环或
// OTP 已授权 cookie）可读**受控根内**的普通文件 —— 会话 cwd、UPLOAD_DIR、`AGENT_DIR/state/**`、HOME 与
// 系统临时目录（agent 报告）—— 但保留敏感 denylist：`CONFIG_DIR` 整棵、`AGENT_DIR` 除 `state/**` 与
// 根下 `AGENTS.md`（全局工作说明，realpath 精确相等才放行）外整棵
// （auth.json / models-* / mcp / settings / trust / agent-handoff.json / wechat-assistant / sessions / backups …
// 一律 403，不再按文件名枚举）与 HOME 级凭据位置（`.ssh` / `.npmrc` / `.netrc` / `.aws` / `.gnupg` /
// `.kube` / `.docker` / `.config/gcloud` / `.config/gh` / `.git-credentials` 等）。全部按 realpath 判定，
// 符号链接指向真实路径命中同样 403 `path_not_allowed`。非 operator cookie 仍沿用旧的两根 + briefs 窄口边界。
//
// 本模块以纯函数为主（根解析 / Range / ETag / 列举）：server.mjs 只做鉴权、HTTP 头、
// 流式回传与审计日志。`PI_HUB_ALLOW_SESSION_FILES=0` 时会话 cwd 根整体关闭
// （只留 UPLOAD_DIR），请求按 `session_files_disabled` 拒绝。
//
// 两道纵深（FINAL-REVIEW P1-1）：
//   1) 会话 cwd 根只对 operator 开放（`allowSessionRoot`），非 operator cookie 请求 session 根
//      一律 403 `session_files_require_token`；
//   2) 无论哪种身份，命中 hub 自己的 `CONFIG_DIR`（主令牌 / 设备台账）或 `AGENT_DIR` 敏感面
//      一律 403 `path_not_allowed`：会话 cwd 可以是 `$HOME`，那两个目录天然长在允许根里面
//      （`denyRoots` 可注入，默认取 src/config.mjs 的两个常量；operator 视角的 AGENT_DIR 例外只有 `state/**`）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AGENT_DIR, CONFIG_DIR, HOME } from "./config.mjs";
import { HttpError } from "./registry.mjs";

/** `/v1/files/list` 默认条数与上限（一个目录几万条时不能让手机端等一次全量 JSON）。 */
export const DEFAULT_LIST_LIMIT = 200;
export const MAX_LIST_LIMIT = 500;

/** 永远不列的目录名：`.git` 是几万个文件的版本库，列出来既没用又慢。 */
const ALWAYS_SKIP = new Set([".git"]);

/**
 * 会话 cwd 根是否开放（`PI_HUB_ALLOW_SESSION_FILES=0` 关掉）。
 * 读 env 而不缓存：测试与 `serve` 拉起时口径一致，也避免模块期常量带来的假象。
 */
export function sessionFilesEnabled(env = process.env) {
  return String(env.PI_HUB_ALLOW_SESSION_FILES ?? "") !== "0";
}

/**
 * realpath，但目标不存在时用「最近存在的祖先 + 余下路径」拼回来。
 * 为什么不能直接让 realpathSync 抛：抛了就判不了边界，`../nope` 会被当成 404
 * （其实那是越界，必须是 403）。上溯到已存在的祖先再拼，边界判定仍然基于真实路径，
 * 符号链接照样被化解。
 */
function realpathAllowingMissing(abs) {
  let dir = abs;
  let suffix = "";
  for (;;) {
    try {
      const real = fs.realpathSync(dir);
      return suffix ? path.join(real, suffix) : real;
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) return abs;
      suffix = suffix ? path.join(path.basename(dir), suffix) : path.basename(dir);
      dir = parent;
    }
  }
}

/** 唯一的前缀判定：等价于「real 在 root 内」（root 本身也算在根上）。 */
function insideRoot(root, real) {
  return real === root || real.startsWith(root + path.sep);
}

/** 默认的永不外泄目录：hub 自己的状态目录 + pi 的 agent 目录（主令牌/设备台账/provider key）。 */
export function defaultDenyRoots() {
  return [CONFIG_DIR, AGENT_DIR];
}

/** AI 汇报 brief 的窄口径文件名白名单（只认 briefs 目录下的直接 `.md` 子文件）。 */
export const BRIEF_FILE_NAME_RE = /^[A-Za-z0-9._-]+\.md$/;

/**
 * operator 在 AGENT_DIR 内唯一可读的子目录：`state/**`（handoff/taskboard briefs、agent reports 等）。
 * 其余 AGENT_DIR 一律整棵拒绝（复核 P1：`wechat-assistant/credentials.json`、`context-tokens.json`、
 * `sessions/**`、`backups/**`、`settings.json`、`trust.json`、`agent-handoff.json` 都曾按文件名漏放）。
 */
const AGENT_STATE_DIR = "state";

/** operator 也不读的凭据/密钥目录段（按 realpath 路径段匹配，不依赖 HOME 前缀）。 */
const OPERATOR_SENSITIVE_SEGMENTS = [
  [".ssh"],
  [".aws"],
  [".gnupg"],
  [".kube"],
  [".docker"],
  [".password-store"],
  [".config", "gcloud"],
  [".config", "gh"],
  // 复核轮 2 P1：真实凭据位置（~/.pi/wechat/credentials.json、~/.config/phone-clip/token）。
  [".pi", "wechat"],
  [".config", "phone-clip"],
];
/** operator 也不读的凭据文件名（任意目录下的同名文件）。 */
const OPERATOR_SENSITIVE_BASENAMES = new Set([
  ".npmrc",
  ".netrc",
  ".git-credentials",
  ".pypirc",
  ".vault-token",
  ".htpasswd",
  ".pgpass",
  ".bash_history",
  ".zsh_history",
  ".python_history",
]);

function hasSegmentSequence(segments, seq) {
  for (let i = 0; i + seq.length <= segments.length; i += 1) {
    if (seq.every((entry, j) => segments[i + j] === entry)) return true;
  }
  return false;
}

/** HOME 级凭据/密钥位置（复核 P2-2）：operator 任意绝对路径读取不得泛读这些位置。 */
function operatorSensitive(real) {
  const segments = real.split(path.sep).filter(Boolean);
  const base = segments[segments.length - 1] ?? "";
  if (OPERATOR_SENSITIVE_BASENAMES.has(base)) return true;
  return OPERATOR_SENSITIVE_SEGMENTS.some((seq) => hasSegmentSequence(segments, seq));
}

/** AGENT_DIR/state 根（realpath；不存在时用最近存在祖先拼回，边界仍基于真实路径）。 */
function agentStateRootOf() {
  return realpathAllowingMissing(path.resolve(AGENT_DIR, AGENT_STATE_DIR));
}

/**
 * operator 在 AGENT_DIR 内额外可读的**根文件**：全局工作说明 `AGENTS.md`。
 * 只认 realpath 精确相等的那一个文件（普通文件判定在调用方），AGENT_DIR 其余整棵仍走 denylist。
 */
const AGENT_INSTRUCTIONS_FILE = "AGENTS.md";

function agentInstructionsFileOf(agentRoot) {
  return realpathAllowingMissing(path.join(agentRoot, AGENT_INSTRUCTIONS_FILE));
}

/**
 * operator 敏感 denylist：CONFIG_DIR 整棵 + HOME 级凭据路径 + AGENT_DIR 除 state/** 与根 `AGENTS.md` 外整棵（按 realpath 判）。
 */
function operatorDenied(real) {
  const configRoot = realpathAllowingMissing(path.resolve(CONFIG_DIR));
  if (insideRoot(configRoot, real)) return true;
  if (operatorSensitive(real)) return true;
  const agentRoot = realpathAllowingMissing(path.resolve(AGENT_DIR));
  if (!insideRoot(agentRoot, real)) return false;
  if (insideRoot(agentStateRootOf(), real)) return false;
  return real !== agentInstructionsFileOf(agentRoot);
}

/** operator 可读根：UPLOAD_DIR、会话 cwd、AGENT_DIR/state、AGENT_DIR 根 `AGENTS.md`、HOME、系统临时目录与 `/tmp`（realpath 后前缀判定）。 */
function operatorAllowedRootsOf({ uploadRoot, sessionRoot = null }) {
  const roots = [
    uploadRoot,
    agentStateRootOf(),
    agentInstructionsFileOf(realpathAllowingMissing(path.resolve(AGENT_DIR))),
    realpathAllowingMissing(path.resolve(HOME)),
    realpathAllowingMissing(path.resolve(os.tmpdir())),
    // `os.tmpdir()` 跟 `TMPDIR` 走（本机可能是 `~/.cache/pi-tmp`）；字面 `/tmp` 是 agent 报告/脚本的惯例落点。
    realpathAllowingMissing("/tmp"),
  ];
  if (sessionRoot) roots.push(sessionRoot);
  return roots;
}

/** briefs 根（realpath；目录不存在时用最近存在祖先拼回，边界仍基于真实路径）。 */
function briefsRootOf() {
  return realpathAllowingMissing(path.resolve(AGENT_DIR, "state", "agent-handoff", "briefs"));
}

/**
 * 窄口径 brief 解析（仅绝对路径）：
 * - 不在 briefs 目录（realpath 或字面路径均不在）⇒ 返回 null，让调用方走既有根/denylist 逻辑；
 * - 命中 briefs 但非法（非直接子文件 / 非 `.md` / 名字不在白名单 / 目录 / 符号链接逃逸）⇒ 403 `path_not_allowed`；
 * - 合法直接 `.md` 普通文件 ⇒ `{real, root, kind:"brief"}`。
 */
export function resolveBriefDownload(rawPath) {
  if (!isAbsoluteAnywhere(rawPath)) return null;
  const briefsRoot = briefsRootOf();
  const lexical = path.resolve(rawPath);
  const real = realpathAllowingMissing(lexical);
  if (!insideRoot(briefsRoot, real) && !insideRoot(briefsRoot, lexical)) return null;
  const bad = () => ({ error: new HttpError(403, `path is not an allowed handoff brief: ${real}`, "path_not_allowed") });
  if (path.dirname(real) !== briefsRoot || !BRIEF_FILE_NAME_RE.test(path.basename(real))) return bad();
  let stat;
  try {
    stat = fs.statSync(real);
  } catch {
    return { error: new HttpError(404, `brief not found: ${rawPath}`, "file_not_found") };
  }
  if (!stat.isFile()) return bad();
  return { real, root: briefsRoot, kind: "brief" };
}

/** `denyRoots` 入参归一：默认取 `defaultDenyRoots()`，每项都过 realpath（符号链接也算同一棵树）。 */
function denyRootsOf(denyRoots) {
  const raw = denyRoots ?? defaultDenyRoots();
  const out = [];
  for (const entry of Array.isArray(raw) ? raw : [raw]) {
    if (!entry) continue;
    out.push(realpathAllowingMissing(path.resolve(String(entry))));
  }
  return out;
}

function insideDenyRoot(denyRoots, real) {
  return denyRoots.some((root) => insideRoot(root, real));
}

/**
 * 命中 denylist 的 403。`reserved` 让 `pickError` 把它排在其它错误之前：绝对路径会同时落在
 * 「会话根（命中 denylist）」与「UPLOAD_DIR（找不到）」两个候选里，被 404 盖掉就看不见这是安全拒绝。
 */
function reservedError(real) {
  const err = new HttpError(403, `path is reserved by the hub: ${real}`, "path_not_allowed");
  err.reserved = true;
  return err;
}

/** 会话 cwd 根的身份边界：非 operator cookie（网页只读会话）只能用 UPLOAD_DIR 根。 */
function requireSessionToken() {
  return new HttpError(
    403,
    "session files require a primary or device token (cookie cannot use the session cwd root)",
    "session_files_require_token",
  );
}

/** 多个候选根都没命中时选哪个错误：越具体越优先（目录/不存在比「越界」更能指导用户）。 */
const ERROR_PRIORITY = {
  not_a_file: 0,
  file_not_found: 1,
  session_files_disabled: 2,
  path_not_allowed: 3,
};

function pickError(errors) {
  const rank = (err) => (err?.reserved ? -1 : ERROR_PRIORITY[err?.code] ?? 9);
  return [...errors].sort((a, b) => rank(a) - rank(b))[0] ?? new HttpError(404, "file not found", "file_not_found");
}

function uploadRootOf(uploadDir) {
  let root;
  try {
    root = fs.realpathSync(uploadDir);
  } catch {
    throw new HttpError(404, `upload dir does not exist: ${uploadDir}`, "file_not_found");
  }
  return { root, kind: "upload", disabled: false };
}

/**
 * `session=<id>` → 该会话的 cwd 根（realpath）。`disabled` 只是标记（开关关掉时仍然解析，
 * 用来把「只命中 cwd」的请求判成 403 `session_files_disabled` 而不是含混的越界）。
 */
function sessionRootOf({ sessionId, findSession, env }) {
  if (!sessionId) return null;
  const entry = typeof findSession === "function" ? findSession(sessionId) : null;
  if (!entry) throw new HttpError(404, `session not found: ${sessionId}`, "file_not_found");
  if (!entry.cwd) throw new HttpError(404, `session has no cwd: ${sessionId}`, "file_not_found");
  let root;
  try {
    root = fs.realpathSync(entry.cwd);
  } catch {
    throw new HttpError(404, `session cwd not found: ${entry.cwd}`, "file_not_found");
  }
  return { root, kind: "session", disabled: !sessionFilesEnabled(env) };
}

/** 绝对路径判定（跨平台：Windows 的 `C:\\x` 在 POSIX 上也算绝对，别拿它当相对名去拼）。 */
function isAbsoluteAnywhere(raw) {
  return path.isAbsolute(raw) || path.win32.isAbsolute(raw);
}

/**
 * 在某个候选根内解析 `raw`：相对路径按根解析（会话 cwd 场景就是「相对 cwd」），绝对路径原样。
 * 不抛错，返回 `{real, stat}` 或 `{error}`，让调用方按优先级挑错误码。
 */
function resolveInRoot({ root, raw, denyRoots }) {
  const real = realpathAllowingMissing(path.resolve(root, raw));
  if (!insideRoot(root, real)) {
    return { error: new HttpError(403, `path outside ${root}`, "path_not_allowed") };
  }
  if (insideDenyRoot(denyRoots, real)) return { error: reservedError(real) };
  let stat;
  try {
    stat = fs.statSync(real);
  } catch {
    return { error: new HttpError(404, `file not found: ${raw}`, "file_not_found") };
  }
  if (!stat.isFile()) return { error: new HttpError(404, `not a file: ${raw}`, "not_a_file") };
  return { real, stat };
}

/** operator 文件解析：受控根内普通文件 + 敏感 denylist + 会话 cwd 开关。 */
function resolveOperatorDownload({ rawPath, sessionId, uploadDir, findSession, env }) {
  const session = sessionId ? sessionRootOf({ sessionId, findSession, env }) : null;
  const uploadRoot = realpathAllowingMissing(path.resolve(uploadDir));
  let lexical;
  if (isAbsoluteAnywhere(rawPath)) {
    lexical = path.resolve(rawPath);
  } else if (session) {
    lexical = path.resolve(session.root, rawPath);
  } else {
    lexical = path.resolve(uploadRootOf(uploadDir).root, rawPath);
  }
  const real = realpathAllowingMissing(lexical);
  if (operatorDenied(real)) throw reservedError(real);
  if (session && insideRoot(session.root, real) && session.disabled) {
    throw new HttpError(403, "session file access is disabled (PI_HUB_ALLOW_SESSION_FILES=0)", "session_files_disabled");
  }
  const allowedRoots = operatorAllowedRootsOf({ uploadRoot, sessionRoot: session?.root ?? null });
  if (!allowedRoots.some((root) => insideRoot(root, real))) {
    throw new HttpError(403, `path is outside operator-allowed roots: ${real}`, "path_not_allowed");
  }
  let stat;
  try {
    stat = fs.statSync(real);
  } catch {
    throw new HttpError(404, `file not found: ${rawPath}`, "file_not_found");
  }
  if (!stat.isFile()) throw new HttpError(404, `not a file: ${rawPath}`, "not_a_file");
  if (insideRoot(uploadRoot, real)) return { real, root: uploadRoot, kind: "upload" };
  if (session && insideRoot(session.root, real)) return { real, root: session.root, kind: "session" };
  return { real, root: path.dirname(real), kind: "file" };
}

/**
 * 下载用的允许根解析（PLAN file-download-r1 §2.1）。
 * @param {{path: string, sessionId?: string|null, uploadDir: string, findSession?: Function, env?: object,
 *          allowSessionRoot?: boolean, operator?: boolean, denyRoots?: string[]}} opts
 *   `allowSessionRoot=false`（非 operator cookie 身份）时只要带了 `session=<id>` 就 403，不解析、不泄漏会话是否存在。
 *   `operator=true` 时走 operator 受控普通文件读取（允许根：UPLOAD_DIR/会话 cwd/AGENT_DIR/state/AGENT_DIR 根 `AGENTS.md`/HOME/tmpdir；
 *   保留 CONFIG_DIR 整棵、AGENT_DIR 非 state（除根 `AGENTS.md` 外）整棵与 HOME 级凭据 denylist）。
 *   `denyRoots` 默认 `defaultDenyRoots()`（CONFIG_DIR + AGENT_DIR）。
 * @returns {{real: string, root: string, kind: "upload"|"session"|"brief"|"file"}}
 */
export function resolveDownloadRoot({
  path: rawPath,
  sessionId = null,
  uploadDir,
  findSession,
  env = process.env,
  allowSessionRoot = true,
  operator = false,
  denyRoots,
}) {
  if (!rawPath) throw new HttpError(400, "path is required", "invalid_path");
  if (operator) return resolveOperatorDownload({ rawPath, sessionId, uploadDir, findSession, env });
  // brief 窄口先于 session 身份边界：即使带了 session 参数（非 operator cookie 或令牌）也按 briefs 自身规则放行/拒绝。
  const brief = resolveBriefDownload(rawPath);
  if (brief?.error) throw brief.error;
  if (brief) return brief;
  if (sessionId && !allowSessionRoot) throw requireSessionToken();
  const deny = denyRootsOf(denyRoots);
  const session = sessionRootOf({ sessionId, findSession, env });
  // 相对路径**只**按会话 cwd 解析（PLAN §2.1）：否则同一个名字会在 UPLOAD_DIR 里再试一次，
  // 把一个符号链接逃逸判成「uploads 里没这个文件」（404）而不是越界（403）。
  // 绝对路径才能在两个根里挑（客户端手里拿到的都是绝对路径）。
  const candidates = !session
    ? [uploadRootOf(uploadDir)]
    : isAbsoluteAnywhere(rawPath)
      ? [session, uploadRootOf(uploadDir)]
      : [session];
  const errors = [];
  for (const candidate of candidates) {
    const hit = resolveInRoot({ root: candidate.root, raw: rawPath, denyRoots: deny });
    if (!hit.error) {
      if (candidate.disabled) {
        errors.push(
          new HttpError(
            403,
            "session file access is disabled (PI_HUB_ALLOW_SESSION_FILES=0)",
            "session_files_disabled",
          ),
        );
        continue;
      }
      return { real: hit.real, root: candidate.root, kind: candidate.kind };
    }
    errors.push(hit.error);
  }
  throw pickError(errors);
}

/**
 * 列举用的根解析（PLAN file-download-r1 §2.2）：`root=uploads` 或 `session=<id>`，二选一。
 * @param {{sessionId?: string|null, rootKind?: string|null, uploadDir: string, findSession?: Function, env?: object,
 *          allowSessionRoot?: boolean}} opts
 *   `root=uploads` 对 cookie 保持可用（Web 导出/分享），`session=<id>` 需要 `allowSessionRoot`。
 * @returns {{root: string, kind: "upload"|"session"}}
 */
export function resolveListRoot({
  sessionId = null,
  rootKind = null,
  uploadDir,
  findSession,
  env = process.env,
  allowSessionRoot = true,
}) {
  if (rootKind) {
    if (rootKind !== "uploads") throw new HttpError(400, `unknown root: ${rootKind}`, "invalid_root");
    const upload = uploadRootOf(uploadDir);
    return { root: upload.root, kind: upload.kind };
  }
  if (!sessionId) throw new HttpError(400, "session=<id> or root=uploads is required", "session_required");
  if (!allowSessionRoot) throw requireSessionToken();
  const session = sessionRootOf({ sessionId, findSession, env });
  if (session.disabled) {
    throw new HttpError(403, "session file access is disabled (PI_HUB_ALLOW_SESSION_FILES=0)", "session_files_disabled");
  }
  return { root: session.root, kind: session.kind };
}

/** 相对目录规范化：`""`/`.` → 根；`..`/绝对路径/NUL → 400 `invalid_dir`（PLAN §2.2）。 */
function normalizeRelDir(dir) {
  const raw = String(dir ?? "");
  if (!raw || raw === ".") return "";
  if (raw.includes("\0")) throw new HttpError(400, "dir must not contain NUL", "invalid_dir");
  if (path.isAbsolute(raw) || path.win32.isAbsolute(raw)) {
    throw new HttpError(400, "dir must be relative to the root", "invalid_dir");
  }
  const segments = raw.split(/[\\/]+/).filter((s) => s && s !== ".");
  if (segments.includes("..")) throw new HttpError(400, "dir must not contain ..", "invalid_dir");
  return segments.join("/");
}

/**
 * 列一层目录（不递归）：目录在前，然后 mtime 降序、名字升序。
 * 默认跳过所有点文件与 `.git`；`includeHidden` 只放开其它点文件，`.git` 永远不列。
 * 指向根外的符号链接**不列**：点了也是 403，不如不给入口。命中 `denyRoots` 的条目同样不列
 * （断链也一样：点了必失败，不列）。
 * @returns {{entries: Array<{name:string, rel:string, isDir:boolean, size:number, mtime:string}>, truncated:boolean}}
 */
export function listEntries(
  absDir,
  { includeHidden = false, limit = DEFAULT_LIST_LIMIT, root = null, prefix = "", denyRoots } = {},
) {
  const dirents = fs.readdirSync(absDir, { withFileTypes: true });
  const deny = denyRootsOf(denyRoots);
  const entries = [];
  for (const dirent of dirents) {
    const name = dirent.name;
    if (ALWAYS_SKIP.has(name)) continue;
    if (!includeHidden && name.startsWith(".")) continue;
    const abs = path.join(absDir, name);
    // realpath 条目本身（不只符号链接）：`~/.config/pi-hub` 这类目录不是链接，但它在 denylist 里。
    const real = realpathAllowingMissing(abs);
    if (root && !insideRoot(root, real)) continue;
    if (insideDenyRoot(deny, real)) continue;
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch {
      continue;
    }
    entries.push({
      name,
      rel: prefix ? `${prefix}/${name}` : name,
      isDir: stat.isDirectory(),
      size: stat.size,
      mtime: new Date(stat.mtimeMs).toISOString(),
      mtimeMs: stat.mtimeMs,
    });
  }
  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    if (a.mtimeMs !== b.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  const cap = clampLimit(limit);
  const kept = entries.slice(0, cap).map(({ mtimeMs, ...entry }) => entry);
  return { entries: kept, truncated: entries.length > cap };
}

/** `limit` 口径：非数字/<=0 → 默认 200；超过上限 500 收到 500。 */
export function clampLimit(limit) {
  const value = Number(limit);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_LIST_LIMIT;
  return Math.min(Math.floor(value), MAX_LIST_LIMIT);
}

/**
 * `/v1/files/list` 的整份载荷：`{root, dir, parent, entries, truncated}`（PLAN §2.2）。
 * `dir` 是相对根的路径（`""` = 根）；越界 403、不存在 404、目标是文件 404 `not_a_dir`。
 */
export function listFiles({ root, dir = "", limit = DEFAULT_LIST_LIMIT, includeHidden = false, denyRoots }) {
  const rel = normalizeRelDir(dir);
  const deny = denyRootsOf(denyRoots);
  const real = realpathAllowingMissing(path.resolve(root, rel));
  if (!insideRoot(root, real)) throw new HttpError(403, `dir outside ${root}`, "path_not_allowed");
  if (insideDenyRoot(deny, real)) throw reservedError(real);
  let stat;
  try {
    stat = fs.statSync(real);
  } catch {
    throw new HttpError(404, `dir not found: ${rel || "/"}`, "file_not_found");
  }
  if (!stat.isDirectory()) throw new HttpError(404, `not a directory: ${rel}`, "not_a_dir");
  let listed;
  try {
    listed = listEntries(real, { includeHidden, limit, root, prefix: rel, denyRoots: deny });
  } catch (err) {
    // 权限 / 竞态：与 `/v1/workspace` 同口径，403 让客户端退化成一句可读提示，不要 500。
    throw new HttpError(403, `cannot list ${rel || "/"}: ${err.code ?? err.message}`, "path_not_allowed");
  }
  const segments = rel ? rel.split("/") : [];
  return {
    root,
    dir: rel,
    parent: rel === "" ? null : segments.slice(0, -1).join("/"),
    entries: listed.entries,
    truncated: listed.truncated,
  };
}

/**
 * 单段 `Range` 解析（RFC 9110 §14）：`bytes=a-b` / `bytes=a-` / `bytes=-n`。
 * - 没有 Range 头（或空串）→ `null`（按整段 200 回）；
 * - 语法坏 / 多段 / 不可满足（起点 >= size、`a-b` 中 b < a、空文件的任何 Range）→ `{invalid:true}`（416）；
 * - 合法 → `{start,end}`（`end` 超出 size 时按 RFC 收到 size-1，不算错）。
 */
export function rangeFor(header, size) {
  if (header === null || header === undefined) return null;
  const spec = String(header).trim();
  if (!spec) return null;
  const unit = /^bytes\s*=\s*(.+)$/i.exec(spec);
  if (!unit) return { invalid: true };
  const part = unit[1].trim();
  if (part.includes(",")) return { invalid: true }; // 多段不支持：让客户端整段重取，别拼 multipart
  const bounds = /^(\d*)\s*-\s*(\d*)$/.exec(part);
  if (!bounds) return { invalid: true };
  const [, startRaw, endRaw] = bounds;
  if (startRaw === "" && endRaw === "") return { invalid: true };
  const total = Number(size);
  if (!Number.isSafeInteger(total) || total <= 0) return { invalid: true };
  if (startRaw === "") {
    const suffix = Number(endRaw);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { invalid: true };
    return { start: Math.max(0, total - suffix), end: total - 1 };
  }
  const start = Number(startRaw);
  if (!Number.isSafeInteger(start)) return { invalid: true };
  if (start >= total) return { invalid: true };
  if (endRaw === "") return { start, end: total - 1 };
  const end = Number(endRaw);
  if (!Number.isSafeInteger(end) || end < start) return { invalid: true };
  return { start, end: Math.min(end, total - 1) };
}

/** 强 ETag：`"<size>-<mtimeMs>"`（PLAN §2.1 的契约形状）；同文件不改则不变。 */
export function etagFor(stat) {
  return `"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
}

/** RFC 5987 的 `filename*` 值：`encodeURIComponent` 漏掉的 `'()*` 也要百分号转义。 */
function encodeRfc5987(value) {
  return encodeURIComponent(value).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * `content-disposition: attachment; filename="<ascii>"; filename*=UTF-8''<pct>`。
 * ASCII 回落里的非可打印字符与 `"`、`\` 一律换 `_`：header 注入（换行）与引号截断都从这里挡住。
 */
export function contentDisposition(name) {
  const base = path.basename(String(name ?? "")) || "download";
  const ascii = base.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeRfc5987(base)}`;
}
