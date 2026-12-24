#!/usr/bin/env node
/**
 * 网页「开机名单 / 开机指令」面板（boot-GUI hub 侧 R3 → R5 框架优先改版，multiplatform-adapt-r1）。
 *
 * R5 口径（框架优先 + 去别名交互 + 去试算按钮）：
 *   - 文件夹选择复用新建工作区的共享 `#cwd-picker-modal`（cwd-picker.js 的 openCwdPickerFor），boot 侧不再自绘目录浏览；
 *   - 项目 = 原生 checkbox 列表（勾选顺序即名单顺序）；界面没有别名输入框，内部 alias 由目录 basename 自动派生
 *     （非法字符净化 / 重名追加 -2、-3… / 非 ASCII 回落 p<N>），仍写出插件兼容的 boot-list.txt + boot-aliases.tsv；
 *   - `@at` 用浏览器原生 `<input type="datetime-local">`（留空 = 默认下一个本地 09:00）；
 *   - 没有试算 / dry-run 按钮：保存（PUT 不带 validateOnly）后照旧展示服务端 validation（errors/warnings 带行号，
 *     校验器不可用如实显示、不伪造 ok）；GET 失败未加载时禁止保存；
 *   - 注释 / 无法结构化的原行照旧原样保留写回。
 *
 * 两层判据（零浏览器；真 DOM 首屏回归由 test/web-cwd-picker.mjs 与 test/web-render.mjs 跑）：
 *   1) 静态接线：index.html 锚点/弹层结构、panels.js/dialogs.js 接线、boot-panel.js 只走 endpointPath(契约 id)
 *      （无 `/v1/...` 字面量）、只在 textContent/value 渲染（无 innerHTML）、原生 datetime-local、共享选择器、
 *      无别名输入 / 无自绘选择器 / 无试算按钮与 validateOnly、style.css 新项目行样式且旧死样式已删、
 *      i18n 键齐（zh/en 片段与主表组合后含全部引用键、占位符一致、无硬编码 CJK）。
 *   2) 假 DOM 行为：直接 import 生产 boot-panel.js / cwd-picker.js（state/net/i18n 真模块）驱动 openBootList /
 *      共享选择器选目录（CJK 名、重名、与旧别名冲突、同路径去重）→ 自动派生 alias / 勾选与取消顺序 /
 *      datetime-local 读取与留空 / 保存 payload / 保存后 errors 行号 / 校验器不可用不伪造 ok / 移除项目 /
 *      GET 失败禁保存 / openBootInbox / inbox save。
 *   `--selftest`：对源码做变异（改回路径字面量 / 注入 innerHTML / 删 i18n 键 / 把 @at 改回 text /
 *      把自绘 picker 加回来 / 不再调共享 picker / 把别名输入加回来 / 把试算按钮或 validateOnly 加回来 /
 *      去掉自动派生 alias 导出 / 项目勾选改回 textarea 或 text / 丢掉校验器不可用分支或 errors 渲染 /
 *      去掉 GET 失败兜底 / 删掉新项目行样式）⇒ 静态判据必红。
 *
 * 用法：node test/web-boot-panel.mjs [--selftest]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.resolve(HERE, "..");
const WEB = process.env.PI_HUB_WEB_REPO ? path.resolve(process.env.PI_HUB_WEB_REPO) : path.resolve(HUB, "..", "pi-hub-web");
const SELFTEST = process.argv.includes("--selftest");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const read = (rel) => fs.readFileSync(path.join(WEB, rel), "utf8");
const regionOf = (text, open, close) => {
  const from = text.indexOf(open);
  const to = from >= 0 ? text.indexOf(close, from) : -1;
  return from >= 0 && to > from ? text.slice(from + open.length, to) : "";
};
const stripComments = (text) =>
  String(text)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => line.replace(/\/\/.*$/, ""))
    .join("\n");

function loadSources() {
  return {
    html: read("index.html"),
    boot: read("boot-panel.js"),
    cwdPicker: read("cwd-picker.js"),
    dirBrowser: read("dir-browser.js"),
    panels: read("panels.js"),
    dialogs: read("dialogs.js"),
    css: read("style.css"),
    zhMain: read("i18n.zh-CN.js"),
    enMain: read("i18n.en.js"),
    zhFrag: read("i18n/boot-gui.zh-CN.js"),
    enFrag: read("i18n/boot-gui.en.js"),
  };
}

const zh = (await import(pathToFileURL(path.join(WEB, "i18n.zh-CN.js")).href)).ZH_CN;
const en = (await import(pathToFileURL(path.join(WEB, "i18n.en.js")).href)).EN;

/** 静态判据（接受任意源码集合，--selftest 用它喂变异样本）。 */
function staticChecks(src) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const bootCode = stripComments(src.boot);
  const pickerCode = stripComments(src.cwdPicker + "\n" + src.dirBrowser);

  add(
    "boot-panel.js 走 endpointPath(契约 id)：ops-boot-list / workspaces-boot-inbox（无 /v1 字面量）；目录浏览端点只在 cwd-picker.js + dir-browser.js",
    src.boot.includes('from "./protocol-path.js"') &&
      bootCode.includes('endpointPath("ops-boot-list-get")') &&
      bootCode.includes('endpointPath("ops-boot-list-put")') &&
      bootCode.includes('endpointPath("workspaces-boot-inbox-get")') &&
      bootCode.includes('endpointPath("workspaces-boot-inbox-put")') &&
      !/\/v1\//.test(bootCode) &&
      pickerCode.includes('endpointPath("workspace")') &&
      pickerCode.includes("list=1") &&
      !/\/v1\//.test(pickerCode),
  );
  add(
    "boot-panel.js 渲染只用 textContent/value（无 innerHTML/insertAdjacentHTML/outerHTML）",
    /\.textContent\s*=/.test(bootCode) &&
      /\.value\s*=/.test(bootCode) &&
      !/innerHTML|insertAdjacentHTML|outerHTML/.test(bootCode),
  );

  const settingsRegion = regionOf(src.html, '<section id="settings"', "</section>");
  const bootListSection = regionOf(src.html, '<section id="boot-list"', "</section>");
  const bootInboxSection = regionOf(src.html, '<section id="boot-inbox"', "</section>");
  const menuRegion = regionOf(src.html, '<div id="menu"', "</div>");
  const groupMenuRegion = regionOf(src.html, '<div id="group-menu"', "</div>");

  add(
    "R5 项目勾选：原生 checkbox（toggle-unit / orderedUnits / toggleUnit）+ 项目行（名称 + 等宽路径），#boot-list 不再有 textarea 写名单",
    bootCode.includes('check.type = "checkbox"') &&
      bootCode.includes('dataset.bootAct = "toggle-unit"') &&
      bootCode.includes("function orderedUnits") &&
      bootCode.includes("function toggleUnit") &&
      bootCode.includes('mk("label", "boot-project-row")') &&
      bootCode.includes('mk("span", "boot-project-name"') &&
      bootCode.includes('mk("span", "boot-project-path"') &&
      src.html.includes('id="boot-list-units"') &&
      bootListSection.includes('id="boot-list-at"') &&
      !/<textarea\b/.test(bootListSection) &&
      !bootListSection.includes('id="boot-list-text"') &&
      !bootListSection.includes('id="boot-aliases-text"'),
  );
  add(
    "R5 共享文件夹选择器：boot-panel import 并调用 cwd-picker 的 openCwdPickerFor；无自绘 #boot-dir-picker / 目录浏览代码",
    src.boot.includes('import { openCwdPickerFor } from "./cwd-picker.js"') &&
      bootCode.includes("openCwdPickerFor({") &&
      bootCode.includes("onPick:") &&
      !bootCode.includes("boot-dir-picker") &&
      !bootCode.includes("pickerButton") &&
      !bootCode.includes("loadDir(") &&
      !bootCode.includes("renderPicker") &&
      !bootListSection.includes("boot-dir-picker") &&
      !src.html.includes('id="boot-dir-picker"') &&
      src.html.includes('id="cwd-picker-modal"'),
  );
  add(
    "R5 cwd-picker.js 复用入口：openCwdPickerFor({initialPath,onPick}) 导出；无 onPick 时仍写回 #new-cwd（新建工作区原行为）",
    pickerCode.includes("export async function openCwdPickerFor({ initialPath = \"\", onPick = null") &&
      pickerCode.includes("opener = null") &&
      pickerCode.includes("pickerOnPick = typeof onPick === \"function\" ? onPick : null") &&
      pickerCode.includes("if (typeof onPick === \"function\")") &&
      pickerCode.includes('const input = $("new-cwd")') &&
      pickerCode.includes("input.value = picked") &&
      pickerCode.includes("bindCwdPicker") &&
      pickerCode.includes('$("btn-cwd-browse")'),
  );
  add(
    "R5 无别名输入：/boot-alias-name/aliasNameEls/add-alias/alias-pick 已删；别名表只剩保留原行容器",
    !bootCode.includes("boot-alias-name") &&
      !bootCode.includes("aliasNameEls") &&
      !bootCode.includes("add-alias") &&
      !bootCode.includes("alias-pick") &&
      !bootCode.includes("alias-remove") &&
      !bootListSection.includes('id="boot-aliases-rows"') &&
      !bootListSection.includes('id="boot-alias-actions"') &&
      !bootListSection.includes('id="boot-aliases-notes"') &&
      bootListSection.includes('id="boot-aliases-preserved"') &&
      bootCode.includes('renderPreservedLines("boot-aliases-preserved"'),
  );
  add(
    "R5 自动派生 alias：export deriveAliasForPath（ALIAS_RE 净化 / 重名 -2 / 空名 p<N>）；addProjectFromPath 由目录名派生并去重",
    bootCode.includes("export function deriveAliasForPath(path, taken = new Set())") &&
      bootCode.includes("const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/") &&
      bootCode.includes('const fallback = `p${n}`') &&
      bootCode.includes('const candidate = `${base}-${n}`') &&
      bootCode.includes("function addProjectFromPath(rawPath)") &&
      bootCode.includes("deriveAliasForPath(path, takenAliases())") &&
      bootCode.includes("normalizeWorkspacePath(String(row.path ?? \"\")) === path") &&
      bootCode.includes("function takenAliases("),
  );
  add(
    "R5 原注释/原行保留写回：parseListContent / serializeListContent / parseAliasContent / serializeAliasContent 导出仍在",
    ["parseListContent", "serializeListContent", "parseAliasContent", "serializeAliasContent"].every((name) => bootCode.includes(`export function ${name}`)) &&
      bootCode.includes("model.comments.push(trimmed)") &&
      bootCode.includes("model.preserved.push(trimmed)") &&
      bootCode.includes("AT_PREFIX"),
  );
  add(
    "R5 @at = 浏览器原生 datetime-local（index.html），唯一纯文字输入 + syncModelsFromDom 读 .value；无别名文本输入同步",
    /<input id="boot-list-at"[^>]*type="datetime-local"/.test(bootListSection) &&
      bootListSection.includes('data-boot-act="at"') &&
      bootListSection.includes('data-i18n="bootList.atLabel"') &&
      bootListSection.includes('data-i18n="bootList.unitsLabel"') &&
      !bootListSection.includes("bootList.atPlaceholder") &&
      bootCode.includes("function syncModelsFromDom") &&
      bootCode.includes('listModel.at = String(atInput.value ?? "").trim()') &&
      bootCode.includes('target?.dataset?.bootAct ?? "") !== "at"') &&
      !bootCode.includes("row.alias = String(target.value"),
  );
  add(
    "R5 动态按钮都在 JS 里搭：index.html #boot-list 只留 3 个 button + 1 个 input（A12 入口计数只减不增）",
    (bootListSection.match(/<button\b/g) ?? []).length === 3 &&
      (bootListSection.match(/<input\b/g) ?? []).length === 1 &&
      bootCode.includes('renderActionButton("boot-list-actions", "add-from-folder"') &&
      bootCode.includes("btn.dataset.bootAct = act") &&
      !bootListSection.includes("btn-boot-list-validate"),
    `buttons=${(bootListSection.match(/<button\b/g) ?? []).length} inputs=${(bootListSection.match(/<input\b/g) ?? []).length}`,
  );
  add(
    "R5 无试算 / dry-run：boot-panel 无 validateOnly、index.html 无 #btn-boot-list-validate；保存只发 listContent/aliasesContent",
    !bootCode.includes("validateOnly") &&
      !bootCode.includes("btn-boot-list-validate") &&
      !bootCode.includes("bootList.validating") &&
      !src.html.includes("btn-boot-list-validate") &&
      !bootCode.includes("subscribeBootValidate") &&
      /const payload = \{\s*aliasesContent: serializeAliasContent\(aliasModel\),\s*listContent: serializeListContent\(listModel, aliasModel\.rows\),\s*\};/.test(bootCode) &&
      bootCode.includes('api(endpointPath("ops-boot-list-put"), { method: "PUT", body: payload })'),
  );
  add(
    "校验器不可用走 available!==true 分支且不伪造 ok（无 ?? true / ok:true 兜底）",
    bootCode.includes("validation.available !== true") &&
      bootCode.includes("bootList.validateUnavailable") &&
      !/\.ok\s*\?\?\s*true/.test(bootCode) &&
      !/ok\s*:\s*true/.test(bootCode),
  );
  add(
    "errors/warnings 如实渲染并带行号（bootList.lineN + error/warning 两类行）",
    bootCode.includes("validation.errors") &&
      bootCode.includes("validation.warnings") &&
      bootCode.includes("bootList.lineN") &&
      bootCode.includes("boot-issue-error") &&
      bootCode.includes("boot-issue-warning"),
  );
  add(
    "INBOX 保存/状态/消费诚实口径/pointers 只读：saved/willInject/noInject/consumedHonest + PUT 体只有 {content}",
    bootCode.includes("bootInbox.saved") &&
      bootCode.includes("bootInbox.willInject") &&
      bootCode.includes("bootInbox.noInject") &&
      bootCode.includes("bootInbox.consumedHonest") &&
      bootCode.includes("inboxStateText") &&
      bootCode.includes("body: { content }") &&
      !bootCode.includes("pointersContent"),
  );
  add(
    "GET 失败兜底：listLoaded/inboxLoaded 仅成功 GET 后置 true，未加载时保存直接拒绝并提示",
    /let listLoaded = false/.test(bootCode) &&
      /let inboxLoaded = false/.test(bootCode) &&
      /listLoaded = true/.test(bootCode) &&
      /inboxLoaded = true/.test(bootCode) &&
      /if \(!listLoaded\)/.test(bootCode) &&
      /if \(!inboxLoaded\)/.test(bootCode) &&
      bootCode.includes("bootList.notLoaded") &&
      bootCode.includes("bootInbox.notLoaded"),
  );
  add(
    "index.html：设置弹层「开机名单」入口 + #boot-list 弹层（原生 @at/勾选区/保留区/保存/关闭/校验区/只读 sessions，无别名输入/自绘选择器/试算按钮）",
    settingsRegion.includes('id="btn-boot-list"') &&
      /<section id="boot-list"[^>]*role="dialog"[^>]*aria-modal="true"[^>]*hidden/.test(src.html) &&
      bootListSection.includes('id="boot-list-at"') &&
      bootListSection.includes('id="boot-list-units"') &&
      bootListSection.includes('id="boot-list-preserved"') &&
      bootListSection.includes('id="boot-list-actions"') &&
      bootListSection.includes('id="boot-aliases-preserved"') &&
      bootListSection.includes('id="boot-list-form"') &&
      bootListSection.includes('id="btn-boot-list-reload"') &&
      bootListSection.includes('id="btn-boot-list-close"') &&
      bootListSection.includes('data-i18n="bootList.save"') &&
      bootListSection.includes('id="boot-validation"') &&
      bootListSection.includes('id="boot-sessions-body"') &&
      !bootListSection.includes('id="btn-boot-list-validate"') &&
      !bootListSection.includes('id="boot-dir-picker"'),
  );
  add(
    "index.html：#boot-inbox 弹层（INBOX 文本域/保存/刷新/关闭/消费归档/只读 pointers）+ 会话 ⋯ 与组头 ⋮ 入口",
    /<section id="boot-inbox"[^>]*role="dialog"[^>]*aria-modal="true"[^>]*hidden/.test(src.html) &&
      bootInboxSection.includes('id="boot-inbox-text"') &&
      bootInboxSection.includes('id="boot-inbox-form"') &&
      bootInboxSection.includes('id="btn-boot-inbox-reload"') &&
      bootInboxSection.includes('id="btn-boot-inbox-close"') &&
      bootInboxSection.includes('id="boot-inbox-consumption-body"') &&
      bootInboxSection.includes('id="boot-inbox-pointers"') &&
      menuRegion.includes('id="btn-boot-inbox"') &&
      groupMenuRegion.includes('id="btn-boot-inbox-group"') &&
      groupMenuRegion.includes('data-group-act="boot-inbox"'),
  );
  add(
    "接线：panels.js import+bindBootPanel；dialogs.js openBootInbox（会话菜单关闭锚定 + 组菜单 act 分派）",
    src.panels.includes('from "./boot-panel.js"') &&
      src.panels.includes("bindBootPanel();") &&
      src.dialogs.includes('from "./boot-panel.js"') &&
      /import \{[^}]*openBootInbox[^}]*\} from "\.\/boot-panel\.js"/.test(src.dialogs) &&
      /\$\("btn-boot-inbox"\)\.addEventListener\("click",[\s\S]{0,120}openBootInbox\(\)/.test(src.dialogs) &&
      /act === "boot-inbox"[\s\S]{0,80}openBootInbox\(cwd\)/.test(src.dialogs),
  );

  const newCss = [
    ".boot-card",
    ".boot-textarea",
    ".boot-input",
    ".boot-at-input",
    ".boot-units",
    ".boot-project-item",
    ".boot-project-row",
    ".boot-project-check",
    ".boot-project-text",
    ".boot-project-name",
    ".boot-project-path",
    ".boot-project-remove",
    ".boot-unit-unknown",
    ".boot-units-actions",
    ".boot-preserved-line",
    ".boot-validation",
    ".boot-issue-error",
    ".boot-issue-warning",
    ".boot-pointers",
  ];
  const deadCss = [
    ".boot-dir-picker",
    ".boot-dir-title",
    ".boot-dir-path",
    ".boot-dir-toolbar",
    ".boot-dir-list",
    ".boot-dir-row",
    ".boot-dir-name",
    ".boot-dir-workspaces",
    ".boot-alias-row",
    ".boot-alias-rows",
    ".boot-alias-name",
    ".boot-alias-path",
    ".boot-unit-row",
    ".boot-unit-check",
    ".boot-unit-name",
    ".boot-unit-path",
  ];
  add(
    "style.css：新项目行/紧凑可读样式齐（触控 ≥40px、路径 break-all、行间 8px），旧 boot-dir/boot-alias/boot-unit 死样式已删",
    newCss.every((sel) => src.css.includes(sel)) &&
      deadCss.every((sel) => !src.css.includes(sel)) &&
      /\.boot-units,\s*\.boot-preserved\s*\{[^}]*gap:\s*8px/.test(src.css) &&
      /\.boot-project-row\s*\{[^}]*min-height:\s*40px/.test(src.css) &&
      /\.boot-project-path\s*\{[^}]*word-break:\s*break-all/.test(src.css) &&
      /\.boot-project-remove\s*\{[^}]*min-height:\s*40px/.test(src.css),
    `missingNew=${newCss.filter((sel) => !src.css.includes(sel)).join(",")} deadLeft=${deadCss.filter((sel) => src.css.includes(sel)).join(",")}`,
  );
  add(
    "style.css：#cwd-picker-modal 抬到 z-index 70（在 #boot-list 弹层之上打开，不压在 boot-list 底板下面）",
    /#cwd-picker-modal\s*\{[^}]*z-index:\s*70/.test(src.css),
  );

  // i18n：HTML 新面引用的键（data-i18n 与 data-i18n-attr）+ boot-panel 里引用的键 → 必须在 zh/en 组合表里齐，且无硬编码 CJK
  const htmlKeys = new Set([
    ...[...src.html.matchAll(/data-i18n="((?:bootList|bootInbox)\.[A-Za-z0-9_]+)"/g)].map((m) => m[1]),
    ...[...src.html.matchAll(/data-i18n-attr="([^"]*)"/g)].flatMap((m) =>
      [...m[1].matchAll(/(?:placeholder|aria-label|title|alt):((?:bootList|bootInbox)\.[A-Za-z0-9_]+)/g)].map((x) => x[1]),
    ),
  ]);
  const jsKeys = new Set(
    [
      ...[...src.boot.matchAll(/\bt\(\s*"((?:bootList|bootInbox)\.[A-Za-z0-9_]+)"/g)].map((m) => m[1]),
      ...[...src.boot.matchAll(/\? "((?:bootList|bootInbox)\.[A-Za-z0-9_]+)"\s*:\s*"((?:bootList|bootInbox)\.[A-Za-z0-9_]+)"/g)].flatMap((m) => [m[1], m[2]]),
      ...[...src.boot.matchAll(/"((?:bootList|bootInbox)\.[A-Za-z0-9_]+)"/g)].map((m) => m[1]),
    ],
  );
  const usedKeys = [...new Set([...htmlKeys, ...jsKeys])];
  const missingZh = usedKeys.filter((k) => typeof zh[k] !== "string");
  const missingEn = usedKeys.filter((k) => typeof en[k] !== "string");
  add(
    "i18n：index.html + boot-panel.js 引用的 bootList.*/bootInbox.* 键在 zh-CN 与 en 表都齐全",
    usedKeys.length >= 30 && missingZh.length === 0 && missingEn.length === 0,
    `used=${usedKeys.length} missingZh=${missingZh.join(",")} missingEn=${missingEn.join(",")}`,
  );
  const deadKeys = [
    "bootList.aliasAdd",
    "bootList.aliasNameAria",
    "bootList.aliasNamePlaceholder",
    "bootList.aliasPathEmpty",
    "bootList.aliasPick",
    "bootList.aliasRemove",
    "bootList.aliasesEmpty",
    "bootList.pickTitle",
    "bootList.pickLoading",
    "bootList.pickUp",
    "bootList.pickHome",
    "bootList.pickCurrent",
    "bootList.pickCancel",
    "bootList.pickSelect",
    "bootList.pickEmpty",
    "bootList.pickWorkspaces",
    "bootList.pickLoadFailed",
    "bootList.validating",
    "bootList.validateOk",
    "bootList.validateFailed",
  ];
  add(
    "i18n：别名输入 / 自绘选择器 / 试算按钮的旧键已从 zh/en 片段删除（不留死键）",
    deadKeys.every((k) => {
      const pattern = new RegExp(`"${k.replace(/\./g, "\\.")}"\\s*:`);
      return !pattern.test(src.zhFrag) && !pattern.test(src.enFrag);
    }),
    deadKeys.filter((k) => new RegExp(`"${k.replace(/\./g, "\\.")}"\\s*:`).test(src.zhFrag) || new RegExp(`"${k.replace(/\./g, "\\.")}"\\s*:`).test(src.enFrag)).join(","),
  );
  const fragZhKeys = [...src.zhFrag.matchAll(/"([a-zA-Z0-9_.]+)":/g)].map((m) => m[1]);
  const fragEnKeys = [...src.enFrag.matchAll(/"([a-zA-Z0-9_.]+)":/g)].map((m) => m[1]);
  const placeholders = (text) => [...String(text).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",");
  add(
    "i18n 片段 boot-gui.zh-CN.js / boot-gui.en.js 键集与占位符逐键相等",
    fragZhKeys.length === fragEnKeys.length &&
      fragZhKeys.every((k) => fragEnKeys.includes(k)) &&
      fragEnKeys.every((k) => fragZhKeys.includes(k)) &&
      fragZhKeys.every((k) => {
        const z = new RegExp(`"${k.replace(/\./g, "\\.")}": "([^"]*)"`).exec(src.zhFrag)?.[1] ?? "";
        const e = new RegExp(`"${k.replace(/\./g, "\\.")}": "([^"]*)"`).exec(src.enFrag)?.[1] ?? "";
        return placeholders(z) === placeholders(e);
      }),
  );
  add(
    "boot-panel.js 无硬编码 CJK（去掉注释后零中文）",
    !/[\u4e00-\u9fff]/.test(bootCode),
    (/.*[\u4e00-\u9fff].*/.exec(bootCode) ?? [""])[0],
  );
  return results;
}

