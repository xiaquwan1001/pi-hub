#!/usr/bin/env node
/**
 * A7 门：平台 API 白名单隔离（platform-intent-r1 / PLAN-IMPL2）。
 *
 * 为什么存在：OS/进程级调用（systemd、adb、剪贴板、通知、SharedPreferences、文件系统、TTS…）
 * 必须集中在可枚举的小白名单模块里；换平台时只改白名单里的模块。之前没有任何门扫描平台 API
 * 调用面，宽 grep 连「清单」都不可靠（注释/文案也命中）。
 *
 * 判据（对应 DRAFT-ACCEPTANCE A7）：
 *   S1 server 侧：`pi-hub-server/src/**\/*.mjs` 剥掉 JS 注释后，命中
 *       `child_process` 的 `spawn/spawnSync/execFile/execFileSync/exec/execSync`（导入或 `child_process.<fn>` 调用）
 *       或 `process.platform`；命中文件必须在 `platform-boundary-whitelist-server.txt` 登记。
 *   S2 android 侧：`pi-hub-android/app/src/main/java/dev/pi/hub/*.kt` 剥掉 Kotlin 注释后，命中
 *       `^import (android\.|androidx\.|okhttp3)` 或 OS 级 API token（getSharedPreferences / getSystemService /
 *       startActivity / NotificationManager / ClipboardManager / MediaPlayer / SpeechRecognizer /
 *       ContentResolver / CameraX）；命中文件必须在 `platform-boundary-whitelist-android.txt` 登记。
 *   S2b android 两份清单集合一致性（P2-4）：A5 `pi-hub-android/scripts/platform-whitelist.txt` 与 A7
 *       `platform-boundary-whitelist-android.txt` 解析第一列（A5 `文件名 | 理由` / A7 `套件相对路径 # 理由`）
 *       归一到 android 源码相对路径后集合必须相等；不等 ⇒ FAIL 并打印差集；任一清单缺席 ⇒ SKIP（77）。
 *   S3 web 侧（client-audit 20261224 03-platform-adapt L-W4..W7 / §4 规则 3 对称门）：`pi-hub-server/packages/web/*.js`
 *       剥注释后，命中 `navigator.` / `window.matchMedia` / `ResizeObserver` / `MutationObserver` /
 *       `serviceWorker` / `history.<History API>` 的文件必须在 `platform-boundary-whitelist-web.txt` 登记；
 *       命中 `pi-hub-server/packages/web/...` 相对套件根路径。视觉/语言/分享/观察器/SW 适配模块是合法白名单（L3）。
 *
 * 白名单格式：`<相对路径>  # <理由>`（相对 suite 根，如 `pi-hub-server/src/admin.mjs` / `pi-hub-server/packages/web/app.js`；`#` 开头为注释行）。
 *   - 白名单外命中 ⇒ FAIL，打印 `file:line` 与命中 token；
 *   - 条目缺理由 / 条目指向的文件不存在 ⇒ FAIL（无效条目）；
 *   - 多留条目（文件存在但没有命中）只 NOTE，不误红（同 platform-layer-check 口径）；
 *   - 注释行豁免：先剥注释再扫，只在注释里出现关键字的文件不命中（如 `AttachmentPixels.kt` 注释里的
 *     `ContentResolver`、`admin.mjs` 注释里的 `child_process`）。
 *
 * 退出码（冻结）：0 = 选中侧都过；1 = 有 FAIL（含白名单缺失/格式坏/无效条目）；77 = 缺源码
 *   （诚实 SKIP，规则 30：没跑不是绿；`--side both` 任一侧缺源码即 77）；2 = 用法错。
 *
 * `--selftest`：在 `mktemp -d` 的合成 suite 上跑阴控（独立子进程跑 CLI 验退出码）：
 *   坏样本必红（server 非白名单文件引入 child_process spawnSync / android 非白名单纯文件引入
 *   `import android.content.Context` / 白名单条目缺理由 / A5 与 A7 android 两份清单集合不一致 /
 *   web 非白名单文件命中 `navigator.`）+ 好样本必绿（注释里写 systemctl/document/android import/web 平台 token
 *   不误报，两份 android 清单一致，web 命中文件进白名单后绿）+ 缺源码 ⇒ 77。
 *
 * 用法：node scripts/check-platform-boundary.mjs [--side server|android|web|both|all] [--root <suite 根>] [--selftest]
 *   （`both` = server+android；`all` = server+android+web）
 * 零依赖：只用 `node:fs` / `node:path` / `node:child_process`（仅 selftest 子进程）/ `node:url`。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SELF);
const SCRIPT_REPO = path.resolve(SCRIPT_DIR, ".."); // pi-hub-server 仓根

const SERVER_SRC_REL = "src";
const ANDROID_SRC_REL = "app/src/main/java/dev/pi/hub";
/** A4 批次4：C 并行扫描（显式 --legacy-compat；旧 app/ 默认不变）。 */
const COMPAT_SRC_REL = "legacy-compat/src/main/java/dev/pi/hub";
const WHITELIST_ANDROID_COMPAT = "platform-boundary-whitelist-android-compat.txt";
const WHITELIST_SERVER = "platform-boundary-whitelist-server.txt";
const WHITELIST_ANDROID = "platform-boundary-whitelist-android.txt";
const WHITELIST_WEB = "platform-boundary-whitelist-web.txt";

