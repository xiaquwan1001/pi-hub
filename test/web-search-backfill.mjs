#!/usr/bin/env node
/**
 * 抽屉搜索「命中工作区的会话行」有界补拉（dispatch-r2 lane W1）的离线单测。
 *
 * 背景（`docs/archive/dispatch-r2/PLAN.md` §2 L1-W1）：v0.38.2 只让**工作区汇总**参与搜索匹配
 * （`web/workspaces.js#workspaceHitGroups`），会话行仍然只过滤首屏 `FIRST_PAGE_LIMIT=40` 条 ——
 * netease 那类工作区的会话排在 rank 71 开外，于是「组头命中了、一条会话行都没有」。
 * 修法是搜索态**有界**补拉：debounce ≥250 ms → 每次一页 → 连续两页对本次 query 零新增命中即停 →
 * 「最多 5 页 / 400 条」任一先到即停 → 停了不再自动补。
 *
 * 判据全在 `web/drawer.js` 的纯函数里（`nextSearchBackfill` / `recordSearchBackfillPage` /
 * `searchRowMatches`），本文件不启服务、不启浏览器、不 spawn，node 直接 import 即可跑：
 *
 *   node test/web-search-backfill.mjs             # 判据
 *   node test/web-search-backfill.mjs --selftest  # + 阴性控制（坏样本必须判红）
 *
 * 阴性控制（`--selftest`，与 test/web-stream.mjs 同法：拷一份 web/、改源码、跑同一份断言）：
 *   1) 去掉「连续两页零新增即停」⇒ 必须红（否则「命中不再增长就停」是死判据）；
 *   2) 去掉「5 页 / 400 条」两个上限 ⇒ 必须红（否则补拉无界）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SHARED } from "../packages/web/protocol.generated.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
const WEB = fs.realpathSync(path.join(REPO, "packages", "web"));
const DRAWER = path.join(WEB, "drawer.js");
const DRAWER_SEARCH = path.join(WEB, "drawer-search.js");
const SESSIONS = path.join(WEB, "sessions.js");
const SELFTEST = process.argv.includes("--selftest");

const realSource = fs.readFileSync(DRAWER, "utf8");
// web-modules S2 拆分：搜索纯函数在 drawer-search.js（drawer.js 转出）。坏样本锚点可能落在任一文件。
const drawerSearchSource = fs.readFileSync(DRAWER_SEARCH, "utf8");
const sessionsSource = fs.readFileSync(SESSIONS, "utf8");

// ---------- 假行 ----------

/** 固定时间基（不依赖当前时刻：游标断言要比字面值）。 */
const BASE = Date.parse("2026-12-13T00:00:00.000Z");
const isoAt = (rank) => new Date(BASE - rank * 60_000).toISOString();

/**
 * 造一条 `/v1/sessions` 行：`name` 默认不含搜索词，只让用例自己给命中字段。
 * `rank` 是全局排序名次（越大越旧），决定 `updatedAt`，也是游标断言的锚。
 */
const row = (rank, extra = {}) => ({
  id: `row-${rank}`,
  name: `会话 ${rank}`,
  preview: "",
  cwd: "/w/other",
  updatedAt: isoAt(rank),
  ...extra,
});

/** 造一页 `count` 行（名次从 `fromRank` 起，逐行 +1 = 逐个更旧）。 */
const page = (fromRank, count, extra = {}) =>
  Array.from({ length: count }, (_, i) => row(fromRank + i, typeof extra === "function" ? extra(fromRank + i) : extra));

// ---------- 断言（对任意一份 drawer 模块跑同一份） ----------

/**
 * 跑全部纯函数断言。
 * @param {any} mod `web/drawer.js`（真实实现，或 --selftest 的坏实现）
 * @returns {Array<{name:string, ok:boolean, detail?:string}>}
 */
