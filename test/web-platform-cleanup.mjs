#!/usr/bin/env node
/**
 * web 平台惯例与控件收尾静态门（client-audit 20261224 02 R4 / 03 W7-W12）。
 *
 * 为什么需要：这一轮把「手写模拟平台控件」收口到 Web 惯例：
 *   C1 指针统一（W7）：composer.js（#slash 候选）与 cwd-picker.js（#cwd-suggestions）不再用
 *      `mousedown + preventDefault` 保焦点，统一 `pointerdown`；
 *   C2 原生确认框（W12）：window.confirm / window.prompt 全仓冻结基线 0（actions.js 已改走 confirmDialog/promptDialog）；
 *      其余源文件 0 处；actions.js 不得再直调 navigator.canShare/share（走 platform-share.js）；
 *   C3 锚定/长按浮层底座（R4/W5/W11）：anchored-popup.js 是长按计时（ROW_MENU_LONG_PRESS_MS 400ms /
 *      rowMenuTrigger / 位移 10px）与外部销毁（外部 pointerdown / blur / scroll / resize / Esc）的唯一出口；
 *      dialogs/msg-menu/group-dialog/drawer 只消费 openAnchoredPopup/closeAnchoredPopup/bindLongPress；
 *   C4 原生选择控件（W8/W9）：设置 chips 用原生 radio + role=radiogroup（panels.js + index.html），
 *      group-dir-picker 手绘 checkbox 改原生 input[type=checkbox]；
 *   C5 WAI-ARIA 候选列表（W10）：#slash / #cwd-suggestions / #move-group-list / #cwd-picker-list /
 *      group-dir-picker 至少带 aria-activedescendant 指向高亮项与 aria-selected/原生 checked。
 *
 * 判据只看源码文本（剥注释；排除 dist/scripts/node_modules），不启浏览器/服务。
 * `--selftest`：把 pi-hub-web 源码复制到临时目录，逐条注入回退坏样本 ⇒ 对应判据必红；干净副本必绿。
 * 用法：node test/web-platform-cleanup.mjs [--selftest]
 * 退出码：0=全过 / 1=有 FAIL（含自检坏样本未红）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.resolve(HERE, "..");
const WEB = process.env.PI_HUB_WEB_REPO ? path.resolve(process.env.PI_HUB_WEB_REPO) : path.resolve(HUB, "packages", "web");
const SELFTEST = process.argv.includes("--selftest");

/** window.confirm / window.prompt 冻结基线（只减不增；按文件白名单；已清零 ⇒ 基线 0）。 */
export const WINDOW_DIALOG_BASELINE = {
  total: 0,
  byFile: {},
};

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

function jsFiles(root, rel = "") {
  const out = [];
  for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (["dist", "scripts", "node_modules"].includes(entry.name)) continue;
      out.push(...jsFiles(root, relPath));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".js")) out.push(relPath);
  }
  return out;
}

const stripComments = (text) =>
  String(text)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => line.replace(/\/\/.*$/, ""))
    .join("\n");