/** child_process 的进程级调用符号（A7 判据）。 */
const CHILD_PROCESS_SYMBOLS = ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync"];
const CHILD_PROCESS_IMPORT_RE = /\bfrom\s+["'](?:node:)?child_process["']|\brequire\s*\(\s*["'](?:node:)?child_process["']\s*\)|\bimport\s*\(\s*["'](?:node:)?child_process["']\s*\)/;
const CHILD_PROCESS_CALL_RE = new RegExp(`\\bchild_process\\.(?:${CHILD_PROCESS_SYMBOLS.join("|")})\\b`);
const PROCESS_PLATFORM_RE = /\bprocess\.platform\b/;
const SERVER_TOKEN_RE = /\b(?:spawnSync|spawn|execFileSync|execFile|execSync|exec)\b/;

const ANDROID_IMPORT_RE = /^\s*import\s+(?:android\.|androidx\.|okhttp3\b)/;
const ANDROID_OS_RE = /\b(?:getSharedPreferences|getSystemService|startActivity|NotificationManager|ClipboardManager|MediaPlayer|SpeechRecognizer|ContentResolver|CameraX)\b/;

/**
 * web 侧平台 API token（S3）。`history.` 收紧到 History API 成员，避免把局部数组 `history.length`
 * 或字符串 `"pihub.history."` 误判成浏览器历史 API（当前 app.js 只有 `history.replaceState`）。
 */
const WEB_TOKEN_RES = [
  { name: "navigator.", re: /\bnavigator\./ },
  { name: "window.matchMedia", re: /\bwindow\.matchMedia\b/ },
  { name: "ResizeObserver", re: /\bResizeObserver\b/ },
  { name: "MutationObserver", re: /\bMutationObserver\b/ },
  { name: "serviceWorker", re: /\bserviceWorker\b/ },
  { name: "history.", re: /\bhistory\.(?:replaceState|pushState|scrollRestoration|back|forward|go|state)\b/ },
];

/** 剥 JS 注释（保留字符串内容与行号；`//` 行注释与 `/* *\/` 块注释不参与命中）。 */
export function stripJsComments(src) {
  let out = "";
  let i = 0;
  let mode = "code";
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (mode === "code") {
      if (ch === "/" && next === "/") {
        mode = "line";
        out += "  ";
        i += 2;
        continue;
      }
      if (ch === "/" && next === "*") {
        mode = "block";
        out += "  ";
        i += 2;
        continue;
      }
      if (ch === "'") mode = "sq";
      else if (ch === '"') mode = "dq";
      else if (ch === "`") mode = "tpl";
      out += ch;
      i++;
      continue;
    }
    if (mode === "line") {
      if (ch === "\n") {
        mode = "code";
        out += "\n";
      } else out += " ";
      i++;
      continue;
    }
    if (mode === "block") {
      if (ch === "*" && next === "/") {
        mode = "code";
        out += "  ";
        i += 2;
        continue;
      }
      out += ch === "\n" ? "\n" : " ";
      i++;
      continue;
    }
    // 字符串/模板字面量：原样保留（import 的模块名在字符串里），尊转义。
    if (ch === "\\") {
      out += ch + (next ?? "");
      i += 2;
      continue;
    }
    if ((mode === "sq" && ch === "'") || (mode === "dq" && ch === '"') || (mode === "tpl" && ch === "`")) {
      mode = "code";
      out += ch;
      i++;
      continue;
    }
    if (ch === "\n" && mode !== "tpl") mode = "code";
    out += ch;
    i++;
  }
  return out;
}

/** 剥 Kotlin 注释（行/块/嵌套块注释；字符串与原始字符串原样保留；行号不变）。 */
export function stripKotlinComments(src) {
  let out = "";
  let i = 0;
  let blockDepth = 0;
  let inLine = false;
  let inString = false;
  let rawString = false;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (inLine) {
      if (ch === "\n") {
        inLine = false;
        out += ch;
      } else out += " ";
      i++;
      continue;
    }
    if (blockDepth > 0) {
      if (ch === "/" && next === "*") {
        blockDepth++;
        out += "  ";
        i += 2;
        continue;
      }
      if (ch === "*" && next === "/") {
        blockDepth--;
        out += "  ";
        i += 2;
        continue;
      }
      out += ch === "\n" ? "\n" : " ";
      i++;
      continue;
    }
    if (inString) {
      if (rawString) {
        if (ch === '"' && next === '"' && src[i + 2] === '"') {
          inString = false;
          rawString = false;
          out += '"""';
          i += 3;
          continue;
        }
        out += ch;
        i++;
        continue;
      }
      if (ch === "\\") {
        out += ch + (next ?? "");
        i += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
        out += ch;
        i++;
        continue;
      }
      out += ch;
      i++;
      continue;
    }
    if (ch === '"' && next === '"' && src[i + 2] === '"') {
      inString = true;
      rawString = true;
      out += '"""';
      i += 3;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLine = true;
      out += "  ";
      i += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      blockDepth = 1;
      out += "  ";
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * 白名单解析：`<相对路径>  # <理由>`。`#` 开头为注释行。
 * @returns {{entries: Map<string,string>, malformed: {line:number, text:string}[]}}
 */
export function parseWhitelist(text) {
  const entries = new Map();
  const malformed = [];
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith("#")) continue;
    const hash = raw.indexOf("#");
    const file = (hash >= 0 ? raw.slice(0, hash) : raw).trim().replace(/\\/g, "/");
    const reason = hash >= 0 ? raw.slice(hash + 1).trim() : "";
    if (!file || !reason) {
      malformed.push({ line: i + 1, text: raw });
      continue;
    }
    entries.set(file, reason);
  }
  return { entries, malformed };
}

