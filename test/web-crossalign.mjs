#!/usr/bin/env node
/**
 * 网页端 × 安卓端对齐 R1（`docs/archive/crossalign-r1/PLAN.md` §3）的纯函数 + 静态锚点单测。
 *
 * 覆盖：
 *   1) `workspacePreviewLimit`：与安卓 `Ui.kt:3939` 的**逐档表**（WEB-AUDIT §1）全扫比对（total 0..250 × active），
 *      并验证 total<=3 优先返回（active 无效）、夹在 3..7；
 *   2) `normalizeWorkspacePath`：与 `src/workspaces.mjs` 的 11 条夹具 parity（前端必须是服务端的逐字等价实现）；
 *   3) 分组排序：`sessions` 降序 → `live` 降序 → `lastUsedAt` 降序 → `path` 升序，`sessions+live` 双计会排错；
 *   4) 每轮用量：真机 `turn_end.usage` 的**真实字段**（input/output/cacheRead/cacheWrite/cost.total）格式化；
 *   5) 会话行 ⋮ 菜单项顺序（重命名 / 复制为新分支 / 导出（HTML）/ 分享 / 删除 / 压缩上下文）；
 *   6) 坏样本自证：每类断言都配一条「改错必须红」的反例。
 *
 * 纯逻辑：不启动 server、不 spawn pi、不碰网络与 DOM。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  compareWorkspaceGroups,
  normalizeWorkspacePath,
  sortWorkspaceGroups,
  statsUsageRows,
  turnUsageText,
  workspacePreviewLimit,
} from "../packages/web/model.js";
import { normalizeWorkspacePath as serverNormalizeWorkspacePath } from "../src/workspaces.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB = path.resolve(ROOT, "packages", "web");
const read = (rel) => fs.readFileSync(path.join(rel.startsWith("web/") ? WEB : ROOT, rel.replace(/^web\//, "")), "utf8");

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
/** 坏样本自证：同一条断言在坏样本上必须为红，否则这条断言是恒真的。 */
const checkWithBadSample = (name, assertion, good, bad, detail = "") => {
  const green = assertion(good) === true;
  const red = assertion(bad) === false;
  check(`${name}（坏样本自证：${red ? "红" : "恒真 ✗"}）`, green && red, detail);
};

// ============================================================
// 1) 预览分档：与安卓逐档表（WEB-AUDIT §1）全扫比对
// ============================================================
// 表来自审计报告 §1（由 Ui.kt:3939-3950 直接算出）：[下界, 上界, 该档 base]。
// total<=3 单独先判；active 时 base+1；结果 = min(total, min(7, max(3, bumped)))。
const ANDROID_BANDS = [
  [4, 5, 3],
  [6, 10, 4],
  [11, 20, 5],
  [21, 35, 6],
  [36, Number.POSITIVE_INFINITY, 7],
];
function expectedFromAuditTable(total, active) {
  if (total <= 3) return total;
  const band = ANDROID_BANDS.find(([lo, hi]) => total >= lo && total <= hi);
  const bumped = active ? band[2] + 1 : band[2];
  return Math.min(total, Math.min(7, Math.max(3, bumped)));
}

