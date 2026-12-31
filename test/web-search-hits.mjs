#!/usr/bin/env node
/**
 * 会话搜索（简单入口 scope 收窄 + 高级正文搜索面板）的离线单测。
 *
 * 覆盖：
 *   - search-hits.js 纯逻辑：scope 归一/勾选、搜索词校验、query 串、响应归一、分页合并、
 *     片段/标题高亮切分、结果读数（truncated/total 下界）、错误归类；
 *   - 接线静态不变量：高级面板走 endpointPath("sessions-search") + 防抖 + Abort/链号 +
 *     loading/空态/错误态/429、结果点击先关面板再 openSession/locateEntry；安全渲染无 innerHTML；
 *     简单搜索在搜索态收起副行并高亮标题；i18n 双表键齐全。
 *
 * 用法：node test/web-search-hits.mjs
 */
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SHARED } from "../packages/web/protocol.generated.js";
import { sessionResumeInfoText } from "../packages/web/model-format.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.resolve(HERE, "..");
const WEB = path.join(HUB, "packages", "web");
const read = (rel) => fs.readFileSync(path.join(WEB, rel), "utf8");

const mod = await import(pathToFileURL(path.join(WEB, "search-hits.js")).href);
const ZH = (await import(pathToFileURL(path.join(WEB, "i18n.zh-CN.js")).href)).ZH_CN;
const EN = (await import(pathToFileURL(path.join(WEB, "i18n.en.js")).href)).EN;

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

// ---------- 常量 / scope ----------
check(
  "常量来自生成物 SHARED.sessionSearch（不写死数字）",
  mod.SEARCH_QUERY_MIN === SHARED.sessionSearch.minQuery &&
    mod.SEARCH_QUERY_MAX === SHARED.sessionSearch.maxQuery &&
    mod.SEARCH_ADVANCED_LIMIT === SHARED.sessionSearch.limit &&
    mod.SEARCH_ADVANCED_LIMIT_MAX === SHARED.sessionSearch.limitMax &&
    mod.SEARCH_ADVANCED_DEBOUNCE_MS >= 250,
);
check(
  "scope 白名单规范序 = title,text,id,thinking,tool；默认 = title,text",
  mod.SEARCH_SCOPES === SHARED.sessionSearch.scopes && mod.SEARCH_SCOPES.join() === "title,text,id,thinking,tool" &&
    JSON.stringify(mod.DEFAULT_SEARCH_SCOPES) === JSON.stringify(["title", "text"]),
);
check(
  "normalizeSearchScopes：去重 + 规范序 + 丢弃未知/空白",
  JSON.stringify(mod.normalizeSearchScopes(["tool", "title", "bogus", "title"])) === JSON.stringify(["title", "tool"]) &&
    JSON.stringify(mod.normalizeSearchScopes("thinking,text")) === JSON.stringify(["text", "thinking"]) &&
    JSON.stringify(mod.normalizeSearchScopes([])) === JSON.stringify([]),
);
check("searchScopeParam：空集合回落默认 title,text", mod.searchScopeParam([]) === "title,text" && mod.searchScopeParam(null) === "title,text");
check(
  "toggleSearchScope：加/取消 + 拒绝取消最后一个 + 未知 scope 不变",
  JSON.stringify(mod.toggleSearchScope(["title", "text"], "thinking", true)) === JSON.stringify(["title", "text", "thinking"]) &&
    JSON.stringify(mod.toggleSearchScope(["title", "text"], "text", false)) === JSON.stringify(["title"]) &&
    JSON.stringify(mod.toggleSearchScope(["text"], "text", false)) === JSON.stringify(["text"]) &&
    JSON.stringify(mod.toggleSearchScope(["title"], "bogus", true)) === JSON.stringify(["title"]),
);

