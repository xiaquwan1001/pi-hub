/**
 * 开机名单/开机收件箱配置（**已冻结**：maintenance-slim-r2 T4）。
 *
 * 归属：boot 面板/开机名单属 pi-auto-boot 插件功能；hub 侧只保留当前窄端点/只读展示形态，
 * 不再扩展。相关协议端点（`ops-boot-list-get/put`、`workspaces-boot-inbox-get/put`）仍留在
 * `protocolVersion=1` 契约里（删除属破坏性变更）；退回插件侧的最小可行方案见
 * `docs/maintenance-slim-r2/T4-REPORT.md`。
 */
// 开机名单 / 开机指令（boot-GUI hub 侧 R3，user-todo-20261222）。
// 定位：hub 做「窄文件读写 + 路径闸 + 名单纯解析校验」（boot-list GUI 的唯一归属方）：
//   - 名单/别名：CONFIG_DIR 下固定三文件（boot-list.txt / boot-aliases.tsv 可写；boot-sessions.json 只读展示）；
//   - 开机指令：<cwd>/.pi/boot/INBOX.md 可写、pointers 只读；cwd 必须命中已知工作区（调用方给 knownCwds）；
//   - 校验/试算：默认走本文件内的纯解析校验（pi-taskboard 0.6.0 起已移除 `boot` 子命令）；
//     env `PI_HUB_BOOT_VALIDATE_BIN` 非空时仍 execFile 固定 argv 调外部校验器（兼容/测试）。
//     外部校验器找不到 / 旧版 / 超时 / 非 JSON / 形状不合约 ⇒ validation.available:false + ok:null（绝不伪造 ok:true）。
// 写盘纪律：同目录 tmp + rename 原子写；覆盖前留 `.bak-<YYYYMMDD-HHmmss>`（0600）；大小上限 64 KiB / 256 KiB。
// 鉴权与 CSRF 在路由层（server.mjs）：这些函数不做 auth 判定，只做文件/路径安全；失败抛 HttpError。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { AGENT_DIR, CONFIG_DIR } from "./config.mjs";
import { HttpError } from "./registry.mjs";
import { normalizeWorkspacePath } from "./workspaces.mjs";

/** 名单 / 别名表写与读显示上限（UTF-8 字节）。 */
export const BOOT_LIST_MAX_BYTES = 65_536;
/** boot-sessions.json（只读展示）与 INBOX.md / pointers 的读写上限（UTF-8 字节）。 */
export const BOOT_SESSIONS_MAX_BYTES = 262_144;
export const BOOT_INBOX_MAX_BYTES = 262_144;
/** INBOX.md 超过 24h 视为 stale（与 pi-auto-boot BOOT_INBOX_STALE_MS 同值；不复制其解析器，只复用阈值）。 */
export const BOOT_INBOX_STALE_MS = 24 * 60 * 60 * 1000;

const LIST_FILE = "boot-list.txt";
const ALIASES_FILE = "boot-aliases.tsv";
const SESSIONS_FILE = "boot-sessions.json";
const INBOX_FILE = "INBOX.md";
const POINTERS_FILE = "pointers";

const BACKUP_KEEP = Object.freeze({ list: 20, aliases: 20, inbox: 10 });
const VALIDATE_TIMEOUT_DEFAULT_MS = 5_000;
const VALIDATE_MAX_BUFFER = 1024 * 1024;
const ARCHIVE_NAME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-INBOX\.md$/;

function localStamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function errText(err) {
  return err?.code ?? err?.message ?? String(err);
}

// ---------- CONFIG_DIR 固定三文件 ----------

/** 解析 CONFIG_DIR 真身：不存在按「目录缺席」返回（GET 不建目录）；存在但读不了/不是目录 → 500 boot_read_failed。 */
function resolveConfigRoot(configDir) {
  const abs = path.resolve(configDir);
  let lst;
  try {
    lst = fs.lstatSync(abs);
  } catch (err) {
    if (err.code === "ENOENT") return { dir: abs, exists: false };
    throw new HttpError(500, `cannot access config dir: ${errText(err)}`, "boot_read_failed");
  }
  let real;
  try {
    real = fs.realpathSync(abs);
  } catch (err) {
    throw new HttpError(500, `cannot resolve config dir: ${errText(err)}`, "boot_read_failed");
  }
  let stat;
  try {
    stat = fs.statSync(real);
  } catch (err) {
    throw new HttpError(500, `cannot stat config dir: ${errText(err)}`, "boot_read_failed");
  }
  if (!stat.isDirectory()) {
    throw new HttpError(500, `config dir is not a directory: ${abs}`, "boot_read_failed");
  }
  return { dir: real, exists: true };
}

/** 读一个 CONFIG_DIR 固定文件：符号链接一律 403；普通文件按上限读；其它异常如实进 readError。 */
function readConfigEntry(root, name, maxBytes) {
  const filePath = path.join(root.dir, name);
  const out = { path: filePath, exists: false, content: null, bytes: null, mtime: null, tooLarge: false, readError: null };
  if (!root.exists) return out;
  let lst;
  try {
    lst = fs.lstatSync(filePath);
  } catch (err) {
    if (err.code === "ENOENT") return out;
    return { ...out, readError: errText(err) };
  }
  if (lst.isSymbolicLink()) {
    throw new HttpError(403, `${name} must not be a symlink`, "path_not_allowed");
  }
  if (!lst.isFile()) {
    return { ...out, exists: true, readError: lst.isDirectory() ? "EISDIR" : "not a regular file" };
  }
  let real;
  try {
    real = fs.realpathSync(filePath);
  } catch (err) {
    return { ...out, exists: true, readError: errText(err) };
  }
  if (real !== filePath) {
    throw new HttpError(403, `${name} resolves outside config dir`, "path_not_allowed");
  }
  const mtime = new Date(lst.mtimeMs).toISOString();
  if (lst.size > maxBytes) {
    return { ...out, exists: true, bytes: lst.size, mtime, tooLarge: true };
  }
  let content;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    return { ...out, exists: true, bytes: lst.size, mtime, readError: errText(err) };
  }
  return { ...out, exists: true, content, bytes: Buffer.byteLength(content, "utf8"), mtime };
}