const srcNow = loadSources();
for (const result of staticChecks(srcNow)) check(result.name, result.ok, result.detail);

// ---------- 假 DOM 行为面：直接驱动生产 boot-panel.js / cwd-picker.js ----------
class FakeEl {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.id = "";
    this.hidden = false;
    this.className = "";
    this.dataset = {};
    this.style = {};
    this.attributes = new Map();
    this.children = [];
    this.listeners = new Map();
    this._text = "";
    this.value = "";
    this.checked = false;
    this.type = "";
    this.title = "";
    this.placeholder = "";
    this.disabled = false;
  }
  set textContent(value) {
    this._text = String(value ?? "");
    this.children = [];
  }
  get textContent() {
    return this._text;
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === "id") this.id = String(value);
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  focus() {
    this.focused = true;
  }
  contains(node) {
    return node === this || this.descendants().includes(node);
  }
  /** 只支持 `.className` 单类选择器（cwd-picker 列表点击委托用）。 */
  closest(selector) {
    if (!selector.startsWith(".")) return null;
    return this.className.split(/\s+/).includes(selector.slice(1)) ? this : null;
  }
  async fire(type, event = { preventDefault() {} }) {
    for (const fn of this.listeners.get(type) ?? []) await fn(event);
  }
  descendants() {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (child instanceof FakeEl) {
          out.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }
  allText() {
    return [this._text, ...this.children.map((node) => (typeof node === "string" ? node : node.allText ? node.allText() : node.textContent ?? ""))]
      .filter(Boolean)
      .join("\n");
  }
}
globalThis.Node = FakeEl;
globalThis.Element = FakeEl;