{
  const mismatches = [];
  for (let total = 0; total <= 250; total += 1) {
    for (const active of [false, true]) {
      const got = workspacePreviewLimit(total, active);
      const want = expectedFromAuditTable(total, active);
      if (got !== want) mismatches.push(`total=${total} active=${active} got=${got} want=${want}`);
    }
  }
  check("预览分档：total 0..250 × active 全扫与安卓逐档表一致", mismatches.length === 0, mismatches.slice(0, 3).join(" | "));

  // 审计表里点名的那几档（防止上面的循坏被同一个错误实现带偏）
  const spot = [
    [0, false, 0], [1, false, 1], [2, false, 2], [3, false, 3], [3, true, 3],
    [4, false, 3], [4, true, 4], [5, false, 3], [5, true, 4],
    [6, false, 4], [6, true, 5], [10, false, 4], [10, true, 5],
    [11, false, 5], [11, true, 6], [20, false, 5], [20, true, 6],
    [21, false, 6], [21, true, 7], [35, false, 6], [35, true, 7],
    [36, false, 7], [249, false, 7], [249, true, 7],
  ];
  const bad = spot.filter(([total, active, want]) => workspacePreviewLimit(total, active) !== want);
  check("预览分档：24 个指档位点值", bad.length === 0, bad.map(([t, a, w]) => `${t}/${a} want ${w}`).join(", "));

  // 坏样本：忘记 active +1 → 在上面的点名档位上必须红
  const noBump = (total) => {
    if (total <= 3) return total;
    const base = total <= 5 ? 3 : total <= 10 ? 4 : total <= 20 ? 5 : total <= 35 ? 6 : 7;
    return Math.min(total, Math.min(7, Math.max(3, base)));
  };
  checkWithBadSample(
    "预览分档：少算 active +1 的实现在档位点上判红",
    (impl) => spot.every(([total, active, want]) => impl(total, active) === want),
    (total, active) => workspacePreviewLimit(total, active),
    noBump,
  );
  // 坏样本：忘记夹 3..7（total=36 active=false 会得到 7 没问题，但 total=4 时应为 3 而不是 4）
  const noClamp = (total, active) => {
    if (total <= 3) return total;
    const base = total <= 5 ? 4 : total <= 10 ? 4 : total <= 20 ? 5 : total <= 35 ? 6 : 7;
    return Math.min(total, base + (active ? 1 : 0));
  };
  checkWithBadSample(
    "预览分档：分档边界写错（4..5 用 4）的实现判红",
    (impl) => spot.every(([total, active, want]) => impl(total, active) === want),
    (total, active) => workspacePreviewLimit(total, active),
    noClamp,
  );
  check("预览分档：非数字/负数当 0（不产 NaN）", workspacePreviewLimit(undefined, false) === 0 && workspacePreviewLimit(-5, true) === 0);
}

// ============================================================
// 2) 归一化 cwd：11 条夹具 + 与服务端逐字等价
// ============================================================
{
  // 夹具原样取自 WEB-AUDIT P1-1（即 test/workspaces.mjs:43-61 的 9 条 + 2 条）
  const fixtures = [
    ["/w/", "/w", "去尾 /"],
    ["/w//x", "/w/x", "合并重复 //"],
    ["/w/./a/../b", "/w/b", "消 . 与 .."],
    ["/w/a/b/../..", "/w", ".. 回退到祖先"],
    ["/", "/", "根 / 特例"],
    ["///", "/", "重复 / 只剩根"],
    ["/../w", "/w", "绝对路径 .. 越过根停在 /"],
    ["", "", "空串"],
    ["plain/dir/", "plain/dir", "相对路径只折叠不补 /"],
    ["/definitely-not-a-real-dir-xyz/w/", "/definitely-not-a-real-dir-xyz/w", "不做 realpath"],
    ["null/undefined/42", "", "非字符串 → 空串"],
  ];
  for (const [input, want, why] of fixtures) {
    const label = input === "null/undefined/42" ? "null/undefined/42" : JSON.stringify(input);
    if (input === "null/undefined/42") {
      check(`归一化 ${label} → ${JSON.stringify(want)}：${why}`,
        normalizeWorkspacePath(null) === "" && normalizeWorkspacePath(undefined) === "" && normalizeWorkspacePath(42) === "");
    } else {
      const got = normalizeWorkspacePath(input);
      check(`归一化 ${label} → ${JSON.stringify(want)}：${why}`, got === want, `got=${JSON.stringify(got)}`);
    }
  }

  // parity：前端实现必须与服务端逐字等价（同一组输入两边输出相同）
  const corpus = [
    "", "/", "//", "/w", "/w/", "/w//x", "/w/./a/../b", "/w/a/b/../..", "/../w",
    "w/", "./w", "../w", "a/../../b", "/a/b/../../../c", "/home/u/x/", null, undefined, 42, "/.hidden/x",
  ];
  const parityMiss = corpus.filter((v) => normalizeWorkspacePath(v) !== serverNormalizeWorkspacePath(v));
  check("归一化：前端实现与服务端 workspaces.mjs 逐字等价（19 条语料）", parityMiss.length === 0,
    parityMiss.map((v) => JSON.stringify(v)).join(", "));

  // 坏样本：不做 `..` 折叠的实现必须与上面夹具冲突（证明夹具在起作用）
  const naive = (raw) => String(raw ?? "").replace(/\/+$/, "");
  checkWithBadSample(
    "归一化：只去尾 / 的实现在 `/w/./a/../b` 上判红",
    (impl) => impl("/w/./a/../b") === "/w/b",
    normalizeWorkspacePath,
    naive,
  );
}