function readBootFiles(configDir) {
  const root = resolveConfigRoot(configDir);
  return {
    root,
    files: {
      list: readConfigEntry(root, LIST_FILE, BOOT_LIST_MAX_BYTES),
      aliases: readConfigEntry(root, ALIASES_FILE, BOOT_LIST_MAX_BYTES),
      sessions: { ...readConfigEntry(root, SESSIONS_FILE, BOOT_SESSIONS_MAX_BYTES), readOnly: true },
    },
  };
}

/** 只读 `boot-sessions.json` 的 `sessions[].cwd` 字符串（已知工作区来源之一；不复制它的解析器）。 */
export function readBootSessionsCwds({ configDir = CONFIG_DIR } = {}) {
  let entry;
  try {
    const root = resolveConfigRoot(configDir);
    entry = readConfigEntry(root, SESSIONS_FILE, BOOT_SESSIONS_MAX_BYTES);
  } catch {
    return [];
  }
  if (!entry.exists || entry.tooLarge || typeof entry.content !== "string") return [];
  try {
    const doc = JSON.parse(entry.content);
    const rows = Array.isArray(doc?.sessions) ? doc.sessions : [];
    return rows.map((row) => row?.cwd).filter((cwd) => typeof cwd === "string" && cwd.trim().startsWith("/"));
  } catch {
    return [];
  }
}

/** 目标文件写入前的路径闸：符号链接/非普通文件拒绝；realpath 必须正是 configDir 下该名字。 */
function assertConfigWriteTarget(root, name) {
  const filePath = path.join(root.dir, name);
  let lst;
  try {
    lst = fs.lstatSync(filePath);
  } catch (err) {
    if (err.code === "ENOENT") return { filePath, exists: false, content: null };
    throw new HttpError(500, `cannot access ${name}: ${errText(err)}`, "boot_write_failed");
  }
  if (lst.isSymbolicLink()) {
    throw new HttpError(403, `${name} must not be a symlink`, "path_not_allowed");
  }
  if (!lst.isFile()) {
    throw new HttpError(500, `cannot write ${name}: not a regular file`, "boot_write_failed");
  }
  let real;
  try {
    real = fs.realpathSync(filePath);
  } catch (err) {
    throw new HttpError(500, `cannot resolve ${name}: ${errText(err)}`, "boot_write_failed");
  }
  if (real !== filePath) {
    throw new HttpError(403, `${name} resolves outside config dir`, "path_not_allowed");
  }
  let content = null;
  if (lst.size <= BOOT_LIST_MAX_BYTES) {
    try {
      content = fs.readFileSync(filePath, "utf8");
    } catch {
      // 读不到旧内容就当「有变化」继续写（备份仍会做）
    }
  }
  return { filePath, exists: true, content };
}

// ---------- 原子写 / 备份 ----------

/** 覆盖前留一份 `.bak-<stamp>`（0600）；同秒重复写追加 `-n`；只清理同名 `.bak-` 旧份。 */
function backupExisting(filePath, maxKeep) {
  let lst;
  try {
    lst = fs.lstatSync(filePath);
  } catch {
    return null;
  }
  if (!lst.isFile() || lst.isSymbolicLink()) return null;
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const stamp = localStamp();
  let backup = path.join(dir, `${base}.bak-${stamp}`);
  for (let n = 1; fs.existsSync(backup); n++) {
    backup = path.join(dir, `${base}.bak-${stamp}-${n}`);
  }
  try {
    fs.copyFileSync(filePath, backup);
    fs.chmodSync(backup, 0o600);
  } catch (err) {
    throw new HttpError(500, `cannot back up ${base}: ${errText(err)}`, "boot_write_failed");
  }
  pruneBackups(dir, base, maxKeep);
  return backup;
}

function pruneBackups(dir, base, maxKeep) {
  try {
    const prefix = `${base}.bak-`;
    const names = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith(prefix))
      .sort();
    const excess = names.length - maxKeep;
    for (let i = 0; i < excess; i++) {
      try {
        fs.unlinkSync(path.join(dir, names[i]));
      } catch {
        // 清理旧备份 best-effort，不影响主写
      }
    }
  } catch {
    // 列目录失败不影响主写
  }
}

