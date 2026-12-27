#!/usr/bin/env node
/**
 * web 端「底层设施复用」静态防回归门（client-audit 02 R1 / W1-W3、W6）。
 *
 * 为什么需要：`pi-hub-web` 曾同时存在多份宿主目录浏览器纯逻辑（`cwd-picker.js` 与 `group-dir-picker.js`
 * 逐字复制 `joinDir/parentDir/ensureHome/列目录`）与剪贴板旁路（`attachments.js`/`actions.js` 直调
 * `navigator.clipboard.writeText`，默认局域网 HTTP 非安全上下文必失败）。R1 已把纯逻辑收进
 * `dir-browser.js`、把两处旁路改走 `clipboard.js`，本门钉住收口成果不再长回来：
 *   G1 `function joinDir(` / `function parentDir(` / `function ensureHome(` 全仓定义各恰 1 处，且在 dir-browser.js；
 *   G2 `navigator.clipboard.writeText(` 只允许出现在 clipboard.js（其余源文件剥注释后 0 处）；
 *   G3 列目录端点 `&list=1` 只在 dir-browser.js，且共享选择器 cwd-picker.js import 它（group-dir-picker.js 只调共享弹层）。
 *
 * 判据只看源码文本（剥注释；排除 dist/scripts/node_modules），不启浏览器/服务。
 * `--selftest`：把 pi-hub-web 源码复制到临时目录，逐条注入坏样本（重复 joinDir/parentDir/ensureHome、
 *   裸 navigator.clipboard.writeText、重复 &list=1）⇒ 对应判据必红；干净副本必绿。真文件一字不改。
 * 用法：node test/web-reuse.mjs [--selftest]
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

const UNIQUE_FUNCS = ["joinDir", "parentDir", "ensureHome"];
const DIR_BROWSER = "dir-browser.js";
const PICKERS = ["cwd-picker.js"];

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

/** 递归列 web 根下源码 `.js`（排除产物 dist、构建脚本 scripts、依赖 node_modules）。 */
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

/** 去注释（块注释 + 行注释），保留行结构：只按源码文本判定义/调用，注释里的示例不算。 */
const stripComments = (text) =>
  String(text)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => line.replace(/\/\/.*$/, ""))
    .join("\n");