function runAssertions(mod) {
  const results = [];
  const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });

  // ---- 常量口径 ----
  check("debounce ≥ 250 ms（连续敲键期间不发请求）", mod.SEARCH_BACKFILL_DEBOUNCE_MS >= 250, `=${mod.SEARCH_BACKFILL_DEBOUNCE_MS}`);
  check("每页 100 条（与「400 条」上限相容，页/条两个上限各自可达）", mod.SEARCH_BACKFILL_PAGE_SIZE === 100, `=${mod.SEARCH_BACKFILL_PAGE_SIZE}`);
  check("页上限 = 5", mod.SEARCH_BACKFILL_MAX_PAGES === 5, `=${mod.SEARCH_BACKFILL_MAX_PAGES}`);
  check("条数上限 = 400", mod.SEARCH_BACKFILL_MAX_ROWS === 400, `=${mod.SEARCH_BACKFILL_MAX_ROWS}`);
  check("零新增判据 = 连续 2 页", mod.SEARCH_BACKFILL_ZERO_STREAK_STOP === 2, `=${mod.SEARCH_BACKFILL_ZERO_STREAK_STOP}`);
  check(
    "补拉常量全部来自生成物 SHARED.search.backfill（不各自写死）",
    mod.SEARCH_BACKFILL_DEBOUNCE_MS === SHARED.search.backfill.debounceMs &&
      mod.SEARCH_BACKFILL_PAGE_SIZE === SHARED.search.backfill.pageSize &&
      mod.SEARCH_BACKFILL_MAX_PAGES === SHARED.search.backfill.maxPages &&
      mod.SEARCH_BACKFILL_MAX_ROWS === SHARED.search.backfill.maxRows &&
      mod.SEARCH_BACKFILL_ZERO_STREAK_STOP === SHARED.search.backfill.zeroStreak,
  );

  // ---- 命中判据（唯一一份，renderDrawer 与补拉计数共用；简单入口 scope = 会话标题 + 工作区名称） ----
  check("命中：会话标题子串（大小写不敏感）", mod.searchRowMatches(row(1, { name: "Netease 同步" }), "  nEtEaSe "));
  check("不命中：正文 preview 子串不算（简单搜索不做正文搜索）", !mod.searchRowMatches(row(1, { preview: "修 netease 的抽屉" }), "netease"));
  check("命中：工作区名称（cwd 末段）子串", mod.searchRowMatches(row(1, { cwd: "/home/u/work/netease-music" }), "netease"));
  check("命中：工作区名称完整末段", mod.searchRowMatches(row(1, { cwd: "/home/u/work/netease-music" }), "Netease-Music"));
  check("不命中：仅父目录路径含词（工作区名称口径只看末段）", !mod.searchRowMatches(row(1, { name: "别的会话", cwd: "/home/u/netease/other" }), "netease"));
  check("不命中：标题与工作区名都不含", !mod.searchRowMatches(row(1, { name: "别的会话", preview: "别的预览", cwd: "/w/a" }), "netease"));
  check("不命中：正文里的附件尾注路径不再参与简单搜索",
    !mod.searchRowMatches(row(1, { preview: "这个按钮是什么\n\n[附件] /home/u/.cache/pi-hub/uploads/x.png" }), "pi-hub"));
  check("工作区名称辅助：尾斜杠/反斜杠/根目录归一",
    mod.workspaceNameOf("/home/u/work/netease/") === "netease" &&
      mod.workspaceNameOf("C:\\\\work\\\\demo") === "demo" &&
      mod.workspaceNameOf("/") === "/" &&
      mod.workspaceNameOf(null) === "");
  // 已移动/已删除工作区的旧会话（cwdExists=false）不算命中；旧服务端缺字段 = 仍按原口径。
  check("不命中：cwdExists=false 的旧工作区会话不算搜索命中（即使标题/工作区名都含词）",
    !mod.searchRowMatches(row(1, { name: "pi-hub", preview: "pi-hub", cwd: "/old/pi-hub", cwdExists: false }), "pi-hub"));
  check("兼容：缺 cwdExists 字段（旧服务端）仍按标题/工作区名命中",
    mod.searchRowMatches(row(1, { name: "pi-hub" }), "pi-hub"));
  check("空搜索词不算命中（不补拉、不过滤）", !mod.searchRowMatches(row(1, { name: "netease" }), "   "));
  check("坏行降级：null / 无字段都不抛", mod.searchRowMatches(null, "x") === false && mod.searchRowMatches({}, "x") === false);

  // ---- 进度初始值 ----
  const fresh = mod.initialSearchBackfill("netease");
  check(
    "初始进度：页/行/命中/零新增全 0、未停、游标空",
    fresh.pages === 0 && fresh.rows === 0 && fresh.hits === 0 && fresh.zeroStreak === 0 && fresh.cursor === null && fresh.stopped === false && fresh.reason === "",
    JSON.stringify(fresh),
  );
  check(
    "初始进度：可以带起链游标（换更长的搜索词从已载入窗口尾部接，不从 rank 1 重扫）",
    mod.initialSearchBackfill("netease", isoAt(340)).cursor === isoAt(340),
  );

  // ---- 该不该继续补拉 ----
  const verdict = (p) => mod.nextSearchBackfill(p);
  check("继续：刚起步 ⇒ proceed（reason=backfill）", verdict(fresh).proceed === true && verdict(fresh).reason === "backfill");
  check("不补：空搜索词 ⇒ empty-query", verdict(mod.initialSearchBackfill("   ")).proceed === false && verdict(mod.initialSearchBackfill("  ")).reason === "empty-query");
  check("不补：已停（停止后不再自动补，reason 原样保留）", (() => {
    const stopped = { ...fresh, stopped: true, reason: "row-cap" };
    const v = verdict(stopped);
    return v.proceed === false && v.reason === "row-cap";
  })());
  check("不补：连续 2 页零新增 ⇒ no-new-hits", (() => {
    const v = verdict({ ...fresh, zeroStreak: 2 });
    return v.proceed === false && v.reason === "no-new-hits";
  })());
  check("不补：已补 5 页 ⇒ page-cap", verdict({ ...fresh, pages: 5 }).reason === "page-cap");
  check("不补：已补 400 行 ⇒ row-cap", verdict({ ...fresh, rows: 400 }).reason === "row-cap");
  check("优先级：零新增先于上限（两个都到时报 no-new-hits）", verdict({ ...fresh, zeroStreak: 2, pages: 5, rows: 400 }).reason === "no-new-hits");

  // ---- 记录一页 ----
  {
    const p1 = page(41, 100, (rank) => (rank === 71 ? { name: "netease 那一条", cwd: "/w/netease" } : {}));
    const r = mod.recordSearchBackfillPage(fresh, p1, []);
    check("记录一页：页数/行数/命中数都累加", r.progress.pages === 1 && r.progress.rows === 100 && r.hits === 1 && r.progress.hits === 1, JSON.stringify({ pages: r.progress.pages, rows: r.progress.rows, hits: r.hits }));
    check("记录一页：有新增命中 ⇒ 零新增计数归零、继续", r.added === 1 && r.progress.zeroStreak === 0 && r.progress.stopped === false);
    check("记录一页：游标 = 本页最后一行的 updatedAt（分页不跳行）", r.progress.cursor === isoAt(140), `${r.progress.cursor} vs ${isoAt(140)}`);
  }
  {
    // 同一页再来一遍（服务端分页重叠 / 3 s 扫描缓存漂移）：命中行已载入 ⇒ 不算新增命中
    const p1 = page(41, 100, (rank) => (rank === 71 ? { name: "netease 那一条" } : {}));
    const knownIds = p1.map((r) => r.id);
    const r = mod.recordSearchBackfillPage(fresh, p1, knownIds);
    check("记录一页：命中行都已载入 ⇒ hits 照数、added=0、零新增 +1", r.hits === 1 && r.added === 0 && r.progress.zeroStreak === 1);
  }
  {
    const empty = mod.recordSearchBackfillPage(fresh, [], []);
    check("记录空页 ⇒ exhausted（服务端没有更早的会话了，不再发同样请求）", empty.progress.stopped === true && empty.progress.reason === "exhausted" && verdict(empty.progress).proceed === false);
  }

  // ---- 补拉链模拟：纯函数裁决 + 假服务端，证明「有界」真实成立 ----

  /**
   * 跑一条补拉链（= `sessions.js#runSearchBackfill` 的判定面）：一页一请求，
   * 直到纯函数说不补了；`served` 不够用时直接判失败（说明无界）。
   * @returns {{progress:any, fetched:number[], loadedIds:string[], reason:string}}
   */
  const simulate = (query, pages) => {
    let progress = mod.initialSearchBackfill(query);
    const fetched = [];
    const loadedIds = [];
    for (let guard = 0; guard < 50; guard++) {
      const v = verdict(progress);
      if (!v.proceed) return { progress, fetched, loadedIds, reason: v.reason };
      if (fetched.length >= pages.length) {
        // 假服务端已经喂完了，纯函数还想再拉 ⇒ 无界（坏样本会走到这里）
        return { progress, fetched, loadedIds, reason: "unbounded" };
      }
      const next = pages[fetched.length];
      fetched.push(fetched.length + 1);
      const r = mod.recordSearchBackfillPage(progress, next, loadedIds);
      progress = r.progress;
      for (const row of next) loadedIds.push(row.id);
    }
    return { progress, fetched, loadedIds, reason: "guard-exhausted" };
  };

  // 场景 1（用户报的原案）：命中行在全局 rank 71 ⇒ 补拉第 1 页里就出现，之后两页零新增即停
  {
    const hit = row(71, { id: "hit-netease", name: "netease 同步", cwd: "/w/netease" });
    const pages = [
      [...page(41, 30), hit, ...page(72, 69)],
      page(141, 100),
      page(241, 100),
      page(341, 100),
      page(441, 100),
    ];
    const s = simulate("netease", pages);
    check("场景 1：命中行（rank 71）确实被补进来", s.loadedIds.includes("hit-netease"));
    check("场景 1：连续两页零新增即停（命中页 + 2 页 = 3 次请求，不把 5 页跑满）", s.fetched.length === 3 && s.reason === "no-new-hits", `fetched=${s.fetched.length} reason=${s.reason}`);
  }
  // 场景 2：一条都不命中 ⇒ 两页就停（这是「零新增即停」的核心读数）
  {
    const s = simulate("netease", [page(41, 100), page(141, 100), page(241, 100), page(341, 100), page(441, 100)]);
    check("场景 2：全程零命中 ⇒ 只补 2 页就停（reason=no-new-hits）", s.fetched.length === 2 && s.reason === "no-new-hits", `fetched=${s.fetched.length} reason=${s.reason}`);
  }
  // 场景 3：每页都有新增命中 ⇒ 条数上限先到（4×100=400）
  {
    const hitPages = [41, 141, 241, 341, 441].map((from) => page(from, 100, (rank) => ({ name: `netease ${rank}` })));
    const s = simulate("netease", hitPages);
    check("场景 3：每页都有新命中 ⇒ 400 条上限先到（4 页停，reason=row-cap）", s.fetched.length === 4 && s.reason === "row-cap" && s.progress.rows === 400, `fetched=${s.fetched.length} rows=${s.progress.rows} reason=${s.reason}`);
  }
  // 场景 4：短页 + 每页都有命中 ⇒ 页上限先到（5 页 / 50 行）
  {
    const shortPages = [41, 51, 61, 71, 81, 91].map((from) => page(from, 10, (rank) => ({ name: `netease ${rank}` })));
    const s = simulate("netease", shortPages);
    check("场景 4：短页也跑不过 5 页（reason=page-cap）", s.fetched.length === 5 && s.reason === "page-cap", `fetched=${s.fetched.length} rows=${s.progress.rows} reason=${s.reason}`);
  }
  // 场景 5：服务端提前到底 ⇒ 空页即停
  {
    const s = simulate("netease", [page(41, 100), [], page(141, 100)]);
    check("场景 5：空页 ⇒ 停（reason=exhausted），不再发下一发", s.fetched.length === 2 && s.reason === "exhausted", `fetched=${s.fetched.length} reason=${s.reason}`);
  }
  // 场景 6：停止后反复问都不再补（停止是一次性的终态，只有新输入才起新链）
  {
    const s = simulate("netease", [page(41, 100), page(141, 100), page(241, 100)]);
    const again = [verdict(s.progress), verdict(s.progress), verdict(s.progress)];
    check("场景 6：停止后 ask 三次都不补（不再自动补拉）", again.every((v) => v.proceed === false) && s.progress.stopped === true, again.map((v) => v.reason).join("/"));
  }
  // 场景 7：清空搜索词 ⇒ 不起链（也不会有界外行为）
  {
    const s = simulate("", [page(41, 100)]);
    check("场景 7：空搜索词 ⇒ 0 次请求（reason=empty-query）", s.fetched.length === 0 && s.reason === "empty-query", `fetched=${s.fetched.length} reason=${s.reason}`);
  }

  // 场景 8：换一个更长的搜索词（窗口已载入到 rank 340）⇒ 游标从 341 接，不从 rank 41 重扫
  {
    const start = mod.initialSearchBackfill("netease-music", isoAt(340));
    const firstPage = page(341, 100, (rank) => (rank === 371 ? { name: "netease-music" } : {}));
    const r = mod.recordSearchBackfillPage(start, firstPage, []);
    check(
      "场景 8：带起链游标时第一页就从窗口尾部之后拉（rank 371 的命中不必重扫 rank 1..340）",
      start.cursor === isoAt(340) && r.added === 1 && r.progress.rows === 100 && verdict(start).proceed === true,
      `added=${r.added} rows=${r.progress.rows}`,
    );
  }

  return results;
}