/** 同目录 tmp + rename 原子写（0600）；失败清 tmp 并 500 boot_write_failed。 */
function writeAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `${path.basename(filePath)}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // tmp 不存在/已清：忽略
    }
    throw new HttpError(500, `cannot write ${path.basename(filePath)}: ${errText(err)}`, "boot_write_failed");
  }
}

// ---------- 名单校验（本地纯解析；env 可换外部 CLI） ----------
//
// 历史：起初只转调 pi-taskboard 0.4.3 的 `taskboard boot --validate --json`；pi-taskboard 0.6.0
// （提交 3d1a038）刻意移除了 `boot` 子命令，全机已无该入口。boot-list GUI 归 hub，故默认改为本地
// 纯解析（按 0.4.3 的 errors/warnings/sessions 合约复刻）；env `PI_HUB_BOOT_VALIDATE_BIN` 非空时仍走
// 原外部 CLI 路径（兼容/测试），不可用分支仍诚实降级 `available:false, ok:null`。

const DEFAULT_BOOT_LIST_TIME = "09:00";
const LIST_MAX_AGE_HOURS = 720;
const LIST_KICKOFFS_PER_DAY = 20;

function validateTimeoutMs() {
  const raw = Number(process.env.PI_HUB_BOOT_VALIDATE_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : VALIDATE_TIMEOUT_DEFAULT_MS;
}

/** 外部校验器覆盖：env `PI_HUB_BOOT_VALIDATE_BIN`（未设置/空白 ⇒ 走本地纯解析）。 */
function externalValidatorBin() {
  return typeof process.env.PI_HUB_BOOT_VALIDATE_BIN === "string" ? process.env.PI_HUB_BOOT_VALIDATE_BIN.trim() : "";
}

/**
 * 外部校验命令解析：`.mjs/.cjs/.js` 结尾按脚本走 `node <script>`，其余按可执行命令/PATH 查。
 */
function validatorTarget(bin) {
  if (/\.(?:mjs|cjs|js)$/i.test(bin)) return { command: process.execPath, prefix: [bin] };
  return { command: bin, prefix: [] };
}

function execValidator(command, argv, { cwd, timeoutMs }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      execFile(
        command,
        argv,
        {
          cwd,
          env: process.env,
          timeout: timeoutMs,
          maxBuffer: VALIDATE_MAX_BUFFER,
          killSignal: "SIGKILL",
          windowsHide: true,
        },
        (err, stdout, stderr) => finish({ err, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }),
      );
    } catch (err) {
      finish({ err, stdout: "", stderr: "" });
    }
  });
}

function isValidationIssue(value) {
  return isPlainObject(value) && typeof value.message === "string";
}

function isValidationDoc(doc) {
  return (
    isPlainObject(doc) &&
    typeof doc.ok === "boolean" &&
    Array.isArray(doc.errors) &&
    Array.isArray(doc.warnings) &&
    Array.isArray(doc.sessions) &&
    doc.errors.every(isValidationIssue) &&
    doc.warnings.every(isValidationIssue)
  );
}

function normalizeIssues(list) {
  return list.map((item) => {
    const out = {
      file: typeof item.file === "string" ? item.file : null,
      line: Number.isInteger(item.line) ? item.line : null,
      message: item.message,
    };
    if (typeof item.alias === "string") out.alias = item.alias;
    return out;
  });
}

function formatBootLocalAt(date) {
  const p = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}T${p(date.getHours())}:${p(date.getMinutes())}`;
}

/** 缺省 `at`：`nowMs` 之后的「下一个」本地 HH:MM（今天还没到就今天，否则明天）。 */
function nextBootLocalAtString(nowMs = Date.now(), time = DEFAULT_BOOT_LIST_TIME) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(time ?? "").trim());
  if (!m) throw new Error(`缺省时间必须形如 HH:MM（读到 ${JSON.stringify(time)}）`);
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh > 23 || mm > 59) throw new Error(`缺省时间不合法：${JSON.stringify(time)}`);
  const now = new Date(nowMs);
  const candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm, 0, 0);
  if (candidate.getTime() <= nowMs) candidate.setDate(candidate.getDate() + 1);
  return formatBootLocalAt(candidate);
}

/** `YYYY-MM-DDTHH:MM`（本地时区，无秒）合法性校验，返回毫秒时间戳；不合法抛错。 */
function parseBootAtLocal(text, label = "at") {
  if (typeof text !== "string") throw new Error(`${label} 必须是 "YYYY-MM-DDTHH:MM" 字符串`);
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(text.trim());
  if (!m) throw new Error(`${label} 必须形如 YYYY-MM-DDTHH:MM（本地时区，无秒），读到 ${JSON.stringify(text)}`);
  const [year, month, day, hour, minute] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])];
  const date = new Date(year, month - 1, day, hour, minute, 0, 0);
  const valid =
    date.getFullYear() === year &&
    date.getMonth() === month - 1 &&
    date.getDate() === day &&
    date.getHours() === hour &&
    date.getMinutes() === minute;
  if (!valid) throw new Error(`${label} 不是合法日期时间：${JSON.stringify(text)}`);
  return date.getTime();
}

/** 解析别名表：`<alias> <绝对路径>`；空行/`#` 注释跳过；坏行/重复别名进 errors。 */
function parseBootAliases(text) {
  const map = new Map();
  const errors = [];
  const lines = String(text ?? "").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(/\s+/);
    if (parts.length !== 2) {
      errors.push({ line: i + 1, message: "别名行必须形如 <alias> <绝对路径>" });
      continue;
    }
    const [alias, cwd] = parts;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(alias)) {
      errors.push({ line: i + 1, message: `别名不合法：${JSON.stringify(alias)}` });
      continue;
    }
    if (!path.isAbsolute(cwd)) {
      errors.push({ line: i + 1, alias, message: `别名 ${alias} 的路径必须是绝对路径（读到 ${JSON.stringify(cwd)}）` });
      continue;
    }
    if (map.has(alias)) {
      errors.push({ line: i + 1, alias, message: `别名重复：${alias}` });
      continue;
    }
    map.set(alias, cwd);
  }
  return { map, errors };
}

