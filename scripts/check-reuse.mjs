#!/usr/bin/env node
/**
 * 通用「防重复 / 防漂移」门（client-audit 20261224 02-framework-reuse §7「新增防重复门禁的通用做法」）。
 *
 * 为什么存在：审计 02 发现「同一套自研底座在端内复制了 2–4 份」（web 目录浏览器/下载/剪贴板/JSON 转义、
 * android 转义/目录上溯/剪贴板），以及一批「已收口但没人钉住」的公共出口。既有 `test/web-reuse.mjs`（web
 * 目录浏览器/剪贴板）+ `check-platform-boundary.mjs`（平台 API 白名单）只覆盖各自窄面，本门是跨端统一入口：
 *   R1 符号唯一性：已收口的公共函数名按端统计 `function`/`fun` 定义次数，只能 =1（已合并的计入）；
 *      仍待收口的（审计 §4 已登记的双写）走「定义白名单」：只允许出现在登记文件里，且定义次数只减不增；
 *      已删除的旧私有实现（android `escapeJsonString`/`escapeReadAt`…）必须保持 0 处。
 *   R2 重复窗口棘轮：去注释 + 归一空白后的跨文件 ≥8 行完全相同的窗口计数，按端写入基线，只减不增
 *      （8 行窗口须含 ≥2 条实质行——纯括号/逗号行与 `import` 行不算，避免 `} } }` 噪声假窗口）。
 *   R3 平台旁路计数棘轮：web `navigator.clipboard` 只允许 `clipboard.js`（共 1 处）、`window.confirm`/
 *      `window.prompt` 已清零保持 0；android `getSystemService(CLIPBOARD_SERVICE)`/`setPrimaryClip(` 只允许
 *      收口在 `Clipboard.kt`（1 个文件），出现次数只减不增。
 *
 * 与既有门的关系（单一入口、不重复造轮子）：注释剥离直接复用 `check-platform-boundary.mjs` 的
 * `stripJsComments`/`stripKotlinComments`；`test/web-reuse.mjs` 继续钉 web 目录浏览器落点与 `clipboard.js`
 * 兜底实现，本门只做跨端计数棘轮，不重复断言其内部实现细节。
 *
 * 退出码（冻结）：0 = 全部 PASS；1 = 有 FAIL；77 = 缺源码（缺 web 或 android，诚实 SKIP，规则 30）；2 = 用法错。
 *
 * `--selftest`：合成临时 suite + 独立子进程 CLI，逐条阴控（临时副本注入重复函数/裸 clipboard/重复窗口/
 *   白名单外定义/已删旧函数 ⇒ 对应判据必红；干净样本必绿；缺源码 ⇒ 77），证明门不是假绿。
 *
 * 用法：node scripts/check-reuse.mjs [--root <suite 根>] [--selftest]
 * 零依赖：只用 `node:fs` / `node:path` / `node:child_process`（仅 selftest 子进程）/ `node:url`。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { stripJsComments, stripKotlinComments } from "./check-platform-boundary.mjs";

const SELF = fileURLToPath(import.meta.url);
const SCRIPT_REPO = path.resolve(path.dirname(SELF), "..");
const ANDROID_SRC_REL = "app/src/main/java/dev/pi/hub";
/** A4 批次4 并行入口：C 的源码目录；默认仍扫旧 app/。 */
const COMPAT_SRC_REL = "legacy-compat/src/main/java/dev/pi/hub";

/** 重复窗口口径（审计 02 §7.2）：≥8 行完全相同、跨文件、去注释+归一空白。 */
export const WINDOW_LINES = 8;
export const WINDOW_MIN_SUBSTANTIVE = 2;

/**
 * web 侧已收口的公共纯函数/出口：全仓定义恰 1 处（定义白名单只约束次数，不钉文件——挪文件不算回归）。
 * 来源：审计 02 §3「自研基础组件清单（已抽出并被复用）」+ client-audit 落地批次。
 */
export const WEB_UNIQUE_SYMBOLS = [
  "joinDir", // dir-browser.js（宿主目录浏览器纯逻辑，R1）
  "parentDir",
  "ensureHome",
  "listHostDir",
  "copyText", // clipboard.js（剪贴板唯一入口，R1/W6）
  "openModal", // modal-focus.js（弹层生命周期单入口，R3）
  "closeModal",
  "modalOpened",
  "modalClosed",
  "openAnchoredPopup", // anchored-popup.js（锚定/长按浮层底座，R4/W5）
  "closeAnchoredPopup",
  "bindLongPress",
  "searchablePreview", // drawer-search.js（搜索摘要剥附件尾注，X3）
  "normalizeWorkspacePath", // workspaces.js（路径归一，X1）
  "displayPathLabel", // model-view.js（路径展示，X2）
  "rowMenuTrigger", // model-menu.js（长按阈值判定，X33）
  "queuedEchoIndex", // echo.js（W9 已收口：state.js 改为 import，不再逐字复制）
];

/**
 * web 侧仍待收口的同名双写（审计 02 §4.1 已登记、本轮未合并）：走「定义白名单」——
 * 只允许出现在登记文件里，总数 ≤ maxDefs（只减不增）。收口后可从此表删除并计入 WEB_UNIQUE_SYMBOLS。
 */