// ---------- 搜索词 / 查询串 ----------
{
  const id = "e01122aa-78a5-4079-b545-112233445566";
  const index = sessionResumeInfoText({ id, title: "整合工作区和搜索体验" });
  const defaults = mod.DEFAULT_SEARCH_SCOPES;
  const legacy = "pi --session " + id + "\ntitle: 旧标题";
  const nested = "title: pi --session 8b…\npi --session " + id;
  const inputs = [id, "  " + id.toUpperCase(), "pi --session " + id];
  for (const copy of [index, legacy, nested]) {
    for (const separator of ["\n", "\r\n", "", " "]) inputs.push(copy.replace("\n", separator));
  }
  check("新旧索引仅提交命令中的 UUID（含单行输入框折叠换行）；换词恢复原范围", inputs.every((raw) => {
    const input = mod.advancedSearchInput(raw, defaults);
    const result = new URLSearchParams(mod.sessionsSearchQuery({ q: input.query, scopes: input.scopes }));
    return result.get("q")?.toLowerCase() === id && result.get("scope") === "id" &&
      mod.advancedSearchInput("正文", input.scopes, input.previousScopes).scopes === defaults;
  }));
  const ordinary = ["see " + id, "pi --session abc", id + "x", "pi --session " + id + " --extra", id + " " + id,
    "title: " + id, index + " --extra", "see " + index, index + "\ntitle: 重复", index.replace("\n", " ") + "\n请继续"];
  check("普通正文、错误格式和多 ID 不被截取，非默认范围仍可查 UUID 引用",
    ordinary.every((raw) => mod.advancedSearchInput(raw, defaults).query === raw &&
      mod.advancedSearchInput(raw, defaults).scopes === defaults) &&
    mod.advancedSearchInput(id, ["text"]).scopes.join() === "text");
  const oldCommand = "pi --session 12345678-abcd-4321-8123-123456789abc";
  const oldTitle = "title: title: 修复索引";
  for (const title of [`${oldTitle}\n${oldCommand}`, `${oldCommand}\n${oldTitle}`]) {
    const copy = sessionResumeInfoText({ id, title });
    const label = title.startsWith("title:") ? "标题在前" : "命令在前";
    check(`${label}：再次复制只保留单层标题和当前命令`, copy === `title: 修复索引\npi --session ${id}`, copy);
    check(`${label}：折叠换行后只查当前 ID，改搜引用原索引的正文时退出 ID 搜索`, ["", " "].every((gap) => {
      const input = mod.advancedSearchInput(copy.replace("\n", gap), defaults);
      const body = "正文引用：" + title.replace("\n", gap);
      const next = mod.advancedSearchInput(body, input.scopes, input.previousScopes);
      return input.query === id && input.scopes.join() === "id" && next.query === body && next.scopes === defaults;
    }));
  }
  check("勾选 ID 可查片段；与标题组合按规范序编码",
    mod.advancedSearchInput("22aa", ["id"]).scopes.join() === "id" &&
    mod.searchScopeParam(["id", "title", "id"]) === "title,id");
}
check(
  "checkSearchQuery：空/too-short/合法/control/too-long",
  mod.checkSearchQuery("   ").problem === "empty" &&
    mod.checkSearchQuery("a").problem === "too-short" &&
    mod.checkSearchQuery(" ab ").query === "ab" &&
    mod.checkSearchQuery("ab").problem === "" &&
    mod.checkSearchQuery("a\nb").problem === "control" &&
    mod.checkSearchQuery("x".repeat(SHARED.sessionSearch.maxQuery + 1)).problem === "too-long",
);
check(
  "clampSearchLimit：默认 20 / 非法回落 / 超上限夹到 50",
  mod.clampSearchLimit(0) === SHARED.sessionSearch.limit &&
    mod.clampSearchLimit("abc") === SHARED.sessionSearch.limit &&
    mod.clampSearchLimit(10) === 10 &&
    mod.clampSearchLimit(999) === SHARED.sessionSearch.limitMax,
);
check(
  "sessionsSearchQuery：q/scope/limit 编码 + 可选 cursor/cwd 才带",
  (() => {
    const s = mod.sessionsSearchQuery({ q: "a&b c", scopes: ["text", "title"], limit: 20 });
    return s.startsWith("?q=a%26b%20c&scope=title%2Ctext&limit=20") && !s.includes("cursor=") && !s.includes("cwd=");
  })(),
);
check(
  "sessionsSearchQuery：cursor/cwd 出现时按契约字段名拼上",
  (() => {
    const s = mod.sessionsSearchQuery({ q: "ab", scopes: ["thinking", "tool"], limit: 5, cursor: "cur+1", cwd: "/w/a b" });
    return s.includes("&scope=thinking%2Ctool") && s.includes("&limit=5") && s.includes("&cursor=cur%2B1") && s.includes("&cwd=%2Fw%2Fa%20b");
  })(),
);