/** 解析名单文本（纯函数）：@at 缺省时间 + 别名展开 + 重复 cwd warning。 */
function parseBootListText(text, { aliases = new Map(), nowMs = Date.now(), homeDir = null } = {}) {
  const sessions = [];
  const errors = [];
  const warnings = [];
  let defaultAt = null;
  const seen = new Set();
  const lines = String(text ?? "").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith("#")) continue;
    const lineNo = i + 1;
    const tokens = raw.split(/\s+/);
    if (tokens[0] === "@at") {
      if (defaultAt !== null) {
        errors.push({ line: lineNo, message: "@at 只能出现一次" });
        continue;
      }
      if (tokens.length !== 2) {
        errors.push({ line: lineNo, message: "@at 需要且只需要一个时间（YYYY-MM-DDTHH:MM）" });
        continue;
      }
      try {
        parseBootAtLocal(tokens[1], `boot-list@${lineNo}`);
        defaultAt = tokens[1];
      } catch (err) {
        errors.push({ line: lineNo, message: String(err?.message ?? err) });
      }
      continue;
    }
    let lineAt = null;
    let names = tokens;
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(tokens[0])) {
      try {
        parseBootAtLocal(tokens[0], `boot-list@${lineNo}`);
        lineAt = tokens[0];
      } catch (err) {
        errors.push({ line: lineNo, message: String(err?.message ?? err) });
        continue;
      }
      names = tokens.slice(1);
    }
    if (names.length === 0) {
      errors.push({ line: lineNo, message: "该行只有时间没有项目名" });
      continue;
    }
    const at = lineAt ?? defaultAt ?? nextBootLocalAtString(nowMs);
    for (const name of names) {
      let cwd = null;
      if (aliases instanceof Map && aliases.has(name)) cwd = aliases.get(name);
      else if (homeDir) {
        const candidate = path.join(homeDir, name);
        const hasBootFile = (p) => {
          try {
            return fs.existsSync(p);
          } catch {
            return false;
          }
        };
        if (hasBootFile(path.join(candidate, ".pi", "boot", "pointers")) || hasBootFile(path.join(candidate, ".pi", "boot", "INBOX.md"))) {
          cwd = candidate;
        }
      }
      if (!cwd) {
        errors.push({ line: lineNo, alias: name, message: `未知别名 ${name}（不在 boot-aliases.tsv，也不是带 .pi/boot 的 ~/${name}）` });
        continue;
      }
      if (seen.has(cwd)) {
        warnings.push({ line: lineNo, alias: name, message: `重复项目 ${name}（cwd=${cwd}）已忽略` });
        continue;
      }
      seen.add(cwd);
      sessions.push({
        cwd,
        at,
        name: null,
        source: "list",
        alias: name,
        enabled: true,
        maxAgeHours: LIST_MAX_AGE_HOURS,
        limits: { kickoffsPerDay: LIST_KICKOFFS_PER_DAY },
      });
    }
  }
  return { sessions, errors, warnings };
}

function readBootSource(filePath) {
  try {
    return { text: fs.readFileSync(filePath, "utf8"), missing: false, error: null };
  } catch (err) {
    if (err?.code === "ENOENT") return { text: null, missing: true, error: null };
    return { text: null, missing: false, error: err?.code ?? err?.message ?? String(err) };
  }
}

/**
 * 本地校验名单/别名（按 pi-taskboard 0.4.3 validateBootSources 的合约）：
 * 不读 boot-sessions.json、不触网、不写状态；读盘失败/坏名单进 errors，空/缺失名单 ok:true（只 warning）。
 */
function validateBootSourcesLocal({ listPath, aliasesPath }) {
  const errors = [];
  const warnings = [];
  let aliasMap = new Map();
  if (aliasesPath) {
    const aliases = readBootSource(aliasesPath);
    if (aliases.error) {
      errors.push({ file: aliasesPath, line: null, message: `读不了别名表 ${ALIASES_FILE}：${aliases.error}` });
    } else if (!aliases.missing) {
      const parsed = parseBootAliases(aliases.text);
      for (const err of parsed.errors) errors.push({ file: aliasesPath, ...err });
      aliasMap = parsed.map;
    }
  }
  let sessions = [];
  if (listPath) {
    const list = readBootSource(listPath);
    if (list.error) {
      errors.push({ file: listPath, line: null, message: `读不了名单 ${LIST_FILE}：${list.error}` });
    } else if (list.missing) {
      warnings.push({ file: listPath, line: null, message: `名单文件 ${LIST_FILE} 不存在（按空名单处理）` });
    } else {
      const parsed = parseBootListText(list.text, {
        aliases: aliasMap,
        nowMs: Date.now(),
        homeDir: os.homedir(),
      });
      for (const err of parsed.errors) errors.push({ file: listPath, ...err });
      for (const w of parsed.warnings) warnings.push({ file: listPath, ...w });
      sessions = parsed.sessions;
    }
  }
  return { ok: errors.length === 0, errors, warnings, sessions };
}

/** 本地校验结果装配：与外部校验器同形（exitCode 0/2，validator.command=`local`）。 */
function runLocalBootValidate({ listFile, aliasesFile }) {
  const doc = validateBootSourcesLocal({ listPath: listFile, aliasesPath: aliasesFile });
  return {
    available: true,
    ok: doc.ok,
    errors: normalizeIssues(doc.errors),
    warnings: normalizeIssues(doc.warnings),
    sessions: doc.sessions,
    exitCode: doc.ok ? 0 : 2,
    validator: { command: "local", argv: [], timedOut: false },
    error: null,
  };
}

/**
 * 调外部校验器（env `PI_HUB_BOOT_VALIDATE_BIN`，固定 argv `boot --validate --json`，显式给三个路径）。
 * rc=0/2 且 JSON 合约 → 原样透传；找不到/旧版（非 JSON）/超时/其它 rc/形状不合约 → available:false 且 ok:null。
 */