export const WEB_MULTI_WHITELIST = [
  { name: "downloadBlob", maxDefs: 2, files: ["actions.js", "share-card.js"], reason: "W4 收口剩 2 份（share-card.js 自建一份待合并）" },
  { name: "formatFileSize", maxDefs: 2, files: ["attachments.js", "locale-format.js"], reason: "W8：attachments.js 是委托 locale-format.js 的包装导出" },
  { name: "isFoldElement", maxDefs: 2, files: ["scroll-anchor.js", "message-bind.js"], reason: "W10 逐字复制待收口" },
  { name: "firstRunGuide", maxDefs: 2, files: ["model-firstrun.js", "model-update.js"], reason: "W11 同名分叉待收口" },
];

/** android 侧已收口的公共函数：全仓定义恰 1 处（审计 02 §3/§4.2 落地批次）。 */
export const ANDROID_UNIQUE_SYMBOLS = [
  "normalizeCwd", // WorkspacePaths.kt（路径归一，X1）
  "canonicalWorkspacePath",
  "pickerJoinDir", // GroupDirPicker.kt（目录进入，A2）
  "pathParent", // GroupDirPicker.kt（路径上溯）
  "pathDisplayLabel", // Ui.kt（路径展示，X2）
  "shortenPath",
  "jsonString", // JsonText.kt（JSON 字符串字面量转义，A4）
  "escapeLineField", // JsonText.kt（行式键值转义，A4）
  "unescapeLineField",
  "copyToClipboard", // Clipboard.kt（剪贴板唯一写出口，A5）
  "readClipboardText", // Clipboard.kt（唯一读出口）
  "writeClipboardText",
  "shouldShowCopyToast",
  "readSelectionViaCopy",
  "formatFileSize", // FileDownload.kt（委托 LocaleFormat，X7）
  "formatFileSizeLocale", // LocaleFormat.kt
];

/** android 已删除的旧私有转义实现（审计 02 A4 收口）：必须保持 0 处。 */
export const ANDROID_FORBIDDEN_SYMBOLS = [
  "escapeJsonString",
  "escapeDraft",
  "unescapeDraft",
  "escapeReadAt",
  "unescapeReadAt",
];

/**
 * R3 平台旁路口径：web 侧剪贴板统一入口在 clipboard.js（只允许 1 处）；原生阻塞对话框已清零。
 * android 侧剪贴板平台 API 只允许收口在 Clipboard.kt（1 个文件），出现次数只减不增。
 */
export const WEB_BYPASS = {
  navigatorClipboard: { max: 1, onlyFiles: ["clipboard.js"] },
  windowConfirm: { max: 0, onlyFiles: [] },
  windowPrompt: { max: 0, onlyFiles: [] },
};

export const ANDROID_BYPASS = {
  onlyFiles: ["Clipboard.kt"],
  clipboardServiceCalls: 3, // Clipboard.kt 的写/读/选区三处
  setPrimaryClipCalls: 2, // writeClipboardText + readSelectionViaCopy 恢复旧剪贴板
};

/**
 * R2 重复窗口基线（只减不增）：client-audit-20261224 收口后实测值（2026-12-24 复算）。
 * web 8 窗口：actions↔sessions / actions↔session-delete 的 state 初始化序列（4+2）、
 *   drawer-search↔model-queue 剥附件尾注循环（2）。
 * android 22 窗口：Api↔LiveFrame 引号扫描（3）、QueueOps↔SessionOrder 剥尾注（3）、
 *   Settings↔Ui 眼睛图标（3）、SubagentUi↔Ui 生成中指示块/滚动坐标（8）、Tutorial↔Ui 壳（2）、
 *   FileBrowser↔Ui 行文本（1）。
 */
export const DEFAULT_BASELINE = {
  web: { dupWindows: 8 },
  android: { dupWindows: 22 },
};

// ---------- 文件枚举 ----------

function walkJs(dir, rel = "") {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const entry of entries) {
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (["dist", "scripts", "node_modules"].includes(entry.name)) continue;
      out.push(...walkJs(dir, relPath));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".js")) out.push(relPath);
  }
  return out;
}

function listAndroidKt(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((item) => item.isFile() && item.name.endsWith(".kt"))
    .map((item) => item.name)
    .sort();
}

/**
 * 解析 suite 布局：web 优先仓内 `<root>/pi-hub-server/packages/web`（repo-slim-r1 G1，支持
 * `PI_HUB_WEB_REPO` 显式覆盖），兼容旧并排 `<root>/pi-hub-web`（自测夹具/历史套件）；
 * android = `<root>/pi-hub-android/app/src/main/java/dev/pi/hub/*.kt`。
 */
