#!/usr/bin/env node
/**
 * web 模块结构门（decouple-r3 lane W，PLAN §1 G1/G2）。
 *
 * 为什么需要：`web/app.js` 从 4938 行单文件拆成入口 + 域模块后，最容易长回来的三种耦合是
 * ① 模块又变巨石（把一个域整块塞进入口）② import 成环（拆到最后互相引用）③ 有人顺手
 * `import "../src/server.mjs"` 把服务端内部拉进浏览器包。这三种都只在运行时才炸（或永远不炸），
 * 所以做成静态门：行数上限、图无环、无孤儿、无服务端内部依赖。
 *
 * 判据（PLAN §2.3 / §1 G2）：
 *   S1 入口 `web/app.js` ≤ ENTRY_MAX_LINES（400）行 —— 它只能是装配与全局事件路由。
 *   S2 每个 `web/*.js` ≤ MODULE_MAX_LINES（800）行 —— 超了就是「该再拆」的信号。
 *   S3 import 图无环（DFS 回边即 FAIL，打印环路径）。
 *   S4 无孤儿：除 index.html 直接引用的 `sw.js` 与入口外，所有 `web/*.js` 都必须从入口可达。
 *   S5 `web/**` 不许 import 服务端内部（`../src/…`、`../scripts/…`）：浏览器包与服务端解耦。
 *   S6 相对 import 的目标文件必须存在（拆模块时最容易写错名字）。
 *
 * 扫描面是 `web/*.js`（含 `.selftest-*.js` 临时文件：门的坏样本要能被抓到）。`dist/` 是产物不算。
 * 退出码：0=全过 / 1=有问题。用法：node test/web-modules.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = process.env.PI_HUB_WEB_REPO ? path.resolve(process.env.PI_HUB_WEB_REPO) : path.join(HERE, "..", "packages", "web");
const ENTRY = "app.js";
const ENTRY_MAX_LINES = 400;
const MODULE_MAX_LINES = 800;
/** index.html / tutorial.html 里 `<script src="/sw.js">` 这类根级脚本：不在 import 图里也不算孤儿。
 * `tutorial.js`（suite-decouple-ui-i18n-r1 I18NW1）：离线教程页的 i18n 驱动，由 `tutorial.html`
 * 自己引用（教程页不是 SPA，不可能从 app.js 可达）。 */
const HTML_SCRIPTS = new Set(["sw.js", "tutorial.js"]);
/**
 * 冻结基线（棘轮）：拆分之前就存在的纯函数模块本轮不拆，但**不得再长**（只许缩）。
 * 新拆出来的域模块一律受 [MODULE_MAX_LINES] 管（超了就是「该再拆一次」的信号）。
 * 2026-12-13 decouple-r5：`model.js 1635` / `sessions.js 829` 两条基线已随拆分删除
 * （model.js → model-*.js + workspaces.js；sessions.js → drawer.js），全部模块回到统一 800 上限。
 * 以后再有超限，按同样口径「就地拆域，不许回填基线」。
 */
const LEGACY_MAX_LINES = new Map([
  // 目前为空：没有豁免模块。加条目必须在注释里写清「为什么本轮不拆」。
]);

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const countLines = (text) => text.split("\n").length - (text.endsWith("\n") ? 1 : 0);

/**
 * 相对模块引用（静态 `from "./x.js"`、副作用 `import "./x.js"`、动态 `import("./x.js")`）。
 * decouple-r3 复核 P2-1：以前只认单段 `./x.js` —— `web/lib/big.js`（822 行、还 import `../src`）
 * 会被整棵子树漏掉。现在收 `./` 与 `../` 两种写法，并按引用方所在目录归一（见 [resolve]）。
 */
const specifiers = (code) =>
  [...code.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)(["'])(\.{1,2}\/[A-Za-z0-9._/-]+\.js)\1/g)].map((m) => m[2]);

/** 相对路径 `fromRel` + 说明符 → 相对 web/ 根 的路径（`..` 逃出根 ⇒ 返回 null，单独判红）。 */
function resolve(fromRel, spec) {
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  if (resolved.startsWith("../") || resolved === "..") return null;
  return resolved;
}

/** web/ 下递归列 `.js`（排除产物 `dist/` 与工具链 `scripts/`）。 */
function jsFiles(root, rel = "") {
  const out = [];
  for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name === "dist" || entry.name === "scripts" || entry.name === "node_modules") continue;
      out.push(...jsFiles(root, relPath));
      continue;
    }
    // 不排除点文件：门的坏样本就是 `.selftest-*.js`（放进 web/ 或 web/lib/ 都必须被抓到）
    if (entry.isFile() && entry.name.endsWith(".js")) out.push(relPath);
  }
  return out;
}