async function runExternalBootValidate({ configDir, listFile, aliasesFile, bin }) {
  const target = validatorTarget(bin);
  const cliArgs = [
    "boot",
    "--validate",
    "--json",
    "--config",
    path.join(configDir, SESSIONS_FILE),
    "--list-file",
    listFile,
    "--aliases-file",
    aliasesFile,
  ];
  const argv = [...target.prefix, ...cliArgs];
  const timeoutMs = validateTimeoutMs();
  const cwd = fs.existsSync(configDir) ? configDir : os.tmpdir();
  const { err, stdout, stderr } = await execValidator(target.command, argv, { cwd, timeoutMs });
  const timedOut = Boolean(err?.killed) || err?.code === "ETIMEDOUT";
  const validator = { command: target.command, argv, timedOut };
  const firstStderr = String(stderr ?? "").trim().split("\n")[0].slice(0, 200);
  const unavailable = (message, exitCode = null) => ({
    available: false,
    ok: null,
    errors: [],
    warnings: [],
    sessions: [],
    exitCode,
    validator,
    error: { code: "boot_validator_unavailable", message },
  });
  if (timedOut) {
    return unavailable(`validator timed out after ${timeoutMs} ms${firstStderr ? ` (${firstStderr})` : ""}`);
  }
  if (err && typeof err.code !== "number") {
    const reason = err.code ?? err.signal ?? err.message ?? "spawn failed";
    return unavailable(`validator unavailable: ${reason}${firstStderr ? ` (${firstStderr})` : ""}`);
  }
  const exitCode = err ? err.code : 0;
  if (exitCode !== 0 && exitCode !== 2) {
    return unavailable(`validator exit code ${exitCode}${firstStderr ? `: ${firstStderr}` : ""}`, exitCode);
  }
  let doc;
  try {
    doc = JSON.parse(String(stdout ?? ""));
  } catch {
    return unavailable(`validator did not return JSON${firstStderr ? `: ${firstStderr}` : ""}`, exitCode);
  }
  if (!isValidationDoc(doc)) {
    return unavailable("validator JSON shape is not {ok,errors,warnings,sessions}", exitCode);
  }
  return {
    available: true,
    ok: doc.ok,
    errors: normalizeIssues(doc.errors),
    warnings: normalizeIssues(doc.warnings),
    sessions: doc.sessions,
    exitCode,
    validator,
    error: null,
  };
}

/** 校验入口：默认本地纯解析；env `PI_HUB_BOOT_VALIDATE_BIN` 非空才走外部 CLI 覆盖。 */
async function runBootValidate({ configDir, listFile, aliasesFile }) {
  const bin = externalValidatorBin();
  if (!bin) return runLocalBootValidate({ listFile, aliasesFile });
  return runExternalBootValidate({ configDir, listFile, aliasesFile, bin });
}

// ---------- 名单端点（GET/PUT /v1/ops/boot-list） ----------

/** GET /v1/ops/boot-list：固定三文件读数 + 当前名单/别名的校验结果（外部校验器不可用就诚实降级）。 */
export async function readBootList({ configDir = CONFIG_DIR } = {}) {
  const { root, files } = readBootFiles(configDir);
  const validation = await runBootValidate({
    configDir: root.dir,
    listFile: files.list.path,
    aliasesFile: files.aliases.path,
  });
  return { ok: true, dir: root.dir, files, validation };
}

function assertContentSize(content, maxBytes, field) {
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > maxBytes) {
    throw new HttpError(413, `${field} exceeds ${maxBytes} bytes (got ${bytes})`, "body_too_large");
  }
}

function copyFallbackEntry(entry, tmpPath) {
  if (!entry.exists) return;
  if (entry.tooLarge) {
    try {
      fs.copyFileSync(entry.path, tmpPath);
    } catch {
      // 复制失败：validator 会按缺失/空名单处理并如实报 warning
    }
    return;
  }
  if (typeof entry.content === "string") {
    try {
      fs.writeFileSync(tmpPath, entry.content, { mode: 0o600 });
    } catch {
      // 同上：不伪造内容
    }
  }
}

/**
 * PUT /v1/ops/boot-list：{listContent?, aliasesContent?, validateOnly?}。
 * - validateOnly:true 只在 os.tmpdir() 的 0700 临时目录试算，不写真实文件；缺的字段复制当前真实内容。
 * - 保存：内容相同不写不备份；有变化先 `.bak-<ts>` 再同目录 tmp+rename；校验 errors 不阻止保存。
 */
