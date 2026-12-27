#!/usr/bin/env node
// 网页端 UI 结构调整的静态不变量（渲染/交互的行为面另由 test/markdown.mjs、
// test/web-model.mjs 覆盖；这里只钉「文件里有这条规则/这个入口」，防止后续改动悄悄删掉）。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB = path.resolve(ROOT, "packages", "web");
const read = (rel) => fs.readFileSync(path.join(rel.startsWith("web/") ? WEB : ROOT, rel.replace(/^web\//, "")), "utf8");
// user-todo-20261220 lane a（N1）：web-modules S2 拆出的 session-prefs.js / msg-menu.js 与源文件同属「应用源码」，
// 凡是对会话偏好 / 消息菜单做静态断言的基座都按同一份拼接口径读（内部断言与阴控仍命中同一份文本）。
const readSessions = () => read("web/sessions.js") + "\n" + read("web/session-prefs.js");
const readDialogs = () => read("web/dialogs.js") + "\n" + read("web/msg-menu.js");

/**
 * model 层源码 = `web/model.js` + 拆出去的域模块（model-format/select/blocks/view/update、workspaces）拼接。
 * decouple-r5 把纯函数按域搬进叶子模块后，断言对象从单文件变成「承载实现的那组文件」，
 * 语句与判据不变（只搬定义，行为零变化）。
 */
const MODEL_LAYER_FILES = [
  "web/model.js",
  "web/model-format.js",
  "web/model-select.js",
  "web/model-blocks.js",
  "web/model-view.js",
  "web/model-update.js",
  "web/workspaces.js",
  // 双端对齐 A1：抽屉行状态语义（sessionIndicator / newestUnreadIdsByWorkspace）从 model.js
  // 拆成叶子模块（model.js 撞 800 行门）。追加在末尾：不搬动前面的 indexOf 区间。
  "web/model-status.js",
  // platform-intent-r1 B-5/B-8：附件点击分派（attachmentTapAction）与桌面快捷键匹配（hotkeyAction）
  // 落模型层叶子，渲染层（attachments.js / dialogs.js）只调用。同样追加在末尾。
  "web/model-attachments.js",
  "web/model-hotkeys.js",
  // platform-intent-r1 PLAN-IMPL4 A14 存量抽离：组头指示器（groupIndicator/groupHas*）与队列取回
  // （dequeuePlan/队列帧/附件尾注）落模型层叶子，渲染层（drawer.js/state.js）只调用。同样追加在末尾。
  "web/model-indicator.js",
  "web/model-queue.js",
  // workspace-groups-r1：工作区自定义分组纯逻辑（渲染层只调用）。
  "web/workspace-groups.js",
  // dual-client-align-r2（w1/w2/an2）+ user-todo-20261220-r2 n5-web：新增 DOM-free 纯模型叶子。
  "web/model-actions.js",
  "web/model-composer-panel.js",
  "web/model-live.js",
  "web/model-settings.js",
  "web/model-plugins.js",
  "web/model-menu.js",
  "web/model-search.js",
  "web/model-status-view.js",
  "web/model-firstrun.js",
  "web/model-drafts.js",
  "web/model-speech.js",
  "web/model-filelinks.js",
  "web/message-icons.js",
  // B-37：摘录图片分享卡片纯模型/统一排版规范（渲染层 share-card.js 只调用）。
  "web/model-share-card.js",
];
const readModelLayer = () => MODEL_LAYER_FILES.map(read).join("\n");
const css = read("web/style.css");
const html = read("web/index.html");
const anchoredPopupSrc = read("web/anchored-popup.js");
/**
 * HTML 区域切片：`open` 到其后第一个 `close` 之间的内层标记。
 * 「某入口在不在某块里」一律在切片上判，不用跨全文的贪婪 `[\s\S]*`（那只要两个标记在文件里
 * 先后出现过就绿，位置搬回去也不红）。
 */
const regionOf = (text, open, close) => {
  const from = text.indexOf(open);
  const to = from >= 0 ? text.indexOf(close, from) : -1;
  return from >= 0 && to > from ? text.slice(from, to) : "";
};
/** 抽屉里的全局区（WG）：dispatch-r12 §1.2d 起包含工具栏行 `#workspace-sort-row`（[新建会话][排序][刷新]）+ 新建表单；
 *  dispatch-r13 U6 把活跃会话数气泡 `#live-slot` 从搜索行搬到这里（工具栏行右端，原「设置」位置）。 */
const globalSettingsHtml = regionOf(html, '<div id="global-settings"', '<div id="session-list"');
/** 搜索行（dispatch-r13 U6：`#btn-settings` 搬到搜索框右侧，原活跃数气泡位置；搜索框 flex:1、设置键不换行）。 */
const drawerHeadHtml = regionOf(html, '<div class="drawer-head">', '<div id="global-settings"');
/** 工具栏行（[新建会话▸][排序][刷新][活跃数气泡]；dispatch-r13 U6 后气泡在右端）。 */
const sortRowHtml = regionOf(html, '<div id="workspace-sort-row"', '<form id="new-session"');
/**
 * 拆模块后「应用源码」= 入口 + 域模块的拼接：断言对象从单文件变成承载实现的那组文件，
 * 语句与行为判据不变（decouple-r3 §2.3 只搬文件，不改行为）。顺序保证跨文件 slice 区间有效。
 */
const WEB_MODULES = [
  "state.js",
  "net.js",
  "actions.js",
  "app.js",
  "composer.js",
  "sessions.js",
  // decouple-r5：抽屉渲染（分组/排序/行与组头/breadcrumb）从 sessions.js 搬到 drawer.js，
  // 断言对象仍是「承载该实现的那组文件」，语句与判据不变。
  "drawer.js",
  "drawer-order.js",
  "timeline.js",
  "messages.js",
  // user-todo-20261220-r2 P2-4（2026-12-21）：messages.js 799/800 余量耗尽，每轮操作行拆到 turn-actions.js；
  // 实际插在 messages.js 之后（不是末尾，语义相邻），WT_BASE/N5_UI_SRC 已同时拼接两文件，切片项已逐条复核。
  "turn-actions.js",
  "panels.js",
  "dialogs.js",
  // subagent-visibility-r1：子代理只读会话页（面板行点开的哪一层）。追加在末尾：
  // 前面所有声明都按 indexOf 切片，插在中间会把别人的区间带走。
  "subagent.js",
  // jump-reach-r2：timeline.js 加完跳转按钮显隐后 826 行撞 800 上限，副作用+合帧拆到 jump-row.js。
  // 仍然追加在末尾（同上：插中间会带走别人的 indexOf 区间）。
  "jump-row.js",
  // dispatch-r10 W1：一轮的过程（思考 + 工具卡）收成一个可折叠组（一轮一行），组元素工厂与
  // 块摆位从 messages.js 拆到叶子模块 process-group.js（messages.js 净增必须 ≈0）。
  "process-group.js",
  // web-attachments-r1：用户消息尾注 `[附件] <path>` → 附件卡片 + 预览面板，实现全在新的叶子
  // 模块 attachments.js（messages.js 只在 patchUserItem 里换成剥过尾注的正文）。追加在末尾：
  // 前面所有声明都按 indexOf 切片，插在中间会带走别人的区间。
  "attachments.js",
  // mobile-ux-r1 F2：I-5「收起本轮」侧边 pill 的显隐/折叠动作拆成叶子模块 run-fold.js。
  "run-fold.js",
  // protocol-ui-unify-r1 W-F：messages.js / composer.js 撞 800 行红线，纯文本小件与扩展 UI 作答框
  // 各拆成叶子模块；追加在末尾，前面的 indexOf 切片区间不变。
  "message-parts.js",
  "ui-request.js",
  // dispatch-r12 §1.2e：行内编辑（点 ✎ / 回滚 → 原地编辑框 → 发送才 /tree + prompt）追加在末尾。
  "inline-edit.js",
  // user-todo-20261220 lane a（N1）：web-modules S2 就地把超 800 行模块拆出的叶子模块。
  // 追加在末尾：前面所有声明都按 indexOf 切片，插在中间会把别人的区间带走。
  "msg-menu.js",
  "session-prefs.js",
  "drawer-search.js",
  // web-scroll-top-jitter-r1：timeline.js 顶格 800 行 ⇒ 分页/锚点迁到 history-paging.js，增量 prepend 在
  // scroll-prepend.js，进度轨共享状态在 progress-view.js，索引重建在 session-index.js。
  // 追加在末尾：前面所有声明都按 indexOf 切片，插在中间会把别人的区间带走。
  "history-paging.js",
  "scroll-prepend.js",
  "progress-view.js",
  "session-index.js",
];
const app = WEB_MODULES.map((name) => read(`web/${name}`)).join("\n");
/** 中文键表（suite-decouple-ui-i18n-r1 I18NW1）：源码里的文案全在键表里，断言同时核「键被引用」与「zh 值逐字」。
 *  i18n 迁移后源码不再写中文 ⇒ 旧断言改成 `t("key")` + `ZH[key]` 双核，语义（同一条文案）不变。 */
const { ZH_CN: ZH } = await import(pathToFileURL(path.join(WEB, "i18n.zh-CN.js")).href);
const { EN: EN_TABLE } = await import(pathToFileURL(path.join(WEB, "i18n.en.js")).href);
/** SSE 连接层（游标/去重/判死/退避）在 web/stream.js；这里同时核对 app.js 的接线。 */
const stream = read("web/stream.js");
const { resolveStaticPath, webRoot } = await import("../src/static.mjs");
/** 静态 root 可能是 web/ 也可能走 web/dist：断言与当前 root 对齐，不写死目录名。 */
const servedFromRoot = (name) => {
  const resolved = resolveStaticPath(`/${name}`);
  try {
    return resolved === fs.realpathSync(path.join(webRoot(), name));
  } catch {
    return false;
  }
};

let failures = 0;
const listenerUsesIsPinned = () => {
  const l = app.slice(app.indexOf('$("messages").addEventListener("scroll"'), app.indexOf('$("btn-jump").addEventListener'));
  return l.includes("isPinned(box)") && l.includes("jumpDirectionAfter(") && l.includes("scheduleJumpRow()");
};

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
check("历史 toolResult 并回卡片", /role === "toolResult"/.test(readModelLayer()));
check("不再有旧的单 pre 工具正文函数", !app.includes("function toolBodyText("));

// ---------- 5) 新建会话入口 ----------
check("顶栏有新建会话按钮", /id="btn-new"[^>]*/.test(html) && /id="btn-new"[^>]*data-i18n-attr="aria-label:drawer\.newSession;title:drawer\.newSession"/.test(html) && ZH["drawer.newSession"] === "新建会话");
check("顶栏按钮在 topbar 内", /<header class="topbar">[\s\S]*id="btn-new"[\s\S]*<\/header>/.test(html));
// 活跃/连接状态点 🟢 移到左侧、本会话标题旁（原在右侧控制区）；语义/class/点击接线不变。
{
  const topbarHtml = html.slice(html.indexOf('<header class="topbar">'), html.indexOf("</header>"));
  const titleBlock = topbarHtml.slice(topbarHtml.indexOf('<div class="title-block">'), topbarHtml.indexOf('<div id="session-actions"'));
  const dotAt = titleBlock.indexOf('id="conn-dot"');
  const titleAt = titleBlock.indexOf('id="session-title"');
  const actions = topbarHtml.slice(topbarHtml.indexOf('<div id="session-actions"'), topbarHtml.indexOf('id="btn-new"'));
  const dotBeforeTitle = dotAt >= 0 && titleAt > dotAt && titleBlock.includes('class="title-row"');
  check(
    "顶栏状态点 #conn-dot 在左侧标题行内、本会话标题左边（不在右侧控制区）",
    dotBeforeTitle && !actions.includes('id="conn-dot"') &&
      read("web/net.js").includes('const dot = $("conn-dot")') &&
      read("web/panels.js").includes('$("conn-dot").addEventListener("click", toggleConnDetail)'),
    `dot=${dotBeforeTitle} actionsHasDot=${actions.includes('id="conn-dot"')}`,
  );
}
check(
  "新建会话是顶部全局区工具栏里的单按钮（D1=A：无下拉箭头/aria-expanded/aria-controls；aria=drawer.newSession）",
  globalSettingsHtml.includes('id="btn-new-session-toggle"') &&
    /id="btn-new-session-toggle"[^>]*class="new-session-btn"[^>]*data-i18n-attr="aria-label:drawer\.newSession;title:drawer\.newSession"/.test(html) &&
    !/id="btn-new-session-toggle"[^>]*aria-expanded/.test(html) &&
    !/id="btn-new-session-toggle"[^>]*aria-controls/.test(html) &&
    globalSettingsHtml.includes("new-session-plus") &&
    !/id="btn-new-session-toggle"[^>]*>[\s\S]*?data-i18n="drawer\.newSession"/.test(html) &&
    !globalSettingsHtml.includes('class="caret"') &&
    !globalSettingsHtml.includes("drawer.newSessionWorkspace") &&
    !regionOf(html, '<div class="drawer-foot">', "</aside>").includes('id="btn-new-session-toggle"'),
);
check("新建表单默认收起", /<form id="new-session"[^>]*hidden/.test(html));
check("表单收起时 display:none", /\.new-session\[hidden\]\s*\{[^}]*display:\s*none/.test(css));
check("分组标题有 + 按钮样式", /\.group-title\s+\.group-new\s*\{/.test(css));
check("分组 + 直达建会话（不再弹选工作区表单）", /newSessionIn\(add\.dataset\.cwd\)/.test(app) && !/openNewSession\(group\.cwd\)/.test(app));
check(
  "顶栏 + 用当前会话 cwd（直达；无会话时优先本标签页草稿键 cwd，最后才回落 localStorage 偏好）",
  /const newSessionCwd = \(\) => state\.session\?\.cwd \|\| draftCwdOfKey\(state\.draftKey\) \|\| store\(STORE_KEYS\.cwd\) \|\| null;/.test(app) &&
    /btn-new"\)\.addEventListener\("click", \(\) => newSessionIn\(newSessionCwd\(\)\)\)/.test(app),
);

// ---------- 6) 静态路由放行新模块 ----------
for (const name of ["markdown.js", "model.js", "app.js"]) {
  check(`静态路由放行 /${name}`, servedFromRoot(name), String(resolveStaticPath(`/${name}`)));
}
check("未知路径仍 404（白名单没放宽）", resolveStaticPath("/evil.js") === null);
check("HTML 引用 /app.js 与 /style.css", html.includes('src="/app.js"') && html.includes('href="/style.css"'));

// ---------- 7) 桌面侧栏折叠 = 56px 图标栏（W1-c，对齐 DSH SIDEBAR_COLLAPSED） ----------
check("折叠宽度常量 SIDEBAR_RAIL = 56", /const SIDEBAR_RAIL = 56;/.test(app));
check("CSS 变量 --sidebar-rail: 56px", /--sidebar-rail:\s*56px/.test(css));
check(
  "折叠态把 --sidebar 换成图标栏宽度",
  /body\.sidebar-collapsed\s*\{[^}]*--sidebar:\s*var\(--sidebar-rail\)/.test(css),
);
check(
  "折叠态真正 display:none 掉抽屉内容（不是靠宽度裁切）",
  /body\.sidebar-collapsed \.drawer-head,[\s\S]{0,200}display:\s*none/.test(css),
);
check("折叠态显示图标栏", /body\.sidebar-collapsed \.rail\s*\{[^}]*display:\s*flex/.test(css));
check(
  "主区按 --sidebar 重排（折叠不再写死 left:0）",
  /\.app\s*\{[^}]*left:\s*var\(--sidebar\)/.test(css) && !/body\.sidebar-collapsed \.app\s*\{/.test(css),
);
for (const [id, key] of [
  ["btn-rail-new", "drawer.newSession"],
  ["btn-rail-more", "drawer.more"],
]) {
  const k = key.replace(".", "\\.");
  check(`图标栏 ${id} 的 aria-label+title 走键表 ${key}`, new RegExp(`id="${id}"[^>]*data-i18n-attr="aria-label:${k};title:${k}"`).test(html) && Boolean(ZH[key]));
}
// 用户 2026-12-10：「搜索会话应该被展开会话列表包含」⇒ 图标栏不再有独立搜索入口
check("图标栏没有独立搜索入口（展开列表里搜）", !html.includes("btn-rail-search") && !app.includes("btn-rail-search"));
check("图标栏有 logo 位", /class="rail-logo"[^>]*>π</.test(html));
// 用户 2026-12-10：「π 的符号应该在顶部，现在 π 上面有一个空占位」⇒ logo 是图标栏第一个元素
check(
  "π 是图标栏第一个元素（没有顶部空占位）",
  (() => {
    const rail = html.slice(html.indexOf('class="rail"'));
    const first = rail.slice(0, rail.indexOf("</div>"));
    return first.indexOf('class="rail-logo"') < first.indexOf("<button");
  })(),
);
// mobile-r14 #8：搜索框与 rail 按钮都说清「工作区也会被搜到」（实际行为：/v1/sessions?q 同时匹配 cwd）
check("搜索框提示走键表 drawer.searchPlaceholder（搜索工作区/会话…）", html.includes('data-i18n-attr="placeholder:drawer.searchPlaceholder"') && ZH["drawer.searchPlaceholder"] === "搜索工作区/会话…");
check(
  "旧提示（只提会话）清零",
  !html.includes('placeholder="搜索会话…"') && !html.includes('aria-label="搜索会话"') && !html.includes('title="搜索会话"'),
);
check("折叠/展开后钉住滚动锚点", app.includes("captureScrollAnchor()") && app.includes("restoreScrollAnchor(anchor)"));
check("顶栏 ☰ 切折叠（不是只开抽屉）", /\$\("btn-drawer"\)\.addEventListener\("click", toggleSidebar\)/.test(app));
// 用户 2026-12-10：「整条会话侧栏没法收起」⇒ 抽屉顶部要有一个显式收起键（与 ☰ 同一动作）
check(
  "抽屉头不再有重复的收起键",
  !html.includes("btn-drawer-collapse") && !app.includes("btn-drawer-collapse"),
);
// 用户 2026-12-10：加会话/工作区刷新（网页没有列表轮询，TUI 新会话要手动拉一次）
check(
  "抽屉头有刷新按钮（aria-label+title 走 drawer.refresh）",
  /id="btn-refresh"[^>]*data-i18n-attr="aria-label:drawer\.refresh;title:drawer\.refresh"/.test(html) && ZH["drawer.refresh"] === "刷新会话列表",
);
check("刷新按钮接线到 refreshSessionList", /\$\("btn-refresh"\)\.addEventListener\("click", \(\) => refreshSessionList\(\)\)/.test(app));
check(
  "刷新=全量同步：重读本地索引/复位分组 tab + 现会话统计刻度 + 成功/失败提示键",
  app.includes("resyncDrawerLocalState();") && app.includes("loadMarks(state.sessionId)") && app.includes("refreshStats()") &&
    app.includes('t("sessions.refreshed")') && ZH["sessions.refreshed"] === "已同步会话与工作区" &&
    EN_TABLE["sessions.refreshed"] === "Sessions and workspaces synced" && ZH["sessions.refreshFailed"] === "同步失败：{message}",
);
check(
  "刷新保留搜索词与列表滚动，并有加载态",
  /async function refreshSessionList\(\)/.test(app) &&
    app.includes("const scrollTop = list ? list.scrollTop : 0") &&
    app.includes("list.scrollTop = scrollTop") &&
    app.includes("state.search = searchValue") &&
    /\.workspace-sort-row \.drawer-refresh\.spinning\s*\{/.test(css) &&
    /prefers-reduced-motion: reduce\)[\s\S]{0,200}drawer-refresh\.spinning[\s\S]{0,80}animation:\s*none/.test(css),
);
// 用户 2026-12-14（web-fix-r2 项 4）：刷新键从抽屉头搬进「工作区排序」那一行（腾宽搜索框 + 侧栏削窄）。
check(
  "刷新按钮有样式（不是裸文本按钮），且已搬进工作区排序行",
  /\.workspace-sort-row \.drawer-refresh\s*\{/.test(css) &&
    /\.drawer-refresh:hover/.test(css) &&
    !/\.drawer-head \.drawer-refresh\s*\{/.test(css) &&
    (() => {
      const from = html.indexOf('<div id="workspace-sort-row"');
      const to = html.indexOf('id="session-list"', from);
      const region = from >= 0 && to > from ? html.slice(from, to) : "";
      const headFrom = html.indexOf('<div class="drawer-head"');
      const headTo = html.indexOf('<div id="global-settings"', headFrom);
      const head = headFrom >= 0 && headTo > headFrom ? html.slice(headFrom, headTo) : "";
      return region.includes('id="btn-refresh"') && !head.includes('id="btn-refresh"');
    })(),
);
check("折叠态落 localStorage", /sidebarCollapsed: "pihub\.sidebarCollapsed"/.test(app) && app.includes("store(STORE_KEYS.sidebarCollapsed"));
check("刷新时回放折叠态", /state\.sidebarCollapsed = store\(STORE_KEYS\.sidebarCollapsed\) === "1"/.test(app));
check("body 上挂 sidebar-collapsed", app.includes('document.body.classList.toggle("sidebar-collapsed"'));
check(
  "Ctrl/⌘+B 也能切（键位判据在模型层 model-hotkeys.js#hotkeyAction，dialogs.js 只按返回值分派）",
  read("web/model-hotkeys.js").includes('if (key === "b") return HOTKEY_ACTIONS.TOGGLE_DRAWER;') && app.includes("const action = hotkeyAction(event);"),
);
// 同一动作全屏只许一个入口：侧栏开关只剩一个 ☰（fixed 在同一位置），折叠态 ＋/⋯ 让位图标栏
check("侧栏开关只剩一个 ☰（‹/› 已删）", (html.match(/id="btn-drawer"/g) ?? []).length === 1 && !html.includes('id="btn-drawer-close"') && !html.includes('id="btn-rail-expand"'));
check("☰ fixed（宽屏在内容区顶栏行，left 跟 --sidebar 走）", /\.drawer-toggle\s*\{[^}]*position:\s*fixed/.test(css) && /\.drawer-toggle\s*\{[^}]*z-index:\s*42/.test(css) && /\.drawer-toggle\s*\{[^}]*left:\s*calc\(var\(--sidebar\) \+ 10px\)/.test(css));
// 2026-12-10 lane V 的 Firefox 实测：`#app` 是 .screen（position:fixed）⇒ 自成层叠上下文，
// 里面的 fixed 子元素 z-index:42 压不过兄弟 #drawer(40)，窄屏抽屉一开就把 ☰ 盖住。
check("☰ 挂在 #app 外面（fixed 层叠才压得过抽屉）", html.indexOf('id="btn-drawer"') < html.indexOf('id="app"'));
check("登录页不显示孤立的 ☰", /#login:not\(\[hidden\]\) ~ #btn-drawer\s*\{[^}]*display:\s*none/.test(css));
// fixed 子节点会被祖先的 transform/filter/contain 改成「相对祖先」定位 ⇒ 这正是 ☰ 漂移的失效模式
check("☰ 的定位链上没有 transform/filter/contain（fixed 才锚视口）", !/\.app\s*\{[^}]*transform:/.test(css) && !/\.app\s*\{[^}]*filter:/.test(css) && !/\.app\s*\{[^}]*contain:/.test(css));
check("跨断点 resize 会重算 ☰ 的 aria（不是只调 applyTopbarChrome）", /window\.addEventListener\("resize", applySidebarCollapsed\)/.test(app));
// 用户 2026-12-10：「搜索那一栏左边有一个空的方块状占位，导致搜索栏没有占满横排空间」
// ⇒ 宽屏抽屉头不再给 ☰ 让 48px；窄屏与 ☰ 同一行才保留 48px（且只一处）
check(
  "宽屏抽屉头不留 48px 让位（搜索吃满）",
  (() => {
    const base = css.match(/(^|\n)\.drawer-head\s*\{[^}]*\}/);
    const narrow = css.match(/@media \(max-width: 899px\)\s*\{[\s\S]{0,400}\.drawer-head\s*\{[^}]*padding-left:\s*48px/);
    return Boolean(base && !/48px/.test(base[0]) && narrow);
  })(),
);
check("π 与图标栏顶部对齐（没有 52px 占位）", /\.rail\s*\{[^}]*padding:\s*10px 0/.test(css) && !/\.rail\s*\{[^}]*padding:\s*52px/.test(css));
check("窄屏 --sidebar 有 0px 默认（☰ left 生效）", /--sidebar:\s*0px/.test(css));
check("宽屏顶栏给内容区的 ☰ 让 56px", /@media \(min-width: 900px\)[\s\S]{0,4000}\.topbar\s*\{[^}]*padding-left:\s*56px/.test(css));
check("桌面折叠态 ＋/⋯ hidden（不是 CSS 遮盖）", /for \(const id of \["btn-new", "btn-menu"\]\)/.test(app) && /el\.hidden = railOnly/.test(app));

// ---------- 8) 打开历史会话就显示会话模型（R5 缺陷 2） ----------
check("模型选择用 id 部分匹配", /matchModelValue/ .test(app) && /export function matchModelValue/.test(readModelLayer()));
check("匹配不上时画「不在列表」项，不留占位", app.includes("（不在列表）") && app.includes('option[data-current="1"]'));
check("打开会话用 /state 补模型（非 live 没有 ready 帧）", /applySession\(info\.state\)/.test(app));

// ---------- 9) 气泡上下文菜单（W1-a） ----------
check(
  "不再有常显操作行（JS 不建、CSS 无规则）",
  !app.includes('className = "msg-actions"') && !/\.msg-actions\s*\{/.test(css),
);
check("右键 contextmenu 在指针坐标打开菜单", app.includes('box.addEventListener("contextmenu"') && app.includes("openCtxMenu(item, event.clientX, event.clientY"));
check("长按 400ms 触发（X1 与安卓同值）", /const LONG_PRESS_MS = 400;/.test(app) && anchoredPopupSrc.includes("ROW_MENU_LONG_PRESS_MS") && anchoredPopupSrc.includes("const thresholdMs = Number(options.thresholdMs) > 0 ? Number(options.thresholdMs) : ROW_MENU_LONG_PRESS_MS;") && app.includes('bindLongPress(box, ".msg"'));
check("长按期间移动超阈值即取消", anchoredPopupSrc.includes("LONG_PRESS_MOVE_PX = 10") && anchoredPopupSrc.includes("> movePx) cancel()"));
check(
  "菜单 position:fixed 且按视口 clamp",
  /\.ctx-menu\s*\{[^}]*position:\s*fixed/.test(css) &&
    anchoredPopupSrc.includes('el.style.position = "fixed"') &&
    anchoredPopupSrc.includes("vp.width - width - 4") &&
    anchoredPopupSrc.includes("vp.height - height - 4"),
);
check("菜单销毁路径：外部 pointerdown", anchoredPopupSrc.includes('document.addEventListener("pointerdown", closeOnOutsidePointer, true)') && app.includes("closeAnchoredPopup(ctxMenu.el)"));
check("菜单销毁路径：blur", anchoredPopupSrc.includes('window.addEventListener("blur", closeOnWindowChange)') && !app.includes('window.addEventListener("blur", closeCtxMenu)'));
check("菜单销毁路径：Escape", anchoredPopupSrc.includes('event?.key === "Escape"') && !read("web/msg-menu.js").includes('document.addEventListener("keydown"'));
check("菜单销毁路径：滚动", anchoredPopupSrc.includes('window.addEventListener("scroll", closeOnWindowChange, true)') && !app.includes('box.addEventListener("scroll", closeCtxMenu)'));
check(
  "菜单项文案对齐安卓 = 复制全文 / 分叉会话 / 用量统计（键表 dialogs.*）",
  app.includes('act: "copy", label: t("dialogs.copyAll")') &&
    app.includes('act: "fork", label: t("dialogs.fork")') &&
    app.includes('act: "usage", label: t("dialogs.usageStats")') &&
    ZH["dialogs.copyAll"] === "复制全文" && ZH["dialogs.fork"] === "分叉会话" && ZH["dialogs.usageStats"] === "用量统计",
);
check("菜单不是顶层页面/模态（无 fullscreen/modal 类）", !/class="[^"]*modal/.test(app));

// ---------- 10) 用量去重 + 省固定空间（W1-b / crossalign W4） ----------
check("消息 meta 不再带 N tokens", !/metaParts\.push\(`\$\{formatTokens/.test(app) && !app.includes("tokens`);"));
// R4 新口径：一行到底 —— `模型（仅变化时） · 耗时 · 缓存命中 · 上下文 216.2k/1M · 速率 · 费用`，
// meta 行不含 stopReason（终止/错误另走 `.msg-termination`，R5）。
check(
  "meta 行只由 turnModelLabel + turnUsageText 拼成（无 stopReason / 无旧 metaParts）",
  !app.includes("metaParts")
    && !/metaLine\s*=\s*\[[^\]]*stopReason/.test(app)
    && !/refs\.meta\.textContent\s*=[^;]*stopReason/.test(app)
    && app.includes("turnModelLabel(item.model, previousTurnModel(item))")
    && app.includes("turnUsageText(item.usage"),
);
check("meta 行按「模型（空则不出现） · 用量」拼（filter(Boolean).join；薄壳作用域补「模型 <name>」+「耗时」前缀）", /const metaLine = \[[^\]]+\][\s\S]{0,220}filter\(Boolean\)\.join\(" · "\)/.test(app) && app.includes("refs.meta.textContent = metaLine") && app.includes("turnModelLabel(item.model, previousTurnModel(item))") && app.includes('t("modelFormat.rowModel")') && app.includes("durationPrefix: shellMeta"));
// R5（user-todo-20261222）：消息意外终止/错误收尾条（textContent 纯文本、空正文也显示、i18n 片段齐全）。
check(
  "R5 终止条：buildItemEl 建 .msg-termination 且 patchItem 用 textContent 渲染（禁 innerHTML）",
  app.includes('className: "msg-termination"') && /term\.textContent = notice \? notice\.text : ""/.test(app) && !app.includes("term.innerHTML"),
);
check(
  "R5 终止条：finalizeMessage 保存 stopReason/errorMessage（settled 不清除）",
  /export function finalizeMessage\(item, ev\)[\s\S]{0,300}item\.stopReason = ev\.stopReason \?\? null;[\s\S]{0,120}item\.errorMessage = ev\.errorMessage \?\? null;/.test(app) && /case "settled":[\s\S]{0,400}item\.streaming = false;[\s\S]{0,120}messages\.patchItem\(item\)/.test(app) && !/case "settled":[\s\S]{0,500}errorMessage = null/.test(app),
);
check(
  "R5 终止条：CSS .msg-termination + 空壳守卫覆盖（空正文错误不被 display:none）",
  /\.msg-termination\s*\{/.test(css) && /\.msg-termination\.is-error\s*\{/.test(css) && /:has\(> \.msg-termination:not\(\[hidden\]\)\)/.test(css),
);
check(
  "R5 终止条：i18n 片段 termination.* 键在 zh/en 两表齐全",
  ["termination.aborted", "termination.abortedNoMessage", "termination.error", "termination.errorNoMessage", "termination.length", "termination.lengthDetail"].every((k) => typeof ZH[k] === "string" && typeof EN_TABLE[k] === "string"),
);
check(
  "R5 终止条：model-blocks 纯函数 terminationNotice（aborted/error/length/正常 null）",
  /export function terminationNotice\(item\)[\s\S]{0,1600}stop === "aborted"[\s\S]{0,600}stop === "error" \|\| detail/.test(readModelLayer()) && read("web/messages.js").includes("terminationNotice(item)"),
);
check("删掉旧的「用量」常显按钮", !app.includes('[["copy", "复制"], ["fork", "分叉"], ["usage", "用量"]]') && !app.includes('["usage", "用量"]'));
// W4：常驻用量条删除 → 改成「每轮末尾 .turn-usage」+ 顶栏 ⋯ 「用量统计」弹层
check("常驻 #usage-bar 已删除（HTML + 三个子节点）", !html.includes('id="usage-bar"') && !html.includes('id="usage-full"') && !html.includes('id="usage-narrow"'));
check("常驻用量条 CSS 已删除", !/\.usage-bar\s*\{/.test(css) && !/#usage-narrow\s*\{/.test(css));
check("app.js 不再有 renderUsage()", !app.includes("function renderUsage(") && !/\brenderUsage\(\)/.test(app));
check("每条 assistant 的每轮行已内联进 .msg-meta（没有单独的 .turn-usage 子节点）", !app.includes('className = "turn-usage"') && app.includes('refs.meta.classList.toggle("turn-usage", Boolean(metaLine))') && /\.meta\.turn-usage\s*\{[^}]*tabular-nums/.test(css));
check("上一轮模型取「前面最近一条带模型的渲染项」，首轮用会话默认模型", /function previousTurnModel\(item\)[\s\S]{0,600}state\.session\?\.model/.test(app));
check("本轮用量走 model.js 的 turnUsageText（真实字段名）", app.includes("turnUsageText(item.usage") && !app.includes("u.inputTokens") && !app.includes("u.outputTokens"));
check("用量统计入口在直达条（act-usage）+ 弹层", /id="act-usage"/.test(html) && html.includes('id="usage-stats"') && html.includes('id="usage-stats-grid"'));
check("弹层字段来自 statsUsageRows(state.stats)", app.includes("statsUsageRows(state.stats)"));

// ---------- 11) 工具卡只留 pi 原生字段（W1-e，不做 bash/read/diff 专用卡） ----------
check("没有工具专用卡分支", !/tool-card-(bash|read|diff|search|web)/.test(app + css));
check("没有按 tool.name 分派渲染", !/tool\.name === ["'](bash|read|diff)["']/.test(app));
check("工具卡只有 参数 / 输出 两段（键表 messageParts.*）", app.includes('title: t("messageParts.params")') && app.includes('title: tool.isError ? t("messageParts.errorOutput") : t("messageParts.output")') && ZH["messageParts.params"] === "参数" && ZH["messageParts.output"] === "输出");
check("工具卡字段来自 pi（toolName + 参数 + 输出 + 错误态）", app.includes("toolInputText(tool)") && app.includes("tool.isError"));

// ---------- 12) 菜单从被点的按钮旁长出（R8-F1） ----------
check("统一锚定定位器 openMenuAt(anchor)", /function openMenuAt\(menu, anchor\)/.test(app));
check(
  "定位走 model.js 的 menuPlacement（fixed + clamp + 上翻可单测）",
  anchoredPopupSrc.includes('from "./model.js"') && anchoredPopupSrc.includes("menuPlacement(rect, size, vp)") && /export function menuPlacement/.test(readModelLayer()),
);
check("定位前先量尺寸再摆位", anchoredPopupSrc.includes('el.style.left = "-9999px"') && anchoredPopupSrc.includes("const size = el.getBoundingClientRect?.()"));
check("终端 CSS 是 position:fixed（不再 absolute+top:48px）", /\.menu\s*\{[^}]*position:\s*fixed/.test(css) && !/\.menu\s*\{[^}]*top:\s*calc\(48px/.test(css));
const menuZ = Number((css.match(/\.menu\s*\{[^}]*z-index:\s*(\d+)/) ?? [])[1]);
const drawerZ = Number((/\.drawer\s*\{[^}]*z-index:\s*(\d+)/.exec(css) ?? [])[1]);
check("菜单层级高于抽屉（rail ⋯ 的菜单要盖在侧栏上）", menuZ > drawerZ, `menu=${menuZ} drawer=${drawerZ}`);
check("rail ⋯ 走统一入口", app.includes('toggleMenuAt($("btn-rail-more"))'));
check("顶栏 ⋯ 走统一入口", app.includes('toggleMenuAt($("btn-menu"))'));
check("不再有直接切 #menu.hidden 的入口", !/\$\("menu"\)\.hidden = !/.test(app));
check("销毁路径：外部 pointerdown", app.includes("openMenuAt(menu, anchor)") && anchoredPopupSrc.includes('document.addEventListener("pointerdown", closeOnOutsidePointer, true)') && anchoredPopupSrc.includes("el.contains?.(target)"));
check("销毁路径：失焦", anchoredPopupSrc.includes('window.addEventListener("blur", closeOnWindowChange)'));
check("销毁路径：任何滚动（捕获阶段）", anchoredPopupSrc.includes('window.addEventListener("scroll", closeOnWindowChange, true)'));
check("销毁路径：Escape", anchoredPopupSrc.includes('event?.key === "Escape"') && /if \(closeAnchoredMenu\(\)\) return;/.test(app));
check("折叠/展开侧栏时菜单跟着关", /function applySidebarCollapsed\(\) \{\n(?:\s*\/\/[^\n]*\n)?\s*closeAnchoredMenu\(\);/.test(app));

// ---------- 13) 侧栏开关收敛成一个 ☰（v0.21：用户要求删掉 ‹ / ›） ----------
check("☰ 一个按钮同时承担开/收（aria-expanded 按形态算）", /id="btn-drawer"[^>]*aria-controls="drawer"[^>]*aria-expanded="true"/.test(html) && /const expanded = isWideScreen\(\) \? !state\.sidebarCollapsed : !\$\("drawer"\)\.hidden/.test(app) && /\$\("btn-drawer"\)\?\.setAttribute\("aria-expanded", String\(expanded\)\)/.test(app));
check("旧的三处入口 DOM 清零", !html.includes("btn-drawer-close") && !html.includes("btn-rail-expand"));
check("☰ 的点击仍是 toggleSidebar（宽屏折叠 / 窄屏抽屉）", /\$\("btn-drawer"\)\.addEventListener\("click", toggleSidebar\)/.test(app));
check("窄屏开/收抽屉也同步 ☰ 的 aria-expanded（宽屏不覆盖折叠态）", /function showDrawer\(\)[\s\S]{0,300}if \(!isWideScreen\(\)\)[^\n]*aria-expanded", "true"/.test(app) && /function closeDrawer\(\)[\s\S]{0,300}if \(!isWideScreen\(\)\)[^\n]*aria-expanded", "false"/.test(app));
check(
  "新建会话主按钮无 caret/下拉样式，带主色按钮样式（D1=A）",
  !/\.new-session-toggle/.test(css) && !/\.new-session-btn \.caret/.test(css) &&
    /\.new-session-btn\s*\{[^}]*min-height:\s*32px/.test(css),
);
check(
  "抽屉主按钮与顶栏 ＋ / rail ＋ 同语义（点击走 newSessionIn(newSessionCwd())）",
  /\$\("btn-new-session-toggle"\)\.addEventListener\("click", \(\) => newSessionIn\(newSessionCwd\(\)\)\)/.test(app),
);
check("表单 hidden 只由 JS 切（无 aria-expanded 同步）", /form\.hidden = !open;/.test(app) && !/toggle\.setAttribute\("aria-expanded", open \? "true" : "false"\)/.test(app));
check("窄屏同一套 DOM（抽屉无第二份副本）", (html.match(/id="btn-new-session-toggle"/g) ?? []).length === 1);

// ---------- 14) 工作区分组可折叠（R8-F3） ----------
check("组头本体是 button.group-toggle", app.includes('toggle.className = "group-toggle"') && app.includes('toggle.type = "button"'));
check("组头带 aria-expanded + aria-controls", app.includes('toggle.setAttribute("aria-controls", rowsId)') && app.includes('toggle.setAttribute("aria-expanded", collapsed ? "false" : "true")'));
check("会话行包在可隐藏的 .session-group 里", app.includes('rows.className = "session-group"') && /rows\.hidden = collapsed/.test(app));
check("折叠后整块不占高度", /\.session-group\[hidden\]\s*\{[^}]*display:\s*none/.test(css));
check("chevron 随 aria-expanded 旋转", /\.group-title \.group-toggle\[aria-expanded="true"\]::before\s*\{[^}]*transform:\s*rotate\(90deg\)/.test(css));
check("折叠态显示「N 个会话」", app.includes("groupCollapsedText(groupTotal)") && /\.group-title \.group-toggle\[aria-expanded="false"\] \.count\s*\{[^}]*display:\s*inline/.test(css));
check("状态按 cwd 存 localStorage", /collapsedGroups: "pihub\.collapsedGroups"/.test(app) && app.includes("store(STORE_KEYS.collapsedGroups, JSON.stringify(state.collapsedGroups))"));
check("刷新后回放折叠态", app.includes("state.collapsedGroups = parseCollapsedGroups(store(STORE_KEYS.collapsedGroups))"));
check("折叠用 model.js 的纯函数（可单测）", app.includes("toggleCollapsedGroup(state.collapsedGroups, group.cwd)"));

// ---------- 15) 非 live 会话不停在「模型…」（R8-F4） ----------
check("模型回填走 pickSessionModel（快照 → 历史）", app.includes("pickSessionModel(session?.model, state.items)") && app.includes("pickSessionModel(state.session?.model, state.items)"));
check(
  "没有模型时占位显示「默认」",
  app.includes('setModelPlaceholder($("model-select"), t("composer.modelDefault"))') && app.includes(`select.querySelector('option[value=""]')`) && ZH["composer.modelDefault"] === "默认",
);
check("opening 会话立刻改占位（不等 /state）", /setModelPlaceholder\(\$\("model-select"\), t\("composer\.modelDefault"\)\);/.test(app));
check("首帧未开会话仍保留「模型…」占位", /id="model-select"><option value=""[^>]*data-i18n="composer\.modelPlaceholder"/.test(html) && ZH["composer.modelPlaceholder"] === "模型…");

// ---------- 16) 跨端一致性：用量口径 / 强度文案 / 组头路径 / 字段名（P1-4/5/7/13） ----------
const model = readModelLayer();
check("速率一位小数（locale-format.formatDecimal 1 位 + 键表 usageRate）", model.includes('t("modelFormat.usageRate", { rate: formatDecimal(rate, 1) })') && !model.includes("Math.round(rate)"));
check("命中率一位小数且字段名 = 缓存命中（键表 modelFormat.usageCacheHit）", model.includes('t("modelFormat.usageCacheHit", { hit: formatPercent(hit, 1) })') && ZH["modelFormat.usageCacheHit"] === "缓存命中 {hit}");
check("M 两位（对齐安卓 1.00M；locale-format.formatDecimal 2 位）", /formatDecimal\(v \/ 1_000_000, 2\)\}M/.test(model));
check("成本 3 位（对齐安卓 $3.087；locale-format.formatCost）", model.includes("formatCost(cost, 3)"));
check("强度 option label 走本地化映射", app.includes("option.textContent = thinkingLevelLabel(level)"));
check("强度 option 的 value 仍是原始 level", app.includes("option.value = level;"));
check("强度映射表在 model-format.js 且键表值是 关/极简/低/中/高/极高/最大",
  /off: "modelFormat\.thinkingOff"/.test(model) && /max: "modelFormat\.thinkingMax"/.test(model)
    && ["modelFormat.thinkingOff", "modelFormat.thinkingMinimal", "modelFormat.thinkingLow", "modelFormat.thinkingMedium", "modelFormat.thinkingHigh", "modelFormat.thinkingXHigh", "modelFormat.thinkingMax"]
      .map((k) => ZH[k]).join("/") === "关/极简/低/中/高/极高/最大");
check("组头走 workspaceHeader（名称 + ~ 路径）", app.includes("workspaceHeader(group.cwd, home)") && /export function workspaceHeader/.test(model));
check("组头路径副行有独立元素 .cwd-path", app.includes('path.className = "cwd-path"'));
check("组头去掉了 text-transform:uppercase", !/\.group-title\s*\{[^}]*text-transform:\s*uppercase/.test(css));
check("组头不再整条绝对路径大写（cwd 只放名称）", app.includes("cwd.textContent = groupName"));
check("思考块统一叫「思考过程」（键表 messages.thinkingProcess）", app.includes('summaryLabel.textContent = t("messages.thinkingProcess")') && ZH["messages.thinkingProcess"] === "思考过程");

// ---------- 17) 错误从 3.2s toast 升级成常驻横幅（P1-9） ----------
check("HTML 有常驻错误横幅 + 关闭按钮", html.includes('id="error-banner"') && html.includes('id="error-banner-close"'));
// P4（r5）：旧口径要求横幅在 `#app` 里（顶栏之后、消息区之前）；但 `#app.screen` 是 `position: fixed`
// 层叠上下文，放里面时 z-index 只在 #app 内部比较，根上下文里抽屉会整棵盖住它（与 #update-banner 同根因）。
// 新口径：挂在 `<body>` 直下（`.app` 之外），仍排在消息区之后 ⇒ 同样不挡输入框。
const appSection = html.slice(html.indexOf('<section id="app"'), html.indexOf("<!-- 会话抽屉"));
check("常驻错误横幅在 .app 之外（body 直下，脱离 fixed 层叠上下文）", appSection.indexOf('id="error-banner"') < 0 && html.includes('id="error-banner"'));
check("横幅仍排在消息区之后（不挡输入框/发送键）", html.indexOf('id="error-banner"') > html.indexOf('id="messages"'));
check("showError 只无条件显示（不挂 3.2s 定时器）", /function showError\(message\) \{\n(?:  lastConnError = [^\n]+\n)?  \$\("error-banner-text"\)\.textContent = message;\n  \$\("error-banner"\)\.hidden = false;\n\}/.test(app) && !/showError[\s\S]{0,200}setTimeout/.test(app));
check("保留手动关闭", app.includes('$("error-banner-close").addEventListener("click", hideError)') && /function hideError\(\)/.test(app));
for (const [fn, key, zhMsg] of [
  ["exportSession", "actions.exportFailed", "导出失败：{message}"],
  ["forkSession", "actions.forkFailed", "分叉失败：{message}"],
]) {
  const body = app.slice(app.indexOf(`export async function ${fn}`), app.indexOf(`export async function ${fn}`) + 2200);
  check(`${fn} 的 catch 走 showError（键表 ${key}）`, body.includes(`showError(t("${key}", { message: err.message }))`) && ZH[key] === zhMsg, zhMsg);
}
check("rename catch 走 showError（键表 actions.renameFailed）", app.includes('showError(t("actions.renameFailed", { message: err.message }))') && ZH["actions.renameFailed"] === "重命名失败：{message}");
check("compact catch 走 showError（键表 actions.compactFailed）", app.includes('showError(t("actions.compactFailed", { message: err.message }))') && ZH["actions.compactFailed"] === "压缩失败：{message}");
check("横幅有 CSS 且 hidden 时 display:none", /\.error-banner\s*\{[^}]*position:\s*fixed/.test(css) && /\.error-banner\[hidden\]\s*\{[^}]*display:\s*none/.test(css));

// ---------- 18) 工作区组头 ⋮ 复用 openMenuAt（P1-11） ----------
check("HTML 有组头菜单两项（折叠/展开 + 删除工作区）", html.includes('id="group-menu"') && html.includes('id="btn-group-toggle"') && html.includes('id="btn-group-delete"') && !html.includes('id="btn-group-all"'));
check("组头菜单挂在 .app 外（否则被 drawer 的 40 层级盖住）", html.indexOf('id="group-menu"') > html.indexOf('id="scrim"'));
check("组头菜单项 = 折叠该组 / 删除工作区（红字）", app.includes('t("dialogs.collapseGroup")') && /id="btn-group-delete"[^>]*class="danger"[^>]*data-i18n="groupMenu\.deleteWorkspace"/.test(html) && ZH["dialogs.collapseGroup"] === "折叠该组" && ZH["groupMenu.deleteWorkspace"] === "删除工作区" && !/查看全部会话（/.test(app));
check("组头 ⋮ 复用 openMenuAt(anchor)（不新写定位器）", /function toggleGroupMenu\(anchor\)[\s\S]{0,900}openMenuAt\(menu, anchor\)/.test(app));
check("锚定菜单（顶栏/组头/会话行/活跃清单/子代理）共用销毁路径", app.includes('for (const menu of [$("menu"), $("group-menu"), $("session-menu"), $("live-menu"), $("agent-panel")])'));
check("组头 ⋮ 按钮有样式", /\.group-title\s+\.group-more\s*\{/.test(css));

// ---------- 19) web-login 并入 web（2026-12-06）；0.22 起它不再是命令 ----------
{
  const cli = read("bin/pi-hub.mjs");
  const help = read("src/help-text.mjs");
  // 只比文案数据，跳过模块头注释（那里按「旧名已并入」的历史说明还会提到 web-login）
  const helpText = help
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
  check("网页登录页提示改成 pi-hub web", html.includes("<code>pi-hub web</code>") && !html.includes("pi-hub web-login"));
  check("app.js 注释不再提 web-login", !app.includes("pi-hub web-login"));
  check("web-login 不再是对外命令（bin 无别名映射 / 无 legacyWebLogin）", !cli.includes("legacyWebLogin") && !/["']web-login["']/.test(cli));
  check("帮助文案不再列 web-login（命令区与单条帮助都没有它）", !/web-login/.test(helpText));
  check("web-login 不再单列实现（无独立命令分支）", !/command === "web-login"/.test(cli));
}

// ---------- 20) 草稿按会话隔离（F7）/ 贴底才跟随（F8）/ 执行中也能发（F9） ----------
// 纯逻辑部分（isPinned / draftKeyOf）的行为面由 test/web-compose.mjs 直接跑；
// 这里只钉「app.js 真的调了那个纯函数、真的在这些时机做了该做的事」。
{
  const compose = read("web/compose.js");
  const sendBody = app.slice(app.indexOf("async function send()"), app.indexOf("async function stop()"));
  const openBody = app.slice(app.indexOf("async function openSession("), app.indexOf("async function loadThinking("));
  // 事件路径含工具卡 upsert（块级渲染后工具事件走 upsertToolBlock），两段一起查贴底守卫
  const eventBody =
    app.slice(app.indexOf("function handleEvent("), app.indexOf("function setStreamingUi(")) +
    app.slice(app.indexOf("function upsertToolBlock("), app.indexOf("function createToolCard("));
  const appendBody = app.slice(app.indexOf("function appendItemEl("), app.indexOf("function patchItem("));

  // ---- F8：贴底判定抽成纯函数 ----
  check(
    "贴底阈值/判定在 compose.js（可 node 单测）",
    /export const PIN_BOTTOM_THRESHOLD = 32;/.test(compose) && /export function isPinned\(metrics\)/.test(compose),
  );
  check("app.js 从 compose.js 引入 isPinned/draftKeyOf", /import \{[^}]*isPinned[^}]*\} from "\.\/compose\.js"/.test(app) && /import \{[^}]*draftKeyOf[^}]*\} from "\.\/compose\.js"/.test(app));
  check("阈值只有一处（app.js 不再留 60/32 的裸算式）", !/clientHeight < 60/.test(app) && !/clientHeight < 32/.test(app) && !/clientHeight < PIN_BOTTOM_THRESHOLD/.test(app));
  check(
    "滚动监听用 isPinned 判贴底并按滚动方向重算跳转双键（X18）",
    listenerUsesIsPinned(),
  );
  check("静态路由放行 /compose.js", servedFromRoot("compose.js"));

  // 事件路径（流式 delta / 工具卡 / 定稿消息）里不许出现裸 `scrollToBottom()`：
  // 一律走 relocateFor(reason) 闸门，reason 只能在 user / block / turnEnd / growth 四个值里
  // （growth = 留在原地，不重定位）PLAN §3 W4
  const eventScrolls = eventBody.match(/^\s*.*scrollToBottom\(\)[^\n]*$/gm) ?? [];
  const eventReasons = [...eventBody.matchAll(/relocateFor\(([^)\n]*)/g)]
    .flatMap((m) => [...m[1].matchAll(/"(\w+)"/g)].map((q) => q[1]));
  check(
    "流式/工具/定稿事件全部走 relocateFor 闸门（无一无条件跟随）",
    eventScrolls.length === 0 && eventReasons.includes("turnEnd") && eventReasons.includes("block")
      && eventReasons.every((r) => ["user", "block", "turnEnd", "growth"].includes(r)),
    `rawScroll=${eventScrolls.map((l) => l.trim()).join(" | ") || "none"} reasons=${eventReasons.join(",")}`,
  );
  check("新消息追加只在贴底时跟随（relocateFor block）", /relocateFor\("block", \{ grewByBlock: true \}\)/.test(appendBody));
  check(
    "整屏重画默认强制贴底，prepend 走 keepScroll",
    /function renderMessages\(\{ keepScroll = false \} = \{\}\)/.test(app) && /if \(!keepScroll\) scrollToBottom\(\);/.test(app),
  );
  check(
    "用户发送 = 唯一无条件贴底的时机（pinned=true + 滚底）",
    /state\.pinned = true;\n\s+scrollToBottom\(\);/.test(sendBody),
  );

  // ---- F7：草稿按会话/窗口隔离 ----
  check(
    "草稿键抽成 compose.draftKeyOf + 带 pihub.draft. 前缀",
    /export function draftKeyOf\(sessionId, cwd\)/.test(compose) &&
      /export const DRAFT_STORAGE_PREFIX = "pihub\.draft\."/.test(compose) &&
      app.includes("draftStorageKey("),
  );
  check(
    "开/切会话时换草稿副本（旧键先落盘：文字 + 附件；默认键为会话 id，工作区新建会话可传 n:<cwd>）",
    /async function openSession\(id, draftKey = draftKeyOf\(id, null\)\)/.test(openBody) &&
      /switchDraft\(draftKey\);/.test(openBody) &&
      /if \(previous && previous !== nextKey\) \{\n    saveDraft\(previous, text\);\n    saveAttachments\(previous\);/.test(app),
  );
  check(
    "空窗口先打的字跟着 cwd 搬进 n:<cwd>（不丢、也不串到会话）",
    /const moved = !next && text && previous === draftKeyOf\(null, ""\) && nextKey\.startsWith\("n:"\)/.test(app),
  );
  check(
    "新会话窗口（含空 cwd）领取自己的草稿",
    /switchDraft\(draftKeyOf\(null, \$\("new-cwd"\)\.value\.trim\(\)\)\);/.test(app),
  );
  check("首屏载入上次工作区的草稿", /switchDraft\(draftKeyOf\(null, store\(STORE_KEYS\.cwd\) \?\? ""\)\);/.test(app));
  check("边打边存", /saveDraft\(state\.draftKey, \$\("prompt"\)\.value\);/.test(app));
  check(
    "发送成功后清草稿（写字时的键 + 当前键都清）",
    sendBody.includes('saveDraft(sentDraftKey, "")') && sendBody.includes('saveDraft(state.draftKey, "")'),
  );
  check("发送失败把文字写回草稿", /saveDraft\(state\.draftKey, text\);/.test(sendBody));
  check(
    "localStorage 不可写（隐私模式）时静默降级",
    /function saveDraft[\s\S]{0,120}store\(draftStorageKey\(key\), text\)/.test(app) &&
      /function unstore\(key\) \{\n  try \{\n    localStorage\.removeItem\(key\);\n  \} catch \{/.test(app),
  );
  check("分叉回填的文本也进草稿（不丢）", /saveDraft\(state\.draftKey, data\.text\);/.test(app));
  check("草稿纯逻辑有独立单测", fs.existsSync(path.join(ROOT, "test/web-compose.mjs")));

  // ---- ui-r19 R1：附件（图片 + 文件）与草稿同键隔离 ----
  check(
    "附件表按草稿键隔离（纯函数在 compose.js，与安卓 attachmentsByKey 同口径）",
    /export function attachmentsFor\(map, key\)/.test(compose) && /export function withAttachments\(map, key, entry\)/.test(compose) && /export function dropAttachmentsKey\(map, key\)/.test(compose),
  );
  check(
    "切键时先存旧键的附件、再还原新键（不串、不丢）",
    /saveAttachments\(previous\);/.test(app) && /if \(previous !== nextKey\) \{?\s*\n?\s*restoreAttachments\(nextKey\);/.test(app) || /restoreAttachments\(nextKey\);/.test(app),
  );
  check(
    "每次重画附件先回写表（空视图 = 删键）",
    /function renderAttachments\(\) \{\n  \/\/ .*\n  saveAttachments\(\);/.test(app),
  );
  check(
    "发送成功后清「写字时那个键 + 当前键」的附件（失败路径还回去）",
    sendBody.includes("dropAttachmentsKey(state.attachmentsByKey, sentDraftKey)") &&
      sendBody.includes("dropAttachmentsKey(state.attachmentsByKey, state.draftKey)") &&
      /state\.images = images;\n\s+state\.docs = docs;\n\s+renderAttachments\(\);/.test(sendBody),
  );
  check(
    "删会话连带删它的附件与草稿（不留垃圾）",
    /dropDraftAttachments\(id\)/.test(app) && /unstore\(draftStorageKey\(id\)\)/.test(app),
  );
  check("附件真浏览器回归门存在", fs.existsSync(path.join(ROOT, "test/web-drafts.mjs")));

  // ---- F9：执行中发送键仍在 ----
  check(
    "发送键不再 hidden=busy（执行中始终可见）",
    !/\$\("btn-send"\)\.hidden = busy/.test(app) && app.includes('$("btn-send").hidden = false;'),
  );
  check("执行中额外显示停止键（两键并存）", /\$\("btn-stop"\)\.hidden = !busy;/.test(app));
  check(
    "执行中发送不清流、不重置 streaming 状态",
    !/state\.stream\?\.close\(\)|state\.stream\.close\(\)/.test(sendBody) &&
      !/setStreamingUi\(false\)/.test(sendBody) &&
      !/state\.streaming = false/.test(sendBody),
  );
  check(
    "执行中发送仍走 /prompt + 排队 toast",
    (/\/v1\/sessions\/\$\{id\}\/prompt/.test(sendBody) || sendBody.includes('endpointPath("session-prompt", { id })')) &&
      sendBody.includes('data?.disposition === "queued"'),
  );
  check("发送后焦点回输入框（F7 焦点回底部）", /input\.focus\(\);/.test(sendBody) && /state\.pinned = true;\n\s+scrollToBottom\(\);\n\s+input\.focus\(\);/.test(sendBody));
  check(
    "HTML：发送键不带 hidden，停止键默认 hidden",
    /id="btn-send"[^>]*data-i18n="composer\.send"/.test(html) && !/id="btn-send"[^>]*hidden/.test(html) && /id="btn-stop"[^>]*data-i18n="composer\.stop"[^>]*hidden/.test(html) && ZH["composer.send"] === "发送" && ZH["composer.stop"] === "停止",
  );
}

// ---------- 20) F8/F9 行为修复（W-VERIFY 实测发现的两个坑） ----------
{
  const sendBody = app.slice(app.indexOf("async function send"), app.indexOf("async function stop"));
  check("执行中发送显式声明 streamingBehavior=followUp", /if \(state\.streaming\) body\.streamingBehavior = "followUp";/.test(sendBody) || sendBody.includes('streamingBehavior = "followUp"'));
  // 滚动监听不能因为内容变长（scrollTop 没变小）就失跟
  const listener = app.slice(app.indexOf('$("messages").addEventListener("scroll"'), app.indexOf('$("btn-jump").addEventListener'));
  check(
    "滚动监听走跟随闸纯函数 followGateTransition（只有主动下滚且贴底才开闸，见 web-model 矩阵）",
    /followGateTransition\(\{\s*top,\s*prev,\s*atBottom:\s*isPinned\(box\),\s*pinned:\s*state\.pinned\s*\}\)/.test(listener),
  );
  check(
    "滚动监听不再用 32px 容差直接开闸（旧 if (isPinned(box)) state.pinned = true）",
    !/if \(isPinned\(box\)\) state\.pinned = true;/.test(listener) && !/state\.pinned = pinned;/.test(listener),
  );
  check("scrollToBottom 同步 lastScrollTop", /state\.lastScrollTop = box\.scrollTop;/.test(app));
}

// ---------- 21) 会话列表分页（lane A/C：total/truncated + before 游标） ----------
{
  const loadBody = app.slice(app.indexOf("async function loadSessions"), app.indexOf("function renderDrawer"));
  check("抽屉底部有「加载更早」按钮", /id="btn-load-older"/.test(html) && /隐藏|hidden/.test(html));
  check("按钮默认 hidden 且有样式", /class="load-older"/.test(html) && /\.load-older\[hidden\]\s*\{[^}]*display:\s*none/.test(css));
  check(
    "app 从 model.js 引入分页纯函数",
    /hasOlderSessions/.test(app) && /lastSessionCursor/.test(app) && /mergeSessionPages/.test(app) && /olderSessionsQuery/.test(app),
  );
  check(
    "loadSessions 支持 older/cwd 参数并用 before 游标（组内分页带 cwd）",
    /async function loadSessions\(\{ older = false, cwd = "" \} = \{\}\)/.test(app) &&
      loadBody.includes("olderSessionsQuery(lastSessionCursor(state.sessions)") &&
      loadBody.includes("olderSessionsQuery(cursor, 200, { hideEmpty: true, cwd: cwdKey })"),
  );
  // 空会话隐藏（用户诉求）：抽屉列表与工作区组头数字同一开关，首屏/翻页都带 hide_empty=1
  check(
    "抽屉请求带 hide_empty=1（首屏 + 翻页 + 工作区汇总同一口径）",
    /olderSessionsQuery\(null, FIRST_PAGE_LIMIT, \{ hideEmpty: true \}\)/.test(loadBody) &&
      /olderSessionsQuery\(lastSessionCursor\(state.sessions\), 200, \{ hideEmpty: true \}\)/.test(loadBody) &&
      (loadBody.includes('/v1/workspaces?limit=2000&hide_empty=1')
        || loadBody.includes('`${endpointPath("workspaces")}?limit=2000&hide_empty=1`')),
  );
  check("新会话第一条消息落地后重拉列表（否则空会话行永远不出现）", /if \(state\.sessionRowMissing\) \{/.test(app) && app.includes("state.sessionRowMissing = !state.sessions.some((row) => row.id === id)"));
  // R2：首屏 40 行（慢网小响应），翻页仍默认 200；首屏不再有裸 limit=200 字面量
  check("首屏用 FIRST_PAGE_LIMIT（无裸 /v1/sessions?limit=200）", loadBody.includes("olderSessionsQuery(null, FIRST_PAGE_LIMIT") && !loadBody.includes('"/v1/sessions?limit=200"'));
  check("FIRST_PAGE_LIMIT 从 model.js 引入", /\bFIRST_PAGE_LIMIT,/.test(app));
  check("loadSessions 消费服务端 total/truncated", loadBody.includes("data?.total") && loadBody.includes("data?.truncated"));
  check("更早页按 id 合并去重", loadBody.includes("mergeSessionPages(state.sessions, incoming)"));
  check(
    "抽屉渲染用 total/truncated 判断是否还有更早（D4 读 sessionTruncated）",
    /hasOlderSessions\(state\.sessionTotal, state\.sessions\.length, state\.sessionTruncated\)/.test(app),
  );
  check(
    "一级按钮走 loadMoreWorkspaces；组内按钮走 loadSessions({ older: true, cwd })",
    app.includes('$("btn-load-older").addEventListener') &&
      app.includes("loadMoreWorkspaces()") &&
      app.includes("loadSessions({ older: true, cwd })"),
  );
  check("翻页有防连点状态（全局 sessionsLoadingOlder + 组内 groupPages.loading）", /sessionsLoadingOlder/.test(app) && /groupPages/.test(app));
}

// ---------- 22) 跨端硬条款 X2（心跳判死/lease）与 X3（80ms 渲染节流） ----------
{
  // X2：75s 无帧判死 / 15s 探活 / 断线 30s 续租，与安卓同值。
  // 连接层已抽到 web/stream.js（decouple-r2 lane K）：常量与判死/退避看 stream.js，
  // 「app.js 接线没丢」另立一条，避免抽取时静默丢掉视图态。
  check(
    "X2 心跳判死 75s / 探活 15s / 续租 30s 常量",
    // decouple-r3：静默阈值改为从生成契约派生（CONNECTION.silenceMs），探活/续租仍是本地常量
    /export const FRAME_SILENCE_MS = (75_000|CONNECTION\.silenceMs);/.test(stream) &&
      /export const FRAME_CHECK_MS = 15_000;/.test(stream) &&
      /export const LEASE_INTERVAL_MS = 30_000;/.test(read("web/state.js")),
  );
  check("X2 每帧刷新 lastFrameAt（含 heartbeat data 帧）", /lastFrameAt = Date\.now\(\);/.test(stream));
  check(
    "X2 静默超时主动关流并走统一重连",
    /Date\.now\(\) - lastFrameAt > FRAME_SILENCE_MS/.test(stream) &&
      /Math\.min\(RECONNECT_BASE_MS \* 2 \*\* \(fails - 1\), RECONNECT_MAX_MS\)/.test(stream),
  );
  check(
    "X2 断线期间 /lease 续租、live:false 停打",
    app.includes("startLease(id)") &&
      (app.includes("/v1/sessions/${id}/lease") || app.includes('endpointPath("session-lease", { id })')) &&
      app.includes("res.live === false"),
  );
  check("X2 重连成功停续租", app.includes('phase === "open"') && /stopLease\(\);/.test(app.slice(app.indexOf('phase === "open"'), app.indexOf('phase === "down"'))));
  check(
    "X2 连接层搬走后 app.js 仍在接 onState/onEvent（全局帧经 dispatchStreamFrame 去重后进 handleEvent）",
    app.includes('import { createStream } from "./stream.js"') &&
      /createStream\(\{/.test(app) &&
      /onState: \(phase\) =>/.test(app) &&
      /onEvent: \(payload\) => dispatchStreamFrame\(payload\)/.test(app),
  );
  // X3：80ms 节流 + 终止事件立即 flush（与安卓 deltaFlushMs=80 同值）
  check("X3 增量节流常量 80ms", /const DELTA_FLUSH_MS = 80;/.test(app));
  check("X3 text_delta/thinking_delta 走节流", /case "text_delta":[\s\S]{0,120}schedulePatch\(/.test(app) && /case "thinking_delta":[\s\S]{0,120}schedulePatch\(/.test(app));
  check("X3 终止事件立即 flush（text_end/assistant_message）", /case "text_end":[\s\S]{0,120}flushPatch\(/.test(app) && /case "assistant_message":[\s\S]{0,200}flushPatch\(/.test(app));
  check("X3 schedulePatch 同 item 80ms 内只排一次", /if \(!item \|\| item\.flushTimer\) return;/.test(app) && /\}, DELTA_FLUSH_MS\);/.test(app));
  check("X3 切会话清掉旧节流定时器", /for \(const it of state\.items\) if \(it\.flushTimer\) clearTimeout/.test(app));
}

// ---------- 23) 会话删除（H2：与安卓对齐） ----------
{
  check("菜单有删除会话入口", /id="btn-delete-session"[^>]*data-i18n="menu\.deleteSession"/.test(html) && ZH["menu.deleteSession"] === "删除会话");
  check(
    "删除走 DELETE ?delete=1",
    (app.includes("/v1/sessions/${encodeURIComponent(id)}?delete=1") || app.includes('`${endpointPath("session-delete", { id })}?delete=1`')) &&
      app.includes('"DELETE"'),
  );
  check("删除前二次确认（confirmDialog，不用 window.confirm）", /confirmDialog\(\{\s*message: t\("actions\.deleteConfirm", \{ label \}\)/.test(app) && ZH["actions.deleteConfirm"].startsWith("删除会话「{label}」？"));
  check("409 session_locked 给出可操作提示", /err\.code === "session_locked"/.test(app));
  check("删除后清空当前会话态并回到列表", /state\.sessionId = null;/ .test(app.slice(app.indexOf("async function deleteSession"), app.indexOf("async function logout"))) && /await loadSessions\(\)\.catch/.test(app));
}

// ---------- 24) 历史分页 + 缓存 + 锚定（X5） ----------
{
  check("历史区有「加载更早」入口", /id="btn-load-history"/.test(html) && /id="history-more"/.test(html));
  check(
    "app 引入历史分页纯函数",
    ["mergeNewestPage", "mergeOlderPage", "historyPageQuery", "oldestEntryId", "historyCacheKey"].every((n) => app.includes(n)),
  );
  check("openSession 首屏按页拉取并合并缓存", app.includes("historyPageQuery(id, null, HISTORY_PAGE_SIZE)") && app.includes("mergeNewestPage(state.historyRaw, fresh)"));
  check("首屏先画本地缓存", /const cached = loadHistoryCache\(id\);/.test(app) && /if \(cached\.length\)/.test(app));
  check("缓存写入按会话键且限长", app.includes("historyCacheKey(id)") && app.includes("messages.slice(-HISTORY_CACHE_MAX)"));
  check("加载更早用 before 游标 + prepend 去重", /loadOlderHistory/.test(app) && app.includes("historyPageQuery(id, before, HISTORY_PAGE_SIZE)") && app.includes("mergeOlderPage(older, prevRaw)") && app.includes("merged.slice(0, Math.max(0, merged.length - prevRaw.length))") && app.includes("prependHistoryItems({ box: $(\"messages\"), older: added })"));
  check("prepend 前后锚定阅读位置", /const anchor = captureScrollAnchor\(\);/.test(app) && /restoreScrollAnchor\(anchor\)/.test(app));
  check("prepend 不贴底（keepScroll）", app.includes("renderHistoryPreservingLive({ keepScroll: true })") && /renderMessages\(\{ keepScroll \}\)/.test(app));
  check("prepend 保留流式 live 项", /state\.items\.filter\(\(it\) => it\.live\)/.test(app));
  check("stale_history_cursor 有明确降级", app.includes('err.code === "stale_history_cursor"'));
  check("有更早历史时才显示按钮（按 total）", app.includes("state.historyRaw.length < state.historyTotal") && app.includes("renderHistoryMore()"));
}

// ---------- 25) 设置面最小集（X4：字号 / 主题 / 缓存 / 地址） ----------
{
  check("设置入口在侧边栏搜索行右侧（WG 从 ⋯ 菜单搬来；dispatch-r13 U6 从全局区搬到搜索行）", /id="btn-settings"[^>]*data-i18n="drawer\.settingsBtn"/.test(drawerHeadHtml) && ZH["drawer.settingsBtn"] === "设置" && !regionOf(html, '<div id="menu"', "</div>").includes('id="btn-settings"'));
  check("设置弹层含四组入口", /id="settings"/.test(html) && /id="font-scale-chips"/.test(html) && /id="theme-chips"/.test(html) && /id="btn-clear-cache"/.test(html) && /id="settings-origin-form"/.test(html));
  check("字号/主题档位对齐安卓常量（文案走 settings.font*/theme* 键）", app.includes("FONT_SCALE_CHOICES") && app.includes("THEME_CHOICES") && model.includes('["xxlarge"]') && model.includes('["auto"]') && ZH["settings.fontXXLarge"] === "特大+" && ZH["settings.themeAuto"] === "跟随系统");
  check("主题/字号落 documentElement 并持久化", app.includes("document.documentElement.dataset.theme") && app.includes("document.documentElement.dataset.font") && app.includes("STORE_KEYS.theme") && app.includes("STORE_KEYS.fontScale"));
  check("清缓存按前缀清历史缓存", app.includes("clearHistoryCaches") && app.includes("HISTORY_CACHE_PREFIX"));
  check("地址切换用 normalizeOrigin 校验", app.includes("normalizeOrigin($(\"settings-origin-input\").value)") && app.includes("location.href = `${target}/`"));
}

// ---------- 25b) 更新内容 / 服务端运维（只读） ----------
{
  check("更新横幅有前 3 条 + 展开全部两处列表", /id="update-banner-notes"/.test(html) && /id="update-banner-all"/.test(html) && /id="update-banner-more"/.test(html));
  check("横幅文案与条目由 API 字段驱动（不在前端写死 changelog）", app.includes("updateBannerView(") && app.includes("fillNotes($(\"update-banner-notes\")") && !/0\.13\.0|更新了什么[：:]/.test(app));
  check("设置面板有「关于 / 服务端」组（本版更新列表）", /id="settings-notes"/.test(html) && /id="settings-server"/.test(html) && app.includes("renderServerInfo(") && app.includes("releaseView("));
  check("运维只读：网页不调 /v1/admin 写路由", !/\/v1\/admin\/(restart|update|settings)/.test(app) && app.includes("/v1/health"));
}

// ---------- 25c) 设置面板宽度 + 分组折叠/缩进（bug 2） ----------
{
  const settingsRegion = regionOf(html, '<section id="settings"', "</section>");
  check(
    "设置面板容器放宽到桌面自适应（720px 上限）且保留小屏 calc(100vw - 24px) 约束",
    /\.settings-card\s*\{[^}]*width:\s*min\(720px,\s*calc\(100vw - 24px\)\)/.test(css) &&
      /\.settings-card\s*\{[^}]*max-width:\s*100%/.test(css) &&
      !/\.settings-card\s*\{[^}]*460px/.test(css),
  );
  check(
    "设置分组统一用原生 <details class=\"settings-section\">（summary 指示器 + 展开旋转 + 分组体缩进/引导线）",
    /\.settings-section\s*\{[^}]*border:/.test(css) &&
      /\.settings-section > summary\s*\{[^}]*min-height:\s*40px/.test(css) &&
      /\.settings-section > summary::-webkit-details-marker\s*\{[^}]*display:\s*none/.test(css) &&
      /\.settings-section > summary::before\s*\{[^}]*content:\s*"▸"/.test(css) &&
      /\.settings-section\[open\] > summary::before\s*\{[^}]*transform:\s*rotate\(90deg\)/.test(css) &&
      /\.settings-section-body\s*\{[^}]*margin:\s*0 12px 0 26px/.test(css) &&
      /\.settings-section-body\s*\{[^}]*border-left:\s*2px solid var\(--line\)/.test(css),
  );
  const staticSections = [
    'data-i18n="settings.font"',
    'data-i18n="settings.theme"',
    'data-i18n="settings.language"',
    'data-i18n="settings.origin"',
    'data-i18n="settings.maxLive"',
    'data-i18n="settings.cache"',
    'data-i18n="settings.plugins"',
    'data-i18n="settings.update"',
    'data-i18n="settings.about"',
    'data-i18n="ops.entryLabel"',
    'data-i18n="piConfig.entryLabel"',
    'data-i18n="bootList.entryLabel"',
  ];
  check(
    "设置面静态分组全部改用 <details class=\"settings-section\"> + <summary> + .settings-section-body（不再混用 .settings-group）",
    settingsRegion.length > 0 &&
      !/class="settings-group"/.test(settingsRegion) &&
      staticSections.every((needle) => {
        const at = settingsRegion.indexOf(needle);
        if (at < 0) return false;
        const before = settingsRegion.slice(Math.max(0, at - 220), at);
        return /<details[^>]*class="settings-section"[^>]*>\s*<summary[^>]*$/.test(before);
      }),
  );
  check(
    "设置面嵌套分组：更新日志（#settings-notes）住在「关于」内的可折叠 details，标题 #settings-notes-title 仍是 summary",
    /<details id="settings-notes-details" class="settings-section"[^>]*>\s*<summary id="settings-notes-title"[^>]*><\/summary>\s*<div class="settings-section-body">\s*<ul id="settings-notes"/.test(settingsRegion),
  );
  check(
    "插件列表容器改为可折叠 details（#settings-plugins）+ 独立内容体 #settings-plugins-body",
    /<details id="settings-plugins" class="settings-section"[^>]*>\s*<summary[^>]*data-i18n="settings\.plugins"[^>]*><\/summary>\s*<div id="settings-plugins-body" class="settings-section-body"><\/div>/.test(settingsRegion) &&
      /\$\("settings-plugins-body"\)/.test(read("web/plugin-admin.js")) &&
      !/\$\("settings-plugins"\)/.test(read("web/plugin-admin.js")),
  );
  check(
    "动态设置项分组（panels.js#settingsGroup）复用同一 details/summary/settings-section-body 形态",
    /const section = document\.createElement\("details"\); section\.className = "settings-section"/.test(app) &&
      /const label = document\.createElement\("summary"\); label\.className = "settings-label"/.test(app) &&
      /wrap\.className = "settings-section-body"/.test(app),
  );
}

// ---------- 26) 朗读（TTS）与分享（对齐安卓） ----------
{
  check("assistant 菜单有朗读", app.includes('act: "speak"') && /t\("dialogs\.speakStop"\) : t\("dialogs\.speak"\)/.test(app) && ZH["dialogs.speakStop"] === "停止朗读" && ZH["dialogs.speak"] === "朗读");
  check("朗读用 SpeechSynthesis + 纯文本清洗", app.includes("new SpeechSynthesisUtterance") && app.includes("speechText(item.text)"));
  check("再点朗读 = 停止", app.includes("synth.cancel();") && /speakingItem === item/.test(app));
  check("分享走导出 + Web Share，降级下载", app.includes("async function shareSession") && app.includes("canShareFiles([file])") && app.includes("shareFile(file") && app.includes("downloadBlob(blob, name)"));
}

// ---------- 27) 跨端对齐 R1（crossalign-r1）：W1/W2/W3/W5/W6 静态锚点 ----------
// 行为面（分档参考表 / 归一化夹具 / 组序 tie / 每轮用量格式化）由 test/web-crossalign.mjs 跑纯函数；
// 这里只钉「app.js/CSS/HTML 真的接上了那条链路」，防后续改动悄悄删掉。
{
  const modelSrc = readModelLayer();
  // W1：抽屉截断 + 「显示全部」 + 内存展开态
  check("W1 引入 workspacePreviewLimit 并在每组算 limit", app.includes("workspacePreviewLimit(group.rows.length, active)"));
  check("W1 截断只在非搜索态生效", /!searching && group\.rows\.length > limit/.test(app));
  check("W1 尾部行文案固定「显示全部 N 个会话」（键锚点 drawer.showAll）", app.includes('t("drawer.showAll", { count: group.rows.length })'));
  check("W1 展开态是内存 Set（不落 localStorage）", /expandedGroups: new Set\(\)/.test(app) && !/STORE_KEYS\.expandedGroups/.test(app));
  check("W1 分档纯函数在 model.js（与安卓同表）", /export function workspacePreviewLimit\(total, active\)/.test(modelSrc));
  // W2：归一化 + 服务端计数 + 组序
  check("W2 组键用 normalizeWorkspacePath", /const path = normalizeWorkspacePath\(s\.cwd\)/.test(app));
  check(
    "W2 首屏 Promise.all 里拉 /v1/workspaces?limit=2000（失败降级）",
    /Promise\.all\(\[\s*api\(query\),\s*(\/\/[^\n]*\n\s*)?older \? null : api\((?:`\$\{endpointPath\("workspaces"\)\}\?limit=2000&hide_empty=1`|"\/v1\/workspaces\?limit=2000&hide_empty=1")\)\.catch\(\(\) => null\)/.test(app),
  );
  check("W2 组头数字来自服务端 sessions（不求和）", app.includes("group.sessions ?? group.rows.length") && !/\.sessions\s*\+\s*[a-zA-Z]*\.live/.test(app));
  check("W2 排序纯函数 sortWorkspaceGroups 在 model.js", /export function sortWorkspaceGroups\(groups, mode = DEFAULT_WORKSPACE_SORT, ctx = \{\}\)/.test(modelSrc));
  // ui-r18 T3（X7）：工作区排序三档 —— 纯函数抽离 + 抽屉入口 + 持久化。
  check(
    "X7 排序三档纯函数（模式表/循环/坏值回落/最近交互 LRU）在 model.js",
    /export const WORKSPACE_SORT_MODES = \[/.test(modelSrc) &&
      /export const DEFAULT_WORKSPACE_SORT = "interaction"/.test(modelSrc) &&
      /export function nextWorkspaceSortMode\(mode\)/.test(modelSrc) &&
      /export function workspaceSortModeOf\(raw\)/.test(modelSrc) &&
      /export function workspaceSortLabel\(mode\)/.test(modelSrc) &&
      /export function touchRecentWorkspace\(list, path, cap = 12\)/.test(modelSrc),
  );
  check(
    "X7 抽屉头有排序键且三档循环（aria-label/title/持久化键/show 当前档）",
    /id="btn-sort-workspaces"/.test(html) &&
      /data-i18n-attr="aria-label:workspaces\.sortLabelDefault;title:drawer\.sortTitleDefault"/.test(html) &&
      ZH["workspaces.sortLabelDefault"] === "排序：客户端交互" &&
      /\$\("btn-sort-workspaces"\)\.addEventListener\("click", \(\) => cycleWorkspaceSortMode\(\)\)/.test(app) &&
      /function cycleWorkspaceSortMode\(\)/.test(app) &&
      /store\(STORE_KEYS\.workspaceSort, next\)/.test(app) &&
      /workspaceSort: "pihub\.workspaceSort"/.test(app),
  );
  check(
    "X7 分组走三档上下文（activePath / recentWorkspaces / 上一版组序）",
    /groupSessions\(filtered, state\.workspaces, sortCtx\)/.test(app) &&
      /recentWorkspaces: state\.recentWorkspaces/.test(app) &&
      /previousOrder: state\.workspaceOrder/.test(app) &&
      /state\.workspaceOrder = visiblePaths/.test(app) &&
      /state\.recentWorkspaces = touchRecentWorkspace\(/.test(app),
  );
  check("X7 排序键样式（.workspace-sort-row .sort-btn：边框 + 圆角 + 悬停高亮）",
    /\.workspace-sort-row \.sort-btn\s*\{[^}]*border-radius:\s*8px/.test(css) && /\.workspace-sort-row \.sort-btn:hover/.test(css));
  // W3：会话行 ⋮ + 菜单顺序（dispatch-r3 WN2：行上不再挂监听，改成 data-id + #session-list 上的委托）
  check("W3 每个会话行右侧有 ⋮", /rowMore\.className = "session-more"/.test(app) && /rowMore\.dataset\.id = row\.id;/.test(app) && /toggleSessionMenu\(more, more\.dataset\.id\)/.test(app));
  check("W3 操作函数都能接受目标 id", /async function renameSession\(id = state\.sessionId\)/.test(app) && /async function compactSession\(id = state\.sessionId\)/.test(app) && /async function deleteSession\(target = state\.sessionId\)/.test(app) && /async function fetchExport\(id = state\.sessionId[^)]*\)/.test(app) && /async function shareSession\(id = state\.sessionId[^)]*\)/.test(app));
  check("W3 删非当前会话只刷新列表", /if \(id !== state\.sessionId\) \{[\s\S]{0,160}renderDrawer\(\);\s*\n\s*return;/.test(app));
  check("W3 删除二次确认带会话名", /confirmDialog\(\{\s*message: t\("actions\.deleteConfirm", \{ label \}\)/.test(app) && ZH["actions.deleteConfirm"].includes("「{label}」"));
  // W5：折叠才显示会话数（回归：禁改反）
  check("W5 默认 .count display:none", /\.group-title \.group-toggle \.count\s*\{[^}]*display:\s*none/.test(css));
  check("W5 [aria-expanded=\"false\"] 时 .count display:inline", /\.group-title \.group-toggle\[aria-expanded="false"\] \.count\s*\{[^}]*display:\s*inline/.test(css));
  // W6：折叠态 rail 按钮顶部连续（不再 last-child margin-top:auto）；2026-12-10 去重后只剩 ＋/⋯
  check("W6 .rail-btn:last-child 不再 margin-top:auto", !/\.rail-btn:last-child\s*\{[^}]*margin-top:\s*auto/.test(css));
  check("W6 折叠态 rail 按钮都在 DOM 里（＋/⋯/⚙ 全局设置；›/🔍 已删）", ["btn-rail-new", "btn-rail-more", "btn-rail-settings"].every((id) => html.includes(`id="${id}"`)) && !html.includes("btn-rail-expand") && !html.includes("btn-rail-search"));
}

// ---------- 28) 网页端「直达操作」与幕僚态（web-action-r1） ----------
// 用户的原始诉求：网页按钮藏得太深（分叉/回滚要开 ⋯ 或右键），且抽屉看不到进行中/未读。
{
  const modelSrc = readModelLayer();
  // 会话操作直达条：只剩**本会话级**的 2 个键 + 槽位徽标（WT 起分叉/回滚在每轮末尾，导出/分享在 ⋯）
  check("会话操作条只留本会话级的两个键（压缩 / 用量）", ["act-compact", "act-usage"].every((id) => html.includes(`id="${id}"`)));
  check("两个会话级键都接线到动作函数", ["act-compact", "act-usage"].every((id) => app.includes(`$("${id}").addEventListener`)));
  check("操作条默认 hidden、开会话后显示（B-10 sessionActionIds 项表驱动）", /<div id="session-actions" class="session-actions"[^>]*hidden/.test(html) && (/\$\("session-actions"\)\.hidden = false/.test(app) || /\$\("session-actions"\)\.hidden = sessionActionIds\(Boolean\(id\)\)\.length === 0/.test(app)));
  // 每轮末尾操作行
  check("每轮操作行落点用 model.js 的 turnTails（与安卓同口径）", app.includes("turnTails(state.items") && /export function turnTails\(/.test(modelSrc));
  const flushBody = app.slice(app.indexOf("function flushPatch"), app.indexOf("/**\n * 每轮回答末尾的直达按键"));
  check("操作行在终止事件后同步（flushPatch 内部调 syncTurnActions）", flushBody.includes("syncTurnActions();"));
  check("操作行按键含 复制/朗读/分叉/回滚/用量", ["copy", "speak", "fork", "rewind", "usage"].every((a) => new RegExp(`act: "${a}"`).test(app)));
  // 回滚/修改（dispatch-r12 §1.2e）：统一进入**行内编辑**，点 ✎/回滚 → 原地编辑框（不发请求）；
  // 点发送才同会话 /tree <entryId> 回滚并发送编辑后的文本（当前会话不变，旧分支保留）。
  const rewindSrc = read("web/rewind-pending.js");
  check(
    "回滚定位到该轮 user 消息（turnUserFor）并进入行内编辑（startInlineEdit）",
    /function turnUserFor\(item\)/.test(app) &&
      /async function rewindTo\(item\)[\s\S]{0,900}?startInlineEdit\(userItem\)/.test(app) &&
      /export function startInlineEdit\(item\)/.test(app),
  );
  check(
    "行内编辑点发送才同会话 rewindSessionAt（/tree <entryId>），随后同会话 prompt",
    /export async function submitInlineEdit\(\)/.test(app) &&
      /rewindSessionAt\(\{ id: edit\.sessionId \?\? state\.sessionId, entryId: plan\.entryId \}\)/.test(app) &&
      /endpointPath\("session-prompt", \{ id \}\)/.test(app),
  );
  check(
    "回滚/编辑在生成中先 abort→等 settled 再 /tree（R9 D1）——needsAbort/abortRunAndWait + 失败降级文案",
    /export let REWIND_BUSY_HINT = t\("inline\.busyHint"\)/.test(rewindSrc) &&
      ZH["inline.busyHint"] === "正在生成，先停止或等这一轮结束再回滚" &&
      /export function planInlineEdit\(/.test(rewindSrc) &&
      /export function planInlineSubmit\(/.test(rewindSrc) &&
      /streaming && !attachRewind\s*\n\s*\? \{ action: "start", entryId: anchor, item, needsAbort: true \}/.test(rewindSrc) &&
      /streaming && !attachRewind\s*\n\s*\? \{ action: "rewindThenSend", entryId: anchor, needsAbort: true \}/.test(rewindSrc) &&
      /attachRewind: state\.attachRewind === true/.test(read("web/inline-edit.js")) &&
      /export async function abortRunAndWait/.test(app) &&
      /abortRunAndWait\(\{ id: state\.sessionId \}\)/.test(app) &&
      /toast\(REWIND_BUSY_HINT\)/.test(app),
  );
  check("右键菜单也给了回滚入口", /act: "rewind"/.test(app));
  // 用户 2026-12-17 追加：会话行不再前置蓝转圈/状态槽位（不缩进）；仅工作区组头用蓝色转圈；纯函数可单测
  check("抽屉状态纯函数 sessionIndicator 在 model.js", /export function sessionIndicator\(/.test(modelSrc));
  check("会话行不再前置 .session-mark 槽位/转圈（drawer 只 append body + rowMore）", !/className = "session-mark"/.test(app) && !/applySessionMark/.test(app) && /item\.append\(body, rowMore\)/.test(app));
  check("CSS 不再有会话行前置状态槽位/转圈；未读加粗保留", !/\.session-mark\b/.test(css) && /\.session-item\.unread \.name\s*\{[^}]*font-weight:/.test(css));
  check("已读时间戳落 localStorage（pihub.readAt）", /readAt: "pihub.readAt"/.test(app) && /function markRead\(id\)/.test(app));
  // 服务端上限设置（settings.json）在设置面板里可改
  check("设置面板有存活上限输入 + 保存", html.includes('id="settings-maxlive-input"') && app.includes('$("settings-maxlive-form").addEventListener'));
  check(
    "保存走 POST /v1/settings",
    /api\((?:endpointPath\("settings-set"\)|"\/v1\/settings"), \{ method: "POST", body: \{ maxLive: value \} \}\)/.test(app),
  );
  check("槽位徽标显示 count/cap（B-14 liveSlotView）并可点开活跃会话清单", (/slot\.textContent = `\$\{count\}\/\$\{capLabel\}`/.test(app) || /const slotView = liveSlotView\(count, cap\)/.test(app) && /slot\.textContent = cap > 0 \? slotView\.text :/.test(app)) && /\$\("live-slot"\)\.addEventListener\("click", \(\) => toggleLiveMenu\(\$\("live-slot"\)\)\)/.test(app) && html.includes('id="live-menu"') && html.includes('id="live-menu-list"'));
  check(
    "活跃会话清单从 /v1/sessions?live=1 取数、行可点跳转",
    (app.includes('api("/v1/sessions?live=1")') || app.includes('api(`${endpointPath("sessions-list")}?live=1`)')) &&
      app.includes("openSession(row.id)"),
  );
  check("清单底部保留低频「调整存活上限」入口", /id="btn-live-settings"[^>]*data-i18n="settings\.liveMenuAdjust"/.test(html) && ZH["settings.liveMenuAdjust"] === "调整存活上限…" && /\$\("btn-live-settings"\)\.addEventListener/.test(app));
}

// ---------- 28b) 状态语义对齐安卓（双端对齐 A1） ----------
// 真源 = 安卓 `Ui.kt#statusBadge()`：进行中 = 蓝色（顶栏蓝点 / 会举行蓝色细环），未读 = 绿点且**只**给
// 「每工作区最新一条已完成未读」。样式断言一律先取 CSS **块**（选择器 → 下一个 `}`）再判：
// 全文 grep 会把同文件 `.dot { background: var(--ok) }` / `.group-live` 等其它块的色值算进这条规则。
const cssBlock = (text, selector) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const start = text.search(new RegExp(`(?:^|\\n)${escaped}\\s*\\{`));
  if (start < 0) return "";
  const open = text.indexOf("{", start);
  const close = text.indexOf("}", open);
  return open >= 0 && close > open ? text.slice(open + 1, close) : "";
};
/** 把某个选择器的块体换成 `body`（阴性控制专用：只改块内声明）。 */
const replaceCssBlock = (text, selector, body) => {
  const block = cssBlock(text, selector);
  if (!block) return text;
  const at = text.indexOf(block);
  return text.slice(0, at) + body + text.slice(at + block.length);
};
/** 色值断言共用：块内只允许 `--accent`，不得出现 `--warn` / `--ok`（第二套色语义）。 */
const accentOnly = (block) => /background:\s*var\(--accent\)/.test(block) && !/--warn|--ok/.test(block);
function statusSemanticChecks({ css: sheet, drawer: drawerSource, panels: panelsSource, modelLayer, app: appSource }, sink) {
  const dotBusy = cssBlock(sheet, ".dot.busy");
  const liveBusy = cssBlock(sheet, ".live-menu-item .live-dot.busy");
  sink("顶栏进行中 = 蓝点（.dot.busy 块内只允许 --accent）", accentOnly(dotBusy), dotBusy.trim());
  sink("活跃清单行点与顶栏同一份蓝（.live-dot.busy 也是 --accent）", accentOnly(liveBusy), liveBusy.trim());
  sink(
    "清单行点仍由 busy 类驱动（不另写一份色）",
    /dot\.className = "live-dot" \+ \(liveRowState\(row\) === t\("settings\.liveStateActive"\) \? " busy" : ""\)/.test(panelsSource),
  );
  sink(
    "会话行不再前置状态符号槽位/蓝转圈（仅工作区组头用蓝色转圈；标题不缩进）",
    !/\.session-mark\b/.test(sheet) && !/className = "session-mark"/.test(drawerSource) &&
      !/applySessionMark/.test(drawerSource) && /item\.append\(body, rowMore\)/.test(drawerSource),
  );
  sink("转圈关键帧存在（@keyframes mark-spin ⇒ rotate(360deg)，供工作区组头使用）", /@keyframes mark-spin\s*\{[\s\S]{0,120}rotate\(360deg\)/.test(sheet));
  sink(
    "抽屉未读只按「每工作区最新一条」（newestUnreadIdsByWorkspace，不用 marks.unread 上色）",
    /export function newestUnreadIdsByWorkspace\(/.test(modelLayer) &&
      /const unreadIds = newestUnreadIdsByWorkspace\(\[group\], \{/.test(drawerSource) &&
      /const unread = unreadIds\.has\(row\.id\)/.test(drawerSource) &&
      /\(unread \? " unread" : ""\)/.test(drawerSource) &&
      !/marks\.unread/.test(drawerSource),
  );
  // 安卓 `statusBadge()` 规则 1 的一比一对应（复核 P2-1）：`lastStatus == "running"` 不看 live/status 也算进行中。
  sink(
    "statusBadge 规则 1：lastStatus==running 也算进行中（安卓同口径）",
    /last === "running"/.test(modelLayer) && /lastStatus/.test(modelLayer),
    (/const streaming =[^;]*;/.exec(modelLayer) ?? [""])[0].trim(),
  );
  // 复核 P2-2：顶栏进行中的 busy 集合与安卓/`LIVE_RUNNING_STATES` 同表（含 `starting`）。
  sink(
    "顶栏 status 事件的 busy 集合含 starting（与安卓同表）",
    /const busy = [^;]*ev\.status === "starting"[^;]*;/.test(appSource),
    (/const busy = [^;]*;/.exec(appSource) ?? [""])[0].trim(),
  );
}
const STATUS_BASE = { css, drawer: read("web/drawer.js"), panels: read("web/panels.js"), modelLayer: readModelLayer(), app: read("web/app.js") };
statusSemanticChecks(STATUS_BASE, check);

// 阴性控制：只把对应块/语句改回旧形状 ⇒ 上面同一份断言必红（替换未命中源码也计 FAIL，不假绿）。
if (process.argv.includes("--selftest")) {
  const controls = [
    {
      field: "css",
      needle: "顶栏进行中 = 蓝点",
      note: ".dot.busy 改回 --warn",
      mutate: (text) => replaceCssBlock(text, ".dot.busy", "\n  background: var(--warn);\n"),
    },
    {
      field: "drawer",
      needle: "会话行不再前置状态符号槽位",
      note: "会话行复活 leading .session-mark",
      mutate: (text) =>
        text.replace("item.append(body, rowMore);", "const mark = document.createElement(\"span\"); mark.className = \"session-mark\"; item.append(mark, body, rowMore);"),
    },
    {
      field: "drawer",
      needle: "抽屉未读只按",
      note: "抽屉未读改回「所有未读」（marks.unread）",
      mutate: (text) => text.replace("const unread = unreadIds.has(row.id);", "const unread = marks.unread;"),
    },
    {
      field: "modelLayer",
      needle: "statusBadge 规则 1",
      note: "model-status 漏掉 lastStatus==running 规则",
      mutate: (text) => text.replaceAll('last === "running"', "false"),
    },
    {
      field: "app",
      needle: "busy 集合含 starting",
      note: "app.js status busy 集合删 starting",
      mutate: (text) => text.replace('ev.status === "starting" || ', ""),
    },
  ];
  for (const control of controls) {
    const mutated = control.mutate(STATUS_BASE[control.field]);
    const applied = mutated !== STATUS_BASE[control.field];
    const results = [];
    statusSemanticChecks({ ...STATUS_BASE, [control.field]: mutated }, (name, ok) => results.push({ name, ok }));
    const target = results.find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：A1 ${control.note}${applied ? "" : "（替换未命中源码）"}${red ? "" : "（断言仍绿）"}`,
    );
  }
}

// ---------- 29) 入口去重 + 活跃标识（web-dedup-r1） ----------
// 用户原始诉求：右上 N/M 只有数字看不到是谁；分组/顶栏 ＋ 还要再选一次工作区；折叠组看不出活跃；
// 页面上同一个动作散在多处。判据：同一动作全屏只留一个入口（低频才进 ⋯）。
{
  // ① 活跃会话清单
  check("徽标点开是清单（不是直接跳设置）", app.includes("async function toggleLiveMenu(anchor)") && app.includes("live-menu-item") && !app.includes('$("live-slot").addEventListener("click", openSettings)'));
  check("清单内容落地后重新量一次落点（避免长清单溢出视口）", /renderLiveMenu\(data\?\.sessions \?\? \[\]\);\s*\n\s*\/\/[^\n]*\n\s*openMenuAt\(menu, anchor\)/.test(app));
  check("清单行显示会话名 + 状态 + cwd", app.includes("live-menu-name") && app.includes("live-menu-meta") && app.includes("liveRowState(row)"));
  // ② ＋ 直达：目标工作区已知就不再弹表单；新建会话 = 本地草稿态（不 GET/POST 建会话）
  check(
    "prepareNewSession 是唯一新建入口（表单与 ＋ 共用，只校验目录；新建表单无重复模型选择）",
    /async function prepareNewSession\(cwd\)/.test(app) &&
      app.includes("await prepareNewSession(cwd)") &&
      app.includes("await prepareNewSession(target)") &&
      !html.includes('id="new-model"') &&
      !app.includes('$("new-model")') &&
      read("web/composer.js").includes('const select = $("model-select");'),
  );
  check(
    "＋ 直达先校验目录，但不再 POST /v1/sessions（首次发送才建会话）",
    (app.includes("api(`/v1/workspace?path=${encodeURIComponent(cwd)}`)")
      || app.includes('api(`${endpointPath("workspace")}?path=${encodeURIComponent(cwd)}`)')) &&
      !app.slice(app.indexOf("async function prepareNewSession"), app.indexOf("export async function newSessionIn")).includes("sessions-create"),
  );
  check(
    "＋ 直达切到本地草稿窗口（resetNewDraft）+ 首次发送带 pendingModel（body.model 成功后清空）",
    /resetNewDraft\(path\)/.test(app) &&
      /export function resetNewDraft\(cwd\)/.test(app) &&
      /if \(pending\) body\.model = pending;/.test(app) &&
      /state\.pendingModel = "";/.test(app),
  );
  check("＋ 失败才退回表单并显示错误（且不切草稿）", app.includes("showNewSessionForm(target);") && !/catch \(err\) \{\s*openNewSession\(target\)/.test(app) && app.includes('error.textContent = t("actions.createFailed", { message: err.message })') && ZH["actions.createFailed"] === "新建失败：{message}");
  {
    // 守卫三件套都要在：在飞抛错 + finally 复位 + ＋ 连点静默返回（缺一个就红）
    const createBody = app.slice(app.indexOf("async function prepareNewSession"), app.indexOf("export async function newSessionIn"));
    check(
      "防连点守卫下沉进 prepareNewSession（在飞抛错 + finally 复位）",
      /if \(creatingSession\) throw new Error/.test(createBody) && /\} finally \{\s*creatingSession = false;\s*\}/.test(createBody),
    );
    check("＋ 连点静默返回（不弹第二个错误）", /if \(creatingSession\) return;/.test(app));
  }
  check(
    "新建会话表单是低频回退路径（保留 cwd + 选择文件夹；主按钮不再带指定工作区下拉语义）",
    html.includes('id="new-session"') && html.includes('id="btn-cwd-browse"') &&
      !globalSettingsHtml.includes("drawer.newSessionWorkspace") && ZH["drawer.newSession"] === "新建会话",
  );
  // ③ 折叠组活跃标识
  check(
    "组头 .group-live 状态槽位（纯判据 groupIndicator：活性→蓝转圈 / 未读→绿点 / 空槽）",
    read("web/model-indicator.js").includes("function groupHasActive(group") &&
      read("web/model-indicator.js").includes("function groupIndicator(group") &&
      app.includes('activeDot.className =') &&
      app.includes('indicator === "streaming" ? " streaming"') &&
      app.includes('indicator === "unread" ? " unread" : ""') &&
      /[^.]\.group-title \.group-live\s*\{/.test(css),
  );
  check("活跃判据覆盖 streaming/active（待唤醒 parked 不算活跃，安卓 A3 同口径）", /rowIsBusy\(row\) \|\| liveLivenessOf\(row\) === "active"/.test(read("web/model-indicator.js")) && read("web/model-indicator.js").includes("(row?.id === sessionId && streaming) || rowActive(row)"));
  check(
    "组头活跃判据还包括首屏窗口外的 live 活跃会话（state.liveSessions.some + /v1/sessions?live=1 清单）",
    (app.includes('api("/v1/sessions?live=1")') || app.includes('api(`${endpointPath("sessions-list")}?live=1`)')) &&
      read("web/model-indicator.js").includes("liveSessions.some("),
  );
  // ④ 菜单去重：会话级高频动作只在直达条，轮级动作只在每轮末尾
  check("⋯ 菜单不再重复分叉/回滚/导出分享双入口/压缩/用量", !["btn-fork-clone", "btn-share", "act-export", "btn-compact", "btn-usage-stats"].some((id) => html.includes(`id="${id}"`) || app.includes(`$("${id}")`)));
  check("⋯ 菜单保留低频入口（重命名/复制会话索引信息/复制为新分支/导出分享/压缩前历史/收起全部过程/删除/退出）", ["btn-rename", "btn-copy-session-info", "btn-session-fork", "btn-export", "btn-open-entries", "btn-process-fold", "btn-delete-session", "btn-logout"].every((id) => html.includes(`id="${id}"`)));
  {
    // 语义闸（不只是「这些 id 不复现」）：#menu 切片里必须正好 10 个 button，多/少都红
    // （WG 把全局项「检查更新 / 设置」搬去侧边栏后 5 个；web-pin-menu-r1 U2 把「复制为新分支 /
    // 压缩前历史」从会话列表 ⋮ 移入会话内入口 ⇒ 5 + 2 = 7；rewind-any-point-r1 N6 在「压缩前历史」
    // 旁加「回退到任意点位…」`btn-open-rewind-picker` ⇒ 7 + 1 = 8；boot-GUI hub 侧 R3 在会话内 ⋯
    // 菜单加「开机指令…」`btn-boot-inbox` ⇒ 8 + 1 = 9；会话索引复制 `btn-copy-session-info` ⇒ 9 + 1 = 10）。
    const menuHtml = html.slice(html.indexOf('<div id="menu"'), html.indexOf("</div>", html.indexOf('<div id="menu"')));
    const menuButtons = (menuHtml.match(/<button /g) ?? []).length;
    check("⋯ 菜单正好 10 个按钮（多一个重复入口就红；N6 回退到任意点位入口 + boot-GUI 开机指令入口 + 会话索引复制入口）", menuButtons === 10, `#menu buttons=${menuButtons}`);
  }
  // 删除工作区（对齐安卓 mobile-r14 #4）：删会话 + 移入口，不动磁盘
  check("删除工作区先补拉全量会话再统计", app.includes("async function fetchAllSessions()") && /olderSessionsQuery\(before, 1000\)/.test(app) && /rows\.filter\(\(row\) => normalizeWorkspacePath\(row\.cwd\) === cwd\)/.test(app));
  check("删除工作区二次确认：数量 + 不可恢复 + 不删工作区目录/其它文件", app.includes('t("dialogs.deleteWorkspaceConfirm", { cwd, count: ids.length })') && ZH["dialogs.deleteWorkspaceConfirm"] === "删除工作区「{cwd}」下的 {count} 个会话？\n\n这些会话的记录文件会一并删除且不可恢复；工作区目录及其中的其它文件不会被删除。");
  check(
    "删除工作区逐个删会话（?delete=1）且失败不中断",
    (app.includes('`${endpointPath("session-delete", { id })}?delete=1`, { method: "DELETE", body: {} })')
      || /api\(`\/v1\/sessions\/\$\{encodeURIComponent\(id\)\}\?delete=1`, \{ method: "DELETE", body: \{\} \}\)/.test(app)) &&
      /failed \+= 1;/.test(app),
  );
  check("删除后清折叠/展开/上次 cwd 入口并复位被删的当前会话", app.includes("state.collapsedGroups = state.collapsedGroups.filter((path) => path !== cwd)") && app.includes("state.expandedGroups.delete(cwd)") && app.includes("resetSessionView()"));
  check("入口清理只在全部删成功时做（部分失败不藏会话）", /if \(!failed\) \{\s*state\.collapsedGroups = state\.collapsedGroups\.filter/.test(app));
  check("当前会话按「真删成功」判定（409 持锁不踢人）", app.includes("const deletedIds = new Set();") && app.includes("Boolean(state.sessionId) && deletedIds.has(state.sessionId)") && !app.includes("ids.includes(state.sessionId)"));
  check("部分失败提示写明「工作区入口未移除、目录/其它文件未动」", app.includes('t("dialogs.deletedSomeFailed", { done, failed })') && ZH["dialogs.deletedSomeFailed"] === "已删除 {done} 个会话，{failed} 个失败（可能被其它进程持锁；工作区入口未移除，工作区目录及其中的其它文件未动）");
  check("「未分类」组不显示删除项（没有真实 cwd）", app.includes('$("btn-group-delete").hidden = !groupMenuCwd'));
  check("直达条只留会话级两项（分叉/回滚只在每轮末尾、导出分享只在 ⋯）", ["act-compact", "act-usage"].every((id) => html.includes(`id="${id}"`)) && !/id="act-(fork|rewind|export|share)"/.test(html));
  check("活跃清单/子代理面板接入统一锚定定位器（外部点击可关）", app.includes('[$("menu"), $("group-menu"), $("session-menu"), $("live-menu"), $("agent-panel")]'));
}

// ---------- 31) 网页「思考/工具」块顺序（mobile-r15 #3） ----------
// 用户原始诉求：工具之后的思考被画在工具卡上方。根因是「三槽位固定顺序」+「条目身份取最后一条 streaming」。
// 判据：块顺序由数据（index）决定、条目身份是一条 message、工具卡按 id 会话级配对。
{
  const modelSrc = readModelLayer();
  check(
    "model.js 的 blocksToItems 是唯一入口（historyToItems 只是薄包装）",
    /export function blocksToItems\(/.test(modelSrc) && /export function historyToItems\(messages\) \{\s*\n\s*return blocksToItems\(messages\);\s*\n\}/.test(modelSrc),
  );
  check("model.js 有 orderBlocks 稳定排序 + pairTools 按 id 配对", /export function orderBlocks\(/.test(modelSrc) && /export function pairTools\(/.test(modelSrc));
  check("app.js 渲染单个 .msg-blocks 容器", app.includes('className = "msg-blocks"'));
  check("不再用三槽位固定顺序（wrap.append(thinking, bubble, tools, meta) 已删）", !app.includes("wrap.append(thinking, bubble, tools, meta)"));
  check("不再「复用最后一条 streaming」跨 message 合并", !/current && current\.streaming\) return current/.test(app));
  check("不再用 toolOrder.length 合成 tool id", !app.includes("toolOrder.length"));
  check(
    "ensureAssistant 按 turnIndex:messageIndex 查 byKey（条目身份 = 一条 message）",
    /function ensureAssistant\(ev\)/.test(app) && app.includes("state.byKey.get(key)") && app.includes("function liveKey(ev)"),
  );
  check("工具事件按 id 会话级 upsert（cardByCallId，不是「当前 item」）", app.includes("state.cardByCallId") && app.includes("function upsertToolBlock(ev)"));
  check("live 工具缺 id 时按 blockIndex 归位并标 unpaired（不合成 id）", app.includes("unpaired") && /function liveToolKey\(ev, item\)/.test(app));
  check("渲染按 orderBlocks 稳定重排（insertBefore，不整段重画）", app.includes("orderBlocks(item.blocks") && app.includes("insertBefore"));
  // 服务端：两条路径共用同一投影函数产出三元组
  for (const f of ["src/pi-session.mjs", "src/attached-session.mjs"]) {
    const src = read(f);
    check(`${f} 带 messageIndex/blockIndex 且共用 projectMessageBlocks`, src.includes("messageIndex") && src.includes("blockIndex") && src.includes("projectMessageBlocks"));
  }
  const indexSrc = read("src/sessions-index.mjs");
  check("history 下发保序 blocks[]（与实时同一投影函数）", /export function projectMessageBlocks\(/.test(indexSrc) && /blocks: projectMessageBlocks\(m, \{ turnIndex, messageIndex \}\)/.test(indexSrc));
}

// ---------- 32) 提问侧常显入口 + 中断空轮可撤回（web-msg-r1） ----------
// 用户原始诉求：① 网页 abort 后那个空的被中断轮没任何按键，这条对话撤不回去；
// ② 用户消息一侧没有图标可复制 / 回到此处编辑（只能右键或长按才发现）；
// ③ 每个工作区建的空会话占着左栏一行 —— 没真的聊过就不该显示。
{
  check(
    "用户气泡旁有常显图标条（复制 / 回到此处编辑）",
    /function createUserTools\(item, \{ readOnly = false \} = \{\}\)/.test(app) && app.includes('row.className = "msg-tools"') && /wrap\.append\(bubble, tools\)/.test(app),
  );
  check(
    "图标按钮带 aria-label + title（不只靠图形）",
    /btn\.setAttribute\("aria-label", def\.label\)/.test(app) && /btn\.title = def\.label/.test(app) && app.includes('label: t("messages.copyPrompt")') && ZH["messages.copyPrompt"] === "复制这条提问",
  );
  check(
    "图标指向已有的 runMsgAction（copy/rewind 同一套逻辑，不另写一份）",
    /btn\.addEventListener\("click", \(\) => runMsgAction\(def\.act, item\)\)/.test(app) && /\{ act: "copy", icon: USER_TOOL_ICONS\.copy/.test(app) && /\{ act: "rewind", icon: USER_TOOL_ICONS\.rewind/.test(app),
  );
  check("CSS 有 .msg-tools（不占行高、默认半透明）", /\.msg-tools\s*\{[^}]*display:\s*flex/.test(css) && /\.msg-tools button\s*\{[^}]*opacity:/.test(css));
  const modelSrc2 = readModelLayer();
  check(
    "turnTails 空轮退回最后一条定稿 assistant（有正文优先，否则退回）",
    /if \(!reply\) reply = fallback;/.test(modelSrc2) && /m\.role !== "assistant" \|\| m\.streaming\) continue;/.test(modelSrc2),
  );
  for (const result of rewindChecks({ app, modelSrc: modelSrc2, rewind: read("web/rewind-pending.js") })) check(result.name, result.ok, result.detail);

// ---------- 回滚命名/回滚量（2026-12-13 用户：「撤回本轮的逻辑需要优化，现在会跳太多」） ----------
// 旧实现按「本轮有没有正文」命名 ⇒ 历史每个空回答轮都写成「撤回本轮」，满屏同名按钮，
// 点错就一口气回滚好几轮。新口径：只有最后一轮且无正文才叫「撤回本轮」；回滚到历史轮先确认丢多少条。
// 同 WJ/WT/WG：这组断言接受任意一份源文本，--selftest 换成旧形状再跑同一份（必红）。
function rewindChecks({ app, modelSrc, rewind }) {
  const results = [];
  const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });
  check(
    "「撤回本轮」只给最后一轮的空回答；历史轮一律「回滚」",
    /rewind\.setAttribute\("aria-label", turnActionRewindLabel\(\{ isLast: isLastTurn, hasText \}\)\)/.test(app) &&
      !/rewind\.textContent/.test(app) &&
      /export function turnActionRewindLabel\(\{ isLast = false, hasText = false \} = \{\}\)/.test(modelSrc) &&
      /if \(btn\) btn\.hidden = !hasText;/.test(app),
  );
  check(
    "行内编辑写时生效：点 ✎/回滚只进编辑框（不请求/不 fork/不回填底部草稿），发送才 /tree + prompt",
    // 点击路径：只调用 startInlineEdit（不发请求、不切会话、不写 #prompt）
    (() => {
      const from = app.indexOf("async function rewindTo(item)");
      const to = app.indexOf("/** 顶栏「回滚」", from);
      const body = from >= 0 && to > from ? app.slice(from, to) : "";
      return body.length > 0 && body.includes("startInlineEdit(userItem)") && !body.includes("window.confirm(") && !body.includes("forkSession(") && !body.includes('$("prompt")');
    })() &&
      // 编辑态纯判据与"取消/提交"分支都在新模块（行内编辑态取代旧 pending/chip）
      /export function planInlineEdit\(/.test(rewind) &&
      /export function planInlineSubmit\(/.test(rewind) &&
      /REWIND_BUSY_HINT/.test(rewind) &&
      /\.refs\.bubble\.hidden = true;/.test(app) &&
      /\.refs\.bubble\.hidden = false;/.test(app) &&
      /\.refs\.tools\.hidden = true;/.test(app) &&
      !/export const PENDING_REWIND_PREFIX|armPendingRewind|renderRewindChip|applyRewindBeforeSend/.test(rewind) &&
      !/armPendingRewind|renderRewindChip|applyRewindBeforeSend/.test(app),
  );
  return results;
}
const RW_BASE = { app, modelSrc: modelSrc2, rewind: read("web/rewind-pending.js") };

// 阴性控制：把命名/确认改回旧形状 ⇒ 必红（替换未命中源码也计 FAIL，不假绿）。
if (process.argv.includes("--selftest")) {
  const controls = [
    {
      field: "app",
      needle: "「撤回本轮」只给最后一轮的空回答",
      mutate: (text) => text.replace('rewind.setAttribute("aria-label", turnActionRewindLabel({ isLast: isLastTurn, hasText }));', 'rewind.textContent = hasText ? "回滚" : "撤回本轮";'),
    },
    {
      field: "modelSrc",
      needle: "「撤回本轮」只给最后一轮的空回答",
      mutate: (text) => text.replace("export function turnActionRewindLabel({", "export function turnActionRewindLabelLegacy({"),
    },
    {
      field: "app",
      needle: "行内编辑写时生效",
      mutate: (text) => text.replace("  startInlineEdit(userItem);", '  window.confirm("旧确认框");\n  startInlineEdit(userItem);'),
    },
    {
      field: "rewind",
      needle: "行内编辑写时生效",
      mutate: (text) => text.replace("export function planInlineSubmit(input = {}) {", "export function planInlineSubmitLegacy(input = {}) {"),
    },
  ];
  for (const control of controls) {
    const mutated = control.mutate(RW_BASE[control.field]);
    const applied = mutated !== RW_BASE[control.field];
    const results = rewindChecks({ ...RW_BASE, [control.field]: mutated });
    const target = results.find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：RW ${control.needle}${applied ? "" : "（替换未命中源码）"}${red ? "" : "（断言仍绿）"}`,
    );
  }
}
  check(
    "分叉/命令结果读 session.id（带 sessionId 兼容回退；以前只读 sessionId ⇒ 永远「服务端没返回新会话」）",
    /data\?\.session\?\.id \?\? data\?\.session\?\.sessionId/.test(app) && /result\.session\.id \?\? result\.session\.sessionId/.test(app),
  );
  check("SSE forked 事件跟着切到新会话（其他端发起也能跟随）", /case "forked":/.test(app) && /nextId !== state\.sessionId/.test(app));
  {
    // abort 的空轮可能只有 settled 收口（没有 assistant_message）：settled 分支必须同步一次操作行
    const settledBody = app.slice(app.indexOf('case "settled":'), app.indexOf('case "status":'));
    check("settled 收口后同步操作行（空轮撤回键立刻出现）", settledBody.includes("syncTurnActions();"));
  }
  // 服务端：空会话开关与 `empty` 字段（只增字段，向后兼容）
  const indexSrc = read("src/sessions-index.mjs");
  const serverSrc = read("src/server.mjs");
  check("索引层有 empty 判定（无 message 记录 + 未命名）", /function isEmptyMeta\(meta\)/.test(indexSrc) && indexSrc.includes("empty: isEmptyMeta(meta)"));
  check("服务端两条路由都认 hide_empty=1", /isTruthyParam\(url\.searchParams\.get\("hide_empty"\)\)/.test(serverSrc) && (serverSrc.match(/hide_empty/g) ?? []).length >= 4);
  // 2026-12-13（S1F + q）：`total`/`truncated` 现在跟 `matched` 走（`q` 过滤在空会话过滤之后、游标之前），
  // 口径不变——只要 `matched` 是从 `visible` 派生出来的，total 就仍与列表同口径（不带 q 时 matched === visible）。
  // 2026-12-14（dispatch-r11 S1）：`q` 与游标之间又插了 `cwd` 过滤（`matched` → `scoped`），`total` 改取
  // 最后一个过滤阶段的长度；两种形状都认（S1 未合入时是 `matched`），判据仍是「过滤全在游标之前、
  // 每层都从 `visible` 派生」⇒ total 与列表同口径（不带 q/cwd 时 `scoped === visible`）。
  const totalFrom = serverSrc.match(/return \{ sessions, total: (\w+)\.length, truncated:/);
  check(
    "hide_empty 过滤在 total 之前（total 与列表同口径）",
    /const visible = hideEmpty \? unique\.filter\(\(r\) => !r\.empty\) : unique;/.test(serverSrc) &&
      /const matched = query \? visible\.filter\(\(r\) => matchesSessionQuery\(r, query\)\) : visible;/.test(serverSrc) &&
      Boolean(totalFrom) &&
      ["matched", "scoped"].includes(totalFrom[1]) &&
      (totalFrom[1] !== "scoped" || /const scoped = cwd \? matched\.filter\(/.test(serverSrc)),
  );
}

// ---------- 23) R4 网页四项收尾（PLAN r4-web-update §3 W2–W4）/ §6 双刻度 ----------
// 贴检类断言不看截图，而是把「布局不变量的前提」当判据：
// `#update-banner` 的祖先链里不能有 position:fixed / sticky，否则它的 z-index 只在那个
// 图层上下文里比较，根上下文里被抽屉（z-index:40）整棵盖住 —— 这就是用户报的「弹窗被侧栏挡住」。
{
  const FIXED_ANCESTOR_SELECTORS = new Set();
  for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!/(?:^|;)\s*position\s*:\s*(?:fixed|sticky)/.test(rule[2])) continue;
    for (const sel of rule[1].split(",")) if (sel.trim()) FIXED_ANCESTOR_SELECTORS.add(sel.trim());
  }
  const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
  /** 返回 id 元素的祖先链（粗粒度标签栈：足够描述「在谁的层叠上下文里」）。 */
  const ancestorChainOf = (src, id) => {
    const stack = [];
    for (const m of src.replace(/<!--[\s\S]*?-->/g, "").matchAll(/<(\/?)([a-zA-Z][\w-]*)([^>]*?)(\/?)>/g)) {
      const [, close, rawTag, attrs, selfClose] = m;
      const tag = rawTag.toLowerCase();
      if (close) {
        if (stack.length && stack[stack.length - 1].tag === tag) stack.pop();
        continue;
      }
      const node = {
        tag,
        id: /\bid=["']([^"']+)["']/.exec(attrs)?.[1] ?? null,
        classes: (/\bclass=["']([^"']*)["']/.exec(attrs)?.[1] ?? "").split(/\s+/).filter(Boolean),
      };
      if (node.id === id) return stack.slice();
      if (!VOID_TAGS.has(tag) && !selfClose) stack.push(node);
    }
    return null;
  };
  const chain = ancestorChainOf(html, "update-banner") ?? [];
  const chainText = chain.map((n) => `${n.tag}${n.id ? `#${n.id}` : ""}${n.classes.map((c) => `.${c}`).join("")}`).join(" < ");
  const offenders = chain.filter((n) => {
    const wanted = [n.id ? `#${n.id}` : null, ...n.classes.map((c) => `.${c}`)].filter(Boolean);
    return [...FIXED_ANCESTOR_SELECTORS].some((sel) => {
      const parts = sel.split(/\s+/).pop().match(/[.#][\w-]+/g) ?? [];
      return parts.length > 0 && parts.every((p) => wanted.includes(p));
    });
  });
  check(
    "检查更新弹层不被侧栏遮挡（stacking：祖先链无 fixed/sticky）",
    offenders.length === 0,
    offenders.length ? `祖先里有层叠上下文：${offenders.map((n) => `${n.tag}${n.classes.map((c) => `.${c}`).join("")}`).join("/")}（${chainText}）` : chainText,
  );
  // 两条独立的辅助判据：结构上不在 #app 里、z-index 真的高于抽屉 / scrim
  check("#update-banner 是 <body> 直接子节点（不在 section#app 内）", chain.length > 0 && chain[chain.length - 1].tag === "body" && !chain.some((n) => n.id === "app"));
  const zIndexOf = (sel) => {
    const hit = new RegExp(`${sel}\\s*\\{[^}]*z-index:\\s*(-?\\d+)`).exec(css);
    return hit ? Number(hit[1]) : 0;
  };
  const bannerZ = Math.max(zIndexOf("\\.notice-banner"), zIndexOf("#update-banner"));
  check(
    "更新弹层 z-index 高于抽屉与 scrim（否则被侧栏挡住）",
    bannerZ > Math.max(zIndexOf("\\.drawer"), zIndexOf("#drawer")) && bannerZ > Math.max(zIndexOf("\\.scrim"), zIndexOf("#scrim")),
    `banner=${bannerZ} drawer=${Math.max(zIndexOf("\\.drawer"), zIndexOf("#drawer"))} scrim=${Math.max(zIndexOf("\\.scrim"), zIndexOf("#scrim"))}`,
  );
}

// W1（dispatch-r10）：一轮的过程收成**一行**（用户 2026-12-14 截图：旧口径「收起全部过程」只把每个块
// 各自关掉，一屏仍是 N 行「思考过程 / bash / bash」）。纯函数判据在 test/web-model.mjs，真 DOM 交互在
// test/web-render.mjs（场景 A）；这节只钉接线与形状，防止后面改动悄悄拆回逐块堆叠。
{
  const pg = read("web/process-group.js");
  const blocksSrc = read("web/model-blocks.js");
  const messagesSrc = read("web/messages.js");
  const modelSrc = read("web/model.js");
  check(
    "过程组：<details class=\"process-group\"> + summary 内的 .process-group-label + .process-group-body",
    pg.includes('group.className = "process-group"')
      && pg.includes('label.className = "process-group-label"')
      && pg.includes('body.className = "process-group-body"')
      && pg.includes("summary.append(label)"),
  );
  check(
    "过程组：分组/组头文案是纯函数（model-blocks.js 定义、model.js 按名转出给单测）",
    /export function groupProcessBlocks\(/.test(blocksSrc)
      && /export function processGroupLabel\(/.test(blocksSrc)
      && /export function processGroupHeaderLabel\(/.test(blocksSrc)
      && /export \{[^}]*groupProcessBlocks[^}]*processGroupHeaderLabel[^}]*\} from "\.\/model-blocks\.js"/.test(modelSrc),
  );
  check(
    "过程组：标题永远计数（无已折叠/思考中…/运行 bash…旧文案）+ 流式 patch 重算组头",
    blocksSrc.includes('t("modelBlocks.processLabel", { thinking, tools })') && ZH["modelBlocks.processLabel"] === "过程 · 思考 {thinking} 轮、调用工具 {tools} 次"
      && blocksSrc.includes("export function processGroupHeaderLabel(group, _state = {})")
      && !/已折叠|思考中…|运行 \$\{/.test(blocksSrc.slice(blocksSrc.indexOf("export function processGroupLabel"), blocksSrc.indexOf("export function groupProcessBlocks") + 20000))
      && pg.includes("refs.label.textContent = processGroupHeaderLabel(entry"),
  );
  check(
    "过程组外观：展开的 thinking-body 与 tool-body 均上下虚线分隔",
    /\.process-group-body > \.thinking-block > \.thinking-body,\s*\.process-group-body > \.tool-card > \.tool-body\s*\{[^}]*border-top:\s*1px dashed var\(--line\);[^}]*border-bottom:\s*1px dashed var\(--line\);/s.test(css),
  );
  check(
    "过程组：组内块元素原样搬进组体（复用 block.el / block.refs，不重建）",
    pg.includes("if (!block.el) {") && pg.includes("block.el = made.el") && pg.includes("place(group.refs.body, blockEl("),
  );
  check(
    "过程组：开合口径与思考块同源（resolveFoldOpen → foldOpenFor 的 foldedAll/touched/auto，foldedAll 来自 foldedAllNow/processFoldedNow）",
    /resolveFoldOpen\(`\$\{state\.foldKeyPrefix \?\? ""\}\$\{key\}`, \{\s*foldedAll,\s*touched: refs\.group\.dataset\.touched === "1",\s*auto,/.test(pg)
      && messagesSrc.includes("foldedAll: foldedAllNow()")
      && messagesSrc.includes("return renderOverride ? Boolean(renderOverride.foldedAll) : processFoldedNow();")
      && read("web/fold-memory.js").includes("foldOpenFor({ foldedAll, touched, auto })"),
  );
  check(
    "过程组：程序化改 open 不算用户操作（setDetailsOpen 的 dataset.auto 隔离，住 fold-memory.js）",
    pg.includes("state.setDetailsOpen(refs.group, open)") && read("web/fold-memory.js").includes('el.dataset.auto = "1"'),
  );
  check(
    "过程组：用户点组头才置 touched，并在 toggle 捕获监听器里重算组头文案（共用绑定在 message-bind.js）",
    read("web/message-bind.js").includes('"process-group"')
      && read("web/message-bind.js").includes("refreshProcessGroupHeader(block, { foldedAll: Boolean(foldedAll?.()) })")
      && messagesSrc.includes('bindMessageInteractions($("messages"),')
      && /export function refreshProcessGroupHeader\(el/.test(pg),
  );
  check(
    "过程组：块摆位交给 placeTurnProcess（按轮摆，不再逐块自排一次）",
    /placeTurnProcess\(item, \{/.test(messagesSrc) && !/let anchor = null;/.test(messagesSrc),
  );
  check(
    "过程组：组 key = 轮 + 轮内序号（grp:<turnKey>:<ordinal>，不再拿「首条块」当 key）",
    /key: `grp:\$\{turnKey\}:\$\{ordinal\}`/.test(blocksSrc)
      && !/`process:\$\{block\.key\}/.test(blocksSrc)
      && pg.includes("turnKey: turn.key"),
  );
  check(
    "过程组 CSS：一行组头（窄屏不换行）+ 组体竖排间距",
    /\.process-group\s*\{[^}]*border-radius/.test(css)
      && /\.process-group > summary\s*\{[^}]*white-space:\s*nowrap/.test(css)
      && /\.process-group-body\s*\{[^}]*flex-direction:\s*column/.test(css),
  );
}

// W3「收起全部过程」：菜单项真存在、文案由纯函数取反、流式新块不重开
{
  const messagesSrc = read("web/messages.js");
  check("⋯ 菜单有「收起全部过程」入口", /id="btn-process-fold"[^>]*data-i18n="model\.foldAll"/.test(html) && ZH["model.foldAll"] === "收起全部过程");
  check(
    "menu 文案走 processFoldLabel（收起全部过程 ↔ 展开全部过程）",
    app.includes("processFoldLabel(processFoldedNow())") && app.includes("applyProcessFolded(!processFoldedNow())"),
  );
  check(
    "折叠态落 localStorage（pihub.processFolded）且由 parse/setProcessFolded 读写",
    /processFolded: "pihub\.processFolded"/.test(app) && app.includes("parseProcessFolded(store(STORE_KEYS.processFolded))") && app.includes("setProcessFolded(state.processFolded, state.sessionId, folded)"),
  );
  check(
    "patchBlock 的思考块/工具卡展开都过折叠闸门（resolveFoldOpen → foldOpenFor，流式新块不重开）",
    (messagesSrc.match(/resolveFoldOpen\(/g) ?? []).length >= 2
      && read("web/fold-memory.js").includes("foldOpenFor({ foldedAll, touched, auto })")
      && !messagesSrc.includes('dataset.touched !== "1") setDetailsOpen'),
  );

  // ---------- process-group-fold-r1（P0 组级 + P1 块级闩锁）：源码接线断言 + 阴性控制 ----------
  // 接受任意一份源文本；`--selftest` 把旧形状换回来（组级直传 / 闩锁拆掉 / settled 顺序倒回）必红。
  const pgFoldChecks = (src) => {
    const { pg, modelView, messages, fold, app: appSrc } = src;
    const results = [];
    const ok = (name, pass, detail = "") => results.push({ name, pass: Boolean(pass), detail });
    const settledStart = appSrc.indexOf('case "settled": {');
    const settledBody = settledStart >= 0 ? appSrc.slice(settledStart, appSrc.indexOf('case "status":', settledStart)) : "";
    ok(
      "PG fold P0：组自动开合改走 turnGroupAuto（本轮还在跑，不再直传逐 item streaming）",
      modelView.includes("export function turnGroupAuto(")
        && pg.includes('from "./model-view.js"') && pg.includes("turnGroupAuto({")
        && pg.includes("sessionStreaming: Boolean(hooks?.turnRunning)")
        && !pg.includes("const streaming = turn.items.some((it) => it.streaming);"),
    );
    ok(
      "PG fold P0：末轮判定 + messages.js 传 turnRunning（子代理只读页传 renderOverride.running）",
      pg.includes("isTailTurn") && pg.includes("turnKeyOf(list, list[i]) === turn.key")
        && messages.includes("turnRunning: renderOverride ? Boolean(renderOverride.running) : Boolean(state.streaming)"),
    );
    ok(
      "PG fold P0：settled 里 setStreamingUi(false) 先于 patchItem（收敛在 settled 那一帧）",
      settledBody.length > 0
        && settledBody.includes("composer.setStreamingUi(false);")
        && settledBody.includes("messages.patchItem(item);")
        && settledBody.indexOf("composer.setStreamingUi(false);") < settledBody.indexOf("messages.patchItem(item);"),
    );
    ok(
      "PG fold P1：过程组内块默认只展开最近一次（processLatest），不再用 latchAutoShown 把所有跑过的块全部展开",
      pg.includes("block.processLatest = i === entry.blocks.length - 1")
        && (messages.match(/auto: block\.processLatest === true,/g) ?? []).length >= 2
        && !messages.includes("latchAutoShown")
        && !messages.includes("auto: Boolean(item.streaming),")
        && !messages.includes('auto: tool.state === "running",'),
    );
    return results;
  };
  const PG_FOLD_BASE = {
    pg: read("web/process-group.js"),
    modelView: read("web/model-view.js"),
    messages: read("web/messages.js"),
    fold: read("web/fold-memory.js"),
    app: read("web/app.js"),
  };
  for (const result of pgFoldChecks(PG_FOLD_BASE)) check(result.name, result.pass, result.detail);
  if (process.argv.includes("--selftest")) {
    const controls = [
      {
        field: "pg",
        needle: "P0：组自动开合改走 turnGroupAuto",
        label: "a) process-group.js 改回逐 item streaming 直传",
        mutate: (text) =>
          text.replace(
            "  const streaming = turnGroupAuto({\n    hasStreamingItem: turn.items.some((it) => it.streaming),\n    isTailTurn,\n    sessionStreaming: Boolean(hooks?.turnRunning),\n  });",
            "  const streaming = turn.items.some((it) => it.streaming);",
          ),
      },
      {
        field: "messages",
        needle: "P0：末轮判定 + messages.js 传 turnRunning",
        label: "b) messages.js 不再传 turnRunning",
        mutate: (text) =>
          text.replace("turnRunning: renderOverride ? Boolean(renderOverride.running) : Boolean(state.streaming)", "turnRunning: false"),
      },
      {
        field: "messages",
        needle: "P1：过程组内块默认只展开最近一次",
        label: "c) 思考块 auto 改回 Boolean(item.streaming)（不再只看最新块）",
        mutate: (text) =>
          text.replace("auto: block.processLatest === true,", "auto: Boolean(item.streaming),"),
      },
      {
        field: "app",
        needle: "P0：settled 里 setStreamingUi(false) 先于 patchItem",
        label: "d) app.js settled 的顺序倒回（patchItem 先于 setStreamingUi）",
        mutate: (text) =>
          text.replace(
            "      composer.setStreamingUi(false); sessions.applyLocalLiveStatus({ id: state.sessionId, status: \"idle\", streaming: false, compacting: false });\n      const item = messages.lastAssistant();\n      if (item) {\n        item.streaming = false;\n        messages.patchItem(item);\n      }",
            "      const item = messages.lastAssistant();\n      if (item) {\n        item.streaming = false;\n        messages.patchItem(item);\n      }\n      composer.setStreamingUi(false); sessions.applyLocalLiveStatus({ id: state.sessionId, status: \"idle\", streaming: false, compacting: false });",
          ),
      },
    ];
    for (const control of controls) {
      const mutated = control.mutate(PG_FOLD_BASE[control.field]);
      const applied = mutated !== PG_FOLD_BASE[control.field];
      const red = applied ? pgFoldChecks({ ...PG_FOLD_BASE, [control.field]: mutated }).filter((r) => !r.pass) : [];
      const pass = applied && red.some((r) => r.name.includes(control.needle));
      check(
        `SELFTEST 旧形状必红：PG fold ${control.label}`,
        pass,
        applied ? `红 ${red.length} 条：${red.map((r) => r.name).join(" / ") || "无"}` : "替换未命中源码",
      );
    }
  }
}

// W6-lite 双刻度：user 轮首 + ai 定稿回答，两类样式必须真不同（r5：刻度来自服务端 marks）
{
  check(
    "buildProgressTicks 按 progressTickMarks 的 kind 上 class",
    app.includes("progressTickMarks(state.marks)") && app.includes("tick.className = `scroll-progress-tick ${kind}`") && app.includes('mark.kind === "ai" ? "ai" : "user"'),
  );
  check(
    "拖动预览与刻度同源（两类都参与），预览文案取 mark.preview",
    app.includes("ticks.push({ ratio, preview: mark.preview, kind, index: mark.index, entryId: mark.entryId })"),
  );
  const userTick = /\.scroll-progress-tick\.user\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  const aiTick = /\.scroll-progress-tick\.ai\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  check(
    "CSS 两类刻度不同：user 亮色 --accent、ai --fg-dim 55%",
    /var\(--accent\)/.test(userTick) && /var\(--fg-dim\)\s*55%/.test(aiTick) && userTick !== aiTick,
  );
  check("CSS 两类刻度长度不同：user 比轨道宽 2px（left/right:-1px），ai 与轨道等宽（0）", /left:\s*-1px/.test(userTick) && /right:\s*-1px/.test(userTick) && /left:\s*0/.test(aiTick) && /right:\s*0/.test(aiTick));
}

// W5/PF-W（r5）：全局刻度按次数均分 + 跳转可触发懒加载 + prepend 锚点按 entryId
{
  check(
    "刻度来自服务端 /marks（app.js 真有这条请求，不是用 items 自算）",
    (app.includes('api(`/v1/sessions/${encodeURIComponent(id)}/marks`)') || app.includes('api(endpointPath("session-marks", { id }))')) &&
      app.includes("state.marks = Array.isArray(data?.marks)"),
  );
  check("刻度位置走 markRatio(k, n)，不再有像素比例 progressTickRatio", app.includes("markRatio(mark.index, total)") && !app.includes("progressTickRatio"));
  check("窗口块由可见刻度序号算（markWindow），不用 progressWindow 的像素块", app.includes("markWindow(state.marks, range.first, range.last)") && !app.includes("progressWindow("));
  check(
    "拖动/点按只决定序号（markSeekIndex），没有线性落点 progressScrollTop",
    app.includes("markSeekIndex(p, marks.length)") && !app.includes("progressScrollTop("),
  );
  // P2：跳转必须先关跟随闸（否则后续 block/turnEnd 把视图拽回底部）
  const jumpBody = app.slice(app.indexOf("async function jumpToMark("), app.indexOf("async function loadMarkNeighborhood("));
  check("跳转函数里 state.pinned = false（关跟随闸）", jumpBody.includes("state.pinned = false;") && jumpBody.length > 200);
  check(
    "未加载的检查点走 history?around= 拉页（跳转能触发懒加载）",
    app.includes("historyAroundQuery(id, entryId, HISTORY_PAGE_SIZE)") && app.includes("loadMarkNeighborhood(mark.entryId)"),
  );
  check("404 unknown_entry 提示「该检查点已不存在」并重拉 marks", app.includes('err.code === "unknown_entry"') && app.includes("该检查点已不存在"));
  // P3：锚点存「身份 + 偏移」，不许再存 DOM 元素（web-scroll-top-jitter-r1：entryId → key → item 对象引用）
  const captureBody = app.slice(app.indexOf("function captureScrollAnchor("), app.indexOf("function restoreScrollAnchor("));
  check(
    "captureScrollAnchor 存 {entryId, key, index, item, offsetPx}（不存 DOM 元素）",
    captureBody.includes("entryId: item.entryId ?? null") && captureBody.includes("key: item.key ?? null")
      && captureBody.includes("index,") && captureBody.includes("offsetPx:") && !captureBody.includes("return first"),
  );
  const restoreBody = app.slice(app.indexOf("function resolveScrollAnchor("), app.indexOf("// 增量 prepend"));
  check(
    "restoreScrollAnchor 按 entryId → key → 对象引用找**新** item（不再用旧下标猜）",
    restoreBody.includes("it.entryId === anchor.entryId") && restoreBody.includes("it.key === anchor.key")
      && restoreBody.includes("state.items.indexOf(anchor.item)") && !restoreBody.includes("state.items[anchor.index]"),
  );
  check(
    "restoreScrollAnchor 不读 anchor.el（脱离文档的旧元素 rect 全 0 ⇒ drift 为负、视野上移）",
    !restoreBody.includes("anchor.el") && restoreBody.includes("item.el.getBoundingClientRect()"),
  );
  const modelViewSrc = read("web/model-view.js");
  check(
    "上翻到阈值自动加载更早一页（AUTO_LOAD_TOP_PX=120 触发闸 + ~100ms 防抖，阈值 600 条件已删）",
    /const AUTO_LOAD_TOP_PX = 120;/.test(modelViewSrc) && /export function shouldAutoLoadOlder\(/.test(modelViewSrc)
      && /export const OLDER_SCROLL_THRESHOLD_PX = AUTO_LOAD_TOP_PX;/.test(app)
      && app.includes("shouldAutoLoadOlder({") && app.includes("AUTO_LOAD_DEBOUNCE_MS = 100")
      && !/top < OLDER_SCROLL_THRESHOLD_PX && state\.historyHasMore && !state\.historyLoadingOlder/.test(app),
  );
}

// ---------- r6-compat C-W：血缘展示（抽屉徽标 / 顶栏面包屑 / session_added / 标签系统条） ----------
{
  const model = readModelLayer();
  const drawer = app.slice(app.indexOf("function buildLineageLine("), app.indexOf("function renderDrawer("));
  const evCase = app.slice(app.indexOf('case "session_added":'), app.indexOf('case "forked":'));

  // 1) 抽屉行血缘徽标：文案/关系判定全走 model.js 纯函数（不许在 app.js 里另写一份）
  check("抽屉行用 model.js#lineageBadge 出徽标", app.includes("lineageBadge(row.lineage") && model.includes("export function lineageBadge("));
  check("血缘徽标文案有两套（交棒自/交棒给 · 派生自/派生出）", model.includes("交棒自") && model.includes("交棒给") && model.includes("派生自") && model.includes("派生出"));
  check("source:\"pi\" 的边补「（TUI）」", model.includes("LINEAGE_TUI_MARK = \"（TUI）\"") && app.includes("badge.parent.tui"));
  check("父徽标点击切到父会话（openSession）", drawer.includes("openSession(badge.parent.id)") && drawer.includes('dataset.act = "lineage-parent"'));
  check("子徽标列出子会话，≤5 条其余折叠", drawer.includes("LINEAGE_CHILD_SHOW_MAX") && app.includes("lineageChildRestText(") && drawer.includes("还有") === false && model.includes('t("model.lineageChildRest", { rest })') && ZH["model.lineageChildRest"] === "还有 {rest} 个");
  check("没有血缘的行不画徽标（buildLineageLine 返回 null）", drawer.includes("if (!badge) return null"));
  check("徽标有样式（.lineage-chip / .lineage-children）", /\.lineage-chip\s*\{/.test(css) && /\.lineage-children\s*\{/.test(css));

  // 2) 顶栏面包屑：`#session-crumbs` 在 #session-sub 里，段可点、当前段纯文本
  check("index.html 的 #session-sub 内含 #session-crumbs", /id="session-sub"[^>]*>\s*<span id="session-crumbs"/.test(html) && html.includes('id="session-sub-text"'));
  check("面包屑文案走 model.js#lineageCrumbs（最多 3 段 + …）", app.includes("lineageCrumbs(state.sessionId") && model.includes("LINEAGE_CRUMB_MAX = 3"));
  // decouple-r5：面包屑与抽屉同在 web/drawer.js（renderSessionCrumbs 是该文件最后一个函数），
  // 所以区间直接切这个文件，不再用跨文件锚点。
  const crumbsBody = read("web/drawer.js").slice(read("web/drawer.js").indexOf("function renderSessionCrumbs("));
  check("面包屑非当前段可点跳转、当前段 aria-current", crumbsBody.includes('btn.dataset.crumbId = seg.id') && crumbsBody.includes("openSession(seg.id)") && crumbsBody.includes('setAttribute("aria-current", "page")'));
  check("状态文字写 #session-sub-text（不再整行 textContent 掉面包屑）", app.includes('$("session-sub-text")') && !app.includes('$("session-sub").textContent'));
  check("面包屑有样式（.crumbs .crumb）", /\.crumbs \.crumb\s*\{/.test(css));

  // 3) session_added：插入/置顶 + new 徽标 30s，且不切会话、不碰消息区滚动
  check("handleEvent 有 session_added 分支", app.includes('case "session_added":'));
  check("session_added 用 model.js#insertSessionRow 插行", evCase.includes("insertSessionRow(state.sessions, row)") && model.includes("export function insertSessionRow("));
  check("session_added 不自动切会话（无 openSession / 无 loadSessions 重置列表）", !evCase.includes("openSession(") && !evCase.includes("loadSessions(") && !evCase.includes("$(\"messages\")"));
  check("session_added 挂 new 徽标 30s", evCase.includes("markNewRow(") && app.includes("NEW_BADGE_MS") && /\.badge\.new\s*\{/.test(css) && model.includes("NEW_BADGE_MS = 30_000"));
  check("session_added 的 handoff 给「交棒已建立：父 → 新」toast", evCase.includes('t("app.handoffEstablished"') && evCase.includes("drawer.rowLabel(parentId)"));
  check("行标题剥掉 kickoff 的插件标签（抽屉名/toast 不显示【pi:handoff:kickoff】当名字）",
    app.slice(app.indexOf("function rowTitle("), app.indexOf("function groupSessions(")).includes("notifyTagOf(raw)")
      && app.includes("name.textContent = rowTitle(row)"));
  check(
    "SSE 全局帧（无 id:）能进 handleEvent（session_added 走这条，经 dispatchStreamFrame 去重）",
    /if \(hasSeq\) \{/.test(stream) &&
      /onEvent\(payload, hasSeq \? seq : null\)/.test(stream) &&
      /onEvent: \(payload\) => dispatchStreamFrame\(payload\)/.test(app) &&
      /handleEvent\(payload\);/.test(app),
  );

  // 4) 插件通知标签：正则/分类在 model.js 纯函数，app.js 渲染成折叠系统条
  check("标签正则只在 model.js（notifyTagOf 纯函数）", model.includes("export function notifyTagOf(") && model.includes("NOTIFY_TAG_RE") && app.includes("notifyTagOf(item.text)"));
  check("标签消息渲染成可折叠系统条（details.sys-tag）", app.includes('bar.className = "sys-tag"') && app.includes("ensureSysTag(item)") && /\.sys-tag\s*\{/.test(css));
  check("标签消息隐藏普通用户气泡与图钉", app.includes("refs.bubble.hidden = true") && app.includes("refs.tools.hidden = true"));
  // web-attachments-r1：正文先剥掉附件尾注（`[附件] <path>` 行）再走 md —— 断言同样钉住新形状。
  check("无标签消息照旧走 md 气泡（正文先剥附件尾注）", app.includes("refs.bubble.innerHTML = renderMarkdown(syncUserAttachments(item))"));
}

// ---------- r7-subagent-panel：V1 徽标 + V2 面板（静态接线；行为面在 test/web-model.mjs） ----------
{
  const model = readModelLayer();
  const actions = html.slice(html.indexOf('id="session-actions"'), html.indexOf('id="menu"'));
  const badge = app.slice(app.indexOf("function applyAgentBadge("), app.indexOf("function clearAgentBadge("));
  const refresh = app.slice(app.indexOf("async function refreshSubagents("), app.indexOf("function renderAgentPanelEmpty("));
  const panel = app.slice(app.indexOf("function renderAgentPanel("), app.indexOf("async function toggleAgentPanel("));
  const toggle = app.slice(app.indexOf("async function toggleAgentPanel("), app.indexOf("function openSettings("));
  const openFn = app.slice(app.indexOf("async function openSession("), app.indexOf("// ---------- 历史分页"));
  const logoutFn = app.slice(app.indexOf("async function logout("), app.indexOf("async function checkUpdate("));

  // 1) 徽标位置与元素
  check(
    "index.html：#agent-slot 在 #session-actions 内；#btn-settings 与搜索框同一行、#live-slot 在工具栏行右端（dispatch-r13 U6）",
    actions.includes('id="agent-slot"') &&
      !actions.includes('id="live-slot"') &&
      drawerHeadHtml.includes('class="search-box"') &&
      drawerHeadHtml.includes('id="btn-settings"') &&
      drawerHeadHtml.indexOf('class="search-box"') < drawerHeadHtml.indexOf('id="btn-settings"') &&
      sortRowHtml.includes('id="live-slot"') &&
      !drawerHeadHtml.includes('id="live-slot"'),
  );
  check("index.html：#agent-panel 是 .menu（复用 openMenuAt 定位，并在 .app 外）", /<div id="agent-panel" class="menu agent-panel" hidden>/.test(html) && html.indexOf('id="agent-panel"') > html.indexOf('id="live-menu"'));
  check("index.html：面板清单用 live-menu-list（小屏内部滚动）", html.includes('id="agent-panel-list" class="live-menu-list agent-panel-list"'));

  // 2) 数据面：徽标走 V1，面板才带 agents=1&limit=
  check(
    "refreshSubagents 调 /v1/subagents?session=",
    refresh.includes("/v1/subagents?session=") || refresh.includes('`${endpointPath("subagents")}?session='),
  );
  check("徽标请求不带 agents=1（V1 轻量口径）", !refresh.includes("agents=1"));
  check("面板现取 agents=1&limit=", toggle.includes("agents=1&limit=") && app.includes("SUBAGENT_PANEL_LIMIT"));
  check("refreshSubagents 5s 节流（同 refreshLiveSettings 口径）", /SUBAGENT_POLL_MS = 5000/.test(app) && refresh.includes("Date.now() - subagentAt < SUBAGENT_POLL_MS"));
  check("请求途中切会话就不落回包", refresh.includes("state.sessionId !== id") && toggle.includes("state.sessionId === id"));

  // 3) 降级：旧服务端 404/缺字段 ⇒ 静默隐藏，不报错
  check("旧服务端 404/缺字段静默降级（catch ⇒ clearAgentBadge）", /\} catch \{[\s\S]*?clearAgentBadge\(\);[\s\S]*?return null;/.test(refresh));
  check("降级路径不弹错（不是 toast/showError）", !refresh.includes("toast(") && !refresh.includes("showError("));
  check("0 个时隐藏徽标（文案空 ⇒ hidden）", badge.includes("subagentBadgeText(view)") && badge.includes("slot.hidden = !state.sessionId || !text"));
  check("徽标文案/降级判定在 model.js 纯函数（应用层不另算）", model.includes("export function subagentBadgeText(") && model.includes("export function subagentPanelView(") && badge.includes("subagentBadgeText(view)"));

  // 4) 面板渲染：状态原样 / 失败一行 / 空与无法枚举两种提示
  check("面板用 model.js#subagentPanelView", panel.includes("subagentPanelView(data)"));
  check("无法枚举与暂无子代理两种提示（不画空面板；文案走 subagent.* 键）", panel.includes('t("subagent.panel.unavailable")') && panel.includes('t("subagent.panel.empty")') && panel.includes("renderAgentPanelEmpty("));
  check(
    "状态标识复用主会话 badge（subagentStatusView；不再单独造 agent-row-state/绿点）",
    panel.includes("subagentStatusView(row)") && panel.includes("state.className = status.className") && panel.includes("state.textContent = status.text") &&
      !panel.includes("agent-row-state") && !css.includes(".agent-row-state"),
  );
  check("失败原因只在 failed 时出一行（文案走键表）", panel.includes("if (row.failure)") && panel.includes('t("subagent.failure", { reason: row.failure })'));
  check("字段全覆盖：agent / 时长 / 工具 / 轮次", panel.includes("row.agent") && panel.includes("row.durationText") && panel.includes("row.toolsText") && panel.includes("row.turnsText"));
  check("内容填进来后重新量一次位置", toggle.includes("renderAgentPanel(data)") && toggle.lastIndexOf("openMenuAt(panel, anchor)") > toggle.indexOf("renderAgentPanel(data)"));

  // 5) 会话切换 / 退出登录时清空；点徽标开面板
  check("openSession 先清徽标再拉本会话的", openFn.includes("clearAgentBadge();") && openFn.includes("refreshSubagents({ force: true });"));
  check("logout 清掉徽标", logoutFn.includes("clearAgentBadge();"));
  check("点 #agent-slot 开/收面板", app.includes('$("agent-slot").addEventListener("click", () => toggleAgentPanel($("agent-slot")))'));
  check("#agent-panel 参与锚定菜单的 pointerdown 隔离", app.includes('$("live-menu"), $("agent-panel")'));

  // 6) 样式：徽标与 live-slot 同族、面板小屏不溢出
  check("css 有 .agent-slot 规则", /\.agent-slot\s*\{/.test(css));
  check("css 面板 max-width 用 100vw（小屏不溢出）", /\.agent-panel\s*\{[^}]*max-width:\s*min\([^}]*100vw/.test(css));
  check("css 有 .agent-row-failure 一行规则", /\.agent-row-failure\s*\{[^}]*white-space:\s*nowrap/.test(css));
}

// ---------- subagent-visibility-r1：子代理面板行点开只读子代理页（静态接线；行为面在 test/web-model.mjs / test/web-subagent.mjs） ----------
// dispatch-r4 W3：子代理页加了「列表栏 + 就地换正文」与 steer 缝，本节四条谓词随之收口到新形状
// （意图不变：①面板行点开时把本会话 agents[] 带进层 ②晚到响应按世代号丢弃
//   ③只有一枚轮询定时器、换行与关层都清 ④只读：不发任何 POST 请求）。四条各配旧形状阴性控制（`--selftest`）。
const SUBAGENT_BASE = {
  panels: read("web/panels.js"),
  sub: read("web/subagent.js"),
  html,
  css,
  messages: read("web/messages.js"),
  messageBind: read("web/message-bind.js"),
  scrollAnchor: read("web/scroll-anchor.js"),
};

/**
 * 本节断言对「传入的那份源文本」成立（`--selftest` 里换成旧形状的副本再跑同一套）。
 * @param {{panels:string, sub:string, html:string, css:string, messages:string, messageBind:string, scrollAnchor:string}} src
 * @returns {Array<{name:string, ok:boolean, detail?:string}>}
 */
function subagentChecks(src) {
  const {
    panels: panelsSrc,
    sub: subSrc,
    html: htmlSrc,
    css: cssSrc,
    messages: messagesSrc,
    messageBind: messageBindSrc,
    scrollAnchor: scrollAnchorSrc,
  } = src;
  const results = [];
  const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  // 子代理页里所有 `api(...)` 调用（只读判据要逐条看它们带没带 method）。
  // dispatch-r6 W2 起首参也可能是标识符（steer 发送是 `api(plan.path, …)`）：旧正则只认字面量，
  // 会把那条写请求整条漏掉 ⇒ 只读判据变成无牙 —— 所以把标识符也收进来（见下面「唯一的写请求」）。
  // 复核 P2-2：`await` 前缀**可选**，否则 `void api(…)` / `.then` 链的写请求同样会被静默漏过
  // （下面的 selftest 用一条非 await 的写请求做阴性控制）。
  const subApiCalls =
    subSrc.match(/(?:\bawait\s+)?\bapi\(\s*(?:`[^`]*`|"[^"]*"|'[^']*'|[A-Za-z_$][\w$.]*)[^;]*?\)/gs) ?? [];
  const closeBody = subSrc.slice(subSrc.indexOf("export function closeChildSession("));

  // 1) 行可点：只有解析到子会话文件（childSessionId）的行才可点，null 保持不可点并给 title
  check(
    "面板行有 childSessionId 才可点，且点开时把本会话 agents[] 一起带进层（列表栏要在同层切换）",
    panelsSrc.includes('childSessionId ? " clickable" : " unopenable"') && panelsSrc.includes("openChildSession(raw, rawAgents, caps)"),
  );
  check("不可点子代理行给 title 说明（不静默）", panelsSrc.includes('t("subagent.row.unopenable", { run: row.runId || row.label })') && panelsSrc.includes('setAttribute("aria-disabled", "true")'));
  check("键盘 Enter/Space 与点击走同一条路", panelsSrc.includes("toggleAgentPanel") && /key !== "Enter" && event\.key !== " "/.test(panelsSrc));

  // 2) 只读：页头文案 + 覆盖层结构里没有输入区 + 正文用独立容器
  check("页头写「子代理 · <agent> · <state>」（文案走 subagent.header.titleWithState 键）", subSrc.includes('t("subagent.header.titleWithState", {') && subSrc.includes("agent: header.agent || header.title || t(\"subagent.title\")"));
  check("页头写明只读与续跑途径", htmlSrc.includes('data-i18n="subagent.note.readOnly"') && ZH["subagent.note.readOnly"] === "只读（续跑请在主机上用 subagent_resume）");
  check("覆盖层正文容器独立（不是 #messages）", /id="subagent-view-body"[^>]*class="messages subagent-body"/.test(htmlSrc) && subSrc.includes('$("subagent-view-body")'));
  check("覆盖层里没有 composer / 发送键", !/id="prompt"|id="btn-send"/.test(htmlSrc.slice(htmlSrc.indexOf('id="subagent-view"'), htmlSrc.indexOf("<!-- 会话抽屉"))));

  // 3) 边界：不 import sessions.js / stream.js（不切会话、不为子会话开 SSE），入口名固定
  check("subagent.js 不 import sessions.js（只读旁路，不切会话）", !/from\s+["']\.\/sessions\.js["']/.test(subSrc));
  check("subagent.js 不 import stream.js（只为子会话轮询 history）", !/from\s+["']\.\/stream\.js["']/.test(subSrc));
  check("入口函数名是 openChildSession（gate.sh --lane web 按名判存在）", /export function openChildSession\(/.test(subSrc));
  check("alive 才轮询、间隔 2 s，晚到响应按世代号丢弃", /CHILD_POLL_MS = 2000/.test(subSrc) && subSrc.includes("if (!token.alive || !stillCurrent(token)) return;"));
  check(
    "关闭即停 / 只有一枚轮询定时器（换行与关层都走 clearPoll）",
    subSrc.includes("let pollTimer = 0;") &&
      subSrc.includes("clearTimeout(pollTimer)") &&
      subSrc.includes("if (plan.cancelPoll) clearPoll();") &&
      closeBody.includes("clearPoll();"),
  );
  check("Esc 与「返回父会话」都能关层", subSrc.includes('event.key !== "Escape"') && panelsSrc.includes('$("subagent-view-back").addEventListener("click", closeChildSession)'));
  check("切会话就收掉子代理页（父会话 id 变了）", subSrc.includes("syncChildSession") && panelsSrc.includes("syncChildSession(state.sessionId)"));

  // 4) 样式：覆盖层满屏、可点行/不可点行两态
  check("css 有 .subagent-view 覆盖层", /\.subagent-view\s*\{[^}]*position:\s*fixed/.test(cssSrc));
  check("css 有可点行 hover 与不可点行禁用态", /\.agent-row\.clickable\s*\{[^}]*cursor:\s*pointer/.test(cssSrc) && /\.agent-row\.unopenable\s*\{/.test(cssSrc));

  // 5) 旁路口径不串台：子代理的每轮 meta 不能拿父会话的模型/窗口
  check(
    "renderItemsInto 支持本轮口径覆盖（旁路渲染不认 state.session/state.stats）",
    messagesSrc.includes("let renderOverride = null") &&
      /export function renderItemsInto\(box, items, opts\)/.test(messagesSrc) &&
      messagesSrc.includes("renderOverride ? renderOverride.contextWindow"),
  );
  // 默认路径必须是父会话口径（reviewer 实测过：写成 opts = {} 会让主聊天丢窗口分母 + 首轮多出模型名）。
  check(
    "不传 opts = 父会话口径（主聊天零变化：renderMessages 透传 undefined）",
    /renderOverride = opts\s*\n?\s*\?\s*\{/.test(messagesSrc) &&
      /renderItemsInto\(box, state\.items\);/.test(messagesSrc) &&
      !/export function renderItemsInto\(box, items, opts = \{\}\)/.test(messagesSrc),
  );
  // 只读不变量：子会话历史永远只读（GET、不带 method），唯一的写请求是 dispatch-r6 的 steer，
  // 且它必须走 `steerPlan` 给的 `plan.path`（不在发送处另拼路径）。W3 期这条是「写请求 = 0」，
  // dispatch-r6 W2 收窄成「写请求恰好一条 = steer」，两侧都配阴性控制（`--selftest`）。
  const subWriteCalls = subApiCalls.filter((call) => /method\s*:/.test(call) || /POST/.test(call));
  check(
    "只读：子会话历史仍是 GET，唯一的写请求是 steer（POST 走 steerPlan.path，不另拼路径）",
    subApiCalls.length > 0 &&
      subWriteCalls.length === 1 &&
      subWriteCalls[0].includes("plan.path") &&
      !/history|\/v1\/sessions/.test(subWriteCalls[0]),
    `${subApiCalls.length} 个 api() 调用：${subApiCalls.map((call) => call.slice(0, 40).replace(/\s+/g, " ")).join(" | ")}`,
  );
  check(
    "子代理页传自己的口径（窗口 null + 模型空串 + readOnly），不套父会话",
    subSrc.includes("renderItemsInto(box, items, subagentRenderOpts(")
      && /export function subagentRenderOpts\(input\)/.test(subSrc)
      && subSrc.includes("contextWindow: null,") && subSrc.includes('sessionModel: "",'),
  );
  check("旁路渲染不重建父会话刻度轨道", messagesSrc.includes("if (!renderOverride) progressInvalidate();"));

  // 6) dispatch-r15 W-SUB：只读交互对齐（审计 O1/R1-R5/S1-S4/E2-E4/A1/T3）静态门 + 反向门（审计 §2.2）
  const subViewHtml = htmlSrc.slice(htmlSrc.indexOf('id="subagent-view"'), htmlSrc.indexOf("<!-- 会话抽屉"));
  const bannerBody = subSrc.slice(subSrc.indexOf("function renderErrorBanner("), subSrc.indexOf("function clearErrorBanner("));
  check(
    "O1：userToolDefs 的 rewind 受 readOnly 守卫，只读渲染传 readOnly: true（✎ 写入口不进子代理视图）",
    /export function userToolDefs\(\{ readOnly = false \} = \{\}\)/.test(messagesSrc)
      && /if \(!readOnly\) defs\.push\(\{ act: "rewind"/.test(messagesSrc)
      && messagesSrc.includes("userToolDefs({ readOnly })")
      && messagesSrc.includes("renderOverride?.readOnly === true")
      && /readOnly: true,/.test(subSrc),
  );
  check(
    "R1：子代理容器与主会话共用 bindMessageInteractions（同一条 [data-copy] 代理 + 折叠记忆）",
    /export function bindMessageInteractions\(box,/.test(messageBindSrc)
      && /closest\?\.\("\[data-copy\]"\)/.test(messageBindSrc)
      && messagesSrc.includes('bindMessageInteractions($("messages"),')
      && subSrc.includes('$("subagent-view-body")')
      && subSrc.includes("bindMessageInteractions(box, {"),
  );
  check(
    "R2/R3：子代理折叠记忆在 child:<id>: 键空间，foldedAll 恒 false（不读父会话 processFolded）",
    subSrc.includes("foldKeyPrefix: () => childFoldPrefix(view?.token?.childSessionId)")
      && subSrc.includes("foldedAll: () => false")
      && subSrc.includes("export function childFoldPrefix(childSessionId)")
      && subSrc.includes("return `child:${id}:`")
      && subSrc.includes("foldedAll: false,")
      && !/state\.processFolded\[|\bprocessFoldedNow\b/.test(subSrc),
  );
  check(
    "S3：旁路渲染不进父会话锚通道（patchItem/批闸守卫 + scroll-anchor 只认 #messages）",
    messagesSrc.includes("if (!renderOverride) beginAnchorWrite();")
      && messagesSrc.includes("const batch = !opts;")
      && messagesSrc.includes("if (batch) beginAnchorBatch();")
      && scrollAnchorSrc.includes('const isAnchorBox = (box) => Boolean(box) && box.id === "messages";')
      && scrollAnchorSrc.includes("if (!isAnchorBox(box)) return 0;"),
  );
  check(
    "A1：steer 结果与顶部错误横幅都可播报（role=status + aria-live=polite）",
    /id="subagent-steer-result"[^>]*role="status"[^>]*aria-live="polite"/.test(htmlSrc)
      && /id="subagent-error"[^>]*role="status"[^>]*aria-live="polite"/.test(htmlSrc),
  );
  check(
    "E3：错误落顶部横幅（#subagent-error）不清正文",
    bannerBody.length > 0
      && bannerBody.includes('$("subagent-error")')
      && bannerBody.includes("banner.hidden = false")
      && !bannerBody.includes("subagent-view-body")
      && !subSrc.includes("function renderError(box, err)"),
  );
  check(
    "E4：Esc 只关最内层（capture 监听 + 内层查看器/预览开着时不关子代理层）",
    subSrc.includes("if (innerOverlayOpen()) return;")
      && subSrc.includes('for (const id of ["image-viewer", "attach-preview"])')
      && subSrc.includes('document.addEventListener("keydown", onKeydown, true);'),
  );
  check(
    "R4/S1：页头只读「复制全文」与「↓ 最新」回底键在 #subagent-view 内",
    subViewHtml.includes('id="subagent-copy-all"')
      && subViewHtml.includes('id="subagent-jump-latest"')
      && /class="jump subagent-jump-latest"/.test(subViewHtml),
  );
  check(
    "T3：子代理页文案走 t() 键表（import i18n + 复制全文/错误/下落盘键）",
    subSrc.includes('import { t } from "./i18n.js";')
      && subSrc.includes('t("subagent.copyAll")')
      && subSrc.includes('t("subagent.jumpLatest")')
      && subSrc.includes('t("subagent.child.notPersisted")'),
  );
  check(
    "反向门：子代理页与 #subagent-view 片段不含主会话写入口字面量（审计 §2.2）",
    [
      "startInlineEdit",
      "rewindSessionAt",
      "forkSession",
      "session-prompt",
      "session-abort",
      "/tree ",
      "session-compact",
      "session-name",
      "session-delete",
      'data-act="rewind"',
    ].every((needle) => !subSrc.includes(needle) && !subViewHtml.includes(needle)),
  );
  return results;
}

for (const result of subagentChecks(SUBAGENT_BASE)) check(result.name, result.ok, result.detail);

// W3 阴性控制：四条谓词各自把实现改回旧形状 ⇒ 必红（替换未命中源码也计 FAIL，不假绿）。
if (process.argv.includes("--selftest")) {
  const controls = [
    {
      field: "panels",
      needle: "面板行有 childSessionId 才可点",
      mutate: (text) => text.replace("openChildSession(raw, rawAgents, caps)", "openChildSession(raw)"),
    },
    {
      field: "sub",
      needle: "晚到响应按世代号丢弃",
      mutate: (text) =>
        text.replace(
          "if (!token.alive || !stillCurrent(token)) return;",
          "if (!token.alive || opened !== token) return;",
        ),
    },
    {
      field: "sub",
      needle: "只有一枚轮询定时器",
      mutate: (text) =>
        text
          .replace("  if (plan.cancelPoll) clearPoll();", "  // 旧形状：换行不清旧轮询")
          .replace("export function closeChildSession() {\n  clearPoll();", "export function closeChildSession() {"),
    },
    {
      field: "sub",
      needle: "唯一的写请求是 steer",
      mutate: (text) =>
        text.replace(
          "?limit=${CHILD_HISTORY_LIMIT}`,\n",
          "?limit=${CHILD_HISTORY_LIMIT}`, { method: \"POST\", body: {} },\n",
        ),
    },
    {
      // 复核 P2-2：正则把 `await` 当前缀时，非 await 写法的旁路写请求会静默漏过（"""谓词无牙"""）。
      // 往文件尾巴塞一条 `void api(...{method:"POST"}...)`：正则放宽后才数到 2 条写请求 ⇒ 必红；
      // 旧正则只会数到 1 条 ⇒ 这条控制就是「放宽有效」的证明（替换未命中不计绿）。
      field: "sub",
      needle: "唯一的写请求是 steer",
      label: "唯一的写请求是 steer（非 await 写法也抓得住）",
      mutate: (text) => `${text}\nvoid api("/v1/sessions/zzz/steer", { method: "POST", body: {} });\n`,
    },
    // dispatch-r15 W-SUB：只读交互对齐 + 反向门各配一条旧形状阴性控制（每条都必须变红）
    {
      field: "sub",
      needle: "O1：userToolDefs 的 rewind 受 readOnly 守卫",
      label: "O1：子代理不再传 readOnly（✎ 写入口回归）",
      mutate: (text) => text.replace("    readOnly: true,", "    readOnly: false,"),
    },
    {
      field: "sub",
      needle: "R1：子代理容器与主会话共用 bindMessageInteractions",
      label: "R1：子代理容器不绑共用复制代理",
      mutate: (text) => text.replace("    bindMessageInteractions(box, {", "    // 旧形状：不绑代理\n    void ({"),
    },
    {
      field: "messages",
      needle: "S3：旁路渲染不进父会话锚通道",
      label: "S3：删 beginAnchorWrite 守卫",
      mutate: (text) => text.replace("  if (!renderOverride) beginAnchorWrite();", "  beginAnchorWrite();"),
    },
    {
      field: "html",
      needle: "A1：steer 结果与顶部错误横幅都可播报",
      label: "A1：去掉 steer 结果的 aria-live",
      mutate: (text) =>
        text.replace(
          'id="subagent-steer-result" class="subagent-steer-result hint small" role="status" aria-live="polite" hidden',
          'id="subagent-steer-result" class="subagent-steer-result hint small" hidden',
        ),
    },
    {
      field: "sub",
      needle: "E3：错误落顶部横幅（#subagent-error）不清正文",
      label: "E3：错误横幅改回清空正文",
      mutate: (text) =>
        text.replace(
          'function renderErrorBanner(err) {\n  const banner = $("subagent-error");',
          'function renderErrorBanner(err) {\n  $("subagent-view-body").textContent = "";\n  const banner = $("subagent-error");',
        ),
    },
    {
      field: "sub",
      needle: "E4：Esc 只关最内层",
      label: "E4：Esc 不再先让内层消费",
      mutate: (text) => text.replace("  if (innerOverlayOpen()) return;", "  // 旧形状：不看内层"),
    },
    {
      field: "sub",
      needle: "反向门：子代理页与 #subagent-view 片段不含主会话写入口",
      label: "反向门：往子代理页塞 rewindSessionAt",
      mutate: (text) => `${text}\nconst __bad = "rewindSessionAt";\n`,
    },
  ];
  for (const control of controls) {
    const mutated = control.mutate(SUBAGENT_BASE[control.field]);
    const applied = mutated !== SUBAGENT_BASE[control.field];
    const results = subagentChecks({ ...SUBAGENT_BASE, [control.field]: mutated });
    const target = results.find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：W3 子代理页 ${control.label ?? control.needle}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}

// ---------- peek-mode-r1：非 live 不连 SSE / 只读提示行 / 发送即接管（静态接线；行为面在 test/web-model.mjs） ----------
{
  const sessionsSrc = read("web/sessions.js");
  const composerSrc = read("web/composer.js");
  const modelSrc = read("web/model.js");
  const openFn = sessionsSrc.slice(sessionsSrc.indexOf("export async function openSession("), sessionsSrc.indexOf("export function bindSessions("));
  const peekFn = sessionsSrc.slice(sessionsSrc.indexOf("export function applyPeek("), sessionsSrc.indexOf("export function becomeLive("));

  // 1) 纯函数在 model.js，应用层不另写一套判定
  check("peekState 在 model.js（可 node 单测）", /export function peekState\(detail\)/.test(modelSrc) && sessionsSrc.includes('peekState'));

  // 2) openSession：先拿 detail 再决定连不连，不许无脑 connectStream
  check(
    "openSession 先取 GET /v1/sessions/:id（detail）",
    openFn.includes("api(`/v1/sessions/${id}`)") || openFn.includes('api(endpointPath("session-detail", { id }))'),
  );
  check("openSession 里没有裸 connectStream()（只能经 applyPeek 判 follow）", !/^\s*connectStream\(\);/m.test(openFn) && openFn.includes("applyPeek(peek)"));
  check(
    "openSession 清折叠态内存表（web-fix-r2 P7b；复核 P2-5：切会话不把旧展开态带过去）",
    openFn.includes("clearFoldMemory();") && /import \{[^}]*clearFoldMemory[^}]*\} from "\.\/fold-memory\.js"/.test(sessionsSrc),
  );
  check("peek 与历史并行（detailPromise 在历史 await 之前起）", openFn.indexOf("const peekPromise = api(") < openFn.indexOf("const hist = await api("));
  check(
    "detail 取不到不连也不报错（catch ⇒ null ⇒ 不连）",
    /const peekPromise = api\((?:`\/v1\/sessions\/\$\{id\}`|endpointPath\("session-detail", \{ id \}\))\)[\s\S]{0,120}=> null,\s*\n\s*\);/.test(openFn),
  );
  check("切会话后不落过期回包（state.sessionId === id）", openFn.includes("if (state.sessionId === id && state.claimedFor !== id) applyPeek(peek);"));
  // 复核 Finding-1：窗口内「发送即接管」过的会话不能被晚到的 peek 快照回滚（stopStream + 误弹「已接管」）
  check("已接管（claimedFor）就跳过晚到的 peek 结论", openFn.includes("state.claimedFor !== id"));
  check("becomeLive 记 claimedFor（与安卓 claimedLive 同口径）", /state\.claimedFor = state\.sessionId;/.test(sessionsSrc));
  check("切会话清 claimedFor（同一 id 切回来也要重新判）", openFn.includes("state.claimedFor = null;"));
  check("applyPeek：follow 才 connectStream，否则 stopStream", peekFn.includes("if (peek?.follow) {") && peekFn.includes("if (!state.stream) connectStream();") && peekFn.includes("stopStream();"));
  // P1（复核）：桌面活写者（mode:owner）必须 follow（attach 零 spawn），只有 mode:viewer 才不连
  check("peekState：follow = live 或 活桌面写者（mode:owner）；mode:viewer 不 follow",
    /const desktopAttach = viewer\?\.alive === true && viewer\.mode === "owner";/.test(modelSrc)
    && /const follow = live \|\| desktopAttach;/.test(modelSrc));
  check("applyPeek 记 state.peeking（不是 follow 才算「只读打开中」）", peekFn.includes("state.peeking = !peek?.follow;"));
  check("applyPeek 记 state.attachReadOnly（仅桌面 owner attach 才为 true；idle/viewer 允许回退）", peekFn.includes("state.attachReadOnly = peek?.attachReadOnly === true") && read("web/state.js").includes("attachReadOnly: false"));
  // attach-relay-rewind：session.relay 解析 + attachRewind 门控接线（模型层判定 / applyPeek / picker / inline / dialogs）
  check("peekState 解析 session.relay（兼容 detail.relay）：connected 严格 true + ops 过滤字符串 + rewind 交集",
    /const nestedRelay = detail\?\.session/.test(modelSrc) &&
      /const topRelay = detail\?\.relay;/.test(modelSrc) &&
      /const relayConnected = relayRaw\?\.connected === true;/.test(modelSrc) &&
      /Array\.isArray\(relayRaw\?\.ops\) \? relayRaw\.ops\.filter\(\(op\) => typeof op === "string"\) : \[\]/.test(modelSrc) &&
      /const relayRewind = relayConnected && relayOps\.includes\("rewind"\);/.test(modelSrc) &&
      /const attachReadOnly = !live && desktopAttach && !relayRewind;/.test(modelSrc) &&
      /attachRelay: \{ connected: relayConnected, ops: relayOps, rewind: relayRewind \}/.test(modelSrc));
  check("applyPeek 记 state.attachRewind（缺省 false；becomeLive/切会话复位）",
    peekFn.includes("state.attachRewind = peek?.attachRewind === true") &&
      read("web/state.js").includes("attachRewind: false") &&
      /applyPeek\(\{ live: true,[^}]*attachRewind: false/.test(sessionsSrc));
  check("attach-rewind 接线：rewind-picker/rewind-entry 把 attachRewind 传进 rewindConfirmPlan；inline-edit/dialogs 按 attachRewind 跳过前置 abort 且非 attach 仍 abort",
    (read("web/rewind-picker.js").match(/attachRewind: state\.attachRewind === true/g) ?? []).length >= 2 &&
      read("web/rewind-entry.js").includes("attachRewind,") &&
      read("web/rewind-points.js").includes("if (streaming && !attachRewind) return { action: \"blocked\", messageKey: \"rewind.confirmBusy\" };") &&
      (read("web/inline-edit.js").match(/attachRewind: state\.attachRewind === true/g) ?? []).length >= 2 &&
      read("web/dialogs.js").includes("if (state.streaming === true && state.attachRewind !== true) {"));
  check("applyPeek 幂等：已有流不再起第二条（两路 SSE 会让 seq 去重见双源）", peekFn.includes("if (!state.stream) connectStream();") && !/if \(peek\?\.live\) connectStream\(\);/.test(peekFn));
  check("切会话先清旧流与旧提示", /setStreamingUi\(false\);\s*\n\s*\/\/[^\n]*\n\s*state\.claimedFor = null;\s*\n\s*applyPeek\(null\);/.test(sessionsSrc));

  // 3) 提示行（web-fix-r2 P7）：长文案不能跟着浮 ⇒ 搬出 `#jump-row`，住 footer.composer 内一条流内行；
  // 与 ↓ 最新**不得同容器**（判据从「在 D 条内同排」改成「在 composer 内且不在 D 条内」，空串 hidden）。
  check(
    "index.html：#peek-note 在 footer.composer 内（流内行，空串 hidden）",
    /<footer class="composer">(?:[\s\S]*?)<p id="peek-note" class="peek-note" hidden><\/p>(?:[\s\S]*?)<\/footer>/.test(html),
  );
  check("applyPeek 落文案：空串就 hidden", peekFn.includes("note.textContent = peek?.note") && peekFn.includes("note.hidden = !peek?.note"));
  check("css 有 .peek-note 规则", /\.peek-note\s*\{[^}]*font-size:\s*12px/.test(css));

  // 4) 发送即接管：claimed:true ⇒ toast + 切回 live；409 session_locked 不自吞
  check("composer：响应 claimed:true ⇒ toast「已接管」+ becomeLive()", /if \(data\?\.claimed === true\) \{\s*\n\s*if \(state\.peeking\) toast\(t\("composer\.claimed"\)\);\s*\n\s*becomeLive\(\);/.test(composerSrc));
  // 复核 P2：服务端每一条成功 prompt 都回 claimed:true ⇒ toast 必须只在本端「只读打开中」时弹一次
  check("composer：claimed 的 toast 有 state.peeking 守卫（不然每条消息都弹假「已接管」）",
    /if \(data\?\.claimed === true\) \{\s*\n\s*if \(state\.peeking\) toast/.test(composerSrc));
  check("claimed 分支只在成功响应上（在 await api(prompt) 之后、catch 之前）", (() => {
    const post = Math.max(composerSrc.indexOf("/prompt`"), composerSrc.indexOf('endpointPath("session-prompt"'));
    const branch = composerSrc.indexOf("data?.claimed === true");
    const catchAt = composerSrc.indexOf('toast(t("composer.sendFailed"');
    return post > 0 && branch > post && catchAt > branch;
  })());
  check("composer 从 sessions.js 引入 becomeLive", /import \{[^}]*becomeLive[^}]*\} from "\.\/sessions\.js"/.test(composerSrc));
  check(
    "发送路径只有一处 prompt POST（再开第二条就红）",
    (composerSrc.match(/endpointPath\("session-prompt"|\/v1\/sessions\/\$\{[^}]+\}\/prompt/g) ?? []).length === 1,
  );
  check("becomeLive 重新接流（接流走 applyPeek 同一条路）", sessionsSrc.includes("export function becomeLive()") && sessionsSrc.slice(sessionsSrc.indexOf("export function becomeLive(")).includes('follow: true'));
  check("409 session_locked 不被吞（发送错误仍是 toast 发送失败）", composerSrc.includes('toast(t("composer.sendFailed"') && composerSrc.includes("tError(err)"));

  // 7) 抽屉搜索纳入工作区（2026-12-13 用户报「搜 netease 没有匹配的会话」）：工作区名/路径也参与，
  //    且只有「会话命中 + 工作区命中」都空才出空态；搜索态不得污染组序。
  check("抽屉搜索分支纳入工作区命中（workspaceHitGroups(state.workspaces, …)）", /workspaceHitGroups\(state\.workspaces, needle,/.test(read("web/drawer.js")));
  check("空态条件 = 会话与工作区（普通/不活跃段）都没命中（!filtered.length && !activeGroups.length && !inactiveTotal）", /!filtered\.length && !activeGroups\.length && !inactiveTotal/.test(read("web/drawer.js")));
  check("搜索态不记 workspaceOrder（否则清空搜索后组序会抖）", /if \(!searching\) state\.workspaceOrder = visiblePaths/.test(read("web/drawer.js")));

  // 6) 删除会话（2026-12-13 用户报「删了列表还有它」）：本地先摘行 + 检查 file 字段
  check("deleteSession 本地摘除该行（state.sessions 过滤，不等下一次 refetch）", /state\.sessions = state\.sessions\.filter\(\(row\) => row\?\.id !== id\)/.test(read("web/actions.js")));
  check("deleteSession 检查 DELETE 响应的 file 字段（file:false 不许报「已删除」）", /fileDeleted = res\?\.file !== false/.test(read("web/actions.js")));
  check("pruneSessionRow 同减 sessionTotal（否则「加载更早（40/1200）」长期偏 1）", /state\.sessionTotal = Math\.max\(0, \(state\.sessionTotal \?\? before\) - 1\)/.test(read("web/actions.js")));

  // 5) 不碰渲染链路（本条车道不重写 #messages）
  check("openSession 不重建 #messages 渲染链路（无 renderItemsInto/新渲染入口）", !openFn.includes("renderItemsInto") && openFn.includes("renderMessages();"));
}

// ---------- WT 顶栏瘦身（2026-12-13 用户报项） ----------
// 用户原话：「把顶栏重复的按钮移除，比如分叉回滚——他们应该只在每一个调用的末尾出现，更加直观
// 且客户端统一。并且顶栏的导出/分享语义功能重复，建议收起到三个点的拓展功能。」
// 判据：顶栏会话条只剩本会话级的键；分叉/回滚只在每轮回答末尾那行（与安卓 TurnActions 同口径）；
// 导出/分享只留 ⋮ 里一条入口。同 WJ：下面这组能接受任意一份源文本，--selftest 换成旧形状再跑（必红）。
function wtChecks({ html, css, actions, messages }) {
  const results = [];
  const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });
  const slice = (text, open, close = "</div>") => {
    const from = text.indexOf(open);
    const to = from >= 0 ? text.indexOf(close, from) : -1;
    return from >= 0 && to > from ? text.slice(from, to) : "";
  };
  const barHtml = slice(html, '<div id="session-actions"');
  const menuHtml = slice(html, '<div id="menu"');
  const barIds = [...barHtml.matchAll(/<button id="([^"]+)"/g)].map((m) => m[1]);
  const menuIds = [...menuHtml.matchAll(/<button id="([^"]+)"/g)].map((m) => m[1]);
  const defsFrom = messages.indexOf("function turnActionDefs() {");
  const defsTo = defsFrom >= 0 ? messages.indexOf("];", defsFrom) : -1;
  const defsBody = defsFrom >= 0 && defsTo > defsFrom ? messages.slice(defsFrom, defsTo) : "";
  const defActs = [...defsBody.matchAll(/\{ act: "([a-z]+)"/g)].map((m) => m[1]);

  // ① 顶栏会话条：只剩本会话级两键；分叉/回滚/导出/分享都不再常驻
  check(
    "顶栏会话条只剩本会话级两键（压缩 / 用量）",
    barIds.length === 2 && barIds.every((id) => id === "act-compact" || id === "act-usage"),
    `bar=[${barIds.join(",")}]`,
  );
  check(
    "顶栏会话条不再常驻分叉/回滚（它们只在每轮末尾）",
    !/id="act-(fork|rewind)"/.test(barHtml) && !/\$\("act-(fork|rewind)"\)/.test(actions),
  );
  check("顶栏会话条不再有导出/分享键", !/id="act-(export|share)"/.test(barHtml) && !/\$\("act-(export|share)"\)/.test(actions));

  // ② 导出/分享：⋮ 里正好一条入口，且确实接在「导出 HTML → 系统分享 → 下载」那条链上
  const exportEntries = menuIds.filter((id) => /export|share/.test(id));
  check(
    "导出/分享收敛为 ⋮ 里一条入口（不重复两颗）",
    exportEntries.length === 1 && exportEntries[0] === "btn-export" && menuHtml.includes('data-i18n="menu.exportShare"') && ZH["menu.exportShare"] === "导出 / 分享…" && ZH["menu.exportMd"].includes("含工具") && ZH["menu.exportTxt"].includes("不含工具"),
    `menu export entries=[${exportEntries.join(",")}]`,
  );
  check(
    "这条入口接在 shareSession（HTML → Web Share → 降级下载）",
    /\$\("btn-export"\)\.addEventListener/.test(actions) && actions.includes("openExportFormatMenu($(\"btn-export\"), (format) => shareSession(state.sessionId, format))"),
  );

  // ③ 每轮回答末尾的操作条：五键齐全，键序与安卓 ReplyQuickActions 同表
  check(
    "每轮回答末尾有操作条（复制/朗读/用量/分叉/回滚 五键）",
    ["copy", "speak", "usage", "fork", "rewind"].every((act) => defActs.includes(act)) && defActs.length === 5,
    `defs=[${defActs.join(",")}]`,
  );
  check(
    "键序与安卓同表（复制 / 朗读 / 用量 / 分叉 / 回滚）",
    defActs.join(",") === "copy,speak,usage,fork,rewind",
    `defs=[${defActs.join(",")}]`,
  );
  check(
    "操作行挂在回答元素尾部（turn-actions，宿主由 turnTails 算）",
    messages.includes('row.className = "turn-actions"') && messages.includes("item.el.append(row);") && messages.includes("turnTails(state.items, { streaming: state.streaming })"),
  );
  check("分叉/回滚只在这一轮有 user 消息时出现（安卓 canFork/rollbackEntryId 同口径）", messages.includes("fork.hidden = !tail.user;") && messages.includes("rewind.hidden = !tail.user;"));
  check("CSS 保留每轮操作条样式（.turn-actions）", /(?:^|\n)\.turn-actions\s*\{/.test(css) && /\.turn-actions button\s*\{/.test(css));

  // ④ 能力没丢（web-pin-menu-r1 U2）：内容级操作移到会话内入口（顶栏 ⋯ + 顶栏会话条），列表 ⋮ 只留列表级
  const listMenuHtml = slice(html, '<div id="session-menu"');
  check(
    "内容级操作在会话内入口（⋯：复制为新分支/导出分享/压缩前历史；会话条：压缩上下文）",
    ["btn-session-fork", "btn-export", "btn-open-entries"].every((id) => menuHtml.includes(`id="${id}"`)) &&
      ["btn-session-fork", "btn-export", "btn-open-entries"].every((id) => actions.includes(`$("${id}").addEventListener`)) &&
      menuHtml.includes('data-i18n="sessionMenu.fork"') && menuHtml.includes('data-i18n="entries.title"') &&
      barHtml.includes('id="act-compact"'),
  );
  check(
    "列表 ⋮ 不再有内容级操作（只留重命名/删除/回收槽位/多选/固定）",
    !["btn-session-fork", "btn-session-export", "btn-session-share", "btn-session-compact", "btn-open-entries"]
      .some((id) => listMenuHtml.includes(`id="${id}"`)) &&
      listMenuHtml.includes('id="btn-session-rename"') && listMenuHtml.includes('id="btn-session-delete"') &&
      listMenuHtml.includes('id="btn-select-sessions"') && listMenuHtml.includes('id="btn-pin-session"'),
  );
  return results;
}

const WT_BASE = {
  html,
  css,
  actions: read("web/actions.js"),
  messages: read("web/messages.js") + "\n" + read("web/turn-actions.js"),
};
for (const result of wtChecks(WT_BASE)) check(result.name, result.ok, result.detail);

// ---------- 21) 跳转行 / 原生滚动条 / 「↑ 最早」显隐（WJ） ----------
// 用户 2026-12-13 三条报项：①「↑ 最早」点一次就消失，必须切会话才回来；②两颗按钮固定在位，
// 正文一长就遮挡输入区；③最右侧除自绘进度轨外还有一条原生细滚动条。
// 下面这组断言能接受「任意一份源文本」，--selftest 里换成旧形状的源再跑同一份（必红）。
function wjChecks({ css, html, app, modelView, modelJs }) {
  const results = [];
  const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });

  // ② 真悬浮（web-fix-r2 P7）：`.jump-row` 允许 position:absolute（零高浮层），所有 `.jump*` 禁 position:fixed
  const jumpRules = css.match(/(?:^|\n)\.jump[\w-]*(?:\s*:[^{]+)?\s*\{[^}]*\}/g) ?? [];
  check(
    "跳转行容器禁 position:fixed（.jump* 规则无 fixed）；`.jump-row` 为 absolute 零高浮层",
    jumpRules.length >= 2
      && jumpRules.every((rule) => !/position\s*:\s*fixed/.test(rule))
      && /\.jump-row\s*\{[^}]*position:\s*absolute/.test(css)
      && /\.jump-row\s*\{[^}]*height:\s*0/.test(css),
    `${jumpRules.length} 条 .jump* 规则`,
  );

  // ② 两条整条各占一个槽位（client-intent-r1 §2 R1）：上意图在消息区**之上**、下意图在消息区之下
  const rowAt = html.indexOf('id="jump-row"');
  const rowClose = rowAt >= 0 ? html.indexOf("</div>", rowAt) : -1;
  const rowHtml = rowAt >= 0 && rowClose > rowAt ? html.slice(rowAt, rowClose) : "";
  const oldestRowAt = html.indexOf('id="jump-oldest-row"');
  const oldestRowClose = oldestRowAt >= 0 ? html.indexOf("</div>", oldestRowAt) : -1;
  const oldestRowHtml = oldestRowAt >= 0 && oldestRowClose > oldestRowAt ? html.slice(oldestRowAt, oldestRowClose) : "";
  const messagesAt = html.indexOf('<main id="messages"');
  check(
    "#jump-row 是 I-2 宿主槽位（D 条只剩 ↓ 最新），位置仍在 #messages 与 composer 之间",
    /<div id="jump-row" class="jump-row">/.test(html)
      && rowHtml.includes('id="btn-jump"')
      && !rowHtml.includes('id="peek-note"')
      && !rowHtml.includes('id="btn-jump-oldest"')
      && messagesAt >= 0 && messagesAt < rowAt
      && rowAt < html.indexOf('<footer class="composer">'),
  );
  check(
    "提示行已搬出 #jump-row（不得与 ↓ 最新胶囊同容器，长文案不跟着浮）",
    (() => {
      const rowEnd = rowAt >= 0 ? html.indexOf("</div>", rowAt) : -1;
      const at = html.indexOf('id="peek-note"');
      const inRow = rowAt >= 0 && rowEnd > rowAt && at > rowAt && at < rowEnd;
      const from = html.indexOf('<footer class="composer">');
      const to = html.indexOf("</footer>");
      return at > 0 && !inRow && from > 0 && at > from && at < to;
    })(),
  );
  check(
    "I-1 「↑ 最早」的宿主整条 #jump-oldest-row 在 #messages **之前**（槽位不动、真悬浮）且与「加载更早」同条",
    /<div id="jump-oldest-row" class="jump-row jump-oldest-row">/.test(html)
      && oldestRowHtml.includes('id="btn-jump-oldest"')
      && oldestRowHtml.includes('id="btn-load-history"')
      && !oldestRowHtml.includes('id="btn-jump"')
      && oldestRowAt >= 0 && messagesAt >= 0 && oldestRowAt < messagesAt,
  );
  // web-layout-r1 §2 B/D：两条都是「两件一条」，行容器自己不 hidden —— 两件都 hidden 时行高才是 0
  // （行容器一旦留 hidden 开关，就会与子元素各自判据两套开关互相同步，`#peek-note` 还会被行盖掉）。
  check(
    "合并后的 B/D 两条都没有 hidden 开关（行不折叠自己，纵向占位由子元素决定）",
    /<div id="jump-row" class="jump-row">/.test(html)
      && /<div id="jump-oldest-row" class="jump-row jump-oldest-row">/.test(html)
      && !app.includes('$("jump-row").hidden')
      && !app.includes('$("jump-oldest-row").hidden'),
  );
  const oldestRowRule = css.match(/(?:^|\n)\.jump-oldest-row\s*\{[^}]*\}/)?.[0] ?? "";
  check(
    "I-1 槽位钉新形态：行容器零高真悬浮（.jump-row absolute + height:0；.jump-oldest-row 不 fixed/static）",
    oldestRowRule.length > 0
      && !/position\s*:\s*(?:fixed|static)/.test(oldestRowRule)
      && /\.jump-row\s*\{[^}]*position:\s*absolute/.test(css)
      && /\.jump-row\s*\{[^}]*height:\s*0/.test(css),
  );
  check(
    "两条行容器都不许 position:static（新形态是 absolute 零高浮层，不是流内整条）",
    /\.jump-row\s*\{[^}]*position:\s*absolute/.test(css)
      && !/\.jump-row\s*\{[^}]*position:\s*static/.test(css)
      && !/\.jump-oldest-row\s*\{[^}]*position:\s*static/.test(css),
  );
  /** 元素块内部首行（去掉开标签后第一个非空行）：标记必须落在这个位置（INTENT.md §4）。 */
  const innerFirstLine = (slice) => {
    const afterOpen = slice.indexOf(">") >= 0 ? slice.slice(slice.indexOf(">") + 1) : "";
    return afterOpen.split("\n").map((line) => line.trim()).filter(Boolean)[0] ?? "";
  };
  check("I-1 标记 `<!-- intent:I-1 -->` 在 #jump-oldest-row 内部首行", innerFirstLine(oldestRowHtml) === "<!-- intent:I-1 -->");
  check("I-2 标记 `<!-- intent:I-2 -->` 在 #jump-row 内部首行", innerFirstLine(rowHtml) === "<!-- intent:I-2 -->");
  // X18（android 0.52.0 同表）：跳转双键按最近一次真实滚动方向显示，贴底/跟随中/未滚动一律收起
  const criterionFrom = modelView.indexOf("export function jumpControlsVisibility(");
  const criterionTo = criterionFrom < 0 ? -1 : modelView.indexOf("\n}\n", criterionFrom);
  const criterionBody = criterionFrom < 0 || criterionTo < 0 ? "" : modelView.slice(criterionFrom, criterionTo);
  check(
    "X18 判据（同 android 0.52.0）：jumpControlsVisibility = away && direction（上滚只弹最早、下滚只弹最新）",
    /jumpControlsVisibility\(input = \{\}\)/.test(criterionBody)
      && /const away = !following && !atBottom;/.test(criterionBody)
      && /showOldest: away && direction === "older"/.test(criterionBody)
      && /showLatest: away && direction === "newer"/.test(criterionBody),
  );

  // ③ 原生滚动条隐掉，自绘进度轨保留
  const messagesIdRule = css.match(/#messages\s*\{[^}]*\}/)?.[0] ?? "";
  check(
    "#messages 隐藏原生滚动条（scrollbar-width:none + ::-webkit-scrollbar）",
    /scrollbar-width:\s*none/.test(messagesIdRule) && /#messages::-webkit-scrollbar\s*\{[^}]*display:\s*none/.test(css),
  );
  check("自绘进度轨仍在（.scroll-progress-track 基础规则）", /(?:^|\n)\.scroll-progress-track\s*\{/.test(css));

  // ① 显隐走纯函数，并在滚动监听里合帧重算
  const listener = app.slice(
    app.indexOf('$("messages").addEventListener("scroll"'),
    app.indexOf('$("act-usage").addEventListener'),
  );
  check(
    "滚动监听合帧调 scheduleJumpRow（不在事件里直接写「↑ 最早」）",
    listener.includes("scheduleJumpRow();") && !listener.includes('$("btn-jump-oldest")'),
  );
  const scheduleBody = app.slice(
    app.indexOf("export function scheduleJumpRow("),
    app.indexOf("export function refreshJumpRow("),
  );
  check(
    "scheduleJumpRow 用 requestAnimationFrame 合帧（不每帧写 DOM）",
    scheduleBody.includes("requestAnimationFrame(") && scheduleBody.includes("refreshJumpRow()"),
  );
  const refreshBody = app.slice(
    app.indexOf("export function refreshJumpRow("),
    app.indexOf("export function refreshJumpRow(") + 1400,
  );
  check(
    "refreshJumpRow 走纯函数 jumpControlsVisibility（following/atBottom/direction 三入参），只写两颗按钮的 hidden（行容器不折叠自己）",
    refreshBody.includes("jumpControlsVisibility({")
      && refreshBody.includes("atBottom: isPinned(box)")
      && refreshBody.includes("direction: state.jumpDirection")
      && refreshBody.includes('$("btn-jump-oldest")')
      && refreshBody.includes('$("btn-jump")')
      && !refreshBody.includes('$("jump-oldest-row").hidden')
      && !refreshBody.includes('$("jump-row").hidden'),
  );
  const renderMoreBody = app.slice(
    app.indexOf("export function renderHistoryMore("),
    app.indexOf("export function captureScrollAnchor("),
  );
  check("renderHistoryMore 也刷一次 #jump-row（渲染路径即时同步）", renderMoreBody.includes("refreshJumpRow();"));

  // ① 纯函数本身住在 model 层，并可从 model.js 取到（timeline / jump-row 从这里 import）
  check(
    "纯函数 jumpControlsVisibility / jumpDirectionAfter / viewportInExpandedProcessMiddle 定义在 model-view.js；前两键由 model.js 再导出（X18）",
    /export function jumpControlsVisibility\(/.test(modelView)
      && /export function jumpDirectionAfter\(/.test(modelView)
      && /export function viewportInExpandedProcessMiddle\(/.test(modelView)
      && /export function collapseRunVisibility\(turnHasExpandedGroup, viewportInProcessMiddle\)/.test(modelView)
      && modelJs.includes("jumpControlsVisibility")
      && modelJs.includes("jumpDirectionAfter"),
  );
  return results;
}

const WJ_BASE = { css, html, app, modelView: read("web/model-view.js"), modelJs: read("web/model.js") };
for (const result of wjChecks(WJ_BASE)) check(result.name, result.ok, result.detail);

// 阴性控制：每条断言把对应实现改回旧形状 ⇒ 必红。
// 变换只改一个源文件；若替换文本已不存在（源码形状变了），直接判 SELFTEST FAIL 而不假绿。
if (process.argv.includes("--selftest")) {
  const controls = [
    {
      field: "css",
      needle: "跳转行容器禁 position:fixed",
      mutate: (text) => text.replace(".jump {", ".jump {\n  position: fixed;"),
    },
    {
      field: "html",
      needle: "#jump-row 是 I-2 宿主槽位",
      // 旧形状：底部条没有 id（`#jump-row` 这个槽位不存在）
      mutate: (text) => text.replace('<div id="jump-row" class="jump-row">', '<div class="jump-row">'),
    },
    {
      field: "html",
      needle: "I-1 「↑ 最早」的宿主整条",
      // 阴性控制（client-intent-r1 §4 a）：`↑ 最早` 搬回 `#jump-row` = 顶部整条没了（上意图贴底）
      mutate: (text) =>
        text.replace(
          /      <div id="jump-oldest-row"[\s\S]*?<\/div>\n      <\/div>\n\n/,
          "",
        ),
    },
    {
      field: "html",
      needle: "#jump-row 是 I-2 宿主槽位",
      // 旧形状：两颗按钮又共用一个底部整条（上意图贴底）
      mutate: (text) =>
        text.replace(
          '<button id="btn-jump" class="jump" type="button" data-i18n="jump.latest" hidden></button>\n',
          '<button id="btn-jump" class="jump" type="button" data-i18n="jump.latest" hidden></button>\n        <button id="btn-jump-oldest" class="jump jump-oldest" type="button" data-i18n="jump.oldest" hidden></button>\n',
        ),
    },
    {
      field: "html",
      needle: "提示行已搬出 #jump-row",
      // 旧形状（web-layout-r1 §2 D）：只读提示塞回 `#jump-row`，与 ↓ 最新胶囊同容器
      mutate: (text) =>
        text
          .replace('        <p id="peek-note" class="peek-note" hidden></p>\n', "")
          .replace(
            '<div id="jump-row" class="jump-row">\n        <!-- intent:I-2 -->\n        <button id="btn-jump"',
            '<div id="jump-row" class="jump-row">\n        <!-- intent:I-2 -->\n        <p id="peek-note" class="peek-note" hidden></p>\n        <button id="btn-jump"',
          ),
    },
    {
      field: "css",
      needle: "I-1 槽位钉新形态",
      // 旧形状：行容器改回 position:static（占位横条回来了）
      mutate: (text) => text.replace(".jump-row {\n  position: absolute;", ".jump-row {\n  position: static;"),
    },
    {
      field: "html",
      needle: "I-1 标记",
      mutate: (text) => text.replace("        <!-- intent:I-1 -->\n", ""),
    },
    {
      field: "modelView",
      needle: "X18 判据",
      // 阴性控制（§4 c）：判据丢掉方向（离开贴底就两键都弹）
      mutate: (text) => text.replace('showOldest: away && direction === "older",', "showOldest: away,"),
    },
    {
      field: "css",
      needle: "#messages 隐藏原生滚动条",
      mutate: (text) => text.replace("#messages::-webkit-scrollbar {", "#messages-legacy::-webkit-scrollbar {"),
    },
    {
      field: "css",
      needle: "自绘进度轨仍在",
      mutate: (text) => text.replace(".scroll-progress-track {", ".scroll-progress-track-legacy {"),
    },
    {
      field: "app",
      needle: "滚动监听合帧调 scheduleJumpRow",
      mutate: (text) => text.replace("scheduleJumpRow();", '$("btn-jump-oldest").hidden = true;'),
    },
    {
      field: "app",
      needle: "scheduleJumpRow 用 requestAnimationFrame 合帧",
      mutate: (text) => text.replace("frame = requestAnimationFrame(() => {", "frame = (() => {"),
    },
    {
      field: "app",
      needle: "refreshJumpRow 走纯函数 jumpControlsVisibility",
      mutate: (text) => text.replace("direction: state.jumpDirection,", 'direction: "none",'),
    },
    {
      field: "app",
      needle: "只写两颗按钮的 hidden",
      // 旧形状：行容器自己也有 hidden 开关，并与子元素判据同步（web-layout-r1 §2 B/D 合并前的样子）
      mutate: (text) =>
        text.replace(
          "    if (oldest.disabled !== disabled) oldest.disabled = disabled;",
          '    if (oldest.disabled !== disabled) oldest.disabled = disabled;\n    $("jump-oldest-row").hidden = oldest.hidden;\n    $("jump-row").hidden = $("btn-jump").hidden;',
        ),
    },
    {
      field: "app",
      needle: "renderHistoryMore 也刷一次 #jump-row",
      mutate: (text) =>
        text.replace(
          "  refreshJumpRow();\n}\n\n/**\n * 记「视口顶部第一条消息」",
          "}\n\n/**\n * 记「视口顶部第一条消息」",
        ),
    },
    {
      field: "modelJs",
      needle: "jumpControlsVisibility / jumpDirectionAfter / viewportInExpandedProcessMiddle 定义在 model-view.js",
      mutate: (text) => text.replace("  jumpDirectionAfter,\n  jumpControlsVisibility,\n  collapseRunVisibility,\n  lastTurnItems,\n  rawEntryId,", "  rawEntryId,"),
    },
  ];
  for (const control of controls) {
    const mutated = control.mutate(WJ_BASE[control.field]);
    const applied = mutated !== WJ_BASE[control.field];
    const results = wjChecks({ ...WJ_BASE, [control.field]: mutated });
    const target = results.find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：${control.needle}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}

// WT 阴性控制：每条断言把对应实现改回旧形状 ⇒ 必红（替换未命中源码也计 FAIL，不假绿）。
// 旧形状 = 用户截图那一版：顶栏常驻分叉/回滚/导出/分享，⋮ 里没有导出/分享。
if (process.argv.includes("--selftest")) {
  const controls = [
    {
      field: "html",
      needle: "顶栏会话条只剩本会话级两键",
      mutate: (text) =>
        text.replace(
          '<button id="act-compact" class="act"',
          '<button id="act-fork" class="act" type="button" title="复制当前分支为新会话">⑂ 分叉</button>\n        <button id="act-compact" class="act"',
        ),
    },
    {
      field: "html",
      needle: "不再常驻分叉/回滚",
      mutate: (text) =>
        text.replace(
          '<button id="act-compact" class="act"',
          '<button id="act-rewind" class="act" type="button" title="回滚上一条提问">↺ 回滚</button>\n        <button id="act-compact" class="act"',
        ),
    },
    {
      field: "actions",
      needle: "不再常驻分叉/回滚",
      mutate: (text) =>
        text.replace('  $("act-compact").addEventListener', '  $("act-fork").addEventListener("click", async () => {});\n  $("act-compact").addEventListener'),
    },
    {
      field: "html",
      needle: "顶栏会话条不再有导出/分享键",
      mutate: (text) =>
        text.replace(
          '<button id="act-usage" class="act"',
          '<button id="act-share" class="act" type="button" title="分享会话">⇪ 分享</button>\n        <button id="act-usage" class="act"',
        ),
    },
    {
      field: "html",
      needle: "导出/分享收敛为 ⋮ 里一条入口",
      mutate: (text) => text.replace('        <button id="btn-export" type="button" data-i18n="menu.exportShare"></button>\n', ""),
    },
    {
      field: "actions",
      needle: "这条入口接在 shareSession",
      mutate: (text) => text.replace('$("btn-export").addEventListener', '$("btn-export-legacy").addEventListener'),
    },
    {
      field: "messages",
      needle: "五键",
      mutate: (text) => text.replace('    { act: "rewind", icon: "edit", label: t("messages.turnRewind"), title: t("messages.turnRewindTitle") },\n', ""),
    },
    {
      field: "messages",
      needle: "键序与安卓同表",
      mutate: (text) =>
        text.replace(
          '    { act: "usage", icon: "query-stats", label: t("messages.turnUsage"), title: t("messages.turnUsageTitle") },\n    { act: "fork", icon: "call-split", label: t("messages.turnFork"), title: t("messages.turnForkTitle") },',
          '    { act: "fork", icon: "call-split", label: t("messages.turnFork"), title: t("messages.turnForkTitle") },\n    { act: "usage", icon: "query-stats", label: t("messages.turnUsage"), title: t("messages.turnUsageTitle") },',
        ),
    },
    {
      field: "messages",
      needle: "操作行挂在回答元素尾部",
      mutate: (text) => text.replace("turnTails(state.items, { streaming: state.streaming })", "turnTails(state.items, { streaming: false })"),
    },
    {
      field: "messages",
      needle: "分叉/回滚只在这一轮有 user 消息时出现",
      mutate: (text) => text.replace("fork.hidden = !tail.user;", "fork.hidden = false;"),
    },
    {
      field: "css",
      needle: "CSS 保留每轮操作条样式",
      mutate: (text) => text.replace(".turn-actions {", ".turn-actions-legacy {"),
    },
    {
      field: "html",
      needle: "内容级操作在会话内入口",
      mutate: (text) => text.replace('        <button id="btn-session-fork" type="button" data-i18n="sessionMenu.fork"></button>\n', ""),
    },
    {
      field: "html",
      needle: "列表 ⋮ 不再有内容级操作",
      mutate: (text) => text.replace(
        '<button id="btn-pin-session" type="button" data-i18n="pins.pinSession"></button>',
        '<button id="btn-session-fork" type="button" data-i18n="sessionMenu.fork"></button>\n      <button id="btn-pin-session" type="button" data-i18n="pins.pinSession"></button>',
      ),
    },
  ];
  for (const control of controls) {
    const mutated = control.mutate(WT_BASE[control.field]);
    const applied = mutated !== WT_BASE[control.field];
    const results = wtChecks({ ...WT_BASE, [control.field]: mutated });
    const target = results.find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：WT ${control.needle}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}

// ---------- WG 全局设置搬侧边栏（2026-12-13 用户报项） ----------
// 用户原话：「顶栏的活跃会话数/会话上限应该是全局的，现在放的位置不对，同理右上角三个点展开里面的
// 『检查更新』也是全局的，应该放到侧边栏的独立全局设置里面。」
// 判据：三件全局件（#live-slot / #btn-update / #btn-settings）只住在抽屉 `#global-settings`；
// 会话条与 ⋯ 菜单一件都不许剩；折叠态另有 ⚙（#btn-rail-settings）走同一个 openSettings()。
// 换的是位置不是能力 ⇒ 数据源、点击行为必须与搬动前一致（panels.js 零改动）。
// 同 WJ/WT：这组断言能接受任意一份源文本，--selftest 换成旧形状再跑同一份（必红）。
const WG_GLOBAL_IDS = ["live-slot", "btn-update", "btn-settings"];

function wgChecks({ html, css, app }) {
  const results = [];
  const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });
  const region = regionOf;
  const barHtml = region(html, '<div id="session-actions"', "</div>");
  const menuHtml = region(html, '<div id="menu"', "</div>");
  const globalHtml = region(html, '<div id="global-settings"', '<div id="session-list"');
  const toolbarHtml = region(globalHtml, '<div id="workspace-sort-row"', '<form id="new-session"');
  const idCount = (id) => (html.match(new RegExp(`id="${id}"`, "g")) ?? []).length;
  /** 某个绑定的处理器体（到第一个 `});` 为止）：判「这颗键还接在原函数上」。 */
  const handlerOf = (open) => region(app, open, "});");

  // ① 位置：会话条与 ⋯ 菜单里一件全局件都不许剩（用户报项的原始症状就是这个）
  const barLeft = WG_GLOBAL_IDS.filter((id) => barHtml.includes(`id="${id}"`));
  check(
    "会话操作条里不再有全局件（活跃数/上限 / 检查更新 / 设置）",
    barHtml.length > 0 && barLeft.length === 0,
    `#session-actions 残留=[${barLeft.join(",")}]`,
  );
  const menuLeft = WG_GLOBAL_IDS.filter((id) => menuHtml.includes(`id="${id}"`));
  check(
    "⋯ 菜单里不再有全局件（检查更新 / 设置已搬走）",
    menuHtml.length > 0 && menuLeft.length === 0,
    `#menu 残留=[${menuLeft.join(",")}]`,
  );
  const globalMissing = ["btn-new-session-toggle"].filter((id) => !globalHtml.includes(`id="${id}"`));
  // dispatch-r9 R3：「检查更新」已再往下一层搬进 `#settings` 弹层；
  // dispatch-r12 U3（用户 21:38 截图）：新建会话（指定工作区）搬进这一行与「设置」并排；
  // dispatch-r13 U6（用户 12:39 截图）：设置与活跃数气泡**位置对调**——设置→搜索行右侧、气泡→本工具栏行右端。
  check(
    "全局区 #global-settings = 新建会话（指定工作区）+ 排序/刷新/活跃数气泡（设置已搬到搜索行、检查更新在 #settings 弹层；U6）",
    globalHtml.length > 0 && globalMissing.length === 0 && !globalHtml.includes('id="btn-update"') &&
      !globalHtml.includes('id="btn-settings"') && globalHtml.includes('id="live-slot"') &&
      /role="group"[^>]*data-i18n-attr="aria-label:drawer\.globalSettings"/.test(globalHtml) && ZH["drawer.globalSettings"] === "全局设置",
    `缺=[${globalMissing.join(",")}]`,
  );
  const headBlock = region(html, '<div class="drawer-head">', '<div id="global-settings"');
  check(
    "「设置」#btn-settings 在搜索行右侧（原活跃数气泡位置；搜索框 flex:1、设置键不换行；U6）",
    headBlock.includes('class="search-box"') && headBlock.includes('id="btn-settings"') &&
      headBlock.indexOf('class="search-box"') < headBlock.indexOf('id="btn-settings"') &&
      !headBlock.includes('id="live-slot"') &&
      /\.drawer-head \.search-box\s*\{[^}]*flex:\s*1/.test(css) &&
      /\.global-settings-btn\s*\{[^}]*flex:\s*0 0 auto/.test(css),
    `btn-settings 位置=${headBlock.indexOf('id="btn-settings"')} search-box=${headBlock.indexOf('class="search-box"')}`,
  );
  check(
    "活跃会话数 #live-slot 在工具栏行右端（#workspace-sort-row 内、刷新键之后；气泡不换行；U6）",
    toolbarHtml.includes('id="live-slot"') &&
      toolbarHtml.indexOf('id="btn-refresh"') < toolbarHtml.indexOf('id="live-slot"') &&
      !toolbarHtml.includes('id="btn-settings"') &&
      /\.live-slot\s*\{[^}]*white-space:\s*nowrap/.test(css) &&
      !/position:\s*sticky|margin-left:\s*auto/.test(css.match(/(?:^|\n)\.live-slot\s*\{[^}]*\}/)?.[0] ?? ""),
    `live-slot 位置=${toolbarHtml.indexOf('id="live-slot"')} refresh=${toolbarHtml.indexOf('id="btn-refresh"')}`,
  );
  const order = ["btn-new-session-toggle", "btn-sort-workspaces", "btn-refresh", "live-slot"];
  const orderIdx = order.map((id) => toolbarHtml.indexOf(`id="${id}"`));
  check(
    "工具栏行 [新建会话▸][排序][刷新][活跃数气泡] 合并为一行，表单展开在其下方（§1.2d + U6）",
    toolbarHtml.includes('id="workspace-sort-row"') &&
      orderIdx.every((v, i) => v >= 0 && (i === 0 || v > orderIdx[i - 1])) &&
      globalHtml.indexOf('<form id="new-session"') > globalHtml.indexOf('id="live-slot"'),
    `工具栏下标=[${orderIdx.join(",")}]`,
  );

  // ② 不重复入口：三个 id 全文件各只出现一次（搬位置不许留拷贝）
  const dupIds = WG_GLOBAL_IDS.filter((id) => idCount(id) !== 1);
  check(
    "三个全局 id 全文件各只出现一次（不留第二份入口）",
    dupIds.length === 0,
    dupIds.map((id) => `${id}=${idCount(id)}`).join(",") || "each=1",
  );

  // ③ 文案面：「设置」在全局区；「检查更新」在 #settings 弹层（⋮ 与全局区都不再有这颗）
  const settingsHtml = region(html, '<section id="settings"', "</section>");
  check(
    "「设置」在搜索行、「检查更新」在 #settings 弹层（⋮ 里不再有同名键）",
    /data-i18n="drawer\.settingsBtn"/.test(headBlock) && !/>设置</.test(globalHtml) &&
      !globalHtml.includes('drawer.settingsBtn') && !globalHtml.includes('settings.updateCheck') &&
      /data-i18n="settings\.updateCheck"/.test(settingsHtml) && !/>检查更新</.test(menuHtml) && ZH["settings.updateCheck"] === "检查更新",
  );

  // ④ 折叠态入口：56px 图标栏一颗 ⚙，与展开态「设置」走同一个 openSettings()
  check(
    "折叠态有独立入口 #btn-rail-settings（rail 里的 ⚙，带 aria-label）",
    /<button id="btn-rail-settings"[^>]*data-i18n-attr="aria-label:drawer\.globalSettings;title:drawer\.globalSettings"/.test(html),
  );
  check(
    "⚙ 与展开态「设置」走同一个 openSettings()",
    // 2026-12-13（父会话收口）：绑定从 app.js 搬到了 panels.js（入口模块 400 行上限，401 行越界），
    // 在 panels.js 里直接调本模块的 openSettings()，不再经 panels. 前缀；仍必须是同一个函数。
    /\$\("btn-rail-settings"\)\.addEventListener\("click",\s*\(\)\s*=>\s*(?:panels\.)?openSettings\(\)\)/.test(app),
  );
  const railBinds = (app.match(/\$\("btn-rail-settings"\)\.addEventListener/g) ?? []).length;
  const settingsBinds = (app.match(/\$\("btn-settings"\)\.addEventListener/g) ?? []).length;
  const openSettingsDefs = (app.match(/export function openSettings\(/g) ?? []).length;
  check(
    "两态各绑一次、不重复绑定（openSettings 只有一个定义）",
    railBinds === 1 && settingsBinds === 1 && openSettingsDefs === 1,
    `rail=${railBinds} settings=${settingsBinds} def=${openSettingsDefs}`,
  );

  // ⑤ 接线没断：只换位置，行为与数据源零变化
  check(
    "live-slot 仍点开活跃会话清单（toggleLiveMenu）",
    app.includes('$("live-slot").addEventListener("click", () => toggleLiveMenu($("live-slot")))'),
  );
  check(
    "live-slot 数字仍来自 /v1/settings（applyLiveLimit 落 count/cap）",
    (app.includes('const view = await api("/v1/settings");') || app.includes('const view = await api(endpointPath("settings-get"));')) &&
      (/slot\.textContent = `\$\{count\}\/\$\{capLabel\}`/.test(app) || /const slotView = liveSlotView\(count, cap\)/.test(app)),
  );
  check("btn-update 仍调原 checkUpdate()（/v1/update → toast）", handlerOf('$("btn-update").addEventListener').includes("await checkUpdate();"));
  check("btn-settings 仍开原设置弹层（openSettings）", handlerOf('$("btn-settings").addEventListener').includes("openSettings();"));

  // ⑥ 样式：抽屉里的独立全局区 + 折叠态收起文字区（入口只剩 rail ⚙）
  check(
    "CSS 有 .global-settings / .global-settings-btn 规则",
    /(?:^|\n)\.global-settings\s*\{/.test(css) && /(?:^|\n)\.global-settings-btn\s*\{/.test(css),
  );
  check(
    "折叠态隐藏 .global-settings（入口只剩 rail ⚙，不重复出现两块）",
    /body\.sidebar-collapsed \.global-settings,[\s\S]{0,300}?display:\s*none/.test(css),
  );
  const liveRule = css.match(/(?:^|\n)\.live-slot\s*\{[^}]*\}/)?.[0] ?? "";
  check(
    "搬走后 .live-slot 无残留定位（不再 sticky 贴会话条右端）",
    liveRule.length > 0 && !/position\s*:\s*sticky/.test(liveRule) && !/margin-left\s*:\s*auto/.test(liveRule),
  );
  return results;
}

const WG_BASE = { html, css, app };
for (const result of wgChecks(WG_BASE)) check(result.name, result.ok, result.detail);

// WG 阴性控制：每条断言把对应实现改回旧形状 ⇒ 必红（替换未命中源码也计 FAIL，不假绿）。
// 旧形状 = 用户报项那版：活跃数/上限在会话操作条、检查更新/设置在 ⋯ 菜单。
if (process.argv.includes("--selftest")) {
  const controls = [
    {
      field: "html",
      needle: "会话操作条里不再有全局件",
      mutate: (text) =>
        text.replace(
          '<div id="session-actions" class="session-actions" role="toolbar" data-i18n-attr="aria-label:topbar.sessionActions" hidden>',
          '<div id="session-actions" class="session-actions" role="toolbar" data-i18n-attr="aria-label:topbar.sessionActions" hidden>\n        <span id="live-slot" class="live-slot" hidden></span>',
        ),
    },
    {
      field: "html",
      needle: "⋯ 菜单里不再有全局件",
      mutate: (text) =>
        text.replace(
          '        <button id="btn-process-fold" type="button" data-i18n="model.foldAll"></button>',
          '        <button id="btn-process-fold" type="button" data-i18n="model.foldAll"></button>\n        <button id="btn-update" type="button" data-i18n="settings.updateCheck"></button>',
        ),
    },
    {
      field: "html",
      needle: "全局区 #global-settings = 新建会话",
      mutate: (text) =>
        text.replace(
          '          <button id="btn-new-session-toggle" class="new-session-btn" type="button"\n                  data-i18n-attr="aria-label:drawer.newSession;title:drawer.newSession">\n            <span class="new-session-plus" aria-hidden="true">＋</span>\n          </button>\n',
          "",
        ),
    },
    {
      field: "html",
      needle: "「设置」#btn-settings 在搜索行右侧",
      // 阴性控制 = U6 的对调回旧形状：设置搬回工具栏行右端、活跃数气泡搬回搜索行右侧。
      mutate: (text) =>
        text
          .replace(
            '        <button id="btn-settings" class="global-settings-btn" type="button" data-i18n="drawer.settingsBtn" data-i18n-attr="title:drawer.settingsBtnTitle"></button>\n',
            '        <span id="live-slot" class="live-slot" hidden data-i18n-attr="title:drawer.liveSlotTitle"></span>\n',
          )
          .replace(
            '          <span id="live-slot" class="live-slot" hidden data-i18n-attr="title:drawer.liveSlotTitle"></span>',
            '          <button id="btn-settings" class="global-settings-btn" type="button" data-i18n="drawer.settingsBtn"></button>',
          ),
    },
    {
      field: "html",
      needle: "工具栏行 [新建会话▸][排序][刷新][活跃数气泡] 合并为一行",
      mutate: (text) =>
        text.replace(
          '          <button id="btn-sort-workspaces" class="sort-btn" type="button"',
          '          <button id="btn-sort-workspaces-legacy" class="sort-btn" type="button"',
        ),
    },
    {
      field: "html",
      needle: "全文件各只出现一次",
      mutate: (text) =>
        text.replace(
          '        <button id="btn-process-fold" type="button" data-i18n="model.foldAll"></button>',
          '        <button id="btn-process-fold" type="button" data-i18n="model.foldAll"></button>\n        <button id="btn-settings" type="button" data-i18n="drawer.settingsBtn"></button>',
        ),
    },
    {
      field: "html",
      needle: "「设置」在搜索行、「检查更新」在 #settings 弹层",
      // 阴性控制 = U6 回旧形状：「设置」又出现在 #global-settings 里 ⇒ 必红。
      mutate: (text) =>
        text.replace(
          '        <div id="workspace-sort-row" class="workspace-sort-row">',
          '        <div id="workspace-sort-row" class="workspace-sort-row">\n          <button id="btn-settings-legacy" type="button" data-i18n="drawer.settingsBtn"></button>',
        ),
    },
    {
      field: "html",
      needle: "折叠态有独立入口",
      mutate: (text) => text.replace('data-i18n-attr="aria-label:drawer.globalSettings;title:drawer.globalSettings">⚙', 'data-i18n-attr="aria-label:drawer.settingsBtn;title:drawer.settingsBtn">⚙'),
    },
    {
      field: "app",
      needle: "走同一个 openSettings()",
      mutate: (text) =>
        text.replace('$("btn-rail-settings").addEventListener("click", () => openSettings())', '$("btn-rail-settings").addEventListener("click", () => {})'),
    },
    {
      field: "app",
      needle: "不重复绑定",
      mutate: (text) =>
        text.replace(
          '  $("btn-settings").addEventListener("click", () => {',
          '  $("btn-settings").addEventListener("click", () => {});\n  $("btn-settings").addEventListener("click", () => {',
        ),
    },
    {
      field: "app",
      needle: "live-slot 仍点开活跃会话清单",
      mutate: (text) => text.replace('$("live-slot").addEventListener("click", () => toggleLiveMenu($("live-slot")))', '$("live-slot").addEventListener("click", openSettings)'),
    },
    {
      field: "app",
      needle: "数字仍来自 /v1/settings",
      mutate: (text) =>
        text.replace(
          'const view = await api(endpointPath("settings-get"));',
          'const view = await api(endpointPath("settings-get-old"));',
        ),
    },
    {
      field: "app",
      needle: "btn-update 仍调原 checkUpdate()",
      mutate: (text) => text.replace('    store(STORE_KEYS.updateCheckedAt, String(Date.now()));\n    await checkUpdate();\n', '    store(STORE_KEYS.updateCheckedAt, String(Date.now()));\n'),
    },
    {
      field: "app",
      needle: "btn-settings 仍开原设置弹层",
      mutate: (text) =>
        text.replace(
          '  $("btn-settings").addEventListener("click", () => {\n    closeAnchoredMenu();\n    openSettings();\n  });',
          '  $("btn-settings").addEventListener("click", () => {\n    closeAnchoredMenu();\n  });',
        ),
    },
    {
      field: "css",
      needle: "CSS 有 .global-settings",
      mutate: (text) => text.replace("\n.global-settings {\n  flex: none;", "\n.global-settings-legacy {\n  flex: none;"),
    },
    {
      field: "css",
      needle: "折叠态隐藏 .global-settings",
      mutate: (text) => text.replace("  body.sidebar-collapsed .global-settings,\n", "  body.sidebar-collapsed .global-settings-x,\n"),
    },
    {
      field: "css",
      needle: "无残留定位",
      mutate: (text) => text.replace("\n.live-slot {\n  flex: none;", "\n.live-slot {\n  flex: none;\n  margin-left: auto;\n  position: sticky;\n  right: 0;"),
    },
  ];
  for (const control of controls) {
    const mutated = control.mutate(WG_BASE[control.field]);
    const applied = mutated !== WG_BASE[control.field];
    const results = wgChecks({ ...WG_BASE, [control.field]: mutated });
    const target = results.find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：WG ${control.needle}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}

// ---------- dispatch-r9 W1：侧边栏对齐安卓（4 条用户报项，2026-12-14 09:35 截图） ----------
// 用户原话：「1. 底部的『加载更早』横幅提供关闭按钮；2. 顶部的全局信息的：『全局』这个字去掉（只需要
// 代码逻辑知道这一块是全局信息就行，不需要前端展示）；3. 检查更新按钮放进设置里面；4. 工作区排序逻辑
// 应该移动到工作区列表开始处，并且切换的 icon 旁边带文字解释（现在只有光标悬浮按钮上才有一句话解释）」。
// 这里的断言钉「形状 + 接线」；判据的纯函数面在 `test/web-model.mjs`（`olderBannerVisible` /
// `workspaceSortLabel`），运行时无脚本错误在 `test/web-render.mjs`。与 WG/WJ/WN2 同法：能接受任意
// 一份源文本，`--selftest` 把对应实现换回旧形状再跑同一份（必红）。
function r9Checks({ html, css, drawer, sessions }) {
  const results = [];
  const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });
  const region = regionOf;
  const drawerHtml = region(html, '<aside id="drawer"', "</aside>");
  const headHtml = region(html, '<div class="drawer-head">', '<div id="global-settings"');
  const globalHtml = region(html, '<div id="global-settings"', '<div id="session-list"');
  const sortRowHtml = region(html, '<div id="workspace-sort-row"', '<form id="new-session"');
  const settingsHtml = region(html, '<section id="settings"', "</section>");
  const olderRowHtml = region(html, '<div id="load-older-row"', "</aside>");
  /** 抽屉/行内的**可见**文本：去掉注释与标签（`aria-label="全局设置"` 这类属性不算「显示出来」）。 */
  const visibleText = (text) => text.replace(/<!--[\s\S]*?-->/g, "").replace(/<[^>]*>/g, "");
  // 「加载更早」那段渲染（只取 renderDrawer 里处理 older 的那一块，跨函数切片会假绿）
  const olderRender = region(drawer, 'const older = $("btn-load-older");', "renderSessionCrumbs();");
  // loadSessions 函数体（到 refreshSessionList 为止）+ 刷新函数体 + 搜索处理器 + 排序键文案函数体
  const loadBody = region(sessions, "export async function loadSessions(", "export async function refreshSessionList(");
  const refreshBody = region(sessions, "export async function refreshSessionList(", "export function loadReadAt(");
  const searchHandler = region(sessions, '$("session-search").addEventListener("input"', "});");
  const closeHandler = region(sessions, '$("btn-load-older-close").addEventListener("click"', "});");
  const sortBody = region(drawer, "export function applyWorkspaceSortButton(", "\n}\n");

  // R1：横幅加关闭按钮，隐藏单位从按钮变成整行
  check(
    "R1 #btn-load-older 包进 #load-older-row，右侧有 × #btn-load-older-close（aria-label「关闭加载更早提示」）",
    /id="btn-load-older"/.test(olderRowHtml) &&
      /id="btn-load-older-close"[^>]*data-i18n-attr="aria-label:drawer\.loadOlderClose;title:drawer\.loadOlderClose"/.test(olderRowHtml) && ZH["drawer.loadOlderClose"] === "关闭加载更早提示",
  );
  check(
    "R1 隐藏单位是整行：#load-older-row 的 hidden 由 olderBannerVisible 算（按钮自己不再写 hidden）",
    olderRender.includes('$("load-older-row")') &&
      /const visible = olderBannerVisible\(\{/.test(olderRender) &&
      /if \(row\) row\.hidden = !visible;/.test(olderRender) &&
      !/older\.hidden\s*=/.test(olderRender),
  );
  check(
    "R1 × 只隐藏本次页面的提示行（置 state.olderBannerDismissed 后重画，不碰数据/翻页）",
    /state\.olderBannerDismissed = true;/.test(closeHandler) &&
      closeHandler.includes("renderDrawer();") &&
      !/loadSessions\(/.test(closeHandler) &&
      !/state\.sessions\s*=/.test(closeHandler),
  );
  check(
    "R11-W2 dismissed 只在显式刷新与搜索词变时清：loadSessions 不清，refreshSessionList 清",
    !/state\.olderBannerDismissed\s*=/.test(loadBody) &&
      /state\.olderBannerDismissed = false;/.test(refreshBody) &&
      refreshBody.includes("await loadSessions();"),
  );
  check("R1 搜索词变化清 dismissed（退出搜索后按新状态重算）", /state\.olderBannerDismissed = false;/.test(searchHandler));
  check(
    "R1 样式：.load-older-row[hidden] display:none + × 的 .load-older-close 规则",
    /\.load-older-row\[hidden\]\s*\{[^}]*display:\s*none/.test(css) && /(?:^|\n)\.load-older-close\s*\{/.test(css),
  );

  // R2：删掉「全局」二字标题（代码语义留在 role/aria-label 上）
  check(
    "R2 「全局」文字标题元素与它的 CSS 一起删掉",
    !html.includes("global-settings-title") && !/\.global-settings-title\s*\{/.test(css),
  );
  check(
    "R2 抽屉可见区没有「全局」二字（属性里的 aria-label 不算展示）",
    drawerHtml.length > 0 && !visibleText(drawerHtml).includes("全局"),
  );
  check(
    "R2 #global-settings 仍是 role=\"group\" + aria-label=\"全局设置\"（代码/读屏知道这块是全局信息）",
    /<div id="global-settings" class="global-settings" role="group"[^>]*data-i18n-attr="aria-label:drawer\.globalSettings">/.test(html) && ZH["drawer.globalSettings"] === "全局设置",
  );

  // R3：「检查更新」搬进设置弹层（id 与 panels.js 接线零变化）
  check("R3 #btn-update 在 #settings 段内", /id="btn-update"/.test(settingsHtml));
  check("R3 #btn-update 已不在 #global-settings 内", globalHtml.length > 0 && !globalHtml.includes('id="btn-update"'));
  check(
    "R3 全局区 = 新建会话（#btn-new-session-toggle）+ 工具栏；设置已搬到搜索行、活跃数气泡在本区工具栏右端",
    /id="btn-new-session-toggle"/.test(globalHtml) && /id="live-slot"/.test(globalHtml) &&
      !/id="btn-settings"/.test(globalHtml) && /id="btn-settings"/.test(headHtml),
  );

  // R4：排序键搬到工作区列表开始处，icon 旁常驻文案
  check("R4 排序键不再住在 .drawer-head 里", headHtml.length > 0 && !headHtml.includes('id="btn-sort-workspaces"'));
  check(
    "R4 排序键在 #workspace-sort-row 里，且该行在 #session-list 之前",
    /id="btn-sort-workspaces"/.test(sortRowHtml) && html.indexOf('id="workspace-sort-row"') < html.indexOf('id="session-list"'),
  );
  check(
    "R4/§1.2d 排序键仅图标（⇅，无 #sort-label 常驻长文案），切换时短暂气泡提示档位（约 1.5s）",
    /class="sort-icon"[^>]*>⇅</.test(sortRowHtml) && !/id="sort-label"/.test(html) &&
      /const label = workspaceSortLabel\(mode\);/.test(sortBody) &&
      /btn\.setAttribute\("aria-label", label\)/.test(sortBody) &&
      !/\$\("sort-label"\)/.test(sortBody) &&
      /toast\(workspaceSortLabel\(next\), 1500\)/.test(sessions),
  );
  return results;
}

const R9_BASE = { html, css, drawer: read("web/drawer.js"), sessions: readSessions() };
for (const result of r9Checks(R9_BASE)) check(result.name, result.ok, result.detail);

// R9 阴性控制：每条断言把对应实现改回旧形状 ⇒ 必红（替换未命中源码也计 FAIL，不假绿）。
// 旧形状 = 2026-12-14 09:35 截图那一版：横幅没有 ×、抽屉里写着「全局」、检查更新在全局区、
// 排序键在抽屉头且只有 tooltip。
if (process.argv.includes("--selftest")) {
  const controls = [
    {
      field: "html",
      needle: "R1 #btn-load-older 包进 #load-older-row",
      mutate: (text) =>
        text.replace(
          '          <button id="btn-load-older-close" class="load-older-close" type="button"\n                  data-i18n-attr="aria-label:drawer.loadOlderClose;title:drawer.loadOlderClose">×</button>\n',
          "",
        ),
    },
    {
      field: "drawer",
      needle: "R1 隐藏单位是整行",
      mutate: (text) => text.replace("if (row) row.hidden = !visible;", "older.hidden = !visible;"),
    },
    {
      field: "sessions",
      needle: "R11-W2 dismissed 只在显式刷新与搜索词变时清",
      mutate: (text) =>
        text.replace(
          "  if (older && !cwdKey) state.sessionsLoadingOlder = true;\n",
          "  if (older && !cwdKey) state.sessionsLoadingOlder = true;\n    state.olderBannerDismissed = false;\n",
        ),
    },
    {
      field: "html",
      needle: "R2 「全局」文字标题元素",
      mutate: (text) =>
        text.replace(
          '      <div id="global-settings" class="global-settings" role="group" data-i18n-attr="aria-label:drawer.globalSettings">\n',
          '      <div id="global-settings" class="global-settings" role="group" data-i18n-attr="aria-label:drawer.globalSettings">\n        <div class="global-settings-title">全局</div>\n',
        ),
    },
    {
      field: "html",
      needle: "R3 #btn-update 已不在 #global-settings 内",
      mutate: (text) =>
        text.replace(
          '          <span id="live-slot" class="live-slot" hidden data-i18n-attr="title:drawer.liveSlotTitle"></span>',
          '          <button id="btn-update" class="global-settings-btn" type="button" data-i18n="settings.updateCheck"></button>\n          <span id="live-slot" class="live-slot" hidden data-i18n-attr="title:drawer.liveSlotTitle"></span>',
        ),
    },
    {
      field: "html",
      needle: "R4 排序键不再住在 .drawer-head 里",
      mutate: (text) =>
        text.replace(
          '<input id="session-search" type="search" data-i18n-attr="placeholder:drawer.searchPlaceholder" spellcheck="false" />',
          '<input id="session-search" type="search" data-i18n-attr="placeholder:drawer.searchPlaceholder" spellcheck="false" />\n        <button id="btn-sort-workspaces" class="icon-btn drawer-sort" type="button">⇅</button>',
        ),
    },
    {
      field: "drawer",
      needle: "R4/§1.2d 排序键仅图标",
      mutate: (text) => text.replace('  btn.setAttribute("aria-label", label);', '  btn.setAttribute("aria-label-legacy", label);'),
    },
  ];
  for (const control of controls) {
    const mutated = control.mutate(R9_BASE[control.field]);
    const applied = mutated !== R9_BASE[control.field];
    const results = r9Checks({ ...R9_BASE, [control.field]: mutated });
    const target = results.find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：R9 ${control.needle}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}

// WN2：新建会话「按一次没反应、必须按两次」的三条修法（dispatch-r3 WN 取证 → WN2 修复）。
// 为什么静态：行为面（真点击、elementFromPoint、POST 次数）在 `test/web-new-session.mjs`（真 Firefox）；
// 这里只钉「三条修法的形状」，防止后续重构悄悄退回旧形状（行级监听 / 无在飞态 / 遮罩铺满）。
const WN2_BASE = {
  css,
  actions: read("web/actions.js"),
  sessions: read("web/sessions.js"),
  drawer: read("web/drawer.js"),
  dialogs: read("web/dialogs.js"),
};

function wn2Checks({ css, actions, sessions, drawer, dialogs }) {
  const results = [];
  const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });
  // 只取 newSessionIn 的函数体（`bindSessionActions` 里也有 setCreateBusy(true)，跨函数切片会假绿）
  const newSessionSrc = actions.slice(actions.indexOf("export async function newSessionIn("));
  const newSessionBody = newSessionSrc.slice(0, newSessionSrc.indexOf("\n}\n") + 3);

  // H1：静默吞点击 → 可见的在飞态（守卫本身一字未动）
  check("WN2 H1 防连点守卫仍在（在飞时不发第二个 POST）", /if \(creatingSession\) return;/.test(newSessionBody));
  check(
    "WN2 H1 在飞态可见：setCreateBusy(true) 在 try 之前、finally 里收回",
    /setCreateBusy\(true\);\s*\n\s*try \{/.test(newSessionBody) && /\} finally \{\s*\n\s*setCreateBusy\(false\);\s*\n\s*\}/.test(newSessionBody),
  );
  check(
    "WN2 H1 setCreateBusy = disabled + aria-busy + body.creating-session",
    /function setCreateBusy\(on\) \{/.test(actions) &&
      /btn\.disabled = on;/.test(actions) &&
      /setAttribute\("aria-busy", "true"\)/.test(actions) &&
      /classList\.toggle\("creating-session", on\)/.test(actions),
  );
  check("WN2 H1 表单提交与 ＋ 直达共用同一份在飞态", (actions.match(/setCreateBusy\(true\);/g) ?? []).length === 2);
  check("WN2 H1 抽屉分组 ＋ 在飞时置灰（body.creating-session .group-new）", /body\.creating-session \.group-new \{[^}]*opacity:/.test(css));

  // H2：每渲染重建的行级监听 → 稳定容器上的一次委托 + 按住期间顺延重建
  check(
    "WN2 H2 分组 ＋ 只写 data-cwd，不再每行 addEventListener",
    /add\.dataset\.cwd = group\.cwd;/.test(drawer) && !/add\.addEventListener\("click"/.test(drawer),
  );
  check(
    "WN2 H2 会话行 / 行内 ⋮ / 显示全部 也只写 data-id / data-cwd",
    /item\.dataset\.id = row\.id;/.test(drawer) &&
      /rowMore\.dataset\.id = row\.id;/.test(drawer) &&
      /all\.dataset\.cwd = group\.cwd;/.test(drawer) &&
      !/item\.addEventListener\("click"/.test(drawer) &&
      !/rowMore\.addEventListener\("click"/.test(drawer) &&
      !/all\.addEventListener\("click"/.test(drawer),
  );
  check(
    "WN2 H2 委托挂在稳定的 #session-list 上（四种行各有 closest）",
    /\$\("session-list"\)\.addEventListener\("click", onSessionListClick\)/.test(drawer) &&
      [".group-new", ".session-item", ".session-more", ".show-all"].every((sel) => drawer.includes(`closest("${sel}")`)),
  );
  check(
    "WN2 H2 委托不是全局 document 监听（抽屉关着不误触发）",
    !/document\.addEventListener\("click"/.test(drawer) && !/(?:^|\n)addEventListener\("click"/.test(drawer),
  );
  check(
    "WN2 H2 按住期间顺延重建（down→up 之间不摘掉按下目标，浏览器才派发 click）",
    /if \(pointerPressed\) \{\s*\n\s*renderDeferred = true;\s*\n\s*return;\s*\n\s*\}/.test(drawer) &&
      /addEventListener\("pointerup", releasePointerPress, true\)/.test(drawer) &&
      /setTimeout\(renderDrawer, 0\)/.test(drawer),
  );
  check("WN2 H2 委托由 sessions.js#bindSessions 装配一次", /bindDrawerList\(\);/.test(sessions) && /export function bindDrawerList\(\) \{/.test(drawer));

  // H3：遮罩盖不住顶栏、抽屉盖不住 ＋（393 / 430 CSS px）
  check(
    "WN2 H3 遮罩从顶栏下沿开始（与 .topbar 的 min-height 共用 --topbar-h）",
    /\.scrim \{[^}]*inset: calc\(var\(--topbar-h\) \+ var\(--safe-top\)\) 0 0;/.test(css) &&
      /\.topbar \{[^}]*min-height: calc\(var\(--topbar-h\) \+ var\(--safe-top\)\);/.test(css),
  );
  check(
    "WN2 H3 抽屉宽度给顶栏 ＋ 让位（100vw - 92px，不再用 86vw）",
    /\.drawer \{[^}]*width: min\(calc\(100vw - 92px\), 360px\);/.test(css),
  );
  check("WN2 H3 点遮罩仍关抽屉（其余区域是标准交互）", dialogs.includes('$("scrim").addEventListener("click", closeDrawer)'));
  return results;
}

for (const result of wn2Checks(WN2_BASE)) check(result.name, result.ok, result.detail);

// WN2 阴性控制：每条断言把对应修法改回旧形状 ⇒ 必红（替换未命中源码也计 FAIL，不假绿）。
if (process.argv.includes("--selftest")) {
  const controls = [
    {
      field: "actions",
      needle: "在飞态可见",
      mutate: (text) => text.replace("  setCreateBusy(true);\n  try {", "  try {"),
    },
    {
      field: "actions",
      needle: "setCreateBusy = disabled + aria-busy",
      mutate: (text) => text.replace("    btn.disabled = on;", "    btn.dataset.busy = String(on);"),
    },
    {
      field: "css",
      needle: "抽屉分组 ＋ 在飞时置灰",
      mutate: (text) => text.replace("body.creating-session .group-new {", "body.creating-session .group-new-legacy {"),
    },
    {
      field: "drawer",
      needle: "分组 ＋ 只写 data-cwd",
      mutate: (text) =>
        text.replace(
          "    add.dataset.cwd = group.cwd;",
          "    add.addEventListener(\"click\", () => newSessionIn(group.cwd));",
        ),
    },
    {
      field: "drawer",
      needle: "会话行 / 行内 ⋮ / 显示全部",
      mutate: (text) => text.replace("      item.dataset.id = row.id;", "      item.addEventListener(\"click\", () => openSession(row.id));"),
    },
    {
      field: "drawer",
      needle: "委托挂在稳定的 #session-list 上",
      mutate: (text) => text.replace('$("session-list").addEventListener("click", onSessionListClick);', 'document.addEventListener("click", onSessionListClick);'),
    },
    {
      field: "drawer",
      needle: "按住期间顺延重建",
      mutate: (text) => text.replace("  if (pointerPressed) {\n    renderDeferred = true;\n    return;\n  }\n", ""),
    },
    {
      field: "css",
      needle: "遮罩从顶栏下沿开始",
      mutate: (text) => text.replace("inset: calc(var(--topbar-h) + var(--safe-top)) 0 0;", "inset: 0;"),
    },
    {
      field: "css",
      needle: "抽屉宽度给顶栏 ＋ 让位",
      mutate: (text) => text.replace("width: min(calc(100vw - 92px), 360px);", "width: min(86vw, 360px);"),
    },
  ];
  for (const control of controls) {
    const mutated = control.mutate(WN2_BASE[control.field]);
    const applied = mutated !== WN2_BASE[control.field];
    const results = wn2Checks({ ...WN2_BASE, [control.field]: mutated });
    const target = results.find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：WN2 ${control.needle}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}

// ---------- 24) 会话被删（dispatch-r7 W1：SSE `session_deleted` 帧） ----------
// 契约（PLAN §2.1）：服务端真删成功后广播 `{"type":"session_deleted","id":...,"reason":"delete"}`；
// 网页端摘掉抽屉行；正打开着被删的会话 ⇒ 回空会话视图 + 提示行「这个会话已被删除」，
// **不**弹错误横幅、**不**自动重连、**不**自动跳到别的会话。
// 同 WJ/WN2：这组断言接受任意一份源文本，`--selftest` 里把 `case "session_deleted"` 整段删掉再跑（必红）。
const deletedFrameChecks = ({ appSrc, implSrc, noteSrc }) => {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok, detail });
  // 阴性判据只看**代码行**：注释里提到 `#error-banner` / `resetSessionView 会 loadSessions()` 不算调用
  const codeOf = (text) => text.replace(/^[ \t]*\/\/.*$/gm, "");
  const code = codeOf(implSrc);
  const from = appSrc.indexOf('case "session_deleted"');
  const to = from < 0 ? -1 : appSrc.indexOf('case "forked"', from);
  const body = from < 0 ? "" : appSrc.slice(from, to > from ? to : from + 300);
  add("handleEvent 有 session_deleted 分支（全局帧，与 session_added 同层）", from >= 0);
  add("该分支调 applySessionDeleted(ev)（帧不被静默丢弃）", body.includes("applySessionDeleted(ev)"));
  add(
    "收到帧后抽屉行消失：摘行走 removeSessionRow(state.sessions, id, state.sessionTotal) + renderDrawer()",
    implSrc.includes("removeSessionRow(state.sessions, id, state.sessionTotal)") && implSrc.includes("renderDrawer()"),
  );
  // 「打开中的会话被删 ⇒ 提示行出现」：提示行走 #session-sub-text（顶栏标题下那行），文案单一真源
  add(
    "打开中的会话被删 ⇒ 提示行出现（只有当前会话才复位：id === state.sessionId + setSubText）",
    implSrc.includes("id === state.sessionId") && implSrc.includes("setSubText(SESSION_DELETED_NOTE)"),
  );
  add("提示行文案 = 「这个会话已被删除」（契约口径，不是错误文案；键表 session.deletedNote）", noteSrc.includes('t("session.deletedNote")') && ZH["session.deletedNote"] === "这个会话已被删除");
  add(
    "回到空会话视图：清 state.sessionId/items 并重画空态（renderMessages）",
    code.includes("state.sessionId = null;") && code.includes("state.items = [];") && code.includes("renderMessages()"),
  );
  const codeBody = codeOf(body);
  // 「不是错误横幅」：错误横幅是 #error-banner（net.js#showError），删除不是连接故障
  add(
    "提示不是错误横幅：不调 showError( / 不碰 #error-banner",
    !code.includes("showError(") && !code.includes("error-banner") && !codeBody.includes("showError("),
  );
  // 「不自动重连」：会话已不存在，连上去只会 404；也不自动开下一条会话
  add(
    "不自动重连：只 stopStream()，不 connectStream/openSession/loadSessions",
    code.includes("stopStream()") && !/connectStream\(|openSession\(|loadSessions\(/.test(code),
  );
  return results;
};

{
  const sources = {
    appSrc: read("web/app.js"),
    implSrc: read("web/session-delete.js"),
    noteSrc: read("web/model-delete.js"),
  };
  for (const result of deletedFrameChecks(sources)) check(result.name, result.ok, result.detail);
}

if (process.argv.includes("--selftest")) {
  // 阴性控制：去掉 `case "session_deleted"`（= 帧被静默丢弃的旧形状）⇒ 上面这一组必红
  const appSrc = read("web/app.js");
  const from = appSrc.indexOf('case "session_deleted"');
  const to = from < 0 ? -1 : appSrc.indexOf('case "forked"', from);
  const mutated = from >= 0 && to > from ? appSrc.slice(0, from) + appSrc.slice(to) : appSrc;
  const applied = mutated !== appSrc;
  const red = deletedFrameChecks({ appSrc: mutated, implSrc: read("web/session-delete.js"), noteSrc: read("web/model-delete.js") })
    .filter((result) => !result.ok)
    .map((result) => result.name);
  const coreRed = red.some((name) => name.includes("handleEvent 有 session_deleted 分支"))
    && red.some((name) => name.includes("applySessionDeleted(ev)"));
  const ok = applied && coreRed;
  if (!ok) failures++;
  console.log(
    `${ok ? "PASS" : "FAIL"} SELFTEST 去掉 case "session_deleted" ⇒ 提示行/摘行接线断言必红（红 ${red.length} 条：${red.join(" / ") || "无"}）`
      + (applied ? "" : "（替换未命中源码）"),
  );
}

// ---------- dispatch-r8 W2：handoff toast 的行标题不许裸调未定义符号 ----------
// 曾经：app.js 的 `reason === "handoff"` 分支调 `rowLabel(...)`，而 app.js 既没 import 也没定义它
// （`rowLabel` 只在 drawer.js 内部、且未导出）⇒ 收到 handoff 帧抛 ReferenceError，toast 不弹。
// 判据四条：①handoff toast 走 `drawer.rowLabel(`；②drawer.js 真的 export 了它；
// ③app.js 里没有裸调 `rowLabel(`；④app.js 全文的调用标识符都落在「import ∪ 本文件定义 ∪ 内建」内。
/** 注释剥掉后的代码面（注释里提一句 `rowLabel(` 不该算调用）。 */
const codeOnly = (text) => text.replace(/^[ \t]*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
/** 标识符声明面：import 绑定 + 本文件 function/const/let/var/class 定义 + 形参（含箭头/catch/for-of）。 */
const declaredNames = (src) => {
  const code = codeOnly(src);
  const names = new Set();
  const addSimple = (raw) => {
    const name = raw.trim().split("=")[0].trim();
    if (/^[\w$]+$/.test(name)) names.add(name);
  };
  for (const m of code.matchAll(/import\s+(?:([\w$]+)\s*,\s*)?(?:\*\s+as\s+([\w$]+)|\{([\s\S]*?)\}|([\w$]+))\s+from/g)) {
    if (m[1]) names.add(m[1]);
    if (m[2]) names.add(m[2]);
    if (m[4]) names.add(m[4]);
    if (m[3]) for (const part of m[3].split(",")) if (part.trim()) names.add(part.trim().split(/\s+as\s+/).pop().trim());
  }
  for (const m of code.matchAll(/(?:^|\n)\s*(?:export\s+)?(?:async\s+)?function\s+([\w$]+)/g)) names.add(m[1]);
  for (const m of code.matchAll(/(?:^|\n)\s*(?:export\s+)?(?:const|let|var)\s+([\w$]+)/g)) names.add(m[1]);
  for (const m of code.matchAll(/(?:^|\n)\s*(?:export\s+)?class\s+([\w$]+)/g)) names.add(m[1]);
  for (const m of code.matchAll(/function\s*[\w$]*\s*\(([^)]*)\)/g)) for (const p of m[1].split(",")) addSimple(p);
  for (const m of code.matchAll(/\(([^)]*)\)\s*=>/g)) for (const p of m[1].split(",")) addSimple(p);
  for (const m of code.matchAll(/\bcatch\s*\(\s*([\w$]+)/g)) names.add(m[1]);
  for (const m of code.matchAll(/\bfor\s*\(\s*(?:const|let|var)\s+([\w$]+)/g)) names.add(m[1]);
  return names;
};
const CALL_KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "function", "return", "typeof", "new", "await", "super", "do", "else", "in", "of", "delete", "void", "yield", "with", "instanceof", "async"]);
/** 语言/宿主内建：不是本仓符号，不该要求 import。 */
const CALL_GLOBALS = new Set(["Array", "Object", "String", "Number", "Boolean", "Math", "JSON", "Date", "Map", "Set", "WeakMap", "Promise", "Error", "RegExp", "Symbol", "URLSearchParams", "URL", "parseInt", "parseFloat", "isNaN", "setTimeout", "setInterval", "clearTimeout", "clearInterval", "fetch", "requestAnimationFrame", "queueMicrotask", "structuredClone", "encodeURIComponent", "decodeURIComponent"]);
/** `foo(` 形态的调用点里，所有解析不到声明的标识符（成员调用 `a.foo(` 不算：归属由被导入的命名空间决定）。 */
const unresolvedCalls = (src) => {
  const code = codeOnly(src);
  const declared = declaredNames(src);
  const bad = new Set();
  for (const m of code.matchAll(/(^|[^.\w$])([\w$]+)\s*\(/g)) {
    const name = m[2];
    if (CALL_KEYWORDS.has(name) || CALL_GLOBALS.has(name) || declared.has(name)) continue;
    bad.add(name);
  }
  return [...bad].sort();
};

const handoffLabelChecks = ({ appSrc, drawerSrc }) => {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok, detail });
  const code = codeOnly(appSrc);
  const from = code.indexOf('if (ev.reason === "handoff")');
  const body = from < 0 ? "" : code.slice(from, from + 400);
  add("handoff 分支存在（reason === \"handoff\" 的 toast 接线）", from >= 0);
  add("handoff toast 用 drawer.rowLabel（命名空间导入，不依赖未导出符号）", body.includes("drawer.rowLabel("));
  add("web/drawer.js 导出 rowLabel（app.js 引用的符号真的有出口）", /export\s+function\s+rowLabel\s*\(/.test(codeOnly(drawerSrc)));
  add("app.js 不裸调 rowLabel(（未导入/未定义的旧形状）", !/(^|[^.\w$])rowLabel\s*\(/.test(code));
  const bad = unresolvedCalls(appSrc);
  add("app.js 的调用标识符都在 import ∪ 本文件定义 ∪ 内建内", bad.length === 0, bad.length ? `未解析：${bad.join(", ")}` : "");
  return results;
};

{
  const sources = { appSrc: read("web/app.js"), drawerSrc: read("web/drawer.js") };
  for (const result of handoffLabelChecks(sources)) check(result.name, result.ok, result.detail);
}

if (process.argv.includes("--selftest")) {
  // 阴性控制：把 `drawer.rowLabel(` 还原成裸调 `rowLabel(`（= dispatch-r8 之前的形状）⇒ 上面这组必红
  const appSrc = read("web/app.js");
  const mutated = appSrc.replace(/drawer\.rowLabel\(/g, "rowLabel(");
  const applied = mutated !== appSrc;
  const red = handoffLabelChecks({ appSrc: mutated, drawerSrc: read("web/drawer.js") })
    .filter((result) => !result.ok)
    .map((result) => result.name);
  const coreRed = red.some((name) => name.includes("用 drawer.rowLabel"))
    && red.some((name) => name.includes("不裸调 rowLabel"))
    && red.some((name) => name.includes("调用标识符都在"));
  const ok = applied && coreRed;
  if (!ok) failures++;
  console.log(
    `${ok ? "PASS" : "FAIL"} SELFTEST 把 drawer.rowLabel( 还原成裸调 rowLabel( ⇒ handoff 行标题断言必红（红 ${red.length} 条：${red.join(" / ") || "无"}）`
      + (applied ? "" : "（替换未命中源码）"),
  );
}

// ---------- dispatch-r17 w-bug：handoff 全局 toast 只对当前观察工作区弹 ----------
// 用户口径（2026-12-18 10:5x）：交棒提示是跨工作区的全局浮窗，用户没观察那个工作区也会弹。
// 收口：列表行插入/刷新照旧；reason:"handoff" 的 toast 只在事件会话 cwd 与当前观察工作区
// （当前会话 cwd；无当前会话时 activeCwd/工作区选择 STORE_KEYS.cwd）经 normalize 相等时弹。
const handoffWorkspaceChecks = ({ appSrc, modelSrc, toastVisible }) => {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok, detail });
  const code = codeOnly(appSrc);
  const from = code.indexOf('if (ev.reason === "handoff")');
  const body = from < 0 ? "" : code.slice(from, from + 500);
  add("handoff 分支经 handoffToastVisible 判定是否弹（不无条件弹全局浮窗）", /if \(handoffToastVisible\(evRow,/.test(body));
  add("观察工作区取当前会话 cwd，无当前会话回落 activeCwd（STORE_KEYS.cwd）", body.includes("state.session?.cwd") && body.includes("store(STORE_KEYS.cwd)"));
  add("纯函数定义在 model.js 且走 normalizeWorkspacePath 归一", /export function handoffToastVisible\(/.test(modelSrc) && /normalizeWorkspacePath\(evRow\?\.cwd\)/.test(modelSrc));
  add("纯函数：同工作区 handoff 弹（尾斜杠/`.` 归一后仍相等）", toastVisible({ id: "c1", cwd: "/w/a/" }, "/w/./a") === true);
  add("纯函数：异工作区 handoff 不弹全局浮窗", toastVisible({ id: "c1", cwd: "/w/b" }, "/w/a") === false);
  add("纯函数：缺 cwd / 未观察任何工作区不弹", toastVisible({ id: "c1" }, "/w/a") === false && toastVisible({ id: "c1", cwd: "/w/a" }, "") === false);
  return results;
};
const handoffToastVisibleFn = (await import("../packages/web/model.js")).handoffToastVisible;
{
  check("model.js 导出 handoffToastVisible 纯函数", typeof handoffToastVisibleFn === "function");
  for (const r of handoffWorkspaceChecks({ appSrc: read("web/app.js"), modelSrc: read("web/model.js"), toastVisible: handoffToastVisibleFn })) {
    check(r.name, r.ok, r.detail);
  }
}
if (process.argv.includes("--selftest")) {
  // 阴性控制：①把纯函数退化成「无条件 true」（= 旧全局弹法）⇒ 异工作区断言必红；
  // ②把 app.js 的 handoffToastVisible 门去掉（直接 net.toast）⇒ 接线断言必红。
  const appSrc = read("web/app.js");
  const always = () => true;
  const redAlways = handoffWorkspaceChecks({ appSrc, modelSrc: read("web/model.js"), toastVisible: always })
    .filter((r) => !r.ok).map((r) => r.name);
  const okAlways = redAlways.some((name) => name.includes("异工作区"));
  if (!okAlways) failures++;
  console.log(
    `${okAlways ? "PASS" : "FAIL"} SELFTEST 退化成全局恒弹 ⇒ 异工作区 handoff 断言必红（红 ${redAlways.length} 条：${redAlways.join(" / ") || "无"}）`,
  );
  const unguarded = appSrc.replace(/if \(handoffToastVisible\(evRow, [^\n]+\)\) \{\n/, "{\n");
  const applied = unguarded !== appSrc;
  const redApp = applied
    ? handoffWorkspaceChecks({ appSrc: unguarded, modelSrc: read("web/model.js"), toastVisible: handoffToastVisibleFn })
      .filter((r) => !r.ok).map((r) => r.name)
    : [];
  const okApp = applied && redApp.some((name) => name.includes("经 handoffToastVisible 判定"));
  if (!okApp) failures++;
  console.log(
    `${okApp ? "PASS" : "FAIL"} SELFTEST 去掉 handoffToastVisible 门（无条件弹）⇒ 接线断言必红（红 ${redApp.length} 条：${redApp.join(" / ") || "无"}）`
      + (applied ? "" : "（替换未命中源码）"),
  );
}

// ---------- dispatch-r11 W1：点「加载更早」后 DOM 永久停在「加载中…」 ----------
// 根因（RESEARCH §B，单点非推断）：`loadSessions` 在 `state.sessionsLoadingOlder` **仍为 true** 时
// 调 `renderDrawer()` —— drawer.js 按该标志写下按钮的 `disabled=true` 与「加载中…」（drawer.js:615-618）；
// 复位在 finally 尾部且之后不再重画 ⇒ 成功路径的 DOM 永久停在「加载中…」，除非别的路径恰好重画。
// 判据按 `loadSessions` **函数体**逐步检查（下文按 try / finally 切块，不做全文件 grep）：
// ①复位必须出现在重画之前；②复位与重画同在 finally 块内 ⇒ 成功之外，失败路径（`api()` 抛错）
// 也会把按钮文案与 disabled 复位；③try 内不许有无守卫的 `renderDrawer()`（那帧画下的就是「加载中…」）。
const functionBodyOf = (src, signature) => {
  const from = src.indexOf(signature);
  if (from < 0) return "";
  const to = src.indexOf("\n}\n", from);
  return to < 0 ? src.slice(from) : src.slice(from, to);
};

const loadOlderResetChecks = ({ sessionsSrc }) => {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });
  const body = functionBodyOf(sessionsSrc, "export async function loadSessions(");
  const tryFrom = body.indexOf("  try {");
  const finallyFrom = body.indexOf("  } finally {");
  const tryBlock = tryFrom >= 0 && finallyFrom > tryFrom ? body.slice(tryFrom, finallyFrom) : "";
  const finallyBlock = finallyFrom >= 0 ? body.slice(finallyFrom) : "";
  add("R11-W1 loadSessions 函数体 + try/finally 块可定位", body.length > 0 && tryBlock.length > 0 && finallyBlock.length > 0);
  const resetAt = finallyBlock.indexOf("state.sessionsLoadingOlder = false;");
  const renderAfter = resetAt < 0 ? -1 : finallyBlock.indexOf("renderDrawer();", resetAt);
  add(
    "R11-W1 复位与重画同在 finally（成功与失败两条路径都执行）：sessionsLoadingOlder = false 之后有 renderDrawer()",
    resetAt >= 0 && renderAfter > resetAt,
    resetAt < 0 ? "finally 里没有复位" : renderAfter < 0 ? "复位之后没有 renderDrawer()" : "",
  );
  const tryRenders = tryBlock.match(/^[ \t]*\S.*renderDrawer\(\);$/gm) ?? [];
  add(
    "R11-W1 try 内没有无守卫的 renderDrawer()（标志为 true 时画下的就是「加载中…」；非翻页重画带 if (!older) 守卫）",
    tryRenders.length > 0 && tryRenders.every((line) => line.includes("if (!older) renderDrawer();")),
    tryRenders.length ? `try 内：${tryRenders.map((line) => line.trim()).join(" | ")}` : "try 内没有任何 renderDrawer()",
  );
  add(
    "R11-W1 游标卡住（mergeSessionPages 后行数未变）保持既有 sessionTruncated = false 行为",
    body.includes("if (state.sessions.length === before) state.sessionTruncated = false;"),
  );
  const groupResetAt = finallyBlock.indexOf("state.groupPages = setGroupPage(state.groupPages, cwdKey, { loading: false })");
  add(
    "R11-W2 组内 loading 复位与重画同在 finally（cwdKey 分支，复位先于 renderDrawer）",
    groupResetAt >= 0 && finallyBlock.indexOf("renderDrawer();", groupResetAt) > groupResetAt,
    groupResetAt < 0 ? "finally 里没有组内复位" : "",
  );
  return results;
};

for (const result of loadOlderResetChecks({ sessionsSrc: read("web/sessions.js") })) {
  check(result.name, result.ok, result.detail);
}

// W1 阴性控制：三条旧形状各改一次 ⇒ 上面这组必红（替换未命中源码也计 FAIL，不假绿）。
if (process.argv.includes("--selftest")) {
  const sessionsSrc = read("web/sessions.js");
  const resetBlock =
    "      if (cwdKey) state.groupPages = setGroupPage(state.groupPages, cwdKey, { loading: false });\n" +
    "      else state.sessionsLoadingOlder = false;\n" +
    "      renderDrawer();\n";
  const guarded = "    if (older) {\n" + resetBlock + "    }\n";
  const controls = [
    {
      label: "复位搬回 finally 尾部（= bug 原形状：try 内无守卫 renderDrawer）",
      mutate: (text) =>
        text
          .replace("    if (!older) renderDrawer();", "    renderDrawer();")
          .replace(guarded, "    if (older) {\n      if (cwdKey) state.groupPages = setGroupPage(state.groupPages, cwdKey, { loading: false });\n      else state.sessionsLoadingOlder = false;\n    }\n"),
      needle: "R11-W1 复位与重画同在 finally",
    },
    {
      label: "成功路径删掉 finally 里的 renderDrawer()（只复位不重画）",
      mutate: (text) =>
        text.replace(
          guarded,
          "    if (older) {\n      if (cwdKey) state.groupPages = setGroupPage(state.groupPages, cwdKey, { loading: false });\n      else state.sessionsLoadingOlder = false;\n    }\n",
        ),
      needle: "R11-W1 复位与重画同在 finally",
    },
    {
      label: "finally 里把 renderDrawer() 挪到复位之前",
      mutate: (text) =>
        text.replace(
          resetBlock,
          "      renderDrawer();\n      if (cwdKey) state.groupPages = setGroupPage(state.groupPages, cwdKey, { loading: false });\n      else state.sessionsLoadingOlder = false;\n",
        ),
      needle: "R11-W1 复位与重画同在 finally",
    },
  ];
  for (const control of controls) {
    const mutated = control.mutate(sessionsSrc);
    const applied = mutated !== sessionsSrc;
    const results = loadOlderResetChecks({ sessionsSrc: mutated });
    const target = results.find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：R11-W1 ${control.label}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}


// ---------- dispatch-r11 W2：缓存口径 + 组内会话分页 + 一级「加载更早工作区」（源码断言 + 阴性控制） ----------
// 判据契约（PLAN §3 W2）：① 非翻页 loadSessions 用 upsert 合并（不再 state.sessions = incoming）；
// ② olderBannerDismissed 只在显式刷新/搜索词变清；③ runSearchBackfill 不碰 sessionTotal（死状态 searchTotal 已删）；
// ④ 读 state.sessionTruncated 进 hasMore 判据；⑤ 组内翻页 loadSessions({older:true,cwd}) + 三态 groupPages；
// ⑥ 一级横幅 = 「加载更早工作区（不活跃 N 个）」（workspaceTier / workspacePageSlice / workspaceOlderLabel）。
// 每条断言接受任意一份源文本；`--selftest` 把旧形状换回来各跑一遍（必红）。
function w2Checks(src) {
  const results = [];
  const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });
  const { sessions, drawer, modelView, workspaces, state: stateSrc, html: h } = src;
  const bodyOf = (text, signature) => {
    const from = text.indexOf(signature);
    if (from < 0) return "";
    const to = text.indexOf("\n}\n", from);
    return to < 0 ? text.slice(from) : text.slice(from, to);
  };
  const loadBody = bodyOf(sessions, "export async function loadSessions(");
  const refreshBody = bodyOf(sessions, "export async function refreshSessionList(");
  const backfillBody = bodyOf(sessions, "async function runSearchBackfill(");
  const searchHandler = (() => {
    const from = sessions.indexOf('$("session-search").addEventListener("input"');
    const to = from < 0 ? -1 : sessions.indexOf("});", from);
    return from >= 0 && to > from ? sessions.slice(from, to) : "";
  })();

  check(
    "W2 非翻页分支 upsert 合并：没有 state.sessions = incoming，改用 mergeSessionPages(..., { preferIncoming: true })",
    loadBody.length > 0 &&
      !/state\.sessions\s*=\s*incoming/.test(loadBody) &&
      loadBody.includes("mergeSessionPages(state.sessions, incoming, { preferIncoming: true })"),
  );
  check(
    "W2 dismissed 只在显式刷新/搜索词变清：loadSessions 不清、refreshSessionList 与搜索 input 清",
    loadBody.length > 0 &&
      !/state\.olderBannerDismissed\s*=/.test(loadBody) &&
      refreshBody.includes("state.olderBannerDismissed = false;") &&
      searchHandler.includes("state.olderBannerDismissed = false;"),
  );
  check(
    "W2 搜索补拉不写 sessionTotal（命中 total 不污染全局会话数）",
    backfillBody.length > 0 && !/state\.sessionTotal\s*=/.test(backfillBody),
  );
  check(
    "P2-1 死状态 searchTotal 已删除（state.js / sessions.js 无残留）",
    !sessions.includes("searchTotal") && !stateSrc.includes("searchTotal"),
  );
  check(
    "P2-2 state.sessionTruncated 注释留痕：已与 total 交叉闸门、不等于服务端原始 truncated 字段",
    stateSrc.includes("已与 total 交叉闸门") && stateSrc.includes("不等于服务端原始 `truncated` 字段"),
  );
  check(
    "W2 D4 读 state.sessionTruncated 接入 hasMore：drawer 走 hasOlderSessions(total, loaded, state.sessionTruncated)",
    drawer.includes("hasOlderSessions(state.sessionTotal, state.sessions.length, state.sessionTruncated)"),
  );
  check(
    "W2 组内会话分页：drawer 组尾走 groupHasOlderSessions + groupOlderLabel（.group-older；计数未知不带 x/y）",
    drawer.includes("groupHasOlderSessions(group, page, { globalHasOlder: sessionHasOlder })") &&
      drawer.includes('all.className = groupOlder ? "show-all group-older" : "show-all"') &&
      drawer.includes("groupOlderLabel(group.rows.length, groupServiceTotal)") &&
      modelView.includes("export function groupOlderLabel(loaded, total)"),
  );
  check(
    "W2 组内分页接线：loadSessions({older:true,cwd}) → olderSessionsQuery 带 cwd；groupPages 三态落盘/复位",
    loadBody.includes("olderSessionsQuery(cursor, 200, { hideEmpty: true, cwd: cwdKey })") &&
      loadBody.includes("setGroupPage(state.groupPages, cwdKey, { loading: true })") &&
      loadBody.includes("setGroupPage(state.groupPages, cwdKey, { loading: false })") &&
      sessions.includes('closest(".group-older")') &&
      sessions.includes("loadSessions({ older: true, cwd })"),
  );
  check(
    "W2 一级横幅改语义：workspaceOlderLabel(dormantHiddenCount) + workspaceHotZone（不删、仍是 #load-older-row）",
    drawer.includes("workspaceHotZone(activeGroups, state.workspaceLimit") &&
      !drawer.includes("workspacePageSlice(state.workspaces, state.workspaceLimit)") &&
      drawer.includes("workspaceOlderLabel(dormantHiddenCount)") &&
      /id="btn-load-older"/.test(h) &&
      /id="btn-load-older-close"/.test(h) &&
      sessions.includes('$("btn-load-older").addEventListener("click", () => loadMoreWorkspaces())'),
  );
  check(
    "W2 workspaceTier 照 Android WorkspaceTier.kt:10 口径（7/30 天阈值，未知/未来按 recent；阈值来自生成物 SHARED）",
    workspaces.includes('import { SHARED } from "./protocol.generated.js";') &&
      workspaces.includes("export const TIER_WARM_DAYS = SHARED.workspace.tierDays[0];") &&
      workspaces.includes("export const TIER_COLD_DAYS = SHARED.workspace.tierDays[1];") &&
      workspaces.includes("export function workspaceTier(lastUsedMs, nowMs") &&
      workspaces.includes("export function workspaceIsDormant("),
  );
  check(
    "W2 组内三态纯函数在 model-view.js（groupPageOf/setGroupPage/groupHasOlderSessions）",
    modelView.includes("export function groupPageOf(pages, cwd)") &&
      modelView.includes("export function setGroupPage(pages, cwd, patch = {})") &&
      modelView.includes("export function groupHasOlderSessions(group, page = {}"),
  );
  check(
    "W2 组内 loading 复位先于 renderDrawer（finally 里）",
    (() => {
      const from = loadBody.indexOf("  } finally {");
      const fb = from >= 0 ? loadBody.slice(from) : "";
      const at = fb.indexOf("state.groupPages = setGroupPage(state.groupPages, cwdKey, { loading: false })");
      return at >= 0 && fb.indexOf("renderDrawer();", at) > at;
    })(),
  );
  return results;
}

const W2_BASE = {
  sessions: read("web/sessions.js"),
  drawer: read("web/drawer.js"),
  modelView: read("web/model-view.js"),
  workspaces: read("web/workspaces.js"),
  state: read("web/state.js"),
  html,
};
for (const result of w2Checks(W2_BASE)) check(result.name, result.ok, result.detail);

// W2 阴性控制（PLAN §3 W2 a/b/c）：三种旧形状各改一次 ⇒ 对应断言必红（替换未命中源码也计 FAIL）。
if (process.argv.includes("--selftest")) {
  const controls = [
    {
      field: "sessions",
      needle: "W2 非翻页分支 upsert 合并",
      label: "a) 非翻页换回整块覆盖 state.sessions = incoming",
      mutate: (text) => text.replace("mergeSessionPages(state.sessions, incoming, { preferIncoming: true })", "incoming"),
    },
    {
      field: "sessions",
      needle: "W2 dismissed 只在显式刷新/搜索词变清",
      label: "b) dismissed 在通用分支清",
      mutate: (text) =>
        text.replace(
          "  if (older && !cwdKey) state.sessionsLoadingOlder = true;\n",
          "  if (older && !cwdKey) state.sessionsLoadingOlder = true;\n  state.olderBannerDismissed = false;\n",
        ),
    },
    {
      field: "drawer",
      needle: "W2 组内会话分页",
      label: "c) 组内按钮退回纯客户端切片（groupOlder=false）",
      mutate: (text) =>
        text.replace(
          "const groupOlder = !searching && groupHasOlderSessions(group, page, { globalHasOlder: sessionHasOlder });",
          "const groupOlder = false;",
        ),
    },
    {
      field: "sessions",
      needle: "W2 搜索补拉不写 sessionTotal",
      label: "d) 搜索补拉重新写 state.sessionTotal",
      mutate: (text) =>
        text.replace(
          "      // dispatch-r11 W2：带 `q` 的 `total` 是命中数，绝不覆盖全局 `sessionTotal`。\n      renderDrawer();",
          "      if (Number.isFinite(Number(data?.total))) state.sessionTotal = Number(data.total);\n      renderDrawer();",
        ),
    },
    {
      field: "state",
      needle: "P2-1 死状态 searchTotal 已删除",
      label: "e) state.js 残留 searchTotal: 0",
      mutate: (text) => text.replace("  sessionTotal: 0,", "  sessionTotal: 0,\n  searchTotal: 0,"),
    },
    {
      field: "drawer",
      needle: "W2 组内会话分页",
      label: "f) 组尾退回固定 x/y 模板（计数未知也会显示假计数）",
      mutate: (text) =>
        text.replace(
          "groupOlderLabel(group.rows.length, groupServiceTotal)",
          "`加载更早会话（${group.rows.length}/${groupTotal}）`",
        ),
    },
  ];
  for (const control of controls) {
    const mutated = control.mutate(W2_BASE[control.field]);
    const applied = mutated !== W2_BASE[control.field];
    const results = w2Checks({ ...W2_BASE, [control.field]: mutated });
    const target = results.find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：R11-W2 ${control.label}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}


// ---------- web-attachments-r1：用户消息附件卡片化 + 点击预览（A1 纯函数矩阵 + A2/A3 结构接线） ----------
//
// 用户口径（截图 `mxn0gdpz…`）：web 上用户消息里的附件是一行 `[附件] /home/…png` 纯文本，
// 要像安卓客户端与 DeepSeek 网页版那样变成可点击的卡片、图片直显缩略图、点开侧栏预览。
// 这里钉两件事：① `splitAttachments` 是纯函数且**只剥尾部**（矩阵见 [attachmentMatrixCases]）；
// ② 接线（卡片在正文之上、`<img>` 缩略图、`#attach-preview` / `#image-viewer` 面板）真的存在。
// 行为面（真 DOM 点击 + 真加载的图片 + 面板里的文件内容）在 test/web-render.mjs 场景 F。
const attachMod = await import("../packages/web/attachments.js");
const attachmentSource = read("web/attachments.js");

/** A1 矩阵：输入 → 期望的正文与附件（只剥尾部；正文中间的同样文案不动）。 */
const attachmentMatrixCases = [
  {
    name: "尾部 1 条 [附件] → 剥掉并出 1 张卡（文件名取路径末段）",
    input: "看这张图\n\n[附件] /home/u/.cache/pi-hub/uploads/1a-abc-shot.png",
    text: "看这张图",
    attachments: [{ name: "1a-abc-shot.png", path: "/home/u/.cache/pi-hub/uploads/1a-abc-shot.png" }],
  },
  {
    name: "尾部连续 2 条 [附件] → 两条都剥、顺序保持原行序",
    input: "两个文件\n\n[附件] /tmp/a.png\n[附件] /tmp/b.txt",
    text: "两个文件",
    attachments: [
      { name: "a.png", path: "/tmp/a.png" },
      { name: "b.txt", path: "/tmp/b.txt" },
    ],
  },
  {
    name: "正文中间的 [附件] 行原样保留（只剥尾部，防误吃）",
    input: "引用一行\n[附件] /tmp/mid.txt\n后面还有正文",
    text: "引用一行\n[附件] /tmp/mid.txt\n后面还有正文",
    attachments: [],
  },
  {
    name: "尾部 `📎 name` 行也剥（老客户端乐观气泡的格式），path 为 null",
    input: "看这个\n\n📎 photo.jpg",
    text: "看这个",
    attachments: [{ name: "photo.jpg", path: null }],
  },
  {
    name: "只有附件没有正文 → 正文空串、附件照出",
    input: "[附件] /tmp/only.txt",
    text: "",
    attachments: [{ name: "only.txt", path: "/tmp/only.txt" }],
  },
  {
    name: "没有尾注的纯文本原样返回",
    input: "普通的一行正文",
    text: "普通的一行正文",
    attachments: [],
  },
  {
    name: "空文本 / null 不炸",
    input: "",
    text: "",
    attachments: [],
  },
];

const attachmentKindCases = [
  ["缩略图类：png/jpg/jpeg/webp/gif 都算 image", ["/a/b.PNG", "/a/b.jpg", "/a/b.jpeg", "/a/b.webp", "/a/b.gif"], "image"],
  ["文本类：txt/md/json/csv 都算 text", ["/a/b.txt", "/a/b.md", "/a/b.JSON", "/a/b.csv"], "text"],
  ["代码类：js/mjs/ts/py/sh 都算 code", ["/a/b.js", "/a/b.mjs", "/a/b.ts", "/a/b.py", "/a/b.sh"], "code"],
  ["其它：pdf/zip/无扩展名/null 都算 other", ["/a/b.pdf", "/a/b.zip", "/a/Makefile", null], "other"],
];

const attachmentSizeCases = [
  [12, "12 B"],
  [2048, "2.0 KB"],
  [1536 * 1024, "1.5 MB"],
  [null, ""],
];

/**
 * A1 纯函数矩阵。接受任意 `splitAttachments` 实现：`--selftest` 里换成「全文替换」的旧形状
 * 再跑同一份矩阵（正文中间那条必须红）。
 * @param {(text: string) => {text: string, attachments: Array<any>}} split
 * @param {{kind: Function, size: Function, type: Function, base: Function}} rest
 */
function attachmentMatrixChecks(split, rest) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  for (const c of attachmentMatrixCases) {
    const got = split(c.input);
    add(
      `A1 ${c.name}`,
      JSON.stringify(got) === JSON.stringify({ text: c.text, attachments: c.attachments }),
      `得到 ${JSON.stringify(got)}`,
    );
  }
  for (const [name, paths, expected] of attachmentKindCases) {
    const got = paths.map((p) => rest.kind(p));
    add(`A1 attachmentKind ${name}`, got.every((v) => v === expected), `得到 ${got.join("/")}`);
  }
  for (const [bytes, expected] of attachmentSizeCases) {
    add(`A1 formatFileSize(${String(bytes)}) = 「${expected}」`, rest.size(bytes) === expected, `得到「${rest.size(bytes)}」`);
  }
  add("A1 attachmentTypeLabel：扩展名大写、无扩展名退「文件」", rest.type("/a/b.PnG") === "PNG" && rest.type("/a/Makefile") === "文件", `${rest.type("/a/b.PnG")} / ${rest.type("/a/Makefile")}`);
  add("A1 basenameOf：取路径末段（Windows 分隔符也认）", rest.base("/a/b/c.txt") === "c.txt" && rest.base("C:\\tmp\\d.png") === "d.png", `${rest.base("/a/b/c.txt")} / ${rest.base("C:\\tmp\\d.png")}`);
  return results;
}

for (const result of attachmentMatrixChecks(attachMod.splitAttachments, {
  kind: attachMod.attachmentKind,
  size: attachMod.formatFileSize,
  type: attachMod.attachmentTypeLabel,
  base: attachMod.basenameOf,
})) {
  check(result.name, result.ok, result.detail);
}

/**
 * A2/A3 结构接线：接受任意源文本（`--selftest` 换成旧形状再跑，必红）。
 * @param {{attach: string, messages: string, html: string, css: string}} src
 */
function attachmentWiringChecks({ attach: a, messages: m, html: h, css: c }) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });
  add("A2 用户气泡正文用剥过尾注的那份渲染（renderMarkdown(syncUserAttachments(item))）", m.includes("refs.bubble.innerHTML = renderMarkdown(syncUserAttachments(item))"));
  add(
    "A2 卡片容器插在正文气泡**之前**（用户口径：卡片在气泡之上）",
    a.includes("item.el.insertBefore(host, item.refs.bubble)"),
  );
  add("A2 每条附件一张 .attachment-card（卡片是 button，可点/可聚焦）", a.includes('card.className = `attachment-card is-${kind}`') && a.includes('card.type = "button"'));
  add("A2 卡片文件名用 basename、title 给完整路径", a.includes("name.textContent = att.name") && a.includes("card.title = att.path ?? att.name"));
  add("A2 卡片右侧 `类型 · 大小`（HEAD 拿 content-length，取不到只显类型）", a.includes("attachmentTypeLabel(path)") && a.includes('method: "HEAD"'));
  add(
    "A3 图片附件卡片内直接放 <img>（loading=lazy + /v1/files?path=）",
    a.includes('const img = document.createElement("img");\n    img.className = "attachment-thumb";') &&
      a.includes('img.loading = "lazy"') &&
      (a.includes("/v1/files?path=") || a.includes('`${endpointPath("files")}?path=')),
  );
  add(
    "A3 缩略图规格：最大高 160px + 圆角卡片 + object-fit: cover",
    /\.attachment-thumb\s*\{[^}]*max-height:\s*160px/.test(c) && /\.attachment-thumb\s*\{[^}]*object-fit:\s*cover/.test(c) && /\.attachment-card\s*\{[^}]*border-radius:/.test(c),
  );
  add(
    "A4 右侧预览面板 #attach-preview（role=dialog、aria-modal=false、按用户口径的宽度）",
    h.includes('id="attach-preview"') && /id="attach-preview"[^>]*role="dialog"[^>]*aria-modal="false"/.test(h) &&
      /\.attach-preview\s*\{[^}]*width:\s*min\(520px,\s*42vw\)/.test(c),
  );
  add(
    "A4 全屏图片查看器 #image-viewer（点图片卡才出现）",
    h.includes('id="image-viewer"') && h.includes('id="image-viewer-img"') && a.includes("openImageViewer(att)"),
  );
  add("A4 Esc / 右上 × 都能关（Esc 先关查看器，再关面板）", a.includes('event.key !== "Escape"') && a.includes("closeAttachmentPreview") && a.includes("closeImageViewer"));
  add(
    "A4 文本预览是纯文本（textContent 写入、等宽 pre），**不**渲染 HTML",
    a.includes("pre.textContent = text") && !a.includes("innerHTML = text") && /\.attach-preview-text\s*\{[^}]*white-space:\s*pre-wrap/.test(c),
  );
  add("A4 超限 / 二进制 ⇒「无法预览」+ 下载链接（?download=1）", a.includes('t("attachment.binary")') && a.includes('t("attachment.tooLarge"') && a.includes("&download=1") && ZH["attachment.binary"] === "无法预览（二进制文件）。" && ZH["attachment.tooLarge"] === "无法预览（文件 {size}，超过 {limit} 上限）。");
  add("A4 文本预览上限 512KB（`PREVIEW_TEXT_MAX_BYTES = 512 * 1024`）", a.includes("PREVIEW_TEXT_MAX_BYTES = 512 * 1024"));
  add(
    "A5 401/403 降级文案：按服务端 error.code 区分运维授权（attachment.needToken）与受保护路径（attachment.protectedPath）",
    a.includes('"attachment.needToken"') &&
      a.includes('"attachment.protectedPath"') &&
      a.includes('code === "path_not_allowed"') &&
      ZH["attachment.needToken"] === "这类路径需要运维授权（operator）：请在主机运行 `pi-hub web` 并重新打开浏览器完成一次授权（本机回环默认已授权）。" &&
      ZH["attachment.protectedPath"] === "该路径受保护（配置/凭据目录），网页端无法预览或下载。",
  );
  add(
    "A6 零新依赖：attachments.js 只 import 同目录 state.js（无外部 URL/CDN/新字体）",
    /^import \{[^}]*\} from "\.\/state\.js";$/m.test(a) && !/https?:\/\//.test(a.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "")),
  );
  return results;
}

{
  const sources = { attach: attachmentSource, messages: read("web/messages.js"), html, css };
  for (const result of attachmentWiringChecks(sources)) check(result.name, result.ok, result.detail);
}

/**
 * R2 文案门（403 分口径）：
 * - `attachment.needToken`（需运维授权）必须自足给出 `pi-hub web` 可执行指引（zh/en）；
 * - `attachment.protectedPath`（服务端敏感清单：CONFIG_DIR / AGENT_DIR 非 state / HOME 凭据）不得出现
 *   `pi-hub web` 授权指引——重跑授权也不会放行，写上去只会让本机 operator 误以为「没权限」。
 */
function attachmentGuidanceChecks(zh, en) {
  const bad = [];
  for (const key of ["attachment.needToken"]) {
    if (typeof zh[key] !== "string" || !zh[key].includes("pi-hub web")) bad.push(`zh:${key}`);
    if (typeof en[key] !== "string" || !en[key].includes("pi-hub web")) bad.push(`en:${key}`);
  }
  for (const key of ["attachment.protectedPath"]) {
    if (typeof zh[key] !== "string" || zh[key].includes("pi-hub web")) bad.push(`zh:${key}`);
    if (typeof en[key] !== "string" || en[key].includes("pi-hub web")) bad.push(`en:${key}`);
  }
  return [{ name: "R2 403 文案分口径：needToken 含 `pi-hub web` 授权指引，protectedPath 不含（敏感清单重跑授权也没用）", ok: bad.length === 0, detail: bad.join(",") }];
}
for (const result of attachmentGuidanceChecks(ZH, EN_TABLE)) check(result.name, result.ok, result.detail);

// 阴性控制：把卡片放到正文**之下**、把缩略图换成文字、把剥离换成全文替换 —— 各改一次必红。
if (process.argv.includes("--selftest")) {
  const wiringSources = { attach: attachmentSource, messages: read("web/messages.js"), html, css };
  const wiringControls = [
    {
      label: "卡片放到正文之下（insertBefore → append）",
      needle: "卡片容器插在正文",
      mutate: (src) => ({ ...src, attach: src.attach.replace("item.el.insertBefore(host, item.refs.bubble)", "item.el.append(host)") }),
    },
    {
      label: "去掉缩略图 <img>（改成纯文字卡）",
      needle: "图片附件卡片内直接放 <img>",
      mutate: (src) => ({
        ...src,
        attach: src.attach.replace(
          '  if (kind === "image") {\n    const img = document.createElement("img");',
          '  if (kind === "image") {\n    const img = document.createElement("span");',
        ),
      }),
    },
    {
      label: "缩略图规格改成不限高",
      needle: "缩略图规格",
      mutate: (src) => ({ ...src, css: src.css.replace("  max-height: 160px;\n  object-fit: cover;", "  object-fit: cover;") }),
    },
    {
      label: "403 分类文案退回单一 needToken（去掉 protectedPath）",
      needle: "A5 401/403 降级文案",
      mutate: (src) => ({
        ...src,
        attach: src.attach.replace(
          'code === "path_not_allowed" ? "attachment.protectedPath" : "attachment.needToken"',
          'code === "path_not_allowed" ? "attachment.needToken" : "attachment.needToken"',
        ),
      }),
    },
  ];
  for (const control of wiringControls) {
    const mutated = control.mutate(wiringSources);
    const applied = mutated.attach !== wiringSources.attach || mutated.css !== wiringSources.css;
    const target = attachmentWiringChecks(mutated).find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：${control.label}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
  // R2 旧文案阴控：403 文案退回旧值（无 `pi-hub web` 指引）⇒ 文案门必红。
  const oldZh = { ...ZH, "attachment.needToken": "这类路径需要设备令牌，无法在网页预览或下载。", "attachment.protectedPath": "该路径受保护，网页端无法预览或下载。" };
  const oldCopyRed = attachmentGuidanceChecks(oldZh, EN_TABLE).some((result) => !result.ok);
  if (!oldCopyRed) failures++;
  console.log(`${oldCopyRed ? "PASS" : "FAIL"} SELFTEST 旧形状必红：R2 403 文案退回旧值（无 pi-hub web 指引）`);
  // R2 反向阴控：protectedPath 又写回 `pi-hub web` 授权指引 ⇒ 文案门必红（敏感清单重跑授权也没用）。
  const misleadingZh = { ...ZH, "attachment.protectedPath": `${ZH["attachment.protectedPath"]}请在主机运行 \`pi-hub web\` 并重新打开浏览器完成一次授权。` };
  const misleadingRed = attachmentGuidanceChecks(misleadingZh, EN_TABLE).some((result) => !result.ok);
  if (!misleadingRed) failures++;
  console.log(`${misleadingRed ? "PASS" : "FAIL"} SELFTEST 反向必红：protectedPath 带上 pi-hub web 授权指引`);
  // A1：把「只剥尾部」换成「全文逐行删除」⇒ 正文中间那条用例必红。
  const wholeFileStrip = (text) => {
    const kept = [];
    const attachments = [];
    for (const line of String(text ?? "").split("\n")) {
      const att = /^\[附件\]\s*(.+)$/.exec(line.trim()) ?? /^📎\s*(.+)$/.exec(line.trim());
      if (att) attachments.push({ name: att[1].split("/").pop(), path: line.trim().startsWith("[附件]") ? att[1] : null });
      else kept.push(line);
    }
    return { text: kept.join("\n"), attachments };
  };
  const red = attachmentMatrixChecks(wholeFileStrip, {
    kind: attachMod.attachmentKind,
    size: attachMod.formatFileSize,
    type: attachMod.attachmentTypeLabel,
    base: attachMod.basenameOf,
  }).filter((result) => !result.ok).map((result) => result.name);
  const ok = red.some((name) => name.includes("正文中间的 [附件] 行原样保留"));
  if (!ok) failures++;
  console.log(
    `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：A1 剥离改成全文逐行删除 ⇒ 正文中间的 [附件] 用例必红（红 ${red.length} 条：${red.join(" / ") || "无"}）`,
  );
}

// ---------- dispatch-r13 W-ATT（U2）：输入区/行内编辑附件卡片 + 已发送预览下载（A7 结构接线 + 阴控） ----------
// 用户口径（PLAN §1.3）：附件在输入区以可点卡片存在（可点预览/查看、可移除），正常发送框与行内编辑共用同一交互；
// 已发送卡片与查看器可预览/下载；403 / 无路径分支给确定文案。行为面（真点击/真 DOM）在 web-render 场景 R13-ATT。
const DRAFT_BASE = {
  attach: attachmentSource,
  composer: read("web/composer.js"),
  inlineEdit: read("web/inline-edit.js"),
  sessions: read("web/sessions.js"),
  actions: read("web/actions.js"),
  html,
  css,
};

/** U2 结构接线：接受任意源文本（`--selftest` 换成旧形状再跑，必红）。 */
function r13AttWiringChecks({ attach: a, composer: co, inlineEdit: ie, sessions: se, actions: ac, html: h, css: c }) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  add(
    "U2 输入区卡片与行内编辑共用 attachments.js#renderDraftAttachments（composer 按 images/docs 索引移除 + 重画）",
    /import \{[^}]*renderDraftAttachments[^}]*\} from "\.\/attachments\.js";/.test(co) &&
      co.includes("renderDraftAttachments($(\"attachments\"), draftAttachmentList(), {") &&
      co.includes("onRemove: (index) => {") &&
      co.includes("if (index < state.images.length) state.images.splice(index, 1);") &&
      co.includes("else state.docs.splice(index - state.images.length, 1);") &&
      co.includes("src: `data:${img.mimeType};base64,${img.data}`") &&
      co.includes("...state.docs.map((doc) => ({ name: doc.name, path: doc.path })),"),
  );
  add(
    "U2 共用卡片：每颗 = chip-open（button，aria-label 查看附件）+ chip-remove（button，aria-label 移除附件），空时 host.hidden",
    a.includes('chip.className = "chip attach-chip"') &&
      a.includes('open.className = "chip-open"') &&
      a.includes('open.type = "button"') &&
      a.includes('open.setAttribute("aria-label", t("attachment.viewAria", { name }))') &&
      a.includes('remove.className = "chip-remove"') &&
      a.includes('remove.setAttribute("aria-label", t("attachment.removeAria", { name }))') &&
      a.includes('open.addEventListener("click", () => openDraftAttachment(att));') &&
      a.includes("host.hidden = !list.length;"),
  );
  add(
    "U2 chip 点击路由：图片（本地 src 或图片扩展名）→ 全屏查看器；其他 → 右侧预览面板（分派判据在模型层 attachmentTapAction）",
    /export function openDraftAttachment\(att\) \{/.test(a) &&
      a.includes('const action = attachmentTapAction({ isImage: attachmentKind(att?.path) === "image", src: att?.src, path: att?.path });') &&
      a.includes("action === ATTACHMENT_TAP_ACTIONS.PREVIEW_IMAGE || action === ATTACHMENT_TAP_ACTIONS.OPEN_LOCAL") &&
      a.includes("else void openAttachmentPreview(att);"),
  );
  add(
    "U2 图片查看器带下载入口：#image-viewer-download（<a download>）；openImageViewer 写 href/download，close 收起",
    h.includes('id="image-viewer-download"') && /<a id="image-viewer-download"[^>]*download/.test(h) &&
      a.includes('const link = $("image-viewer-download");') &&
      a.includes("link.href = att.src || fileUrl(att.path, { download: true });") &&
      a.includes('link.setAttribute("download", att.name || basenameOf(att.path));') &&
      a.includes("link.hidden = false;") &&
      a.includes('$("image-viewer-download").hidden = true;') &&
      /\.image-viewer-download\s*\{[^}]*position:\s*absolute/.test(c),
  );
  add(
    "U2 行内编辑框：attachBox 挂在编辑框里、复用同一个 renderDraftAttachments；移除即 splice edit.attachments 并重画",
    ie.includes('attachBox.className = "attachments inline-edit-attachments";') &&
      ie.includes("editor.append(textarea, attachBox, row);") &&
      ie.includes("renderDraftAttachments(edit.attachBox, edit.attachments, {") &&
      ie.includes("edit.attachments.splice(index, 1);") &&
      ie.includes("renderEditAttachments();") &&
      ie.includes("attachments, attachBox };"),
  );
  add(
    "U2 行内编辑新上传 = 卡片（push {name,path} + 重画），不再把 `[附件] path` 裸拼进 textarea",
    ie.includes("edit.attachments.push({ name: payload?.name ?? file.name, path });") &&
      !ie.includes("[附件] ${path}"),
    ie.slice(ie.indexOf("fileInput.addEventListener"), ie.indexOf("if (target.refs.tools")),
  );
  add(
    "U2 行内编辑提交：附件按 path 去重后拼尾注（[附件] path；空 path 回 📎 name）；取消只还原气泡（不改原消息）",
    ie.includes("const key = att.path ?? `📎 ${att.name}`;") &&
      ie.includes('allAttachments.map((att) => (att.path ? t("composer.attachmentRef", { path: att.path }) : `📎 ${att.name}`))') &&
      ie.includes("restoreAndClear(edit.item);") &&
      !/item\.text\s*=/.test(ie),
    ie.slice(ie.indexOf("const bodyText = split.text.trim();"), ie.indexOf("edit.sendBtn.disabled = true;")),
  );
  add(
    "U2 行内编辑失败语义：回滚失败保留编辑框/文本/附件（先 if (!done) return，成功后才 restoreAndClear）",
    ie.includes("if (!done) {") &&
      ie.includes("edit.sendBtn.disabled = false;") &&
      ie.includes("edit.cancelBtn.disabled = false;") &&
      ie.indexOf("if (!done) {") < ie.indexOf("restoreAndClear(item);"),
  );
  add(
    "U2 401/403 / 无路径分支文案确定：运维授权/受保护路径/老 📎 只有文件名各给确定文案",
    a.includes('"attachment.needToken"') &&
      a.includes('"attachment.protectedPath"') &&
      a.includes('t("attachment.noPath")') &&
      ZH["attachment.needToken"] === "这类路径需要运维授权（operator）：请在主机运行 `pi-hub web` 并重新打开浏览器完成一次授权（本机回环默认已授权）。" &&
      ZH["attachment.protectedPath"] === "该路径受保护（配置/凭据目录），网页端无法预览或下载。" &&
      ZH["attachment.noPath"] === "这条附件只有文件名，没有可预览或下载的路径。" &&
      /if \(status === 401 \|\| status === 403\) \{[\s\S]{0,700}?syncPreviewActions\(previewPath, pathName, \{ canDownload: false \}\)/.test(a),
  );
  add(
    "附件预览侧栏：始终显示磁盘路径行 + 复制路径/复制内容/保存到本地按钮（非仅 403 才给路径）",
    h.includes('id="attach-preview-path"') && h.includes('id="attach-preview-copy-path"') &&
      h.includes('id="attach-preview-copy-content"') && h.includes('id="attach-preview-download"') &&
      a.includes("pathEl.hidden = !path;") && a.includes('pathEl.textContent = path || "";') &&
      a.includes("copyPath.hidden = !path;") && a.includes("download.hidden = !path || !canDownload;") &&
      a.includes("fileUrl(path, { download: true })") && a.includes('from "./clipboard.js"') &&
      a.includes("await copyText(text)") && !a.includes("navigator.clipboard") &&
      a.includes('t("attachment.copyPath")') && a.includes('t("attachment.copyContent")') &&
      a.includes('t("attachment.saveLocal")') && a.includes("syncPreviewActions(previewPath, pathName);") &&
      ZH["attachment.copyPath"] === "复制路径" && ZH["attachment.saveLocal"] === "保存到本地" &&
      EN_TABLE["attachment.copyPath"] === "Copy path" && EN_TABLE["attachment.saveLocal"] === "Save locally",
  );
  add(
    "附件预览面板内 Ctrl+A 只选面板正文（不选整页）",
    a.includes("(event.ctrlKey || event.metaKey)") && a.includes('String(event.key ?? "").toLowerCase() === "a"') &&
      a.includes("panel.contains(event.target)") && a.includes("range.selectNodeContents(body)") &&
      a.includes("event.preventDefault();"),
  );
  add(
    "切换会话自动收起附件预览/图片查看器（openSession 与 resetSessionView 都收）",
    se.includes('import { closeAttachmentPreview, closeImageViewer } from "./attachments.js";') &&
      se.includes("export function closeAttachmentOverlays() {") &&
      /export async function openSession[\s\S]*?closeAttachmentOverlays\(\);[\s\S]*?closeDrawer\(\);/.test(se) &&
      ac.includes("closeAttachmentOverlays") && /export async function resetSessionView[\s\S]*?closeAttachmentOverlays\(\);/.test(ac),
  );
  add(
    "U2 样式：编辑框附件行 flex:none；chip-open 可点主体（focus-visible 可见）",
    /\.msg-inline-edit \.inline-edit-attachments\s*\{[^}]*flex:\s*none/.test(c) &&
      /\.chip \.chip-open\s*\{[^}]*display:\s*inline-flex/.test(c) &&
      /\.chip \.chip-open:focus-visible/.test(c) &&
      /\.chip \.chip-remove:focus-visible/.test(c),
  );
  return results;
}

for (const result of r13AttWiringChecks(DRAFT_BASE)) check(result.name, result.ok, result.detail);

// U2 阴性控制：每条把对应实现改回旧形状 ⇒ 必红（替换未命中源码也计 FAIL，不假绿）。
if (process.argv.includes("--selftest")) {
  const controls = [
    {
      field: "composer",
      needle: "U2 输入区卡片与行内编辑共用",
      label: "输入区 chip 只能看不能移除（onRemove 丢掉）",
      mutate: (t) => t.replace("onRemove: (index) => {", "onKeep: (index) => {"),
    },
    {
      field: "attach",
      needle: "U2 共用卡片",
      label: "chip 不绑定点击（旧形状：输入区附件不可点开）",
      mutate: (t) => t.replace('open.addEventListener("click", () => openDraftAttachment(att));', "void att;"),
    },
    {
      field: "attach",
      needle: "U2 图片查看器带下载入口",
      label: "查看器下载链接退回不带 download=1（无下载入口旧形状）",
      mutate: (t) => t.replace("link.href = att.src || fileUrl(att.path, { download: true });", "link.href = att.src || fileUrl(att.path);"),
    },
    {
      field: "inlineEdit",
      needle: "U2 行内编辑框",
      label: "编辑框不挂附件卡片容器（旧形状：附件只存不显示）",
      mutate: (t) => t.replace("editor.append(textarea, attachBox, row);", "editor.append(textarea, row);"),
    },
    {
      field: "inlineEdit",
      needle: "U2 行内编辑新上传",
      label: "新上传把 `[附件] path` 裸文本拼回 textarea（旧形状）",
      mutate: (t) =>
        t.replace(
          "        renderEditAttachments();\n",
          '        textarea.value = `${textarea.value}${textarea.value ? "\\n\\n" : ""}[附件] ${path}`;\n',
        ),
    },
    {
      field: "attach",
      needle: "U2 401/403 / 无路径分支文案确定",
      label: "403 文案退回旧形状（不说也下载不了）",
      mutate: (t) =>
        t.replace(
          'code === "path_not_allowed" ? "attachment.protectedPath" : "attachment.needToken"',
          'code === "path_not_allowed" ? "attachment.binary" : "attachment.binary"',
        ),
    },
    {
      field: "attach",
      needle: "附件预览侧栏：始终显示磁盘路径行",
      label: "路径行退回只在 403 分支显示（旧形状）",
      mutate: (t) => t.replace('pathEl.hidden = !path;', 'pathEl.hidden = true;'),
    },
    {
      field: "attach",
      needle: "附件预览侧栏：始终显示磁盘路径行",
      label: "复制改回裸 navigator.clipboard（绕过 clipboard.js 兜底）",
      mutate: (t) => t.replace("await copyText(text)", "await navigator.clipboard.writeText(text)"),
    },
    {
      field: "attach",
      needle: "附件预览面板内 Ctrl+A",
      label: "Ctrl+A 不拦截（选中整页旧形状）",
      mutate: (t) => t.replace("range.selectNodeContents(body);", "range.selectNodeContents(document.documentElement);"),
    },
    {
      field: "sessions",
      needle: "切换会话自动收起",
      label: "切会话不收起预览面板（旧形状）",
      mutate: (t) => t.replace("  closeAttachmentOverlays();\n  closeDrawer();", "  closeDrawer();"),
    },
  ];
  for (const control of controls) {
    const mutated = control.mutate(DRAFT_BASE[control.field]);
    const applied = mutated !== DRAFT_BASE[control.field];
    const results = r13AttWiringChecks({ ...DRAFT_BASE, [control.field]: mutated });
    const target = results.find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：W-ATT ${control.label}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}

// ---------- mobile-ux-r1：工作区「不活跃」+ 侧边「收起本轮」（契约 A/B 结构 + 阴性控制） ----------
function uxR1Checks(src) {
  const results = [];
  const sink = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });
  const { html: h, css: c, runFold, drawer, dialogs, sessions, messages, foldMemory, processGroup, workspaces, modelView, sessionDelete, checkIntents, app: appSrc } = src;
  const slice = (text, open, close) => {
    const from = text.indexOf(open);
    const to = from < 0 ? -1 : text.indexOf(close, from);
    return from >= 0 && to > from ? text.slice(from, to) : "";
  };
  const innerFirstLine = (openTagHtml) => {
    const at = openTagHtml.indexOf(">");
    return at < 0 ? "" : openTagHtml.slice(at + 1).trimStart().split("\n")[0].trim();
  };
  const groupMenu = slice(h, '<div id="group-menu"', "</div>");
  const foldRowHtml = slice(h, '<div id="run-fold-row"', "</div>");
  const drawerRender = slice(drawer, "function renderDrawer()", "function setSubText(");
  const toggleInactiveBody = slice(dialogs, "export async function toggleWorkspaceInactive()", "export function toggleGroupCollapsed()");
  const groupMenuBody = slice(dialogs, "export function toggleGroupMenu(", "export function toggleSessionMenu(");
  const postInactiveBody = slice(sessions, "export async function postWorkspaceInactive(", "export async function refreshSessionList(");
  const openSessionBody = slice(sessions, "export async function openSession(", "// ---------- 抽屉搜索");
  const foldRunBody = slice(runFold, "export function foldCurrentRun()", "export function bindRunFold()");
  const refreshBody = slice(runFold, "export function refreshRunFoldRow()", "export function positionRunFoldRow()");
  const groupsBody = slice(runFold, "export function lastTurnGroupsOf(", "export function refreshRunFoldRow()");
  const posBody = slice(runFold, "export function positionRunFoldRow()", "export function foldCurrentRun()");

  // ---- 契约 A：工作区「不活跃」标记 ----
  sink(
    "A1 组头 ⋮ 菜单新增一项 #btn-group-inactive（默认文案「标记为不活跃」，在 #group-menu 内）",
    /id="btn-group-inactive"[^>]*data-i18n="workspaces\.markInactive"/.test(groupMenu) && ZH["workspaces.markInactive"] === "标记为不活跃",
  );
  sink(
    "A2 抽屉 inactive 折叠段标题逐字「已标记不活跃（N）」（纯函数 inactiveSectionTitle，drawer 用它）",
    workspaces.includes('export let INACTIVE_SECTION_LABEL = t("workspaces.inactiveSection");')
      && workspaces.includes('return t("workspaces.inactiveSectionTitle", { n });')
      && ZH["workspaces.inactiveSection"] === "已标记不活跃" && ZH["workspaces.inactiveSectionTitle"] === "已标记不活跃（{n}）"
      && drawerRender.includes("inactiveSectionTitle(inactiveTotal)"),
  );
  sink(
    "A3 折叠段默认收起（本屏态、不写长期 prefs）；搜索非空时展开且可被搜到",
    drawer.includes("let inactiveSectionExpanded = false;")
      && drawerRender.includes("const expanded = searching || inactiveSectionExpanded;")
      && drawerRender.includes("sectionBody.hidden = !expanded;")
      && !slice(drawerRender, "const inactiveTotal = inactiveGroups.length;", "const renderGroup =").includes("store("),
  );
  sink(
    "A4 普通分组里不再出现 inactive 工作区（按 workspaceIsInactive 拆分），折叠段内仍画完整组头/会话行",
    drawerRender.includes("workspaceIsInactive(state.workspaces, group.path)")
      && drawerRender.includes("inactiveGroups.push(group)")
      && /for \(const group of activeGroups\) renderGroup\(group, list\);/.test(drawerRender)
      && drawerRender.includes("for (const group of inactiveGroups) renderGroup(group, sectionBody);"),
  );
  sink(
    "A5 非搜索态：首屏没载入会话的 inactive 工作区也从 /v1/workspaces 收进折叠段（搜索态经 workspaceHitGroups 可搜到）",
    drawerRender.includes("inactiveWorkspaceGroups(state.workspaces, sessionGroups.map((g) => g.path))")
      && drawerRender.includes("if (!searching)")
      && drawerRender.includes("const splitHits = splitByInactive(workspaceHits);"),
  );
  sink(
    "A6 组头菜单文案两态（未标记「标记为不活跃」/ 已标记「取消不活跃标记」），未分类组隐藏该项",
    groupMenuBody.includes("workspaceIsInactive(state.workspaces, groupMenuCwd)")
      && groupMenuBody.includes("inactiveBtn.textContent = inactiveMenuLabel(inactive);")
      && groupMenuBody.includes("inactiveBtn.hidden = !groupMenuCwd;")
      && workspaces.includes('return inactive ? t("workspaces.unmarkInactive") : t("workspaces.markInactive");')
      && ZH["workspaces.unmarkInactive"] === "取消不活跃标记" && ZH["workspaces.markInactive"] === "标记为不活跃",
  );
  sink(
    "A7 ⋮ 菜单项已接到 toggleWorkspaceInactive（bindDialogs）",
    dialogs.includes('$("btn-group-inactive").addEventListener("click", () => toggleWorkspaceInactive());'),
  );
  sink(
    "A8 标记动作：POST → 当前会话属于该工作区则回空新会话视图（复用 resetToEmptyView，不 DELETE）→ 刷新列表",
    toggleInactiveBody.includes("const inactive = !workspaceIsInactive(state.workspaces, cwd);")
      && toggleInactiveBody.includes("await postWorkspaceInactive(cwd, inactive);")
      && toggleInactiveBody.includes("if (inactive && state.sessionId && currentPath === normalizeWorkspacePath(cwd)) {")
      && toggleInactiveBody.includes("resetToEmptyView();")
      && toggleInactiveBody.includes("await loadSessions().catch(() => {});")
      && !toggleInactiveBody.includes("/v1/sessions")
      && !toggleInactiveBody.includes("delete=1")
      && toggleInactiveBody.indexOf("postWorkspaceInactive(cwd") < toggleInactiveBody.indexOf("resetToEmptyView()")
      && toggleInactiveBody.indexOf("resetToEmptyView()") < toggleInactiveBody.indexOf("await loadSessions()"),
  );
  sink(
    "A9 空会话视图复用既有关闭当前会话视图路径（session-delete.js#resetToEmptyView 导出，不新增删除）",
    sessionDelete.includes("export function resetToEmptyView() {") && dialogs.includes('import { resetToEmptyView } from "./session-delete.js";'),
  );
  sink(
    "A10 POST /v1/workspaces/inactive {path, inactive}（path 先归一化，inactive 布尔）",
    postInactiveBody.includes("normalizeWorkspacePath(path)")
      && (postInactiveBody.includes('api("/v1/workspaces/inactive", { method: "POST", body: { path: normalized, inactive: Boolean(inactive) } })')
        || postInactiveBody.includes('api(endpointPath("workspaces-inactive"), { method: "POST", body: { path: normalized, inactive: Boolean(inactive) } })')),
  );
  sink(
    "A11 切回自动复活：openSession 发现该工作区 inactive ⇒ 先 POST inactive:false（失败不阻断）再按原路径打开",
    openSessionBody.includes("workspaceIsInactive(state.workspaces, revivePath)")
      && openSessionBody.includes("await postWorkspaceInactive(revivePath, false).catch(() => {});")
      && openSessionBody.includes("loadSessions().catch(() => {});")
      && openSessionBody.indexOf("postWorkspaceInactive(revivePath, false)") > 0
      && openSessionBody.indexOf("postWorkspaceInactive(revivePath, false)") < openSessionBody.indexOf("api(historyPageQuery("),
  );
  sink(
    "A12 折叠段 CSS：.inactive-toggle 可折叠 + .inactive-groups[hidden] display:none",
    /(?:^|\n)\.inactive-toggle\s*\{/.test(c) && /\.inactive-toggle\[aria-expanded="true"\]::before\s*\{[^}]*transform:\s*rotate\(90deg\)/.test(c)
      && /\.inactive-groups\[hidden\]\s*\{[^}]*display:\s*none/.test(c),
  );

  // ---- 契约 B：侧边「收起本轮」 ----
  sink(
    "B1 HTML：I-5 侧边 pill 宿主 #run-fold-row 在 #messages 之后、#scroll-progress 之前；标记在首行",
    h.indexOf('id="run-fold-row"') > h.indexOf('<main id="messages"')
      && h.indexOf('id="run-fold-row"') < h.indexOf('id="scroll-progress"')
      && innerFirstLine(foldRowHtml) === "<!-- intent:I-5 -->",
  );
  sink(
    "B2 文案与默认隐藏：按钮「收起本轮」，aria-label/title「收起本轮过程」，初始 hidden",
    /id="btn-fold-run"[^>]*data-i18n="jump\.foldRun"[^>]*data-i18n-attr="aria-label:jump\.foldRunAria;title:jump\.foldRunAria"[^>]*hidden/.test(foldRowHtml) && ZH["jump.foldRun"] === "收起本轮" && ZH["jump.foldRunAria"] === "收起本轮过程",
  );
  sink(
    "B3 槽位 left × center：行容器零高绝对定位（不 fixed/不占空间/无 right），pointer-events:none、pill 自身 auto",
    /(?:^|\n)\.run-fold-row\s*\{[^}]*position:\s*absolute/.test(c)
      && /(?:^|\n)\.run-fold-row\s*\{[^}]*left:\s*0/.test(c)
      && /(?:^|\n)\.run-fold-row\s*\{[^}]*height:\s*0/.test(c)
      && /(?:^|\n)\.run-fold-row\s*\{[^}]*pointer-events:\s*none/.test(c)
      && !/(?:^|\n)\.run-fold-row\s*\{[^}]*position:\s*fixed/.test(c)
      && !/(?:^|\n)\.run-fold-row\s*\{[^}]*right:/.test(c)
      && /class="jump run-fold"/.test(foldRowHtml)
      && /\.jump\s*\{[^}]*pointer-events:\s*auto/.test(c),
  );
  sink(
    "B4 几何贴左缘 + 消息区垂直中线（JS 按 #messages 实测中线写 top，不占纵向空间）",
    runFold.includes("boxRect.top - appRect.top + boxRect.height / 2")
      && runFold.includes("row.style.top = `${Math.round("),
  );
  sink(
    "B5 可见性 = 最后一轮存在 ≥1 个展开态过程组 **且** 视野在过程中部（复用纯函数 collapseRunVisibility + viewportInExpandedProcessMiddle）；否则 hidden",
    refreshBody.includes("collapseRunVisibility(expanded.length > 0, inMiddle)")
      && refreshBody.includes("viewportInExpandedProcessMiddle({")
      && refreshBody.includes("btn.hidden = !shown;")
      && modelView.includes("export function collapseRunVisibility(turnHasExpandedGroup, viewportInProcessMiddle)")
      && modelView.includes("export function viewportInExpandedProcessMiddle("),
  );
  sink(
    "B6 只认最后一轮（lastTurnItems 从最后一条 user 切片；lastTurnGroupsOf 只遍历本轮 item.refs.processGroups）",
    groupsBody.includes("lastTurnItems(items)") && groupsBody.includes("item?.refs?.processGroups")
      && modelView.includes("for (let i = list.length - 1; i >= 0; i -= 1)")
      && modelView.includes('if (list[i]?.role === "user")')
      && modelView.includes("return list.slice(start);"),
  );
  sink(
    "B7 点击原子折叠当前轮全部过程组：标记本轮 + touched + rememberFold + setDetailsOpen(false) + 补偿通道 + 刷新",
    foldRunBody.includes("markRunCollapsed(turnKeyOf(items, turn[0]))")
      && foldRunBody.includes("for (const el of lastTurnGroupsOf(items))")
      && foldRunBody.includes('el.dataset.touched = "1";')
      && foldRunBody.includes("rememberFold(el.dataset.key, false);")
      && foldRunBody.includes("noteFoldBefore(el);")
      && foldRunBody.includes("setDetailsOpen(el, false)")
      && foldRunBody.includes('el.dataset.auto = "fold";')
      && foldRunBody.includes("refreshRunFoldRow();")
      && !foldRunBody.includes('querySelectorAll(".process-group")'),
  );
  sink(
    "B8 本轮后续新流式块不得自动重开：resolveFoldOpen 吃 runCollapsed，process-group 把本轮 runCollapsed 传进去",
    foldMemory.includes("if (runCollapsed && !touched) return false;")
      && processGroup.includes("runCollapsed: Boolean(state.runCollapsed)")
      && processGroup.includes("const runCollapsed = isRunCollapsed(turn.key)"),
  );
  sink(
    "B9 渲染帧刷新接线：patchItem/toggle/renderMessages 都刷 pill；bindMessages 装 bindRunFold",
    (messages.match(/refreshRunFoldRow\(\)/g) ?? []).length >= 5
      && messages.includes("bindRunFold();")
      && slice(messages, "export function bindMessages()", "bindRunFold();").includes("runFold: refreshRunFoldRow"),
  );
  sink(
    "B10 I-3/I-4 语义不变（过程组单组折叠 + 顶栏 ⋯ 收起全部过程原样保留）",
    html.includes('id="btn-process-fold"') && html.includes("收起全部过程")
      && processGroup.includes("/* intent:I-3 */")
      && messages.includes("foldedAll: foldedAllNow()")
      && appSrc.includes("applyProcessFolded(!processFoldedNow())"),
  );
  sink(
    "B11 真源门：check-ui-intents FROZEN_SLOTS I-5 = left×center，且 selftest 保留槽位漂移必红样本",
    checkIntents.includes('"I-5": "left×center"') && checkIntents.includes('expectCode: "slot-lock"'),
  );
  return results;
}

const UX_R1_BASE = {
  html,
  css,
  runFold: read("web/run-fold.js"),
  drawer: read("web/drawer.js"),
  dialogs: read("web/dialogs.js"),
  sessions: read("web/sessions.js"),
  messages: read("web/messages.js"),
  foldMemory: read("web/fold-memory.js"),
  processGroup: read("web/process-group.js"),
  workspaces: read("web/workspaces.js"),
  modelView: read("web/model-view.js"),
  sessionDelete: read("web/session-delete.js"),
  checkIntents: read("scripts/check-ui-intents.mjs"),
  app,
};
for (const result of uxR1Checks(UX_R1_BASE)) {
  check(result.name, result.ok, result.detail);
}

// mobile-ux-r1 阴性控制：每条断言注入旧形状/坏实现 ⇒ 必红（替换未命中源码也计 FAIL，不假绿）。
if (process.argv.includes("--selftest")) {
  const controls = [
    {
      field: "workspaces",
      needle: "inactive 折叠段标题逐字",
      mutate: (text) => text.replace('export let INACTIVE_SECTION_LABEL = t("workspaces.inactiveSection");', 'export let INACTIVE_SECTION_LABEL = t("workspaces.markInactive");'),
    },
    {
      field: "drawer",
      needle: "折叠段默认收起",
      mutate: (text) => text.replace("const expanded = searching || inactiveSectionExpanded;", "const expanded = true;"),
    },
    {
      field: "drawer",
      needle: "普通分组里不再出现 inactive 工作区",
      mutate: (text) => text.replace("if (workspaceIsInactive(state.workspaces, group.path)) inactive.push(group);\n      else active.push(group);", "active.push(group);"),
    },
    {
      field: "dialogs",
      needle: "组头菜单文案两态",
      mutate: (text) => text.replace("inactiveBtn.textContent = inactiveMenuLabel(inactive);", 'inactiveBtn.textContent = "标记为不活跃";'),
    },
    {
      field: "dialogs",
      needle: "标记动作：POST",
      mutate: (text) => text.replace("    resetToEmptyView();\n", ""),
    },
    {
      field: "sessions",
      needle: "切回自动复活",
      mutate: (text) => text.replace("await postWorkspaceInactive(revivePath, false).catch(() => {});", ""),
    },
    {
      field: "runFold",
      needle: "几何贴左缘",
      mutate: (text) => text.replace("row.style.top = `${Math.round(boxRect.top - appRect.top + boxRect.height / 2)}px`;", "row.style.top = `${Math.round(boxRect.top - appRect.top)}px`;"),
    },
    {
      field: "runFold",
      needle: "可见性 = 最后一轮存在",
      mutate: (text) => text.replace("if (btn.hidden !== !shown) btn.hidden = !shown;", "btn.hidden = false;"),
    },
    {
      field: "runFold",
      needle: "点击原子折叠当前轮全部过程组",
      mutate: (text) => text.replace("    rememberFold(el.dataset.key, false);\n", ""),
    },
    {
      field: "foldMemory",
      needle: "本轮后续新流式块不得自动重开",
      mutate: (text) => text.replace("  if (runCollapsed && !touched) return false;\n", ""),
    },
    {
      field: "checkIntents",
      needle: "真源门",
      mutate: (text) => text.replace('"I-5": "left×center"', '"I-5": "bottom×start"'),
    },
  ];
  for (const control of controls) {
    const mutated = control.mutate(UX_R1_BASE[control.field]);
    const applied = mutated !== UX_R1_BASE[control.field];
    const results = uxR1Checks({ ...UX_R1_BASE, [control.field]: mutated });
    const target = results.find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：mobile-ux-r1 ${control.needle}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}

// ---------- dispatch-r11 W4：web 排队撤回（排队条 + 单条 × + 撤回并编辑 / Alt+Up）----------
// 判据面：源文本接受任一实现（`--selftest` 把三种旧形状换回来各跑一遍，必红）。
const W4_BASE = {
  state: read("web/state.js"),
  modelQueue: read("web/model-queue.js"),
  composer: read("web/composer.js"),
  app: read("web/app.js"),
  html,
  css,
};
/** 源文本切片：`open` 起点到其后第一个 `close` 之前（找不到返回空串）。 */
const w4Between = (text, open, close) => {
  const from = text.indexOf(open);
  const to = from >= 0 && close ? text.indexOf(close, from + open.length) : -1;
  return from >= 0 && to > from ? text.slice(from, to) : "";
};
/**
 * W4 断言面（接受任意一份源文本）。
 * @param {{state:string, modelQueue:string, composer:string, app:string, html:string, css:string}} src
 * @returns {Array<{name:string, ok:boolean, detail:string}>}
 */
function w4Checks(src) {
  const { state: stateSrc, modelQueue: modelQueueSrc, composer: composerSrc, app: appSrc, html: htmlSrc, css: cssSrc } = src;
  const results = [];
  const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const dequeueBody = w4Between(stateSrc, "export async function dequeueAll()", "\n}\n");
  const removeBody = w4Between(stateSrc, "export async function removeQueuedItem", "\n}\n");
  const renderBody = w4Between(stateSrc, "export function renderQueueBar()", "\n}\n");
  const keydown = w4Between(composerSrc, '$("prompt").addEventListener("keydown"', "  });");
  const appQueue = w4Between(appSrc, 'case "queue": {', "break;");
  check(
    "W4 queue 帧：app.js 走 state.js#applyQueueFrame（独立夹具入口），state.queue 落 steering/followUp",
    appQueue.includes("applyQueueFrame(ev)") &&
      /import\s*\{[^}]*applyQueueFrame[^}]*\}\s*from\s*"\.\/state\.js"/.test(appSrc) &&
      /queue:\s*\{\s*steering:\s*\[\],\s*followUp:\s*\[\]\s*\}/.test(stateSrc),
  );
  check(
    "W4 排队条在输入框上方（#queue-bar 在 footer.composer 内、composer-row 之前）+ 样式",
    /<div id="queue-bar" class="queue-bar" hidden><\/div>/.test(htmlSrc) &&
      htmlSrc.indexOf('id="queue-bar"') > htmlSrc.indexOf('<footer class="composer">') &&
      htmlSrc.indexOf('id="queue-bar"') < htmlSrc.indexOf('<div class="composer-row">') &&
      /\.queue-bar\s*\{[^}]*display:\s*flex/.test(cssSrc) &&
      /\.queue-item\s*\{/.test(cssSrc),
  );
  check(
    "W4 每条 ×：走 POST /queue/remove {kind,index}，回包重画排队条",
    (removeBody.includes("/v1/sessions/${state.sessionId}/queue/remove")
      || removeBody.includes('endpointPath("session-queue-remove", { id: state.sessionId })')) &&
      removeBody.includes("body: { kind, index }") &&
      removeBody.includes("state.queue = merged.stale ? prev : merged.queue;") &&
      renderBody.includes('remove.addEventListener("click", () => removeQueuedItem(row.kind, row.index))'),
  );
  check(
    "W4 撤回并编辑 / Alt+Up：走 POST /queue/clear（不是 remove 单条），且「撤回并编辑」按钮接线",
    (dequeueBody.includes("/v1/sessions/${state.sessionId}/queue/clear")
      || dequeueBody.includes('endpointPath("session-queue-clear", { id: state.sessionId })')) &&
      !dequeueBody.includes("/queue/remove") &&
      !dequeueBody.includes('session-queue-remove') &&
      renderBody.includes('edit.addEventListener("click", dequeueAll)') &&
      renderBody.includes('edit.textContent = t("state.queueEditAll")') &&
      ZH["state.queueEditAll"] === "撤回并编辑",
  );
  check(
    "W4 Alt+Up 键位接线：prompt keydown 认 event.altKey + ArrowUp 并调 dequeueAll()",
    /event\.altKey\s*&&\s*event\.key\s*===\s*"ArrowUp"/.test(keydown) &&
      keydown.indexOf("event.altKey") < keydown.indexOf("dequeueAll()") &&
      keydown.includes("event.preventDefault()"),
  );
  check(
    "W4 草稿前置拼接（不覆盖）：空行连接 [queued, draft] + dequeueAll 写 plan.text",
    modelQueueSrc.includes('const queued = rows.map((row) => row.text).join("\\n\\n");') &&
      modelQueueSrc.includes('const text = [queued, draft].filter((part) => part.trim()).join("\\n\\n");') &&
      dequeueBody.includes('dequeuePlan(data, input?.value ?? ""') &&
      dequeueBody.includes("input.value = plan.text") &&
      !/input\.value\s*=\s*[^;]*(?:queued|rows)/.test(dequeueBody),
  );
  check(
    "W4 0 条分支：提示「没有可撤回的排队消息」（不得弹「已取回 0 条」），成功才弹「已取回 N 条排队消息」",
    /if \(plan\.count === 0\)\s*\{\s*\n\s*queueDeps\.toast\?\.\(t\("state\.queueNone"\)\);\s*\n\s*return;\s*\n\s*\}/.test(dequeueBody) &&
      dequeueBody.includes('queueDeps.toast?.(t("state.queueRestored", { count: plan.count }))') &&
      !dequeueBody.includes("已取回 0 条") &&
      dequeueBody.indexOf('t("state.queueNone")') < dequeueBody.indexOf('t("state.queueRestored"') &&
      ZH["state.queueNone"] === "没有可撤回的排队消息" && ZH["state.queueRestored"] === "已取回 {count} 条排队消息",
  );
  check(
    "W4 切会话清排队条（旧会话的队列不带进新会话）",
    composerSrc.includes("if (previous !== nextKey) clearQueue();") &&
      stateSrc.includes("export function clearQueue()"),
  );
  check(
    "N3 撤回编辑只回填文档（图片不回填输入区）+ dequeueAll 先消费登记再判 0 条（根因 3）",
    /function restoreRestoredAttachments\(plan\) \{\s*\n\s*const docs = Array\.isArray\(plan\?\.docs\) \? plan\.docs : \[\];/.test(stateSrc)
      && !w4Between(stateSrc, "function restoreRestoredAttachments(plan) {", "\n}\n").includes("state.images")
      && dequeueBody.includes("dropQueuedAttachments(sessionId")
      && dequeueBody.indexOf("dropQueuedAttachments(sessionId") < dequeueBody.indexOf("if (plan.count === 0)"),
  );
  return results;
}
for (const result of w4Checks(W4_BASE)) check(result.name, result.ok, result.detail);

// W4 阴性控制（`--selftest`）：a) clear 换 remove 单条；b) 草稿被覆盖；c) 0 条也弹「已取回 0 条」——各自必红。
if (process.argv.includes("--selftest")) {
  const controls = [
    {
      label: "a) clear 换成 remove 单条",
      needle: "撤回并编辑 / Alt+Up",
      mutate: (text) =>
        text.replace('endpointPath("session-queue-clear", { id: state.sessionId })', 'endpointPath("session-queue-remove", { id: state.sessionId })'),
    },
    {
      label: "b) 草稿被覆盖而不是前置拼接",
      field: "modelQueue",
      needle: "草稿前置拼接",
      mutate: (text) => text.replace('const text = [queued, draft].filter((part) => part.trim()).join("\\n\\n");', "const text = draft;"),
    },
    {
      label: "c) 0 条也弹「已取回 0 条」",
      needle: "0 条分支",
      mutate: (text) => text.replaceAll('t("state.queueNone")', 't("state.queueRestoredOne")'),
    },
  ];
  for (const control of controls) {
    const field = control.field ?? "state";
    const mutated = control.mutate(W4_BASE[field]);
    const applied = mutated !== W4_BASE[field];
    const results = w4Checks({ ...W4_BASE, [field]: mutated });
    const target = results.find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    if (!applied || !red) failures++;
    console.log(
      `${applied && red ? "PASS" : "FAIL"} SELFTEST 旧形状必红：W4 ${control.label}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}

// ---------- search-clear-r1：抽屉搜索框「一键清空」×（源码/DOM 断言 + 阴性控制）----------
// 判据（PLAN §1）：HTML 有按钮 + aria/title；sessions.js 点击清空四动作 + input 同步 hidden；
// CSS 隐藏原生 cancel + 按钮点击区；纯函数判据在 test/web-model.mjs，真 DOM 行为在 test/web-render.mjs。
function searchClearUiChecks({ html: h, css: c, sessions: s, modelView }) {
  const results = [];
  const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });
  const region = regionOf;
  // `.drawer-head` 内包了一层 `.search-box` div：用下一个区块的头做边界，不能用 `</div>`（会提前截断）
  const headHtml = region(h, '<div class="drawer-head">', '<div id="global-settings"');
  const inputHandler = region(s, '$("session-search").addEventListener("input"', "});");
  const clearHandler = region(s, '$("btn-search-clear").addEventListener("click"', "});");
  const bindBody = region(s, "export function bindSessions()", "\nexport function syncSearchClear(");
  const refreshBody = region(s, "export async function refreshSessionList(", "export function loadReadAt(");
  const initTail = bindBody.slice(bindBody.indexOf("search.focus();"));

  check(
    "SC1 HTML：.drawer-head 内有 #btn-search-clear（type=button、aria-label/title「清空搜索」、hidden、×）",
    /<button id="btn-search-clear" class="search-clear" type="button" data-i18n-attr="aria-label:drawer\.searchClear;title:drawer\.searchClear" hidden>×<\/button>/.test(headHtml) &&
      ZH["drawer.searchClear"] === "清空搜索" &&
      (h.match(/id="btn-search-clear"/g) ?? []).length === 1,
  );
  check(
    "SC1 HTML：搜索框与清空按钮同在一个 .search-box 容器里（输入框本体不变，R9 selftest 针子仍命中）",
    headHtml.includes('<div class="search-box">') &&
      headHtml.includes('id="session-search"') && headHtml.includes('data-i18n-attr="placeholder:drawer.searchPlaceholder"') && ZH["drawer.searchPlaceholder"] === "搜索工作区/会话…",
  );
  check(
    "SC2 纯函数：model-view.js 的 searchClearVisible(value) = String(value ?? \"\") !== \"\"",
    modelView.includes("export function searchClearVisible(value)") &&
      modelView.includes('return String(value ?? "") !== "";'),
  );
  check(
    "SC2 sessions.js：drawerSearchState（B-18，model-search.js）+ input 监听同步按钮 hidden + syncSearchClear 用状态机",
    /import \{ drawerSearchState \} from "\.\/model-search\.js"/.test(s) &&
      inputHandler.includes("syncSearchClear();") &&
      s.includes("const view = drawerSearchState(") &&
      s.includes("if (btn) btn.hidden = !view.clearVisible;"),
  );
  check(
    "SC3 #btn-search-clear click 清空四动作：清值 + state.search=\"\" + olderBannerDismissed=false + renderDrawer + scheduleSearchBackfill + 按钮隐藏 + focus",
    clearHandler.length > 0 &&
      clearHandler.includes('search.value = "";') &&
      clearHandler.includes('state.search = "";') &&
      clearHandler.includes("state.olderBannerDismissed = false;") &&
      clearHandler.includes("renderDrawer();") &&
      clearHandler.includes("scheduleSearchBackfill();") &&
      clearHandler.includes("syncSearchClear();") &&
      clearHandler.includes("search.focus();"),
  );
  check(
    "SC4 初始化与 refreshSessionList 同步搜索值处也同步按钮显隐",
    initTail.includes("syncSearchClear();") && refreshBody.includes("syncSearchClear();"),
  );
  check(
    "SC5 CSS：.drawer-head 相对定位 + .search-box 吃满宽 + .search-clear 28×28 小圆按钮 + hover/focus 可见",
    /\.drawer-head\s*\{[^}]*position:\s*relative/.test(c) &&
      /\.drawer-head \.search-box\s*\{[^}]*display:\s*flex[^}]*flex:\s*1[^}]*min-width:\s*0/.test(c) &&
      /\.search-clear\s*\{[^}]*width:\s*28px;[^}]*height:\s*28px/.test(c) &&
      /\.search-clear:hover,\s*\n\.search-clear:focus-visible\s*\{/.test(c),
  );
  check(
    "SC5 CSS：隐藏浏览器原生 ::-webkit-search-cancel-button（避免双 ×）",
    /\.drawer-head input\[type="search"\]::-webkit-search-cancel-button\s*\{[^}]*appearance:\s*none[^}]*display:\s*none/.test(c),
  );
  return results;
}

const SC_BASE = {
  html,
  css,
  sessions: read("web/sessions.js"),
  modelView: read("web/model-view.js"),
};
for (const result of searchClearUiChecks(SC_BASE)) check(result.name, result.ok, result.detail);

// ---------- 会话搜索（简单入口 scope 收窄 + 高级正文搜索面板）静态锚点 ----------
{
  const drawerSrc = read("web/drawer.js");
  const searchHits = read("web/search-hits.js");
  const searchAdvanced = read("web/search-advanced.js");
  check(
    "简单搜索：搜索态只展示工作区名/会话标题（副行与血缘分线收起，标题/组头命中加粗）",
    drawerSrc.includes("appendHighlightedText(name, rowTitle(row), needle)") &&
      drawerSrc.includes("body.append(...(searching ? [name] : [name, line]))") &&
      drawerSrc.includes("if (lineageLine && !searching) body.append(lineageLine);") &&
      drawerSrc.includes("appendHighlightedText(cwd, groupName, needle)") &&
      !drawerSrc.includes("innerHTML"),
  );
  check(
    "高级搜索入口：搜索区 #btn-search-advanced + 弹层 #search-advanced-modal（scope checkbox 默认 title+text）",
    drawerHeadHtml.includes('id="btn-search-advanced"') &&
      html.includes('id="search-advanced-modal"') &&
      html.includes('data-scope="title" checked') && html.includes('data-scope="text" checked') &&
      html.includes('data-scope="thinking" />') && html.includes('data-scope="tool" />') &&
      ZH["drawer.searchAdvanced"] === "高级" && ZH["searchAdvanced.title"] === "高级搜索" &&
      EN_TABLE["drawer.searchAdvanced"] === "Advanced" && EN_TABLE["searchAdvanced.title"] === "Advanced search",
  );
  check(
    "高级搜索接线：endpointPath(\"sessions-search\") + search-hits 纯模块 + Abort/链号 + 无 innerHTML",
    searchAdvanced.includes('endpointPath("sessions-search")') &&
      searchAdvanced.includes("sessionsSearchQuery(params)") &&
      searchAdvanced.includes("AbortController") &&
      searchAdvanced.includes("runChain !== chain") &&
      searchHits.includes("export function mergeSearchHits(") &&
      searchHits.includes("export function snippetParts(") &&
      !searchAdvanced.replace(/\/\/.*$/gm, "").includes("innerHTML") &&
      !searchHits.replace(/\/\/.*$/gm, "").includes("innerHTML"),
  );
}

// SC 阴性控制（`--selftest`）：旧形状（没有按钮 / 点击不清空 / input 不同步 / 不隐藏原生 cancel）各自必红。
if (process.argv.includes("--selftest")) {
  const controls = [
    {
      field: "html",
      needle: "SC1 HTML：.drawer-head 内有 #btn-search-clear",
      label: "a) 搜索框没有一键清空按钮（改回只有 input）",
      mutate: (text) =>
        text
          .replace('        <div class="search-box">\n', "")
          .replace('          <button id="btn-search-clear" class="search-clear" type="button" data-i18n-attr="aria-label:drawer.searchClear;title:drawer.searchClear" hidden>×</button>\n', "")
          .replace('        </div>\n      </div>\n      <!-- 全局设置', "      </div>\n      <!-- 全局设置"),
    },
    {
      field: "sessions",
      needle: "SC3 #btn-search-clear click 清空四动作",
      label: "b) 点击不把输入框值置空（旧形状：点了清不干净）",
      mutate: (text) => text.replace('    if (search) search.value = "";\n', "    if (search) search.value = search.value;\n"),
    },
    {
      field: "sessions",
      needle: "SC2 sessions.js：drawerSearchState",
      label: "c) input 监听不同步按钮 hidden（按钮永远不显）",
      mutate: (text) =>
        text.replace(
          "    // search-clear-r1：搜索词非空才显示「一键清空」×（判据 = model-view.js#searchClearVisible）\n    syncSearchClear();\n",
          "",
        ),
    },
    {
      field: "css",
      needle: "SC5 CSS：隐藏浏览器原生",
      label: "d) 不隐藏 webkit 原生 cancel（双 ×）",
      mutate: (text) =>
        text.replace(
          "  -webkit-appearance: none;\n  appearance: none;\n  display: none;\n",
          "  -webkit-appearance: auto;\n",
        ),
    },
  ];
  for (const control of controls) {
    const mutated = control.mutate(SC_BASE[control.field]);
    const applied = mutated !== SC_BASE[control.field];
    const results = searchClearUiChecks({ ...SC_BASE, [control.field]: mutated });
    const target = results.find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    if (!applied || !red) failures++;
    console.log(
      `${applied && red ? "PASS" : "FAIL"} SELFTEST 旧形状必红：SC ${control.label}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}

// ---------- SLASH-SUBCOMMAND（slash-subcommand-r1）：网页端扩展命令路由 + 子命令补全接线锚点 ----------
/** 判据集：同一份断言既跑真源码，也跑 `--selftest` 的坏副本（改回旧形状必红）。 */
function slashSubcommandUiChecks({ modelUpdate, composer, modelLayer }, sink) {
  const updateBody = composer.slice(
    composer.indexOf("export function updateSlash()"),
    composer.indexOf("function renderSlash("),
  );
  const applyBody = composer.slice(
    composer.indexOf("export function applySlash("),
    composer.indexOf("/** 输入区：草稿边打边存"),
  );
  sink(
    "SL1 model-update 定义 slashArgumentCandidates / slashCompletionAt 并经 model.js 导出",
    /export function slashArgumentCandidates\(/.test(modelUpdate) &&
      /export function slashCompletionAt\(/.test(modelUpdate) &&
      /export \{[\s\S]*slashArgumentCandidates[\s\S]*\} from "\.\/model-update\.js"/.test(modelLayer) &&
      /export \{[\s\S]*slashCompletionAt[\s\S]*\} from "\.\/model-update\.js"/.test(modelLayer),
  );
  sink(
    "SL2 parseNativeSlash 同时认 builtin 与 extension（prompt/skill/未知仍不命中）",
    /find\(\(c\) => c\.source === "builtin"\) \|\| find\(\(c\) => c\.source === "extension"\)/.test(modelUpdate) &&
      /c\.source === "builtin" \|\| c\.source === "extension"/.test(modelUpdate),
  );
  sink(
    "SL3 composer 引入并调用 slashCompletionAt + slashArgumentCandidates（命令/参数两路候选）",
    /import \{[\s\S]*slashArgumentCandidates[\s\S]*slashCompletionAt[\s\S]*\} from "\.\/model\.js"/.test(composer) &&
      updateBody.includes("slashCompletionAt(ta.value, pos, all)") &&
      updateBody.includes("slashArgumentCandidates(ctx.cmd, ctx.prefix)") &&
      updateBody.includes("slashCandidates(all, ctx.needle)"),
  );
  sink(
    "SL4 renderSlash/applySlash 认识 kind=argument（显示 /命令 子命令，选中插入 `子命令 ` 尾随空格）",
    composer.includes('cmd?.kind === "argument" ? `/${cmd.command} ${cmd.value}`') &&
      composer.includes('cmd.kind === "argument" ? `${cmd.value} `'),
  );
  sink(
    "SL5 runNativeSlash 的本地 /help 只给 builtin（扩展命令仍走 POST /command）",
    composer.includes('parsed.cmd.source === "builtin" && name === "help"') &&
      (composer.includes('api(`/v1/sessions/${state.sessionId}/command`')
        || composer.includes('api(endpointPath("session-command", { id: state.sessionId })')),
  );
}

const SLASH_UI_BASE = {
  modelUpdate: read("web/model-update.js"),
  composer: read("web/composer.js"),
  modelLayer: readModelLayer(),
};
function slashSubcommandUiResults(source) {
  const results = [];
  slashSubcommandUiChecks(source, (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") }));
  return results;
}
for (const result of slashSubcommandUiResults(SLASH_UI_BASE)) check(result.name, result.ok, result.detail);

if (process.argv.includes("--selftest")) {
  const controls = [
    {
      field: "modelUpdate",
      needle: "SL2 parseNativeSlash",
      label: "e) parseNativeSlash 改回只认 builtin（扩展命令不再路由）",
      mutate: (text) => text.replace('const cmd = find((c) => c.source === "builtin") || find((c) => c.source === "extension");', "const cmd = find((c) => c.source === \"builtin\");"),
    },
    {
      field: "composer",
      needle: "SL3 composer",
      label: "f) updateSlash 丢掉子命令候选（只做命令名补全）",
      mutate: (text) =>
        text.replace(
          '  const items = ctx.kind === "argument" ? slashArgumentCandidates(ctx.cmd, ctx.prefix) : slashCandidates(all, ctx.needle);',
          "  const items = slashCandidates(all, ctx.needle);",
        ),
    },
    {
      field: "composer",
      needle: "SL4 renderSlash/applySlash",
      label: "g) applySlash 不补子命令（只插 `/${cmd.name} `）",
      mutate: (text) =>
        text.replace(
          '  const inserted = cmd.kind === "argument" ? `${cmd.value} ` : `/${String(cmd.name ?? "").replace(/^\\//, "")} `;',
          '  const inserted = `/${String(cmd.name ?? "").replace(/^\\//, "")} `;',
        ),
    },
  ];
  for (const control of controls) {
    const mutated = control.mutate(SLASH_UI_BASE[control.field]);
    const applied = mutated !== SLASH_UI_BASE[control.field];
    const results = slashSubcommandUiResults({ ...SLASH_UI_BASE, [control.field]: mutated });
    const target = results.find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    if (!applied || !red) failures++;
    console.log(
      `${applied && red ? "PASS" : "FAIL"} SELFTEST 旧形状必红：SL ${control.label}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}

// ---------- U1（dispatch-r12）：会话级「回收槽位（标记不活跃）」 ----------
// 契约：POST /v1/sessions/:id/inactive {inactive:boolean}（PLAN §1.1）。web 侧判据：
//   a) 活跃会话清单 #live-menu 每行一个「回收槽位」按钮（点它不触发打开会话）；
//   b) 会话 ⋮ 菜单 #session-menu 的「回收槽位（标记不活跃）」只对 live 会话可见/可用；
//   c) 抽屉行对 inactive && !live 行显示「不活跃」徽标（model-status.js#sessionBadgeText 单一真源）；
//   d) 打开已标记会话前先 POST inactive:false 复活（对齐工作区 inactive 复活模式，失败不阻断打开）。
const U1_BASE = {
  html,
  css,
  panels: read("web/panels.js"),
  sessions: read("web/sessions.js"),
  dialogs: read("web/dialogs.js"),
  actions: read("web/actions.js"),
  drawer: read("web/drawer.js"),
  liveStatus: read("web/live-status.js"),
  modelStatus: read("web/model-status.js"),
};

function u1Checks({ html, css, panels, sessions, dialogs, actions, drawer, liveStatus, modelStatus }) {
  const results = [];
  const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });
  const region = regionOf;
  const renderLiveMenuBody = region(panels, "function renderLiveMenu(rows)", "export async function toggleLiveMenu(");
  const reclaimBody = region(panels, "export async function reclaimSessionSlot(", "async function fillLiveMenu(");
  const sessionMenuHtml = region(html, '<div id="session-menu"', "</div>");
  const toggleSessionMenuBody = region(dialogs, "export function toggleSessionMenu(anchor, id)", "\n}\n");
  const inactiveGatingBody = region(dialogs, "function syncSessionMenuInactive()", "\n}\n");
  const openSessionBody = region(sessions, "export async function openSession(", "// ---------- 抽屉搜索的有界补拉");

  check(
    "U1 活跃清单每行有「回收槽位」按钮（兄弟按钮；点它不打开会话）",
    renderLiveMenuBody.includes('className = "live-menu-reclaim"') &&
      renderLiveMenuBody.includes('reclaim.textContent = t("settings.liveMenuReclaim")') &&
      renderLiveMenuBody.includes("event.stopPropagation()") &&
      renderLiveMenuBody.includes("reclaimSessionSlot(row.id, reclaim)") &&
      !/reclaim\.addEventListener\("click",[^)]*\) => openSession\(/.test(renderLiveMenuBody),
    renderLiveMenuBody.slice(0, 60),
  );
  check(
    "U1 reclaimSessionSlot 调 POST session-inactive {inactive:true}，成功后刷新 /v1/settings 计数 + live 清单 + toast",
    reclaimBody.includes("postSessionInactive(id, true)") &&
      reclaimBody.includes("refreshLiveSettings({ force: true })") &&
      reclaimBody.includes("fillLiveMenu(anchor)") &&
      reclaimBody.includes("toast("),
    reclaimBody.slice(0, 80),
  );
  check(
    "U1 postSessionInactive = POST session-inactive（endpointPath），body {inactive: Boolean}",
    sessions.includes('endpointPath("session-inactive", { id })') &&
      /method: "POST", body: \{ inactive: Boolean\(inactive\) \}/.test(sessions),
  );
  check(
    "U1 会话 ⋮ 菜单有「回收槽位（标记不活跃）」项（id=btn-session-inactive，默认 hidden+disabled）",
    /id="btn-session-inactive"[^>]*hidden[^>]*disabled[^>]*data-i18n="sessionMenu\.reclaim" data-i18n-attr="title:sessionMenu\.reclaimTitle"/.test(sessionMenuHtml) && ZH["sessionMenu.reclaim"] === "回收槽位（标记不活跃）",
    sessionMenuHtml.slice(-240),
  );
  check(
    "U1 该菜单项只对 live 会话可见/可用（toggleSessionMenu 调 syncSessionMenuInactive：按 live 设 hidden/disabled）",
    toggleSessionMenuBody.includes("syncSessionMenuInactive();") &&
      inactiveGatingBody.includes("btn.hidden = !live;") &&
      inactiveGatingBody.includes("btn.disabled = !live;") &&
      inactiveGatingBody.includes("state.liveSessions"),
    inactiveGatingBody.slice(0, 120),
  );
  check(
    "U1 绑定：btn-session-inactive → sessionMenuTarget() → reclaimSessionSlot",
    /\$\("btn-session-inactive"\)\.addEventListener\("click", async \(\) => \{[\s\S]{0,160}?reclaimSessionSlot\(id\)/.test(actions),
  );
  check(
    "U1 抽屉行 inactive && !live 显示「不活跃」徽标（badge.inactive + sessionBadgeText 单一真源）",
    modelStatus.includes('if (row?.inactive === true) return t("modelStatus.inactive");') && ZH["modelStatus.inactive"] === "不活跃" &&
      drawer.includes('row.inactive === true ? " inactive"') &&
      drawer.includes("sessionBadgeText(row,") &&
      liveStatus.includes('row.inactive === true ? " inactive"') &&
      liveStatus.includes("sessionBadgeText(row,") &&
      /\.badge\.inactive\s*\{/.test(css),
  );
  check(
    "U1 openSession 打开已标记会话前先 POST session-inactive {inactive:false} 复活（失败不阻断打开）",
    openSessionBody.includes("postSessionInactive(id, false).catch(() => {})") &&
      openSessionBody.includes("row?.inactive === true"),
    openSessionBody.slice(openSessionBody.indexOf("row?.inactive") - 80, openSessionBody.indexOf("row?.inactive") + 200),
  );
  return results;
}

const U1_BASE_SNAP = U1_BASE;
for (const result of u1Checks(U1_BASE_SNAP)) check(result.name, result.ok, result.detail);

// U1 阴性控制：每条断言把对应实现改回旧形状 ⇒ 必红（替换未命中源码也计 FAIL，不假绿）。
if (process.argv.includes("--selftest")) {
  const controls = [
    {
      field: "panels",
      needle: "U1 活跃清单每行有「回收槽位」按钮",
      label: "回收键改回直接打开会话（旧形状）",
      mutate: (text) =>
        text.replace(
          'reclaim.addEventListener("click", (event) => {\n      event.stopPropagation();\n      reclaimSessionSlot(row.id, reclaim);\n    });',
          'reclaim.addEventListener("click", () => openSession(row.id));',
        ),
    },
    {
      field: "dialogs",
      needle: "U1 该菜单项只对 live 会话可见/可用",
      label: "菜单项不按 live 门控（永远可见）",
      mutate: (text) =>
        text.replace("  btn.hidden = !live;\n  btn.disabled = !live;", "  btn.hidden = false;\n  btn.disabled = false;"),
    },
    {
      field: "modelStatus",
      needle: "U1 抽屉行 inactive && !live 显示",
      label: "徽标不认 inactive（旧形状：只显时间）",
      mutate: (text) => text.replace('  if (row?.inactive === true) return t("modelStatus.inactive");\n', ""),
    },
    {
      field: "sessions",
      needle: "U1 openSession 打开已标记会话前先",
      label: "打开会话前不复活 inactive 标记（旧形状）",
      mutate: (text) =>
        text.replace(
          "  if (row?.inactive === true || (state.liveSessions ?? []).some((r) => r?.id === id && r?.inactive === true)) {\n    await postSessionInactive(id, false).catch(() => {});\n    loadSessions().catch(() => {});\n  }",
          "  if (false) {\n    await postSessionInactive(id, false).catch(() => {});\n    loadSessions().catch(() => {});\n  }",
        ),
    },
  ];
  for (const control of controls) {
    const mutated = control.mutate(U1_BASE_SNAP[control.field]);
    const applied = mutated !== U1_BASE_SNAP[control.field];
    const results = u1Checks({ ...U1_BASE_SNAP, [control.field]: mutated });
    const target = results.find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：U1 ${control.label}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}


// ---------- W2（dispatch-r12 §1.2c/§1.2d/§1.2e）：web 细调 + 状态展示统一 + 行内编辑 ----------
function r12w2Checks(src) {
  const { html: h, css: c, drawer: drawerSrc, modelIndicator: indicatorSrc, liveStatus, modelStatus: statusSrc, dialogs: dialogsSrc, inlineEdit, rewind, composer: composerSrc, messages: messagesSrc, sessions: sessionsSrc } = src;
  const results = [];
  const sink = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const head = regionOf(h, '<div class="drawer-head">', '<div id="global-settings"');
  const global = regionOf(h, '<div id="global-settings"', '<div id="session-list"');
  const toolbar = regionOf(global, '<div id="workspace-sort-row"', '<form id="new-session"');
  const order = ["btn-new-session-toggle", "btn-sort-workspaces", "btn-refresh", "live-slot"];
  const orderIdx = order.map((id) => toolbar.indexOf(`id="${id}"`));
  const composerHtml = regionOf(h, '<div class="composer-row">', "</footer>");
  const controlsCss = cssBlock(c, ".composer-controls");
  sink(
    "§1.2d 搜索行 = 搜索框 + 右侧「设置」（dispatch-r13 U6 对调：搜索框 flex:1、#btn-settings flex:0 0 auto 不换行、气泡已不在搜索行）",
    head.includes('class="search-box"') && head.includes('id="btn-settings"') &&
      head.indexOf('class="search-box"') < head.indexOf('id="btn-settings"') &&
      !head.includes('id="live-slot"') &&
      /\.drawer-head \.search-box\s*\{[^}]*flex:\s*1/.test(c) &&
      /\.drawer-head \.search-box\s*\{[^}]*min-width:\s*0/.test(c) &&
      /\.global-settings-btn\s*\{[^}]*flex:\s*0 0 auto/.test(c) &&
      /\.live-slot\s*\{[^}]*white-space:\s*nowrap/.test(c),
    head.slice(0, 120),
  );
  sink(
    "§1.2d 工具栏行 = [新建会话▸][排序][刷新][活跃数气泡]（U6 对调：气泡在右端、不再有 #btn-settings；表单在工具行下方）",
    toolbar.includes('id="workspace-sort-row"') &&
      orderIdx.every((v, i) => v >= 0 && (i === 0 || v > orderIdx[i - 1])) &&
      !toolbar.includes('id="btn-settings"') &&
      /role="group"[^>]*data-i18n-attr="aria-label:drawer\.globalSettings"/.test(global) && ZH["drawer.globalSettings"] === "全局设置" &&
      global.indexOf('<form id="new-session"') > global.indexOf('id="live-slot"'),
    `下标=[${orderIdx.join(",")}]`,
  );
  sink(
    "§1.2d 排序按钮仅图标（无 #sort-label 常驻长文案）+ 切换时 toast(workspaceSortLabel(next), 1500) 短暂气泡",
    /class="sort-icon"[^>]*>⇅</.test(toolbar) && !/id="sort-label"/.test(h) &&
      /btn\.setAttribute\("aria-label", label\)/.test(drawerSrc) &&
      !/sort-label/.test(drawerSrc) &&
      /toast\(workspaceSortLabel\(next\), 1500\)/.test(sessionsSrc) &&
      /Number\.isFinite\(Number\(durationMs\)\)/.test(src.net),
    (drawerSrc.match(/aria-label[^\n]*/g) ?? []).slice(0, 2).join(" | "),
  );
  sink(
    "§1.2d composer 右侧上下两行三列（.composer-controls grid）：上栏 model/doc/sendmode，下栏 thinking/image/send；输入框在左侧占余宽",
    /display:\s*grid/.test(controlsCss) &&
      /grid-template-columns:\s*minmax\(0, 132px\) 34px minmax\(0, 112px\)/.test(controlsCss) &&
      composerHtml.includes('id="prompt"') &&
      /#btn-send-mode \{ order: 3; \}/.test(c) &&
      (() => {
        const c1 = composerHtml.indexOf('id="model-select"'), c2 = composerHtml.indexOf('id="doc-input"');
        const c4 = composerHtml.indexOf('id="thinking-select"'), c5 = composerHtml.indexOf('id="image-input"');
        const c3 = composerHtml.indexOf('id="btn-send-mode"'), c6 = composerHtml.indexOf('id="btn-send"');
        const c7 = composerHtml.indexOf('id="btn-stop"');
        return c1 >= 0 && c1 < c2 && c2 < c4 && c4 < c5 && c5 < c3 && c3 < c6 && c6 < c7;
      })() &&
      /\.composer-row textarea\s*\{[^}]*flex:\s*1 1 auto/.test(c),
    controlsCss.trim(),
  );
  sink(
    "§1.2d composer 窄屏媒体查询列宽收紧（84/30/88）且输入框可缩（420×800 不横溢）",
    /@media \(max-width: 520px\)\s*\{[\s\S]{0,900}?\.composer-controls\s*\{[^}]*grid-template-columns:\s*minmax\(0, 84px\) 30px minmax\(0, 88px\)/.test(c) &&
      /@media \(max-width: 520px\)\s*\{[\s\S]{0,1200}?\.composer-row textarea\s*\{\s*min-width:\s*0/.test(c),
  );
  const groupSlot = cssBlock(c, ".group-title .group-live");
  const groupStreaming = cssBlock(c, ".group-title .group-live.streaming::before");
  const groupUnread = cssBlock(c, ".group-title .group-live.unread::before");
  sink(
    "§1.2c 组头 .group-live：活跃=蓝色转圈（--accent + mark-spin）、未读=绿点（--ok）、固定 16px 槽位、无旧绿点闪烁（无 mark-pulse）",
    /width:\s*16px/.test(groupSlot) && !/mark-pulse|--ok/.test(groupStreaming) &&
      /border:\s*1\.5px solid var\(--accent\)/.test(groupStreaming) && /animation:\s*mark-spin/.test(groupStreaming) &&
      /background:\s*var\(--ok\)/.test(groupUnread) &&
      !/\.group-title \.group-live[^{]*\{[^}]*mark-pulse/.test(c),
    groupStreaming.trim(),
  );
  sink(
    "§1.2c 组头指示器优先级：active 压过 unread；parked/inactive 不算活跃（drawer.groupIndicator + 安卓同口径）",
    /export function groupIndicator\(/.test(indicatorSrc) &&
      /if \(groupHasActive\(group, ctx\)\) return "streaming";/.test(indicatorSrc) &&
      /groupHasUnread\(group, \{ readAtMs, currentId \}\)/.test(indicatorSrc) &&
      /return "unread";/.test(indicatorSrc) &&
      /liveLivenessOf\(row\) === "active"/.test(indicatorSrc) &&
      !/Boolean\(row\.live\) \|\| row\.lastStatus/.test(indicatorSrc) &&
      /groupIndicator\(group, state\)/.test(drawerSrc) &&
      /applyGroupIndicator\(/.test(liveStatus),
  );
  sink(
    "§1.2c 会话行不再前置 .session-mark 槽位/转圈（标题不缩进；仅组头蓝转圈；行内状态只用文字徽标）",
    !/\.session-mark\b/.test(c) && !/className = "session-mark"/.test(drawerSrc) &&
      !/applySessionMark/.test(liveStatus) && /item\.append\(body, rowMore\)/.test(drawerSrc) &&
      /sessionBadgeText\(row,/.test(drawerSrc),
  );
  sink(
    "§1.2c 徽标文案与安卓一致：生成中（active）/待唤醒（idle+parked）/空闲（live idle）/不活跃 单一真源 sessionBadgeText",
    /if \(streaming\) return t\("modelStatus\.generating"\);/.test(statusSrc) &&
      /if \(liveness === "active"\) return t\("modelStatus\.generating"\);/.test(statusSrc) &&
      /if \(liveness === "parked"\) return t\("modelStatus\.parked"\);/.test(statusSrc) &&
      /return t\("modelStatus\.idle"\);/.test(statusSrc) &&
      /if \(row\?\.inactive === true\) return t\("modelStatus\.inactive"\);/.test(statusSrc) &&
      ZH["modelStatus.generating"] === "生成中" && ZH["modelStatus.parked"] === "待唤醒" &&
      ZH["modelStatus.idle"] === "空闲" && ZH["modelStatus.inactive"] === "不活跃" &&
      /sessionBadgeText\(row,/.test(drawerSrc) && /sessionBadgeText\(row,/.test(liveStatus),
  );
  sink(
    "§1.2e 用户消息 ✎ title=「修改」；回答尾「回滚/撤回本轮」同走行内编辑 startInlineEdit",
    /act: "rewind", icon: USER_TOOL_ICONS\.rewind, label: t\("messages\.edit"\)/.test(messagesSrc) && ZH["messages.edit"] === "修改" &&
      /btn\.title = def\.label/.test(messagesSrc) &&
      /startInlineEdit\(userItem\)/.test(dialogsSrc) &&
      /export function startInlineEdit\(item\)/.test(inlineEdit),
  );
  sink(
    "§1.2e 行内编辑点一下不发请求、不回填底部草稿（无 #rewind-chip；composer 不再依赖 applyRewindBeforeSend/syncPendingRewind）",
    (() => {
      const from = dialogsSrc.indexOf("async function rewindTo(item)");
      const to = dialogsSrc.indexOf("/** 顶栏「回滚」", from);
      const body = from >= 0 && to > from ? dialogsSrc.slice(from, to) : "";
      const inlineStart = inlineEdit.slice(inlineEdit.indexOf("export function startInlineEdit"), inlineEdit.indexOf("export async function submitInlineEdit"));
      return body.length > 0 && body.includes("startInlineEdit(userItem)") &&
        !body.includes("rewindSessionAt") && !body.includes("forkSession") && !body.includes("prompt") &&
        !/rewindSessionAt|forkSession|session-prompt/.test(inlineStart) &&
        !/export const PENDING_REWIND_PREFIX|armPendingRewind|renderRewindChip|applyRewindBeforeSend|rewindChipLabel/.test(rewind) &&
        !/applyRewindBeforeSend|syncPendingRewind|rewind-pending/.test(composerSrc);
    })(),
  );
  sink(
    "§1.2e 行内编辑发送才同会话 /tree <entryId> 回滚并发送编辑后文本（当前会话不变、旧内容视图消失）",
    /rewindSessionAt\(\{ id: edit\.sessionId \?\? state\.sessionId, entryId: plan\.entryId \}\)/.test(inlineEdit) &&
      /endpointPath\("session-prompt", \{ id \}\)/.test(inlineEdit) &&
      /restoreAndClear\(item\)/.test(inlineEdit) &&
      /\.refs\.bubble\.hidden = true;/.test(inlineEdit) &&
      /\.refs\.bubble\.hidden = false;/.test(inlineEdit) &&
      /\.refs\.tools\.hidden = true;/.test(inlineEdit) &&
      /\.refs\.tools\.hidden = false;/.test(inlineEdit) &&
      /item\.editing === true\) return;/.test(messagesSrc),
  );
  sink(
    "§1.2e 流式中先 abort→等 settled 再 /tree（R9 D1；planInlineEdit/planInlineSubmit needsAbort，不再 busy 拒绝）",
    /export let REWIND_BUSY_HINT = t\("inline\.busyHint"\)/.test(rewind) && ZH["inline.busyHint"] === "正在生成，先停止或等这一轮结束再回滚" &&
      /streaming && !attachRewind\s*\n\s*\? \{ action: "start", entryId: anchor, item, needsAbort: true \}/.test(rewind) &&
      /streaming && !attachRewind\s*\n\s*\? \{ action: "rewindThenSend", entryId: anchor, needsAbort: true \}/.test(rewind) &&
      /!\/action: "drop".*reason: "streaming"/.test(rewind) === false &&
      /plan\.needsAbort/.test(inlineEdit) &&
      /await abortRunAndWait\(\{ id: edit\.sessionId \?\? state\.sessionId \}\)/.test(inlineEdit) &&
      /toast\(REWIND_BUSY_HINT\)/.test(inlineEdit) &&
      /state\.streaming === true/.test(inlineEdit),
  );
  return results;
}

const R12W2_BASE = {
  html,
  css,
  net: read("web/net.js"),
  drawer: read("web/drawer.js"),
  modelIndicator: read("web/model-indicator.js"),
  liveStatus: read("web/live-status.js"),
  modelStatus: read("web/model-status.js"),
  dialogs: readDialogs(),
  inlineEdit: read("web/inline-edit.js"),
  rewind: read("web/rewind-pending.js"),
  composer: read("web/composer.js"),
  messages: read("web/messages.js"),
  sessions: readSessions(),
};
for (const result of r12w2Checks(R12W2_BASE)) check(result.name, result.ok, result.detail);

// W2 阴性控制：每条把对应实现改回旧形状 ⇒ 必红（替换未命中源码也计 FAIL，不假绿）。
if (process.argv.includes("--selftest")) {
  const controls = [
    {
      field: "css",
      needle: "§1.2d 搜索行 = 搜索框 + 右侧「设置」",
      label: "搜索框不再 flex:1（设置键挤破搜索行旧形状）",
      mutate: (text) => replaceCssBlock(text, ".drawer-head .search-box", "\n  position: relative;\n  display: flex;\n  flex: 0;\n  min-width: 0;\n"),
    },
    {
      field: "html",
      needle: "§1.2d 工具栏行 = [新建会话▸][排序][刷新][活跃数气泡]",
      label: "工具栏缺排序键（回到两行旧形状）",
      mutate: (text) => text.replace('<button id="btn-sort-workspaces" class="sort-btn" type="button"', '<button id="btn-sort-legacy" class="sort-btn" type="button"'),
    },
    {
      field: "sessions",
      needle: "§1.2d 排序按钮仅图标",
      label: "切换排序不再弹短暂气泡",
      mutate: (text) => text.replace("  toast(workspaceSortLabel(next), 1500);\n", ""),
    },
    {
      field: "css",
      needle: "§1.2d composer 右侧上下两行三列",
      label: ".composer-controls 不再是两行三列 grid",
      mutate: (text) => text.replace("\n.composer-controls {\n  flex: none;\n  display: grid;\n", "\n.composer-controls {\n  flex: none;\n  display: flex;\n"),
    },
    {
      field: "css",
      needle: "§1.2c 组头 .group-live",
      label: "组头活跃改回旧绿色闪烁点",
      mutate: (text) => replaceCssBlock(text, ".group-title .group-live.streaming::before", "\n  background: var(--ok);\n  animation: mark-pulse 1.6s ease-in-out infinite;\n"),
    },
    {
      field: "drawer",
      needle: "§1.2c 会话行不再前置 .session-mark",
      label: "会话行复活 leading .session-mark（缩进/蓝转圈回归）",
      mutate: (text) => text.replace("item.append(body, rowMore);", "const mark = document.createElement(\"span\"); mark.className = \"session-mark\"; item.append(mark, body, rowMore);"),
    },
    {
      field: "modelStatus",
      needle: "§1.2c 徽标文案与安卓一致",
      label: "徽标文案漏掉待唤醒",
      mutate: (text) => text.replace('if (liveness === "parked") return t("modelStatus.parked");', 'if (liveness === "parked") return t("modelStatus.idle");'),
    },
    {
      field: "messages",
      needle: "§1.2e 用户消息 ✎ title=「修改」",
      label: "用户 ✎ title 退回旧长文案",
      mutate: (text) => text.replace('act: "rewind", icon: USER_TOOL_ICONS.rewind, label: t("messages.edit")', 'act: "rewind", icon: USER_TOOL_ICONS.rewind, label: t("messages.copyPrompt")'),
    },
    {
      field: "dialogs",
      needle: "§1.2e 行内编辑点一下不发请求",
      label: "点击即发回滚请求（旧形状）",
      mutate: (text) => text.replace("  startInlineEdit(userItem);", "  await rewindSessionAt({ entryId: userItem.entryId });\n  startInlineEdit(userItem);"),
    },
    {
      field: "inlineEdit",
      needle: "§1.2e 行内编辑发送才同会话",
      label: "提交改回 fork（旧形状）",
      mutate: (text) => text.replace('endpointPath("session-prompt", { id })', 'endpointPath("session-fork", { id })'),
    },
    {
      field: "rewind",
      needle: "§1.2e 流式中先 abort→等 settled 再 /tree",
      label: "去掉流式中 needsAbort（不再先 abort）",
      mutate: (text) => text.replaceAll("needsAbort: true", "needsAbort: false"),
    },
  ];
  for (const control of controls) {
    const mutated = control.mutate(R12W2_BASE[control.field]);
    const applied = mutated !== R12W2_BASE[control.field];
    const results = r12w2Checks({ ...R12W2_BASE, [control.field]: mutated });
    const target = results.find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：W2 ${control.label}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}

// ---------- 25) dispatch-r13 W-LIVE：全局事件流 `GET /v1/events` 接线（web-ui 静态口径） ----------
const WLIVE_BASE = { app: read("web/app.js"), net: read("web/net.js"), sessions: read("web/sessions.js") };
const wliveChecks = ({ app, net, sessions }) => {
  const results = [];
  const add = (name, ok) => results.push({ name, ok: Boolean(ok) });
  const peekFn = sessions.slice(sessions.indexOf("export function applyPeek"), sessions.indexOf("export function becomeLive"));
  add(
    "W-LIVE 登录即建全局流（start 调 connectGlobalStream / logout 停）且不依赖 openSession/peek.follow",
    /net\.connectGlobalStream\(\)/.test(app) && /net\.stopGlobalStream\(\)/.test(app) && !/connectGlobalStream\(\)/.test(peekFn),
  );
  add(
    "W-LIVE 全局流走契约 global-events + sinceQuery:false（无 since/seq）且只消费四类全局帧",
    /endpointPath\("global-events"\)/.test(net) &&
      /sinceQuery:\s*false/.test(net) &&
      /GLOBAL_FRAME_TYPES = new Set\(\["live_sessions", "session_live", "session_added", "session_deleted"\]\)/.test(net) &&
      /export function connectGlobalStream\(/.test(net) &&
      /export function stopGlobalStream\(/.test(net),
  );
  add(
    "W-LIVE 只读会话只停会话流（applyPeek 不 stopGlobalStream）；10s 轮询仅在 globalStreamUp=false 时兑底",
    !/stopGlobalStream\(/.test(peekFn) &&
      peekFn.includes("stopStream();") &&
      /if \(state\.globalStreamUp\) return;/.test(sessions) &&
      !/livePollTimer[\s\S]{0,300}if \(state\.stream\) return;/.test(sessions),
  );
  add(
    "W-LIVE 会话流与全局流共用同一分发（全局帧去重/幂等，非全局帧直通）",
    /onEvent: \(payload\) => dispatchStreamFrame\(payload\)/.test(net) &&
      /onEvent: \(payload\) => dispatchStreamFrame\(payload, \{ globalOnly: true \}\)/.test(net) &&
      /recentGlobalFrames/.test(net),
  );
  return results;
};
for (const result of wliveChecks(WLIVE_BASE)) check(result.name, result.ok, result.detail);
if (process.argv.includes("--selftest")) {
  const controls = [
    {
      field: "app",
      label: "启动不建全局流（只靠会话流/peek.follow）",
      needle: "W-LIVE 登录即建全局流",
      mutate: (t) => t.replace("net.markAuthed(true); net.connectGlobalStream();", "net.markAuthed(true);"),
    },
    {
      field: "sessions",
      label: "轮询门控退回 state.stream",
      needle: "W-LIVE 只读会话只停会话流",
      mutate: (t) => t.replace("    if (state.globalStreamUp) return;", "    if (state.stream) return;"),
    },
    {
      field: "net",
      label: "全局流端点改回会话流",
      needle: "W-LIVE 全局流走契约 global-events",
      mutate: (t) => t.replace('endpointPath("global-events")', 'endpointPath("session-events", { id: "x" })'),
    },
  ];
  for (const control of controls) {
    const mutated = control.mutate(WLIVE_BASE[control.field]);
    const applied = mutated !== WLIVE_BASE[control.field];
    const results = wliveChecks({ ...WLIVE_BASE, [control.field]: mutated });
    const target = results.find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：W-LIVE ${control.label}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}

// ---------- 26) dispatch-r14 W-MULTI：D11 多选（会话多选 + 轮次多选 + 批量分享/删除） ----------
//
// 口径（INTERACTION-AUDIT §1.2 #8 / DUAL-CLIENT-ALIGN A4 / INTERACTION-SPEC D11）：web 追平安卓多选。
// 这里钉两件事：① 分享/轮次/全选纯函数（selection-model.js）与安卓逐字同口径（真导入真跑）；
// ② 接线真的存在（菜单项 / 工具条 / 多选时单击语义 / 无选中项隐藏 / 按钮有文案非纯图标）。
// 阴性控制见下（--selftest 把旧形状换回来 ⇒ 同一份断言必红；替换未命中源码也计 FAIL，不假绿）。
const selModel = await import("../packages/web/selection-model.js");

function wmultiPureChecks(mod) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  // ① shareLineFor 与安卓 `ViewModel.kt#shareLineFor` 逐字同源
  add(
    "W-MULTI 分享行与安卓同口径（**你**: / **pi**: / - 工具: / 空正文跳过 / 其他角色跳过）",
    mod.shareLineFor({ role: "user", text: "  问一句  " }) === "**你**: 问一句" &&
      mod.shareLineFor({ role: "assistant", text: "答一句" }) === "**pi**: 答一句" &&
      mod.shareLineFor({ role: "tool", toolName: "bash" }) === "- 工具: bash" &&
      mod.shareLineFor({ role: "tool" }) === "- 工具: tool" &&
      mod.shareLineFor({ role: "user", text: "   " }) === null &&
      mod.shareLineFor({ role: "assistant", text: "" }) === null &&
      mod.shareLineFor({ role: "toolResult", text: "x" }) === null,
    `user=${JSON.stringify(mod.shareLineFor({ role: "user", text: "  问一句  " }))} tool=${JSON.stringify(mod.shareLineFor({ role: "tool", toolName: "bash" }))}`,
  );
  // ①-b 工具摘要（user-todo-20261221-r4 R1）：有 args 出 `- 工具: name — summary`，无/空 args 回落旧格式
  const long81 = "a".repeat(81);
  add(
    "W-MULTI 分享工具行摘要（命令字符串/对象 command/多行折叠/80 字截断 …/无 args 回落旧格式）",
    mod.shareLineFor({ role: "tool", toolName: "bash", toolArgs: "echo   hi\nmore" }) === "- 工具: bash — echo hi" &&
      mod.shareLineFor({ role: "tool", toolName: "bash", args: { command: "git   status", cwd: "/w" } }) === "- 工具: bash — git status" &&
      mod.shareLineFor({ role: "tool", toolName: "bash", toolArgs: "\n  \n" }) === "- 工具: bash" &&
      mod.shareLineFor({ role: "tool", toolName: "bash", toolArgs: long81 }) === `- 工具: bash — ${"a".repeat(80)}…` &&
      mod.shareToolSummary("ls -la\nsecond line") === "ls -la" &&
      mod.shareToolSummary({ cwd: "/w" }) === '{"cwd":"/w"}' &&
      mod.shareToolSummary("a".repeat(80)) === "a".repeat(80) &&
      mod.shareToolSummary("a".repeat(81)) === `${"a".repeat(80)}…` &&
      mod.shareToolSummary("") === null && mod.shareToolSummary(null) === null && mod.shareToolSummary(123) === null &&
      mod.shareLineFor({ role: "tool", toolName: "bash" }) === "- 工具: bash" &&
      ZH["selection.shareLineToolSummary"] === "- 工具: {name} — {summary}" &&
      EN_TABLE["selection.shareLineToolSummary"] === "- Tool: {name} — {summary}",
    `tool=${JSON.stringify(mod.shareLineFor({ role: "tool", toolName: "bash", toolArgs: "echo hi" }))} trunc=${JSON.stringify(mod.shareToolSummary(long81))}`,
  );
  // ①-c 标题清洗 + 参数透传（raw blocks.args / 渲染项 tool.args）
  add(
    "W-MULTI 分享标题前导 # 清洗（trim/首行/去前导 # 与空白/空白回空串）",
    mod.shareHeadingTitle(" ## 会话甲 \n第二行") === "会话甲" &&
      mod.shareHeadingTitle("# # 检查我们下游改动") === "检查我们下游改动" &&
      mod.shareHeadingTitle("   ") === "" &&
      mod.shareHeadingTitle("###") === "",
    `heading=${JSON.stringify(mod.shareHeadingTitle(" ## 会话甲 \n第二行"))}`,
  );
  add(
    "W-MULTI 工具参数透传：raw blocks.args 与渲染项 block.tool.args 出摘要，无 args 仍旧格式",
    mod.shareLinesForRawMessage({
      role: "assistant",
      blocks: [
        { type: "text", text: "看" },
        { type: "toolCall", name: "bash", args: { command: "ls -la" } },
        { type: "text", text: "完" },
      ],
    }).join("|") === "**pi**: 看|- 工具: bash — ls -la|**pi**: 完" &&
      mod.shareLinesForItem({
        role: "assistant",
        blocks: [
          { kind: "text", index: 1, seq: 1, text: "看" },
          { kind: "toolCall", index: 2, seq: 2, tool: { name: "bash", args: { command: "ls -la" } } },
          { kind: "text", index: 3, seq: 3, text: "完" },
        ],
      }).join("|") === "**pi**: 看|- 工具: bash — ls -la|**pi**: 完" &&
      mod.shareLinesForRawMessage({ role: "assistant", blocks: [{ type: "toolCall", name: "read" }] }).join("|") === "- 工具: read",
    mod.shareLinesForRawMessage({ role: "assistant", blocks: [{ type: "toolCall", name: "bash", args: { command: "ls -la" } }] }).join("|"),
  );
  // ② 轮次归并：user 起新轮、assistant 归前一轮的 user、会话首条 assistant 自成一 轮
  const items = [
    { role: "user", entryId: "u1", text: "Q1" },
    { role: "assistant", key: "a1", blocks: [{ kind: "text", index: 1, seq: 1, text: "A1" }] },
    { role: "user", entryId: "u2", text: "Q2" },
    {
      role: "assistant",
      key: "a2",
      blocks: [
        { kind: "thinking", index: 0, seq: 0, text: "想一想" },
        { kind: "text", index: 1, seq: 1, text: "A2" },
        { kind: "toolCall", index: 2, seq: 2, tool: { id: "t1", name: "bash", state: "done" } },
        { kind: "text", index: 3, seq: 3, text: "A2 tail" },
      ],
    },
  ];
  const turns = mod.buildTurns(items);
  add(
    "W-MULTI 轮次归并：user 起新轮、assistant 归前一轮；轮 key = 该轮首条消息身份（对齐安卓 buildTurns）",
    turns.length === 2 &&
      turns[0].key === "u1" && turns[0].items.length === 2 &&
      turns[1].key === "u2" && turns[1].items.length === 2 &&
      mod.turnKeyOfItem(items[1], items) === "u1" &&
      mod.turnKeyOfItem(items[3], items) === "u2" &&
      mod.buildTurns([{ role: "assistant", key: "L1:0", blocks: [] }])[0]?.key === "L1:0" &&
      mod.turnKeyOfItem(null, items) === null,
    JSON.stringify(turns.map((t) => ({ key: t.key, n: t.items.length }))),
  );
  // ③ 轮次分享：只输出选中的轮、按原顺序、正文与工具行与安卓同形
  const turnMd = mod.buildTurnShareMarkdown("会话甲", items, new Set(["u2"]));
  const turnWant = "# 会话甲 摘录\n\n**你**: Q2\n\n**pi**: A2\n\n- 工具: bash\n\n**pi**: A2 tail\n\n";
  add(
    "W-MULTI 轮次分享 markdown 逐字对齐安卓（# <标题> 摘录 + 按原顺序只出选中轮 + 工具行）",
    turnMd === turnWant,
    JSON.stringify(turnMd),
  );
  // ③-b header 单次 + 标题清洗（标题带前导 # / 换行时不出现 `# #`，标题只出现一次）
  const cleanTitleMd = mod.buildTurnShareMarkdown("## 会话甲\n第二行", items, new Set(["u2"]));
  add(
    "W-MULTI 轮次分享 header 单次（标题清洗前导 #、取首行，不叠 # #）",
    cleanTitleMd === turnWant &&
      cleanTitleMd.split("# 会话甲 摘录").length === 2 &&
      !cleanTitleMd.includes("# #"),
    JSON.stringify(cleanTitleMd),
  );
  // ④ 会话批量分享：每个选中会话一节；缺 cwd/updatedAt 写（未记录）；单会话失败只记一行
  const sessionMd = mod.buildSessionShareMarkdown([
    {
      id: "s1",
      title: "标题一",
      cwd: "/w/a",
      updatedAt: "2026-12-17T01:02:03Z",
      messages: [
        { role: "user", text: "hi" },
        { role: "assistant", blocks: [{ type: "text", text: "yo" }, { type: "toolCall", name: "bash" }, { type: "text", text: "end" }] },
      ],
    },
    { id: "s2", title: "标题二", cwd: "", updatedAt: "", messages: null, error: "boom" },
  ]);
  const sessionWant =
    "# pi-hub 会话导出\n\n" +
    "## 标题一\n- 工作区: /w/a\n- 会话ID: s1\n- 最近更新: 2026-12-17T01:02:03Z\n\n" +
    "**你**: hi\n\n**pi**: yo\n\n- 工具: bash\n\n**pi**: end\n\n" +
    "## 标题二\n- 工作区: （未记录）\n- 会话ID: s2\n- 最近更新: （未记录）\n\n（读取失败：boom）\n\n";
  add(
    "W-MULTI 会话批量分享 markdown 逐字对齐安卓（# pi-hub 会话导出 + 每会话一节 + 读取失败一行）",
    sessionMd === sessionWant,
    JSON.stringify(sessionMd),
  );
  // ⑤ 老服务端（无 blocks）降级：text 在前、toolCalls 依次成工具行（与安卓 legacyHistoryBlocks 同序）
  const legacyLines = mod.shareLinesForRawMessage({ role: "assistant", text: "旧答", toolCalls: [{ name: "read" }] });
  add(
    "W-MULTI 老历史（无 blocks）分享行降级：正文在前、toolCalls 各成一行工具",
    legacyLines.join("|") === "**pi**: 旧答|- 工具: read",
    legacyLines.join("|"),
  );
  // ⑥ 全选范围 = 当前组（归一化 cwd 相等；未分类空串自成一 组）；标题回退同安卓
  const rows = [
    { id: "a", cwd: "/w/a/" },
    { id: "b", cwd: "/w/a" },
    { id: "c", cwd: "/w/b" },
    { id: "d", cwd: "" },
  ];
  add(
    "W-MULTI 全选范围 = 当前组（归一化 cwd 相等才选；未分类组只选空 cwd 行）",
    mod.sessionIdsInGroup(rows, "/w/a").join(",") === "a,b" &&
      mod.sessionIdsInGroup(rows, "").join(",") === "d" &&
      mod.sessionIdsInGroup(rows, "/w/none").length === 0,
    `a=${mod.sessionIdsInGroup(rows, "/w/a").join(",")} 未分类=${mod.sessionIdsInGroup(rows, "").join(",")}`,
  );
  add(
    "W-MULTI 分享标题回退：会话名→preview 首行→新会话（40 字省略）；轮次标题空白→「会话」（同安卓）",
    mod.sessionShareTitle({ name: "  名字  ", preview: "P" }) === "名字" &&
      mod.sessionShareTitle({ name: "", preview: "第一行\n第二行" }) === "第一行" &&
      mod.sessionShareTitle({}) === "新会话" &&
      mod.sessionShareTitle({ name: "x".repeat(50) }) === `${"x".repeat(40)}…` &&
      mod.turnShareTitle("   ") === "会话" &&
      mod.turnShareTitle(" 会话甲 ") === "会话甲" &&
      mod.shareFileMarkdownName(new Date(2026, 11, 17, 9, 5, 7)) === "pi-hub-20261217-090507.md",
    `title=${mod.sessionShareTitle({})} file=${mod.shareFileMarkdownName(new Date(2026, 11, 17, 9, 5, 7))}`,
  );
  return results;
}

function wmultiWiringChecks(src) {
  const { html: h, css: c, stateSrc, selectionSrc, drawer, dialogs, actions, app } = src;
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const region = regionOf;
  const sessionBar = region(h, '<div id="session-selection-bar"', "</div>");
  const turnBar = region(h, '<div id="turn-selection-bar"', "</div>");
  const shareModal = region(h, '<dialog id="share-preview"', "</dialog>");
  const sessionMenu = region(h, '<div id="session-menu"', "</div>");
  const clickHandler = region(selectionSrc, '$("messages")?.addEventListener(', "// 历史整屏重画");
  // ① 状态字段（D11：进入/退出多选 + 选中集合）
  add(
    "W-MULTI state 有会话/轮次多选字段（sessionSelection/selectedSessionIds/turnSelection/selectedTurnKeys）",
    stateSrc.includes("sessionSelection: false,") &&
      stateSrc.includes("selectedSessionIds: new Set(),") &&
      stateSrc.includes("turnSelection: false,") &&
      stateSrc.includes("selectedTurnKeys: new Set(),"),
  );
  // ② 会话多选工具条：默认 hidden + 已选 N / 全选 / 取消 / 生成分享内容 / 删除选中（按钮都有文案）
  /** 工具条按钮的「id → 文案」：i18n 迁移后文案在键表里（`data-i18n`），这里按 zh 表还原成旧断言用的文案。 */
  const buttonTexts = (regionHtml) => [...regionHtml.matchAll(/<button id="([^"]+)"([^>]*)>([^<]*)<\/button>/g)].map((m) => {
    const key = /data-i18n="([^"]+)"/.exec(m[2]);
    return [m[1], m[3].trim() || (key ? ZH[key[1]] ?? "" : "")];
  });
  const sessionButtons = buttonTexts(sessionBar);
  add(
    "W-MULTI 会话多选工具条（D11）：默认 hidden，已选 N + 全选/取消/生成分享内容/删除选中（按钮都有文案非纯图标）",
    /id="session-selection-bar"[^>]*role="toolbar"[^>]*hidden/.test(h) &&
      sessionBar.includes('data-i18n="selection.selectedSessionsZero"') && ZH["selection.selectedSessionsZero"] === "已选 0" &&
      JSON.stringify(sessionButtons) ===
        JSON.stringify([
          ["btn-session-select-all", "全选"],
          ["btn-session-select-cancel", "取消"],
          ["btn-session-share-selected", "生成分享内容"],
          ["btn-session-delete-selected", "删除选中"],
        ]),
    sessionButtons.map(([id, text]) => `${id}:${text}`).join(" / "),
  );
  // ③ 轮次多选工具条：默认 hidden + 已选 N 轮 / 全选 / 取消 / 生成分享内容
  const turnButtons = buttonTexts(turnBar);
  add(
    "W-MULTI 轮次多选工具条（D11）：默认 hidden，已选 N 轮 + 全选/取消/生成分享内容（按钮都有文案非纯图标）",
    /id="turn-selection-bar"[^>]*role="toolbar"[^>]*hidden/.test(h) &&
      turnBar.includes('data-i18n="selection.selectedTurnsZero"') && ZH["selection.selectedTurnsZero"] === "已选 0 轮" &&
      JSON.stringify(turnButtons) ===
        JSON.stringify([
          ["btn-turn-select-all", "全选"],
          ["btn-turn-select-cancel", "取消"],
          ["btn-turn-share-selected", "生成分享内容"],
        ]),
    turnButtons.map(([id, text]) => `${id}:${text}`).join(" / "),
  );
  // ④ 分享预览面板（复制 / 下载 .md / 关闭；正文 textContent 写入）
  add(
    "W-MULTI 分享预览面板（对齐安卓 SharePreviewDialog）：#share-preview 原生 <dialog>（aria-labelledby 可访问名）+ 默认 hidden + 复制/下载 .md/关闭",
    /<dialog id="share-preview" class="modal" aria-labelledby="share-preview-title">/.test(h) &&
      shareModal.includes('id="share-preview-text"') &&
      shareModal.includes('id="share-preview-copy"') &&
      shareModal.includes('id="share-preview-download"') &&
      shareModal.includes('id="share-preview-close"') &&
      selectionSrc.includes("pre.textContent = sharePreviewText"),
  );
  // ⑤ 入口：会话行 ⋮ 菜单「多选（选择会话）」；消息菜单「选择此轮」
  add(
    "W-MULTI 入口：会话行菜单「多选（选择会话）」（btn-select-sessions）+ 消息菜单「选择此轮」",
    sessionMenu.includes('id="btn-select-sessions"') &&
      sessionMenu.includes('data-i18n="sessionMenu.multiSelect"') && ZH["sessionMenu.multiSelect"] === "多选（选择会话）" &&
      dialogs.includes('act: "selectTurn", label: t("dialogs.selectTurn")') && ZH["dialogs.selectTurn"] === "选择此轮" &&
      /\$\("btn-select-sessions"\)\.addEventListener\("click",[\s\S]{0,200}?startSessionSelection\(id\)/.test(actions) &&
      /if \(act === "selectTurn"\) \{\n    startTurnSelection\(item\);/.test(dialogs),
  );
  // ⑥ 多选态下单击只选中：会话行不打开会话；消息单击捕获阶段拦掉折叠/操作行
  add(
    "W-MULTI 多选态下单击只选中不打开会话（drawer 委托按 state.sessionSelection 分流）",
    drawer.includes("if (state.sessionSelection) toggleSessionSelection(item.dataset.id);") &&
      drawer.includes("else openSession(item.dataset.id);") &&
      drawer.includes("decorateSessionRow(item, {") &&
      app.includes("toggleSessionSelection: dialogs.toggleSessionSelection"),
  );
  add(
    "W-MULTI 多选时单击不抢折叠（#messages 捕获阶段 preventDefault+stopPropagation → toggleTurnSelection）",
    clickHandler.includes('closest(".msg")') &&
      clickHandler.includes("event.preventDefault();") &&
      clickHandler.includes("event.stopPropagation();") &&
      clickHandler.includes("toggleTurnSelection(item);") &&
      /"click",\n    \(event\) => \{[\s\S]*?\},\n    true,\n  \);/.test(selectionSrc) &&
      selectionSrc.includes('el.classList.toggle("selected", Boolean(key && keys.has(key)))'),
  );
  // ⑦ 无选中项时工具条隐藏 + 已选 N / N 轮文案（D11 可见态/降级）
  add(
    "W-MULTI 无选中项时工具条隐藏（两处 hidden = count === 0）+ 已选 N / 已选 N 轮",
    selectionSrc.includes("sessionBar.hidden = sessionCount === 0;") &&
      selectionSrc.includes("turnBar.hidden = turnCount === 0;") &&
      selectionSrc.includes('t("selection.selectedSessions", { count: sessionCount })') &&
      selectionSrc.includes('t("selection.selectedTurns", { count: turnCount })') &&
      ZH["selection.selectedSessions"] === "已选 {count}" && ZH["selection.selectedTurns"] === "已选 {count} 轮",
  );
  // ⑧ 批量动作：全选=当前组（搜索态带过滤）；删除带确认 + ?delete=1；分享 /history limit=40
  add(
    "W-MULTI 全选当前组 + 批量删除（confirmDialog 确认 + ?delete=1）+ 批量分享（/history limit=40）",
    selectionSrc.includes("sessionIdsInGroup(rows, state.sessionSelectionCwd)") &&
      selectionSrc.includes("searchRowMatches(row, needle)") &&
      selectionSrc.includes("confirmDialog({") &&
      selectionSrc.includes('message: t("selection.deleteConfirm", { count: ids.length })') &&
      selectionSrc.includes("?delete=1`") &&
      selectionSrc.includes("historyPageQuery(row.id, null, 40)") &&
      selectionSrc.includes("shareSelectedSessions") &&
      selectionSrc.includes("shareSelectedTurns") &&
      selectionSrc.includes("downloadShareMarkdown"),
  );
  // ⑨ 样式：工具条 / 选中态 / 分享正文
  add(
    "W-MULTI 样式齐（.selection-bar / .selection-bar[hidden] / .session-item.selected / .msg.selected / .share-preview-text）",
    /(?:^|\n)\.selection-bar\s*\{/.test(c) &&
      /\.selection-bar\[hidden\]\s*\{[^}]*display:\s*none/.test(c) &&
      /\.session-item\.selected\s*\{/.test(c) &&
      /\.msg\.selected > \.bubble,\n\.msg\.selected > \.msg-blocks\s*\{[^}]*box-shadow/.test(c) &&
      /\.share-preview-text\s*\{/.test(c),
  );
  return results;
}

const WMULTI_BASE = {
  pure: selModel,
  html: read("web/index.html"),
  css: read("web/style.css"),
  stateSrc: read("web/state.js"),
  selectionSrc: read("web/selection.js"),
  drawer: read("web/drawer.js"),
  dialogs: readDialogs(),
  actions: read("web/actions.js"),
  app: read("web/app.js"),
};
const wmultiChecks = (src) => [...wmultiPureChecks(src.pure), ...wmultiWiringChecks(src)];
for (const result of wmultiChecks(WMULTI_BASE)) check(result.name, result.ok, result.detail);

// W-MULTI 阴性控制：每条把控件的实现改回旧形状（或漏能力）⇒ 上面同一份断言必红。
if (process.argv.includes("--selftest")) {
  const controls = [
    {
      label: "分享行角色名不对（**pi** 改成 **assistant**）",
      needle: "W-MULTI 分享行与安卓同口径",
      mutate: (src) => ({
        ...src,
        pure: {
          ...src.pure,
          shareLineFor: (msg) => {
            const line = src.pure.shareLineFor(msg);
            return line ? line.replace("**pi**", "**assistant**") : line;
          },
        },
      }),
    },
    {
      label: "轮次归并退回逐条各成一轮（丢掉 user 起新轮）",
      needle: "W-MULTI 轮次归并",
      mutate: (src) => ({
        ...src,
        pure: {
          ...src.pure,
          buildTurns: (items) => (Array.isArray(items) ? items : []).map((item, i) => ({ key: `x:${i}`, items: [item] })),
        },
      }),
    },
    {
      label: "轮次分享忽略选中集合（全轮输出）",
      needle: "W-MULTI 轮次分享 markdown",
      mutate: (src) => ({
        ...src,
        pure: {
          ...src.pure,
          buildTurnShareMarkdown: (title, items) =>
            src.pure.buildTurnShareMarkdown(title, items, new Set(src.pure.buildTurns(items).map((t) => t.key))),
        },
      }),
    },
    {
      label: "会话分享缺 cwd 不写（未记录）",
      needle: "W-MULTI 会话批量分享 markdown",
      mutate: (src) => ({
        ...src,
        pure: {
          ...src.pure,
          buildSessionShareMarkdown: (entries) =>
            src.pure.buildSessionShareMarkdown((entries ?? []).map((e) => ({ ...e, cwd: e?.cwd || "未知" }))),
        },
      }),
    },
    {
      label: "会话多选工具条不再默认 hidden（无选中项也常显）",
      needle: "W-MULTI 会话多选工具条（D11）",
      mutate: (src) => ({
        ...src,
        html: src.html.replace('class="selection-bar session-selection-bar" role="toolbar" data-i18n-attr="aria-label:selection.sessionBarAria" hidden>', 'class="selection-bar session-selection-bar" role="toolbar" data-i18n-attr="aria-label:selection.sessionBarAria">'),
      }),
    },
    {
      label: "会话多选按钮退化成纯图标（删除选中 → ✕）",
      needle: "W-MULTI 会话多选工具条（D11）",
      mutate: (src) => ({ ...src, html: src.html.replace('data-i18n="selection.deleteSelected"></button>', "></button>") }),
    },
    {
      label: "无选中项时工具条不隐藏（hidden 恒 false）",
      needle: "W-MULTI 无选中项时工具条隐藏",
      mutate: (src) => ({ ...src, selectionSrc: src.selectionSrc.replace("if (sessionBar) sessionBar.hidden = sessionCount === 0;", "if (sessionBar) sessionBar.hidden = false;") }),
    },
    {
      label: "多选时单击不拦折叠（去掉 preventDefault/stopPropagation）",
      needle: "W-MULTI 多选时单击不抢折叠",
      mutate: (src) => ({ ...src, selectionSrc: src.selectionSrc.replace("      event.preventDefault();\n      event.stopPropagation();\n", "") }),
    },
    {
      label: "会话行多选态仍打开会话（缺 state.sessionSelection 分流）",
      needle: "W-MULTI 多选态下单击只选中不打开会话",
      mutate: (src) => ({
        ...src,
        drawer: src.drawer.replace("if (state.sessionSelection) toggleSessionSelection(item.dataset.id);\n  else openSession(item.dataset.id);", "openSession(item.dataset.id);"),
      }),
    },
    {
      label: "消息菜单缺「选择此轮」",
      needle: "W-MULTI 入口：会话行菜单",
      mutate: (src) => ({ ...src, dialogs: src.dialogs.replace('{ act: "selectTurn", label: t("dialogs.selectTurn") },', '') }),
    },
    {
      label: "会话行菜单缺「多选（选择会话）」接线",
      needle: "W-MULTI 入口：会话行菜单",
      mutate: (src) => ({ ...src, actions: src.actions.replace("    startSessionSelection(id);\n", "") }),
    },
    {
      label: "批量删除缺二次确认（confirmDialog 去掉）",
      needle: "W-MULTI 全选当前组 + 批量删除",
      mutate: (src) => ({ ...src, selectionSrc: src.selectionSrc.replace(/const ok = await confirmDialog\(\{[\s\S]*?\}\);\n  if \(!ok\) return;/, "const ok = true;\n  if (!ok) return;") }),
    },
    {
      label: "标题不清洗（header 保留前导 #）",
      needle: "W-MULTI 轮次分享 header 单次",
      mutate: (src) => ({
        ...src,
        pure: {
          ...src.pure,
          buildTurnShareMarkdown: (title, items, keys) => {
            const clean = src.pure.buildTurnShareMarkdown(title, items, keys);
            const cleaned = src.pure.shareHeadingTitle(title);
            const rawTitle = String(title ?? "").trim().split(/\r?\n/)[0].trim();
            return clean.replace(`# ${cleaned} 摘录`, `# ${rawTitle} 摘录`);
          },
        },
      }),
    },
    {
      label: "工具摘要丢失（shareLineFor 忽略 args 回落旧格式）",
      needle: "W-MULTI 分享工具行摘要",
      mutate: (src) => ({
        ...src,
        pure: {
          ...src.pure,
          shareLineFor: (msg) => src.pure.shareLineFor({ ...msg, toolArgs: undefined, args: undefined }),
        },
      }),
    },
    {
      label: "标题清洗函数返回原串（不清前导 #）",
      needle: "W-MULTI 分享标题前导 # 清洗",
      mutate: (src) => ({
        ...src,
        pure: {
          ...src.pure,
          shareHeadingTitle: (raw) => String(raw ?? "").trim(),
        },
      }),
    },
  ];
  for (const control of controls) {
    const mutated = control.mutate(WMULTI_BASE);
    let applied = false;
    for (const key of ["html", "css", "stateSrc", "selectionSrc", "drawer", "dialogs", "actions", "app"]) {
      if (mutated[key] !== WMULTI_BASE[key]) applied = true;
    }
    // 纯函数控件（pure 对象被替换了实现）：按行为探针确认「真的改到了」
    if (!applied && mutated.pure !== WMULTI_BASE.pure) {
      applied =
        mutated.pure.shareLineFor !== WMULTI_BASE.pure.shareLineFor ||
        mutated.pure.buildTurns !== WMULTI_BASE.pure.buildTurns ||
        mutated.pure.buildTurnShareMarkdown !== WMULTI_BASE.pure.buildTurnShareMarkdown ||
        mutated.pure.buildSessionShareMarkdown !== WMULTI_BASE.pure.buildSessionShareMarkdown ||
        mutated.pure.shareHeadingTitle !== WMULTI_BASE.pure.shareHeadingTitle ||
        mutated.pure.shareToolSummary !== WMULTI_BASE.pure.shareToolSummary;
    }
    const results = wmultiChecks(mutated);
    const target = results.find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：W-MULTI ${control.label}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}


// ---------- 27) dispatch-r14 W-PIN：固定会话/工作区（pin，本地 prefs）+「压缩前历史」只读视图 ----------
//
// 口径（INTERACTION-AUDIT §1.2 #9/#10 / DUAL-CLIENT-ALIGN A7 / INTERACTION-SPEC X7）：
// ① 固定项有序列表本地存储，语义对齐安卓 `Pins.kt`（新固定追加末尾、幂等 toggle、坏值回空表、
//    pinnedFirst 稳定置顶、不存在 id 当普通项；REORDER_GESTURE_ENABLED=false 本轮不做拖拽）；
// ② 「压缩前历史」走契约 `session-entries`（net/endpointPath），只读展示原始条目（含压缩前与被放弃分支），
//    能区分条目类型/角色/文本摘要，绑定 nextSince 续页与关闭；错误有明确文案。
// 阴性控制见下（--selftest 把旧形状/缺能力/坏 pins 换回来 ⇒ 同一份断言必红；替换未命中源码也计 FAIL）。
const pinMod = await import("../packages/web/pins.js");
const entriesMod = await import("../packages/web/session-entries.js");

async function wpinPureChecks(pins, entries) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  // ① pins 常量与菜单文案
  add(
    "W-PIN pins 语义常量与菜单文案（REORDER_GESTURE_ENABLED=false；固定会话/取消固定会话、固定工作区/取消固定工作区）",
    pins.REORDER_GESTURE_ENABLED === false &&
      pins.pinSessionMenuLabel(true) === "取消固定会话" &&
      pins.pinSessionMenuLabel(false) === "固定会话" &&
      pins.pinWorkspaceMenuLabel(true) === "取消固定工作区" &&
      pins.pinWorkspaceMenuLabel(false) === "固定工作区",
    `session=${pins.pinSessionMenuLabel(false)}/${pins.pinSessionMenuLabel(true)} workspace=${pins.pinWorkspaceMenuLabel(false)}/${pins.pinWorkspaceMenuLabel(true)}`,
  );
  // ② parsePinned：坏值回空表不崩、去重保序；serializePinned 往返
  const badRaw = [null, undefined, "", "not json", "{}", "[1,2]", '["a",]', '{"a":1}', '"x"'];
  add(
    "W-PIN parsePinned 坏值回空表不崩 + 去重保序 + serializePinned 往返",
    badRaw.every((raw) => Array.isArray(pins.parsePinned(raw)) && pins.parsePinned(raw).length === 0) &&
      JSON.stringify(pins.parsePinned('["b","a","b","c"]')) === JSON.stringify(["b", "a", "c"]) &&
      JSON.stringify(pins.parsePinned(pins.serializePinned(['a"b', "x\ny", "a\"b"]))) === JSON.stringify(['a"b', "x\ny"]) &&
      pins.serializePinned(["a", "a"]) === '["a"]',
    `bad=${badRaw.map((raw) => JSON.stringify(pins.parsePinned(raw))).join(",")} round=${pins.serializePinned(["a", "b"])}`,
  );
  // ③ togglePinned：新固定追加末尾、幂等取消、空 id 不改表
  const toggled = pins.togglePinned(["a"], "b");
  add(
    "W-PIN togglePinned 新固定追加末尾 + 幂等取消 + 空 id 不改表",
    JSON.stringify(toggled) === JSON.stringify(["a", "b"]) &&
      JSON.stringify(pins.togglePinned(toggled, "a")) === JSON.stringify(["b"]) &&
      JSON.stringify(pins.togglePinned(pins.togglePinned(["a"], "b"), "b")) === JSON.stringify(["a"]) &&
      JSON.stringify(pins.togglePinned(["a"], "")) === JSON.stringify(["a"]) &&
      JSON.stringify(pins.togglePinned(["a"], "   ")) === JSON.stringify(["a"]),
    `toggled=${JSON.stringify(toggled)}`,
  );
  // ④ pinnedFirst：按 pins 顺序置顶、其余稳定、不存在 id 当普通项、空 pins 原样
  const rows = [{ id: "x" }, { id: "b" }, { id: "a" }, { id: "c" }];
  const ordered = pins.pinnedFirst(rows, ["zzz", "c", "a"], (row) => row.id).map((row) => row.id).join(",");
  add(
    "W-PIN pinnedFirst 稳定置顶（不存在 id 当普通项 / 空 pins 原样）",
    ordered === "c,a,x,b" &&
      pins.pinnedFirst(rows, [], (row) => row.id) === rows &&
      pins.pinnedFirst(rows, ["missing"], (row) => row.id).map((row) => row.id).join(",") === "x,b,a,c",
    `ordered=${ordered}`,
  );
  // ⑤ movePinned：越界/同位置原样；正常移动
  const moved = pins.movePinned(["a", "b", "c"], 0, 2);
  add(
    "W-PIN movePinned 有序移动（拖拽落定唯一写入口）且越界/同位置原样",
    JSON.stringify(moved) === JSON.stringify(["b", "c", "a"]) &&
      pins.movePinned(["a", "b"], -1, 1).join(",") === "a,b" &&
      pins.movePinned(["a", "b"], 0, 9).join(",") === "a,b" &&
      pins.movePinned(["a", "b"], 0, 0).join(",") === "a,b",
    `moved=${JSON.stringify(moved)}`,
  );
  // ⑥ 条目类型标签 / 角色 / 文本摘要（对齐安卓 entryTypeLabel / entryTextPreview）
  const entryText = entries.sessionEntryOf({
    id: "e1",
    type: "message",
    message: { role: "user", content: "  第一行  \n第二行" },
  });
  const entryBlocks = entries.sessionEntryOf({
    id: "e2",
    type: "message",
    message: { role: "assistant", content: [{ type: "text", text: " A " }, { type: "image" }, { type: "text", text: "B" }] },
  });
  const longLine = "x".repeat(70);
  const entryLong = entries.sessionEntryOf({ id: "e3", type: "message", message: { role: "user", content: longLine } });
  const entrySummary = entries.sessionEntryOf({ id: "e4", type: "compaction", summary: "压缩摘要正文" });
  add(
    "W-PIN 条目类型标签/角色/摘要（message→消息、compaction→压缩摘要、branch_summary→被放弃分支摘要；未知原样；首行≤60+…）",
    entries.entryTypeLabel("message") === "消息" &&
      entries.entryTypeLabel("compaction") === "压缩摘要" &&
      entries.entryTypeLabel("branch_summary") === "被放弃分支摘要" &&
      entries.entryTypeLabel("some_new_type") === "some_new_type" &&
      entries.entryTypeLabel("") === "条目" &&
      entries.sessionEntryOf({ type: "message" }) === null &&
      entryText?.id === "e1" && entryText?.role === "user" && entryText?.preview === "第一行" && entryText?.type === "message" &&
      entryBlocks?.role === "assistant" && entryBlocks?.preview === "A  B" &&
      entryLong?.preview === `${"x".repeat(60)}…` &&
      entrySummary?.preview === "压缩摘要正文" &&
      entrySummary?.role === "" &&
      entries.entryTextPreview({ message: { content: " 首行 \n次行" } }) === "首行" &&
      entries.entryTextPreview({ message: { content: longLine } }) === `${"x".repeat(60)}…` &&
      entries.entryTextPreview({ summary: "压缩摘要正文" }) === "压缩摘要正文",
    `text=${JSON.stringify(entryText)} long=${JSON.stringify(entryLong?.preview)}`,
  );
  // ⑦ mergeEntries：同 id 就地覆盖、空页不丢条目也不乱推游标、幂等、leafId 兜底
  const page1 = entries.mergeEntries(
    { entries: [], leafId: null, nextSince: null },
    entries.normalizeEntriesPage({ entries: [{ id: "a", type: "message" }, { id: "b", type: "message" }], leafId: "b", nextSince: "b" }),
  );
  const page2 = entries.mergeEntries(page1, {
    entries: [{ id: "b", type: "message", preview: "新内容", role: "", raw: "{}" }, { id: "c", type: "compaction", preview: "", role: "", raw: "{}" }],
    leafId: "c",
    nextSince: "c",
  });
  const twice = entries.mergeEntries(page2, { entries: [{ id: "c", type: "compaction", preview: "", role: "", raw: "{}" }], leafId: "c", nextSince: "c" });
  const emptyPage = entries.mergeEntries(page2, { entries: [], leafId: null, nextSince: null });
  const coldEmpty = entries.mergeEntries({ entries: [], leafId: null, nextSince: null }, { entries: [], leafId: null, nextSince: null });
  add(
    "W-PIN mergeEntries 同 entryId 就地覆盖/空页不丢条目且不乱推游标/幂等/leafId 兜底",
    page2.entries.map((e) => e.id).join(",") === "a,b,c" &&
      page2.entries[1].preview === "新内容" &&
      page2.leafId === "c" && page2.nextSince === "c" &&
      twice.entries.length === 3 &&
      emptyPage.entries.map((e) => e.id).join(",") === "a,b,c" &&
      emptyPage.leafId === "c" && emptyPage.nextSince === "c" &&
      coldEmpty.entries.length === 0 && coldEmpty.nextSince === null,
    `merged=${page2.entries.map((e) => e.id).join(",")} leaf=${page2.leafId} next=${page2.nextSince}`,
  );
  // ⑧ 游标失效归零重拉一次（最多两次请求；非游标错误一次都不重拉）
  const staleErr = { status: 409, code: "stale_cursor", message: "stale" };
  const lockedErr = { status: 409, code: "session_locked", message: "locked" };
  const cursors = [];
  let retried = null;
  let retryThrown = null;
  try {
    retried = await entries.withStaleCursorRetry("b", async (cursor) => {
      cursors.push(cursor);
      if (cursor === "b") throw staleErr;
      return { entries: [], leafId: null, nextSince: cursor };
    });
  } catch (err) {
    retryThrown = err;
  }
  const alwaysCursors = [];
  let staleTwice = null;
  try {
    await entries.withStaleCursorRetry("b", async (cursor) => {
      alwaysCursors.push(cursor);
      throw staleErr;
    });
  } catch (err) {
    staleTwice = err;
  }
  let lockedCalls = 0;
  let lockedThrown = null;
  try {
    await entries.withStaleCursorRetry("b", async () => {
      lockedCalls += 1;
      throw lockedErr;
    });
  } catch (err) {
    lockedThrown = err;
  }
  add(
    "W-PIN stale_cursor 只归零重拉一次（发两次就放弃；非游标 409 一次都不重拉）",
    entries.STALE_CURSOR_MAX_RELOADS === 1 &&
      JSON.stringify(cursors) === JSON.stringify(["b", null]) &&
      retried?.nextSince === null && retryThrown === null &&
      JSON.stringify(alwaysCursors) === JSON.stringify(["b", null]) &&
      staleTwice === staleErr &&
      lockedCalls === 1 && lockedThrown === lockedErr &&
      entries.isStaleCursorError(staleErr) === true &&
      entries.isStaleCursorError(lockedErr) === false,
    `cursors=${JSON.stringify(cursors)} always=${JSON.stringify(alwaysCursors)} locked=${lockedCalls}`,
  );
  // ⑨ 错误文案 + since 查询串
  add(
    "W-PIN 条目错误文案（游标连续失效/404 会话不存在/通用失败）+ since 查询串编码",
    entries.entriesErrorText(staleErr).includes("这段历史又变了") &&
      entries.entriesErrorText({ status: 404, message: "x" }).includes("会话已不存在") &&
      entries.entriesErrorText({ status: 404, code: "unknown_session", message: "x" }).includes("会话已不存在") &&
      entries.entriesErrorText({ status: 500, message: "boom" }) === "拉取原始条目失败：boom" &&
      entries.entriesQuerySuffix(null) === "" &&
      entries.entriesQuerySuffix("  ") === "" &&
      entries.entriesQuerySuffix("a b") === "?since=a%20b",
    entries.entriesErrorText({ status: 500, message: "boom" }),
  );
  return results;
}

function wpinWiringChecks(src) {
  const { html: h, css: c, stateSrc, drawer, sessions, dialogs, actions, entriesView } = src;
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const region = regionOf;
  const groupMenu = region(h, '<div id="group-menu"', "</div>");
  const sessionMenu = region(h, '<div id="session-menu"', "</div>");
  // web-pin-menu-r1 U2：「压缩前历史」入口从列表 ⋮ 移到顶栏 ⋯（会话内入口）。
  const mainMenu = region(h, '<div id="menu"', "</div>");
  const entriesModal = region(h, '<dialog id="session-entries"', "</dialog>");
  // ① 状态与本地 prefs 键
  add(
    "W-PIN 状态与本地 prefs 键（pinnedSessions/pinnedWorkspaces 键 + state 字段 + sessionEntries）",
    stateSrc.includes('pinnedSessions: "pihub.pinnedSessions"') &&
      stateSrc.includes('pinnedWorkspaces: "pihub.pinnedWorkspaces"') &&
      stateSrc.includes("pinnedSessions: [],") &&
      stateSrc.includes("pinnedWorkspaces: [],") &&
      stateSrc.includes("sessionEntries: null,"),
  );
  add(
    "W-PIN 固定项本地持久化（启动回放 parsePinned 吃坏值；toggle 写 serializePinned 到 STORE_KEYS）",
    sessions.includes('import { parsePinned } from "./pins.js";') &&
      sessions.includes("export function loadPinnedPrefs()") &&
      sessions.includes("state.pinnedSessions = parsePinned(store(STORE_KEYS.pinnedSessions));") &&
      sessions.includes("state.pinnedWorkspaces = parsePinned(store(STORE_KEYS.pinnedWorkspaces));") &&
      /\n  loadPinnedPrefs\(\);/.test(sessions) &&
      actions.includes("store(STORE_KEYS.pinnedSessions, serializePinned(next));") &&
      dialogs.includes("store(STORE_KEYS.pinnedWorkspaces, serializePinned(next));"),
  );
  // ② 菜单入口（固定会话/工作区 + 压缩前历史）
  add(
    "W-PIN 菜单入口：会话行「固定会话」+「压缩前历史」；工作区组头「固定工作区」",
    groupMenu.includes('id="btn-pin-workspace"') && groupMenu.includes('data-i18n="pins.pinWorkspace"') &&
      sessionMenu.includes('id="btn-pin-session"') && sessionMenu.includes('data-i18n="pins.pinSession"') &&
      mainMenu.includes('id="btn-open-entries"') && mainMenu.includes('data-i18n="entries.title"') &&
      !sessionMenu.includes('id="btn-open-entries"') &&
      ZH["pins.pinWorkspace"] === "固定工作区" && ZH["pins.pinSession"] === "固定会话" && ZH["entries.title"] === "压缩前历史" &&
      dialogs.includes("textContent = pinSessionMenuLabel(") &&
      dialogs.includes("function syncGroupMenuPin()") &&
      dialogs.includes("pinWorkspaceMenuLabel(Boolean(path && state.pinnedWorkspaces.includes(path)))") &&
      actions.includes('$("btn-pin-session").addEventListener("click"') &&
      actions.includes('$("btn-open-entries").addEventListener("click"') &&
      dialogs.includes('$("btn-pin-workspace").addEventListener("click", () => toggleWorkspacePin());'),
  );
  // ③ 抽屉按 pins 顺序稳定置顶（组内会话 + 工作区；搜索态不破搜索语义/三档排序）
  add(
    "W-PIN 抽屉按 pins 置顶（组内会话 pinnedFirst；工作区在 sortWorkspaceGroups 之后 pinnedFirst，且非搜索态不破三档）",
    drawer.includes('import { pinnedFirst } from "./pins.js";') &&
      drawer.includes("pinnedFirst(orderedRows, (ctx.pinnedSessions ?? []), (row) => row.id)") &&
      drawer.includes("activeGroups = pinnedFirst(orderWorkspaceGroupsForDisplay(sortWorkspaceGroups(activeGroups, sortCtx.mode, sortCtx), frozenState), state.pinnedWorkspaces, (g) => g.path);") &&
      drawer.includes("...pinnedFirst(sortedInactive, state.pinnedWorkspaces, (g) => g.path)") &&
      !/let [^;]*drag|pointerdown[\s\S]{0,80}movePinned/.test(actions + dialogs + drawer),
  );
  // ④ 只读视图：接线契约 session-entries + 只读渲染 + 错误/关闭/nextSince 闭合
  add(
    "W-PIN 只读视图接线：GET /v1/sessions/:id/entries 走 endpointPath(\"session-entries\") + withStaleCursorRetry",
    entriesView.includes('import { endpointPath } from "./protocol-path.js";') &&
      entriesView.includes('endpointPath("session-entries", { id })') &&
      entriesView.includes("entriesQuerySuffix(cursor)") &&
      entriesView.includes("withStaleCursorRetry(since,") &&
      !entriesView.includes("setInterval") &&
      entriesView.includes("normalizeEntriesPage(payload)") &&
      entriesView.includes("mergeEntries(view, page)") &&
      entriesView.includes("entriesErrorText(err)") &&
      actions.includes("openSessionEntries(state.sessionId)") &&
      actions.includes("bindEntriesView();"),
  );
  add(
    "W-PIN 只读视图 UI：原生 <dialog>（模态语义由 showModal 提供，aria-labelledby 可访问名）+ 默认 hidden + 类型/角色/摘要 textContent 渲染 + 关闭/Esc/背景 + nextSince 耗尽隐藏续页",
    /<dialog id="session-entries" class="modal" aria-labelledby="session-entries-title">/.test(h) &&
      entriesModal.includes('data-i18n="entries.title"') && ZH["entries.title"] === "压缩前历史" &&
      entriesModal.includes('data-i18n="entries.subtitleZero"') && ZH["entries.subtitleZero"] === "原始条目 0 条 · 只读（含压缩前与被放弃分支）" &&
      entriesModal.includes('id="session-entries-close"') && entriesModal.includes('data-i18n="common.close"') && ZH["common.close"] === "关闭" &&
      entriesModal.includes('id="btn-entries-more"') && entriesModal.includes('data-i18n="entries.loadMore"') && ZH["entries.loadMore"] === "加载后续条目" &&
      entriesModal.includes('id="session-entries-error"') &&
      entriesModal.includes('id="session-entries-empty"') &&
      entriesView.includes("type.textContent = entryTypeLabel(entry.type)") &&
      entriesView.includes("role.textContent = entry.role") &&
      entriesView.includes("text.textContent = entry.preview || entry.id") &&
      !entriesView.includes("innerHTML") &&
      entriesView.includes("more.hidden = !view.nextSince || view.loading;") &&
      entriesView.includes("more.textContent = view.loadingMore ? t(\"common.loading\") : t(\"entries.loadMore\");") &&
      entriesView.includes("export function closeSessionEntries()") &&
      entriesView.includes("state.sessionEntries = null;") &&
      entriesView.includes("event.key === \"Escape\" && state.sessionEntries") &&
      entriesView.includes("if (event.target === modal) closeSessionEntries();"),
  );
  // ⑤ 样式齐
  add(
    "W-PIN 样式齐（.entries-card / .entries-list / .entry-item / .entry-type / .entry-role / .entry-preview）",
    /(?:^|\n)\.entries-card\s*\{/.test(c) &&
      /(?:^|\n)\.entries-list\s*\{/.test(c) &&
      /(?:^|\n)\.entry-item\s*\{/.test(c) &&
      /(?:^|\n)\.entry-type\s*\{/.test(c) &&
      /(?:^|\n)\.entry-role\s*\{/.test(c) &&
      /(?:^|\n)\.entry-preview\s*\{/.test(c),
  );
  return results;
}

const WPIN_BASE = {
  pins: { ...pinMod },
  entries: { ...entriesMod },
  html: read("web/index.html"),
  css: read("web/style.css"),
  stateSrc: read("web/state.js"),
  drawer: read("web/drawer.js") + "\n" + read("web/drawer-order.js"),
  sessions: readSessions(),
  dialogs: readDialogs(),
  actions: read("web/actions.js"),
  entriesView: read("web/entries-view.js"),
};
const wpinChecks = async (src) => [...(await wpinPureChecks(src.pins, src.entries)), ...wpinWiringChecks(src)];
for (const result of await wpinChecks(WPIN_BASE)) check(result.name, result.ok, result.detail);

// W-PIN 阴性控制：旧形状 / 缺能力 / 坏 pins ⇒ 上面同一份断言必红（替换未命中源码也计 FAIL）。
if (process.argv.includes("--selftest")) {
  const controls = [
    {
      label: "坏 pins：togglePinned 新固定插到最前（不追加末尾）",
      needle: "W-PIN togglePinned 新固定追加末尾",
      mutate: (src) => ({
        ...src,
        pins: {
          ...src.pins,
          togglePinned: (list, id) => {
            const source = Array.isArray(list) ? list : [];
            if (!id || !String(id).trim()) return source;
            return source.includes(id) ? source.filter((item) => item !== id) : [...new Set(source), id].reverse();
          },
        },
      }),
    },
    {
      label: "坏 pins：parsePinned 坏值不回落空表（JSON.parse 失败把原文当 id）",
      needle: "W-PIN parsePinned 坏值回空表不崩",
      mutate: (src) => ({
        ...src,
        pins: {
          ...src.pins,
          parsePinned: (raw) => {
            try {
              const parsed = JSON.parse(String(raw ?? "[]").trim());
              return Array.isArray(parsed) ? [...new Set(parsed)] : [];
            } catch {
              return [String(raw)];
            }
          },
        },
      }),
    },
    {
      label: "pinnedFirst 退化为不置顶（原样返回）",
      needle: "W-PIN pinnedFirst 稳定置顶",
      mutate: (src) => ({ ...src, pins: { ...src.pins, pinnedFirst: (items) => items } }),
    },
    {
      label: "movePinned 退化为空操作",
      needle: "W-PIN movePinned",
      mutate: (src) => ({ ...src, pins: { ...src.pins, movePinned: (list) => list } }),
    },
    {
      label: "菜单文案退化成安卓短文案（取消固定）",
      needle: "W-PIN pins 语义常量与菜单文案",
      mutate: (src) => ({
        ...src,
        pins: { ...src.pins, pinSessionMenuLabel: (pinned) => (pinned ? "取消固定" : "固定会话") },
      }),
    },
    {
      label: "条目摘要不退化成首行/不截断（全量拼接）",
      needle: "W-PIN 条目类型标签/角色/摘要",
      mutate: (src) => ({
        ...src,
        entries: {
          ...src.entries,
          entryTextPreview: (obj) => String(obj?.message?.content ?? obj?.summary ?? ""),
        },
      }),
    },
    {
      label: "mergeEntries 同 entryId 重复追加（不就地覆盖）",
      needle: "W-PIN mergeEntries",
      mutate: (src) => ({
        ...src,
        entries: {
          ...src.entries,
          mergeEntries: (prev, page) => ({
            entries: [...(prev?.entries ?? []), ...(page?.entries ?? [])],
            leafId: page?.leafId ?? prev?.leafId ?? null,
            nextSince: page?.nextSince ?? prev?.nextSince ?? null,
          }),
        },
      }),
    },
    {
      label: "游标失效不归零重拉（withStaleCursorRetry 直接抛）",
      needle: "W-PIN stale_cursor 只归零重拉一次",
      mutate: (src) => ({
        ...src,
        entries: { ...src.entries, withStaleCursorRetry: async (since, fetchPage) => fetchPage(since) },
      }),
    },
    {
      label: "条目错误文案丢掉 stale_cursor 专属提示",
      needle: "W-PIN 条目错误文案",
      mutate: (src) => ({
        ...src,
        entries: {
          ...src.entries,
          entriesErrorText: (err) => `拉取原始条目失败：${err?.message || "未知错误"}`,
        },
      }),
    },
    {
      label: "抽屉组内会话不按 pinsSessions 置顶",
      needle: "W-PIN 抽屉按 pins 置顶",
      mutate: (src) => ({
        ...src,
        drawer: src.drawer.replaceAll(
          "(ctx.pinnedSessions ?? []), (row) => row.id)",
          "[], (row) => row.id)",
        ),
      }),
    },
    {
      label: "抽屉工作区不按 pinnedWorkspaces 置顶",
      needle: "W-PIN 抽屉按 pins 置顶",
      mutate: (src) => ({
        ...src,
        drawer: src.drawer.replace(
          "activeGroups = pinnedFirst(orderWorkspaceGroupsForDisplay(sortWorkspaceGroups(activeGroups, sortCtx.mode, sortCtx), frozenState), state.pinnedWorkspaces, (g) => g.path);",
          "activeGroups = orderWorkspaceGroupsForDisplay(sortWorkspaceGroups(activeGroups, sortCtx.mode, sortCtx), frozenState);",
        ),
      }),
    },
    {
      label: "启动不回放固定项（loadPinnedPrefs 未调用）",
      needle: "W-PIN 固定项本地持久化",
      mutate: (src) => ({ ...src, sessions: src.sessions.replace("\n  loadPinnedPrefs();\n", "\n") }),
    },
    {
      label: "缺能力：会话菜单缺「固定会话」",
      needle: "W-PIN 菜单入口",
      mutate: (src) => ({
        ...src,
        html: src.html.replace('<button id="btn-pin-session" type="button" data-i18n="pins.pinSession"></button>', ""),
      }),
    },
    {
      label: "缺能力：会话菜单缺「压缩前历史」",
      needle: "W-PIN 菜单入口",
      mutate: (src) => ({
        ...src,
        html: src.html.replace('<button id="btn-open-entries" type="button" data-i18n="entries.title"></button>', ""),
      }),
    },
    {
      label: "旧形状：压缩前历史不走契约 endpointPath(session-entries)（手写 /v1 路径）",
      needle: 'W-PIN 只读视图接线',
      mutate: (src) => ({
        ...src,
        entriesView: src.entriesView.replace(
          'endpointPath("session-entries", { id })',
          "`/v1/sessions/${id}/entries`",
        ),
      }),
    },
    {
      label: "缺能力：entries 不归零重拉游标（去掉 withStaleCursorRetry）",
      needle: 'W-PIN 只读视图接线',
      mutate: (src) => ({
        ...src,
        entriesView: src.entriesView.replace(
          "withStaleCursorRetry(since, async (cursor) => {",
          "(async (cursor) => {",
        ),
      }),
    },
    {
      label: "缺能力：nextSince 耗尽仍显示续页按钮（more.hidden 恒 false）",
      needle: "W-PIN 只读视图 UI",
      mutate: (src) => ({
        ...src,
        entriesView: src.entriesView.replace(
          "more.hidden = !view.nextSince || view.loading;",
          "more.hidden = false;",
        ),
      }),
    },
    {
      label: "旧形状：只读列表退化成 innerHTML 写入（不 textContent）",
      needle: "W-PIN 只读视图 UI",
      mutate: (src) => ({
        ...src,
        entriesView: src.entriesView.replace(
          "text.textContent = entry.preview || entry.id;",
          "text.innerHTML = entry.preview || entry.id;",
        ),
      }),
    },
    {
      label: "旧形状：续页按钮文案退回硬编码中文（不走 t(common.loading/entries.loadMore)）",
      needle: "W-PIN 只读视图 UI",
      mutate: (src) => ({
        ...src,
        entriesView: src.entriesView.replace(
          'more.textContent = view.loadingMore ? t("common.loading") : t("entries.loadMore");',
          'more.textContent = view.loadingMore ? "加载中…" : "加载后续条目";',
        ),
      }),
    },
  ];
  for (const control of controls) {
    const mutated = control.mutate(WPIN_BASE);
    let applied = false;
    for (const key of ["html", "css", "stateSrc", "drawer", "sessions", "dialogs", "actions", "entriesView"]) {
      if (mutated[key] !== WPIN_BASE[key]) applied = true;
    }
    if (mutated.pins !== WPIN_BASE.pins || mutated.entries !== WPIN_BASE.entries) applied = true;
    const results = await wpinChecks(mutated);
    const target = results.find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：W-PIN ${control.label}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}

// ---------- 30) web-pin-menu-r1 U1：web 抽屉「已固定」可见标记（对齐安卓 PushPin + ui.pinned） ----------
// 口径（用户 2026-12-18 23:00 截图）：web 之前只在抽屉用 pinnedFirst 置顶，没有任何可见「已固定」标记；
// 安卓已有 PushPin（工作区组头 13dp / 会话行 12dp，primary 色，contentDescription=ui.pinned=已固定）。
// 判据：工作区组头行尾 / 会话行行尾各有 .pin-mark（内联 SVG），title + aria-label = pins.pinned；
// 只加 flex:none 的标记不改排序/分组/状态槽位、不挤压标题（.session-body min-width:0 + .name ellipsis）。
// 阴性控制（--selftest）：去掉任一处标记或把主色改掉 ⇒ 同一份断言必红。
function pinMarkerChecks(src) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const { drawer: dr, css: c, zh, en } = src;
  const pinFn = dr.slice(dr.indexOf("function pinMark(kind)"), dr.indexOf("/** 会话行标题：", dr.indexOf("function pinMark(kind)")));
  const bodyCss = (() => {
    const at = c.search(/(?:^|\n)\.session-item \.session-body\s*\{/);
    return at >= 0 ? c.slice(at, c.indexOf("}", at) + 1) : "";
  })();
  const nameCss = (() => {
    const at = c.search(/(?:^|\n)\.session-item \.name\s*\{/);
    return at >= 0 ? c.slice(at, c.indexOf("}", at) + 1) : "";
  })();
  const pinCss = (() => {
    const at = c.search(/(?:^|\n)\.pin-mark\s*\{/);
    return at >= 0 ? c.slice(at, c.indexOf("}", at) + 1) : "";
  })();
  add(
    "U1 固定标记文案键 pins.pinned（zh 已固定 / en Pinned，两表一致）",
    zh["pins.pinned"] === "已固定" && en["pins.pinned"] === "Pinned" &&
      Object.keys(zh).length === Object.keys(en).length,
    `zh=${zh["pins.pinned"]} en=${en["pins.pinned"]}`,
  );
  add(
    "U1 pinMark 构造可访问图钉（role=img + title/aria-label=pins.pinned + 内联 SVG，不用 innerHTML）",
    pinFn.includes('document.createElementNS("http://www.w3.org/2000/svg", "svg")') &&
      pinFn.includes('wrap.setAttribute("role", "img")') &&
      pinFn.includes('wrap.title = t("pins.pinned")') &&
      pinFn.includes('wrap.setAttribute("aria-label", t("pins.pinned"))') &&
      !pinFn.includes("innerHTML"),
    pinFn.slice(0, 80),
  );
  add(
    "U1 工作区组头行尾有图钉标记（pinnedWorkspaces 命中 ⇒ pinnedFirst 不变 + head.append(pinMark(group-pin)））",
    dr.includes('const groupPinned = Boolean(group.path) && state.pinnedWorkspaces.includes(group.path);') &&
      dr.includes('if (groupPinned) head.append(pinMark("group-pin"));') &&
      dr.includes("activeGroups = pinnedFirst(orderWorkspaceGroupsForDisplay(sortWorkspaceGroups(activeGroups, sortCtx.mode, sortCtx), frozenState), state.pinnedWorkspaces, (g) => g.path);"),
  );
  add(
    "U1 会话行行尾有图钉标记（pinnedSessions 命中 ⇒ rowMore.before(pinMark(row-pin))，排序 pinnedFirst 不变）",
    dr.includes('if (state.pinnedSessions.includes(row.id)) rowMore.before(pinMark("row-pin"));') &&
      dr.includes("item.append(body, rowMore);") &&
      dr.includes("pinnedFirst(orderedRows, (ctx.pinnedSessions ?? []), (row) => row.id)"),
  );
  add(
    "U1 标记样式（.pin-mark primary 色 flex:none；组头 13px / 行 12px；标题仍 min-width:0 + ellipsis 不挤压）",
    /color:\s*var\(--accent\)/.test(pinCss) && /flex:\s*none/.test(pinCss) &&
      /\.group-title \.pin-mark svg\s*\{[^}]*width:\s*13px[^}]*height:\s*13px/.test(c) &&
      /\.pin-mark svg\s*\{[^}]*width:\s*12px[^}]*height:\s*12px/.test(c) &&
      /min-width:\s*0/.test(bodyCss) &&
      /text-overflow:\s*ellipsis/.test(nameCss) && /overflow:\s*hidden/.test(nameCss),
    pinCss.replace(/\s+/g, " ").slice(0, 80),
  );
  return results;
}
const PINMARK_BASE = {
  drawer: read("web/drawer.js") + "\n" + read("web/drawer-order.js"),
  css,
  zh: ZH,
  en: EN_TABLE,
};
for (const result of pinMarkerChecks(PINMARK_BASE)) check(result.name, result.ok, result.detail);

if (process.argv.includes("--selftest")) {
  const controls = [
    {
      label: "工作区组头去掉固定标记",
      needle: "U1 工作区组头行尾有图钉标记",
      mutate: (src) => ({
        ...src,
        drawer: src.drawer.replace('    if (groupPinned) head.append(pinMark("group-pin"));\n', ""),
      }),
    },
    {
      label: "会话行去掉固定标记",
      needle: "U1 会话行行尾有图钉标记",
      mutate: (src) => ({
        ...src,
        drawer: src.drawer.replace('      if (state.pinnedSessions.includes(row.id)) rowMore.before(pinMark("row-pin"));\n', ""),
      }),
    },
    {
      label: "标记主色改成 neutral（--fg-dim）",
      needle: "U1 标记样式",
      mutate: (src) => ({
        ...src,
        css: src.css.replace(/(\.pin-mark \{[^}]*color:\s*)var\(--accent\)/, "$1var(--fg-dim)"),
      }),
    },
  ];
  for (const control of controls) {
    const mutated = control.mutate(PINMARK_BASE);
    const applied = mutated.drawer !== PINMARK_BASE.drawer || mutated.css !== PINMARK_BASE.css;
    const target = pinMarkerChecks(mutated).find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：U1 固定标记 ${control.label}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}

// ---------- 28) suite-decouple-ui-i18n-r1 G4/UI 复审 R2：教程页（tutorial.html）结构与双端等价基线 ----------
//
// 口径（INTERACTION-AUDIT-R2 P2 tutorial/help 双端等价）：
// ① web `pi-hub-web/tutorial.html` = 6 种接法（① 回环 → ② 局域网 → ③ Tailscale → ④ SSH/USB → ⑤ 反代 → ⑥ 换端口/长驻）
//    + §0 前提 + §7 配对对照，章节 id 顺序固定（quick,s1..s6,pair）；文案可迁 i18n 但结构 id 不动；
// ② 网页三处入口（登录提示 / 首运行弹窗 / 设置关于）都指向 `/tutorial.html`，CLI `pi-hub web --tutorial` 可达；
// ③ 安卓 `Tutorial.kt` 场景顺序与网页共有的 4 条（局域网/Tailscale/USB/反代）同序 + 额外「手机热点」，
//    缺 ① 回环 / ⑥ 换端口（P2 已知差异，登记审计报告；安卓侧断言由 check-ui.sh 由 AND/父会话补）。
// 阴性控制见下（--selftest：删章节 id / 打乱 nav 锚点 / 少一处入口 ⇒ 同一份断言必红）。
const TUTORIAL_IDS = ["quick", "s1", "s2", "s3", "s4", "s5", "s6", "pair"];
function tutorialStructureChecks(src) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const ids = [...src.tutorial.matchAll(/<section class="tut-card" id="([^"]+)"/g)].map((m) => m[1]);
  add(
    "R2 教程页章节 id 顺序固定（quick,s1..s6,pair = §0 + 六种接法 + 配对对照）",
    ids.join(",") === TUTORIAL_IDS.join(","),
    `ids=${ids.join(",")}`,
  );
  add(
    "R2 教程页目录锚点与章节一一对应（8 个 href=#id 齐全）",
    TUTORIAL_IDS.every((id) => src.tutorial.includes(`href="#${id}"`)),
    TUTORIAL_IDS.filter((id) => !src.tutorial.includes(`href="#${id}"`)).join(","),
  );
  add(
    "R2 教程页指向 FIRST-RUN 详版 + CLI --tutorial 文案可达",
    src.tutorial.includes("docs/FIRST-RUN.md") &&
      src.help.includes("--tutorial") &&
      src.help.includes("pi-hub web --tutorial"),
  );
  const tutorialLinks = (src.html.match(/href="\/tutorial\.html"/g) || []).length;
  add(
    "R2 网页三处入口指向 /tutorial.html（登录提示 / 首运行 / 设置关于）",
    tutorialLinks >= 3,
    `links=${tutorialLinks}`,
  );
  return results;
}
const TUTORIAL_BASE = {
  tutorial: read("web/tutorial.html"),
  html,
  help: read("src/help-text.mjs"),
};
for (const result of tutorialStructureChecks(TUTORIAL_BASE)) check(result.name, result.ok, result.detail);
if (process.argv.includes("--selftest")) {
  const controls = [
    {
      label: "缺章节：删掉 §⑥ 换端口（id=s6 → s6x）",
      mutate: (src) => ({ ...src, tutorial: src.tutorial.replace('id="s6"', 'id="s6x"') }),
    },
    {
      label: "目录锚点丢一节（删 href=#s3）",
      mutate: (src) => ({ ...src, tutorial: src.tutorial.replace('href="#s3"', 'href="#s3x"') }),
    },
    {
      label: "缺入口：设置关于不再指向 /tutorial.html",
      mutate: (src) => ({
        ...src,
        html: src.html.replace('href="/tutorial.html" target="_blank" rel="noopener" data-i18n="settings.aboutTutorial"', 'href="/about"'),
      }),
    },
    {
      label: "CLI 帮助丢掉 --tutorial 入口",
      mutate: (src) => ({ ...src, help: src.help.split("--tutorial").join("--help-x") }),
    },
  ];
  for (const control of controls) {
    const mutated = control.mutate(TUTORIAL_BASE);
    const applied = mutated.tutorial !== TUTORIAL_BASE.tutorial || mutated.html !== TUTORIAL_BASE.html || mutated.help !== TUTORIAL_BASE.help;
    const red = tutorialStructureChecks(mutated).some((result) => !result.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：R2 教程页 ${control.label}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}


// ---------- queue-reorder-r1 Stage 2：Web 排队条改序/切 kind/来源徽标/丢失面警告/409 回滚 ----------
const QR_BASE = {
  state: read("web/state.js"),
  modelQueue: read("web/model-queue.js"),
  net: read("web/net.js"),
  css,
  zh: ZH,
  en: EN_TABLE,
};
function queueReorderUiChecks(src) {
  const { state: stateSrc, modelQueue, net: netSrc, css: cssSrc, zh, en } = src;
  const results = [];
  const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const moveBody = w4Between(stateSrc, "async function runQueueMove(plan)", "\n}\n");
  const applyBody = w4Between(stateSrc, "export function applyQueueFrame(ev)", "\n}\n");
  const renderBody = w4Between(stateSrc, "export function renderQueueBar()", "\n}\n");
  const clearBody = w4Between(stateSrc, "export function clearQueue()", "\n}\n");
  const removeBody = w4Between(stateSrc, "export async function removeQueuedItem", "\n}\n");
  const editBody = w4Between(stateSrc, "export async function editQueuedItem", "\n}\n");
  const dequeueBody = w4Between(stateSrc, "export async function dequeueAll()", "\n}\n");
  check(
    "QR 模型层纯函数齐全（queueItemsOf/movePlan/toggleKindPlan/toggleKindTarget/sourceBadgeOf/applyQueueSnapshot/dragPlan/reconcileQueuedAttachments）",
    ["queueItemsOf", "movePlan", "toggleKindPlan", "toggleKindTarget", "sourceBadgeOf", "applyQueueSnapshot", "reconcileQueuedAttachments", "dragPlan", "queueMoveRequestBody"]
      .every((name) => modelQueue.includes(`export function ${name}(`)),
  );
  check(
    "QR 切 kind 保持原相对位置：toggleKindTarget 用 min(fromIndex, targetLen) 钳制；toggleKindPlan omitIndex=true",
    modelQueue.includes("return { kind, index: Math.min(fromIndex, targetLen) };")
      && /export function toggleKindPlan[\s\S]{0,500}omitIndex: true/.test(modelQueue),
  );
  check(
    "QR 切 kind 请求省略 to.index（queueMoveRequestBody 按 omitIndex 分支）",
    modelQueue.includes('const to = plan.omitIndex ? { kind: plan.to.kind } : { kind: plan.to.kind, index: plan.to.index };')
      && modelQueue.includes("if (Number.isFinite(expectedVersion)) body.expectedVersion = expectedVersion;"),
  );
  check(
    "QR 跨组拖动第一阶段 stub：dragPlan 跨组返回 null 不产生 move 请求",
    /export function dragPlan[\s\S]{0,400}if \(toKind !== item\.kind\) return null;/.test(modelQueue)
      && modelQueue.includes("第一阶段不接线（Stage 4 放开）"),
  );
  check(
    "QR state 走 POST /queue/move + expectedVersion + opId + from 兜底",
    stateSrc.includes('endpointPath("session-queue-move", { id: sessionId })')
      && moveBody.includes("queueMoveRequestBody(plan, prevQueue.version, makeQueueOpId())")
      && modelQueue.includes("body.expectedVersion = expectedVersion")
      && modelQueue.includes("if (opId) body.opId = opId")
      && modelQueue.includes("from: { kind: plan.from.kind, index: plan.from.index }"),
  );
  check(
    "QR 乐观重排 + 单飞 in-flight + 切会话丢弃挂起（token 作废）",
    moveBody.includes("applyQueueSnapshot(prevQueue, queueWithRows(prevQueue, plan.next)") 
      && moveBody.includes("if (token !== queueOpToken || state.sessionId !== sessionId) return;")
      && moveBody.includes("if (token === queueOpToken) queueMoveInFlight = false;")
      && stateSrc.includes("let queueMoveInFlight = false;")
      && clearBody.includes("queueOpToken += 1;")
      && clearBody.includes("queueMoveInFlight = false;"),
  );
  check(
    "QR 单飞覆盖队列操作：dequeueAll 改用 clearQueue 作废 in-flight token；×/✎/#btn-queue-edit 在 in-flight 时禁用",
    dequeueBody.includes("clearQueue();")
      && !dequeueBody.includes("state.queue = { steering: [], followUp: [] };")
      && renderBody.includes("edit.disabled = remove.disabled = queueMoveInFlight;")
      && renderBody.includes("edit.disabled = queueMoveInFlight;"),
  );
  check(
    "QR remove/edit 在 stale 帧分支保留 prev（不回退旧形状帧/不抹 items）",
    removeBody.includes("state.queue = merged.stale ? prev : merged.queue;")
      && editBody.includes("state.queue = merged.stale ? prev : merged.queue;")
      && !removeBody.includes("state.queue = normalizeQueueFrame(data);")
      && !editBody.includes("normalizeQueueFrame(data)"),
  );
  check(
    "QR 新交互入口走 addEventListener('click')（计入 A12 棘轮，不用 onclick 绕过）",
    renderBody.includes('tag.addEventListener("click", () => toggleQueuedItemKind(row.id));')
      && renderBody.includes('b.addEventListener("click", () => moveQueuedItem(row.id, row.kind, row.index + delta));')
      && stateSrc.includes('wrap.querySelector(".queue-warn-ok").addEventListener("click", () => done(true));')
      && stateSrc.includes('wrap.querySelector(".queue-warn-cancel").addEventListener("click", () => done(false));')
      && !/\.onclick\s*=/.test(stateSrc),
  );
  check(
    "QR 无 items 隐藏新控件（旧服务端帧不展示 ↑↓/kind 切换也不弹警告）",
    renderBody.includes("const supportsReorder = queueSupportsReorder(state.queue);")
      && renderBody.includes('tag.className = supportsReorder ? "queue-kind queue-kind-toggle" : "queue-kind";')
      && renderBody.includes("if (supportsReorder) {")
      && renderBody.includes('moveBtn("queue-move-up"')
      && moveBody.includes("if (!queueSupportsReorder(state.queue)) return;"),
  );
  check(
    "QR 排队条分组头 + ↑↓/切换接线 + 来源徽标",
    renderBody.includes('head.className = "queue-group-head"')
      && renderBody.includes('t(kind === "steering" ? "state.queueGroupSteering" : "state.queueGroupQueue", { n: group.length })')
      && renderBody.includes("toggleQueuedItemKind(row.id)")
      && renderBody.includes("moveQueuedItem(row.id, row.kind, row.index + delta)")
      && renderBody.includes('moveBtn("queue-move-up", "↑"')
      && renderBody.includes('moveBtn("queue-move-down", "↓"')
      && renderBody.includes("const badge = sourceBadgeOf(row);")
      && renderBody.includes('badgeEl.className = "queue-source";'),
  );
  check(
    "QR 丢失面确认警告闸门 + 「不再提示」本地记住",
    moveBody.includes("if (!(await confirmQueueReorderLoss())) return;")
      && stateSrc.includes("function queueReorderWarned()")
      && stateSrc.includes("store(STORE_KEYS.queueReorderWarned) === \"1\"")
      && stateSrc.includes('if (result && wrap.querySelector(".queue-warn-box").checked) store(STORE_KEYS.queueReorderWarned, "1");')
      && stateSrc.includes('queueReorderWarned: "pihub.queueReorderWarned"')
      && stateSrc.includes('t("state.queueReorderWarnDontAsk")')
      && zh["state.queueReorderWarnDontAsk"] === "不再提示"
      && Boolean(en["state.queueReorderWarnDontAsk"]),
  );
  check(
    "QR 409 queue_conflict：优先 error.data.current 回滚/刷新 + toast；无 data 回退 GET /queue",
    moveBody.includes('if (err?.code === "queue_conflict")')
      && moveBody.includes("const current = err?.data?.current;")
      && stateSrc.includes('if (err?.code === "queue_entry_not_movable")')
      && stateSrc.includes("async function refreshQueueSnapshot(sessionId, token)")
      && stateSrc.includes('endpointPath("session-queue-get", { id: sessionId })')
      && moveBody.includes('t("state.queueConflictRefreshed")')
      && moveBody.includes('t("state.queueMoveFailed", { message: err?.message ?? String(err) })')
      && netSrc.includes("this.data = data ?? null;")
      && netSrc.includes("payload?.error?.data ?? null"),
  );
  check(
    "QR 400 invalid_queue_move（known:false 用 id）：回退 GET /queue 刷新快照 + 友好提示（复核 P2-4）",
    /else if \(err\?\.code === "invalid_queue_move"\) \{[\s\S]{0,200}await refreshQueueSnapshot\(sessionId, token\);/.test(moveBody)
      && moveBody.indexOf('err?.code === "invalid_queue_move"') < moveBody.indexOf('t("state.queueMoveFailed"')
      && moveBody.includes('t("state.queueSnapshotRefreshed")')
      && zh["state.queueSnapshotRefreshed"] === "队列已刷新，请重试"
      && typeof en["state.queueSnapshotRefreshed"] === "string" && en["state.queueSnapshotRefreshed"].length > 0,
  );
  check(
    "QR 附件按 id 对账重排（state.js 不再从文本差删附件）",
    applyBody.includes("applyQueueSnapshot(prev, ev, {")
      && !applyBody.includes("dropQueuedAttachments")
      && applyBody.includes("dropQueuedEchoesForText(row.text)")
      && modelQueue.includes("reconcileQueuedAttachments")
      && modelQueue.includes("const row = byId.get(record.id);")
      && !w4Between(stateSrc, "export async function removeQueuedItem", "\n}\n").includes("dropQueuedAttachments"),
  );
  check(
    "QR 新样式（分组头/切换/来源/↑↓/警告框）与双表 i18n 键齐全",
    /\.queue-group-head\s*\{/.test(cssSrc)
      && /\.queue-kind-toggle\s*\{/.test(cssSrc)
      && /\.queue-source\s*\{/.test(cssSrc)
      && /\.queue-move\s*\{/.test(cssSrc)
      && /\.queue-warn\s*\{/.test(cssSrc)
      && [
        "state.queueGroupSteering", "state.queueGroupQueue", "state.queueKindSwitchTitle", "state.queueKindSwitchAria",
        "state.queueMoveUpTitle", "state.queueMoveDownTitle", "state.queueMoveUpAria", "state.queueMoveDownAria",
        "state.queueSourceSystem", "state.queueSourceSystemPlain", "state.queueSourceUnknown",
        "state.queueReorderWarn", "state.queueReorderWarnDontAsk", "state.queueReorderWarnOk",
        "state.queueConflictRefreshed", "state.queueSnapshotRefreshed", "state.queueNotMovable", "state.queueMoveFailed",
      ].every((key) => typeof zh[key] === "string" && zh[key] && typeof en[key] === "string" && en[key]),
  );
  return results;
}
for (const result of queueReorderUiChecks(QR_BASE)) check(result.name, result.ok, result.detail);

if (process.argv.includes("--selftest")) {
  const controls = [
    {
      field: "modelQueue",
      label: "切 kind 请求又带上 to.index",
      needle: "切 kind 请求省略 to.index",
      mutate: (text) => text.replace(
        "const to = plan.omitIndex ? { kind: plan.to.kind } : { kind: plan.to.kind, index: plan.to.index };",
        "const to = { kind: plan.to.kind, index: plan.to.index };",
      ),
    },
    {
      field: "state",
      label: "去掉丢失面警告闸门",
      needle: "丢失面确认警告闸门",
      mutate: (text) => text.replace("if (!(await confirmQueueReorderLoss())) return;", "/* 阴性控制：不弹警告 */"),
    },
    {
      field: "state",
      label: "旧服务端帧也显示新控件（无 items 降级失效）",
      needle: "无 items 隐藏新控件",
      mutate: (text) => text.replace("const supportsReorder = queueSupportsReorder(state.queue);", "const supportsReorder = true;"),
    },
    {
      field: "state",
      label: "applyQueueFrame 退回文本差删附件",
      needle: "附件按 id 对账重排",
      mutate: (text) => text.replace(
        "const snapshot = applyQueueSnapshot(prev, ev, {",
        "dropQueuedAttachments(state.sessionId, removedQueueTexts(prev, ev));\n  const snapshot = applyQueueSnapshot(prev, ev, {",
      ),
    },
    {
      field: "state",
      label: "dequeueAll 不作废 in-flight token（直接清空）",
      needle: "单飞覆盖队列操作",
      mutate: (text) => text.replace(
        "    clearQueue();\n    renderQueueBar();",
        "    state.queue = { steering: [], followUp: [] };\n    renderQueueBar();",
      ),
    },
    {
      field: "state",
      label: "remove/edit stale 分支回退旧形状帧",
      needle: "remove/edit 在 stale 帧分支保留 prev",
      mutate: (text) => text.replace(
        "state.queue = merged.stale ? prev : merged.queue;",
        "state.queue = merged.stale ? normalizeQueueFrame(data) : merged.queue;",
      ),
    },
    {
      field: "state",
      label: "invalid_queue_move 分支不刷新快照（只当通用失败）",
      needle: "400 invalid_queue_move",
      mutate: (text) => text.replace(
        /    } else if \(err\?\.code === "invalid_queue_move"\) \{\n[\s\S]*?queueDeps\.toast\?\.\(t\("state\.queueSnapshotRefreshed"\)\);\n/,
        "",
      ),
    },
    {
      field: "state",
      label: "新交互入口退回 onclick",
      needle: "新交互入口走 addEventListener",
      mutate: (text) => text.replace(
        'tag.addEventListener("click", () => toggleQueuedItemKind(row.id));',
        "tag.onclick = () => toggleQueuedItemKind(row.id);",
      ),
    },
  ];
  for (const control of controls) {
    const mutated = control.mutate(QR_BASE[control.field]);
    const applied = mutated !== QR_BASE[control.field];
    const results = queueReorderUiChecks({ ...QR_BASE, [control.field]: mutated });
    const target = results.find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：QR ${control.label}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}


// ---------- B-9（web-mark-all-read-r1）：抽屉「一键已读」按钮 + 纯函数接线 + i18n + 意图标记 ----------
// 判据：按钮在工具栏行（排序与刷新之间）、样式同规格 30×30、点击走 sessions.js#markAllRead →
// model-status.js#allReadAt（两端同口径，纯函数在模型层）、成功 toast 用 drawer.markAllRead.done、
// 不写 intent:B-9 标记（A 级冻结门只认 I-<n>；双向登记以 INTENT-B B-9 + 落点行号为准）。
function b9Checks(src) {
  const results = [];
  const sink = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const toolbar = regionOf(src.html, '<div id="workspace-sort-row"', '<form id="new-session"');
  const btnAt = toolbar.indexOf('id="btn-mark-all-read"');
  sink(
    "B-9 一键已读按钮在抽屉工具栏行（#workspace-sort-row 内，排序键与刷新键之间）",
    toolbar.length > 0 && btnAt >= 0 &&
      toolbar.includes('aria-label:drawer.markAllRead;title:drawer.markAllRead') &&
      btnAt > toolbar.indexOf('id="btn-sort-workspaces"') &&
      btnAt < toolbar.indexOf('id="btn-refresh"'),
    `toolbar 含按钮=${btnAt >= 0} 排序=${toolbar.indexOf('id="btn-sort-workspaces"')} 一键已读=${btnAt} 刷新=${toolbar.indexOf('id="btn-refresh"')}`,
  );
  sink(
    "B-9 一键已读 i18n 双表齐全（zh/en：drawer.markAllRead / drawer.markAllRead.done）",
    src.zh["drawer.markAllRead"] === "全部标为已读" && src.zh["drawer.markAllRead.done"] === "已全部标为已读" &&
      src.en["drawer.markAllRead"] === "Mark all as read" && src.en["drawer.markAllRead.done"] === "All marked as read",
    JSON.stringify({ zh: [src.zh["drawer.markAllRead"], src.zh["drawer.markAllRead.done"]], en: [src.en["drawer.markAllRead"], src.en["drawer.markAllRead.done"]] }),
  );
  sink(
    "B-9 按钮样式与排序/刷新同规格（30×30、边框圆角、悬停高亮、可点 cursor）",
    /\.workspace-sort-row \.drawer-mark-read\s*\{[^}]*width:\s*30px[^}]*height:\s*30px/.test(src.css) &&
      /\.workspace-sort-row \.drawer-mark-read\s*\{[^}]*border-radius:\s*8px/.test(src.css) &&
      /\.workspace-sort-row \.drawer-mark-read\s*\{[^}]*cursor:\s*pointer/.test(src.css) &&
      /\.workspace-sort-row \.drawer-mark-read:hover/.test(src.css),
  );
  sink(
    "B-9 纯函数在非 DOM 模型层 model-status.js（export function allReadAt(map, sessions, nowMs)），渲染层 sessions.js 只调用不定义（A14）",
    /export function allReadAt\(map, sessions, nowMs\)/.test(src.modelStatus) &&
      /import \{[^}]*allReadAt[^}]*\} from "\.\/model-status\.js"/.test(src.sessions) &&
      !/(?:^|\n)\s*(?:export\s+)?(?:async\s+)?function\s+allReadAt\s*\(/.test(src.sessions),
  );
  sink(
    "B-9 markAllRead 纯函数接线（allReadAt(state.readAt, state.sessions, Date.now()) → saveReadAt → renderDrawer → toast(drawer.markAllRead.done)）",
    /export function markAllRead\(\)/.test(src.sessions) &&
      src.sessions.includes("allReadAt(state.readAt, state.sessions, Date.now())") &&
      /export function markAllRead\(\)[\s\S]{0,400}saveReadAt\(\);[\s\S]{0,120}renderDrawer\(\);[\s\S]{0,160}toast\(t\("drawer\.markAllRead\.done"\)\)/.test(src.sessions),
  );
  sink(
    "B-9 按钮点击接线到 markAllRead（$(\"btn-mark-all-read\").addEventListener(\"click\", () => markAllRead())）",
    src.sessions.includes('$("btn-mark-all-read").addEventListener("click", () => markAllRead());'),
  );
  sink(
    "B-9 不写 intent:B-9 标记（A 级冻结门只认 I-<n>；双向登记以 INTENT-B B-9 + 落点行号为准）",
    !/intent:\s*B-9/.test(src.sessions),
  );
  sink(
    "B-9 未破坏原按会话已读链路（markRead / seedReadAt / noteCurrentRead 仍在）",
    /function markRead\(id\)/.test(src.sessions) &&
      /function seedReadAt\(rows\)/.test(src.sessions) &&
      /export function noteCurrentRead\(\)/.test(src.sessions),
  );
  return results;
}

const B9_BASE = {
  html,
  css,
  sessions: read("web/sessions.js"),
  modelStatus: read("web/model-status.js"),
  zh: ZH,
  en: EN_TABLE,
};
for (const result of b9Checks(B9_BASE)) check(result.name, result.ok, result.detail);

if (process.argv.includes("--selftest")) {
  const controls = [
    {
      field: "html",
      label: "删掉一键已读按钮",
      needle: "B-9 一键已读按钮",
      mutate: (text) => text.replace(/<button id="btn-mark-all-read"[\s\S]*?<\/button>\n/, ""),
    },
    {
      field: "html",
      label: "一键已读按钮挪出工具栏（放回搜索行）",
      needle: "B-9 一键已读按钮",
      mutate: (text) => {
        const m = /          <button id="btn-mark-all-read"[\s\S]*?<\/button>\n/.exec(text);
        if (!m) return text;
        return text.replace(m[0], "").replace('        <button id="btn-settings"', `${m[0]}        <button id="btn-settings"`);
      },
    },
    {
      field: "html",
      label: "按钮 aria/title 不再是 drawer.markAllRead",
      needle: "B-9 一键已读按钮",
      mutate: (text) => text.replace('data-i18n-attr="aria-label:drawer.markAllRead;title:drawer.markAllRead">✓✓', 'data-i18n-attr="aria-label:drawer.refresh;title:drawer.refresh">✓✓'),
    },
    {
      field: "zh",
      label: "中文键表缺 drawer.markAllRead.done",
      needle: "B-9 一键已读 i18n",
      mutate: (text) => {
        const out = { ...text };
        delete out["drawer.markAllRead.done"];
        return out;
      },
    },
    {
      field: "en",
      label: "英文键表缺 drawer.markAllRead",
      needle: "B-9 一键已读 i18n",
      mutate: (text) => {
        const out = { ...text };
        delete out["drawer.markAllRead"];
        return out;
      },
    },
    {
      field: "css",
      label: "删掉一键已读按钮样式",
      needle: "B-9 按钮样式",
      mutate: (text) => text.replace(/\n\.workspace-sort-row \.drawer-mark-read \{[\s\S]*?\n\}\n/, "\n"),
    },
    {
      field: "sessions",
      label: "markAllRead 改回只用 now（不用 allReadAt 纯函数）",
      needle: "B-9 markAllRead 纯函数接线",
      mutate: (text) => text.replace("allReadAt(state.readAt, state.sessions, Date.now())", "{ ...state.readAt }"),
    },
    {
      field: "sessions",
      label: "删掉按钮点击接线",
      needle: "B-9 按钮点击接线",
      mutate: (text) => text.replace('  $("btn-mark-all-read").addEventListener("click", () => markAllRead());\n', ""),
    },
    {
      field: "sessions",
      label: "误加 intent:B-9 标记（会被 A 级门 marker-form 判红）",
      needle: "B-9 不写 intent:B-9 标记",
      mutate: (text) => text.replace("export function markAllRead() {\n", "export function markAllRead() {\n  /* intent:B-9 */\n"),
    },
    {
      field: "sessions",
      label: "渲染层复制同名 pure 定义（A14 违规）",
      needle: "B-9 纯函数在非 DOM 模型层",
      mutate: (text) => `${text}\nfunction allReadAt() { return {}; }\n`,
    },
    {
      field: "sessions",
      label: "删掉 markRead（破坏原按会话已读）",
      needle: "B-9 未破坏原按会话已读链路",
      mutate: (text) => text.replace("function markRead(id) {", "function legacyMarkRead(id) {"),
    },
  ];
  for (const control of controls) {
    const mutated = control.mutate(B9_BASE[control.field]);
    const applied = mutated !== B9_BASE[control.field];
    const results = b9Checks({ ...B9_BASE, [control.field]: mutated });
    const target = results.find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：B-9 ${control.label}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}

// ---------- dup-session-send-r1：连点发送 / ensureSession 并发锁（2026-12-19 双同名会话事故） ----------
// 静的接线面：失败/并发时共享 Promise、客户端幂等键、send() 单飞锁 + finally 释放。
// 行为面（真 Firefox + 桩 fetch 数 POST 次数）在 test/web-drafts.mjs；两边都带阴控。
const DUP_SEND_BASE = { composer: read("web/composer.js") };
/** 接受任意一份源文本（`--selftest` 换成注入过旧形状的副本再跑，必红）。 */
function dupSessionSendChecks({ composer: co }) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const ensureSrc = co.slice(co.indexOf("export async function ensureSession("), co.indexOf("export async function send()"));
  const sendSrc = co.slice(co.indexOf("export async function send()"), co.indexOf("export async function stop()"));
  add(
    "DUP ensureSession 复用进行中的 Promise（并发调用共享同一个 POST /v1/sessions，finally 清空）",
    /let ensureSessionInFlight = null;/.test(co) &&
      /if \(ensureSessionInFlight\) return ensureSessionInFlight;/.test(ensureSrc) &&
      /ensureSessionInFlight = promise;/.test(ensureSrc) &&
      /promise = run\.finally\(\(\) => \{/.test(ensureSrc) &&
      /ensureSessionInFlight = null;/.test(ensureSrc),
  );
  add(
    "DUP ensureSession 带客户端幂等键（body.clientRequestId；同 cwd+model 重试复用，成功后清空）",
    /body\.clientRequestId = sessionCreateAttempt\.key;/.test(ensureSrc) &&
      /sessionCreateAttempt = \{ signature, key: newIdempotencyKey\("web-create"\) \};/.test(ensureSrc) &&
      /sessionCreateAttempt = null;/.test(ensureSrc) &&
      /newIdempotencyKey\("web-create"\)/.test(co),
  );
  add(
    "DUP send() 单飞锁：入口判 sendInFlight，finally 释放（失败/提前 return 也不卡死）",
    /let sendInFlight = false;/.test(co) &&
      /if \(sendInFlight\) return;/.test(sendSrc) &&
      /sendInFlight = true;\s*\n\s*try \{/.test(sendSrc) &&
      /\} finally \{\s*\n\s*sendInFlight = false;/.test(sendSrc),
  );
  add(
    "DUP 单飞锁在最早 await 之前置位（斜杠命令分流与 ensureSession/prompt 都受锁保护）",
    sendSrc.indexOf("sendInFlight = true;") >= 0 &&
      sendSrc.indexOf("sendInFlight = true;") < sendSrc.indexOf("await loadCommands()") &&
      sendSrc.indexOf("sendInFlight = true;") < sendSrc.indexOf("await ensureSession()"),
  );
  return results;
}
{
  for (const result of dupSessionSendChecks(DUP_SEND_BASE)) check(result.name, result.ok, result.detail);
}
if (process.argv.includes("--selftest")) {
  const controls = [
    {
      label: "去掉 ensureSession Promise 复用",
      needle: "DUP ensureSession 复用进行中的 Promise",
      mutate: (text) => text.replace("  if (ensureSessionInFlight) return ensureSessionInFlight;\n", ""),
    },
    {
      label: "去掉 send() 单飞锁入口守卫",
      needle: "DUP send() 单飞锁",
      mutate: (text) => text.replace("  if (sendInFlight) return;\n", ""),
    },
    {
      label: "去掉 finally 释放锁",
      needle: "DUP send() 单飞锁",
      mutate: (text) => text.replace("    sendInFlight = false;\n", ""),
    },
    {
      label: "去掉客户端幂等键 body.clientRequestId",
      needle: "DUP ensureSession 带客户端幂等键",
      mutate: (text) => text.replace("  body.clientRequestId = sessionCreateAttempt.key;\n", ""),
    },
  ];
  for (const control of controls) {
    const mutated = control.mutate(DUP_SEND_BASE.composer);
    const applied = mutated !== DUP_SEND_BASE.composer;
    const results = dupSessionSendChecks({ composer: mutated });
    const target = results.find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：DUP ${control.label}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}

// ---------- user-todo-20261220 N2：顶栏「用量」是四等份饼图 SVG（不是 Unicode ◔） ----------
// 用户原话：「右上角『用量』标识做成真正的四等份饼状图」。判据：button 内是内联 4 扇区饼图 SVG、
// 不再出现 ◔ 字符、无障碍名/i18n 不变、点击仍开 #usage-stats 弹层、CSS 尺寸零边距走 currentColor。
const USAGE_PIE_BASE = {
  html,
  css,
  timeline: read("web/timeline.js"),
  sessions: read("web/sessions.js"),
  actions: read("web/actions.js"),
  sessionDelete: read("web/session-delete.js"),
  modelFormat: read("web/model-format.js"),
  model: read("web/model.js"),
};
/** 接受任意一份源文本（`--selftest` 换成旧形状/缺扇区副本再跑同一套，必红）。 */
function usagePieChecks({ html: h, css: c, timeline: tl, sessions: ss, actions: ac, sessionDelete: sd, modelFormat: mf, model: mj }) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const button = regionOf(h, '<button id="act-usage"', "</button>");
  const svgMatch = button.match(/<svg class="usage-pie"[\s\S]*?<\/svg>/);
  const svg = svgMatch ? svgMatch[0] : "";
  const segs = [...svg.matchAll(/<path class="usage-pie-seg" d="([^"]+)"/g)].map((m) => m[1]);
  const ruleBody = (selector) => {
    const at = c.indexOf(`\n${selector} {`);
    if (at < 0) return "";
    const open = c.indexOf("{", at);
    const close = c.indexOf("}", open);
    return open >= 0 && close > open ? c.slice(open + 1, close) : "";
  };
  const pieRule = ruleBody(".usage-pie");
  const segRule = ruleBody(".usage-pie-seg");
  const openFn = tl.slice(tl.indexOf("export function openUsageStats("), tl.indexOf("export function closeUsageStats("));

  add(
    "N2 顶栏用量是内联 SVG 饼图（svg.usage-pie / viewBox 16 / aria-hidden / focusable=false）",
    button.length > 0 && svg.length > 0 && /class="usage-pie"/.test(svg) && /viewBox="0 0 16 16"/.test(svg)
      && /aria-hidden="true"/.test(svg) && /focusable="false"/.test(svg),
  );
  add(
    "N2 饼图恰有四个等分扇区（usage-pie-seg ×4、圆心/半径一致、路径各异）",
    segs.length === 4 && new Set(segs).size === 4
      && segs.every((d) => /^M 8 8 L /.test(d) && d.includes("A 6.8 6.8 0 0 1 ") && / Z$/.test(d)),
    `segs=${segs.length}`,
  );
  add("N2 用量按钮不再是 Unicode ◔（旧字符必红）", !button.includes("◔") && !h.includes("◔"));
  add(
    "N2 用量按钮保留 type=button 与 i18n aria-label/title（无障碍名不变）",
    /<button id="act-usage" class="act" type="button" data-i18n-attr="aria-label:topbar\.usage;title:topbar\.usage"/.test(button),
  );
  add(
    "N2 点击用量仍打开 #usage-stats 弹层",
    tl.includes('$("act-usage").addEventListener("click", openUsageStats)')
      && openFn.includes('openModal("usage-stats")') && tl.includes('from "./modal-focus.js"')
      && h.includes('id="usage-stats"'),
  );
  add(
    "N2 .usage-pie 固定 16×16 块级零边距（不撑破顶栏），扇区走 currentColor 跟随主题",
    /display:\s*block/.test(pieRule) && /width:\s*16px/.test(pieRule) && /height:\s*16px/.test(pieRule)
      && /flex:\s*none/.test(pieRule) && !/(?:margin|padding)\s*:/.test(pieRule)
      && !/#[0-9a-fA-F]{3,8}|rgb\(/.test(pieRule)
      && /fill:\s*currentColor/.test(segRule) && !/#[0-9a-fA-F]{3,8}|rgb\(/.test(segRule),
    `pie=[${pieRule.trim().replace(/\s+/g, " ")}] seg=[${segRule.trim().replace(/\s+/g, " ")}]`,
  );
  // usage-pie-r1：扇区带固定顺序，session 开始（无 stats）不亮；点亮数由 stats.contextUsage.percent
  // 按 25/50/75/100 基线算；未点亮弱化、点亮 .lit；applyStats 与清会话路径都刷新。
  const segTags = [...svg.matchAll(/<path class="usage-pie-seg"[^>]*>/g)].map((m) => m[0]);
  const segIndexes = segTags.map((tag) => {
    const m = tag.match(/\bdata-seg="(\d+)"/);
    return m ? Number(m[1]) : -1;
  });
  const litRule = ruleBody(".usage-pie-seg.lit");
  const segOpacity = Number((segRule.match(/opacity\s*:\s*([0-9.]+)/) || [])[1]);
  const litOpacity = Number((litRule.match(/opacity\s*:\s*([0-9.]+)/) || [])[1]);
  const renderFn = tl.slice(tl.indexOf("export function renderUsagePie("), tl.indexOf("export function applyStats("));
  const applyStart = tl.indexOf("export function applyStats(");
  const applyStatsFn = applyStart >= 0 ? tl.slice(applyStart, tl.indexOf("\n}\n", applyStart) + 3) : "";
  const clearRefresh = (text) => (text.match(/state\.stats = null;[ \t]*(?:\n[ \t]*)?renderUsagePie\(null\)/g) ?? []).length;
  const clearAll = (text) => (text.match(/state\.stats = null;/g) ?? []).length;
  add(
    "N2 四个扇区带稳定顺序 data-seg=0..3 且默认无 .lit（会话开始不显示 4/4）",
    segIndexes.length === 4 && segIndexes.every((n, i) => n === i) && !/usage-pie-seg[^"]*\blit\b/.test(svg),
    `data-seg=[${segIndexes.join(",")}]`,
  );
  add(
    "N2 未点亮扇区弱化（opacity<1）、.usage-pie-seg.lit 点亮到 1",
    segOpacity > 0 && segOpacity < 1 && litOpacity === 1,
    `unlit=${segOpacity} lit=${litOpacity}`,
  );
  add(
    "N2 点亮由纯函数 usagePieLitCount 驱动（model-format 定义 + model.js 转出 + timeline 切 lit 类）",
    /export function usagePieLitCount\(percent\)/.test(mf)
      && /export\s*\{[\s\S]*\busagePieLitCount\b[\s\S]*\}\s*from\s*"\.\/model-format\.js"/.test(mj)
      && renderFn.length > 0 && /usagePieLitCount\(\s*stats\?\.contextUsage\?\.percent\s*\)/.test(renderFn)
      && /classList\.toggle\(\s*"lit"\s*,\s*index < lit\s*\)/.test(renderFn),
  );
  add(
    "N2 applyStats 与清会话入口都刷新饼图（无 stats/切会话回 0 格）",
    applyStatsFn.length > 0 && /renderUsagePie\(stats\)/.test(applyStatsFn)
      && clearAll(ss) > 0 && clearRefresh(ss) === clearAll(ss)
      && clearAll(ac) > 0 && clearRefresh(ac) === clearAll(ac)
      && clearAll(sd) > 0 && clearRefresh(sd) === clearAll(sd),
    `sessions=${clearRefresh(ss)}/${clearAll(ss)} actions=${clearRefresh(ac)}/${clearAll(ac)} delete=${clearRefresh(sd)}/${clearAll(sd)}`,
  );
  return results;
}
for (const result of usagePieChecks(USAGE_PIE_BASE)) check(result.name, result.ok, result.detail);
if (process.argv.includes("--selftest")) {
  const controls = [
    {
      label: "用量改回 Unicode ◔",
      needle: "N2 用量按钮不再是 Unicode ◔",
      field: "html",
      mutate: (text) => text.replace(/<svg class="usage-pie"[\s\S]*?<\/svg>/, "◔"),
    },
    {
      label: "扇区少一个（3 扇区）",
      needle: "N2 饼图恰有四个等分扇区",
      field: "html",
      mutate: (text) => text.replace(/<path class="usage-pie-seg"[^>]*\/>/, ""),
    },
    {
      label: "去掉 aria-label（只留 title）",
      needle: "N2 用量按钮保留 type=button 与 i18n aria-label/title",
      field: "html",
      mutate: (text) => text.replace('data-i18n-attr="aria-label:topbar.usage;title:topbar.usage"', 'data-i18n-attr="title:topbar.usage"'),
    },
    {
      label: "去掉 .usage-pie 尺寸",
      needle: "N2 .usage-pie 固定 16×16",
      field: "css",
      mutate: (text) => text.replace(".usage-pie {\n  display: block;\n  width: 16px;\n  height: 16px;\n  flex: none;\n}", ".usage-pie {\n  display: block;\n}"),
    },
    {
      label: "扇区硬编码颜色（不跟随主题）",
      needle: "N2 .usage-pie 固定 16×16",
      field: "css",
      mutate: (text) => text.replace("  fill: currentColor;\n  stroke: none;", "  fill: #111111;\n  stroke: none;"),
    },
    {
      label: "去掉 act-usage 点击接线",
      needle: "N2 点击用量仍打开 #usage-stats",
      field: "timeline",
      mutate: (text) => text.replace('  $("act-usage").addEventListener("click", openUsageStats);\n', ""),
    },
    {
      label: "扇区去掉 data-seg 顺序",
      needle: "N2 四个扇区带稳定顺序",
      field: "html",
      mutate: (text) => text.replace(/ data-seg="\d+"/g, ""),
    },
    {
      label: "扇区默认全亮（旧常亮 4/4）",
      needle: "N2 四个扇区带稳定顺序",
      field: "html",
      mutate: (text) => text.replace(/class="usage-pie-seg"/g, 'class="usage-pie-seg lit"'),
    },
    {
      label: "未点亮扇区不弱化（旧 opacity:1）",
      needle: "N2 未点亮扇区弱化",
      field: "css",
      mutate: (text) => text.replace("  opacity: 0.28;\n}", "}"),
    },
    {
      label: "点亮脱离 usagePieLitCount（恒 4 格）",
      needle: "N2 点亮由纯函数 usagePieLitCount",
      field: "timeline",
      mutate: (text) => text.replace("const lit = usagePieLitCount(stats?.contextUsage?.percent);", "const lit = 4;"),
    },
    {
      label: "清会话不刷新饼图（残留上一会话点亮数）",
      needle: "N2 applyStats 与清会话入口",
      field: "sessions",
      mutate: (text) => text.replace(" renderUsagePie(null);", ""),
    },
  ];
  for (const control of controls) {
    const mutated = control.mutate(USAGE_PIE_BASE[control.field]);
    const applied = mutated !== USAGE_PIE_BASE[control.field];
    const results = usagePieChecks({ ...USAGE_PIE_BASE, [control.field]: mutated });
    const target = results.find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：N2 ${control.label}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}

// ---------- w1（dual-client-align-r2）：web 入口/设置/抽屉面（B-10/11/14/15/16/17/18/19/20/21/22/23） ----------
{
  // stage 2 晋升：正样本已迁到 fixtures/intents/ 顶层；坏样本仍留 pending/bad-samples.json 作阴控。
  const w1PendingDir = path.resolve(ROOT, "..", "docs/archive/cross-platform/fixtures/intents");
  const readPending = (file) => JSON.parse(fs.readFileSync(path.join(w1PendingDir, file), "utf8"));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const w1 = {
    actions: await import(pathToFileURL(path.join(WEB, "model-actions.js")).href),
    composerPanel: await import(pathToFileURL(path.join(WEB, "model-composer-panel.js")).href),
    live: await import(pathToFileURL(path.join(WEB, "model-live.js")).href),
    settings: await import(pathToFileURL(path.join(WEB, "model-settings.js")).href),
    plugins: await import(pathToFileURL(path.join(WEB, "model-plugins.js")).href),
    workspaces: await import(pathToFileURL(path.join(WEB, "workspaces.js")).href),
    search: await import(pathToFileURL(path.join(WEB, "model-search.js")).href),
    menu: await import(pathToFileURL(path.join(WEB, "model-menu.js")).href),
    statusView: await import(pathToFileURL(path.join(WEB, "model-status-view.js")).href),
    firstrun: await import(pathToFileURL(path.join(WEB, "model-firstrun.js")).href),
    update: await import(pathToFileURL(path.join(WEB, "model-update.js")).href),
  };
  // 新模型叶子必须 DOM-free（与 check-web-model-layer 同口径；新增文件待该脚本 MODEL_LAYER_FILES 纳入）
  for (const name of ["model-actions.js", "model-composer-panel.js", "model-live.js", "model-settings.js", "model-plugins.js", "model-search.js", "model-menu.js", "model-status-view.js", "model-firstrun.js"]) {
    const src = read(`web/${name}`);
    check(`w1 模型叶子 DOM-free：${name}`, !/\b(document|window|localStorage|navigator|HTMLElement)\./.test(src));
  }
  const webIntent = {
    "B-10": (input) => w1.actions.sessionActionIds(input.hasSession),
    "B-11": (input) => (Array.isArray(input?.ids) ? input.ids.map(w1.composerPanel.composerPanelLabelKey) : w1.composerPanel.composerPanelItems()),
    "B-14": (input) => w1.live.liveSlotView(input.count, input.cap),
    "B-15": (input) =>
      input?.op === "items"
        ? w1.settings.settingsItemRegistry()
        : input?.op === "titles"
          ? w1.settings.settingsSections(input.locale).map((s) => s.title)
          : w1.settings.settingsSections(input?.locale).map((s) => s.id),
    "B-16": (input) => w1.plugins.pluginsView(input),
    "B-17": (input) => w1.workspaces.mergeWorkspaces(input.server, input.local, input.activeCwd),
    "B-18": (input) => w1.search.drawerSearchState(input),
    "B-19": (input) => w1.menu.workspaceMenuActions(input),
    "B-20": (input) => w1.menu.rowMenuTrigger(input.pressedMs, input.thresholdMs),
    "B-21": (input) => w1.update.updateDecision(input),
    "B-22": (input) => w1.statusView.serverStatusView(input),
    "B-23": (input) => w1.firstrun.firstRunGuide(input.reach),
  };

  // 正样本：pending 夹具逐值相等（B-15 zh/en 标题等 w0 落键后转绿，先核键冻结）
  const pendingFiles = [
    "session-actions.json", "composer-panel.json", "live-slot.json", "plugins-view.json",
    "workspace-merge.json", "drawer-search.json", "workspace-menu.json", "row-menu-trigger.json",
    "update-decision.json", "server-status.json", "first-run-guide.json",
  ];
  let w1Pos = 0;
  for (const file of pendingFiles) {
    for (const c of readPending(file)) {
      if (Array.isArray(c.sides) && !c.sides.includes("web")) continue;
      const got = webIntent[c.intent](c.input);
      check(`w1 夹具 ${c.intent} ${c.id}（web 与 pending 逐值相等）`, same(got, c.expected), `got=${JSON.stringify(got)}`);
      w1Pos += 1;
    }
  }
  // B-15 设置分类：顺序/注册表严格；标题走 i18n 键（键未落时按 titleKey 回退，w0 落键后与夹具逐字相等）
  for (const c of readPending("settings-sections.json")) {
    if (c.id === "settings-sections-zh" || c.id === "settings-sections-en") continue;
    const got = webIntent["B-15"](c.input);
    check(`w1 夹具 B-15 ${c.id}（web 与 pending 逐值相等）`, same(got, c.expected), `got=${JSON.stringify(got)}`);
    w1Pos += 1;
  }
  check(
    "w1 B-15 settingsSections 标题键冻结（settings.category.*）",
    same(w1.settings.settingsSections("zh-CN").map((s) => s.titleKey), [
      "settings.category.connection", "settings.category.display", "settings.category.data", "settings.category.gateway", "settings.category.about",
    ]),
  );
  {
    const zh = readPending("settings-sections.json").find((c) => c.id === "settings-sections-zh");
    const en = readPending("settings-sections.json").find((c) => c.id === "settings-sections-en");
    const zhReady = w1.settings.settingsSections("zh-CN").every((s) => typeof ZH[s.titleKey] === "string");
    const enReady = w1.settings.settingsSections("en").every((s) => typeof EN_TABLE[s.titleKey] === "string");
    if (zhReady && enReady) {
      check("w1 夹具 B-15 settings-sections-zh（w0 键已落）", same(w1.settings.settingsSections("zh-CN").map((s) => s.title), zh.expected));
      check("w1 夹具 B-15 settings-sections-en（w0 键已落）", same(w1.settings.settingsSections("en").map((s) => s.title), en.expected));
      w1Pos += 2;
    } else {
      check(
        "w1 B-15 标题夹具待 w0 落键（键缺失时回退 titleKey，不假绿成夹具通过）",
        !zhReady || !enReady,
      );
    }
  }
  // 插件管理纯逻辑（model-plugins.js DOM-free）：来源判定/错误码映射/降级判定/主机行/搜索结果归一。
  {
    const mp = w1.plugins;
    check(
      "w1 插件管理：可删来源只认 npm:/git:github.com/https://github.com，本地路径/其他 git 主机不可删",
      mp.pluginRemovableSource("npm:pi-mailbox") === true &&
        mp.pluginRemovableSource("git:github.com/owner/repo") === true &&
        mp.pluginRemovableSource("git:https://example.com/x.git") === false &&
        mp.pluginRemovableSource("git:gitlab.com/owner/repo") === false &&
        mp.pluginRemovableSource("https://github.com/owner/repo") === true &&
        mp.pluginRemovableSource("./local-plugin") === false &&
        mp.pluginRemovableSource("/abs/plugin") === false &&
        mp.pluginRemovableSource("") === false,
    );
    const codes = {
      invalid_plugin_query: "pluginAdmin.errInvalidQuery",
      invalid_plugin_source: "pluginAdmin.errInvalidSource",
      plugin_not_installed: "pluginAdmin.errNotInstalled",
      plugin_operation_busy: "pluginAdmin.errBusy",
      plugin_search_failed: "pluginAdmin.searchFailed",
      plugin_install_failed: "pluginAdmin.installFailed",
      plugin_remove_failed: "pluginAdmin.removeFailed",
      operator_required: "pluginAdmin.needOperator",
    };
    check(
      "w1 插件管理：8 个服务端错误码映射文案键，未知码返回 null",
      Object.entries(codes).every(([code, key]) => mp.pluginAdminErrorKey(code) === key) &&
        typeof ZH[codes.invalid_plugin_query] === "string" &&
        typeof EN_TABLE[codes.operator_required] === "string" &&
        mp.pluginAdminErrorKey("some_unknown_code") === null,
    );
    check(
      "w1 插件管理：403/operator_required 判未授权；404/405 判旧服务端降级",
      mp.pluginAdminDenied({ status: 403 }) === true &&
        mp.pluginAdminDenied({ code: "operator_required" }) === true &&
        mp.pluginAdminDenied({ status: 500 }) === false &&
        mp.pluginAdminUnsupported({ status: 404 }) === true &&
        mp.pluginAdminUnsupported({ status: 405 }) === true &&
        mp.pluginAdminUnsupported({ status: 404, code: "no_route" }) === true &&
        mp.pluginAdminUnsupported({ status: 404, code: "plugin_not_installed" }) === false &&
        mp.pluginAdminUnsupported({ status: 500 }) === false,
    );
    const hostSample = {
      host: {
        settingsPackages: [{ source: "npm:pi-mailbox", scope: "user", exists: true }, { source: "./local-plugin", scope: "user", exists: true }],
        extensions: [{ path: "/agent/extensions/a.js" }],
        npmPackages: [
          { name: "pi-hub-client", version: "0.1.7", hasPiManifest: false },
          { name: "@scope/core", version: "2.0.0", hasPiManifest: true },
        ],
        localPackages: [{ path: "/agent/local-packages/local-pkg", name: "local-pkg" }],
      },
    };
    const rows = mp.pluginsHostRows(hostSample);
    check(
      "w1 插件管理：主机插件行保留 source，仅可删来源带 removable；npm 直接装包不算插件行",
      rows.length === 4 &&
        rows[0].name === "npm:pi-mailbox" &&
        rows[0].source === "npm:pi-mailbox" &&
        rows[0].removable === true &&
        rows[1].source === "./local-plugin" &&
        rows[1].removable === false &&
        rows.some((r) => r.name === "local-pkg" && r.removable === false) &&
        rows.some((r) => r.name === "/agent/extensions/a.js" && r.removable === false) &&
        rows.every((r) => r.name !== "pi-hub-client" && r.name !== "@scope/core"),
    );
    const groups = mp.pluginsHostGroups(hostSample);
    const hostCounts = mp.pluginsHostCounts(hostSample);
    check(
      "w1 插件管理：主机分组区分 pi install 插件 / 本地扩展 / npm 直接装包（只读、不计入插件数）",
      groups.plugins.length === 3 &&
        groups.extensions.length === 1 &&
        groups.npmPackages.length === 2 &&
        groups.npmPackages.every((r) => r.removable === false) &&
        groups.npmPackages[0].hasPiManifest === false &&
        groups.npmPackages[1].hasPiManifest === true &&
        hostCounts.plugins === 3 &&
        hostCounts.extensions === 1 &&
        hostCounts.npmPackages === 2 &&
        mp.pluginsNpmRows(hostSample).map((r) => r.name).join(",") === "pi-hub-client,@scope/core" &&
        mp.pluginsInfoFromApi({ host: hostSample.host, hub: { loaded: [] }, clientIntegrationPoints: [] }, null).host.total === 6,
    );
    // 阴控：即使原始 host 行被伪造带 removable/source，npm 直接装包也不得进入插件分组或可删按钮。
    const badNpmHost = {
      host: {
        ...hostSample.host,
        settingsPackages: [],
        localPackages: [],
        npmPackages: [{ name: "pi-hub-client", version: "0.1.7", hasPiManifest: false, source: "npm:pi-hub-client", removable: true }],
      },
    };
    check(
      "w1 插件管理 阴控：伪造可删的 npm 直接装包仍不算插件/不可删",
      mp.pluginsHostRows(badNpmHost).length === 1 &&
        mp.pluginsHostRows(badNpmHost)[0].removable === false &&
        mp.pluginsHostGroups(badNpmHost).npmPackages.every((r) => r.removable === false && r.source === undefined),
    );
    const search = mp.pluginSearchResults({
      query: "mailbox",
      results: [
        { source: "npm:pi-mailbox", name: "pi-mailbox", kind: "pi", version: "1.0.0", description: "mail" },
        { name: "missing-source" },
      ],
    });
    check(
      "w1 插件管理：搜索结果归一化（name/kind/version/description/source）并丢弃缺 source 项",
      search.length === 1 &&
        search[0].source === "npm:pi-mailbox" &&
        search[0].name === "pi-mailbox" &&
        search[0].kind === "pi" &&
        search[0].version === "1.0.0" &&
        search[0].description === "mail",
    );
  }
  // 阴控：pending/bad-samples.json 的 B-10..B-23 output 坏样本必须让好实现判红（好实现输出 ≠ wrongExpected）
  const w1Bad = readPending("pending/bad-samples.json").filter((b) => b.kind === "output" && webIntent[b.intent]);
  for (const bad of w1Bad) {
    const got = webIntent[bad.intent](bad.input);
    check(`w1 阴控 ${bad.id}（好实现输出 ≠ wrongExpected，坏样本必红）`, !same(got, bad.wrongExpected), `got=${JSON.stringify(got)}`);
  }
  check("w1 阴控覆盖 w1 12 条意图各 1 条 output 坏样本（B-12/B-13 归 w2）", w1Bad.length === 12, `count=${w1Bad.length}`);

  // wiring 静态锚点（B-10/14/15/16/17/18/19/20/21/22/23）
  const w1Src = {
    panels: read("web/panels.js"),
    pluginAdmin: read("web/plugin-admin.js"),
    anchoredPopup: read("web/anchored-popup.js"),
    net: read("web/net.js"),
    actions: read("web/actions.js"),
    sessions: read("web/sessions.js"),
    drawer: read("web/drawer.js"),
    html,
  };
  const w1Wiring = (src) => ({
    b10: /\$?\("session-actions"\)\.hidden = sessionActionIds\(/.test(src.sessions) && /sessionActionIds\(false\)\.length === 0/.test(src.actions),
    b14: /const slotView = liveSlotView\(count, cap\)/.test(src.panels) && /slot\.classList\.toggle\("full", slotView\.full\)/.test(src.panels),
    b15: /renderSettingsExtras\(\)/.test(src.panels) && /settingsChoiceRows\(\)/.test(src.panels) && /id="settings-extra"/.test(src.html),
    b16:
      /id="settings-plugins"/.test(src.html) &&
      /import \{ renderSettingsPlugins \} from "\.\/plugin-admin\.js"/.test(src.panels) &&
      /pluginsInfoFromApi\(/.test(src.pluginAdmin) &&
      /api\(endpointPath\("plugins"\)\)/.test(src.pluginAdmin) &&
      /api\(endpointPath\("extensions"\)\)/.test(src.pluginAdmin) &&
      /endpointPath\("plugins-search"\)/.test(src.pluginAdmin) &&
      /endpointPath\("plugins-install"\)/.test(src.pluginAdmin) &&
      /endpointPath\("plugins-remove"\)/.test(src.pluginAdmin) &&
      /await confirmDialog\(\{[\s\S]{0,160}t\("pluginAdmin\.installConfirm"/.test(src.pluginAdmin) &&
      /await confirmDialog\(\{[\s\S]{0,160}t\("pluginAdmin\.removeConfirm"/.test(src.pluginAdmin) &&
      !src.pluginAdmin.includes("window.confirm(") &&
      !/\/v1\//.test(src.pluginAdmin),
    b17: /mergeWorkspaceList\(/.test(src.sessions) && /SETTINGS_STORE_KEYS\.localWorkspaces/.test(src.actions) && /mergeWorkspaceList\(/.test(src.actions),
    b18: /drawerSearchState\(/.test(src.sessions) && /import \{ drawerSearchState \} from "\.\/model-search\.js"/.test(src.sessions),
    b20: /bindLongPress\(\$\("session-list"\), "\.session-item, \.group-title"/.test(src.drawer) && /rowMenuTrigger\(Math\.max\(elapsed, thresholdMs\), thresholdMs\)/.test(src.anchoredPopup) && /ROW_MENU_LONG_PRESS_MS/.test(src.anchoredPopup),
    b21: /updateDecision\(input\)\.due/.test(src.panels) && /normalizeUpdateInterval\(store\(SETTINGS_STORE_KEYS\.updateInterval\)\)/.test(src.panels),
    b22: /id="conn-detail"/.test(src.html) && /serverStatusView\(/.test(src.net) && /renderConnDetail\(panel, connStatusView\(\)/.test(src.panels) && /\$\("conn-dot"\)\.addEventListener\("click", toggleConnDetail\)/.test(src.panels),
    b23: /firstRunGuide\(reach\)/.test(src.panels) && /firstRunGuideView\(reach\)/.test(src.panels) && /import \{ firstRunGuide, firstRunGuideView \} from "\.\/model-firstrun\.js"/.test(src.panels),
  });
  const w1Good = w1Wiring(w1Src);
  for (const [key, ok] of Object.entries(w1Good)) {
    check(`w1 接线 ${key}（落点窗口可回填）`, ok === true);
  }
  if (process.argv.includes("--selftest")) {
    const controls = [
      { key: "b14", field: "panels", from: "const slotView = liveSlotView(count, cap);", to: "const slotView = { text: `${count}/${cap}`, full: cap > 0 && count >= cap };", label: "B-14 删 liveSlotView 纯函数调用" },
      { key: "b15", field: "panels", from: "for (const row of settingsChoiceRows()) {", to: "for (const row of []) {", label: "B-15 删 settingsChoiceRows 使用" },
      { key: "b16", field: "pluginAdmin", from: 'await api(endpointPath("plugins-install")', to: 'await api("/v1/plugins/install"', label: "B-16 插件安装端点改回裸路径" },
      { key: "b16", field: "pluginAdmin", from: 'await confirmDialog({\n    message: t("pluginAdmin.installConfirm"', to: 'await Promise.resolve(true); //', label: "B-16 删安装二次确认" },
      { key: "b20", field: "drawer", from: 'bindLongPress($("session-list"), ".session-item, .group-title"', to: 'void ((...args) => args)', label: "B-20 删 bindLongPress 接线" },
      { key: "b21", field: "panels", from: "if (!updateDecision(input).due) return;", to: "if (!input.now) return;", label: "B-21 删 updateDecision 调用" },
      { key: "b22", field: "net", from: "return serverStatusView({", to: "return { status: \"green\", token: \"plain\", baseUrl: \"\", error: \"\" }) || ({", label: "B-22 删 serverStatusView 掩码调用" },
    ];
    for (const c of controls) {
      const mutated = { ...w1Src, [c.field]: w1Src[c.field].replace(c.from, c.to) };
      const applied = mutated[c.field] !== w1Src[c.field];
      const red = w1Wiring(mutated)[c.key] === false;
      const ok = applied && red;
      if (!ok) failures++;
      console.log(`${ok ? "PASS" : "FAIL"} SELFTEST w1 旧形状必红：${c.label}${applied ? "" : "（替换未命中）"}${red ? "" : "（断言仍绿）"}`);
    }
  }
  console.log(`[w1] INFO pending 夹具正样本通过 ${w1Pos} 条（B-15 zh/en 标题待 w0 落键），wiring 锚点 ${Object.keys(w1Good).length} 组`);
}

// ---------- N4（user-todo-20261220-r2）：新建分组弹层直选多目录为分组工作区 ----------
// 纯函数与行为面由 test/web-workspace-groups.mjs / test/web-render.mjs（场景 N4）覆盖；
// 这里钉静态接线（容器、单一 click 委托、先校验后建组、写 localWorkspaces 清 hidden、切新组 tab、冻结 i18n 键），
// 并配 --selftest 坏样本（同一套断言换坏源码必红；替换未命中计 FAIL，不假绿）。
const N4_UI_SRC = {
  html,
  css,
  dialogs: read("web/dialogs.js"),
  groupDialog: read("web/group-dialog.js") + "\n" + read("web/group-add-dialog.js"),
  // client-audit R1：列目录/过滤/路径拆分落在共用叶子 dir-browser.js，静态断言按承载文件拼接读。
  groupDirPicker: read("web/group-dir-picker.js") + "\n" + read("web/cwd-picker.js") + "\n" + read("web/dir-browser.js"),
  groupDirPickerOwn: read("web/group-dir-picker.js"),
  zh: read("web/i18n.zh-CN.js"),
  en: read("web/i18n.en.js"),
};
function n4UiChecks(src) {
  const results = [];
  const add = (name, ok) => results.push({ name, ok: Boolean(ok) });
  const gd = src.groupDialog;
  const dp = src.groupDirPicker;
  const n4Modal = regionOf(src.html, '<section id="group-manage-modal"', "</section>");
  const clickListeners = ((src.groupDirPickerOwn ?? dp).match(/addEventListener\(\s*["']click["']/g) || []).length;
  const validateCallAt = gd.indexOf("await validateWorkspaceDirs(picked)");
  const createCallAt = gd.indexOf("createWorkspaceGroupWithPaths(state.workspaceGroups, name, paths)");
  add(
    "N4 UI 容器：分组弹层内有空容器 #group-dir-picker 与错误行 #group-manage-error（role=alert）",
    src.html.includes('id="group-manage-error" class="error" role="alert"') &&
      n4Modal.includes('id="group-dir-picker"') &&
      /<div id="group-dir-picker"[^>]*><\/div>/.test(src.html),
  );
  add(
    "N4 UI 单一 click 委托：group-dir-picker.js 恰 1 个 click 监听 + dialogs.js 接线 bindGroupDirPicker 与 submitNewGroup",
    clickListeners === 1 &&
      dp.includes('document.addEventListener("click", onPickerClick)') &&
      src.dialogs.includes("bindGroupDirPicker();") &&
      src.dialogs.includes("from \"./group-dir-picker.js\"") &&
      src.dialogs.includes('$("group-manage-new").addEventListener("submit", groupDialogHandlers.submitNewGroup)'),
  );
  add(
    "N4 UI 多选：共享弹层原生 input[type=checkbox] 打钩即选 + 已选计数 + 不再单独列重复路径清单",
    dp.includes('input.type = "checkbox"') &&
      dp.includes("input.checked = checked;") &&
      !dp.includes('setAttribute("role", "checkbox")') &&
      dp.includes("openCwdPickerFor") &&
      dp.includes("multi: true,") &&
      dp.includes("onPickMany") &&
      dp.includes('t("drawer.groupPickPicked", { n: selected.length })') &&
      !dp.includes('row.className = "group-dir-picked-row"') &&
      !dp.includes("group-dir-picked-path"),
  );
  add(
    "N4 UI 目录浏览：endpointPath(\"workspace\") + &list=1 + 只认 isDir + 隐藏点开头 + 按名排序",
    dp.includes('endpointPath("workspace")') &&
      dp.includes("&list=1") &&
      dp.includes("entry?.isDir") &&
      dp.includes('startsWith(".")') &&
      dp.includes("localeCompare"),
  );
  add(
    "N4 UI 提交先校验后保存：wait validateGroupDirs 在 createWorkspaceGroupWithPaths 之前（exists && isDir；失败提示 groupBadDir）",
    validateCallAt > 0 && createCallAt > validateCallAt &&
      gd.includes("!payload?.exists || !payload?.isDir") &&
      gd.includes('t("drawer.groupBadDir", { path })') &&
      gd.includes("setGroupManageError("),
  );
  add(
    "N4 UI 提交写 localWorkspaces + 清 hidden + 唯一入口 saveWorkspaceGroups + 切新组 tab",
    gd.includes("if (paths.length) registerLocalWorkspacePaths(paths);") &&
      gd.includes("addLocalWorkspacePaths(") &&
      gd.includes("SETTINGS_STORE_KEYS.localWorkspaces") &&
      gd.includes("removeHiddenWorkspacePaths(") &&
      gd.includes("SETTINGS_STORE_KEYS.hiddenWorkspaces") &&
      gd.includes("mergeWorkspaceList(state.workspaces, local, hidden)") &&
      gd.includes("saveWorkspaceGroups(nextGroups);") &&
      gd.includes("state.activeWorkspaceGroupTab = nextActiveGroupTabAfterCreate(state.workspaceGroups);"),
  );
  add(
    "N4 UI 空名不建组 + 新建弹层显示多选区（open/closeGroupDirPicker）",
    gd.includes("if (!name.trim()) return;") &&
      gd.includes("  openGroupDirPicker();") &&
      gd.includes("closeGroupDirPicker()"),
  );
  const frozenZh = {
    "drawer.groupPickTitle": "选择分组工作区目录",
    "drawer.groupPickDirs": "选择目录（可多选）",
    "drawer.groupPickConfirm": "添加所选目录（{n}）",
    "drawer.groupAddCurrentDir": "添加当前目录",
    "drawer.groupPickPicked": "已选 {n} 个目录",
    "drawer.groupPickRemove": "移除 {path}",
    "drawer.groupPickEmpty": "这个目录下没有子目录",
    "drawer.groupPickLoadFailed": "目录读取失败：{message}",
    "drawer.groupBadDir": "不是有效目录：{path}",
    "drawer.groupPickMultiHint": "勾选要加入分组的目录，可切换目录继续选",
  };
  add(
    "N4 UI 冻结 10 键：zh-CN 值逐字相等 + en 同键非空且占位符集合一致",
    Object.entries(frozenZh).every(([k, v]) => src.zh.includes(`${JSON.stringify(k)}: ${JSON.stringify(v)}`)) &&
      Object.keys(frozenZh).every((k) => new RegExp(`${JSON.stringify(k).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: "`).test(src.en)) &&
      Object.entries(frozenZh).every(([k, v]) => {
        const m = src.en.match(new RegExp(`${JSON.stringify(k).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: "([^"]*)"`));
        if (!m) return false;
        const ph = (t) => (t.match(/\{\w+\}/g) || []).sort().join(",");
        return ph(m[1]) === ph(v);
      }),
  );
  return results;
}
{
  for (const result of n4UiChecks(N4_UI_SRC)) check(result.name, result.ok);
}
if (process.argv.includes("--selftest")) {
  const controls = [
    { field: "html", needle: "N4 UI 容器", mut: (t) => t.replace(' id="group-manage-error" class="error" role="alert"', ' id="group-manage-error" class="error"'), label: "去掉错误行 role=alert" },
    { field: "dialogs", needle: "N4 UI 单一 click 委托", mut: (t) => t.replace("  bindGroupDirPicker();\n", ""), label: "删 dialogs.js 的 bindGroupDirPicker() 接线" },
    { field: "groupDirPicker", needle: "N4 UI 多选", mut: (t) => t.replace("multi: true,", "multi: false,"), label: "多选改回单选" },
    { field: "groupDirPicker", needle: "N4 UI 目录浏览", mut: (t) => t.replaceAll("&list=1", ""), label: "删目录浏览 list=1" },
    {
      field: "groupDialog",
      needle: "N4 UI 提交先校验后保存",
      mut: (t) => t.replace("async function submitNewGroupWithDirs(name, existing, picked, input) {\n  let validated = [];", "async function submitNewGroupWithDirs(name, existing, picked, input) {\n  let validated = [];\n  applyCreatedGroup(createWorkspaceGroupWithPaths(state.workspaceGroups, name, paths), [], null);"),
      label: "先建组后校验（顺序倒置）",
    },
    { field: "groupDialog", needle: "N4 UI 提交写 localWorkspaces", mut: (t) => t.replace("  if (paths.length) registerLocalWorkspacePaths(paths);\n", ""), label: "删登记本地工作区" },
    { field: "groupDialog", needle: "N4 UI 提交写 localWorkspaces", mut: (t) => t.replace("  state.activeWorkspaceGroupTab = nextActiveGroupTabAfterCreate(state.workspaceGroups);\n", ""), label: "删切新组 tab（D-N4-1）" },
    { field: "groupDialog", needle: "N4 UI 空名不建组", mut: (t) => t.replace("if (!name.trim()) return;", "if (!name) return;"), label: "空名守卫只判 null 不 trim" },
    { field: "zh", needle: "N4 UI 冻结 10 键", mut: (t) => t.replace('"drawer.groupBadDir": "不是有效目录：{path}"', '"drawer.groupBadDir": "坏路径：{path}"'), label: "zh 冻键值被改字" },
  ];
  for (const control of controls) {
    const mutated = { ...N4_UI_SRC, [control.field]: control.mut(N4_UI_SRC[control.field]) };
    const applied = mutated[control.field] !== N4_UI_SRC[control.field];
    const target = n4UiChecks(mutated).find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST N4 坏样本必红：${control.label}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}

// ---------- N5（user-todo-20261220-r2）：每轮末尾 5 键文字→icon / 用户气泡 icon 同表 ----------
const N5_UI_SRC = {
  messages: read("web/messages.js") + "\n" + read("web/turn-actions.js"),
  icons: read("web/message-icons.js"),
  css,
  zh: read("web/i18n.zh-CN.js"),
  en: read("web/i18n.en.js"),
};
function n5UiChecks(src) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });
  const pairsFrom = (text, marker, re) => {
    const from = text.indexOf(marker);
    const to = from >= 0 ? text.indexOf("];", from) : -1;
    const body = from >= 0 && to > from ? text.slice(from, to) : "";
    return [...body.matchAll(re)].map((m) => [m[1], m[2]]);
  };
  const frozen = [["copy", "content-copy"], ["speak", "volume-up"], ["usage", "query-stats"], ["fork", "call-split"], ["rewind", "edit"]];
  const tablePairs = pairsFrom(src.icons, "export const TURN_ACTION_ICONS = [", /\{ act: "([a-z]+)", icon: "([a-z-]+)" \}/g);
  const defPairs = pairsFrom(src.messages, "function turnActionDefs() {", /\{ act: "([a-z]+)", icon: "([a-z-]+)"/g);
  add(
    "N5 共享表：TURN_ACTION_ICONS = 5 键同序 copy/speak/usage/fork/rewind 与 icon key",
    tablePairs.length === 5 && JSON.stringify(tablePairs) === JSON.stringify(frozen),
    JSON.stringify(tablePairs),
  );
  add(
    "N5 共享表：turnActionDefs 与 TURN_ACTION_ICONS 同序同 icon key",
    defPairs.length === 5 && JSON.stringify(defPairs) === JSON.stringify(tablePairs),
    JSON.stringify(defPairs),
  );
  add(
    "N5 用户气泡 icon 表：USER_TOOL_ICONS copy=content-copy / rewind=edit + ICON_SVGS 6 个（含 stop）",
    /export const USER_TOOL_ICONS = \{ copy: "content-copy", rewind: "edit" \}/.test(src.icons) &&
      ["content-copy", "volume-up", "stop", "query-stats", "call-split", "edit"].every((name) =>
        src.icons.includes(`"${name}":\n    '<svg`) || src.icons.includes(`  ${name}:\n    '<svg`)) &&
      (src.icons.match(/aria-hidden="true" focusable="false"/g) ?? []).length >= 6,
  );
  add(
    "N5 纯模块约束：message-icons.js 零 DOM / 零 CJK；iconSvg 只回固定常量（未知回空串）",
    !/\b(document|window|localStorage|navigator|HTMLElement)\./.test(src.icons) &&
      !/[\u4e00-\u9fff]/.test(src.icons) &&
      /export function iconSvg\(name\) \{/.test(src.icons) &&
      src.icons.includes("Object.prototype.hasOwnProperty.call(ICON_SVGS, name)") &&
      src.icons.includes(': ""'),
  );
  const renderFrom = src.messages.indexOf("if (!refs.actions) {");
  const renderTo = renderFrom >= 0 ? src.messages.indexOf("refs.actions = row;", renderFrom) : -1;
  const renderBody = renderFrom >= 0 && renderTo > renderFrom ? src.messages.slice(renderFrom, renderTo) : "";
  add(
    "N5 每轮按钮 icon 化：innerHTML=iconSvg(def.icon) + aria-label/title/data-act 保留、无可见文字",
    renderBody.includes("btn.innerHTML = iconSvg(def.icon);") &&
      renderBody.includes('btn.setAttribute("aria-label", def.label);') &&
      renderBody.includes("btn.title = def.title;") &&
      renderBody.includes("btn.dataset.act = def.act;") &&
      !/\.textContent\b/.test(renderBody),
  );
  add(
    "N5 朗读态：切 stop/volume-up SVG + aria-label turnStop/turnSpeak + aria-pressed + active（不写 textContent）",
    src.messages.includes('speak.innerHTML = iconSvg(speakOn ? "stop" : "volume-up");') &&
      src.messages.includes('speak.setAttribute("aria-label", speakOn ? t("messages.turnStop") : t("messages.turnSpeak"));') &&
      src.messages.includes('speak.setAttribute("aria-pressed", speakOn ? "true" : "false");') &&
      src.messages.includes('speak.classList.toggle("active", speakOn);') &&
      !/speak\.textContent/.test(src.messages),
  );
  add(
    "N5 回滚/撤回本轮：只改 aria-label（turnActionRewindLabel）不写 textContent，title 原位",
    src.messages.includes('rewind.setAttribute("aria-label", turnActionRewindLabel({ isLast: isLastTurn, hasText }));') &&
      src.messages.includes("rewind.title = isLastTurn && !hasText") &&
      !/rewind\.textContent/.test(src.messages),
  );
  add(
    "N5 显隐规则不变（空正文隐藏 copy/speak；无 usage 隐藏 usage；无 user 隐藏 fork/rewind）",
    src.messages.includes("if (btn) btn.hidden = !hasText;") &&
      src.messages.includes("if (usage) usage.hidden = !item.usage;") &&
      src.messages.includes("if (fork) fork.hidden = !tail.user;") &&
      src.messages.includes("rewind.hidden = !tail.user;"),
  );
  const userToolsFrom = src.messages.indexOf("function createUserTools(");
  const userToolsTo = userToolsFrom >= 0 ? src.messages.indexOf("return row;", userToolsFrom) : -1;
  const userToolsBody = userToolsFrom >= 0 && userToolsTo > userToolsFrom ? src.messages.slice(userToolsFrom, userToolsTo) : "";
  add(
    "N5 用户气泡按钮：iconSvg 渲染 + aria-label/title + readOnly 仍只 copy",
    userToolsBody.includes("btn.innerHTML = iconSvg(def.icon);") &&
      userToolsBody.includes('btn.setAttribute("aria-label", def.label);') &&
      userToolsBody.includes("btn.title = def.label;") &&
      !/\.textContent\b/.test(userToolsBody) &&
      src.messages.includes('const defs = [{ act: "copy", icon: USER_TOOL_ICONS.copy, label: t("messages.copyPrompt") }];') &&
      src.messages.includes('if (!readOnly) defs.push({ act: "rewind", icon: USER_TOOL_ICONS.rewind, label: t("messages.edit") });'),
  );
  add(
    "N5 CSS：icon 按钮 inline-flex 居中 + SVG 17px；触控下限仍 ≥40px；speak active 色保留",
    /\.turn-actions button\s*\{[^}]*display:\s*inline-flex[^}]*align-items:\s*center[^}]*justify-content:\s*center/s.test(src.css) &&
      /\.msg-tools button\s*\{[^}]*display:\s*inline-flex[^}]*align-items:\s*center[^}]*justify-content:\s*center/s.test(src.css) &&
      /\.turn-actions button\s*\{[^}]*min-width:\s*40px[^}]*min-height:\s*40px/s.test(src.css) &&
      /\.msg-tools button\s*\{[^}]*min-width:\s*40px[^}]*min-height:\s*40px/s.test(src.css) &&
      /\.turn-actions button svg,\s*\n\.msg-tools button svg\s*\{[^}]*width:\s*17px[^}]*height:\s*17px/s.test(src.css) &&
      /\.turn-actions button\.active\s*\{[^}]*color:\s*var\(--accent\)/s.test(src.css),
  );
  const keys = ["messages.turnCopy", "messages.turnCopyTitle", "messages.turnSpeak", "messages.turnSpeakTitle", "messages.turnStop", "messages.turnUsage", "messages.turnUsageTitle", "messages.turnFork", "messages.turnForkTitle", "messages.turnRewind", "messages.turnRewindTitle", "messages.turnActionsAria", "messages.rewindWithdrawTitle", "messages.rewindTurnTitle", "messages.copyPrompt", "messages.edit"];
  add(
    "N5 i18n：复用既有 16 键 zh/en 均存在（未新增键）",
    keys.every((key) => src.zh.includes(`${JSON.stringify(key)}: "`) && src.en.includes(`${JSON.stringify(key)}: "`)),
  );
  return results;
}
for (const result of n5UiChecks(N5_UI_SRC)) check(result.name, result.ok, result.detail);
if (process.argv.includes("--selftest")) {
  const controls = [
    { field: "messages", label: "改回 btn.textContent = def.label（可见文字）", needle: "N5 每轮按钮 icon 化", mut: (t) => t.replace('        btn.innerHTML = iconSvg(def.icon);\n        btn.title = def.title;', '        btn.textContent = def.label;\n        btn.title = def.title;') },
    { field: "messages", label: "去掉 aria-label", needle: "N5 每轮按钮 icon 化", mut: (t) => t.replace('        btn.setAttribute("aria-label", def.label);\n', "") },
    { field: "icons", label: "TURN_ACTION_ICONS 少一项", needle: "N5 共享表：TURN_ACTION_ICONS", mut: (t) => t.replace('  { act: "fork", icon: "call-split" },\n', "") },
    { field: "icons", label: "TURN_ACTION_ICONS 顺序错", needle: "N5 共享表：TURN_ACTION_ICONS", mut: (t) => t.replace('  { act: "copy", icon: "content-copy" },\n  { act: "speak", icon: "volume-up" },', '  { act: "speak", icon: "volume-up" },\n  { act: "copy", icon: "content-copy" },') },
    { field: "messages", label: "朗读态不切 Stop", needle: "N5 朗读态", mut: (t) => t.replace('speak.innerHTML = iconSvg(speakOn ? "stop" : "volume-up");', 'speak.innerHTML = iconSvg("volume-up");') },
    { field: "messages", label: "撤回本轮 aria 不更新", needle: "N5 回滚/撤回本轮", mut: (t) => t.replace('rewind.setAttribute("aria-label", turnActionRewindLabel({ isLast: isLastTurn, hasText }));', 'rewind.setAttribute("aria-label", t("messages.turnRewind"));') },
    { field: "messages", label: "readOnly 露出编辑", needle: "N5 用户气泡按钮", mut: (t) => t.replace('  if (!readOnly) defs.push(', '  defs.push(') },
    { field: "messages", label: "用户气泡按钮写可见文字", needle: "N5 用户气泡按钮", mut: (t) => t.replace('    btn.innerHTML = iconSvg(def.icon);\n    btn.title = def.label;', '    btn.textContent = def.label;\n    btn.title = def.label;') },
    { field: "icons", label: "SVG 缺 aria-hidden/focusable", needle: "N5 用户气泡 icon 表", mut: (t) => t.replace('aria-hidden="true" focusable="false"', "") },
    { field: "css", label: "icon 尺寸改小（9px）", needle: "N5 CSS", mut: (t) => t.replace(".turn-actions button svg,\n.msg-tools button svg {\n  width: 17px;\n  height: 17px;", ".turn-actions button svg,\n.msg-tools button svg {\n  width: 9px;\n  height: 9px;") },
  ];
  for (const control of controls) {
    const mutated = { ...N5_UI_SRC, [control.field]: control.mut(N5_UI_SRC[control.field]) };
    const applied = mutated[control.field] !== N5_UI_SRC[control.field];
    const target = n5UiChecks(mutated).find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST N5 坏样本必红：${control.label}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}

// ---------- N6（rewind-any-point-r1）：回退到任意点位选择器 + 直达静态接线 ----------
// 纯函数矩阵/行为面由 test/web-rewind.mjs 与 test/web-render.mjs（RW1–RW5）覆盖；
// 这里钉静态接线与 i18n 冻结键，并配 --selftest 坏样本（改走 fork / 漏 warning 必红）。
const N6_REWIND_KEYS = [
  "rewind.pickerTitle", "rewind.pickerOpen", "rewind.pickerAria", "rewind.pickerSubtitle",
  "rewind.pickerLoading", "rewind.pickerEmpty", "rewind.pickerInactive", "rewind.pickerError",
  "rewind.pickerIncludeBranches", "rewind.pickerIncludeAll", "rewind.pickerCurrentLeaf", "rewind.pickerGroupTurn",
  "rewind.pickerKindUser", "rewind.pickerKindSystem", "rewind.pickerKindAssistant",
  "rewind.pickerKindInterrupted", "rewind.pickerKindToolResult", "rewind.pickerKindToolCall",
  "rewind.pickerKindCustomMessage", "rewind.pickerKindCustom", "rewind.pickerKindBashExecution",
  "rewind.pickerKindCompaction", "rewind.pickerKindBranchSummary", "rewind.pickerKindSystemEntry",
  "rewind.pickerKindLabel", "rewind.pickerKindModelChange", "rewind.pickerKindThinkingLevelChange",
  "rewind.pickerKindContextEdit", "rewind.pickerKindSessionInfo",
  "rewind.pickerLandingBefore", "rewind.pickerLandingAt",
  "rewind.pickerWarnDangling", "rewind.pickerWarnUnsafe", "rewind.confirmTitle",
  "rewind.confirmBody", "rewind.confirmWarnBody", "rewind.confirmOk", "rewind.confirmCancel",
  "rewind.confirmBusy", "rewind.confirmReadOnly", "rewind.confirmNoEntry", "rewind.done",
  "rewind.failed", "rewind.menuHere", "rewind.menuOpenPicker", "rewind.menuEditBefore",
];
const N6_UI_SRC = {
  html,
  css,
  dialogs: read("web/dialogs.js"),
  msgMenu: read("web/msg-menu.js"),
  modelView: read("web/model-view.js"),
  actions: read("web/actions.js"),
  picker: read("web/rewind-picker.js"),
  points: read("web/rewind-points.js"),
  zh: read("web/i18n.zh-CN.js"),
  en: read("web/i18n.en.js"),
  zhFrag: read("web/i18n/rewind.zh-CN.js"),
  enFrag: read("web/i18n/rewind.en.js"),
  sessions: read("web/sessions.js"),
  state: read("web/state.js"),
};
/** 去注释后的源码（判「无硬编码中文」只看字符串/代码，中文注释不算）。 */
const n6StripComments = (text) =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").map((line) => line.replace(/\/\/.*$/, "")).join("\n");
const n6KeySet = (text) => [...text.matchAll(/"(rewind\.[A-Za-z]+)":/g)].map((m) => m[1]);
const n6Placeholders = (text) => new Set([...text.matchAll(/\{([A-Za-z]+)\}/g)].map((m) => m[1]));
function n6UiChecks(src) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const modal = regionOf(src.html, '<section id="rewind-picker"', "</section>");
  add(
    "N6 UI 容器：index.html #rewind-picker role=dialog aria-modal=true aria-labelledby hidden + 列表/确认区/旧分支开关",
    /<section id="rewind-picker"[^>]*role="dialog"[^>]*aria-modal="true"[^>]*aria-labelledby="rewind-picker-title"[^>]*hidden/.test(src.html) &&
      modal.includes('id="rewind-picker-list"') &&
      modal.includes('id="rewind-picker-confirm"') &&
      modal.includes('id="rewind-picker-branches"') &&
      modal.includes('id="rewind-picker-error"') &&
      modal.includes('id="rewind-picker-empty"') &&
      modal.includes('data-i18n="rewind.pickerTitle"'),
    modal.slice(0, 200),
  );
  {
    const menuHtml = regionOf(src.html, '<div id="menu"', "</div>");
    const menuButtons = (menuHtml.match(/<button /g) ?? []).length;
    add(
      "N6 UI 入口：⋯ 菜单新增 btn-open-rewind-picker（#menu 10 个按钮 = 既有 9 + 会话索引复制入口）+ dialogs.js 接线 openRewindPicker",
      menuHtml.includes('id="btn-open-rewind-picker"') && menuButtons === 10 &&
        /\$\("btn-open-rewind-picker"\)\.addEventListener\("click",[\s\S]*?openRewindPicker\(/.test(src.dialogs),
      `#menu buttons=${menuButtons}`,
    );
  }
  add(
    "N6 纯模块 rewind-points.js：导出 rewindPoints/rewindConfirmPlan/rewindCommandText/messagesToEntries/isInjectedSystemText + 常量",
    ["rewindPoints", "rewindConfirmPlan", "rewindCommandText", "messagesToEntries", "isInjectedSystemText"].every((name) =>
      new RegExp(`export function ${name}\\(`).test(src.points)) &&
      /export const REWIND_LANDING = Object\.freeze\(\{ BEFORE: "before", AT: "at" \}\)/.test(src.points) &&
      /export const REWIND_WARNING_DANGLING = "dangling_tool_call"/.test(src.points) &&
      src.points.includes("danglingToolCallOnPath(list, entry.id)") &&
      /classified\.landing === REWIND_LANDING\.AT && danglingToolCallOnPath\(list, entry\.id\)/.test(src.points),
  );
  add(
    "N6 纯模块约束：rewind-points.js 不碰 DOM/网络/服务端（无 document/window/fetch/server import，无硬编码中文）",
    !/\b(document|window|localStorage|navigator|fetch)\b/.test(n6StripComments(src.points)) &&
      !/from ["']\.\.\//.test(src.points) &&
      !/[\u4e00-\u9fff]/.test(n6StripComments(src.points)) &&
      !/[\u4e00-\u9fff]/.test(n6StripComments(src.picker)),
  );
  {
    const picker = src.picker;
    const cmdAt = src.actions.indexOf("export async function rewindSessionAt");
    const cmdEnd = src.actions.indexOf("/** 生成导出文件并取回", cmdAt);
    const cmdBody = cmdAt >= 0 && cmdEnd > cmdAt ? src.actions.slice(cmdAt, cmdEnd) : "";
    add(
      "N6 picker 走 /tree：rewind-picker.js 调 rewindSessionAt（不 /fork）；actions rewindSessionAt 发 `/tree <entryId>` + 刷新历史",
      /import \{[^}]*rewindSessionAt[^}]*\} from "\.\/actions\.js"/.test(picker) &&
        picker.includes("await rewindSessionAt({ id: view.sessionId, entryId })") &&
        !/\/fork/.test(n6StripComments(picker)) &&
        !/forkSession/.test(n6StripComments(picker)) &&
        cmdBody.includes("`/tree ${anchor}`") && cmdBody.includes("refreshHistoryAfterRewind(") && !cmdBody.includes("/fork"),
    );
  }
  add(
    "N6 picker 网络/判据接线：endpointPath(\"session-entries\") + withStaleCursorRetry + rewindPoints/rewindConfirmPlan + 旧分支开关",
    src.picker.includes('endpointPath("session-entries", { id })') &&
      src.picker.includes("withStaleCursorRetry(") &&
      src.picker.includes("rewindPoints(view.entries, view.leafId") &&
      src.picker.includes("rewindConfirmPlan({") &&
      src.html.includes('data-i18n="rewind.pickerIncludeBranches"') &&
      src.picker.includes("data-rewind-entry") &&
      src.picker.includes("data-rewind-confirm"),
  );
  add(
    "N6 只读判据：rewind-picker isReadOnly 只读 state.attachReadOnly（不读 state.peeking）；idle/viewer 可回退",
    src.picker.includes("const isReadOnly = () => state.attachReadOnly === true;") &&
      !/isReadOnly\s*=\s*\(\)\s*=>\s*state\.peeking/.test(src.picker) &&
      src.sessions.includes("state.attachReadOnly = peek?.attachReadOnly === true") &&
      src.state.includes("attachReadOnly: false"),
  );
  add(
    "N6 全部条目开关：index.html #rewind-picker-all + picker includeAllEntries 透传 + 切换重算",
    src.html.includes('id="rewind-picker-all"') &&
      src.html.includes('data-i18n="rewind.pickerIncludeAll"') &&
      src.picker.includes("rewind-picker-all") &&
      src.picker.includes("onAllEntriesChange") &&
      src.picker.includes("includeAllEntries: view.includeAll === true"),
  );
  add(
    "N6 直达接线：dialogs.js rewindHere→confirmRewindEntry；msg-menu.js assistant+entryId 插入 rewindHere（旧 rewind 保留）",
    /if \(act === "rewindHere"\)[\s\S]*?confirmRewindEntry\(item\?\.entryId \?\? "", \{ itemKind: item\?\.role \?\? null \}\);/.test(src.dialogs) &&
      /if \(act === "rewindPicker"\)[\s\S]*?openRewindPicker\(\{ sessionId: state\.sessionId \}\)/.test(src.dialogs) &&
      src.msgMenu.includes('{ act: "rewindHere", label: t("rewind.menuHere") }') &&
      src.msgMenu.includes('if (item?.entryId && item.role === "assistant")') &&
      src.msgMenu.includes('{ act: "rewind", label: item.role === "assistant"') &&
      src.modelView.includes("export function messageMenuActions("),
  );
  add(
    "N6 编辑/分叉语义不变：user ✎ 仍 rewind（startInlineEdit）、显式分叉仍有 /fork 路径、messageMenuActions 项表未混入 rewindHere",
    /if \(act === "rewind"\) \{\s*\n\s*await rewindTo\(item\);/.test(src.dialogs) &&
      /if \(act === "editAndSend"\)/.test(src.dialogs) &&
      src.actions.includes("endpointPath(\"session-fork\"") &&
      !src.modelView.slice(src.modelView.indexOf("export function messageMenuActions"), src.modelView.indexOf("export function rewindTurnInfo")).includes("rewindHere"),
  );
  {
    const zhKeys = n6KeySet(src.zhFrag);
    const enKeys = n6KeySet(src.enFrag);
    const zhPh = n6Placeholders(src.zhFrag);
    const enPh = n6Placeholders(src.enFrag);
    add(
      "N6 i18n 冻结 46 键：zh/en 片段键集相同且逐字齐全；占位符集合一致；两表引入并 spread 片段",
      JSON.stringify(zhKeys) === JSON.stringify(N6_REWIND_KEYS) &&
        JSON.stringify(enKeys) === JSON.stringify(N6_REWIND_KEYS) &&
        JSON.stringify([...zhPh].sort()) === JSON.stringify([...enPh].sort()) &&
        src.zh.includes('import "./i18n/rewind.zh-CN.js"') && src.zh.includes("...REWIND_ZH_CN") &&
        src.en.includes('import "./i18n/rewind.en.js"') && src.en.includes("...REWIND_EN"),
      `zh=${zhKeys.length} en=${enKeys.length}`,
    );
    add(
      "N6 i18n 值抽查：pickerTitle/confirmBusy/menuHere/menuOpenPicker/done/failed zh+en 逐字（PLAN §3 冻结）",
      src.zhFrag.includes('"rewind.pickerTitle": "回退到任意点位"') &&
        src.enFrag.includes('"rewind.pickerTitle": "Rewind to any point"') &&
        src.zhFrag.includes('"rewind.menuOpenPicker": "回退到任意点位…"') &&
        src.enFrag.includes('"rewind.menuOpenPicker": "Rewind to any point…"') &&
        src.zhFrag.includes('"rewind.menuHere": "回退到此处"') &&
        src.enFrag.includes('"rewind.menuHere": "Rewind to here"') &&
        src.zhFrag.includes('"rewind.confirmBusy": "正在生成或压缩中，不能回退；请先等待结束或停止生成"') &&
        src.enFrag.includes("\"rewind.confirmBusy\": \"Can't rewind while generating or compacting; wait or stop first\"") &&
        src.zhFrag.includes('"rewind.failed": "回退失败：{message}"') &&
        src.enFrag.includes('"rewind.failed": "Rewind failed: {message}"'),
    );
  }
  add(
    "N6 CSS：选择器卡片/列表行高 ≥40px（触控下限）+ 当前 leaf/warning 标记样式",
    /\.rewind-point\s*\{[^}]*min-height:\s*40px/s.test(src.css) &&
      /\.rewind-point\.is-current\s*\{/.test(src.css) &&
      /\.rewind-point\.has-warning\s+\.rewind-kind\s*\{/.test(src.css) &&
      /\.rewind-warning-note\s*\{/.test(src.css),
  );
  return results;
}
for (const result of n6UiChecks(N6_UI_SRC)) check(result.name, result.ok, result.detail);
if (process.argv.includes("--selftest")) {
  const controls = [
    { field: "picker", label: "改走 fork（rewindSessionAt→forkSession）", needle: "N6 picker 走 /tree", mut: (t) => t.replace(/rewindSessionAt/g, "forkSession") },
    { field: "points", label: "漏 warning（悬空检测恒 false）", needle: "N6 纯模块 rewind-points.js", mut: (t) => t.replace("classified.landing === REWIND_LANDING.AT && danglingToolCallOnPath(list, entry.id)", "false") },
    { field: "html", label: "删掉 btn-open-rewind-picker 入口", needle: "N6 UI 入口", mut: (t) => t.replace(/\s*<button id="btn-open-rewind-picker"[^>]*><\/button>/, "") },
    { field: "html", label: "去掉 aria-modal=true", needle: "N6 UI 容器", mut: (t) => t.replace('role="dialog" aria-modal="true" aria-labelledby="rewind-picker-title"', 'role="dialog" aria-labelledby="rewind-picker-title"') },
    { field: "zhFrag", label: "zh 片段少一冻结键（menuHere）", needle: "N6 i18n 冻结 46 键", mut: (t) => t.replace(/\s*"rewind\.menuHere": "回退到此处",/, "") },
    { field: "picker", label: "只读判据退回 state.peeking（idle 被误拦）", needle: "N6 只读判据", mut: (t) => t.replace("const isReadOnly = () => state.attachReadOnly === true;", "const isReadOnly = () => state.peeking === true;") },
    { field: "picker", label: "includeAll 不传给 rewindPoints", needle: "N6 全部条目开关", mut: (t) => t.replace("includeAllEntries: view.includeAll === true,", "includeAllEntries: false,") },
    { field: "picker", label: "picker 硬编码中文（不走 t()）", needle: "N6 纯模块约束", mut: (t) => t.replace('user: "rewind.pickerKindUser",', 'user: "用户提问",') },
    { field: "dialogs", label: "删 rewindHere 直达接线", needle: "N6 直达接线", mut: (t) => t.replace('if (act === "rewindHere") {', 'if (act === "rewindHereOff") {') },
    { field: "msgMenu", label: "menu 只留旧 rewind（去掉 rewindHere 插入）", needle: "N6 直达接线", mut: (t) => t.replace('items.splice(at >= 0 ? at + 1 : items.length, 0, { act: "rewindHere", label: t("rewind.menuHere") });', "") },
  ];
  for (const control of controls) {
    const mutated = { ...N6_UI_SRC, [control.field]: control.mut(N6_UI_SRC[control.field]) };
    const applied = mutated[control.field] !== N6_UI_SRC[control.field];
    const target = n6UiChecks(mutated).find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST N6 坏样本必红：${control.label}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}

// ---------- 30) user-todo-20261221-r3 web-ui：折叠侧栏气泡栏 + 拖拽附件 + 文档多选 ----------
const R3_UI_SRC = {
  css,
  html,
  composer: read("web/composer.js"),
  dropZone: read("web/drop-zone.js"),
  intake: read("web/attach-intake.js"),
  drawer: read("web/drawer.js"),
  zh: read("web/i18n.zh-CN.js"),
  en: read("web/i18n.en.js"),
  zhFrag: read("web/i18n/attach-drop.zh-CN.js"),
  enFrag: read("web/i18n/attach-drop.en.js"),
};
const r3Intake = await import(pathToFileURL(path.join(WEB, "attach-intake.js")).href);
/** 去注释后的源码（判「无硬编码中文」只看字符串/代码，中文注释不算）。 */
const r3StripComments = (text) =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").map((line) => line.replace(/\/\/.*$/, "")).join("\n");
const R3_ATTACH_KEYS = ["composer.dropHint", "composer.dropSub", "composer.dropDirIgnored", "composer.batchMoreFailed"];
const r3KeySet = (text) => [...text.matchAll(/"(composer\.[A-Za-z]+)":/g)].map((m) => m[1]);
const r3Placeholders = (text) => new Set([...text.matchAll(/\{([A-Za-z]+)\}/g)].map((m) => m[1]));

function r3UiChecks(src, intake) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  // ① 折叠侧栏气泡栏泄露（根因：@media(min-width:900px) 的折叠隐藏清单漏了 .group-tabs）
  {
    const collapseAt = src.css.search(/body\.sidebar-collapsed \.group-tabs[^{]*\{[^}]*display:\s*none/);
    const mediaAt = src.css.indexOf("@media (min-width: 900px) {");
    const liveSlotAt = src.css.indexOf("body.sidebar-collapsed .live-slot");
    const baseHidden = /(^|\n)\.group-tabs\s*\{[^}]*display:\s*none/.test(src.css);
    add(
      "R3 折叠态气泡栏：桌面 media 内 body.sidebar-collapsed .group-tabs（含会话多选条）display:none；基态仍显示",
      collapseAt > 0 && mediaAt >= 0 && liveSlotAt >= 0 && collapseAt > mediaAt && collapseAt > liveSlotAt &&
        /body\.sidebar-collapsed \.group-tabs,\s*\n\s*body\.sidebar-collapsed \.session-selection-bar \{[^}]*display:\s*none/.test(src.css) &&
        !baseHidden && /\.group-tabs\s*\{[^}]*display:\s*flex/.test(src.css) && /\.group-tabs\[hidden\]\s*\{[^}]*display:\s*none/.test(src.css),
      `collapseAt=${collapseAt} mediaAt=${mediaAt} baseHidden=${baseHidden}`,
    );
  }
  // ② 文档多选 + 批量（顺序 / 不吞其余 / 统一汇总提示 / 目录拒绝 / 空拖拽安全）
  {
    const docInputOk = /<input id="doc-input" type="file" multiple hidden \/>/.test(src.html);
    const imageInputOk = /<input id="image-input" type="file" accept="image\/\*" multiple hidden \/>/.test(src.html);
    const composerOk = /import \{ bindAttachInputs \} from "\.\/drop-zone\.js"/.test(src.composer) &&
      /bindAttachInputs\(\{ addImages, addDoc \}\)/.test(src.composer) &&
      /if \(reject\) return \{ ok: false, name: file\.name, reason: reject \};/.test(src.composer) &&
      /return \{ ok: true, name: payload\.name \?\? file\.name \};/.test(src.composer) &&
      /reason: "composer\.uploadFailed", message: tError\(err\)/.test(src.composer) &&
      !/for \(const file of event\.target\.files\) await addDoc\(file\)/.test(src.composer);
    const batchOk = /export async function addDocsBatch\(files, addDoc\)/.test(src.dropZone) &&
      /for \(const file of normalizeFileList\(files\)\)/.test(src.dropZone) &&
      /outcomes\.push\(await addDoc\(file\)\)/.test(src.dropZone) &&
      /summarizeAttachmentBatch\(outcomes\)/.test(src.dropZone) &&
      /const message = attachmentFailureMessage\(summary, t\);/.test(src.dropZone) &&
      /if \(message\) toast\(message\);/.test(src.dropZone) &&
      /normalizeFileList\(event\.target\.files\)/.test(src.dropZone) &&
      /event\.target\.value = "";\s*\n\s*await addDocsBatch\(files, addDoc\);/.test(src.dropZone);
    add(
      "R3 文档多选：#doc-input 加 multiple（图片仍 multiple）；批量按选择顺序逐件 await addDoc + 失败不吞其余 + 汇总一条 toast",
      docInputOk && imageInputOk && composerOk && batchOk,
      `doc=${docInputOk} image=${imageInputOk} composer=${composerOk} batch=${batchOk}`,
    );
  }
  // ③ 拖拽接线（全页面 dragover 高亮 + 取消默认 + dragleave 收起 + 目录拒绝/空拖拽安全 + 走 addImages/addDoc）
  {
    const zoneOk = /addEventListener\("dragenter"/.test(src.dropZone) &&
      /addEventListener\("dragover"/.test(src.dropZone) &&
      /addEventListener\("dragleave"/.test(src.dropZone) &&
      /addEventListener\("drop"/.test(src.dropZone) &&
      /webkitGetAsEntry\(\)/.test(src.dropZone) &&
      /planDroppedEntries\(droppedEntriesOf\(dataTransfer\)\)/.test(src.dropZone) &&
      /await addImages\(plan\.images\)/.test(src.dropZone) &&
      /await addDocsBatch\(plan\.docs, addDoc\)/.test(src.dropZone) &&
      /if \(dropDepth <= 0\) hideDropOverlay\(\);/.test(src.dropZone) &&
      /toast\(t\("composer\.dropDirIgnored", \{ count: plan\.dirCount \}\)\)/.test(src.dropZone);
    const preventOk = (src.dropZone.match(/event\.preventDefault\(\)/g) ?? []).length >= 2 &&
      /event\.preventDefault\(\);\s*\n\s*try \{\s*\n\s*event\.dataTransfer\.dropEffect = "copy";/.test(src.dropZone);
    const overlayHtmlOk = src.html.indexOf('id="drop-overlay"') > src.html.indexOf('id="scrim"') &&
      /<div id="drop-overlay"[^>]*class="drop-overlay"[^>]*hidden/.test(src.html) &&
      /data-i18n="composer\.dropHint"/.test(src.html) && /data-i18n="composer\.dropSub"/.test(src.html);
    const overlayZ = Number((/\.drop-overlay\s*\{[^}]*z-index:\s*(\d+)/.exec(src.css) ?? [])[1]);
    const overlayCssOk = /\.drop-overlay\s*\{[^}]*position:\s*fixed/.test(src.css) &&
      /\.drop-overlay\s*\{[^}]*pointer-events:\s*none/.test(src.css) &&
      overlayZ > 40 && overlayZ < 60;
    add(
      "R3 拖拽接线：全页面 dragover 高亮 #drop-overlay + preventDefault 防打开；dragleave 收起；目录提示/图片文档分路",
      zoneOk && preventOk && overlayHtmlOk && overlayCssOk,
      `zone=${zoneOk} prevent=${preventOk} html=${overlayHtmlOk} css=${overlayCssOk} z=${overlayZ}`,
    );
  }
  // ④ 纯函数：isImageFile / normalizeFileList / planDroppedEntries / planAttachmentBatch / summarize / failureMessage
  {
    const f = (name, type, size = 10) => ({ name, type, size });
    const imageOk = intake.isImageFile(f("p.jpg", "image/jpeg")) && intake.isImageFile(f("a.PNG", "")) &&
      !intake.isImageFile(f("a.txt", "text/plain")) && !intake.isImageFile(f("noext", ""));
    const normOk = intake.normalizeFileList(null).length === 0 && intake.normalizeFileList("x").length === 0 &&
      intake.normalizeFileList([f("b.txt"), null, f("a.txt")]).map((x) => x.name).join(",") === "b.txt,a.txt";
    add("R3 纯函数：isImageFile 认 MIME/扩展名；normalizeFileList 空安全且保序", imageOk && normOk, `image=${imageOk} norm=${normOk}`);
    const plan = intake.planDroppedEntries([
      { kind: "file", file: f("z.png", "image/png") },
      { kind: "directory" },
      { kind: "file", file: f("m.txt", "text/plain") },
      { kind: "unknown" },
      { kind: "file", file: f("n.jpg", "") },
      { kind: "file", file: f("a.pdf", "application/pdf") },
    ]);
    const planOk = plan.images.map((x) => x.name).join(",") === "z.png,n.jpg" &&
      plan.docs.map((x) => x.name).join(",") === "m.txt,a.pdf" && plan.dirCount === 1 && plan.ignoredCount === 1 &&
      intake.planDroppedEntries(null).images.length === 0 && intake.planDroppedEntries([]).dirCount === 0;
    add("R3 纯函数：planDroppedEntries 图片/文档分桶保序 + 目录/忽略计数 + 空拖拽安全", planOk, JSON.stringify({ images: plan.images.length, docs: plan.docs.length, dir: plan.dirCount, ign: plan.ignoredCount }));
    const quotaPlan = intake.planAttachmentBatch(
      [f("i1.png", "image/png"), f("i2.png", "image/png"), f("d1.txt", "text/plain")],
      { imageCount: 3, totalCount: 4 },
    );
    const bigPlan = intake.planAttachmentBatch([f("big.bin", "application/octet-stream", 32 * 1024 * 1024 + 1)], { imageCount: 0, totalCount: 0 });
    const quotaOk = quotaPlan.map((p) => p.name).join(",") === "i1.png,i2.png,d1.txt" &&
      quotaPlan[0].reject === null && quotaPlan[1].reject === "attach.reject.imageLimit" &&
      quotaPlan[2].reject === "attach.reject.totalLimit" && bigPlan[0].reject === "attach.reject.fileTooLarge";
    add("R3 纯函数：planAttachmentBatch 按选择顺序给配额预演（第 5 张图拒 / 满 5 件拒后续 / >32MB 拒）", quotaOk, JSON.stringify(quotaPlan.map((p) => p.reject)));
    const summary = intake.summarizeAttachmentBatch([
      { ok: true, name: "a.txt" },
      { ok: false, name: "b.txt", reason: "attach.reject.totalLimit" },
      { ok: false, name: "c.txt", reason: "composer.uploadFailed", message: "boom" },
    ]);
    const tr = (key, params) => `${key}${params?.count ? `+${params.count}` : ""}${params?.name ? `:${params.name}` : ""}${params?.message ? `:${params.message}` : ""}`;
    const message = intake.attachmentFailureMessage(summary, tr);
    const summaryOk = summary.total === 3 && summary.added === 1 && summary.failed === 2 && summary.first?.name === "b.txt" && summary.more === 1 &&
      message === "attach.reject.totalLimit:b.txt · composer.batchMoreFailed+1" &&
      intake.summarizeAttachmentBatch([]).failed === 0 && intake.attachmentFailureMessage(intake.summarizeAttachmentBatch([{ ok: true }]), tr) === "";
    add("R3 纯函数：summarizeAttachmentBatch + attachmentFailureMessage（部分失败计数/首错逐字/更多失败后缀/全成功空串）", summaryOk, message);
  }
  // ⑤ i18n 双表对称 + CJK 0 + 纯模块边界
  {
    const zhKeys = r3KeySet(src.zhFrag);
    const enKeys = r3KeySet(src.enFrag);
    const zhPh = [...r3Placeholders(src.zhFrag)].sort().join(",");
    const enPh = [...r3Placeholders(src.enFrag)].sort().join(",");
    const i18nOk = JSON.stringify(zhKeys) === JSON.stringify(R3_ATTACH_KEYS) && JSON.stringify(enKeys) === JSON.stringify(R3_ATTACH_KEYS) &&
      zhPh === enPh && zhPh === "count" &&
      src.zh.includes('import "./i18n/attach-drop.zh-CN.js"') && src.zh.includes("...ATTACH_DROP_ZH_CN") &&
      src.en.includes('import "./i18n/attach-drop.en.js"') && src.en.includes("...ATTACH_DROP_EN") &&
      src.zhFrag.includes('"composer.dropHint": "松开添加附件"') && src.enFrag.includes('"composer.dropHint": "Drop to add attachments"') &&
      src.zhFrag.includes('"composer.dropDirIgnored": "已忽略 {count} 个文件夹：只能拖入文件"') &&
      src.enFrag.includes('"composer.dropDirIgnored": "Ignored {count} folder(s): only files can be dropped"');
    const pureOk = !/\b(document|window|localStorage|navigator|fetch)\b/.test(r3StripComments(src.intake)) &&
      !/from ["']\.\.\//.test(src.intake) &&
      /import \{ attachmentQuota \} from "\.\/model-attachments\.js"/.test(src.intake) &&
      !/[\u4e00-\u9fff]/.test(r3StripComments(src.intake)) &&
      !/[\u4e00-\u9fff]/.test(r3StripComments(src.dropZone));
    add("R3 i18n 双表对称（4 新键 + {count} 占位符）+ 并入两表；attach-intake 纯模块边界；新源码 CJK 0", i18nOk && pureOk, `zh=${zhKeys.length} en=${enKeys.length} pure=${pureOk}`);
  }
  return results;
}
for (const result of r3UiChecks(R3_UI_SRC, r3Intake)) check(result.name, result.ok, result.detail);
if (process.argv.includes("--selftest")) {
  const r3BadQuota = { ...r3Intake, planAttachmentBatch: (files, counts) => r3Intake.planAttachmentBatch(files, counts).map((x) => ({ ...x, reject: null })) };
  const r3BadOrder = { ...r3Intake, planDroppedEntries: (entries) => { const p = r3Intake.planDroppedEntries(entries); return { ...p, docs: [...p.docs].reverse() }; } };
  const r3BadSummary = { ...r3Intake, summarizeAttachmentBatch: (outcomes) => ({ total: (outcomes ?? []).length, added: (outcomes ?? []).length, failed: 0, first: null, more: 0 }) };
  const r3BadMore = { ...r3Intake, attachmentFailureMessage: (summary, tr) => { const f = summary?.first; return f ? tr(f.reason, { name: f.name, message: f.message }) : ""; } };
  const r3Controls = [
    { label: "折叠态不藏 .group-tabs", needle: "R3 折叠态气泡栏", intake: r3Intake, mut: (s) => ({ ...s, css: s.css.replace("body.sidebar-collapsed .group-tabs,\n  body.sidebar-collapsed .session-selection-bar {", "body.sidebar-collapsed .session-selection-bar {") }) },
    { label: "#doc-input 去掉 multiple", needle: "R3 文档多选", intake: r3Intake, mut: (s) => ({ ...s, html: s.html.replace('<input id="doc-input" type="file" multiple hidden />', '<input id="doc-input" type="file" hidden />') }) },
    { label: "dragover 不 preventDefault", needle: "R3 拖拽接线", intake: r3Intake, mut: (s) => ({ ...s, dropZone: s.dropZone.replace('event.preventDefault();\n    try {\n      event.dataTransfer.dropEffect = "copy";', 'try {\n      event.dataTransfer.dropEffect = "copy";') }) },
    { label: "拖拽层不写 hidden 收起（dragleave 不藏）", needle: "R3 拖拽接线", intake: r3Intake, mut: (s) => ({ ...s, dropZone: s.dropZone.replace("if (dropDepth <= 0) hideDropOverlay();", "if (dropDepth <= 0) showDropOverlay();") }) },
    { label: "planDroppedEntries 文档倒序", needle: "R3 纯函数：planDroppedEntries", intake: r3BadOrder, impl: true, mut: (s) => s },
    { label: "planAttachmentBatch 不报配额拒绝", needle: "R3 纯函数：planAttachmentBatch", intake: r3BadQuota, impl: true, mut: (s) => s },
    { label: "summarizeAttachmentBatch 吞掉失败", needle: "R3 纯函数：summarizeAttachmentBatch", intake: r3BadSummary, impl: true, mut: (s) => s },
    { label: "attachmentFailureMessage 丢「另有 N 个」后缀", needle: "R3 纯函数：summarizeAttachmentBatch", intake: r3BadMore, impl: true, mut: (s) => s },
    { label: "zh 片段少键（dropDirIgnored）", needle: "R3 i18n 双表对称", intake: r3Intake, mut: (s) => ({ ...s, zhFrag: s.zhFrag.replace(/\s*"composer\.dropDirIgnored": "[^"]*",/, "") }) },
    { label: "drop-zone 硬编码中文", needle: "R3 i18n 双表对称", intake: r3Intake, mut: (s) => ({ ...s, dropZone: s.dropZone.replace('toast(t("composer.dropDirIgnored", { count: plan.dirCount }))', 'toast("已忽略文件夹")') }) },
    { label: "composer 不再调 bindAttachInputs", needle: "R3 文档多选", intake: r3Intake, mut: (s) => ({ ...s, composer: s.composer.replace("bindAttachInputs({ addImages, addDoc });", "") }) },
  ];
  for (const control of r3Controls) {
    const mutated = control.mut(R3_UI_SRC);
    const applied = control.impl === true || Object.keys(mutated).some((key) => mutated[key] !== R3_UI_SRC[key]);
    const target = r3UiChecks(mutated, control.intake).find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST R3 坏样本必红：${control.label}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}

// ---------- 31) B-37：安卓内联选择文本 + 双端摘录图片分享卡片（统一意图/排版） ----------
const SHARE_CARD_UI_SRC = {
  html: read("web/index.html"),
  css: read("web/style.css"),
  shareCard: read("web/share-card.js"),
  model: read("web/model-share-card.js"),
  selection: read("web/selection.js"),
  zhFrag: read("web/i18n/share-card.zh-CN.js"),
  enFrag: read("web/i18n/share-card.en.js"),
  zh: read("web/i18n.zh-CN.js"),
  en: read("web/i18n.en.js"),
};
function shareCardUiChecks(src) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const keys = (text) => [...text.matchAll(/"(shareCard\.[A-Za-z]+)":/g)].map((m) => m[1]).sort();
  const zhKeys = keys(src.zhFrag);
  const enKeys = keys(src.enFrag);
  const strip = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").map((line) => line.replace(/\/\/.*$/, "")).join("\n");
  add(
    "B-37 分享卡片/选择浮条 DOM：隐藏弹层 + Canvas + 分享/保存；浮条复制/全选/分享三键",
    /<section id="share-card"[^>]*role="dialog"[^>]*hidden>/.test(src.html) &&
      src.html.includes('id="share-card-canvas"') &&
      src.html.includes('data-share-card-act="share"') &&
      src.html.includes('data-share-card-act="save"') &&
      /<div id="text-selection-bar"[^>]*role="toolbar"[^>]*hidden>/.test(src.html) &&
      src.html.includes('data-sel-act="copy"') &&
      src.html.includes('data-sel-act="all"') &&
      src.html.includes('data-sel-act="share"'),
  );
  add(
    "B-37 选择浮条接线：selection.js 调 bindShareCard；share-card.js 监听选区/复制/全选/分享并打开卡片",
    src.selection.includes("bindShareCard();") &&
      src.shareCard.includes("bindShareCard") &&
      src.shareCard.includes('addEventListener("selectionchange"') &&
      src.shareCard.includes("openShareCard(") &&
      src.shareCard.includes("selectAllInOwner(") &&
      src.shareCard.includes('from "./clipboard.js"') &&
      src.shareCard.includes("copyText("),
  );
  add(
    "B-37 图片预览/导出：Canvas 统一排版渲染 + PNG blob 下载/系统分享（不改 .md 分享预览）",
    src.shareCard.includes("drawShareCardCanvas(") &&
      src.shareCard.includes("shareCardLayout()") &&
      src.shareCard.includes("shareCardModel(") &&
      src.shareCard.includes("canvas.toBlob") &&
      src.shareCard.includes('"image/png"') &&
      src.shareCard.includes('from "./platform-share.js"') &&
      src.shareCard.includes("canShareFiles([file])") &&
      src.shareCard.includes("pi-hub-share-") &&
      !/function shareCardModel\(|function shareCardLayout\(/.test(src.shareCard),
  );
  add(
    "B-37 模型层 DOM-free：model-share-card.js 无 document/window/localStorage/navigator 调用",
    !/\b(document|window|localStorage|navigator)\./.test(strip(src.model)) &&
      src.model.includes("export function shareCardModel(") &&
      src.model.includes("export function shareCardLayout("),
  );
  add(
    "B-37 i18n：share-card 片段 zh/en 同键同值（剪贴板/全选/分享/保存/日期/声明/失败）+ 并入两张主表",
    JSON.stringify(zhKeys) === JSON.stringify(enKeys) && zhKeys.length === 11 &&
      src.zh.includes('import "./i18n/share-card.zh-CN.js"') && src.zh.includes("...SHARE_CARD_ZH_CN") &&
      src.en.includes('import "./i18n/share-card.en.js"') && src.en.includes("...SHARE_CARD_EN") &&
      src.zhFrag.includes('"shareCard.excerptDate": "摘录于 {date}"') &&
      src.enFrag.includes('"shareCard.excerptDate": "Excerpted {date}"') &&
      src.zhFrag.includes('"shareCard.disclaimer": "回答由 AI 生成，仅供参考"') &&
      src.enFrag.includes('"shareCard.disclaimer": "AI-generated, for reference only"'),
  );
  add(
    "B-37 样式：底部弹层/预览 Canvas/双按钮（≥48px）/选择浮条（fixed + hidden）",
    /#share-card\s*\{[^}]*align-items:\s*flex-end/.test(src.css) &&
      /\.share-card-canvas\s*\{[^}]*width:\s*min\(364px/.test(src.css) &&
      /\.share-card-btn\s*\{[^}]*min-height:\s*48px/.test(src.css) &&
      /\.text-selection-bar\s*\{[^}]*position:\s*fixed/.test(src.css) &&
      /\.text-selection-bar\[hidden\]\s*\{[^}]*display:\s*none/.test(src.css),
  );
  return results;
}
for (const result of shareCardUiChecks(SHARE_CARD_UI_SRC)) check(result.name, result.ok, result.detail);
if (process.argv.includes("--selftest")) {
  const shareCardControls = [
    { label: "分享卡片弹层不再默认 hidden", needle: "B-37 分享卡片/选择浮条 DOM", mut: (s) => ({ ...s, html: s.html.replace('<section id="share-card" class="modal" role="dialog" aria-modal="true" aria-labelledby="share-card-title" hidden>', '<section id="share-card" class="modal" role="dialog" aria-modal="true" aria-labelledby="share-card-title">') }) },
    { label: "selection.js 不再调 bindShareCard", needle: "B-37 选择浮条接线", mut: (s) => ({ ...s, selection: s.selection.replace("  bindShareCard();\n", "") }) },
    { label: "分享不生成 PNG（去掉 Web Share 能力守卫）", needle: "B-37 图片预览/导出", mut: (s) => ({ ...s, shareCard: s.shareCard.replace("canShareFiles([file])", "false") }) },
    { label: "model-share-card 引入 document 调用", needle: "B-37 模型层 DOM-free", mut: (s) => ({ ...s, model: s.model.replace("export function shareCardLayout() {", "export function shareCardLayout() {\n  const _bad = document.title;") }) },
    { label: "zh 片段缺 disclaimer 键", needle: "B-37 i18n", mut: (s) => ({ ...s, zhFrag: s.zhFrag.replace(/\s*"shareCard\.disclaimer": "[^"]*",/, "") }) },
  ];
  for (const control of shareCardControls) {
    const mutated = control.mut(SHARE_CARD_UI_SRC);
    const applied = Object.keys(mutated).some((key) => mutated[key] !== SHARE_CARD_UI_SRC[key]);
    const target = shareCardUiChecks(mutated).find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST B-37 坏样本必红：${control.label}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}

// ---------- 32) 会话行 ⋮「复制会话索引信息」（复用顶栏文案口径 + 只传 id/title/cwd） ----------
const ROW_COPY_SESSION_SRC = { html, actions: read("web/actions.js"), ZH };
function rowCopySessionChecks(src) {
  const results = [];
  const add = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail: String(detail ?? "") });
  const menu = regionOf(src.html, '<div id="session-menu"', "</div>");
  const mainMenu = regionOf(src.html, '<div id="menu"', "</div>");
  const pinAt = menu.indexOf('id="btn-pin-session"');
  const rowAt = menu.indexOf('id="btn-row-copy-session-info"');
  add(
    "行级复制会话索引信息：为新按钮（不是 btn-session-* 前缀），在 #session-menu 末项、复用 menu.copySessionInfo",
    rowAt > pinAt && pinAt >= 0 &&
      menu.includes('id="btn-row-copy-session-info"') &&
      menu.includes('data-i18n="menu.copySessionInfo"') &&
      !/btn-session-[a-z-]+/.test(menu.slice(rowAt, menu.indexOf(">", rowAt) + 1)) &&
      src.ZH["menu.copySessionInfo"] === "复制会话索引信息",
    `rowAt=${rowAt} pinAt=${pinAt}`,
  );
  add(
    "行级绑定：sessionMenuTarget() → closeAnchoredMenu() → copySessionInfo(id)（作用于该行，不是当前会话）",
    /\$\("btn-row-copy-session-info"\)\.addEventListener\("click", async \(\) => \{\s*const id = sessionMenuTarget\(\);\s*closeAnchoredMenu\(\);\s*await copySessionInfo\(id\);\s*\}\);/.test(src.actions),
  );
  add(
    "顶栏 ⋯ 入口保留（btn-copy-session-info 仍对当前会话 copySessionInfo()）",
    mainMenu.includes('id="btn-copy-session-info"') &&
      mainMenu.includes('data-i18n="menu.copySessionInfo"') &&
      /\$\("btn-copy-session-info"\)\.addEventListener\("click", async \(\) => \{\s*closeAnchoredMenu\(\);\s*await copySessionInfo\(\);\s*\}\);/.test(src.actions),
  );
  add(
    "copySessionInfo 只传 id/title/cwd（不拉 /stats、不带 file/messages/model/updatedAt 冗余字段）",
    src.actions.includes("sessionResumeInfoText({\n    id,\n    title,\n    cwd: snap?.cwd ?? row?.cwd ?? \"\",\n  })") &&
      !src.actions.includes("session-stats") &&
      !src.actions.includes("updatedAt"),
  );
  add(
    "copySessionInfo 仍支持任意 id（无 id 直接失败 toast）且失败不静默（复制走 clipboard.js 的 copyText）",
    src.actions.includes("export async function copySessionInfo(id = state.sessionId)") &&
      /if \(!id\) \{\s*toast\(t\("actions\.copySessionInfoFailed"\)\);\s*return;\s*\}/.test(src.actions) &&
      src.actions.includes('toast(t("actions.copySessionInfoDone"))') &&
      src.actions.includes('toast(t("actions.copySessionInfoFailed"))') &&
      src.actions.includes('from "./clipboard.js"') &&
      src.actions.includes("await copyText(text)") &&
      !src.actions.includes("navigator.clipboard"),
  );
  return results;
}
for (const result of rowCopySessionChecks(ROW_COPY_SESSION_SRC)) check(result.name, result.ok, result.detail);
if (process.argv.includes("--selftest")) {
  const rowCopyControls = [
    { label: "删掉行级复制按钮", needle: "行级复制会话索引信息", mut: (s) => ({ ...s, html: s.html.replace(/\s*<button id="btn-row-copy-session-info"[^>]*><\/button>/, "") }) },
    { label: "行级监听改成不带 id（拷当前会话而不是该行）", needle: "行级绑定", mut: (s) => ({ ...s, actions: s.actions.replace("await copySessionInfo(id);", "await copySessionInfo();") }) },
    { label: "删掉顶栏 ⋯ 复制入口", needle: "顶栏 ⋯ 入口保留", mut: (s) => ({ ...s, html: s.html.replace(/\s*<button id="btn-copy-session-info"[^>]*><\/button>/, "") }) },
    { label: "拷贝流程回退为拉 /stats 带 messages 冗余字段", needle: "copySessionInfo 只传", mut: (s) => ({ ...s, actions: s.actions.replace("cwd: snap?.cwd ?? row?.cwd ?? \"\",", "cwd: snap?.cwd ?? row?.cwd ?? \"\",\n    file: snap?.sessionFile ?? \"\",\n    messages: statsData?.stats?.totalMessages,") }) },
    { label: "拷贝流程改成静默失败（去掉失败 toast）", needle: "copySessionInfo 仍支持任意 id", mut: (s) => ({ ...s, actions: s.actions.replace('toast(t("actions.copySessionInfoFailed"))', "") }) },
  ];
  for (const control of rowCopyControls) {
    const mutated = control.mut(ROW_COPY_SESSION_SRC);
    const applied = Object.keys(mutated).some((key) => mutated[key] !== ROW_COPY_SESSION_SRC[key]);
    const target = rowCopySessionChecks(mutated).find((result) => result.name.includes(control.needle));
    const red = Boolean(target && !target.ok);
    const ok = applied && red;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 行级会话索引复制坏样本必红：${control.label}`
        + (applied ? "" : "（替换未命中源码）")
        + (red ? "" : "（断言仍绿）"),
    );
  }
}

console.log(failures ? `\nWEB-UI: FAIL (${failures})` : "\nWEB-UI: OK");
process.exit(failures ? 1 : 0);