const IDS = [
  "boot-list", "boot-list-at", "boot-list-units", "boot-list-preserved", "boot-list-actions",
  "boot-aliases-preserved", "boot-list-status", "boot-sessions-body", "boot-validation",
  "boot-list-form", "btn-boot-list", "btn-boot-list-reload", "btn-boot-list-close",
  "cwd-picker-modal", "cwd-picker-title", "cwd-picker-path", "cwd-picker-list", "cwd-picker-error",
  "cwd-picker-up", "cwd-picker-home", "cwd-picker-cancel", "cwd-picker-select",
  "new-cwd", "cwd-suggestions", "btn-cwd-browse",
  "boot-inbox", "boot-inbox-path", "boot-inbox-status", "boot-inbox-text", "boot-inbox-consumption-body",
  "boot-inbox-pointers", "boot-inbox-form", "btn-boot-inbox-reload", "btn-boot-inbox-close", "toast",
];
const elements = new Map(IDS.map((id) => [id, new FakeEl("div")]));
elements.get("cwd-picker-modal").hidden = true;
elements.get("cwd-picker-error").hidden = true;
elements.get("cwd-suggestions").hidden = true;
globalThis.document = {
  activeElement: null,
  getElementById: (id) => elements.get(id) ?? null,
  createElement: (tag) => new FakeEl(tag),
  addEventListener: () => {},
};
const fetchCalls = [];
let responder = () => ({ status: 500, body: { error: { code: "no_responder", message: "no responder" } } });
globalThis.fetch = async (url, opts = {}) => {
  const call = {
    url: String(url),
    method: opts.method ?? "GET",
    body: opts.body ? JSON.parse(opts.body) : undefined,
    headers: opts.headers ?? {},
  };
  fetchCalls.push(call);
  const out = responder(call);
  const status = out?.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return JSON.stringify(out?.body ?? out ?? {});
    },
  };
};