export async function saveBootList({ configDir = CONFIG_DIR, body } = {}) {
  if (!isPlainObject(body)) {
    throw new HttpError(400, "body must be a JSON object", "invalid_boot_content");
  }
  const allowed = new Set(["listContent", "aliasesContent", "validateOnly"]);
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) {
      throw new HttpError(400, `unsupported field for boot-list: ${key}`, "invalid_boot_content");
    }
  }
  const hasList = Object.prototype.hasOwnProperty.call(body, "listContent");
  const hasAliases = Object.prototype.hasOwnProperty.call(body, "aliasesContent");
  if (!hasList && !hasAliases) {
    throw new HttpError(400, "listContent or aliasesContent is required", "invalid_boot_content");
  }
  if (hasList && typeof body.listContent !== "string") {
    throw new HttpError(400, "listContent must be a string", "invalid_boot_content");
  }
  if (hasAliases && typeof body.aliasesContent !== "string") {
    throw new HttpError(400, "aliasesContent must be a string", "invalid_boot_content");
  }
  if (body.validateOnly !== undefined && typeof body.validateOnly !== "boolean") {
    throw new HttpError(400, "validateOnly must be a boolean", "invalid_boot_content");
  }
  const validateOnly = body.validateOnly === true;
  if (hasList) assertContentSize(body.listContent, BOOT_LIST_MAX_BYTES, "listContent");
  if (hasAliases) assertContentSize(body.aliasesContent, BOOT_LIST_MAX_BYTES, "aliasesContent");

  if (validateOnly) {
    const root = resolveConfigRoot(configDir);
    const currentList = hasList ? null : readConfigEntry(root, LIST_FILE, BOOT_LIST_MAX_BYTES);
    const currentAliases = hasAliases ? null : readConfigEntry(root, ALIASES_FILE, BOOT_LIST_MAX_BYTES);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hub-boot-validate-"));
    try {
      const tmpList = path.join(tmpDir, LIST_FILE);
      const tmpAliases = path.join(tmpDir, ALIASES_FILE);
      if (hasList) fs.writeFileSync(tmpList, body.listContent, { mode: 0o600 });
      else copyFallbackEntry(currentList, tmpList);
      if (hasAliases) fs.writeFileSync(tmpAliases, body.aliasesContent, { mode: 0o600 });
      else copyFallbackEntry(currentAliases, tmpAliases);
      const validation = await runBootValidate({ configDir: root.dir, listFile: tmpList, aliasesFile: tmpAliases });
      return { ok: true, saved: false, changed: false, validation, backups: [] };
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // 清理失败不影响试算结果
      }
    }
  }

  const absConfig = path.resolve(configDir);
  if (!fs.existsSync(absConfig)) {
    try {
      fs.mkdirSync(absConfig, { recursive: true, mode: 0o700 });
    } catch (err) {
      throw new HttpError(500, `cannot create config dir: ${errText(err)}`, "boot_write_failed");
    }
  }
  const root = resolveConfigRoot(absConfig);
  const plan = [];
  if (hasList) plan.push({ name: LIST_FILE, content: body.listContent, maxKeep: BACKUP_KEEP.list });
  if (hasAliases) plan.push({ name: ALIASES_FILE, content: body.aliasesContent, maxKeep: BACKUP_KEEP.aliases });
  // 先全部过路径闸再落盘：符号链接/类型错误不留下半写状态。
  const targets = plan.map((item) => assertConfigWriteTarget(root, item.name));
  let changed = false;
  const backups = [];
  for (let i = 0; i < plan.length; i++) {
    const item = plan[i];
    const target = targets[i];
    const same = target.exists && target.content !== null && target.content === item.content;
    if (same) continue;
    if (target.exists) {
      const backup = backupExisting(target.filePath, item.maxKeep);
      if (backup) backups.push(backup);
    }
    writeAtomic(target.filePath, item.content);
    changed = true;
  }
  const files = {
    list: readConfigEntry(root, LIST_FILE, BOOT_LIST_MAX_BYTES),
    aliases: readConfigEntry(root, ALIASES_FILE, BOOT_LIST_MAX_BYTES),
    sessions: { ...readConfigEntry(root, SESSIONS_FILE, BOOT_SESSIONS_MAX_BYTES), readOnly: true },
  };
  const validation = await runBootValidate({
    configDir: root.dir,
    listFile: files.list.path,
    aliasesFile: files.aliases.path,
  });
  return { ok: true, saved: true, changed, files, validation, backups };
}

// ---------- 开机指令（GET/PUT /v1/workspaces/boot-inbox?cwd=...） ----------

/** cwd 归一 + 已知工作区校验：400 invalid_path / 404 workspace_not_found；返回 `{requested, real}`。 */
function resolveWorkspaceRoot(rawCwd, knownCwds) {
  if (typeof rawCwd !== "string") {
    throw new HttpError(400, "cwd must be an absolute path", "invalid_path");
  }
  if (/[\0\r\n]/.test(rawCwd)) {
    throw new HttpError(400, "cwd contains control characters", "invalid_path");
  }
  const trimmed = rawCwd.trim();
  if (!trimmed || !trimmed.startsWith("/")) {
    throw new HttpError(400, "cwd must be an absolute path", "invalid_path");
  }
  if (trimmed.split("/").includes("..")) {
    throw new HttpError(400, "cwd must not contain .. segments", "invalid_path");
  }
  const requested = normalizeWorkspacePath(trimmed);
  let real;
  try {
    real = fs.realpathSync(requested);
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") {
      throw new HttpError(404, `workspace not found: ${requested}`, "workspace_not_found");
    }
    throw new HttpError(500, `cannot resolve workspace: ${errText(err)}`, "boot_read_failed");
  }
  let stat;
  try {
    stat = fs.statSync(real);
  } catch {
    throw new HttpError(404, `workspace not found: ${requested}`, "workspace_not_found");
  }
  if (!stat.isDirectory()) {
    throw new HttpError(404, `workspace is not a directory: ${requested}`, "workspace_not_found");
  }
  let matched = false;
  for (const candidate of Array.isArray(knownCwds) ? knownCwds : []) {
    if (typeof candidate !== "string" || !candidate.trim().startsWith("/")) continue;
    const normalized = normalizeWorkspacePath(candidate.trim());
    if (!normalized) continue;
    if (normalized === real || normalized === requested) {
      matched = true;
      break;
    }
    try {
      if (fs.realpathSync(normalized) === real) {
        matched = true;
        break;
      }
    } catch {
      // 已删除的候选工作区不算命中
    }
  }
  if (!matched) {
    throw new HttpError(404, `workspace not in known workspaces: ${requested}`, "workspace_not_found");
  }
  return { requested, real };
}

function isInsideRoot(rootReal, targetReal) {
  return targetReal === rootReal || targetReal.startsWith(rootReal + path.sep);
}

/**
 * `.pi` / `.pi/boot` 目录链闸：已存在的段不得是符号链接、realpath 必须在 root 内（兄弟前缀 `/ws-evil` 不算）。
 * create=true 时按需建 `.pi` 与 `.pi/boot`（0700）并复核 realpath。
 */