/** 把白名单条目归一成扫描 key（`pi-hub-server/...` 或 `pi-hub-android/...`）。 */
function canonicalKey(entry, prefix) {
  const clean = entry.replace(/^\.\//, "");
  return clean.startsWith(`${prefix}/`) ? clean : `${prefix}/${clean}`;
}

/** android 源码相对路径标记（A5 条目可能是裸文件名或完整路径，统一截到它之后的相对路径）。 */
const ANDROID_SRC_MARKER = `${ANDROID_SRC_REL}/`;

/** A5 `platform-whitelist.txt`（`<文件名> | <理由>`）→ android 源码相对路径集合。 */
export function parseA5AndroidWhitelist(text, marker = ANDROID_SRC_MARKER) {
  const set = new Set();
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const raw = rawLine.trim();
    if (!raw || raw.startsWith("#")) continue;
    const bar = raw.indexOf("|");
    const file = (bar >= 0 ? raw.slice(0, bar) : raw).trim().replace(/`/g, "").replace(/\\/g, "/").replace(/^\.\//, "");
    if (!file) continue;
    const index = file.indexOf(marker);
    set.add(index >= 0 ? file.slice(index + marker.length) : file);
  }
  return set;
}

/** A7 android 白名单条目（`pi-hub-android/...` 或裸相对路径）→ android 源码相对路径。 */
function androidSrcRelOfEntry(entry, marker = ANDROID_SRC_MARKER) {
  const clean = entry.replace(/^\.\//, "");
  const withoutRepo = clean.startsWith("pi-hub-android/") ? clean.slice("pi-hub-android/".length) : clean;
  const index = withoutRepo.indexOf(marker);
  return index >= 0 ? withoutRepo.slice(index + marker.length) : withoutRepo;
}

/** 白名单条目 → 仓内实际文件路径（用于「存在」校验）。 */
function entryPathToRepoFile(entry, repoDir, prefix) {
  const clean = entry.replace(/^\.\//, "");
  const rel = clean.startsWith(`${prefix}/`) ? clean.slice(prefix.length + 1) : clean;
  return path.join(repoDir, rel);
}

function walkMjs(dir) {
  const files = [];
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let names;
    try {
      names = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const item of names) {
      const full = path.join(current, item.name);
      if (item.isDirectory()) stack.push(full);
      else if (item.isFile() && item.name.endsWith(".mjs")) files.push(full);
    }
  }
  files.sort();
  return files;
}

/** 扫一个 server 文件（剥注释后逐行判定）。 */
export function scanServerText(text) {
  const code = stripJsComments(text);
  const hits = [];
  const lines = code.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (CHILD_PROCESS_IMPORT_RE.test(line)) {
      const token = SERVER_TOKEN_RE.exec(line)?.[0] ?? "child_process";
      hits.push({ line: i + 1, token: `child_process:${token}` });
      continue;
    }
    const call = CHILD_PROCESS_CALL_RE.exec(line);
    if (call) {
      hits.push({ line: i + 1, token: call[0] });
      continue;
    }
    if (PROCESS_PLATFORM_RE.test(line)) {
      hits.push({ line: i + 1, token: "process.platform" });
    }
  }
  return hits;
}

/** 扫一个 android 文件（剥注释后逐行判定）。 */
export function scanAndroidText(text) {
  const code = stripKotlinComments(text);
  const hits = [];
  const lines = code.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (ANDROID_IMPORT_RE.test(line)) {
      hits.push({ line: i + 1, token: line.trim().replace(/^import\s+/, "import ") });
      continue;
    }
    const m = ANDROID_OS_RE.exec(line);
    if (m) hits.push({ line: i + 1, token: m[0] });
  }
  return hits;
}

/** 扫一个 web 文件（剥注释后逐行判定；每行合并命中 token）。 */
export function scanWebText(text) {
  const code = stripJsComments(text);
  const hits = [];
  const lines = code.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const tokens = WEB_TOKEN_RES.filter(({ re }) => re.test(lines[i])).map(({ name }) => name);
    if (tokens.length) hits.push({ line: i + 1, token: tokens.join("+") });
  }
  return hits;
}

/** 解析 server/android 源码 dir（suite 布局 / 单仓 CI 布局都认）。 */
function resolveServerRepo(root) {
  const suiteCandidate = path.join(root, "pi-hub-server");
  if (fs.existsSync(path.join(suiteCandidate, SERVER_SRC_REL))) return suiteCandidate;
  if (fs.existsSync(path.join(root, SERVER_SRC_REL)) && fs.existsSync(path.join(root, "package.json"))) return root;
  // CI：cwd = pi-hub-server 仓根，`--root ..` 是 suite 父目录，仓本身就是脚本所在仓。
  if (path.resolve(root) === path.dirname(SCRIPT_REPO) && fs.existsSync(path.join(SCRIPT_REPO, SERVER_SRC_REL))) {
    return SCRIPT_REPO;
  }
  return null;
}

function resolveAndroidRepo(root, legacyCompat = false) {
  const srcRel = legacyCompat ? COMPAT_SRC_REL : ANDROID_SRC_REL;
  const suiteCandidate = path.join(root, "pi-hub-android");
  if (fs.existsSync(path.join(suiteCandidate, srcRel))) return suiteCandidate;
  if (fs.existsSync(path.join(root, srcRel))) return root;
  return null;
}

/**
 * 解析 web 源目录：`PI_HUB_WEB_REPO` 显式覆盖 > 仓内 `<root>/pi-hub-server/packages/web`（repo-slim-r1 G1）
 * > 单仓 `<root>/packages/web` / CI 检出仓 `SCRIPT_REPO/packages/web` > 单仓根含 app.js+index.html 的布局。
 * （旧并排 `pi-hub-web/` 已物理移除，不再作回落。）
 */
function resolveWebRepo(root) {
  if (process.env.PI_HUB_WEB_REPO) {
    const explicit = path.resolve(process.env.PI_HUB_WEB_REPO);
    return fs.existsSync(explicit) && fs.statSync(explicit).isDirectory() ? explicit : null;
  }
  const isRealSuiteRoot = path.resolve(root) === path.dirname(SCRIPT_REPO);
  const candidates = [
    path.join(root, "pi-hub-server", "packages", "web"),
    path.join(root, "packages", "web"),
    ...(isRealSuiteRoot ? [path.join(SCRIPT_REPO, "packages", "web")] : []),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) return dir;
  }
  if (fs.existsSync(path.join(root, "app.js")) && fs.existsSync(path.join(root, "index.html"))) return root;
  return null;
}

/** 白名单文件解析：优先 `<root>/pi-hub-server/scripts/<name>`，回退脚本同目录（CI 单仓布局）。 */
function resolveWhitelistFile(root, name) {
  const inRoot = path.join(root, "pi-hub-server", "scripts", name);
  if (fs.existsSync(inRoot)) return inRoot;
  const beside = path.join(SCRIPT_DIR, name);
  if (fs.existsSync(beside)) return beside;
  return null;
}

/**
 * 跑一次判据（纯判定，不退出 —— 命令行与 selftest 共用）。
 * @returns {{code:number, fails:string[], skips:string[], notes:string[], info:string[]}}
 */
export function runCheck({ root, side = "both", legacyCompat = false }) {
  const fails = [];
  const skips = [];
  const notes = [];
  const info = [];
  const say = (bucket, line) => bucket.push(line);

  const sides = side === "both" ? ["server", "android"] : side === "all" ? ["server", "android", "web"] : [side];

  for (const current of sides) {
    if (current === "server") {
      const repo = resolveServerRepo(root);
      if (!repo) {
        say(skips, `server 侧缺源码（找不到 pi-hub-server/${SERVER_SRC_REL} 或单仓 src）：没跑不是 PASS`);
        continue;
      }
      const whitelistFile = resolveWhitelistFile(root, WHITELIST_SERVER);
      if (!whitelistFile) {
        say(fails, `server 白名单文件缺席：${WHITELIST_SERVER}`);
        continue;
      }
      const { entries, malformed } = parseWhitelist(fs.readFileSync(whitelistFile, "utf8"));
      for (const bad of malformed) {
        say(fails, `server 白名单第 ${bad.line} 行无效（缺理由或缺路径）：${bad.text}`);
      }
      const whitelist = new Map();
      for (const [entry, reason] of entries) {
        const key = canonicalKey(entry, "pi-hub-server");
        const target = entryPathToRepoFile(entry, repo, "pi-hub-server");
        if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
          say(fails, `server 白名单无效条目（文件不存在）：${entry} —— ${reason}`);
          continue;
        }
        whitelist.set(key, reason);
      }
      const files = walkMjs(path.join(repo, SERVER_SRC_REL));
      let hitFiles = 0;
      let hitLines = 0;
      const seen = new Set();
      for (const file of files) {
        const rel = path.relative(repo, file).split(path.sep).join("/");
        const key = `pi-hub-server/${rel}`;
        const hits = scanServerText(fs.readFileSync(file, "utf8"));
        if (!hits.length) continue;
        hitFiles += 1;
        hitLines += hits.length;
        seen.add(key);
        const whitelisted = whitelist.has(key);
        info.push(`server hit ${key} lines=${hits.length}${whitelisted ? " (whitelisted)" : ""}`);
        if (!whitelisted) {
          for (const hit of hits) say(fails, `${key}:${hit.line} 命中 ${hit.token}（未在 ${WHITELIST_SERVER} 登记）`);
        }
      }
      for (const [key, reason] of whitelist) {
        if (!seen.has(key)) say(notes, `server 白名单多留条目（文件存在但无命中）：${key} —— ${reason}`);
      }
      info.push(`server 扫描 ${files.length} 文件，命中 ${hitFiles} 文件 / ${hitLines} 行，白名单 ${whitelist.size} 条（${path.basename(whitelistFile)}）`);
      continue;
    }

    if (current === "android") {
    // android 侧
    const srcRel = legacyCompat ? COMPAT_SRC_REL : ANDROID_SRC_REL;
    const androidMarker = `${srcRel}/`;
    const whitelistName = legacyCompat ? WHITELIST_ANDROID_COMPAT : WHITELIST_ANDROID;
    const repo = resolveAndroidRepo(root, legacyCompat);
    if (!repo) {
      say(skips, `android 侧缺源码（找不到 pi-hub-android/${srcRel}）：没跑不是 PASS`);
      continue;
    }
    const whitelistFile = resolveWhitelistFile(root, whitelistName);
    if (!whitelistFile) {
      say(fails, `android 白名单文件缺席：${whitelistName}`);
      continue;
    }
    const { entries, malformed } = parseWhitelist(fs.readFileSync(whitelistFile, "utf8"));
    for (const bad of malformed) {
      say(fails, `android 白名单第 ${bad.line} 行无效（缺理由或缺路径）：${bad.text}`);
    }
    const whitelist = new Map();
    for (const [entry, reason] of entries) {
      const key = canonicalKey(entry, "pi-hub-android");
      const target = entryPathToRepoFile(entry, repo, "pi-hub-android");
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        say(fails, `android 白名单无效条目（文件不存在）：${entry} —— ${reason}`);
        continue;
      }
      whitelist.set(key, reason);
    }
    const srcDir = path.join(repo, srcRel);
    const files = fs
      .readdirSync(srcDir, { withFileTypes: true })
      .filter((item) => item.isFile() && item.name.endsWith(".kt"))
      .map((item) => path.join(srcDir, item.name))
      .sort();
    let hitFiles = 0;
    let hitLines = 0;
    const seen = new Set();
    for (const file of files) {
      const rel = path.relative(repo, file).split(path.sep).join("/");
      const key = `pi-hub-android/${rel}`;
      const hits = scanAndroidText(fs.readFileSync(file, "utf8"));
      if (!hits.length) continue;
      hitFiles += 1;
      hitLines += hits.length;
      seen.add(key);
      const whitelisted = whitelist.has(key);
      info.push(`android hit ${key} lines=${hits.length}${whitelisted ? " (whitelisted)" : ""}`);
      if (!whitelisted) {
        for (const hit of hits) say(fails, `${key}:${hit.line} 命中 ${hit.token}（未在 ${WHITELIST_ANDROID} 登记）`);
      }
    }
    for (const [key, reason] of whitelist) {
      if (!seen.has(key)) say(notes, `android 白名单多留条目（文件存在但无命中）：${key} —— ${reason}`);
    }
    info.push(`android 扫描 ${files.length} 文件，命中 ${hitFiles} 文件 / ${hitLines} 行，白名单 ${whitelist.size} 条（${path.basename(whitelistFile)}）`);

    // S2b（P2-4）：A5 `pi-hub-android/scripts/platform-whitelist.txt` 与 A7 android 清单文件集合必须相等。
    // C 并行模式比较 `legacy-compat/platform-whitelist.txt` 与 A7 compat 清单。
    const a5File = legacyCompat
      ? path.join(repo, "legacy-compat", "platform-whitelist.txt")
      : path.join(repo, "scripts", "platform-whitelist.txt");
    const a5Label = legacyCompat ? "legacy-compat/platform-whitelist.txt" : "platform-whitelist.txt";
    if (!fs.existsSync(a5File)) {
      say(skips, `android A5 白名单缺席（${path.relative(root, a5File).split(path.sep).join("/") || a5File}）：A5/A7 两份 android 白名单集合一致性未跑，SKIP 不是 PASS`);
      continue;
    }
    const a5Set = parseA5AndroidWhitelist(fs.readFileSync(a5File, "utf8"), androidMarker);
    const a7Set = new Set([...entries.keys()].map((entry) => androidSrcRelOfEntry(entry, androidMarker)));
    const onlyA5 = [...a5Set].filter((file) => !a7Set.has(file)).sort();
    const onlyA7 = [...a7Set].filter((file) => !a5Set.has(file)).sort();
    if (onlyA5.length || onlyA7.length) {
      say(
        fails,
        `android 两份白名单文件集合不一致（A5 ${a5Label} vs A7 ${whitelistName}）：`
          + `仅 A5 有 [${onlyA5.join(", ") || "无"}]；仅 A7 有 [${onlyA7.join(", ") || "无"}]`,
      );
    } else {
      info.push(`android 两份白名单文件集合一致（A5 ${a5Label} = A7 ${whitelistName} = ${a5Set.size} 文件）`);
    }
    continue;
    }

    // web 侧（client-audit 03 L-W4..W7 / §4 规则 3 对称门）
    const webRepo = resolveWebRepo(root);
    if (!webRepo) {
      say(skips, "web 侧缺源码（找不到 packages/web/*.js 或单仓 app.js+index.html）：没跑不是 PASS");
      continue;
    }
    const webWhitelistFile = resolveWhitelistFile(root, WHITELIST_WEB);
    if (!webWhitelistFile) {
      say(fails, `web 白名单文件缺席：${WHITELIST_WEB}`);
      continue;
    }
    const webParsed = parseWhitelist(fs.readFileSync(webWhitelistFile, "utf8"));
    for (const bad of webParsed.malformed) {
      say(fails, `web 白名单第 ${bad.line} 行无效（缺理由或缺路径）：${bad.text}`);
    }
    const webWhitelist = new Map();
    for (const [entry, reason] of webParsed.entries) {
      const key = canonicalKey(entry, "pi-hub-server/packages/web");
      const target = entryPathToRepoFile(entry, webRepo, "pi-hub-server/packages/web");
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        say(fails, `web 白名单无效条目（文件不存在）：${entry} —— ${reason}`);
        continue;
      }
      webWhitelist.set(key, reason);
    }
    const webFiles = fs
      .readdirSync(webRepo, { withFileTypes: true })
      .filter((item) => item.isFile() && item.name.endsWith(".js"))
      .map((item) => path.join(webRepo, item.name))
      .sort();
    let webHitFiles = 0;
    let webHitLines = 0;
    const webSeen = new Set();
    for (const file of webFiles) {
      const rel = path.relative(webRepo, file).split(path.sep).join("/");
      const key = `pi-hub-server/packages/web/${rel}`;
      const hits = scanWebText(fs.readFileSync(file, "utf8"));
      if (!hits.length) continue;
      webHitFiles += 1;
      webHitLines += hits.length;
      webSeen.add(key);
      const whitelisted = webWhitelist.has(key);
      info.push(`web hit ${key} lines=${hits.length}${whitelisted ? " (whitelisted)" : ""}`);
      if (!whitelisted) {
        for (const hit of hits) say(fails, `${key}:${hit.line} 命中 ${hit.token}（未在 ${WHITELIST_WEB} 登记）`);
      }
    }
    for (const [key, reason] of webWhitelist) {
      if (!webSeen.has(key)) say(notes, `web 白名单多留条目（文件存在但无命中）：${key} —— ${reason}`);
    }
    info.push(`web 扫描 ${webFiles.length} 文件，命中 ${webHitFiles} 文件 / ${webHitLines} 行，白名单 ${webWhitelist.size} 条（${path.basename(webWhitelistFile)}）`);
  }

  const code = fails.length ? 1 : skips.length ? 77 : 0;
  return { code, fails, skips, notes, info };
}

// ---------- 合成 suite selftest ----------

/** 合成套件：A5 清单默认由 A7 android 清单派生（文件集合一致），可显式传 a5Whitelist 造不一致样本。 */
function a5FromAndroidWhitelist(androidWhitelist) {
  const { entries } = parseWhitelist(androidWhitelist ?? "");
  const lines = [...entries.keys()].map((key) => `${key.split("/").pop()} | 合成理由（与 A7 同步）`);
  return lines.length ? `${lines.join("\n")}\n` : "# A5 白名单（合成，空）\n";
}

function writeSyntheticSuite(root, { serverFiles = {}, androidFiles = {}, compatFiles = {}, webFiles = {}, serverWhitelist, androidWhitelist, webWhitelist, a5Whitelist, compatWhitelist, a5CompatWhitelist }) {
  const serverDir = path.join(root, "pi-hub-server");
  const androidDir = path.join(root, "pi-hub-android");
  const webDir = path.join(serverDir, "packages", "web");
  fs.mkdirSync(path.join(serverDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(serverDir, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(androidDir, ANDROID_SRC_REL), { recursive: true });
  fs.mkdirSync(path.join(androidDir, COMPAT_SRC_REL), { recursive: true });
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(path.join(serverDir, "package.json"), '{"type":"module"}\n');
  for (const [rel, content] of Object.entries(serverFiles)) {
    const file = path.join(serverDir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  for (const [rel, content] of Object.entries(androidFiles)) {
    const file = path.join(androidDir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  for (const [rel, content] of Object.entries(webFiles)) {
    const file = path.join(webDir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  fs.writeFileSync(path.join(serverDir, "scripts", WHITELIST_SERVER), serverWhitelist ?? "# server 白名单（合成）\n");
  fs.writeFileSync(path.join(serverDir, "scripts", WHITELIST_ANDROID), androidWhitelist ?? "# android 白名单（合成）\n");
  fs.writeFileSync(path.join(serverDir, "scripts", WHITELIST_WEB), webWhitelist ?? "# web 白名单（合成）\n");
  fs.writeFileSync(path.join(serverDir, "scripts", WHITELIST_ANDROID_COMPAT), compatWhitelist ?? "# android C 白名单（合成）\n");
  for (const [rel, content] of Object.entries(compatFiles)) {
    const file = path.join(androidDir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  fs.mkdirSync(path.join(androidDir, "scripts"), { recursive: true });
  fs.writeFileSync(
    path.join(androidDir, "scripts", "platform-whitelist.txt"),
    a5Whitelist ?? a5FromAndroidWhitelist(androidWhitelist),
  );
  fs.mkdirSync(path.join(androidDir, "legacy-compat"), { recursive: true });
  fs.writeFileSync(
    path.join(androidDir, "legacy-compat", "platform-whitelist.txt"),
    a5CompatWhitelist ?? "# A5 C 白名单（合成）\n",
  );
}

/** 独立子进程跑 CLI，验退出码与输出（真实调用面）。 */
function runCli(args) {
  const out = spawnSync(process.execPath, [SELF, ...args], { encoding: "utf8" });
  return { rc: out.status, stdout: out.stdout ?? "", stderr: out.stderr ?? "" };
}

function selftestCase(tmp, name, options, expectations) {
  const root = path.join(tmp, name);
  writeSyntheticSuite(root, options);
  const out = runCli(expectations.args(root));
  const rcOk = out.rc === expectations.expectRc;
  const textOk = !expectations.expectText || `${out.stdout}\n${out.stderr}`.includes(expectations.expectText);
  const ok = rcOk && textOk;
  console.log(
    `[selftest] ${ok ? "PASS" : "FAIL"} ${name}：rc=${out.rc}（期望 ${expectations.expectRc}）`
      + `${expectations.expectText ? `，输出须含 ${JSON.stringify(expectations.expectText)}` : ""} —— ${expectations.why}`,
  );
  if (!ok) {
    for (const line of `${out.stdout}\n${out.stderr}`.split("\n").filter(Boolean).slice(-12)) {
      console.log(`[selftest]   ${line}`);
    }
  }
  return ok;
}

export function selftest() {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "pi-hub-platform-boundary-"));
  const results = [];
  try {
    results.push(
      selftestCase(
        tmp,
        "good-comments-exempt",
        {
          serverFiles: {
            "src/ok.mjs": [
              "// systemctl --user restart 只写在注释里",
              "/* import { spawn } from \"node:child_process\"; // 块注释里的 import 不算 */",
              "export const ok = true;",
              "",
            ].join("\n"),
          },
          androidFiles: {
            "app/src/main/java/dev/pi/hub/Ok.kt": [
              "package dev.pi.hub",
              "// import android.content.Context",
              "/* ContentResolver / getSharedPreferences / import androidx.compose.* */",
              "// systemctl -> document",
              "internal fun ok() = 1",
              "",
            ].join("\n"),
          },
          webFiles: {
            "ok.js": [
              "// navigator.languages / window.matchMedia / ResizeObserver / MutationObserver / serviceWorker / history.replaceState 只在注释里",
              "/* navigator.clipboard.writeText(...) 块注释同样豁免 */",
              "export const ok = true;",
              "",
            ].join("\n"),
          },
          // 两份 android 清单同列 Ok.kt（A5 由 A7 派生）⇒ 一致性不误红。
          androidWhitelist: "# android 白名单（合成）\npi-hub-android/app/src/main/java/dev/pi/hub/Ok.kt  # 注释豁免样本\n",
        },
        {
          why: "注释里的 systemctl/document/child_process/android import/web 平台 token 不误报（注释豁免），两份 android 清单一致 ⇒ 必绿",
          args: (root) => ["--side", "all", "--root", root],
          expectRc: 0,
        },
      ),
    );
    results.push(
      selftestCase(
        tmp,
        "bad-server-child-process",
        {
          serverFiles: {
            "src/leak.mjs": 'import { spawnSync } from "node:child_process";\nexport const leak = () => spawnSync("true");\n',
          },
        },
        {
          why: "server 非白名单文件引入 child_process spawnSync ⇒ 必红并打印 file:line",
          args: (root) => ["--side", "server", "--root", root],
          expectRc: 1,
          expectText: "pi-hub-server/src/leak.mjs:1",
        },
      ),
    );
    results.push(
      selftestCase(
        tmp,
        "bad-android-platform-import",
        {
          androidFiles: {
            "app/src/main/java/dev/pi/hub/Lineage.kt": "package dev.pi.hub\nimport android.content.Context\ninternal fun f(c: Context) = c\n",
          },
        },
        {
          why: "android 非白名单纯文件引入 import android.content.Context ⇒ 必红并打印 file:line",
          args: (root) => ["--side", "android", "--root", root],
          expectRc: 1,
          expectText: "pi-hub-android/app/src/main/java/dev/pi/hub/Lineage.kt:2",
        },
      ),
    );
    results.push(
      selftestCase(
        tmp,
        "bad-android-whitelist-set-mismatch",
        {
          androidWhitelist: "# android 白名单（合成）\n",
          a5Whitelist: "Extra.kt | 只在 A5 多写的一行\n",
        },
        {
          why: "A5 与 A7 两份 android 白名单文件集合不一致（只在 A5 多一行）⇒ 必红并打印差集",
          args: (root) => ["--side", "android", "--root", root],
          expectRc: 1,
          expectText: "白名单文件集合不一致",
        },
      ),
    );
    results.push(
      selftestCase(
        tmp,
        "bad-whitelist-missing-reason",
        {
          serverFiles: { "src/wl.mjs": "export const platform = process.platform;\n" },
          serverWhitelist: "pi-hub-server/src/wl.mjs\n",
        },
        {
          why: "白名单条目缺理由 ⇒ 必红",
          args: (root) => ["--side", "server", "--root", root],
          expectRc: 1,
          expectText: "缺理由",
        },
      ),
    );
    results.push(
      selftestCase(
        tmp,
        "bad-web-platform-api",
        {
          webFiles: { "leak.js": "export const read = () => navigator.languages;\n" },
        },
        {
          why: "web 非白名单文件命中 navigator. ⇒ 必红并打印 file:line（临时注入违规文件阴控）",
          args: (root) => ["--side", "web", "--root", root],
          expectRc: 1,
          expectText: "pi-hub-server/packages/web/leak.js:1",
        },
      ),
    );
    results.push(
      selftestCase(
        tmp,
        "good-web-whitelisted",
        {
          webFiles: { "leak.js": "export const read = () => navigator.languages;\n" },
          webWhitelist: "# web 白名单（合成）\npi-hub-server/packages/web/leak.js  # 合成平台适配：已登记后不报红\n",
        },
        {
          why: "同一违规文件登记进 platform-boundary-whitelist-web.txt 后 ⇒ 必绿（白名单正控）",
          args: (root) => ["--side", "web", "--root", root],
          expectRc: 0,
          expectText: "web 扫描 1 文件",
        },
      ),
    );
    results.push(
      selftestCase(
        tmp,
        "bad-web-matchmedia-leak",
        {
          webFiles: { "viewport-leak.js": "export const wide = () => window.matchMedia(\"(min-width: 900px)\").matches;\n" },
        },
        {
          why: "web 非白名单文件命中 window.matchMedia（L-W1 视口断点渗漏）⇒ 必红并打印 file:line",
          args: (root) => ["--side", "web", "--root", root],
          expectRc: 1,
          expectText: "pi-hub-server/packages/web/viewport-leak.js:1",
        },
      ),
    );
    results.push(
      selftestCase(
        tmp,
        "good-web-matchmedia-whitelisted",
        {
          webFiles: { "platform-viewport-leak.js": "export const wide = () => window.matchMedia(\"(min-width: 900px)\").matches;\n" },
          webWhitelist: "# web 白名单（合成）\npi-hub-server/packages/web/platform-viewport-leak.js  # 合成 L3 视口适配：已登记后不报红\n",
        },
        {
          why: "window.matchMedia 命中文件登记进 web 白名单（platform-viewport 语义）后 ⇒ 必绿（新边界门正控）",
          args: (root) => ["--side", "web", "--root", root],
          expectRc: 0,
          expectText: "web 扫描 1 文件",
        },
      ),
    );
    results.push(
      selftestCase(
        tmp,
        "good-web-history-local-variable",
        {
          webFiles: { "local.js": "const history = [];\nexport const n = history.length;\n" },
        },
        {
          why: "局部数组 history.length 不误报成浏览器 history. API",
          args: (root) => ["--side", "web", "--root", root],
          expectRc: 0,
        },
      ),
    );
    results.push(
      selftestCase(
        tmp,
        "good-android-compat-whitelisted",
        {
          compatFiles: {
            "legacy-compat/src/main/java/dev/pi/hub/OkCompat.kt": "package dev.pi.hub\nimport okhttp3.OkHttpClient\ninternal fun f() = OkHttpClient()\n",
          },
          compatWhitelist: "# A7 C 白名单（合成）\npi-hub-android/legacy-compat/src/main/java/dev/pi/hub/OkCompat.kt  # 合成 C 网络层已登记\n",
          a5CompatWhitelist: "OkCompat.kt | 合成 C 网络层已登记\n",
        },
        {
          why: "C 并行扫描：已登记的平台导入文件 + 两表一致 ⇒ 必绿",
          args: (root) => ["--side", "android", "--root", root, "--legacy-compat"],
          expectRc: 0,
          expectText: "android 两份白名单文件集合一致",
        },
      ),
    );
    results.push(
      selftestCase(
        tmp,
        "bad-android-compat-unlisted",
        {
          compatFiles: {
            "legacy-compat/src/main/java/dev/pi/hub/Lineage.kt": "package dev.pi.hub\nimport android.content.Context\ninternal fun f(c: Context) = c\n",
          },
        },
        {
          why: "C 并行扫描：白名单外平台导入 ⇒ 必红并打印 file:line",
          args: (root) => ["--side", "android", "--root", root, "--legacy-compat"],
          expectRc: 1,
          expectText: "pi-hub-android/legacy-compat/src/main/java/dev/pi/hub/Lineage.kt:2",
        },
      ),
    );
    results.push(
      selftestCase(
        tmp,
        "skip-missing-source",
        {},
        {
          why: "临时根下删掉源码目录（仅有 package.json / 空仓）⇒ 缺源码必 77 诚实 SKIP",
          args: (root) => {
            fs.rmSync(root, { recursive: true, force: true });
            fs.mkdirSync(root, { recursive: true });
            return ["--side", "server", "--root", root];
          },
          expectRc: 77,
          expectText: "SKIP",
        },
      ),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const failed = results.filter((ok) => !ok).length;
  if (failed > 0) {
    console.log(`[selftest] FAIL（${failed} 组样本没落在预期退出码）`);
    return false;
  }
  console.log(`[selftest] PASS（${results.length} 组样本全部落在预期退出码：server/android/web 坏样本红、好样本绿、缺源码 77）`);
  return true;
}

// ---------- 命令行 ----------

function main(argv) {
  if (argv.includes("-h") || argv.includes("--help")) {
    console.log("用法：node scripts/check-platform-boundary.mjs [--side server|android|web|both|all] [--root <suite 根>] [--legacy-compat] [--selftest]");
    return 0;
  }
  let side = "both";
  const sideIndex = argv.indexOf("--side");
  if (sideIndex >= 0) {
    side = argv[sideIndex + 1];
    if (!["server", "android", "web", "both", "all"].includes(side)) {
      console.error("[platform-boundary] 用法错：--side 只接受 server|android|web|both|all");
      return 2;
    }
  }
  const rootIndex = argv.indexOf("--root");
  if (rootIndex >= 0 && (!argv[rootIndex + 1] || argv[rootIndex + 1].startsWith("--"))) {
    console.error("[platform-boundary] 用法错：--root 需要目录参数");
    return 2;
  }
  const consumed = new Set(["--side", "--root", sideIndex + 1, rootIndex + 1].filter((v) => v !== -1));
  const legacyCompat = argv.includes("--legacy-compat");
  const unknown = argv.filter((arg, index) => arg.startsWith("--") && !["--side", "--root", "--selftest", "--legacy-compat"].includes(arg) && !consumed.has(index));
  if (unknown.length) {
    console.error(`[platform-boundary] 用法错：无法识别的参数 ${unknown.join(" ")}`);
    return 2;
  }
  if (argv.includes("--selftest")) return selftest() ? 0 : 1;

  const root = path.resolve(rootIndex >= 0 ? argv[rootIndex + 1] : path.resolve(SCRIPT_REPO, ".."));
  const result = runCheck({ root, side, legacyCompat });
  for (const line of result.info) console.log(`[platform-boundary] INFO ${line}`);
  for (const note of result.notes) console.log(`[platform-boundary] NOTE ${note}`);
  for (const skip of result.skips) console.log(`[platform-boundary] SKIP ${skip}`);
  for (const failure of result.fails) console.log(`[platform-boundary] FAIL ${failure}`);
  const verdict = result.code === 0 ? "PASS" : result.code === 77 ? "SKIP（未全跑：SKIP 不是 PASS）" : "FAIL";
  console.log(`[platform-boundary] ${verdict} side=${side} root=${root} FAIL=${result.fails.length} SKIP=${result.skips.length}`);
  return result.code;
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  process.exit(main(process.argv.slice(2)));
}