const i18n = await import(pathToFileURL(path.join(WEB, "i18n.js")).href);
const { state } = await import(pathToFileURL(path.join(WEB, "state.js")).href);
const cwdPicker = await import(pathToFileURL(path.join(WEB, "cwd-picker.js")).href);
const bootPanel = await import(pathToFileURL(path.join(WEB, "boot-panel.js")).href);
cwdPicker.bindCwdPicker();
bootPanel.bindBootPanel();
const waitFor = async (predicate, label, timeoutMs = 1500) => {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const bootRoot = () => elements.get("boot-list");
const clickOn = async (target) => bootRoot().fire("click", { target });
const inputOn = async (target) => bootRoot().fire("input", { target });
const nodesIn = (container) => container.descendants();
const projectItems = () =>
  elements.get("boot-list-units").children.filter((child) => child instanceof FakeEl && child.className === "boot-project-item");
const projectNameOf = (item) => nodesIn(item).find((el) => el.className === "boot-project-name")?.textContent ?? "";
const projectPathOf = (item) => nodesIn(item).find((el) => el.className === "boot-project-path")?.textContent ?? "";
const unitChecks = () => nodesIn(elements.get("boot-list-units")).filter((el) => el.dataset.bootAct === "toggle-unit");
const unitLabels = () => projectItems().map(projectNameOf);
const unitItemOf = (label) => projectItems().find((item) => projectNameOf(item) === label) ?? null;
const unitCheckOf = (label) => {
  const item = unitItemOf(label);
  return item ? nodesIn(item).find((el) => el.dataset.bootAct === "toggle-unit") ?? null : null;
};
const removeButtonOf = (label) => {
  const item = unitItemOf(label);
  return item ? nodesIn(item).find((el) => el.dataset.bootAct === "project-remove") ?? null : null;
};
const pickerItems = () =>
  nodesIn(elements.get("cwd-picker-list")).filter((el) => el.className === "cwd-picker-item").map((el) => el.dataset.name);

const FILES_FIXTURE = {
  list: {
    path: "/cfg/boot-list.txt",
    exists: true,
    content: "# daily list\n@at 2026-12-20T09:00\n2030-01-01T09:00 future\nplugin pi-hub\nlegacy-missing\n",
    bytes: 96,
    mtime: "2026-12-22T00:00:00.000Z",
    tooLarge: false,
    readError: null,
  },
  aliases: {
    path: "/cfg/boot-aliases.tsv",
    exists: true,
    content: "# alias table\nplugin\t/tmp/p\npi-hub\t/tmp/ph\nbrokenrow\n",
    bytes: 56,
    mtime: "2026-12-22T00:00:00.000Z",
    tooLarge: false,
    readError: null,
  },
  sessions: { path: "/cfg/boot-sessions.json", exists: true, content: "{\"version\":1}", bytes: 13, mtime: "2026-12-22T00:00:00.000Z", readOnly: true, tooLarge: false, readError: null },
};
const HOME = "/home/tester";
const dirEntry = (dirPath, entries = []) => ({ exists: true, isDir: true, path: dirPath, home: HOME, entries });
const DIR_FS = {
  "/": dirEntry("/", [{ name: "home", isDir: true }]),
  [HOME]: dirEntry(HOME, [
    { name: "中文目录", isDir: true },
    { name: "app", isDir: true },
    { name: "dup", isDir: true },
    { name: "plugin", isDir: true },
    { name: "scratch", isDir: true },
    { name: "notes.txt", isDir: false },
    { name: ".hidden", isDir: true },
  ]),
  [`${HOME}/中文目录`]: dirEntry(`${HOME}/中文目录`),
  [`${HOME}/app`]: dirEntry(`${HOME}/app`),
  [`${HOME}/dup`]: dirEntry(`${HOME}/dup`, [{ name: "app", isDir: true }]),
  [`${HOME}/dup/app`]: dirEntry(`${HOME}/dup/app`),
  [`${HOME}/plugin`]: dirEntry(`${HOME}/plugin`),
  [`${HOME}/scratch`]: dirEntry(`${HOME}/scratch`),
};
const WS_FIXTURE = "/tmp/ws-boot-fixture";
const INBOX_GET = {
  ok: true,
  cwd: WS_FIXTURE,
  bootDir: `${WS_FIXTURE}/.pi/boot`,
  inbox: {
    path: `${WS_FIXTURE}/.pi/boot/INBOX.md`,
    exists: true,
    content: "# old inbox\n",
    bytes: 12,
    mtime: "2026-12-20T13:30:42.255Z",
    mtimeMs: 1_766_223_042_255,
    state: "stale",
    stale: true,
    ageMs: 48 * 3_600_000,
    willInject: false,
    reason: null,
    tooLarge: false,
    readError: null,
  },
  pointers: {
    path: `${WS_FIXTURE}/.pi/boot/pointers`,
    exists: true,
    content: "# pointers\nREADME.md:5\n",
    bytes: 22,
    mtime: "2026-12-18T12:07:00.000Z",
    readOnly: true,
    tooLarge: false,
    readError: null,
  },
  consumption: {
    mapped: true,
    dir: "/auto/boot-consumed/tmp_ws-boot-fixture-12345678",
    archiveCount: 2,
    latestArchive: "2026-12-20T01-00-46-321Z-INBOX.md",
    latestConsumedAt: "2026-12-20T01:00:46.321Z",
    reason: null,
  },
};

const validationWith = (over = {}) => ({
  available: true,
  ok: false,
  errors: [],
  warnings: [],
  sessions: [],
  exitCode: 2,
  error: null,
  ...over,
});
const VALIDATION_UNAVAILABLE = {
  available: false,
  ok: null,
  errors: [],
  warnings: [],
  sessions: [],
  exitCode: null,
  validator: { command: "taskboard", argv: ["boot", "--validate"], timedOut: false },
  error: { code: "boot_validator_unavailable", message: "validator missing" },
};
let bootGetDenied = false;
let getValidation = validationWith({
  errors: [{ file: "/cfg/boot-list.txt", line: 4, message: "未知别名 legacy-missing", alias: "legacy-missing" }],
  warnings: [{ file: "/cfg/boot-list.txt", line: 3, message: "重复项目 plugin 已忽略" }],
});
let saveValidation = validationWith({ errors: [{ file: "/cfg/boot-list.txt", line: 7, message: "未知别名 bad-alias" }] });
let inboxGetDenied = false;
let inboxPutSeen = null;

responder = (call) => {
  const url = call.url;
  if (url === "/v1/ops/boot-list" && call.method === "GET") {
    if (bootGetDenied) return { status: 403, body: { error: { code: "operator_required", message: "denied" } } };
    return { status: 200, body: { ok: true, dir: "/cfg", files: FILES_FIXTURE, validation: getValidation } };
  }
  if (url === "/v1/ops/boot-list" && call.method === "PUT") {
    return {
      status: 200,
      body: {
        ok: true,
        saved: true,
        changed: true,
        backups: ["/cfg/boot-list.txt.bak-20261222-101500"],
        files: {
          list: { ...FILES_FIXTURE.list, content: call.body.listContent },
          aliases: { ...FILES_FIXTURE.aliases, content: call.body.aliasesContent },
          sessions: FILES_FIXTURE.sessions,
        },
        validation: saveValidation,
      },
    };
  }
  if (url.startsWith("/v1/workspace?path=") && call.method === "GET") {
    const parsed = new URL(url, "http://x");
    const dir = parsed.searchParams.get("path") ?? "";
    return { status: 200, body: DIR_FS[dir] ?? { exists: false, isDir: false, path: dir, hidden: [] } };
  }
  if (url === `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS_FIXTURE)}` && call.method === "GET") {
    if (inboxGetDenied) return { status: 403, body: { error: { code: "operator_required", message: "denied" } } };
    return { status: 200, body: INBOX_GET };
  }
  if (url === `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS_FIXTURE)}` && call.method === "PUT") {
    inboxPutSeen = call;
    return {
      status: 200,
      body: {
        ...INBOX_GET,
        saved: true,
        changed: true,
        backup: `${WS_FIXTURE}/.pi/boot/INBOX.md.bak-20261222-101600`,
        inbox: { ...INBOX_GET.inbox, content: call.body.content, state: "pending", stale: false, willInject: true, ageMs: 1000, mtime: "2026-12-22T02:16:00.000Z" },
      },
    };
  }
  return { status: 500, body: { error: { code: "unexpected", message: url } } };
};

/** 点「从文件夹添加项目」→ 共享 #cwd-picker-modal 打开并停在 home。 */
async function openSharedPicker() {
  await clickOn(nodesIn(elements.get("boot-list-actions")).find((el) => el.dataset.bootAct === "add-from-folder"));
  await waitFor(() => elements.get("cwd-picker-modal").hidden === false && elements.get("cwd-picker-path").textContent === HOME, "shared cwd picker at home");
}

/** 走共享选择器（#cwd-picker-modal）从 home 逐级点进目录并「选择此文件夹」。 */
async function pickFolder(parts) {
  await openSharedPicker();
  let current = HOME;
  for (const name of parts) {
    const item = nodesIn(elements.get("cwd-picker-list")).find((el) => el.className === "cwd-picker-item" && el.dataset.name === name);
    if (!item) throw new Error(`picker item not found: ${name} in ${current}`);
    await elements.get("cwd-picker-list").fire("click", { target: item });
    current = `${current}/${name}`;
    await waitFor(() => elements.get("cwd-picker-path").textContent === current, `shared cwd picker at ${current}`);
  }
  await elements.get("cwd-picker-select").fire("click");
}

// 1) 纯函数：自动派生 alias（CJK / 重名 / 非法字符 / 与旧别名冲突）、解析与写回
const boot = await import(pathToFileURL(path.join(WEB, "boot-panel.js")).href);
const ALIAS_OK = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const derived = {
  cjk: boot.deriveAliasForPath(`${HOME}/中文目录`),
  cjkTaken: boot.deriveAliasForPath(`${HOME}/中文目录`, new Set(["p1"])),
  cjkTaken2: boot.deriveAliasForPath(`${HOME}/中文目录`, new Set(["p1", "p2"])),
  base: boot.deriveAliasForPath(`${HOME}/app`),
  dup: boot.deriveAliasForPath(`${HOME}/app`, new Set(["app"])),
  dup2: boot.deriveAliasForPath(`${HOME}/app`, new Set(["app", "app-2"])),
  legacyConflict: boot.deriveAliasForPath(`${HOME}/plugin`, new Set(["plugin"])),
  dotName: boot.deriveAliasForPath("/x/.config"),
  spaced: boot.deriveAliasForPath("/x/my proj!"),
  trailingSlash: boot.deriveAliasForPath(`${HOME}/app///`),
};
check(
  "纯函数：deriveAliasForPath —— CJK 回落 p1/p2/p3、重名 -2/-3、旧别名冲突去重、非法字符净化，全部满足 pi-taskboard ^[A-Za-z0-9][A-Za-z0-9._-]*$",
  derived.cjk === "p1" &&
    derived.cjkTaken === "p2" &&
    derived.cjkTaken2 === "p3" &&
    derived.base === "app" &&
    derived.dup === "app-2" &&
    derived.dup2 === "app-3" &&
    derived.legacyConflict === "plugin-2" &&
    derived.dotName === "p.config" &&
    derived.spaced === "myproj" &&
    derived.trailingSlash === "app" &&
    Object.values(derived).every((alias) => ALIAS_OK.test(alias)),
  JSON.stringify(derived),
);
const parsedList = boot.parseListContent("# note\n@at 2026-12-20T09:00\n@at not-a-time\n2030-01-01T09:00 future\nplugin unknown-token\n", [{ id: 1, alias: "plugin", path: "/tmp/p" }]);
check(
  "纯函数：parseListContent —— 合法 @at 落 at；坏形状 @at 与行首时间行进 preserved；未知 token 保留为 raw 键",
  parsedList.at === "2026-12-20T09:00" &&
    parsedList.comments.join(",") === "# note" &&
    parsedList.preserved.includes("@at not-a-time") &&
    parsedList.preserved.includes("2030-01-01T09:00 future") &&
    parsedList.groups.length === 1 &&
    parsedList.groups[0].join(",") === "alias:1,raw:unknown-token",
  JSON.stringify(parsedList),
);

// 2) 打开开机名单：结构化渲染（原生 @at 值 / 项目勾选行 / 保留原行 / 只读 sessions / 校验带行号），无别名输入
elements.get("btn-boot-list").fire("click").catch(() => {});
await waitFor(() => elements.get("boot-list-at").value === "2026-12-20T09:00", "boot-list GET render");
check(
  "假 DOM：点设置入口 → GET /v1/ops/boot-list（endpointPath 生成路径），#boot-list 弹层显示",
  fetchCalls.some((c) => c.url === "/v1/ops/boot-list" && c.method === "GET") && elements.get("boot-list").hidden === false,
);
check(
  "R5 正控：@at 值是原生 datetime-local 格式（YYYY-MM-DDTHH:MM），面板里没有整块名单/别名表文本域",
  elements.get("boot-list-at").value === "2026-12-20T09:00" && !elements.has("boot-list-text") && !elements.has("boot-aliases-text"),
  elements.get("boot-list-at").value,
);
const checks0 = unitChecks();
const inputs0 = nodesIn(elements.get("boot-list-units")).filter((el) => el.tagName === "INPUT");
check(
  "R5 正控：项目勾选行 = 原生 checkbox（两项旧别名 + 原名单未登记项），显示目录 basename + 等宽路径，勾选态来自原名单且顺序即名单顺序",
  checks0.length === 3 &&
    inputs0.every((el) => el.type === "checkbox") &&
    inputs0.every((el) => !String(el.dataset.bootAct ?? "").includes("alias")) &&
    checks0.every((el) => el.checked === true) &&
    unitLabels().join(",") === "p,ph,legacy-missing" &&
    projectPathOf(unitItemOf("p")) === "/tmp/p" &&
    projectPathOf(unitItemOf("ph")) === "/tmp/ph" &&
    nodesIn(unitItemOf("legacy-missing")).some((el) => el.className === "boot-unit-unknown" && el.textContent === i18n.t("bootList.unitUnknown")) &&
    removeButtonOf("p") !== null &&
    removeButtonOf("legacy-missing") === null,
  `checks=${checks0.length} labels=${unitLabels().join(",")} paths=${projectItems().map(projectPathOf).join("|")}`,
);
check(
  "R5 正控：界面无别名输入框（#boot-list 内只有原生 @at 一个文本框；项目区 INPUT 全是 checkbox）",
  !elements.has("boot-aliases-rows") &&
    !elements.has("boot-dir-picker") &&
    !elements.has("btn-boot-list-validate") &&
    nodesIn(bootRoot()).every((el) => !(el.tagName === "INPUT" && el.type === "text")),
  nodesIn(bootRoot()).filter((el) => el.tagName === "INPUT").map((el) => `${el.type}:${el.dataset.bootAct}`).join(","),
);
const validationText = elements.get("boot-validation").allText();
check(
  "假 DOM：校验 errors 带行号与原样 message，warnings 同行渲染（不隐藏错误）",
  validationText.includes(i18n.t("bootList.lineN", { line: 4 })) &&
    validationText.includes("未知别名 legacy-missing") &&
    validationText.includes(i18n.t("bootList.lineN", { line: 3 })) &&
    validationText.includes("重复项目 plugin 已忽略") &&
    validationText.includes(i18n.t("bootList.checkFailed")),
  validationText.replace(/\n/g, " | "),
);
check(
  "假 DOM：保留原行（名单行首时间行 + 别名表坏行）只读列出，不只是否可编辑",
  elements.get("boot-list-preserved").hidden === false &&
    elements.get("boot-list-preserved").allText().includes("2030-01-01T09:00 future") &&
    elements.get("boot-aliases-preserved").hidden === false &&
    elements.get("boot-aliases-preserved").allText().includes("brokenrow"),
  `${elements.get("boot-list-preserved").allText()} | ${elements.get("boot-aliases-preserved").allText()}`,
);
check(
  "假 DOM：只读 sessions 渲染原文 + 只读说明",
  elements.get("boot-sessions-body").allText().includes("{\"version\":1}") &&
    elements.get("boot-sessions-body").allText().includes(i18n.t("bootList.sessionsReadOnly")),
);

// 3) 共享选择器选目录：CJK 名 / 常规名 / 重名 / 与旧别名冲突 / 同路径去重 → 派生 alias 与勾选
const beforePickerFetch = fetchCalls.length;
const beforeCancelCount = projectItems().length;
await openSharedPicker();
check(
  "R5 正控：从文件夹添加项目走共享 #cwd-picker-modal（GET /v1/workspace?path=&list=1 逐级浏览），只列子目录（隐藏 . 开头与普通文件）",
  fetchCalls.slice(beforePickerFetch).some((c) => c.url === `/v1/workspace?path=${encodeURIComponent(HOME)}&list=1` && c.method === "GET") &&
    elements.get("cwd-picker-modal").hidden === false &&
    pickerItems().includes("app") &&
    pickerItems().includes("中文目录") &&
    !pickerItems().includes("notes.txt") &&
    !pickerItems().includes(".hidden"),
  `items=${pickerItems().join(",")}`,
);
await elements.get("cwd-picker-cancel").fire("click");
check(
  "R5 正控：共享选择器「取消」只关闭弹层、不新增项目（沿用 #cwd-picker-modal 取消口径）",
  elements.get("cwd-picker-modal").hidden === true && projectItems().length === beforeCancelCount,
  `items=${projectItems().length}`,
);
await pickFolder(["中文目录"]);
check(
  "R5 正控：选中 CJK 目录 → 新增项目行并自动勾选（显示目录名 + 绝对路径），选择器收起",
  unitLabels().join(",") === "p,ph,legacy-missing,中文目录" &&
    unitCheckOf("中文目录")?.checked === true &&
    projectPathOf(unitItemOf("中文目录")) === `${HOME}/中文目录` &&
    elements.get("cwd-picker-modal").hidden === true,
  `labels=${unitLabels().join(",")}`,
);
await pickFolder(["app"]);
await pickFolder(["dup", "app"]);
await pickFolder(["plugin"]);
check(
  "R5 正控：再选 app / dup/app（重名）/ plugin（与旧别名冲突）→ 各自新增并勾选（界面不暴露别名，靠保存 payload 断言）",
  unitLabels().join(",") === "p,ph,legacy-missing,中文目录,app,app,plugin" &&
    unitChecks().every((el) => el.checked === true) &&
    projectPathOf(projectItems()[5]) === `${HOME}/dup/app` &&
    projectPathOf(projectItems()[6]) === `${HOME}/plugin`,
  `labels=${unitLabels().join(",")}`,
);
const beforeDedupe = projectItems().length;
await pickFolder(["app"]);
check(
  "R5 正控：重复选同一个目录不新增项目行（路径去重），保持已勾选",
  projectItems().length === beforeDedupe && unitCheckOf("app")?.checked === true,
  `items=${projectItems().length}`,
);
await pickFolder(["scratch"]);
check("R5 正控：新目录 scratch 加入并勾选", unitLabels().includes("scratch") && unitCheckOf("scratch")?.checked === true, unitLabels().join(","));
await clickOn(removeButtonOf("scratch"));
check(
  "R5 正控：项目行「移除」按钮删掉该项目（不再出现在项目区）",
  !unitLabels().includes("scratch") && unitItemOf("scratch") === null,
  unitLabels().join(","),
);

// 4) 勾选/取消：勾选顺序即名单顺序
await clickOn(unitCheckOf("ph"));
check(
  "R5 正控：取消勾选 ph ⇒ 勾选态变 false 并排到未勾选区（勾选中的在前，仍可见可重勾）",
  unitLabels().join(",") === "p,legacy-missing,中文目录,app,app,plugin,ph" &&
    unitChecks().map((el) => el.checked).join(",") === "true,true,true,true,true,true,false",
  `labels=${unitLabels().join(",")} checked=${unitChecks().map((el) => el.checked).join(",")}`,
);
await clickOn(unitCheckOf("ph"));
check(
  "R5 正控：重新勾选 ph 排到名单末尾（勾选顺序即名单顺序）",
  unitLabels().join(",") === "p,legacy-missing,中文目录,app,app,plugin,ph" && unitChecks().every((el) => el.checked === true),
  `labels=${unitLabels().join(",")} checked=${unitChecks().map((el) => el.checked).join(",")}`,
);

// 5) 保存：原生 datetime-local 值 → PUT（无 validateOnly）→ payload 含自动派生 alias + 注释/保留行；备份提示 + errors 行号
elements.get("boot-list-at").value = "2026-12-23T08:30";
await inputOn(elements.get("boot-list-at"));
const beforeSave = fetchCalls.length;
await elements.get("boot-list-form").fire("submit", { preventDefault() {} });
await waitFor(() => fetchCalls.length > beforeSave, "save PUT");
await waitFor(() => elements.get("boot-list-status").allText().includes("boot-list.txt.bak-20261222-101500"), "save status");
const saveCall = fetchCalls[fetchCalls.length - 1];
check(
  "R5 正控：保存 = PUT /v1/ops/boot-list（body 只有 listContent/aliasesContent，无 validateOnly）",
  saveCall.method === "PUT" && JSON.stringify(Object.keys(saveCall.body ?? {}).sort()) === JSON.stringify(["aliasesContent", "listContent"]),
  JSON.stringify(saveCall.body),
);
check(
  "R5 正控：listContent 按勾选顺序生成（自动派生 alias：p1/app/app-2/plugin-2），@at 取原生控件值，原注释与保留原行写回",
  saveCall.body?.listContent ===
    "# daily list\n@at 2026-12-23T08:30\n2030-01-01T09:00 future\nplugin\nlegacy-missing\np1\napp\napp-2\nplugin-2\npi-hub\n",
  JSON.stringify(saveCall.body?.listContent),
);
check(
  "R5 正控：aliasesContent 写出插件兼容两列（tab 分隔：派生 alias\\t绝对路径），原注释与坏行原样保留",
  saveCall.body?.aliasesContent ===
    `# alias table\nplugin\t/tmp/p\npi-hub\t/tmp/ph\np1\t${HOME}/中文目录\napp\t${HOME}/app\napp-2\t${HOME}/dup/app\nplugin-2\t${HOME}/plugin\nbrokenrow\n`,
  JSON.stringify(saveCall.body?.aliasesContent),
);
check(
  "假 DOM：保存成功提示备份路径 + 已保存后的校验错误仍显示（errors 带行号，不阻止保存只提示）",
  elements.get("boot-list-status").textContent.includes(i18n.t("bootList.saved", { backup: "/cfg/boot-list.txt.bak-20261222-101500" })) &&
    elements.get("boot-validation").allText().includes(i18n.t("bootList.lineN", { line: 7 })) &&
    elements.get("boot-validation").allText().includes("未知别名 bad-alias") &&
    elements.get("boot-validation").allText().includes(i18n.t("bootList.validateViaSaveFailed")),
  elements.get("boot-validation").allText().replace(/\n/g, " | "),
);

// 6) datetime-local 留空 ⇒ 不写 @at 行
elements.get("boot-list-at").value = "";
await inputOn(elements.get("boot-list-at"));
const beforeSaveNoAt = fetchCalls.length;
await elements.get("boot-list-form").fire("submit", { preventDefault() {} });
await waitFor(() => fetchCalls.length > beforeSaveNoAt, "save PUT without @at");
const noAtCall = fetchCalls[fetchCalls.length - 1];
check(
  "R5 正控：@at 留空（datetime-local 空值）⇒ 不写 @at 行，其余名单行照旧",
  noAtCall.method === "PUT" &&
    noAtCall.body?.listContent === "# daily list\n2030-01-01T09:00 future\nplugin\nlegacy-missing\np1\napp\napp-2\nplugin-2\npi-hub\n",
  JSON.stringify(noAtCall.body?.listContent),
);

// 7) 校验器不可用：如实显示不可用，绝不伪造 ok（保存与读取两条路径）
saveValidation = VALIDATION_UNAVAILABLE;
const beforeUnavailable = fetchCalls.length;
await elements.get("boot-list-form").fire("submit", { preventDefault() {} });
await waitFor(() => fetchCalls.length > beforeUnavailable, "save PUT with unavailable validator");
await waitFor(() => elements.get("boot-validation").allText().includes("validator missing"), "save unavailable render");
const unavailableSaveText = elements.get("boot-validation").allText();
check(
  "假 DOM：保存后校验器不可用显示「校验器不可用」原文，且绝不出现校验通过文案（不伪造 ok）",
  unavailableSaveText.includes(i18n.t("bootList.validateUnavailable", { message: "validator missing" })) &&
    !unavailableSaveText.includes(i18n.t("bootList.validateViaSaveOk")) &&
    !unavailableSaveText.includes(i18n.t("bootList.checkOk")),
  unavailableSaveText.replace(/\n/g, " | "),
);
saveValidation = validationWith({ errors: [{ file: "/cfg/boot-list.txt", line: 7, message: "未知别名 bad-alias" }] });
getValidation = VALIDATION_UNAVAILABLE;
const beforeGetUnavailable = fetchCalls.length;
elements.get("btn-boot-list-reload").fire("click").catch(() => {});
await waitFor(() => fetchCalls.length > beforeGetUnavailable, "reload GET unavailable validation");
await waitFor(() => elements.get("boot-validation").allText().includes("validator missing"), "GET unavailable render");
const unavailableGetText = elements.get("boot-validation").allText();
check(
  "假 DOM：读取时校验器不可用同样只显示不可用原文（无 checkOk 假绿）",
  unavailableGetText.includes(i18n.t("bootList.validateUnavailable", { message: "validator missing" })) &&
    !unavailableGetText.includes(i18n.t("bootList.checkOk")) &&
    !unavailableGetText.includes(i18n.t("bootList.validateViaSaveOk")),
  unavailableGetText.replace(/\n/g, " | "),
);
getValidation = validationWith({
  errors: [{ file: "/cfg/boot-list.txt", line: 4, message: "未知别名 legacy-missing", alias: "legacy-missing" }],
  warnings: [{ file: "/cfg/boot-list.txt", line: 3, message: "重复项目 plugin 已忽略" }],
});

// 8) 开机指令：会话 cwd → GET 渲染 stale/willInject:false/归档/pointers 只读；PUT 只带 {content} → pending
state.sessionId = "sess-boot-gui";
state.session = { id: "sess-boot-gui", cwd: WS_FIXTURE };
const beforeInboxGet = fetchCalls.length;
bootPanel.openBootInbox();
await waitFor(() => fetchCalls.length > beforeInboxGet && elements.get("boot-inbox-text").value === "# old inbox\n", "boot-inbox GET render");
check(
  "假 DOM：openBootInbox 用当前会话 cwd 调 GET boot-inbox（query 编码），弹层显示且路径/文本填入",
  fetchCalls[fetchCalls.length - 1].url === `/v1/workspaces/boot-inbox?cwd=${encodeURIComponent(WS_FIXTURE)}` &&
    elements.get("boot-inbox").hidden === false &&
    elements.get("boot-inbox-path").textContent === WS_FIXTURE &&
    elements.get("boot-inbox-text").value === "# old inbox\n",
);
const inboxStatus = elements.get("boot-inbox-status").textContent;
check(
  "假 DOM：stale 状态如实显示（stateStale + noInject + mtime/age），不谎称会注入",
  inboxStatus.includes(i18n.t("bootInbox.stateLabel")) &&
    inboxStatus.includes(i18n.t("bootInbox.stateStale")) &&
    inboxStatus.includes(i18n.t("bootInbox.noInject")) &&
    !inboxStatus.includes(i18n.t("bootInbox.willInject")),
  inboxStatus,
);
check(
  "假 DOM：consume 归档按诚实口径显示（archiveCount/latest + 不区分已注入/超龄归档说明）",
  elements.get("boot-inbox-consumption-body").allText().includes(i18n.t("bootInbox.consumedCount", { count: 2, latest: "2026-12-20T01:00:46.321Z" })) &&
    elements.get("boot-inbox-consumption-body").allText().includes(i18n.t("bootInbox.consumedHonest")),
  elements.get("boot-inbox-consumption-body").allText().replace(/\n/g, " | "),
);
check("假 DOM：pointers 只读原文渲染（textContent）", elements.get("boot-inbox-pointers").textContent === "# pointers\nREADME.md:5\n");
elements.get("boot-inbox-text").value = "# new inbox\nbody\n";
const beforeInboxPut = fetchCalls.length;
await elements.get("boot-inbox-form").fire("submit", { preventDefault() {} });
await waitFor(() => fetchCalls.length > beforeInboxPut, "boot-inbox PUT");
await waitFor(() => elements.get("boot-inbox-status").textContent.includes(i18n.t("bootInbox.saved", { mtime: "2026-12-22T02:16:00.000Z", state: i18n.t("bootInbox.statePending") })), "boot-inbox saved status");
check(
  "假 DOM：INBOX 保存 PUT 只带 {content}（无 cwd/pointers 写入字段），保存后显示 pending/willInject",
  inboxPutSeen?.method === "PUT" &&
    JSON.stringify(inboxPutSeen?.body) === JSON.stringify({ content: "# new inbox\nbody\n" }) &&
    elements.get("boot-inbox-status").textContent.includes(i18n.t("bootInbox.statePending")),
  JSON.stringify(inboxPutSeen?.body),
);

// 9) 无当前会话 cwd：提示且不打开弹层
state.sessionId = null;
state.session = null;
state.sessions = [];
elements.get("boot-inbox").hidden = true;
bootPanel.openBootInbox();
check(
  "假 DOM：无会话 cwd 时 openBootInbox 只提示不打开弹层",
  elements.get("boot-inbox").hidden === true && elements.get("toast").textContent === i18n.t("bootInbox.workspaceMissing"),
  elements.get("toast").textContent,
);

// 10) GET 失败后保存必须被拒（不调 PUT，提示重试）——防止把空模型盖进真实配置文件
bootGetDenied = true;
const beforeListFailReload = fetchCalls.length;
elements.get("btn-boot-list-reload").fire("click").catch(() => {});
await waitFor(() => fetchCalls.length > beforeListFailReload, "boot-list failed reload GET");
await waitFor(() => !elements.get("boot-list-status").textContent.includes(i18n.t("bootList.loading")), "boot-list failed reload status");
check(
  "假 DOM：开机名单 GET 失败 → 状态显示读取失败",
  elements.get("boot-list-status").textContent.includes(i18n.t("bootList.readError", { message: i18n.tError({ code: "operator_required", message: "denied" }) })),
  elements.get("boot-list-status").textContent,
);
const beforeListFailSubmit = fetchCalls.length;
await elements.get("boot-list-form").fire("submit", { preventDefault() {} });
check(
  "假 DOM：GET 失败后保存被拒：不发 PUT、状态要求先重新读取",
  fetchCalls.length === beforeListFailSubmit &&
    !fetchCalls.slice(beforeListFailSubmit).some((c) => c.method === "PUT") &&
    elements.get("boot-list-status").textContent === i18n.t("bootList.notLoaded"),
  `newCalls=${fetchCalls.length - beforeListFailSubmit} status=${elements.get("boot-list-status").textContent}`,
);
bootGetDenied = false;

// 11) INBOX GET 失败后保存同样不得 PUT（openBootInbox 先清空 textarea 更不能写空内容）
state.sessionId = "sess-boot-gui";
state.session = { id: "sess-boot-gui", cwd: WS_FIXTURE };
inboxGetDenied = true;
const beforeInboxFailGet = fetchCalls.length;
bootPanel.openBootInbox();
await waitFor(() => fetchCalls.length > beforeInboxFailGet, "boot-inbox failed GET");
await waitFor(() => !elements.get("boot-inbox-status").textContent.includes(i18n.t("bootInbox.loading")), "boot-inbox failed GET status");
check(
  "假 DOM：INBOX GET 失败 → 状态显示读取失败且 textarea 保持空",
  elements.get("boot-inbox-status").textContent.includes(i18n.t("bootInbox.loadFailed", { message: i18n.tError({ code: "operator_required", message: "denied" }) })) &&
    elements.get("boot-inbox-text").value === "",
  elements.get("boot-inbox-status").textContent,
);
const beforeInboxFailSubmit = fetchCalls.length;
await elements.get("boot-inbox-form").fire("submit", { preventDefault() {} });
check(
  "假 DOM：INBOX GET 失败后保存被拒：不发 PUT、状态要求先刷新",
  fetchCalls.length === beforeInboxFailSubmit &&
    !fetchCalls.slice(beforeInboxFailSubmit).some((c) => c.method === "PUT") &&
    elements.get("boot-inbox-status").textContent === i18n.t("bootInbox.notLoaded"),
  `newCalls=${fetchCalls.length - beforeInboxFailSubmit} status=${elements.get("boot-inbox-status").textContent}`,
);

// ---------- --selftest：静态判据对变异源码必红 ----------
if (SELFTEST) {
  const mutateAndCheck = (label, mutate) => {
    const mutated = { ...srcNow };
    const before = JSON.stringify(mutated);
    mutate(mutated);
    const applied = JSON.stringify(mutated) !== before;
    const results = staticChecks(mutated);
    const failed = results.filter((r) => !r.ok).map((r) => r.name);
    check(`阴控：${label} ⇒ 静态判据必红`, applied && failed.length > 0, applied ? `failed=${failed[0] ?? "none"}` : "变异未命中");
  };
  mutateAndCheck("boot-panel 改回 /v1 路径字面量（绕过 endpointPath）", (m) => {
    m.boot = m.boot.replace('endpointPath("ops-boot-list-put")', '"/v1/ops/boot-list"');
  });
  mutateAndCheck("boot-panel 注入 innerHTML 渲染", (m) => {
    m.boot += '\nfunction leak(el) { el.innerHTML = "x"; }\n';
  });
  mutateAndCheck("i18n 片段删掉一个键（bootList.title）", (m) => {
    m.zhFrag = m.zhFrag.replace(/^\s*"bootList\.title":.*\n/m, "");
  });
  mutateAndCheck("@at 从 datetime-local 改回文本框", (m) => {
    m.html = m.html.replace('type="datetime-local"', 'type="text"');
  });
  mutateAndCheck("自绘 picker 加回来（index.html 塞回 #boot-dir-picker）", (m) => {
    m.html = m.html.replace(
      '<div id="boot-aliases-preserved"',
      '<div id="boot-dir-picker" class="boot-dir-picker" hidden></div>\n            <div id="boot-aliases-preserved"',
    );
  });
  mutateAndCheck("boot-panel 不再调共享 openCwdPickerFor", (m) => {
    m.boot = m.boot.replaceAll("openCwdPickerFor(", "openOwnPicker(");
  });
  mutateAndCheck("cwd-picker 复用入口丢掉 onPick 回调（只写回 #new-cwd）", (m) => {
    m.cwdPicker = m.cwdPicker.replaceAll("pickerOnPick", "pickerIgnored");
  });
  mutateAndCheck("把别名输入框加回来（boot-alias-name）", (m) => {
    m.boot = m.boot.replace('check.type = "checkbox";', 'check.type = "checkbox";\n    const aliasInput = mk("input", "boot-alias-name");');
  });
  mutateAndCheck("自动派生 alias 不再导出（deriveAliasForPath 私有化）", (m) => {
    m.boot = m.boot.replace("export function deriveAliasForPath", "function deriveAliasForPath");
  });
  mutateAndCheck("把项目勾选改回 textarea 手写名单（index.html 塞回 #boot-list-text）", (m) => {
    m.html = m.html.replace(
      '<div id="boot-list-units" class="boot-units"></div>',
      '<textarea id="boot-list-text" class="boot-textarea" rows="6"></textarea>',
    );
  });
  mutateAndCheck("把项目勾选改回纯文本输入（checkbox → text）", (m) => {
    m.boot = m.boot.replace('check.type = "checkbox";', 'check.type = "text";');
  });
  mutateAndCheck("把试算按钮加回来（index.html #btn-boot-list-validate）", (m) => {
    m.html = m.html.replace(
      '<button id="btn-boot-list-close"',
      '<button id="btn-boot-list-validate" class="btn" type="button"></button>\n            <button id="btn-boot-list-close"',
    );
  });
  mutateAndCheck("把 validateOnly 试算分支加回来（boot-panel）", (m) => {
    m.boot += "\nconst _legacyValidatePayload = { validateOnly: true };\n";
  });
  mutateAndCheck("校验器不可用分支写坏（available !== true 判反，伪造可判定）", (m) => {
    m.boot = m.boot.replace("validation.available !== true", "validation.available === true");
  });
  mutateAndCheck("不渲染 validation.errors（隐藏校验错误）", (m) => {
    m.boot = m.boot.replace('for (const issue of validation.errors ?? []) renderIssue(issue, "boot-issue boot-issue-error");', "");
  });
  mutateAndCheck("去掉开机名单未加载兜底（GET 失败后仍允许保存）", (m) => {
    m.boot = m.boot.replace("if (!listLoaded) {", "if (false) {");
  });
  mutateAndCheck("去掉 INBOX 未加载兜底（GET 失败后仍允许保存）", (m) => {
    m.boot = m.boot.replace("if (!inboxLoaded) {", "if (false) {");
  });
  mutateAndCheck("删掉新项目行样式（.boot-project-row 改坏）", (m) => {
    m.css = m.css.replaceAll(".boot-project-row", ".boot-item-row");
  });
  mutateAndCheck("把旧 boot-dir 死样式加回来", (m) => {
    m.css += "\n.boot-dir-picker { display: flex; }\n";
  });
  mutateAndCheck("把 #cwd-picker-modal 的 z-index 抬升删掉", (m) => {
    m.css = m.css.replace(/#cwd-picker-modal \{\s*z-index: 70;\s*\}/, "");
  });
}

if (failures > 0) {
  console.log(`WEB-BOOT-PANEL: FAIL（${failures} 条失败）`);
  process.exit(1);
}
console.log("WEB-BOOT-PANEL: OK");
process.exit(0);