function safeBootDir(rootReal, { create }) {
  const piDir = path.join(rootReal, ".pi");
  const bootDir = path.join(piDir, "boot");
  const check = (dir, createIt) => {
    let lst;
    try {
      lst = fs.lstatSync(dir);
    } catch (err) {
      if (err.code === "ENOENT") {
        if (!createIt) return { exists: false, path: dir };
        try {
          fs.mkdirSync(dir, { mode: 0o700 });
        } catch (e) {
          throw new HttpError(500, `cannot create ${path.basename(dir)}: ${errText(e)}`, "boot_write_failed");
        }
        try {
          lst = fs.lstatSync(dir);
        } catch (e) {
          throw new HttpError(500, `cannot access ${path.basename(dir)}: ${errText(e)}`, "boot_read_failed");
        }
      } else {
        throw new HttpError(500, `cannot access ${path.basename(dir)}: ${errText(err)}`, "boot_read_failed");
      }
    }
    if (lst.isSymbolicLink()) {
      throw new HttpError(403, `${path.basename(dir)} must not be a symlink`, "path_not_allowed");
    }
    if (!lst.isDirectory()) {
      throw new HttpError(403, `${path.basename(dir)} is not a directory`, "path_not_allowed");
    }
    let real;
    try {
      real = fs.realpathSync(dir);
    } catch (err) {
      throw new HttpError(500, `cannot resolve ${path.basename(dir)}: ${errText(err)}`, "boot_read_failed");
    }
    if (!isInsideRoot(rootReal, real)) {
      throw new HttpError(403, `${path.basename(dir)} escapes workspace`, "path_not_allowed");
    }
    return { exists: true, path: real };
  };
  check(piDir, create);
  const boot = check(bootDir, create);
  return { bootDir: boot.exists ? boot.path : bootDir, exists: boot.exists };
}

function readBootEntry(bootInfo, name, maxBytes) {
  const filePath = path.join(bootInfo.bootDir, name);
  const out = { path: filePath, exists: false, content: null, bytes: null, mtime: null, mtimeMs: null, tooLarge: false, readError: null };
  if (!bootInfo.exists) return out;
  let lst;
  try {
    lst = fs.lstatSync(filePath);
  } catch (err) {
    if (err.code === "ENOENT") return out;
    return { ...out, readError: errText(err) };
  }
  if (lst.isSymbolicLink()) {
    throw new HttpError(403, `${name} must not be a symlink`, "path_not_allowed");
  }
  if (!lst.isFile()) {
    return { ...out, exists: true, readError: lst.isDirectory() ? "EISDIR" : "not a regular file" };
  }
  let real;
  try {
    real = fs.realpathSync(filePath);
  } catch (err) {
    return { ...out, exists: true, readError: errText(err) };
  }
  if (path.dirname(real) !== bootInfo.bootDir || path.basename(real) !== name) {
    throw new HttpError(403, `${name} escapes boot dir`, "path_not_allowed");
  }
  const mtimeMs = lst.mtimeMs;
  const mtime = new Date(mtimeMs).toISOString();
  if (lst.size > maxBytes) {
    return { ...out, exists: true, bytes: lst.size, mtime, mtimeMs, tooLarge: true };
  }
  let content;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    return { ...out, exists: true, bytes: lst.size, mtime, mtimeMs, readError: errText(err) };
  }
  return { ...out, exists: true, content, bytes: Buffer.byteLength(content, "utf8"), mtime, mtimeMs };
}

/** 写入前对 `<cwd>/.pi/boot/INBOX.md` 做路径闸（symlink/越界拒绝）并读旧内容用于「未变化不写」。 */
function assertInboxWriteTarget(bootInfo, name) {
  const filePath = path.join(bootInfo.bootDir, name);
  let lst;
  try {
    lst = fs.lstatSync(filePath);
  } catch (err) {
    if (err.code === "ENOENT") return { filePath, exists: false, content: null };
    throw new HttpError(500, `cannot access ${name}: ${errText(err)}`, "boot_write_failed");
  }
  if (lst.isSymbolicLink()) {
    throw new HttpError(403, `${name} must not be a symlink`, "path_not_allowed");
  }
  if (!lst.isFile()) {
    throw new HttpError(500, `cannot write ${name}: not a regular file`, "boot_write_failed");
  }
  let real;
  try {
    real = fs.realpathSync(filePath);
  } catch (err) {
    throw new HttpError(500, `cannot resolve ${name}: ${errText(err)}`, "boot_write_failed");
  }
  if (path.dirname(real) !== bootInfo.bootDir || path.basename(real) !== name) {
    throw new HttpError(403, `${name} escapes boot dir`, "path_not_allowed");
  }
  let content = null;
  if (lst.size <= BOOT_INBOX_MAX_BYTES) {
    try {
      content = fs.readFileSync(filePath, "utf8");
    } catch {
      // 读不到旧内容就当「有变化」继续写
    }
  }
  return { filePath, exists: true, content };
}

function resolveAutoStateRoot(explicit) {
  if (typeof explicit === "string" && explicit.trim()) return path.resolve(explicit.trim());
  const envValue = typeof process.env.PI_AUTO_AGENT_STATE === "string" ? process.env.PI_AUTO_AGENT_STATE.trim() : "";
  if (envValue) return path.resolve(envValue);
  return path.join(AGENT_DIR, "state", "auto");
}

/** pi-auto-boot 的消费归档目录（slug + sha256(cwd) 前 8 位；与 pi-auto-core paths.mjs 同口径）。 */
function consumedDirFor(cwd, autoRoot) {
  const slug = cwd.replace(/^[/\\]+/, "").replace(/[^A-Za-z0-9._-]+/g, "_") || "root";
  const tag = createHash("sha256").update(cwd).digest("hex").slice(0, 8);
  return path.join(autoRoot, "boot-consumed", `${slug}-${tag}`);
}