// ============================================================
// 3) 分组排序：5 条 tie + 未分类固定最后
// ============================================================
{
  const order = (groups) => sortWorkspaceGroups(groups).map((g) => g.path);
  // 「工作区体积」档（size）：默认档自 ui-r18 起是 interaction（客户端交互序），
  // 会话数 / lastUsedAt 的降序判据只在 size 档成立，所以这几条显式钉 mode（不改产品默认档）。
  const orderBySize = (groups) => sortWorkspaceGroups(groups, "size").map((g) => g.path);
  const g = (p, sessions, live, lastUsedAt = null) => ({ path: p, sessions, live, lastUsedAt });

  // (a) sessions 降序压过 live
  check("排序 A：sessions 降序优先于 live",
    JSON.stringify(order([g("/b", 2, 3), g("/a", 5, 0)])) === JSON.stringify(["/a", "/b"]));
  // (b) sessions 相同 → live 降序
  check("排序 B：sessions 相同按 live 降序",
    JSON.stringify(order([g("/b", 4, 0), g("/a", 4, 2)])) === JSON.stringify(["/a", "/b"]));
  // (c) sessions+live 相同 → lastUsedAt 降序（null 最后）
  check("排序 C（size 档）：再相同按 lastUsedAt 降序（null 最后）",
    JSON.stringify(orderBySize([
      g("/none", 4, 1, null),
      g("/old", 4, 1, "2026-01-01T00:00:00.000Z"),
      g("/new", 4, 1, "2026-12-01T00:00:00.000Z"),
    ])) === JSON.stringify(["/new", "/old", "/none"]));
  // (d) 全部相同 → path 升序（稳定）
  check("排序 D：全相同按 path 升序",
    JSON.stringify(order([g("/c", 1, 0), g("/a", 1, 0), g("/b", 1, 0)])) === JSON.stringify(["/a", "/b", "/c"]));
  // (e) 「未分类」（path 为空）固定最后，哪怕 sessions 最大
  check("排序 E：未分类组固定最后",
    JSON.stringify(order([g("", 999, 0), g("/x", 1, 0)])) === JSON.stringify(["/x", ""]));

  // 坏样本：`sessions + live` 求和（WEB-AUDIT P1-1 明确禁止）会把顺序排反
  const sumOrder = (groups) =>
    [...groups].sort((a, b) => (b.sessions + b.live) - (a.sessions + a.live)).map((x) => x.path);
  const pair = [g("/few-but-live", 2, 3), g("/many", 4, 0)];
  check("排序（size 档）：双计反例里正确序是 sessions 大的在前", JSON.stringify(orderBySize(pair)) === JSON.stringify(["/many", "/few-but-live"]));
  checkWithBadSample(
    "排序（size 档）：sessions+live 求和的实现把这对排反（证明我们没在求和）",
    (impl) => JSON.stringify(impl(pair)) === JSON.stringify(["/many", "/few-but-live"]),
    orderBySize,
    sumOrder,
  );

  // 接口不可达（sessions=null）时退回本地行数排序
  check("排序：无 /v1/workspaces 时退回本地 rows.length",
    JSON.stringify(order([{ path: "/b", sessions: null, live: null, rows: [1] }, { path: "/a", sessions: null, live: null, rows: [1, 2] }])) ===
      JSON.stringify(["/a", "/b"]));
  check("排序：compareWorkspaceGroups 同组返回 0", compareWorkspaceGroups(g("/a", 1, 0), g("/a", 1, 0)) === 0);
}