function resolveRepos(root, legacyCompat = false) {
  // 真 suite 根禁用旧并排回落（只读归档兄弟仓不得冒充仓内 web）；合成夹具根（--selftest）仍可回落。
  const isRealSuiteRoot = path.resolve(root) === path.dirname(SCRIPT_REPO);
  const webCandidates = [
    process.env.PI_HUB_WEB_REPO ? path.resolve(process.env.PI_HUB_WEB_REPO) : null,
    path.join(root, "pi-hub-server", "packages", "web"),
    ...(isRealSuiteRoot ? [] : [path.join(root, "pi-hub-web")]),
  ].filter(Boolean);
  const webDir = webCandidates.find((dir) => fs.existsSync(dir) && fs.statSync(dir).isDirectory());
  const androidDir = path.join(root, "pi-hub-android", legacyCompat ? COMPAT_SRC_REL : ANDROID_SRC_REL);
  const web = webDir ?? null;
  const android = fs.existsSync(androidDir) && fs.statSync(androidDir).isDirectory() ? androidDir : null;
  return { web, android };
}

// ---------- 归一化与统计 ----------

/** 去注释 + 归一空白（去空行、行内多空白折成单个）：重复窗口比对用。 */
export function normalizeLines(source, strip) {
  return strip(source)
    .split("\n")
    .map((line) => line.trim().replace(/\s+/g, " "))
    .filter((line) => line.length > 0);
}

const PUNCT_ONLY_RE = /^[)\]{}(,;]+$/;
/** 实质行：不是纯括号/逗号行，也不是 import 行（避免 `} } }` / import 块制造噪声窗口）。 */
const isSubstantive = (line) => !PUNCT_ONLY_RE.test(line) && !line.startsWith("import ");

/**
 * 跨文件 ≥W 行完全相同的重复窗口（返回 [{ files, firstLine }]）。
 * 窗口指纹 = 归一化后的 W 行 join("\n")；只统计出现在 ≥2 个文件里的窗口，且窗口内实质行 ≥ WINDOW_MIN_SUBSTANTIVE。
 */
export function duplicateWindows(files) {
  const byFingerprint = new Map();
  for (const { file, lines } of files) {
    for (let i = 0; i + WINDOW_LINES <= lines.length; i++) {
      const win = lines.slice(i, i + WINDOW_LINES);
      if (win.filter(isSubstantive).length < WINDOW_MIN_SUBSTANTIVE) continue;
      const key = win.join("\n");
      let set = byFingerprint.get(key);
      if (!set) {
        set = new Set();
        byFingerprint.set(key, set);
      }
      set.add(file);
    }
  }
  const windows = [];
  for (const [key, set] of byFingerprint) {
    if (set.size >= 2) windows.push({ files: [...set].sort(), firstLine: key.split("\n")[0] });
  }
  return windows;
}

/** web 函数定义正则：`[export] [async] function <name>(` + `[export] const <name> = (async)? (`。 */
function webDefRe(name) {
  return new RegExp(`(?:^|[^\\w$])(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\s*\\(|(?:^|[^\\w$])(?:export\\s+)?const\\s+${name}\\s*=\\s*(?:async\\s*)?\\(`, "g");
}

/** android 函数定义正则：`fun <name>(`（含 `internal`/`private`/`override` 等修饰符）。 */
function androidDefRe(name) {
  return new RegExp(`(?:^|[^\\w.])fun\\s+${name}\\s*\\(`, "g");
}

/** 按端统计符号定义次数与命中文件。 */
export function countDefinitions(sources, names, defRe) {
  const counts = new Map(names.map((name) => [name, { count: 0, files: [] }]));
  for (const [file, code] of sources) {
    for (const name of names) {
      const re = defRe(name);
      const hits = code.match(re);
      if (!hits) continue;
      const entry = counts.get(name);
      entry.count += hits.length;
      entry.files.push(file);
    }
  }
  return counts;
}

// ---------- 判据 ----------

/**
 * 跑一次判据（纯判定，不退出；命令行与 selftest 共用）。
 * @returns {{code:number, fails:string[], skips:string[], notes:string[], info:string[]}}
 */