/** 在给定 web 根上跑全部判据，返回 [{ name, ok, detail }]（命令行与 --selftest 共用）。 */
export function runGate(webDir) {
  const files = jsFiles(webDir);
  const sources = new Map(files.map((name) => [name, stripComments(fs.readFileSync(path.join(webDir, name), "utf8"))]));
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });

  // G1：三个纯函数定义全仓各恰 1 处，且落在共用叶子 dir-browser.js。
  for (const fn of UNIQUE_FUNCS) {
    const re = new RegExp(`function\\s+${fn}\\s*\\(`, "g");
    const hits = [];
    for (const [file, code] of sources) {
      const count = (code.match(re) ?? []).length;
      if (count) hits.push({ file, count });
    }
    const total = hits.reduce((n, hit) => n + hit.count, 0);
    const where = hits.map((hit) => `${hit.file}×${hit.count}`).join(", ") || "无";
    add(
      `G1 function ${fn} 全仓定义恰 1 处且只在 ${DIR_BROWSER}`,
      total === 1 && hits.length === 1 && hits[0].file === DIR_BROWSER,
      `total=${total}（${where}）`,
    );
  }

  // G2：navigator.clipboard.writeText( 只允许出现在 clipboard.js（其余文件 0 处），且 clipboard.js 仍是统一入口。
  const bypass = [];
  for (const [file, code] of sources) {
    if (file === "clipboard.js") continue;
    const count = (code.match(/navigator\.clipboard\.writeText\(/g) ?? []).length;
    if (count) bypass.push(`${file}×${count}`);
  }
  add(
    "G2 navigator.clipboard.writeText( 只允许出现在 clipboard.js，其余源文件 0 处",
    bypass.length === 0,
    bypass.join(", "),
  );
  const clip = sources.get("clipboard.js") ?? "";
  add(
    "G2 clipboard.js 仍是统一入口（export async function copyText + 非安全上下文 fallback）",
    clip.includes("export async function copyText(") &&
      clip.includes("navigator.clipboard") &&
      clip.includes("legacyCopy(") &&
      /execCommand\(["']copy["']\)/.test(clip),
  );

  // G3：列目录端点只在 dir-browser.js；两个 picker 都 import 它（共用而不是各自再写一份）。
  const listHits = [];
  for (const [file, code] of sources) {
    const count = (code.match(/&list=1/g) ?? []).length;
    if (count) listHits.push({ file, count });
  }
  const listOk =
    listHits.length === 1 && listHits[0].file === DIR_BROWSER && listHits[0].count === 1 &&
    (sources.get(DIR_BROWSER) ?? "").includes('endpointPath("workspace")');
  add(
    "G3 列目录端点 &list=1 只在 dir-browser.js（经 endpointPath(\"workspace\")）",
    listOk,
    listHits.map((hit) => `${hit.file}×${hit.count}`).join(", ") || "无",
  );
  const pickerImports = PICKERS.filter((file) => /from\s*["']\.\/dir-browser\.js["']/.test(sources.get(file) ?? ""));
  add(
    "G3 cwd-picker.js import ./dir-browser.js 共用底层",
    pickerImports.length === PICKERS.length,
    PICKERS.filter((file) => !pickerImports.includes(file)).join(", "),
  );
  const pickerLines = PICKERS.every((file) => !(sources.get(file) ?? "").includes("&list=1"));
  add("G3 共享 picker 不再自带列目录端点请求", pickerLines);
  add(
    "G3 group-dir-picker.js 只委托共享弹层（openCwdPickerFor），不再自建目录浏览器",
    (sources.get("group-dir-picker.js") ?? "").includes("openCwdPickerFor") &&
      !(sources.get("group-dir-picker.js") ?? "").includes("listHostDir"),
  );

  return results;
}

const results = runGate(WEB);
for (const result of results) check(result.name, result.ok, result.detail);

if (SELFTEST) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "web-reuse-selftest-"));
  try {
    // 把真实 web 源码复制一份到临时目录（保留 i18n/ 子目录结构），注入只改副本。
    const copySources = (dest) => {
      for (const rel of jsFiles(WEB)) {
        const target = path.join(dest, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(path.join(WEB, rel), target);
      }
    };
    const cleanDir = path.join(tmpRoot, "clean");
    copySources(cleanDir);
    const cleanFailures = runGate(cleanDir).filter((result) => !result.ok);
    check(
      "阴控基线：干净临时副本全绿",
      cleanFailures.length === 0,
      cleanFailures.map((result) => result.name).join(" | "),
    );
    const negativeControls = [
      {
        label: "group-dir-picker.js 注入重复 function joinDir",
        file: "group-dir-picker.js",
        inject: "\nfunction joinDir(dir, name) {\n  return name;\n}\n",
        expect: "G1 function joinDir 全仓定义恰 1 处且只在 dir-browser.js",
      },
      {
        label: "cwd-picker.js 注入重复 function parentDir",
        file: "cwd-picker.js",
        inject: "\nfunction parentDir(dir) {\n  return dir || \"/\";\n}\n",
        expect: "G1 function parentDir 全仓定义恰 1 处且只在 dir-browser.js",
      },
      {
        label: "cwd-picker.js 注入重复 function ensureHome",
        file: "cwd-picker.js",
        inject: "\nasync function ensureHome() {\n  return \"/\";\n}\n",
        expect: "G1 function ensureHome 全仓定义恰 1 处且只在 dir-browser.js",
      },
      {
        label: "actions.js 注入裸 navigator.clipboard.writeText 直调",
        file: "actions.js",
        inject: "\nexport async function copyBypass(text) {\n  await navigator.clipboard.writeText(text);\n}\n",
        expect: "G2 navigator.clipboard.writeText( 只允许出现在 clipboard.js，其余源文件 0 处",
      },
      {
        label: "cwd-picker.js 注入重复 &list=1 目录请求",
        file: "cwd-picker.js",
        inject: "\nconst LEGACY_WORKSPACE_LIST = \"?path=/&list=1\";\n",
        expect: "G3 列目录端点 &list=1 只在 dir-browser.js（经 endpointPath(\"workspace\")）",
      },
    ];
    for (const control of negativeControls) {
      const dest = path.join(tmpRoot, "case-" + Math.random().toString(36).slice(2));
      copySources(dest);
      const target = path.join(dest, control.file);
      const before = fs.readFileSync(target, "utf8");
      fs.writeFileSync(target, before + control.inject);
      const applied = fs.readFileSync(target, "utf8") !== before;
      const badResult = runGate(dest).find((result) => result.name === control.expect);
      const red = Boolean(badResult && !badResult.ok);
      check(
        `阴控：${control.label} ⇒ 判据必红`,
        applied && red,
        applied ? `red=${red}` : "注入未命中",
      );
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

if (failures > 0) {
  console.log(`WEB-REUSE: FAIL（${failures} 条失败）`);
  process.exit(1);
}
console.log("WEB-REUSE: OK");
process.exit(0);