// ---------- 响应归一 / 合并 / 读数 ----------
const resp = mod.normalizeSearchResponse({
  hits: [
    {
      sessionId: "s1",
      name: "会话一",
      cwd: "/w/x",
      updatedAt: "2026-12-27T00:00:00.000Z",
      hitCount: 2,
      bestRole: "user",
      matches: [
        { entryId: "e1", role: "user", blockType: "text", snippet: "alpha beta", matchStart: 0, matchLen: 5 },
        { entryId: "e2", role: "assistant", blockType: "thinking", snippet: "say alpha", matchStart: 4, matchLen: 5 },
      ],
    },
    { sessionId: "", name: "drop" },
  ],
  total: 1,
  truncated: false,
  nextCursor: null,
  budget: { filesScanned: 3, bytesRead: 1024, skippedLarge: 1 },
});
check(
  "normalizeSearchResponse：过滤坏 hit / 保留 matches / budget 归一",
  resp.hits.length === 1 &&
    resp.hits[0].sessionId === "s1" &&
    resp.hits[0].matches.length === 2 &&
    resp.hits[0].matches[0].matchStart === 0 &&
    resp.budget.skippedLarge === 1 &&
    resp.nextCursor === null &&
    resp.truncated === false,
);
check(
  "normalizeSearchResponse：坏/空响应降级（不抛）",
  (() => {
    const r = mod.normalizeSearchResponse(null);
    return Array.isArray(r.hits) && r.hits.length === 0 && r.total === 0 && r.nextCursor === null && r.budget.filesScanned === 0;
  })(),
);
check(
  "mergeSearchHits：追加去重 + 同会话合并片段 + 不改原数组",
  (() => {
    const first = [{ sessionId: "a", name: "A", hitCount: 1, matches: [{ entryId: "e1", role: "user", blockType: "text", snippet: "x", matchStart: 0, matchLen: 1 }] }];
    const merged = mod.mergeSearchHits(first, [
      { sessionId: "a", name: "A2", hitCount: 2, matches: [{ entryId: "e1", role: "user", blockType: "text", snippet: "x", matchStart: 0, matchLen: 1 }] },
      { sessionId: "b", name: "B", hitCount: 1, matches: [] },
    ]);
    return merged.length === 2 && merged[0].matches.length === 1 && merged[0].hitCount === 2 && merged[1].sessionId === "b" && first[0].matches.length === 1;
  })(),
);
check(
  "searchHitEntryId：取第一个非空 entryId；title-only 命中无 entryId",
  mod.searchHitEntryId({ matches: [{ entryId: null }, { entryId: "e9" }] }) === "e9" &&
    mod.searchHitEntryId({ matches: [{ entryId: null, blockType: "title" }] }) === null,
);
check(
  "searchResultMeta：truncated 是窗口下界 + hasMore/skippedLarge",
  (() => {
    const meta = mod.searchResultMeta(
      { hits: [1, 2], total: 2, truncated: true, nextCursor: "c", budget: { filesScanned: 7, skippedLarge: 2 } },
      5,
    );
    return meta.count === 5 && meta.lowerBound === true && meta.hasMore === true && meta.skippedLarge === 2 && meta.total === 2;
  })(),
);
check(
  "searchErrorKind：429 / rate_limited 单列，其余 failed",
  mod.searchErrorKind({ status: 429 }) === "rate-limited" &&
    mod.searchErrorKind({ code: "rate_limited" }) === "rate-limited" &&
    mod.searchErrorKind({ status: 500 }) === "failed" &&
    mod.searchErrorKind(null) === "failed",
);