export function runCheck({ root, baseline = DEFAULT_BASELINE, legacyCompat = false }) {
  const fails = [];
  const skips = [];
  const notes = [];
  const info = [];
  const { web: webDir, android: androidDir } = resolveRepos(root, legacyCompat);

  if (!webDir) {
    skips.push(`web 侧缺源码（找不到 packages/web/*.js）：没跑不是 PASS（--root ${root}）`);
  }
  if (!androidDir) {
    skips.push(`android 侧缺源码（找不到 pi-hub-android/${legacyCompat ? COMPAT_SRC_REL : ANDROID_SRC_REL}/*.kt）：没跑不是 PASS（--root ${root}）`);
  }

  // ---------- web ----------
  if (webDir) {
    const files = walkJs(webDir);
    const sources = new Map(files.map((name) => [name, stripJsComments(fs.readFileSync(path.join(webDir, name), "utf8"))]));

    // R1 符号唯一性
    const counts = countDefinitions(sources, WEB_UNIQUE_SYMBOLS, webDefRe);
    let uniqueBad = 0;
    for (const name of WEB_UNIQUE_SYMBOLS) {
      const entry = counts.get(name);
      if (entry.count === 1) continue;
      uniqueBad += 1;
      fails.push(
        `[web:R1] 符号 ${name} 应恰定义 1 处，实测 ${entry.count} 处` +
          (entry.files.length ? `（${entry.files.join(", ")}）` : ""),
      );
    }
    info.push(`[web:R1] 已收口符号 ${WEB_UNIQUE_SYMBOLS.length} 个，唯一命中 ${WEB_UNIQUE_SYMBOLS.length - uniqueBad}/${WEB_UNIQUE_SYMBOLS.length}`);

    // R1 待收口双写的定义白名单（文件白名单 + 总数只减不增）
    const multiCounts = countDefinitions(
      sources,
      WEB_MULTI_WHITELIST.map((item) => item.name),
      webDefRe,
    );
    for (const item of WEB_MULTI_WHITELIST) {
      const entry = multiCounts.get(item.name);
      const outside = entry.files.filter((file) => !item.files.includes(file));
      if (outside.length) {
        fails.push(
          `[web:R1] 白名单符号 ${item.name} 出现在未登记文件：${outside.join(", ")}（只允许 ${item.files.join(", ")} —— ${item.reason}）`,
        );
      }
      if (entry.count > item.maxDefs) {
        fails.push(`[web:R1] 白名单符号 ${item.name} 定义 ${entry.count} 处，超过登记上限 ${item.maxDefs}（只减不增）`);
      }
      if (entry.count < item.maxDefs) {
        notes.push(`[web:R1] 白名单符号 ${item.name} 实测 ${entry.count} 处 < 上限 ${item.maxDefs}（已收口可下调上限/移入唯一表）`);
      }
    }

    // R2 重复窗口棘轮
    const lines = new Map(files.map((name) => [name, normalizeLines(fs.readFileSync(path.join(webDir, name), "utf8"), stripJsComments)]));
    const windows = duplicateWindows([...lines].map(([file, value]) => ({ file, lines: value })));
    const windowBaseline = baseline.web?.dupWindows ?? 0;
    if (windows.length > windowBaseline) {
      fails.push(`[web:R2] 跨文件 ≥${WINDOW_LINES} 行重复窗口 ${windows.length} 个，超过基线 ${windowBaseline}（只减不增）`);
      for (const win of windows.slice(windowBaseline, windowBaseline + 8)) {
        fails.push(`[web:R2]   超基线窗口 ${win.files.join(" ↔ ")}：${win.firstLine}`);
      }
    }
    if (windows.length < windowBaseline) {
      notes.push(`[web:R2] 重复窗口实测 ${windows.length} < 基线 ${windowBaseline}（可下调基线）`);
    }
    info.push(`[web:R2] 重复窗口=${windows.length}（基线 ${windowBaseline}，≥${WINDOW_LINES} 行跨文件）`);

    // R3 平台旁路计数
    const bypass = { navigatorClipboard: [], windowConfirm: [], windowPrompt: [] };
    for (const [file, code] of sources) {
      const nc = (code.match(/\bnavigator\.clipboard\b/g) ?? []).length;
      const wc = (code.match(/\bwindow\.confirm\s*\(/g) ?? []).length;
      const wp = (code.match(/\bwindow\.prompt\s*\(/g) ?? []).length;
      if (nc) bypass.navigatorClipboard.push({ file, count: nc });
      if (wc) bypass.windowConfirm.push({ file, count: wc });
      if (wp) bypass.windowPrompt.push({ file, count: wp });
    }
    for (const key of ["navigatorClipboard", "windowConfirm", "windowPrompt"]) {
      const spec = WEB_BYPASS[key];
      const hits = bypass[key];
      const total = hits.reduce((sum, hit) => sum + hit.count, 0);
      const outside = hits.filter((hit) => !spec.onlyFiles.includes(hit.file));
      if (outside.length) {
        fails.push(
          `[web:R3] ${key} 出现在未登记文件：${outside.map((hit) => `${hit.file}×${hit.count}`).join(", ")}` +
            (spec.onlyFiles.length ? `（只允许 ${spec.onlyFiles.join(", ")}）` : "（已清零，保持 0）"),
        );
      }
      if (total > spec.max) {
        fails.push(`[web:R3] ${key} 共 ${total} 处，超过基线 ${spec.max}（只减不增）`);
      }
      if (total < spec.max) notes.push(`[web:R3] ${key} 实测 ${total} < 基线 ${spec.max}（可下调基线）`);
      info.push(
        `[web:R3] ${key}=${total}（基线 ${spec.max}；${hits.map((hit) => `${hit.file}×${hit.count}`).join(", ") || "无命中"}）`,
      );
    }
  }

  // ---------- android ----------
  if (androidDir) {
    const files = listAndroidKt(androidDir);
    const sources = new Map(files.map((name) => [name, stripKotlinComments(fs.readFileSync(path.join(androidDir, name), "utf8"))]));

    // R1 符号唯一性
    const counts = countDefinitions(sources, ANDROID_UNIQUE_SYMBOLS, androidDefRe);
    let uniqueBad = 0;
    for (const name of ANDROID_UNIQUE_SYMBOLS) {
      const entry = counts.get(name);
      if (entry.count === 1) continue;
      uniqueBad += 1;
      fails.push(
        `[android:R1] 符号 ${name} 应恰定义 1 处，实测 ${entry.count} 处` +
          (entry.files.length ? `（${entry.files.join(", ")}）` : ""),
      );
    }
    info.push(`[android:R1] 已收口符号 ${ANDROID_UNIQUE_SYMBOLS.length} 个，唯一命中 ${ANDROID_UNIQUE_SYMBOLS.length - uniqueBad}/${ANDROID_UNIQUE_SYMBOLS.length}`);

    const forbidden = countDefinitions(sources, ANDROID_FORBIDDEN_SYMBOLS, androidDefRe);
    for (const name of ANDROID_FORBIDDEN_SYMBOLS) {
      const entry = forbidden.get(name);
      if (entry.count === 0) continue;
      fails.push(`[android:R1] 已删除旧实现 ${name} 又出现 ${entry.count} 处（${entry.files.join(", ")}）—— 应走 JsonText.kt 公共 helper`);
    }
    info.push(`[android:R1] 已删旧实现 ${ANDROID_FORBIDDEN_SYMBOLS.length} 个保持 0 处`);

    // R2 重复窗口棘轮
    const lines = new Map(files.map((name) => [name, normalizeLines(fs.readFileSync(path.join(androidDir, name), "utf8"), stripKotlinComments)]));
    const windows = duplicateWindows([...lines].map(([file, value]) => ({ file, lines: value })));
    const windowBaseline = baseline.android?.dupWindows ?? 0;
    if (windows.length > windowBaseline) {
      fails.push(`[android:R2] 跨文件 ≥${WINDOW_LINES} 行重复窗口 ${windows.length} 个，超过基线 ${windowBaseline}（只减不增）`);
      for (const win of windows.slice(windowBaseline, windowBaseline + 8)) {
        fails.push(`[android:R2]   超基线窗口 ${win.files.join(" ↔ ")}：${win.firstLine}`);
      }
    }
    if (windows.length < windowBaseline) {
      notes.push(`[android:R2] 重复窗口实测 ${windows.length} < 基线 ${windowBaseline}（可下调基线）`);
    }
    info.push(`[android:R2] 重复窗口=${windows.length}（基线 ${windowBaseline}，≥${WINDOW_LINES} 行跨文件）`);

    // R3 平台旁路计数（剪贴板平台 API 收口在 Clipboard.kt）
    const clipRe = /getSystemService\(\s*(?:Context\.)?CLIPBOARD_SERVICE/g;
    const setRe = /\bsetPrimaryClip\s*\(/g;
    let clipboardServiceCalls = 0;
    let setPrimaryClipCalls = 0;
    const clipFiles = [];
    for (const [file, code] of sources) {
      const service = (code.match(clipRe) ?? []).length;
      const set = (code.match(setRe) ?? []).length;
      if (!service && !set) continue;
      clipFiles.push(file);
      clipboardServiceCalls += service;
      setPrimaryClipCalls += set;
    }
    const clipOutside = clipFiles.filter((file) => !ANDROID_BYPASS.onlyFiles.includes(file));
    if (clipOutside.length) {
      fails.push(
        `[android:R3] 剪贴板平台 API（getSystemService(CLIPBOARD_SERVICE)/setPrimaryClip）出现在未登记文件：${clipOutside.join(", ")}（只允许 ${ANDROID_BYPASS.onlyFiles.join(", ")}）`,
      );
    }
    if (clipboardServiceCalls > ANDROID_BYPASS.clipboardServiceCalls) {
      fails.push(
        `[android:R3] getSystemService(CLIPBOARD_SERVICE) 共 ${clipboardServiceCalls} 处，超过基线 ${ANDROID_BYPASS.clipboardServiceCalls}（只减不增）`,
      );
    }
    if (setPrimaryClipCalls > ANDROID_BYPASS.setPrimaryClipCalls) {
      fails.push(
        `[android:R3] setPrimaryClip( 共 ${setPrimaryClipCalls} 处，超过基线 ${ANDROID_BYPASS.setPrimaryClipCalls}（只减不增）`,
      );
    }
    info.push(
      `[android:R3] 剪贴板平台 API 命中文件=${clipFiles.length}（只允许 ${ANDROID_BYPASS.onlyFiles.join(", ")}：${clipFiles.join(", ") || "无"}）；` +
        `CLIPBOARD_SERVICE=${clipboardServiceCalls}（基线 ${ANDROID_BYPASS.clipboardServiceCalls}）、setPrimaryClip=${setPrimaryClipCalls}（基线 ${ANDROID_BYPASS.setPrimaryClipCalls}）`,
    );
  }

  const code = fails.length ? 1 : skips.length ? 77 : 0;
  return { code, fails, skips, notes, info };
}

// ---------- 合成 suite selftest ----------

/** 生成合成 web/android 源码：严格符号各 1 处、白名单按登记文件各 1 处、旁路计数=基线。 */
function writeSyntheticSuite(root, { webBypass = true, androidBypass = true } = {}) {
  const webDir = path.join(root, "pi-hub-web");
  const androidDir = path.join(root, "pi-hub-android", ANDROID_SRC_REL);
  fs.mkdirSync(webDir, { recursive: true });
  fs.mkdirSync(androidDir, { recursive: true });

  // web：严格符号全放 stub-symbols.js（本门只数次数不钉文件）；`copyText` 放 clipboard.js（旁路同文件）；
  // 白名单符号按登记文件逐个落一份。
  const webStubs = WEB_UNIQUE_SYMBOLS.filter((name) => name !== "copyText").map(
    (name) => `export function ${name}(input = 0) { return input + 1; }`,
  );
  fs.writeFileSync(path.join(webDir, "stub-symbols.js"), `${webStubs.join("\n")}\n`);
  for (const item of WEB_MULTI_WHITELIST) {
    for (const file of item.files) {
      const target = path.join(webDir, file);
      const prev = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "";
      fs.writeFileSync(target, `${prev}export function ${item.name}(input = 0) { return input; }\n`);
    }
  }
  if (webBypass) {
    fs.writeFileSync(
      path.join(webDir, "clipboard.js"),
      "export async function copyText(text) {\n  await navigator.clipboard.writeText(text);\n  return true;\n}\n",
    );
  } else {
    fs.writeFileSync(path.join(webDir, "clipboard.js"), "export async function copyText(text) {\n  return Boolean(text);\n}\n");
  }

  // android：严格符号全放 ReuseStubs.kt（不钉文件）；剪贴板平台 API 按基线次数收口在 Clipboard.kt。
  const androidStubs = ANDROID_UNIQUE_SYMBOLS.map((name) => `internal fun ${name}(input: String = ""): String = input`);
  fs.writeFileSync(path.join(androidDir, "ReuseStubs.kt"), `${androidStubs.join("\n")}\n`);
  if (androidBypass) {
    const lines = [];
    for (let i = 0; i < ANDROID_BYPASS.clipboardServiceCalls; i++) {
      lines.push("internal fun readClip(context: Context): ClipboardManager? = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager");
    }
    for (let i = 0; i < ANDROID_BYPASS.setPrimaryClipCalls; i++) {
      lines.push("internal fun writeClip(cm: ClipboardManager, text: String) { cm.setPrimaryClip(ClipData.newPlainText(\"pi\", text)) }");
    }
    fs.writeFileSync(path.join(androidDir, "Clipboard.kt"), `${lines.join("\n")}\n`);
  }
}

/** 独立子进程跑 CLI，验退出码与输出（真实调用面）。 */
function runCli(args) {
  const out = spawnSync(process.execPath, [SELF, ...args], { encoding: "utf8" });
  return { rc: out.status, stdout: out.stdout ?? "", stderr: out.stderr ?? "" };
}

/** 合成 suite 自检基线：合成源码 0 个重复窗口。 */
const SELFTEST_BASELINE = { web: { dupWindows: 0 }, android: { dupWindows: 0 } };

/** 重复 10 行的坏样本块（≥8 行窗口 + 实质行足够）；`syntax` 决定 JS 还是 Kotlin 写法。 */
function dupBlock(tag, syntax = "js") {
  return Array.from({ length: 10 }, (_, i) => {
    const name = `${tag}_${i + 1}`;
    return syntax === "js" ? `const ${name} = compute${i + 1}(input);` : `val ${name} = compute${i + 1}(input)`;
  }).join("\n");
}

export function selftest() {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "pi-hub-reuse-"));
  const results = [];

  const prepare = (name, options = {}) => {
    const root = path.join(tmp, name);
    writeSyntheticSuite(root, options);
    return root;
  };

  /** 一条 in-process 阴控：注入坏样本后跑 runCheck，期望 rc 与失败文案命中。 */
  const caseCheck = (name, options, mutate, expectations) => {
    const root = prepare(name, options);
    if (mutate) mutate(root);
    const result = runCheck({ root, baseline: SELFTEST_BASELINE });
    const rcOk = result.code === expectations.expectRc;
    const text = `${result.fails.join("\n")}\n${result.skips.join("\n")}`;
    const textOk = !expectations.expectText || text.includes(expectations.expectText);
    const ok = rcOk && textOk;
    console.log(
      `[selftest] ${ok ? "PASS" : "FAIL"} ${name}：rc=${result.code}（期望 ${expectations.expectRc}）`
        + `${expectations.expectText ? `，须含 ${JSON.stringify(expectations.expectText)}` : ""} —— ${expectations.why}`,
    );
    if (!ok) {
      for (const line of text.split("\n").filter(Boolean).slice(-10)) console.log(`[selftest]   ${line}`);
    }
    results.push(ok);
  };

  const webFile = (root, file) => path.join(root, "pi-hub-web", file);
  const ktFile = (root, file) => path.join(root, "pi-hub-android", ANDROID_SRC_REL, file);
  const append = (target, text) => {
    const prev = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "";
    fs.writeFileSync(target, `${prev}${text}`);
  };

  try {
    // 正控：干净合成样本必绿
    caseCheck("good-clean", {}, null, { expectRc: 0, why: "合成干净样本（唯一符号各 1、白名单登记齐、旁路=基线、0 重复窗口）⇒ 必绿" });

    // 阴控 1：web 注入重复函数（符号唯一性）
    caseCheck(
      "bad-web-dup-symbol",
      {},
      (root) => append(webFile(root, "actions.js"), "\nexport function joinDir(dir, name) { return name; }\n"),
      { expectRc: 1, expectText: "[web:R1] 符号 joinDir 应恰定义 1 处", why: "actions.js 注入重复 function joinDir ⇒ 符号唯一性必红" },
    );

    // 阴控 2：android 注入重复函数
    caseCheck(
      "bad-android-dup-symbol",
      {},
      (root) => append(ktFile(root, "Ui.kt"), "\ninternal fun jsonString(value: String): String = value\n"),
      { expectRc: 1, expectText: "[android:R1] 符号 jsonString 应恰定义 1 处", why: "Ui.kt 注入重复 fun jsonString ⇒ 符号唯一性必红" },
    );

    // 阴控 3：android 已删旧实现回潮
    caseCheck(
      "bad-android-legacy-escape",
      {},
      (root) => append(ktFile(root, "Pins.kt"), "\nprivate fun escapeJsonString(value: String): String = value\n"),
      { expectRc: 1, expectText: "[android:R1] 已删除旧实现 escapeJsonString 又出现", why: "Pins.kt 塞回旧 escapeJsonString ⇒ 已删旧实现保持 0 必红" },
    );

    // 阴控 4：web 白名单外的同名定义
    caseCheck(
      "bad-web-whitelist-outside",
      {},
      (root) => append(webFile(root, "dialogs.js"), "\nfunction downloadBlob(blob, name) { return URL.createObjectURL(blob); }\n"),
      { expectRc: 1, expectText: "[web:R1] 白名单符号 downloadBlob 出现在未登记文件：dialogs.js", why: "dialogs.js 新增第三份 downloadBlob（白名单外）⇒ 必红" },
    );

    // 阴控 5：web 裸 navigator.clipboard（平台旁路）
    caseCheck(
      "bad-web-navigator-clipboard",
      {},
      (root) => append(webFile(root, "actions.js"), "\nexport async function copyBypass(t) { await navigator.clipboard.writeText(t); }\n"),
      { expectRc: 1, expectText: "[web:R3] navigatorClipboard 出现在未登记文件：actions.js", why: "actions.js 注入裸 navigator.clipboard ⇒ 旁路计数必红" },
    );

    // 阴控 6：web window.confirm 回潮（已清零保持 0）
    caseCheck(
      "bad-web-window-confirm",
      {},
      (root) => append(webFile(root, "selection.js"), "\nexport function legacyConfirm(t) { return window.confirm(t); }\n"),
      { expectRc: 1, expectText: "[web:R3] windowConfirm 出现在未登记文件：selection.js", why: "selection.js 注入 window.confirm ⇒ 已清零保持 0 必红" },
    );

    // 阴控 7：android 剪贴板平台 API 旁路
    caseCheck(
      "bad-android-clipboard-bypass",
      {},
      (root) => append(ktFile(root, "SelectableText.kt"), "\nval cm = context.getSystemService(Context.CLIPBOARD_SERVICE)\n"),
      { expectRc: 1, expectText: "[android:R3] 剪贴板平台 API（getSystemService(CLIPBOARD_SERVICE)/setPrimaryClip）出现在未登记文件：SelectableText.kt", why: "SelectableText.kt 注入 getSystemService(CLIPBOARD_SERVICE) ⇒ 旁路必红" },
    );

    // 阴控 8：web 跨文件重复窗口
    caseCheck(
      "bad-web-dup-window",
      {},
      (root) => {
        append(webFile(root, "actions.js"), `\n${dupBlock("dup")}\n`);
        append(webFile(root, "sessions.js"), `\n${dupBlock("dup")}\n`);
      },
      { expectRc: 1, expectText: "[web:R2] 跨文件 ≥8 行重复窗口 3 个，超过基线 0", why: "两份 10 行逐字复制块 ⇒ 3 个 ≥8 行窗口超基线必红" },
    );

    // 阴控 9：android 跨文件重复窗口
    caseCheck(
      "bad-android-dup-window",
      {},
      (root) => {
        append(ktFile(root, "Api.kt"), `\n${dupBlock("dup", "kt")}\n`);
        append(ktFile(root, "Drafts.kt"), `\n${dupBlock("dup", "kt")}\n`);
      },
      { expectRc: 1, expectText: "[android:R2] 跨文件 ≥8 行重复窗口 3 个，超过基线 0", why: "两份 10 行逐字复制 Kotlin 块 ⇒ 3 个 ≥8 行窗口超基线必红" },
    );

    // 阴控 10：缺源码 ⇒ 77 诚实 SKIP
    caseCheck(
      "skip-missing-source",
      {},
      (root) => {
        fs.rmSync(root, { recursive: true, force: true });
        fs.mkdirSync(root, { recursive: true });
      },
      { expectRc: 77, expectText: "缺源码", why: "临时根无 web/android 源码 ⇒ 缺源码 77 诚实 SKIP（不是 PASS）" },
    );

    // CLI 级：真实子进程退出码（好样本 rc=0 / 注入重复函数 rc=1）
    const cliGoodRoot = prepare("cli-good");
    const cliGood = runCli(["--root", cliGoodRoot]);
    const cliGoodOk = cliGood.rc === 0;
    console.log(`[selftest] ${cliGoodOk ? "PASS" : "FAIL"} cli-good：rc=${cliGood.rc}（期望 0）—— 独立子进程 CLI 跑合成干净样本必绿`);
    if (!cliGoodOk) for (const line of `${cliGood.stdout}\n${cliGood.stderr}`.split("\n").filter(Boolean).slice(-8)) console.log(`[selftest]   ${line}`);
    results.push(cliGoodOk);

    const cliBadRoot = prepare("cli-bad");
    append(webFile(cliBadRoot, "actions.js"), "\nexport function parentDir(dir) { return dir; }\n");
    const cliBad = runCli(["--root", cliBadRoot]);
    const cliBadOk = cliBad.rc === 1;
    console.log(`[selftest] ${cliBadOk ? "PASS" : "FAIL"} cli-bad：rc=${cliBad.rc}（期望 1）—— 独立子进程 CLI 在重复符号注入下必红`);
    if (!cliBadOk) for (const line of `${cliBad.stdout}\n${cliBad.stderr}`.split("\n").filter(Boolean).slice(-8)) console.log(`[selftest]   ${line}`);
    results.push(cliBadOk);

    // A4 批次4：--legacy-compat 扫 C 目录（复制合成 android 源码到 legacy-compat 路径）
    const compatRoot = prepare("compat");
    const appSrc = path.join(compatRoot, "pi-hub-android", ANDROID_SRC_REL);
    const compatSrc = path.join(compatRoot, "pi-hub-android", COMPAT_SRC_REL);
    fs.mkdirSync(compatSrc, { recursive: true });
    for (const f of fs.readdirSync(appSrc)) fs.copyFileSync(path.join(appSrc, f), path.join(compatSrc, f));
    const compatGood = runCheck({ root: compatRoot, baseline: SELFTEST_BASELINE, legacyCompat: true });
    const compatGoodOk = compatGood.code === 0;
    console.log(`[selftest] ${compatGoodOk ? "PASS" : "FAIL"} compat-good：rc=${compatGood.code}（期望 0）—— --legacy-compat 合成 C 样本必绿`);
    if (!compatGoodOk) for (const line of [...compatGood.fails, ...compatGood.skips].slice(-8)) console.log(`[selftest]   ${line}`);
    results.push(compatGoodOk);
    append(path.join(compatSrc, "ReuseStubs.kt"), "\ninternal fun jsonString(input: String = \"\"): String = input\n");
    const compatBad = runCheck({ root: compatRoot, baseline: SELFTEST_BASELINE, legacyCompat: true });
    const compatBadOk = compatBad.code === 1 && compatBad.fails.some((f) => f.includes("[android:R1] 符号 jsonString 应恰定义 1 处"));
    console.log(`[selftest] ${compatBadOk ? "PASS" : "FAIL"} compat-bad：rc=${compatBad.code}（期望 1）—— C 侧重复符号必红`);
    if (!compatBadOk) for (const line of compatBad.fails.slice(-8)) console.log(`[selftest]   ${line}`);
    results.push(compatBadOk);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const failed = results.filter((ok) => !ok).length;
  if (failed > 0) {
    console.log(`[selftest] FAIL（${failed} 组样本没落在预期退出码）`);
    return false;
  }
  console.log(
    `[selftest] PASS（${results.length} 组样本全部落在预期退出码：重复函数/白名单外/裸 clipboard/window.confirm/重复窗口/旧函数回潮必红、干净样本与 CLI 正控必绿、缺源码 77）`,
  );
  return true;
}

// ---------- 命令行 ----------

function main(argv) {
  if (argv.includes("-h") || argv.includes("--help")) {
    console.log("用法：node scripts/check-reuse.mjs [--root <suite 根>] [--legacy-compat] [--selftest]");
    return 0;
  }
  const rootIndex = argv.indexOf("--root");
  if (rootIndex >= 0 && (!argv[rootIndex + 1] || argv[rootIndex + 1].startsWith("--"))) {
    console.error("[reuse] 用法错：--root 需要目录参数");
    return 2;
  }
  const consumed = new Set(["--root", rootIndex >= 0 ? rootIndex + 1 : -1].filter((v) => v !== -1));
  const legacyCompat = argv.includes("--legacy-compat");
  const unknown = argv.filter((arg, index) => arg.startsWith("--") && !["--root", "--selftest", "--legacy-compat"].includes(arg) && !consumed.has(index));
  if (unknown.length) {
    console.error(`[reuse] 用法错：无法识别的参数 ${unknown.join(" ")}`);
    return 2;
  }
  if (argv.includes("--selftest")) return selftest() ? 0 : 1;

  const root = path.resolve(rootIndex >= 0 ? argv[rootIndex + 1] : path.resolve(SCRIPT_REPO, ".."));
  const result = runCheck({ root, legacyCompat });
  for (const line of result.info) console.log(`[reuse] INFO ${line}`);
  for (const note of result.notes) console.log(`[reuse] NOTE ${note}`);
  for (const skip of result.skips) console.log(`[reuse] SKIP ${skip}`);
  for (const failure of result.fails) console.log(`[reuse] FAIL ${failure}`);
  const verdict = result.code === 0 ? "PASS" : result.code === 77 ? "SKIP（未全跑：SKIP 不是 PASS）" : "FAIL";
  console.log(`[reuse] ${verdict} root=${root} FAIL=${result.fails.length} SKIP=${result.skips.length}`);
  return result.code;
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  process.exit(main(process.argv.slice(2)));
}
