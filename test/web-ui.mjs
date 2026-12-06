#!/usr/bin/env node
// 网页端 UI 结构调整的静态不变量（渲染/交互的行为面另由 test/markdown.mjs、
// test/web-model.mjs 覆盖；这里只钉「文件里有这条规则/这个入口」，防止后续改动悄悄删掉）。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const css = read("web/style.css");
const html = read("web/index.html");
const app = read("web/app.js");
const { resolveStaticPath } = await import("../src/static.mjs");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

// ---------- 1) md 表格必须有线 ----------
check("表格有横向滚动容器规则", /\.md \.table-wrap\s*\{[^}]*overflow-x:\s*auto/.test(css));
check("table 用 border-collapse", /\.md table\s*\{[^}]*border-collapse:\s*collapse/.test(css));
check(
  "th/td 画 1px 边框",
  /\.md th,\s*\n\.md td\s*\{[^}]*border:\s*1px solid var\(--line\)/.test(css),
);
check("表头有底色", /\.md thead th\s*\{[^}]*background:/.test(css));
check("单元格有内边距", /\.md th,\s*\n\.md td\s*\{[^}]*padding:/.test(css));

// ---------- 2) 折叠块要有指示器 ----------
check(
  "思考块/工具卡都有 ▸ 指示器",
  /\.thinking-block > summary::before,\s*\n\.tool-card > summary::before\s*\{[^}]*content:\s*"▸"/.test(css),
);
check(
  "展开时指示器旋转",
  /\[open\] > summary::before\s*\{[^}]*transform:\s*rotate\(90deg\)/.test(css),
);
check("保留无指示时隐藏默认三角的规则", css.includes("summary::-webkit-details-marker"));

// ---------- 3) 空正文不留空框 ----------
check("空气泡不画框", /\.bubble:empty\s*\{[^}]*display:\s*none/.test(css));
check("思考块无内容时隐藏（JS）", /refs\.thinking\.hidden = !thinking/.test(app));
check("空正文时隐藏气泡（JS）", /refs\.bubble\.hidden = !visible/.test(app));

// ---------- 4) 工具卡可展开 + 有耗时 ----------
check("工具卡正文分段", /\.tool-section\s*\{/.test(css) && app.includes('className = "tool-section"'));
check("工具卡用 model.js 的状态文案", /from "\.\/model\.js"/.test(app) && app.includes("toolStateText(tool)"));
check("历史 toolResult 并回卡片", /role === "toolResult"/.test(read("web/model.js")));
check("不再有旧的单 pre 工具正文函数", !app.includes("function toolBodyText("));

// ---------- 5) 新建会话入口 ----------
check("顶栏有新建会话按钮", /id="btn-new"[^>]*/.test(html) && html.includes('aria-label="新建会话"'));
check("顶栏按钮在 topbar 内", /<header class="topbar">[\s\S]*id="btn-new"[\s\S]*<\/header>/.test(html));
check("抽屉底部是收起态切换按钮", html.includes('id="btn-new-session-toggle"') && html.includes('aria-expanded="false"'));
check("新建表单默认收起", /<form id="new-session"[^>]*hidden/.test(html));
check("表单收起时 display:none", /\.new-session\[hidden\]\s*\{[^}]*display:\s*none/.test(css));
check("分组标题有 + 按钮样式", /\.group-title\s+\.group-new\s*\{/.test(css));
check("分组 + 调 openNewSession(cwd)", /openNewSession\(group\.cwd\)/.test(app));
check("顶栏 + 用当前会话 cwd", /btn-new"\)\.addEventListener\("click", \(\) => openNewSession\(state\.session\?\.cwd/.test(app));

// ---------- 6) 静态路由放行新模块 ----------
for (const name of ["markdown.js", "model.js", "app.js"]) {
  const resolved = resolveStaticPath(`/${name}`);
  check(`静态路由放行 /${name}`, typeof resolved === "string" && resolved.endsWith(`/web/${name}`), String(resolved));
}
check("未知路径仍 404（白名单没放宽）", resolveStaticPath("/evil.js") === null);
check("HTML 引用 /app.js 与 /style.css", html.includes('src="/app.js"') && html.includes('href="/style.css"'));

// ---------- 7) 桌面侧栏可折叠（R5 缺陷 3） ----------
check(
  "折叠态让侧栏让位（body.sidebar-collapsed）",
  /body\.sidebar-collapsed \.drawer,\s*\n\s*body\.sidebar-collapsed \.drawer\[hidden\]\s*\{[^}]*display:\s*none !important/.test(css),
);
check("折叠态主区归 0", /body\.sidebar-collapsed \.app\s*\{[^}]*left:\s*0/.test(css));
check(
  "桌面断点不再藏掉开合按钮",
  !/#btn-drawer,\s*\n\s*#btn-drawer-close\s*\{[^}]*display:\s*none/.test(css),
);
check("折叠态只在桌面断点内生效", /@media \(min-width: 900px\) \{[\s\S]*body\.sidebar-collapsed \.drawer/.test(css));
check("顶栏 ☰ 切折叠（不是只开抽屉）", /\$\("btn-drawer"\)\.addEventListener\("click", toggleSidebar\)/.test(app));
check("折叠态落 localStorage", /sidebarCollapsed: "pihub\.sidebarCollapsed"/.test(app) && app.includes("store(STORE_KEYS.sidebarCollapsed"));
check("刷新时回放折叠态", /state\.sidebarCollapsed = store\(STORE_KEYS\.sidebarCollapsed\) === "1"/.test(app));
check("body 上挂 sidebar-collapsed", app.includes('document.body.classList.toggle("sidebar-collapsed"'));
check("Ctrl/⌘+B 也能切", /event\.key\.toLowerCase\(\) === "b"/.test(app));

// ---------- 8) 打开历史会话就显示会话模型（R5 缺陷 2） ----------
check("模型选择用 id 部分匹配", /matchModelValue/ .test(app) && /export function matchModelValue/.test(read("web/model.js")));
check("匹配不上时画「不在列表」项，不留占位", app.includes("（不在列表）") && app.includes('option[data-current="1"]'));
check("打开会话用 /state 补模型（非 live 没有 ready 帧）", /applySession\(info\.state\)/.test(app));

console.log(failures ? `\nWEB-UI: FAIL (${failures})` : "\nWEB-UI: OK");
process.exit(failures ? 1 : 0);