// ---------- 高亮切分 ----------
check(
  "highlightParts：大小写不敏感全部命中 + 保留原文大小写",
  (() => {
    const parts = mod.highlightParts("Alpha beta ALPHA", "alpha");
    return parts.length === 3 && parts[0].hit && parts[0].text === "Alpha" && !parts[1].hit && parts[2].hit && parts[2].text === "ALPHA";
  })(),
);
check(
  "highlightParts：正则元字符按普通子串处理（不抛、不误当正则）",
  (() => {
    const parts = mod.highlightParts("a [x] b (y)*", "[x]");
    return parts.some((p) => p.hit && p.text === "[x]");
  })(),
);
check(
  "highlightParts：空文本 / 空 needle 降级普通片段",
  mod.highlightParts("", "x").length === 0 &&
    mod.highlightParts("abc", "  ").length === 1 &&
    mod.highlightParts("abc", "  ")[0].hit === false,
);
check(
  "snippetParts：按 matchStart/matchLen 切出前后普通段与命中段",
  (() => {
    const parts = mod.snippetParts("…xx needle yy…", 4, 6);
    return parts.length === 3 && parts[0].text === "…xx " && parts[1].hit && parts[1].text === "needle" && parts[2].text === " yy…";
  })(),
);
check(
  "snippetParts：坏偏移/越界降级整段普通文本（不越界不抛）",
  (() => {
    const bad = mod.snippetParts("abc", -1, 2);
    const overflow = mod.snippetParts("abc", 2, 99);
    return bad.length === 1 && !bad[0].hit && overflow.length === 2 && overflow[1].hit && overflow[1].text === "c";
  })(),
);

// ---------- 接线静态不变量 ----------
const stripComments = (text) =>
  String(text)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => line.replace(/\/\/.*$/, ""))
    .join("\n");
const advanced = stripComments(read("search-advanced.js"));
const highlight = stripComments(read("search-highlight.js"));
const drawer = stripComments(read("drawer.js"));
const html = read("index.html");