// ============================================================
// 4) 每轮用量：真机 usage JSON → 一行文案
// ============================================================
{
  // ~/.pi/agent/sessions/--home-xuqianhui-mprime--/2026-11-07T01-47-36-306Z_*.jsonl 的真实一条
  const realUsage = {
    input: 3477,
    output: 162,
    cacheRead: 4032,
    cacheWrite: 0,
    reasoning: 14,
    totalTokens: 7671,
    cost: { input: 0.003477, output: 0.000162, cacheRead: 0.0004032, cacheWrite: 0, total: 0.0040422, totalFromProvider: false },
  };
  const line = turnUsageText(realUsage, { durationMs: 2600, contextWindow: 1_000_000 });
  // R4 新口径（PLAN `docs/archive/r4-web-update/PLAN.md` §3 W1）：一行到底，耗时在最前、上下文按窗口档位
  check("用量：真机 JSON → 耗时·命中·上下文·速率·成本 一行（R4 口径）",
    line === "2.6s · 缓存命中 53.7% · 本轮上下文 7.5k/1M · 速率 62.3 tok/s · $0.004", line);
  check("用量：字段顺序固定（耗时 → 缓存命中 → 本轮上下文 → 速率 → 费用）",
    (() => {
      const idx = ["2.6s", "缓存命中", "本轮上下文", "速率", "$"].map((part) => line.indexOf(part));
      return idx.every((at, i) => at >= 0 && (i === 0 || at > idx[i - 1]));
    })(), line);
  check("用量：本轮上下文按 1M 窗口档位写（不是百分比）",
    line.includes("本轮上下文 7.5k/1M") && !/本轮上下文 [^·]*\d%/.test(line), line);
  check("用量：行里没有模型段，也没有 stopReason / toolUse",
    !/ustc|claude|gpt|deepseek|toolUse|stopReason|aborted/i.test(line), line);
  // prompt = input + cacheRead + cacheWrite = 7509（不是 totalTokens 7671：totalTokens 含 output/reasoning）
  check("用量：本轮上下文取 input+cacheRead+cacheWrite（7.5k），不是 totalTokens",
    turnUsageText(realUsage, {}) .includes("本轮上下文 7.5k") && !turnUsageText(realUsage, {}).includes("7.7k"),
    turnUsageText(realUsage, {}));
  check("用量：没有 durationMs 就不编速率", !turnUsageText(realUsage, {}).includes("tok/s"));
  check("用量：没有 contextWindow 只报 tokens（不带 %）", !turnUsageText(realUsage, {}).includes("/ 1%"));
  check("用量：cost 是对象时取 cost.total", turnUsageText(realUsage, {}).includes("$0.004"));
  check("用量：null / 空对象 → 空串（整行不渲染）", turnUsageText(null) === "" && turnUsageText({}) === "");
  check("用量：缓存命中率与 stats 弹层同一套四舍五入",
    statsUsageRows({ cacheHitRate: 0.9927 })[0][1] === "99.3%",
    JSON.stringify(statsUsageRows({ cacheHitRate: 0.9927 })));

  // stats 弹层：字段全部来自 /stats，缺失字段不显示
  const statsRows = statsUsageRows({
    totalMessages: 267,
    toolCalls: 12,
    thinkingBlocks: 5,
    userMessages: 18,
    assistantMessages: 42,
    tokens: { input: 120572, output: 75125, cacheRead: 16371840, cacheWrite: 0, total: 16567537 },
    cost: 1.832881,
    contextUsage: { tokens: 199405, contextWindow: 1_000_000, percent: 19.9405 },
    tokensPerSecond: 51,
    cacheHitRate: 0.9927,
  });
  check("用量弹层：live stats → 上下文合并行/速率/命中/成本/累计齐全",
    JSON.stringify(statsRows) ===
      JSON.stringify([
        ["上下文", "199.4k/1M"],
        ["输入 tokens", "120.6k"],
        ["缓存读 tokens", "16.37M"],
        ["输出 tokens", "75.1k"],
        ["累计 tokens", "16.57M"],
        ["消息条数", "267"],
        ["工具调用/思考总次数", "17"],
        ["用户对话次数", "18"],
        ["Pi 轮数", "42"],
        ["累计成本", "$1.833"],
        ["速率", "51.0 tok/s"],
        ["缓存命中", "99.3%"],
      ]),
    JSON.stringify(statsRows));
  const offline = statsUsageRows({ contextUsage: null, tokens: { total: 1234 }, cost: 0.4 });
  check("用量弹层：非 live（contextUsage=null）只列累计 tokens，不拿它代替上下文",
    offline.some(([label, value]) => label === "累计 tokens" && value === "1.2k") && !offline.some(([label]) => label === "上下文"),
    JSON.stringify(offline));
  check("用量弹层：Pi 轮数为 0 仍显示，未知上下文不拿累计 tokens 代替",
    JSON.stringify(statsUsageRows({ assistantMessages: 0, contextUsage: null, tokens: { total: 1234 }, cost: 0.4 })) ===
      JSON.stringify([["累计 tokens", "1.2k"], ["Pi 轮数", "0"], ["累计成本", "$0.400"]]));

  // 坏样本：旧的错误字段名（inputTokens/outputTokens）什么都渲染不出来
  // 判据从「有字就行」改成「真的有命中/上下文两段」：否则新口径下的 `耗时` 段会让 legacy 样本也能非空（恒真）
  const legacyUsage = { inputTokens: 3477, outputTokens: 162, totalTokens: 7671 };
  checkWithBadSample(
    "用量：旧字段名 inputTokens/outputTokens 的 payload 判红（证明字段名真的被校验）",
    (u) => /缓存命中 .+ · 本轮上下文 /.test(turnUsageText(u, { durationMs: 1000 })),
    realUsage,
    legacyUsage,
  );
}