// ---------- 源码不变量（只对真实源码跑一次：接线不许被搬回去） ----------

function sourceAssertions() {
  const results = [];
  const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });

  check(
    "接线：输入框每次变化都重画 + 安排补拉（scheduleSearchBackfill）",
    /addEventListener\("input",[\s\S]{0,600}scheduleSearchBackfill\(\)/.test(sessionsSource),
  );
  check(
    "接线：debounce 用的是 SEARCH_BACKFILL_DEBOUNCE_MS（不是裸数字，也不是 0）",
    /\}, SEARCH_BACKFILL_DEBOUNCE_MS\);/.test(sessionsSource),
  );
  check(
    "接线：补拉逐页发请求，不可在循环外用一次性 multi-fetch",
    /while \(chain === searchBackfillChain\)[\s\S]{0,600}olderSessionsQuery\(searchBackfill\.cursor, SEARCH_BACKFILL_PAGE_SIZE/.test(sessionsSource),
  );
  check(
    "搜索态不写回组序（sessions.js 不赋值 state.workspaceOrder）",
    !/workspaceOrder\s*(=[^=]|\+=)/.test(sessionsSource),
  );
  check(
    "搜索态不写回组序（drawer.js 仍只在 !searching 时记上一版组序）",
    /if \(!searching\) state\.workspaceOrder = visiblePaths/.test(realSource),
  );
  check(
    "命中判据只有一份：renderDrawer 走 searchRowMatches",
    /state\.sessions\.filter\(\(s\) => searchRowMatches\(s, needle\)\)/.test(realSource),
  );
  return results;
}