function archiveConsumedAt(name) {
  const iso = name.replace(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-INBOX\.md$/, "$1T$2:$3:$4.$5Z");
  return Number.isFinite(Date.parse(iso)) ? iso : null;
}

/** 只读列消费归档：不区分「已注入」与「超龄归档未注入」（只报存在/数量/最新时间）。 */
function computeConsumption({ requested, real, autoStateRoot }) {
  const autoRoot = resolveAutoStateRoot(autoStateRoot);
  if (requested !== real) {
    return {
      mapped: false,
      dir: null,
      archiveCount: null,
      latestArchive: null,
      latestConsumedAt: null,
      reason: "cwd realpath differs from requested path",
    };
  }
  const dir = consumedDirFor(real, autoRoot);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if (err.code === "ENOENT") {
      return { mapped: true, dir, archiveCount: 0, latestArchive: null, latestConsumedAt: null, reason: null };
    }
    return {
      mapped: false,
      dir,
      archiveCount: null,
      latestArchive: null,
      latestConsumedAt: null,
      reason: `cannot list consumed dir: ${errText(err)}`,
    };
  }
  const archives = names.filter((name) => ARCHIVE_NAME_RE.test(name)).sort();
  const latestArchive = archives.length ? archives[archives.length - 1] : null;
  return {
    mapped: true,
    dir,
    archiveCount: archives.length,
    latestArchive,
    latestConsumedAt: latestArchive ? archiveConsumedAt(latestArchive) : null,
    reason: null,
  };
}

function inspectBootInbox({ rawCwd, knownCwds, create = false, autoStateRoot = null, nowMs = Date.now() }) {
  const { requested, real } = resolveWorkspaceRoot(rawCwd, knownCwds);
  const bootInfo = safeBootDir(real, { create });
  const inboxEntry = readBootEntry(bootInfo, INBOX_FILE, BOOT_INBOX_MAX_BYTES);
  const pointersEntry = readBootEntry(bootInfo, POINTERS_FILE, BOOT_INBOX_MAX_BYTES);
  const consumption = computeConsumption({ requested, real, autoStateRoot });

  let state;
  let stale = false;
  let ageMs = null;
  let willInject = false;
  let reason = null;
  if (inboxEntry.exists && typeof inboxEntry.mtimeMs === "number") {
    ageMs = nowMs - inboxEntry.mtimeMs;
    stale = ageMs > BOOT_INBOX_STALE_MS;
    if (inboxEntry.readError) {
      state = "unknown";
      reason = inboxEntry.readError;
    } else {
      state = stale ? "stale" : "pending";
      willInject = state === "pending";
    }
  } else if (!inboxEntry.exists) {
    if (!consumption.mapped) {
      state = "unknown";
      reason = consumption.reason ?? "consumption mapping unavailable";
    } else {
      state = consumption.archiveCount > 0 ? "consumed" : "none";
    }
  } else {
    state = "unknown";
    reason = inboxEntry.readError ?? "inbox metadata unavailable";
  }

  const inbox = {
    path: inboxEntry.path,
    exists: inboxEntry.exists,
    content: inboxEntry.content,
    bytes: inboxEntry.bytes,
    mtime: inboxEntry.mtime,
    mtimeMs: inboxEntry.mtimeMs,
    state,
    stale,
    ageMs,
    willInject,
    reason,
    tooLarge: inboxEntry.tooLarge,
    readError: inboxEntry.readError,
  };
  const pointers = {
    path: pointersEntry.path,
    exists: pointersEntry.exists,
    content: pointersEntry.content,
    bytes: pointersEntry.bytes,
    mtime: pointersEntry.mtime,
    readOnly: true,
    tooLarge: pointersEntry.tooLarge,
    readError: pointersEntry.readError,
  };
  return { ok: true, cwd: real, bootDir: bootInfo.bootDir, inbox, pointers, consumption };
}

/** GET /v1/workspaces/boot-inbox?cwd=...：INBOX.md 状态（pending/stale/consumed/none/unknown）+ pointers 只读。 */
export async function readBootInbox({ rawCwd, knownCwds = [], autoStateRoot = null } = {}) {
  return inspectBootInbox({ rawCwd, knownCwds, create: false, autoStateRoot });
}

/** PUT /v1/workspaces/boot-inbox?cwd=...：{content}；保存即刷新 mtime（重新激活一次性指令）。
 *  内容未变也走 tmp+rename 刷新 mtime（保留 changed:false，不多做备份）。 */
export async function saveBootInbox({ rawCwd, knownCwds = [], body, autoStateRoot = null } = {}) {
  if (!isPlainObject(body)) {
    throw new HttpError(400, "body must be a JSON object", "invalid_boot_content");
  }
  for (const key of Object.keys(body)) {
    if (key !== "content") {
      const hint = key.startsWith("pointers") ? " (pointers is read-only)" : "";
      throw new HttpError(400, `unsupported field for boot-inbox: ${key}${hint}`, "invalid_boot_content");
    }
  }
  if (typeof body.content !== "string") {
    throw new HttpError(400, "content must be a string", "invalid_boot_content");
  }
  assertContentSize(body.content, BOOT_INBOX_MAX_BYTES, "content");

  const { real } = resolveWorkspaceRoot(rawCwd, knownCwds);
  const bootInfo = safeBootDir(real, { create: true });
  const target = assertInboxWriteTarget(bootInfo, INBOX_FILE);
  const same = target.exists && target.content !== null && target.content === body.content;
  let backup = null;
  if (!same && target.exists) backup = backupExisting(target.filePath, BACKUP_KEEP.inbox);
  writeAtomic(target.filePath, body.content);
  const view = inspectBootInbox({ rawCwd, knownCwds, create: false, autoStateRoot });
  return { ...view, saved: true, changed: !same, backup };
}