const countWindowDialog = (code) => ({
  confirm: (code.match(/\bwindow\.confirm\(/g) ?? []).length,
  prompt: (code.match(/\bwindow\.prompt\(/g) ?? []).length,
});

/** 在给定 web 根上跑全部判据，返回 [{ name, ok, detail }]（命令行与 --selftest 共用）。 */
export function runGate(webDir) {
  const files = jsFiles(webDir);
  const raw = new Map(files.map((name) => [name, fs.readFileSync(path.join(webDir, name), "utf8")]));
  const sources = new Map([...raw].map(([name, text]) => [name, stripComments(text)]));
  const readHtml = () => fs.readFileSync(path.join(webDir, "index.html"), "utf8");
  const readCss = () => fs.readFileSync(path.join(webDir, "style.css"), "utf8");
  const codeOf = (name) => sources.get(name) ?? "";
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });

  // ---------- C1 W7：composer / cwd-picker 不再 mousedown + preventDefault ----------
  const mousedownHits = ["composer.js", "cwd-picker.js"].filter((file) => /addEventListener\(\s*["']mousedown["']/.test(codeOf(file)));
  add(
    "C1 W7 composer.js / cwd-picker.js 无 mousedown 监听（统一 Pointer Events）",
    mousedownHits.length === 0,
    mousedownHits.join(", ") || "clean",
  );
  add(
    "C1 W7 两处改用 pointerdown + preventDefault 保焦点（#slash 候选 / #cwd-suggestions）",
    /row\.addEventListener\("pointerdown"[\s\S]{0,120}event\.preventDefault\(\);[\s\S]{0,80}applySlash\(index\);/.test(codeOf("composer.js")) &&
      /box\.addEventListener\("pointerdown", \(event\) => event\.preventDefault\(\)\);/.test(codeOf("cwd-picker.js")),
  );

  // ---------- C2 W12：window.confirm / prompt 基线只减不增（冻结基线 0） ----------
  const dialogHits = [];
  let totalDialogs = 0;
  for (const [file, code] of sources) {
    const counts = countWindowDialog(code);
    const sum = counts.confirm + counts.prompt;
    if (!sum) continue;
    totalDialogs += sum;
    dialogHits.push({ file, sum, ...counts });
  }
  const allowedByFile = WINDOW_DIALOG_BASELINE.byFile;
  const illegalDialogFiles = dialogHits.filter((hit) => !(hit.file in allowedByFile));
  const overFileBaseline = dialogHits.filter((hit) => hit.sum > (allowedByFile[hit.file] ?? 0));
  add(
    `C2 W12 window.confirm/prompt 总数 ≤ 冻结基线 ${WINDOW_DIALOG_BASELINE.total}（全仓不再使用原生阻塞对话框）`,
    totalDialogs <= WINDOW_DIALOG_BASELINE.total && illegalDialogFiles.length === 0 && overFileBaseline.length === 0,
    `total=${totalDialogs}; hits=${dialogHits.map((hit) => `${hit.file}:${hit.confirm}/${hit.prompt}`).join(",") || "none"}`,
  );
  add(
    "C2 W12 六处确认/输入已收敛到共享弹层（selection/dialogs/group-dialog/plugin-admin/actions 调 confirmDialog + actions promptDialog）",
    ["selection.js", "dialogs.js", "group-dialog.js", "plugin-admin.js", "actions.js"].every(
      (file) => codeOf(file).includes('from "./confirm-dialog.js"') && codeOf(file).includes("confirmDialog("),
    ) &&
      codeOf("actions.js").includes("function promptDialog(") &&
      codeOf("actions.js").includes('from "./modal-focus.js"') &&
      codeOf("actions.js").includes("openModal(root") &&
      codeOf("actions.js").includes("closeModal(root)"),
  );
  add(
    "C2 W12 actions.js 白名单已清零：0 处 window.confirm/prompt，且分享走 platform-share（不直调 navigator.canShare/share）",
    countWindowDialog(codeOf("actions.js")).confirm === 0 &&
      countWindowDialog(codeOf("actions.js")).prompt === 0 &&
      codeOf("actions.js").includes('from "./platform-share.js"') &&
      codeOf("actions.js").includes("canShareFiles([file])") &&
      codeOf("actions.js").includes("shareFile(file") &&
      !codeOf("actions.js").includes("navigator.canShare") &&
      !codeOf("actions.js").includes("navigator.share"),
  );

  // ---------- C3 R4/W5/W11：anchored-popup.js 唯一长按/外部销毁出口 ----------
  const popup = codeOf("anchored-popup.js");
  add(
    "C3 anchored-popup.js 导出底座（openAnchoredPopup/closeAnchoredPopup/bindLongPress）且含 400ms/rowMenuTrigger/10px/鼠标不启动计时",
    popup.includes("export function openAnchoredPopup(") &&
      popup.includes("export function closeAnchoredPopup(") &&
      popup.includes("export function bindLongPress(") &&
      popup.includes("ROW_MENU_LONG_PRESS_MS") &&
      popup.includes("rowMenuTrigger(") &&
      popup.includes("LONG_PRESS_MOVE_PX = 10") &&
      popup.includes('if (event.pointerType === "mouse") return;') &&
      popup.includes("setTimeout(() =>"),
  );
  add(
    "C3 anchored-popup.js 统一外部销毁（外部 pointerdown capture / Esc / blur / scroll capture / resize）且单一实例",
    popup.includes('document.addEventListener("pointerdown", closeOnOutsidePointer, true)') &&
      popup.includes('document.addEventListener("keydown", closeOnEscape)') &&
      popup.includes('window.addEventListener("blur", closeOnWindowChange)') &&
      popup.includes('window.addEventListener("scroll", closeOnWindowChange, true)') &&
      popup.includes('window.addEventListener("resize", closeOnWindowChange)') &&
      popup.includes("if (active && active.el !== el) closeAnchoredPopup();") &&
      popup.includes('event?.key === "Escape"'),
  );
  const oldConsumers = ["dialogs.js", "msg-menu.js", "group-dialog.js", "drawer.js"];
  const longPressLeaks = oldConsumers.filter((file) => /LONG_PRESS_MS|LONG_PRESS_MOVE_PX/.test(codeOf(file)));
  add(
    "C3 原四个文件（dialogs/msg-menu/group-dialog/drawer）不再各自持有长按阈值/位移常量（只消费底座）",
    longPressLeaks.length === 0,
    longPressLeaks.join(", ") || "clean",
  );
  const oldTimerLeaks = ["msg-menu.js", "group-dialog.js"].filter((file) => codeOf(file).includes("setTimeout("));
  add(
    "C3 msg-menu.js / group-dialog.js 不再各自 setTimeout 起长按计时",
    oldTimerLeaks.length === 0,
    oldTimerLeaks.join(", ") || "clean",
  );
  const oldDestroyLeaks = oldConsumers.filter((file) => /document\.addEventListener\(\s*["']pointerdown["']/.test(codeOf(file)));
  add(
    "C3 原四个文件不再各自绑 document pointerdown 外部销毁（统一在 anchored-popup.js）",
    oldDestroyLeaks.length === 0,
    oldDestroyLeaks.join(", ") || "clean",
  );
  const oldKeyLeaks = ["msg-menu.js", "group-dialog.js"].filter((file) => /document\.addEventListener\(\s*["']keydown["']/.test(codeOf(file)));
  add(
    "C3 msg-menu.js / group-dialog.js 不再各自绑 document keydown Esc 销毁",
    oldKeyLeaks.length === 0,
    oldKeyLeaks.join(", ") || "clean",
  );
  const wiringChecks = [
    ["dialogs.js openMenuAt → openAnchoredPopup + closeAnchoredPopup", codeOf("dialogs.js").includes('from "./anchored-popup.js"') && /function openMenuAt\(menu, anchor\)[\s\S]{0,500}openAnchoredPopup\(menu, anchor/.test(codeOf("dialogs.js")) && /function closeAnchoredMenu\(\)[\s\S]{0,300}closeAnchoredPopup\(menu\)/.test(codeOf("dialogs.js"))],
    ["msg-menu.js 消费 openAnchoredPopup/closeAnchoredPopup/bindLongPress", codeOf("msg-menu.js").includes('from "./anchored-popup.js"') && codeOf("msg-menu.js").includes("openAnchoredPopup(menu, { x, y }") && codeOf("msg-menu.js").includes("closeAnchoredPopup(ctxMenu.el)") && codeOf("msg-menu.js").includes('bindLongPress(box, ".msg"')],
    ["group-dialog.js 消费 openAnchoredPopup/closeAnchoredPopup/bindLongPress", codeOf("group-dialog.js").includes('from "./anchored-popup.js"') && codeOf("group-dialog.js").includes("openAnchoredPopup(menu, tab") && codeOf("group-dialog.js").includes("closeAnchoredPopup(tabMenuEl)") && codeOf("group-dialog.js").includes('bindLongPress(host, "[data-group-tab]"')],
    ["drawer.js 消费 bindLongPress（行长按/组头长按）", codeOf("drawer.js").includes('from "./anchored-popup.js"') && codeOf("drawer.js").includes('bindLongPress($("session-list"), ".session-item, .group-title"')],
  ];
  for (const [label, ok] of wiringChecks) add(`C3 ${label}`, ok);

  // ---------- C4 W8/W9：原生 radio / checkbox ----------
  const panelsCode = codeOf("panels.js");
  const html = readHtml();
  const css = readCss();
  add(
    "C4 W8 设置 chips 走原生 input[type=radio] + name + checked + change 事件（panels.js）",
    panelsCode.includes('input.type = "radio"') &&
      panelsCode.includes("input.name = name") &&
      panelsCode.includes("input.checked = value === current") &&
      panelsCode.includes('input.addEventListener("change"') &&
      panelsCode.includes('container.setAttribute("role", "radiogroup")'),
  );
  add(
    "C4 W8 index.html 三组设置 chips 容器为 role=radiogroup，CSS 有 chip-input 隐藏/选中上色规则",
    ["font-scale-chips", "theme-chips", "locale-chips"].every((id) => new RegExp(`id="${id}"[^>]*role="radiogroup"`).test(html)) &&
      /\.chip-row input\.chip-input\s*\{/.test(css) &&
      /\.chip-row input\.chip-input:checked \+ \.chip\s*\{/.test(css),
  );
  const gdpCode = codeOf("group-dir-picker.js");
  add(
    "C4 W9 group-dir-picker 手绘 checkbox 改原生 input[type=checkbox]（checked 属性，不再 role=checkbox/aria-checked）",
    gdpCode.includes('input.type = "checkbox"') &&
      gdpCode.includes("input.checked = checked;") &&
      !gdpCode.includes('setAttribute("role", "checkbox")') &&
      !gdpCode.includes('setAttribute("aria-checked"'),
  );

  // ---------- C5 W10：WAI-ARIA 候选/列表补 aria-activedescendant + aria-selected ----------
  add(
    "C5 W10 #slash 候选（composer.js）带 aria-activedescendant + option id + aria-selected",
    codeOf("composer.js").includes("aria-activedescendant") &&
      codeOf("composer.js").includes('row.setAttribute("aria-selected"') &&
      codeOf("composer.js").includes("slash-item-${"),
  );
  add(
    "C5 W10 #new-cwd/#cwd-suggestions 与 #cwd-picker-list（cwd-picker.js）带 aria-activedescendant + aria-selected",
    codeOf("cwd-picker.js").includes("aria-activedescendant") &&
      codeOf("cwd-picker.js").includes('btn.setAttribute("aria-selected"') &&
      codeOf("cwd-picker.js").includes("cwd-suggestion-${") &&
      codeOf("cwd-picker.js").includes("cwd-picker-option-"),
  );
  add(
    "C5 W10 #move-group-list（group-dialog.js）带 aria-activedescendant + option id + aria-selected",
    codeOf("group-dialog.js").includes("aria-activedescendant") &&
      codeOf("group-dialog.js").includes("move-group-option-") &&
      codeOf("group-dialog.js").includes('btn.setAttribute("aria-selected"'),
  );
  add(
    "C5 W10 group-dir-picker 列表带 aria-activedescendant + row aria-selected",
    gdpCode.includes("aria-activedescendant") &&
      gdpCode.includes("group-dir-option-") &&
      gdpCode.includes('row.setAttribute("aria-selected"'),
  );

  return results;
}

const results = runGate(WEB);
for (const result of results) check(result.name, result.ok, result.detail);

if (SELFTEST) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "web-platform-cleanup-selftest-"));
  try {
    const copySources = (dest) => {
      for (const rel of jsFiles(WEB)) {
        const target = path.join(dest, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(path.join(WEB, rel), target);
      }
      for (const asset of ["index.html", "style.css"]) {
        fs.copyFileSync(path.join(WEB, asset), path.join(dest, asset));
      }
    };
    const cleanDir = path.join(tmpRoot, "clean");
    copySources(cleanDir);
    const cleanFailures = runGate(cleanDir).filter((result) => !result.ok);
    check("阴控基线：干净临时副本全绿", cleanFailures.length === 0, cleanFailures.map((r) => r.name).join(" | "));

    const negativeControls = [
      {
        label: "composer.js 回退 mousedown + preventDefault",
        file: "composer.js",
        find: 'row.addEventListener("pointerdown", (event) => {',
        replace: 'row.addEventListener("mousedown", (event) => {',
        expect: "C1 W7 composer.js / cwd-picker.js 无 mousedown 监听（统一 Pointer Events）",
      },
      {
        label: "cwd-picker.js 回退 mousedown + preventDefault",
        file: "cwd-picker.js",
        find: 'box.addEventListener("pointerdown", (event) => event.preventDefault());',
        replace: 'box.addEventListener("mousedown", (event) => event.preventDefault());',
        expect: "C1 W7 composer.js / cwd-picker.js 无 mousedown 监听（统一 Pointer Events）",
      },
      {
        label: "selection.js 重新引入 window.confirm",
        file: "selection.js",
        inject: "\nexport function legacyConfirm(text) { return window.confirm(text); }\n",
        expect: `C2 W12 window.confirm/prompt 总数 ≤ 冻结基线 ${WINDOW_DIALOG_BASELINE.total}（全仓不再使用原生阻塞对话框）`,
      },
      {
        label: "dialogs.js 重新引入 window.prompt",
        file: "dialogs.js",
        inject: "\nexport function legacyPrompt(text) { return window.prompt(text); }\n",
        expect: `C2 W12 window.confirm/prompt 总数 ≤ 冻结基线 ${WINDOW_DIALOG_BASELINE.total}（全仓不再使用原生阻塞对话框）`,
      },
      {
        label: "actions.js 删除确认改回 window.confirm",
        file: "actions.js",
        find: "const ok = await confirmDialog({",
        replace: "const ok = window.confirm(",
        expect: `C2 W12 window.confirm/prompt 总数 ≤ 冻结基线 ${WINDOW_DIALOG_BASELINE.total}（全仓不再使用原生阻塞对话框）`,
      },
      {
        label: "actions.js 重命名改回 window.prompt",
        file: "actions.js",
        find: 'const name = await promptDialog({ message: t("actions.renamePrompt"), value: row?.name ?? "" });',
        replace: 'const name = window.prompt(t("actions.renamePrompt"), row?.name ?? "");',
        expect: `C2 W12 window.confirm/prompt 总数 ≤ 冻结基线 ${WINDOW_DIALOG_BASELINE.total}（全仓不再使用原生阻塞对话框）`,
      },
      {
        label: "actions.js 会话分享改回裸 navigator.canShare/navigator.share",
        file: "actions.js",
        find: 'const shared = await shareFile(file, t("actions.shareTitle", { title })); if (!shared.ok) showError(t("actions.shareFailed", { message: t(shareFailureKey(shared.reason)) }));',
        replace: 'if (navigator.canShare?.({ files: [file] }) && navigator.share) await navigator.share({ files: [file], title: t("actions.shareTitle", { title }) });',
        expect: "C2 W12 actions.js 白名单已清零：0 处 window.confirm/prompt，且分享走 platform-share（不直调 navigator.canShare/share）",
      },
      {
        label: "msg-menu.js 自己重建 setTimeout 长按计时",
        file: "msg-menu.js",
        inject: "\nfunction legacyPress() { return setTimeout(() => {}, 400); }\n",
        expect: "C3 msg-menu.js / group-dialog.js 不再各自 setTimeout 起长按计时",
      },
      {
        label: "group-dialog.js 自己绑 document pointerdown 外部销毁",
        file: "group-dialog.js",
        inject: '\ndocument.addEventListener("pointerdown", () => {}, true);\n',
        expect: "C3 原四个文件不再各自绑 document pointerdown 外部销毁（统一在 anchored-popup.js）",
      },
      {
        label: "dialogs.js 重新持有 LONG_PRESS_MS 常量",
        file: "dialogs.js",
        inject: "\nconst LONG_PRESS_MS = 400;\n",
        expect: "C3 原四个文件（dialogs/msg-menu/group-dialog/drawer）不再各自持有长按阈值/位移常量（只消费底座）",
      },
      {
        label: "panels.js 设置 chip 回退非 radio 按钮",
        file: "panels.js",
        find: 'input.type = "radio";',
        replace: 'input.type = "button";',
        expect: "C4 W8 设置 chips 走原生 input[type=radio] + name + checked + change 事件（panels.js）",
      },
      {
        label: "group-dir-picker.js 回退手绘 checkbox",
        file: "group-dir-picker.js",
        find: 'input.type = "checkbox";',
        replace: 'input.type = "button";',
        expect: "C4 W9 group-dir-picker 手绘 checkbox 改原生 input[type=checkbox]（checked 属性，不再 role=checkbox/aria-checked）",
      },
      {
        label: "composer.js 删掉 aria-activedescendant",
        file: "composer.js",
        find: "aria-activedescendant",
        replace: "aria-removed",
        expect: "C5 W10 #slash 候选（composer.js）带 aria-activedescendant + option id + aria-selected",
      },
    ];
    for (const control of negativeControls) {
      const dest = path.join(tmpRoot, "case-" + Math.random().toString(36).slice(2));
      copySources(dest);
      const target = path.join(dest, control.file);
      const before = fs.readFileSync(target, "utf8");
      let after = before;
      if (control.find) after = before.split(control.find).join(control.replace);
      else after = before + control.inject;
      fs.writeFileSync(target, after);
      const applied = after !== before;
      const bad = runGate(dest).find((r) => r.name === control.expect);
      const red = Boolean(bad && !bad.ok);
      check(`阴控：${control.label} ⇒ 判据必红`, applied && red, applied ? `red=${red}` : "注入未命中");
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

if (failures > 0) {
  console.log(`WEB-PLATFORM-CLEANUP: FAIL（${failures} 条失败）`);
  process.exit(1);
}
console.log("WEB-PLATFORM-CLEANUP: OK");
process.exit(0);
