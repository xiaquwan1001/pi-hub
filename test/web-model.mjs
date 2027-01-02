#!/usr/bin/env node
// web/model.js 的单测：工具卡片状态文案 / 时长格式 / 参数文本 / 历史消息 → 渲染项。
// 重点：toolResult 行必须按 toolCallId 并回工具卡片（否则重开会话后 bash 卡片只有「完成」、
// 展开没内容、也没有耗时）。
import {
  FIRST_PAGE_LIMIT,
  compareVersionText,
  displayPathLabel,
  firstRunGuide,
  hasOlderSessions,
  jumpControlsVisibility,
  collapseRunVisibility,
  lastTurnItems,
  workspaceIsInactive,
  inactiveSectionTitle,
  inactiveMenuLabel,
  inactiveWorkspaceGroups,
  foldOpenFor,
  formatContextWindow,
  formatDuration,
  formatTokens,
  formatTurnSeconds,
  groupCollapsedText,
  groupProcessBlocks,
  guessHome,
  historyCacheExpired,
  historyCacheKey,
  historyPageQuery,
  historyToItems,
  lastSessionCursor,
  matchModelValue,
  menuPlacement,
  mergeNewestPage,
  mergeOlderPage,
  mergeSessionPages,
  normalizeFontScale,
  normalizeOrigin,
  normalizeTheme,
  oldestEntryId,
  olderSessionsQuery,
  rawEntryId,
  removeSessionRow,
  SESSION_DELETED_NOTE,
  modelValueCandidates,
  parseCollapsedGroups,
  parseProcessFolded,
  PEEK_NOTE_DESKTOP,
  PEEK_NOTE_IDLE,
  PEEK_NOTE_OWNER_UNAVAILABLE,
  PEEK_NOTE_VIEWER,
  peekState,
  pickSessionModel,
  processFoldLabel,
  processGroupHeaderLabel,
  processGroupLabel,
  sessionTitle, sessionTitleFull, sessionTitleSnippet, firstUserTextFromItems, draftSessionTitle, mergeTopbarRow, shellSubtitleHidden, thinkingChipChoices,
  sessionRuntimeStatus, sessionRuntimeView,
  setProcessFolded,
  shouldAutoCheckUpdate,
  updateDecision,
  terminationNotice,
  shouldRelocate,
  speechText,
  fontScaleZoom,
  formatUptime,
  releaseView,
  normalizeWorkspacePath,
  sortWorkspaceGroups,
  WORKSPACE_SORT_MODES,
  DEFAULT_WORKSPACE_SORT,
  workspaceSortModeOf,
  nextWorkspaceSortMode,
  workspaceSortLabel,
  workspaceSortShortLabel,
  touchRecentWorkspace,
  touchRecentSession,
  applyFrozenWorkspaceOrder,
  orderInteractionGroupRows,
  rowIsActive,
  compareWorkspaceGroupsBy,
  statsUsageRows,
  thinkingLevelLabel,
  toggleCollapsedGroup,
  blocksToItems,
  orderBlocks,
  pairTools,
  newestUnreadIdsByWorkspace,
  sessionIndicator,
  FULL_MAX_ENTRIES,
  PROGRESS_WINDOW_MAX_PX,
  PROGRESS_WINDOW_MAX_PX_TICKS,
  PROGRESS_WINDOW_MIN_PX,
  fullFetchAllowed,
  historyAroundQuery,
  oldestJumpPlan,
  progressWindowMaxPx,
  windowBoxPx,
  markRatio,
  markSeekIndex,
  markWindow,
  progressHitTest,
  progressPreviewText,
  insertSessionRow,
  lineageBadge,
  lineageChildRestText,
  lineageCrumbText,
  lineageCrumbs,
  newRowBadge,
  notifyTagOf,
  shortSessionId,
  progressScrollTop,
  progressTickMarks,
  resolveMarkItemIndex,
  turnTails,
  toolInputText,
  toolStateText,
  turnModelLabel,
  turnUsageText,
  turnAggregateUsageText,
  turnUsageLine,
  turnUsageStats,
  turnStatsUsageRows,
  usageContextWindow,
  usageStatRows,
  usageActionTarget,
  updateBannerView,
  updateNoticeText,
  usageLines,
  usagePieLitCount,
  workspaceHeader,
  workspacePreviewLimit,
  liveMessageKey,
  mergeStreamText,
  planReplayText,
  parseNativeSlash,
  nativeSlashRoute,
  slashCandidates,
  slashArgumentCandidates,
  slashCompletionAt,
  slashSourceLabel,
  planSlashSend,
  defaultModelOptionLabel,
  defaultThinkingOptionLabel,
  modelOptionValue,
  resolveDefaultModel,
  thinkingOptionValue,
  uiNotifyToastText,
  applyUiNotify,
} from "../packages/web/model.js";
import { sessionResumeInfoText } from "../packages/web/model-format.js";
import { isRecoveredTermination } from "../packages/web/model-blocks.js";
import {
  AUTO_LOAD_COOLDOWN_MS,
  AUTO_LOAD_TOP_PX,
  generatingLabel,
  userBubbleCollapsed,
  touchTargetMin,
  TOUCH_TARGET_MIN_PX,
  TOUCH_TARGET_MIN_DP,
  messageMenuActions,
  groupHasOlderSessions,
  groupOlderLabel,
  groupPageOf,
  sessionPreview,
  SESSION_EXPAND_STEP,
  rewindTurnInfo,
  searchClearVisible,
  setGroupPage,
  shouldAutoLoadOlder,
  turnActionRewindLabel,
  turnGroupAuto,
  jumpDirectionAfter,
  viewportInExpandedProcessMiddle,
} from "../packages/web/model-view.js";
import { compensationFor, foldGrowthTrusted, followGateTransition, readAnchorAction } from "../packages/web/scroll-anchor.js";
import {
  dequeuePlan,
  normalizeQueueFrame,
  queueCount,
  queueRows,
  stripQueuedAttachments,
  recordQueuedAttachments,
  queuedAttachmentSnapshot,
  dropQueuedAttachments,
  state as stateMod,
  IMAGE_MAX_EDGE,
  IMAGE_QUALITY,
} from "../packages/web/state.js";
import {
  abortPlan,
  applyQueueSnapshot,
  dragPlan,
  movePlan,
  queueItemsOf,
  queueMoveRequestBody,
  queueSupportsReorder,
  reconcileQueuedAttachments,
  sourceBadgeOf,
  toggleKindPlan,
  toggleKindTarget,
} from "../packages/web/model-queue.js";
import {
  TIER_COLD_DAYS,
  TIER_WARM_DAYS,
  WORKSPACE_PAGE_SIZE,
  WORKSPACE_TIER_DORMANT_30D,
  WORKSPACE_TIER_DORMANT_7D,
  WORKSPACE_TIER_RECENT,
  workspaceHitGroups,
  workspaceIsDormant,
  workspaceOnlyGroups,
  workspacePageSlice,
  workspaceHotZone,
  workspaceTier,
} from "../packages/web/workspaces.js";
// platform-intent-r1 B-5/B-8：附件点击分派与桌面快捷键匹配的模型层纯函数（叶子模块，不转出 model.js：800 行门）。
import {
  attachmentTapAction,
  ATTACHMENT_TAP_ACTIONS,
  attachmentQuota,
  planAttachmentAdds,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS,
  MAX_IMAGE_ATTACHMENTS,
} from "../packages/web/model-attachments.js";
import { SHARED } from "../packages/web/protocol.generated.js";
import { AUTO_READ_STORE_KEY, encodeAutoReadPref, shouldAutoRead } from "../packages/web/model-speech.js";
import { DRAFT_MAX_ENTRIES, DRAFTS_INDEX_STORE_KEY, capDraftKeys, decodeDrafts, encodeDrafts } from "../packages/web/model-drafts.js";
import { findFileRefs, fileKindOf } from "../packages/web/model-filelinks.js";
import { codeBlockCopy } from "../packages/web/markdown.js";
import { SHARE_CARD_MAX_CHARS, shareCardExcerpt, shareCardLayout, shareCardModel } from "../packages/web/model-share-card.js";
import {
  buildTurnShareMarkdown,
  shareHeadingTitle,
  shareLineFor,
  shareLinesForItem,
  shareLinesForRawMessage,
  shareToolSummary,
  shareTurnMarkdown,
  turnUsageDetail,
} from "../packages/web/selection-model.js";
import { allReadAt } from "../packages/web/model-status.js";
import { hotkeyAction, HOTKEY_ACTIONS } from "../packages/web/model-hotkeys.js";
import { planInlineEdit, planInlineSubmit } from "../packages/web/rewind-pending.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SELFTEST = process.argv.includes("--selftest");
/**
 * selftest 把 model-view.js / state.js 的改坏副本单拷进临时目录 import 时，
 * 它们现在 import `./protocol-path.js`（端点路径生成契约表，v0.57.1 endpointPath 重构）⇒
 * 副本目录里必须带上它和它的数据源 `protocol.generated.js`，否则解析失败（ERR_MODULE_NOT_FOUND）。
 */
const stageEndpointDeps = (dir) => {
  // suite-decouple-ui-i18n-r1：协议端点表与 i18n 运行时都是单拷模块的传递依赖（state.js / model-view.js /
  // protocol-path.js 都 import `i18n.js`，后者再 import 两张键表与它们的教程数据叶子），必须一起搬。
  const deps = [
    "protocol-path.js",
    "protocol.generated.js",
    "i18n.js",
    "i18n.zh-CN.js",
    "i18n.en.js",
    "platform.js",
    "platform-locale.js",
    "platform-share.js",
    "platform-shell.js",
    "platform-observe.js",
    "platform-sw.js",
    "platform-viewport.js",
    "locale-format.js",
    // dual-client-align-r2 w2：model-view.js import model-format.js；markdown.js import model-filelinks.js
    "model-format.js",
    "model-session-resume.js",
    "model-filelinks.js",
    "model-status.js",
    "workspaces.js",
  ];
  for (const dep of deps) {
    fs.copyFileSync(path.join(HERE, "..", "packages", "web", dep), path.join(dir, dep));
  }
  fs.mkdirSync(path.join(dir, "i18n"), { recursive: true });
  // 复制全部 i18n 片段（新增片段无需再手改本清单；peer 并发新增片段也不会让 selftest 找不到模块）。
  for (const dep of fs.readdirSync(path.join(HERE, "..", "packages", "web", "i18n")).filter((name) => name.endsWith(".js"))) {
    fs.copyFileSync(path.join(HERE, "..", "packages", "web", "i18n", dep), path.join(dir, "i18n", dep));
  }
};
/**
 * selection-model.js 的 selftest 坏样本副本需要它的传递依赖（import ./model.js + ./i18n.js）：
 * model.js 再转出/导入 model-* 与 workspaces（都在 web 根，逐个单拷）。
 */
const stageSelectionModelDeps = (dir) => {
  stageEndpointDeps(dir);
  for (const dep of ["model.js", "model-select.js", "model-blocks.js", "model-view.js", "model-update.js", "model-delete.js"]) {
    fs.copyFileSync(path.join(HERE, "..", "packages", "web", dep), path.join(dir, dep));
  }
};

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

/**
 * `removeSessionRow` 的三态断言（dispatch-r7 W1：`session_deleted` 帧的摘行口径）。
 * 同一份断言既跑真实现，也在 `--selftest` 里跑旧形状（见文件末尾的阴性控制）。
 * @param {(sessions:any, id:any, sessionTotal?:any)=>{sessions:any[],sessionTotal:number,removed:boolean}} remove
 * @param {(name:string, ok:boolean, detail?:string)=>void} sink
 */
function removeRowChecks(remove, sink) {
  const rows = [
    { id: "s-del-a", updatedAt: "2026-12-14T10:00:00.000Z" },
    { id: "s-del-mid", updatedAt: "2026-12-14T09:00:00.000Z" },
    { id: "s-del-b", updatedAt: "2026-12-14T08:00:00.000Z" },
  ];
  const hit = remove(rows, "s-del-mid", 3);
  sink(
    "removeSessionRow：命中 ⇒ 新数组摘掉那一行，其余行顺序/对象引用都不动",
    hit.removed === true
      && hit.sessions.length === 2
      && hit.sessions[0] === rows[0]
      && hit.sessions[1] === rows[2]
      && rows.length === 3,
    `length=${hit.sessions?.length}`,
  );
  sink("removeSessionRow：命中 ⇒ sessionTotal 同步减 1（「加载更早（n/total）」不偏）", hit.sessionTotal === 2, `total=${hit.sessionTotal}`);
  const miss = remove(rows, "s-del-none", 3);
  sink(
    "removeSessionRow：不命中 ⇒ 逐字返回入参同一实例（重复广播不许越减）",
    miss.removed === false && miss.sessions === rows && miss.sessionTotal === 3,
    `same=${miss.sessions === rows} total=${miss.sessionTotal}`,
  );
  const replay = remove(hit.sessions, "s-del-mid", hit.sessionTotal);
  sink("removeSessionRow：命中后重放同一帧 ⇒ 列表/计数都不再动", replay.removed === false && replay.sessions === hit.sessions && replay.sessionTotal === 2);
  sink(
    "removeSessionRow：坏入参不抛（null 列表 / 空 id / 缺计数按已载入行数兜底）",
    (() => {
      const nul = remove(null, "x", 0);
      const emptyId = remove(rows, "", 3);
      const noTotal = remove(rows, "s-del-a");
      return nul.sessions?.length === 0
        && nul.removed === false
        && emptyId.sessions === rows
        && emptyId.removed === false
        && noTotal.removed === true
        && noTotal.sessionTotal === rows.length - 1;
    })(),
  );
  sink("removeSessionRow：计数下限 0（total 已是 0 时不会变负）", remove(rows, "s-del-a", 0).sessionTotal === 0);
}

// ---------- 「↑ 最早 / ↓ 最新」双键显隐（X18；android 0.52.0 同表） ----------
/** 同一份断言跑真实现与 `--selftest` 的旧形状。 */
function runJumpControlsChecks(fn, sink) {
  const vis = (following, atBottom, direction) => fn({ following, atBottom, direction });
  sink(
    "上滚（older）离开贴底 ⇒ 只弹「↑ 最早」，不弹「↓ 最新」",
    vis(false, false, "older").showOldest === true && vis(false, false, "older").showLatest === false,
  );
  sink(
    "下滚（newer）离开贴底 ⇒ 只弹「↓ 最新」，不弹「↑ 最早」",
    vis(false, false, "newer").showOldest === false && vis(false, false, "newer").showLatest === true,
  );
  sink(
    "未滚过（none）⇒ 两键都收起",
    vis(false, false, "none").showOldest === false && vis(false, false, "none").showLatest === false,
  );
  sink(
    "贴底 / 跟随中（atBottom 或 following）⇒ 两键都收起（方向再匹配也不弹）",
    vis(false, true, "older").showOldest === false && vis(true, false, "newer").showLatest === false
      && vis(true, true, "older").showOldest === false && vis(true, true, "newer").showLatest === false,
  );
  sink(
    "坏入参不抛（无参 / null / 未知方向 / 缺字段）",
    fn().showOldest === false && fn().showLatest === false && fn(null).showLatest === false
      && vis(false, false, "bogus").showOldest === false && vis(false, false, undefined).showLatest === false,
  );
}

/** 滚动方向推演：只有真的动了才改方向（被动 scroll / 程序化纠正保持原方向）。 */
function runJumpDirectionChecks(fn, sink) {
  sink("往上滚（scrollTop 变小）⇒ older", fn(160, 100, "newer") === "older");
  sink("往下滚（scrollTop 变大）⇒ newer", fn(100, 160, "none") === "newer");
  sink(
    "没动（|Δ|≤2：内容增长/程序化纠正）⇒ 保持原方向",
    fn(100, 102, "older") === "older" && fn(100, 98, "newer") === "newer" && fn(100, 100, "none") === "none",
  );
  sink(
    "坏入参不抛（NaN / undefined / 未知原方向）",
    fn(NaN, 10, "older") === "none" && fn(0, 10, "bogus") === "newer" && fn(0, 0, "bogus") === "none",
  );
}

/** 视野是否落在展开过程组中部（组头/组尾都在视口外）—— android `ProcessViewport.kt` 同表。 */
function runViewportMiddleChecks(fn, sink) {
  const keys = new Set(["g1"]);
  sink(
    "展开组两端都在视口外（组头在顶上方、组尾在底下方）⇒ 视野在过程中部",
    fn({ expandedKeys: keys, visible: [{ key: "g1", offsetPx: -50, sizePx: 500 }], viewportStartOffset: 0, viewportEndOffset: 400 }) === true,
  );
  sink(
    "组头在视口内或组尾在视口内（贴边也不算）⇒ 未在过程中部",
    fn({ expandedKeys: keys, visible: [{ key: "g1", offsetPx: 0, sizePx: 500 }], viewportStartOffset: 0, viewportEndOffset: 400 }) === false
      && fn({ expandedKeys: keys, visible: [{ key: "g1", offsetPx: -50, sizePx: 450 }], viewportStartOffset: 0, viewportEndOffset: 400 }) === false,
  );
  sink(
    "未展开 / 覆盖整屏的不是展开组 / 空清单 ⇒ 未在过程中部",
    fn({ expandedKeys: [], visible: [{ key: "g1", offsetPx: -50, sizePx: 900 }], viewportStartOffset: 0, viewportEndOffset: 400 }) === false
      && fn({ expandedKeys: keys, visible: [{ key: "g2", offsetPx: -50, sizePx: 900 }], viewportStartOffset: 0, viewportEndOffset: 400 }) === false
      && fn({ expandedKeys: keys, visible: [], viewportStartOffset: 0, viewportEndOffset: 400 }) === false,
  );
  sink(
    "坏入参不抛（无参 / null / NaN 几何或视口）",
    fn() === false && fn(null) === false
      && fn({ expandedKeys: keys, visible: [{ key: "g1", offsetPx: NaN, sizePx: 900 }], viewportStartOffset: 0, viewportEndOffset: 400 }) === false
      && fn({ expandedKeys: keys, visible: [{ key: "g1", offsetPx: -50, sizePx: 900 }], viewportStartOffset: NaN, viewportEndOffset: 400 }) === false,
  );
}

runJumpControlsChecks(jumpControlsVisibility, check);
runJumpDirectionChecks(jumpDirectionAfter, check);
runViewportMiddleChecks(viewportInExpandedProcessMiddle, check);

check("formatDuration 毫秒档", formatDuration(320) === "320ms");
check("formatDuration 秒档", formatDuration(2400) === "2.4s");
check("formatDuration 分钟档", formatDuration(65_000) === "1m05s");
check("formatDuration 非法值给空串", formatDuration(undefined) === "" && formatDuration(-1) === "");

// ---------- 工具状态 ----------
check("完成 + 耗时有时间", toolStateText({ state: "done", durationMs: 12_300 }) === "完成 · 12.3s");
check("完成但无耗时不编造时间", toolStateText({ state: "done", durationMs: null }) === "完成");
check("失败带耗时", toolStateText({ state: "done", durationMs: 45, isError: true }) === "失败 · 45ms");
check(
  "工具卡执行中带已跑时长",
  toolStateText({ state: "running", startedAt: 1_000_000 }, 1_002_500) === "执行中… 2.5s",
);
check("排队中", toolStateText({ state: "queued" }) === "排队中");

// ---------- 参数文本 ----------
check("bash 单键 command 直接给命令", toolInputText({ args: { command: "ls -la" } }) === "ls -la");
check(
  "多键参数给 JSON",
  toolInputText({ args: { path: "/tmp/a", limit: 10 } }) === JSON.stringify({ path: "/tmp/a", limit: 10 }, null, 2),
);
check("字符串参数原样", toolInputText({ args: "hello" }) === "hello");
check("无参数空串", toolInputText({}) === "");

// ---------- 会话模型 → option 匹配 ----------
// `/v1/sessions` 历史行的 model 是裸 id（`model_change.modelId`），而 `#model-select` 的
// option value 是 `provider/id`；以前直接拿裸 id 比 value ⇒ 静默不命中 ⇒ 停在「模型…」（缺陷 2）。
const OPTIONS = ["deepseek/deepseek-flash", "custom.ustc-pool/ustc-dsf", "custom.ustc-pool/ustc-glm"];
check("裸 id 的候选就是它自己", JSON.stringify(modelValueCandidates("ustc-dsf")) === JSON.stringify(["ustc-dsf"]));
check(
  "对象形态先给 provider/id 再给裸 id",
  JSON.stringify(modelValueCandidates({ provider: "custom.ustc-pool", id: "ustc-dsf" })) ===
    JSON.stringify(["custom.ustc-pool/ustc-dsf", "ustc-dsf"]),
);
check("空模型没候选", modelValueCandidates(null).length === 0 && modelValueCandidates("").length === 0);
check("裸 id 按 id 部分命中 option", matchModelValue(OPTIONS, "ustc-dsf") === "custom.ustc-pool/ustc-dsf");
check(
  "对象精确命中（不看 provider 里的点）",
  matchModelValue(OPTIONS, { provider: "custom.ustc-pool", id: "ustc-glm" }) === "custom.ustc-pool/ustc-glm",
);
check("列表外的裸 id 返回 null（调用方画「不在列表」项）", matchModelValue(OPTIONS, "gpt-9") === null);
check("同名异后端不回填成原来的模型", matchModelValue(["old/group/m"], { provider: "new", id: "group/m" }) === null);
check("裸 id 有歧义不猜 provider", matchModelValue(["p/m", "q/m"], "m") === null);
check("完整 provider 和含斜线的 id 精确匹配", matchModelValue(["p/m", "q/group/m"], "q/group/m") === "q/group/m");
check("空模型不误命中", matchModelValue(OPTIONS, null) === null && matchModelValue(OPTIONS, "") === null);

// ---------- 历史 → 渲染项 ----------
const messages = [
  { role: "user", text: "hi", ts: "t0" },
  {
    role: "assistant",
    text: "",
    thinking: "想一想",
    toolCalls: [
      { id: "c1", name: "bash", args: { command: "sleep 3" } },
      { id: "c2", name: "read", args: { path: "/x" } },
    ],
    model: "ustc-dsf",
    ts: "t1",
  },
  { role: "toolResult", toolName: "bash", toolCallId: "c1", text: "done", isError: true, durationMs: 3100 },
  { role: "toolResult", toolName: "read", toolCallId: "c2", text: "file body", isError: false, durationMs: 12 },
  { role: "assistant", text: "总结", thinking: "", ts: "t2" },
];

const items = historyToItems(messages);
check("用户消息保留", items[0]?.role === "user" && items[0]?.text === "hi");
check("助手轮次保留思考", items[1]?.thinking === "想一想");
check("工具顺序保留", items[1]?.toolOrder.join(",") === "c1,c2");

const bash = items[1]?.tools.get("c1");
check("toolResult 按 id 并回卡片（输出可见）", bash?.preview === "done");
check("toolResult 的耗时并回卡片", bash?.durationMs === 3100);
check("toolResult 的失败标记并回卡片", bash?.isError === true);
check("卡片状态文案带耗时", bash && toolStateText(bash) === "失败 · 3.1s");
check("卡片展开后能看到命令", bash && toolInputText(bash) === "sleep 3");

const read = items[1]?.tools.get("c2");
check("第二个工具各自并回自己的结果", read?.preview === "file body" && read?.isError === false);
check("第二条消息的思考为空串", items[2]?.thinking === "");

// 找不到宿主卡片的结果行：丢弃，不新增假消息
const orphan = historyToItems([{ role: "toolResult", toolCallId: "zzz", text: "x" }]);
check("孤立 toolResult 不产生消息", orphan.length === 0);

// 旧格式（role tool）也认
const legacy = historyToItems([
  { role: "assistant", toolCalls: [{ id: "k", name: "bash", args: {} }] },
  { role: "tool", toolCallId: "k", text: "old" },
]);
check("role=tool 的旧格式也能并回", legacy[0]?.tools.get("k")?.preview === "old");

// 空历史
check("空历史给空数组", historyToItems(undefined).length === 0);

// ---------- 会话标题（name 优先 → 首次用户侧发言摘要 → 占位；不再用 cwd/短 id） ----------
check("有 name 就用 name（自定义名优先于 preview）", sessionTitle({ name: "修路由", preview: "第一句用户消息", cwd: "/home/me/x" }) === "修路由");
check("没 name 用 preview 首行摘要（不再用 cwd 目录名）", sessionTitle({ preview: "帮我修一下路由", cwd: "/home/me/pi-hub-suite/" }) === "帮我修一下路由");
check(
  "没 name 用 firstUserText，并截断到 16 字（含省略号）",
  sessionTitle({ firstUserText: "一二三四五六七八九十一二三四五六七八九十" }) === "一二三四五六七八九十一二三四五…",
);
check("首行 + 压空白 + 去插件标签", sessionTitleSnippet("\n【pi:handoff:kickoff】 # 重构路由\n第二行") === "# 重构路由");
check("items 首条用户发言兜底（跳过 custom_message）", firstUserTextFromItems([{ role: "user", messageType: "custom_message", text: "注入" }, { role: "user", text: "真正第一句" }]) === "真正第一句");
check("sessionTitle fallbackText 参数生效", sessionTitle({}, "来自 items 的第一句") === "来自 items 的第一句");
check("sessionTitleFull 给完整首行（hover 用）", sessionTitleFull({ preview: "很长很长的一句话\n第二行" }) === "很长很长的一句话");
check(
  "没 name 没发言 不再用短 id / cwd（空会话保持占位）",
  sessionTitle({ cwd: "/home/me/pi-hub-suite/", sessionId: "01a248f5-eb99-767c-a52b-a39162540514" }) === "pi hub",
);
check("全空给默认标题", sessionTitle(null) === "pi hub");
// 新会话草稿（还没建会话）标题必须跟着草稿工作区走（0.88.0 回归：点 ＋ 后标题一直是 pi hub）。
check("草稿标题：有工作区用工作区名（cwd 末段，含尾斜杠）", draftSessionTitle("/home/me/lobcorp-remake-rs/") === "lobcorp-remake-rs");
check("草稿标题：根目录保留 /", draftSessionTitle("/") === "/");
check("草稿标题：无工作区回落占位 pi hub", draftSessionTitle("") === "pi hub" && draftSessionTitle(null) === "pi hub");

// ---------- 顶栏会话运行态（不把未运行当运行中；连接状态另属 #conn-dot） ----------
check("运行态：streaming ⇒ generating", sessionRuntimeStatus({ streaming: true }) === "generating");
check("运行态：live 行 running ⇒ generating", sessionRuntimeStatus({ row: { live: true, status: "running" } }) === "generating");
check("运行态：live idle ⇒ idle", sessionRuntimeStatus({ row: { live: true, status: "idle", liveness: "inactive" } }) === "idle");
check("运行态：live parked ⇒ parked", sessionRuntimeStatus({ row: { live: true, status: "idle", liveness: "parked" } }) === "parked");
check("运行态：非 live 无写者 ⇒ notRunning（不得绿点）", sessionRuntimeStatus({ row: { live: false, status: "idle" } }) === "notRunning");
check("运行态：只读 viewer/桌面 owner 有活写者", sessionRuntimeStatus({ peek: { live: false, viewer: { alive: true, mode: "viewer" } } }) === "viewer" && sessionRuntimeStatus({ peek: { live: false, viewer: { alive: true, mode: "owner" } } }) === "desktop");
check("运行态：非 live + inactive ⇒ inactive", sessionRuntimeStatus({ row: { live: false, inactive: true } }) === "inactive");
check("运行态：ownerUnavailable ⇒ ownerUnavailable（不落 idle/notRunning）", sessionRuntimeStatus({ peek: { live: false, ownerUnavailable: true } }) === "ownerUnavailable" && sessionRuntimeView({ peek: { live: false, ownerUnavailable: true } }).text === "归属未知" && sessionRuntimeView({ peek: { live: false, ownerUnavailable: true } }).state !== "notRunning");
check("运行态视图 dot class：未运行=off/生成中=running/空闲=idle", sessionRuntimeView({ row: { live: false } }).dotClass === "dot off" && sessionRuntimeView({ streaming: true }).dotClass === "dot running" && sessionRuntimeView({ row: { live: true, status: "idle" } }).dotClass === "dot idle");
check("运行态文案：未运行/生成中/空闲/待唤醒走 i18n 键表", sessionRuntimeView({ row: { live: false } }).text === "未运行" && sessionRuntimeView({ streaming: true }).text === "生成中" && sessionRuntimeView({ row: { live: true, status: "idle" } }).text === "空闲" && sessionRuntimeView({ row: { live: true, status: "idle", liveness: "parked" } }).text === "待唤醒");

// ---------- FIX-B：顶栏标题合并 / 薄壳空闲副行 / 推理强度 chips ----------
check("mergeTopbarRow：live 行 name/preview 为 null 不盖掉列表行会话名（顶栏与抽屉标题一致）",
  mergeTopbarRow({ id: "s1", name: "UI 对齐基准会话", preview: "首条消息" }, { id: "s1", name: null, preview: null, live: true, status: "idle" }).name === "UI 对齐基准会话" &&
    mergeTopbarRow({ id: "s1", name: "UI 对齐基准会话", preview: "首条消息" }, { id: "s1", name: null, preview: null, live: true }).preview === "首条消息" &&
    mergeTopbarRow({ id: "s1" }, { id: "s1", live: true, status: "running" }).live === true &&
    sessionTitle(mergeTopbarRow({ name: "UI 对齐基准会话", preview: "请帮我检查项目结构" }, { name: null })) === "UI 对齐基准会话");
check("mergeTopbarRow 不回退 0.93.10：无会话名时索引+追问取本轮追问",
  sessionTitle(mergeTopbarRow({ name: null, preview: "title: 旧标题\npi --session 3aa59bb2-f989-423d-9969-fd66996988ac\n请继续" }, { name: null })) === "请继续");
check("shellSubtitleHidden：仅薄壳 idle/无会话草稿隐藏；忙碌与浏览器不隐藏",
  shellSubtitleHidden({ shell: true, hasSession: true, runtimeState: "idle" }) === true &&
    shellSubtitleHidden({ shell: true, hasSession: false }) === true &&
    shellSubtitleHidden({ shell: true, hasSession: true, runtimeState: "generating" }) === false &&
    shellSubtitleHidden({ shell: true, hasSession: true, runtimeState: "parked" }) === false &&
    shellSubtitleHidden({ shell: false, hasSession: true, runtimeState: "idle" }) === false);
check("thinkingChipChoices：保留可选档位与当前选中态（会话含默认档位也落具体 chip；草稿高亮默认档位）",
  JSON.stringify(thinkingChipChoices(["off", "low", "medium", "high"], "medium", { hasSession: true, defaultLevel: "medium" })) === JSON.stringify({ levels: ["off", "low", "medium", "high"], selected: "medium" }) &&
    JSON.stringify(thinkingChipChoices(["off", "low", "medium", "high"], "", { hasSession: false, defaultLevel: "low" })) === JSON.stringify({ levels: ["off", "low", "medium", "high"], selected: "low" }) &&
    JSON.stringify(thinkingChipChoices(["off", "low"], "high", { hasSession: true, defaultLevel: "low" })) === JSON.stringify({ levels: ["off", "low", "high"], selected: "high" }));

// ---------- 复制会话索引：可选单行标题（12 个汉字宽）+ 完整恢复命令 ----------
const resumeText = sessionResumeInfoText({
  id: "3aa59bb2-f989-423d-9969-fd66996988ac",
  title: "你负责接手 pi --session previous",
  cwd: "/tmp/project",
  file: "session.jsonl",
  messages: 17,
  model: "ustc-dsf",
  updatedAt: "2026-12-22T20:00:00.000Z",
});
check(
  "resume 标题在前，完整命令独占第二行，不附带其他字段",
  resumeText === "title: 你负责接手 pi --session…\npi --session 3aa59bb2-f989-423d-9969-fd66996988ac",
  JSON.stringify(resumeText),
);
const resumeWithTitle = (title) => sessionResumeInfoText({ id: "s-1", title });
check("resume 无 id 不生成索引", sessionResumeInfoText({ title: "a" }) === "");
check("resume 缺失或空白标题只留命令", resumeWithTitle() === "pi --session s-1" && resumeWithTitle(" \n\t ") === "pi --session s-1");
check("resume 标题空白压成一行", resumeWithTitle("  a\n\t b  ") === "title: a b\npi --session s-1");
const twelveHan = "一二三四五六七八九十甲乙";
check("resume 恰好 12 个汉字不截断", resumeWithTitle(twelveHan) === `title: ${twelveHan}\npi --session s-1`);
check("resume 超长标题保留 12 个汉字再加省略号", resumeWithTitle(twelveHan + "丙") === `title: ${twelveHan}…\npi --session s-1`);
check("resume 纯 ASCII 保留 24 个字符", resumeWithTitle("abcdefghijklmnopqrstuvwxyz") === "title: abcdefghijklmnopqrstuvwx…\npi --session s-1");
check("resume 不拆分组合 emoji 和扩展汉字", resumeWithTitle("一二三四五六七八九十𠀀👩‍💻继续") === "title: 一二三四五六七八九十𠀀👩‍💻…\npi --session s-1");

{
  const id = "3aa59bb2-f989-423d-9969-fd66996988ac";
  const command = "pi --session " + id;
  const subject = "插件会自动…";
  const index = "title: " + subject + "\n" + command;
  const nested = "title: title: " + index;
  const copy = (title) => sessionResumeInfoText({ id, title });
  check("索引再复制：三层旧标签归一，重复复制不再挤掉标题", copy(nested) === index && copy(copy(index)) === index);
  check("只有标题行时，复制不再套标签，显示仍保留原文", copy("title: title: " + subject) === index &&
    copy("title: " + subject) === index && sessionTitleSnippet("title: 主题") === "title: 主题");
  check("索引再复制：短标题不带入旧命令，空标题不把旧命令当标题", copy(copy("短")) === copy("短") && copy(command) === command);
  check("索引折成一行后另起一行追问，标题与再复制都取本轮追问", ["", " ", "\n", "\r\n"].every((gap) => {
    const preview = "title: 短" + gap + command + "\n请继续";
    return copy(preview) === copy("请继续") && sessionTitle({ preview }) === "请继续" && sessionTitleFull({ preview }) === "请继续";
  }));
  check("先还原标题再按字素截断，12 字后的省略号不累加", copy(copy(twelveHan + "丙")) === copy(twelveHan + "丙"));
  check("首条消息只有完整索引时，摘要和悬浮标题取索引标题", [nested, nested.replace("\n", "\r\n"), command + "\ntitle: " + subject]
    .every((preview) => sessionTitle({ preview }) === subject && sessionTitleFull({ firstUserText: preview }) === subject));
  check("首条消息是索引加本轮追问时，摘要和悬浮标题取追问", [nested + "\n请继续", nested + "请继续", index.replace("\n", " ") + "\n请继续"]
    .every((preview) => sessionTitle({ preview }) === "请继续" && sessionTitleFull({ firstUserText: preview }) === "请继续"));
  check("旧索引标题已截到一两个字符时，新会话标题仍取本轮追问", (() => {
    const old = "title: 插… pi --session 0dcd50…\npi --session " + id + "继续调查这个任务";
    const tag = "title: 【pi:handoff:kickoff】 #…\npi --session " + id + "请组织后续的架构迁移和整理任务";
    return sessionTitle({ preview: old }) === "继续调查这个任务" && sessionTitleFull({ preview: tag }) === "请组织后续的架构迁移和整理任务";
  })());
  check("手动命名、普通正文和无效命令不按索引解包", sessionTitle({ name: "title: 原名", preview: nested }) === "title: 原名" &&
    sessionTitleSnippet("title: 主题\npi --session abc") === "title: 主题" && sessionTitleFull({}, "讨论 " + index) === "讨论 title: " + subject &&
    copy("说明 title: 主题") === "title: 说明 title: 主题\n" + command);
}

// ---------- 底部用量脚注（W1-b：一行，窄屏更短） ----------
const STATS = {
  contextUsage: { percent: 16.2, tokens: 160_000, contextWindow: 1_000_000 },
  tokensPerSecond: 100.3,
  cacheHitRate: 0.9823,
  cost: 1.23456,
};
const lines = usageLines(STATS, null);
check(
  "宽屏一行：上下文/占用/速率/缓存命中/成本",
  lines.full === "上下文 16% · 160.0k/1M · 速率 100.3 tok/s · 缓存命中 98.2% · $1.235",
  lines.full,
);
check("窄屏只留 16% · $1.23", lines.narrow === "16% · $1.23", lines.narrow);
const noRates = usageLines({ ...STATS, tokensPerSecond: null, cacheHitRate: null }, null);
check("速率为 null 时整段不画", !noRates.full.includes("tok/s") && !noRates.full.includes("缓存命中"), noRates.full);
check("没上下文时回退本机累计", usageLines({}, { totalTokens: 1234 }).full === "本机累计 1.2k tokens");
check("全空给空串（脚注整体隐藏）", usageLines(null, null).full === "");
check(
  "formatTokens 口径：M 两位（对齐安卓 1.00M / 28.39M）",
  formatTokens(1_600_000) === "1.60M" && formatTokens(28_390_000) === "28.39M" && formatTokens(160_000) === "160.0k" && formatTokens(980) === "980",
  `${formatTokens(1_600_000)} / ${formatTokens(28_390_000)}`,
);
// 边界：越界值不能变成 `1.00M` 以下 —— 1 000 000 整刚好进 M 档
check("formatTokens 1000 与 1000000 的档位边界", formatTokens(999) === "999" && formatTokens(1_000_000) === "1.00M");

// ---------- 推理强度本地化（P1-5） ----------
check("off → 关", thinkingLevelLabel("off") === "关");
check("minimal → 极简", thinkingLevelLabel("minimal") === "极简" && thinkingLevelLabel("MINIMAL") === "极简");
check("low/medium/high", thinkingLevelLabel("low") === "低" && thinkingLevelLabel("medium") === "中" && thinkingLevelLabel("high") === "高");
check("xhigh/max 也对齐安卓（极高 / 最大）", thinkingLevelLabel("xhigh") === "极高" && thinkingLevelLabel("max") === "最大");
check("未知 level 原样返回（不丢信息）", thinkingLevelLabel("turbo") === "turbo" && thinkingLevelLabel(null) === "");

// ---------- 模型/推理强度默认项 ----------
const sampleModels = [{ provider: "prov", id: "m1", name: "Model One" }];
check(
  "默认模型解析补齐 provider/id（裸 id → provider/id；带斜杠原样；找不到保留裸 id）",
  resolveDefaultModel("m1", sampleModels)?.value === "prov/m1" &&
    resolveDefaultModel("prov/m2", sampleModels)?.value === "prov/m2" &&
    resolveDefaultModel("ghost", sampleModels)?.label === "ghost" &&
    resolveDefaultModel("", sampleModels) === null,
);
check(
  "默认模型项文案显示当前默认是哪个模型（默认（provider/id））",
  defaultModelOptionLabel("m1", sampleModels) === "默认（prov/m1）" &&
    defaultModelOptionLabel("", sampleModels) === "默认",
);
check(
  "默认强度项文案显示当前默认是哪一档（默认（中））",
  defaultThinkingOptionLabel("medium") === "默认（中）" &&
    defaultThinkingOptionLabel("high") === "默认（高）" &&
    defaultThinkingOptionLabel(null) === "默认",
);
check(
  "已有会话模型等于默认也落具体模型项（不折回「默认」行）；草稿才用默认项",
  modelOptionValue("prov/m1", { hasSession: true, defaultModelValue: "prov/m1" }) === "prov/m1" &&
    modelOptionValue("prov/m1", { hasSession: false, defaultModelValue: "prov/m1" }) === "" &&
    modelOptionValue("prov/m2", { hasSession: false, defaultModelValue: "prov/m1" }) === "prov/m2" &&
    modelOptionValue("", { hasSession: true, defaultModelValue: "prov/m1" }) === "",
);
check(
  "已有会话强度等于默认也落具体档位项（不折回「默认」行）；草稿才用默认项",
  thinkingOptionValue("low", { hasSession: true, defaultLevel: "low" }) === "low" &&
    thinkingOptionValue("low", { hasSession: false, defaultLevel: "low" }) === "" &&
    thinkingOptionValue("high", { hasSession: false, defaultLevel: "low" }) === "high" &&
    thinkingOptionValue(null, { hasSession: true, defaultLevel: "low" }) === "",
);

// ---------- 组头路径（P1-7：名称 + ~ 缩写路径） ----------
check("home 从 /home/<user> 猜", guessHome(["/tmp/x", "/home/me/a/b"]) === "/home/me");
check("home 从 /Users/<user> 与 /root 猜", guessHome(["/Users/me/x"]) === "/Users/me" && guessHome(["/root/y"]) === "/root");
check("猜不到 home 给 null", guessHome(["/srv/app", ""]) === null && guessHome(undefined) === null);
check("home 下的路径缩写为 ~/x", displayPathLabel("/home/me/pi-plugins", "/home/me") === "~/pi-plugins");
check("home 本身就是 ~", displayPathLabel("/home/me", "/home/me") === "~");
check("末两段以内原样返回", displayPathLabel("/srv/app", null) === "/srv/app");
check("超过两段只留末两段", displayPathLabel("/home/me/a/b/c", "/home/me") === "~/…/b/c");
check("无 home 也按绝对路径缩到末两段", displayPathLabel("/srv/a/b/c", null) === "/…/b/c");
check("根路径保持 /", displayPathLabel("/", null) === "/");
check("空路径给空串", displayPathLabel("", "/home/me") === "" && displayPathLabel(null, null) === "");
const head = workspaceHeader("/home/me/pi-plugins", "/home/me");
check("组头名称 = cwd 末段", head.name === "pi-plugins" && head.path === "~/pi-plugins", JSON.stringify(head));
const ungrouped = workspaceHeader("(未知工作区)", null);
check("未分类组不重复画同名路径", ungrouped.name === "(未知工作区)" && ungrouped.path === "", JSON.stringify(ungrouped));
check("尾斜杠不影响末段", workspaceHeader("/home/me/pi-hub-suite/", "/home/me").name === "pi-hub-suite");

// ---------- 锚定菜单落点（R8-F1：菜单从被点的按钮旁长出，不出窗口） ----------
const VIEW = { width: 1440, height: 900 };
const MENU = { width: 170, height: 230 };
// 56px 图标栏里的 ⋯（按钮 x=10..46）：右缘对齐会跑到窗口左边界外 ⇒ 必须从按钮右侧长出
const rail = menuPlacement({ left: 10, right: 46, top: 100, bottom: 136 }, MENU, VIEW);
check("rail ⋯ 的菜单在按钮右侧（不是右上角）", rail.placement === "right" && rail.left >= 46, JSON.stringify(rail));
check("rail ⋯ 的菜单竖向贴住按钮", rail.top === 100, String(rail.top));
// 顶栏 ⋯（贴右边）：默认下方、右缘对齐
const topbar = menuPlacement({ left: 1388, right: 1424, top: 10, bottom: 46 }, MENU, VIEW);
check("顶栏 ⋯ 的菜单在按钮下方且右对齐", topbar.placement === "below" && topbar.left === 1424 - 170 && topbar.top === 56, JSON.stringify(topbar));
// 抽屉底部的新建按钮：下方放不下 ⇒ 上翻
const bottom = menuPlacement({ left: 10, right: 200, top: 800, bottom: 836 }, MENU, VIEW);
check("下方放不下时上翻", bottom.placement === "above" && bottom.top + MENU.height <= 800, JSON.stringify(bottom));
// 极端视口：哪儿都放不下也不能溢出
const tiny = menuPlacement({ left: 4, right: 40, top: 4, bottom: 40 }, { width: 500, height: 800 }, { width: 300, height: 400 });
check("极端视口下夹在窗口内", tiny.left >= 4 && tiny.top >= 4 && tiny.left + 500 >= 300, JSON.stringify(tiny));

// ---------- platform-intent-r1 B-5：附件点击去向（图片/hubPath/本地uri/失效 四态，与安卓 attachmentTapAction 同口径） ----------
check("B-5 图片且有本地 src ⇒ 全屏查看器", attachmentTapAction({ isImage: true, src: "data:image/png;base64,AAA" }) === ATTACHMENT_TAP_ACTIONS.PREVIEW_IMAGE);
check("B-5 图片且有 hub 路径 ⇒ 全屏查看器", attachmentTapAction({ isImage: true, path: "/w/a.png" }) === ATTACHMENT_TAP_ACTIONS.PREVIEW_IMAGE);
check("B-5 文档有 hub 路径 ⇒ 预览面板（下载入口在面板内）", attachmentTapAction({ isImage: false, path: "/w/a.md" }) === ATTACHMENT_TAP_ACTIONS.PREVIEW_PANEL);
check("B-5 只有本地 src（无 hub 路径）⇒ 本地打开（仍走查看器）", attachmentTapAction({ isImage: false, src: "data:image/png;base64,AAA" }) === ATTACHMENT_TAP_ACTIONS.OPEN_LOCAL);
check(
  "B-5 既无 hub 路径也无 src ⇒ 失效提示（绝不无反应）",
  attachmentTapAction({ path: null }) === ATTACHMENT_TAP_ACTIONS.EXPIRED && attachmentTapAction(null) === ATTACHMENT_TAP_ACTIONS.EXPIRED,
);
check("B-5 空白字符串按缺失算（不误判有路径）", attachmentTapAction({ isImage: true, path: "  " }) === ATTACHMENT_TAP_ACTIONS.EXPIRED);

// ---------- platform-intent-r1 B-8：桌面快捷键匹配（Ctrl/⌘+K 搜索、Ctrl/⌘+B 抽屉） ----------
check("B-8 Ctrl+K ⇒ 搜索", hotkeyAction({ ctrlKey: true, key: "k" }) === HOTKEY_ACTIONS.SEARCH);
check("B-8 ⌘+K（大写）⇒ 搜索", hotkeyAction({ metaKey: true, key: "K" }) === HOTKEY_ACTIONS.SEARCH);
check(
  "B-8 Ctrl+B / ⌘+B ⇒ 抽屉",
  hotkeyAction({ ctrlKey: true, key: "b" }) === HOTKEY_ACTIONS.TOGGLE_DRAWER && hotkeyAction({ metaKey: true, key: "B" }) === HOTKEY_ACTIONS.TOGGLE_DRAWER,
);
check("B-8 无修饰键 ⇒ null（不抢输入法）", hotkeyAction({ key: "k" }) === null && hotkeyAction({ key: "b" }) === null);
check("B-8 其它组合键 / 坏入参 ⇒ null（不改事件）", hotkeyAction({ ctrlKey: true, key: "c" }) === null && hotkeyAction({ metaKey: true, key: "" }) === null && hotkeyAction(null) === null);

// ---------- 工作区分组折叠（R8-F3：按 cwd 存 localStorage） ----------
check("空/坏 localStorage 当作没折叠", parseCollapsedGroups(null).length === 0 && parseCollapsedGroups("{oops").length === 0);
check("非字符串条目被丢掉", JSON.stringify(parseCollapsedGroups('[\"/a\",3,null]')) === JSON.stringify(["/a"]));
check("toggle 折叠新 cwd", JSON.stringify(toggleCollapsedGroup([], "/a")) === JSON.stringify(["/a"]));
check("toggle 再点恢复（按 cwd 精确匹配）", JSON.stringify(toggleCollapsedGroup(["/a"], "/a")) === JSON.stringify([]));
check("别的 cwd 不受影响", JSON.stringify(toggleCollapsedGroup(["/a"], "/b")) === JSON.stringify(["/a", "/b"]));
check("未分类组同权（占位 cwd 也能折叠）", JSON.stringify(toggleCollapsedGroup([], "(未知工作区)")) === JSON.stringify(["(未知工作区)"]));
check("不改入参", (() => { const src = ["/a"]; toggleCollapsedGroup(src, "/b"); return src.length === 1; })());
check("折叠态文案带会话数", groupCollapsedText(3) === "3 个会话" && groupCollapsedText(0) === "0 个会话");

// ---------- 会话模型回填（R8-F4：starting 时 /state 没 model，退回历史） ----------
check("快照有 model 就用快照", pickSessionModel({ provider: "p", id: "m" }, [])?.id === "m");
check("快照没 model 退回最后一条带 model 的历史", pickSessionModel(null, [{ model: "a" }, { model: null }, { model: "b" }]) === "b");
check("历史也没有 ⇒ null（调用方显示「默认」）", pickSessionModel(null, [{ model: null }]) === null);
check("都空 ⇒ null", pickSessionModel(undefined, undefined) === null);
check("快照的 model 是空串时不当作有", pickSessionModel("", [{ model: "b" }]) === "b");

// ---------- 自动更新提示（r13：网页端 24 h 自动查一次，只在有新版时出横幅） ----------
check("compareVersionText 数值比较（不是字典序）", compareVersionText("0.9.0", "0.10.0") === -1 && compareVersionText("0.10.0", "0.9.0") === 1);
check("compareVersionText 带 v 前缀与相等", compareVersionText("v0.9.0", "0.9.0") === 0);
check("compareVersionText 正式版大于 pre", compareVersionText("1.0.0-rc.1", "1.0.0") === -1);
check("compareVersionText 坏输入返回 null（不猜）", compareVersionText("abc", "1.0.0") === null && compareVersionText(null, undefined) === null);
check("shouldAutoCheckUpdate 没查过 / 坏值 ⇒ 查", shouldAutoCheckUpdate(null, 1e12) === true && shouldAutoCheckUpdate("oops", 1e12) === true);
check("shouldAutoCheckUpdate 24h 内不查", shouldAutoCheckUpdate(1e12, 1e12 + 60_000) === false);
check("shouldAutoCheckUpdate 到点再查", shouldAutoCheckUpdate(1e12, 1e12 + 24 * 3600 * 1000) === true);
check(
  "updateNoticeText 有新版给一行（含升级命令）",
  (updateNoticeText({ server: { current: "0.9.0", latest: "0.10.0" } }) ?? "").includes("0.9.0 → 0.10.0"),
);
check(
  "updateNoticeText 带升级命令与重启提示",
  (updateNoticeText({ server: { current: "0.9.0", latest: "0.10.0" } }) ?? "").includes("npm i -g pi-hub-server@latest"),
);
check("updateNoticeText 已是最新 ⇒ null", updateNoticeText({ server: { current: "0.9.0", latest: "0.9.0" } }) === null);
check("updateNoticeText 本地版本更新 ⇒ null（开发中不误报）", updateNoticeText({ server: { current: "0.10.0", latest: "0.9.0" } }) === null);
check("updateNoticeText 上游失败（latest=null）⇒ null 不打扰", updateNoticeText({ error: "timeout", server: { current: "0.9.0", latest: null } }) === null);
check("updateNoticeText 坏响应不抛", updateNoticeText(null) === null && updateNoticeText({}) === null);

// ---------- 更新内容（PLAN update-settings-r1 §2.6：条目全部来自 API，前端不硬编码） ----------
{
  const payload = {
    server: {
      current: "0.13.0",
      latest: "0.13.1",
      currentNotes: { version: "0.13.0", date: "2026-12-07", title: "本版", items: ["本版一", "本版二"] },
      newer: [{ version: "0.13.1", date: "2026-12-08", title: "新版", items: ["一", "二", "三", "四"] }],
    },
  };
  const view = updateBannerView(payload);
  check("updateBannerView：有新版时横幅文案来自 updateNoticeText", (view?.text ?? "").includes("0.13.0 → 0.13.1"));
  check("updateBannerView：前 3 条取自 server.newer[0].items", JSON.stringify(view?.items) === JSON.stringify(["一", "二", "三"]), JSON.stringify(view?.items));
  check("updateBannerView：展开列表是完整 newer[0].items", JSON.stringify(view?.all) === JSON.stringify(["一", "二", "三", "四"]));
  check("updateBannerView：更多按钮文案带条数", (view?.moreLabel ?? "").includes("4"), view?.moreLabel ?? "");
  check("updateBannerView：没有新版 ⇒ null（横幅不出现）", updateBannerView({ server: { current: "0.13.1", latest: "0.13.1" } }) === null);
  const noNewer = updateBannerView({ server: { current: "0.13.0", latest: "0.13.1", newer: [], currentNotes: { version: "0.13.0", items: ["本版一"] } } });
  check("updateBannerView：服务端没给 newer 时退回本版段（仍然有内容可说）", JSON.stringify(noNewer?.items) === JSON.stringify(["本版一"]) && noNewer.all.length === 0);

  const rel = releaseView(payload, { startedAt: "2026-12-07T00:00:00.000Z", listen: { host: "127.0.0.1", port: 6768 }, liveSessions: 2, interrupted: 1 });
  check("releaseView：本版段 + 日期来自 currentNotes", rel.version === "0.13.0" && rel.date === "2026-12-07" && rel.items.length === 2);
  check("releaseView：运维字段来自 /v1/health", rel.listen.port === 6768 && rel.liveSessions === 2 && rel.interrupted === 1 && rel.startedAt === "2026-12-07T00:00:00.000Z");
  check("releaseView：旧服务端（无 currentNotes）退回 server.current", releaseView({ server: { current: "0.9.0" } })?.version === "0.9.0");

  check("formatUptime 秒/分钟/小时/天", formatUptime("2026-12-07T00:00:00.000Z", Date.parse("2026-12-07T00:00:30Z")) === "30 秒" &&
    formatUptime("2026-12-07T00:00:00.000Z", Date.parse("2026-12-07T00:05:00Z")) === "5 分钟" &&
    formatUptime("2026-12-07T00:00:00.000Z", Date.parse("2026-12-07T03:10:00Z")) === "3 小时 10 分钟" &&
    formatUptime("2026-12-07T00:00:00.000Z", Date.parse("2026-12-09T05:00:00Z")) === "2 天 5 小时");
  check("formatUptime 坏时间戳给空串", formatUptime(null) === "" && formatUptime("oops") === "");
}

// ---------- 首次运行向导（地址全部来自 /v1/reach，不在前端猜） ----------
const guideAll = firstRunGuide({
  port: 6768,
  firstRun: true,
  candidates: [
    { mode: "loopback", url: "http://127.0.0.1:6768", usable: true },
    { mode: "usb", url: "http://127.0.0.1:6768", usable: false },
    { mode: "lan", url: "http://192.168.42.97:6768", usable: true },
    { mode: "tailscale", url: "http://100.126.217.90:6768", usable: true },
    { mode: "funnel", url: "https://x.ts.net", usable: false },
  ],
});
check("向导第①条是本机回环地址", guideAll.lines[0].includes("http://127.0.0.1:6768"));
check("向导第②条列出全部可用手机地址", guideAll.lines[1].includes("192.168.42.97:6768") && guideAll.lines[1].includes("100.126.217.90:6768"));
check("向导只列 usable 的地址（funnel/usb 不进手机地址）", !guideAll.lines.join(" ").includes("ts.net"));
check("向导给出配对码入口 pi-hub token --pair", guideAll.lines[1].includes("pi-hub token --pair"));
check("向导链到教程页", guideAll.tutorialUrl === "/tutorial.html");

const guideLoop = firstRunGuide({
  port: 6768,
  firstRun: true,
  candidates: [
    { mode: "loopback", url: "http://127.0.0.1:6768", usable: true },
    { mode: "usb", url: "http://127.0.0.1:6768", usable: false },
    { mode: "lan", url: "http://100.x.y.z:6768", usable: false },
    { mode: "funnel", url: "https://x.ts.net", usable: false },
  ],
});
check("只有回环时给 USB/Tailscale 两条具体路（不列连不上的地址）", guideLoop.lines[1].includes("adb reverse") && guideLoop.lines[1].includes("tailscale serve"));
check("firstRun=false 原样带出（调用方据此决定弹不弹）", firstRunGuide({ firstRun: false, candidates: [] }).firstRun === false);

// ---------- 会话列表分页（服务端 {sessions,total,truncated}） ----------
{
  const rows = [
    { id: "b", updatedAt: "2026-12-07T10:00:00.000Z" },
    { id: "a", updatedAt: "2026-12-07T09:00:00.000Z" },
  ];
  check("lastSessionCursor 取最后一行的 updatedAt", lastSessionCursor(rows) === "2026-12-07T09:00:00.000Z");
  check("lastSessionCursor 空列表给 null", lastSessionCursor([]) === null && lastSessionCursor(null) === null);
  check("lastSessionCursor 坏时间戳给 null", lastSessionCursor([{ id: "x", updatedAt: "nope" }]) === null);
  check(
    "olderSessionsQuery 带 before 且编码",
    olderSessionsQuery("2026-12-07T09:00:00.000Z") === `/v1/sessions?limit=200&before=${encodeURIComponent("2026-12-07T09:00:00.000Z")}`,
    olderSessionsQuery("2026-12-07T09:00:00.000Z"),
  );
  check("olderSessionsQuery 无游标 → 第一页", olderSessionsQuery(null) === "/v1/sessions?limit=200");
  check("olderSessionsQuery 自定义 limit", olderSessionsQuery(null, 50) === "/v1/sessions?limit=50");
  // 首屏小响应（R1-DIAGNOSIS M6）：40 行，翻页仍默认 200
  check("FIRST_PAGE_LIMIT = 40", FIRST_PAGE_LIMIT === 40, String(FIRST_PAGE_LIMIT));
  check("首屏查询走 FIRST_PAGE_LIMIT", olderSessionsQuery(null, FIRST_PAGE_LIMIT) === "/v1/sessions?limit=40");
  check("不带 limit 参数时仍是 200（翻页语义不变）", olderSessionsQuery("2026-12-07T09:00:00.000Z").startsWith("/v1/sessions?limit=200&before="));
  // 空会话隐藏（网页抽屉）：同一个查询构造器追加 hide_empty=1，首屏/翻页都要带
  check(
    "olderSessionsQuery hideEmpty 追加 hide_empty=1（首屏/翻页都带）",
    olderSessionsQuery(null, 40, { hideEmpty: true }) === "/v1/sessions?limit=40&hide_empty=1" &&
      olderSessionsQuery("2026-12-07T09:00:00.000Z", 200, { hideEmpty: true }) ===
        `/v1/sessions?limit=200&before=${encodeURIComponent("2026-12-07T09:00:00.000Z")}&hide_empty=1`,
    olderSessionsQuery("2026-12-07T09:00:00.000Z", 200, { hideEmpty: true }),
  );
  check("olderSessionsQuery 默认不带 hide_empty（老调用/老服务端不变）", !olderSessionsQuery(null).includes("hide_empty"));

  const merged = mergeSessionPages(rows, [{ id: "a", updatedAt: "2026-12-07T09:00:00.000Z" }, { id: "0", updatedAt: "2026-12-07T08:00:00.000Z" }]);
  check("mergeSessionPages 去重且保留旧页顺序", merged.map((r) => r.id).join(",") === "b,a,0", merged.map((r) => r.id).join(","));
  check("mergeSessionPages 容错非数组", mergeSessionPages(null, undefined).length === 0);
  check("mergeSessionPages 丢掉没有 id 的行", mergeSessionPages([{ id: "x" }], [{ updatedAt: "t" }]).length === 1);

  check("hasOlderSessions total>loaded 才为真", hasOlderSessions(1200, 200) === true);
  check("hasOlderSessions 已载满为假", hasOlderSessions(200, 200) === false && hasOlderSessions(0, 0) === false);
  check("hasOlderSessions 坏 total 为假", hasOlderSessions(null, 5) === false && hasOlderSessions("x", 5) === false);
}

// ---------- 历史分页 / 缓存（X5） ----------
{
  const raw = (id) => ({ entryId: id, role: "user", text: id });
  check("rawEntryId 取字符串 entryId", rawEntryId(raw("a")) === "a");
  check("rawEntryId 空串/缺失给 null", rawEntryId({ entryId: "" }) === null && rawEntryId({}) === null);
  check("oldestEntryId 取第一条", oldestEntryId([raw("old"), raw("new")]) === "old" && oldestEntryId([]) === null);

  const cached = [raw("a"), raw("b")];
  const fresh = [raw("b"), raw("c")];
  const merged = mergeNewestPage(cached, fresh);
  check("mergeNewestPage 保留更早缓存前缀", merged.map((m) => m.entryId).join(",") === "a,b,c", merged.map((m) => m.entryId).join(","));
  check("mergeNewestPage 缓存为空直接用新页", mergeNewestPage([], fresh) === fresh);
  check("mergeNewestPage 找不到重叠（压缩/分叉）换成新页", mergeNewestPage([raw("x")], fresh) === fresh);
  check("mergeNewestPage 无 id 保守用新页", mergeNewestPage([raw("a")], [{ role: "user" }]).length === 1);

  const older = [raw("z"), raw("a")];
  const prepended = mergeOlderPage(older, [raw("a"), raw("b")]);
  check("mergeOlderPage 去重且更早在前", prepended.map((m) => m.entryId).join(",") === "z,a,b", prepended.map((m) => m.entryId).join(","));

  check("historyPageQuery 最新一页", historyPageQuery("sid", null, 60) === "/v1/sessions/sid/history?limit=60");
  check(
    "historyPageQuery 带 before 且编码",
    historyPageQuery("sid", "a b", 60) === `/v1/sessions/sid/history?limit=60&before=${encodeURIComponent("a b")}`,
  );
  check("historyPageQuery limit<=0 退回全量", historyPageQuery("sid", null, 0) === "/v1/sessions/sid/history");

  check("缓存键按会话隔离", historyCacheKey("s1") === "pihub.history.s1" && historyCacheKey("s2") !== historyCacheKey("s1"));
  check("historyCacheExpired 超期即过期", historyCacheExpired(1000, 1000 + 8 * 86400000, 7 * 86400000) === true);
  check("historyCacheExpired 未超期/关闭清理", historyCacheExpired(1000, 2000, 86400000) === false && historyCacheExpired(1, 9e12, 0) === false);
}

// ---------- 设置面（X4） ----------
{
  check("字号档位对齐安卓（5 档）", normalizeFontScale("xlarge") === "xlarge" && normalizeFontScale("large") === "large");
  check("未知字号回退标准", normalizeFontScale("huge") === "normal" && normalizeFontScale(undefined) === "normal");
  check("字号缩放值单调", fontScaleZoom("small") < 1 && fontScaleZoom("normal") === 1 && fontScaleZoom("xxlarge") > fontScaleZoom("large"));
  check("主题未知值回退跟随系统", normalizeTheme("dark") === "dark" && normalizeTheme("auto") === "auto" && normalizeTheme("nope") === "auto");

  check("地址补协议", normalizeOrigin("192.168.1.2:6768") === "http://192.168.1.2:6768");
  check("地址保留 https 与路径前的主机", normalizeOrigin("https://x.ts.net/abc") === "https://x.ts.net");
  check("非法地址给 null", normalizeOrigin("ftp://x") === null && normalizeOrigin("") === null && normalizeOrigin("http://u:p@h") === null);
}

// ---------- 朗读文本（TTS） ----------
{
  check("speechText 去围栏/行内代码标记", speechText("```\nls -la\n```") === "ls -la" && speechText("用 `rg` 搜") === "用 rg 搜");
  check("speechText 去标题/强调/链接语法", speechText("## 标题\n**粗体** [链接](http://x)") === "标题\n粗体 链接");
}

// ---------- 跨端对齐 R1（crossalign-r1）：纯函数接入面 ----------
// 完整表（安卓逐档全扫 / 11 条归一化夹具 / 5 条 tie / 坏样本自证）在 test/web-crossalign.mjs；
// 这里只放最小冒烟，保证 hub-gaps --lane webui 也守得住这几个函数的形状。
{
  check("workspacePreviewLimit 与安卓同表（4/6/11/21/36）",
    workspacePreviewLimit(4, false) === 3 && workspacePreviewLimit(6, true) === 5 &&
      workspacePreviewLimit(11, false) === 5 && workspacePreviewLimit(21, true) === 7 && workspacePreviewLimit(36, false) === 7);
  check("normalizeWorkspacePath 与服务端同口径", normalizeWorkspacePath("/w/./a/../b") === "/w/b" && normalizeWorkspacePath(null) === "");
  check("sortWorkspaceGroups：sessions 降序、未分类最后（size 档）",
    JSON.stringify(sortWorkspaceGroups([{ path: "", sessions: 9 }, { path: "/a", sessions: 1 }, { path: "/b", sessions: 4 }], "size").map((g) => g.path)) ===
      JSON.stringify(["/b", "/a", ""]));

  // ---------- ui-r18 T3 / X7：工作区排序三档 ----------
  const order = (groups, mode, ctx) => sortWorkspaceGroups(groups, mode, ctx).map((g) => g.path);
  const g = (p, sessions, lastUsedAt = null) => ({ path: p, sessions, lastUsedAt });
  check("X7 模式表固定（recent → interaction → size）+ 默认 interaction",
    JSON.stringify(WORKSPACE_SORT_MODES.map((m) => m.id)) === JSON.stringify(["recent", "interaction", "size"]) &&
      DEFAULT_WORKSPACE_SORT === "interaction");
  check("X7 循环顺序与安卓一致",
    nextWorkspaceSortMode("recent") === "interaction" &&
      nextWorkspaceSortMode("interaction") === "size" &&
      nextWorkspaceSortMode("size") === "recent");
  check("X7 坏值/缺失回落 interaction",
    workspaceSortModeOf(null) === "interaction" && workspaceSortModeOf("") === "interaction" &&
      workspaceSortModeOf("bogus") === "interaction" && workspaceSortModeOf(" SIZE ") === "size");
  check("X7 按钮文案单一真源（排序：<label>）",
    workspaceSortLabel("recent") === "排序：最近活跃" && workspaceSortLabel("size") === "排序：工作区体积" &&
      workspaceSortLabel("bogus") === "排序：客户端交互" && workspaceSortShortLabel("size") === "工作区体积");
  check("X7 touchRecentWorkspace：提到最前、去重、限长、空值不写入",
    JSON.stringify(touchRecentWorkspace(["/a", "/b"], "/b")) === JSON.stringify(["/b", "/a"]) &&
      JSON.stringify(touchRecentWorkspace(["/a", "/b"], "/c", 2)) === JSON.stringify(["/c", "/a"]) &&
      JSON.stringify(touchRecentWorkspace(["/a"], "")) === JSON.stringify(["/a"]));
  check("X7 recent 档：lastUsedAt 降序 → 上一版相对位置",
    JSON.stringify(order([g("/a", 1, "2026-01-01T00:00:00.000Z"), g("/b", 1, "2026-12-01T00:00:00.000Z")], "recent")) ===
      JSON.stringify(["/b", "/a"]) &&
      JSON.stringify(order([g("/a", 1, null), g("/b", 1, null)], "recent", { previousOrder: ["/b", "/a"] })) ===
        JSON.stringify(["/b", "/a"]));
  check("X7 interaction 档：activePath → recentWorkspaces → 上一版 → path",
    JSON.stringify(order([g("/idle", 9), g("/second", 1), g("/active", 1)], "interaction", { activePath: "/active", recentWorkspaces: ["/second"], previousOrder: ["/idle", "/second", "/active"] })) ===
      JSON.stringify(["/active", "/second", "/idle"]));
  check("X7 size 档：会话数降序 → lastUsedAt 降序 → path",
    JSON.stringify(order([g("/small", 2, "2026-12-01T00:00:00.000Z"), g("/big", 40, null), g("/mid", 9, null)], "size")) ===
      JSON.stringify(["/big", "/mid", "/small"]));
  check("X7 未分类三档都固定最后",
    ["recent", "interaction", "size"].every((mode) => JSON.stringify(order([g("", 99, "2026-12-01T00:00:00.000Z"), g("/x", 1)], mode)) === JSON.stringify(["/x", ""])));
  check("X7 确定性：输入顺序不影响结果",
    ["recent", "interaction", "size"].every((mode) => {
      const rows = [g("/a", 3, null), g("/b", 3, null), g("/c", 3, null)];
      return JSON.stringify(order(rows, mode)) === JSON.stringify(order([...rows].reverse(), mode));
    }));
  check("X7 compareWorkspaceGroupsBy 同组返回 0", compareWorkspaceGroupsBy("size", g("/a", 1), g("/a", 1), {}) === 0);

  // ---------- interaction 档固定排序（按分组/展开折叠提交，不随选择/实时帧抖动） ----------
  const rowA = { id: "a", updatedAt: "2026-01-01T00:00:00.000Z", live: true, status: "running", lastStatus: "running" };
  const rowB = { id: "b", updatedAt: "2026-02-01T00:00:00.000Z", live: false, lastStatus: "done" };
  const rowC = { id: "c", updatedAt: "2026-03-01T00:00:00.000Z", live: false, lastStatus: "done" };
  check("interaction 排序固定在纯函数：活跃先于完成 + 活跃按交互 LRU",
    rowIsActive(rowA) && !rowIsActive(rowB) &&
      orderInteractionGroupRows([rowC, rowB, rowA], [], { interactionSessionOrder: ["a"] }).rows.map((r) => r.id).join(",") === "a,c,b");
  check("interaction 冻结行序不移动已有行（新行按比较器插入）",
    orderInteractionGroupRows(
      [rowC, rowA, { ...rowA, id: "new", updatedAt: "2026-04-01T00:00:00.000Z" }, rowB],
      ["b", "c", "a"],
      {},
    ).order.join(",") === "new,b,c,a");
  check("applyFrozenWorkspaceOrder：快照内保序、新组追加、未分类最后",
    applyFrozenWorkspaceOrder(
      [{ path: "/a" }, { path: "/z" }, { path: "/b" }, { path: "" }],
      ["/b", "/a"],
    ).map((x) => x.path).join(",") === "/b,/a,/z,");
  check("touchRecentSession：LRU 去重与空值忽略",
    touchRecentSession(["a", "b"], "b").join(",") === "b,a" && touchRecentSession(["a"], "").join(",") === "a");
  // R4 新口径（PLAN §3 W1）：`[模型] · 耗时 · 缓存命中 · 本轮上下文 216.2k/1M · 速率 · 费用`；
  // 没有 stopReason 段，上下文写「tokens/窗口档位」而不是百分比
  check("turnUsageText 取真实字段且按 R4 字段序（耗时·缓存命中·上下文·速率·费用）",
    turnUsageText({ input: 100, output: 10, cacheRead: 100, cacheWrite: 0, cost: { total: 0.5 } }, { durationMs: 1000 }) ===
      "1.0s · 缓存命中 50.0% · 本轮上下文 200 · 速率 10.0 tok/s · $0.500",
    turnUsageText({ input: 100, output: 10, cacheRead: 100, cacheWrite: 0, cost: { total: 0.5 } }, { durationMs: 1000 }));
  check("turnUsageText 本轮上下文按 1M 档位（216.2k/1M，不是百分比）",
    turnUsageText({ input: 160_000, output: 20, cacheRead: 56_200, cacheWrite: 0, cost: { total: 0.022 } }, { durationMs: 3_700, contextWindow: 1_000_000 }) ===
      "3.7s · 缓存命中 26.0% · 本轮上下文 216.2k/1M · 速率 5.4 tok/s · $0.022",
    turnUsageText({ input: 160_000, output: 20, cacheRead: 56_200, cacheWrite: 0, cost: { total: 0.022 } }, { durationMs: 3_700, contextWindow: 1_000_000 }));
  check("turnUsageText 不含 stopReason / toolUse 段",
    !/toolUse|stopReason|stop|aborted/.test(turnUsageText({ input: 1, output: 1, cacheRead: 1, cost: { total: 0.1 }, stopReason: "toolUse" }, { durationMs: 500 })));
  check("formatContextWindow 是档位（1M / 200k），不是测量值",
    formatContextWindow(1_000_000) === "1M" && formatContextWindow(200_000) === "200k" && formatContextWindow(0) === "");
  check("formatTurnSeconds 短轮次也归一到秒（整行只一种时间单位）",
    formatTurnSeconds(320) === "0.3s" && formatTurnSeconds(3_700) === "3.7s" && formatTurnSeconds(65_000) === "1m05s");
  check("formatTurnSeconds 没耗时数据一律空串（不画假的 0.0s）",
    formatTurnSeconds(null) === "" && formatTurnSeconds(undefined) === "" && formatTurnSeconds("") === "" && formatTurnSeconds(-1) === "");
  check("turnUsageText：没有 durationMs / usage 时不拼出空壳行",
    turnUsageText(null) === "" && turnUsageText({}) === "");
  const aggregateCalls = [
    { stopReason: "toolUse", durationMs: 1000, usage: { input: 100, output: 10, cacheRead: 900, cacheWrite: 0, cost: { total: 0.01 } } },
    { stopReason: "stop", durationMs: 3000, usage: { input: 50, output: 30, cacheRead: 950, cacheWrite: 0, cost: { total: 0.02 } } },
  ];
  check("turnAggregateUsageText：整轮多请求合计 token/成本/耗时/速率/命中率，上下文只取最后一次有效请求",
    turnAggregateUsageText(aggregateCalls, { contextWindow: 1_000_000 }) ===
      "4.0s · 缓存命中 92.5% · 本轮上下文 1.0k/1M · 速率 10.0 tok/s · $0.030",
    turnAggregateUsageText(aggregateCalls, { contextWindow: 1_000_000 }));
  check("turnAggregateUsageText：末次中断不当作当前上下文",
    turnAggregateUsageText([aggregateCalls[0], { stopReason: "aborted", durationMs: 1000, usage: { input: 20, output: 0, cacheRead: 30, cacheWrite: 0, cost: { total: 0 } } }], { contextWindow: 1_000_000 }).includes("本轮上下文 1.0k/1M"));
  check("turnAggregateUsageText：纯工具轮（无正文）也按调用聚合，空调用返回空串",
    turnAggregateUsageText([aggregateCalls[0]]) === "1.0s · 缓存命中 90.0% · 本轮上下文 1.0k · 速率 10.0 tok/s · $0.010" &&
      turnAggregateUsageText([]) === "" && turnAggregateUsageText(null) === "");
  // 模型名只在变时出现（turnModelLabel 返回空串就整段省略，不画占位）
  check("turnModelLabel：模型变了才出现",
    turnModelLabel("ustc-dsf", "ustc-dsf") === "" && turnModelLabel("ustc-dsf", "claude-opus") === "ustc-dsf");
  check("turnModelLabel：首轮（无上一条）出现，空模型永不出现",
    turnModelLabel("ustc-dsf", "") === "ustc-dsf" && turnModelLabel("", "ustc-dsf") === "" && turnModelLabel(undefined, undefined) === "");
  check("statsUsageRows：contextUsage=null 时不编上下文行", statsUsageRows({ contextUsage: null, cost: 1 }).every(([k]) => !k.startsWith("上下文")));
}
{
  // R4：同一轮的工具调用不能抢走模型分界；没有模型的答复也不能拿当前选项回填。
  const { buildTurns } = await import("../packages/web/selection-model.js");
  const { previousTurnModel, turnMetaItem } = await import("../packages/web/process-group.js");
  const ask = () => ({ role: "user", text: "q" });
  const reply = (provider, text = "a") => ({ role: "assistant", provider, model: provider ? "m" : null, text, thinking: "..." });
  const items = historyToItems([
    ask(), reply("p", ""), reply("p"), ask(), reply("p"),
    ask(), reply("q", ""), ask(), reply("q"), reply(null),
    ask(), reply("q", ""), reply("q"), ask(), reply("p"),
  ]);
  const tails = buildTurns(items).map(turn => turnMetaItem(turn.items)).filter(Boolean);
  const labels = tails.map(it => turnModelLabel(it.model, previousTurnModel(items, it)));
  check("按轮比较正文答复：首条、换供应商、切回标记；纯工具轮和无模型轮不改变基准",
    JSON.stringify(labels) === JSON.stringify(["p/m", "", "", "q/m", "p/m"]), JSON.stringify(labels));
}

// 顶栏来自 /stats；轮次和单次明细只取所选 user 到下一 user 之前的有效调用。
{
  for (const contextUsage of [null, { tokens: null, contextWindow: 1000, percent: null }]) {
    const rows = usageStatRows({ contextUsage, tokens: { total: 9999 }, cacheHitRate: null });
    check("未知上下文不能借用累计 tokens，未知命中率不画 0%", rows.some(r => r.field === "tokensTotal") &&
      !rows.some(r => ["contextPercent", "contextTokens", "cacheHit"].includes(r.field)));
  }
  const [user, tool, answer, failed, next, other] = historyToItems([
    { role: "user", text: "一" },
    { role: "assistant", model: "group/m", provider: "old", stopReason: "toolUse", durationMs: 500,
      usage: { input: 10, cacheRead: 80, cacheWrite: 10, output: 5, cost: { total: 0.1 } } },
    { role: "assistant", model: "group/m", provider: "new", durationMs: 1500, text: "答",
      usage: { input: 70, cacheRead: 30, output: 15, totalTokens: 115, cost: 0.2 } },
    { role: "assistant", stopReason: "error", usage: { input: 0, output: 0, totalTokens: 0 } },
    { role: "user", text: "二" }, { role: "assistant", text: "另答", usage: { totalTokens: 998 } },
  ]);
  const items = [user, tool, answer, failed, next, other];
  const { calls } = turnUsageDetail(answer, items);
  const sum = turnUsageStats(calls, 200);
  check("中间工具请求也计量，跳过网关占位和相邻轮；不能相加上下文", calls.length === 2 && calls[0] === tool && calls[1] === answer &&
    sum.tokens.total === 220 && sum.tokensPerSecond === 10 && sum.cacheHitRate === 0.55 && !sum.contextUsage && !sum.model);
  check("本轮明细不沿用累计标签", turnStatsUsageRows(sum, true).some(([k, v]) => k === "本轮成本" && v === "$0.300") &&
    turnStatsUsageRows(sum, true).every(([k]) => !k.includes("累计")));
  const models = [{ provider: "old", id: "group/m", contextWindow: 200 }, { provider: "new", id: "group/m", contextWindow: 500 }];
  const win = usageContextWindow(tool.model, models, models[1], 500);
  const call = turnUsageStats([tool], win);
  check("单次请求按自己的 provider/model 查窗口，包含缓存写，不把输出塞进上下文", win === 200 &&
    call.contextUsage.tokens === 100 && call.contextUsage.percent === 50 && call.tokens.total === 105 &&
    turnStatsUsageRows(call, false).some(([k, v]) => k === "缓存写 tokens" && v === "10") &&
    usageContextWindow(tool.model, [], models[1], 500) === null);
  check("已计费的中断可查账，但不报上下文", !turnUsageStats([{ ...tool, stopReason: "error" }], win).contextUsage &&
    !turnUsageText(tool.usage, { stopReason: "aborted" }).includes("上下文"));
  check("空尾回复仍能从本轮操作行看中间请求；仅零用量的轮次不显示", turnTails([user, tool, failed])[0].hasUsage &&
    !turnTails([user, failed])[0].hasUsage && !turnUsageDetail(failed, [user, failed]));
  check("分页截断轮首时标识部分统计，完整轮不误标", turnUsageDetail(answer, items.slice(1), true).partial &&
    !turnUsageDetail(other, items.slice(1), true).partial);
  answer.usageTruncated = true;
  check("跳到历史中段时标识被截断的末轮", turnUsageDetail(answer, [user, tool, answer], false).partial);
}

// ---------- 网页块顺序（mobile-r15 #3） ----------
// 唯一顺序真源 = (turnIndex, messageIndex, blockIndex)：块顺序由数据决定，不由「到达顺序 + 固定槽位」决定。
{
  // orderBlocks：index 升序；同 index 按 seq 升序（稳定）
  const shuffled = [{ index: 2, seq: 0, key: "c" }, { index: 0, seq: 0, key: "a" }, { index: 1, seq: 0, key: "b" }];
  check("orderBlocks 按 index 升序", orderBlocks(shuffled).map((b) => b.key).join("") === "abc");
  const tie = [{ index: 1, seq: 5, key: "second" }, { index: 1, seq: 3, key: "first" }, { index: 0, seq: 9, key: "zero" }];
  check("orderBlocks 同 index 按 seq 升序（稳定）", orderBlocks(tie).map((b) => b.key).join(",") === "zero,first,second");
  check("orderBlocks 不改原数组", shuffled.map((b) => b.index).join("") === "201");
  check("orderBlocks 空输入不炸", orderBlocks(undefined).length === 0);

  // blocksToItems 保序：content[] 的真实顺序是 thinking → toolCall → text
  const ordered = blocksToItems([
    { role: "user", text: "跑一下" },
    {
      role: "assistant",
      blocks: [
        { type: "thinking", index: 0, text: "先想" },
        { type: "toolCall", index: 1, id: "A", name: "bash", args: { command: "ls" } },
        { type: "text", index: 2, text: "结果如下" },
      ],
    },
  ]);
  check("blocksToItems 单条 assistant 一个 item", ordered.length === 2 && ordered[1].role === "assistant");
  check(
    "blocksToItems 保留 content[] 块序（thinking→tool→text）",
    ordered[1].blocks.map((b) => b.kind).join(",") === "thinking,toolCall,text",
    ordered[1].blocks.map((b) => b.kind).join(","),
  );
  check("blocksToItems 工具块挂 tool_use.id 且已收口", ordered[1].blocks[1].tool?.id === "A" && ordered[1].blocks[1].tool?.state === "done");

  // entryId：item 必须带着服务端记录 id（刻度 → 条目、prepend 锚点都按它认身份）
  const withIds = blocksToItems([
    { entryId: "u-1", role: "user", text: "问" },
    { entryId: "a-1", role: "assistant", text: "答" },
    { role: "user", text: "老消息没有 id" },
  ]);
  check(
    "blocksToItems：user/assistant 两条分支都带 entryId（缺 id 给 null，不伪造）",
    withIds.map((it) => it.entryId).join(",") === "u-1,a-1,",
    JSON.stringify(withIds.map((it) => it.entryId)),
  );

  // 两条连续的 assistant message：每个 message 一个 item，不许跨 message 合并
  const two = blocksToItems([
    {
      role: "assistant",
      blocks: [
        { type: "thinking", index: 0, text: "想1" },
        { type: "toolCall", index: 1, id: "A", name: "bash" },
      ],
    },
    {
      role: "assistant",
      blocks: [
        { type: "thinking", index: 0, text: "想2" },
        { type: "toolCall", index: 1, id: "B", name: "bash" },
      ],
    },
  ]);
  check("两条连续 assistant 各自成 item（禁止跨 message 合并）", two.length === 2, String(two.length));
  check("第二条 item 从自己的 thinking 开始", two[1].blocks[0].kind === "thinking" && two[1].blocks[0].text === "想2");
  check("第一条 item 不含第二条的块", two[0].blocks.length === 2 && two[0].blocks.every((b) => b.tool?.id !== "B"));

  // 没有 blocks[] 的旧缓存/老服务端：按「思考 → 正文 → 工具」合成（与改前口径一致，不许退化成空 item）
  const legacyItem = blocksToItems([{ role: "assistant", text: "答", thinking: "想", toolCalls: [{ id: "A", name: "bash" }] }]);
  check("缺 blocks[] 时按思考→正文→工具合成", legacyItem[0].blocks.map((b) => b.kind).join(",") === "thinking,text,toolCall");

  // pairTools：两个 tool_use + 乱序 tool_result ⇒ 每 id 一张卡，顺序仍按声明序
  const cards = pairTools([
    { kind: "toolUse", id: "A", name: "bash", args: { command: "a" } },
    { kind: "toolUse", id: "B", name: "read", args: { path: "b" } },
    { kind: "toolResult", id: "B", preview: "out-b", durationMs: 200 },
    { kind: "toolResult", id: "A", preview: "out-a", durationMs: 100 },
  ]);
  check("pairTools 每个 id 只有一张卡", cards.size === 2, String(cards.size));
  check("pairTools 卡片顺序 = 声明序（结果乱序不改顺序）", [...cards.keys()].join(",") === "A,B");
  check("pairTools 结果并回各自卡片", cards.get("A").preview === "out-a" && cards.get("B").preview === "out-b");
  check("pairTools 状态都是 done", cards.get("A").state === "done" && cards.get("B").state === "done");
}

// ---------- 意外终止/错误收尾（R5）：模型层纯函数 + 历史保留字段 ----------
{
  // blocksToItems 保留 additive errorMessage（缺失/正常 ⇒ null，不编造）
  const hist = blocksToItems([
    { entryId: "a-ok", role: "assistant", text: "答", stopReason: "stop" },
    { entryId: "a-ab", role: "assistant", text: "", stopReason: "aborted", errorMessage: "Operation aborted" },
    { entryId: "a-err", role: "assistant", text: "", stopReason: "error", errorMessage: "401 Unauthorized: invalid api key" },
    { entryId: "a-old", role: "assistant", text: "旧" },
  ]);
  check("blocksToItems：保留 stopReason + errorMessage（缺字段 ⇒ null）", hist.map((it) => `${it.entryId}:${it.stopReason ?? "null"}:${it.errorMessage ?? "null"}`).join("|") === "a-ok:stop:null|a-ab:aborted:Operation aborted|a-err:error:401 Unauthorized: invalid api key|a-old:null:null", JSON.stringify(hist.map((it) => [it.stopReason, it.errorMessage])));

  // terminationNotice：aborted / error / length / 正常 stop null / 仅 errorMessage / 原文保留
  const aborted = terminationNotice({ stopReason: "aborted", errorMessage: "Operation aborted" });
  check("terminationNotice：aborted 带原文", aborted?.kind === "aborted" && aborted.text.includes("Operation aborted"), JSON.stringify(aborted));
  const abortedNoMsg = terminationNotice({ stopReason: "aborted" });
  check("terminationNotice：aborted 无 errorMessage 仍给说明（不硬编码 command aborted）", abortedNoMsg?.kind === "aborted" && !abortedNoMsg.text.includes("command aborted") && abortedNoMsg.text.length > 0, JSON.stringify(abortedNoMsg));
  const err = terminationNotice({ stopReason: "error", errorMessage: "402 Payment Required: insufficient quota" });
  check("terminationNotice：error 原文逐字保留（不截 402/关键字）", err?.kind === "error" && err.text.includes("402 Payment Required: insufficient quota"), JSON.stringify(err));
  check("terminationNotice：仅 errorMessage 也提示", terminationNotice({ stopReason: null, errorMessage: "ECONNREFUSED" })?.kind === "error");
  const len = terminationNotice({ stopReason: "length" });
  check("terminationNotice：length 提示截断", len?.kind === "length" && len.text.length > 0, JSON.stringify(len));
  check("terminationNotice：正常 stop / toolUse / 缺字段 ⇒ null", terminationNotice({ stopReason: "stop", errorMessage: null }) === null && terminationNotice({ stopReason: "toolUse" }) === null && terminationNotice({}) === null && terminationNotice(null) === null);
  // 阴控：把正常 stop 也判成提示的坏实现必红（证明上面的 null 判据不是恒绿）
  const badImpl = (item) => (item?.stopReason === "stop" ? { kind: "error", text: "bad" } : terminationNotice(item));
  check("terminationNotice 阴控：正常 stop 被上屏 ⇒ 判据必红", badImpl({ stopReason: "stop" }) !== null && terminationNotice({ stopReason: "stop" }) === null);

  // 中途断流但同轮被恢复（用户 2026-12-23）：恢复态判定 + notice 并入过程段（不单独占行）
  const ru = { role: "user", text: "q" };
  const rerr = { role: "assistant", stopReason: "error", errorMessage: "400 invalid model" };
  const rrec = { role: "assistant", text: "恢复后的答复", stopReason: "stop" };
  check("isRecoveredTermination：同轮后面还有 assistant ⇒ true", isRecoveredTermination([ru, rerr, rrec], rerr) === true);
  check("isRecoveredTermination：轮末终态（后面无 assistant / 下一轮 user 隔断）⇒ false", isRecoveredTermination([ru, rerr], rerr) === false && isRecoveredTermination([ru, rerr, ru, rrec], rerr) === false);
  check("isRecoveredTermination：正常 stop / 坏入参不误判不抛", isRecoveredTermination([ru, rrec], rrec) === false && isRecoveredTermination(null, rerr) === false && isRecoveredTermination([ru, rerr, rrec], null) === false);
  const recoveredGroup = groupProcessBlocks([{ kind: "thinking", text: "想" }, { kind: "notice", owner: rerr }], { turnKey: "T" });
  check(
    "groupProcessBlocks：恢复态 notice 并入过程段且计数不把它当思考/工具",
    recoveredGroup.length === 1 && recoveredGroup[0].kind === "process" && recoveredGroup[0].blocks.map((b) => b.kind).join(",") === "thinking,notice"
      && recoveredGroup[0].blocks.filter((b) => b.kind === "thinking").length === 1
      && recoveredGroup[0].blocks.filter((b) => b.kind === "toolCall").length === 0,
    JSON.stringify(recoveredGroup.map((g) => g.kind)) + " " + JSON.stringify(recoveredGroup[0]?.blocks?.map((b) => b.kind)),
  );
  check(
    "groupProcessBlocks 阴控：notice 特判去掉（按普通未知块处理）⇒ 组会被切开、判据必红",
    (() => {
      const unrelated = groupProcessBlocks([{ kind: "thinking", text: "a" }, { kind: "other" }, { kind: "thinking", text: "b" }], { turnKey: "T" });
      const merged = unrelated.length === 1 && unrelated[0].kind === "process";
      return !merged && unrelated.some((e) => e.kind === "block" && e.block?.kind === "other");
    })(),
  );
}

// ---------- 每轮末尾操作行落点（对齐安卓 turnTails） ----------
{
  const u1 = { role: "user", text: "q1" };
  const a1 = { role: "assistant", text: "a1" };
  const u2 = { role: "user", text: "q2" };
  const a2 = { role: "assistant", text: "" }; // 只有思考/工具，没有正文
  const a2b = { role: "assistant", text: "a2" };
  const tails = turnTails([u1, a1, u2, a2, a2b]);
  check("turnTails：每轮挂一条，宿主是本轮最后一条有正文的回答", tails.length === 2 && tails[0].reply === a1 && tails[0].user === u1 && tails[1].reply === a2b && tails[1].user === u2);
  const streamingReply = { role: "assistant", text: "还在写", streaming: true };
  check("turnTails：流式中的回答不挂操作行", turnTails([u1, streamingReply], { streaming: true }).length === 0);
  // 被 abort 的空回答（没有正文、只跑了工具）：仍然要挂操作行，否则这一轮没有「回滚/撤回」入口
  const aborted = { role: "assistant", text: "", stopReason: "aborted" };
  const emptyTails = turnTails([{ role: "user", text: "q" }, aborted]);
  check(
    "turnTails：本轮无正文（abort 空回答）时宿主退回最后一条定稿 assistant",
    emptyTails.length === 1 && emptyTails[0].reply === aborted && emptyTails[0].user?.text === "q",
  );
  const toolOnly = { role: "assistant", text: "", blocks: [{ kind: "tool", tool: { name: "bash", state: "done" } }] };
  check("turnTails：只跑了工具的轮次同样可回滚", turnTails([{ role: "user", text: "q" }, toolOnly])[0]?.reply === toolOnly);
  check("turnTails：空轮后面还有正文既时仍归到有正文的那条（不重复挂）", (() => {
    const t = turnTails([{ role: "user", text: "q" }, aborted, { role: "assistant", text: "有正文" }]);
    return t.length === 1 && t[0].reply.text === "有正文";
  })());
  check("turnTails：本轮唯一回答还在流式 ⇒ 不挂（无定稿可挂）", (() => {
    const t = turnTails([{ role: "user", text: "q" }, { role: "assistant", text: "", streaming: true }]);
    return t.length === 0;
  })());
  check("turnTails：会话首条 assistant（无 user）也算一轮、user=null", (() => {
    const t = turnTails([a1]);
    return t.length === 1 && t[0].user === null && t[0].reply === a1;
  })());
  check("turnTails：空输入不炸", turnTails(null).length === 0 && turnTails([]).length === 0);
}

// ---------- 抽屉会话行三态标记（双端对齐 A1） ----------
// 真源 = 安卓 `Ui.kt#statusBadge()`：
//   starting/running/thinking/compacting ⇒ SPINNER（蓝环）；error/aborted ⇒ 红点；
//   **每工作区最新一条已完成未读** ⇒ 绿点；否则无标记。
// 这里用同一份断言跑真实现与 `--selftest` 的旧实现（只把实现改回旧形状）。
function indicatorChecks(impl, sink) {
  const now = Date.now();
  const iso = (msAgo) => new Date(now - msAgo).toISOString();
  const { sessionIndicator: ind, newestUnreadIdsByWorkspace: newest } = impl;
  // 五态表：进行中四个状态一条不许少（start 是两轮之间的瞬态，漏了行首会空一下）
  for (const status of ["starting", "running", "thinking", "compacting"]) {
    sink(
      `sessionIndicator：live+${status} ⇒ streaming`,
      ind({ live: true, status, updatedAt: iso(1000) }, { readAtMs: now }).streaming === true,
    );
  }
  sink(
    "sessionIndicator：进行中四态整表（starting/running/thinking/compacting）一条不少",
    ["starting", "running", "thinking", "compacting"].every(
      (status) => ind({ live: true, status, updatedAt: iso(1000) }, { readAtMs: now }).streaming === true,
    ),
  );
  sink(
    "sessionIndicator：error / aborted ⇒ 不转圈（红点/无标记留给后续）",
    ind({ live: true, status: "error", updatedAt: iso(1000) }, { readAtMs: now }).streaming === false &&
      ind({ live: false, status: "aborted", updatedAt: iso(1000) }, { readAtMs: now }).streaming === false,
  );
  sink(
    "sessionIndicator：非 live 的 running 不算进行中（服务端回收后不永远转圈）",
    ind({ live: false, status: "running", updatedAt: iso(1000) }, { readAtMs: now }).streaming === false,
  );
  // 安卓 `statusBadge()` 规则 1：`lastStatus == "running"` 不看 live/status 也算进行中。
  // 服务端 `rowLastStatus()` 在 `isStreaming/isCompacting` 为真、`status` 还是 `idle` 时就是这样写的 —— 漏了会出现
  // 「安卓在转圈、web 整行无标记」且**同时**被 `isCompletedRow()` 排除在绿点之外（有读数：复核 P2-1）。
  sink(
    "sessionIndicator：lastStatus==running 但 status 还是 idle ⇒ 仍算进行中（安卓 statusBadge 规则 1）",
    ind({ live: false, status: "idle", lastStatus: "running", updatedAt: iso(1000) }, { readAtMs: now }).streaming === true,
  );
  sink(
    "sessionIndicator：lastStatus==running 的行不得同时被标为未读（不双标）",
    ind({ status: "idle", lastStatus: "running", updatedAt: iso(60_000) }, { readAtMs: now - 120_000 }).unread === false,
  );
  sink(
    "sessionIndicator：完成未读 ⇒ unread（单行事实，过早于已读则不标）",
    ind({ live: false, status: null, lastStatus: "done", updatedAt: iso(60_000) }, { readAtMs: now - 120_000 }).unread === true &&
      ind({ updatedAt: iso(180_000) }, { readAtMs: now }).unread === false,
  );
  sink(
    "sessionIndicator：当前会话永远不标未读；streaming 优先于 unread（不双标）",
    ind({ updatedAt: iso(1) }, { readAtMs: 0, isCurrent: true }).unread === false &&
      (() => {
        const r = ind({ live: true, status: "running", updatedAt: iso(1) }, { readAtMs: 0 });
        return r.streaming && !r.unread;
      })(),
  );
  sink("sessionIndicator：坏 updatedAt 不误判", ind({ updatedAt: "nope" }, { readAtMs: 0 }).unread === false);

  // newestUnreadIdsByWorkspace：绿点只给「每工作区最新一条已完成未读」（安卓 newestIdsByWorkspace 同口径）
  const wsA = {
    path: "/repo/a",
    rows: [
      { id: "a-new", lastStatus: "done", updatedAt: iso(1_000) },
      { id: "a-old", lastStatus: "done", updatedAt: iso(60_000) },
    ],
  };
  const wsRunning = {
    path: "/repo/b",
    rows: [
      { id: "b-run", live: true, status: "running", lastStatus: "running", updatedAt: iso(500) },
      { id: "b-done", lastStatus: "done", updatedAt: iso(90_000) },
    ],
  };
  const ids = (set) => [...set].sort().join(",");
  sink(
    "newestUnread：同工作区两条未读只留最新一条（不追溯）",
    ids(newest([wsA], { readAtMs: { "a-new": 0, "a-old": 0 }, currentId: null })) === "a-new",
    ids(newest([wsA], { readAtMs: { "a-new": 0, "a-old": 0 }, currentId: null })),
  );
  sink(
    "newestUnread：最新一条已读 ⇒ 该工作区不亮（更旧的未读也不补）",
    newest([wsA], { readAtMs: { "a-new": now, "a-old": 0 } }).size === 0,
  );
  sink(
    "newestUnread：最新一条是当前会话 ⇒ 该工作区不亮",
    newest([wsA], { readAtMs: { "a-new": 0, "a-old": 0 }, currentId: "a-new" }).size === 0,
  );
  sink(
    "newestUnread：最新一条进行中 ⇒ 该工作区不亮（更旧已完成未读也不追溯）",
    newest([wsRunning], { readAtMs: { "b-run": 0, "b-done": 0 } }).size === 0,
  );
  sink(
    "newestUnread：lastStatus 非完成态（error/aborted/running）不给绿",
    newest([{ rows: [{ id: "e1", lastStatus: "error", updatedAt: iso(1) }] }], { readAtMs: {} }).size === 0 &&
      newest([{ rows: [{ id: "e2", lastStatus: "aborted", updatedAt: iso(1) }] }], { readAtMs: {} }).size === 0,
  );
  sink(
    "newestUnread：老服务端缺 lastStatus ⇒ 按完成算（不因缺字段全灭）",
    ids(newest([{ rows: [{ id: "n1", updatedAt: iso(1) }] }], { readAtMs: {} })) === "n1",
  );
  sink(
    "newestUnread：readAtMs 支持 Map / 函数两种形态（抽屉传的是 localStorage 映射）",
    newest([wsA], { readAtMs: new Map([["a-new", now]]), currentId: null }).size === 0 &&
      newest([wsA], { readAtMs: () => now, currentId: null }).size === 0,
  );
  sink(
    "newestUnread：组内乱序也取时间最大者；跨组各留一条",
    ids(newest([{ rows: [wsA.rows[1], wsA.rows[0]] }, { rows: [{ id: "c1", lastStatus: "done", updatedAt: iso(2) }] }], { readAtMs: {} })) === "a-new,c1",
  );
  sink(
    "newestUnread：坏入参不抛（无参 / null / rows 不是数组 / updatedAt 非法）",
    newest().size === 0 &&
      newest(null).size === 0 &&
      newest([{ rows: null }]).size === 0 &&
      newest([{ rows: [{ id: "x", updatedAt: "nope" }] }]).size === 0,
  );
}
indicatorChecks({ sessionIndicator, newestUnreadIdsByWorkspace }, check);

// ---------- 一键已读时间戳表（platform-intent-r1 B-9；web allReadAt ↔ android withAllReadAt） ----------
// 两端同口径：max(now, 该会话 updatedMs, 旧值)；空 id 跳过；列表外旧条目保留；坏 updatedAt 降级用 now。
function allReadAtChecks(impl, sink) {
  const { allReadAt: fn } = impl;
  const norm = (m) => JSON.stringify(Object.fromEntries(Object.entries(m ?? {}).sort()));
  const eq = (actual, expected) => norm(actual) === norm(expected);
  sink(
    "allReadAt：时间戳取 max(now, updatedMs)（now=100，a=200、b=50 ⇒ a=200,b=100）",
    eq(fn({ a: 10 }, [{ id: "a", updatedAtMs: 200 }, { id: "b", updatedAtMs: 50 }], 100), { a: 200, b: 100 }),
  );
  sink(
    "allReadAt：空列表不改表（保留旧 readAt）",
    eq(fn({ a: 10 }, [], 100), { a: 10 }) && eq(fn({}, [], 100), {}),
  );
  sink(
    "allReadAt：旧值不倒退且列表外旧条目保留（a=500 > max(100,200)）",
    eq(fn({ a: 500, old: 7 }, [{ id: "a", updatedAtMs: 200 }, { id: "b", updatedAtMs: 50 }], 100), { a: 500, old: 7, b: 100 }),
  );
  sink(
    "allReadAt：坏/缺 updatedAt 降级用 now（非法串/缺字段都不写 NaN、不炸）",
    eq(fn({}, [{ id: "a" }, { id: "b", updatedAtMs: "bad" }, { id: "c", updatedAt: "nope" }], 100), { a: 100, b: 100, c: 100 }),
  );
  sink(
    "allReadAt：空 id 跳过；支持 ISO updatedAt 行（state.sessions 形状）",
    eq(fn({}, [{ id: " ", updatedAtMs: 999 }, { id: "a", updatedAt: new Date(200).toISOString() }], 100), { a: 200 }),
  );
  sink(
    "allReadAt：不改入参（返回新对象）",
    (() => {
      const src = { a: 1 };
      const out = fn(src, [{ id: "a", updatedAtMs: 300 }], 100);
      return out !== src && src.a === 1 && out.a === 300;
    })(),
  );
}
allReadAtChecks({ allReadAt }, check);

// ---------- 会话右侧进度条：线性映射 / 与段集合无关 / 端部钳位（chat-scroll-r2 lane W） ----------
{
  // 同一条内容：content=10000、viewport=1000 ⇒ maxScroll=9000，轨道 600px 高、顶在 y=100
  const geo = { contentPx: 10_000, viewportPx: 1_000, railTopPx: 100, railHeightPx: 600 };
  const top = (dy) => progressScrollTop({ ...geo, fingerY: 100 + dy });

  // 线性：轨内每走 60px（1/10 轨高）目标 scrollTop 等差 900px = maxScroll/10，**整条轨道都是有效行程**
  const readouts = [0, 60, 120, 180, 240, 300, 360, 420, 480, 540, 600].map(top);
  const steps = readouts.slice(1).map((v, i) => v - readouts[i]);
  check(
    "progressScrollTop：轨内位移等差 ⇒ scrollTop 等差（线性，含轨底那一格）",
    steps.every((d) => Math.abs(d - 900) < 1e-6),
    steps.map((d) => d.toFixed(0)).join(","),
  );
  check("progressScrollTop：顶=0（最旧）、轨底=maxScroll（最新）", readouts[0] === 0 && readouts[10] === 9_000);
  check(
    "progressScrollTop：中点 = 可滚距离一半（scrollTop = p·maxScroll）",
    top(300) === 4_500,
    `p=0.5 → ${top(300)}`,
  );

  // 死区回归（R2 的核心诉求）：content=2721 / viewport=655 ⇒ maxScroll=2066，轨道 639px 高、顶在 y=146
  {
    const dead = { contentPx: 2_721, viewportPx: 655, railTopPx: 146, railHeightPx: 639 };
    const at = (p) => progressScrollTop({ ...dead, fingerY: 146 + p * 639 });
    const five = [0, 0.25, 0.5, 0.75, 1].map(at);
    const maxScroll = 2_721 - 655;
    check(
      "progressScrollTop：p=0/¼/½/¾/1 ⇒ scrollTop = 0/¼/½/¾/1 个 maxScroll（无死区）",
      five.every((v, i) => Math.abs(v - (i * maxScroll) / 4) < 1e-9),
      five.map((v) => v.toFixed(1)).join(" / "),
    );
    // 老口径在地板前 24% 就不动了：现在轨底最后 1% 仍然按比例走
    check(
      "progressScrollTop：轨底最后一段仍按比例走（p=0.99 未到 maxScroll）",
      Math.abs(at(0.99) - 0.99 * maxScroll) < 1e-9 && at(0.99) < maxScroll,
      `p=0.99 → ${at(0.99).toFixed(1)}（maxScroll ${maxScroll}）`,
    );
  }

  // 与段集合无关：同一 fingerY 在两套完全不同的 segments 布局下答案必须一致。
  // 旧断言只往入参塞了一个「没用的键」+ 指向另一个 contentPx 的 `top()`，坏样本也能过（复核 #5）；
  // 现在两套布局只差 segments，差值必须严格 <1e-9 —— 一旦真的按段吸附/停顿就会立刻红。
  {
    const base = { contentPx: 9_000, viewportPx: 1_000, railTopPx: 100, railHeightPx: 400, fingerY: 100 + 180 };
    const layoutA = progressScrollTop({ ...base, segments: [0, 1200, 4800, 9000] });
    const layoutB = progressScrollTop({ ...base, segments: [0, 4_500, 9_000, 9_000, 9_000] });
    const noSegments = progressScrollTop({ ...base });
    check(
      "progressScrollTop：同一 fingerY 在两套 segments 布局下差值 <1e-9（真无吸附）",
      Math.abs(layoutA - layoutB) < 1e-9 && Math.abs(layoutA - noSegments) < 1e-9,
      `A=${layoutA} B=${layoutB} none=${noSegments}`,
    );
  }
  const otherLayout = progressScrollTop({ ...geo, contentPx: 10_000, viewportPx: 1_000, fingerY: 160, railHeightPx: 300 });
  check("progressScrollTop：轨道高度变了也只按几何走（Δy 等比）", otherLayout === 1_800);

  // 端部钳位：轨外越界不抛、钳到两端
  check(
    "progressScrollTop：fingerY 高于轨道顶 ⇒ 0",
    top(-400) === 0 && progressScrollTop({ ...geo, fingerY: -1e9 }) === 0,
  );
  check(
    "progressScrollTop：fingerY 在轨道底及以下 ⇒ maxScroll（不越过末尾）",
    top(600) === 9_000 && top(900) === 9_000 && progressScrollTop({ ...geo, fingerY: 1e9 }) === 9_000,
  );
  check(
    "progressScrollTop：内容不足一屏 / 轨道未测得 ⇒ 0（不抛）",
    progressScrollTop({ contentPx: 500, viewportPx: 900, railTopPx: 0, railHeightPx: 600, fingerY: 300 }) === 0 &&
      progressScrollTop({ contentPx: 9_000, viewportPx: 900, railTopPx: 0, railHeightPx: 0, fingerY: 300 }) === 0 &&
      progressScrollTop({}) === 0,
  );

  // 刻度位置按**序号**均分（PLAN r5-paging-focus §0.1）：markRatio(k, n) = (k + 0.5) / n
  check("markRatio：首末刻度 = 半格/半格（0.5/n 与 1-0.5/n）", markRatio(0, 10) === 0.05 && Math.abs(markRatio(9, 10) - 0.95) < 1e-12);
  check("markRatio：等距（相邻差恒为 1/n）", [0, 1, 2].every((k) => Math.abs(markRatio(k + 1, 4) - markRatio(k, 4) - 0.25) < 1e-12));
  check(
    "markRatio：与像素长度无关（N=3 时三条刻度固定 1/6、3/6、5/6）",
    [0, 1, 2].map((k) => markRatio(k, 3)).join(",") === "0.16666666666666666,0.5,0.8333333333333334",
    [0, 1, 2].map((k) => markRatio(k, 3)).join(","),
  );
  check("markRatio：k 越界夹到首末、n<=0 给 0（不抛）", markRatio(-3, 4) === markRatio(0, 4) && markRatio(99, 4) === markRatio(3, 4) && markRatio(1, 0) === 0 && markRatio(0, null) === 0);

  // 拖动/点按只决定序号：k = clamp(floor(p*n), 0, n-1)
  check("markSeekIndex：p=0 ⇒ 0、p=1 ⇒ n-1", markSeekIndex(0, 7) === 0 && markSeekIndex(1, 7) === 6);
  check("markSeekIndex：等宽区间落同一序号（不吸附像素）", markSeekIndex(0.14, 7) === 0 && markSeekIndex(0.28, 7) === 1 && markSeekIndex(0.86, 7) === 6);
  check("markSeekIndex：p 越界/NaN 夹紧，n<=0 ⇒ -1", markSeekIndex(-1, 5) === 0 && markSeekIndex(9, 5) === 4 && markSeekIndex(Number.NaN, 5) === 0 && markSeekIndex(0.5, 0) === -1);

  // 窗口块：由「首/末可见刻度序号」算，top = i/n、bottom = (j+1)/n，块高下限 0.06
  const tenMarks = Array.from({ length: 10 }, (_, i) => ({ entryId: `e${i}`, kind: i % 2 ? "ai" : "user" }));
  const winMid = markWindow(tenMarks, 3, 4);
  check("markWindow：块顶/块高 = i/n、(j+1)/n - i/n", Math.abs(winMid.top - 0.3) < 1e-12 && Math.abs(winMid.height - 0.2) < 1e-12);
  const winLast = markWindow(tenMarks, 9, 9);
  check("markWindow：最后一条刻度块底贴轨底（top + height = 1）", Math.abs(winLast.top + winLast.height - 1) < 1e-12);
  const twentyMarks = Array.from({ length: 20 }, (_, i) => ({ entryId: `m${i}`, kind: "user" }));
  check("markWindow：块高下限 0.06（一格 1/20 = 0.05 ⇒ 抬到 0.06）", markWindow(twentyMarks, 5, 5).height === 0.06);
  check("markWindow：块高上限 0.55（跨太多刻度）", markWindow(tenMarks, 0, 9).height === 0.55);
  check("markWindow：空 marks / 越界序号不抛", markWindow([], 0, 0).height === 0.06 && markWindow(tenMarks, -5, -1).top === 0);

  // 预览文案 / 命中区
  check("progressPreviewText：取首个非空行", progressPreviewText("\n\n  第一行  \n第二行") === "第一行");
  check("progressPreviewText：超 40 字截断加省略号", progressPreviewText("字".repeat(60)).length === 41 && progressPreviewText("字".repeat(60)).endsWith("…"));
  check("progressPreviewText：只有附件给占位", progressPreviewText("") === "（附件）" && progressPreviewText(null) === "（附件）");
  check("progressHitTest：右缘 18px 内命中、外面不接管", progressHitTest(990, 1_000) && progressHitTest(983, 1_000) && !progressHitTest(981, 1_000) && !progressHitTest(1_001, 1_000));

  // ---- 窗口块像素长度上限（history-reach-r1 §1）：只换像素，比例语义不变 ----
  const RAIL_PHONE = 623; // 手机 390×844 实测轨道高（DRAFT §1.2）
  check(
    "windowBoxPx：1 轮 55% 被削到 PROGRESS_WINDOW_MAX_PX（96px，改前 = 342.65）",
    windowBoxPx({ top: 0, height: 0.55, railHeightPx: RAIL_PHONE }).height === PROGRESS_WINDOW_MAX_PX &&
      PROGRESS_WINDOW_MAX_PX === 96,
  );
  check("windowBoxPx：1 轮的 50% 退化档同样被削到 96px", windowBoxPx({ top: 0, height: 0.5, railHeightPx: RAIL_PHONE }).height === 96);
  check(
    "windowBoxPx：拖到底块不溢出轨道（top + height <= rail）",
    (() => {
      const box = windowBoxPx({ top: 0.9, height: 0.55, railHeightPx: RAIL_PHONE });
      return Math.abs(box.top - (RAIL_PHONE - box.height)) < 1e-12 && box.top + box.height <= RAIL_PHONE;
    })(),
  );
  check(
    "windowBoxPx：比例优先（0.06 × 623 = 37.38，不被 96 反压）",
    windowBoxPx({ top: 0, height: 0.06, railHeightPx: RAIL_PHONE }).height === 37.38,
    String(windowBoxPx({ top: 0, height: 0.06, railHeightPx: RAIL_PHONE }).height),
  );
  check("windowBoxPx：像素下限 PROGRESS_WINDOW_MIN_PX = 6", windowBoxPx({ top: 0, height: 0.001, railHeightPx: RAIL_PHONE }).height === 6 && PROGRESS_WINDOW_MIN_PX === 6);
  check(
    "windowBoxPx：轨道未测得（rail=0）不抛，给 {top:0,height:0}",
    JSON.stringify(windowBoxPx({ top: 0.4, height: 0.55, railHeightPx: 0 })) === JSON.stringify({ top: 0, height: 0 }) &&
      JSON.stringify(windowBoxPx({})) === JSON.stringify({ top: 0, height: 0 }),
  );
  const cappedHeights = [0.1, 0.2, 0.4, 0.55].map((h) => windowBoxPx({ top: 0, height: h, railHeightPx: RAIL_PHONE }).height);
  check(
    "windowBoxPx：单调不减且短窗口保持原比例（0.1×623=62.3，其余封 96）",
    cappedHeights.every((h, i) => i === 0 || h >= cappedHeights[i - 1]) && cappedHeights[0] === 62.3 && cappedHeights.slice(1).every((h) => h === 96),
    JSON.stringify(cappedHeights),
  );
  check(
    "progressWindowMaxPx：刻度 <= 12 才启用 96px 上限，更多退回纯比例",
    progressWindowMaxPx(1, RAIL_PHONE) === 96 &&
      progressWindowMaxPx(PROGRESS_WINDOW_MAX_PX_TICKS, RAIL_PHONE) === 96 &&
      progressWindowMaxPx(PROGRESS_WINDOW_MAX_PX_TICKS + 1, RAIL_PHONE) === RAIL_PHONE &&
      PROGRESS_WINDOW_MAX_PX_TICKS === 12,
  );
  check(
    "长会话（> 12 刻度）块高不变（0.55 × 623 = 342.65，仍 = 可见范围）",
    windowBoxPx({ top: 0, height: 0.55, railHeightPx: RAIL_PHONE, maxPx: progressWindowMaxPx(40, RAIL_PHONE) }).height === 342.65,
  );

  // ---- 「一键到最早」的体积门（history-reach-r1 §2.4(a)/§3.3）：纯函数守卫，不发请求 ----
  check("fullFetchAllowed：1200 条内放行、1201 起拒绝", fullFetchAllowed(1200) === true && fullFetchAllowed(1201) === false && FULL_MAX_ENTRIES === 1200);
  check("fullFetchAllowed：未知/非法总数一律不放行", fullFetchAllowed(Number.NaN) === false && fullFetchAllowed(undefined) === false && fullFetchAllowed(-1) === false);
  check(
    "oldestJumpPlan：门内 full、超门 paged（jumpToOldest 的守卫）",
    oldestJumpPlan(400).mode === "full" && oldestJumpPlan(1201).mode === "paged" && oldestJumpPlan(1201).total === 1201,
  );
  check(
    "historyPageQuery(limit=0) 省略 limit 参数（= 全量，字符串形状）",
    historyPageQuery("x", null, 0) === "/v1/sessions/x/history",
    historyPageQuery("x", null, 0),
  );

  // ---- 双刻度来自**服务端** marks（PLAN r5 §0.1）：纯搬运，不再用已加载 items 自算 ----
  const serverMarks = [
    { entryId: "u1", kind: "user", preview: "帮我看看这个 bug", turnIndex: 0 },
    { entryId: "a1", kind: "ai", preview: "改好了，原因如下", turnIndex: 0 },
    { entryId: "u2", kind: "user", preview: "再跑一遍", turnIndex: 1 },
  ];
  const marks = progressTickMarks(serverMarks);
  check(
    "progressTickMarks：序号/类型/预览原样搬运（user + ai 两类都在）",
    JSON.stringify(marks.map((m) => [m.index, m.kind, m.preview])) ===
      JSON.stringify([[0, "user", "帮我看看这个 bug"], [1, "ai", "改好了，原因如下"], [2, "user", "再跑一遍"]]),
    JSON.stringify(marks),
  );
  check(
    "progressTickMarks：预览超 40 字再截一次、缺失 entryId 的刻度跳过但序号不挤位",
    progressTickMarks([
      { entryId: "a", kind: "user", preview: "字".repeat(60) },
      { kind: "user", preview: "无 id" },
      { entryId: "c", kind: "ai", preview: "尾" },
    ]).map((m) => m.index).join(",") === "0,2",
  );
  check("progressTickMarks：空输入不抛", progressTickMarks(null).length === 0 && progressTickMarks([]).length === 0);

  // 刻度 ↔ 已加载条目：靠 entryId 认身份，未加载返回 -1（跳转据此决定要不要 around 拉页）
  const loadedItems = [{ role: "user", entryId: "u1" }, { role: "assistant", entryId: "a1" }, { role: "user", entryId: null }];
  check(
    "resolveMarkItemIndex：按 entryId 命中已加载条目",
    resolveMarkItemIndex(serverMarks[1], loadedItems) === 1,
  );
  check(
    "resolveMarkItemIndex：未加载的检查点返回 -1（不按轮次序号猜）",
    resolveMarkItemIndex(serverMarks[2], loadedItems) === -1 && resolveMarkItemIndex({ entryId: "" }, loadedItems) === -1,
  );

  // around 请求路径：跳转到未加载检查点前先取回它的邻域
  check(
    "historyAroundQuery：around=<entryId> + limit 一页",
    historyAroundQuery("s1", "e:9", 60) === "/v1/sessions/s1/history?limit=60&around=e%3A9",
    historyAroundQuery("s1", "e:9", 60),
  );
}

// ---------- R4：每轮行 / 收起全部过程 / 重定位闸门（test/web-model.mjs 只钉纯函数） ----------
{
  // 「收起全部过程」状态：localStorage JSON（按会话），坏数据当没收起过
  check("parseProcessFolded：坏数据当空表", JSON.stringify(parseProcessFolded("oops")) === "{}" && JSON.stringify(parseProcessFolded(null)) === "{}" && JSON.stringify(parseProcessFolded("[1]") ) === "{}");
  check("parseProcessFolded：按会话读回（值为假的不算）", JSON.stringify(parseProcessFolded('{"s1":1,"s2":0}')) === '{"s1":1}');
  check("setProcessFolded：置位/清除不改入参", (() => {
    const base = { s1: 1 };
    const on = setProcessFolded(base, "s2", true);
    const off = setProcessFolded(on, "s1", false);
    return JSON.stringify(base) === '{"s1":1}' && JSON.stringify(on) === '{"s1":1,"s2":1}' && JSON.stringify(off) === '{"s2":1}';
  })());
  check("processFoldLabel：文案随状态取反", processFoldLabel(false) === "收起全部过程" && processFoldLabel(true) === "展开全部过程");
  // foldOpenFor：全收起优先（连流式新块也不重开），其次用户手动（null = 保持），最后 auto
  check("foldOpenFor：全收起时连流式新块也不重开", foldOpenFor({ foldedAll: true, auto: true }) === false && foldOpenFor({ foldedAll: true, touched: true, auto: true }) === false);
  check("foldOpenFor：手动开关过就不自动覆盖", foldOpenFor({ touched: true, auto: true }) === null);
  check("foldOpenFor：默认口径跟 auto", foldOpenFor({ auto: true }) === true && foldOpenFor({ auto: false }) === false);

  // shouldRelocate：只有 user/block/turnEnd 三种 reason 且贴底才重定位；尾部增长一律不跟随
  check("shouldRelocate：user 无条件", shouldRelocate({ pinned: false, reason: "user" }) === true);
  check("shouldRelocate：block / turnEnd 贴底才跟", shouldRelocate({ pinned: true, reason: "block" }) && !shouldRelocate({ pinned: false, reason: "block" }) && shouldRelocate({ pinned: true, reason: "turnEnd" }) && !shouldRelocate({ pinned: false, reason: "turnEnd" }));
  check("shouldRelocate：流式尾部增长即使贴底也不动 scrollTop", shouldRelocate({ pinned: true, reason: "growth" }) === false && shouldRelocate({ pinned: true, reason: "growth", grewByBlock: true }) === true);
}

// ---------- 过程组（dispatch-r10 W1：一轮的过程收成一行，对齐安卓） ----------
// 用户 2026-12-14 截图：旧口径「收起全部过程」把 N 个思考块/工具卡**各自**关掉，一屏仍是 N 行。
// 下面这组能接受任意一份实现（`--selftest` 里换成旧形状再跑同一套，必红）。
const P_BLOCK = (key, kind, extra = {}) => ({ key, kind, index: 0, seq: 0, ...extra });
const P_TOOL = (id, state = "done", name = "bash") => P_BLOCK(`tool:${id}`, "toolCall", { tool: { id, name, state } });
const P_THINK = (i = 0) => P_BLOCK(`thinking:${i}`, "thinking", { text: "想" });
const P_TEXT = (i = 0) => P_BLOCK(`text:${i}`, "text", { text: "汇报" });

/** 分组/组头文案断言（同一份跑真实现与旧实现）。 */
function processGroupChecks(impl, sink) {
  const shape = (entries) => entries.map((e) => (e.kind === "process" ? `P(${e.blocks.length})` : `B(${e.block.key})`)).join("|");

  // ① 思考 + 2 个工具 + 正文 ⇒ 一个组 + 正文在组外（用户看到的「一轮一行」）
  const one = impl.group([P_THINK(0), P_TOOL("a"), P_TOOL("b"), P_TEXT(3)]);
  sink(
    "groupProcessBlocks：思考 + 2 个工具收成 1 组，正文留在组外",
    shape(one) === "P(3)|B(text:3)" && one[0].blocks.length === 3,
    shape(one),
  );

  // ② 中间夹正文 ⇒ 按段落再开一组（不把相隔两段的内容合成一周）
  const two = impl.group([P_THINK(0), P_TOOL("a"), P_TEXT(2), P_TOOL("b")]);
  sink("groupProcessBlocks：中间夹正文时按段落再开一组", shape(two) === "P(2)|B(text:2)|P(1)", shape(two));

  // ③ 同组新增工具进来时组 key 不变（DOM 才会复用，展开态不丢）
  const grew = impl.group([P_THINK(0), P_TOOL("a"), P_TOOL("b")]);
  sink(
    "groupProcessBlocks：同组新增工具时组 key 不变（DOM 复用、展开态不丢）",
    one[0].kind === "process" && grew[0].kind === "process" && grew[0].key === one[0].key,
    `${grew[0]?.key} vs ${one[0]?.key}`,
  );

  // ④ 标题永远计数：`过程 · 思考 N 轮、调用工具 M 次`（0 也显示，缺项不省略）
  sink(
    "processGroupLabel：`过程 · 思考 N 轮、调用工具 M 次`（0 也显式显示）",
    impl.label(one[0]) === "过程 · 思考 1 轮、调用工具 2 次"
      && impl.label(impl.group([P_THINK(0)])[0]) === "过程 · 思考 1 轮、调用工具 0 次"
      && impl.label(impl.group([P_TOOL("a")])[0]) === "过程 · 思考 0 轮、调用工具 1 次"
      && impl.label({ blocks: [] }) === "过程 · 思考 0 轮、调用工具 0 次",
    impl.label(one[0]),
  );

  // ⑤ 手动折叠态同文案（不再「已折叠」）
  sink(
    "processGroupHeaderLabel：手动折叠同计数文案（不随折叠变）",
    impl.header(one[0], { userCollapsed: true }) === "过程 · 思考 1 轮、调用工具 2 次"
      && impl.header(one[0], { userCollapsed: true, active: true, runningToolName: "bash" }) === "过程 · 思考 1 轮、调用工具 2 次"
      && impl.header(two[2], { userCollapsed: true }) === impl.label(two[2]),
    impl.header(one[0], { userCollapsed: true }),
  );

  // ⑥ 运行中同计数文案（不再「运行 bash… / 思考中…」），并随块实时递增
  const grew2 = impl.group([P_THINK(0), P_TOOL("a"), P_THINK(1), P_TOOL("b")]);
  sink(
    "processGroupHeaderLabel：运行中同计数文案 + 实时递增",
    impl.header(one[0], { active: true, runningToolName: "bash" }) === impl.label(one[0])
      && impl.header(one[0], { active: true, runningToolName: null }) === impl.label(one[0])
      && impl.header(one[0], {}) === impl.label(one[0])
      && impl.label(grew2[0]) === "过程 · 思考 2 轮、调用工具 2 次",
    impl.header(one[0], { active: true, runningToolName: "bash" }),
  );

  // ⑦ 坏入参不抛（空数组 / undefined / null）
  sink("groupProcessBlocks：空/坏入参返回空表且不抛", impl.group([]).length === 0 && impl.group(undefined).length === 0 && impl.group(null).length === 0);
}

processGroupChecks({ group: groupProcessBlocks, label: processGroupLabel, header: processGroupHeaderLabel }, check);

// ---------- 分组稳定性 / U1（dispatch-r13）：非空正文一律收组，正文后的过程块另起新组 ----------
// 产线形状：一条 pi assistant message 常同时含 `[thinking, text(汇报), tool_use]`（content[] 保序投影）。
// 冻结口径（PLAN dispatch-r13 §1.1 U1）：非空 text 一律 `open=null`；正文之后的过程块必须落在
// 新的 `grp:<turnKey>:<ordinal+1>`（DOM 上排在正文之后），不得被吸回正文之前的旧组。
// 空正文仍不收组（流式占位不切组）。
function finding9Checks(implGroup, sink) {
  const itemA = { key: "L1:1" };
  const itemB = { key: "L1:2" };
  const ownerOfMap = new Map();
  const owned = (item, block) => {
    ownerOfMap.set(block, item);
    return block;
  };
  const ownerOf = (block) => ownerOfMap.get(block) ?? null;
  const shape = (entries) => entries
    .map((e) => (e.kind === "process" ? `P(${e.key}:${e.blocks.map((b) => b.key).join("+")})` : `B(${e.block.key})`))
    .join("|");

  // ① 同一 message：[thinking, text(空), toolCall] ⇒ 空正文不收组（仍 1 组）；正文变非空 ⇒ 收组，
  //    后续过程块必须另起 grp:u1:1，不得再留在正文前的 grp:u1:0（U1 根因）。
  const think = owned(itemA, P_THINK(0));
  const text = owned(itemA, P_BLOCK("text:1", "text", { index: 1, seq: 1, text: "" }));
  const tool = owned(itemA, P_BLOCK("tool:tool-1", "toolCall", { index: 2, seq: 2, tool: { id: "tool-1", name: "bash", state: "done" } }));
  const empty = implGroup([think, text, tool], { turnKey: "u1", ownerOf });
  sink(
    "U1/Finding-9：同一 message 内空正文不收组（thinking+tool 仍 1 组 grp:u1:0）",
    shape(empty) === "P(grp:u1:0:thinking:0+tool:tool-1)|B(text:1)",
    shape(empty),
  );
  text.text = "过程汇报（非空）";
  const filled = implGroup([think, text, tool], { turnKey: "u1", ownerOf });
  sink(
    "U1：同一 message 内非空正文收组（后面工具另起 grp:u1:1，不在正文前旧组）",
    shape(filled) === "P(grp:u1:0:thinking:0)|B(text:1)|P(grp:u1:1:tool:tool-1)",
    shape(filled),
  );

  // ② 跨 message 的非空正文照旧收组，后一条过程块另起 grp:u1:1
  const think2 = owned(itemA, P_BLOCK("thinking:0", "thinking", { text: "想 1" }));
  const report = owned(itemA, P_BLOCK("text:1", "text", { text: "汇报" }));
  const tool2 = owned(itemB, P_BLOCK("tool:tool-2", "toolCall", { tool: { id: "tool-2", name: "read", state: "done" } }));
  const cross = implGroup([think2, report, tool2], { turnKey: "u1", ownerOf });
  sink(
    "U1：跨 message 的非空正文仍收组（后一条过程块另起 grp:u1:1）",
    shape(cross) === "P(grp:u1:0:thinking:0)|B(text:1)|P(grp:u1:1:tool:tool-2)",
    shape(cross),
  );

  // ③ 同一 message 内末尾的正文（常见汇报形态）照旧：在组外、过程块仍 1 组
  const think3 = owned(itemA, P_BLOCK("thinking:0", "thinking", { text: "想" }));
  const tool3 = owned(itemA, P_BLOCK("tool:tool-3", "toolCall", { tool: { id: "tool-3", name: "bash", state: "done" } }));
  const tail = owned(itemA, P_BLOCK("text:2", "text", { text: "汇报" }));
  const tailed = implGroup([think3, tool3, tail], { turnKey: "u1", ownerOf });
  sink(
    "U1：同一 message 内末尾正文照旧在组外（过程块仍 1 组）",
    shape(tailed) === "P(grp:u1:0:thinking:0+tool:tool-3)|B(text:2)",
    shape(tailed),
  );

  // ④ 用户图一的完整形状：[thinking, text(汇报), toolCall] 在消息 1，消息 2 继续 thinking+toolCall
  //    ⇒ 汇报后的工作全部归新段 grp:u1:1（消息 1 的 tool + 消息 2 的 think/tool），旧组只剩汇报前的思考。
  const u1Think = owned(itemA, P_BLOCK("thinking:0", "thinking", { index: 0, seq: 0, text: "先看看" }));
  const u1Text = owned(itemA, P_BLOCK("text:1", "text", { index: 1, seq: 1, text: "先对现有 0004 做核对" }));
  const u1Tool = owned(itemA, P_BLOCK("tool:t1", "toolCall", { index: 2, seq: 2, tool: { id: "t1", name: "bash", state: "done" } }));
  const u1Think2 = owned(itemB, P_BLOCK("thinking:0", "thinking", { index: 0, seq: 0, text: "继续修" }));
  const u1Tool2 = owned(itemB, P_BLOCK("tool:t2", "toolCall", { index: 1, seq: 1, tool: { id: "t2", name: "bash", state: "running" } }));
  const u1 = implGroup([u1Think, u1Text, u1Tool, u1Think2, u1Tool2], { turnKey: "u1", ownerOf });
  sink(
    "U1（用户图一）：汇报后的后续工作形成新组 grp:u1:1 排在正文之后，不吸回正文前旧组",
    shape(u1) === "P(grp:u1:0:thinking:0)|B(text:1)|P(grp:u1:1:tool:t1+thinking:0+tool:t2)",
    shape(u1),
  );
  sink(
    "U1（用户图一）：旧组 blocks 不含正文后的任何过程块（不吸回）",
    (() => {
      const old = u1.find((e) => e.kind === "process" && e.key === "grp:u1:0");
      const fresh = u1.find((e) => e.kind === "process" && e.key === "grp:u1:1");
      return old && fresh && old.blocks.length === 1 && old.blocks[0] === u1Think
        && fresh.blocks.length === 3 && fresh.blocks.includes(u1Tool) && fresh.blocks.includes(u1Think2) && fresh.blocks.includes(u1Tool2);
    })(),
  );
}

finding9Checks(groupProcessBlocks, check);

// 阴性控制：旧形状①分组恒返回逐块（= 今天的 N 行）；②折叠态文案随 N 变；
// ③旧形状（Finding-9 的 keepsGroupOpen 豁免：同 message 非空正文不收组）⇒ U1 新判据必红。
if (SELFTEST) {
  const oldGrouping = (ordered) => (ordered ?? []).map((block) => ({ kind: "block", block }));
  const redGroup = [];
  processGroupChecks({ group: oldGrouping, label: processGroupLabel, header: processGroupHeaderLabel }, (name, ok) => {
    if (!ok) redGroup.push(name);
  });
  const redGroupCore = redGroup.some((n) => n.includes("收成 1 组")) && redGroup.some((n) => n.includes("组 key 不变"));
  const okGroup = redGroupCore && redGroup.length >= 2;
  if (!okGroup) failures++;
  console.log(`${okGroup ? "PASS" : "FAIL"} SELFTEST 旧形状必红：groupProcessBlocks 恒返回逐块（红 ${redGroup.length} 条：${redGroup.join(" / ") || "无"}）`);

  // 旧形状：折叠/运行态用「已折叠 / 思考中… / 运行 bash…」而不显示计数
  const oldHeader = (group, { userCollapsed = false, active = false, runningToolName = null } = {}) =>
    userCollapsed ? "过程 · 已折叠" : active ? (runningToolName ? `过程 · 运行 ${runningToolName}…` : "过程 · 思考中…") : processGroupLabel(group);
  const redHeader = [];
  processGroupChecks({ group: groupProcessBlocks, label: processGroupLabel, header: oldHeader }, (name, ok) => {
    if (!ok) redHeader.push(name);
  });
  const okHeader = redHeader.some((n) => n.includes("手动折叠同计数文案"));
  if (!okHeader) failures++;
  console.log(`${okHeader ? "PASS" : "FAIL"} SELFTEST 旧形状必红：折叠态文案随 N 变（红 ${redHeader.length} 条：${redHeader.join(" / ") || "无"}）`);

  // 旧形状（dispatch-r13 U1 修前）：同 message 非空正文遇「同 message 后面还有过程块」豁免不收组
  const keepsGroupOpenGroup = (ordered, { turnKey = "", ownerOf = null } = {}) => {
    const list = ordered ?? [];
    const keepsGroupOpen = new Set();
    const itemsWithProcessAfter = new Set();
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const block = list[i];
      const item = ownerOf ? (ownerOf(block) ?? null) : null;
      if (item === null) continue;
      if (block?.kind === "text" && itemsWithProcessAfter.has(item)) keepsGroupOpen.add(block);
      if (block?.kind === "thinking" || block?.kind === "toolCall") itemsWithProcessAfter.add(item);
    }
    const out = [];
    let open = null;
    let ordinal = 0;
    for (const block of ordered ?? []) {
      const item = ownerOf ? (ownerOf(block) ?? null) : null;
      if (block && (block.kind === "thinking" || block.kind === "toolCall")) {
        if (!open) {
          open = { kind: "process", key: `grp:${turnKey}:${ordinal}`, blocks: [], items: [] };
          ordinal += 1;
          out.push(open);
        }
        open.blocks.push(block);
        open.items.push(item);
        continue;
      }
      out.push({ kind: "block", block, item });
      if (block?.kind !== "text" || (String(block.text ?? "").trim() && !keepsGroupOpen.has(block))) open = null;
    }
    return out;
  };
  const redFindings = [];
  finding9Checks(keepsGroupOpenGroup, (name, ok) => {
    if (!ok) redFindings.push(name);
  });
  const okFindings = redFindings.some((n) => n.includes("U1：同一 message 内非空正文收组"))
    && redFindings.some((n) => n.includes("U1（用户图一）：汇报后的后续工作形成新组"));
  if (!redFindings.length || !okFindings) failures++;
  console.log(`${okFindings ? "PASS" : "FAIL"} SELFTEST 旧形状必红：groupProcessBlocks 豁免同 message 非空正文（红 ${redFindings.length} 条：${redFindings.join(" / ") || "无"}）`);

  // 旧形状（连空正文也收组：Finding-9 原始形状）⇒ 空正文不切组判据必红
  const emptyClosesGroup = (ordered, { turnKey = "", ownerOf = null } = {}) => {
    const out = [];
    let open = null;
    let ordinal = 0;
    for (const block of ordered ?? []) {
      const item = ownerOf ? (ownerOf(block) ?? null) : null;
      if (block && (block.kind === "thinking" || block.kind === "toolCall")) {
        if (!open) {
          open = { kind: "process", key: `grp:${turnKey}:${ordinal}`, blocks: [], items: [] };
          ordinal += 1;
          out.push(open);
        }
        open.blocks.push(block);
        open.items.push(item);
        continue;
      }
      out.push({ kind: "block", block, item });
      if (block?.kind === "text") open = null;
    }
    return out;
  };
  const redEmpty = [];
  finding9Checks(emptyClosesGroup, (name, ok) => {
    if (!ok) redEmpty.push(name);
  });
  const okEmpty = redEmpty.some((n) => n.includes("同一 message 内空正文不收组"));
  if (!okEmpty) failures++;
  console.log(`${okEmpty ? "PASS" : "FAIL"} SELFTEST 旧形状必红：空正文也收组（红 ${redEmpty.length} 条：${redEmpty.join(" / ") || "无"}）`);
}

// ---------- 过程组自动开合判据（process-group-fold-r1 P0：本轮还在跑，而不是每条 message 的 streaming） ----------
// 根因（RESEARCH Findings-1）：一轮 = 多条 assistant message，旧判据 `turn.items.some(it => it.streaming)`
// 在每个 message 边界必然翻一次 ⇒ 未触摸组每个流式片段完成瞬间折一次、下一条开流又展开。
// 同一份矩阵也跑旧形状（`--selftest` 必红）。
function turnGroupAutoChecks(impl, sink) {
  sink(
    "turnGroupAuto：有 item 在流式 ⇒ 展开（第 1 行）",
    impl({ hasStreamingItem: true, isTailTurn: true, sessionStreaming: false }) === true,
  );
  sink(
    "turnGroupAuto：段间（工具执行/下一条 message 前）末轮会话仍在跑 ⇒ 保持展开（第 2 行）",
    impl({ hasStreamingItem: false, isTailTurn: true, sessionStreaming: true }) === true,
  );
  sink(
    "turnGroupAuto：轮收口（settled：无 item 流式且会话不忙）⇒ 折叠（第 3 行）",
    impl({ hasStreamingItem: false, isTailTurn: true, sessionStreaming: false }) === false,
  );
  sink(
    "turnGroupAuto：非末轮旧组不得被会话级 busy 顶开（第 4 行）",
    impl({ hasStreamingItem: false, isTailTurn: false, sessionStreaming: true }) === false,
  );
  sink(
    "turnGroupAuto：非末轮且不忙 ⇒ 折叠（第 5 行）",
    impl({ hasStreamingItem: false, isTailTurn: false, sessionStreaming: false }) === false,
  );
  sink(
    "turnGroupAuto：缺省/空入参当作全 false（不抛）",
    impl() === false && impl({}) === false,
  );
  sink(
    "turnGroupAuto：null 入参也当作全 false（不抛 TypeError）",
    impl(null) === false,
  );
}

turnGroupAutoChecks(turnGroupAuto, check);

// 阴性控制（`--selftest`）：把 `turnGroupAuto` 改回旧形状 `Boolean(hasStreamingItem)` ⇒ 第 2 行必红。
if (SELFTEST) {
  const src = fs.readFileSync(path.join(HERE, "..", "packages", "web", "model-view.js"), "utf8");
  const needle = "  return Boolean(hasStreamingItem) || (Boolean(isTailTurn) && Boolean(sessionStreaming));";
  const mutated = src.replace(needle, "  return Boolean(hasStreamingItem);");
  if (mutated === src) {
    failures++;
    console.log("FAIL SELFTEST 未能替换 turnGroupAuto 的实现（源码形状变了？）");
  } else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pgturn-"));
    stageEndpointDeps(dir);
    const file = path.join(dir, "model-view.old.mjs");
    fs.writeFileSync(file, mutated);
    const mod = await import(pathToFileURL(file).href);
    const red = [];
    turnGroupAutoChecks(mod.turnGroupAuto, (name, ok) => {
      if (!ok) red.push(name);
    });
    const okRow2 = red.some((n) => n.includes("第 2 行"));
    const ok = okRow2 && red.length === 1;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：turnGroupAuto = hasStreamingItem（红 ${red.length} 条：${red.join(" / ") || "无"}）`,
    );
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 阴性控制 2（`--selftest`）：解构改回 `= {}`（null 入参抛 TypeError）⇒ null 样本必红。
if (SELFTEST) {
  const src = fs.readFileSync(path.join(HERE, "..", "packages", "web", "model-view.js"), "utf8");
  const needle = "  const { hasStreamingItem = false, isTailTurn = false, sessionStreaming = false } = input ?? {};";
  const throwSrc = src.replace(needle, "  const { hasStreamingItem = false, isTailTurn = false, sessionStreaming = false } = input;");
  if (throwSrc === src) {
    failures++;
    console.log("FAIL SELFTEST2 未能替换 turnGroupAuto 的解构（源码形状变了？）");
  } else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pgturn-null-"));
    stageEndpointDeps(dir);
    const file = path.join(dir, "model-view.null.mjs");
    fs.writeFileSync(file, throwSrc);
    const mod = await import(pathToFileURL(file).href);
    let nullRed = false;
    try {
      turnGroupAutoChecks(mod.turnGroupAuto, (name, ok) => {
        if (!ok && name.includes("null")) nullRed = true;
      });
    } catch (err) {
      nullRed = String(err?.message ?? err).includes("hasStreamingItem");
    }
    if (!nullRed) failures++;
    console.log(`${nullRed ? "PASS" : "FAIL"} SELFTEST2 null 入参必红（解构无兜底）`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- r6-compat C-W：血缘徽标 / 面包屑 / session_added 插入 / 插件通知标签 ----------
{
  const PARENT = "11111111-aaaa-bbbb-cccc-000000000001";
  const CHILD = "22222222-aaaa-bbbb-cccc-000000000002";
  const GRAND = "33333333-aaaa-bbbb-cccc-000000000003";

  // 徽标：无血缘一个都不画（恒显示会让这一条立刻红）
  check("lineageBadge：无 lineage / 空 lineage / 无父无子 ⇒ null", lineageBadge(null) === null
    && lineageBadge(undefined) === null
    && lineageBadge({ parentId: null, childIds: [], relation: null, source: null }) === null);

  // 父边：文案按 relation，source:"pi" 补（TUI）
  const handoffChild = lineageBadge({ parentId: PARENT, childIds: [], relation: "handoff", source: "hub", depth: 1, kind: "renew", goal: "收口 r6" });
  check("lineageBadge：handoff 父 ⇒ `⇄ 交棒自 <父短id>`", handoffChild?.parent?.text === `⇄ 交棒自 ${PARENT.slice(0, 8)}` && handoffChild.parent.relation === "handoff", handoffChild?.parent?.text);
  check("lineageBadge：handoff 父不挂（TUI）", handoffChild?.parent?.tui === false && !handoffChild.parent.text.includes("TUI"));
  const forkChild = lineageBadge({ parentId: GRAND, childIds: [], relation: "fork", source: "pi", depth: 1 });
  check("lineageBadge：fork 父 ⇒ `⑂ 派生自 <父短id>（TUI）`", forkChild?.parent?.text === `⑂ 派生自 ${GRAND.slice(0, 8)}（TUI）`, forkChild?.parent?.text);
  check("lineageBadge：父边短 id 长度为 8", forkChild?.parent?.short === shortSessionId(GRAND) && forkChild.parent.short.length === 8);

  // 子边：按 relation 换文案；父行没有 relation 时按首个子行的 relation，再不济 fork
  const twoKids = [CHILD, GRAND];
  const forkParent = lineageBadge({ parentId: null, childIds: twoKids, relation: null, source: null });
  check("lineageBadge：两个子 ⇒ `⑂ 派生出 2`", forkParent?.children?.text === "⑂ 派生出 2" && forkParent.children.count === 2, forkParent?.children?.text);
  check("lineageBadge：父行没有 relation 时问子行（handoff）", lineageBadge({ childIds: twoKids, relation: null }, { childRelationOf: () => "handoff" })?.children?.text === "⇄ 交棒给 2");
  check("lineageBadge：子行 relation 也没有才兜底 fork", lineageBadge({ childIds: twoKids, relation: null }, { childRelationOf: () => null })?.children?.text === "⑂ 派生出 2");
  check("lineageBadge：本行 relation 优先于子行", lineageBadge({ childIds: twoKids, relation: "handoff" }, { childRelationOf: () => "fork" })?.children?.text === "⇄ 交棒给 2");
  check("lineageBadge：坏 lineage（非对象/空 id）不抛", lineageBadge("oops") === null && lineageBadge({ parentId: "", childIds: ["", null] }) === null);

  // 子会话列表折叠：≤5 条全列，多于 5 条给「还有 N 个」
  check("lineageChildRestText：5 条以内不折叠", lineageChildRestText(5, 5) === "" && lineageChildRestText(3, 3) === "");
  check("lineageChildRestText：8 条列出 5 条 ⇒ 还有 3 个", lineageChildRestText(5, 8) === "还有 3 个");
  check("lineageChildRestText：坏值不编造余数", lineageChildRestText(undefined, undefined) === "" && lineageChildRestText(-1, 3) === "还有 3 个");

  // 面包屑：祖先 › 父 › 当前，最多 3 段，更长的折叠成 …
  const rows = new Map([
    [GRAND, { id: GRAND, name: "研讨总纲", lineage: { parentId: null, childIds: [PARENT] } }],
    [PARENT, { id: PARENT, name: "收口 r6 兼容", lineage: { parentId: GRAND, childIds: [CHILD] } }],
    [CHILD, { id: CHILD, preview: "网页展示血缘", lineage: { parentId: PARENT, childIds: [] } }],
  ]);
  const rowOf = (id) => rows.get(id) ?? undefined;
  check("lineageCrumbs：链 ≤3 段时逐段列出（祖先 › 父 › 当前）", lineageCrumbText(lineageCrumbs(CHILD, rowOf)) === "研讨总纲 › 收口 r6 兼容 › 网页展示血缘", lineageCrumbText(lineageCrumbs(CHILD, rowOf)));
  check("lineageCrumbs：只有自己（没有父）⇒ 空数组（顶栏不挂空面包屑）", lineageCrumbs(GRAND, rowOf).length === 0 && lineageCrumbs("nope", rowOf).length === 0);
  const deep = new Map(rows);
  deep.set("deep-1", { id: "deep-1", name: "更早的祖先", lineage: { parentId: "deep-2", childIds: [] } });
  deep.set("deep-2", { id: "deep-2", name: "最早的祖先", lineage: { parentId: null, childIds: ["deep-1"] } });
  deep.set(GRAND, { id: GRAND, name: "研讨总纲", lineage: { parentId: "deep-1", childIds: [PARENT] } });
  const deepRowOf = (id) => deep.get(id) ?? undefined;
  const deepCrumbs = lineageCrumbs(CHILD, deepRowOf);
  check("lineageCrumbs：超过 3 层折叠成行首 `…`（只留 3 段）", lineageCrumbText(deepCrumbs) === "… › 研讨总纲 › 收口 r6 兼容 › 网页展示血缘" && deepCrumbs.length === 4 && deepCrumbs[0].ellipsis === true, lineageCrumbText(deepCrumbs));
  check("lineageCrumbs：最后一段是当前会话，其余段可跳转", deepCrumbs.at(-1).current === true && deepCrumbs.at(-1).id === CHILD
    && JSON.stringify(deepCrumbs.filter((c) => !c.current && c.id).map((c) => c.id)) === JSON.stringify([GRAND, PARENT]));
  check("lineageCrumbs：环（A↔B）不死循环", (() => {
    const loop = new Map([
      ["a", { id: "a", name: "A", lineage: { parentId: "b" } }],
      ["b", { id: "b", name: "B", lineage: { parentId: "a" } }],
    ]);
    const got = lineageCrumbs("a", (id) => loop.get(id));
    return got.length === 2 && lineageCrumbText(got) === "B › A";
  })());
  check("lineageCrumbs：没标题退回短 id，长标题截断", (() => {
    const m = new Map([["p1", { id: "p1", lineage: { parentId: "p2" } }], ["p2", { id: "p2", name: "第一二三四五六七八九十十一十二", lineage: { parentId: null } }]]);
    const got = lineageCrumbs("p1", (id) => m.get(id));
    return got.at(-1).label === "p1" && got[0].label.endsWith("…") && got[0].label.length === 13;
  })());

  // session_added：置顶 + 同 id 不重复；无 id / 坏入参原样返回
  const existing = [{ id: PARENT, updatedAt: "2026-12-10T11:00:00.000Z" }, { id: "x", updatedAt: "2026-12-09T11:00:00.000Z" }];
  const inserted = insertSessionRow(existing, { id: CHILD, updatedAt: "2026-12-10T12:00:00.000Z", lineage: { parentId: PARENT, relation: "handoff" } });
  check("insertSessionRow：新行置顶，旧行顺序不变", inserted.length === 3 && inserted[0].id === CHILD && inserted[1].id === PARENT && inserted[2].id === "x");
  check("insertSessionRow：不改入参", existing.length === 2 && existing[0].id === PARENT);
  const replay = insertSessionRow(inserted, { id: CHILD, updatedAt: "2026-12-10T12:30:00.000Z" });
  check("insertSessionRow：同 id 重放不重复（替换成最新快照）", replay.length === 3 && replay[0].updatedAt === "2026-12-10T12:30:00.000Z" && replay.filter((r) => r.id === CHILD).length === 1);
  check("insertSessionRow：坏入参不抛", insertSessionRow(null, { id: CHILD }).length === 1 && insertSessionRow(existing, null) === existing && insertSessionRow(existing, {}) === existing);

  // session_deleted（dispatch-r7 W1）：摘行三态 + 计数同步（同一份断言也跑旧形状，见 --selftest）
  removeRowChecks(removeSessionRow, check);
  check("SESSION_DELETED_NOTE：提示文案 = 「这个会话已被删除」（契约口径，不是错误文案）", SESSION_DELETED_NOTE === "这个会话已被删除", SESSION_DELETED_NOTE);

  // new 徽标 30s
  check("newRowBadge：30s 内亮，过期不亮", newRowBadge(1_000 + 30_000, 1_000) === true && newRowBadge(1_000 + 30_000, 1_031_000) === false);
  check("newRowBadge：缺 expiresAt 不亮", newRowBadge(undefined, 1_000) === false && newRowBadge("oops", 1_000) === false);

  // 插件通知标签：合法 / 无 kind / 非法 / 无标签 / 多空格
  const kick = notifyTagOf("【pi:handoff:kickoff】 # 收口 r6 兼容");
  check("notifyTagOf：`【pi:handoff:kickoff】` 合法", kick?.source === "handoff" && kick.kind === "kickoff" && kick.body === "# 收口 r6 兼容" && kick.tag === "【pi:handoff:kickoff】", JSON.stringify(kick));
  const bare = notifyTagOf("【pi:handoff】正文");
  check("notifyTagOf：无 kind 合法（kind=null）", bare?.source === "handoff" && bare.kind === null && bare.body === "正文");
  check("notifyTagOf：标签后多空格也认（正文 trim）", notifyTagOf("【pi:handoff:kickoff】    # goal  ")?.body === "# goal");
  check("notifyTagOf：无标签 ⇒ null", notifyTagOf("帮我看下这个报错") === null && notifyTagOf("") === null && notifyTagOf(null) === null && notifyTagOf(undefined) === null);
  check("notifyTagOf：非法标签一律不认（手敲的【】不当系统条）",
    notifyTagOf("【注意】普通用户消息") === null
    && notifyTagOf("【pi:】空 source") === null
    && notifyTagOf("【pi: handoff】冒号后空格") === null
    && notifyTagOf("【pi:handoff kickoff】kind 前没冒号") === null
    && notifyTagOf("【pi:Handoff:kickoff】大写") === null
    && notifyTagOf("[pi:handoff] 半角括号") === null
    && notifyTagOf("【pi:handoff:kickoff:extra】多一个冒号") === null);
  check("notifyTagOf：标签不在开头 ⇒ null（正文里提到不算）", notifyTagOf("前言【pi:handoff】后置") === null);
}

// ---------- peek-mode-r1：只看一眼不该拉起 pi（`GET /v1/sessions/:id` → 连不连流） ----------
/**
 * rewind-fidelity-r1 + attach-relay-rewind：`attachReadOnly` 矩阵（只拦桌面 owner attach 且 relay
 * 未连接/不支持 rewind；idle/viewer 留空；connected+ops 含 rewind 放行）。
 */
const peekAttachReadOnlyChecks = (peek) =>
  [
    ["live ⇒ false", { live: true, viewer: { pid: 1, alive: true, mode: "owner" } }, false],
    ["idle（未运行）⇒ false", { live: false }, false],
    ["viewer ⇒ false", { live: false, viewer: { pid: 2, alive: true, mode: "viewer" } }, false],
    ["桌面 owner attach（无 relay / 旧服务端）⇒ true", { live: false, viewer: { pid: 3, alive: true, mode: "owner" } }, true],
    ["过期 owner（alive:false）⇒ false", { live: false, viewer: { pid: 4, alive: false, mode: "owner" } }, false],
    ["坏入参 null ⇒ false", null, false],
    ["attach relay connected+ops 含 rewind ⇒ false（放行）", { live: false, viewer: { pid: 5, alive: true, mode: "owner" }, session: { relay: { connected: true, ops: ["rewind"] } } }, false],
    ["attach relay connected+ops 含 rewind 且多 op ⇒ false", { live: false, viewer: { pid: 5, alive: true, mode: "owner" }, session: { relay: { connected: true, ops: ["other", "rewind"] } } }, false],
    ["attach relay connected=false（ops 含 rewind 也不放）⇒ true", { live: false, viewer: { pid: 5, alive: true, mode: "owner" }, session: { relay: { connected: false, ops: ["rewind"] } } }, true],
    ["attach relay connected+ops=[] ⇒ true", { live: false, viewer: { pid: 5, alive: true, mode: "owner" }, session: { relay: { connected: true, ops: [] } } }, true],
    ["attach relay connected+ops=[other]（无 rewind）⇒ true", { live: false, viewer: { pid: 5, alive: true, mode: "owner" }, session: { relay: { connected: true, ops: ["other"] } } }, true],
    ["兼容顶层 detail.relay connected+rewind ⇒ false", { live: false, viewer: { pid: 5, alive: true, mode: "owner" }, relay: { connected: true, ops: ["rewind"] } }, false],
    ["冷 hub（session:null + 顶层 detail.relay connected+rewind）⇒ false", { live: false, viewer: { pid: 5, alive: true, mode: "owner" }, session: null, relay: { connected: true, ops: ["rewind"] } }, false],
    ["relay 坏值（字符串/数组/connected 非布尔/ops 非数组）⇒ true", { live: false, viewer: { pid: 5, alive: true, mode: "owner" }, session: { relay: { connected: "true", ops: "rewind" } } }, true],
    ["relay ops 混入非字符串（只剩 rewind 仍算）⇒ false", { live: false, viewer: { pid: 5, alive: true, mode: "owner" }, session: { relay: { connected: true, ops: [1, null, "rewind", "x"] } } }, false],
    ["health capabilities 有 attach-rewind 但 session.relay 缺字段 ⇒ true（不因全局能力放行）", { live: false, viewer: { pid: 5, alive: true, mode: "owner" }, capabilities: ["attach-relay", "attach-rewind"] }, true],
    ["attach relay 支持 rewind 但不影响 idle/viewer ⇒ true/false 分别按 desktopAttach", { live: false, viewer: { pid: 6, alive: true, mode: "viewer" }, session: { relay: { connected: true, ops: ["rewind"] } } }, false],
  ].map(([label, input, want]) => ({ name: `peekState attachReadOnly：${label}`, ok: peek(input)?.attachReadOnly === want }));
{
  // live：自己就是 owner，输入区不挂提示行，行为与改动前一致
  const live = peekState({ live: true, session: { id: "s1" }, viewer: { pid: 4242, alive: true, mode: "owner" } });
  check("peekState：live ⇒ live/非只读/无提示", live.live === true && live.readOnly === false && live.note === "");
  check("peekState：live 时 viewer 原样转出（mode 缺省按 owner）", live.viewer?.pid === 4242 && live.viewer?.alive === true && live.viewer?.mode === "owner");
  check("peekState：live ⇒ attachReadOnly=false（旧 readOnly 语义保留）", live.attachReadOnly === false && live.readOnly === false);

  // 另一处打开（mode:"viewer"）：只读 + 「发送即接管」。这是本轮的核心文案口径
  const peeked = peekState({ live: false, viewer: { pid: 777, alive: true, mode: "viewer" } });
  check("peekState：非 live + viewer ⇒ readOnly + 只读文案（且不连流）", peeked.readOnly === true && peeked.note === PEEK_NOTE_VIEWER && peeked.follow === false);
  check("peekState：只读文案说清「另一处打开」与「发送即接管」", peeked.note.includes("另一处打开") && peeked.note.includes("发送即接管"));
  check("peekState：viewer 模式透出（不是被当 owner 吞掉）", peeked.viewer?.mode === "viewer" && peeked.viewer?.pid === 777);

  // 非 live 且没有 viewer（进程没跑 / 老服务端没有 viewer 字段）：退化成「未运行」，不谎称另一处打开
  const idle = peekState({ live: false });
  check("peekState：非 live 无 viewer ⇒ 未运行文案（老服务端降级）", idle.readOnly === true && idle.viewer === null && idle.note === PEEK_NOTE_IDLE);
  check("peekState：未运行文案不冒充接管", !idle.note.includes("接管") && idle.note.includes("未运行"));

  // LIVE-1R：归属未知（ownerUnavailable:true）⇒ 不能显示空闲/发送即启动，要明确未知 + 修复入口
  const unknown = peekState({ live: false, ownerUnavailable: true });
  check("peekState：ownerUnavailable 透出且不连流/只读", unknown.ownerUnavailable === true && unknown.follow === false && unknown.readOnly === true && unknown.viewer === null);
  check("peekState：ownerUnavailable 文案不是「未运行 · 发送即启动」且有 doctor 修复入口", unknown.note === PEEK_NOTE_OWNER_UNAVAILABLE && unknown.note !== PEEK_NOTE_IDLE && unknown.note.includes("归属未知") && unknown.note.includes("doctor") && !unknown.note.includes("发送即启动"));
  check("peekState：自有 live 不标 ownerUnavailable（服务端不给就不冒充）", peekState({ live: true, ownerUnavailable: true }).note === "");

  // viewer 存在但字段缺失/坏值：结构稳定（不抛、不造假 pid）
  const thin = peekState({ live: false, viewer: {} });
  check("peekState：viewer 字段缺失 ⇒ pid=null / alive=false / mode=owner", thin.viewer?.pid === null && thin.viewer?.alive === false && thin.viewer?.mode === "owner");
  check("peekState：viewer 坏值不编 pid", peekState({ live: false, viewer: { pid: "x", mode: "viewer" } }).viewer?.pid === null);
  // 桌面在写（活 mode:owner）⇒ **要连**（attach 零 spawn，既有能力），文案也不是「发送即接管」
  const desktop = peekState({ live: false, viewer: { pid: 9, alive: true, mode: "owner" } });
  check("peekState：桌面在写 ⇒ follow=true（attach 零 spawn，必须实时跟随）", desktop.follow === true && desktop.live === false && desktop.readOnly === true);
  check("peekState：桌面在写的文案是「实时跟随（只读）」而不是「发送即接管」", desktop.note === PEEK_NOTE_DESKTOP && desktop.note.includes("实时跟随") && !desktop.note.includes("接管"));
  check("peekState：桌面 owner attach 才 attachReadOnly=true（旧 readOnly 仍为 true）", desktop.attachReadOnly === true && desktop.readOnly === true);
  check("peekState：idle/viewer 的 attachReadOnly=false（回退允许走 /tree）", idle.attachReadOnly === false && peeked.attachReadOnly === false);
  for (const row of peekAttachReadOnlyChecks(peekState)) check(row.name, row.ok);
  check("peekState：mode:viewer 不 follow（/events 会 404 not_live）", peeked.follow === false);
  check("peekState：指针过期（alive:false）退化成未运行（不冒充接管）", peekState({ live: false, viewer: { pid: 9, alive: false, mode: "viewer" } }).note === PEEK_NOTE_IDLE);

  // attach-relay-rewind：session.relay 解析、attachRewind 判据与文案不变（仍「实时跟随（只读）」提示）
  const desktopRelay = peekState({
    live: false,
    viewer: { pid: 9, alive: true, mode: "owner" },
    session: { id: "s1", relay: { connected: true, ops: ["rewind", 7, null] } },
  });
  check("peekState：desktop owner attach + session.relay connected+rewind ⇒ attachReadOnly=false / attachRewind=true",
    desktopRelay.attachReadOnly === false && desktopRelay.attachRewind === true);
  check("peekState：attachRelay 透出 connected/ops(过滤非字符串)/rewind",
    desktopRelay.attachRelay?.connected === true && JSON.stringify(desktopRelay.attachRelay?.ops) === JSON.stringify(["rewind"]) &&
      desktopRelay.attachRelay?.rewind === true);
  check("peekState：relay 放行不改 peek 文案与 follow/readOnly 旧语义（仍「实时跟随」且 follow=true）",
    desktopRelay.note === PEEK_NOTE_DESKTOP && desktopRelay.follow === true && desktopRelay.readOnly === true &&
      desktopRelay.note.includes("实时跟随") && !desktopRelay.note.includes("接管"));
  const desktopNoRelay = peekState({ live: false, viewer: { pid: 9, alive: true, mode: "owner" } });
  check("peekState：old server 无 relay ⇒ attachReadOnly=true / attachRewind=false / attachRelay 默认空",
    desktopNoRelay.attachReadOnly === true && desktopNoRelay.attachRewind === false &&
      desktopNoRelay.attachRelay?.connected === false && JSON.stringify(desktopNoRelay.attachRelay?.ops) === "[]" &&
      desktopNoRelay.attachRelay?.rewind === false);
  for (const [label, relay] of [
    ["relay 字符串", { session: { relay: "rewind" } }],
    ["relay 数组", { session: { relay: ["rewind"] } }],
    ["relay connected 字符串", { session: { relay: { connected: "true", ops: ["rewind"] } } }],
    ["relay ops 字符串", { session: { relay: { connected: true, ops: "rewind" } } }],
    ["relay ops=[other]", { session: { relay: { connected: true, ops: ["other"] } } }],
    ["relay connected=false", { session: { relay: { connected: false, ops: ["rewind"] } } }],
  ]) {
    const s = peekState({ live: false, viewer: { pid: 9, alive: true, mode: "owner" }, ...relay });
    check(`peekState 阴控（${label}）⇒ attachReadOnly=true / attachRewind=false`,
      s.attachReadOnly === true && s.attachRewind === false && s.attachRelay?.rewind === false);
  }
  check("peekState 阴控：capabilities 声明 attach-rewind 也不能在 relay 缺字段时放行",
    peekState({
      live: false,
      viewer: { pid: 9, alive: true, mode: "owner" },
      capabilities: ["attach-relay", "attach-rewind"],
      session: { id: "s1" },
    }).attachReadOnly === true);

  // 坏入参：null / undefined / 非对象 / 字符串 live ⇒ 一律按「不能连」降级（宁可不实时，不拉起 pi）
  for (const bad of [null, undefined, {}, { live: "true" }, { live: 1 }, "nope", 7]) {
    const s = peekState(bad);
    check(`peekState：坏入参 ${JSON.stringify(bad) ?? String(bad)} ⇒ live=false / readOnly=true / attachReadOnly=false / 不连流`, s.live === false && s.readOnly === true && s.attachReadOnly === false && s.follow === false);
  }
  check("peekState：数组/非对象 viewer 当没有（不把字符串解构出脏字段）", peekState({ live: false, viewer: "live" }).viewer === null);
}

// 阴性控制（`--selftest`）：attachReadOnly 误用 `!live`（idle/viewer 也预拦只读）⇒ 矩阵必红。
if (SELFTEST) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wj-peek-"));
  try {
    stageSelectionModelDeps(dir);
    const modelSrc = fs.readFileSync(path.join(HERE, "..", "packages", "web", "model.js"), "utf8");
    const cases = [
      {
        label: "旧形状必红：attachReadOnly 误用 !live（idle/viewer 也预拦）",
        from: "const attachReadOnly = !live && desktopAttach && !relayRewind;",
        to: "const attachReadOnly = !live;",
        hit: (row) => row.name.includes("idle") || row.name.includes("viewer"),
      },
      {
        label: "旧形状必红：忽略 relay rewind（桌面 owner attach 恒预拦）",
        from: "const attachReadOnly = !live && desktopAttach && !relayRewind;",
        to: "const attachReadOnly = !live && desktopAttach;",
        hit: (row) => row.name.includes("connected+ops 含 rewind"),
      },
      {
        label: "阴控必红：只认 session.relay 不兼容 detail.relay",
        from: "const topRelay = detail?.relay;",
        to: "const topRelay = null;",
        hit: (row) => row.name.includes("顶层 detail.relay"),
      },
      {
        label: "阴控必红：ops 不过滤非字符串/坏值时也放行",
        from: 'const relayRewind = relayConnected && relayOps.includes("rewind");',
        to: 'const relayRewind = relayConnected && Array.isArray(relayRaw?.ops);',
        hit: (row) => row.name.includes("ops=[]"),
      },
    ];
    for (const c of cases) {
      const mutated = modelSrc.replace(c.from, c.to);
      const applied = mutated !== modelSrc;
      const f = path.join(dir, `model-${Math.random().toString(36).slice(2)}.js`);
      fs.writeFileSync(f, mutated);
      let red = [];
      if (applied) {
        const mod = await import(pathToFileURL(f).href);
        red = peekAttachReadOnlyChecks(mod.peekState).filter((row) => !row.ok);
      }
      const ok = applied && red.some(c.hit);
      if (!ok) failures++;
      console.log(
        `${ok ? "PASS" : "FAIL"} SELFTEST ${c.label}`
          + (applied ? "" : "（替换未命中源码）")
          + `（红 ${red.length} 条：${red.map((row) => row.name).join(" / ") || "无"}）`,
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- 抽屉搜索：工作区命中组（2026-12-13 用户报「搜 netease 没有匹配的会话」） ----------
{
  const ws = [
    { path: "/home/u/netease-mini-player/", name: "netease-mini-player", sessions: 94, live: 0, lastUsedAt: "2026-12-12T06:49:15.417Z" },
    { path: "/home/u/netease-cloud-music-api", name: "netease-cloud-music-api", sessions: 1, live: 0, lastUsedAt: "2026-11-07T01:55:00.664Z" },
    { path: "/home/u/pi-hub-suite", name: "pi-hub-suite", sessions: 40, live: 1, lastUsedAt: null },
  ];
  const hits = workspaceHitGroups(ws, "Netease", ["/home/u/pi-hub-suite"]);
  check("workspaceHitGroups：netease 搜索给出工作区命中组（尾斜杠归一 + 大小写不敏感）", hits.length === 2, String(hits.length));
  check("workspaceHitGroups：命中组只带组头（rows=[]，sessions 取服务端口径 94/1）",
    hits.length === 2 && hits.every((g) => g.rows.length === 0) && hits[0].sessions === 94 && hits[1].sessions === 1, JSON.stringify(hits.map((g) => g.sessions)));
  check("workspaceHitGroups：已载入的组不重复补（existingPaths 去重）", workspaceHitGroups(ws, "pi-hub", ["/home/u/pi-hub-suite"]).length === 0);
  check("workspaceHitGroups：空 needle 不产生命中", workspaceHitGroups(ws, "   ", []).length === 0 && workspaceHitGroups(ws, null, []).length === 0);
  check("workspaceHitGroups：坏入参不抛（workspaces 非数组 / 条目缺 path）",
    workspaceHitGroups(null, "x", []).length === 0 && workspaceHitGroups([{}, { path: null }], "x", []).length === 0);
  check("workspaceHitGroups：名字命中（路径不带 needle）也算", workspaceHitGroups([{ path: "/w/abc", name: "netease" }], "netease", []).length === 1);
  // 2026-12-24 Bug 1：已移动/已删除的工作区（exists=false）不当作搜索命中；旧服务端缺字段 = 仍可命中。
  check("workspaceHitGroups：exists=false 的旧工作区不算命中",
    workspaceHitGroups([{ path: "/home/u/pi-hub-suite", name: "pi-hub-suite", exists: false }], "pi-hub", []).length === 0);
  check("workspaceHitGroups：缺 exists 字段（旧服务端）仍可命中",
    workspaceHitGroups([{ path: "/home/u/pi-hub", name: "pi-hub" }], "pi-hub", []).length === 1);
}

// ---------- mobile-ux-r1：工作区「不活跃」纯函数（契约 A）+ 「收起本轮」（契约 B） ----------
/**
 * 工作区不活跃 + 收起本轮可见性/最后一轮的纯函数矩阵（接受任意实现，`--selftest` 换旧形状必红）。
 */
function uxPureChecks(impl, sink) {
  const { workspaceIsInactive: isInactive, inactiveSectionTitle: sectionTitle, inactiveMenuLabel: menuLabel, inactiveWorkspaceGroups: extraGroups, lastTurnItems: lastTurn, collapseRunVisibility: visibility } = impl;
  const ws = [
    { path: "/w/a/", sessions: 3, live: 0, lastUsedAt: "2026-12-14T00:00:00Z", inactive: true },
    { path: "/w/b", sessions: 2, live: 1, lastUsedAt: null, inactive: false },
    { path: "/w/c", sessions: 1, live: 0, lastUsedAt: null },
  ];
  sink(
    "workspaceIsInactive：inactive:true 命中且路径归一（/w/a/ == /w/a）",
    isInactive(ws, "/w/a") === true && isInactive(ws, "/w/a/") === true,
  );
  sink(
    "workspaceIsInactive：inactive:false / 缺字段（旧服务端）一律 false（不隐藏）",
    isInactive(ws, "/w/b") === false && isInactive(ws, "/w/c") === false && isInactive(ws, "/w/missing") === false,
  );
  sink(
    "workspaceIsInactive：空路径/坏入参不抛",
    isInactive(null, "/w/a") === false && isInactive(ws, "") === false && isInactive(ws, null) === false,
  );
  sink(
    "inactiveSectionTitle：逐字「已标记不活跃（N）」",
    sectionTitle(3) === "已标记不活跃（3）" && sectionTitle(0) === "已标记不活跃（0）" && sectionTitle("x") === "已标记不活跃（0）",
  );
  sink(
    "inactiveMenuLabel：未标记 / 已标记两态文案",
    menuLabel(false) === "标记为不活跃" && menuLabel(true) === "取消不活跃标记",
  );
  const extra = extraGroups(ws, ["/w/b"]);
  sink(
    "inactiveWorkspaceGroups：只收 inactive:true 且跳过已有路径；只带组头（rows=[]）",
    extra.length === 1 && extra[0].path === "/w/a" && extra[0].rows.length === 0 && extra[0].sessions === 3,
  );
  sink(
    "inactiveWorkspaceGroups：坏入参不抛",
    extraGroups(null, []).length === 0 && extraGroups([{}, { path: null, inactive: true }], []).length === 0,
  );
  const u0 = { role: "user", key: "u0" };
  const a0 = { role: "assistant", key: "a0" };
  const u1 = { role: "user", key: "u1" };
  const a1 = { role: "assistant", key: "a1" };
  const notice = { role: "user", messageType: "custom_message" };
  const withNotice = lastTurn([u0, a0, u1, notice, a1]);
  sink("lastTurnItems：自定义通知不另起一轮", withNotice.length === 3 && withNotice[0] === u1 && withNotice[1] === notice && withNotice[2] === a1);
  const last = lastTurn([u0, a0, u1, a1]);
  sink("lastTurnItems：从最后一个 user 起到末尾（上一轮不进）", last.length === 2 && last[0] === u1 && last[1] === a1);
  sink(
    "lastTurnItems：无 user / 空会话 / 坏入参",
    lastTurn([]).length === 0 && lastTurn(null).length === 0 && lastTurn([a0]).length === 1 && lastTurn([a0])[0] === a0,
  );
  sink(
    "collapseRunVisibility：本轮有展开组 **且** 视野在过程中部 ⇒ 显示；任一不满足 ⇒ 隐藏（X18 同 android 0.52.0）",
    visibility(true, true) === true
      && visibility(true, false) === false
      && visibility(false, true) === false
      && visibility(false, false) === false
      && visibility(1, "yes") === true
      && visibility(null, undefined) === false,
  );
}
uxPureChecks(
  { workspaceIsInactive, inactiveSectionTitle, inactiveMenuLabel, inactiveWorkspaceGroups, lastTurnItems, collapseRunVisibility },
  check,
);

/** 折叠态 runCollapsed 矩阵（接受任意实现，`--selftest` 换旧形状必红）。 */
function uxRunFoldChecks(impl, sink) {
  const { resolve, mark, is, clear, remember } = impl;
  clear();
  remember("grp:t1:0", true);
  sink("resolveFoldOpen：本轮已被收起时，用户点开过的组仍保持用户记忆（open=true）", resolve("grp:t1:0", { runCollapsed: true, auto: true }) === true);
  sink("resolveFoldOpen：本轮已被收起时，新流式组（无记忆/touched）不得自动重开（false）", resolve("grp:t1:1", { runCollapsed: true, auto: true }) === false);
  sink("resolveFoldOpen：runCollapsed 不覆盖用户手动 touched 的组", resolve("grp:t1:2", { runCollapsed: true, touched: true, auto: true }) === null);
  sink("resolveFoldOpen：未标记 runCollapsed 时维持原口径（流式 auto 展开）", resolve("grp:t2:0", { auto: true }) === true);
  mark("u1");
  const marked = is("u1") === true;
  clear();
  sink("markRunCollapsed / isRunCollapsed：记本轮 key，clearFoldMemory 清空", marked && is("u1") === false);
}
{
  const fold = await import("../packages/web/fold-memory.js");
  uxRunFoldChecks(
    { resolve: fold.resolveFoldOpen, mark: fold.markRunCollapsed, is: fold.isRunCollapsed, clear: fold.clearFoldMemory, remember: fold.rememberFold },
    check,
  );

  if (SELFTEST) {
    const legacy = {
      workspaceIsInactive: (workspaces, rawPath) =>
        (Array.isArray(workspaces) ? workspaces : []).some((w) => normalizeWorkspacePath(w?.path) === normalizeWorkspacePath(rawPath)),
      inactiveSectionTitle,
      inactiveMenuLabel,
      inactiveWorkspaceGroups,
      lastTurnItems: (items) => (Array.isArray(items) ? items.slice() : []),
      collapseRunVisibility: () => true,
    };
    const red = [];
    uxPureChecks(legacy, (name, ok) => {
      if (!ok) red.push(name);
    });
    const okPure =
      red.some((name) => name.includes("缺字段（旧服务端）一律 false"))
      && red.some((name) => name.includes("从最后一个 user 起到末尾"))
      && red.some((name) => name.includes("视野在过程中部"));
    if (!okPure) failures++;
    console.log(
      `${okPure ? "PASS" : "FAIL"} SELFTEST 旧形状必红：ux 纯函数（inactive 忽略字段 / lastTurnItems 不切片 / visibility 恒 true；红 ${red.length} 条）`,
    );
    const legacyResolve = (key, { foldedAll = false, touched = false, auto = false } = {}) => {
      const remembered = fold.recallFold(key);
      if (remembered !== null && !foldedAll) return remembered;
      return foldOpenFor({ foldedAll, touched, auto });
    };
    const redRun = [];
    uxRunFoldChecks(
      { resolve: legacyResolve, mark: fold.markRunCollapsed, is: fold.isRunCollapsed, clear: fold.clearFoldMemory, remember: fold.rememberFold },
      (name, ok) => {
        if (!ok) redRun.push(name);
      },
    );
    const okRun = redRun.some((name) => name.includes("新流式组（无记忆/touched）不得自动重开"));
    if (!okRun) failures++;
    console.log(
      `${okRun ? "PASS" : "FAIL"} SELFTEST 旧形状必红：resolveFoldOpen 忽略 runCollapsed（新流式组自动重开；红 ${redRun.length} 条）`,
    );
  }
}

// ---------- 阴性控制（`--selftest`）：把实现改回旧形状 ⇒ 核心断言必红 ----------
// 旧形状（X18 前）： `jumpControlsVisibility` 不看方向（离开贴底就两键都弹）、`jumpDirectionAfter` 不看方向、
// `viewportInExpandedProcessMiddle` 不看视野是否在组中部（只看有展开组）。拷一份 `web/model-view.js`
// 换成旧实现再跑**同一份**断言。
if (SELFTEST) {
  const src = fs.readFileSync(path.join(HERE, "..", "packages", "web", "model-view.js"), "utf8");
  const controls = [
    {
      label: "jumpControlsVisibility 改回旧形状（不看方向，离开贴底就两键都弹）",
      find: /export function jumpControlsVisibility\([\s\S]*?\n\}\n/,
      replace: [
        "export function jumpControlsVisibility(input = {}) {",
        "  const { following = false, atBottom = false } = input ?? {};",
        "  const away = !following && !atBottom;",
        "  return { showOldest: away, showLatest: away };",
        "}",
        "",
      ].join("\n"),
      run: (mod, sink) => runJumpControlsChecks(mod.jumpControlsVisibility, sink),
      hit: "只弹「↑ 最早」",
    },
    {
      label: "jumpDirectionAfter 恒返回 newer（不看滚动方向）",
      find: 'if (next < prev - tol) return "older";',
      replace: 'if (next < prev - tol) return "newer";',
      run: (mod, sink) => runJumpDirectionChecks(mod.jumpDirectionAfter, sink),
      hit: "往上滚（scrollTop 变小）⇒ older",
    },
    {
      label: "viewportInExpandedProcessMiddle 改回旧形状（只看有展开组，不看视野是否在组中部）",
      find: /export function viewportInExpandedProcessMiddle\([\s\S]*?\n\}\n/,
      replace: [
        "export function viewportInExpandedProcessMiddle(input = {}) {",
        "  const { expandedKeys = [] } = input ?? {};",
        "  return Boolean(expandedKeys && expandedKeys.size);",
        "}",
        "",
      ].join("\n"),
      run: (mod, sink) => runViewportMiddleChecks(mod.viewportInExpandedProcessMiddle, sink),
      hit: "组头在视口内或组尾在视口内",
    },
  ];
  for (const control of controls) {
    const mutated = src.replace(control.find, control.replace);
    if (mutated === src) {
      console.error(`SELFTEST: 未能替换 ${control.label}（源码形状变了？）`);
      failures++;
      continue;
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wj-model-"));
    stageEndpointDeps(dir);
    const file = path.join(dir, "model-view.old.mjs");
    fs.writeFileSync(file, mutated);
    const mod = await import(pathToFileURL(file).href);
    const red = [];
    control.run(mod, (name, ok) => {
      if (!ok) red.push(name);
    });
    const ok = red.some((name) => name.includes(control.hit));
    if (!ok) failures++;
    console.log(`${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：${control.label}（红 ${red.length} 条：${red.join(" / ") || "无"}）`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}


// ---------- 回滚命名 / 回滚量（2026-12-13 用户：「撤回本轮会跳太多」）----------
{
  const check = (name, ok, detail = "") => {
    if (!ok) failures++;
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  };
  // 只有「最后一轮 + 本轮无正文」才叫撤回本轮；历史轮一律回滚（旧实现按有无正文命名，满屏同名键）
  check("最后一轮 + 无正文 ⇒ 「撤回本轮」", turnActionRewindLabel({ isLast: true, hasText: false }) === "撤回本轮");
  check("最后一轮 + 有正文 ⇒ 「回滚」", turnActionRewindLabel({ isLast: true, hasText: true }) === "回滚");
  check("历史轮 + 无正文 ⇒ 「回滚」（不再冒充撤回本轮）", turnActionRewindLabel({ isLast: false, hasText: false }) === "回滚");
  check("历史轮 + 有正文 ⇒ 「回滚」", turnActionRewindLabel({ isLast: false, hasText: true }) === "回滚");
  check("坏入参不抛（缺字段/undefined 当历史轮）", turnActionRewindLabel() === "回滚" && turnActionRewindLabel({}) === "回滚");

  const items = [
    { role: "user", text: "u1" },
    { role: "assistant", text: "a1" },
    { role: "user", text: "u2" },
    { role: "assistant", text: "a2" },
    { role: "user", text: "u3" },
    { role: "assistant", text: "a3" },
  ];
  const first = rewindTurnInfo(items, items[0]);
  check("历史轮回滚：切掉后面 5 条且 isLast=false（要确认）", first.ok && first.cut === 5 && first.isLast === false, JSON.stringify(first));
  const last = rewindTurnInfo(items, items[4]);
  check("最后一轮回滚：切掉后面 1 条且 isLast=true（不需确认）", last.ok && last.cut === 1 && last.isLast === true, JSON.stringify(last));
  check("目标不在列表里 ⇒ ok=false（不弹确认也不动手）", rewindTurnInfo(items, { role: "user" }).ok === false);
  check("坏入参（items 不是数组 / undefined）⇒ ok=false 不抛", rewindTurnInfo(null, items[0]).ok === false && rewindTurnInfo(undefined, undefined).ok === false);
  check("空列表 ⇒ ok=false", rewindTurnInfo([], items[0]).ok === false);

  // 阴性控制：把命名规则改回「只看有没有正文」的旧实现 ⇒ 历史轮那两条必红
  const legacyLabel = ({ hasText = false } = {}) => (hasText ? "回滚" : "撤回本轮");
  const redLegacy = items.length > 0 && legacyLabel({ hasText: false }) === "撤回本轮";
  const historicalWouldBreak = legacyLabel({ hasText: false }) !== turnActionRewindLabel({ isLast: false, hasText: false });
  const ok = redLegacy && historicalWouldBreak;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：命名改回「只看有无正文」⇒ 历史轮变「撤回本轮」`);
}

// ---------- 阴性控制（`--selftest`）：状态语义改回旧形状 ⇒ 上面同一份断言必红 ----------
if (SELFTEST) {
  // 旧实现①：streaming 集合没 `starting`（行首在两轮之间会空一下）
  const legacyIndicatorNoStarting = (row, { readAtMs = 0, isCurrent = false } = {}) => {
    const status = String(row?.status ?? "");
    const streaming = Boolean(row?.live) && ["running", "thinking", "compacting"].includes(status);
    const updated = Date.parse(row?.updatedAt ?? "");
    const unread = !streaming && !isCurrent && Number.isFinite(updated) && updated > (Number(readAtMs) || 0);
    return { streaming, unread };
  };
  // 旧实现③：漏掉安卓 `statusBadge()` 规则 1（`lastStatus == "running"` 不看 live/status 也算进行中）
  const legacyIndicatorNoLastRunning = (row, { readAtMs = 0, isCurrent = false } = {}) => {
    const status = String(row?.status ?? "");
    const streaming = Boolean(row?.live) && ["starting", "running", "thinking", "compacting"].includes(status);
    const updated = Date.parse(row?.updatedAt ?? "");
    const unread = !streaming && !isCurrent && Number.isFinite(updated) && updated > (Number(readAtMs) || 0);
    return { streaming, unread };
  };
  // 旧实现②：未读 = 「所有未读」（不分工作区、不取最新），绿点会被历史未读长期点亮
  const legacyAllUnread = (groups) => {
    const out = new Set();
    for (const group of Array.isArray(groups) ? groups : []) {
      for (const row of Array.isArray(group?.rows) ? group.rows : []) {
        if (!row?.id) continue;
        const at = Date.parse(row?.updatedAt ?? "");
        if (Number.isFinite(at)) out.add(row.id);
      }
    }
    return out;
  };
  const controls = [
    {
      needle: "live+starting",
      impl: { sessionIndicator: legacyIndicatorNoStarting, newestUnreadIdsByWorkspace },
      note: "streaming 集合删 starting",
    },
    {
      needle: "lastStatus==running",
      impl: { sessionIndicator: legacyIndicatorNoLastRunning, newestUnreadIdsByWorkspace },
      note: "漏掉安卓 statusBadge 规则 1（lastStatus==running）",
    },
    {
      needle: "同工作区两条未读只留最新一条",
      impl: { sessionIndicator, newestUnreadIdsByWorkspace: legacyAllUnread },
      note: "未读改回「所有未读」",
    },
  ];
  for (const control of controls) {
    const red = [];
    indicatorChecks(control.impl, (name, ok) => {
      if (!ok) red.push(name);
    });
    const coreRed = red.some((name) => name.includes(control.needle));
    const ok = coreRed && red.length >= 2;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：${control.note}（红 ${red.length} 条：${red.join(" / ") || "无"}）`,
    );
  }
}

// ---------- 阴性控制（`--selftest`）：摘行改回旧形状 ⇒ 上面的断言必红 ----------
if (SELFTEST) {
  // 旧形状①：只剩一句 `sessions.filter(...)`（返回裸数组：没有 removed/计数同步，也不保「不命中同一实例」）
  const legacyFilterOnly = (sessions, id) => (Array.isArray(sessions) ? sessions : []).filter((row) => row?.id !== id);
  // 旧形状②：摘行对，但 `sessionTotal` 原样转出（「加载更早（n/total）」会长期偏 1）
  const legacyNoTotal = (sessions, id, sessionTotal) => {
    const list = Array.isArray(sessions) ? sessions : [];
    const hit = list.some((row) => row?.id === id);
    return { sessions: hit ? list.filter((row) => row.id !== id) : list, sessionTotal, removed: hit };
  };
  const controls = [
    { needle: "命中 ⇒ 新数组摘掉那一行", impl: legacyFilterOnly, note: "摘行改回一句 filter（无计数/无同一实例）" },
    { needle: "sessionTotal 同步减 1", impl: legacyNoTotal, note: "计数不同步（sessionTotal 原样转出）" },
  ];
  for (const control of controls) {
    const red = [];
    removeRowChecks(control.impl, (name, ok) => {
      if (!ok) red.push(name);
    });
    const coreRed = red.some((name) => name.includes(control.needle));
    const ok = coreRed && red.length >= 2;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：removeSessionRow ${control.note}（红 ${red.length} 条：${red.join(" / ") || "无"}）`,
    );
  }
}

// 抽屉预览：时间窗和条数只限定首屏，展开保留已展示的行。
function previewChecks(impl, report) {
  const now = Date.parse("2026-12-21T18:00:00Z");
  const ctx = { cutoff: now - 12 * 3_600_000, limit: 5 };
  const row = (id, delta) => ({ id, updatedAt: new Date(ctx.cutoff + delta).toISOString() });
  const old = Array.from({ length: 12 }, (_, i) => row("old" + i, -i - 1));
  const recent = Array.from({ length: 7 }, (_, i) => row("new" + i, i));
  const rows = [...old, ...recent];
  const ids = (items) => items.map((r) => r.id).join(",");
  report("预览：12h 边界包含，早 1ms 排除；旧置顶不占 5 个名额", ids(impl(rows, ctx)) === ids(recent.slice(0, 5)));
  report("预览：展开保留已展示的 5 条，按组序补 5 条", ids(impl(rows, ctx, 5 + SESSION_EXPAND_STEP)) === ids([...old.slice(0, 5), ...recent.slice(0, 5)]));
  report("预览：没有近期行从 0 展开到 5，末页不重复", !impl(old, ctx).length && impl(old, ctx, 5).length === 5 && impl(old, ctx, 15).length === 12);
  report("预览：搜索不截断，时间不限仍尊重用户上限", impl(rows, { ...ctx, searching: true }).length === 19 && ids(impl(rows, { cutoff: 0, limit: 3 })) === ids(old.slice(0, 3)));
  report("预览：正在工作算活动，仅 live 或坏日期不算", ids(impl([{ id: "idle", live: true }, { id: "busy", live: true, liveness: "active" }], ctx)) === "busy");
}
previewChecks(sessionPreview, check);
{
  const { normalizePreviewHours, normalizePreviewLimit } = await import("../packages/web/model-settings.js");
  check("预览：偏好缺失或坏值回退 12h / 5", [null, undefined, "", -1, "bad"].every((v) => normalizePreviewHours(v) === "12" && normalizePreviewLimit(v) === "5"));
  check("预览：不限时间与自选上限可持久化", normalizePreviewHours("0") === "0" && normalizePreviewLimit("20") === "20");
}

// R4（用户 2026-12-14：「切换的 icon 旁边带文字解释」）：icon 旁常驻的就是这三条文案，
// 由 drawer.js#applyWorkspaceSortButton 写进 `#sort-label`（web-ui 钉住这处接线，这里钉文案本身）。
check(
  "R4 workspaceSortLabel 三档一一对应（recent / interaction / size）",
  WORKSPACE_SORT_MODES.map((mode) => workspaceSortLabel(mode.id)).join("|") ===
    "排序：最近活跃|排序：客户端交互|排序：工作区体积",
);

if (SELFTEST) {
  const red = [];
  previewChecks((rows, ctx, target) => rows.slice(0, target || ctx.limit), (name, ok) => { if (!ok) red.push(name); });
  check("SELFTEST 只切前 N 行会丢失近期行且破坏展开，必须检出", red.length >= 3);
}

// ---------- 复核 P2-3（登记债）：live 轮的身份键不随 prepend 平移 ----------
{
  const { turnKeyOf } = await import("../packages/web/process-group.js");
  const liveUser = { role: "user", key: "u:live:7:1734000000000", text: "在流式那一轮的提问", live: true };
  const liveAssistant = { role: "assistant", key: "m:1", blocks: [], streaming: true, live: true };
  const older = [
    { role: "user", entryId: "h-u0", text: "更早一问" },
    { role: "assistant", entryId: "h-a0", blocks: [] },
  ];
  const before = [liveUser, liveAssistant];
  const after = older.concat([liveUser, liveAssistant]);
  check("turnKeyOf：live user 带 key ⇒ 轮 key 就是它（不是 idx:0）",
    turnKeyOf(before, liveAssistant) === liveUser.key && !turnKeyOf(before, liveAssistant).startsWith("idx:"),
    turnKeyOf(before, liveAssistant));
  check("turnKeyOf：prepend 更早历史后（下标平移 2）轮 key 不变",
    turnKeyOf(after, liveAssistant) === turnKeyOf(before, liveAssistant),
    `${turnKeyOf(before, liveAssistant)} -> ${turnKeyOf(after, liveAssistant)}`);
  {
    const hUser = { role: "user", entryId: "h-u0" };
    const hAssistant = { role: "assistant", blocks: [] };
    const nUser = { role: "user" };
    const nAssistant = { role: "assistant" };
    check("turnKeyOf：历史项仍用 entryId；无 key 无 entryId 才退回 idx（老数据兜底）",
      turnKeyOf([hUser, hAssistant], hAssistant) === "h-u0" && turnKeyOf([nUser, nAssistant], nAssistant) === "idx:0");
    const notice = { role: "user", entryId: "cm-notice", messageType: "custom_message", text: "注入提醒" };
    const preNotice = { role: "assistant", entryId: "a-pre", blocks: [] };
    const postNotice = { role: "assistant", entryId: "a-post", blocks: [] };
    const withNotice = [hUser, preNotice, notice, postNotice];
    check("turnKeyOf：custom_message 切段，提醒前后 assistant 不共轮（过程组不把后段搬到提醒上方）",
      turnKeyOf(withNotice, preNotice) === "h-u0" && turnKeyOf(withNotice, postNotice) === "cm-notice",
      `${turnKeyOf(withNotice, preNotice)} / ${turnKeyOf(withNotice, postNotice)}`);
  }
  const echo = await import("../packages/web/echo.js");
  const a = echo.optimisticUserItem("一"), b = echo.optimisticUserItem("二");
  check("optimisticUserItem 带稳定 key（两次发送不同）", Boolean(a.key) && Boolean(b.key) && a.key !== b.key, `${a.key} vs ${b.key}`);
  check("live user key 不依赖下标（key 里不出现 idx:）", !String(a.key).includes("idx:"));
}

// ---------- web-scroll-anchor-r1（S7）：阅读锚 / 跟随闸 / 折叠补偿的纯函数矩阵 ----------
// 语义对照安卓 `ReadAnchor.kt#anchorAction` / `ExpandAnchor.kt#expandCompensation|convergeCompensation`。
// 同一份断言既跑真实现，也在 `--selftest` 里跑两种旧形状（必红）。
/**
 * `readAnchorAction` 的矩阵（R1/R2/R4 的唯一裁决）。
 * @param {(input:object)=>string} fn
 * @param {(name:string, ok:boolean, detail?:string)=>void} sink
 */
function readAnchorChecks(fn, sink) {
  const anchor = { entryId: "e-1", itemKey: null, offsetPx: -120 };
  sink("readAnchorAction：不在贴底、用户没动、没有互斥 ⇒ restore（把锚点放回原偏移）",
    fn({ anchor, atBottom: false, userScrolledUp: false, compensating: false, jumping: false }) === "restore");
  sink("readAnchorAction：贴底（pinned 且真在底部）⇒ rebase（交给跟随通道，不硬纠）",
    fn({ anchor, atBottom: true }) === "rebase");
  sink("readAnchorAction：这一帧用户真的上滑了 ⇒ rebase（认用户落点）",
    fn({ anchor, userScrolledUp: true }) === "rebase" && fn({ anchor, atBottom: true, userScrolledUp: true }) === "rebase");
  sink("readAnchorAction：折叠补偿进行中 ⇒ skip（R3 有自己的通道，不许抢）",
    fn({ anchor, compensating: true }) === "skip");
  sink("readAnchorAction：进度轨手势 / 显式跳转 / prepend 恢复 ⇒ skip（R4 互斥）",
    fn({ anchor, jumping: true }) === "skip" && fn({ anchor, jumping: true, atBottom: true }) === "skip");
  sink("readAnchorAction：没有锚点 ⇒ rebase；坏入参不抛",
    fn({ anchor: null }) === "rebase" && fn() === "rebase" && fn(undefined) === "rebase");
}

/** `compensationFor` 的三档（小 / 大 / 超视口）+ 第二笔只补残差。 */
function compensationChecks(fn, sink) {
  const small = fn(8, null);
  sink("compensationFor（小）：组体长高 8px ⇒ 第一笔补 8px、允许第二笔",
    small.px === 8 && small.second === true && small.rollback === false, JSON.stringify(small));
  sink("compensationFor（小）：高度变化在容差内（≤1px）⇒ 不补",
    (() => { const r = fn(0.6, null); return r.px === 0 && r.second === false; })());
  const big = fn(600, null);
  sink("compensationFor（大）：展开 600px ⇒ 第一笔 600px；折叠 −600px ⇒ 第一笔 −600px（同号）",
    big.px === 600 && big.second === true && fn(-600, null).px === -600, JSON.stringify(big));
  sink("compensationFor（大，第二笔）：残差 30px ⇒ 第二笔只补 30px（不乘增益）、不再有第三笔",
    (() => { const r = fn(600, 30); return r.px === 30 && r.second === false && r.rollback === false; })());
  sink("compensationFor（大，收敛）：残差 1.5px ⇒ 收工；补过头（残差 −4）也收工、不回滚",
    fn(600, 1.5).px === 0 && fn(600, 1.5).second === false && fn(600, -4).px === 0 && fn(600, -4).rollback === false);
  const huge = fn(20000, null);
  sink("compensationFor（超视口）：组体长高 20000px ⇒ 第一笔照期望值补满（钳位交给浏览器），可补第二笔",
    huge.px === 20000 && huge.second === true && fn(-20000, null).px === -20000, JSON.stringify(huge));
  sink("compensationFor（超视口，第二笔）：被钳住后残差 15000px ⇒ 只补残差 15000（不是 20000 再来一遍）",
    (() => { const r = fn(20000, 15000); return r.px === 15000 && r.second === false; })());
  sink("compensationFor：残差比第一笔还大 ⇒ 测量不可信，回滚；坏入参不抛",
    fn(600, 900).rollback === true && fn(NaN, null).px === 0 && fn(600, "x").px === 0);
}

/** `followGateTransition` 的矩阵（复核 L-SA-REVIEW P2-2：跟随闸的状态迁移）。 */
function followGateChecks(fn, sink) {
  const T = (input) => fn(input);
  sink("followGate：被动 scroll（scrollTop 没动）+ 贴底 ⇒ 不改变 pinned（旧写法会在这里开到 true）",
    T({ top: 1200, prev: 1200, atBottom: true, pinned: false }) === false);
  sink("followGate：被动 scroll + 离底 ⇒ 不改变 pinned（已是 true 也不许关）",
    T({ top: 1200, prev: 1200, atBottom: false, pinned: true }) === true);
  sink("followGate：用户往下滚 + 真贴底 ⇒ 开闸（唯一开闸形态）",
    T({ top: 1300, prev: 1200, atBottom: true, pinned: false }) === true);
  sink("followGate：用户往下滚但没贴底 ⇒ 保持原状态（不许靠 32px 容差开闸）",
    T({ top: 1300, prev: 1200, atBottom: false, pinned: false }) === false
      && T({ top: 1300, prev: 1200, atBottom: false, pinned: true }) === true);
  sink("followGate：用户往上滚（越过 2px）⇒ 无条件失跟",
    T({ top: 1100, prev: 1200, atBottom: true, pinned: true }) === false);
  sink("followGate：亚像素抖动（±2px 内）⇒ 不动；坏入参不抛",
    T({ top: 1201, prev: 1200, atBottom: true, pinned: false }) === false
      && T({ top: 1199, prev: 1200, atBottom: true, pinned: true }) === true
      && T() === false);
}

readAnchorChecks(readAnchorAction, check);
compensationChecks(compensationFor, check);
followGateChecks(followGateTransition, check);

/** `foldGrowthTrusted`：实测位移与组体高度变化的合法性（安卓 expandGrowthMatchesMeasured 的 web 对应物）。 */
check("foldGrowthTrusted：差在 max(4px, 2%) 内算可信，否则不可信；坏入参不抛",
  foldGrowthTrusted(600, 590) === true && foldGrowthTrusted(600, 200) === false
  && foldGrowthTrusted(0, 3) === true && foldGrowthTrusted(0, 9) === false && foldGrowthTrusted(undefined, undefined) === true);

// ---------- dispatch-r11 W2：缓存口径（merge upsert / hasOlder truncated）+ 组内分页三态 + 工作区 tier 分页 ----------
{
  // ① 非翻页刷新：preferIncoming upsert —— 长度不缩、同 id 取新值、新行排前、旧窗口保留
  const existing = [
    { id: "a", name: "a-old", cwd: "/w/a", updatedAt: "2026-12-14T03:00:00Z" },
    { id: "b", name: "b-keep", cwd: "/w/a", updatedAt: "2026-12-14T02:00:00Z" },
    { id: "c", name: "c-old", cwd: "/w/b", updatedAt: "2026-12-14T01:00:00Z" },
  ];
  const incoming = [
    { id: "d", name: "d-new", cwd: "/w/a", updatedAt: "2026-12-14T05:00:00Z" },
    { id: "a", name: "a-new", cwd: "/w/a", updatedAt: "2026-12-14T04:00:00Z" },
  ];
  const merged = mergeSessionPages(existing, incoming, { preferIncoming: true });
  check(
    "W2 mergeSessionPages(preferIncoming)：长度不缩（旧窗口 3 行 + 新行 1 行 = 4）",
    merged.length === 4 && existing.every((row) => merged.some((m) => m.id === row.id)),
    merged.map((r) => r.id).join(","),
  );
  check(
    "W2 mergeSessionPages(preferIncoming)：同 id 取新值（a 的 name 被 incoming 覆盖），新行排在前",
    merged.find((r) => r.id === "a")?.name === "a-new" && merged.find((r) => r.id === "c")?.name === "c-old" && merged[0].id === "d",
    JSON.stringify(merged.map((r) => [r.id, r.name])),
  );
  check(
    "W2 mergeSessionPages 默认（翻页）仍先到先得（旧行为不变）",
    mergeSessionPages(existing, incoming).find((r) => r.id === "a")?.name === "a-old",
  );

  // ② D4：hasOlderSessions 与 truncated 联动
  check("W2 hasOlderSessions：truncated=true 时 total 缺失/已满也算还有更早", hasOlderSessions(5, 5, true) === true && hasOlderSessions(null, 5, true) === true);
  check("W2 hasOlderSessions：truncated=false 退回 total>loaded", hasOlderSessions(5, 5, false) === false && hasOlderSessions(6, 5, false) === true);

  // ③ olderSessionsQuery 带 cwd（服务端精确过滤）且空 cwd 不拼参数
  check(
    "W2 olderSessionsQuery 带 cwd（与 before/hide_empty 叠加，路径编码）",
    olderSessionsQuery("2026-12-14T00:00:00.000Z", 200, { hideEmpty: true, cwd: "/w/a" }) ===
      `/v1/sessions?limit=200&before=${encodeURIComponent("2026-12-14T00:00:00.000Z")}&hide_empty=1&cwd=${encodeURIComponent("/w/a")}` &&
      olderSessionsQuery(null, 40, { hideEmpty: true, cwd: "/w/a" }) === `/v1/sessions?limit=40&hide_empty=1&cwd=${encodeURIComponent("/w/a")}`,
  );
  check(
    "W2 olderSessionsQuery 空/空白 cwd ≡ 不带（不抛错、参数形状不变）",
    olderSessionsQuery(null, 40, { hideEmpty: true, cwd: "   " }) === "/v1/sessions?limit=40&hide_empty=1",
  );

  // ④ 组内三态表（cursor / total / loading）与组尾判据
  const empty = groupPageOf({}, "/w/a");
  check("W2 groupPageOf 缺省：cursor=null total=null truncated=false loading=false",
    empty.cursor === null && empty.total === null && empty.truncated === false && empty.loading === false);
  const loadedPage = setGroupPage({}, "/w/a", { loading: true });
  check("W2 setGroupPage 只改 loading 不清其它字段（不可变）", groupPageOf(loadedPage, "/w/a").loading === true && empty.loading === false);
  const paged = setGroupPage(setGroupPage(loadedPage, "/w/a", { cursor: "2026-12-14T00:00:00Z", total: 21, truncated: true, loading: false }), "/w/a", {});
  check("W2 groupPageOf 读回三态 cursor/total/truncated/loading",
    groupPageOf(paged, "/w/a").cursor === "2026-12-14T00:00:00Z" && groupPageOf(paged, "/w/a").total === 21 && groupPageOf(paged, "/w/a").truncated === true);
  const g = { cwd: "/w/a", sessions: 21, rows: [{ id: "1" }, { id: "2" }, { id: "3" }] };
  check("W2 groupHasOlderSessions：组头 21 / 已载入 3 ⇒ true", groupHasOlderSessions(g, {}) === true);
  check("W2 groupHasOlderSessions：page.total=3 且 3 行已全载入 ⇒ false", groupHasOlderSessions(g, { total: 3, truncated: false }) === false);
  check("W2 groupHasOlderSessions：page.total=21 已载入 21 但 truncated=true ⇒ true", groupHasOlderSessions({ ...g, sessions: 21, rows: Array.from({ length: 21 }, (_, i) => ({ id: `r${i}` })) }, { total: 21, truncated: true }) === true);
  check("W2 groupHasOlderSessions：loading=true 仍显示（按钮「加载中…」）", groupHasOlderSessions(g, { loading: true }) === true);
  check("W2 groupHasOlderSessions：未分类组（cwd 空）永远 false", groupHasOlderSessions({ cwd: "", sessions: 5, rows: [] }, {}) === false);
  check("W2 groupHasOlderSessions：无服务端计数时回落 globalHasOlder（D4 读 sessionTruncated）",
    groupHasOlderSessions({ cwd: "/w/a", sessions: null, rows: [] }, {}, { globalHasOlder: true }) === true &&
      groupHasOlderSessions({ cwd: "/w/a", sessions: null, rows: [] }, {}, { globalHasOlder: false }) === false);
  check("P2-3 groupOlderLabel：计数未知（null/undefined/坏值）不带（x/y）假计数",
    groupOlderLabel(3, null) === "更多会话" &&
      groupOlderLabel(3, undefined) === "更多会话" &&
      groupOlderLabel(3, NaN) === "更多会话" &&
      groupOlderLabel(0, null) === "更多会话");
  check("P2-3 groupOlderLabel：有计数保持「更多会话（x/y）」",
    groupOlderLabel(3, 21) === "更多会话（3/21）" &&
      groupOlderLabel(3, "21") === "更多会话（3/21）" &&
      groupOlderLabel(21, 21) === "更多会话（21/21）");

  // ⑤a 跨端共享常量（client-audit 02 R2）：web 导出值全部来自生成物 SHARED，不许各自写死数字
  check(
    "跨端共享常量：state/workspaces/model-attachments 导出值 = 生成物 SHARED（图片/附件/工作区阈值）",
    IMAGE_MAX_EDGE === SHARED.image.maxEdge &&
      IMAGE_QUALITY === SHARED.image.quality / 100 &&
      MAX_ATTACHMENTS === SHARED.attachments.max &&
      MAX_IMAGE_ATTACHMENTS === SHARED.attachments.maxImages &&
      MAX_ATTACHMENT_BYTES === SHARED.attachments.maxBytes &&
      TIER_WARM_DAYS === SHARED.workspace.tierDays[0] &&
      TIER_COLD_DAYS === SHARED.workspace.tierDays[1],
    JSON.stringify({ IMAGE_MAX_EDGE, IMAGE_QUALITY, MAX_ATTACHMENTS, MAX_IMAGE_ATTACHMENTS, MAX_ATTACHMENT_BYTES, TIER_WARM_DAYS, TIER_COLD_DAYS }),
  );

  // ⑤ workspaceTier 逐字对齐安卓 WorkspaceTier.kt:10（<7 天 recent / 7-30 dormant7d / ≥30 dormant30d）
  const NOW = Date.parse("2026-12-15T00:00:00.000Z");
  const DAY = 86_400_000;
  check("W2 workspaceTier：未知/0/负/未来 ⇒ recent（刚建/无时间戳不折叠）",
    workspaceTier(0, NOW) === WORKSPACE_TIER_RECENT &&
      workspaceTier(-1, NOW) === WORKSPACE_TIER_RECENT &&
      workspaceTier(NaN, NOW) === WORKSPACE_TIER_RECENT &&
      workspaceTier(NOW + DAY, NOW) === WORKSPACE_TIER_RECENT);
  check("W2 workspaceTier：6.99 天 recent / 7 天 dormant7d / 29 天 dormant7d / 30 天 dormant30d",
    workspaceTier(NOW - 7 * DAY + 1, NOW) === WORKSPACE_TIER_RECENT &&
      workspaceTier(NOW - 7 * DAY, NOW) === WORKSPACE_TIER_DORMANT_7D &&
      workspaceTier(NOW - 29 * DAY, NOW) === WORKSPACE_TIER_DORMANT_7D &&
      workspaceTier(NOW - 30 * DAY, NOW) === WORKSPACE_TIER_DORMANT_30D);
  check("W2 workspaceIsDormant：按 lastUsedAt 解析（坏值/缺失按 recent）",
    workspaceIsDormant({ lastUsedAt: new Date(NOW - 8 * DAY).toISOString() }, NOW) === true &&
      workspaceIsDormant({ lastUsedAt: new Date(NOW - 1 * DAY).toISOString() }, NOW) === false &&
      workspaceIsDormant({ lastUsedAt: "not-a-date" }, NOW) === false &&
      workspaceIsDormant({}, NOW) === false);

  // ⑥ 工作区一级分页（lastUsedAt 降序 + total/truncated + 不活跃 N）
  const iso = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString();
  const workspaces = [
    { path: "/w/old30", lastUsedAt: iso(40), sessions: 1, inactive: false },
    { path: "/w/recent1", lastUsedAt: iso(1), sessions: 5, inactive: false },
    { path: "/w/old7", lastUsedAt: iso(10), sessions: 2, inactive: false },
    { path: "/w/recent2", lastUsedAt: iso(2), sessions: 3, inactive: false },
    { path: "/w/sleep/inactive", lastUsedAt: iso(50), sessions: 1, inactive: true },
  ];
  const slice = workspacePageSlice(workspaces, 2, NOW);
  check("W2 workspacePageSlice：按 lastUsedAt 降序切片（前 2 = recent2, recent1），inactive 不占分页名额",
    slice.visible.map((w) => w.path).join(",") === "/w/recent1,/w/recent2" && slice.hidden.every((w) => w.path !== "/w/sleep/inactive"),
    slice.visible.map((w) => w.path).join(","),
  );
  check("W2 workspacePageSlice：hidden 里的不活跃计数 N = 2（old7 + old30）",
    slice.hidden.length === 2 && slice.dormantHidden.length === 2);
  check("W2 workspacePageSlice：limit 0/缺省按一页（WORKSPACE_PAGE_SIZE）", WORKSPACE_PAGE_SIZE >= 1 && workspacePageSlice(workspaces.slice(1), 0, NOW).visible.length === Math.min(3, WORKSPACE_PAGE_SIZE));
  // subagent-hotzone-fix-r1：热区 = 当前排序前 N ∪ 当日活跃 ∪ activePath（不再独立按 lastUsedAt 切片）
  const hotGroups = [0,1,2,3,4,5,6,7,8].map((i) => ({
    path: "/w/h" + i, sessions: i + 1, live: i === 7 ? 1 : 0,
    lastUsedAt: i === 8 ? new Date(NOW).toISOString() : iso(20 + i),
  }));
  hotGroups[0] = { ...hotGroups[0], lastUsedAt: iso(0.01) };
  const hz = workspaceHotZone(hotGroups, 6, { nowMs: NOW, activePath: "/w/h5" });
  check("HZ workspaceHotZone：当前排序前 N 可见（与 lastUsedAt 切片不同源也可保）",
    hz.visible.slice(0, 6).map((g) => g.path).join(",") === [0,1,2,3,4,5].map((i) => "/w/h" + i).join(","));
  check("HZ workspaceHotZone：live>0 与当日 lastUsedAt 工作区即使排在 limit 后也并入热区",
    hz.visible.some((g) => g.path === "/w/h7") && hz.visible.some((g) => g.path === "/w/h8") && !hz.hidden.some((g) => g.path === "/w/h7" || g.path === "/w/h8"));
  check("HZ workspaceHotZone：非活跃旧工作区仍收 hidden", hz.hidden.map((g) => g.path).join(",") === "/w/h6");
  check("HZ workspaceHotZone：activePath 在 limit 外也永不隐藏，且保持原排序顺序",
    (() => {
      const z = workspaceHotZone(hotGroups, 2, { nowMs: NOW, activePath: "/w/h4" });
      return z.visible.some((g) => g.path === "/w/h4") && z.hidden.every((g) => g.path !== "/w/h4")
        && z.visible[0].path === "/w/h0" && z.visible[1].path === "/w/h1";
    })());
  check("HZ workspaceHotZone：limit 0/缺省按一页；空/坏入参不抛",
    workspaceHotZone(hotGroups, 0, { nowMs: NOW }).visible.length >= WORKSPACE_PAGE_SIZE &&
      workspaceHotZone(null).visible.length === 0);
  const only = workspaceOnlyGroups(workspaces, ["/w/recent1"]);
  check("W2 workspaceOnlyGroups：只补没有会话行的非 inactive 工作区（不重复、跳过 inactive）",
    only.some((g) => g.path === "/w/recent2") && !only.some((g) => g.path === "/w/recent1") && !only.some((g) => g.path === "/w/sleep/inactive"));
}

// 阴性控制（`--selftest`）：把两种旧形状换回实现，跑**同一份**矩阵，必须红。
// ① 只认「有没有锚点」（不看贴底/互斥）——旧实现的 Restore 会在拖轨与补偿期间抢跑；
// ② 补偿乘增益 / 第二笔再补一遍期望值（旧折叠补偿的坏形状：越补越偏）。
if (SELFTEST) {
  const legacyAction = ({ anchor = null } = {}) => (anchor ? "restore" : "rebase");
  const legacyCompensation = (growthPx, residualPx = null) => {
    const growth = Number(growthPx);
    if (!Number.isFinite(growth)) return { px: 0, second: false, rollback: false };
    if (residualPx === null || residualPx === undefined) return { px: growth, second: true, rollback: false };
    const residual = Number(residualPx);
    if (!Number.isFinite(residual) || Math.abs(residual) <= 2) return { px: 0, second: false, rollback: false };
    return { px: growth, second: false, rollback: false }; // 旧形状：第二笔又按期望值补一遍
  };
  const legacyFollowGate = ({ atBottom = false, pinned = false } = {}) => (atBottom ? true : pinned);
  const controls = [
    {
      label: "followGate 旧写法「只要 isPinned 就开闸」（P2-2 回归）",
      run: () => {
        const red = [];
        followGateChecks(legacyFollowGate, (name, ok) => { if (!ok) red.push(name); });
        return red;
      },
      core: "被动 scroll（scrollTop 没动）+ 贴底 ⇒ 不改变 pinned",
    },
    {
      label: "readAnchorAction 只认「有没有锚点」（不看贴底/用户上滑/互斥）",
      run: () => {
        const red = [];
        readAnchorChecks(legacyAction, (name, ok) => { if (!ok) red.push(name); });
        return red;
      },
      core: "折叠补偿进行中 ⇒ skip",
    },
    {
      label: "compensationFor 第二笔又按期望值补一遍（不补残差）",
      run: () => {
        const red = [];
        compensationChecks(legacyCompensation, (name, ok) => { if (!ok) red.push(name); });
        return red;
      },
      core: "残差 30px ⇒ 第二笔只补 30px",
    },
  ];
  for (const control of controls) {
    const red = control.run();
    const ok = red.some((name) => name.includes(control.core)) && red.length >= 2;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：${control.label}（红 ${red.length} 条：${red.join(" / ") || "无"}）`,
    );
  }
}

// ---------- dispatch-r11 W4：web 排队撤回（D6 逐字照 TUI alt+up 取回语义）----------
// 判决面：顺序（steering 在前 / followUp 在后）、空行（\n\n）连接、空数组、空/纯空白草稿、坏入参。
function w4DequeueChecks(impl, normalize, rows, count, report) {
  const check = (name, ok, detail = "") => report(name, ok, detail);
  const q = { steering: ["S1", "S2"], followUp: ["F1"] };
  const p = impl(q, "已有草稿");
  check(
    "W4 dequeuePlan：steering 在前 followUp 在后，空行连接，排在现有草稿之前",
    p.count === 3 && p.text === "S1\n\nS2\n\nF1\n\n已有草稿",
    JSON.stringify(p),
  );
  check("W4 dequeuePlan：空草稿 ⇒ 只有队列文本、无尾随空行", impl(q, "").text === "S1\n\nS2\n\nF1");
  check("W4 dequeuePlan：纯空白草稿按空处理（与 TUI filter(trim) 同义）", impl(q, "  \n ").text === "S1\n\nS2\n\nF1");
  const zero = impl({ steering: [], followUp: [] }, "草稿");
  check("W4 dequeuePlan：空队列 count=0 且草稿原样不动", zero.count === 0 && zero.text === "草稿", JSON.stringify(zero));
  check(
    "W4 dequeuePlan：只有 followUp 时也按 followUp 顺序排在草稿前",
    impl({ steering: [], followUp: ["F1", "F2"] }, "d").text === "F1\n\nF2\n\nd",
  );
  check(
    "W4 dequeuePlan：坏入参不抛（undefined / null）",
    impl(undefined, undefined).count === 0 && impl(null, null).text === "",
  );
  check(
    "W4 normalizeQueueFrame：非字符串/非数组归一成空串或空表",
    JSON.stringify(normalize({ steering: ["a", 3, null], followUp: "x" })) === JSON.stringify({ steering: ["a", "", ""], followUp: [] }),
  );
  check(
    "W4 queueRows：kind/index 各自列表从 0 编号（steering 在前）",
    rows(q).map((r) => `${r.kind}:${r.index}`).join(",") === "steering:0,steering:1,followUp:0",
  );
  check("W4 queueCount：总数与坏入参", count(q) === 3 && count(null) === 0);
}
w4DequeueChecks(dequeuePlan, normalizeQueueFrame, queueRows, queueCount, check);

// 阴性控制（`--selftest`）：把 `dequeuePlan` 改回「草稿被覆盖」的旧形状（拷一份 web/model-queue.js 改完再跑同一份断言）⇒ 必红。
if (SELFTEST) {
  const src = fs.readFileSync(path.join(HERE, "..", "packages", "web", "model-queue.js"), "utf8");
  const needle = 'const text = [queued, draft].filter((part) => part.trim()).join("\\n\\n");';
  const mutated = src.replace(needle, "const text = draft || queued;");
  if (mutated === src) {
    failures++;
    console.log("FAIL SELFTEST 未能替换 dequeuePlan 的拼接表达式（源码形状变了？）");
  } else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "w4-dequeue-"));
    stageEndpointDeps(dir);
    const file = path.join(dir, "model-queue.bad.mjs");
    fs.writeFileSync(file, mutated);
    const mod = await import(pathToFileURL(file).href);
    const red = [];
    w4DequeueChecks(mod.dequeuePlan, mod.normalizeQueueFrame, mod.queueRows, mod.queueCount, (name, ok) => {
      if (!ok) red.push(name);
    });
    const ok = red.some((name) => name.includes("排在现有草稿之前")) && red.length >= 2;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：草稿被覆盖而非前置拼接（红 ${red.length} 条：${red.join(" / ") || "无"}）`,
    );
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- search-clear-r1：抽屉搜索框「一键清空」按钮显隐（纯函数矩阵 + 阴性控制）----------
// 判据（PLAN §1）：搜索词非空字符串（含纯空白）⇒ 可见；""/null/undefined ⇒ 隐藏；与安卓 `searchQuery.isNotEmpty()` 同口径。
function searchClearVisibleChecks(impl, report) {
  const check = (name, ok, detail = "") => report(name, ok, detail);
  check("searchClearVisible：\"\" ⇒ false（空词不显示 ×）", impl("") === false);
  check("searchClearVisible：\"x\" ⇒ true", impl("x") === true);
  check("searchClearVisible：纯空白 \" \" 按非空 ⇒ true（契约边界：非空字符串可见）", impl(" ") === true);
  check("searchClearVisible：null / undefined ⇒ false（不抛）", impl(null) === false && impl(undefined) === false);
  check("searchClearVisible：返回值恒为布尔", typeof impl("a") === "boolean" && typeof impl("") === "boolean");
}
searchClearVisibleChecks(searchClearVisible, check);

// 阴性控制（`--selftest`）：把 `searchClearVisible` 改回裸 `value !== ""`（旧形状：null/undefined 误显）⇒ 必红。
if (SELFTEST) {
  const src = fs.readFileSync(path.join(HERE, "..", "packages", "web", "model-view.js"), "utf8");
  const OLD_IMPL = "export function searchClearVisible(value) {\n  return value !== \"\";\n}\n";
  const mutated = src.replace(/export function searchClearVisible\(value\) \{[\s\S]*?\n\}\n/, OLD_IMPL);
  if (mutated === src) {
    failures++;
    console.log("FAIL SELFTEST 未能替换 searchClearVisible（源码形状变了？）");
  } else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "search-clear-model-"));
    stageEndpointDeps(dir);
    const file = path.join(dir, "model-view.old.mjs");
    fs.writeFileSync(file, mutated);
    const mod = await import(pathToFileURL(file).href);
    const red = [];
    searchClearVisibleChecks(mod.searchClearVisible, (name, ok) => {
      if (!ok) red.push(name);
    });
    const ok = red.some((name) => name.includes("null / undefined")) && red.length >= 1;
    if (!ok) failures++;
    console.log(
      `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：searchClearVisible 裸 value !== ""（红 ${red.length} 条：${red.join(" / ") || "无"}）`,
    );
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- web-stream-queue-edit-r1 Lane T：刷新后流式思考前缀续接（块身份 + 前缀合并纯函数） ----------
function tReloadChecks({ key, merge, plan, items }, sink) {
  const check = (name, ok, detail = "") => sink(name, ok, detail);
  check("T liveMessageKey：L<turn>:<message>；坏入参 null", key(9, 2) === "L9:2" && key(undefined, 2) === null && key("x", null) === null);
  check("T mergeStreamText：重放覆盖历史前缀 ⇒ 取重放（不重复前缀）", merge("前缀", "前缀+增量") === "前缀+增量");
  check("T mergeStreamText：重放落后于历史 ⇒ 保留历史（不截断）", merge("前缀完整", "前缀") === "前缀完整");
  check("T mergeStreamText：重叠后缀/前缀只接一次（环滚掉也能续）", merge("ABCD", "CDEF") === "ABCDEF" && merge("前缀A", "A续") === "前缀A续");
  check("T mergeStreamText：无重叠就拼接 + 空入参", merge("前缀", "后段") === "前缀后段" && merge("", "x") === "x" && merge("x", "") === "x");
  const history = items([
    {
      role: "assistant",
      turnIndex: 2,
      messageIndex: 3,
      blocks: [{ type: "thinking", index: 0, turnIndex: 2, messageIndex: 3, text: "已落盘前缀" }],
    },
  ]);
  check(
    "T blocksToItems：历史 assistant 项带 live 同款身份键（L2:3），块键仍是 thinking:0",
    history[0]?.key === "L2:3" && history[0]?.blocks?.[0]?.key === "thinking:0",
  );
  const legacy = items([{ role: "assistant", text: "答", thinking: "想", blocks: [{ type: "thinking", index: 0, text: "旧块" }] }]);
  check("T blocksToItems：缺三元组不编造身份键", legacy[0]?.key === null);
  const edits = plan(history[0].blocks, [
    { type: "thinking_delta", blockIndex: 0, delta: "已落盘前缀" },
    { type: "thinking_delta", blockIndex: 0, delta: "+新增量" },
  ]);
  check(
    "T planReplayText：重放增量与历史前缀合并去重（不丢前缀、不重复）",
    edits.length === 1 && edits[0].key === "thinking:0" && edits[0].text === "已落盘前缀+新增量" && edits[0].create === false,
    JSON.stringify(edits),
  );
  const ended = plan(history[0].blocks, [
    { type: "thinking_delta", blockIndex: 0, delta: "已落盘前缀" },
    { type: "thinking_end", blockIndex: 0, text: "已落盘前缀+新增量+收尾" },
  ]);
  check(
    "T planReplayText：thinking_end 全文权威（覆盖为完整文本）",
    ended.length === 1 && ended[0].text === "已落盘前缀+新增量+收尾",
    JSON.stringify(ended),
  );
  const created = plan([], [{ type: "thinking_delta", blockIndex: 0, delta: "新" }, { type: "thinking_delta", blockIndex: 0, delta: "增" }]);
  check(
    "T planReplayText：历史没有该块 ⇒ 新建块（create=true）且累加完整",
    created.length === 1 && created[0].create === true && created[0].key === "thinking:0" && created[0].text === "新增",
    JSON.stringify(created),
  );
}
tReloadChecks({ key: liveMessageKey, merge: mergeStreamText, plan: planReplayText, items: blocksToItems }, check);

// ---------- web-stream-queue-edit-r1 Lane Q2：撤回/编辑排队消息的附件恢复纯函数 ----------
function qRestoreChecks({ strip, plan, record, snapshot, drop, state }, sink) {
  const report = (name, ok, detail = "") => sink(name, ok, detail);
  const tail = strip("帮我看看\n\n[附件] /tmp/a.txt");
  report(
    "Q2 stripQueuedAttachments：尾部 [附件] 剥掉并还原文档（name 取路径末段）",
    tail.text === "帮我看看" && tail.docs.length === 1 && tail.docs[0].path === "/tmp/a.txt" && tail.docs[0].name === "a.txt",
    JSON.stringify(tail),
  );
  const two = strip("[附件] /tmp/a.txt\n[附件] /tmp/b.pdf");
  report(
    "Q2 stripQueuedAttachments：多条尾注按原顺序还原 + 只有附件时正文空串",
    two.text === "" && two.docs.map((d) => d.path).join(",") === "/tmp/a.txt,/tmp/b.pdf",
    JSON.stringify(two),
  );
  const mid = strip("引用\n[附件] /tmp/mid.txt\n后面还有正文");
  report("Q2 stripQueuedAttachments：正文中间的 [附件] 行不动（只剥尾部）", mid.text === "引用\n[附件] /tmp/mid.txt\n后面还有正文" && mid.docs.length === 0);
  report("Q2 stripQueuedAttachments：空/坏入参不抛", strip("").text === "" && strip(null).text === "" && strip(undefined).docs.length === 0);
  const imgA = { type: "image", mimeType: "image/jpeg", data: "AAA" };
  const imgB = { type: "image", mimeType: "image/jpeg", data: "BBB" };
  const queue = {
    steering: ["带附件的问题\n\n[附件] /tmp/a.txt", "纯文本"],
    followUp: ["排队二\n\n[附件] /tmp/b.pdf"],
  };
  const records = [
    { text: "带附件的问题\n\n[附件] /tmp/a.txt", images: [imgA], docs: [{ name: "a.txt", path: "/tmp/a.txt" }] },
    { text: "排队二\n\n[附件] /tmp/b.pdf", images: [imgB], docs: [{ name: "b.pdf", path: "/tmp/b.pdf" }] },
  ];
  const planned = plan(queue, "已有草稿", records);
  report(
    "Q2 dequeuePlan：文本回输入框且剥掉 [附件] 尾注（按 steering→followUp 空行连接，排在草稿前）",
    planned.count === 3 && planned.text === "带附件的问题\n\n纯文本\n\n排队二\n\n已有草稿",
    JSON.stringify(planned.text),
  );
  report(
    "Q2 dequeuePlan：附件按队列项还原（图片 + 文档各自不串台）",
    planned.images.length === 2 && planned.images[0]?.data === "AAA" && planned.images[1]?.data === "BBB"
      && planned.docs.map((d) => d.path).join(",") === "/tmp/a.txt,/tmp/b.pdf",
    JSON.stringify({ images: planned.images.map((i) => i.data), docs: planned.docs }),
  );
  const noRecord = plan({ steering: [], followUp: ["只有尾注\n\n[附件] /tmp/c.txt"] }, "", null);
  report(
    "Q2 dequeuePlan：无登记记录时从尾注还原文档（刷新后/他端排队的降级路径）",
    noRecord.text === "只有尾注" && noRecord.docs.length === 1 && noRecord.docs[0].path === "/tmp/c.txt",
  );
  const dup = plan({ steering: ["同文\n\n[附件] /tmp/a.txt", "同文\n\n[附件] /tmp/a.txt"], followUp: [] }, "", [
    { text: "同文\n\n[附件] /tmp/a.txt", images: [imgA], docs: [] },
    { text: "同文\n\n[附件] /tmp/a.txt", images: [imgB], docs: [] },
  ]);
  report(
    "Q2 dequeuePlan：同文本多条按 FIFO 取附件（多队列不串台）",
    dup.images.length === 2 && dup.images[0].data === "AAA" && dup.images[1].data === "BBB",
    JSON.stringify(dup.images),
  );
  state.queuedAttachments.clear();
  record("sess-a", { text: "A1", images: [imgA], docs: [] });
  record("sess-b", { text: "B1", images: [imgB], docs: [] });
  record("sess-a", { text: "空附件", images: [], docs: [] });
  const snapA = snapshot("sess-a");
  snapA[0].images.push({ data: "MUT" });
  report(
    "Q2 登记表：按会话隔离 + 空附件不占位 + 快照是副本（改动不回写）",
    snapshot("sess-a").length === 1 && snapshot("sess-a")[0].images.length === 1 && snapshot("sess-b").length === 1
      && snapshot("sess-b")[0].text === "B1",
  );
  drop("sess-a", ["A1"]);
  report(
    "Q2 登记表：纯撤回按同文本消费后不残留（别的会话/别的文本不动）",
    snapshot("sess-a").length === 0 && snapshot("sess-b").length === 1,
  );
  drop("sess-a", ["不存在"]);
  drop(null, ["x"]);
  report("Q2 登记表：坏入参/不存在文本不抛", snapshot("sess-a").length === 0);
  state.queuedAttachments.clear();
}
qRestoreChecks({
  strip: stripQueuedAttachments,
  plan: dequeuePlan,
  record: recordQueuedAttachments,
  snapshot: queuedAttachmentSnapshot,
  drop: dropQueuedAttachments,
  state: stateMod,
}, check);

// 阴性控制（`--selftest`）：改回旧形状（重放覆盖前缀 / 队列文本不剥尾注）⇒ 必红。
if (SELFTEST) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wsqe-t-"));
  try {
    stageEndpointDeps(dir);
    fs.writeFileSync(path.join(dir, "model-view.js"), fs.readFileSync(path.join(HERE, "..", "packages", "web", "model-view.js")));
    const src = fs.readFileSync(path.join(HERE, "..", "packages", "web", "model-blocks.js"), "utf8");
    const mutated = src.replace(/export function mergeStreamText\(historyText, replayText\) \{[\s\S]*?\n\}\n/, 'export function mergeStreamText(historyText, replayText) {\n  return String(replayText ?? "");\n}\n');
    if (mutated === src) {
      failures++;
      console.log("FAIL SELFTEST 未能替换 mergeStreamText（源码形状变了？）");
    } else {
      fs.writeFileSync(path.join(dir, "model-blocks.js"), mutated);
      const mod = await import(`${pathToFileURL(path.join(dir, "model-blocks.js")).href}?t=${Date.now()}`);
      const red = [];
      tReloadChecks({ key: mod.liveMessageKey, merge: mod.mergeStreamText, plan: mod.planReplayText, items: mod.blocksToItems }, (name, ok) => {
        if (!ok) red.push(name);
      });
      const ok = red.some((name) => name.includes("重放落后于历史"));
      if (!ok) failures++;
      console.log(`${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：Lane T 重放/续接覆盖历史前缀（红 ${red.length} 条：${red.join(" / ") || "无"}）`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const queueSrc = fs.readFileSync(path.join(HERE, "..", "packages", "web", "model-queue.js"), "utf8");
  const mutQueue = queueSrc.replace("const parsed = stripQueuedAttachments(row.text);", "const parsed = { text: row.text, docs: [] };");
  if (mutQueue === queueSrc) {
    failures++;
    console.log("FAIL SELFTEST 未能替换 dequeuePlan 的附件剥离（源码形状变了？）");
  } else {
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "wsqe-q-"));
    try {
      stageEndpointDeps(dir2);
      const file = path.join(dir2, "model-queue.bad.mjs");
      fs.writeFileSync(file, mutQueue);
      const mod = await import(pathToFileURL(file).href);
      const red = [];
      qRestoreChecks({
        strip: mod.stripQueuedAttachments,
        plan: mod.dequeuePlan,
        record: recordQueuedAttachments,
        snapshot: queuedAttachmentSnapshot,
        drop: dropQueuedAttachments,
        state: stateMod,
      }, (name, ok) => { if (!ok) red.push(name); });
      const ok = red.some((name) => name.includes("文本回输入框且剥掉"));
      if (!ok) failures++;
      console.log(`${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：Lane Q2 队列文本不剥 [附件] 尾注（红 ${red.length} 条：${red.join(" / ") || "无"}）`);
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  }
}

// ---------- slash-subcommand-r1：扩展命令路由 + 子命令候选 + 补全上下文 ----------
// 同一份矩阵既跑真实现，也在 `--selftest` 里跑「改回只认 builtin / 丢掉 subcommands / 前缀不过滤」
// 的坏副本（必须真判红，否则阴性控制无牙）。
function slashSubcommandChecks(impl, sink) {
  const CMD_TABLE = [
    { name: "model", aliases: ["m"], usage: "/model [provider/model]", description: "切换模型", source: "builtin", supported: true, hint: null },
    { name: "share", aliases: [], usage: "/share", description: "分享", source: "builtin", supported: false, hint: "用导出/分享" },
    {
      name: "auto",
      description: "pi-auto 开关：/auto on|off|status",
      source: "extension",
      sourceInfo: { path: "/p", source: "test", scope: "user", origin: "top-level" },
      subcommands: [
        { value: "on", description: "开启" },
        { value: "off", description: "关闭" },
        { value: "status", description: "查看状态" },
      ],
    },
    { name: "foo", description: "foo cmd", source: "extension", sourceInfo: null },
    { name: "skill:review", description: "审代码", source: "skill", sourceInfo: null },
    { name: "my-template", description: null, source: "prompt", sourceInfo: null },
  ];
  const names = (items) => (items ?? []).map((x) => x.name ?? x.value).join(",");
  const argValues = (items) => (items ?? []).map((x) => x.value).join(",");

  const parsedAuto = impl.parse("/auto on", CMD_TABLE);
  sink(
    "扩展命令 /auto on 路由为 command（参数保留 on）",
    parsedAuto?.name === "auto" && parsedAuto?.args === "on" && impl.route("/auto on", CMD_TABLE)?.kind === "command",
    JSON.stringify(parsedAuto),
  );
  sink(
    "扩展命令 /auto off、/auto、/foo bar baz 全部路由为 command 且参数原样",
    impl.route("/auto off", CMD_TABLE)?.kind === "command" &&
      impl.parse("/auto", CMD_TABLE)?.args === "" &&
      impl.route("/auto", CMD_TABLE)?.kind === "command" &&
      impl.parse("/foo bar baz", CMD_TABLE)?.args === "bar baz" &&
      impl.route("/foo bar baz", CMD_TABLE)?.kind === "command",
  );
  sink(
    "内置命令不回归（alias /m gpt/x → model；/share → unsupported；/compact 等仍 command）",
    impl.parse("/m gpt/x", CMD_TABLE)?.name === "model" &&
      impl.parse("/m gpt/x", CMD_TABLE)?.args === "gpt/x" &&
      impl.route("/m gpt/x", CMD_TABLE)?.kind === "command" &&
      impl.route("/share", CMD_TABLE)?.kind === "unsupported",
  );
  sink(
    "未知 /nope x、skill、prompt 模板、普通文本一律 null（不误拦）",
    impl.route("/nope x", CMD_TABLE) === null &&
      impl.route("/skill:review x", CMD_TABLE) === null &&
      impl.route("/my-template", CMD_TABLE) === null &&
      impl.route("hello /auto on", CMD_TABLE) === null &&
      impl.parse("/", CMD_TABLE) === null &&
      impl.parse(null, CMD_TABLE) === null,
  );
  sink(
    "老服务端降级：空命令表 / 只有扩展项缺 auto 行 ⇒ 一律 null（照旧走 /prompt）",
    impl.route("/auto on", []) === null && impl.route("/auto on", [CMD_TABLE[4], CMD_TABLE[5]]) === null,
  );
  sink(
    "坏元数据不抛：命令表含 null/数字/缺 aliases 的条目时 /auto on 仍可路由",
    (() => {
      try {
        const dirty = [null, 42, { name: "x", source: "extension", aliases: "oops" }, ...CMD_TABLE];
        return impl.route("/auto on", dirty)?.kind === "command" && impl.route("/nope", dirty) === null;
      } catch {
        return false;
      }
    })(),
  );
  sink(
    "坏样本：把 /auto 行 source 改成 skill 后路由必须为 null",
    impl.route("/auto on", CMD_TABLE.map((c) => (c.name === "auto" ? { ...c, source: "skill" } : c))) === null,
  );

  // ---- 子命令候选 ----
  const autoCmd = CMD_TABLE.find((c) => c.name === "auto");
  const allSubs = impl.argCandidates(autoCmd, "");
  sink(
    "子命令候选：/auto 空前缀 → on/off/status；/auto o → on/off；/auto st → status；无匹配 → 空",
    argValues(allSubs) === "on,off,status" &&
      argValues(impl.argCandidates(autoCmd, "o")) === "on,off" &&
      argValues(impl.argCandidates(autoCmd, "st")) === "status" &&
      argValues(impl.argCandidates(autoCmd, "zz")) === "",
    argValues(allSubs),
  );
  sink(
    "子命令候选：大小写不敏感前缀 + limit 生效 + 每项带 kind=argument/command/value/description",
    argValues(impl.argCandidates(autoCmd, "O")) === "on,off" &&
      impl.argCandidates(autoCmd, "", 1).length === 1 &&
      allSubs[0]?.kind === "argument" &&
      allSubs[0]?.command === "auto" &&
      allSubs[0]?.value === "on" &&
      allSubs[0]?.description === "开启" &&
      allSubs[0]?.source === "extension",
    JSON.stringify(allSubs[0]),
  );
  sink(
    "子命令候选：0 子命令（/foo、/model）、缺字段/非数组/脏条目 → [] 或只留合法项，不抛",
    (() => {
      try {
        const foo = CMD_TABLE.find((c) => c.name === "foo");
        const model = CMD_TABLE.find((c) => c.name === "model");
        const bad = impl.argCandidates(
          {
            name: "auto",
            source: "extension",
            subcommands: [null, 42, {}, { value: "" }, { value: "   " }, { value: 123 }, "on", " off ", "ON", { value: "status", description: 7 }],
          },
          "",
        );
        const nonArray = impl.argCandidates({ name: "auto", source: "extension", subcommands: "on|off" }, "");
        return (
          impl.argCandidates(foo, "").length === 0 &&
          impl.argCandidates(model, "").length === 0 &&
          nonArray.length === 0 &&
          argValues(bad) === "on,off,status" &&
          bad[1]?.description === "" &&
          bad[2]?.description === ""
        );
      } catch {
        return false;
      }
    })(),
  );
  sink(
    "子命令候选：坏入参（null 命令 / 非数组命令表）不抛返回 []",
    impl.argCandidates(null, "")?.length === 0 && impl.argCandidates({ name: "x", subcommands: null }, "")?.length === 0,
  );

  // ---- 补全上下文 ----
  sink(
    "补全上下文：/au → command；/auto 空格 → argument 空前缀；/auto o → argument 前缀 o 且 from/to 可替换",
    (() => {
      const c1 = impl.completionAt("/au", 3, CMD_TABLE);
      const c2 = impl.completionAt("/auto ", 6, CMD_TABLE);
      const c3 = impl.completionAt("/auto o", 7, CMD_TABLE);
      return (
        c1?.kind === "command" && c1.needle === "au" && c1.from === 0 && c1.to === 3 &&
        c2?.kind === "argument" && c2.command === "auto" && c2.prefix === "" && c2.from === 6 && c2.to === 6 &&
        c3?.kind === "argument" && c3.command === "auto" && c3.prefix === "o" && c3.from === 6 && c3.to === 7
      );
    })(),
  );
  sink(
    "补全上下文：已有后续参数 / 未知命令 / URL 内斜杠 / 普通文本 → null",
    impl.completionAt("/auto on more", 13, CMD_TABLE) === null &&
      impl.completionAt("/nope ", 6, CMD_TABLE) === null &&
      impl.completionAt("https://x/auto ", 14, CMD_TABLE) === null &&
      impl.completionAt("正常一句话", 5, CMD_TABLE) === null,
  );
  sink(
    "补全候选仍只列可执行命令（slashCandidates 不选 unsupported，保持服务端顺序）",
    names(impl.candidates(CMD_TABLE, "")) === "model,auto,foo,skill:review,my-template" &&
      impl.candidates(CMD_TABLE, "sh").length === 0 &&
      impl.candidates(CMD_TABLE, "au").map((c) => c.name).join(",") === "auto",
    names(impl.candidates(CMD_TABLE, "")),
  );
}

slashSubcommandChecks(
  {
    parse: parseNativeSlash,
    route: nativeSlashRoute,
    argCandidates: slashArgumentCandidates,
    completionAt: slashCompletionAt,
    candidates: slashCandidates,
  },
  check,
);

// ---------- D22 Phase 1B：发送分流 + ui_notify 五类（表驱动；纯函数优先） ----------
{
  const table = [
    { name: "any-plugin", source: "extension", subcommands: ["alpha"] },
    { name: "model", source: "builtin", supported: true },
    { name: "share", source: "builtin", supported: false },
    { name: "skill:review", source: "skill" },
    { name: "my-template", source: "prompt" },
  ];
  const rows = [
    { text: '/any-plugin  "a b" \'c\'', hasAttachments: false, action: "command", endpoint: "command", textOut: '/any-plugin  "a b" \'c\'' },
    { text: "/model m", hasAttachments: false, action: "command", endpoint: "command", textOut: "/model m" },
    { text: "/share", hasAttachments: false, action: "hint", endpoint: null, textOut: "/share" },
    { text: "/skill:review x", hasAttachments: false, action: "prompt", endpoint: "prompt", textOut: "/skill:review x" },
    { text: "/my-template", hasAttachments: false, action: "prompt", endpoint: "prompt", textOut: "/my-template" },
    { text: "/unknown x", hasAttachments: false, action: "prompt", endpoint: "prompt", textOut: "/unknown x" },
    { text: "/model m", hasAttachments: true, action: "prompt", endpoint: "prompt", textOut: "/model m" },
    { text: "/any-plugin alpha", hasAttachments: true, action: "prompt", endpoint: "prompt", textOut: "/any-plugin alpha" },
  ];
  for (const row of rows) {
    const got = planSlashSend(row.text, table, { hasAttachments: row.hasAttachments });
    check(`D22 planSlashSend：${row.text}（attachments=${row.hasAttachments}）→ ${row.action}`,
      got.action === row.action && got.endpoint === row.endpoint && got.text === row.textOut, JSON.stringify(got));
  }
  check("D22 planSlashSend 阴控：去掉 extension 行后同输入退回 prompt",
    planSlashSend("/any-plugin alpha", table.filter((c) => c.source !== "extension")).action === "prompt");
  const notifyCases = [
    { method: "notify", message: "hi" },
    { method: "setStatus", statusKey: "k", statusText: "s" },
    { method: "setWidget", widgetKey: "w", widgetLines: ["l1"] },
    { method: "setTitle", title: "t" },
    { method: "set_editor_text", text: "ed" },
    { method: "unknown", message: "ignored" },
  ];
  check("D22 ui_notify：五类 + 未知 method 均不抛，只有 notify 有 toast",
    (() => {
      try {
        const texts = notifyCases.map((ev) => uiNotifyToastText({ type: "ui_notify", ...ev }));
        const results = notifyCases.map((ev) => applyUiNotify({ type: "ui_notify", ...ev }, () => { throw new Error("toast-fail"); }));
        return texts[0] === "hi" && texts.slice(1).every((v) => v === null) &&
          results[0].handled === true && results.slice(1).every((r) => r.handled === false) &&
          applyUiNotify(null).handled === false && applyUiNotify({ type: "ui_notify", method: "notify" }).handled === false;
      } catch {
        return false;
      }
    })());
}

// 阴性控制（`--selftest`）：三条旧形状各写进 model-update.js 临时副本 ⇒ 同一套矩阵必须判红。
if (SELFTEST) {
  const source = fs.readFileSync(path.join(HERE, "..", "packages", "web", "model-update.js"), "utf8");
  const controls = [
    {
      label: "parseNativeSlash 改回只认 builtin（扩展命令 → null）",
      find: 'find((c) => c.source === "extension")',
      replace: "find(() => false)",
      hit: "扩展命令 /auto on 路由为 command",
    },
    {
      label: "slashArgumentCandidates 丢掉 subcommands（恒空）",
      find: "const raw = Array.isArray(cmd?.subcommands) ? cmd.subcommands : [];",
      replace: "const raw = [];",
      hit: "子命令候选：/auto 空前缀",
    },
    {
      label: "slashArgumentCandidates 前缀不过滤（恒返回全部）",
      find: "if (q && !key.startsWith(q)) continue;",
      replace: "if (q && q === \"__never__\") continue;",
      hit: "子命令候选：/auto 空前缀",
    },
  ];
  for (const control of controls) {
    if (!source.includes(control.find)) {
      failures++;
      console.log(`FAIL SELFTEST 未能替换 ${control.label}（源码形状变了？）`);
      continue;
    }
    const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), "slash-subcmd-"));
    try {
      // model-update.js 的口径走 i18n 与 locale-format 两个叶子（suite-decouple-ui-i18n-r1 后）：一并 stage。
      stageEndpointDeps(dir3);
      const file = path.join(dir3, "model-update.bad.mjs");
      fs.writeFileSync(file, source.replace(control.find, control.replace));
      const mod = await import(pathToFileURL(file).href);
      const red = [];
      slashSubcommandChecks(
        {
          parse: mod.parseNativeSlash,
          route: mod.nativeSlashRoute,
          argCandidates: mod.slashArgumentCandidates,
          completionAt: mod.slashCompletionAt,
          candidates: mod.slashCandidates,
        },
        (name, ok) => {
          if (!ok) red.push(name);
        },
      );
      const ok = red.some((name) => name.includes(control.hit));
      if (!ok) failures++;
      console.log(
        `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：${control.label}（红 ${red.length} 条：${red.join(" / ") || "无"}）`,
      );
    } finally {
      fs.rmSync(dir3, { recursive: true, force: true });
    }
  }
}


// ---------- queue-reorder-r1 Stage 2：改序/切 kind/来源/快照合并/附件按 id 对账纯函数 ----------
function queueReorderModelChecks(mod, sink) {
  const report = (name, ok, detail = "") => sink(name, ok, detail);
  const mkItems = (steering, followUp) => [
    ...steering.map((text, index) => ({
      id: text.id,
      kind: "steering",
      index,
      text: text.text,
      source: text.source ?? "user",
      sourceTag: text.sourceTag ?? null,
      locked: false,
    })),
    ...followUp.map((text, index) => ({
      id: text.id,
      kind: "followUp",
      index,
      text: text.text,
      source: text.source ?? "user",
      sourceTag: text.sourceTag ?? null,
      locked: false,
    })),
  ];
  const frame = {
    steering: ["A", "B", "C"],
    followUp: ["X"],
    version: 7,
    items: mkItems(
      [
        { id: "q1", text: "A" },
        { id: "q2", text: "B", source: "system", sourceTag: { source: "auto", kind: "timer" } },
        { id: "q3", text: "C", source: "unknown" },
      ],
      [{ id: "q4", text: "X" }],
    ),
  };
  const rows = mod.queueItemsOf(frame);
  report(
    "QR queueItemsOf：带 items 的帧按 steering 在前 followUp 在后 + kind 内下标 + 来源字段",
    rows.length === 4
      && rows.map((r) => `${r.id}:${r.kind}:${r.index}`).join(",") === "q1:steering:0,q2:steering:1,q3:steering:2,q4:followUp:0"
      && rows[1].source === "system" && rows[1].sourceTag?.source === "auto" && rows[1].sourceTag?.kind === "timer"
      && rows[2].source === "unknown" && rows.every((r) => r.legacy === false && r.locked === false),
    JSON.stringify(rows.map((r) => [r.id, r.kind, r.index, r.source])),
  );
  report("QR queueSupportsReorder：带 items+id 为 true", mod.queueSupportsReorder(frame) === true);
  const legacyRows = mod.queueItemsOf({ steering: ["L1"], followUp: ["L2"] });
  report(
    "QR 旧帧降级：无 items 合成 legacy 行（id null / legacy true）且不支持新控件",
    legacyRows.length === 2
      && legacyRows.every((r) => r.legacy === true && r.id === null)
      && legacyRows.map((r) => r.text).join(",") === "L1,L2"
      && mod.queueSupportsReorder({ steering: ["L1"], followUp: ["L2"] }) === false
      && mod.queueItemsOf({}).length === 0
      && mod.queueItemsOf(null).length === 0,
    JSON.stringify(legacyRows),
  );
  // ---- 同 kind 改序 ----
  const up = mod.movePlan(rows, "q2", "steering", 0);
  report(
    "QR movePlan 同 kind 上移：splice 语义其余项相对顺序不变",
    Boolean(up) && up.to.kind === "steering" && up.to.index === 0 && up.noop === false
      && up.next.map((r) => r.id).join(",") === "q2,q1,q3,q4"
      && up.next.map((r) => r.index).join(",") === "0,1,2,0",
    JSON.stringify(up),
  );
  const self = mod.movePlan(rows, "q1", "steering", 0);
  report("QR movePlan 同 kind 原位：noop=true", Boolean(self) && self.noop === true, JSON.stringify(self));
  const tail = mod.movePlan(rows, "q1", "steering", 3);
  report(
    "QR movePlan 同 kind：to.index === 删除前长度 规范化为末尾（len-1）",
    Boolean(tail) && tail.to.index === 2 && tail.noop === false && tail.next.map((r) => r.id).join(",") === "q2,q3,q1,q4",
    JSON.stringify(tail),
  );
  report(
    "QR movePlan 越界/缺下标/未知 id → null",
    mod.movePlan(rows, "q1", "steering", 4) === null
      && mod.movePlan(rows, "q1", "steering", -1) === null
      && mod.movePlan(rows, "q1", "steering", undefined) === null
      && mod.movePlan(rows, "nope", "steering", 0) === null
      && mod.movePlan(rows, "q1", "bogus", 0) === null,
  );
  // ---- 切 kind 钳制（保持原相对位置，不是追加到目标组末尾）----
  const toQueue = mod.toggleKindPlan(rows, "q1");
  report(
    "QR toggleKindPlan：A(steering 0)→排队 钳制 min(0,1)=0（不沉底）+ omitIndex=true",
    Boolean(toQueue) && toQueue.omitIndex === true && toQueue.to.kind === "followUp" && toQueue.to.index === 0
      && toQueue.next.filter((r) => r.kind === "followUp").map((r) => r.id).join(",") === "q1,q4"
      && toQueue.next.find((r) => r.id === "q1").index === 0,
    JSON.stringify(toQueue),
  );
  const toSteer = mod.toggleKindPlan(rows, "q4");
  report(
    "QR toggleKindPlan：X(followUp 0)→插队 钳制 min(0,3)=0 → [X,A,B,C]",
    Boolean(toSteer) && toSteer.to.kind === "steering" && toSteer.to.index === 0
      && toSteer.next.filter((r) => r.kind === "steering").map((r) => r.id).join(",") === "q4,q1,q2,q3",
    JSON.stringify(toSteer),
  );
  const wide = {
    steering: ["A", "B", "C"],
    followUp: ["X", "Y", "Z", "W", "Q", "R"],
    version: 1,
    items: mkItems(
      [{ id: "a", text: "A" }, { id: "b", text: "B" }, { id: "c", text: "C" }],
      [{ id: "x", text: "X" }, { id: "y", text: "Y" }, { id: "z", text: "Z" }, { id: "w", text: "W" }, { id: "qq", text: "Q" }, { id: "r", text: "R" }],
    ),
  };
  const wideRows = mod.queueItemsOf(wide);
  const zPlan = mod.toggleKindPlan(wideRows, "z");
  const rPlan = mod.toggleKindPlan(wideRows, "r");
  report(
    "QR toggleKindTarget 钳制：followUp[2] Z→插队 得 [A,B,Z,C]；followUp[5] R→插队 钳制到末尾 [A,B,C,R]",
    mod.toggleKindTarget(wideRows.find((r) => r.id === "z"), wideRows).index === 2
      && zPlan?.next.filter((r) => r.kind === "steering").map((r) => r.text).join(",") === "A,B,Z,C"
      && mod.toggleKindTarget(wideRows.find((r) => r.id === "r"), wideRows).index === 3
      && rPlan?.next.filter((r) => r.kind === "steering").map((r) => r.text).join(",") === "A,B,C,R",
    JSON.stringify({ z: zPlan?.to, r: rPlan?.to }),
  );
  report("QR toggleKindPlan 未知 id → null", mod.toggleKindPlan(rows, "nope") === null);
  // ---- 来源徽标 ----
  report(
    "QR sourceBadgeOf：system 带 sourceTag（auto:timer）/ unknown 外部 / user 无徽标 / legacy 不显示",
    String(mod.sourceBadgeOf(rows[1]) ?? "").includes("auto:timer")
      && mod.sourceBadgeOf(rows[2]) === "外部"
      && mod.sourceBadgeOf(rows[0]) === null
      && mod.sourceBadgeOf(legacyRows[0]) === null,
    JSON.stringify([mod.sourceBadgeOf(rows[1]), mod.sourceBadgeOf(rows[2]), mod.sourceBadgeOf(rows[0])]),
  );
  // ---- 附件按 id 对账/重排 ----
  const imgA = { type: "image", mimeType: "image/png", data: "AAA" };
  const imgB = { type: "image", mimeType: "image/png", data: "BBB" };
  const bound = mod.reconcileQueuedAttachments(
    [
      { text: "A", images: [imgA], docs: [] },
      { text: "B", images: [imgB], docs: [] },
    ],
    rows,
  );
  report(
    "QR 附件对账：无 id 记录按文本 FIFO 认领当前行并回写 id",
    bound.length === 2 && bound.map((r) => r.id).join(",") === "q1,q2" && bound[1].images[0].data === "BBB",
    JSON.stringify(bound.map((r) => r.id)),
  );
  const movedRows = mod.queueItemsOf({
    steering: ["B", "C"],
    followUp: ["A", "X"],
    version: 8,
    items: mkItems([{ id: "q2", text: "B" }, { id: "q3", text: "C" }], [{ id: "q1", text: "A" }, { id: "q4", text: "X" }]),
  });
  const reordered = mod.reconcileQueuedAttachments(bound, movedRows);
  report(
    "QR 附件按 id 重排：切 kind 后附件跟着项走（q2 在 q1 前，图片不串台）",
    reordered.length === 2 && reordered.map((r) => r.id).join(",") === "q2,q1"
      && reordered[0].images[0].data === "BBB" && reordered[1].images[0].data === "AAA",
    JSON.stringify(reordered.map((r) => [r.id, r.images?.[0]?.data])),
  );
  const gone = mod.reconcileQueuedAttachments(bound, movedRows.filter((r) => r.id !== "q2"));
  report(
    "QR 附件对账：项真正消失才丢登记（剩 A 一条）",
    gone.length === 1 && gone[0].id === "q1" && gone[0].images[0].data === "AAA",
    JSON.stringify(gone.map((r) => r.id)),
  );
  const dupRows = [
    { id: "d1", kind: "steering", index: 0, text: "同文", legacy: false },
    { id: "d2", kind: "steering", index: 1, text: "同文", legacy: false },
  ];
  const dupBound = mod.reconcileQueuedAttachments(
    [{ text: "同文", images: [imgA], docs: [] }, { text: "同文", images: [imgB], docs: [] }],
    dupRows,
  );
  report(
    "QR 附件对账：重复文本按 FIFO 绑定 id（d1→A, d2→B）",
    dupBound.length === 2 && dupBound[0].id === "d1" && dupBound[0].images[0].data === "AAA"
      && dupBound[1].id === "d2" && dupBound[1].images[0].data === "BBB",
    JSON.stringify(dupBound.map((r) => [r.id, r.images?.[0]?.data])),
  );
  const idFirst = mod.reconcileQueuedAttachments(
    [{ id: "d2", text: "同文", images: [imgB], docs: [] }, { id: "d1", text: "同文", images: [imgA], docs: [] }],
    dupRows,
  );
  report(
    "QR 附件对账：同文本时按 id 优先（不被文本 FIFO 抢位）",
    idFirst.length === 2 && idFirst[0].id === "d1" && idFirst[0].images[0].data === "AAA"
      && idFirst[1].id === "d2" && idFirst[1].images[0].data === "BBB",
    JSON.stringify(idFirst.map((r) => [r.id, r.images?.[0]?.data])),
  );
  const rebound = mod.reconcileQueuedAttachments(
    [{ id: "old-id", text: "A", images: [imgA], docs: [] }],
    [{ id: "new-id", kind: "steering", index: 0, text: "A", legacy: false }],
  );
  report(
    "QR 附件对账：id 重建（重启后）按文本回绑新 id 不丢附件",
    rebound.length === 1 && rebound[0].id === "new-id" && rebound[0].images[0].data === "AAA",
    JSON.stringify(rebound),
  );
  const idReused = mod.reconcileQueuedAttachments(
    [{ id: "q1", text: "A", images: [imgA], docs: [] }],
    [
      { id: "q1", kind: "steering", index: 0, text: "B", legacy: false },
      { id: "q2", kind: "steering", index: 1, text: "A", legacy: false },
    ],
  );
  report(
    "QR 附件对账：id 复用但文本不符时不认领（落回文本 FIFO，附件不串台）",
    idReused.length === 1 && idReused[0].id === "q2" && idReused[0].images[0].data === "AAA",
    JSON.stringify(idReused.map((r) => [r.id, r.images?.[0]?.data])),
  );
  const idReusedGone = mod.reconcileQueuedAttachments(
    [{ id: "q1", text: "A", images: [imgA], docs: [] }],
    [{ id: "q1", kind: "steering", index: 0, text: "B", legacy: false }],
  );
  report(
    "QR 附件对账：id 复用且无同文本行时丢弃登记（不绑到别项）",
    idReusedGone.length === 0,
    JSON.stringify(idReusedGone),
  );
  // ---- applyQueueSnapshot：version 合并 + 附件重排 ----
  const base = mod.applyQueueSnapshot(null, frame).queue;
  report(
    "QR applyQueueSnapshot：新帧落 items/version/steering/followUp",
    base.version === 7 && base.items?.length === 4 && base.steering.join(",") === "A,B,C",
    JSON.stringify(base),
  );
  const stale = mod.applyQueueSnapshot(base, {
    steering: ["A"],
    followUp: [],
    version: 6,
    items: mkItems([{ id: "q1", text: "A" }], []),
  });
  report("QR version 更旧帧丢弃（stale=true 保持当前快照）", stale.stale === true && stale.queue === base && stale.queue.version === 7);
  const newer = mod.applyQueueSnapshot(base, { ...frame, version: 8, steering: ["B", "A", "C"] });
  report("QR version 更新帧覆盖（version=8）", newer.stale === false && newer.queue.version === 8 && newer.queue.steering.join(",") === "B,A,C");
  const sameInFlight = mod.applyQueueSnapshot(base, { ...frame, steering: [], followUp: [], items: [] }, { inFlight: true });
  report(
    "QR in-flight 期间同/旧 version 帧不闪回（inFlight=true 丢弃）",
    sameInFlight.stale === true && sameInFlight.queue === base,
  );
  const sameIdle = mod.applyQueueSnapshot(base, { ...frame, steering: [], followUp: [], items: [], version: 7 });
  report("QR 非 in-flight 同 version 帧照常应用", sameIdle.stale === false && sameIdle.queue.items.length === 0);
  const legacySnapshot = mod.applyQueueSnapshot(base, { steering: ["L1"], followUp: [] });
  report(
    "QR 旧服务端帧（无 items）合并：items=null（UI 隐藏新控件）",
    legacySnapshot.stale === false && legacySnapshot.queue.items === null && legacySnapshot.queue.steering.join(",") === "L1",
    JSON.stringify(legacySnapshot.queue),
  );
  const map = new Map([["sess-x", [{ text: "A", images: [imgA], docs: [] }, { text: "B", images: [imgB], docs: [] }]]]);
  const withAttach = mod.applyQueueSnapshot(base, {
    steering: ["B", "C"],
    followUp: ["A", "X"],
    version: 8,
    items: mkItems([{ id: "q2", text: "B" }, { id: "q3", text: "C" }], [{ id: "q1", text: "A" }, { id: "q4", text: "X" }]),
  }, { sessionId: "sess-x", queuedAttachments: map });
  report(
    "QR applyQueueSnapshot 附件按 id 重排（Map 里顺序 = 新 items 顺序）",
    withAttach.stale === false
      && map.get("sess-x").map((r) => r.id).join(",") === "q2,q1"
      && map.get("sess-x")[0].images[0].data === "BBB",
    JSON.stringify(map.get("sess-x")?.map((r) => r.id)),
  );
  // ---- N3（user-todo-20261220）：队列清空/撤回后不残留可被同文本再认领的附件记录 ----
  const clearedRecords = mod.reconcileQueuedAttachments(
    [
      { id: "q1", text: "A", images: [imgA], docs: [] },
      { text: "B", images: [imgB], docs: [] },
    ],
    [],
  );
  report(
    "N3 附件对账：队列清空/撤回后无行认领的记录一律丢弃（不残留可被同文本再认领的旧图）",
    clearedRecords.length === 0,
    JSON.stringify(clearedRecords),
  );
  const clearMap = new Map([["sess-x", [{ text: "A", images: [imgA], docs: [] }]]]);
  const clearedSnap = mod.applyQueueSnapshot(
    { steering: ["A"], followUp: [], items: mkItems([{ id: "q1", text: "A" }], []), version: 5 },
    { steering: [], followUp: [], items: [], version: 6 },
    { sessionId: "sess-x", queuedAttachments: clearMap },
  );
  report(
    "N3 队列帧清空时登记表同步删键（无残留同文本旧图）",
    clearedSnap.stale === false && !clearMap.has("sess-x"),
    JSON.stringify(clearedSnap),
  );
  // ---- 请求体：切 kind 省略 to.index ----
  const moveBody = mod.queueMoveRequestBody(mod.movePlan(rows, "q2", "steering", 0), 7, "op-1");
  const toggleBody = mod.queueMoveRequestBody(mod.toggleKindPlan(rows, "q1"), 7, "op-2");
  report(
    "QR queueMoveRequestBody：同 kind 带 to.index；切 kind 省略 to.index；带 expectedVersion/opId",
    moveBody?.to?.kind === "steering" && moveBody.to.index === 0 && moveBody.expectedVersion === 7 && moveBody.opId === "op-1"
      && toggleBody?.to?.kind === "followUp" && !("index" in toggleBody.to) && toggleBody.expectedVersion === 7 && toggleBody.opId === "op-2",
    JSON.stringify({ moveBody, toggleBody }),
  );
  report(
    "QR queueMoveRequestBody：无 version 不带 expectedVersion",
    !("expectedVersion" in (mod.queueMoveRequestBody(mod.movePlan(rows, "q2", "steering", 0), undefined, "") ?? {})),
  );
  // ---- 跨组拖动 stub ----
  report(
    "QR dragPlan：跨组分支第一阶段不接线（返回 null 不产生 move 请求）；组内走 movePlan",
    mod.dragPlan(rows, "q1", "followUp", 0) === null
      && mod.dragPlan(rows, "q2", "steering", 0)?.next?.map((r) => r.id).join(",") === "q2,q1,q3,q4",
    JSON.stringify(mod.dragPlan(rows, "q1", "followUp", 0)),
  );
}

queueReorderModelChecks(
  {
    queueItemsOf,
    queueSupportsReorder,
    movePlan,
    toggleKindTarget,
    toggleKindPlan,
    sourceBadgeOf,
    reconcileQueuedAttachments,
    applyQueueSnapshot,
    queueMoveRequestBody,
    dragPlan,
  },
  check,
);

// 阴性控制（`--selftest`）：5 类坏实现必红。
if (SELFTEST) {
  const source = fs.readFileSync(path.join(HERE, "..", "packages", "web", "model-queue.js"), "utf8");
  const makeImpl = (mod) => ({
    queueItemsOf: mod.queueItemsOf,
    queueSupportsReorder: mod.queueSupportsReorder,
    movePlan: mod.movePlan,
    toggleKindTarget: mod.toggleKindTarget,
    toggleKindPlan: mod.toggleKindPlan,
    sourceBadgeOf: mod.sourceBadgeOf,
    reconcileQueuedAttachments: mod.reconcileQueuedAttachments,
    applyQueueSnapshot: mod.applyQueueSnapshot,
    queueMoveRequestBody: mod.queueMoveRequestBody,
    dragPlan: mod.dragPlan,
  });
  const controls = [
    {
      label: "toggleKindTarget 回退成追加到目标组末尾（不钳制）",
      find: "return { kind, index: Math.min(fromIndex, targetLen) };",
      replace: "return { kind, index: targetLen };",
      hit: "toggleKindPlan：A(steering 0)→排队",
    },
    {
      label: "applyQueueSnapshot 去掉更旧 version 丢弃",
      find: "if (frameVersion < prevVersion) return { queue: prev, stale: true };",
      replace: "/* 阴性控制：不判 version */",
      hit: "version 更旧帧丢弃",
    },
    {
      label: "附件对账忽略 id（无法按 id 重排）",
      find: "const row = byId.get(record.id);",
      replace: "const row = null;",
      hit: "按 id 优先",
    },
    {
      label: "附件对账 id 命中不校验文本（id 复用串台）",
      find: 'if (row && !taken.has(row) && String(row?.text ?? "") === String(record?.text ?? "")) {',
      replace: "if (row && !taken.has(row)) {",
      hit: "id 复用但文本不符",
    },
    {
      label: "旧帧无 items 不降级（legacy 标记丢失）",
      find: "legacy: true,",
      replace: "legacy: false,",
      hit: "旧帧降级",
    },
    {
      label: "跨组拖动 stub 放开（跨组产生 move 请求）",
      find: "if (toKind !== item.kind) return null; // 第一阶段不接线",
      replace: "/* 阴性控制：放开跨组 */ //",
      hit: "dragPlan",
    },
    {
      label: "附件对账不消费无主记录（撤回/清空后残留旧图）",
      find: "export function reconcileQueuedAttachments(records, nextRows) {\n  const list = Array.isArray(records) ? records : [];",
      replace: "export function reconcileQueuedAttachments(records, nextRows) {\n  return Array.isArray(records) ? records.slice() : [];\n  const list = Array.isArray(records) ? records : [];",
      hit: "N3 附件对账",
    },
  ];
  for (const control of controls) {
    if (!source.includes(control.find)) {
      failures++;
      console.log(`FAIL SELFTEST 未能替换 ${control.label}（源码形状变了？）`);
      continue;
    }
    const dir4 = fs.mkdtempSync(path.join(os.tmpdir(), "qr-model-"));
    try {
      stageEndpointDeps(dir4);
      const file = path.join(dir4, "model-queue.bad.mjs");
      fs.writeFileSync(file, source.replace(control.find, control.replace));
      const mod = await import(pathToFileURL(file).href);
      const red = [];
      queueReorderModelChecks(makeImpl(mod), (name, ok) => {
        if (!ok) red.push(name);
      });
      const ok = red.some((name) => name.includes(control.hit));
      if (!ok) failures++;
      console.log(
        `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：${control.label}（红 ${red.length} 条：${red.join(" / ") || "无"}）`,
      );
    } finally {
      fs.rmSync(dir4, { recursive: true, force: true });
    }
  }
}

// ---------- 阴性控制（`--selftest`）：B-9 allReadAt 改回旧形状 ⇒ 同一套断言必红 ----------
if (SELFTEST) {
  // 旧形状①：只用 now（忽略该会话 updatedAt ⇒ 时钟慢时会留绿点）
  const legacyAllReadOnlyNow = (map, sessions, nowMs) => {
    const next = { ...(map ?? {}) };
    for (const row of Array.isArray(sessions) ? sessions : []) {
      const key = String(row?.id ?? "").trim();
      if (key) next[key] = nowMs;
    }
    return next;
  };
  // 旧形状②：直接覆盖（旧已读时间戳倒退）
  const legacyAllReadRegress = (map, sessions, nowMs) => {
    const next = { ...(map ?? {}) };
    for (const row of Array.isArray(sessions) ? sessions : []) {
      const key = String(row?.id ?? "").trim();
      if (key) next[key] = Math.max(nowMs, Number(row?.updatedAtMs) || 0);
    }
    return next;
  };
  const controls = [
    { label: "只用 now（忽略 updatedMs）", impl: legacyAllReadOnlyNow, hit: "max(now, updatedMs)" },
    { label: "直接覆盖（旧值倒退）", impl: legacyAllReadRegress, hit: "旧值不倒退" },
  ];
  for (const control of controls) {
    const red = [];
    allReadAtChecks({ allReadAt: control.impl }, (name, ok) => {
      if (!ok) red.push(name);
    });
    const coreRed = red.some((name) => name.includes(control.hit));
    if (!coreRed) failures++;
    console.log(
      `${coreRed ? "PASS" : "FAIL"} SELFTEST 旧形状必红：${control.label}（红 ${red.length} 条：${red.join(" / ") || "无"}）`,
    );
  }
}

// ---------- 上翻自动加载更早触发闸（web-scroll-top-jitter-r1 P3） ----------
// 同一份矩阵既跑真实现，也在 --selftest 里跑「去掉方向 / 去掉冷却」的旧形状（必红）。
function autoLoadOlderChecks(impl, sink) {
  const { shouldAutoLoadOlder: should, AUTO_LOAD_TOP_PX: topPx, AUTO_LOAD_COOLDOWN_MS: coolMs } = impl;
  const base = { top: 100, prev: 200, hasMore: true, loading: false, now: 1000, cooldownUntil: 0 };
  sink(
    "shouldAutoLoadOlder：向上滚进阈值（top<prev-1 且 top<=120）触发",
    should({ ...base }) === true
      && should({ ...base, top: 0, prev: 50 }) === true
      && should({ ...base, top: 100, prev: 102 }) === true,
  );
  sink(
    "shouldAutoLoadOlder：向下滚（top>prev）不触发",
    should({ ...base, top: 300, prev: 200 }) === false
      && should({ ...base, top: 500, prev: 200 }) === false,
  );
  sink(
    "shouldAutoLoadOlder：top===prev（程序化/被动滚动）不触发",
    should({ ...base, top: 100, prev: 100 }) === false
      && should({ ...base, top: 60, prev: 60 }) === false,
  );
  sink(
    "shouldAutoLoadOlder：向上不足 2px（top=prev-1）不触发，跨过 1px 才触发",
    should({ ...base, top: 99, prev: 100 }) === false
      && should({ ...base, top: 98, prev: 100 }) === true,
  );
  sink(
    "shouldAutoLoadOlder：hasMore=false 不触发",
    should({ ...base, hasMore: false }) === false,
  );
  sink(
    "shouldAutoLoadOlder：loading=true 不触发",
    should({ ...base, loading: true }) === false,
  );
  sink(
    "shouldAutoLoadOlder：冷却内不触发（now<cooldownUntil），到期 now===cooldownUntil 放行",
    should({ ...base, now: 1200, cooldownUntil: 1400 }) === false
      && should({ ...base, now: 1400, cooldownUntil: 1400 }) === true,
  );
  sink(
    "shouldAutoLoadOlder：阈值边界 top===threshold 触发，threshold+1 不触发",
    should({ ...base, top: 120, prev: 300 }) === true
      && should({ ...base, top: 121, prev: 300 }) === false,
  );
  sink(
    "shouldAutoLoadOlder：prev 缺失 / 非数值不触发",
    should({ ...base, prev: null }) === false
      && should({ ...base, prev: undefined }) === false
      && should({ ...base, top: Number.NaN, prev: 200 }) === false
      && should({ ...base, top: 100, prev: "oops" }) === false,
  );
  sink(
    "shouldAutoLoadOlder：自定义 thresholdPx 生效",
    should({ ...base, top: 500, prev: 800, thresholdPx: 600 }) === true
      && should({ ...base, top: 500, prev: 800, thresholdPx: 400 }) === false,
  );
  sink(
    "shouldAutoLoadOlder：常量 AUTO_LOAD_TOP_PX=120 / AUTO_LOAD_COOLDOWN_MS=400",
    topPx === 120 && coolMs === 400,
  );
  sink(
    "shouldAutoLoadOlder：只传 hasMore/loading 时其余缺省不触发（prev 默认 null）",
    should({ hasMore: true, loading: false, top: 0, now: 1000 }) === false,
  );
}

{
  autoLoadOlderChecks({ shouldAutoLoadOlder, AUTO_LOAD_TOP_PX, AUTO_LOAD_COOLDOWN_MS }, (name, ok) => check(name, ok));
}

if (SELFTEST) {
  const source = fs.readFileSync(path.join(HERE, "..", "packages", "web", "model-view.js"), "utf8");
  const controls = [
    {
      label: "去掉向上滚方向判断（if (!(t < p - 1)) return false;）",
      find: "  if (!(t < p - 1)) return false;\n",
      replace: "  /* 阴性控制：不判方向 */\n",
      hit: "top===prev",
    },
    {
      label: "去掉冷却判断（now < cooldownUntil）",
      find: "  if (Number(now) < Number(cooldownUntil || 0)) return false;\n",
      replace: "  /* 阴性控制：不判冷却 */\n",
      hit: "冷却内不触发",
    },
  ];
  for (const control of controls) {
    if (!source.includes(control.find)) {
      failures++;
      console.log(`FAIL SELFTEST 未能替换 ${control.label}（源码形状变了？）`);
      continue;
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "autoload-model-"));
    try {
      stageEndpointDeps(dir);
      const file = path.join(dir, "model-view.bad.mjs");
      fs.writeFileSync(file, source.replace(control.find, control.replace));
      const mod = await import(pathToFileURL(file).href);
      const red = [];
      autoLoadOlderChecks(mod, (name, ok) => {
        if (!ok) red.push(name);
      });
      const ok = red.some((name) => name.includes(control.hit));
      if (!ok) failures++;
      console.log(
        `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：${control.label}（红 ${red.length} 条：${red.join(" / ") || "无"}）`,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

// ---------- usage-pie-r1：顶栏用量饼图点亮格数（25/50/75/100 基线） ----------
function usagePieChecks(impl, sink) {
  const fn = impl.usagePieLitCount;
  const cases = [
    [null, 0], [undefined, 0], [NaN, 0], ["bad", 0], [-5, 0], [0, 0],
    [24.9, 0], [25, 1], [49.9, 1], [50, 2], [74.9, 2], [75, 3], [99.9, 3], [100, 4], [150, 4],
  ];
  sink(
    "usagePieLitCount：25/50/75/100 基线矩阵（0 格起点、≥100 封顶 4）",
    typeof fn === "function" && cases.every(([p, want]) => fn(p) === want),
  );
  sink(
    "usagePieLitCount：缺失/非法/负值 ⇒ 0 格（不当满格）",
    typeof fn === "function" && fn(Infinity) === 0 && fn(-Infinity) === 0 && fn("") === 0 && fn("oops") === 0 && fn({}) === 0 && fn(-1) === 0,
  );
}
usagePieChecks({ usagePieLitCount }, (name, ok) => check(name, ok));

if (SELFTEST) {
  const formatSource = fs.readFileSync(path.join(HERE, "..", "packages", "web", "model-format.js"), "utf8");
  const controls = [
    {
      label: "恒亮 4 格（旧常亮）",
      find: "  const p = Number(percent);\n",
      replace: "  return 4;\n  const p = Number(percent);\n",
      hit: "基线矩阵",
    },
    {
      label: "阈值错位（25 改成 20）",
      find: "  if (!Number.isFinite(p) || p < 25) return 0;\n",
      replace: "  if (!Number.isFinite(p) || p < 20) return 0;\n",
      hit: "基线矩阵",
    },
    {
      label: "缺失/非法当满格（null/NaN ⇒ 4）",
      find: "  if (!Number.isFinite(p) || p < 25) return 0;\n",
      replace: "  if (percent === null || percent === undefined || !Number.isFinite(p)) return 4;\n  if (p < 25) return 0;\n",
      hit: "缺失/非法",
    },
  ];
  for (const control of controls) {
    if (!formatSource.includes(control.find)) {
      failures++;
      console.log(`FAIL SELFTEST 未能替换 usagePieLitCount 的 ${control.label}（源码形状变了？）`);
      continue;
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-pie-model-"));
    try {
      stageEndpointDeps(dir);
      const file = path.join(dir, "model-format.bad.mjs");
      fs.writeFileSync(file, formatSource.replace(control.find, control.replace));
      const mod = await import(pathToFileURL(file).href);
      const red = [];
      usagePieChecks(mod, (name, ok) => {
        if (!ok) red.push(name);
      });
      const ok = red.some((name) => name.includes(control.hit));
      if (!ok) failures++;
      console.log(
        `${ok ? "PASS" : "FAIL"} SELFTEST 旧形状必红：${control.label}（红 ${red.length} 条：${red.join(" / ") || "无"}）`,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}


// ============================================================
// dual-client-align-r2 w2：web 消息/用量/朗读/附件/草稿/队列面
// （B-12/13/21/24/25/26/27/28/29/30/31/32/33/34/35）
// 同一份断言跑真实现与 --selftest 的坏改副本（坏样本必红）。
// ============================================================
function w2QueueChecks(impl, sink) {
  const run = (input) => impl.abortPlan(
    { steering: input.steering ?? [], followUp: input.followUp ?? [] },
    { currentText: input.currentText ?? "", clearOk: input.clearOk !== false },
  );
  const pick = (p) => ({ order: p.order, degraded: p.degraded, count: p.count, text: p.text });
  const ORDER = ["clear", "dequeue", "abort"];
  sink(
    "B-35 abortPlan：有队列 ⇒ clear→dequeue→abort 顺序 + 文本与 B-4 同口径",
    JSON.stringify(pick(run({ steering: ["S1"], followUp: ["F1"], currentText: "草稿", clearOk: true }))) ===
      JSON.stringify({ order: ORDER, degraded: false, count: 2, text: "S1\n\nF1\n\n草稿" }),
    JSON.stringify(pick(run({ steering: ["S1"], followUp: ["F1"], currentText: "草稿" }))),
  );
  sink(
    "B-35 abortPlan：无队列 ⇒ count 0 / 草稿原样",
    JSON.stringify(pick(run({ steering: [], followUp: [], currentText: "草稿" }))) ===
      JSON.stringify({ order: ORDER, degraded: false, count: 0, text: "草稿" }),
  );
  sink(
    "B-35 abortPlan：clear 失败 ⇒ degraded:true 仍算取回稿（失败降级不搭进 abort）",
    JSON.stringify(pick(run({ steering: ["S1"], followUp: [], currentText: "草稿", clearOk: false }))) ===
      JSON.stringify({ order: ORDER, degraded: true, count: 1, text: "S1\n\n草稿" }),
  );
  sink(
    "B-35 abortPlan：空草稿不加尾随空行",
    JSON.stringify(pick(run({ steering: ["S1"], followUp: [], currentText: "", clearOk: true }))) ===
      JSON.stringify({ order: ORDER, degraded: false, count: 1, text: "S1" }),
  );
}

function w2UpdateChecks(impl, sink) {
  sink("B-21 updateDecision：没查过（lastCheckedAt=0）⇒ due", impl.updateDecision({ now: 1000, lastCheckedAt: 0, intervalMs: 86400000, off: false }).due === true);
  sink("B-21 updateDecision：未到间隔 ⇒ not due", impl.updateDecision({ now: 1000, lastCheckedAt: 500, intervalMs: 1000, off: false }).due === false);
  sink("B-21 updateDecision：边界相等 ⇒ due", impl.updateDecision({ now: 2000, lastCheckedAt: 1000, intervalMs: 1000, off: false }).due === true);
  sink("B-21 updateDecision：off=true 永不到期", impl.updateDecision({ now: 999999, lastCheckedAt: 0, intervalMs: 1, off: true }).due === false);
  sink("B-21 shouldAutoCheckUpdate 与 updateDecision 同源（24h 内不查/到点再查）",
    impl.shouldAutoCheckUpdate(1e12, 1e12 + 60_000) === false && impl.shouldAutoCheckUpdate(1e12, 1e12 + 24 * 3600 * 1000) === true);
}

function w2FormatChecks(impl, sink) {
  const full = impl.turnUsageLine({
    model: "claude-sonnet",
    usage: { input: 1000, cacheRead: 4000, cacheWrite: 0, output: 100, totalTokens: 5000, cost: { total: 0.022 } },
    durationMs: 3700,
    contextWindow: 200000,
  });
  sink(
    "B-24 turnUsageLine：全字段表（model/duration/cacheHit/context/speed/cost）",
    JSON.stringify(full) === JSON.stringify([
      { field: "model", value: "claude-sonnet" },
      { field: "duration", value: "3.7s" },
      { field: "cacheHit", value: "80.0%" },
      { field: "context", value: "5.0k/200k" },
      { field: "speed", value: "27.0 tok/s" },
      { field: "cost", value: "$0.022" },
    ]),
    JSON.stringify(full),
  );
  const sparse = impl.turnUsageLine({
    usage: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 1000, cost: { total: 0 } },
    durationMs: null,
    contextWindow: null,
  });
  sink(
    "B-24 turnUsageLine：缺字段不出现（只留 cacheHit + context）",
    JSON.stringify(sparse) === JSON.stringify([
      { field: "cacheHit", value: "0.0%" },
      { field: "context", value: "1.0k" },
    ]),
    JSON.stringify(sparse),
  );
  sink("B-24 formatTokens：k 阈值 1000（9999/10000 ⇒ 10.0k，1M ⇒ 1.00M）",
    impl.formatTokens(9999) === "10.0k" && impl.formatTokens(10000) === "10.0k" && impl.formatTokens(1000000) === "1.00M");
  sink("B-24 formatContextWindow：窗口档位 1M / 200k", impl.formatContextWindow(1000000) === "1M" && impl.formatContextWindow(200000) === "200k");
  const statRows = impl.usageStatRows({
    contextUsage: { percent: 16, tokens: 160000, contextWindow: 1000000 },
    model: "claude-sonnet",
    tokens: { input: 1000, cacheRead: 4000, output: 2000, total: 7000 },
    totalMessages: 8,
    toolCalls: 3,
    thinkingBlocks: 2,
    userMessages: 2,
    assistantMessages: 3,
    cost: 1.235,
    tokensPerSecond: 100.24,
    cacheHitRate: 0.8,
  });
  sink(
    "B-33 usageStatRows：字段表全序 + 数字格式同源（窗口 1M）",
    JSON.stringify(statRows) === JSON.stringify([
      { field: "context", value: "160.0k/1M" },
      { field: "model", value: "claude-sonnet" },
      { field: "tokensInput", value: "1.0k" },
      { field: "tokensCacheRead", value: "4.0k" },
      { field: "tokensOutput", value: "2.0k" },
      { field: "tokensTotal", value: "7.0k" },
      { field: "messages", value: "8" },
      { field: "toolThinking", value: "5" },
      { field: "userMessages", value: "2" },
      { field: "assistantMessages", value: "3" },
      { field: "cost", value: "$1.235" },
      { field: "speed", value: "100.2 tok/s" },
      { field: "cacheHit", value: "80.0%" },
    ]),
    JSON.stringify(statRows),
  );
  sink("B-33 usageStatRows：缺少助手消息数时不从消息、用户或工具次数推算 Pi 轮数",
    [undefined, null, "3", NaN].every(assistantMessages =>
      !impl.usageStatRows({ totalMessages: 45, userMessages: 3, toolCalls: 19, assistantMessages })
        .some(row => row.field === "assistantMessages")));
  const sparseRows = impl.usageStatRows({ contextUsage: { percent: 0, tokens: 0, contextWindow: 200000 }, cost: 0.5 });
  sink(
    "B-33 usageStatRows：缺 model/tokens 不编行（上下文 0/200k · $0.500）",
    JSON.stringify(sparseRows) === JSON.stringify([
      { field: "context", value: "0/200k" },
      { field: "cost", value: "$0.500" },
    ]),
    JSON.stringify(sparseRows),
  );
  sink("B-33 usageActionTarget：open usage-dialog / focus current-turn",
    JSON.stringify(impl.usageActionTarget()) === JSON.stringify({ open: "usage-dialog", focus: "current-turn" }));
}

function w2SpeechChecks(impl, sink) {
  const S = impl.speechText;
  sink("B-12 speechText（R-2 canonical）：图片删除（不保留 alt）", S("看这张 ![截图](/tmp/a.png) 图") === "看这张  图", JSON.stringify(S("看这张 ![截图](/tmp/a.png) 图")));
  sink("B-12 speechText：去删除线 ~~旧~~新 ⇒ 旧新", S("~~旧~~新") === "旧新");
  sink("B-12 speechText：去有序列表标记", S("1. 第一\n2. 第二") === "第一\n第二");
  sink("B-12 speechText：表格分隔行删掉 + 竖线转 ，", S("| a | b |\n|---|---|\n| 1 | 2 |") === "， a ， b ，\n\n， 1 ， 2 ，", JSON.stringify(S("| a | b |\n|---|---|\n| 1 | 2 |")));
  sink("B-12 speechText：3+ 空行折叠成 1 空行", S("甲\n\n\n\n乙") === "甲\n\n乙");
  sink("B-25 generatingLabel：0 / null / 5000 恒为单一 ui.generating（无 tokens 字段）",
    JSON.stringify(impl.generatingLabel(0)) === JSON.stringify({ key: "ui.generating" }) &&
      JSON.stringify(impl.generatingLabel(null)) === JSON.stringify({ key: "ui.generating" }) &&
      JSON.stringify(impl.generatingLabel(5000)) === JSON.stringify({ key: "ui.generating" }) &&
      !("tokens" in impl.generatingLabel(0)) && !("tokens" in impl.generatingLabel(5000)));
  sink("B-25 generatingLabel：999 / 75643 / 坏值仍同一文案（不再按 totalTokens 分支）",
    impl.generatingLabel(999).key === "ui.generating" &&
      impl.generatingLabel(75643).key === "ui.generating" &&
      impl.generatingLabel("bad").key === "ui.generating" &&
      !("tokens" in impl.generatingLabel(999)) && !("tokens" in impl.generatingLabel(75643)));
  sink("B-28 userBubbleCollapsed：折叠表命中 + 长文本 + 非多选 ⇒ true",
    impl.userBubbleCollapsed("u1", ["u1"], false, true) === true);
  sink("B-28 userBubbleCollapsed：多选态禁用 ⇒ false",
    impl.userBubbleCollapsed("u1", ["u1"], true, true) === false);
  sink("B-27 messageMenuActions：项表/顺序与夹具逐值同序（4 组；mobile-menu-r1 合并 share/去掉 selectTurn，user 可 fork）",
    JSON.stringify(impl.messageMenuActions({ role: "assistant", hasText: true, hasUsage: false, canFork: true, canShare: false, canEditResend: false, canSelectTurn: false })) === JSON.stringify(["copy", "speak", "rewind", "fork"]) &&
      JSON.stringify(impl.messageMenuActions({ role: "user", hasText: true, hasUsage: false, canFork: true, canShare: false, canEditResend: true, canSelectTurn: false })) === JSON.stringify(["copy", "rewind", "fork", "editAndSend"]) &&
      JSON.stringify(impl.messageMenuActions({ role: "assistant", hasText: true, hasUsage: true, canFork: true, canShare: true, canEditResend: false, canSelectTurn: true })) === JSON.stringify(["copy", "speak", "rewind", "fork", "usage", "share"]) &&
      JSON.stringify(impl.messageMenuActions({ role: "assistant", hasText: true, hasUsage: false, canFork: false, canShare: true, canEditResend: false, canSelectTurn: false })) === JSON.stringify(["copy", "speak", "rewind", "share"]) &&
      !JSON.stringify(impl.messageMenuActions({ role: "assistant", hasText: true, canSelectTurn: true })).includes("selectTurn"));
  sink("B-34 touchTargetMin：quickkey/turn-actions ⇒ {minPx:40, minDp:40}",
    JSON.stringify(impl.touchTargetMin("quickkey")) === JSON.stringify({ minPx: 40, minDp: 40 }) &&
      JSON.stringify(impl.touchTargetMin("turn-actions")) === JSON.stringify({ minPx: 40, minDp: 40 }) &&
      impl.TOUCH_TARGET_MIN_PX === 40 && impl.TOUCH_TARGET_MIN_DP === 40);
}

function w2FileChecks(impl, sink) {
  const F = impl.findFileRefs;
  sink("B-29 findFileRefs：绝对路径两条（保原序）",
    JSON.stringify(F("见 /tmp/dir/a.png 和 /tmp/x/b.md。", null)) ===
      JSON.stringify([{ raw: "/tmp/dir/a.png", path: "/tmp/dir/a.png", name: "a.png" }, { raw: "/tmp/x/b.md", path: "/tmp/x/b.md", name: "b.md" }]));
  sink("B-29 findFileRefs：不认 ~/（~ 前缀挡掉）", JSON.stringify(F("~/a.png", null)) === "[]");
  sink("B-29 findFileRefs：不认 http://", JSON.stringify(F("http://host/a.png", null)) === "[]");
  sink("B-29 findFileRefs：去尾标点（逗号/句号不进食路径）",
    JSON.stringify(F("看 /tmp/a.png, 然后 /tmp/b.md.", null)) ===
      JSON.stringify([{ raw: "/tmp/a.png", path: "/tmp/a.png", name: "a.png" }, { raw: "/tmp/b.md", path: "/tmp/b.md", name: "b.md" }]));
  sink("B-29 findFileRefs：按出现顺序去重",
    JSON.stringify(F("/b/a.png /a/c.png /b/a.png", null)) ===
      JSON.stringify([{ raw: "/b/a.png", path: "/b/a.png", name: "a.png" }, { raw: "/a/c.png", path: "/a/c.png", name: "c.png" }]));
  sink("B-29 findFileRefs：扩展名白名单（.exe 不认）",
    JSON.stringify(F("/tmp/run.exe /tmp/ok.json", null)) === JSON.stringify([{ raw: "/tmp/ok.json", path: "/tmp/ok.json", name: "ok.json" }]));
  sink("B-29 findFileRefs：file:// 前缀去掉（raw 留原文，path 去前缀）",
    JSON.stringify(F("file:///tmp/a.png", null)) === JSON.stringify([{ raw: "file:///tmp/a.png", path: "/tmp/a.png", name: "a.png" }]));
}

function w2AttachChecks(impl, sink) {
  sink("B-31 attachmentQuota：第 4 张图拒（imageLimit）", impl.attachmentQuota(4, 4, true, 1000) === "attach.reject.imageLimit");
  sink("B-31 attachmentQuota：第 5 件拒（totalLimit）", impl.attachmentQuota(0, 5, false, 1000) === "attach.reject.totalLimit");
  sink("B-31 attachmentQuota：32*1024*1024 边界放行", impl.attachmentQuota(0, 0, false, 33554432) === null);
  sink("B-31 attachmentQuota：3 图 4 件 + 边界大小放行", impl.attachmentQuota(3, 4, true, 33554432) === null);
  const P = impl.planAttachmentAdds;
  const cand = (isImage, size, name) => ({ isImage, size, name });
  sink("B-36 attach-plan-order-mixed：0/0 [img,doc,img,doc] ⇒ accepted=[0,1,2,3]",
    JSON.stringify(P(0, 0, [cand(true, 1000, "i1.jpg"), cand(false, 1000, "d1.pdf"), cand(true, 1000, "i2.jpg"), cand(false, 1000, "d2.pdf")])) ===
      JSON.stringify({ accepted: [0, 1, 2, 3], rejected: [], error: null }));
  sink("B-36 attach-plan-partial-image-limit：4 图/4 件 [img,doc] ⇒ 只拒 img，doc 仍收、error=imageLimit",
    JSON.stringify(P(4, 4, [cand(true, 1000, "x.jpg"), cand(false, 1000, "b.pdf")])) ===
      JSON.stringify({ accepted: [1], rejected: [{ index: 0, key: "attach.reject.imageLimit" }], error: "attach.reject.imageLimit" }));
  sink("B-36 attach-plan-partial-doc-huge：0/0 [doc ok, doc 32MB+1, doc ok] ⇒ accepted=[0,2]",
    JSON.stringify(P(0, 0, [cand(false, 1000, "a.txt"), cand(false, 33554433, "big.bin"), cand(false, 1000, "c.txt")])) ===
      JSON.stringify({ accepted: [0, 2], rejected: [{ index: 1, key: "attach.reject.fileTooLarge" }], error: "attach.reject.fileTooLarge" }));
  sink("B-36 attach-plan-all-rejected-first-error：4 图/5 件 [img,doc] ⇒ accepted=[]；首错 imageLimit（判定序 image>total）",
    JSON.stringify(P(4, 5, [cand(true, 1000, "x.jpg"), cand(false, 1000, "b.pdf")])) ===
      JSON.stringify({ accepted: [], rejected: [{ index: 0, key: "attach.reject.imageLimit" }, { index: 1, key: "attach.reject.totalLimit" }], error: "attach.reject.imageLimit" }));
  sink("B-36 attach-plan-boundary-32mb：32MB 放行、32MB+1 拒",
    JSON.stringify(P(0, 0, [cand(false, 33554432, "ok.bin"), cand(false, 33554433, "big.bin")])) ===
      JSON.stringify({ accepted: [0], rejected: [{ index: 1, key: "attach.reject.fileTooLarge" }], error: "attach.reject.fileTooLarge" }));
  sink("B-36 attach-plan-duplicates-kept：同 (isImage,name,size) 不去重、各占配额",
    JSON.stringify(P(0, 0, [cand(false, 10, "a.txt"), cand(false, 10, "a.txt")])) ===
      JSON.stringify({ accepted: [0, 1], rejected: [], error: null }));
  sink("B-36 attach-plan-empty：空批次 ⇒ 全空 error=null",
    JSON.stringify(P(0, 0, [])) === JSON.stringify({ accepted: [], rejected: [], error: null }));
}

function w2DraftsChecks(impl, sink) {
  const entries41 = Array.from({ length: 41 }, (_, i) => [`k${i}`, `v${i}`]);
  const decoded41 = impl.decodeDrafts(impl.encodeDrafts(entries41));
  const keys41 = Object.keys(decoded41);
  sink("B-32 encodeDrafts/decodeDrafts：41 条只保留末尾 40 条（k1..k40）",
    keys41.length === 40 && keys41[0] === "k1" && keys41[39] === "k40", `len=${keys41.length} first=${keys41[0]}`);
  sink("B-32 encodeDrafts：空白值丢弃保原序（a,c,d）",
    JSON.stringify(Object.keys(impl.decodeDrafts(impl.encodeDrafts([["a", "1"], ["b", "  "], ["c", "3"], ["d", "4"]])))) === JSON.stringify(["a", "c", "d"]));
  sink("B-32 encodeDrafts：转义可逆（换行/制表/反斜杠）",
    impl.encodeDrafts([["k", "line1\nline2\t\\x"]]) === "k\tline1\\nline2\\t\\\\x" &&
      impl.decodeDrafts(impl.encodeDrafts([["k", "line1\nline2\t\\x"]]))["k"] === "line1\nline2\t\\x");
  sink("B-32 capDraftKeys：上限 40 且返回 dropped", impl.capDraftKeys(entries41.map(([k]) => k)).kept.length === 40 && impl.capDraftKeys(entries41.map(([k]) => k)).dropped[0] === "k0");
}

function w2MarkdownChecks(impl, sink) {
  sink("B-30 codeBlockCopy：带 lang 也只给代码原文（不含语言标签/围栏）",
    impl.codeBlockCopy({ lang: "js", code: "const a = 1;\nconsole.log(a);" }) === "const a = 1;\nconsole.log(a);");
  sink("B-30 codeBlockCopy：无 lang 原样", impl.codeBlockCopy({ lang: "", code: "plain text" }) === "plain text");
  const html = impl.renderMarkdown("看 /tmp/a.png 图");
  sink("B-29 正文文件 chip：renderMarkdown 认路径出 /v1/files 下载 chip（忽略 ~/ 与 http://）",
    html.includes('class="file-chips"') && html.includes("/v1/files?path=%2Ftmp%2Fa.png") &&
      !impl.renderMarkdown("http://host/a.png").includes("file-chips") && !impl.renderMarkdown("~/a.png").includes("file-chips"),
    html);
  sink("B-30 代码块复制仍渲染 data-copy 键（web 能力不删）", impl.renderMarkdown("```js\nconst a = 1;\n```").includes("data-copy"));
}

function w2SpeechAutoChecks(impl, sink) {
  sink("B-13 shouldAutoRead：true/\"1\" ⇒ 开；false ⇒ 关",
    impl.shouldAutoRead(true) === true && impl.shouldAutoRead("1") === true && impl.shouldAutoRead(false) === false && impl.shouldAutoRead("0") === false);
  sink("B-13 偏好持久化键与编码（pihub.autoRead / \"1\"|\"0\"）",
    impl.AUTO_READ_STORE_KEY === "pihub.autoRead" && impl.encodeAutoReadPref(true) === "1" && impl.encodeAutoReadPref(false) === "0");
}

// ---------- 真实现跑一遍 ----------
w2QueueChecks({ abortPlan }, check);
w2UpdateChecks({ updateDecision, shouldAutoCheckUpdate }, check);
w2FormatChecks({ turnUsageLine, usageStatRows, usageActionTarget, statsUsageRows, formatTokens, formatContextWindow, formatContextWindow, formatTokens }, check);
w2SpeechChecks({ speechText, generatingLabel, userBubbleCollapsed, messageMenuActions, touchTargetMin, TOUCH_TARGET_MIN_PX, TOUCH_TARGET_MIN_DP }, check);
w2FileChecks({ findFileRefs }, check);
w2AttachChecks({ attachmentQuota, planAttachmentAdds }, check);
w2DraftsChecks({ encodeDrafts, decodeDrafts, capDraftKeys }, check);
w2MarkdownChecks({ codeBlockCopy, renderMarkdown: (await import("../packages/web/markdown.js")).renderMarkdown }, check);
w2SpeechAutoChecks({ shouldAutoRead, encodeAutoReadPref, AUTO_READ_STORE_KEY }, check);
check("B-32 常量：DRAFT_MAX_ENTRIES=40 + 索引键", DRAFT_MAX_ENTRIES === 40 && DRAFTS_INDEX_STORE_KEY === "pihub.drafts.index");
check("B-29 fileKindOf：image/text/archive/media/other", fileKindOf("a.png") === "image" && fileKindOf("a.md") === "text" && fileKindOf("a.zip") === "archive" && fileKindOf("a.mp3") === "media" && fileKindOf("a.exe") === "other");
check("B-26 shareTurnMarkdown：assistant/user/空轮（与多选分享同格式）",
  shareTurnMarkdown({ role: "assistant", text: "你好" }) === "**pi**: 你好" &&
    shareTurnMarkdown({ role: "user", text: "问题" }) === "**你**: 问题" &&
    shareTurnMarkdown({ role: "assistant", text: "   " }) === "" &&
    shareTurnMarkdown({ role: "assistant", blocks: [{ kind: "text", text: "你好" }] }) === "**pi**: 你好");

// B-26 / user-todo-20261221-r4 R1：分享 markdown 与安卓新口径同步（标题清洗 + 工具摘要；无 args 兼容不变）。
function w2ShareFormatChecks(impl, sink) {
  sink(
    "B-26 shareHeadingTitle 标题前导 # 清洗（trim/取首行/去前导 # 及空白/空白回空串）",
    impl.shareHeadingTitle(" ## 会话甲 \n第二行") === "会话甲" &&
      impl.shareHeadingTitle("# # 检查我们下游改动") === "检查我们下游改动" &&
      impl.shareHeadingTitle("   ") === "" &&
      impl.shareHeadingTitle("###") === "",
    `title=${JSON.stringify(impl.shareHeadingTitle(" ## 会话甲 \n第二行"))}`,
  );
  const long81 = "a".repeat(81);
  const cyclic = {};
  cyclic.self = cyclic;
  sink(
    "B-26 shareToolSummary 工具摘要（字符串命令/对象 command/多行折叠空白/80 字截断加 …/空坏值 null）",
    impl.shareToolSummary("ls -la\nsecond line") === "ls -la" &&
      impl.shareToolSummary({ command: "git   status", cwd: "/w" }) === "git status" &&
      impl.shareToolSummary({ cwd: "/w" }) === '{"cwd":"/w"}' &&
      impl.shareToolSummary("\n  \n  echo   hi  \n") === "echo hi" &&
      impl.shareToolSummary("a".repeat(80)) === "a".repeat(80) &&
      impl.shareToolSummary(long81) === `${"a".repeat(80)}…` &&
      impl.shareToolSummary("") === null &&
      impl.shareToolSummary(null) === null &&
      impl.shareToolSummary(undefined) === null &&
      impl.shareToolSummary(123) === null &&
      impl.shareToolSummary(cyclic) === null,
    `str=${JSON.stringify(impl.shareToolSummary("ls -la\nsecond line"))} trunc=${JSON.stringify(impl.shareToolSummary(long81))}`,
  );
  sink(
    "B-26 shareLineFor 工具有 args 出摘要、无/空 args 保持旧格式（- 工具: name）",
    impl.shareLineFor({ role: "tool", toolName: "bash", toolArgs: "echo   hi\nmore" }) === "- 工具: bash — echo hi" &&
      impl.shareLineFor({ role: "tool", toolName: "bash", args: { command: "pwd" } }) === "- 工具: bash — pwd" &&
      impl.shareLineFor({ role: "tool", toolName: "bash" }) === "- 工具: bash" &&
      impl.shareLineFor({ role: "tool", toolName: "bash", toolArgs: "\n  \n" }) === "- 工具: bash" &&
      impl.shareLineFor({ role: "tool" }) === "- 工具: tool",
    `tool=${JSON.stringify(impl.shareLineFor({ role: "tool", toolName: "bash", toolArgs: "echo hi" }))}`,
  );
  sink(
    "B-26 分享参数透传：raw blocks.args 与渲染项 block.tool.args 出摘要（无 args 仍旧格式）",
    impl.shareLinesForRawMessage({
      role: "assistant",
      blocks: [
        { type: "text", text: "看" },
        { type: "toolCall", name: "bash", args: { command: "ls -la" } },
        { type: "text", text: "完" },
      ],
    }).join("|") === "**pi**: 看|- 工具: bash — ls -la|**pi**: 完" &&
      impl.shareLinesForItem({
        role: "assistant",
        blocks: [
          { kind: "text", index: 1, seq: 1, text: "看" },
          { kind: "toolCall", index: 2, seq: 2, tool: { name: "bash", args: { command: "ls -la" } } },
          { kind: "text", index: 3, seq: 3, text: "完" },
        ],
      }).join("|") === "**pi**: 看|- 工具: bash — ls -la|**pi**: 完" &&
      impl.shareLinesForRawMessage({ role: "assistant", blocks: [{ type: "toolCall", name: "read" }] }).join("|") === "- 工具: read",
    impl.shareLinesForRawMessage({ role: "assistant", blocks: [{ type: "toolCall", name: "bash", args: { command: "ls -la" } }] }).join("|"),
  );
  const titleItems = [
    { role: "user", entryId: "u1", text: "Q1" },
    { role: "assistant", key: "a1", blocks: [{ kind: "toolCall", index: 1, seq: 1, tool: { name: "bash", args: "ls" } }] },
  ];
  const titleMd = impl.buildTurnShareMarkdown("## 会话甲\n第二行", titleItems, new Set(["u1"]));
  sink(
    "B-26 轮次分享标题清洗 + header 单次（前导 # 不叠成 # #；标题只出现一次）",
    titleMd === "# 会话甲 摘录\n\n**你**: Q1\n\n- 工具: bash — ls\n\n" &&
      titleMd.split("# 会话甲 摘录").length === 2 &&
      !titleMd.includes("# #"),
    JSON.stringify(titleMd),
  );
}
w2ShareFormatChecks(
  { shareHeadingTitle, shareToolSummary, shareLineFor, shareLinesForRawMessage, shareLinesForItem, buildTurnShareMarkdown },
  check,
);

// ---------- B-37：摘录图片分享卡片（纯模型 + 统一排版规范） ----------
function w2ShareCardChecks(impl, sink) {
  const basic = impl.shareCardModel({ text: "  第一行  \r\n第二行\t\n\n", date: " 2026-12-22 " });
  sink(
    "B-37 shareCardModel 摘录归一（换行/行尾空白/trim）+ 日期 trim",
    basic && basic.text === "第一行\n第二行" && basic.date === "2026-12-22" && basic.truncated === false,
    JSON.stringify(basic),
  );
  sink(
    "B-37 shareCardModel 空摘录返回 null；超长按 maxChars 截断加 …",
    impl.shareCardModel({ text: "  \n\t ", date: "2026-12-22" }) === null &&
      impl.shareCardModel({ text: "abcdefgh", date: "2026-12-22", maxChars: 5 })?.text === "abcde…" &&
      impl.shareCardModel({ text: "abcdefgh", date: "2026-12-22", maxChars: 5 })?.truncated === true &&
      impl.shareCardExcerpt("abcde", 5)?.text === "abcde" &&
      impl.shareCardExcerpt("abcdef", 5)?.truncated === true,
    JSON.stringify(impl.shareCardModel({ text: "abcdefgh", date: "2026-12-22", maxChars: 5 })),
  );
  const layout = impl.shareCardLayout();
  sink(
    "B-37 shareCardLayout 统一排版常量（宽/内距/字号/行高/品牌/色值/上限与安卓一致）",
    layout && layout.width === 340 && layout.outerPadding === 12 && layout.padding === 24 &&
      layout.radius === 18 && layout.logoHeight === 22 && layout.quoteSize === 72 &&
      layout.bodyFontSize === 16 && layout.bodyLineHeight === 26 && layout.dateFontSize === 13 &&
      layout.disclaimerFontSize === 11 && layout.sectionGap === 18 && layout.dividerGap === 14 &&
      layout.maxTextChars === 1200 && layout.scale === 3 &&
      layout.background === "#101116" && layout.cardBackground === "#1c1d23" &&
      layout.fg === "#f2f3f6" && layout.fgDim === "#9a9ba3" && layout.accent === "#4d6cff" &&
      layout.brand === "π pi-hub",
    JSON.stringify({ width: layout?.width, brand: layout?.brand }),
  );
  sink(
    "B-37 接线：share-card.js 用 model-share-card.js 的模型/排版并绘制 Canvas；选择浮条经 selection.js 绑定",
    String(impl.shareCardSrc).includes("shareCardModel(") &&
      String(impl.shareCardSrc).includes("shareCardLayout(") &&
      String(impl.shareCardSrc).includes("drawShareCardCanvas(") &&
      String(impl.shareCardSrc).includes('from "./platform-share.js"') &&
      String(impl.shareCardSrc).includes("shareFile(") &&
      String(impl.selectionSrc).includes("bindShareCard") &&
      !/function shareCardModel\(|function shareCardLayout\(/.test(String(impl.shareCardSrc)),
  );
}
const SHARE_CARD_WEB_SRC = {
  shareCardSrc: fs.readFileSync(path.join(HERE, "..", "packages", "web", "share-card.js"), "utf8"),
  selectionSrc: fs.readFileSync(path.join(HERE, "..", "packages", "web", "selection.js"), "utf8"),
};
w2ShareCardChecks({ shareCardExcerpt, shareCardModel, shareCardLayout, ...SHARE_CARD_WEB_SRC }, check);

// ---------- 接线静态断言（B-35 / B-29 / B-13 / B-33 / B-19 / B-27 / B-34）----------
// 坏样本：B-35 stop() 不调 /queue/clear + dequeuePlan 直接 abort（或先 abort 后 clear）⇒ 必红（修 X8 假绿）。
function w2WiringChecks(src, sink) {
  const stopBody = String(src.composer).slice(String(src.composer).indexOf("export async function stop()"));
  const clearAt = stopBody.indexOf('endpointPath("session-queue-clear"');
  const planAt = stopBody.indexOf("abortPlan(");
  const restoreAt = stopBody.indexOf("restoreRestoredAttachments(plan)");
  const abortAt = stopBody.indexOf('endpointPath("session-abort"');
  sink(
    "B-35 接线：composer.js#stop 顺序 = /queue/clear → abortPlan → 回填草稿 → /session-abort",
    clearAt >= 0 && planAt > clearAt && restoreAt > planAt && abortAt > restoreAt,
    `clear=${clearAt} plan=${planAt} restore=${restoreAt} abort=${abortAt}`,
  );
  // 2026-12-25 用户报障回归（B-35）：排队快照必须在 await /queue/clear 之前拍 —— clear 的权威空队列帧
  // （SSE，先于 HTTP 响应发出）会先把 state.queue 清空；await 后再读（旧 abortPlan(state.queue, …)）
  // 让 abortPlan 看到空队列（count=0）⇒ 暂存排队文本不回填输入框（被「清空」）。
  const snapAt = stopBody.indexOf("const queued = { steering:");
  const awaitClearAt = stopBody.indexOf('await api(endpointPath("session-queue-clear"');
  sink(
    "B-35 接线：abortPlan 吃 await 前拍的排队快照（SSE 空队列帧先到也不丢暂存输入）",
    snapAt >= 0 && awaitClearAt > snapAt && /abortPlan\(queued, \{ currentText:/.test(stopBody),
    `snap=${snapAt} awaitClear=${awaitClearAt}`,
  );
  sink("B-29 接线：markdown.js#renderMarkdown 用 findFileRefs 出 file-chips",
    String(src.markdown).includes("findFileRefs(source") && String(src.markdown).includes("file-chips"));
  sink("B-13 接线：messages.js#finalizeMessage 用 shouldAutoRead 触发自动朗读",
    /finalizeMessage[\s\S]{0,500}shouldAutoRead\(store\(AUTO_READ_STORE_KEY\)\)/.test(String(src.messages)));
  sink("B-33 接线：dialogs.js#runMsgAction usage 打开统计弹层并定位（usageActionTarget/openUsageStats）",
    String(src.dialogs).includes("usageActionTarget()") && String(src.dialogs).includes("openUsageStats(detail)") && String(src.dialogs).includes('row?.scrollIntoView'));
  sink("B-26 接线：dialogs.js share/selectTurn 均进入轮次多选；selectText 走原始 Markdown 弹窗（不再误进多选）", /if \(act === "share"\) \{[\s\S]{0,120}?startTurnSelection\(item\);/.test(String(src.dialogs)) && /if \(act === "selectTurn"\) \{[\s\S]{0,200}?startTurnSelection\(item\);/.test(String(src.dialogs)) && /if \(act === "selectText"\) \{[\s\S]{0,80}?openSelectTextModal\(item\?\.text \?\? ""\);/.test(String(src.dialogs)) && !String(src.dialogs).includes("shareTurnMarkdown(") && !String(src.dialogs).includes("downloadMarkdownText("));
  sink("B-19 接线：dialogs.js 用 w1 冻结 workspaceMenuActions 同步组头菜单 + copy-path/hide 动作",
    String(src.dialogs).includes("workspaceMenuActions(groupMenuCtx())") && String(src.dialogs).includes('act === "copy-path"'));
  sink("B-27 接线：msg-menu.js 用 messageMenuActions 项表（不在渲染层定义同名纯函数）",
    /import \{ messageMenuActions \} from "\.\/model-view\.js"/.test(String(src.msgMenu)) &&
      !/function messageMenuActions/.test(String(src.msgMenu)));
  sink("B-28 接线：message-bind.js 用 userBubbleCollapsed 折叠判据",
    String(src.messageBind).includes("userBubbleCollapsed(") && String(src.messages).includes("applyUserBubbleCollapse("));
  sink("B-34 web CSS：.turn-actions button / .msg-tools button 触控下限 ≥40px（34/30 必红）",
    /\.turn-actions button\s*\{[^}]*min-height:\s*40px/.test(String(src.css)) &&
      /\.msg-tools button\s*\{[^}]*min-height:\s*40px/.test(String(src.css)) &&
      !/\.msg-tools button\s*\{[^}]*min-height:\s*30px/.test(String(src.css)));
  sink("N5 icon 表：TURN_ACTION_ICONS 5 键同序 / USER_TOOL_ICONS / ICON_SVGS 6 图标 aria-hidden；messages 用 iconSvg 不写 label 文字",
    /export const TURN_ACTION_ICONS = \[\s*\{ act: "copy", icon: "content-copy" \},\s*\{ act: "speak", icon: "volume-up" \},\s*\{ act: "usage", icon: "query-stats" \},\s*\{ act: "fork", icon: "call-split" \},\s*\{ act: "rewind", icon: "edit" \},/.test(String(src.messageIcons)) &&
      /export const USER_TOOL_ICONS = \{ copy: "content-copy", rewind: "edit" \}/.test(String(src.messageIcons)) &&
      ["content-copy", "volume-up", "stop", "query-stats", "call-split", "edit"].every((name) => String(src.messageIcons).includes(`"${name}":`) || String(src.messageIcons).includes(`  ${name}:`)) &&
      (String(src.messageIcons).match(/aria-hidden="true" focusable="false"/g) ?? []).length >= 6 &&
      String(src.messages).includes("btn.innerHTML = iconSvg(def.icon);") &&
      !/\.textContent = def\.label/.test(String(src.messages)));
  // 迁移（INTENT-ATTACH-MULTI §4.1）：接线点从 attachmentQuota 迁到 B-36 planAttachmentAdds；
  // B-31 行为断言保留在 w2AttachChecks（不删旧断言凑绿，只迁接线）。
  const composerText = String(src.composer);
  const bodyOf = (name, next) => {
    const start = composerText.indexOf(`export async function ${name}(`);
    if (start < 0) return "";
    const end = next ? composerText.indexOf(`export async function ${next}(`, start + 1) : composerText.indexOf("\nexport ", start + 1);
    return composerText.slice(start, end > start ? end : undefined);
  };
  sink("B-36 接线：composer.js addImages/addDoc/addDocs 都调 planAttachmentAdds（唯一入列计划纯函数；B-31 行为断言保留）",
    /planAttachmentAdds\(/.test(bodyOf("addImages", "addDoc")) &&
      /planAttachmentAdds\(/.test(bodyOf("addDoc", "addDocs")) &&
      /planAttachmentAdds\(/.test(bodyOf("addDocs", "ensureSession")) &&
      !/attachmentQuota\(state\.images\.length/.test(composerText) &&
      /planAttachmentAdds\(state\.images\.length, state\.images\.length \+ state\.docs\.length/.test(bodyOf("addImages", "addDoc")));
  sink("B-32 接线：composer.js#saveDraft 调 capDraftKeys 裁 40 条",
    String(src.composer).includes("capDraftKeys(") && String(src.composer).includes("DRAFTS_INDEX_STORE_KEY"));
}
const w2WebSrc = {
  composer: fs.readFileSync(path.join(HERE, "..", "packages", "web", "composer.js"), "utf8"),
  dialogs: fs.readFileSync(path.join(HERE, "..", "packages", "web", "dialogs.js"), "utf8"),
  messages: fs.readFileSync(path.join(HERE, "..", "packages", "web", "messages.js"), "utf8"),
  messageBind: fs.readFileSync(path.join(HERE, "..", "packages", "web", "message-bind.js"), "utf8"),
  msgMenu: fs.readFileSync(path.join(HERE, "..", "packages", "web", "msg-menu.js"), "utf8"),
  messageIcons: fs.readFileSync(path.join(HERE, "..", "packages", "web", "message-icons.js"), "utf8"),
  markdown: fs.readFileSync(path.join(HERE, "..", "packages", "web", "markdown.js"), "utf8"),
  css: fs.readFileSync(path.join(HERE, "..", "packages", "web", "style.css"), "utf8"),
};
w2WiringChecks(w2WebSrc, check);

// ---------- B-35 行为回归（2026-12-25 用户报障）：abort（停止）把暂存输入区（排队条）清空 ----------
// 真 server 时序：`POST /queue/clear` 的权威空队列帧经 SSE 先发出（publishQueueFrame），HTTP 响应随后才回。
// 旧 stop() 在 await 之后才读 `state.queue` ⇒ 帧先到时队列已空、abortPlan count=0，排队文本不回填输入框。
// 这里跑生产 `composer.js#stop()`：stub fetch 复现两种时序，断言排队文本仍回到输入框、队列条清空。
{
  const { linkQueue, applyQueueFrame } = await import("../packages/web/state.js");
  const composer = await import("../packages/web/composer.js");
  const makePrompt = (value) => ({
    value,
    events: [],
    dispatchEvent(event) { this.events.push(event?.type ?? ""); return true; },
  });
  const prevDocument = globalThis.document;
  const prevFetch = globalThis.fetch;
  const prevSessionId = stateMod.sessionId;
  const prevDraftKey = stateMod.draftKey;
  const prevQueue = stateMod.queue;
  const clearFrame = { type: "queue", steering: [], followUp: [], items: [], version: 2 };
  let currentPrompt = null;
  let clearFrameHook = () => {};
  let stopCalls = [];
  linkQueue({ api: null, toast: () => {}, setSubText: () => {} });
  globalThis.document = { getElementById: (id) => (id === "prompt" ? currentPrompt : null) };
  globalThis.fetch = async (url, opts = {}) => {
    const path = String(url);
    stopCalls.push(`${opts.method ?? "GET"} ${path}`);
    if (path.endsWith("/queue/clear")) {
      clearFrameHook();
      return new Response(JSON.stringify({ steering: ["排队一"], followUp: ["排队二"], items: [], version: 2 }), { status: 200 });
    }
    if (path.endsWith("/abort")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
    throw new Error(`unexpected stop request: ${path}`);
  };
  try {
    stateMod.sessionId = "s:stop-race";
    stateMod.draftKey = "s:stop-race";
    // ① 真 server 时序：publishQueueFrame（SSE 空队列帧）先于 /queue/clear 的 HTTP 响应落地
    stateMod.queue = { steering: ["排队一"], followUp: ["排队二"], items: [], version: 1 };
    currentPrompt = makePrompt("已有草稿");
    clearFrameHook = () => applyQueueFrame(clearFrame);
    await composer.stop();
    check(
      "B-35 回归：SSE 空队列帧先于 /queue/clear 响应到达，排队文本仍回填输入框（排在草稿前）",
      currentPrompt.value === "排队一\n\n排队二\n\n已有草稿" && currentPrompt.events.includes("input"),
      JSON.stringify({ value: currentPrompt.value, events: currentPrompt.events }),
    );
    check(
      "B-35 回归：stop 请求顺序 = /queue/clear → /session-abort，且队列条清空",
      stopCalls.length === 2 && stopCalls[0].includes("/queue/clear") && stopCalls[1].endsWith("/abort") &&
        stateMod.queue.steering.length === 0 && stateMod.queue.followUp.length === 0,
      JSON.stringify(stopCalls),
    );
    // ② 反向时序：HTTP 响应先回、SSE 空队列帧随后才到 ⇒ 回填结果不被后到的空帧抹掉
    stateMod.queue = { steering: ["排队一"], followUp: ["排队二"], items: [], version: 1 };
    currentPrompt = makePrompt("已有草稿");
    stopCalls = [];
    clearFrameHook = () => {};
    await composer.stop();
    const valueAfterResponse = currentPrompt.value;
    applyQueueFrame(clearFrame);
    check(
      "B-35 回归：反向时序（响应先到、空队列帧后到）回填结果不被抹掉",
      valueAfterResponse === "排队一\n\n排队二\n\n已有草稿" && currentPrompt.value === "排队一\n\n排队二\n\n已有草稿",
      currentPrompt.value,
    );
  } finally {
    globalThis.document = prevDocument;
    globalThis.fetch = prevFetch;
    stateMod.sessionId = prevSessionId;
    stateMod.draftKey = prevDraftKey;
    stateMod.queue = prevQueue;
  }
}

// ---------- 阴控（--selftest）：坏改副本必红 ----------
if (SELFTEST) {
  const webFile = (name) => fs.readFileSync(path.join(HERE, "..", "packages", "web", name), "utf8");
  const runMutated = async (file, find, replace, checksFn, label, hit, stage = stageEndpointDeps) => {
    const source = webFile(file);
    if (!source.includes(find)) {
      failures++;
      console.log(`FAIL SELFTEST 未能替换 ${label}（${file} 源码形状变了？）`);
      return;
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dual-align-w2-"));
    try {
      stage(dir);
      const target = path.join(dir, `${file.replace(/\.js$/, "")}.bad.mjs`);
      fs.writeFileSync(target, source.replace(find, replace));
      const mod = await import(pathToFileURL(target).href);
      const red = [];
      checksFn(mod, (name, ok) => { if (!ok) red.push(name); });
      const ok = red.some((name) => name.includes(hit));
      if (!ok) failures++;
      console.log(`${ok ? "PASS" : "FAIL"} SELFTEST 坏样本必红：${label}（红 ${red.length} 条：${red.join(" / ") || "无"}）`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  await runMutated("model-queue.js", "degraded: clearOk === false,", "degraded: false,", (m, s) => w2QueueChecks(m, s), "B-35 abortPlan 忽略 clearOk（degraded 恒 false）", "clear 失败");
  await runMutated("model-queue.js", 'order: ["clear", "dequeue", "abort"],', 'order: ["abort", "clear", "dequeue"],', (m, s) => w2QueueChecks(m, s), "B-35 abortPlan 顺序错（先 abort 后 clear）", "顺序");
  await runMutated("model-update.js", 'if (off === true) return { due: false };', '/* 坏样本：忽略 off */', (m, s) => w2UpdateChecks(m, s), "B-21 updateDecision 忽略 off", "off=true");
  await runMutated("model-format.js", 'if (cost > 0) push("cost", formatCost(cost, 3));', 'if (cost > 0) push("cost", String(cost));', (m, s) => w2FormatChecks(m, s), "B-24 turnUsageLine 费用不走 formatCost", "全字段表");
  await runMutated("model-format.js", `const win = Number.isFinite(ctx?.contextWindow) ? formatContextWindow(ctx.contextWindow) : "";`, `const win = Number.isFinite(ctx?.contextWindow) ? formatTokens(ctx.contextWindow) : "";`, (m, s) => w2FormatChecks(m, s), "B-33 usageStatRows 窗口写 1.00M（不同源）", "窗口 1M");
  await runMutated("model-view.js", '.replace(/!\\[([^\\]]*)\\]\\([^)]*\\)/g, "")', '.replace(/!\\[([^\\]]*)\\]\\([^)]*\\)/g, "$1")', (m, s) => w2SpeechChecks(m, s), "B-12 speechText 保留图片 alt（旧形状）", "图片删除");
  await runMutated("model-view.js", "if (multiselect === true || longText !== true) return false;", "if (longText !== true) return false;", (m, s) => w2SpeechChecks(m, s), "B-28 userBubbleCollapsed 多选态仍折叠", "多选态禁用");
  await runMutated("model-view.js", 'return { key: "ui.generating" };', 'return totalTokens ? { key: "ui.generating" } : { key: "ui.generatingWaiting" };', (m, s) => w2SpeechChecks(m, s), "B-25 generatingLabel 旧等待态（0/null 返 ui.generatingWaiting）", "0 / null");
  await runMutated("model-view.js", 'return { key: "ui.generating" };', 'const n = Number(totalTokens); return Number.isFinite(n) && n > 0 ? { key: "ui.generatingTokens", tokens: "5.0k" } : { key: "ui.generating" };', (m, s) => w2SpeechChecks(m, s), "B-25 generatingLabel 仍按 totalTokens 分支（>0 返 tokens）", "恒为单一");
  await runMutated("model-view.js", 'if (item?.canShare === true || item?.canSelectTurn === true) out.push("share");', '', (m, s) => w2SpeechChecks(m, s), "B-27 messageMenuActions 缺 share", "项表/顺序");
  await runMutated("model-filelinks.js", 'if (before !== null && (/\\p{L}|\\p{N}/u.test(before) || BEFORE_BLOCKER.includes(before))) continue;', '/* 坏样本：不挡前缀 */', (m, s) => w2FileChecks(m, s), "B-29 findFileRefs 认得 ~/（前缀挡板被拆）", "~/");
  await runMutated("model-attachments.js", "if (total >= MAX_ATTACHMENTS) return \"attach.reject.totalLimit\";", "if (total > MAX_ATTACHMENTS) return \"attach.reject.totalLimit\";", (m, s) => w2AttachChecks(m, s), "B-31 第 5 件不拒", "第 5 件");
  // B-36 阴控（每个新判据至少 1 个坏样本必红）
  await runMutated(
    "model-attachments.js",
    "      rejected.push({ index, key });\n      continue;",
    "      rejected.push({ index, key });\n      break;",
    (m, s) => w2AttachChecks(m, s),
    "B-36 遇拒即中止整批（break，不连坐后续）",
    "attach-plan-partial-image-limit",
  );
  await runMutated(
    "model-attachments.js",
    "    accepted.push(index);",
    "    accepted.unshift(index);",
    (m, s) => w2AttachChecks(m, s),
    "B-36 accepted 倒序（不按选择顺序）",
    "attach-plan-order-mixed",
  );
  await runMutated(
    "model-attachments.js",
    "  return { accepted, rejected, error: rejected.length ? rejected[0].key : null };",
    '  return { accepted, rejected, error: rejected.length ? "最多一次发送 4 张图片" : null };',
    (m, s) => w2AttachChecks(m, s),
    "B-36 error 返回本地化文案（不是 i18n key）",
    "attach-plan-all-rejected-first-error",
  );
  await runMutated(
    "model-attachments.js",
    "      rejected.push({ index, key });\n      continue;",
    "      rejected.push({ index, key });\n      totalCount += 1;\n      continue;",
    (m, s) => w2AttachChecks(m, s),
    "B-36 被拒项也推进计数（后续合法项被误拒）",
    "attach-plan-partial-image-limit",
  );
  await runMutated(
    "model-attachments.js",
    "  const list = Array.isArray(candidates) ? candidates : [];",
    "  const list = Array.isArray(candidates) ? candidates.filter((c, i, arr) => arr.findIndex((x) => x && x.isImage === c.isImage && x.name === c.name && x.size === c.size) === i) : [];",
    (m, s) => w2AttachChecks(m, s),
    "B-36 同 (isImage,name,size) 自动去重（违反冻结口径）",
    "attach-plan-duplicates-kept",
  );
  await runMutated("model-drafts.js", ".slice(-DRAFT_MAX_ENTRIES);", ";", (m, s) => w2DraftsChecks(m, s), "B-32 41 条不裁", "41 条");
  await runMutated("markdown.js", "return code == null ? \"\" : String(code);", "return `\\`\\`\\`${String(input?.lang ?? \"\")}\\n${String(code ?? \"\")}`;", (m, s) => w2MarkdownChecks(m, s), "B-30 codeBlockCopy 含 language/围栏", "带 lang");
  await runMutated("model-speech.js", 'return pref === true || pref === 1 || pref === "1" || pref === "true";', "return pref !== false;", (m, s) => w2SpeechAutoChecks(m, s), "B-13 shouldAutoRead 坏值也开", "开");
  // 接线坏样本：B-35 撤掉 /queue/clear（旧 stop 形状）⇒ 接线断言必红
  const redComposer = [];
  w2WiringChecks({ ...w2WebSrc, composer: w2WebSrc.composer.replace('endpointPath("session-queue-clear", { id: state.sessionId })', 'endpointPath("session-abort", { id: state.sessionId })') }, (name, ok) => { if (!ok) redComposer.push(name); });
  const okStop = redComposer.some((name) => name.includes("B-35 接线"));
  if (!okStop) failures++;
  console.log(`${okStop ? "PASS" : "FAIL"} SELFTEST 坏样本必红：B-35 stop 不调 /queue/clear 直接 abort（红 ${redComposer.length} 条：${redComposer.join(" / ") || "无"}）`);
  // 接线坏样本：abortPlan 改回直接读 state.queue（await 后已被 SSE 空帧清空）⇒ 新判据必红
  const redStopSnap = [];
  w2WiringChecks({ ...w2WebSrc, composer: w2WebSrc.composer.replace("abortPlan(queued,", "abortPlan(state.queue,") }, (name, ok) => { if (!ok) redStopSnap.push(name); });
  const okStopSnap = redStopSnap.some((name) => name.includes("排队快照"));
  if (!okStopSnap) failures++;
  console.log(`${okStopSnap ? "PASS" : "FAIL"} SELFTEST 坏样本必红：B-35 abortPlan 改回读 await 后的 state.queue（红 ${redStopSnap.length} 条：${redStopSnap.join(" / ") || "无"}）`);
  const redComposer36 = [];
  w2WiringChecks({ ...w2WebSrc, composer: w2WebSrc.composer.replace(/planAttachmentAdds\(/g, "noPlan(") }, (name, ok) => { if (!ok) redComposer36.push(name); });
  const okPlanWire = redComposer36.some((name) => name.includes("B-36 接线"));
  if (!okPlanWire) failures++;
  console.log(`${okPlanWire ? "PASS" : "FAIL"} SELFTEST 坏样本必红：B-36 composer 不接 planAttachmentAdds（红 ${redComposer36.length} 条：${redComposer36.join(" / ") || "无"}）`);
  const redCss = [];
  w2WiringChecks({ ...w2WebSrc, css: w2WebSrc.css.replace(".msg-tools button {\n", ".msg-tools button {\n  min-height: 34px;\n") }, (name, ok) => { if (!ok) redCss.push(name); });
  // 34px 注在前面仍被原 40px 覆盖 ⇒ 同一块里把 40 改 34 才算坏样本
  const css34 = w2WebSrc.css.replace(/(\.msg-tools button\s*\{[^}]*?)min-height:\s*40px/s, "$1min-height: 34px");
  const redCss34 = [];
  w2WiringChecks({ ...w2WebSrc, css: css34 }, (name, ok) => { if (!ok) redCss34.push(name); });
  const okCss34 = redCss34.some((name) => name.includes("B-34 web CSS"));
  if (!okCss34) failures++;
  console.log(`${okCss34 ? "PASS" : "FAIL"} SELFTEST 坏样本必红：B-34 .msg-tools 触控下限改回 34px（红 ${redCss34.length} 条：${redCss34.join(" / ") || "无"}）`);
  const redN5Icons = [];
  w2WiringChecks({ ...w2WebSrc, messageIcons: w2WebSrc.messageIcons.replace('  { act: "copy", icon: "content-copy" },\n  { act: "speak", icon: "volume-up" },', '  { act: "speak", icon: "volume-up" },\n  { act: "copy", icon: "content-copy" },') }, (name, ok) => { if (!ok) redN5Icons.push(name); });
  const okN5Icons = redN5Icons.some((name) => name.includes("N5 icon"));
  if (!okN5Icons) failures++;
  console.log(`${okN5Icons ? "PASS" : "FAIL"} SELFTEST 坏样本必红：N5 icon 表序错（红 ${redN5Icons.length} 条：${redN5Icons.join(" / ") || "无"}）`);
  // R1 分享新口径阴控：标题不清洗 / 摘要丢失 ⇒ 同一份断言必红。
  await runMutated(
    "selection-model.js",
    'return first.replace(/^[#\\s]+/, "").trim();',
    "return first;",
    (m, s) => w2ShareFormatChecks(m, s),
    "R1 shareHeadingTitle 不清洗前导 #（标题保留 ##）",
    "shareHeadingTitle",
    stageSelectionModelDeps,
  );
  await runMutated(
    "selection-model.js",
    "  return collapsed.length > limit ? `${collapsed.slice(0, limit)}…` : collapsed;",
    "  return null;",
    (m, s) => w2ShareFormatChecks(m, s),
    "R1 shareToolSummary 摘要丢失（恒返回 null ⇒ 工具行回落旧格式）",
    "shareToolSummary",
    stageSelectionModelDeps,
  );
}



// ---------- R9（user-todo-20261222）纯判据：流式中先 abort 再编辑/回退（D1） ----------
{
  const editStream = planInlineEdit({ item: { role: "user", entryId: "u1" }, sessionId: "s1", streaming: true });
  check("R9 planInlineEdit：流式中不再 drop/streaming，返回 start + needsAbort", editStream.action === "start" && editStream.entryId === "u1" && editStream.needsAbort === true, JSON.stringify(editStream));
  check("R9 planInlineEdit：缺 entryId 仍 drop/no_entry（旧服务端/队列不伪造锚点）", planInlineEdit({ item: { role: "user", text: "无id" }, sessionId: "s1", streaming: true }).reason === "no_entry");
  check("R9 planInlineEdit：无会话仍 drop/no_session；非流式不带 needsAbort", planInlineEdit({ item: { role: "user", entryId: "u1" }, sessionId: null }).reason === "no_session" && planInlineEdit({ item: { role: "user", entryId: "u1" }, sessionId: "s1", streaming: false })?.needsAbort === undefined);
  const submitStream = planInlineSubmit({ edit: { entryId: "u1", sessionId: "s1" }, sessionId: "s1", streaming: true, text: "改后" });
  check("R9 planInlineSubmit：流式中不再 blocked，返回 rewindThenSend + needsAbort", submitStream.action === "rewindThenSend" && submitStream.entryId === "u1" && submitStream.needsAbort === true, JSON.stringify(submitStream));
  check("R9 planInlineSubmit：缺 entryId/空文本仍 no_entry/empty（不伪造/不发空）", planInlineSubmit({ edit: { entryId: "", sessionId: "s1" }, sessionId: "s1", streaming: true, text: "x" }).action === "no_entry" && planInlineSubmit({ edit: { entryId: "u1", sessionId: "s1" }, sessionId: "s1", streaming: true, text: "  " }).action === "empty");
  check("R9 planInlineSubmit：非流式返回形状不变（无 needsAbort 键）", JSON.stringify(planInlineSubmit({ edit: { entryId: "u1", sessionId: "s1" }, sessionId: "s1", streaming: false, text: "x" })) === '{"action":"rewindThenSend","entryId":"u1"}');
}

// ---------- B-37 阴控：坏样本必红 ----------
if (SELFTEST) {
  const shareCardMut = async (find, replace, label, hit) => {
    const source = fs.readFileSync(path.join(HERE, "..", "packages", "web", "model-share-card.js"), "utf8");
    if (!source.includes(find)) {
      failures++;
      console.log(`FAIL SELFTEST 未能替换 ${label}`);
      return;
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "share-card-selftest-"));
    try {
      const target = path.join(dir, "model-share-card.bad.mjs");
      fs.writeFileSync(target, source.replace(find, replace));
      const mod = await import(pathToFileURL(target).href);
      const red = [];
      w2ShareCardChecks({ ...mod, ...SHARE_CARD_WEB_SRC }, (name, ok) => { if (!ok) red.push(name); });
      const ok = red.some((name) => name.includes(hit));
      if (!ok) failures++;
      console.log(`${ok ? "PASS" : "FAIL"} SELFTEST 坏样本必红：${label}（红 ${red.length} 条：${red.join(" / ") || "无"}）`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  await shareCardMut('return { text: normalized, truncated: false };', 'return { text: String(raw ?? ""), truncated: false };', "B-37 摘录不归一（保留 CRLF/空白）", "shareCardModel 摘录归一");
  await shareCardMut("    width: 340,", "    width: 360,", "B-37 排版宽度改成 360（与安卓统一规范不一致）", "shareCardLayout 统一排版常量");
}

console.log(failures ? `\nWEB-MODEL: FAIL (${failures})` : "\nWEB-MODEL: OK");
process.exit(failures ? 1 : 0);