// ============================================================
// 5) 会话行 ⋮ 菜单：项顺序 + 不含全局项（静态锚点）
// ============================================================
{
  const html = read("web/index.html");
  /** 拆模块后「应用源码」= 承载该菜单与列表实现的模块拼接（decouple-r3 §2.3；判据不变）。 */
  const app = ["dialogs.js", "sessions.js", "drawer.js", "actions.js", "app.js"].map((name) => read(`web/${name}`)).join("\n");
  const menuStart = html.indexOf('id="session-menu"');
  // 只取 #session-menu 这个 div 本身（后面紧跟的弹层里还有「设置」之类的字样，不能算进菜单）
  const block = html.slice(menuStart, html.indexOf("</div>", menuStart));
  // suite-decouple-ui-i18n-r1：菜单文案已迁键表（`data-i18n`），断言按 zh 表还原成同一批文案再比顺序。
  const { ZH_CN: ZH } = await import(pathToFileURL(path.join(WEB, "i18n.zh-CN.js")).href);
  const items = [...block.matchAll(/<button id="btn-session-[a-z-]+"([^>]*)>([^<]*)</g)].map((m) => {
    const key = /data-i18n="([^"]+)"/.exec(m[1]);
    return m[2].trim() || (key ? ZH[key[1]] ?? "" : "");
  });
  // web-pin-menu-r1 U2：会话行 ⋮ 只管**列表级**操作（重命名 / 删除 / 回收槽位 / 多选 / 固定），
  // 内容级动作（复制为新分支 / 导出分享 / 压缩上下文 / 压缩前历史）移到会话内入口。
  check("会话行菜单项顺序 = 重命名 / 删除 / 回收槽位（标记不活跃）（btn-session-* 前缀项）",
    JSON.stringify(items) === JSON.stringify(["重命名", "删除", "回收槽位（标记不活跃）"]),
    items.join(" / "));
  check("会话行菜单不含内容级操作（复制为新分支/导出/分享/压缩上下文/压缩前历史）",
    !block.includes('id="btn-session-fork"') && !block.includes('id="btn-session-export"') &&
      !block.includes('id="btn-session-share"') && !block.includes('id="btn-session-compact"') &&
      !block.includes('id="btn-open-entries"'));
  check("会话行菜单保留列表级入口（多选 / 固定会话）",
    block.includes('id="btn-select-sessions"') && block.includes('id="btn-pin-session"'));
  const mainMenuStart = html.indexOf('id="menu"');
  const mainMenu = html.slice(mainMenuStart, html.indexOf("</div>", mainMenuStart));
  const actionsStart = html.indexOf('id="session-actions"');
  const actionsBar = html.slice(actionsStart, html.indexOf('</div>', actionsStart));
  // mobile-menu-r1：顶栏 ⋯ = 导出分享 / 压缩上下文（单入口，顶栏会话条只留用量/子代理徽标）；
  // 复制为新分支/回退到此处交还消息右键菜单，压缩前历史/开机指令/回退选择器菜单项已删除。
  check("会话内入口承接内容级操作（#menu: 导出分享/压缩上下文；#session-actions 不再有 act-compact；旧菜单项已删）",
    mainMenu.includes('id="btn-export"') && mainMenu.includes('id="btn-compact"') &&
      !mainMenu.includes('id="btn-session-fork"') && !mainMenu.includes('id="btn-open-entries"') &&
      !mainMenu.includes('id="btn-boot-inbox"') && !mainMenu.includes('id="btn-open-rewind-picker"') &&
      !actionsBar.includes('id="act-compact"') && actionsBar.includes('id="act-usage"'));
  check("会话行菜单不含全局项（检查更新/设置/退出登录）",
    !block.includes("检查更新") && !block.includes(">设置<") && !block.includes("退出登录"));
  check("会话行 ⋮ 走统一 openMenuAt 定位器", /function toggleSessionMenu\(anchor, id\)[\s\S]{0,400}openMenuAt\(menu, anchor\)/.test(app));
  // dispatch-r12 T8：行内 ⋮ 点击已改为 bindDrawerList 的统一委托（onSessionListClick 里 .session-more 分支
  // 先于 .session-item 分支 stopPropagation + 开菜单，点行不触发 openSession）。判据保持「真委托 + 顺序在前」。
  const moreBranchIdx = app.indexOf('target.closest(".session-more")');
  const itemBranchIdx = app.indexOf('const item = target.closest(".session-item")');
  check("⋮ 点击不触发打开会话（stopPropagation 在 openSession 之前）",
    moreBranchIdx >= 0 && itemBranchIdx > moreBranchIdx &&
      /const more = target\.closest\("\.session-more"\);\s*if \(more\) \{\s*event\.stopPropagation\(\);\s*toggleSessionMenu\(more, more\.dataset\.id\);\s*return;\s*\}/.test(app));

  // 加载时机（WEB-AUDIT P2-1）：首屏三路（会话 / 工作区汇总 / live 列表）同一个 Promise.all，
  // 后两路都 `.catch(() => null)` 降级。判据是「真的并发 + 降级」，不是「请求条数恰好 2」：
  // live 列表是 web-mobile-perf 之后加的第三路（本条断言当时没跟上，decouple-r3 一并修正）。
  // 右锚点用 `refreshSessionList`（loadSessions 之后的第一个函数）：decouple-r5 把 renderDrawer
  // 搬去 drawer.js 后，原来的右锚点 `function renderDrawer` 已不在 sessions.js 里。
  // dispatch-r12 T8：右锚点改为 loadSessions 函数尾（无缩进的 `}` + 下一段注释/导出）；
  // 中间又新增了 postWorkspaceInactive/postSessionInactive 等函数，不能再用 refreshSessionList 做右锚点。
  const loadStart = app.indexOf("async function loadSessions");
  const loadEnd = app.indexOf("\n}\n", loadStart);
  const loadBody = app.slice(loadStart, loadEnd > loadStart ? loadEnd + 2 : app.indexOf("export async function refreshSessionList"));
  // dispatch-r12 T8：v0.57.1 endpointPath 重构后两路改走契约 id 拼装（endpointPath("workspaces") / endpointPath("sessions-list")）。
  // 判据仍是「同一个 Promise.all + 三路 api( + 后两路 .catch(() => null) 降级」，同时接受字面量与契约 id 两种形态。
  const loadLines = loadBody.split("\n");
  const wsLine = loadLines.find((l) => l.includes("limit=2000&hide_empty=1"));
  const liveLine = loadLines.find((l) => l.includes("live=1"));
  const wsSrcOk = Boolean(wsLine) && (wsLine.includes('endpointPath("workspaces")') || wsLine.includes("/v1/workspaces"));
  const liveSrcOk = Boolean(liveLine) && (liveLine.includes('endpointPath("sessions-list")') || liveLine.includes("/v1/sessions"));
  // 仅数非注释代码行的真实调用（loadSessions 内注释里会出现 `api()` 字样，不能计入请求条数）。
  const loadCode = loadLines.filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*")).join("\n");
  check("首屏一次 loadSessions 三路并发（sessions + workspaces + live，后两路降级）",
    /await Promise\.all\(\[/.test(loadBody) &&
      (loadCode.match(/\bapi\(/g) ?? []).length === 3 &&
      wsSrcOk && wsLine.includes(".catch(() => null)") &&
      liveSrcOk && liveLine.includes(".catch(() => null)"));
}

console.log(failures ? `\nWEB-CROSSALIGN: FAIL (${failures})` : "\nWEB-CROSSALIGN: OK");
process.exit(failures ? 1 : 0);