// ---------- 报告 ----------

function report(results) {
  let failures = 0;
  for (const r of results) {
    if (!r.ok) failures++;
    console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
  }
  return failures;
}

/**
 * 两份坏实现：锚点必须唯一（改了判据源码 ⇒ 自测先红，不会静默失效）。
 * 每一份都要「拷 web/ 后改 drawer.js」，否则 drawer.js 的相对 import 解析不到。
 */
const MUTANTS = [
  {
    name: "去掉「连续两页零新增即停」",
    edits: [
      [
        '  if (p.zeroStreak >= SEARCH_BACKFILL_ZERO_STREAK_STOP) return { proceed: false, reason: "no-new-hits" };',
        "  // 坏实现：零新增判据被移除",
      ],
    ],
  },
  {
    name: "去掉「最多 5 页 / 400 条」两个上限",
    edits: [
      ['  if (p.pages >= SEARCH_BACKFILL_MAX_PAGES) return { proceed: false, reason: "page-cap" };', "  // 坏实现：页上限被移除"],
      ['  if (p.rows >= SEARCH_BACKFILL_MAX_ROWS) return { proceed: false, reason: "row-cap" };', "  // 坏实现：条数上限被移除"],
    ],
  },
];

async function selftest(realResults) {
  const baselineFailed = realResults.filter((r) => !r.ok);
  if (baselineFailed.length) {
    console.error("[selftest] FAIL 真实实现已经是红的（自测只能证明坏样本，不修真实漂移）");
    for (const r of baselineFailed) console.error(`  - ${r.name}`);
    return 1;
  }
  let bad = 0;
  for (const [i, mutant] of MUTANTS.entries()) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `pi-hub-search-backfill-${i}-`));
    try {
      fs.cpSync(WEB, tmp, { recursive: true, filter: (src) => !src.includes(`${path.sep}dist`) });
      let source = realSource;
      let searchSource = drawerSearchSource;
      let anchorsOk = true;
      for (const [find, replace] of mutant.edits) {
        const inDrawer = source.split(find).length === 2;
        const inSearch = searchSource.split(find).length === 2;
        if (!inDrawer && !inSearch) {
          console.error(`[selftest] FAIL 坏样本锚点不唯一/不存在：${mutant.name} ← ${find}`);
          anchorsOk = false;
          break;
        }
        if (inDrawer) source = source.replace(find, replace);
        else searchSource = searchSource.replace(find, replace);
      }
      if (!anchorsOk) {
        bad++;
        continue;
      }
      fs.writeFileSync(path.join(tmp, "drawer.js"), source);
      fs.writeFileSync(path.join(tmp, "drawer-search.js"), searchSource);
      const mod = await import(pathToFileURL(path.join(tmp, "drawer.js")).href);
      const failed = runAssertions(mod).filter((r) => !r.ok);
      if (failed.length) {
        console.log(`[selftest] OK ${mutant.name} → 红（${failed.length} 条失败：${failed.map((r) => r.name).slice(0, 3).join(" / ")}）`);
      } else {
        console.error(`[selftest] FAIL ${mutant.name} → 仍绿（坏实现没被断言抓住）`);
        bad++;
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  if (bad) return 1;
  console.log(`[selftest] OK ${MUTANTS.length} 类坏实现全部必红`);
  return 0;
}

// ---------- 主流程 ----------

const mod = await import(pathToFileURL(DRAWER).href);
const results = [...runAssertions(mod), ...sourceAssertions()];
const failures = report(results);
const total = results.length;
console.log(`断言 ${total} 条${total >= 30 ? "（≥30）" : "（<30：判据被删了？）"}`);

if (SELFTEST) {
  const rc = await selftest(runAssertions(mod));
  process.exit(rc === 0 && failures === 0 && total >= 30 ? 0 : 1);
}

if (total < 30) {
  console.error(`\nWEB-SEARCH-BACKFILL: FAIL（断言 ${total} 条 < 30）`);
  process.exit(1);
}
console.log(failures ? `\nWEB-SEARCH-BACKFILL: FAIL (${failures})` : "\nWEB-SEARCH-BACKFILL: OK");
assert.equal(failures, 0);
process.exit(failures ? 1 : 0);