check(
  "接线：高级面板走 endpointPath(\"sessions-search\") + sessionsSearchQuery（不手写 /v1 路径）",
  advanced.includes('endpointPath("sessions-search")') && advanced.includes("sessionsSearchQuery(params)") && !advanced.includes("/v1/sessions/search"),
);
check(
  "接线：防抖用 SEARCH_ADVANCED_DEBOUNCE_MS + setTimeout；链号丢弃过期响应",
  advanced.includes("setTimeout(") && advanced.includes("SEARCH_ADVANCED_DEBOUNCE_MS") && advanced.includes("runChain !== chain"),
);
check(
  "接线：AbortController + signal 透传 + noRetry（429 不自动长等）",
  advanced.includes("AbortController") && advanced.includes("signal") && advanced.includes("noRetry: true") &&
    read("net.js").includes("if (signal) opts.signal = signal;") && read("net.js").includes("options.noRetry === true"),
);
check(
  "接线：错误态区分 429/rate_limited 与通用失败",
  advanced.includes("searchErrorKind") && advanced.includes('t("searchAdvanced.rateLimited"') && advanced.includes('t("searchAdvanced.failed"'),
);
check(
  "接线：加载更多按 nextCursor（loadMore 只在 nextCursor 存在时发请求）",
  advanced.includes("view.nextCursor") && advanced.includes("mergeSearchHits(view.hits, page.hits)") && advanced.includes('t("searchAdvanced.loadMore"'),
);
check(
  "接线：结果点击先 closeSearchAdvanced，再 openSession，带 entryId 时 locateEntry（history?around 既有路径）",
  /async function openHit\([\s\S]{0,260}closeSearchAdvanced\(\);[\s\S]{0,160}await openSession\(sessionId\);[\s\S]{0,160}await locateEntry\(entryId\);/.test(advanced) &&
    read("timeline.js").includes("export async function locateEntry(") &&
    read("timeline.js").includes("loadMarkNeighborhood(id)"),
);
check(
  "接线：高级弹层走 modal-focus 单入口（openModal/closeModal/registerModalCloser）",
  advanced.includes('openModal(MODAL_ID)') && advanced.includes('closeModal(MODAL_ID)') && advanced.includes("registerModalCloser(MODAL_ID, closeSearchAdvanced)"),
);
check(
  "安全渲染：高亮只用文本节点 + <mark class=\"search-hit\">，新模块无 innerHTML",
  highlight.includes("document.createTextNode") && highlight.includes('document.createElement("mark")') &&
    !advanced.includes("innerHTML") && !highlight.includes("innerHTML") && !stripComments(read("search-hits.js")).includes("innerHTML"),
);
check(
  "简单搜索：搜索态标题/工作区名高亮 + 收起副行（不展示 preview 命中）",
  drawer.includes("appendHighlightedText(name, rowTitle(row), needle)") &&
    drawer.includes("body.append(...(searching ? [name] : [name, line]))") &&
    drawer.includes("appendHighlightedText(cwd, groupName, needle)"),
);
check(
  "DOM 接线：输入先识别会话索引，再同步范围并调度搜索",
  /advancedSearchInput\(value, view.scopes, view.previousScopes\)[\s\S]{0,120}syncScopeInputs\(\);\s*scheduleSearch\(\);/.test(advanced),
);
check(
  "HTML：搜索区有「高级」入口，弹层含输入框/scope 表单（默认 title+text 勾选）",
  html.includes('id="btn-search-advanced"') &&
    html.includes('id="search-advanced-modal"') &&
    html.includes('role="dialog" aria-modal="true" aria-labelledby="search-advanced-title" hidden') &&
    html.includes('data-scope="title" checked') &&
    html.includes('data-scope="text" checked') &&
    html.includes('data-scope="id" />') &&
    html.includes('data-scope="thinking" />') &&
    html.includes('data-scope="tool" />'),
);
const requiredKeys = [
  "drawer.searchAdvanced",
  "drawer.searchAdvancedAria",
  "searchAdvanced.title",
  "searchAdvanced.placeholder",
  "searchAdvanced.close",
  "searchAdvanced.scopeLegend",
  "searchAdvanced.scope.title",
  "searchAdvanced.scope.text",
  "searchAdvanced.scope.id",
  "searchAdvanced.scope.thinking",
  "searchAdvanced.scope.tool",
  "searchAdvanced.loadMore",
  "searchAdvanced.loadingMore",
  "searchAdvanced.loading",
  "searchAdvanced.hint",
  "searchAdvanced.queryTooShort",
  "searchAdvanced.queryTooLong",
  "searchAdvanced.invalidQuery",
  "searchAdvanced.empty",
  "searchAdvanced.resultCount",
  "searchAdvanced.resultTruncated",
  "searchAdvanced.budgetSkipped",
  "searchAdvanced.failed",
  "searchAdvanced.rateLimited",
  "searchAdvanced.untitled",
];
check(
  "i18n 双表：高级搜索键齐全且两表同键",
  requiredKeys.every((key) => typeof ZH[key] === "string" && ZH[key] && typeof EN[key] === "string" && EN[key]),
);

console.log(failures ? `\nWEB-SEARCH-HITS: FAIL (${failures})` : "\nWEB-SEARCH-HITS: OK");
assert.equal(failures, 0);
process.exit(failures ? 1 : 0);