/** 服务端内部依赖（`../src/x.mjs` / `../scripts/x.mjs` / 任何 `../` 出 web/）。 */
const serverImports = (code) => [...code.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)(["'])(\.\.\/[^"']+)\1/g)].map((m) => m[2]);

const files = jsFiles(WEB);
const sources = new Map(files.map((name) => [name, fs.readFileSync(path.join(WEB, name), "utf8")]));
/**
 * S2 行数豁免：协议生成物 `protocol.generated.js` 由 `packages/protocol/bin/gen.mjs` 整文件重写
 * （dispatch-r15 P-PROTO 给端点补 request/response.fields 与稳定错误码后到 1161 行），
 * 不是手写模块、不能「就地拆域」；它仍受 S3/S4/S5/S6 管。手写模块仍统一 800 上限。
 */
const GENERATED_EXEMPT = new Set(["protocol.generated.js"]);

// ---------- S1 / S2 行数 ----------
const entryLines = sources.has(ENTRY) ? countLines(sources.get(ENTRY)) : -1;
check(
  `S1 入口 ${ENTRY} ≤ ${ENTRY_MAX_LINES} 行`,
  entryLines > 0 && entryLines <= ENTRY_MAX_LINES,
  `${entryLines} 行`,
);
const oversized = files.filter((name) => {
  if (GENERATED_EXEMPT.has(name)) return false;
  const lines = countLines(sources.get(name));
  const legacy = LEGACY_MAX_LINES.get(name);
  return legacy === undefined ? lines > MODULE_MAX_LINES : lines > legacy;
});
check(
  `S2 每个模块 ≤ ${MODULE_MAX_LINES} 行（存量模块按冻结基线只许缩）`,
  oversized.length === 0,
  oversized.length ? oversized.map((n) => `${n}=${countLines(sources.get(n))}`).join(", ") : "",
);
console.log("     行数：" + files.map((name) => `${name}=${countLines(sources.get(name))}`).join(" "));

// ---------- S6 目标存在 ----------
const missingTargets = [];
for (const [name, code] of sources) {
  for (const spec of specifiers(code)) {
    const dep = resolve(name, spec);
    if (dep === null) missingTargets.push(`${name} → ${spec}（逃出 web/ 根）`);
    else if (!sources.has(dep) && !fs.existsSync(path.join(WEB, dep))) missingTargets.push(`${name} → ${spec}`);
  }
}
check("S6 相对 import 的目标文件都存在", missingTargets.length === 0, missingTargets.join(", "));

// ---------- S5 服务端内部依赖 ----------
const leaking = [];
for (const [name, code] of sources) for (const spec of serverImports(code)) leaking.push(`${name} → ${spec}`);
check("S5 web 不 import 服务端内部（../src、../scripts）", leaking.length === 0, leaking.join(", "));

// ---------- S3 无环 ----------
const graph = new Map(
  [...sources].map(([name, code]) => [
    name,
    specifiers(code)
      .map((spec) => resolve(name, spec))
      .filter((dep) => dep !== null && sources.has(dep)),
  ]),
);
const state = new Map(); // 0=未访问 1=在栈 2=完成
const cycles = [];
const walk = (name, stack) => {
  const seen = state.get(name) ?? 0;
  if (seen === 2) return;
  if (seen === 1) {
    const at = stack.indexOf(name);
    cycles.push([...stack.slice(at), name].join(" → "));
    return;
  }
  state.set(name, 1);
  stack.push(name);
  for (const dep of graph.get(name) ?? []) walk(dep, stack);
  stack.pop();
  state.set(name, 2);
};
for (const name of files) walk(name, []);
check("S3 import 图无环", cycles.length === 0, cycles.join(" | "));

// ---------- S4 无孤儿 ----------
const reachable = new Set();
const visit = (name) => {
  if (reachable.has(name)) return;
  reachable.add(name);
  for (const dep of graph.get(name) ?? []) visit(dep);
};
if (graph.has(ENTRY)) visit(ENTRY);
const orphans = files.filter((name) => name !== ENTRY && !HTML_SCRIPTS.has(name) && !reachable.has(name));
check(
  "S4 无孤儿模块（除入口与 index.html 脚本外都从入口可达）",
  orphans.length === 0,
  orphans.join(", "),
);

console.log(failures ? `\nWEB-MODULES: FAIL (${failures})` : "\nWEB-MODULES: OK");
process.exit(failures ? 1 : 0);
